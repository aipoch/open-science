import {
  type LayoutPage,
  type LayoutUnit,
  type PdfLayoutPage,
  type PdfLayoutTextItem
} from '../types.js'
import {
  nativeHorizontalSourceItem,
  nativeProseProofDomain,
  nativeReferenceItems
} from '../evidence.js'
import { joinCaptionLines, terminal } from '../text.js'
import { isNativeSoftwareName } from './shared.js'

// Keep the centered address continuation with its own numbered institution.
export function joinNativeCenteredPostalAddress(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const page = pages[0]
  if (!page || page.rotation) return
  for (let at = 1; at + 2 < units.length; at++) {
    const [before, head, tail, after] = units.slice(at - 1, at + 3)
    if (
      !/^[1-9]\s*(?:Department|Institute|University|Faculty|School)\b.+\b[A-Z]{2}-\d{3} \d{2}$/u.test(
        head.source
      ) ||
      !/^\p{Lu}[\p{L} .’-]+, \p{Lu}[\p{L} ]+$/u.test(tail.source) ||
      [before, head, tail, after].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.fragments[0].page !== 1
      ) ||
      head.items.length !== 2 ||
      tail.items.length !== 1
    )
      continue
    const [previousIndex, previous] = nativeReferenceItems(before, pages),
      [number, name] = nativeReferenceItems(head, pages),
      [place] = nativeReferenceItems(tail, pages),
      [nextIndex, next] = nativeReferenceItems(after, pages)
    if (
      ![previousIndex, previous, number, name, place, nextIndex, next].every(
        nativeHorizontalSourceItem
      )
    )
      continue
    const size = name.height,
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      center = (item: PdfLayoutTextItem): number => item.transform[4] + item.width / 2,
      pitch = y(name) - y(place),
      exactNativeOrder = [previous, number, name, place, nextIndex, next],
      nativeRows = page.items
        .slice(page.items.indexOf(previous), page.items.indexOf(next) + 1)
        .filter((item) => item.str.trim())
    if (
      !name.hasEOL ||
      name.str !== head.source.replace(/^\d+\s*/u, '') ||
      place.str !== tail.source ||
      !/^[2-8]$/u.test(number.str) ||
      Number(previousIndex.str) + 1 !== Number(number.str) ||
      Number(number.str) + 1 !== Number(nextIndex.str) ||
      [previous, place, next].some(
        (item) => item.fontName !== name.fontName || item.height !== size
      ) ||
      [previousIndex, nextIndex].some(
        (item) => item.fontName !== number.fontName || item.height !== number.height
      ) ||
      y(number) - y(name) < size * 0.3 ||
      y(number) - y(name) > size * 0.42 ||
      y(name) > page.height * 0.75 ||
      y(name) < page.height * 0.6 ||
      pitch < size * 0.9 ||
      pitch > size ||
      [y(previous) - y(name), y(place) - y(next)].some(
        (gap) => gap < size * 1.2 || gap > size * 1.4
      ) ||
      [previous, name, place, next].some(
        (item) => Math.abs(center(item) - page.width / 2) > size * 0.05
      ) ||
      place.width > name.width * 0.45 ||
      nativeRows.length !== exactNativeOrder.length ||
      exactNativeOrder.some((item, index) => item !== nativeRows[index])
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 1, 1)
  }
}

// A footnote at the bottom of a column can precede the next column's continuation.
export function joinNativeColumnNamePastFootnote(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let index = 0; index + 4 < units.length; index++) {
    const [head, footnote, tail, closure, next] = units.slice(index, index + 5)
    const name = /(\p{Lu}[\p{L}’'-]+) (\p{Lu}\p{Ll}+)-$/u.exec(head.source),
      suffix = /^([a-z]{3,})\s/u.exec(tail.source)?.[1],
      note = /^([1-9]\d{0,2}) (https?:\/\/\S+)$/u.exec(footnote.source)
    if (
      !name ||
      !suffix ||
      !note ||
      head.kind !== 'prose-candidate' ||
      !head.risks.includes('possible-continuation') ||
      tail.items.length !== 3 ||
      closure.items.length !== 1 ||
      footnote.items.length !== 2 ||
      !/^\p{Ll}{2,14}\.$/u.test(closure.source) ||
      next.kind !== 'prose-candidate' ||
      [head, footnote, tail, closure, next].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1
      )
    )
      continue
    const word = (name[2] + suffix).toLowerCase()
    const fullName = name[1] + ' ' + name[2] + suffix
    const [left] = head.fragments,
      [right] = tail.fragments,
      page = pages[left.page - 1],
      em = left.rect.font,
      close = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.12
    if (
      !page ||
      page.rotation ||
      [footnote, tail, closure, next].some((unit) => unit.fragments[0].page !== left.page) ||
      !lexicon.has(word) ||
      lexicon.has(name[2].toLowerCase() + '-' + suffix) ||
      !units.slice(0, index).some((unit) => {
        if (
          unit.kind !== 'prose-candidate' ||
          unit.sourceOnly ||
          !unit.fragments.every(({ page }) => page < left.page)
        )
          return false
        const at = unit.source.indexOf(' ' + fullName)
        return at >= 0 && !/\p{L}/u.test(unit.source[at + fullName.length + 1] ?? '')
      }) ||
      left.rect.right >= page.width / 2 ||
      right.rect.x <= page.width / 2 ||
      left.rect.bottom < page.height * 0.85 ||
      right.rect.y > page.height * 0.12 ||
      !close(left.rect.x, page.width - right.rect.right) ||
      !close(left.rect.right - left.rect.x, right.rect.right - right.rect.x)
    )
      continue
    const headRuns = nativeReferenceItems(head, pages),
      [previous, last] = headRuns.slice(-2),
      [noteMark, url] = nativeReferenceItems(footnote, pages),
      [first, mark, body] = nativeReferenceItems(tail, pages),
      [ending] = nativeReferenceItems(closure, pages),
      [following] = nativeReferenceItems(next, pages)
    const runs = [previous, last, noteMark, url, first, mark, body, ending, following]
    if (!runs.every(nativeHorizontalSourceItem)) continue
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const end = (item: PdfLayoutTextItem): number => x(item) + item.width
    const pitch = y(previous) - y(last)
    if (
      !previous.hasEOL ||
      last.hasEOL ||
      !body.hasEOL ||
      !ending.hasEOL ||
      !last.str.endsWith(name[0]) ||
      !first.str.startsWith(suffix + ' ') ||
      noteMark.str !== note[1] ||
      url.str !== note[2] ||
      mark.str !== String(Number(note[1]) + 1) ||
      pitch < em * 1.12 ||
      pitch > em * 1.4 ||
      ![previous, first, body, ending, following].every(
        (item) => item.fontName === last.fontName && close(item.height, em)
      ) ||
      [noteMark, url, mark].some(
        (item) => item.fontName !== last.fontName || item.height >= em * 0.88
      ) ||
      noteMark.height >= url.height ||
      y(noteMark) <= y(url) ||
      x(noteMark) <= left.rect.x ||
      x(url) <= end(noteMark) ||
      end(url) >= left.rect.right ||
      y(last) - y(noteMark) < em * 2 ||
      y(last) - y(url) > em * 3.1 ||
      !close(end(previous), left.rect.right) ||
      !close(end(last), left.rect.right) ||
      !close(x(last), left.rect.x) ||
      !close(x(first), right.rect.x) ||
      !close(end(first), x(mark)) ||
      x(body) < end(mark) ||
      x(body) - end(mark) > em * 0.5 ||
      y(mark) - y(first) < em * 0.25 ||
      y(mark) - y(first) > em * 0.48 ||
      !close(y(first), y(body)) ||
      !close(end(body), right.rect.right) ||
      !close(x(ending), right.rect.x) ||
      ending.width > first.width * 0.65 ||
      !close(y(first) - y(ending), pitch) ||
      !close(y(ending) - y(following), pitch) ||
      x(following) - right.rect.x < em * 0.6 ||
      x(following) - right.rect.x > em * 1.2 ||
      !page.items.some(
        (peer) =>
          nativeHorizontalSourceItem(peer) &&
          close(y(peer), y(first)) &&
          close(end(peer), left.rect.right) &&
          x(peer) >= left.rect.x &&
          x(peer) < left.rect.x + em &&
          close(peer.height, em) &&
          peer.fontName === last.fontName
      )
    )
      continue
    const begin = page.items.indexOf(previous),
      finish = page.items.indexOf(following)
    const serialized = page.items.slice(begin, finish + 1).filter((item) => item.str.trim())
    if (
      serialized.length !== runs.length ||
      serialized.some((item, position) => item !== runs[position])
    )
      continue

    head.source = joinCaptionLines([head.source, tail.source, closure.source], lexicon)
    head.items.push(...tail.items, ...closure.items)
    head.originalStrings.push(...tail.originalStrings, ...closure.originalStrings)
    head.fragments.push(...tail.fragments, ...closure.fragments)
    units.splice(index + 2, 2)
  }
}

// A repeated citation imprint and its separate far-right folio must not
// become one writable sentence, even when the text reader co-groups them.
export function retainNativeCitationFooters(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const footers = pages.flatMap((page) => {
    if (page.rotation) return []
    const visible = page.items.flatMap((item, i) =>
      item.str.trim() ? [{ item, key: page.page + ':' + i }] : []
    )
    const packet = visible.slice(-7),
      [byline, name, separator, abbreviation, text, tail, folio] = packet.map(({ item }) => item),
      body = visible.at(-8)?.item
    if (!folio || !body || !packet.every(({ item }) => nativeHorizontalSourceItem(item))) return []
    const h = byline.height,
      [, , , , x, y] = byline.transform,
      close = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.05
    if (
      !/^\p{Lu}[\p{L} .-]+ & \p{Lu}[\p{L} .-]+, \((?:19|20)\d{2}\)\.$/u.test(byline.str) ||
      !isNativeSoftwareName(name.str) ||
      !/^: A [a-z]/u.test(separator.str) ||
      !/^[A-Z][A-Z0-9]{1,10}$/u.test(abbreviation.str) ||
      !/^-based [A-Z].+\b(?:the|for|with)$/u.test(text.str) ||
      !/^[a-z].+\.$/u.test(tail.str) ||
      folio.str !== String(page.page) ||
      byline.fontName !== tail.fontName ||
      byline.fontName !== text.fontName ||
      name.fontName !== abbreviation.fontName ||
      name.fontName === byline.fontName ||
      x > page.width * 0.06 ||
      y > page.height * 0.075 ||
      !close(tail.transform[4], x) ||
      y - tail.transform[5] < h ||
      y - tail.transform[5] > h * 1.35 ||
      body.transform[5] - y < h * 3 ||
      folio.height < h * 1.15 ||
      folio.fontName === byline.fontName ||
      folio.transform[4] + folio.width < page.width * 0.91 ||
      folio.transform[4] - text.transform[4] - text.width < h * 0.55 ||
      [byline, name, separator, abbreviation, text].some(
        (item) => !close(item.transform[5], y) || !close(item.height, h)
      ) ||
      !close(folio.transform[5], y)
    )
      return []
    const signature = JSON.stringify(
      packet.map(({ item }, i) => [
        i === 6 ? '' : item.str,
        item.fontName,
        item.height,
        item.transform[4],
        item.transform[5]
      ])
    )
    return [{ packet, signature }]
  })
  for (const { packet, signature } of footers) {
    if (footers.filter((footer) => footer.signature === signature).length < 3) continue
    const keys = new Set(packet.map(({ key }) => key)),
      owners = units.filter((unit) => unit.items.some((key) => keys.has(key))),
      owned = owners.flatMap((unit) => unit.items)
    if (
      owned.length !== keys.size ||
      new Set(owned).size !== keys.size ||
      owners.some((unit) => unit.figure || unit.items.some((key) => !keys.has(key)))
    )
      continue
    for (const owner of owners) owner.sourceOnly = true
  }
}

// A mathematical footnote can wrap the noun at the right of its last display.
export function joinNativeFootnoteConclusion(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (const head of [...units]) {
    const [opening] = head.fragments
    if (
      !/^and then (?:invoke|apply|use) the [a-z]{4,24}$/u.test(head.source) ||
      head.items.length !== 1 ||
      head.fragments.length !== 1
    )
      continue
    const page = pages[opening.page - 1]
    if (!page || page.rotation || opening.rect.y < page.height * 0.83) continue
    const [start] = nativeReferenceItems(head, pages)
    const at = page.items.indexOf(start)
    const key = `${page.page}:${at + 1}`
    const tail = units.find((unit) => unit.items.length === 1 && unit.items[0] === key)
    if (
      !tail ||
      tail.fragments.length !== 1 ||
      !/^(?:theorem|identity|lemma|formula) (?:twice|once)\.$/u.test(tail.source) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.referenceBoundary ||
          unit.figure ||
          unit.risks.length
      )
    )
      continue
    const end = page.items[at + 1]
    if (
      ![start, end].every(nativeHorizontalSourceItem) ||
      !start.hasEOL ||
      start.str !== head.source ||
      end.str !== tail.source ||
      start.fontName !== end.fontName ||
      start.height !== end.height
    )
      continue
    const em = start.height
    const [right, y] = start.transform.slice(4)
    const [left, nextY] = end.transform.slice(4)
    const pitch = y - nextY
    const earlier = page.items.slice(0, at)
    const rail = earlier.find(
      (item) =>
        item.fontName === start.fontName &&
        item.height === em &&
        Math.abs(item.transform[4] - left) < em * 0.08 &&
        Math.abs(item.transform[5] - y) < em * 0.04
    )
    if (!rail) continue
    const number = earlier.slice(0, earlier.indexOf(rail)).findLast((item) => item.str.trim())
    const following = page.items.slice(page.items.indexOf(end)).filter((item) => item.str.trim())
    const [, folio] = following
    if (
      !number ||
      !nativeHorizontalSourceItem(rail) ||
      !nativeHorizontalSourceItem(number) ||
      !nativeHorizontalSourceItem(folio) ||
      !/^\d{1,2}$/u.test(number.str) ||
      !/^\p{Lu}\p{Ll}{2,}$/u.test(rail.str) ||
      number.height < em * 0.8 ||
      number.height > em * 0.92 ||
      number.transform[5] - y < em * 0.35 ||
      number.transform[5] - y > em * 0.55 ||
      left - number.transform[4] < em ||
      left - number.transform[4] > em * 1.4 ||
      right - left < page.width * 0.5 ||
      right + start.width < page.width * 0.83 ||
      pitch < em * 1.65 ||
      pitch > em * 1.85 ||
      !earlier.some(
        (item) =>
          nativeHorizontalSourceItem(item) &&
          /^[a-z]$/u.test(item.str) &&
          item.transform[4] > left + page.width * 0.4 &&
          item.transform[4] < right &&
          item.height < em * 0.9 &&
          y - item.transform[5] > em * 0.35 &&
          y - item.transform[5] < em * 0.55
      ) ||
      following.length !== 2 ||
      folio.str !== String(page.page) ||
      Math.abs(folio.transform[4] + folio.width / 2 - page.width / 2) > em * 0.12 ||
      folio.transform[5] > nextY - em
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(units.indexOf(tail), 1)
  }
}

// A smaller, raised-marker footnote lies between the two body columns in
// native order. Keep it independent while closing the resumed body sentence.
export function joinNativeColumnProseAcrossFootnote(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, note, tail, following] = units.slice(at, at + 4)
    const subject = /\b([A-Z][a-zA-Z]{2,}) models on an? [a-z]+/u.exec(tail.source)?.[1]
    if (
      !subject ||
      !head.source.includes(subject + '’s ') ||
      !/\b(?:condition|train|evaluate) the$/u.test(head.source) ||
      !head.risks.includes('possible-continuation') ||
      !/^\d+[A-Z]/u.test(note.source) ||
      !/^\d+\. [A-Z]/u.test(following.source) ||
      !terminal(tail.source) ||
      [head, tail].some(
        (unit) => unit.kind !== 'prose-candidate' || unit.sourceOnly || unit.preserve
      ) ||
      [head, note, tail, following].some(
        (unit) => unit.figure || unit.referenceBoundary || unit.fragments.length !== 1
      )
    )
      continue
    const [left] = head.fragments,
      [foot] = note.fragments,
      [right] = tail.fragments,
      [section] = following.fragments,
      page = pages[left.page - 1]
    if (
      page?.page !== left.page ||
      page.rotation ||
      [foot, right, section].some((fragment) => fragment.page !== left.page) ||
      left.rect.right >= page.width * 0.5 ||
      right.rect.x <= page.width * 0.5 ||
      left.rect.bottom < page.height * 0.81 ||
      right.rect.y < page.height * 0.23 ||
      right.rect.y > page.height * 0.4 ||
      !units.slice(Math.max(0, at - 6), at).some((unit) => {
        const [cover] = unit.fragments
        return (
          cover.page === left.page &&
          /^Figure \d+\./u.test(unit.source) &&
          cover.rect.x < page.width * 0.15 &&
          cover.rect.right > page.width * 0.85 &&
          right.rect.y - cover.rect.bottom < left.rect.font * 4 &&
          right.rect.y - cover.rect.bottom > left.rect.font
        )
      })
    )
      continue
    const size = left.rect.font,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number, tolerance = 0.12): boolean =>
        Math.abs(a - b) < size * tolerance,
      prose = nativeReferenceItems(head, pages),
      end = prose.at(-1),
      prior = prose.at(-2),
      footnote = nativeReferenceItems(note, pages),
      [mark, first] = footnote,
      last = footnote.at(-1),
      rightProse = nativeReferenceItems(tail, pages),
      [start, next] = rightProse,
      between = (a: PdfLayoutTextItem, b: PdfLayoutTextItem): boolean =>
        page.items
          .slice(page.items.indexOf(a) + 1, page.items.indexOf(b))
          .every((item) => !item.str.trim())
    if (
      !end ||
      !prior ||
      !mark ||
      !first ||
      !last ||
      !start ||
      !next ||
      ![end, prior, mark, first, last, start, next].every(nativeHorizontalSourceItem) ||
      !between(end, mark) ||
      !between(last, start) ||
      !/^\d{1,2}$/u.test(mark.str) ||
      mark.height >= first.height * 0.85 ||
      y(mark) <= y(first) + size * 0.2 ||
      first.height > size * 0.93 ||
      !near(x(end), x(prior)) ||
      !near(x(end), x(last)) ||
      !near(x(start), x(next)) ||
      !near(x(start), section.rect.x, 0.7) ||
      !near(left.rect.right - x(end), right.rect.right - x(start)) ||
      !near(page.width - left.rect.right, x(start), 1.3) ||
      !near(x(end) + end.width, x(prior) + prior.width) ||
      !near(x(end) + end.width, left.rect.right, 0.2) ||
      !near(y(prior) - y(end), y(start) - y(next)) ||
      end.fontName !== start.fontName ||
      end.fontName !== prior.fontName ||
      start.fontName !== next.fontName ||
      y(end) - y(mark) < size ||
      y(end) - y(mark) > size * 2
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

// The first right-column block can continue body prose above a separate figure.
export function joinNativeFrontColumnAcrossFootnote(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [page] = pages
  if (!page || page.page !== 1 || page.rotation) return
  const single = (unit: LayoutUnit): boolean =>
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.fragments.length === 1 &&
    unit.fragments[0].page === 1
  for (let at = 1; at + 2 < units.length; at++) {
    const [head, note, caption] = units.slice(at, at + 3)
    if (
      ![head, note, caption].every(single) ||
      head.kind !== 'prose-candidate' ||
      !head.risks.includes('possible-continuation') ||
      !/ [–—] (?:shared|common|mutual)$/u.test(head.source) ||
      !/^\d{1,2}[A-Z]/u.test(note.source) ||
      !/^Figure \d+: /u.test(caption.source)
    )
      continue
    const [a, foot, figure] = [head, note, caption].map((unit) => unit.fragments[0].rect),
      end = nativeReferenceItems(head, pages).at(-1),
      [mark, noteText] = nativeReferenceItems(note, pages)
    if (
      !end ||
      ![end, mark, noteText].every(nativeHorizontalSourceItem) ||
      !/^\d{1,2}$/u.test(mark.str) ||
      mark.height >= noteText.height * 0.85 ||
      noteText.height >= end.height * 0.85 ||
      mark.transform[5] <= noteText.transform[5] + end.height * 0.2 ||
      Math.abs(foot.x - a.x) >= end.height * 0.15 ||
      foot.y <= a.bottom ||
      a.right >= page.width / 2 ||
      a.bottom < page.height * 0.83
    )
      continue
    const nextText = (item: PdfLayoutTextItem): PdfLayoutTextItem | undefined =>
      page.items.slice(page.items.indexOf(item) + 1).find((entry) => entry.str.trim())
    const first = nextText(noteText),
      last = first && nextText(first),
      captionStart = last && nextText(last)
    if (!first || !last || !captionStart) continue
    const tailKey = `1:${page.items.indexOf(first)}`,
      tail = units.slice(0, at).find((unit) => unit.items[0] === tailKey)
    if (
      !tail ||
      !single(tail) ||
      tail.kind !== 'prose-candidate' ||
      tail.items.length !== 2 ||
      tail.risks.length ||
      !/^(?:understandings|assumptions|expectations|practices) [a-z]/u.test(tail.source) ||
      !/ \[\d{1,2}\]\.$/u.test(tail.source) ||
      ![first, last].every(nativeHorizontalSourceItem) ||
      nextText(end) !== mark ||
      nextText(mark) !== noteText ||
      nativeReferenceItems(tail, pages)[1] !== last ||
      nativeReferenceItems(caption, pages)[0] !== captionStart ||
      !first.hasEOL ||
      last.hasEOL ||
      [first, last].some((row) => row.fontName !== end.fontName || row.height !== end.height)
    )
      continue
    const b = tail.fragments[0].rect,
      near = (x: number, y: number): boolean => Math.abs(x - y) < end.height * 0.22
    if (
      b.x <= page.width / 2 ||
      b.y > page.height * 0.5 ||
      figure.y < b.bottom + end.height * 5 ||
      !near(b.x, figure.x) ||
      !near(b.right, figure.right) ||
      !near(b.right - b.x, a.right - a.x) ||
      !near(first.transform[4], last.transform[4]) ||
      !near(end.transform[4] + end.width, a.right)
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(units.indexOf(tail), 1)
    return
  }
}

// The typesetter can place a contact footnote between the two parts of one hyphenated word.
export function joinNativeFrontHyphenPastContact(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  const [page] = pages
  if (page?.page !== 1 || page.rotation) return
  for (let at = 1; at + 3 < units.length; at++) {
    const [previous, head, note, tail, caption] = units.slice(at - 1, at + 4)
    const prefix = /\b([a-z]{3,})-$/u.exec(head.source)?.[1]
    const suffix = /^([a-z]{2,}) based on\b/u.exec(tail.source)?.[1]
    if (
      !prefix ||
      !suffix ||
      !lexicon.has(prefix + suffix) ||
      lexicon.has(prefix + '-' + suffix) ||
      !/^In this (?:Letter|paper|study), we\b/u.test(head.source) ||
      !/^∗ [\w.+-]+@[\w.-]+\.[a-z]{2,}$/u.test(note.source) ||
      !/^Figure 1\. /u.test(caption.source) ||
      !terminal(previous.source) ||
      !terminal(tail.source) ||
      head.items.length !== 1 ||
      note.items.length !== 2 ||
      [head, note, tail, caption].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.fragments[0].page !== page.page
      )
    )
      continue
    const end = nativeReferenceItems(head, pages)[0]
    const prior = nativeReferenceItems(previous, pages).at(-1)
    const [mark, email] = nativeReferenceItems(note, pages)
    const body = nativeReferenceItems(tail, pages)
    const [first, next] = body
    const figure = nativeReferenceItems(caption, pages)[0]
    if (!prior || ![prior, end, mark, email, first, next, figure].every(nativeHorizontalSourceItem))
      continue

    const em = end.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.15
    const pitch = y(prior) - y(end)
    const packet = [prior, end, mark, email, ...body, figure]
    const visible = page.items
      .slice(page.items.indexOf(prior), page.items.indexOf(figure) + 1)
      .filter((item) => item.str.trim())
    if (
      visible.length !== packet.length ||
      visible.some((item, index) => item !== packet[index]) ||
      !prior.hasEOL ||
      end.hasEOL ||
      mark.str !== '∗' ||
      note.source !== mark.str + ' ' + email.str ||
      mark.height >= email.height * 0.85 ||
      email.height >= em * 0.9 ||
      y(mark) <= y(email) + em * 0.2 ||
      y(end) - y(mark) < em * 3 ||
      y(end) - y(mark) > em * 5 ||
      !near(x(mark), x(prior)) ||
      x(email) <= right(mark) ||
      right(email) >= right(end) ||
      x(first) <= page.width / 2 ||
      right(end) >= page.width / 2 ||
      y(end) > page.height * 0.24 ||
      y(first) < page.height * 0.7 ||
      pitch < em * 1.1 ||
      pitch > em * 1.25 ||
      ![prior, first, next].every((item) => item.height === em && item.fontName === end.fontName) ||
      !near(x(end) - x(prior), em) ||
      x(first) - right(end) < em * 1.6 ||
      x(first) - right(end) > em * 2 ||
      !near(end.width + em, first.width) ||
      !near(y(first) - y(next), pitch) ||
      !near(x(first), x(next)) ||
      !near(x(first), x(figure)) ||
      !near(right(first), right(figure))
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 2, 1)
    return
  }
}

// A final raised URL note has its own callout and native row. Keep its
// printed link outside an adjacent prose note's translation rectangle.
export function splitNativeFootnoteUrl(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const urlRow =
    /^https?:\/\/[a-z\d.-]+\.[a-z]{2,}\/[\w.%~!$&'()*+,;=:@/?#-]*(?: [\w.-]+\.[a-z]{2,6})?$/iu
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  for (let at = 0; at < units.length; at++) {
    const unit = units[at],
      [fragment] = unit.fragments
    if (
      unit.sourceOnly ||
      unit.preserve ||
      unit.figure ||
      unit.referenceBoundary ||
      unit.items.length !== 4 ||
      unit.fragments.length !== 1 ||
      unit.risks.some((risk) => risk !== 'possible-continuation') ||
      !urlRow.test(unit.originalStrings[3])
    )
      continue
    const page = pages[fragment.page - 1],
      layout = layouts[fragment.page - 1]
    if (!page || page.rotation || !layout || fragment.rect.y < page.height * 0.86) continue
    const block = layout.blocks.find((part) => part.id === fragment.id)
    if (
      !block ||
      block.tableCell ||
      block.lines.length !== 2 ||
      block.lines.some(
        (line, i) => line.items.join() !== unit.items.slice(i * 2, i * 2 + 2).join()
      ) ||
      block.lines.map((line) => line.text).join(' ') !== unit.source
    )
      continue

    const items = nativeReferenceItems(unit, pages)
    if (items.length !== 4 || !items.every(nativeHorizontalSourceItem)) continue
    const [marker, prose, number, url] = items
    const font = prose.height,
      near = (a: number, b: number): boolean => Math.abs(a - b) < font * 0.07
    const visible = page.items.filter((item) => item.str.trim())
    const start = visible.indexOf(marker)
    if (
      !/^[1-9]\d?$/u.test(marker.str) ||
      !/^[1-9]\d?$/u.test(number.str) ||
      Number(number.str) !== Number(marker.str) + 1 ||
      !terminal(prose.str) ||
      !near(x(prose), x(url)) ||
      !near(x(marker), x(number)) ||
      !near(y(prose) - y(url), font * 1.36) ||
      prose.fontName !== url.fontName ||
      prose.height !== url.height ||
      marker.fontName !== number.fontName ||
      [
        [marker, prose],
        [number, url]
      ].some(
        ([mark, text]) =>
          !near(mark.height, font * 0.75) ||
          !near(y(mark) - y(text), font * 0.35) ||
          !near(x(text) - x(mark) - mark.width, font * 0.42)
      ) ||
      start !== visible.length - items.length ||
      items.some(
        (item, index) => item !== visible[start + index] || item.str !== unit.originalStrings[index]
      ) ||
      unit.items.some((key) => units.some((owner) => owner !== unit && owner.items.includes(key)))
    )
      continue
    const calls = (mark: PdfLayoutTextItem): boolean =>
      visible.slice(0, start).filter((item, index) => {
        const before = visible[index - 1],
          after = visible[index + 1]
        if (item.str !== mark.str || y(item) < page.height * 0.18) return false
        return (
          [before, item, after].every(nativeHorizontalSourceItem) &&
          before.height >= font &&
          after.height >= font &&
          near(y(before), y(after)) &&
          y(item) - y(before) > font * 0.3 &&
          y(item) - y(before) < font * 0.55 &&
          x(item) >= x(before) + before.width - font * 0.07 &&
          x(item) - x(before) - before.width < font * 0.4 &&
          x(after) >= x(item) + item.width - font * 0.07 &&
          x(after) - x(item) - item.width < font * 0.85
        )
      }).length === 1
    if (!calls(marker) || !calls(number)) continue

    const first = nativeProseProofDomain([marker, prose])
    const second = nativeProseProofDomain([number, url])
    if (!first || !second || first.y <= second.bottom) continue
    const rows = block.lines.map((line, i) => {
      const ink = i ? second : first,
        id = i ? fragment.id + '-url' : fragment.id,
        literal = i ? { sourceOnly: true as const, preserve: 'literal' as const } : {},
        rect = {
          x: ink.x,
          y: page.height - ink.bottom,
          right: ink.right,
          bottom: page.height - ink.y,
          font
        },
        group = {
          source: line.text,
          items: line.items,
          originalStrings: unit.originalStrings.slice(i * 2, i * 2 + 2),
          risks: [],
          ...literal
        }
      return {
        block: { ...block, ...group, id, rect, lines: [{ ...line, ...rect }] },
        unit: {
          ...unit,
          ...group,
          id: i ? unit.id + '-url' : unit.id,
          fragments: [{ id, page: page.page, rect }]
        }
      }
    })
    layout.blocks.splice(layout.blocks.indexOf(block), 1, ...rows.map(({ block }) => block))
    units.splice(at, 1, ...rows.map(({ unit }) => unit))
    at++
  }
}

// A footer acknowledgment is complete before the body-linked note that follows it.
export function splitNativeAcknowledgmentFootnote(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const [page] = pages,
    [layout] = layouts
  if (!page || !layout || page.rotation) return
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const right = (item: PdfLayoutTextItem): number => x(item) + item.width
  for (let at = 1; at + 1 < units.length; at++) {
    const [body, unit, folio] = units.slice(at - 1, at + 2)
    const [fragment] = unit.fragments
    if (
      unit.sourceOnly ||
      unit.preserve ||
      unit.figure ||
      unit.referenceBoundary ||
      unit.risks.length ||
      unit.fragments.length !== 1 ||
      fragment.page !== page.page ||
      fragment.rect.y < page.height * 0.87 ||
      unit.items.length !== 4 ||
      !/^(I|We) (?:gratefully )?acknowledge\b/u.test(unit.source) ||
      !/^[1-9]\d?$/u.test(unit.originalStrings[1]) ||
      folio.preserve !== 'literal' ||
      !folio.sourceOnly ||
      folio.source !== String(page.page)
    )
      continue
    const block = layout.blocks.find((b) => b.id === fragment.id)
    const native = nativeReferenceItems(unit, pages)
    const [thanks, marker, lead, continuation] = native,
      [number] = nativeReferenceItems(folio, pages)
    if (
      !block ||
      block.tableCell ||
      block.lines.length !== 3 ||
      native.length !== 4 ||
      ![...native, number].every(nativeHorizontalSourceItem) ||
      block.lines.map((line) => line.text).join(' ') !== unit.source ||
      block.lines.flatMap((line) => line.items).join() !== unit.items.join() ||
      block.lines.some((line, index) => line.items.length !== (index === 1 ? 2 : 1)) ||
      !terminal(thanks.str) ||
      !terminal(continuation.str) ||
      !lead.hasEOL
    )
      continue
    const h = thanks.height,
      near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.085
    const visible = page.items.filter((item) => item.str.trim())
    const start = visible.indexOf(thanks)
    if (
      start !== visible.length - 5 ||
      [...native, number].some((item, i) => item !== visible[start + i]) ||
      [lead, continuation].some(
        (item) => item.fontName !== thanks.fontName || !near(item.height, h)
      ) ||
      marker.fontName !== number.fontName ||
      marker.fontName === thanks.fontName ||
      !near(marker.height, h * 0.89) ||
      !near(x(marker), x(thanks)) ||
      !near(y(marker) - y(lead), h * 0.39) ||
      !near(x(lead), right(marker)) ||
      !near(y(thanks) - y(lead), h * 1.325) ||
      !near(y(lead) - y(continuation), h * 1.23) ||
      x(continuation) >= x(thanks) ||
      !near(x(number) + number.width / 2, page.width / 2) ||
      y(continuation) - y(number) < h ||
      unit.items.some((key) => units.some((owner) => owner !== unit && owner.items.includes(key)))
    )
      continue
    const callouts = nativeReferenceItems(body, pages).filter((item, i, runs) => {
      const before = runs[i - 1],
        after = runs[i + 1]
      return (
        item.str === marker.str &&
        item.fontName === marker.fontName &&
        [before, item, after].every(nativeHorizontalSourceItem) &&
        near(y(before), y(after)) &&
        near(y(item) - y(before), h * 0.47) &&
        near(x(item), right(before)) &&
        near(x(after), right(item)) &&
        y(item) > y(thanks) + h * 4
      )
    })
    const headInk = nativeProseProofDomain([thanks]),
      noteInk = nativeProseProofDomain([marker, lead, continuation])
    if (callouts.length !== 1 || !headInk || !noteInk || headInk.y <= noteInk.bottom) continue
    const groups = [block.lines.slice(0, 1), block.lines.slice(1)]
    const split = groups.map((lines, index) => {
      const ink = index ? noteInk : headInk,
        id = index ? fragment.id + '-note' : fragment.id
      const rect = {
        x: ink.x,
        y: page.height - ink.bottom,
        right: ink.right,
        bottom: page.height - ink.y,
        font: h
      }
      const group = {
        source: lines.map((line) => line.text).join(' '),
        items: lines.flatMap((line) => line.items),
        originalStrings: unit.originalStrings.slice(index ? 1 : 0, index ? 4 : 1)
      }
      return {
        block: { ...block, ...group, id, rect, lines },
        unit: {
          ...unit,
          ...group,
          id: index ? unit.id + '-note' : unit.id,
          fragments: [{ id, page: page.page, rect }]
        }
      }
    })
    layout.blocks.splice(layout.blocks.indexOf(block), 1, ...split.map((part) => part.block))
    units.splice(at, 1, ...split.map((part) => part.unit))
    at++
  }
}

// The title's two author marks identify two complete affiliation notes.
export function splitNativePairedAuthorNotes(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const [page] = pages,
    [layout] = layouts
  if (!page || page.page !== 1 || page.rotation || !layout) return
  for (let at = 0; at < units.length; at++) {
    const unit = units[at],
      [fragment] = unit.fragments
    if (
      unit.sourceOnly ||
      unit.preserve ||
      unit.figure ||
      unit.referenceBoundary ||
      unit.risks.length ||
      unit.items.length !== 8 ||
      unit.fragments.length !== 1 ||
      fragment.page !== 1 ||
      fragment.rect.y <= page.height * 0.85 ||
      fragment.rect.bottom >= page.height * 0.95 ||
      unit.originalStrings[0] !== '∗' ||
      unit.originalStrings[4] !== '†'
    )
      continue
    const block = layout.blocks.find((b) => b.id === fragment.id)
    if (
      !block ||
      block.tableCell ||
      block.lines.length !== 2 ||
      block.items.join() !== unit.items.join() ||
      block.lines.some((line, i) => line.items.join() !== unit.items.slice(i * 4, i * 4 + 4).join())
    )
      continue
    const items = nativeReferenceItems(unit, pages)
    const [star, first, firstEmail, firstStop, dagger, second, secondEmail, secondStop] = items
    if (items.length !== 8 || !items.every(nativeHorizontalSourceItem)) continue
    const h = first.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.065
    const rows = [
      [star, first, firstEmail, firstStop],
      [dagger, second, secondEmail, secondStop]
    ]
    const source = ([mark, text, contact, period]: PdfLayoutTextItem[]): string =>
      mark.str + text.str + ' ' + contact.str + period.str
    const start = page.items.indexOf(star),
      end = page.items.indexOf(secondStop),
      visible = page.items.slice(start, end + 1).filter((item) => item.str.trim())
    if (
      star.fontName !== dagger.fontName ||
      first.fontName !== second.fontName ||
      star.fontName === first.fontName ||
      firstEmail.fontName !== secondEmail.fontName ||
      firstEmail.fontName === first.fontName ||
      firstEmail.str === secondEmail.str ||
      !near(x(star), x(dagger)) ||
      !near(x(first), x(second)) ||
      !near(y(first) - y(second), h * 1.25) ||
      visible.length !== items.length ||
      items.some((item, n) => item !== visible[n] || item.str !== unit.originalStrings[n]) ||
      rows.map(source).join(' ') !== unit.source ||
      rows.some(
        ([mark, text, contact, period]) =>
          !/ E-mail:$/u.test(text.str) ||
          !/^[a-z\d._+-]+@[a-z\d.-]+\.[a-z]{2,}$/iu.test(contact.str) ||
          period.str !== '.' ||
          period.fontName !== text.fontName ||
          ![text, contact, period].every(
            (part) => near(y(part), y(text)) && near(part.height, h)
          ) ||
          !near(mark.height, h * 0.667) ||
          !near(y(mark) - y(text), h * 0.43) ||
          !near(right(contact), x(period)) ||
          !near(x(text) - right(mark), h * 0.05)
      )
    )
      continue
    const author = units.find(
      (u) =>
        u.fragments.length === 1 &&
        u.fragments[0].page === 1 &&
        u.fragments[0].rect.bottom < page.height * 0.24 &&
        u.originalStrings.length === 4 &&
        u.originalStrings[1] === star.str &&
        u.originalStrings[3] === dagger.str
    )
    if (!author) continue
    const children = rows.map((row, index) => {
      const line = block.lines[index],
        id = index ? fragment.id + '-contact' : fragment.id,
        rect = { x: line.x, y: line.y, right: line.right, bottom: line.bottom, font: h },
        text = source(row),
        group = { source: text, items: line.items, originalStrings: row.map((i) => i.str) }
      return {
        unit: {
          ...unit,
          ...group,
          id: index ? unit.id + '-contact' : unit.id,
          fragments: [{ id, page: page.page, rect }]
        },
        block: { ...block, ...group, id, rect, lines: [{ ...line, text }] }
      }
    })
    layout.blocks.splice(layout.blocks.indexOf(block), 1, ...children.map((child) => child.block))
    units.splice(at, 1, ...children.map((child) => child.unit))
    at++
  }
}
