import type { PdfLayoutPage, PdfLayoutTextItem, PdfTranslationLayout } from '../layout/layout.js'
import {
  appendLayoutUnitText,
  nativeHorizontalSourceItem,
  nativeProseProofDomain,
  nativeProseRowOverlap,
  nativeReferenceText,
  nativeOrderedRows
} from '../layout/evidence.js'
import { isPdfTranslationCaption, terminal } from '../layout/text.js'

type LayoutUnit = PdfTranslationLayout['units'][number]

function readCaptionSource(
  units: LayoutUnit[],
  page: PdfLayoutPage
): { indices: number[]; items: PdfLayoutTextItem[] } | undefined {
  const indices = units.flatMap((unit) => unit.items.map((key) => Number(key.split(':')[1])))
  if (indices.some((index, n) => n > 0 && index <= indices[n - 1])) return
  return { indices, items: indices.map((index) => page.items[index]) }
}

function canJoinCaptionUnit(unit: LayoutUnit): boolean {
  return (
    !unit.sourceOnly &&
    !unit.preserve &&
    unit.risks.every((risk) => risk === 'possible-continuation')
  )
}

export function joinCenteredFigureCaptions(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  // Each pass sees the units merged by the preceding one.
  joinNativeCenteredCaptionTails(units, pages)
  joinNativeCenteredFigureCaptions(units, pages)
  joinNativeCenteredCaptionsBeforeHeading(units, pages)
}

// The native page boundary or consecutive figure numbers corroborate a caption ending.
// Keep both native regions for the writer, with one complete source sentence.
function joinNativeCenteredCaptionTails(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const pairs = units.flatMap((head, index) => {
    const tail = units[index + 1],
      first = head.fragments[0],
      end = tail?.fragments[0],
      passiveLead = /^FIG\. ([1-9]\d*): .+\b(?:is|are|was|were)$/u.exec(head.source),
      passivePhrase =
        Boolean(passiveLead) && /^[a-z]{3,}ed(?: [a-z-]+){2,8}\.$/u.test(tail?.source ?? ''),
      label = passivePhrase ? passiveLead : /^Fig(?:ure|\.) ([1-9]\d*)[.:] /u.exec(head.source),
      terminalPhrase =
        /\b(?:in|over|within) the [a-z]{3,}$/u.test(head.source) &&
        /^[a-z]{3,} [a-z]{3,}$/u.test(tail?.source ?? '')
    const coordinated =
      /\band the$/u.test(head.source) && /^(?:[a-z-]+ ){3,7}[a-z-]+\.$/u.test(tail?.source ?? '')
    const parenthesized =
      /\. The [A-Za-z][A-Za-z0-9-]*\([a-z-]{3,}\)$/u.test(head.source) &&
      /^[a-z]{3,}s [a-z]{3,}(?: [A-Za-z-]+){2,12}\.$/u.test(tail?.source ?? '')
    const enumeratedSubject =
      /^Fig(?:ure|\.) [1-9]\d*: \p{Lu}\p{Ll}{2,}ing [^,.!?]{5,60}, \p{Ll}{2,}ing [^,.!?]{5,60}, \p{Ll}{2,}ing [^,.!?]{5,60}$/u.test(
        head.source
      ) &&
      /^to [a-z]{3,}(?: [a-z]{2,}){3,14} (?:is|are) (?:an?|the) [^.!?]{12,80}\.$/u.test(
        tail?.source ?? ''
      )
    const shortEnding =
      /\b(?:different|various)$/u.test(head.source) &&
      /^[a-z]+(?: [a-z-]+){1,3}\.$/u.test(tail?.source ?? '')
    const witnessedEnding =
      passivePhrase || terminalPhrase || coordinated || parenthesized || enumeratedSubject
    const styledSeries =
      !witnessedEnding &&
      !shortEnding &&
      label?.[0].startsWith('Figure ') &&
      !terminal(head.source) &&
      /^[a-z][\p{L}\p{N}-]*(?: [\p{L}\p{N}-]+){0,7}\.$/u.test(tail?.source ?? '')
    const styledLabel = terminalPhrase || parenthesized
    if (
      !label ||
      !isPdfTranslationCaption(head.source) ||
      !tail ||
      (!witnessedEnding && !shortEnding && !styledSeries) ||
      [head, tail].some((unit) => !canJoinCaptionUnit(unit) || unit.fragments.length !== 1) ||
      first.page !== end.page
    )
      return []
    const page = pages[first.page - 1],
      rect = first.rect,
      next = end.rect,
      h = rect.font
    if (
      !page ||
      page.rotation !== 0 ||
      rect.right - rect.x < page.width * 0.25 ||
      next.right - next.x >
        (rect.right - rect.x) *
          (enumeratedSubject
            ? 0.8
            : parenthesized || passivePhrase || styledSeries
              ? 0.72
              : terminalPhrase || coordinated
                ? 0.36
                : 0.3) ||
      Math.abs(rect.x + rect.right - next.x - next.right) > h * 0.12 ||
      next.y - rect.y < h * (terminalPhrase ? 1.4 : 1) ||
      next.y - rect.y > h * (terminalPhrase ? 1.6 : 1.4)
    )
      return []
    const source = readCaptionSource([head, tail], page)
    if (!source) return []
    const { indices: items, items: native } = source,
      at = head.items.length,
      anchor = native[styledSeries ? 3 : styledLabel ? 1 : 0],
      last = native[at],
      section =
        coordinated || parenthesized || enumeratedSubject
          ? page.items.slice(items[at] + 1).find((item) => item.str.trim())
          : undefined
    if (coordinated || parenthesized || enumeratedSubject) {
      if (
        !last ||
        !section ||
        !nativeHorizontalSourceItem(section) ||
        section.transform[4] >= rect.x
      )
        return []
      const gap = last.transform[5] - section.transform[5]
      if (enumeratedSubject || parenthesized) {
        if (gap < h * 2 || gap > h * 3) return []
      }
      if (enumeratedSubject) {
        if (at !== 1 || tail.items.length !== 1 || items[at] !== items[0] + 2) return []
        const lineBreak = page.items[items[at] - 1]
        if (
          !lineBreak?.hasEOL ||
          lineBreak.str.trim() !== '' ||
          lineBreak.width !== 0 ||
          lineBreak.height !== 0
        )
          return []
        if (
          Math.abs(rect.x + rect.right - page.width) > h * 0.12 ||
          section.transform[4] + section.width <= rect.right
        )
          return []
        if (
          section.fontName === anchor.fontName ||
          section.height <= h * 1.15 ||
          section.height >= h * 1.35
        )
          return []
      }
      if (coordinated) {
        if (
          at !== 1 ||
          tail.items.length !== 1 ||
          anchor?.str.trim() !== head.source ||
          !anchor.hasEOL ||
          last?.str.trim() !== tail.source
        )
          return []
        if (
          Math.abs(rect.x + rect.right - page.width) > h * 0.1 ||
          rect.right - rect.x < page.width * 0.6
        )
          return []
        if (
          !/^Acknowledg(?:e)?ments?\.?$/u.test(section.str) ||
          section.fontName === anchor.fontName ||
          gap < h * 1.8 ||
          gap > h * 2.8
        )
          return []
      }
      if (parenthesized) {
        if (
          !anchor?.hasEOL ||
          section.fontName !== anchor.fontName ||
          section.height <= h * 1.05 ||
          section.height >= h * 1.2 ||
          rect.x - section.transform[4] > h
        )
          return []
        // A wider body row corroborates the shorter centered caption row.
        if (
          !page.items.some(
            (item) =>
              nativeHorizontalSourceItem(item) &&
              item.fontName === section.fontName &&
              item.height === section.height &&
              Math.abs(item.transform[5] - section.transform[5]) < h * 0.02 &&
              item.transform[4] + item.width >= rect.right &&
              Math.abs(
                section.transform[4] + item.transform[4] + item.width - rect.x - rect.right
              ) <
                h * 0.12
          )
        )
          return []
      }
    }
    if (
      styledLabel &&
      (at !== 2 ||
        tail.items.length !== 1 ||
        native[0]?.str !== label[0].trimEnd() ||
        native[0].fontName === anchor?.fontName)
    )
      return []
    if (terminalPhrase && page.items.slice(items.at(-1)! + 1).some((item) => item.str.trim()))
      return []
    if (styledSeries) {
      if (
        at < 4 ||
        native[0]?.str !== 'Figure' ||
        native[1]?.str !== label[1] ||
        native[2]?.str !== '.' ||
        native.at(-1)?.str !== '.'
      )
        return []
      const labelFont = native[0].fontName
      if (
        !labelFont ||
        labelFont !== native[1].fontName ||
        labelFont !== native[2].fontName ||
        labelFont === anchor?.fontName
      )
        return []
      const lineBreak = page.items[items[at] - 1]
      if (items[at] !== items[at - 1] + 2 || !lineBreak?.hasEOL || lineBreak.str.trim()) return []
      if (
        page.items.slice(items[0], items.at(-1)! + 1).filter((item) => item.str.trim()).length !==
        native.length
      )
        return []
    }
    if (
      native.some(
        (item, n) =>
          !nativeHorizontalSourceItem(item) ||
          (!(styledLabel && n === 0) &&
            !(styledSeries && n < 3) &&
            item.fontName !== anchor.fontName) ||
          item.height !== anchor.height ||
          Math.abs(item.transform[5] - (n < at ? anchor : last).transform[5]) > h * 0.02
      )
    )
      return []
    if (page.items.slice(items[at - 1] + 1, items[at]).some((item) => item.str.trim())) return []
    if (passivePhrase) {
      // A centered, separately styled lettered heading anchors both caption rows to one rail.
      const [marker, heading] = page.items.slice(items[at] + 1).filter((item) => item.str.trim())
      const domain = nativeProseProofDomain(native)
      if (
        at !== 1 ||
        tail.items.length !== 1 ||
        items[at] !== items[0] + 1 ||
        !anchor.hasEOL ||
        anchor.str.trim() !== head.source ||
        last.str.trim() !== tail.source ||
        !domain ||
        !marker ||
        !heading ||
        ![marker, heading].every(nativeHorizontalSourceItem) ||
        !/^[A-Z]\.$/u.test(marker.str) ||
        !/^\p{Lu}[\p{L}-]+(?: [\p{L}-]+){1,5}$/u.test(heading.str) ||
        marker.fontName !== heading.fontName ||
        marker.fontName === anchor.fontName ||
        marker.height !== heading.height ||
        heading.height < h * 0.8 ||
        heading.height >= h ||
        Math.abs(marker.transform[5] - heading.transform[5]) > h * 0.02 ||
        heading.transform[4] < marker.transform[4] + marker.width ||
        last.transform[5] - heading.transform[5] < h * 3 ||
        last.transform[5] - heading.transform[5] > h * 5 ||
        Math.abs(marker.transform[4] + heading.transform[4] + heading.width - rect.x - rect.right) >
          h * 0.12 ||
        page.items.some(
          (item, index) => !items.includes(index) && nativeProseRowOverlap(item, domain)
        )
      )
        return []
    }
    return [
      {
        head,
        tail,
        page: first.page,
        number: Number(label[1]),
        font: anchor.fontName,
        styledSeries: Boolean(styledSeries),
        labelFont: native[0].fontName,
        size: h,
        witnessedEnding
      }
    ]
  })
  const confirmed = new Set(pairs.filter((pair) => pair.witnessedEnding)),
    repeated = pairs.filter((pair) => !pair.witnessedEnding && !pair.styledSeries)
  for (let index = 0; index + 2 < repeated.length; index++) {
    const a = repeated[index],
      run = repeated.slice(index, index + 3)
    if (
      run.every(
        (p, n) =>
          p.number === a.number + n &&
          p.page >= a.page &&
          p.page <= a.page + 1 &&
          p.tail.source === a.tail.source &&
          p.font === a.font
      )
    )
      for (const pair of run) confirmed.add(pair)
  }
  const styled = pairs.filter((pair) => pair.styledSeries)
  for (let index = 0; index + 3 < styled.length; index++) {
    const run = styled.slice(index, index + 4),
      first = run[0]
    if (
      run.every(
        (pair, n) =>
          pair.number === first.number + n &&
          pair.page >= first.page &&
          pair.page <= first.page + 1 &&
          pair.labelFont === first.labelFont &&
          pair.font === first.font &&
          pair.size === first.size
      )
    )
      for (const pair of run) confirmed.add(pair)
  }
  for (const { head, tail } of confirmed) {
    appendLayoutUnitText(head, tail)
    units.splice(units.indexOf(tail), 1)
  }
}

// Same-pitch centered caption rows with one body face can end above a centered section heading.
function joinNativeCenteredCaptionsBeforeHeading(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const head = units[at],
      anchor = /^Figure [1-9]\d{0,2}:/u.exec(head.source)?.[0],
      pageNumber = head.fragments[0]?.page,
      page = pages[pageNumber - 1]
    if (!anchor || terminal(head.source) || !page || page.rotation) continue
    const end = units.slice(at + 1, at + 3).findIndex((unit) => terminal(unit.source))
    if (end < 0) continue
    const length = end + 2,
      group = units.slice(at, at + length),
      heading = units[at + length]
    if (
      !heading ||
      heading.items.length !== 1 ||
      !/^\p{Lu}[\p{L}]+(?: [\p{L}-]+){1,7}$/u.test(heading.source) ||
      [...group, heading].some(
        (unit) =>
          !canJoinCaptionUnit(unit) ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.fragments[0].page !== pageNumber
      )
    )
      continue
    const source = readCaptionSource(group, page)
    if (!source) continue
    const { indices: ids, items: parts } = source,
      [label, lead] = parts,
      headingIndex = Number(heading.items[0].split(':')[1]),
      title = page.items[headingIndex]
    if (
      ![...parts, title].every(nativeHorizontalSourceItem) ||
      label.str !== anchor ||
      label.fontName === lead.fontName ||
      label.fontName !== title.fontName ||
      label.hasEOL ||
      ids.some(
        (id, n) => n > 0 && page.items.slice(ids[n - 1] + 1, id).some((item) => item.str.trim())
      ) ||
      headingIndex <= ids.at(-1)! ||
      page.items.slice(ids.at(-1)! + 1, headingIndex).some((item) => item.str.trim())
    )
      continue
    const rows = nativeOrderedRows(parts),
      em = lead.height,
      center = (first: PdfLayoutTextItem, last = first): number =>
        (first.transform[4] + last.transform[4] + last.width) / 2,
      aligned = (left: number, right: number): boolean => Math.abs(left - right) < em * 0.08
    if (!rows || rows.length < 4 || rows.length > 7 || rows[0].length !== 2) continue
    const pitch = lead.transform[5] - rows[1][0].transform[5],
      tail = parts.at(-1)!,
      domain = nativeProseProofDomain(parts)
    if (
      !domain ||
      pitch < em * 1.15 ||
      pitch > em * 1.35 ||
      lead.transform[4] - label.transform[4] - label.width < 0 ||
      lead.transform[4] - label.transform[4] - label.width > em * 0.6 ||
      Math.abs(label.height - em) > em * 0.02 ||
      !aligned(center(title), page.width / 2) ||
      title.height < em * 1.06 ||
      title.height > em * 1.2 ||
      tail.transform[5] - title.transform[5] < pitch * 2 ||
      !/^[a-z]/u.test(tail.str) ||
      tail.width >= (domain.right - domain.x) * 0.84 ||
      rows.some(
        (row, n) =>
          !aligned(
            center(row[0], row.at(-1)!),
            n === 0
              ? page.width / 2
              : n === rows.length - 1
                ? (page.width + label.width) / 2
                : center(lead)
          ) ||
          (n > 0 && row.length !== 1) ||
          Math.abs(lead.transform[5] - row[0].transform[5] - pitch * n) > em * 0.04 ||
          Math.abs(row[0].height - em) > em * 0.02 ||
          row.at(-1)!.fontName !== lead.fontName ||
          (n < rows.length - 1 && !row.at(-1)!.hasEOL)
      ) ||
      page.items.some((item, index) => !ids.includes(index) && nativeProseRowOverlap(item, domain))
    )
      continue
    head.source = group.map((unit) => unit.source).join(' ')
    for (const tail of group.slice(1)) {
      head.items.push(...tail.items)
      head.originalStrings.push(...tail.originalStrings)
      head.fragments.push(...tail.fragments)
    }
    head.risks = []
    units.splice(at + 1, length - 1)
  }
}

// Repeated centered figure captions can be split by inline lowered symbols or
// a short centered last row. Keep their native writer fragments and source order.
function joinNativeCenteredFigureCaptions(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const series = units.flatMap((head, at) => {
    const label = /^FIG\. ([1-9]\d{0,2}): /u.exec(head.source),
      group = units.slice(at, at + 3),
      origin = head.fragments[0].page,
      page = pages[origin - 1]
    if (
      !label ||
      !page ||
      page.rotation ||
      group.length !== 3 ||
      group.some(
        (unit) =>
          !canJoinCaptionUnit(unit) ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.some((fragment) => fragment.page !== origin)
      )
    )
      return []
    const source = readCaptionSource(group, page)
    if (!source) return []
    const [first, middle] = group,
      { indices, items: native } = source,
      strings = group.flatMap((unit) => unit.originalStrings),
      used = new Set(indices),
      domain = native.every(nativeHorizontalSourceItem) && nativeProseProofDomain(native),
      last = indices.at(-1)!
    if (
      !domain ||
      !nativeReferenceText(native) ||
      native.some((item, n) => item.str !== strings[n]) ||
      domain.x <= page.width / 2 ||
      domain.right >= page.width ||
      page.items.some(
        (item, index) =>
          !used.has(index) &&
          (nativeProseRowOverlap(item, domain) ||
            (index > indices[0] && index < last && item.str.trim()))
      )
    )
      return []
    const font = native[0].height,
      anchorFont = native[0].fontName,
      rows: PdfLayoutTextItem[][] = [],
      main = (item: PdfLayoutTextItem): boolean => Math.abs(item.height - font) < font * 0.03,
      endX = (item: PdfLayoutTextItem): number => item.transform[4] + item.width
    for (const item of native) {
      const row = rows.at(-1),
        previous = row?.at(-1),
        displacement = (row?.[0].transform[5] ?? 0) - item.transform[5]
      if (main(item) && (!row || displacement > font * 0.8)) {
        rows.push([item])
      } else if (
        row &&
        previous &&
        item.transform[4] >= endX(previous) - font * 0.05 &&
        (main(item)
          ? Math.abs(displacement) < font * 0.02
          : item.height >= font * 0.5 &&
            item.height <= font * 0.8 &&
            displacement > font * 0.05 &&
            displacement < font * 0.3 &&
            main(previous) &&
            /^[A-Z]$/u.test(previous.str) &&
            /^[A-Za-z0-9]{1,6}$/u.test(item.str) &&
            Math.abs(endX(previous) - item.transform[4]) < font * 0.05)
      ) {
        row.push(item)
      } else return []
    }
    const pitch = (rows[0]?.[0].transform[5] ?? 0) - (rows[1]?.[0].transform[5] ?? 0),
      axis = (rows[0][0].transform[4] + endX(rows[0].at(-1)!)) / 2,
      finalRow = rows.at(-1)!,
      ending = finalRow.at(-1)!,
      following = page.items.slice(last + 1).find((item) => item.str.trim()),
      completeSource = group
        .map((unit) => unit.source)
        .join(' ')
        .replace(/\b([A-Z]) \.$/u, '$1.'),
      roundParenthetical = /\([^()]+\)$/u.test(completeSource)
    if (
      rows.length < 5 ||
      rows.length > 8 ||
      pitch < font ||
      pitch > font * 1.4 ||
      rows.some((row, n) => {
        const left = row[0],
          right = row.at(-1)!
        const end = page.items.indexOf(right)
        const next = page.items.indexOf(rows[n + 1]?.[0])
        return (
          Math.abs((left.transform[4] + endX(right)) / 2 - axis) >= font * 0.07 ||
          (n > 0 &&
            Math.abs(rows[n - 1][0].transform[5] - left.transform[5] - pitch) >= font * 0.05) ||
          !row.some((item) => main(item) && item.fontName === anchorFont) ||
          row.slice(0, -1).some((item) => item.hasEOL === true) ||
          (right.hasEOL !== true &&
            !page.items
              .slice(end + 1, next < 0 ? undefined : next)
              .some((item) => !item.str.trim() && item.hasEOL === true))
        )
      }) ||
      (!terminal(completeSource) && !roundParenthetical) ||
      terminal(first.source) ||
      terminal(middle.source) ||
      endX(ending) - finalRow[0].transform[4] > (domain.right - domain.x) * 0.6 ||
      !following ||
      !nativeHorizontalSourceItem(following) ||
      Math.abs(following.transform[4] - domain.x) > font ||
      ending.transform[5] - following.transform[5] < pitch * 2
    )
      return []
    return [
      {
        head,
        group,
        completeSource,
        number: Number(label[1]),
        page: origin,
        axis,
        pitch,
        font,
        anchorFont
      }
    ]
  })
  const confirmed = new Set<(typeof series)[number]>()
  for (let index = 0; index + 2 < series.length; index++) {
    const run = series.slice(index, index + 3),
      first = run[0]
    if (
      run.every(
        (candidate, n) =>
          candidate.number === first.number + n &&
          candidate.page === first.page + n &&
          Math.abs(candidate.axis - first.axis) < first.font * 0.07 &&
          Math.abs(candidate.pitch - first.pitch) < first.font * 0.05 &&
          candidate.anchorFont === first.anchorFont
      )
    )
      for (const candidate of run) confirmed.add(candidate)
  }
  for (const { head, group, completeSource } of confirmed) {
    const tails = group.slice(1)
    head.source = completeSource
    head.items.push(...tails.flatMap((unit) => unit.items))
    head.originalStrings.push(...tails.flatMap((unit) => unit.originalStrings))
    head.fragments.push(...tails.flatMap((unit) => unit.fragments))
    head.risks = head.risks.filter((risk) => risk !== 'possible-continuation')
    units.splice(units.indexOf(head) + 1, tails.length)
  }
}
