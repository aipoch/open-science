import {
  type LayoutBlock,
  type LayoutPage,
  type LayoutUnit,
  type PdfLayoutPage,
  type PdfLayoutTextItem,
  type PdfTranslationLayout
} from '../types.js'
import {
  bounds,
  nativeAffineTextDomain,
  nativeAffineTextItem,
  nativeContentsUpright,
  nativeHorizontalSourceItem,
  nativeOrderedRows,
  nativeProseProofDomain,
  nativeReferenceItems,
  nativeReferencePreprintLocator,
  nativeReferenceRows,
  nativeReferenceText,
  nativeTextOverlapsProof
} from '../evidence.js'
import { joinCaptionLines, joinLines, symbolicExpression, terminal, wordCount } from '../text.js'
import { nativeReferenceCensus } from '../reference-census.js'

// Numbered records can resume above their heading in the next column.
export function retainNativeFacingReferenceColumn(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const heading = units.find(
    (unit) =>
      unit.source === 'REFERENCES' &&
      unit.preserve === 'reference' &&
      unit.fragments.length === 1 &&
      unit.items.length === 1
  )
  if (!heading) return
  const page = pages[heading.fragments[0].page - 1],
    [label] = nativeReferenceItems(heading, pages)
  if (!page || page.rotation || !nativeHorizontalSourceItem(label)) return
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  if (x(label) + label.width >= page.width / 2 || y(label) > page.height * 0.38) return
  const rows = page.items.slice(page.items.indexOf(label) + 1).filter((item) => item.str.trim())
  if (!rows.every(nativeHorizontalSourceItem)) return
  const numbered = rows
    .map((item, at) => ({ item, at, number: /^(\d{1,3})\.$/u.exec(item.str)?.[1] }))
    .filter((row) => row.number)
  const split = numbered.findIndex(({ item }) => x(item) > page.width / 2)
  if (split < 3 || numbered.length - split < 4 || numbered[0].at !== 0) return
  const left = numbered[0].item,
    right = numbered[split].item,
    em = left.height
  const laneStarts = [left, right]
  const nextOwners = new Map<PdfLayoutTextItem, LayoutUnit>()
  for (const unit of units.slice(units.indexOf(heading) + 1)) {
    if (unit.fragments.length !== 1 || unit.fragments[0].page !== page.page || unit.figure) continue
    const [first] = nativeReferenceItems(unit, pages)
    if (first) nextOwners.set(first, unit)
  }
  if (
    !numbered.every(({ item, at, number }, i) => {
      const start = laneStarts[i < split ? 0 : 1],
        next = numbered[i + 1]
      const record = rows.slice(at + 1, next?.at ?? rows.length)
      const author = record[0]
      return (
        Number(number) === i + 1 &&
        item.fontName === left.fontName &&
        Math.abs(x(item) - x(start)) < em * 0.12 &&
        Math.abs(item.height - em) < em * 0.04 &&
        !item.hasEOL &&
        !!author &&
        /^\p{Lu}\./u.test(author.str) &&
        Math.abs(y(author) - y(item)) < em * 0.07 &&
        record.every(
          (entry) =>
            x(entry) > x(start) + em &&
            (i < split
              ? x(entry) + entry.width < page.width / 2
              : x(entry) + entry.width <= page.width)
        ) &&
        /\b(?:19|20)\d{2}\)/u.test(record.map((entry) => entry.str).join(' ')) &&
        (!next || i === split - 1 || y(item) - y(next.item) > em)
      )
    })
  )
    return
  // A complete last page can carry the remaining records at the top of the
  // right column even when the generic classifier misses that entire lane.
  const closedFinalColumn =
    page.page === pages.at(-1)?.page &&
    y(right) >= page.height * 0.9 &&
    y(rows[numbered[split].at - 1]) < page.height * 0.13 &&
    /\((?:19|20)\d{2}\)\.$/u.test(rows[rows.length - 1].str)
  if (
    Math.abs(x(left) - x(label)) > em * 0.12 ||
    y(left) >= y(label) ||
    y(right) <= y(label) ||
    !numbered.slice(0, split).every(({ item }) => nextOwners.get(item)?.preserve === 'reference') ||
    (!closedFinalColumn &&
      (y(label) > page.height * 0.3 ||
        !numbered.slice(-2).every(({ item }) => nextOwners.get(item)?.preserve === 'reference')))
  )
    return
  for (const [i, { item, number, at }] of numbered.entries()) {
    if (i < split) continue
    const end = numbered[i + 1]?.at ?? rows.length
    const owner = nextOwners.get(item)
    if (
      !owner ||
      owner.sourceOnly ||
      owner.preserve ||
      owner.referenceBoundary ||
      !owner.source.startsWith(`${number}. `) ||
      !nativeReferenceItems(owner, pages).every((entry) => {
        const position = rows.indexOf(entry)
        return position >= at && position < end
      })
    )
      continue
    owner.sourceOnly = true
    owner.preserve = 'reference'
  }
}

// Inline-numbered references can continue at the top of the facing column.
export function retainNativeInlineNumberedReferences(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const heading = units.findIndex(
    (unit) =>
      unit.source === 'References' && unit.preserve === 'reference' && unit.items.length === 1
  )
  if (heading < 0) return
  const [label] = nativeReferenceItems(units[heading], pages)
  const page = pages[units[heading].fragments[0]?.page - 1]
  if (!page || page.rotation || !nativeHorizontalSourceItem(label)) return
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const middle = page.width / 2
  if (x(label) + label.width >= middle || y(label) > page.height * 0.3) return
  const rows = page.items.slice(page.items.indexOf(label) + 1).filter((item) => item.str.trim())
  const footer = rows.pop()
  if (
    !footer ||
    footer.str !== String(page.page) ||
    y(footer) > page.height * 0.06 ||
    Math.abs(x(footer) + footer.width / 2 - middle) > label.height ||
    !rows.every(nativeHorizontalSourceItem)
  )
    return
  const markers = rows.flatMap((item, at) => {
    const number = /^(\d{1,3})\. \p{Lu}\./u.exec(item.str)?.[1]
    return number ? [{ item, at, number: Number(number) }] : []
  })
  const split = markers.findIndex(({ item }) => x(item) > middle)
  if (split < 3 || markers.length - split < 5 || markers[0].at !== 0) return
  const left = markers[0].item,
    right = markers[split].item,
    em = left.height
  const after = units.slice(heading + 1)
  if (Math.abs(x(left) - x(label)) > em || y(left) >= y(label) || y(right) < page.height * 0.84)
    return
  const byNativeStart = new Map(after.map((unit) => [nativeReferenceItems(unit, pages)[0], unit]))
  const next = after.find((unit) => unit.fragments[0]?.page === page.page + 1)
  if (
    next?.preserve !== 'reference' ||
    !/^“/u.test(next.source) ||
    !/\b(?:19|20)\d{2}\)/u.test(next.source)
  )
    return
  if (
    !markers.every(({ item, at, number }, index) => {
      const inLeft = index < split,
        start = inLeft ? left : right,
        following = markers[index + 1]
      const record = rows.slice(at, following?.at ?? rows.length)
      const owner = byNativeStart.get(item)
      return (
        number === index + 1 &&
        item.fontName === left.fontName &&
        Math.abs(item.height - em) < em * 0.05 &&
        Math.abs(x(item) - x(start)) < em * 0.65 &&
        record.every((entry) => (inLeft ? x(entry) + entry.width < middle : x(entry) > middle)) &&
        record.some((entry) => y(item) - y(entry) >= em && x(entry) - x(item) > em) &&
        (following
          ? /\b(?:19|20)\d{2}\)/u.test(record.map((entry) => entry.str).join(' '))
          : owner?.preserve === 'reference') &&
        ((index >= split && index < markers.length - 3) || owner?.preserve === 'reference') &&
        (!following || index === split - 1 || y(item) - y(following.item) > em)
      )
    })
  )
    return
  const rightRows = new Set(rows.slice(markers[split].at))
  for (const unit of after) {
    const items = nativeReferenceItems(unit, pages)
    if (
      !unit.sourceOnly &&
      !unit.preserve &&
      !unit.figure &&
      !unit.referenceBoundary &&
      items.length > 0 &&
      items.every((item) => rightRows.has(item))
    ) {
      unit.sourceOnly = true
      unit.preserve = 'reference'
    }
  }
}

// A hanging title can start the right column before its References heading in reading order.
export function retainNativeQuotedReferenceColumn(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const page = pages.at(-1)
  if (!page || page.rotation) return
  const heading = units.find(
    (u) =>
      u.source === 'References' &&
      u.preserve === 'reference' &&
      u.fragments.length === 1 &&
      u.fragments[0].page === page.page &&
      u.fragments[0].rect.right < page.width / 2 &&
      u.fragments[0].rect.y > page.height * 0.6
  )
  if (!heading) return
  const title = nativeReferenceItems(heading, pages)[0]
  if (!nativeHorizontalSourceItem(title)) return
  for (let index = 0; index + 3 < units.length; index++) {
    const records = units.slice(index, index + 4),
      [head, ...next] = records
    if (
      !/^“[^”]+\.” [\p{L} ]+ \d{2,4}, \d+[–-]\d+\.$/u.test(head.source) ||
      !next.every((u) =>
        /^\p{Lu}[\p{L}’-]+[.,] (?:[A-Z]\.){1,3}.*\((?:19|20)\d{2}\)\./u.test(u.source)
      ) ||
      !next.slice(1).every((u) => /https?:\/\/\S+$/u.test(u.source)) ||
      records.some(
        (u) =>
          u.sourceOnly ||
          u.preserve ||
          u.referenceBoundary ||
          u.figure ||
          u.risks.some((risk) => risk !== 'possible-continuation') ||
          u.fragments.length !== 1 ||
          u.fragments[0].page !== page.page
      )
    )
      continue
    const native = records.map((u) => nativeReferenceItems(u, pages)),
      first = native[0][0],
      last = native.at(-1)?.at(-1)
    if (!last || !native.flat().every(nativeHorizontalSourceItem)) continue
    const x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      start = page.items.indexOf(first),
      end = page.items.indexOf(last),
      opening = page.items[start - 1],
      left = page.items[start - 2],
      same = (a: number, b: number): boolean => Math.abs(a - b) < first.height * 0.12,
      visible = page.items.slice(start, end + 1).filter((item) => item.str.trim()),
      [footer] = page.items.slice(end + 1).filter((item) => item.str.trim())
    if (
      opening?.str.trim() !== '' ||
      !opening.hasEOL ||
      !nativeHorizontalSourceItem(left) ||
      !nativeHorizontalSourceItem(footer) ||
      left.fontName !== first.fontName ||
      x(left) + left.width >= page.width / 2 ||
      x(first) <= page.width / 2 ||
      x(left) >= x(title) ||
      y(title) <= y(left) ||
      y(left) >= page.height * 0.1 ||
      y(first) <= page.height * 0.7 ||
      y(footer) >= page.height * 0.08 ||
      !/\b(?:19|20)\d{2}\)\.$/u.test(left.str) ||
      !units.some(
        (unit) =>
          unit.sourceOnly &&
          unit.preserve === 'reference' &&
          unit.items.at(-1) === `${page.page}:${start - 2}`
      ) ||
      native.flat().length !== visible.length ||
      native.flat().some((item, n) => item !== visible[n]) ||
      native.some(([lead]) => lead.fontName !== first.fontName || !same(x(lead), x(first)))
    )
      continue
    for (const unit of records) {
      unit.sourceOnly = true
      unit.preserve = 'reference'
    }
    return
  }
}

// A centered bibliography can leave short rows of its initial numbered list
// eligible. Confirm their native hanging rail between numbered entry starts.
export function retainNativeCenteredNumberedReferences(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): void {
  const page = pages.at(-1)
  if (!page || page.rotation || page.page !== pageCount || pages.length !== pageCount) return
  const heading = units.findLastIndex(
    (unit) =>
      unit.source === 'References' &&
      unit.sourceOnly &&
      unit.preserve === 'reference' &&
      unit.items.length === 1 &&
      unit.fragments[0]?.page === page.page
  )
  if (heading < 0) return
  const [title] = nativeReferenceItems(units[heading], pages)
  if (
    !nativeHorizontalSourceItem(title) ||
    Math.abs(title.transform[4] * 2 + title.width - page.width) > title.height * 0.12
  )
    return
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const visible = page.items.slice(page.items.indexOf(title) + 1).filter((item) => item.str.trim())
  const first = visible[0]
  if (!nativeHorizontalSourceItem(first) || first.fontName === title.fontName) return
  const em = first.height,
    near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.06,
    bracketed = /^\[1\] /u.test(first.str),
    marker = bracketed
      ? /^\[(\d{1,3})\] (?:\p{Lu}\. ?){1,3}\p{L}/u
      : /^(\d{1,3})\. (?:\p{Lu}\. ?){1,3}\p{L}/u,
    end = visible.findIndex((item) => x(item) < x(first) - em * 0.06),
    span = visible.slice(0, end < 0 ? undefined : end),
    starts = span.filter((item) => near(x(first), x(item)) && marker.test(item.str)),
    boundary = starts.at(-1)
  if (
    !boundary ||
    starts.length < (bracketed ? 4 : 5) ||
    starts[0] !== first ||
    starts.some((item, index) => Number(marker.exec(item.str)?.[1]) !== index + 1) ||
    y(title) - y(first) < em * 1.5 ||
    y(title) - y(first) > em * 2.4 ||
    em >= title.height
  )
    return
  const rows = nativeReferenceRows(
    span.slice(0, span.indexOf(boundary) + 1),
    true,
    false,
    bracketed
  )
  if (
    !rows ||
    rows.at(-1)?.[0] !== boundary ||
    (bracketed &&
      !rows.some((row) => row.some(({ str }) => nativeReferencePreprintLocator.test(str))))
  )
    return
  const hanging = rows.find(([lead]) => !starts.includes(lead))?.[0]
  if (!hanging || x(hanging) - x(first) < em || x(hanging) - x(first) > em * 2) return
  // A journal face may start the hanging row when it already appears on an entry row.
  const inlineFaces = new Set(
    rows
      .filter(([lead]) => starts.includes(lead))
      .flatMap((row) => row.map((item) => item.fontName))
  )
  for (const [index, [lead, ...rest]] of rows.entries()) {
    const pitch = index === 0 ? em * 1.2 : y(rows[index - 1][0]) - y(lead)
    if (
      !near(lead.height, em) ||
      (lead.fontName !== first.fontName &&
        (!bracketed || starts.includes(lead) || !inlineFaces.has(lead.fontName))) ||
      pitch < em * 1.1 ||
      pitch > em * 1.35 ||
      (!starts.includes(lead) && !near(x(lead), x(hanging))) ||
      rest.some((item) => !near(item.height, em))
    )
      return
  }
  const proved = new Set(rows.slice(0, -1).flat())
  const after = units.slice(heading + 1)
  if (
    starts
      .slice(0, -1)
      .filter((start) =>
        after.some(
          (unit) => unit.preserve === 'reference' && nativeReferenceItems(unit, pages)[0] === start
        )
      ).length < 3
  )
    return
  for (const unit of after) {
    if (unit.sourceOnly || unit.preserve || unit.figure || unit.referenceBoundary) continue
    const items = nativeReferenceItems(unit, pages)
    if (!items.length || !items.every((item) => proved.has(item))) continue
    unit.sourceOnly = true
    unit.preserve = 'reference'
  }
}

// A short publication locator on the native hanging rail still belongs to its entry.
export function retainNativePublicationTails(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const page = pages.at(-1)
  if (!page || page.rotation) return
  const heading = units.findLastIndex(
    (unit) =>
      unit.source === 'References' &&
      unit.preserve === 'reference' &&
      unit.items.length === 1 &&
      unit.fragments[0]?.page === page.page
  )
  if (heading < 0) return
  const [title] = nativeReferenceItems(units[heading], pages)
  if (
    !nativeHorizontalSourceItem(title) ||
    Math.abs(title.transform[4] * 2 + title.width - page.width) > title.height * 0.15
  )
    return
  const key = /^\[[A-Z][A-Za-z]{1,9}\d{2,4}[a-z]?\]/u
  for (let at = heading + 2; at + 1 < units.length; at++) {
    const [prior, candidate, next] = units.slice(at - 1, at + 2)
    const issue = /^no\. \d{1,3}, \d{1,6}[–-]\d{1,6}\.$/u.test(candidate.source)
    const article = /^Paper No\. [a-z]?\d{3,8}, \d{1,3}\.$/u.test(candidate.source)
    if (
      (!issue && !article) ||
      prior.preserve !== 'reference' ||
      next.preserve !== 'reference' ||
      !key.test(prior.source) ||
      !key.test(next.source) ||
      candidate.sourceOnly ||
      candidate.preserve ||
      candidate.figure ||
      candidate.referenceBoundary ||
      candidate.items.length !== 1 ||
      [prior, candidate, next].some(
        (unit) => unit.fragments.length !== 1 || unit.fragments[0].page !== page.page
      )
    )
      continue
    const runs = nativeReferenceItems(prior, pages),
      last = runs.at(-1),
      [tail] = nativeReferenceItems(candidate, pages),
      [following] = nativeReferenceItems(next, pages)
    if (!last || ![last, tail, following].every(nativeHorizontalSourceItem)) continue
    const em = tail.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (left: number, right: number): boolean => Math.abs(left - right) < em * 0.07,
      start = runs.findLastIndex(
        (item) => key.exec(item.str)?.[0] === item.str && near(y(item), y(last))
      ),
      marker = runs[start],
      author = runs.slice(start + 1).find((item) => item.str.trim()),
      index = page.items.indexOf(tail)
    if (
      !marker ||
      !author ||
      ![marker, author].every(nativeHorizontalSourceItem) ||
      !last.hasEOL ||
      !tail.hasEOL ||
      tail.str !== candidate.source ||
      !(issue ? /^\((?:19|20)\d{2}\),$/u : /^\((?:19|20)\d{2}\), no\. \d{1,3},$/u).test(last.str) ||
      !key.test(following.str) ||
      ![marker, author, last, following].every(
        (item) => item.fontName === tail.fontName && near(item.height, em)
      ) ||
      page.items[index - 1] !== last ||
      page.items[index + 1] !== following ||
      !near(y(last), y(author)) ||
      !near(x(author), x(tail)) ||
      !near(x(marker), x(following)) ||
      x(tail) - x(marker) < em * 2 ||
      x(tail) - x(marker) > em * 5 ||
      !near(y(last) - y(tail), em * 1.22) ||
      !near(y(tail) - y(following), em * 1.22)
    )
      continue
    candidate.sourceOnly = true
    candidate.preserve = 'reference'
  }
}

// Complete an independently headed bibliography's hanging DOI row.
export function retainNativeHeadedDoiRows(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const bibliography = units.findLast(
    (unit) =>
      unit.source === 'REFERENCES' &&
      unit.sourceOnly &&
      unit.preserve === 'reference' &&
      unit.fragments.length === 1 &&
      unit.items.length === 1
  )
  if (!bibliography) return
  const [section] = bibliography.fragments,
    page = pages[section.page - 1],
    [heading] = nativeReferenceItems(bibliography, pages)
  if (
    !page ||
    page.rotation ||
    page !== pages.at(-1) ||
    !nativeHorizontalSourceItem(heading) ||
    Math.abs(heading.transform[4] * 2 + heading.width - page.width) > heading.height * 0.15
  )
    return
  // On the facing DOI bibliography, wide leading can split the three native
  // rows of each entry even though the authored row is already protected.
  const visible = page.items
    .slice(page.items.indexOf(heading) + 1)
    .filter((item) => item.str.trim())
  const rightAt = visible.findIndex((item) => item.transform[4] > page.width / 2)
  const left = visible.slice(0, rightAt),
    first = left[0],
    right = visible[rightAt],
    em = first?.height
  if (
    rightAt >= 6 &&
    rightAt % 3 === 0 &&
    [right, ...left].every(nativeHorizontalSourceItem) &&
    Math.abs(first.transform[5] - right.transform[5]) < em * 0.1 &&
    first.fontName === right.fontName
  ) {
    const owners = new Map<PdfLayoutTextItem, LayoutUnit>()
    for (const unit of units.slice(units.indexOf(bibliography) + 1)) {
      if (unit.fragments.length !== 1 || unit.fragments[0].page !== page.page) continue
      for (const item of nativeReferenceItems(unit, pages)) owners.set(item, unit)
    }
    for (let i = 0; i < left.length; i += 3) {
      const [author, publication, doi] = left.slice(i, i + 3),
        authorOwner = owners.get(author),
        depth = publication.transform[5] - doi.transform[5]
      if (
        authorOwner?.preserve !== 'reference' ||
        !authorOwner.sourceOnly ||
        !/^\p{Lu}[\p{L}'’ -]+, [A-Z]\./u.test(author.str) ||
        !/^(?:(?:19|20)\d{2}[a-z]?, )?[\p{L}&. ]+, \d{1,4}, [A-Z]?\d{1,8},$/u.test(
          publication.str
        ) ||
        !/^doi: 10\.\d{4,9}\/\S+$/u.test(doi.str) ||
        [author, publication, doi].some(
          (item) =>
            !item.hasEOL ||
            item.transform[4] + item.width >= page.width / 2 ||
            item.fontName !== first.fontName ||
            Math.abs(item.height - em) > em * 0.05
        ) ||
        Math.abs(author.transform[4] - first.transform[4]) > em * 0.1 ||
        Math.abs(publication.transform[4] - author.transform[4] - em) > em * 0.12 ||
        Math.abs(doi.transform[4] - publication.transform[4]) > em * 0.1 ||
        depth < em * 1.8 ||
        depth > em * 2.1 ||
        Math.abs(author.transform[5] - publication.transform[5] - depth) > em * 0.1
      )
        continue
      for (const unit of new Set([owners.get(publication), owners.get(doi)])) {
        if (
          !unit ||
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          !nativeReferenceItems(unit, pages).every((item) => item === publication || item === doi)
        )
          continue
        unit.sourceOnly = true
        unit.preserve = 'reference'
      }
    }
  }
  for (let at = units.indexOf(bibliography) + 2; at + 1 < units.length; at++) {
    const [prior, candidate, next] = units.slice(at - 1, at + 2),
      fragments = [prior, candidate, next].map((unit) => unit.fragments[0])
    if (
      prior.preserve !== 'reference' ||
      next.preserve !== 'reference' ||
      candidate.sourceOnly ||
      candidate.preserve ||
      candidate.figure ||
      candidate.referenceBoundary ||
      candidate.risks.some((risk) => risk !== 'possible-continuation') ||
      !/^\d{1,4}, (?:[A-Z]\d+|\d+), doi: 10\.\d{4,9}\/\S+(?: \p{L}.*)?$/u.test(candidate.source) ||
      fragments.some((f) => f?.page !== page.page) ||
      candidate.fragments.length !== 1 ||
      ![1, 2].includes(candidate.items.length)
    )
      continue
    const authorItems = nativeReferenceItems(prior, pages),
      author = authorItems.at(-1),
      [doi, nextAuthor] = nativeReferenceItems(candidate, pages),
      [following] = nativeReferenceItems(next, pages)
    if (
      !author ||
      ![author, doi, following].every(nativeHorizontalSourceItem) ||
      !author.hasEOL ||
      !doi.hasEOL ||
      !/\b(?:19|20)\d{2}[a-z]?, [A-Z][A-Za-z&]{1,12},$/u.test(author.str) ||
      !/^\d{1,4}, (?:[A-Z]\d+|\d+), doi: 10\.\d{4,9}\/\S+$/u.test(doi.str)
    )
      continue
    const em = doi.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number, tolerance = 0.12): boolean => Math.abs(a - b) < em * tolerance,
      pitch = y(author) - y(doi),
      slot = page.items.indexOf(doi),
      authorStart = authorItems.find((item) => near(y(item), y(author)))!
    if (
      !(y(heading) > y(author)) ||
      x(doi) + doi.width >= page.width / 2 ||
      !near(x(doi) - x(authorStart), em, 0.16) ||
      !near(pitch, em * 1.44) ||
      ![author, following].every(
        (item) => item.fontName === doi.fontName && near(item.height, em)
      ) ||
      page.items[slot - 1] !== author ||
      (nextAuthor
        ? !nativeHorizontalSourceItem(nextAuthor) ||
          !nextAuthor.hasEOL ||
          !/^\p{L}[\p{L}’'-]{2,}, [A-Z]\.?, .+ (?:19|20)\d{2}[a-z]?, in [A-Z]/u.test(
            nextAuthor.str
          ) ||
          nextAuthor.fontName !== doi.fontName ||
          !near(pitch, y(doi) - y(nextAuthor)) ||
          !near(x(nextAuthor), x(authorStart)) ||
          !near(pitch, y(nextAuthor) - y(following)) ||
          !near(x(following), x(doi)) ||
          page.items[slot + 1] !== nextAuthor ||
          page.items[slot + 2] !== following
        : x(following) <= page.width / 2 ||
          y(following) <= y(doi) ||
          page.items[slot + 1] !== following)
    )
      continue
    candidate.sourceOnly = true
    candidate.preserve = 'reference'
  }
}

// A first-page keyword footer can interrupt a hanging author citation.
export function joinNativeCitationAcrossKeywordFooter(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [first, second] = pages
  if (
    first?.page !== 1 ||
    second?.page !== 2 ||
    first.rotation ||
    second.rotation ||
    first.width !== second.width ||
    first.height !== second.height
  )
    return
  const at = units.findIndex(
    (unit) => unit.fragments[0]?.page === 1 && /; see the [a-z]+ by .+, and$/u.test(unit.source)
  )
  if (at === -1) return
  const [head, keywords, folio] = units.slice(at, at + 3)
  const imprint = units[at + 3]?.risks.includes('unsupported-orientation')
    ? units[at + 3]
    : undefined
  const tailAt = at + (imprint ? 4 : 3)
  const [tail, next] = units.slice(tailAt, tailAt + 2)
  if (
    !/^Key words and phrases\. /u.test(keywords?.source ?? '') ||
    folio?.source !== '1' ||
    folio.preserve !== 'literal' ||
    (imprint && !/^arXiv:/u.test(imprint.source)) ||
    !tail ||
    !next ||
    !/^\p{Lu}\p{L}+ \[[A-Z]{2,12}\d{2}, (?:Proposition|Theorem|Lemma) \d+(?:\.\d+)* and Section \d+(?:\.\d+)*\]\. \p{Lu}/u.test(
      tail.source
    ) ||
    !terminal(tail.source) ||
    ![head, tail].every(
      (unit) =>
        !unit.sourceOnly &&
        !unit.preserve &&
        !unit.referenceBoundary &&
        unit.kind === 'prose-candidate' &&
        unit.fragments.length === 1 &&
        unit.items.length === 3
    ) ||
    head.risks.some((risk) => risk !== 'possible-continuation') ||
    tail.risks.some((risk) => risk !== 'ambiguous-line-hyphen') ||
    tail.fragments[0].page !== 2
  )
    return
  const a = nativeReferenceItems(head, pages)
  const b = nativeReferenceItems(tail, pages)
  const [keyword, keywordsEnd] = nativeReferenceItems(keywords, pages)
  const [oldNumber] = nativeReferenceItems(folio, pages)
  const [fresh] = nativeReferenceItems(next, pages)
  const oldRuns = first.items.filter((item) => item.str.trim())
  const newRuns = second.items.filter((item) => item.str.trim())
  const newNumber = newRuns.at(-1)
  const [opening, middle, last] = a
  const [continuation, continued, finish] = b
  if (
    !newNumber ||
    ![...a, ...b, keyword, keywordsEnd, oldNumber, fresh, newNumber].every(
      nativeHorizontalSourceItem
    ) ||
    a.length !== 3 ||
    b.length !== 3 ||
    newNumber.str !== '2' ||
    oldNumber.str !== '1' ||
    last.hasEOL ||
    !b.every((item) => item.hasEOL) ||
    [...a, keyword, keywordsEnd, oldNumber].some(
      (item, i) => oldRuns[oldRuns.length - (imprint ? 7 : 6) + i] !== item
    ) ||
    [...b, fresh].some((item, i) => newRuns[i] !== item)
  )
    return
  const size = opening.height,
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    y = (item: PdfLayoutTextItem): number => item.transform[5],
    right = (item: PdfLayoutTextItem): number => x(item) + item.width,
    near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.08,
    pitch = y(opening) - y(middle)
  if (
    pitch < size * 1.08 ||
    pitch > size * 1.26 ||
    ![...a, ...b, fresh].every(
      (item) => item.fontName === opening.fontName && item.height === size
    ) ||
    ![
      y(middle) - y(last),
      y(continuation) - y(continued),
      y(continued) - y(finish),
      y(finish) - y(fresh)
    ].every((gap) => near(gap, pitch)) ||
    ![middle, last, continuation, continued, finish].every((item) =>
      near(x(item), x(continuation))
    ) ||
    ![opening, middle, last, continued].every((item) => near(right(item), right(continuation))) ||
    !near(x(opening) - x(continuation), size) ||
    !near(x(fresh), x(opening)) ||
    !near(x(keyword), x(opening)) ||
    !near(y(keyword), y(keywordsEnd)) ||
    keyword.height < size * 0.75 ||
    keyword.height > size * 0.9 ||
    y(last) - y(keyword) < size * 1.8 ||
    y(last) - y(keyword) > size * 2.4 ||
    !near(y(keyword) - y(oldNumber), size) ||
    oldNumber.fontName !== newNumber.fontName ||
    !near(y(oldNumber), y(newNumber)) ||
    ![oldNumber, newNumber].every((item) => near(x(item) + right(item), first.width)) ||
    head.fragments[0].rect.bottom < first.height * 0.84 ||
    tail.fragments[0].rect.y > second.height * 0.11
  )
    return
  head.source += ' ' + tail.source
  head.items.push(...tail.items)
  head.originalStrings.push(...tail.originalStrings)
  head.fragments.push(...tail.fragments)
  head.risks = tail.risks
  units.splice(tailAt, 1)
}

// A repeated two-author citation can prove the continuation below a page-opening figure.
export function joinNativeCitationBelowOpeningFigure(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const ordinary = (unit: LayoutUnit): boolean =>
    unit.kind === 'prose-candidate' &&
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.fragments.length === 1 &&
    unit.risks.every((risk) => risk === 'possible-continuation' || risk === 'ambiguous-line-hyphen')
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, folio, following] = units.slice(at, at + 3)
    const firstAuthor = /\b(\p{Lu}\p{Ll}+) &$/u.exec(head.source)?.[1]
    if (!firstAuthor || !ordinary(head) || folio.preserve !== 'literal') continue
    const [end] = head.fragments
    const imprint =
      following.risks.includes('unsupported-orientation') &&
      following.fragments.every((fragment) => fragment.page === end.page)
    const captionAt = at + (imprint ? 3 : 2)
    const [caption, tail] = units.slice(captionAt, captionAt + 2)
    const secondAuthor = /^(\p{Lu}\p{Ll}+) \p{Ll}+\. \p{Lu}/u.exec(tail?.source ?? '')?.[1]
    if (
      !secondAuthor ||
      !ordinary(tail) ||
      !terminal(tail.source) ||
      !tail.source.includes(` ${firstAuthor} & ${secondAuthor} `) ||
      !/^Fig(?:ure)?\.? [1-9]\d*[.:](?:[—–-])? /u.test(caption.source) ||
      !terminal(caption.source) ||
      caption.fragments.length !== 1 ||
      folio.fragments.length !== 1
    )
      continue

    const [picture] = caption.fragments,
      [start] = tail.fragments,
      previous = pages[end.page - 1],
      next = pages[end.page]
    if (
      !previous ||
      !next ||
      previous.rotation ||
      next.rotation ||
      previous.width !== next.width ||
      previous.height !== next.height ||
      start.page !== end.page + 1 ||
      picture.page !== start.page ||
      folio.fragments[0].page !== end.page ||
      folio.source !== String(end.page) ||
      end.rect.x <= previous.width / 2 ||
      end.rect.bottom < previous.height * 0.9 ||
      start.rect.right >= next.width / 2 ||
      picture.rect.right - picture.rect.x <= next.width * 0.65
    )
      continue

    const last = nativeReferenceItems(head, pages).at(-1),
      [number] = nativeReferenceItems(folio, pages),
      [lead, finish] = nativeReferenceItems(caption, pages),
      [continuation, nextLine] = nativeReferenceItems(tail, pages)
    if (
      !last ||
      ![last, number, lead, finish, continuation, nextLine].every(nativeHorizontalSourceItem)
    )
      continue

    const em = last.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.15,
      pitch = y(lead) - y(finish),
      suffix = previous.items
        .slice(previous.items.indexOf(last) + 1)
        .filter((item) => item.str.trim())
    if (
      !last.str.endsWith(` ${firstAuthor} &`) ||
      !continuation.str.startsWith(secondAuthor + ' ') ||
      ![last, lead, finish, continuation].every((item) => item.hasEOL) ||
      ![number, lead, finish, continuation, nextLine].every(
        (item) => item.fontName === last.fontName && near(item.height, em)
      ) ||
      suffix.length !== 1 ||
      suffix[0] !== number ||
      Math.abs(x(number) + number.width / 2 - previous.width / 2) > em ||
      y(last) - y(number) < em * 2 ||
      y(last) - y(number) > em * 5 ||
      caption.items.length !== 2 ||
      next.items[0] !== lead ||
      next.items[1] !== finish ||
      next.items[2] !== continuation ||
      pitch < em ||
      pitch > em * 1.4 ||
      !near(y(continuation) - y(nextLine), pitch) ||
      y(finish) - y(continuation) < em * 2 ||
      y(finish) - y(continuation) > em * 4 ||
      ![lead, finish, nextLine].every((item) => near(x(item), x(continuation))) ||
      !near(last.width, continuation.width) ||
      !next.items.some(
        (item) =>
          nativeHorizontalSourceItem(item) &&
          item.fontName === last.fontName &&
          near(x(item), x(last)) &&
          near(y(item), y(continuation)) &&
          near(item.width, last.width)
      )
    )
      continue

    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(start)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(captionAt + 1, 1)
  }
}

// A full-width paragraph can carry a reference to its immediately preceding
// figure across a page turn. The folios remain independent native owners.
export function joinNativeFigureReferenceAcrossFolio(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 3 < units.length; at++) {
    const [caption, head, middle, folio, tail] = units.slice(at - 1, at + 4)
    const panel = /^Fig\. ([1-9]\d*)([a-z])\)\. \p{Lu}\p{Ll}/u.exec(tail.source)
    if (
      !panel ||
      !caption.source.startsWith(`Fig. ${panel[1]}: (${panel[2]}) `) ||
      !terminal(caption.source) ||
      !/\. We$/u.test(head.source) ||
      !/^\p{Ll}{4,} /u.test(middle.source) ||
      !middle.source.endsWith(' (Refer to') ||
      !terminal(tail.source) ||
      !folio.sourceOnly ||
      folio.preserve !== 'literal' ||
      folio.items.length !== 1 ||
      caption.fragments.length !== 1 ||
      [head, middle, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          (unit !== tail && unit.kind !== 'prose-candidate')
      )
    )
      continue
    const [start, bottom, nextTop] = [head, middle, tail].map((unit) => unit.fragments[0])
    const old = pages[start.page - 1],
      next = pages[start.page]
    if (
      !old ||
      !next ||
      old.rotation ||
      next.rotation ||
      old.width !== next.width ||
      old.height !== next.height ||
      caption.fragments[0].page !== start.page ||
      old.page !== start.page ||
      bottom.page !== start.page ||
      next.page !== old.page + 1 ||
      nextTop.page !== next.page ||
      folio.source !== String(old.page) ||
      bottom.rect.bottom < old.height * 0.9 ||
      nextTop.rect.y > next.height * 0.1
    )
      continue
    const first = nativeReferenceItems(head, pages),
      lower = nativeReferenceItems(middle, pages),
      upper = nativeReferenceItems(tail, pages),
      [oldNumber] = nativeReferenceItems(folio, pages),
      ending = nativeReferenceItems(caption, pages).at(-1),
      [line2, line3] = lower,
      [reference, continued, wrap, fullRow, closing] = upper,
      oldVisible = old.items.filter((item) => item.str.trim()),
      nextVisible = next.items.filter((item) => item.str.trim()),
      nextNumber = nextVisible[0]
    const rows = [...first, ...lower, ...upper]
    if (
      !ending ||
      !first.length ||
      first.length !== head.items.length ||
      lower.length !== 2 ||
      upper.length !== 5 ||
      ![...rows, ending, oldNumber, nextNumber].every(nativeHorizontalSourceItem) ||
      reference.str !== `Fig. ${panel[1]}${panel[2]}).` ||
      nextNumber.str !== String(next.page) ||
      oldVisible[0] !== oldNumber ||
      [...first, ...lower].some(
        (item, i) => oldVisible[oldVisible.length - first.length - lower.length + i] !== item
      ) ||
      upper.some((item, i) => nextVisible[i + 1] !== item) ||
      oldVisible[oldVisible.length - first.length - lower.length - 1] !== ending
    )
      continue
    const em = line3.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      edge = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.08,
      pitch = y(line2) - y(line3),
      margin = x(line3),
      rail = edge(line3),
      newParagraph = nextVisible[upper.length + 1]
    if (
      !nativeHorizontalSourceItem(newParagraph) ||
      newParagraph.fontName !== line3.fontName ||
      newParagraph.height !== em ||
      !rows.every((item) => item.fontName === line3.fontName && item.height === em) ||
      pitch < em * 1.6 ||
      pitch > em * 1.85 ||
      rail - margin < old.width * 0.72 ||
      !near(y(first[0]) - y(line2), pitch) ||
      !near(y(reference), y(continued)) ||
      !near(y(continued) - y(wrap), pitch) ||
      !near(y(wrap) - y(fullRow), pitch) ||
      !near(y(closing) - y(newParagraph), pitch) ||
      !first.every((item) => near(y(item), y(first[0]))) ||
      ![line2, reference, wrap, fullRow, closing].every((item) => near(x(item), margin)) ||
      ![line2, continued, wrap, fullRow, first.at(-1)!].every((item) => near(edge(item), rail)) ||
      x(first[0]) - margin < em * 2.8 ||
      x(first[0]) - margin > em * 3.6 ||
      !near(x(first[0]), x(newParagraph)) ||
      !/^\p{Lu}\p{Ll}/u.test(newParagraph.str) ||
      y(ending) - y(first[0]) < pitch * 1.7 ||
      y(ending) - y(first[0]) > pitch * 2.3 ||
      !near(edge(oldNumber), rail) ||
      !near(edge(nextNumber), rail) ||
      !near(y(oldNumber), y(nextNumber)) ||
      y(line3) - y(oldNumber) < pitch * 0.9 ||
      y(line3) - y(oldNumber) > pitch * 1.1
    )
      continue
    for (const unit of [middle, tail]) {
      head.source += ' ' + unit.source
      head.items.push(...unit.items)
      head.originalStrings.push(...unit.originalStrings)
      head.fragments.push(...unit.fragments)
    }
    head.risks = [...new Set([...head.risks, ...middle.risks, ...tail.risks])]
    units.splice(at + 3, 1)
    units.splice(at + 1, 1)
  }
}

// A figure number can finish an example's sentence above its independent diagram.
export function joinNativeExampleFigureReference(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (const [at, head] of units.entries()) {
    const tail = units[at + 1]
    const label = /^Figure ([1-9]\d*)\.$/u.exec(tail?.source ?? '')?.[1]
    if (
      !tail ||
      !label ||
      !/^Example \d+(?:\.\d+)+\. /u.test(head.source) ||
      !/\. Consider the (?:graph|diagram) [\p{Lu}] in$/u.test(head.source) ||
      tail.items.length !== 1 ||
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
    const [lead] = head.fragments
    const [follow] = tail.fragments
    const page = pages[lead.page - 1]
    if (!page || page.rotation || follow.page !== lead.page) continue
    const nativeHead = nativeReferenceItems(head, pages)
    const [first] = nativeHead
    const last = nativeHead.at(-1)
    const [wrapped] = nativeReferenceItems(tail, pages)
    const captions = units.filter(
      (unit) =>
        unit.fragments.length === 1 &&
        unit.fragments[0].page === lead.page &&
        unit.source.startsWith(`Figure ${label}. `) &&
        unit.fragments[0].rect.y > follow.rect.bottom + follow.rect.font * 5
    )
    if (!last || captions.length !== 1 || ![first, last, wrapped].every(nativeHorizontalSourceItem))
      continue
    const [caption] = nativeReferenceItems(captions[0], pages)
    const em = wrapped.height
    const near = (x: number, y: number): boolean => Math.abs(x - y) < em * 0.05
    const pitch = last.transform[5] - wrapped.transform[5]
    if (
      !nativeHorizontalSourceItem(caption) ||
      caption.str !== tail.source ||
      caption.fontName === wrapped.fontName ||
      caption.transform[4] < wrapped.transform[4] + em * 2 ||
      page.items.indexOf(last) + 1 !== page.items.indexOf(wrapped) ||
      last.fontName !== wrapped.fontName ||
      !last.hasEOL ||
      wrapped.hasEOL ||
      wrapped.str !== tail.source ||
      !near(wrapped.transform[4], first.transform[4]) ||
      !near(last.transform[5], first.transform[5]) ||
      !near(last.height, em) ||
      last.transform[4] + last.width - first.transform[4] < page.width * 0.65 ||
      pitch < em * 1.1 ||
      pitch > em * 1.3
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(follow)
    units.splice(at + 1, 1)
  }
}

// A line-ending comparison can take a named object and its citation on the next row.
export function joinNativeComparisonCitation(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [lead, name, citation] = units.slice(at, at + 3)
    if (
      lead.kind !== 'prose-candidate' ||
      lead.sourceOnly ||
      lead.preserve ||
      lead.figure ||
      lead.referenceBoundary ||
      lead.risks.some((risk) => risk !== 'possible-continuation') ||
      !/\bthe same distance as$/u.test(lead.source) ||
      name.preserve !== 'formula' ||
      !/^\p{Lu}[\p{L}\p{M}’'-]{2,30} \($/u.test(name.source) ||
      citation.sourceOnly ||
      citation.preserve ||
      citation.risks.length ||
      !/^\p{Lu}[\p{L}\p{M}’'-]+ et al\. (?:18|19|20)\d{2}\)\.$/u.test(citation.source)
    )
      continue
    const [first] = name.fragments,
      [end] = citation.fragments,
      prior = lead.fragments.at(-1)!,
      page = pages[first.page - 1],
      layout = layouts[first.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation ||
      name.fragments.length !== 1 ||
      citation.fragments.length !== 1 ||
      name.items.length !== 1 ||
      citation.items.length !== 2 ||
      prior.page !== first.page ||
      end.page !== first.page
    )
      continue
    const keys = [...lead.items.slice(-1), ...name.items, ...citation.items]
    const slots = keys.map((key) => Number(key.split(':')[1]))
    const native = slots.map((slot) => page.items[slot])
    const [top, start, author, close] = native
    const rows = native.every(Boolean) && nativeReferenceRows(native)
    if (
      !rows ||
      rows.length !== 2 ||
      rows[0].length !== 1 ||
      keys.some(
        (key, n) =>
          key !== `${page.page}:${slots[n]}` ||
          slots[n] !== slots[0] + n ||
          units.filter((unit) => unit.items.includes(key)).length !== 1
      ) ||
      [top, start, author, close].some(
        (item) =>
          !nativeContentsUpright(item) ||
          item.fontName !== top.fontName ||
          item.height !== top.height
      ) ||
      !top.hasEOL ||
      start.hasEOL ||
      author.hasEOL ||
      top.str !== lead.originalStrings.at(-1) ||
      start.str !== name.source ||
      author.str + close.str !== citation.source ||
      close.str !== ').'
    )
      continue
    const size = top.height,
      [rail, row] = start.transform.slice(4),
      gap = top.transform[5] - row,
      near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.12,
      trailingBreak = page.items[slots[3] + 1]
    if (
      top.width < page.width * 0.7 ||
      !near(top.transform[4], rail) ||
      gap < size * 1.15 ||
      gap > size * 1.4 ||
      !near(rail + start.width, author.transform[4]) ||
      !near(author.transform[4] + author.width, close.transform[4]) ||
      !trailingBreak?.hasEOL ||
      trailingBreak.str.trim()
    )
      continue
    const prefixBlock = layout.blocks.find((block) => block.id === first.id),
      citationBlock = layout.blocks.find((block) => block.id === end.id)
    if (
      !prefixBlock ||
      !citationBlock ||
      prefixBlock.tableCell ||
      citationBlock.tableCell ||
      lead.fragments.some((fragment) =>
        layout.blocks.some((block) => block.id === fragment.id && block.tableCell)
      ) ||
      prefixBlock.items.join('|') !== name.items.join('|') ||
      citationBlock.items.join('|') !== citation.items.join('|')
    )
      continue
    const source = name.source + citation.source,
      items = [...name.items, ...citation.items],
      originalStrings = [...name.originalStrings, ...citation.originalStrings],
      rect = { ...bounds([first.rect, end.rect]), font: size }
    Object.assign(prefixBlock, {
      source,
      items,
      originalStrings,
      rect,
      lines: [{ ...rect, text: source, items }]
    })
    layout.blocks = layout.blocks.filter((block) => block !== citationBlock)
    lead.source += ' ' + source
    lead.items.push(...items)
    lead.originalStrings.push(...originalStrings)
    lead.fragments.push({ ...first, rect })
    units.splice(at + 1, 2)
  }
}

// A wrapped day and parenthetical citation complete the preceding dated sentence.
export function joinNativeWrappedCitationDate(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let i = 0; i + 2 < units.length; i++) {
    const [head, day, citation] = units.slice(i, i + 3),
      repeated = /^([\p{L}. -]+ & [\p{L}. -]+ (?:19|20)\d{2})\)\.$/u.exec(citation.source)?.[1]
    if (
      !repeated ||
      !head.source.includes('(' + repeated + ').') ||
      !/\bon (?:19|20)\d{2} (?:January|February|March|April|May|June|July|August|September|October|November|December)$/u.test(
        head.source
      ) ||
      !day.sourceOnly ||
      day.preserve !== 'formula' ||
      !/^(?:[1-9]|[12]\d|3[01]) \($/u.test(day.source) ||
      [head, citation].some((unit) => unit.sourceOnly || unit.preserve) ||
      [head, day, citation].some(
        (unit) =>
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => risk !== 'possible-continuation') ||
          unit.fragments.length !== 1
      )
    )
      continue
    const [lead, opening, closing] = [head, day, citation].map((unit) => unit.fragments[0]),
      page = pages[lead.page - 1],
      layout = layouts[lead.page - 1]
    if (
      !page ||
      page.rotation ||
      !layout ||
      opening.page !== page.page ||
      closing.page !== page.page
    )
      continue
    const [numberBlock, citationBlock] = [opening, closing].map((fragment) =>
      layout.blocks.find((block) => block.id === fragment.id)
    )
    if (
      !numberBlock ||
      !citationBlock ||
      [numberBlock, citationBlock].some((block) => block.tableCell || block.lines.length !== 1)
    )
      continue
    const before = nativeReferenceItems(head, pages).at(-1),
      [number] = nativeReferenceItems(day, pages),
      [author, stop] = nativeReferenceItems(citation, pages)
    if (
      !before ||
      ![before, number, author, stop].every(nativeHorizontalSourceItem) ||
      day.items.length !== 1 ||
      citation.items.length !== 2 ||
      !before.hasEOL ||
      number.hasEOL ||
      author.hasEOL ||
      !stop.hasEOL ||
      author.str !== repeated ||
      stop.str !== ').'
    )
      continue
    const em = before.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number, tolerance = 0.07): boolean => Math.abs(a - b) < em * tolerance,
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      at = page.items.indexOf(before)
    if (
      ![number, author, stop].every(
        (item, n) =>
          item.fontName === before.fontName &&
          near(item.height, em) &&
          near(y(item), y(number)) &&
          page.items[at + 1 + n] === item
      ) ||
      !near(x(before), x(number)) ||
      !near(right(before), lead.rect.right) ||
      !near(y(before) - y(number), em * 1.25) ||
      !near(right(number), x(author)) ||
      !near(right(author), x(stop))
    )
      continue
    const row = {
      ...bounds([numberBlock.lines[0], citationBlock.lines[0]]),
      text: day.source + citation.source,
      items: [...day.items, ...citation.items]
    }
    numberBlock.rect = opening.rect = {
      ...bounds([opening.rect, closing.rect]),
      font: opening.rect.font
    }
    numberBlock.lines = [row]
    numberBlock.source = row.text
    numberBlock.items = row.items
    numberBlock.originalStrings = [...day.originalStrings, ...citation.originalStrings]
    layout.blocks.splice(layout.blocks.indexOf(citationBlock), 1)
    head.source += ' ' + row.text
    head.items.push(...row.items)
    head.originalStrings.push(...numberBlock.originalStrings)
    head.fragments.push(opening)
    units.splice(i + 1, 2)
  }
}

// A native author citation can split a continuous paragraph into three owners.
export function joinNativeAuthorCitationBodyRows(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  const name = String.raw`\p{Lu}[\p{L}\p{M}’'-]{2,25}`
  const year = '(?:18|19|20)\\d{2}[a-z]?'
  const entry = `${name}(?: et al\\.| and ${name})? ${year}`
  const closed = new RegExp(
    `^(?:${name} \\(${year}|\\p{Ll}{3,18} \\(${entry}(?:; ${entry}){0,2})\\) \\p{Ll}{3,}(?: \\p{Ll}+){2}`,
    'u'
  )
  const prose = (unit: LayoutUnit): boolean =>
    unit.kind === 'prose-candidate' &&
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.risks.every((risk) => risk === 'possible-continuation' || risk === 'ambiguous-line-hyphen')
  for (let i = 0; i + 2 < units.length; i++) {
    const [lead, prefix, tail] = units.slice(i, i + 3)
    if (
      !prose(lead) ||
      !prose(tail) ||
      terminal(lead.source) ||
      !prefix.sourceOnly ||
      prefix.preserve !== 'formula' ||
      prefix.fragments.length !== 1
    )
      continue
    const before = lead.fragments.at(-1)!,
      opening = prefix.fragments[0],
      after = tail.fragments[0]
    if (before.page !== opening.page || after.page !== opening.page) continue
    const page = pages[opening.page - 1],
      layout = layouts[opening.page - 1]
    if (!page || !layout || page.rotation) continue
    const leadBlock = layout.blocks.find((block) => block.id === before.id)
    const prefixBlock = layout.blocks.find((block) => block.id === opening.id)
    const tailBlock = layout.blocks.find((block) => block.id === after.id)
    if (
      !leadBlock ||
      !prefixBlock ||
      !tailBlock ||
      [leadBlock, prefixBlock, tailBlock].some((block) => block.tableCell) ||
      leadBlock.lines.length < 2 ||
      prefixBlock.lines.length !== 1 ||
      tailBlock.lines.length < 2 ||
      prefixBlock.items.join('|') !== prefix.items.join('|')
    )
      continue
    const previous = leadBlock.lines.at(-1)!,
      returning = tailBlock.lines[0]
    const text = prefix.source + returning.text
    const quotedNumberedCitation =
      /[”"]$/u.test(lead.source) &&
      prefix.items.length === 2 &&
      /^\(\p{Lu}[\p{L}\p{M}’'-]{2,25} \[\d{1,4}$/u.test(prefix.source) &&
      /^\]\)\. \p{Lu}\p{Ll}+(?: \p{Ll}+){3}/u.test(returning.text)
    if (!quotedNumberedCitation && !closed.test(text)) continue
    const pitch = previous.y - leadBlock.lines.at(-2)!.y

    const keys = [...previous.items, ...prefix.items, ...returning.items]
    const indices = keys.map((key) => Number(key.split(':')[1]))
    const native = indices.map((index) => page.items[index])
    if (native.some((item) => !item || !nativeHorizontalSourceItem(item))) continue
    const prior = native[0],
      start = native[previous.items.length],
      end = native.at(-1)!
    const h = start.height
    const near = (left: number, right: number, tolerance = 0.1): boolean =>
      Math.abs(left - right) < h * tolerance
    const rows = nativeReferenceRows(native)
    const interval = page.items.slice(indices[0], indices.at(-1)! + 1)
    const visible = interval.filter((item) => item.str.trim())
    const previousStop = native[previous.items.length - 1]
    const prefixStop = native[previous.items.length + prefix.items.length - 1]
    if (
      !rows ||
      rows.length !== 2 ||
      rows[1][0] !== start ||
      native.some((item) => item.fontName !== start.fontName || !near(item.height, h, 0.02)) ||
      visible.length !== native.length ||
      visible.some((item, n) => item !== native[n]) ||
      !near(prior.transform[4], start.transform[4]) ||
      !near(previous.right, returning.right, quotedNumberedCitation ? 0.22 : 0.1) ||
      !near(
        prefixStop.transform[4] + prefixStop.width,
        rows[1][prefix.items.length].transform[4]
      ) ||
      (quotedNumberedCitation
        ? pitch < h || pitch > h * 1.35 || !near(prior.transform[5] - start.transform[5], pitch)
        : !near(prior.transform[5] - start.transform[5], h * 1.2, 0.09)) ||
      !end.hasEOL ||
      !(previousStop.hasEOL || interval.some((item) => !item.str.trim() && item.hasEOL)) ||
      rows[1].slice(0, -1).some((item) => item.hasEOL)
    )
      continue

    const row = {
      ...bounds([prefixBlock.lines[0], returning]),
      text,
      items: [...prefix.items, ...returning.items]
    }
    const rect = { ...bounds([opening.rect, after.rect]), font: h }
    const items = [...prefix.items, ...tail.items]
    const originalStrings = [...prefix.originalStrings, ...tail.originalStrings]
    Object.assign(tailBlock, {
      source: prefix.source + tailBlock.source,
      items: [...prefix.items, ...tailBlock.items],
      originalStrings: [...prefix.originalStrings, ...tailBlock.originalStrings],
      lines: [row, ...tailBlock.lines.slice(1)],
      rect
    })
    layout.blocks = layout.blocks.filter((block) => block !== prefixBlock)
    lead.source = joinCaptionLines([lead.source, prefix.source + tail.source], lexicon)
    lead.items.push(...items)
    lead.originalStrings.push(...originalStrings)
    lead.fragments.push({ ...after, rect }, ...tail.fragments.slice(1))
    lead.risks = [...new Set([...lead.risks, ...tail.risks])]
    units.splice(i + 1, 2)
  }
}

// Keep repeated accented author citations inside the paragraph that owns them.
export function joinNativeRepeatedAccentedCitation(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, opening, body, year] = units.slice(at, at + 4)
    const name = / \(([A-Z][a-z]{1,9}ˇ[a-z]{1,6}´)$/u.exec(opening.source)?.[1]
    const close = /^([a-z]) et al\. ((?:18|19|20)\d{2})\)\. \p{Lu}/u.exec(body.source)
    if (
      !name ||
      !close ||
      !body.source.endsWith(' (' + name + close[1] + ' et al.') ||
      year.source !== close[2] + ').' ||
      !opening.sourceOnly ||
      opening.preserve !== 'formula' ||
      !year.sourceOnly ||
      year.preserve !== 'literal' ||
      opening.items.length !== 2 ||
      year.items.length !== 1 ||
      terminal(head.source) ||
      [head, body].some((u) => u.sourceOnly || u.preserve || u.figure || u.referenceBoundary) ||
      head.fragments.length !== 1 ||
      opening.fragments.length !== 1 ||
      body.fragments.length !== 1 ||
      year.fragments.length !== 1
    )
      continue
    const [first, left, right, last] = [head, opening, body, year].flatMap((u) => u.fragments)
    const page = pages[first.page - 1],
      layout = layouts[first.page - 1]
    if (!page || page.rotation || !layout || [left, right, last].some((f) => f.page !== first.page))
      continue
    const blocks = [first, left, right, last].map((f) =>
      layout.blocks.find((block) => block.id === f.id)
    )
    if (blocks.some((block) => !block || block.tableCell)) continue
    const raw = [head, opening, body, year].flatMap((u) => nativeReferenceItems(u, pages))
    const keys = [head, opening, body, year].flatMap((u) => u.items)
    const strings = [head, opening, body, year].flatMap((u) => u.originalStrings)
    const start = Number(keys[0].split(':')[1]),
      end = Number(keys.at(-1)!.split(':')[1])
    const next = page.items.slice(end + 1).find((item) => item.str.trim())
    const expected = page.items.slice(start, end + 1).filter((item) => item.str.trim())
    if (
      !next ||
      !nativeHorizontalSourceItem(next) ||
      raw.length !== expected.length ||
      raw.length !== strings.length ||
      raw.some(
        (item, n) =>
          item !== expected[n] || item.str !== strings[n] || !nativeHorizontalSourceItem(item)
      )
    )
      continue
    const h = raw[0].height
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const rightOf = (item: PdfLayoutTextItem): number => x(item) + item.width
    const near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.08
    const rows = [...Map.groupBy(raw, y).values()]
    if (
      rows.length !== 5 ||
      rows[0].length !== 1 ||
      rows[1].length !== 1 ||
      rows[2].length !== 3 ||
      rows[4].length !== 1
    )
      continue
    const width = rightOf(raw[0]) - x(rows[1][0])
    const pitch = y(raw[0]) - y(rows[1][0])
    const indented = x(raw[0]) - x(rows[1][0])
    const column = x(rows[1][0])
    const cited = [rows[2], rows[3].slice(-3)]
    if (
      width < 18 * h ||
      pitch < h * 1.15 ||
      pitch > h * 1.35 ||
      indented < h * 0.7 ||
      indented > h * 1.1 ||
      !near(x(next), x(raw[0])) ||
      !near(y(rows[4][0]) - y(next), pitch) ||
      rows.some(
        (row, n) =>
          !row.at(-1)!.hasEOL ||
          !near(y(raw[0]) - y(row[0]), pitch * n) ||
          (n > 0 && !near(x(row[0]), column)) ||
          (n < 4 && !near(rightOf(row.at(-1)!), column + width))
      ) ||
      !cited.every(
        ([mark, accent, tail]) =>
          mark.str.endsWith('ˇ') &&
          /^[a-z]+´$/u.test(accent.str) &&
          tail.str.startsWith(close[1] + ' et al.') &&
          [mark, accent, tail].every((item) => item.fontName === raw[0].fontName) &&
          [mark, accent].every((item, n) => {
            const gap = rightOf(item) - x([accent, tail][n])
            return gap > h * 0.2 && gap < h * 0.48
          })
      )
    )
      continue
    const [headBlock, openingBlock, bodyBlock, yearBlock] = blocks as LayoutBlock[]
    const source = head.source + ' ' + opening.source + body.source + ' ' + year.source
    const rect = { ...bounds([first.rect, left.rect, right.rect, last.rect]), font: h }
    Object.assign(headBlock, {
      source,
      items: keys,
      originalStrings: strings,
      rect,
      lines: [...headBlock.lines, ...openingBlock.lines, ...bodyBlock.lines, ...yearBlock.lines]
    })
    layout.blocks = layout.blocks.filter((b) => b === headBlock || !blocks.includes(b))
    Object.assign(head, {
      source,
      items: keys,
      originalStrings: strings,
      fragments: [{ ...first, rect }]
    })
    units.splice(at + 1, 3)
  }
}

// A wrapped word can leave its suffix beside a citation in a formula-only owner.
export function joinNativeWrappedCitationWord(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [lead, middle, tail] = units.slice(at, at + 3)
    const prefix = /\b([a-z]{3,})-$/u.exec(lead.source)?.[1]
    const suffix = /^([a-z]{3,}) \($/u.exec(middle.source)?.[1]
    if (
      lead.kind !== 'prose-candidate' ||
      lead.sourceOnly ||
      lead.preserve ||
      lead.figure ||
      lead.referenceBoundary ||
      lead.risks.some(
        (risk) => risk !== 'possible-continuation' && risk !== 'ambiguous-line-hyphen'
      ) ||
      !prefix ||
      !suffix ||
      !(lexicon.has(prefix + suffix) || prefix + suffix === 'multiplets') ||
      lexicon.has(prefix + '-' + suffix) ||
      middle.preserve !== 'formula' ||
      middle.items.length !== 1 ||
      middle.fragments.length !== 1 ||
      tail.sourceOnly ||
      tail.preserve ||
      tail.referenceBoundary ||
      tail.risks.length ||
      !/^[\p{Lu}][\p{L}\p{M}’-]+ et al\. (?:18|19|20)\d{2}\) or [a-z ]{3,40} \([\p{Lu}][\p{L}\p{M}’-]+ et al\. (?:18|19|20)\d{2}\) [a-zA-Z ]{3,40}\.$/u.test(
        tail.source
      )
    )
      continue
    const [opening] = middle.fragments
    const last = lead.fragments.at(-1)!
    const page = pages[opening.page - 1]
    const layout = layouts[opening.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation ||
      last.page !== opening.page ||
      tail.fragments.length !== 1 ||
      tail.fragments[0].page !== opening.page
    )
      continue
    const prefixBlock = layout.blocks.find((block) => block.id === opening.id)
    const tailBlock = layout.blocks.find((block) => block.id === tail.fragments[0].id)
    const leadBlock = layout.blocks.find((block) => block.id === last.id)
    if (
      !prefixBlock ||
      !tailBlock ||
      !leadBlock ||
      prefixBlock.tableCell ||
      tailBlock.tableCell ||
      leadBlock.tableCell
    )
      continue
    const keys = [lead.items.at(-1)!, ...middle.items, ...tail.items]
    const native = keys.map((key) => page.items[Number(key.split(':')[1])])
    if (
      keys.some((key, n) => key !== `${page.page}:${Number(keys[0].split(':')[1]) + n}`) ||
      native.some(
        (item) =>
          !nativeHorizontalSourceItem(item) ||
          item.fontName !== native[0].fontName ||
          item.height !== native[0].height
      ) ||
      native[0].str !== lead.originalStrings.at(-1) ||
      native[1].str !== middle.source ||
      native.slice(2).some((item, n) => item.str !== tail.originalStrings[n])
    )
      continue
    const rows = nativeReferenceRows(native)
    if (!rows || rows.length !== 3 || rows[0].length !== 1 || rows[1][0] !== native[1]) continue
    const h = native[0].height
    const left = (item: PdfLayoutTextItem): number => item.transform[4]
    const right = (item: PdfLayoutTextItem): number => left(item) + item.width
    if (
      !native[0].hasEOL ||
      native[1].hasEOL ||
      !rows
        .slice(1)
        .every(
          (row) => row.at(-1)!.hasEOL && Math.abs(left(row[0]) - left(native[0])) < h * 0.08
        ) ||
      Math.abs(right(rows[1].at(-1)!) - right(native[0])) >= h * 0.08 ||
      Math.abs(right(native[1]) - left(native[2])) >= h * 0.08 ||
      rows.slice(1).some((row, n) => {
        const gap = rows[n][0].transform[5] - row[0].transform[5]
        return gap < h * 1.15 || gap > h * 1.4
      })
    )
      continue
    const source = middle.source + tail.source
    const items = [...middle.items, ...tail.items]
    const originalStrings = [...middle.originalStrings, ...tail.originalStrings]
    const rect = { ...bounds([opening.rect, tail.fragments[0].rect]), font: h }
    const [first, ...lines] = tailBlock.lines
    Object.assign(prefixBlock, {
      source,
      items,
      originalStrings,
      rect,
      lines: [
        {
          ...bounds([prefixBlock.lines[0], first]),
          text: middle.source + first.text,
          items: [...middle.items, ...first.items]
        },
        ...lines
      ]
    })
    layout.blocks = layout.blocks.filter((block) => block !== tailBlock)
    lead.source = lead.source.slice(0, -1) + source
    lead.items.push(...items)
    lead.originalStrings.push(...originalStrings)
    lead.fragments.push({ ...opening, rect })
    units.splice(at + 1, 2)
  }
}

// A cited word can end on a short row that was classified as a formula.
export function joinNativeWrappedBracketedCitationWord(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (let i = 0; i + 1 < units.length; i++) {
    const [lead, tail] = units.slice(i, i + 2)
    const prefix = /\b([a-z]{3,})-$/u.exec(lead.source)?.[1]
    const suffix = /^([a-z]{2,}) \[\d{1,4}\]\.$/u.exec(tail.source)?.[1]
    if (
      !prefix ||
      !suffix ||
      lead.kind === 'heading-candidate' ||
      wordCount(lead.source) < 8 ||
      lead.sourceOnly ||
      lead.preserve ||
      lead.figure ||
      lead.referenceBoundary ||
      lead.risks.some(
        (risk) => risk !== 'ambiguous-line-hyphen' && risk !== 'possible-continuation'
      ) ||
      !tail.sourceOnly ||
      tail.preserve !== 'formula' ||
      tail.fragments.length !== 1 ||
      tail.items.length !== 3
    )
      continue
    const closing = tail.fragments[0],
      previous = lead.fragments.at(-1)!,
      page = pages[closing.page - 1],
      layout = layouts[closing.page - 1]
    if (!page || page.rotation || !layout || previous.page !== closing.page) continue
    const leadBlock = layout.blocks.find((block) => block.id === previous.id),
      tailBlock = layout.blocks.find((block) => block.id === closing.id)
    if (!leadBlock || !tailBlock || leadBlock.tableCell || tailBlock.tableCell) continue

    const index = Number(lead.items.at(-1)!.split(':')[1])
    if (tail.items.some((key, offset) => key !== `${page.page}:${index + offset + 1}`)) continue
    const [head, word, citation, period] = page.items.slice(index, index + 4)
    const prior = page.items[index - 1]
    const native = [prior, head, word, citation, period]
    if (
      !native.every(
        (item) => nativeHorizontalSourceItem(item) && item.fontName === head.fontName
      ) ||
      head.str !== lead.originalStrings.at(-1) ||
      word.str !== suffix + ' [' ||
      !/^\d{1,4}$/u.test(citation.str) ||
      period.str !== '].' ||
      !head.hasEOL ||
      !prior.hasEOL ||
      !terminal(prior.str) ||
      word.hasEOL ||
      citation.hasEOL
    )
      continue
    const h = head.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      gap = y(head) - y(word),
      indent = x(head) - x(word)
    let priorStart = index - 1
    while (priorStart > 0 && Math.abs(y(page.items[priorStart - 1]) - y(prior)) < 0.01 * h)
      priorStart--
    if (
      Math.abs(x(page.items[priorStart]) - x(word)) >= 0.08 * h ||
      head.width < 22 * h ||
      gap < 1.05 * h ||
      gap > 1.35 * h ||
      Math.abs(y(prior) - y(head) - gap) >= 0.15 * h ||
      indent < 0.6 * h ||
      indent > 1.5 * h ||
      ![citation, period].every((item, offset) => {
        const left = [word, citation][offset]
        return (
          Math.abs(y(item) - y(word)) < 0.01 * h &&
          Math.abs(x(item) - x(left) - left.width) < 0.04 * h
        )
      }) ||
      page.items
        .slice(index + 4, index + 6)
        .some((item) => item.str.trim() && Math.abs(y(item) - y(word)) < 0.5 * h)
    )
      continue
    lead.source = lexicon.has(prefix + '-' + suffix)
      ? lead.source + tail.source
      : joinLines(lead.source, tail.source)
    lead.items.push(...tail.items)
    lead.originalStrings.push(...tail.originalStrings)
    lead.fragments.push(closing)
    units.splice(i + 1, 1)
  }
}

// A short author citation or citation list can finish a justified prose paragraph.
export function joinNativeWrappedCitationTail(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const named = /^(?:[A-Z]\. ){1,2}[A-Z][a-z]{2,24} \[\d{1,4}\]\.$/u
  const citationList = /^\[\d{1,4}\](?:, \[\d{1,4}\]){0,3},? and \[\d{1,4}\]\.$/u
  for (let position = 0; position + 1 < units.length; position++) {
    const [lead, tail] = units.slice(position, position + 2)
    const nameTail = named.test(tail.source) && /\b[A-Z]\. [A-Z][a-z]{2,24} and$/u.test(lead.source)
    const listTail =
      citationList.test(tail.source) &&
      /(?:\bby [A-Z]\. [A-Z][a-z]{2,24}|\[\d{1,4}\],)$/u.test(lead.source)
    if (
      (!nameTail && !listTail) ||
      lead.sourceOnly ||
      lead.preserve ||
      lead.figure ||
      lead.referenceBoundary ||
      lead.kind === 'heading-candidate' ||
      lead.risks.some((risk) => risk !== 'possible-continuation') ||
      wordCount(lead.source) < 9 ||
      !tail.sourceOnly ||
      tail.preserve !== 'formula' ||
      tail.risks.length ||
      tail.items.length !== 1 ||
      lead.fragments.length !== 1 ||
      tail.fragments.length !== 1
    )
      continue
    const [upper] = lead.fragments,
      [lower] = tail.fragments
    const raw = pages[upper.page - 1],
      layout = layouts[upper.page - 1]
    if (!raw || !layout || raw.rotation || upper.page !== lower.page) continue
    const leadBlock = layout.blocks.find((block) => block.id === upper.id)
    const tailBlock = layout.blocks.find((block) => block.id === lower.id)
    if (!leadBlock || !tailBlock || leadBlock.tableCell || tailBlock.tableCell) continue
    const slot = Number(lead.items.at(-1)!.split(':')[1])
    if (lead.items.at(-1) !== `${raw.page}:${slot}` || tail.items[0] !== `${raw.page}:${slot + 1}`)
      continue
    const [before, citation] = raw.items.slice(slot, slot + 2)
    if (
      !nativeHorizontalSourceItem(before) ||
      !nativeHorizontalSourceItem(citation) ||
      !before.hasEOL ||
      before.str !== lead.originalStrings.at(-1) ||
      citation.str !== tail.source ||
      citation.fontName !== before.fontName ||
      citation.height !== before.height
    )
      continue
    const em = before.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const gap = y(before) - y(citation),
      right = x(before) + before.width
    const indent = x(before) - x(citation)
    const nextIndex = raw.items.findIndex((item, index) => index > slot + 1 && !!item.str.trim())
    const next = raw.items[nextIndex]
    const previous = nativeReferenceItems(lead, pages).findLast((item) => y(item) > y(before))
    const neighboringRail =
      previous &&
      nativeHorizontalSourceItem(previous) &&
      previous.fontName === before.fontName &&
      Math.abs(y(previous) - y(before) - gap) < em * 0.07 &&
      Math.abs(x(previous) + previous.width - right) < em * 0.07
    const followingIndent =
      next &&
      nativeHorizontalSourceItem(next) &&
      next.fontName === before.fontName &&
      Math.abs(y(citation) - y(next) - gap) < em * 0.07 &&
      x(next) - x(citation) > em * 0.6 &&
      x(next) - x(citation) < em * 1.5
    if (
      before.width < em * 25 ||
      citation.width > em * 10 ||
      gap < em * 1.1 ||
      gap > em * 1.35 ||
      indent < -em * 0.05 ||
      indent > em * 1.5 ||
      (!neighboringRail && !followingIndent) ||
      (next && y(citation) - y(next) < em)
    )
      continue
    const rect = { ...bounds([upper.rect, lower.rect]), font: em }
    if (
      layout.blocks.some(
        (block) =>
          block !== leadBlock &&
          block !== tailBlock &&
          block.rect.x < rect.right &&
          block.rect.right > rect.x &&
          block.rect.y < rect.bottom &&
          block.rect.bottom > rect.y
      )
    )
      continue
    const source = lead.source + ' ' + tail.source
    const items = [...lead.items, ...tail.items]
    const originalStrings = [...lead.originalStrings, ...tail.originalStrings]
    Object.assign(leadBlock, {
      source,
      items,
      originalStrings,
      rect,
      lines: [...leadBlock.lines, ...tailBlock.lines]
    })
    Object.assign(lead, { source, items, originalStrings, fragments: [{ ...upper, rect }] })
    layout.blocks = layout.blocks.filter((block) => block !== tailBlock)
    units.splice(position + 1, 1)
  }
}

// Qualification is already final. Repair only a closed eligible component in
// whose complete labeled records were interleaved by hanging indentation.
// Protected owners, uncertain warnings and incomplete native rows stay intact.
export function orderNativeBracketedRecords(
  units: LayoutUnit[],
  pages: LayoutPage[],
  raw: PdfLayoutPage[],
  lexicon: Set<string>,
  joins: PdfTranslationLayout['joins']
): void {
  const marker = /^\[[A-Z][A-Za-z]{0,7}\d{2,4}[a-z]?\]\s+\p{L}/u,
    eligible = (u: LayoutUnit): boolean =>
      !u.sourceOnly && !u.preserve && !u.referenceBoundary && u.risks.length === 0
  for (const seed of [...units]) {
    if (!eligible(seed) || !marker.test(seed.source) || !units.includes(seed)) continue
    const page = raw.find((p) => p.page === seed.fragments[0]?.page),
      layout = pages.find((p) => p.page === page?.page)
    if (!page || !layout || page.rotation !== 0 || seed.fragments.some((f) => f.page !== page.page))
      continue
    const index = (key: string): number => Number(key.split(':')[1]),
      start = Math.min(...seed.items.map(index)),
      end = Math.max(...seed.items.map(index)),
      indices = page.items.flatMap((i, n) => (n >= start && n <= end && i.str.trim() ? [n] : [])),
      keys = indices.map((n) => `${page.page}:${n}`),
      wanted = new Set(keys),
      local = units.filter((u) => u.items.some((k) => wanted.has(k))),
      blocks = layout.blocks.filter((b) => b.items.some((k) => wanted.has(k)))
    if (
      local.some((u) => !eligible(u) || u.items.some((k) => !wanted.has(k))) ||
      local.flatMap((u) => u.items).length !== keys.length ||
      Math.max(...local.map((u) => units.indexOf(u))) -
        Math.min(...local.map((u) => units.indexOf(u))) +
        1 !==
        local.length ||
      keys.some((k) => local.filter((u) => u.items.includes(k)).length !== 1) ||
      blocks.some(
        (b) =>
          b.tableCell ||
          b.items.some((k) => !wanted.has(k)) ||
          joins.some((join) => join.from === b.id || join.to === b.id)
      )
    )
      continue
    const lines = blocks
        .flatMap((b) => b.lines)
        .sort((a, b) => index(a.items[0]) - index(b.items[0])),
      lineKeys = lines.flatMap((l) => l.items),
      h = page.items[start]?.height
    if (
      !h ||
      lineKeys.length !== keys.length ||
      lineKeys.some((k, n) => k !== keys[n]) ||
      indices.some((n) => {
        const i = page.items[n],
          owner = local.find((u) => u.items.includes(`${page.page}:${n}`))!
        return (
          !nativeHorizontalSourceItem(i) ||
          !i.fontName ||
          ![i.fontAscent, i.fontDescent].every(Number.isFinite) ||
          Math.abs(i.height - h) > h * 0.02 ||
          Math.abs(i.transform[0] - h) > h * 0.02 ||
          Math.abs(i.transform[3] - h) > h * 0.02 ||
          owner.originalStrings[owner.items.indexOf(`${page.page}:${n}`)] !== i.str
        )
      }) ||
      lines.some((l, n) => {
        const parts = l.items.map((k) => page.items[index(k)]),
          y = parts[0].transform[5],
          prior = n ? page.items[index(lines[n - 1].items[0])].transform[5] : undefined
        return (
          (prior !== undefined && (prior - y < h * 0.75 || prior - y > h * 2)) ||
          parts.some(
            (i, at) =>
              Math.abs(i.transform[5] - y) > h * 0.02 ||
              (at > 0 &&
                (i.transform[4] <= parts[at - 1].transform[4] ||
                  i.transform[4] - parts[at - 1].transform[4] - parts[at - 1].width > h * 6))
          ) ||
          // A different column or a detached piece of the same native row
          // cannot be silently omitted from the reconstructed record.
          page.items.some(
            (i, at) =>
              i.str.trim() &&
              !l.items.includes(`${page.page}:${at}`) &&
              Math.abs(i.transform[5] - y) < h * 0.02
          )
        )
      })
    )
      continue
    const heads = lines.flatMap((l, n) => (marker.test(l.text) ? [n] : [])),
      left = lines[0].x
    if (
      heads.length < 2 ||
      heads[0] !== 0 ||
      heads[1] < 2 ||
      heads.some(
        (head) =>
          !seed.items.includes(lines[head].items[0]) || Math.abs(lines[head].x - left) > h * 0.05
      )
    )
      continue
    const records = heads.map((head, n) => lines.slice(head, heads[n + 1]))
    if (
      records.some((record) => {
        const text = record.map((l) => l.text).join(' ')
        return (
          !terminal(record.at(-1)!.text) ||
          !/\b(?:18|19|20)\d{2}\b/u.test(text) ||
          !text.includes(',') ||
          wordCount(text) < 8 ||
          record
            .slice(1)
            .some(
              (l) => l.x - left < h * 2 || l.x - left > h * 8 || l.right > record[0].right + h * 0.1
            )
        )
      })
    )
      continue
    const domain = bounds(lines)
    if (
      layout.blocks.some(
        (b) =>
          !blocks.includes(b) &&
          b.rect.x < domain.right &&
          b.rect.right > domain.x &&
          b.rect.y < domain.bottom &&
          b.rect.bottom > domain.y
      )
    )
      continue
    const rebuilt = records.map((record) => {
      const items = record.flatMap((l) => l.items),
        first = local.find((u) => u.items.includes(items[0]))!,
        id = `${seed.id}-native-record-${index(items[0])}`,
        blockId = `p${page.page}-record-${index(items[0])}`,
        source = joinCaptionLines(
          record.map((l) => l.text),
          lexicon
        ),
        rect = { ...bounds(record), font: h },
        originalStrings = items.map((k) => page.items[index(k)].str),
        risks: string[] = []
      return {
        unit: {
          ...first,
          id,
          source,
          items,
          originalStrings,
          risks,
          fragments: [{ id: blockId, page: page.page, rect }]
        },
        block: {
          id: blockId,
          page: page.page,
          source,
          items,
          originalStrings,
          rect,
          lines: record,
          risks
        }
      }
    })
    if (
      rebuilt.some(
        ({ unit, block }) =>
          units.some((u) => u.id === unit.id) || layout.blocks.some((b) => b.id === block.id)
      )
    )
      continue
    const position = Math.min(...local.map((u) => units.indexOf(u)))
    units.splice(position, 0, ...rebuilt.map((r) => r.unit))
    for (const unit of local) units.splice(units.indexOf(unit), 1)
    const blockPosition = Math.min(...blocks.map((b) => layout.blocks.indexOf(b)))
    layout.blocks.splice(blockPosition, 0, ...rebuilt.map((r) => r.block))
    layout.blocks = layout.blocks.filter((b) => !blocks.includes(b))
  }
}

// Reference eligibility is already final. Reconstruct only a complete headed,
// single-column packet whose native rows prove two repeated hanging anchors.
// This does not relax the early prose/bibliography indentation rules.
export function orderNativeReferenceRecords(
  units: LayoutUnit[],
  pages: LayoutPage[],
  raw: PdfLayoutPage[],
  folios: ReadonlySet<string>,
  lexicon: Set<string>
): void {
  const owners = new Map<string, LayoutUnit>(),
    duplicates = new Set<string>()
  for (const unit of units)
    for (const key of unit.items) {
      if (owners.has(key)) duplicates.add(key)
      owners.set(key, unit)
    }
  const certificates = new Map<
    number,
    {
      width: number
      height: number
      left: number
      hanging: number
      font: number
      fonts: string
      headingId: string
      outside: string[]
    }
  >()
  for (const page of raw) {
    if (page.rotation !== 0 || ![page.width, page.height].every((n) => Number.isFinite(n) && n > 0))
      continue
    const layout = pages.find((p) => p.page === page.page),
      local = units.filter((u) => u.fragments.some((f) => f.page === page.page)),
      headings = local.filter(
        (u) =>
          u.sourceOnly &&
          u.preserve === 'reference' &&
          u.items.length === 1 &&
          /^(?:References|Bibliography)$/u.test(u.source)
      )
    const previous = certificates.get(page.page - 1)
    if (!layout || headings.length > 1 || (!headings.length && !previous)) continue
    // This recognizes an unchanged outer owner, not a folio or a new Source.
    const outsideSignature = (unit: LayoutUnit): string | undefined => {
      if (
        !unit.sourceOnly ||
        unit.preserve !== 'reference' ||
        unit.referenceBoundary ||
        unit.risks.length ||
        unit.fragments.some((f) => f.page !== page.page)
      )
        return
      if (
        unit.items.some((key) => {
          const parts = key.split(':')
          return (
            parts.length !== 2 ||
            Number(parts[0]) !== page.page ||
            !Number.isSafeInteger(Number(parts[1])) ||
            Number(parts[1]) < 0 ||
            !page.items[Number(parts[1])]
          )
        })
      )
        return
      return JSON.stringify([
        unit.items.map((key) => {
          const item = page.items[Number(key.split(':')[1])]
          return [
            item.dir,
            item.width,
            item.height,
            item.transform,
            item.fontName,
            item.fontAscent,
            item.fontDescent,
            item.fontVertical,
            item.hasEOL
          ]
        }),
        unit.fragments.map((f) => f.rect)
      ])
    }
    const heading = headings[0],
      headingIndex = heading ? Number(heading.items[0].split(':')[1]) : -1,
      outside = local.filter(
        (u) =>
          u !== heading &&
          (heading
            ? u.items.every((key) => Number(key.split(':')[1]) < headingIndex)
            : (() => {
                const signature = outsideSignature(u)
                return (
                  signature !== undefined &&
                  previous!.outside.filter((s) => s === signature).length === 1 &&
                  local.filter((v) => outsideSignature(v) === signature).length === 1
                )
              })())
      ),
      outsideKeys = new Set(outside.flatMap((u) => u.items)),
      body = local.filter(
        (u) => u !== heading && !u.items.every((key) => folios.has(key)) && !outside.includes(u)
      )
    if (
      page.items.some((item, index) => {
        if (!item.str.trim()) return false
        const key = `${page.page}:${index}`,
          owner = owners.get(key)
        return (
          !owner ||
          duplicates.has(key) ||
          owner.originalStrings[owner.items.indexOf(key)] !== item.str ||
          !nativeAffineTextItem(item) ||
          item.width <= 0 ||
          item.height <= 0
        )
      })
    )
      continue
    if (
      !body.length ||
      body.some(
        (u) =>
          !u.sourceOnly ||
          u.preserve !== 'reference' ||
          u.fragments.some((f) => f.page !== page.page) ||
          u.referenceBoundary ||
          u.risks.some((r) => r !== 'possible-continuation' && r !== 'ambiguous-line-hyphen')
      )
    )
      continue
    const keys = new Set(body.flatMap((u) => u.items)),
      indices = [...keys].map((k) => Number(k.split(':')[1])).sort((a, b) => a - b),
      h = page.items[indices[0]]?.height,
      head = page.items[headingIndex]
    if (
      !h ||
      (heading && (!head || head.height <= h * 1.1)) ||
      page.items.some(
        (item, index) =>
          item.str.trim() &&
          !keys.has(`${page.page}:${index}`) &&
          index > headingIndex &&
          !folios.has(`${page.page}:${index}`) &&
          !outsideKeys.has(`${page.page}:${index}`)
      )
    )
      continue
    const valid = (index: number): boolean => {
      const item = page.items[index],
        key = `${page.page}:${index}`,
        owner = owners.get(key)
      return (
        !!item &&
        !!owner &&
        !duplicates.has(key) &&
        Number.isSafeInteger(index) &&
        index >= 0 &&
        owner.originalStrings[owner.items.indexOf(key)] === item.str &&
        item.dir === 'ltr' &&
        !!item.fontName &&
        !item.fontVertical &&
        item.width > 0 &&
        item.height > 0 &&
        item.transform.length === 6 &&
        [item.width, item.height, item.fontAscent, item.fontDescent, ...item.transform].every(
          Number.isFinite
        ) &&
        item.transform[0] === item.height &&
        item.transform[3] === item.height &&
        item.transform[1] === 0 &&
        item.transform[2] === 0 &&
        Math.abs(item.height - h) < h * 0.02 &&
        item.transform[4] >= 0 &&
        item.transform[4] + item.width <= page.width &&
        item.transform[5] >= item.height &&
        item.transform[5] + item.height <= page.height
      )
    }
    if (
      indices.some((i) => !valid(i)) ||
      indices[0] <= headingIndex ||
      outside.some((u) => u.items.some((key) => Number(key.split(':')[1]) >= indices[0]))
    )
      continue
    const blocks = layout.blocks.filter((b) => b.items.some((k) => keys.has(k))),
      rows = blocks
        .flatMap((b) => b.lines)
        .map((line) => ({ line, indices: line.items.map((k) => Number(k.split(':')[1])) }))
    if (
      blocks.some((b) => b.tableCell || b.items.some((k) => !keys.has(k))) ||
      rows.flatMap((r) => r.line.items).length !== keys.size ||
      new Set(rows.flatMap((r) => r.line.items)).size !== keys.size ||
      rows.some((r) => !r.indices.length || r.line.items.some((k) => !keys.has(k)))
    )
      continue
    rows.sort(
      (a, b) => page.items[b.indices[0]].transform[5] - page.items[a.indices[0]].transform[5]
    )
    if (head && head.transform[5] <= page.items[rows[0].indices[0]].transform[5] + h) continue
    const rowKeys = rows.flatMap((r) => r.line.items)
    if (rowKeys.some((key, n) => key !== `${page.page}:${indices[n]}`)) continue
    if (
      rows.some(({ line, indices: row }, n) => {
        const baseline = page.items[row[0]].transform[5]
        return (
          !/^[\p{L}\p{M}\p{N}\p{P}\s]+$/u.test(
            line.text
              .replace(/https?:\/\/[^\s]+/gu, (token) => {
                try {
                  const url = new URL(token)
                  return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname
                    ? 'url'
                    : token
                } catch {
                  return token
                }
              })
              .replace(/(?<=\s)\|(?=\s)/gu, '')
          ) ||
          row.some((i, at) => {
            const item = page.items[i],
              previous = page.items[row[at - 1]]
            return (
              Math.abs(item.transform[5] - baseline) > h * 0.02 ||
              (at > 0 &&
                (item.transform[4] < previous.transform[4] + previous.width - h * 0.02 ||
                  item.transform[4] - previous.transform[4] - previous.width > h * 0.8))
            )
          }) ||
          (n > 0 &&
            (() => {
              const pitch = page.items[rows[n - 1].indices[0]].transform[5] - baseline
              return pitch < h * 0.75 || pitch > h * 1.5
            })())
        )
      })
    )
      continue
    const left = heading ? rows[0].line.x : previous!.left,
      hanging = heading ? rows.find((r) => r.line.x > left + h * 0.1)?.line.x : previous!.hanging,
      fonts = JSON.stringify(
        [
          ...new Set(
            indices.map((i) => {
              const item = page.items[i]
              return JSON.stringify([item.fontName, item.height, item.fontAscent, item.fontDescent])
            })
          )
        ].sort()
      )
    if (
      hanging === undefined ||
      hanging - left < h * 0.6 ||
      hanging - left > h * 5 ||
      (head && Math.abs(head.transform[4] - left) > h * 0.05) ||
      (!heading &&
        (previous!.width !== page.width ||
          previous!.height !== page.height ||
          previous!.font !== h ||
          previous!.fonts !== fonts))
    )
      continue
    const records: (typeof rows)[] = [],
      prefix: typeof rows = []
    let closed = true
    for (const row of rows) {
      if (Math.abs(row.line.x - left) < h * 0.05) {
        if (
          wordCount(row.line.text) < 6 ||
          !/\p{L}{3}/u.test(row.line.text) ||
          row.line.right - row.line.x < h * 15
        ) {
          closed = false
          break
        }
        records.push([row])
      } else if (Math.abs(row.line.x - hanging) < h * 0.05 && records.length)
        records.at(-1)!.push(row)
      else if (!heading && !records.length && Math.abs(row.line.x - hanging) < h * 0.05)
        prefix.push(row)
      else {
        closed = false
        break
      }
    }
    if (!closed || records.length < 3 || records.filter((r) => r.length > 1).length < 2) continue
    const prefixKeys = prefix.flatMap((r) => r.line.items),
      prefixOwners = [...new Set(prefixKeys.map((key) => owners.get(key)!))]
    if (
      prefixOwners.flatMap((u) => u.items).length !== prefixKeys.length ||
      prefixOwners.flatMap((u) => u.items).some((key, n) => key !== prefixKeys[n]) ||
      prefixOwners.some((u, n) => body[n] !== u)
    )
      continue
    const domain = bounds(rows.map((r) => r.line))
    if (
      layout.blocks.some(
        (block) =>
          !blocks.includes(block) &&
          block.items.some((key) => !heading?.items.includes(key)) &&
          block.rect.x < domain.right &&
          block.rect.right > domain.x &&
          block.rect.y < domain.bottom &&
          block.rect.bottom > domain.y
      )
    )
      continue
    const headingId = heading?.id ?? previous!.headingId
    const replaced = body.filter((u) => !prefixOwners.includes(u)),
      replacedBlocks = blocks.filter((b) => !b.items.some((key) => prefixKeys.includes(key)))
    if (replacedBlocks.flatMap((b) => b.items).length !== replaced.flatMap((u) => u.items).length)
      continue
    certificates.set(page.page, {
      width: page.width,
      height: page.height,
      left,
      hanging,
      font: h,
      fonts,
      headingId,
      outside: outside.flatMap((u) => {
        const signature = outsideSignature(u)
        return signature === undefined ? [] : [signature]
      })
    })
    if (body.flatMap((u) => u.items).every((key, n) => key === rowKeys[n])) continue
    const rebuilt = records.map((record) => {
      const items = record.flatMap((r) => r.line.items),
        first = owners.get(items[0])!,
        id = `${headingId}-p${page.page}-native-${record[0].indices[0]}`,
        blockId = `p${page.page}-reference-${record[0].indices[0]}`,
        lines = record.map((r) => r.line),
        rect = { ...bounds(lines), font: h },
        source = joinCaptionLines(
          lines.map((l) => l.text),
          lexicon
        ),
        originalStrings = items.map((key) => page.items[Number(key.split(':')[1])].str),
        risks = [...new Set(items.flatMap((key) => owners.get(key)!.risks))].filter(
          (r) => r !== 'possible-continuation' || !terminal(source)
        )
      const unit: LayoutUnit = {
        ...first,
        id,
        source,
        items,
        originalStrings,
        risks,
        fragments: [{ id: blockId, page: page.page, rect }]
      }
      const block: LayoutBlock = {
        id: blockId,
        page: page.page,
        source,
        items,
        originalStrings,
        rect,
        lines,
        risks,
        sourceOnly: true,
        preserve: 'reference'
      }
      return { unit, block }
    })
    if (
      rebuilt.some(
        ({ unit, block }) =>
          units.some((u) => u.id === unit.id) || layout.blocks.some((b) => b.id === block.id)
      )
    )
      continue
    const firstUnit = units.indexOf(replaced[0]),
      firstBlock = layout.blocks.indexOf(replacedBlocks[0])
    units.splice(firstUnit, 0, ...rebuilt.map((r) => r.unit))
    for (const unit of replaced) units.splice(units.indexOf(unit), 1)
    layout.blocks.splice(firstBlock, 0, ...rebuilt.map((r) => r.block))
    layout.blocks = layout.blocks.filter((b) => !replacedBlocks.includes(b))
  }
}

export function nativeContinuedContentsEntry(
  unit: LayoutUnit,
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): boolean {
  const p = pages.find((p) => p.page === unit.fragments[0]?.page),
    previous = pages.find((q) => q.page === (p?.page ?? 0) - 1)
  if (
    !p ||
    !previous ||
    p.rotation !== 0 ||
    previous.rotation !== 0 ||
    p.width !== previous.width ||
    p.height !== previous.height ||
    unit.fragments.length !== 1 ||
    unit.items.length !== 1 ||
    unit.originalStrings.length !== 1
  )
    return false
  const index = Number(unit.items[0].split(':')[1]),
    target = p.items[index],
    h = target?.height
  if (
    !nativeContentsUpright(target) ||
    target.str !== unit.source ||
    target.str !== unit.originalStrings[0] ||
    !/^(?:References|Bibliography)$/u.test(target.str)
  )
    return false
  const headings = units.filter(
    (u) =>
      u.fragments.length === 1 &&
      u.fragments[0].page === previous.page &&
      /^(?:table of )?contents$/i.test(u.source.trim())
  )
  if (headings.length !== 1) return false
  const heading = headings[0],
    headIndex = Number(heading.items[0].split(':')[1]),
    head = previous.items[headIndex]
  if (
    heading.items.length !== 1 ||
    heading.originalStrings.length !== 1 ||
    head?.str !== heading.source ||
    head.str !== heading.originalStrings[0] ||
    !nativeContentsUpright(head) ||
    Math.abs(head.height - h) > h * 0.05
  )
    return false
  const owned = (page: PdfLayoutPage, indices: number[]): boolean => {
    const keys = new Set(indices.map((i) => page.page + ':' + i)),
      owners = units.filter((u) => u.items.some((k) => keys.has(k)))
    return (
      owners.length > 0 &&
      owners.every(
        (u) =>
          u.fragments.length === 1 &&
          u.fragments[0].page === page.page &&
          u.items.length === u.originalStrings.length &&
          u.items.every(
            (k, n) =>
              keys.has(k) &&
              page.items[Number(k.split(':')[1])]?.str === u.originalStrings[n] &&
              (!n || Number(k.split(':')[1]) > Number(u.items[n - 1].split(':')[1]))
          )
      ) &&
      owners.flatMap((u) => u.items).length === keys.size &&
      new Set(owners.flatMap((u) => u.items)).size === keys.size &&
      [...keys].every((k) => units.filter((u) => u.items.includes(k)).length === 1)
    )
  }
  if (!owned(previous, [headIndex])) return false
  const same = (i: PdfLayoutTextItem): boolean =>
    nativeContentsUpright(i) &&
    i.fontName === target.fontName &&
    Math.abs(i.height - h) < h * 0.01 &&
    i.fontAscent! === target.fontAscent! &&
    i.fontDescent! === target.fontDescent!
  const entries = (page: PdfLayoutPage): { item: PdfLayoutTextItem; index: number }[] =>
    page.items.flatMap((item, index) => (item.str.trim() ? [{ item, index }] : []))
  const pairRows = (
    page: PdfLayoutPage,
    start: number
  ):
    | {
        packet: { item: PdfLayoutTextItem; index: number }[]
        rows: { item: PdfLayoutTextItem; index: number }[][]
        right: number
      }
    | undefined => {
    const packet = entries(page).filter((e) => e.index > start && same(e.item)),
      rows: { item: PdfLayoutTextItem; index: number }[][] = []
    for (const e of packet) {
      const row = rows.at(-1)
      if (row && Math.abs(row[0].item.transform[5] - e.item.transform[5]) < h * 0.01) row.push(e)
      else rows.push([e])
    }
    if (
      rows.length < 8 ||
      rows.some(
        (r, n) =>
          r.length !== 2 ||
          !/\p{L}/u.test(r[0].item.str) ||
          /^\d/u.test(r[0].item.str) ||
          !/^\d{1,4}$/u.test(r[1].item.str) ||
          r[1].item.transform[4] - r[0].item.transform[4] - r[0].item.width < h * 0.3 ||
          r[1].item.transform[4] - r[0].item.transform[4] < h * 8 ||
          (n &&
            (rows[n - 1][0].item.transform[5] - r[0].item.transform[5] < h * 0.9 ||
              rows[n - 1][0].item.transform[5] - r[0].item.transform[5] > h * 2.6 ||
              Number(r[1].item.str) < Number(rows[n - 1][1].item.str)))
      )
    )
      return
    const right = rows.at(-1)![1].item.transform[4] + rows.at(-1)![1].item.width
    if (
      rows.some(
        (r) =>
          Math.abs(r[1].item.transform[4] + r[1].item.width - right) > h * 0.05 ||
          r[0].item.transform[4] < page.width * 0.07 ||
          r[0].item.transform[4] > page.width * 0.15
      )
    )
      return
    if (
      !owned(
        page,
        packet.map((e) => e.index)
      )
    )
      return
    return { packet, rows, right }
  }
  const a = pairRows(previous, headIndex),
    b = pairRows(p, -1)
  if (!a || !b) return false
  if (
    b.rows.at(-1)![0].index !== index ||
    Math.abs(a.right - b.right) > h * 0.05 ||
    a.rows.at(-1)![0].item.transform[5] > previous.height * 0.12 ||
    b.rows[0][0].item.transform[5] < p.height * 0.85 ||
    b.rows.at(-1)![0].item.transform[5] > p.height * 0.12 ||
    Number(a.rows.at(-1)![1].item.str) > Number(b.rows[0][1].item.str) ||
    Number(b.rows.at(-1)![1].item.str) <= p.page ||
    Number(b.rows.at(-1)![1].item.str) > Math.max(...pages.map((p) => p.page)) ||
    head.transform[5] - a.rows[0][0].item.transform[5] < h * 0.5 ||
    head.transform[5] - a.rows[0][0].item.transform[5] > h * 3
  )
    return false
  const header = entries(p).filter((e) => !b.packet.some((q) => q.index === e.index))
  if (
    header.length !== 1 ||
    header[0].item.str !== String(p.page) ||
    !nativeHorizontalSourceItem(header[0].item) ||
    header[0].item.transform[5] < p.height * 0.945 ||
    header[0].item.transform[5] - b.rows[0][0].item.transform[5] <=
      Math.max(h, header[0].item.height) * 2
  )
    return false
  const witness = pages.filter(
    (q) =>
      Math.abs(q.page - p.page) === 1 &&
      q.items.filter((i) => i.str.trim() && i.transform[5] > q.height * 0.945).length === 1 &&
      q.items.some(
        (i) =>
          i.str === String(q.page) &&
          nativeHorizontalSourceItem(i) &&
          i.fontName === header[0].item.fontName &&
          Math.abs(i.height - header[0].item.height) < h * 0.01 &&
          Math.abs(i.transform[5] - header[0].item.transform[5]) < h * 0.01 &&
          Math.abs(i.transform[4] + i.width - header[0].item.transform[4] - header[0].item.width) <
            h * 0.05
      )
  )
  if (!witness.length) return false
  for (const [page, parts] of [
    [previous, a],
    [p, b]
  ] as const) {
    const keys = new Set(parts.packet.map((e) => e.index)),
      rects = parts.packet.map((e) => nativeAffineTextDomain(e.item))
    if (rects.some((r) => !r)) return false
    const domain = {
      x: Math.min(...rects.map((r) => r!.x)),
      right: Math.max(...rects.map((r) => r!.right)),
      y: Math.min(...rects.map((r) => r!.y)),
      bottom: Math.max(...rects.map((r) => r!.bottom))
    }
    if (domain.x < 0 || domain.y < 0 || domain.right > page.width || domain.bottom > page.height)
      return false
    for (const e of entries(page).filter(
      (e) =>
        !keys.has(e.index) &&
        !(page === p && e.index === header[0].index) &&
        !(
          page === previous &&
          e.index < headIndex &&
          nativeHorizontalSourceItem(e.item) &&
          e.item.transform[5] > head.transform[5] + h * 0.5
        )
    )) {
      const box = nativeAffineTextDomain(e.item)
      if (
        !box ||
        box.x < 0 ||
        box.y < 0 ||
        box.right > page.width ||
        box.bottom > page.height ||
        (box.x < domain.right &&
          box.right > domain.x &&
          box.y < domain.bottom &&
          box.bottom > domain.y)
      )
        return false
    }
  }
  return true
}

// Short closed references can resemble function calls after symbolic token removal.
// Release only complete native text with an adjacent, independently owned prose row.
export function nativeClosedReferenceProse(
  block: LayoutBlock,
  page: LayoutPage,
  raw: PdfLayoutTextItem[]
): boolean {
  const numbered = /^\((\d+)\) [A-Z][a-z]+(?: [a-z]+)+ \((\d+)\)\.$/u.exec(block.source)
  const citation = /^[a-z]{3,} from \[\d+\]\.$/u.test(block.source)
  if (
    (!numbered && !citation) ||
    block.sourceOnly ||
    block.tableCell ||
    block.risks.length ||
    block.lines.length !== 1 ||
    block.items.length !== (numbered ? 1 : 3)
  )
    return false
  const indices = block.items.map((key) => Number(key.split(':')[1]))
  const current = indices.map((index) => raw[index]),
    first = current[0]
  if (!first?.fontName || current.some((item) => !item)) return false
  const font = first.height,
    y = first.transform[5],
    x = first.transform[4]
  if (
    current.some(
      (item, i) =>
        !item.fontName ||
        item.dir !== 'ltr' ||
        item.width <= 0 ||
        Math.abs(item.height - font) > font * 0.05 ||
        Math.abs(item.transform[5] - y) > font * 0.05 ||
        (i > 0 &&
          (indices[i] <= indices[i - 1] ||
            current[i - 1].hasEOL ||
            Math.abs(item.transform[4] - current[i - 1].transform[4] - current[i - 1].width) >
              font * 0.15))
    )
  )
    return false
  if (numbered) {
    if (first.str !== block.source || Number(numbered[1]) !== Number(numbered[2]) + 1) return false
  } else if (
    !/^[a-z]{3,} from \[$/u.test(first.str) ||
    !/^\d+$/u.test(current[1].str) ||
    current[2].str !== '].' ||
    current[2].fontName !== first.fontName
  )
    return false
  const previous = page.blocks.filter((owner) => {
    if (
      owner === block ||
      owner.tableCell ||
      owner.sourceOnly ||
      owner.risks.some((risk) => !['ambiguous-line-hyphen', 'possible-continuation'].includes(risk))
    )
      return false
    const line = owner.lines.at(-1)!
    const keys = line.items.map((key) => Number(key.split(':')[1]))
    const items = keys.map((index) => raw[index]),
      last = items.at(-1)!
    if (
      !items.length ||
      !last?.hasEOL ||
      Math.max(...keys) >= indices[0] ||
      raw.slice(Math.max(...keys) + 1, indices[0]).some((item) => item.str.trim()) ||
      Math.abs(line.x - x) > font * 0.15 ||
      last.transform[5] - y < font * 0.75 ||
      last.transform[5] - y > font * 1.7 ||
      items[0].fontName !== first.fontName ||
      last.fontName !== first.fontName ||
      Math.abs(items[0].height - font) > font * 0.05 ||
      Math.abs(last.height - font) > font * 0.05 ||
      symbolicExpression(line.text) ||
      (line.text.match(/[A-Za-z]{2,}/gu)?.length ?? 0) < (numbered ? 6 : 8)
    )
      return false
    if (numbered) {
      if (!owner.source.startsWith('(' + numbered[2] + ') ')) return false
    } else if (
      !/[a-z]{2,}-$/u.test(line.text) ||
      current.at(-1)!.transform[4] + current.at(-1)!.width >= line.right - font * 2
    )
      return false
    const used = new Set([...keys, ...indices])
    if (
      [...used].some(
        (index) =>
          !raw[index].fontName ||
          Math.abs(raw[index].transform[3] - raw[index].height) > raw[index].height * 0.05 ||
          page.blocks.filter((owner) => owner.items.includes(`${page.page}:${index}`)).length !== 1
      )
    )
      return false
    const domains = [
      nativeProseProofDomain(current),
      ...items.map((item) => nativeProseProofDomain([item]))
    ]
    return (
      domains.every((domain) => !!domain) &&
      !raw.some(
        (item, index) =>
          !used.has(index) && domains.some((domain) => nativeTextOverlapsProof(item, domain!))
      )
    )
  })
  return previous.length === 1
}

// Repeated native post-bibliography headings can share one grouped prose unit.
export function nativePostReferenceSections(
  unit: LayoutUnit,
  pages: LayoutPage[],
  rawItems: Map<number, PdfLayoutTextItem[]>
): boolean {
  if (unit.sourceOnly || unit.risks.length || unit.fragments.length !== 1) return false
  const page = pages.find((page) => page.page === unit.fragments[0].page),
    raw = rawItems.get(unit.fragments[0].page)
  if (!page || !raw) return false
  if (
    raw.some(
      (item) =>
        item.str.trim() &&
        (![...item.transform, item.width, item.height].every(Number.isFinite) ||
          item.width <= 0 ||
          item.height <= 0)
    )
  )
    return false
  const lines = page.blocks.flatMap((block) => block.lines).sort((a, b) => a.y - b.y || a.x - b.x),
    start = lines.findIndex((line) => line.items[0] === unit.items[0])
  if (start < 0 || !/^(?:Acknowledgements|Acknowledgments|Funding)$/u.test(lines[start].text))
    return false
  const first = raw[Number(lines[start].items[0].split(':')[1])]
  if (!first?.fontName) return false
  const font = first.height,
    x = first.transform[4]
  const titles =
    /^(?:Acknowledgements|Acknowledgments|Funding|Author contributions|Competing interests|Conflicts of interest|Data availability|Code availability)$/u
  let headings = 0,
    proseLines = 0,
    lastHeading = -1,
    bodyFont: string | undefined
  const owned = new Set<string>(),
    names = new Set<string>()
  let bottom = lines[start].bottom
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]
    if (i > start && line.y - bottom > font * 1.5) break
    const items = line.items.map((key) => raw[Number(key.split(':')[1])])
    if (
      !items.length ||
      items.some(
        (item) =>
          !item ||
          !item.fontName ||
          item.dir !== 'ltr' ||
          ![...item.transform, item.width, item.height].every(Number.isFinite) ||
          item.width <= 0 ||
          item.transform[0] <= 0 ||
          item.transform[3] <= 0 ||
          item.transform[1] !== 0 ||
          item.transform[2] !== 0 ||
          Math.abs(item.height - font) > font * 0.05
      )
    )
      return false
    if (Math.abs(line.x - x) > font * 0.2) return false
    if (titles.test(line.text)) {
      if (
        line.items.length !== 1 ||
        items[0].fontName !== first.fontName ||
        names.has(line.text) ||
        (headings > 0 && lastHeading === i - 1)
      )
        return false
      names.add(line.text)
      headings++
      lastHeading = i
    } else {
      if (
        /^(?:\[\d+\]|\d+[.)])\s+\p{L}/u.test(line.text) ||
        items.some((item) => item.fontName === first.fontName)
      )
        return false
      bodyFont ??= items[0].fontName
      if (items.some((item) => item.fontName !== bodyFont)) return false
      if ((line.text.match(/[A-Za-z]{2,}/gu)?.length ?? 0) >= 6) proseLines++
    }
    for (const key of line.items) owned.add(key)
    bottom = line.bottom
    if (headings >= 3 && i > lastHeading && proseLines >= 3) break
  }
  if (headings < 3 || proseLines < 3 || !font || bottom <= lines[start].bottom) return false
  const domain = nativeProseProofDomain([...owned].map((key) => raw[Number(key.split(':')[1])]))
  if (!domain) return false
  return !raw.some(
    (item, i) => !owned.has(`${page.page}:${i}`) && nativeTextOverlapsProof(item, domain)
  )
}

// Native proof: an isolated word+decimal reference has both a numbered-equation
// target and a contiguous native prose continuation. No grouping is changed.
// Restore a complete existing sentence-tail owner only. The numbered equation,
// the preceding body owner and any separate proof box keep their original roles.
function nativeWrappedEquationReferenceTail(
  block: LayoutPage['blocks'][number],
  page: LayoutPage,
  rawPages: PdfLayoutPage[],
  layoutPages: LayoutPage[]
): boolean {
  const lead = /^([A-Z][a-z]{3,19} from) \((\d{1,6})\)$/u.exec(block.source)
  const proofPart = /^Part \(i\)\.$/u.test(block.source)
  const whole =
    /^(?:([a-z]{3,20} from) \((\d{1,6})\)\.|([A-Z][a-z]{2,16}ing) \((\d{1,6})\):)$/u.exec(
      block.source
    )
  const match = proofPart
    ? [block.source, 'Part', 'i']
    : (lead ??
      (whole
        ? [whole[0], whole[1] ?? whole[3], whole[2] ?? whole[4]]
        : /^([a-z]{3,20}) \((\d{1,6})\)\.$/u.exec(block.source)))
  if (
    !match ||
    /^(?:sin|cos|tan|log|exp|min|max|argmin|argmax|det|relu|softmax|sigmoid|norm|var)$/u.test(
      whole || lead || proofPart ? match[1].split(' ')[0].toLowerCase() : match[1]
    ) ||
    block.sourceOnly ||
    block.preserve ||
    block.tableCell ||
    block.risks.length ||
    block.lines.length !== 1 ||
    block.items.length !== (whole || proofPart ? 1 : lead ? 2 : 3)
  )
    return false
  const raw = rawPages.find((p) => p.page === page.page)
  if (!raw || raw.rotation !== 0 || !raw.nativeSectionFontEvidence?.complete) return false
  const indices = block.items.map((key) => Number(key.split(':')[1]))
  if (indices.some((n, at) => !Number.isSafeInteger(n) || (at > 0 && n <= indices[at - 1])))
    return false
  const selected = indices.map((n) => raw.items[n]),
    first = selected[0],
    last = selected.at(-1)!
  const valid = (
    p: PdfLayoutPage,
    item: PdfLayoutTextItem | undefined,
    zero = false
  ): item is PdfLayoutTextItem => {
    if (!item || !p.nativeSectionFontEvidence?.complete) return false
    const font = p.nativeSectionFontEvidence.fonts[item.fontName ?? '']
    return (
      !!font?.nativeMetrics &&
      font.ascent > 0 &&
      font.ascent <= 1 &&
      font.descent >= -1 &&
      font.descent <= 0 &&
      font.ascent === item.fontAscent &&
      font.descent === item.fontDescent &&
      item.fontVertical === false &&
      item.dir === 'ltr' &&
      item.transform.length === 6 &&
      [...item.transform, item.width, item.height, item.fontAscent, item.fontDescent].every(
        Number.isFinite
      ) &&
      (item.width > 0 || (zero && item.width === 0)) &&
      item.height > 0 &&
      item.transform[0] > 0 &&
      Math.abs(item.transform[0] - item.height) < item.height * 0.05 &&
      item.transform[3] === item.height &&
      item.transform[1] === 0 &&
      item.transform[2] === 0 &&
      Number.isFinite(p.width) &&
      p.width > 0 &&
      Number.isFinite(p.height) &&
      p.height > 0 &&
      item.transform[4] >= 0 &&
      item.transform[4] + item.width <= p.width &&
      item.transform[5] + font.descent * item.height >= 0 &&
      item.transform[5] + font.ascent * item.height <= p.height
    )
  }
  if (!selected.every((item) => valid(raw, item)) || !first.fontName) return false
  const font = first.height,
    baseline = first.transform[5],
    labelText = '(' + match[2] + ')'
  if (
    whole || proofPart
      ? first.str !== block.source
      : lead
        ? first.str !== match[1] || selected[1].str !== labelText
        : selected[0].str !== match[1] ||
          selected[1].str !== labelText ||
          selected[2].str !== '.' ||
          selected[2].fontName !== first.fontName
  )
    return false
  for (const [at, item] of selected.entries()) {
    if (
      block.originalStrings[at] !== item.str ||
      page.blocks.filter((b) => b.items.includes(page.page + ':' + indices[at])).length !== 1 ||
      Math.abs(item.height - font) >= font * 0.05 ||
      Math.abs(item.transform[5] - baseline) >= font * 0.05 ||
      (at > 0 &&
        (selected[at - 1].hasEOL ||
          raw.items.slice(indices[at - 1] + 1, indices[at]).some((i) => i.str.trim() || i.hasEOL) ||
          item.transform[4] - selected[at - 1].transform[4] - selected[at - 1].width <
            -font * 0.05 ||
          item.transform[4] - selected[at - 1].transform[4] - selected[at - 1].width > font * 0.8))
    )
      return false
  }
  const next = raw.items.findIndex((i, at) => at > indices.at(-1)! && !!i.str.trim())
  const emptyEnd = raw.items
    .slice(indices.at(-1)! + 1, next < 0 ? undefined : next)
    .some((i) => !i.str.trim() && i.hasEOL)
  const ownerAt = (index: number, ordinary = false): LayoutPage['blocks'][number] | undefined => {
    const key = page.page + ':' + index,
      owners = page.blocks.filter((b) => b.items.includes(key))
    if (owners.length !== 1) return
    const owner = owners[0]
    if (
      owner.tableCell ||
      owner.risks.some((r) => r !== 'possible-continuation') ||
      (ordinary && (owner.sourceOnly || owner.preserve)) ||
      !owner.items.every((key, at) => {
        const [number, itemIndex] = key.split(':').map(Number),
          item = raw.items[itemIndex]
        return (
          number === page.page &&
          valid(raw, item) &&
          owner.originalStrings[at] === item.str &&
          page.blocks.filter((b) => b.items.includes(key)).length === 1
        )
      })
    )
      return
    return owner
  }
  if (lead || proofPart) {
    const after = raw.items[next]
    if (
      !valid(raw, after) ||
      !ownerAt(next, true) ||
      last.hasEOL ||
      emptyEnd ||
      Math.abs(after.height - font) >= font * 0.05 ||
      Math.abs(after.transform[5] - baseline) >= font * 0.05 ||
      after.transform[4] - last.transform[4] - last.width < 0 ||
      after.transform[4] - last.transform[4] - last.width > font * 0.8 ||
      (lead && !/^that(?:\s|[([])/u.test(after.str))
    )
      return false
  } else if (!last.hasEOL && !emptyEnd) return false
  if (whole || lead || proofPart) {
    // Context is read-only: the mathematical owners remain independently protected.
    const context = page.blocks.filter(
      (owner) =>
        owner !== block &&
        !owner.tableCell &&
        !owner.sourceOnly &&
        !owner.preserve &&
        owner.risks.every((risk) => risk === 'possible-continuation') &&
        Math.abs(owner.rect.x - first.transform[4]) < font * 2 &&
        owner.items.some((key) => {
          const [number, index] = key.split(':').map(Number),
            item = raw.items[index]
          return (
            number === page.page &&
            item &&
            Math.abs(item.transform[5] - baseline) > font * 0.75 &&
            Math.abs(item.transform[5] - baseline) < font * 3
          )
        })
    )
    const words = new Set<string>()
    for (const owner of context) {
      if (
        !owner.items.every((key, at) => {
          const [number, index] = key.split(':').map(Number),
            item = raw.items[index]
          return (
            number === page.page &&
            valid(raw, item) &&
            owner.originalStrings[at] === item.str &&
            page.blocks.filter((b) => b.items.includes(key)).length === 1
          )
        })
      )
        return false
      for (const key of owner.items) {
        const item = raw.items[Number(key.split(':')[1])]
        if (
          Math.abs(item.height - font) < font * 0.05 &&
          Math.abs(item.transform[5] - baseline) > font * 0.75 &&
          Math.abs(item.transform[5] - baseline) < font * 3 &&
          /^[A-Za-z ,.;:()0-9'’–-]+$/u.test(item.str)
        )
          for (const token of item.str.matchAll(/\b[A-Za-z]{2,}\b/gu))
            words.add(key + ':' + token.index)
      }
    }
    if (words.size < 6) return false
  } else {
    let end = indices[0] - 1
    while (end >= 0 && !raw.items[end].str.trim()) end--
    const previous = raw.items[end]
    if (
      !valid(raw, previous) ||
      !previous.hasEOL ||
      previous.fontName !== first.fontName ||
      Math.abs(previous.height - font) >= font * 0.05 ||
      /[.!?:;][”’"')\]]?$/u.test(previous.str) ||
      !/[a-z]{2,}$/u.test(previous.str)
    )
      return false
    let start = end
    while (start > 0 && !raw.items[start - 1].hasEOL) start--
    if (end - start > 48) return false
    const prior = raw.items.slice(start, end + 1).filter((i) => i.str.trim()),
      gap = previous.transform[5] - baseline
    if (
      !prior.length ||
      gap < font * 0.75 ||
      gap > font * 2 ||
      Math.abs(Math.min(...prior.map((i) => i.transform[4])) - first.transform[4]) > font * 0.15 ||
      (prior
        .filter(
          (i) =>
            i.fontName === first.fontName &&
            Math.abs(i.height - font) < font * 0.05 &&
            Math.abs(i.transform[5] - previous.transform[5]) < font * 0.05
        )
        .map((i) => i.str)
        .join(' ')
        .match(/\b[a-z]{2,}\b/gu)?.length ?? 0) < 6
    )
      return false
    for (let at = start; at <= end; at++) {
      const item = raw.items[at]
      if (!item.str.trim()) continue
      const key = page.page + ':' + at,
        owners = page.blocks.filter((b) => b.items.includes(key))
      if (
        !valid(raw, item) ||
        owners.length !== 1 ||
        owners[0].tableCell ||
        owners[0].risks.some((r) => r !== 'possible-continuation') ||
        owners[0].originalStrings[owners[0].items.indexOf(key)] !== item.str
      )
        return false
    }
    const preceding = page.blocks.filter((b) => b.items.includes(page.page + ':' + end))
    if (preceding.length !== 1 || preceding[0].sourceOnly || preceding[0].preserve) return false
  }
  const right = last.transform[4] + last.width,
    low = Math.min(...selected.map((i) => i.transform[5] + i.fontDescent! * i.height)),
    high = Math.max(...selected.map((i) => i.transform[5] + i.fontAscent! * i.height))
  if (
    raw.items.some((item, at) => {
      if (indices.includes(at) || !item.str.trim()) return false
      if (
        item.width !== 0 &&
        (item.transform[4] >= right || item.transform[4] + item.width <= first.transform[4])
      )
        return false
      if (!valid(raw, item, true)) return true
      return (
        item.transform[5] + item.fontDescent! * item.height < high &&
        item.transform[5] + item.fontAscent! * item.height > low
      )
    })
  )
    return false
  if (proofPart) {
    // A local three-part proof marker, not a general Roman-label or function exception.
    const parent = raw.items
      .flatMap((item, index) =>
        index < indices[0] &&
        /^Proof of (?:Proposition|Theorem|Lemma|Corollary) \d+(?:\.\d+)*\.$/u.test(item.str)
          ? [{ item, index }]
          : []
      )
      .at(-1)
    const peers = raw.items.flatMap((item, index) =>
      index > indices[0] && /^Parts \(ii\) and \(iii\)\.$/u.test(item.str) ? [{ item, index }] : []
    )
    if (!parent || peers.length !== 1) return false
    const peer = peers[0]
    if (
      !ownerAt(parent.index, true) ||
      !ownerAt(peer.index, true) ||
      [parent.item, peer.item].some(
        (item) =>
          !valid(raw, item) ||
          item.fontName !== first.fontName ||
          Math.abs(item.height - font) >= font * 0.05 ||
          Math.abs(item.transform[4] - first.transform[4]) > font * 0.15
      ) ||
      parent.item.transform[5] <= baseline ||
      peer.item.transform[5] >= baseline ||
      raw.items
        .slice(parent.index + 1, peer.index)
        .some(
          (item, at) =>
            item.str.trim() &&
            (!valid(raw, item) ||
              !ownerAt(parent.index + 1 + at) ||
              /^Proof(?: of)?\b/u.test(item.str))
        )
    )
      return false
    const following = raw.items.findIndex((item, index) => index > peer.index && !!item.str.trim())
    return (
      following > peer.index &&
      !!ownerAt(following, true) &&
      raw.items[following].transform[4] > peer.item.transform[4] + peer.item.width &&
      Math.abs(raw.items[following].transform[5] - peer.item.transform[5]) < font * 0.05
    )
  }
  const labels = rawPages.flatMap((p) =>
    p.rotation !== 0
      ? []
      : p.items.flatMap((item, index) =>
          item.str === labelText &&
          item.transform[4] > p.width * 0.7 &&
          valid(p, item) &&
          item.fontName === (whole ? first : selected[1]).fontName &&
          Math.abs(item.height - font) < font * 0.05 &&
          (!lead ||
            (() => {
              const owners = layoutPages
                .find((page) => page.page === p.page)
                ?.blocks.filter((b) => b.items.includes(p.page + ':' + index))
              return (
                owners?.length === 1 &&
                owners[0].items.length === 1 &&
                owners[0].source === labelText
              )
            })())
            ? [{ p, item, index }]
            : []
        )
  )
  if (labels.length !== 1) return false
  const target = labels[0],
    targetPage = layoutPages.find((p) => p.page === target.p.page),
    key = target.p.page + ':' + target.index
  if (!targetPage) return false
  const targetOwners = targetPage.blocks.filter((b) => b.items.includes(key))
  if (
    targetOwners.length !== 1 ||
    targetOwners[0].tableCell ||
    targetOwners[0].items.length !== 1 ||
    targetOwners[0].source !== labelText ||
    targetOwners[0].originalStrings[targetOwners[0].items.indexOf(key)] !== labelText
  )
    return false
  const labelRight = target.item.transform[4] + target.item.width,
    peers = rawPages
      .filter((p) => p.width === target.p.width && p.rotation === 0)
      .flatMap((p) =>
        p.items.filter(
          (i) =>
            /^\(\d{1,6}\)$/u.test(i.str) &&
            valid(p, i) &&
            i.fontName === target.item.fontName &&
            Math.abs(i.transform[4] + i.width - labelRight) < font * 0.1
        )
      )
  if (new Set(peers.map((i) => i.str)).size < 3) return false
  const labelTop =
      target.p.height - target.item.transform[5] - target.item.fontAscent! * target.item.height,
    labelBottom =
      target.p.height - target.item.transform[5] - target.item.fontDescent! * target.item.height
  return targetPage.blocks.some(
    (b) =>
      b !== block &&
      b !== targetOwners[0] &&
      !b.tableCell &&
      /[=≤≥]/u.test(b.source) &&
      symbolicExpression(b.source) &&
      [b.rect.x, b.rect.y, b.rect.right, b.rect.bottom].every(Number.isFinite) &&
      b.rect.x >= 0 &&
      b.rect.y >= 0 &&
      b.rect.right <= target.p.width &&
      b.rect.bottom <= target.p.height &&
      b.items.every((key, at) => {
        const [number, index] = key.split(':').map(Number),
          item = target.p.items[index]
        return (
          number === target.p.page &&
          valid(target.p, item, true) &&
          b.originalStrings[at] === item.str &&
          targetPage.blocks.filter((owner) => owner.items.includes(key)).length === 1
        )
      }) &&
      b.rect.x < target.item.transform[4] - font * 2 &&
      b.rect.bottom > labelTop &&
      b.rect.y < labelBottom &&
      b.rect.right < target.item.transform[4] - font * 2
  )
}

export function nativeEquationReferenceProse(
  block: LayoutPage['blocks'][number],
  page: LayoutPage,
  rawPages: PdfLayoutPage[],
  layoutPages: LayoutPage[]
): boolean {
  if (nativeWrappedEquationReferenceTail(block, page, rawPages, layoutPages)) return true
  const match = /^[A-Za-z]{3,} \((\d+\.\d+)\)$/u.exec(block.source)
  if (
    !match ||
    block.tableCell ||
    block.lines.length !== 1 ||
    block.sourceOnly ||
    block.risks.length
  )
    return false
  const raw = rawPages.find((raw) => raw.page === page.page)
  if (!raw || raw.rotation !== 0) return false
  const indices = block.items.map((key) => Number(key.split(':')[1])).sort((a, b) => a - b)
  if (indices.length !== 2) return false
  const [word, ref] = indices.map((index) => raw.items[index])
  if (
    !word ||
    !ref ||
    !/^[A-Za-z]{3,}$/u.test(word.str) ||
    ref.str !== '(' + match[1] + ')' ||
    !word.fontName
  )
    return false
  const font = word.height,
    y = word.transform[5]
  const valid = (item: PdfLayoutPage['items'][number]): boolean =>
    item.dir === 'ltr' &&
    !!item.fontName &&
    item.width > 0 &&
    font > 0 &&
    [...item.transform, item.width, item.height].every(Number.isFinite) &&
    item.transform[0] > 0 &&
    item.transform[3] > 0 &&
    Math.abs(item.transform[1]) < 0.001 &&
    Math.abs(item.transform[2]) < 0.001 &&
    Math.abs(item.height - font) < font * 0.05 &&
    Math.abs(item.transform[5] - y) < font * 0.05
  if (!valid(word) || !valid(ref) || word.hasEOL) return false
  let previous = word,
    words = 0
  const used = new Set([indices[0]])
  for (let index = indices[0] + 1; index < raw.items.length; index++) {
    const item = raw.items[index]
    if (!item.str.trim()) {
      if (item.hasEOL) break
      continue
    }
    if (
      !valid(item) ||
      previous.hasEOL ||
      item.transform[4] - previous.transform[4] - previous.width < -font * 0.05 ||
      item.transform[4] - previous.transform[4] - previous.width > font * 0.8
    )
      break
    if (used.size === 1 && index !== indices[1]) return false
    if (index === indices[1] || /^\(\d+\.\d+\)$/u.test(item.str)) {
      used.add(index)
      previous = item
      continue
    }
    if (!/^[A-Za-z\s,.;'’-]+$/u.test(item.str) || item.fontName !== word.fontName) break
    const owners = page.blocks.filter((b) => b.items.includes(page.page + ':' + index))
    if (
      owners.length !== 1 ||
      owners[0].tableCell ||
      owners[0].sourceOnly ||
      owners[0].risks.some((r) => r === 'formula-extraction' || r === 'metadata-extraction')
    )
      return false
    words += (item.str.match(/[A-Za-z]{2,}/gu) ?? []).length
    used.add(index)
    previous = item
  }
  if (words < 3) return false
  if (
    raw.items.some(
      (item, index) =>
        !used.has(index) &&
        item.str.trim() &&
        item.transform[4] < previous.transform[4] + previous.width &&
        item.transform[4] + item.width > word.transform[4] &&
        Math.abs(item.transform[5] - y) < font * 0.5
    )
  )
    return false
  const targets = layoutPages.flatMap((p) =>
    p.blocks
      .filter(
        (b) => b.source === '(' + match[1] + ')' && b.items.length === 1 && b.rect.x > p.width * 0.7
      )
      .map((b) => ({ page: p, block: b }))
  )
  if (targets.length !== 1) return false
  const target = targets[0],
    label = target.block
  const peers = layoutPages
    .filter((p) => p.width === target.page.width)
    .flatMap((p) => p.blocks)
    .filter(
      (b) =>
        /^\(\d+\.\d+\)$/u.test(b.source) &&
        b.items.length === 1 &&
        Math.abs(b.rect.right - label.rect.right) < font * 0.1
    )
  if (new Set(peers.map((b) => b.source)).size < 3) return false
  return target.page.blocks.some(
    (b) =>
      b !== label &&
      b.rect.right < label.rect.x - font * 2 &&
      b.rect.bottom > label.rect.y &&
      b.rect.y < label.rect.bottom &&
      /[=≤≥]/u.test(b.source) &&
      symbolicExpression(b.source)
  )
}

// Classify the existing prefix owner only. Its original row remains split,
// including every citation/script Source and independently protected formula.
export function nativeAlphabeticCitationLeadIn(
  block: LayoutPage['blocks'][number],
  page: LayoutPage,
  rawPages: PdfLayoutPage[]
): boolean {
  // A separate closed locator citation, not a proper-name or bracket whitelist.
  const located = /^[A-Z][a-z]{1,19} \[$/u.test(block.source)
  if (
    block.items.length !== 1 ||
    block.lines.length !== 1 ||
    block.tableCell ||
    block.sourceOnly ||
    block.preserve ||
    block.risks.length ||
    (!located && !/^[a-z]{3,20} \[$/u.test(block.source)) ||
    /^(?:sin|cos|tan|log|ln|exp|min|max|argmin|argmax|det|relu|softmax|sigmoid|norm|var) /u.test(
      located ? block.source.toLowerCase() : block.source
    )
  )
    return false
  const raw = rawPages.find((p) => p.page === page.page)
  if (!raw || raw.rotation !== 0 || !raw.nativeSectionFontEvidence?.complete) return false
  const index = Number(block.items[0].split(':')[1]),
    first = raw.items[index]
  if (!first || first.str !== block.source || first.hasEOL || !first.fontName) return false
  const font = first.height
  const valid = (item: PdfLayoutTextItem, foreignZeroAdvance = false): boolean => {
    const witness =
      raw.nativeSectionFontEvidence?.complete &&
      raw.nativeSectionFontEvidence.fonts[item.fontName ?? '']
    return (
      !!witness &&
      witness.nativeMetrics &&
      witness.ascent === item.fontAscent &&
      witness.descent === item.fontDescent &&
      item.fontVertical === false &&
      item.dir === 'ltr' &&
      item.transform.length === 6 &&
      [...item.transform, item.width, item.height, item.fontAscent, item.fontDescent].every(
        Number.isFinite
      ) &&
      (item.width > 0 || (foreignZeroAdvance && item.width === 0)) &&
      item.height > 0 &&
      item.transform[0] > 0 &&
      Math.abs(item.transform[0] - item.height) < item.height * 0.05 &&
      item.transform[3] === item.height &&
      item.transform[1] === 0 &&
      item.transform[2] === 0 &&
      (!located ||
        (item.transform[4] >= 0 &&
          item.transform[4] + item.width <= raw.width &&
          item.transform[5] + item.fontDescent! * item.height >= 0 &&
          item.transform[5] + item.fontAscent! * item.height <= raw.height))
    )
  }
  const body = (item: PdfLayoutTextItem): boolean =>
    valid(item) &&
    item.fontName === first.fontName &&
    Math.abs(item.height - font) < font * 0.05 &&
    Math.abs(item.transform[5] - first.transform[5]) < font * 0.05
  if (!body(first)) return false
  const end = raw.items.findIndex((item, at) => at >= index && item.hasEOL)
  if (end < index || end - index > 48) return false
  const row = raw.items
    .slice(index, end + 1)
    .map((item, offset) => ({ item, index: index + offset }))
    .filter(({ item }) => item.str.trim())
  if (
    row.some(
      ({ item }) =>
        item.fontName === first.fontName &&
        Math.abs(item.height - font) < font * 0.05 &&
        Math.abs(item.transform[5] - first.transform[5]) >= font * 0.05
    )
  )
    return false
  const locator =
    /^, (?:Theorem|Lemma|Proposition|Corollary|Section) \d{1,4}(?:\.\d{1,3}){0,3}\],(?: |$)/u
  const close = row.findIndex(({ item }) =>
    located
      ? locator.test(item.str)
      : /^\][.,;:]? (?:[A-Za-z]{2,}\b|a [a-z]{3,}(?: [a-z]{3,}){2,}\b)/u.test(item.str)
  )
  if (close < 2 || close > 12 || !body(row[close].item)) return false
  const reference = row.slice(1, close)
  const bibliographyKeys =
    /^[A-Z][A-Za-z]{1,11}\+?\d{2,4}[a-z]?(?:,[A-Z][A-Za-z]{1,11}\+?\d{2,4}[a-z]?)*$/u
  if (!bibliographyKeys.test(reference.map(({ item }) => item.str).join(''))) return false
  if (located) {
    if (row.some(({ item }) => !valid(item))) return false
    const suffix = row
      .slice(close)
      .filter(({ item }) => body(item))
      .map(({ item }, at) => (at === 0 ? item.str.replace(locator, '') : item.str))
      .join(' ')
    if ((suffix.match(/\b[a-z]{2,}\b/gu)?.length ?? 0) < 6) return false
  }
  const citation = row.slice(0, close + 1)
  for (const [at, { item }] of citation.entries()) {
    const previous = citation[at - 1]?.item,
      next = citation[at + 1]?.item
    if (!body(item)) {
      // Only the original raised plus between the author letters and year.
      if (
        !valid(item) ||
        item.str !== '+' ||
        !previous ||
        !next ||
        !/^[A-Z][A-Za-z]{1,11}$/u.test(previous.str) ||
        !/^\d{2,4}[a-z]?$/u.test(next.str) ||
        !body(previous) ||
        !body(next) ||
        item.height < font * 0.6 ||
        item.height >= font * 0.85 ||
        item.transform[5] - first.transform[5] < font * 0.2 ||
        item.transform[5] - first.transform[5] > font * 0.5
      )
        return false
    }
    if (
      previous &&
      (item.transform[4] - previous.transform[4] - previous.width < -font * 0.05 ||
        item.transform[4] - previous.transform[4] - previous.width > font * 0.5)
    )
      return false
  }
  let priorEnd = index - 1
  while (priorEnd >= 0 && !raw.items[priorEnd].str.trim()) priorEnd--
  const previous = raw.items[priorEnd]
  if (
    !previous?.hasEOL ||
    !valid(previous) ||
    previous.fontName !== first.fontName ||
    (!located && /[.!?:;][”’"')\]]?$/u.test(previous.str))
  )
    return false
  let priorStart = priorEnd
  while (priorStart > 0 && !raw.items[priorStart - 1].hasEOL) priorStart--
  if (priorEnd - priorStart > 48) return false
  const prior = raw.items.slice(priorStart, priorEnd + 1)
  if (located && prior.some((item) => item.str.trim() && !valid(item))) return false
  // A complete linked author/year citation can finish an unfinished prose row.
  // It supplies context only; that citation's original owner is never released.
  const closedReferenceContext = (() => {
    if (previous.str !== ']') return false
    const parts = prior.filter((item) => item.str.trim()),
      open = parts.findLastIndex((item) => / \[$/u.test(item.str))
    if (open < 0 || open >= parts.length - 2) return false
    const tail = parts.slice(open),
      key = tail
        .slice(1, -1)
        .map((item) => item.str)
        .join('')
    return (
      bibliographyKeys.test(key) &&
      tail.every((item, at) => {
        const preceding = tail[at - 1]
        return (
          valid(item) &&
          item.fontName === first.fontName &&
          Math.abs(item.height - font) < font * 0.05 &&
          Math.abs(item.transform[5] - previous.transform[5]) < font * 0.05 &&
          (!preceding ||
            (item.transform[4] - preceding.transform[4] - preceding.width >= -font * 0.05 &&
              item.transform[4] - preceding.transform[4] - preceding.width < font * 0.5))
        )
      })
    )
  })()
  // The native sentence ending before "By <author>'s" proves only that prose
  // tail. Earlier =0/variables/negations keep their independent original roles.
  const authorPossessiveContext = /(?:^|[.!?]\s+)By \p{Lu}[\p{L}’'-]{1,39}['’]s$/u.test(
    previous.str
  )
  if (
    !located &&
    !/[a-z]{2,}[-‐]?$/u.test(previous.str) &&
    !closedReferenceContext &&
    !authorPossessiveContext
  )
    return false
  const gap = previous.transform[5] - first.transform[5]
  if (
    gap < font * 0.75 ||
    gap > font * 2 ||
    Math.abs(
      Math.min(...prior.filter((i) => i.str.trim()).map((i) => i.transform[4])) - first.transform[4]
    ) >
      font * 0.15 ||
    (prior
      .filter(
        (i) =>
          i.fontName === first.fontName &&
          (!located ||
            (Math.abs(i.height - font) < font * 0.05 &&
              Math.abs(i.transform[5] - previous.transform[5]) < font * 0.05))
      )
      .map((i) => i.str)
      .join(' ')
      .match(/\b[a-z]{2,}\b/gu)?.length ?? 0) < 6
  )
    return false
  const owned = new Set<number>()
  for (let at = priorStart; at <= end; at++) {
    const item = raw.items[at]
    if (!item.str.trim()) continue
    const key = page.page + ':' + at,
      owners = page.blocks.filter((b) => b.items.includes(key))
    if (
      owners.length !== 1 ||
      owners[0].tableCell ||
      owners[0].risks.some((risk) => risk !== 'possible-continuation') ||
      owners[0].originalStrings[owners[0].items.indexOf(key)] !== item.str
    )
      return false
    owned.add(at)
  }
  if (
    [priorEnd, row[close].index].some((at) =>
      page.blocks.some((b) => b.items.includes(page.page + ':' + at) && b.sourceOnly)
    )
  )
    return false
  // Use the actual font envelopes, not an invented half-em baseline window.
  // A neighboring extensible operator can have a very different native ascent.
  const right = row[close].item.transform[4] + row[close].item.width
  const low = Math.min(
      ...citation.map(({ item }) => item.transform[5] + item.fontDescent! * item.height)
    ),
    high = Math.max(
      ...citation.map(({ item }) => item.transform[5] + item.fontAscent! * item.height)
    )
  return !raw.items.some((item, at) => {
    if (owned.has(at) || !item.str.trim()) return false
    // A foreign zero-advance mark is never empty paint or an X-domain proof.
    // Only its actual font/transform's strictly separate Y-domain can exclude it.
    if (item.width === 0) {
      if (!valid(item, true)) return true
      return (
        item.transform[5] + item.fontDescent! * item.height < high &&
        item.transform[5] + item.fontAscent! * item.height > low
      )
    }
    if (item.transform[4] >= right || item.transform[4] + item.width <= first.transform[4])
      return false
    if (!valid(item)) return true
    return (
      item.transform[5] + item.fontDescent! * item.height < high &&
      item.transform[5] + item.fontAscent! * item.height > low
    )
  })
}

export function nativeSquareCitationProse(
  block: LayoutPage['blocks'][number],
  page: LayoutPage,
  rawPages: PdfLayoutPage[]
): boolean {
  if (
    block.items.length !== 1 ||
    block.lines.length !== 1 ||
    block.tableCell ||
    block.sourceOnly ||
    block.risks.length
  )
    return false
  if (
    !/\[\d+\]/u.test(block.source) ||
    !/^[A-Za-z ,.'’-]+$/u.test(block.source.replace(/\[\d+\]/gu, '')) ||
    !/^[A-Za-z]{3,}/u.test(block.source)
  )
    return false
  const raw = rawPages.find((p) => p.page === page.page)
  if (!raw || raw.rotation !== 0) return false
  const index = Number(block.items[0].split(':')[1]),
    current = raw.items[index]
  if (!current || current.str !== block.source || !current.hasEOL || !current.fontName) return false
  const font = current.height,
    x = current.transform[4],
    y = current.transform[5]
  const preceding = raw.items
    .map((item, index) => ({ item, index }))
    .slice(0, index)
    .filter((x) => x.item.str.trim())
    .slice(-2)
  if (preceding.length !== 2) return false
  const [peer, previous] = preceding.map((x) => x.item)
  const valid = (item: PdfLayoutPage['items'][number]): boolean =>
    item.dir === 'ltr' &&
    item.hasEOL === true &&
    item.fontName === current.fontName &&
    [...item.transform, item.width, item.height].every(Number.isFinite) &&
    font > 0 &&
    item.width > 0 &&
    item.transform[0] > 0 &&
    item.transform[3] > 0 &&
    Math.abs(item.transform[1]) < 0.001 &&
    Math.abs(item.transform[2]) < 0.001 &&
    Math.abs(item.height - font) < font * 0.05
  if (
    Math.abs(previous.transform[4] - x) > font * 0.05 ||
    peer.transform[4] < x - font * 0.05 ||
    peer.transform[4] > x + font * 1.5 ||
    ![peer, previous, current].every(valid) ||
    /[.!?:;][”’"')\]]?$/u.test(previous.str.trim())
  )
    return false
  const gap = previous.transform[5] - y,
    oldGap = peer.transform[5] - previous.transform[5]
  if (
    gap < font * 0.75 ||
    gap > font * 2 ||
    Math.abs(gap - oldGap) > font * 0.05 ||
    current.width > previous.width + font * 0.05 ||
    Math.abs(peer.transform[4] + peer.width - previous.transform[4] - previous.width) > font * 0.05
  )
    return false
  for (const { item, index } of preceding) {
    if ((item.str.match(/[A-Za-z]{3,}/gu) ?? []).length < 6 || symbolicExpression(item.str))
      return false
    const owners = page.blocks.filter((b) => b.items.includes(page.page + ':' + index))
    if (
      owners.length !== 1 ||
      owners[0].tableCell ||
      owners[0].sourceOnly ||
      owners[0].risks.some((r) => r === 'formula-extraction' || r === 'metadata-extraction')
    )
      return false
  }
  const used = new Set([...preceding.map((x) => x.index), index])
  return !raw.items.some(
    (item, i) =>
      !used.has(i) &&
      item.str.trim() &&
      item.transform[4] < x + previous.width &&
      item.transform[4] + item.width > x &&
      item.transform[5] > y - font * 0.5 &&
      item.transform[5] < peer.transform[5] + font * 0.5
  )
}

// A headed numbered bibliography can continue in the right column above its title.
export function nativeClosedNumberedReferenceColumns(
  heading: LayoutUnit,
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): boolean {
  const fragment = heading.fragments[0],
    page = pages[fragment.page - 1],
    title = nativeReferenceItems(heading, pages)
  if (
    !page ||
    page.page !== pageCount ||
    !nativeReferenceCensus(page, page.nativeReferenceEvidence) ||
    heading.fragments.length !== 1 ||
    title.length < 1 ||
    title.length > 2 ||
    !/^References$/iu.test(title.map((i) => i.str).join('')) ||
    fragment.rect.right >= page.width / 2
  )
    return false
  const first = Number(heading.items[0].split(':')[1]),
    last = Number(heading.items.at(-1)!.split(':')[1]),
    prefix = page.items.slice(first, last + 1).filter((item) => item.str.trim()),
    packet = page.items.slice(last + 1).filter((item) => item.str.trim()),
    split = packet.findIndex((item) => item.transform[4] > page.width / 2),
    left = packet.slice(0, split),
    right = packet.slice(split),
    size = packet[0]?.height
  if (
    prefix.some((item, n) => item !== title[n]) ||
    prefix.length !== title.length ||
    !size ||
    !left.length ||
    !right.length ||
    packet.some(
      (item) =>
        Math.abs(item.height - size) > size * 0.03 ||
        item.transform[4] < 0 ||
        item.transform[4] + item.width > page.width
    ) ||
    left.some((item) => item.transform[4] + item.width >= page.width / 2) ||
    right.some((item) => item.transform[4] <= page.width / 2) ||
    page.height - right[0].transform[5] >= fragment.rect.y
  )
    return false
  // Each complete citation ends in a URL. Running title/venue matter has
  // already been excluded by the native interval following this heading.
  const leftRows = nativeReferenceRows(left, true),
    rightRows = nativeReferenceRows(right, true)
  if (leftRows?.length && rightRows?.length) {
    const mark = /^\[(\d{1,4})\](?:$|\s+\p{L})/u
    const leftMarks = leftRows.filter((row) => mark.test(row[0].str)),
      rightMarks = rightRows.filter((row) => mark.test(row[0].str))
    const marks = [...leftMarks, ...rightMarks]
    // An archive locator can close the last left entry on the opening right row.
    const compactArchive =
      leftMarks.length === 3 &&
      rightMarks.length >= 6 &&
      /\barXiv:(\d{4}\.\d{4,5})(?:v\d+)?\s+\[[a-z.]+\]\s+https?:\/\/arxiv\.org\/abs\/\1(?:v\d+)?$/iu.test(
        rightRows[0].map((item) => item.str).join(' ')
      )
    if (
      leftRows[0] === leftMarks[0] &&
      rightRows[0] !== rightMarks[0] &&
      (compactArchive || leftMarks.length >= 4) &&
      rightMarks.length >= 2 &&
      (compactArchive || leftRows.at(-1)![0].transform[5] < page.height * 0.16) &&
      page.height - rightRows[0][0].transform[5] < page.height * 0.16 &&
      marks.every((row, index) => Number(mark.exec(row[0].str)?.[1]) === index + 1)
    ) {
      const records: PdfLayoutTextItem[][][] = []
      let valid = true
      for (const [lane, starts] of [
        [leftRows, leftMarks],
        [rightRows, rightMarks]
      ]) {
        const marker = starts[0][0],
          margin = marker.transform[4],
          firstSeparate = starts.find((row) => row[0].str.endsWith(']')),
          hanging = firstSeparate?.[1]?.transform[4] ?? NaN
        if (
          !(hanging - margin >= size && hanging - margin <= size * 3) ||
          starts.some(
            (row) =>
              row[0].fontName !== leftMarks[0][0].fontName ||
              (/^\[\d+\]$/u.test(row[0].str) &&
                (!row[1] ||
                  !/^\p{L}/u.test(row[1].str) ||
                  Math.abs(row[1].transform[4] - hanging) > size * 0.15))
          ) ||
          lane.some((row) => {
            const item = row[0],
              expected = mark.test(item.str) ? margin : hanging
            if (compactArchive && item.str.endsWith(']') && mark.test(item.str))
              return Math.abs(item.transform[4] + item.width - margin - marker.width) > size * 0.15
            return Math.abs(item.transform[4] - expected) > size * 0.15
          })
        ) {
          valid = false
          break
        }
        for (const row of lane) {
          if (mark.test(row[0].str)) records.push([])
          records.at(-1)!.push(row)
        }
      }
      if (
        valid &&
        records.every((record) => {
          const parts = record.flat(),
            text = parts.map((item) => item.str).join(' '),
            last = parts.at(-1)!.str.trim(),
            previous = parts.at(-2)?.str.trim() ?? ''
          return (
            /\b(?:18|19|20)\d{2}\b|\[n\. d\.\]/u.test(text) &&
            (/https?:\/\/[^\s<>]+$/iu.test(last) ||
              (/^\d+[.\d]+$/u.test(last) && /https?:\/\/[^\s<>]+\/$/iu.test(previous)) ||
              (compactArchive &&
                (/\bdoi:\s*10\.\d{4,9}\/\S+$/iu.test(last) ||
                  /(?:^|[ .])Accessed \p{Lu}\p{Ll}+ (?:19|20)\d{2}\.$/u.test(last) ||
                  (/^[a-z]{2,12}\/\S+$/iu.test(last) &&
                    /https?:\/\/[a-z0-9][a-z0-9.-]*\.$/iu.test(previous)))))
          )
        })
      )
        return true
    }
  }
  const markers = packet.flatMap((item, index) =>
    /^\[(\d{1,4})\]$/u.test(item.str) ? [index] : []
  )
  if (
    markers.length < 8 ||
    markers[0] !== 0 ||
    markers.filter((index) => index < split).length < 3 ||
    markers.filter((index) => index > split).length < 3 ||
    markers.includes(split) ||
    markers.some(
      (index, n) =>
        packet[index].str !== `[${n + 1}]` || packet[index].fontName !== packet[0].fontName
    )
  )
    return false
  return markers.every((index, n) => {
    const marker = packet[index],
      author = packet[index + 1],
      end = packet[(markers[n + 1] ?? packet.length) - 1]
    return (
      !!author &&
      author.transform[4] - marker.transform[4] >= size &&
      author.transform[4] - marker.transform[4] <= size * 3 &&
      Math.abs(author.transform[5] - marker.transform[5]) < size * 0.01 &&
      /^\p{Lu}\.\s*/u.test(author.str) &&
      /\b(?:18|19|20)\d{2}\.$/u.test(end.str.trim())
    )
  })
}

// One open numbered entry can cross the gutter before the first complete record.
export function retainNativeBracketedReferenceSeam(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): void {
  const page = pages.at(-1)
  if (!page || page.rotation || pages.length !== pageCount) return
  const middle = page.width / 2
  const heading = units.findIndex(
    (u) =>
      u.source === 'References' &&
      u.preserve === 'reference' &&
      u.items.length === 1 &&
      u.fragments.length === 1 &&
      u.fragments[0].page === page.page &&
      u.fragments[0].rect.right < middle
  )
  if (heading < 0) return
  const [title] = nativeReferenceItems(units[heading], pages)
  if (!nativeHorizontalSourceItem(title)) return
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const ordinal = /^\[([1-9]\d{0,2})\]/u
  const published = /\. (?:19|20)\d{2}[a-z]?\. /u
  for (let i = heading + 2; i + 5 < units.length; i++) {
    const [prior, tail, locator, entry, next, witness] = units.slice(i, i + 6)
    const previous = units[i - 1]
    const n = Number(ordinal.exec(prior.source)?.[1])
    const records = [prior, entry, next, witness]
    if (
      !Number.isSafeInteger(n) ||
      n < 2 ||
      previous.preserve !== 'reference' ||
      !previous.source.startsWith(`[${n - 1}] `) ||
      ![prior, next, witness].every((u) => u.sourceOnly && u.preserve === 'reference') ||
      [tail, entry].some((u) => u.sourceOnly || u.preserve || u.figure || u.referenceBoundary) ||
      !locator.sourceOnly ||
      locator.preserve !== 'literal' ||
      !/^\d{1,6}\.$/u.test(locator.source) ||
      !/\. In .+\b(?:19|20)\d{2}\b.+\.$/u.test(tail.source) ||
      !/\p{L}$/u.test(prior.source) ||
      records.some((u, j) => !u.source.startsWith(`[${n + j}] `) || !published.test(u.source)) ||
      [prior, tail, locator, entry, next, witness].some(
        (u, j) =>
          u.fragments.length !== 1 ||
          u.fragments[0].page !== page.page ||
          (j === 0 ? u.fragments[0].rect.right >= middle : u.fragments[0].rect.x <= middle)
      )
    )
      continue
    const claimed = new Set([...tail.items, ...entry.items])
    if (units.some((u) => u !== tail && u !== entry && u.items.some((key) => claimed.has(key))))
      continue
    const owners = [prior, tail, locator, entry, next, witness]
    const groups = owners.map((u) => nativeReferenceItems(u, pages))
    const ink = groups.flat()
    const index = page.items.indexOf(ink[0])
    if (
      groups[2].length !== 1 ||
      groups.some(
        (part, slot) =>
          !part.length ||
          part.length !== owners[slot].originalStrings.length ||
          part.some((item, j) => item.str !== owners[slot].originalStrings[j])
      ) ||
      !ink.every(nativeHorizontalSourceItem) ||
      index < 0
    )
      continue
    const actual = page.items
      .slice(index, page.items.indexOf(ink.at(-1)!) + 1)
      .filter((item) => item.str.trim())
    if (actual.length !== ink.length || actual.some((item, j) => item !== ink[j])) continue
    const [[left, leftName], tailInk, [number], entryInk, nextInk, witnessInk] = groups
    const [right, rightName] = entryInk
    const em = left.height,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.06
    const rows = nativeOrderedRows([...tailInk, number, ...entryInk, ...nextInk, ...witnessInk])
    const nominated = new Set([...tailInk, ...entryInk])
    if (
      !leftName ||
      !rightName ||
      !rows ||
      rows.length < 6 ||
      rows.some(
        ([head]) => nominated.has(head) && head !== right && !near(x(head), x(rightName))
      ) ||
      y(tailInk[0]) <= y(title) ||
      y(groups[0].at(-1)!) >= y(title) ||
      !near(x(rightName) - x(right), x(leftName) - x(left)) ||
      ![tailInk[0], number, rightName, nextInk[1], witnessInk[1]].every(
        (item) => item && near(x(item), x(rightName)) && item.fontName === rightName.fontName
      ) ||
      !groups[0].every((item) => x(item) + item.width < middle) ||
      ink.some((item) => !near(item.height, em)) ||
      ![groups[0], entryInk, nextInk, witnessInk].every(
        ([mark], j) =>
          mark.str === `[${n + j}]` &&
          mark.fontName === left.fontName &&
          (j === 0 || near(x(mark), x(right)))
      ) ||
      rows.slice(1).some(([row], j) => {
        const pitch = y(rows[j][0]) - y(row)
        return pitch < em || pitch > em * 1.35
      })
    )
      continue
    for (const u of [tail, entry]) Object.assign(u, { sourceOnly: true, preserve: 'reference' })
  }
}

// The last bracketed entry can carry its typeset book title over the column turn.
export function retainNativeTerminalBookTitleTail(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): void {
  const page = pages.at(-1)
  const [previous, left, header, tail, folio] = units.slice(-5)
  if (!page || page.rotation || pages.length !== pageCount || !folio) return
  const n = Number(/^\[([1-9]\d*)\] /u.exec(left.source)?.[1])
  const middle = page.width / 2
  if (
    !(n >= 2) ||
    !previous.source.startsWith(`[${n - 1}] `) ||
    ![previous, left].every((u) => u.sourceOnly && u.preserve === 'reference') ||
    tail.sourceOnly ||
    tail.preserve ||
    tail.figure ||
    tail.referenceBoundary ||
    tail.fragments.length !== 1 ||
    header.items.length !== 1 ||
    folio.items.length !== 1 ||
    [left, header, tail, folio].some((u) => u.fragments.some((f) => f.page !== page.page)) ||
    folio.source !== String(page.page) ||
    !folio.sourceOnly ||
    !/\bin: \p{Lu}\p{L}+$/u.test(left.source) ||
    !/, Eds\., \p{Lu}[\p{L} .&-]+, (?:19|20)\d{2}\.$/u.test(tail.source) ||
    !units.some(
      (u) =>
        u.source === 'References' &&
        u.preserve === 'reference' &&
        u.fragments.length === 1 &&
        u.fragments[0].page === page.page &&
        u.fragments[0].rect.right < middle
    )
  )
    return
  const leftInk = nativeReferenceItems(left, pages),
    rightInk = nativeReferenceItems(tail, pages)
  const [marker, lead, intro, title] = leftInk,
    [one, two, titleEnd, editors, publisher] = rightInk
  const [running] = nativeReferenceItems(header, pages),
    [number] = nativeReferenceItems(folio, pages)
  const keys = new Set([...left.items, ...tail.items])
  const ink = [...leftInk, ...rightInk],
    strings = [...left.originalStrings, ...tail.originalStrings]
  if (
    leftInk.length !== 4 ||
    rightInk.length !== 5 ||
    ![...leftInk, ...rightInk, running, number].every(nativeHorizontalSourceItem) ||
    units.some((u) => u !== left && u !== tail && u.items.some((key) => keys.has(key))) ||
    ink.some((item, index) => item.str !== strings[index])
  )
    return
  const x = (i: PdfLayoutTextItem): number => i.transform[4]
  const y = (i: PdfLayoutTextItem): number => i.transform[5]
  const em = marker.height,
    near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.25
  if (
    marker.str !== `[${n}]` ||
    !intro.str.endsWith('in:') ||
    !editors.str.startsWith(', ') ||
    ![one, two, titleEnd].every((item) => item.fontName === title.fontName) ||
    title.fontName === marker.fontName ||
    ![lead, intro, editors, publisher, running, number].every(
      (item) => item.fontName === marker.fontName
    ) ||
    ink.some((item) => !near(item.height, em)) ||
    !near(y(intro), y(title)) ||
    y(title) > page.height * 0.13 ||
    x(title) + title.width >= middle ||
    !near(x(title) + title.width, x(lead) + lead.width) ||
    x(one) <= middle ||
    y(one) < page.height * 0.88 ||
    !near(lead.width, one.width) ||
    x(running) < x(one) ||
    y(running) - y(one) < em * 2 ||
    !near(x(number) + number.width / 2, middle) ||
    y(number) > page.height * 0.07 ||
    ![two, titleEnd, publisher].every((item) => near(x(item), x(one))) ||
    !nativeOrderedRows(rightInk)?.every(
      ([first], index, rows) => !index || near(y(rows[index - 1][0]) - y(first), em * 1.2)
    ) ||
    !near(y(editors), y(titleEnd)) ||
    !near(x(editors), x(titleEnd) + titleEnd.width)
  )
    return
  const end = page.items.indexOf(title)
  const rest = page.items.slice(end + 1).filter((item) => item.str.trim())
  const expected = [...rightInk, number]
  if (end < 0 || rest.length !== expected.length || rest.some((item, at) => item !== expected[at]))
    return
  Object.assign(tail, { sourceOnly: true, preserve: 'reference' })
}

// A small-caps bibliography with independent bracket glyphs may continue at the top
// of the opposite column. Its dated records close both native lanes.
export function retainNativeSplitBracketedReferences(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): void {
  const page = pages.at(-1)
  if (
    !page ||
    page.rotation ||
    pages.length !== pageCount ||
    pages.some((p, index) => p.page !== index + 1) ||
    page.items.length > 4096
  )
    return
  const middle = page.width / 2,
    headings = units.filter(
      (u) =>
        u.source === 'REFERENCES' &&
        u.sourceOnly &&
        u.preserve === 'reference' &&
        u.items.length === 2 &&
        u.fragments.length === 1 &&
        u.fragments[0].page === page.page &&
        u.fragments[0].rect.right < middle
    )
  if (headings.length !== 1) return
  const heading = nativeReferenceItems(headings[0], pages)
  if (heading.length !== 2 || !nativeReferenceText(heading)) return
  const [initial, rest] = heading,
    titleY = rest.transform[5],
    em = rest.height,
    headingEnd = page.items.indexOf(rest),
    entries = page.items.flatMap((item, index) =>
      index > headingEnd && item.str.trim() ? [{ item, index }] : []
    ),
    split = entries.findIndex(({ item }) => item.transform[4] > middle),
    left = entries.slice(0, split).map(({ item }) => item),
    right = entries.slice(split).map(({ item }) => item)
  if (
    initial.str !== 'R' ||
    rest.str !== 'EFERENCES' ||
    initial.fontName !== rest.fontName ||
    initial.height < em * 1.2 ||
    initial.height > em * 1.4 ||
    Math.abs(initial.transform[5] - titleY) > em * 0.01 ||
    Math.abs(initial.transform[4] + initial.width - rest.transform[4]) > em * 0.1 ||
    split < 2 ||
    !right.length ||
    left[0].fontName !== rest.fontName ||
    Math.abs(
      initial.transform[4] + rest.transform[4] + rest.width - left[0].transform[4] - middle
    ) >
      em * 1.4 ||
    titleY - left[0].transform[5] < em * 1.5 ||
    titleY - left[0].transform[5] > em * 2.4 ||
    left.at(-1)!.transform[5] > page.height * 0.12 ||
    right[0].transform[5] < page.height * 0.84 ||
    left.some((i) => i.transform[4] + i.width >= middle) ||
    right.some((i) => i.transform[4] <= middle) ||
    entries.some(
      ({ item: i }) =>
        i.height !== em ||
        i.transform[4] < 0 ||
        i.transform[4] + i.width > page.width ||
        i.transform[5] - em < 0 ||
        i.transform[5] + em > page.height
    )
  )
    return

  let ordinal = 1
  for (const lane of [left, right]) {
    const rows = nativeReferenceRows(lane, true)
    if (!rows || rows.length < 6) return
    const markerRight = lane[0].transform[4] + lane[0].width,
      indent = rows[0][1]?.transform[4],
      records: PdfLayoutTextItem[][][] = []
    if (!Number.isFinite(indent) || indent - markerRight < em * 0.3 || indent - markerRight > em)
      return
    for (const [index, row] of rows.entries()) {
      const head = row[0],
        marker = /^\[([1-9]\d{0,2})\]$/u.exec(head.str),
        pitch = index ? rows[index - 1][0].transform[5] - head.transform[5] : em
      if (pitch < em * 0.95 || pitch > em * 1.45) return
      if (marker) {
        if (
          Number(marker[1]) !== ordinal++ ||
          head.fontName !== rest.fontName ||
          Math.abs(head.transform[4] + head.width - markerRight) > em * 0.05 ||
          !row[1] ||
          Math.abs(row[1].transform[4] - indent) > em * 0.05 ||
          !/^(?:\p{Lu}\.|[—–]{2,})/u.test(row[1].str)
        )
          return
        records.push([row.slice(1)])
      } else {
        if (!records.length || Math.abs(head.transform[4] - indent) > em * 0.05) return
        records.at(-1)!.push(row)
      }
    }
    if (
      records.length < 3 ||
      records.some((record) => {
        const parts = record.flat()
        return (
          record.length < 2 ||
          !/,\s*(?:19|20)\d{2}\.$/u.test(parts.map((item) => item.str.trim()).join(' ')) ||
          !parts.some((item) => item.fontName !== rest.fontName && /\p{L}{2}/u.test(item.str))
        )
      })
    )
      return
  }

  const native = new Map(
      entries.slice(split).map(({ item, index }) => [`${page.page}:${index}`, item.str])
    ),
    owners = units.filter((u) => u.items.some((key) => native.has(key))),
    claimed = new Set<string>()
  for (const u of owners) {
    if (
      u.referenceBoundary ||
      u.figure ||
      u.items.length !== u.originalStrings.length ||
      u.fragments.some((f) => f.page !== page.page || f.rect.x <= middle) ||
      u.items.some((key, index) => {
        if (claimed.has(key) || native.get(key) !== u.originalStrings[index]) return true
        claimed.add(key)
        return false
      })
    )
      return
  }
  if (claimed.size !== native.size) return
  for (const owner of owners)
    if (!owner.sourceOnly) Object.assign(owner, { sourceOnly: true, preserve: 'reference' })
}

// A complete hanging author-date column can precede its heading vertically.
// Numbered and mixed lanes still need their own native packet proofs.
export function nativeAuthorDateReferenceColumn(
  heading: LayoutUnit,
  pages: PdfLayoutPage[]
): boolean {
  const fragment = heading.fragments[0],
    page = pages[fragment.page - 1]
  if (
    !page ||
    page.page !== fragment.page ||
    page.rotation !== 0 ||
    heading.items.length !== 1 ||
    heading.fragments.length !== 1 ||
    fragment.rect.right >= page.width / 2
  )
    return false
  const index = Number(heading.items[0].split(':')[1])
  const right = page.items
    .slice(index + 1)
    .filter((item) => item.str.trim() && item.transform[4] > page.width / 2)
  const left = page.items
    .slice(index + 1)
    .filter(
      (item) =>
        item.str.trim() &&
        item.transform[4] < page.width / 2 &&
        page.height - item.transform[5] > fragment.rect.bottom
    )
  return [left, right].every((items) => {
    if (!nativeReferenceText(items)) return false
    const first = items[0],
      font = first.height,
      origin = first.transform[4]
    let lastY = Infinity,
      rows = 0,
      record = '',
      records = 0
    const complete = (): boolean => rows > 1 && /(?:, |\. )(?:19|20)\d{2}[a-z]?\./u.test(record)
    for (const item of items) {
      const [x, y] = item.transform.slice(4),
        indent = x - origin
      if (Math.abs(item.height - font) > font * 0.03 || y > lastY + font * 0.01) return false
      if (lastY - y > font * 0.01) {
        if (Math.abs(indent) < font * 0.12) {
          if (record) {
            if (!complete()) return false
            records++
          }
          if (!/^\p{Lu}/u.test(item.str)) return false
          record = ''
          rows = 0
        } else if (!record || indent < font * 0.8 || indent > font * 1.5) return false
        rows++
        lastY = y
      }
      record += (record ? ' ' : '') + item.str
    }
    return records >= 2 && complete()
  })
}

// A terminal bibliography is set from its left heading down and then from the
// top of the right column. The right lane must consist of closed author records.
export function nativeTerminalHangingReferenceColumns(
  heading: LayoutUnit,
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): boolean {
  const page = pages.at(-1),
    fragment = heading.fragments[0]
  if (
    !page ||
    page.rotation ||
    page.page !== pageCount ||
    !/^(?:References|Bibliography)$/iu.test(heading.source) ||
    heading.items.length !== 1 ||
    heading.fragments.length !== 1 ||
    fragment.page !== page.page ||
    fragment.rect.right >= page.width / 2
  )
    return false
  const index = Number(heading.items[0].split(':')[1])
  const title = page.items[index]
  if (!nativeHorizontalSourceItem(title)) return false
  const packet = page.items.slice(index + 1).filter((item) => item.str.trim())
  const middle = page.width / 2
  const turn = packet.findIndex((item) => item.transform[4] > middle)
  if (turn < 4) return false
  const left = packet.slice(0, turn),
    right = packet.slice(turn),
    em = left[0].height
  const footer = right.at(-1)!
  if (
    footer.transform[5] < page.height * 0.1 &&
    right.length > 2 &&
    right.at(-2)!.transform[5] - footer.transform[5] > em * 4 &&
    new RegExp('\\bpage ' + page.page + ' of ' + pageCount + '$', 'iu').test(footer.str)
  )
    right.pop()
  const [leftStart, rightStart] = [left[0], right[0]]
  if (
    title.fontName === leftStart.fontName ||
    title.height < em * 1.05 ||
    Math.abs(title.transform[4] - leftStart.transform[4]) > em * 0.05 ||
    title.transform[5] - leftStart.transform[5] < em ||
    title.transform[5] - leftStart.transform[5] > em * 2.4 ||
    rightStart.transform[5] < Math.max(page.height * 0.86, title.transform[5] + em * 4) ||
    left.at(-1)!.transform[5] > page.height * 0.13 ||
    leftStart.transform[4] > page.width * 0.23 ||
    rightStart.transform[4] - middle > em * 2
  )
    return false

  const author =
    /^\p{Lu}[\p{L}\p{M}’'.-]*(?: \p{Lu}[\p{L}\p{M}’'.-]*){0,3}, (?:\p{Lu}\.|\p{Lu}[\p{L}’'.-]+, \p{Lu}\.)/u
  const publicationYear = /\. (?:18|19|20)\d{2}[a-z]?, (\S.*)$/u
  const locator = /(?:[,:]\s*[A-Z]?\d+[A-Z]?(?:[.\u2013-][A-Z]?\d+[A-Z]?)*|\))\.?$/u
  const records = (items: PdfLayoutTextItem[], column: number): string[] => {
    const rows = nativeReferenceRows(items, true)
    if (!rows || rows.length < 4) return []
    const origin = rows[0][0].transform[4]
    const result: string[] = []
    let hanging: number | undefined
    let wraps = 0
    for (const [at, row] of rows.entries()) {
      const [x, y] = row[0].transform.slice(4)
      const gap = at ? rows[at - 1][0].transform[5] - y : em * 1.12
      if (
        gap < em * 1.03 ||
        gap > em * 1.3 ||
        (at < rows.length - 1 && !row.at(-1)!.hasEOL) ||
        row.some(
          (item) =>
            item.fontName !== leftStart.fontName ||
            Math.abs(item.height - em) > em * 0.02 ||
            item.transform[4] < origin - em * 0.05 ||
            item.transform[4] + item.width > (column === 0 ? middle : page.width)
        )
      )
        return []
      const text = row.map((item) => item.str).join(' ')
      if (Math.abs(x - origin) < em * 0.05) result.push(text)
      else {
        if (!result.length || x - origin < em || x - origin > em * 1.6) return []
        hanging ??= x
        if (Math.abs(x - hanging) > em * 0.05) return []
        result[result.length - 1] += ' ' + text
        wraps++
      }
    }
    return result.length >= 4 &&
      wraps >= 2 &&
      result.every((record) => {
        const publication = publicationYear.exec(record)?.[1]
        return (
          author.test(record) &&
          publication &&
          (locator.test(publication) || /^in (?:[^\s]+\s+){4,}[^\s]+$/u.test(publication))
        )
      }) &&
      result.filter((record) => locator.test(record)).length >= result.length - 2
      ? result
      : []
  }
  const leftRecords = records(left, 0),
    rightRecords = records(right, 1)
  return (
    !!leftRecords.length && !!rightRecords.length && rightRecords[0][0] > leftRecords.at(-1)![0]
  )
}

// A reference heading can share its owner with a raised ordinal on the next line.
// Three closed entries on the same native rail establish the bibliography boundary.
export function nativeRaisedBibliographyStart(
  entries: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): boolean {
  const [first, second, third] = entries
  const closed = (text: string): boolean => /\d{1,8} \((?:18|19|20)\d{2}\)\.$/u.test(text)
  if (
    !third ||
    !pageCount ||
    pages.length !== pageCount ||
    !/^REFERENCES 1\p{Lu}\./u.test(first.source) ||
    !/^2\p{Lu}\./u.test(second.source) ||
    !/^3\p{Lu}\./u.test(third.source) ||
    entries.some(
      (unit) =>
        unit.fragments.length !== 1 || unit.figure || unit.referenceBoundary || !closed(unit.source)
    )
  )
    return false
  const page = pages[first.fragments[0].page - 1]
  if (
    !page ||
    page.page < pageCount - 1 ||
    page.rotation ||
    first.fragments[0].rect.x > page.width * 0.15 ||
    entries.some((unit) => unit.fragments[0].page !== page.page)
  )
    return false
  const [title, marker, name] = nativeReferenceItems(first, pages)
  if (
    ![title, marker, name].every(nativeHorizontalSourceItem) ||
    title.str !== 'REFERENCES' ||
    title.fontName === name.fontName ||
    title.height < name.height * 1.08 ||
    title.height > name.height * 1.18
  )
    return false
  const em = name.height
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.05
  const raised = (number: PdfLayoutTextItem, author: PdfLayoutTextItem): boolean =>
    [number, author].every(nativeHorizontalSourceItem) &&
    /^[1-9]\d{0,2}$/u.test(number.str) &&
    number.fontName === marker.fontName &&
    author.fontName === name.fontName &&
    number.fontName !== author.fontName &&
    near(number.height, marker.height) &&
    near(author.height, em) &&
    number.height > em * 0.55 &&
    number.height < em * 0.73 &&
    near(x(author), x(number) + number.width) &&
    y(number) - y(author) > em * 0.24 &&
    y(number) - y(author) < em * 0.39 &&
    /^\p{Lu}\. (?:\p{Lu}\. )?\p{Lu}\p{Ll}{2,},/u.test(author.str)
  const packet = entries.flatMap((unit) => nativeReferenceItems(unit, pages))
  const start = page.items.indexOf(title)
  const finish = page.items.indexOf(packet.at(-1)!)
  const visible = page.items.slice(start, finish + 1).filter((item) => item.str.trim())
  const titleGap = y(title) - y(name)
  if (
    !near(x(title), x(marker)) ||
    titleGap <= em * 1.3 ||
    titleGap >= em * 1.65 ||
    packet.length !== visible.length ||
    visible.some((item, i) => item !== packet[i]) ||
    entries.some((unit, i) => {
      const [number, author] = nativeReferenceItems(unit, pages).slice(i === 0 ? 1 : 0)
      return !raised(number, author) || number.str !== String(i + 1) || !near(x(number), x(marker))
    })
  )
    return false

  // The higher right column belongs to the same bibliography only when its
  // first line closes the left column's final citation before numbering resumes.
  const later = page.items.slice(finish + 1).filter((item) => item.str.trim())
  const turn = later.findIndex((item) => x(item) > page.width / 2)
  const leftEnd = later[turn - 1]
  const rightStart = later[turn]
  if (
    turn < 1 ||
    ![leftEnd, rightStart].every(nativeHorizontalSourceItem) ||
    closed(leftEnd.str) ||
    y(leftEnd) > page.height * 0.15 ||
    y(rightStart) < page.height * 0.85 ||
    !near(leftEnd.height, em) ||
    !near(rightStart.height, em)
  )
    return false

  const left = later.slice(0, turn)
  const right = later.slice(turn)
  const lastOrdinal = left.findLast(
    (item, i) => near(x(item), x(marker)) && raised(item, left[i + 1])
  )
  const firstOrdinalAt = right.findIndex(
    (item, i) => near(x(item), x(rightStart)) && raised(item, right[i + 1])
  )
  const firstOrdinal = right[firstOrdinalAt]
  const nextOrdinal = right
    .slice(firstOrdinalAt + 1)
    .find((item, i) => near(x(item), x(rightStart)) && raised(item, right[firstOrdinalAt + i + 2]))
  return (
    !!lastOrdinal &&
    !!firstOrdinal &&
    !!nextOrdinal &&
    firstOrdinalAt > 0 &&
    closed(right[firstOrdinalAt - 1].str) &&
    Number(lastOrdinal.str) + 1 === Number(firstOrdinal.str) &&
    Number(firstOrdinal.str) + 1 === Number(nextOrdinal.str)
  )
}

// A supplement contents page has a separate title and a complete native
// destination lane. Keep each label/title row independent of adjacent entries.
export function nativeSupplementContentsRows(page: PdfLayoutPage): Set<number> {
  const visible = page.items.filter((item) => item.str.trim()),
    first = visible[0],
    result = new Set<number>()
  if (
    page.rotation ||
    !/^Supplementary (?:Materials?|Information)$/iu.test(first?.str ?? '') ||
    first.transform[5] < page.height * 0.8
  )
    return result
  const contents = visible.findIndex((item) => /^(?:Table of )?Contents$/iu.test(item.str))
  if (contents < 1 || contents > 8) return result
  const banner = visible[contents],
    entry = visible[contents + 1]
  if (
    !entry ||
    banner.str.toLowerCase() !== entry.str.toLowerCase() ||
    Math.abs(banner.transform[4] + banner.width / 2 - page.width / 2) > banner.height * 0.1 ||
    banner.transform[5] - entry.transform[5] < banner.height ||
    banner.transform[5] - entry.transform[5] > banner.height * 3 ||
    entry.transform[4] > page.width * 0.2
  )
    return result
  const visibleRows = visible
    .slice(contents + 1)
    .filter(
      (item) =>
        !(
          item.transform[5] < page.height * 0.1 &&
          /^\d{1,3}$/u.test(item.str) &&
          Math.abs(item.transform[4] + item.width / 2 - page.width / 2) < item.height
        ) &&
        !(
          item.transform[0] === 0 &&
          item.transform[3] === 0 &&
          item.transform[1] > 0 &&
          item.transform[2] < 0 &&
          item.transform[4] < entry.transform[4] - entry.height
        )
    )
  if (!visibleRows.every(nativeHorizontalSourceItem)) return result
  const rows = nativeOrderedRows(visibleRows)
  if (!rows || rows.length < 7 || rows[0].length !== 2) return result
  const [contentsEntry, firstNumber] = rows[0],
    font = contentsEntry.height,
    pitch = contentsEntry.transform[5] - rows[1][0].transform[5],
    right = firstNumber.transform[4] + firstNumber.width
  if (pitch < font || pitch > font * 1.5 || right < page.width * 0.8 || right > page.width)
    return result
  let root = '@',
    child = 0,
    destination = 0
  const matched: PdfLayoutTextItem[] = []
  for (const [at, row] of rows.entries()) {
    const [label, title, number] = row,
      pageNumber = Number(row.at(-1)!.str)
    if (
      row.some(
        (item) =>
          item.fontName !== contentsEntry.fontName || Math.abs(item.height - font) > font * 0.01
      ) ||
      !/^[1-9]\d{0,2}$/u.test(row.at(-1)!.str) ||
      Math.abs(right - row.at(-1)!.transform[4] - row.at(-1)!.width) > font * 0.08 ||
      (at === 0 ? pageNumber !== 1 : pageNumber < destination || pageNumber > destination + 1) ||
      (at > 0 &&
        Math.abs(rows[at - 1][0].transform[5] - label.transform[5] - pitch) > font * 0.08) ||
      Math.abs(label.transform[4] - contentsEntry.transform[4]) > font * 0.05
    )
      return result
    destination = pageNumber
    if (!at) continue
    const marker = /^([A-Z])(?:\.([1-9]\d?))?$/u.exec(label.str)
    if (
      row.length !== 3 ||
      !number ||
      !marker ||
      !/^\p{Lu}[\p{L}\p{M}\d ’'()–-]{4,110}$/u.test(title.str) ||
      title.transform[4] - label.transform[4] < font * 2 ||
      right - title.transform[4] - title.width < font * 8
    )
      return result
    if (marker[2]) {
      if (marker[1] !== root || Number(marker[2]) !== ++child) return result
    } else {
      if (marker[1].charCodeAt(0) !== root.charCodeAt(0) + 1) return result
      root = marker[1]
      child = 0
    }
    matched.push(label)
  }
  if (root < 'C' || !rows.some(([label]) => label.str.includes('.'))) return result
  return new Set(matched.map((item) => page.items.indexOf(item)))
}

// A post-bibliography Contents page must point back to complete native section
// headings. Typography and dotted rows alone cannot close a bibliography.
export function nativeReferenceContentsBoundary(
  unit: LayoutUnit,
  reference: LayoutUnit | undefined,
  pages: PdfLayoutPage[]
): boolean {
  if (
    !reference ||
    unit.source !== 'Contents' ||
    unit.kind !== 'heading-candidate' ||
    unit.risks.length ||
    unit.fragments.length !== 1
  )
    return false
  const native = (u: LayoutUnit): PdfLayoutTextItem[] => nativeReferenceItems(u, pages)
  const title = native(unit),
    ref = native(reference),
    fragment = unit.fragments[0],
    page = pages[fragment.page - 1],
    h = title[0]?.height
  if (
    title.length !== 1 ||
    !nativeReferenceText(title) ||
    !ref.length ||
    title[0].fontName !== ref[0].fontName ||
    Math.abs(h - reference.fragments[0].rect.font) > h * 0.02 ||
    fragment.page <= reference.fragments[0].page ||
    fragment.rect.y > page.height * 0.16 ||
    Math.abs(title[0].transform[4] - ref[0].transform[4]) > h * 0.05
  )
    return false
  const text = page.items
    .filter((i) => i.str.trim())
    .filter(
      (i) =>
        !(
          /^\d+$/u.test(i.str) &&
          i.transform[5] < page.height * 0.08 &&
          Math.abs(i.transform[4] + i.width / 2 - page.width / 2) < h
        )
    )
  const rows = nativeReferenceRows(text)
  const contentsDomain = nativeProseProofDomain(text)
  if (
    !rows ||
    rows[0].length !== 1 ||
    rows[0][0] !== title[0] ||
    rows.length < 6 ||
    !contentsDomain ||
    contentsDomain.x < 0 ||
    contentsDomain.y < 0 ||
    contentsDomain.right > page.width ||
    contentsDomain.bottom > page.height
  )
    return false
  const entries: { label: string; title: string; page: number; items: PdfLayoutTextItem[] }[] = [],
    size = rows[1][0].height,
    left = title[0].transform[4]
  const columns = new Map<number, number>([[0, left]])
  for (let n = 1; n < rows.length; n++) {
    const row = rows[n],
      last = row.at(-1)!,
      label = row[0].str
    if (row.some((i) => Math.abs(i.height - size) > size * 0.02) || size >= h / 1.15) return false
    const destination =
      /^[1-9]\d*$/u.test(last.str) && last.transform[4] > page.width * 0.75
        ? Number(last.str)
        : undefined
    const head = /^(?:[A-Z](?:\.\d+)*|[1-9]\d*(?:\.\d+)*)$/u.test(label)
    if (head) {
      const depth = label.split('.').length - 1
      const x = row[0].transform[4],
        column = columns.get(depth),
        parent = columns.get(depth - 1)
      if (
        row.length < 2 ||
        depth > 3 ||
        x > page.width * 0.35 ||
        (column !== undefined
          ? Math.abs(x - column) > size * 0.05
          : parent === undefined || x < parent + size * 0.5)
      )
        return false
      columns.set(depth, x)
      entries.push({
        label,
        title: row
          .slice(1, destination === undefined ? undefined : -1)
          .map((i) => i.str)
          .join(' ')
          .replace(/(?:\s*\.\s*){2,}/gu, ' ')
          .trim(),
        page: destination ?? 0,
        items: row
      })
    } else {
      const prior = entries.at(-1)
      if (
        !prior ||
        prior.page ||
        !prior.title.endsWith('-') ||
        row[0].transform[4] <= left + size * 0.5 ||
        !destination
      )
        return false
      prior.title =
        prior.title.slice(0, -1) +
        row
          .slice(0, -1)
          .map((i) => i.str)
          .join(' ')
      prior.page = destination
      prior.items.push(...row)
    }
  }
  if (
    new Set(entries.map((e) => e.label)).size !== entries.length ||
    entries.some((e) => !e.page || e.page > pages.length || !e.title || /[.!?]$/u.test(e.title))
  )
    return false
  let anchors = 0
  for (const e of entries.filter(
    (e) => /^[1-9]\d*$/u.test(e.label) && e.page < reference.fragments[0].page
  )) {
    const target = pages[e.page - 1]
    if (!target) continue
    const tt = target.items.filter((i) => i.str.trim()),
      matches = tt.flatMap((item, n) => {
        const pair = tt.slice(n, n + 2),
          r = nativeReferenceRows(pair)
        if (
          !r ||
          r.length !== 1 ||
          r[0][0].str !== e.label ||
          r[0]
            .slice(1)
            .map((i) => i.str)
            .join(' ') !== e.title ||
          r[0].some((i) => i.fontName !== title[0].fontName || Math.abs(i.height - h) > h * 0.02) ||
          Math.abs(item.transform[4] - left) > h * 0.05
        )
          return []
        const domain = nativeProseProofDomain(pair)!
        if (
          domain.x < 0 ||
          domain.y < 0 ||
          domain.right > target.width ||
          domain.bottom > target.height
        )
          return []
        return target.items.some(
          (i) => i.str.trim() && !pair.includes(i) && nativeTextOverlapsProof(i, domain)
        )
          ? []
          : [pair]
      })
    if (matches.length !== 1) continue
    anchors++
  }
  return anchors >= 3
}

// A short hanging row may sit left of a centered heading despite belonging to
// an entry between two native author-date leads in the same bibliography.
export function nativeHangingAuthorDateTail(
  tail: LayoutUnit,
  entry: LayoutUnit | undefined,
  next: LayoutUnit | undefined,
  heading: LayoutUnit,
  pages: PdfLayoutPage[]
): boolean {
  const authorDate = /^\p{Lu}[\p{L}\p{M} ’'-]+, (?:\p{Lu}\. ?)+.*? \((?:19|20)\d{2}[a-z]?\)\. /u
  if (
    tail.sourceOnly ||
    tail.preserve ||
    tail.figure ||
    tail.risks.length ||
    entry?.preserve !== 'reference' ||
    !next ||
    !authorDate.test(entry.source) ||
    !authorDate.test(next.source) ||
    terminal(entry.source) ||
    !/^(?:\p{Lu}[\p{L}\p{M}’'-]+|[\p{L}][\p{L}\p{M} ’'-]+, \d+(?:\(\d+\))?, \d+(?:[-–]\d+)?)\.$/u.test(
      tail.source
    ) ||
    !/^References$/iu.test(heading.source)
  )
    return false
  const page = pages[heading.fragments[0].page - 1]
  if (
    !page ||
    page.rotation ||
    [heading, entry, tail, next].some(
      (unit) => unit.fragments.length !== 1 || unit.fragments[0].page !== page.page
    )
  )
    return false
  const [title] = nativeReferenceItems(heading, pages),
    lead = nativeReferenceItems(entry, pages),
    continuation = nativeReferenceItems(tail, pages),
    [following] = nativeReferenceItems(next, pages),
    [first] = lead,
    [start] = continuation
  if (!title || !first || !start || !following) return false

  const em = first.height,
    rise = first.transform[5] - start.transform[5],
    gap = start.transform[5] - following.transform[5],
    indent = start.transform[4] - first.transform[4],
    startIndex = page.items.indexOf(lead.at(-1)!),
    endIndex = page.items.indexOf(following),
    between = page.items.slice(startIndex + 1, endIndex).filter((item) => item.str.trim())
  return (
    nativeReferenceRows([...lead, ...continuation])?.length === 2 &&
    Math.abs(title.transform[4] + title.width / 2 - page.width / 2) < em * 0.05 &&
    title.transform[5] > first.transform[5] &&
    first.fontName === following.fontName &&
    Math.abs(first.transform[4] - following.transform[4]) < em * 0.05 &&
    [...lead, ...continuation, following].every((item) => Math.abs(item.height - em) < em * 0.05) &&
    indent > em &&
    indent <= em * 4 &&
    rise > em &&
    rise < em * 1.6 &&
    gap > rise &&
    gap <= em * 3 &&
    between.length === continuation.length &&
    between.every((item, index) => item === continuation[index])
  )
}

// A compact terminal bibliography may share its heading's paragraph owner and
// be split in the middle of a hanging citation. Keep the native rows together.
export function retainNativeTerminalCitationRows(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const page = pages.at(-1)
  if (!page || page.rotation) return
  const native = page.items.filter((item) => item.str.trim())
  const headingIndex = native.findLastIndex((item) => item.str === 'References')
  if (headingIndex < 1) return
  const bibliography = native.slice(headingIndex)
  const [heading, first] = bibliography
  if (!first || !bibliography.every(nativeHorizontalSourceItem)) return

  const em = first.height
  const x = first.transform[4]
  if (
    heading.height <= em ||
    heading.height > em * 1.25 ||
    Math.abs(heading.transform[4] - x) > em * 0.05 ||
    heading.transform[5] - first.transform[5] < em * 1.4 ||
    heading.transform[5] - first.transform[5] > em * 1.8 ||
    native[headingIndex - 1].transform[5] - heading.transform[5] < em * 2.5
  )
    return

  const rows = [...Map.groupBy(bibliography.slice(1), (item) => item.transform[5]).values()]
  const closed = /(?:,\s*[A-Z]?\d+|:\d{4}\.\d{4,5})$/u
  const authorDate = /^\p{Lu}[\p{L}\p{M} .´˝'’–-]+, \p{Lu}[\p{L}]*\..*\b(?:19|20)\d{2}[a-z]?,/u
  let open = false
  let entries = 0
  for (const [index, row] of rows.entries()) {
    const [lead] = row
    const offset = lead.transform[4] - x
    const pitch = index ? rows[index - 1][0].transform[5] - lead.transform[5] : em
    const text = row.map((item) => item.str.trim()).join(' ')
    if (
      pitch < em ||
      pitch > em * 1.4 ||
      row.some((item) => Math.abs(item.height - em) > em * 0.01)
    )
      return
    if (Math.abs(offset) < em * 0.05) {
      if (open || !authorDate.test(text)) return
      open = !closed.test(text)
      entries++
    } else {
      if (!open || offset < em * 1.5 || offset > em * 3 || !closed.test(text)) return
      open = false
    }
  }
  if (open || entries < 6 || rows.length <= entries) return

  const firstOwner = units.findIndex(
    (unit) =>
      !unit.sourceOnly &&
      /^References /u.test(unit.source) &&
      nativeReferenceItems(unit, pages)[0] === heading
  )
  if (firstOwner < 0) return
  const owners = units.slice(firstOwner, firstOwner + 2)
  if (
    owners.length !== 2 ||
    owners.some(
      (unit) =>
        unit.sourceOnly ||
        unit.preserve ||
        unit.figure ||
        unit.referenceBoundary ||
        unit.fragments.length !== 1 ||
        unit.fragments[0].page !== page.page
    )
  )
    return
  const owned = owners
    .flatMap((unit) => nativeReferenceItems(unit, pages))
    .filter((item) => item.str.trim())
  if (
    owned.length !== bibliography.length ||
    owned.some((item, index) => item !== bibliography[index])
  )
    return
  for (const owner of owners) Object.assign(owner, { sourceOnly: true, preserve: 'reference' })
}
