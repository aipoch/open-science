import {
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
  nativeReferenceItems,
  nativeReferenceText
} from '../evidence.js'
import { joinCaptionLines, symbolicExpression, terminal, wordCount } from '../text.js'

// The repeated lettered headings corroborate their native inline equations.
export function joinNativeLetteredCaseHeadings(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const candidates = units.flatMap((head, index) => {
    const match = /^([A-Z])\. ([a-z]) = (\d{1,3})$/u.exec(head.source)
    const tail = units[index + 1],
      body = units[index + 2]
    if (
      !match ||
      !head.sourceOnly ||
      head.preserve !== 'formula' ||
      head.items.length !== 3 ||
      tail?.source !== 'case' ||
      tail.items.length !== 1 ||
      tail.sourceOnly ||
      body?.kind !== 'prose-candidate' ||
      [head, tail].some(
        (unit) => unit.figure || unit.referenceBoundary || unit.fragments.length !== 1
      )
    )
      return []
    const [first] = head.fragments,
      page = pages[first.page - 1]
    if (
      page?.page !== first.page ||
      page.rotation ||
      tail.fragments[0].page !== first.page ||
      body.fragments[0]?.page !== first.page
    )
      return []
    const heading = [...nativeReferenceItems(head, pages), ...nativeReferenceItems(tail, pages)]
    if (heading.length !== 4 || !heading.every(nativeHorizontalSourceItem)) return []
    const [marker, variable, equality, label] = heading,
      [prose] = nativeReferenceItems(body, pages),
      em = marker.height
    if (
      heading.map((item) => item.str.trim()).join(' ') !== head.source + ' ' + tail.source ||
      label.fontName !== marker.fontName ||
      variable.fontName === marker.fontName ||
      equality.fontName === marker.fontName ||
      !nativeHorizontalSourceItem(prose) ||
      prose.fontName === marker.fontName ||
      wordCount(prose.str) < 3 ||
      Math.abs(prose.transform[4] - marker.transform[4] - em) >= em * 0.1 ||
      marker.transform[5] - prose.transform[5] <= em * 1.4 ||
      marker.transform[5] - prose.transform[5] >= em * 1.85 ||
      heading.some((item, n) => {
        const previous = heading[n - 1]
        const gap = previous && item.transform[4] - previous.transform[4] - previous.width
        return (
          Math.abs(item.height - em) >= em * 0.02 ||
          Math.abs(item.transform[5] - marker.transform[5]) >= em * 0.02 ||
          (previous && (gap < em * 0.15 || gap > em * 0.6))
        )
      })
    )
      return []
    const nativeRun = page.items
      .slice(page.items.indexOf(marker), page.items.indexOf(prose))
      .filter((item) => item.str.trim())
    if (nativeRun.length !== heading.length || nativeRun.some((item, n) => item !== heading[n]))
      return []
    const domain = nativeProseProofDomain(heading)
    if (
      !domain ||
      domain.x < 0 ||
      domain.right > page.width ||
      page.items.some((item) => !heading.includes(item) && nativeProseRowOverlap(item, domain))
    )
      return []
    const layout = layouts.find((candidate) => candidate.page === first.page)
    const leadBlock = layout?.blocks.find((block) => block.id === first.id),
      tailBlock = layout?.blocks.find((block) => block.id === tail.fragments[0].id)
    if (!layout || leadBlock?.lines.length !== 1 || tailBlock?.lines.length !== 1) return []
    return [
      {
        head,
        tail,
        layout,
        leadBlock,
        tailBlock,
        letter: match[1],
        variable: match[2],
        font: marker.fontName,
        em
      }
    ]
  })
  const first = candidates[0]
  if (
    candidates.length < 3 ||
    !candidates.every(
      (entry, index) =>
        entry.letter.charCodeAt(0) === 'A'.charCodeAt(0) + index &&
        entry.variable === first.variable &&
        entry.font === first.font &&
        Math.abs(entry.em - first.em) < first.em * 0.02
    )
  )
    return
  for (const { head, tail, layout, leadBlock, tailBlock } of candidates) {
    head.source += ' ' + tail.source
    head.items = [...head.items, ...tail.items]
    head.originalStrings = [...head.originalStrings, ...tail.originalStrings]
    head.kind = 'heading-candidate'
    delete head.sourceOnly
    delete head.preserve
    const rect = { ...bounds([leadBlock.rect, tailBlock.rect]), font: leadBlock.rect.font }
    head.fragments[0] = { ...head.fragments[0], rect }
    Object.assign(leadBlock, {
      items: head.items,
      originalStrings: head.originalStrings,
      source: head.source,
      rect,
      lines: [{ ...rect, text: head.source, items: head.items }]
    })
    delete leadBlock.sourceOnly
    delete leadBlock.preserve
    layout.blocks.splice(layout.blocks.indexOf(tailBlock), 1)
    units.splice(units.indexOf(tail), 1)
  }
}

// A numbered paragraph can wrap a word before several lines on its hanging rail.
export function joinNativeNumberedHangingWord(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let index = 1; index + 1 < units.length; index++) {
    const [previous, lead, tail] = units.slice(index - 1, index + 2)
    const marker = /^([2-9]|[1-9]\d)\. \p{Lu}/u.exec(lead.source)
    const prefix = /\b([a-z]{3,})-$/u.exec(lead.source)?.[1]
    const suffix = /^([a-z]{3,}), \p{Ll}/u.exec(tail.source)?.[1]
    if (
      !marker ||
      !prefix ||
      !suffix ||
      !lexicon.has(prefix + suffix) ||
      lexicon.has(prefix + '-' + suffix) ||
      !terminal(previous.source) ||
      !terminal(tail.source) ||
      wordCount(lead.source) < 10 ||
      wordCount(tail.source) < 12 ||
      [lead, tail, previous].some(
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
    const peer = units
      .slice(Math.max(0, index - 4), index)
      .findLast((u) => u.source.startsWith(`${Number(marker[1]) - 1}. `))
    const page = pages[lead.fragments[0].page - 1]
    if (
      !peer ||
      peer.sourceOnly ||
      peer.preserve ||
      peer.figure ||
      !page ||
      page.rotation ||
      [peer, previous, tail].some((u) => u.fragments[0]?.page !== page.page)
    )
      continue

    const headItems = nativeReferenceItems(lead, pages),
      tailItems = nativeReferenceItems(tail, pages)
    const [head] = headItems,
      [follow] = tailItems,
      lastHead = headItems.at(-1)
    const previousItems = nativeReferenceItems(previous, pages)
    const lastPriorY = previousItems.at(-1)?.transform[5]
    const prior = previousItems.find((item) => item.transform[5] === lastPriorY)
    const [firstPeer] = nativeReferenceItems(peer, pages)
    if (!head || !lastHead || !follow || !prior || !firstPeer) continue
    const items = [...headItems, ...tailItems]
    const start = page.items.indexOf(head),
      end = page.items.indexOf(items.at(-1)!)
    const native = page.items.slice(start, end + 1).filter((item) => item.str.trim())
    const strings = [...lead.originalStrings, ...tail.originalStrings]
    const em = head.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const close = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.08
    const pitch = y(head) - y(follow)
    const indent = x(follow) - x(head)
    const right = x(lastHead) + lastHead.width
    const rows = [...Map.groupBy(tailItems, y).values()]
    if (
      ![prior, firstPeer, ...items].every(nativeHorizontalSourceItem) ||
      items.length !== strings.length ||
      items.length !== native.length ||
      items.some(
        (item, at) => item !== native[at] || item.str !== strings[at] || !close(item.height, em)
      ) ||
      page.items.indexOf(lastHead) + 1 !== page.items.indexOf(follow) ||
      !lastHead.hasEOL ||
      headItems.some((item) => !close(y(item), y(head))) ||
      [firstPeer, lastHead, follow].some((item) => item.fontName !== head.fontName) ||
      !close(x(firstPeer), x(head)) ||
      !close(x(prior), x(follow)) ||
      pitch < em ||
      pitch > em * 1.35 ||
      indent < em ||
      indent > em * 1.55 ||
      y(prior) - y(head) < pitch * 1.4 ||
      y(prior) - y(head) > pitch * 1.9 ||
      rows.length < 2 ||
      rows.some((parts, row) => {
        const first = parts[0],
          last = parts.at(-1)!
        return (
          !close(x(first), x(follow)) ||
          !close(y(head) - y(first), pitch * (row + 1)) ||
          (row < rows.length - 1 && !close(x(last) + last.width, right))
        )
      })
    )
      continue
    lead.source = joinCaptionLines([lead.source, tail.source], lexicon)
    lead.items.push(...tail.items)
    lead.originalStrings.push(...tail.originalStrings)
    lead.fragments.push(...tail.fragments)
    lead.risks = [...new Set([...lead.risks, ...tail.risks])]
    units.splice(index + 1, 1)
  }
}

// A numbered peer with a complete hanging wrap can establish the continuation rail.
export function joinNativeShortNumberedListTails(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 1 < units.length; at++) {
    const [head, tail] = units.slice(at, at + 2)
    const number = Number(/^([1-9]\d?)\. \p{Lu}/u.exec(head.source)?.[1])
    const introduction = units[at - 1]
    const firstObjective =
      number === 1 &&
      /\b(?:aims|goals|objectives):$/u.test(introduction?.source ?? '') &&
      introduction.fragments.at(-1)?.page === head.fragments[0]?.page &&
      /\bto$/u.test(head.source)
    if (
      !(number >= 2 || firstObjective) ||
      terminal(head.source) ||
      !terminal(tail.source) ||
      wordCount(head.source) < (firstObjective ? 8 : 12) ||
      wordCount(tail.source) < (firstObjective ? 3 : 4) ||
      !/^(?:\p{Ll}|\p{Lu}[a-z]+ \([A-Z]{2,8};)/u.test(tail.source) ||
      [head, tail].some(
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
    if (!page || page.rotation || tail.fragments[0].page !== page.page) continue
    const lead = nativeReferenceItems(head, pages),
      ending = nativeReferenceItems(tail, pages)
    const first = lead[0],
      last = lead.at(-1),
      continuation = ending[0],
      end = ending.at(-1)
    if (!first || !last || !continuation || !end || !last.hasEOL || !end.hasEOL) continue
    const size = first.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.08
    const pitch = y(first) - y(continuation),
      indent = x(continuation) - x(first)
    const right = x(last) + last.width
    const raw = page.items
      .slice(page.items.indexOf(first), page.items.indexOf(end) + 1)
      .filter((item) => item.str.trim())
    const selected = [...lead, ...ending]
    const original = [...head.originalStrings, ...tail.originalStrings]
    if (
      pitch < size * 1.1 ||
      pitch > size * 1.35 ||
      indent < size ||
      indent > size * 1.4 ||
      (firstObjective
        ? right - x(first) < page.width * 0.32 ||
          x(first) >= page.width / 2 ||
          right >= page.width / 2
        : right - x(first) < page.width * 0.72) ||
      x(end) + end.width > right - size * 4 ||
      selected.length !== raw.length ||
      selected.some(
        (item, index) =>
          item !== raw[index] ||
          item.str !== original[index] ||
          !nativeHorizontalSourceItem(item) ||
          !near(item.height, size) ||
          !near(y(item), y(index < lead.length ? first : continuation))
      ) ||
      continuation.fontName !== first.fontName ||
      last.fontName !== first.fontName
    )
      continue
    const peer = units.slice(Math.max(0, at - 5), at + 5).find((unit) => {
      const ordinal = Number(/^([1-9]\d?)\. \p{Lu}/u.exec(unit.source)?.[1])
      if (
        (firstObjective
          ? ordinal !== 2
          : ![number - 2, number - 1, number + 1, number + 2].includes(ordinal)) ||
        unit.sourceOnly ||
        unit.figure ||
        unit.fragments[0]?.page !== page.page ||
        !terminal(unit.source)
      )
        return false
      const items = nativeReferenceItems(unit, pages)
      const [start, wrap] = items
      if (items.length !== 2) return false
      const peerSlot = page.items.indexOf(start)
      const breakAfterPeer = page.items[page.items.indexOf(wrap) + 1]
      return (
        (!firstObjective ||
          (peerSlot === page.items.indexOf(end) + 1 && near(y(end) - y(start), pitch))) &&
        start.hasEOL &&
        (wrap.hasEOL ||
          (firstObjective &&
            breakAfterPeer?.str === '' &&
            breakAfterPeer.hasEOL &&
            y(wrap) - y(breakAfterPeer) > pitch * 2)) &&
        items.every(
          (item) =>
            nativeHorizontalSourceItem(item) &&
            item.fontName === first.fontName &&
            near(item.height, size)
        ) &&
        near(x(start), x(first)) &&
        near(x(wrap), x(continuation)) &&
        near(x(start) + start.width, right) &&
        near(y(start) - y(wrap), pitch)
      )
    })
    if (!peer) continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at + 1, 1)
  }
}

// A short last row can continue a witnessed word inside the same numbered item.
export function joinNativeNumberedListWordTail(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let index = 1; index + 1 < units.length; index++) {
    const [peer, lead, tail] = units.slice(index - 1, index + 2)
    const marker = /^([1-9]\d?)\. [A-Z]/u.exec(lead.source)
    const word = /\b([a-z]{3,})-$/u.exec(lead.source)
    const ending = /^([a-z]{3,}) [a-z]{3,}\.$/u.exec(tail.source)
    if (
      !marker ||
      !word ||
      !ending ||
      !peer.source.startsWith(`${Number(marker[1]) - 1}. `) ||
      !terminal(peer.source) ||
      !lexicon.has(word[1] + ending[1]) ||
      lexicon.has(word[1] + '-' + ending[1]) ||
      peer.items.length !== 3 ||
      lead.items.length !== 3 ||
      tail.items.length !== 1 ||
      [peer, lead, tail].some(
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
    const selected = [peer, lead, tail]
    const page = pages[lead.fragments[0].page - 1]
    if (!page || page.rotation || selected.some((unit) => unit.fragments[0].page !== page.page))
      continue
    const rows = selected.flatMap((unit) => nativeReferenceItems(unit, pages))
    const keys = selected.flatMap((unit) => unit.items)
    const strings = selected.flatMap((unit) => unit.originalStrings)
    const start = Number(keys[0].split(':')[1])
    if (
      rows.length !== 7 ||
      rows.some(
        (row, at) =>
          !nativeHorizontalSourceItem(row) ||
          row.str !== strings[at] ||
          keys[at] !== `${page.page}:${start + at}` ||
          row.hasEOL !== at < rows.length - 1
      )
    )
      continue
    const [peerStart, peerBody, peerEnd, leadStart, leadBody, leadEnd, tailRow] = rows
    const size = peerStart.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const near = (first: number, second: number): boolean => Math.abs(first - second) < size * 0.04
    const pitch = y(peerStart) - y(peerBody)
    const indent = x(peerBody) - x(peerStart)
    const right = x(peerStart) + peerStart.width
    if (
      pitch < size ||
      pitch > size * 1.25 ||
      y(peerEnd) - y(leadStart) < pitch * 1.2 ||
      y(peerEnd) - y(leadStart) > pitch * 1.65 ||
      rows.some((row) => row.fontName !== peerStart.fontName || !near(row.height, size)) ||
      !near(x(peerStart), x(leadStart)) ||
      !near(peerStart.width, leadStart.width) ||
      indent < size ||
      indent > size * 1.6 ||
      ![peerEnd, leadBody, leadEnd, tailRow].every((row) => near(x(peerBody), x(row))) ||
      ![peerBody, leadBody, leadEnd].every((row) => near(right, x(row) + row.width)) ||
      !near(y(peerBody) - y(peerEnd), pitch) ||
      !near(y(leadStart) - y(leadBody), pitch) ||
      !near(y(leadBody) - y(leadEnd), pitch) ||
      !near(y(leadEnd) - y(tailRow), pitch) ||
      tailRow.width > peerBody.width * 0.4
    )
      continue
    lead.source = joinCaptionLines([lead.source, tail.source], lexicon)
    lead.items.push(...tail.items)
    lead.originalStrings.push(...tail.originalStrings)
    lead.fragments.push(...tail.fragments)
    units.splice(index + 1, 1)
  }
}

// Consecutive hanging items witness a word that wraps inside the preceding item.
export function joinNativeParenthesizedListWordTails(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let index = 0; index + 2 < units.length; index++) {
    const [lead, tail, next] = units.slice(index, index + 3)
    const marker = /^([1-9]\d?)\) \p{Lu}/u.exec(lead.source)
    const prefix = /\b([A-Za-z]{3,})-$/u.exec(lead.source)?.[1]?.toLowerCase()
    const suffix = /^([a-z]{3,})(?= )/u.exec(tail.source)?.[1]
    if (
      !marker ||
      !prefix ||
      !suffix ||
      !next.source.startsWith(`${Number(marker[1]) + 1}) `) ||
      !terminal(tail.source) ||
      !(lexicon.has(prefix + suffix) || lexicon.has(prefix + '-' + suffix)) ||
      [lead, tail, next].some(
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
    const page = pages[lead.fragments[0].page - 1]
    if (!page || page.rotation || [tail, next].some((unit) => unit.fragments[0].page !== page.page))
      continue
    const headItems = nativeReferenceItems(lead, pages),
      tailItems = nativeReferenceItems(tail, pages),
      [first] = headItems,
      [follow] = tailItems,
      [peer] = nativeReferenceItems(next, pages)
    const lastHead = headItems.at(-1)
    const items = [...headItems, ...tailItems]
    const strings = [...lead.originalStrings, ...tail.originalStrings]
    const start = page.items.indexOf(first),
      end = page.items.indexOf(peer)
    if (
      !first ||
      !lastHead?.hasEOL ||
      !follow ||
      !peer ||
      start < 0 ||
      end <= start ||
      page.items.indexOf(lastHead) + 1 !== page.items.indexOf(follow)
    )
      continue
    const expected = page.items.slice(start, end).filter((item) => item.str.trim())
    if (
      items.length !== expected.length ||
      items.length !== strings.length ||
      items.some((item, at) => item !== expected[at] || item.str !== strings[at]) ||
      ![...items, peer].every(
        (part) =>
          nativeHorizontalSourceItem(part) &&
          part.fontName === first.fontName &&
          part.height === first.height
      )
    )
      continue
    const h = first.height
    const x = (part: PdfLayoutTextItem): number => part.transform[4]
    const y = (part: PdfLayoutTextItem): number => part.transform[5]
    const rows = [...Map.groupBy(items, y).values()]
    if (rows.length < 3) continue
    const pitch = y(first) - y(rows[1][0]),
      indent = x(rows[1][0]) - x(first),
      right = x(rows[0].at(-1)!) + rows[0].at(-1)!.width
    const near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.08
    if (
      pitch < h * 1.1 ||
      pitch > h * 1.3 ||
      indent < h ||
      indent > h * 1.6 ||
      !near(x(first), x(peer)) ||
      !near(x(peer) + peer.width, right) ||
      !near(y(first) - y(peer), pitch * rows.length) ||
      rows.some((row, n) => {
        const last = row.at(-1)!
        return (
          !last.hasEOL ||
          !near(y(first) - y(row[0]), pitch * n) ||
          !near(x(row[0]), n ? x(first) + indent : x(first)) ||
          (n < rows.length - 1
            ? !near(x(last) + last.width, right)
            : x(last) + last.width > x(follow) + (right - x(follow)) * 0.6)
        )
      })
    )
      continue
    lead.source = joinCaptionLines([lead.source, tail.source], lexicon)
    lead.items.push(...tail.items)
    lead.originalStrings.push(...tail.originalStrings)
    lead.fragments.push(...tail.fragments)
    lead.risks = [...new Set([...lead.risks, ...tail.risks])]
    units.splice(index + 1, 1)
  }
}

// A lettered list can continue a hyphenated word and a short final line before its next marker.
export function joinNativeLetteredListWrap(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let index = 0; index + 3 < units.length; index++) {
    const [head, body, end, next] = units.slice(index, index + 4)
    const split = /\b([a-z]{3,})-$/u.exec(head.source)
    const continuation = /^([a-z]{3,}): [^(]+\. \(c\) .+\. \(d\) /u.exec(body.source)
    if (
      !/^\(a\) .+\. \(b\) /u.test(head.source) ||
      !split ||
      !continuation ||
      terminal(body.source) ||
      !/^[a-z]{4,16}\.$/u.test(end.source) ||
      !/^\(e\) [A-Z]/u.test(next.source) ||
      head.items.length !== 2 ||
      end.items.length !== 1 ||
      [head, body, end, next].some(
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
    const joined = split[1] + continuation[1]
    if (
      lexicon.has(split[1] + '-' + continuation[1]) ||
      !(lexicon.has(joined) || (joined.endsWith('es') && lexicon.has(joined.slice(0, -2) + 'ion')))
    )
      continue
    const page = pages[head.fragments[0].page - 1]
    if (
      !page ||
      page.rotation ||
      [head, body, end, next].some((unit) => unit.fragments[0].page !== page.page)
    )
      continue
    const selected = [head, body, end]
    const groups = selected.map((unit) => nativeReferenceItems(unit, pages))
    const originals = groups.flat()
    const strings = selected.flatMap((unit) => unit.originalStrings)
    const [first, lead, follow] = originals
    const last = originals.at(-1)
    const before = originals.at(-2)
    const [peer] = nativeReferenceItems(next, pages)
    if (!first || !lead || !follow || !last || !before || !peer) continue
    const start = page.items.indexOf(first)
    const finish = page.items.indexOf(peer)
    const expected = page.items.slice(start, finish).filter((item) => item.str.trim())
    if (
      selected.some((unit, slot) => groups[slot].length !== unit.items.length) ||
      originals.some((item, slot) => item.str !== strings[slot]) ||
      ![...originals, peer].every(nativeHorizontalSourceItem) ||
      originals.length !== expected.length ||
      expected.some((item, slot) => item !== originals[slot]) ||
      page.items[page.items.indexOf(lead) + 1] !== follow ||
      page.items[page.items.indexOf(before) + 1] !== last
    )
      continue
    const lines = originals.filter(
      (part, slot) => !slot || originals[slot - 1].transform[5] > part.transform[5]
    )
    const [firstRow, secondRow, continuedRow, thirdItem, fourthItem, finalRow] = lines
    const height = lead.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const near = (a: number, b: number): boolean => Math.abs(a - b) < height * 0.15
    const pitch = y(first) - y(lead)
    if (
      lines.length !== 6 ||
      !thirdItem.str.startsWith('(c) ') ||
      !fourthItem.str.startsWith('(d) ') ||
      !lead.hasEOL ||
      !before.hasEOL ||
      !last.hasEOL ||
      pitch < height * 1.1 ||
      pitch > height * 1.3 ||
      [...lines, peer].some(
        (item, slot) =>
          item.fontName !== lead.fontName ||
          !near(item.height, height) ||
          (slot > 0 && !near(y(lines[slot - 1]) - y(item), pitch))
      ) ||
      ![firstRow, thirdItem, fourthItem, peer].every((item) => near(x(item), x(secondRow))) ||
      !near(x(continuedRow), x(finalRow)) ||
      x(continuedRow) - x(secondRow) < height * 1.6 ||
      x(continuedRow) - x(secondRow) > height * 2 ||
      !near(x(lead) + lead.width, x(before) + before.width) ||
      lead.width < page.width * 0.68 ||
      last.width > height * 5
    )
      continue
    const merged = joinCaptionLines([head.source, body.source, end.source], new Set([joined]))
    head.source = merged
    head.items.push(...body.items, ...end.items)
    head.originalStrings.push(...body.originalStrings, ...end.originalStrings)
    head.fragments.push(...body.fragments, ...end.fragments)
    units.splice(index + 1, 2)
  }
}

// A complete neighboring bullet independently proves a fused marker's hanging wrap.
export function joinNativeFusedBulletTail(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>,
  bodyFont: number
): void {
  const counts = new Map<string, number>()
  for (const unit of units)
    for (const key of unit.items) counts.set(key, (counts.get(key) ?? 0) + 1)
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, tail, peer] = units.slice(at, at + 3)
    if (
      [head, tail, peer].some(
        (u) =>
          u.sourceOnly ||
          u.preserve ||
          u.figure ||
          u.referenceBoundary ||
          u.fragments.length !== 1 ||
          u.risks.some((r) => r !== 'possible-continuation')
      ) ||
      head.items.length !== 1 ||
      tail.items.length !== 1 ||
      peer.items.length !== 3 ||
      head.originalStrings.length !== 1 ||
      tail.originalStrings.length !== 1 ||
      peer.originalStrings.length !== 3 ||
      !/^[•●▪] [A-Z]/u.test(head.source) ||
      wordCount(head.source) < 8 ||
      terminal(head.source) ||
      !/^[a-z]/u.test(tail.source) ||
      wordCount(tail.source) < 3 ||
      !terminal(tail.source) ||
      !peer.source.startsWith(head.source.slice(0, 2)) ||
      !terminal(peer.source)
    )
      continue
    const page = pages.find((p) => p.page === head.fragments[0].page),
      layout = layouts.find((p) => p.page === head.fragments[0].page)
    if (
      !page ||
      !layout ||
      page.rotation !== 0 ||
      [tail, peer].some((u) => u.fragments[0].page !== page.page)
    )
      continue
    const selected = [head, tail, peer],
      keys = selected.flatMap((u) => u.items),
      indices = keys.map((k) => Number(k.split(':')[1])),
      parts = indices.map((n) => page.items[n]),
      strings = selected.flatMap((u) => u.originalStrings)
    if (
      keys.some(
        (key, n) =>
          !Number.isSafeInteger(indices[n]) ||
          indices[n] < 0 ||
          key !== `${page.page}:${indices[n]}` ||
          counts.get(key) !== 1 ||
          (n > 0 && indices[n] !== indices[n - 1] + 1)
      ) ||
      parts.some(
        (i, n) =>
          !i ||
          !nativeContentsUpright(i) ||
          i.str !== strings[n] ||
          !i.hasEOL ||
          !Number.isFinite(i.fontAscent) ||
          !Number.isFinite(i.fontDescent) ||
          !/^[•●▪A-Za-z0-9 ,.'’()–‐-]+$/u.test(i.str)
      ) ||
      layout.blocks.some(
        (b) => (b.sourceOnly || b.preserve || b.tableCell) && b.items.some((k) => keys.includes(k))
      )
    )
      continue
    const [first, last, peerHead, peerMiddle, peerEnd] = parts,
      h = first.height,
      same = (a: number, b: number, f = 0.05): boolean => Math.abs(a - b) < h * f,
      pitch = first.transform[5] - last.transform[5],
      indent = last.transform[4] - first.transform[4]
    if (
      head.source !== first.str ||
      tail.source !== last.str ||
      parts.some(
        (i) =>
          i.fontName !== first.fontName ||
          !same(i.height, h, 0.02) ||
          i.fontAscent !== first.fontAscent ||
          i.fontDescent !== first.fontDescent
      ) ||
      Math.abs(h - bodyFont) > h * 0.06 ||
      pitch < h * 0.9 ||
      pitch > h * 1.5 ||
      indent < h * 0.6 ||
      indent > h * 1.4 ||
      !/^[•●▪] [A-Z]/u.test(peerHead.str) ||
      !/^[a-z]/u.test(peerMiddle.str) ||
      !/^[a-z]/u.test(peerEnd.str) ||
      !same(first.transform[4], peerHead.transform[4]) ||
      ![peerMiddle, peerEnd].every((i) => same(i.transform[4], last.transform[4])) ||
      !same(peerHead.transform[5] - peerMiddle.transform[5], pitch) ||
      !same(peerMiddle.transform[5] - peerEnd.transform[5], pitch) ||
      !same(first.transform[4] + first.width, peerHead.transform[4] + peerHead.width) ||
      !same(first.transform[4] + first.width, peerMiddle.transform[4] + peerMiddle.width) ||
      last.width >= peerHead.width ||
      peerEnd.width >= peerMiddle.width ||
      last.transform[5] - peerHead.transform[5] <= pitch ||
      last.transform[5] - peerHead.transform[5] > pitch * 2
    )
      continue
    if (
      parts.some((i) => {
        const domain = nativeProseProofDomain([i])
        return (
          !domain ||
          domain.x < 0 ||
          domain.right > page.width ||
          domain.y < 0 ||
          domain.bottom > page.height ||
          page.items.some((other) => !parts.includes(other) && nativeProseRowOverlap(other, domain))
        )
      })
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 1, 1)
  }
}

// A wrapped list item can end with an acronym definition classified as a formula.
// Require the spelled-out initials and a second bullet with the same native wrap.
export function joinNativeBulletTails(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: Set<string>
): void {
  const counts = new Map<string, number>()
  for (const unit of units)
    for (const key of unit.items) counts.set(key, (counts.get(key) ?? 0) + 1)
  for (let at = 0; at < units.length - 2; at++) {
    const first = units[at],
      tail = units[at + 1],
      next = units[at + 2]
    const acronymTail =
      tail.kind === 'heading-candidate' && tail.sourceOnly && tail.preserve === 'formula'
    const definition = acronymTail && /^([a-z]{4,}) \(([A-Z]{2})\)$/u.exec(tail.source)
    const headWord = definition && / ([a-z]{4,})$/u.exec(first.source)
    if (
      [first, tail, next].some(
        (unit) =>
          ((!acronymTail || unit !== tail) && (unit.sourceOnly || unit.preserve)) ||
          unit.fragments.length !== 1 ||
          unit.risks.some(
            (risk) =>
              risk !== 'possible-continuation' &&
              !(acronymTail && unit === next && risk === 'ambiguous-line-hyphen')
          )
      ) ||
      first.items.length !== 2 ||
      tail.items.length !== 1 ||
      next.items.length !== (acronymTail ? 3 : 2) ||
      terminal(first.source) ||
      (acronymTail
        ? !definition ||
          !headWord ||
          definition[2] !== (headWord[1][0] + definition[1][0]).toUpperCase()
        : !/^[\p{Ll}][\p{L}’'-]{2,}[.!?]$/u.test(tail.source))
    )
      continue
    const page = pages.find((p) => p.page === first.fragments[0].page)
    if (!page || page.rotation !== 0 || [tail, next].some((u) => u.fragments[0].page !== page.page))
      continue
    const selected = [first, tail, next],
      keys = selected.flatMap((u) => u.items),
      indices = keys.map((key) => Number(key.split(':')[1])),
      parts = indices.map((index) => page.items[index]),
      strings = selected.flatMap((u) => u.originalStrings)
    if (
      keys.some(
        (key, n) =>
          key !== `${page.page}:${indices[n]}` ||
          counts.get(key) !== 1 ||
          !Number.isSafeInteger(indices[n]) ||
          indices[n] < 0 ||
          (n > 0 && indices[n] <= indices[n - 1])
      ) ||
      parts.some(
        (part, n) =>
          !part ||
          part.str !== strings[n] ||
          !part.fontName ||
          part.dir !== 'ltr' ||
          part.fontVertical ||
          part.width <= 0 ||
          part.height <= 0 ||
          part.transform.length !== 6 ||
          ![part.width, part.height, ...part.transform].every(Number.isFinite) ||
          part.transform[0] !== part.height ||
          part.transform[3] !== part.height ||
          part.transform[1] !== 0 ||
          part.transform[2] !== 0
      )
    )
      continue
    const [marker, body, ending, peerMarker, peerBody, peerEnding] = parts,
      h = body.height,
      x = marker.transform[4],
      bodyX = body.transform[4],
      tailX = ending.transform[4],
      pitch = body.transform[5] - ending.transform[5],
      nextPitch = ending.transform[5] - peerBody.transform[5]
    if (
      !/^[•●▪–−-]$/u.test(marker.str) ||
      marker.str !== peerMarker.str ||
      marker.fontName !== peerMarker.fontName ||
      marker.fontName === body.fontName ||
      body.fontName !== ending.fontName ||
      body.fontName !== peerBody.fontName ||
      wordCount(body.str) < 6 ||
      wordCount(peerBody.str) < 6 ||
      symbolicExpression(body.str) ||
      symbolicExpression(peerBody.str) ||
      parts.some((part) => Math.abs(part.height - h) > h * 0.01) ||
      Math.abs(marker.transform[5] - body.transform[5]) > h * 0.01 ||
      Math.abs(peerMarker.transform[5] - peerBody.transform[5]) > h * 0.01 ||
      Math.abs(peerMarker.transform[4] - x) > h * 0.05 ||
      Math.abs(peerBody.transform[4] - bodyX) > h * 0.05 ||
      bodyX < x + marker.width ||
      bodyX - x > h * 2 ||
      ending.width >= h * (acronymTail ? 8 : 4) ||
      ending.transform[4] + ending.width >
        Math.min(body.transform[4] + body.width, peerBody.transform[4] + peerBody.width) ||
      pitch < h * 0.75 ||
      pitch > h * 1.7
    )
      continue
    if (acronymTail) {
      if (
        !peerEnding ||
        !body.hasEOL ||
        !peerBody.hasEOL ||
        !headWord ||
        !body.str.endsWith(headWord[0]) ||
        ending.str !== tail.source ||
        !/^[a-z]/u.test(peerEnding.str) ||
        wordCount(peerEnding.str) < 3 ||
        symbolicExpression(peerEnding.str) ||
        peerEnding.fontName !== body.fontName ||
        peerEnding.width > peerBody.width ||
        Math.abs(tailX - bodyX) > h * 0.05 ||
        Math.abs(peerEnding.transform[4] - bodyX) > h * 0.05 ||
        Math.abs(peerBody.transform[5] - peerEnding.transform[5] - pitch) > h * 0.1 ||
        Math.abs(body.width - peerBody.width) > h ||
        nextPitch <= pitch ||
        nextPitch - pitch > h * 0.5
      )
        continue
    } else if (
      tailX < x ||
      tailX > bodyX ||
      nextPitch < h * 0.75 ||
      Math.abs(nextPitch - pitch) > h * 0.15
    )
      continue
    const owned = new Set(indices),
      right = Math.max(bodyX + body.width, peerBody.transform[4] + peerBody.width),
      lastBaseline = (peerEnding ?? peerBody).transform[5]
    if (
      page.items.some((item, index) => {
        if (!item.str.trim() || owned.has(index)) return false
        if (index > indices[0] && index < indices.at(-1)!) return true
        if (
          item.transform.length !== 6 ||
          ![item.width, item.height, ...item.transform].every(Number.isFinite) ||
          item.width <= 0 ||
          item.height <= 0
        )
          return true
        return (
          item.transform[4] < right &&
          item.transform[4] + item.width > x &&
          item.transform[5] >= lastBaseline - h * 0.1 &&
          item.transform[5] <= body.transform[5] + h * 0.1
        )
      })
    )
      continue
    first.source = joinCaptionLines([first.source, tail.source], lexicon)
    first.items.push(...tail.items)
    first.originalStrings.push(...tail.originalStrings)
    first.fragments.push(...tail.fragments)
    first.risks = [...new Set([...first.risks, ...tail.risks])].filter(
      (risk) => risk !== 'possible-continuation'
    )
    units.splice(at + 1, 1)
  }
}

// Some centered bibliographies start with one hanging journal entry per column.
export function nativePairedHangingJournals(
  unit: LayoutUnit,
  heading: LayoutUnit,
  pages: PdfLayoutPage[]
): boolean {
  const journal = /^\p{Lu}[\p{L}’& -]{5,55}, \d{1,5}, [A-Z]?\d{1,6}$/u
  if (
    unit.sourceOnly ||
    unit.preserve ||
    unit.risks.length ||
    !journal.test(unit.source) ||
    !/^References$/iu.test(heading.source) ||
    [heading, unit].some((owner) => owner.items.length !== 1 || owner.fragments.length !== 1)
  )
    return false
  const page = pages[heading.fragments[0].page - 1]
  if (!page || page.rotation || unit.fragments[0].page !== page.page) return false
  const [title] = nativeReferenceItems(heading, pages)
  const [tail] = nativeReferenceItems(unit, pages)
  if (!title || !tail) return false
  const [left, leftJournal, right, rightJournal] = page.items
    .slice(page.items.indexOf(title) + 1)
    .filter((item) => item.str.trim())
  const lead = /^\p{Lu}[\p{L}’'-]+, (?:\p{Lu}\. ?)+, .+\b(?:19|20)\d{2}[a-z]?, The$/u
  if (
    !left ||
    leftJournal !== tail ||
    !right ||
    !rightJournal ||
    !nativeReferenceText([title, left, tail, right, rightJournal]) ||
    title.str !== heading.source ||
    tail.str !== unit.source ||
    !lead.test(left.str) ||
    !lead.test(right.str) ||
    !journal.test(rightJournal.str) ||
    !left.hasEOL ||
    !right.hasEOL
  )
    return false
  const size = left.height
  const center = page.width / 2
  const [leftX, y] = left.transform.slice(4)
  const [tailX, tailY] = tail.transform.slice(4)
  const [rightX, rightY] = right.transform.slice(4)
  const [peerX, peerY] = rightJournal.transform.slice(4)
  return (
    Math.abs(title.transform[4] + title.width / 2 - center) < size * 0.08 &&
    title.height > size &&
    title.transform[5] - y > size &&
    title.transform[5] - y < size * 3 &&
    [tail, right, rightJournal].every(
      (item) => item.height === size && item.fontName === left.fontName
    ) &&
    leftX + left.width < center &&
    rightX > center &&
    tailX + tail.width < leftX + left.width &&
    peerX + rightJournal.width < rightX + right.width &&
    tailX - leftX > size * 0.8 &&
    tailX - leftX < size * 1.3 &&
    Math.abs(tailX - leftX - peerX + rightX) < size * 0.05 &&
    Math.abs(y - rightY) < size * 0.05 &&
    Math.abs(tailY - peerY) < size * 0.05 &&
    y - tailY > size &&
    y - tailY < size * 3
  )
}

// A short hanging publication locator can fall entirely left of a centered heading.
export function nativeHangingPublicationLocator(
  unit: LayoutUnit,
  entry: LayoutUnit | undefined,
  heading: LayoutUnit,
  pages: PdfLayoutPage[]
): boolean {
  const locator = /^\p{Lu}[\p{L} .-]{5,55}, ((?:19|20)\d{2})-[A-Z]\d{1,5}$/u.exec(unit.source)
  if (
    !locator ||
    unit.sourceOnly ||
    unit.preserve ||
    unit.risks.length ||
    entry?.preserve !== 'reference' ||
    !/^\p{Lu}[\p{L}’'-]+ (?:\p{Lu}\. ?)+, .+\b(?:19|20)\d{2}, \p{Lu}[\p{L} .-]+$/u.test(
      entry.source
    ) ||
    !entry.source.includes(` ${locator[1]}, `) ||
    !/^References$/iu.test(heading.source)
  )
    return false
  const page = pages[unit.fragments[0].page - 1]
  if (
    !page ||
    page.rotation !== 0 ||
    [unit, entry, heading].some(
      (part) =>
        part.fragments.length !== 1 ||
        part.fragments[0].page !== page.page ||
        part.items.length !== 1
    )
  )
    return false
  const [title] = nativeReferenceItems(heading, pages),
    [start] = nativeReferenceItems(entry, pages),
    [tail] = nativeReferenceItems(unit, pages)
  if (!title || !start || !tail || !nativeReferenceText([title, start, tail])) return false
  const [x, y] = start.transform.slice(4),
    [tailX, tailY] = tail.transform.slice(4),
    size = start.height
  return (
    title.str === heading.source &&
    start.str === entry.source &&
    tail.str === unit.source &&
    Math.abs(title.transform[4] + title.width / 2 - page.width / 2) < size * 0.05 &&
    title.height > size &&
    title.transform[5] - y > size &&
    title.transform[5] - y < size * 3 &&
    start.hasEOL === true &&
    tail.fontName === start.fontName &&
    tail.height === size &&
    y - tailY > size &&
    y - tailY < size * 1.6 &&
    tailX - x > size * 0.8 &&
    tailX - x < size * 1.3 &&
    x + start.width < page.width / 2 &&
    tailX + tail.width < x + start.width &&
    page.items.slice(page.items.indexOf(start) + 1).find((item) => item.str.trim()) === tail &&
    page.items.some(
      (peer) =>
        peer.fontName === start.fontName &&
        peer.height === size &&
        peer.transform[4] > page.width / 2 &&
        Math.abs(peer.transform[5] - y) < size * 0.05 &&
        /^\p{Lu}[\p{L}’'-]+, .+\b(?:19|20)\d{2}, [\p{L}.& ]+, \d+, \d+$/u.test(peer.str) &&
        nativeReferenceText([peer])
    )
  )
}
