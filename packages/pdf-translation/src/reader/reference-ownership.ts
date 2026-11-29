import {
  nativeOrderedRows,
  nativeProseProofDomain,
  nativeProseRowOverlap,
  nativeReferenceText,
  nativeReferenceRows,
  nativeTextOverlapsProof,
  nativeContentsUpright,
  nativeHorizontalSourceItem,
  nativeReferenceItems
} from './layout-evidence.js'
import { terminal, wordCount } from './layout-text.js'
import { nativeOrdinalReferencePackets } from './ordinal-reference-packets.js'
import { nativeBoundedReferencePackets } from './bounded-reference-packets.js'
import {
  nativeClosedUnheadedReferencePackets,
  nativeSuperscriptReferencePackets,
  nativeOwnedUnheadedReferenceRoles,
  hasNativeOwnedReferenceRole
} from './unheaded-reference-packets.js'
import { nativeWrappedSectionProse } from './wrapped-section-prose.js'
import { nativeDividedReferenceSuffix } from './divided-reference-suffix.js'
import { nativeSupplementCaptionOwners } from './compound-reference-boundary.js'
import {
  nativeReferenceRoleFontsCurrent,
  nativeReferenceRolePageFonts,
  nativeReferenceRoleRowClosed
} from './native-reference-evidence.js'
import type { PdfLayoutPage, PdfLayoutTextItem, PdfTranslationLayout } from './layout.js'
type LayoutUnit = PdfTranslationLayout['units'][number]

function isSinglePageUnit(unit: LayoutUnit, page: number): boolean {
  return unit.fragments.length === 1 && unit.fragments[0].page === page
}

function isPreservedReference(unit: LayoutUnit): boolean {
  return unit.sourceOnly === true && unit.preserve === 'reference'
}

function isUnclaimed(unit: LayoutUnit): boolean {
  return !unit.sourceOnly && !unit.preserve
}

// A singular title needs complete native publication records and a closed
// source range before it can enter the existing bibliography scope.
// A singular title can introduce a complete terminal bracketed bibliography.
// Return only its existing whole owners; do not change legacy reference state.
function nativeBracketedSingularReferenceOwners(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): Set<string> {
  const empty = new Set<string>(),
    headings = units.filter((u) => u.source === 'Reference')
  if (
    headings.length !== 1 ||
    pageCount !== pages.length ||
    !pages.every((p, n) => p.page === n + 1)
  )
    return empty
  const heading = headings[0]
  if (heading.sourceOnly || heading.risks.length || heading.items.length !== 1) return empty
  const [start, at] = heading.items[0].split(':').map(Number),
    scope = pages.filter((p) => p.page >= start)
  if (!scope.length || scope.length > 8) return empty
  const owners = new Map<string, LayoutUnit[]>()
  for (const u of units) for (const key of u.items) owners.set(key, [...(owners.get(key) ?? []), u])
  const payload = scope.flatMap((p) =>
    p.items.flatMap((item, index) =>
      item.str.trim() && (p.page > start || index >= at)
        ? [{ page: p, item, index, key: p.page + ':' + index }]
        : []
    )
  )
  if (!payload.length || payload.length > 4096 || payload[0].item.str !== 'Reference') return empty
  const keys = new Set(payload.map((e) => e.key)),
    packetOwners = new Set<LayoutUnit>()
  for (const p of scope) if (!p.nativeSectionFontEvidence?.complete) return empty
  for (const e of payload) {
    const font = e.page.nativeSectionFontEvidence
    if (!font?.complete) return empty
    const witness = font.fonts[e.item.fontName ?? ''],
      os = owners.get(e.key)
    if (
      !witness?.nativeMetrics ||
      witness.vertical !== false ||
      witness.ascent !== e.item.fontAscent ||
      witness.descent !== e.item.fontDescent ||
      !nativeContentsUpright(e.item) ||
      !os ||
      os.length !== 1
    )
      return empty
    packetOwners.add(os[0])
  }
  for (const u of packetOwners) {
    if (
      !u.items.length ||
      u.items.length !== u.originalStrings.length ||
      new Set(u.items).size !== u.items.length ||
      // Retention does not repair a line hyphen; preserve its existing warning.
      u.risks.some(
        (risk) => risk !== 'possible-continuation' && risk !== 'ambiguous-line-hyphen'
      ) ||
      u.items.some((key, n) => {
        const [p, i] = key.split(':').map(Number)
        return !keys.has(key) || pages[p - 1]?.items[i]?.str !== u.originalStrings[n]
      })
    )
      return empty
  }
  for (const p of scope) {
    const entries = payload.filter((e) => e.page === p),
      domain = nativeProseProofDomain(entries.map((e) => e.item))
    if (
      !domain ||
      domain.x < 0 ||
      domain.y < 0 ||
      domain.right > p.width ||
      domain.bottom > p.height ||
      p.items.some(
        (item, i) => !keys.has(p.page + ':' + i) && nativeTextOverlapsProof(item, domain)
      )
    )
      return empty
  }
  const markers = payload.filter((e) => /^\[[1-9]\d{0,2}\]$/u.test(e.item.str)),
    first = markers[0]?.item,
    title = payload[0].item
  if (!first || markers.length < 3 || markers.length > 100 || payload[1] !== markers[0])
    return empty
  const height = first.height,
    near = (a: number, b: number): boolean => Math.abs(a - b) < height * 0.02,
    left = first.transform[4],
    regular = first.fontName
  if (
    title.fontName === regular ||
    !near(title.height, height) ||
    !near(title.transform[4], left) ||
    title.transform[5] - first.transform[5] <= height ||
    title.transform[5] - first.transform[5] >= height * 4
  )
    return empty
  let authorLeft: number | undefined
  for (const [n, marker] of markers.entries()) {
    const entries = payload.slice(
        payload.indexOf(marker),
        markers[n + 1] ? payload.indexOf(markers[n + 1]) : payload.length
      ),
      body = entries.slice(1),
      author = body[0]?.item,
      tail = body.at(-1)?.item
    if (
      marker.item.str !== `[${n + 1}]` ||
      !near(marker.item.transform[4], left) ||
      !author ||
      !tail ||
      !/^\p{Lu}/u.test(author.str) ||
      author.transform[4] - left <= height * 1.8 ||
      author.transform[4] - left >= height * 3 ||
      entries.some((e) => e.item.fontName !== regular || !near(e.item.height, height))
    )
      return empty
    authorLeft ??= author.transform[4]
    if (!near(author.transform[4], authorLeft)) return empty
    const text = body.map((e) => e.item.str).join(' ')
    if ((text.match(/"/gu)?.length ?? 0) < 2 || wordCount(text) < 8) return empty
    if (!/\((?:18|19|20)\d{2}\)\.$/u.test(tail.str.trim())) {
      const year = body.slice(-3)
      if (
        year.length !== 3 ||
        year[0].item.str !== '(' ||
        !/^(?:18|19|20)\d{2}$/u.test(year[1].item.str) ||
        year[2].item.str !== ').' ||
        year.some(
          (e) => e.page !== year[0].page || !near(e.item.transform[5], year[0].item.transform[5])
        ) ||
        year.some(
          (e, i) =>
            i > 0 &&
            !near(year[i - 1].item.transform[4] + year[i - 1].item.width, e.item.transform[4])
        )
      )
        return empty
    }
    const rows: { page: PdfLayoutPage; baseline: number; entries: typeof entries }[] = []
    for (const e of entries) {
      let row = rows.at(-1)
      if (!row || row.page !== e.page || !near(row.baseline, e.item.transform[5])) {
        row = { page: e.page, baseline: e.item.transform[5], entries: [] }
        rows.push(row)
      }
      row.entries.push(e)
    }
    if (rows[0].entries.length < 2) return empty
    for (const [i, row] of rows.entries()) {
      if (i && !near(row.entries[0].item.transform[4], authorLeft)) return empty
      const previous = rows[i - 1]
      if (previous) {
        if (previous.page === row.page) {
          if (
            previous.baseline - row.baseline <= height ||
            previous.baseline - row.baseline >= height * 2
          )
            return empty
        } else if (
          row.page.page !== previous.page.page + 1 ||
          previous.baseline >= previous.page.height * 0.15 ||
          row.baseline <= row.page.height * 0.8
        )
          return empty
      }
      for (let k = 1; k < row.entries.length; k++) {
        const a = row.entries[k - 1].item,
          b = row.entries[k].item,
          gap = b.transform[4] - a.transform[4] - a.width
        if ((i || k > 1) && (gap < -height * 0.1 || gap > height)) return empty
      }
    }
  }
  return new Set([...packetOwners].map((u) => u.items.join('|')))
}

export type LayoutSource = { pages: PdfLayoutPage[]; pageCount?: number }

export class ReferenceOwnership {
  private readonly claimedUnder = new Map<LayoutUnit, LayoutUnit>()

  get overrides(): ReadonlyMap<LayoutUnit, LayoutUnit> {
    return this.claimedUnder
  }

  private readonly boundedReferencePackets: ReturnType<typeof nativeBoundedReferencePackets>
  private readonly ordinalReferencePackets: ReturnType<typeof nativeOrdinalReferencePackets>
  private readonly bracketedSingularReferenceOwners: ReturnType<
    typeof nativeBracketedSingularReferenceOwners
  >
  private readonly unheadedReferencePackets: ReturnType<typeof nativeClosedUnheadedReferencePackets>
  private readonly superscriptReferencePackets: ReturnType<typeof nativeSuperscriptReferencePackets>
  private readonly wrappedSectionProse: ReturnType<typeof nativeWrappedSectionProse>
  private readonly supplementCaptionOwners: ReturnType<typeof nativeSupplementCaptionOwners>

  constructor(
    private readonly units: LayoutUnit[],
    private readonly raw: LayoutSource
  ) {
    this.boundedReferencePackets = nativeBoundedReferencePackets(units, raw.pages)
    this.ordinalReferencePackets = nativeOrdinalReferencePackets(units, raw.pages, raw.pageCount)
    this.bracketedSingularReferenceOwners = nativeBracketedSingularReferenceOwners(
      units,
      raw.pages,
      raw.pageCount
    )
    this.unheadedReferencePackets = nativeClosedUnheadedReferencePackets(units, raw.pages)
    this.superscriptReferencePackets = nativeSuperscriptReferencePackets(
      units,
      raw.pages,
      raw.pageCount
    )
    this.wrappedSectionProse = nativeWrappedSectionProse(units, raw.pages)
    this.supplementCaptionOwners = nativeSupplementCaptionOwners(units, raw.pages)
  }

  claim(unit: LayoutUnit, heading?: LayoutUnit): void {
    if (heading && !unit.sourceOnly) this.claimedUnder.set(unit, heading)
    this.keepSource(unit)
    unit.preserve = 'reference'
  }

  private keepSource(unit: LayoutUnit): void {
    unit.sourceOnly = true
  }

  release(unit: Pick<LayoutUnit, 'sourceOnly' | 'preserve'>): void {
    delete unit.sourceOnly
    if (unit.preserve === 'reference') delete unit.preserve
  }

  private claimAll(candidates: Iterable<LayoutUnit>): void {
    for (const unit of candidates) this.claim(unit)
  }

  private claimAvailable(candidates: Iterable<LayoutUnit>): void {
    for (const unit of candidates) if (isUnclaimed(unit)) this.claim(unit)
  }

  resolve(): void {
    const { units, raw } = this
    for (const reference of units)
      if (!reference.sourceOnly && this.boundedReferencePackets.has(reference.items.join('|')))
        this.claim(reference)
    for (const reference of units)
      if (isUnclaimed(reference) && this.ordinalReferencePackets.has(reference.items.join('|')))
        this.claim(reference)
    for (const reference of units)
      if (this.bracketedSingularReferenceOwners.has(reference.items.join('|')))
        this.claim(reference)
    this.claimAll(centeredBibliographyLeads(units, raw.pages))
    this.claimAll(leadingReferencesAtColumnTurn(units, raw.pages))
    this.claimAll(nativeOverprintedReferenceSpan(units, raw.pages, raw.pageCount))
    this.claimAll(nativeHeadedReferenceSpan(units, raw.pages, raw.pageCount))
    const compactReferenceKeys = new Set([
      ...units.flatMap((unit) =>
        nativeCompactAuthorDateContinuation(unit, raw.pages, raw.pageCount)
      ),
      ...nativeTerminalJournalReferenceKeys(units, raw.pages, raw.pageCount),
      ...nativeTerminalAuthorDateBeforeColophon(units, raw.pages, raw.pageCount)
    ])
    for (const reference of units)
      if (
        isUnclaimed(reference) &&
        !reference.referenceBoundary &&
        reference.items.length &&
        reference.items.every((key) => compactReferenceKeys.has(key))
      )
        this.claim(reference)
    for (const unit of units)
      if (
        (this.wrappedSectionProse.has(unit.items.join('|')) ||
          this.supplementCaptionOwners.has(unit.items.join('|'))) &&
        unit.preserve === 'reference'
      ) {
        this.release(unit)
      }
    for (const reference of nativeUnheadedReferenceSuffix(
      units,
      raw.pages,
      raw.pageCount,
      this.unheadedReferencePackets
    ))
      this.keepSource(reference)
    this.claimAvailable(nativeFullWidthReferenceSuffix(units, raw.pages, raw.pageCount))
    this.claimAvailable(nativeRaisedReferenceSuffixBeforeCredit(units, raw.pages, raw.pageCount))
    this.claimAvailable(nativeRunInAvailabilityReferences(units, raw.pages, raw.pageCount))
    this.claimAvailable(nativeAvailabilityReferenceSuffix(units, raw.pages, raw.pageCount))
    this.claimAll(nativeTerminalDecimalReferenceContinuation(units, raw.pages, raw.pageCount))
    this.claimAll(nativeFlushDecimalReferenceContinuation(units, raw.pages, raw.pageCount))
    this.claimAll(nativeNumberedReferencePageCountWraps(units, raw.pages))
    this.claimAll(nativeMathReviewReferenceLocators(units, raw.pages))
    this.claimAll(nativeAncillaryReferenceLocators(units, raw.pages))
    this.claimAll(nativeDatedKeyReferenceTails(units, raw.pages, raw.pageCount))
    this.claimAll(nativeWrappedJournalContinuations(units, raw.pages, raw.pageCount))
    this.claimAll(nativeCompactDecimalReferenceColumns(units, raw.pages))
    this.claimAll(nativeCompactBracketedReferenceContinuation(units, raw.pages, raw.pageCount))
    for (const reference of nativeDividedReferenceSuffix(
      units,
      raw.pages,
      nativeContentsUpright,
      raw.pageCount
    ))
      this.keepSource(reference)
    const nativeOwnedReferences = nativeOwnedUnheadedReferenceRoles(units, raw.pages)
    for (const reference of units)
      if (
        isUnclaimed(reference) &&
        (this.unheadedReferencePackets.has(reference.items.join('|')) ||
          this.superscriptReferencePackets.has(reference.items.join('|')) ||
          hasNativeOwnedReferenceRole(nativeOwnedReferences, reference))
      )
        this.claim(reference)
  }
}

// A headingless bibliography needs a complete initial-author/publication suffix,
// native hanging columns and a closed prose/document boundary. Preserve its
// literal order and mathematical owners; this does not reconstruct citations.
// Run-in acknowledgments can end above a full-width bibliography that occupies
// the remainder of the document, with no separate heading.
function nativeFullWidthReferenceSuffix(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): LayoutUnit[] {
  const [first, last] = pages.slice(-2)
  if (
    !first ||
    !last ||
    pages.length !== pageCount ||
    first.page !== last.page - 1 ||
    last.page !== pageCount ||
    first.width !== last.width ||
    first.height !== last.height ||
    first.rotation ||
    last.rotation
  )
    return []
  const visible = (
    page: PdfLayoutPage
  ): { item: PdfLayoutTextItem; index: number; key: string; page: PdfLayoutPage }[] =>
    page.items.flatMap((item, index) =>
      item.str.trim() ? [{ item, index, key: `${page.page}:${index}`, page }] : []
    )
  const left = visible(first),
    right = visible(last),
    [folioA, label, prose] = left,
    [folioB] = right,
    start = left.findIndex(({ item }) => /^\[1\] \p{Lu}\./u.test(item.str)),
    em = left[start]?.item.height,
    near = (a: number, b: number, tolerance = 0.06): boolean => Math.abs(a - b) < em * tolerance
  if (
    !em ||
    start < 6 ||
    ![folioA?.item, folioB?.item, label?.item, prose?.item].every(nativeHorizontalSourceItem) ||
    !/^Acknowledg(?:e)?ments\.$/iu.test(label.item.str) ||
    label.item.fontName === prose.item.fontName ||
    !near(label.item.height, prose.item.height) ||
    !near(label.item.transform[5], prose.item.transform[5]) ||
    ![folioA, folioB].every(
      ({ item, page }) =>
        item.str === String(page.page) &&
        item.transform[4] > page.width * 0.9 &&
        item.transform[5] > page.height * 0.94 &&
        item.height > em
    ) ||
    folioA.item.fontName !== folioB.item.fontName ||
    !near(folioA.item.transform[4], folioB.item.transform[4]) ||
    !near(folioA.item.transform[5], folioB.item.transform[5])
  )
    return []
  const acknowledgment = units.filter((unit) => unit.items.includes(label.key))
  if (
    acknowledgment.length !== 1 ||
    acknowledgment[0].sourceOnly ||
    !terminal(acknowledgment[0].source) ||
    wordCount(acknowledgment[0].source) < 32 ||
    acknowledgment[0].items.length !== start - 1 ||
    left
      .slice(1, start)
      .some(
        (entry, n) =>
          entry.key !== acknowledgment[0].items[n] ||
          (n > 0 && entry.item.fontName !== prose.item.fontName)
      ) ||
    left[start - 1].item.transform[5] - left[start].item.transform[5] < em * 4 ||
    left[start - 1].item.transform[5] - left[start].item.transform[5] > em * 8
  )
    return []
  const packet = [...left.slice(start), ...right.slice(1)],
    markers = packet.flatMap((entry, n) => {
      const mark = /^\[([1-9]\d?)\] /u.exec(entry.item.str)
      return mark ? [{ ...entry, n, ordinal: Number(mark[1]) }] : []
    }),
    recordFace = left[start].item.fontName,
    lead = markers.find((marker) => marker.ordinal === 10)?.item.transform[4],
    hanger =
      lead === undefined
        ? undefined
        : packet.find(
            ({ item }) =>
              item.transform[4] > lead + em * 1.6 &&
              item.transform[4] < lead + em * 2.3 &&
              item.height === em
          )?.item.transform[4]
  if (
    markers.length < 12 ||
    lead === undefined ||
    hanger === undefined ||
    markers[0].n !== 0 ||
    left[start].item.transform[4] - lead < em * 0.45 ||
    left[start].item.transform[4] - lead > em * 0.6 ||
    !markers.some((marker) => marker.item === right[1]?.item) ||
    markers.filter((marker) => marker.page === first).length < 5 ||
    markers.filter((marker) => marker.page === last).length < 5 ||
    markers.some(
      (marker, n) =>
        marker.ordinal !== n + 1 ||
        marker.item.fontName !== recordFace ||
        !near(marker.item.height, em) ||
        !near(marker.item.transform[4], marker.ordinal < 10 ? left[start].item.transform[4] : lead)
    )
  )
    return []
  let lastRow: PdfLayoutTextItem | undefined, lastPage: PdfLayoutPage | undefined
  for (const [n, marker] of markers.entries()) {
    const record = packet.slice(marker.n, markers[n + 1]?.n),
      words = record
        .map(({ item }) => item.str)
        .join(' ')
        .replace(/(?<=\p{L})[´¨ˇ] (?=\p{Ll})/gu, ''),
      preprint =
        /\barXiv:(\d{4}\.\d{4,5})(?:v\d+)?(?: 10\.\d{4,9}\/arXiv\.\1)? \((?:19|20)\d{2}\)(?:\.|, arXiv:\1 \[[a-z. -]+\]\.)$/u.test(
          words
        ),
      book =
        record.length === 3 &&
        record[1].item.fontName !== recordFace &&
        /^\(\p{Lu}[^,]+, \p{Lu}[^,]+, (?:19|20)\d{2}\)\.$/u.test(record[2].item.str)
    if (
      record.some(
        ({ page, item }) =>
          page !== marker.page ||
          !nativeHorizontalSourceItem(item) ||
          item.transform[4] < lead - em * 0.06 ||
          item.transform[4] + item.width > page.width
      ) ||
      !/^\[[1-9]\d?\] (?:\p{Lu}\.(?:-\p{Lu}\.)? *){1,4}\p{Lu}[\p{L}’'-]+(?:,| )/u.test(words) ||
      wordCount(words) < 7 ||
      (!preprint &&
        !book &&
        (!/\b(?:19|20)\d{2}\)\.$/u.test(words) ||
          !record.some(
            ({ item }) =>
              item.fontName !== recordFace && item.height === em && /^\d{1,3}$/u.test(item.str)
          )))
    )
      return []
    const full = record.map(({ item }) => item).filter((item) => near(item.height, em, 0.02)),
      rows: PdfLayoutTextItem[][] = []
    for (const item of full) {
      const row = rows.at(-1)
      if (row && near(row[0].transform[5], item.transform[5], 0.01)) row.push(item)
      else rows.push([item])
    }
    if (rows.length < 1 || rows.length > 4) return []
    for (const [j, row] of rows.entries()) {
      const item = row[0],
        y = item.transform[5]
      if (
        (j > 0 && !near(item.transform[4], hanger)) ||
        (lastRow &&
          (lastPage === marker.page
            ? lastRow.transform[5] - y < em * 1.1 || lastRow.transform[5] - y > em * 1.25
            : lastRow.transform[5] > first.height * 0.18 || y < last.height * 0.89))
      )
        return []
      lastRow = item
      lastPage = marker.page
    }
    if (
      record.some(
        ({ item }) =>
          !full.includes(item) &&
          (!/^(?:\d{1,2}|[a-z])$/u.test(item.str) ||
            item.height < em * 0.62 ||
            item.height > em * 0.75 ||
            !rows.some(
              (row) =>
                Math.abs(row[0].transform[5] - item.transform[5]) < em * 0.44 &&
                item.transform[4] > row[0].transform[4] &&
                item.transform[4] < row.at(-1)!.transform[4] + row.at(-1)!.width
            ))
      )
    )
      return []
  }
  const byKey = new Map(packet.map((entry) => [entry.key, entry.item])),
    owners = units.filter((unit) => unit.items.some((key) => byKey.has(key))),
    owned = owners.flatMap((unit) => unit.items)
  return owned.length === byKey.size &&
    new Set(owned).size === byKey.size &&
    owners.every(
      (unit) =>
        !unit.figure &&
        !unit.referenceBoundary &&
        unit.items.length === unit.originalStrings.length &&
        unit.items.every((key, n) => byKey.get(key)?.str === unit.originalStrings[n])
    )
    ? owners
    : []
}

// A legacy bibliography prints its ordinals on a raised rail without scaling
// their font. A detached translation credit closes the complete record run.
function nativeRaisedReferenceSuffixBeforeCredit(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): LayoutUnit[] {
  const page = pages.at(-1)
  if (!page || page.page !== pageCount || page.rotation) return []
  const runs = page.items.flatMap((item, index) =>
    item.str.trim() ? [{ item, key: `${page.page}:${index}` }] : []
  )
  const credit = runs.at(-1)?.item
  if (
    !credit ||
    !nativeHorizontalSourceItem(credit) ||
    !/^Translated by [\p{L} .'-]+ \((?:18|19|20)\d{2}\), revised by [\p{L} .'-]+ \((?:18|19|20)\d{2}\)\.$/u.test(
      credit.str
    )
  )
    return []

  const em = credit.height
  const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.06
  const author = /^(?:\p{Lu}\.\s*){1,4}\p{Lu}[\p{L}.'’-]+(?:,| )/u
  const itemWithFace = (item: PdfLayoutTextItem): boolean =>
    nativeHorizontalSourceItem(item) && item.fontName === credit.fontName && near(item.height, em)
  const marks = runs.flatMap(({ item }, offset) => {
    const ordinal = /^([1-9]\d?)(?=$|\p{Lu}\.)/u.exec(item.str)
    const head = item.str === ordinal?.[1] ? runs[offset + 1]?.item : item
    if (!ordinal || !head || item.transform[5] > page.height * 0.45) return []
    const raised = head !== item
    const rise = item.transform[5] - head.transform[5]
    const gap = head.transform[4] - item.transform[4] - item.width
    if (
      !itemWithFace(item) ||
      !itemWithFace(head) ||
      (raised && (rise < em * 0.25 || rise > em * 0.4 || Math.abs(gap) > em * 0.12))
    )
      return []
    return [{ item, offset, number: Number(ordinal[1]), raised }]
  })
  const starts = marks.filter(({ number, raised }) => number === 1 && raised)
  if (starts.length !== 1) return []
  const numberings = marks.slice(marks.indexOf(starts[0]))
  const { offset, item: first } = numberings[0]
  const prior = runs[offset - 1]?.item
  const last = runs.at(-2)?.item
  if (
    numberings.length < 6 ||
    numberings.filter(({ raised }) => !raised).length > 1 ||
    numberings.some(
      ({ item, number }, n) => number !== n + 1 || !near(item.transform[4], first.transform[4])
    ) ||
    !prior ||
    !last ||
    !itemWithFace(prior) ||
    !terminal(prior.str) ||
    prior.transform[5] - first.transform[5] < em * 2 ||
    last.transform[5] - credit.transform[5] < em * 2 ||
    credit.transform[4] - first.transform[4] < em * 0.8 ||
    credit.transform[4] - first.transform[4] > em * 1.3
  )
    return []

  let lastBaseline: number | undefined
  let journalRows = 0
  for (const [n, { offset, raised }] of numberings.entries()) {
    const record = runs.slice(offset + Number(raised), numberings[n + 1]?.offset ?? -1)
    const rows = nativeOrderedRows(record.map(({ item }) => item))
    if (!rows || rows.length < 1 || rows.length > 3) return []
    const text = record
      .map(({ item }) => item.str)
      .join(' ')
      .replace(/^\d+/u, '')
      .replace(/^(\p{Lu}) \./u, '$1.')
    if (
      !author.test(text) ||
      !/(?:\((?:18|19|20)\d{2}\)\]?\.|\b(?:pp|Ch)\. \d+(?:[-–]\d+)?\.)$/u.test(text) ||
      !record.every(({ item }) => itemWithFace(item))
    )
      return []
    if (/, \d{1,4} \((?:18|19|20)\d{2}\)/u.test(text)) journalRows++
    for (const [i, [left]] of rows.entries()) {
      const baseline = left.transform[5]
      const pitch = lastBaseline === undefined ? em * 1.2 : lastBaseline - baseline
      if (
        (i && !near(left.transform[4], credit.transform[4])) ||
        pitch < em * 1.05 ||
        pitch > em * 1.65
      )
        return []
      lastBaseline = baseline
    }
  }
  if (journalRows < 3) return []

  const packet = new Map(runs.slice(offset, -1).map(({ key, item }) => [key, item.str]))
  const owners = units.filter((unit) => unit.items.some((key) => packet.has(key)))
  const owned = owners.flatMap((unit) => unit.items)
  return owned.length === packet.size &&
    new Set(owned).size === packet.size &&
    owners.every(
      (unit) =>
        !unit.figure &&
        !unit.referenceBoundary &&
        unit.items.length === unit.originalStrings.length &&
        unit.items.every((key, n) => packet.get(key) === unit.originalStrings[n])
    )
    ? owners
    : []
}

// A compact bibliography can follow a run-in availability statement with no heading.
function nativeRunInAvailabilityReferences(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): LayoutUnit[] {
  const page = pages.at(-1)
  if (!page || page.rotation || page.page !== pageCount || pages.length !== pageCount) return []
  const items = page.items.flatMap((item, index) =>
    item.str.trim() ? [{ item, key: page.page + ':' + index }] : []
  )
  const start = items.findIndex(({ item }) => /^\[1\] \p{Lu}\./u.test(item.str))
  const statement = units.find(
    (unit) =>
      isSinglePageUnit(unit, page.page) &&
      /^Data Availability Statement - [^.]{35,250}\.$/u.test(unit.source) &&
      unit.items.at(-1) === items[start - 1]?.key
  )
  if (start < 6 || !statement || statement.sourceOnly || statement.preserve) return []
  const preceding = nativeReferenceItems(statement, pages),
    packet = items.slice(start),
    [first] = packet,
    em = first.item.height,
    mid = page.width / 2
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const right = (item: PdfLayoutTextItem): number => x(item) + item.width
  const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.05
  const previous = preceding.at(-1)
  if (
    !previous ||
    !preceding.every(
      (item) => nativeHorizontalSourceItem(item) && x(item) > mid && item.height > em * 1.08
    ) ||
    x(first.item) > mid - em * 10 ||
    y(previous) - y(first.item) < em * 5 ||
    y(previous) - y(first.item) > em * 7
  )
    return []
  const markers = packet.flatMap(({ item }, index) => {
    const match = /^\[(\d{1,3})\] \p{Lu}\./u.exec(item.str)
    return match ? [{ item, index, value: Number(match[1]) }] : []
  })
  if (
    markers.length < 8 ||
    markers.length > 40 ||
    markers.some(
      ({ item, value }, index) => value !== index + 1 || item.fontName !== first.item.fontName
    ) ||
    !markers.some(({ item }) => x(item) > mid)
  )
    return []
  const volumes = new Set<string>()
  for (const [n, marker] of markers.entries()) {
    const entry = packet.slice(marker.index, markers[n + 1]?.index).map(({ item }) => item)
    const text = entry.map(({ str }) => str).join(' ')
    const volume = entry.find(
      (item) =>
        item.height === em && item.fontName !== first.item.fontName && /^\d{1,3}$/u.test(item.str)
    )
    if (
      !volume ||
      !/\((?:18|19|20)\d{2}\)(?:\.|, https:\/\/[^\s]+- pdf\/doi\/[^\s]+ [^\n]+\.pdf\.)$/u.test(text)
    )
      return []
    volumes.add(volume.fontName!)
  }
  if (volumes.size !== 1) return []

  let baseline = y(first.item),
    lane = 0,
    prior: PdfLayoutTextItem | undefined
  for (const { item } of packet) {
    if (!nativeHorizontalSourceItem(item) || x(item) < 0 || right(item) > page.width) return []
    if (!near(item.height, em)) {
      if (
        !prior ||
        !/^\d{1,2}$/u.test(item.str) ||
        item.height < em * 0.6 ||
        item.height > em * 0.8 ||
        Math.abs(y(item) - baseline) > em * 0.45 ||
        !near(x(item), right(prior))
      )
        return []
    } else if (!near(y(item), baseline)) {
      const gap = baseline - y(item)
      if (!lane && x(item) > mid && near(y(item), y(first.item))) lane = 1
      else if (gap < em * 1.1 || gap > em * 1.24) return []
      if ((lane === 0 && x(item) > mid) || (lane === 1 && x(item) <= mid)) return []
      baseline = y(item)
      prior = undefined
    }
    if (prior && x(item) < right(prior) - em * 0.6) return []
    prior = item
  }
  if (!lane) return []
  const keys = new Map(packet.map(({ key, item }) => [key, item.str]))
  const owners = units.filter((unit) => unit.items.some((key) => keys.has(key)))
  const claimed = owners.flatMap((unit) => unit.items)
  return claimed.length === keys.size &&
    new Set(claimed).size === keys.size &&
    owners.every(
      (unit) =>
        !unit.figure &&
        !unit.referenceBoundary &&
        unit.items.length === unit.originalStrings.length &&
        unit.items.every((key, index) => keys.get(key) === unit.originalStrings[index])
    )
    ? owners
    : []
}

// A terminal bibliography may fill the left column below data availability
// and continue at the top of the right column before a separate footer.
function nativeAvailabilityReferenceSuffix(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): LayoutUnit[] {
  const page = pages.at(-1)
  if (!page || page.rotation || page.page !== pageCount || pages.length !== pageCount) return []
  const items = page.items.flatMap((item, index) =>
      item.str.trim() ? [{ item, index, key: `${page.page}:${index}` }] : []
    ),
    headings = items.filter(({ item }) => item.str === 'Data availability'),
    anchor = headings[0],
    start = items.findIndex(({ item }) => /^\[1\] \p{Lu}\./u.test(item.str)),
    tail = items.at(-1),
    note = items.at(-2)
  if (
    headings.length !== 1 ||
    start < 5 ||
    !tail ||
    !note ||
    !/^Please see ROR ID: https:\/\/ror\.org\/[a-z0-9]{9}$/u.test(tail.item.str) ||
    !/^\d{1,2}$/u.test(note.item.str) ||
    ![anchor.item, tail.item, note.item].every(nativeHorizontalSourceItem)
  )
    return []
  const after = items.indexOf(anchor),
    prose = items.slice(after + 1, start),
    body = units.filter((unit) => unit.items.includes(prose[0]?.key)),
    packet = items.slice(start, -2),
    font = packet[0].item,
    em = font.height,
    middle = page.width / 2,
    near = (a: number, b: number, factor = 0.08): boolean => Math.abs(a - b) < em * factor
  if (
    after >= start - 1 ||
    body.length !== 1 ||
    body[0].sourceOnly ||
    body[0].kind !== 'prose-candidate' ||
    prose.length !== 3 ||
    !prose.every(
      ({ item, key }, n) =>
        nativeHorizontalSourceItem(item) &&
        item.fontName === prose[0].item.fontName &&
        item.height > em * 1.08 &&
        key === body[0].items[n]
    ) ||
    body[0].items.length !== prose.length ||
    !/\[\d+\]\.$/u.test(body[0].source) ||
    Math.abs(
      anchor.item.transform[4] + anchor.item.width / 2 - (prose[1].item.transform[4] + middle) / 2
    ) >
      em * 0.5 ||
    prose[2].item.transform[5] - font.transform[5] < em * 5 ||
    prose[2].item.transform[5] - font.transform[5] > em * 8 ||
    tail.item.transform[4] <= middle ||
    tail.item.transform[5] > page.height * 0.12 ||
    packet.at(-1)!.item.transform[5] - tail.item.transform[5] < em * 3 ||
    packet.some(
      ({ item }) =>
        !nativeHorizontalSourceItem(item) ||
        item.height !== em ||
        item.transform[4] + item.width > page.width
    )
  )
    return []
  const markers = packet.flatMap((entry, n) => {
      const match = /^\[(\d{1,2})\](?: |$)/u.exec(entry.item.str)
      return match ? [{ entry, n, ordinal: Number(match[1]) }] : []
    }),
    turn = markers.findIndex(({ entry }) => entry.item.transform[4] > middle)
  if (
    markers[0]?.n !== 0 ||
    turn < 6 ||
    markers.length - turn < 6 ||
    markers.some(
      ({ entry, ordinal }, n) => ordinal !== n + 1 || entry.item.fontName !== font.fontName
    )
  )
    return []
  const left = prose[1].item.transform[4],
    right = markers[turn].entry.item.transform[4]
  if (
    right < middle ||
    right - middle > em * 1.6 ||
    font.transform[4] - left < em * 0.45 ||
    font.transform[4] - left > em * 0.6 ||
    markers[turn].entry.item.transform[5] < page.height * 0.89
  )
    return []
  let previousRow: PdfLayoutTextItem | undefined
  const author =
    /^\[\d+\] (?:\p{Lu}\.(?:-\p{L}\.)?\s*){1,4}(?:de |van |von )?\p{Lu}[\p{L}’'-]+(?:,| |$)/u
  for (const [n, { entry, ordinal, n: offset }] of markers.entries()) {
    if (n === turn) previousRow = undefined
    const rail = n < turn ? left : right,
      record = packet.slice(offset, markers[n + 1]?.n).map(({ item }) => item),
      text = record
        .map((item) => item.str)
        .join(' ')
        .replace(/ \.$/u, '.'),
      year = /\((?:18|19|20)\d{2}\) \d[\d–-]*\.$/u.test(text),
      preprint = / arXiv:(?:[a-z.-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?(?: \[[a-z.-]+\])?\.$/u.test(
        text
      ),
      book = /\. \p{Lu}[\p{L} ,.-]+ ed\., (?:18|19|20)\d{2}\.$/u.test(text),
      ongoing = n === markers.length - 1 && /, work in progress\.$/u.test(text)
    if (
      !author.test(text) ||
      (!year && !preprint && !book && !ongoing) ||
      !near(entry.item.transform[4], n < turn && ordinal < 10 ? font.transform[4] : rail) ||
      (year &&
        !record.some((item) => item.fontName !== font.fontName && /^\d{1,3}$/u.test(item.str))) ||
      record.some(
        (item) =>
          item.transform[4] < rail - em * 0.05 ||
          (n < turn && item.transform[4] + item.width > middle - em * 0.35)
      )
    )
      return []
    const rows = nativeOrderedRows(record)
    if (!rows || rows.length > 3) return []
    for (const [j, row] of rows.entries()) {
      const first = row[0],
        pitch = previousRow ? previousRow.transform[5] - first.transform[5] : em * 1.16
      if (
        (j && (first.transform[4] - rail < em * 1.8 || first.transform[4] - rail > em * 2.2)) ||
        pitch < em * 1.08 ||
        pitch > em * 1.4
      )
        return []
      previousRow = first
    }
  }
  const keys = new Map(packet.map(({ key, item }) => [key, item])),
    owners = units.filter((unit) => unit.items.some((key) => keys.has(key))),
    owned = owners.flatMap((unit) => unit.items)
  return owned.length === keys.size &&
    new Set(owned).size === keys.size &&
    owners.every(
      (unit) =>
        !unit.figure &&
        !unit.referenceBoundary &&
        unit.items.length === unit.originalStrings.length &&
        unit.items.every((key, n) => keys.get(key)?.str === unit.originalStrings[n])
    )
    ? owners
    : []
}

function nativeUnheadedReferenceSuffix(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined,
  knownPackets: ReadonlySet<string>
): LayoutUnit[] {
  const author = /^\[\d{1,4}\]\s+(?:\p{Lu}\.(?:-\p{Lu}\.)?\s*){1,4}\p{Lu}[\p{L}'’-]+(?:,|\s)/u
  if (
    !pages.length ||
    pages.some(
      (p, n) =>
        p.page !== n + 1 ||
        p.rotation !== 0 ||
        ![p.width, p.height].every((v) => Number.isFinite(v) && v > 0)
    )
  )
    return []
  const all = pages.flatMap((page) =>
      page.items.flatMap((item, index) =>
        item.str.trim() ? [{ page: page.page, item, index, key: page.page + ':' + index }] : []
      )
    ),
    starts = all.filter((e) => /^\[1\]\s+\p{Lu}\./u.test(e.item.str)),
    passes: LayoutUnit[][] = []
  for (const start of starts) {
    const result = one(start)
    if (result) passes.push(result)
  }
  return passes.length === 1 ? passes[0] : []
  function one(start: (typeof all)[number]): LayoutUnit[] | undefined {
    const page = pages.find((p) => p.page === start.page)!,
      h = start.item.height,
      raw = page.items
    if (!nativeContentsUpright(start.item) || page.rotation !== 0) return
    const last = all.at(-1)!
    const hasCenteredFolio = (p: PdfLayoutPage, item: PdfLayoutTextItem): boolean =>
      nativeContentsUpright(item) &&
      item.str === String(p.page) &&
      item.width < item.height &&
      item.transform[5] > item.height * 2 &&
      item.transform[5] < p.height * 0.08 &&
      Math.abs(item.transform[4] + item.width / 2 - p.width / 2) < item.height * 0.25
    const footer =
      last.page === page.page &&
      hasCenteredFolio(page, last.item) &&
      pages.slice(-3, -1).length === 2 &&
      pages.slice(-3, -1).every((peer) => {
        const item = peer.items.findLast((i) => i.str.trim())
        return (
          !!item &&
          hasCenteredFolio(peer, item) &&
          item.fontName === last.item.fontName &&
          Math.abs(
            item.transform[4] + item.width / 2 - last.item.transform[4] - last.item.width / 2
          ) <
            h * 0.02 &&
          Math.abs(item.height - last.item.height) < h * 0.02 &&
          Math.abs(item.transform[5] - last.item.transform[5]) < h * 0.02
        )
      })
        ? last
        : undefined
    // The terminal right column can contain a complete bibliography below
    // unrelated body text from both columns.
    const singleLane =
      page.page === pageCount &&
      page === pages.at(-1) &&
      start.item.transform[4] > page.width / 2 + h &&
      raw
        .slice(start.index)
        .every(
          (item) => item === footer?.item || !item.str.trim() || item.transform[4] > page.width / 2
        )
    const position = all.indexOf(start),
      before = all[position - 1],
      contact = all[position - 2],
      prose = all[position - 3]
    const afterCorrespondence =
      page.page === pageCount &&
      page === pages.at(-1) &&
      start.item.transform[4] < page.width / 2 - h &&
      contact?.page === page.page &&
      prose?.page === page.page &&
      before?.page === page.page &&
      /^Correspondence to:$/u.test(contact.item.str) &&
      /^(?:(?:\p{Lu}[\p{L}'’-]+|\p{Lu}\.) ){1,5}at [^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/u.test(
        before.item.str
      ) &&
      /[.!?]$/u.test(prose.item.str) &&
      [before, contact, prose].every(({ item }) => item.transform[4] > page.width / 2) &&
      Math.abs(prose.item.transform[4] - before.item.transform[4]) < h * 0.1 &&
      contact.item.transform[4] >= before.item.transform[4] &&
      contact.item.transform[4] - before.item.transform[4] < h * 2 &&
      prose.item.transform[5] - contact.item.transform[5] > h * 1.5 &&
      prose.item.transform[5] - contact.item.transform[5] < h * 3 &&
      contact.item.transform[5] - before.item.transform[5] > h &&
      contact.item.transform[5] - before.item.transform[5] < h * 1.5
    if (!before || (!afterCorrespondence && !/[.!?]$/u.test(before.item.str))) return
    let preceding: PdfLayoutTextItem[]
    let afterAcknowledgments = false
    if (singleLane) {
      if (
        before.item.transform[4] < page.width / 2 ||
        before.item.transform[5] - start.item.transform[5] < h * 3 ||
        !raw
          .slice(0, start.index)
          .some(
            (item) =>
              item.str.trim() &&
              nativeContentsUpright(item) &&
              item.transform[4] + item.width < page.width / 2 - h * 0.5 &&
              item.transform[5] < start.item.transform[5] &&
              item.height >= h * 1.05
          )
      )
        return
      preceding = [before.item]
    } else if (afterCorrespondence) {
      preceding = [prose.item, contact.item, before.item]
    } else {
      const prior = units.filter((u) => u.items.includes(before.key)),
        owner = prior[0],
        heading = units[units.indexOf(owner) - 1],
        firstIndex = Number(owner?.items[0]?.split(':')[1]),
        headingIndex = Number(heading?.items[0]?.split(':')[1]),
        title = raw[headingIndex]
      afterAcknowledgments =
        pages.length === pageCount &&
        page.page === pageCount - 1 &&
        heading?.items.length === 1 &&
        heading.items[0] === `${page.page}:${headingIndex}` &&
        /^Acknowledg(?:e)?ments$/iu.test(heading.source) &&
        nativeContentsUpright(title) &&
        title.str === heading.source &&
        title.fontName !== before.item.fontName &&
        headingIndex < firstIndex &&
        start.item.transform[4] < page.width / 2 &&
        before.item.transform[4] > page.width / 2 &&
        raw.slice(headingIndex + 1, firstIndex).every((item) => !item.str.trim())
      if (
        prior.length !== 1 ||
        owner.sourceOnly ||
        owner.kind !== 'prose-candidate' ||
        owner.risks.some((risk) => !afterAcknowledgments || risk !== 'ambiguous-line-hyphen') ||
        !isSinglePageUnit(owner, page.page) ||
        (owner.source.match(/\p{L}{2,}/gu)?.length ?? 0) < 18 ||
        !/[.!?]$/u.test(owner.source) ||
        owner.items.length !== owner.originalStrings.length ||
        owner.items.some(
          (k, n) =>
            !k.startsWith(page.page + ':') ||
            raw[Number(k.split(':')[1])]?.str !== owner.originalStrings[n] ||
            (n && Number(k.split(':')[1]) <= Number(owner.items[n - 1].split(':')[1]))
        )
      )
        return
      const proseIndices = owner.items.map((k) => Number(k.split(':')[1])),
        proseKeys = new Set(proseIndices)
      if (
        owner.items.some((k) => units.filter((u) => u.items.includes(k)).length !== 1) ||
        raw
          .slice(proseIndices[0], before.index + 1)
          .some((i, n) => i.str.trim() && !proseKeys.has(proseIndices[0] + n))
      )
        return
      preceding = proseIndices.map((index) => raw[index])
      if (afterAcknowledgments) {
        const left = Math.min(...preceding.map((item) => item.transform[4])),
          right = Math.max(...preceding.map((item) => item.transform[4] + item.width)),
          center = title.transform[4] + title.width / 2
        if (
          Math.abs((left + right) / 2 - center) > h * 0.3 ||
          title.transform[5] - preceding[0].transform[5] < h * 2 ||
          title.transform[5] - preceding[0].transform[5] > h * 4
        )
          return
      }
    }
    const font = preceding[0]
    if (
      preceding.some(
        (i) =>
          !nativeContentsUpright(i) ||
          i.fontName !== font.fontName ||
          Math.abs(i.height - font.height) > h * 0.01 ||
          i.height < h * 1.05
      ) ||
      before.item.transform[5] - start.item.transform[5] < h * 2 ||
      before.item.transform[5] - start.item.transform[5] > h * 10
    )
      return
    const header = (e: (typeof all)[number], p: PdfLayoutPage): boolean =>
      e.item.str === String(p.page) &&
      nativeContentsUpright(e.item) &&
      e.item.transform[5] > p.height * 0.945 &&
      e.item.height > h * 1.05 &&
      p.items.filter((i) => i.str.trim() && i.transform[5] > p.height * 0.945).length === 1 &&
      pages.filter(
        (q) =>
          Math.abs(q.page - p.page) === 1 &&
          q.items.some(
            (i) =>
              i.str === String(q.page) &&
              nativeContentsUpright(i) &&
              i.fontName === e.item.fontName &&
              Math.abs(i.height - e.item.height) < h * 0.01 &&
              Math.abs(i.transform[5] - e.item.transform[5]) < h * 0.01 &&
              Math.abs(i.transform[4] + i.width - e.item.transform[4] - e.item.width) < h * 0.05
          )
      ).length > 0
    const tail = all.slice(all.indexOf(start)),
      headers = tail.filter(
        (e) =>
          e.page !== start.page &&
          header(
            e,
            pages.find((p) => p.page === e.page)!
          )
      ),
      headerKeys = new Set(headers.map((e) => e.key)),
      packet = tail.filter((e) => (!singleLane || e !== footer) && !headerKeys.has(e.key))
    if (
      headers.length !== pages.at(-1)!.page - start.page ||
      packet.some(
        (e) =>
          !nativeContentsUpright(e.item) ||
          e.item.height < h * 0.6 ||
          e.item.height > h * 1.01 ||
          pages.find((p) => p.page === e.page)!.rotation !== 0
      )
    )
      return
    if (singleLane || afterCorrespondence) {
      const fontWitness = nativeReferenceRolePageFonts(
        page,
        packet.map(({ index }) => index)
      )
      if (!fontWitness || !nativeReferenceRoleFontsCurrent(fontWitness)) return
    }
    const fonts = new Map<string, number[]>()
    for (const e of packet) {
      const metrics = [e.item.fontAscent!, e.item.fontDescent!],
        known = fonts.get(e.item.fontName!)
      if (known && known.some((v, n) => v !== metrics[n])) return
      fonts.set(e.item.fontName!, metrics)
    }
    const markers = packet.flatMap((e, index) =>
      /^\[\d{1,4}\]/u.test(e.item.str)
        ? [{ entry: e, index, number: Number(/^\[(\d+)\]/u.exec(e.item.str)![1]) }]
        : []
    )
    if (
      markers.length < 8 ||
      markers.some(
        (m, n) =>
          m.number !== n + 1 ||
          m.entry.item.fontName !== start.item.fontName ||
          Math.abs(m.entry.item.height - h) > h * 0.01
      ) ||
      markers[0].entry !== start
    )
      return
    type NativeRow = {
      page: number
      baseline: number
      record: number
      first: boolean
      entries: typeof all
    }
    const records = markers.map((m, n) =>
        packet.slice(m.index, markers[n + 1]?.index ?? packet.length)
      ),
      rows: NativeRow[] = []
    const recordText = records.map((record) => record.map((e) => e.item.str).join(' '))
    const archive = /\barXiv:(?:[a-z.-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?(?: \[[a-z.-]+\])?\.$/iu
    const wrappedDoi = /, DOI: 10\.\d{4,9}\/[\p{L}\d/_().:-]+- \d+\.$/u
    const compactLane =
      singleLane &&
      recordText.filter((text) => archive.test(text)).length >= 2 &&
      recordText.some((text) => wrappedDoi.test(text))
    const publisherLocator =
      /, (?:18|19|20)\d{2}\), (?:p\. \d{1,4}(?:, \d{1,2}(?:st|nd|rd|th) ed)?|\d{1,2}(?:st|nd|rd|th) ed)\.$/u
    const datedArchive = /\((?:18|19|20)\d{2}\), [a-z]{2,12}- [a-z]{2,12}\/\d{7}\.$/u
    const terminalThesis = /, Ph\.D\. thesis, \p{Lu}[\p{L} .'-]+ \((?:18|19|20)\d{2}\)\.$/u
    const journalLane =
      singleLane &&
      recordText.filter(
        (text) => author.test(text) && /\d{1,5} \((?:18|19|20)\d{2}\)\.$/u.test(text)
      ).length >= 8 &&
      recordText.some((text) => publisherLocator.test(text)) &&
      recordText.some((text) => datedArchive.test(text)) &&
      terminalThesis.test(recordText.at(-1) ?? '')
    let hasUnpunctuatedLocator = false
    for (let n = 0; n < records.length; n++) {
      const record = records[n],
        first = record[0].item,
        next = record[1]?.item,
        splitAuthor =
          singleLane &&
          /[´¨]$/u.test(first.str) &&
          next?.fontName === first.fontName &&
          next.transform[5] === first.transform[5] &&
          /^\p{Ll}/u.test(next.str),
        detachedDot =
          journalLane &&
          /\s˙$/u.test(first.str) &&
          next?.fontName === first.fontName &&
          /^\p{Lu}\p{Ll}+/u.test(next.str) &&
          Math.abs(next.transform[5] - first.transform[5]) <= h * 0.01 &&
          Math.abs(next.transform[4] - first.transform[4] - first.width) <= h * 0.55,
        text = recordText[n],
        authorText =
          splitAuthor || detachedDot
            ? first.str.slice(0, -1) + next.str
            : afterAcknowledgments
              ? text.replace(/(?<=\p{L})[´¨] (?=\p{Ll})/gu, '')
              : text,
        book = singleLane && /, \p{Lu}{2} \((?:18|19|20)\d{2}\)\.$/u.test(text),
        contactBook =
          afterCorrespondence &&
          /\(\p{Lu}[\p{L} ,;.-]+, (?:18|19|20)\d{2}\), \d{1,2}(?:st|nd|rd|th) ed\.$/u.test(text),
        contactAuthor =
          afterCorrespondence &&
          /^\[\d{1,4}\] (?:\p{Lu}\.\s*){1,4}(?:(?:da|de|del|der|di|la|le|van|von) ){1,3}\p{Lu}[\p{L}'’-]+(?:,|\s)/u.test(
            authorText
          ),
        particleAuthor =
          journalLane &&
          /^\[\d{1,4}\]\s+(?:\p{Lu}\.\s*){1,4}(?:de|van|von) \p{Lu}[\p{L}'’-]+(?:,|\s)/u.test(text),
        thesis = journalLane && n === records.length - 1 && terminalThesis.test(text),
        preprint =
          ((afterAcknowledgments || compactLane) && archive.test(text)) ||
          (journalLane && datedArchive.test(text)),
        doi =
          compactLane &&
          wrappedDoi.test(text) &&
          record.length === 2 &&
          record[1].item.transform[5] < first.transform[5] &&
          /^\d+\.$/u.test(record[1].item.str),
        abbreviatedJournal =
          singleLane &&
          footer &&
          /, (?:\p{Lu}\p{Ll}*\.? ){2,6}\d{1,4}(?: ,|,)/u.test(text) &&
          record.some(
            ({ item }) => item.fontName !== first.fontName && /^\d{1,4}$/u.test(item.str)
          ),
        inPress =
          singleLane &&
          footer &&
          /^To appear in [^()]+ \([a-z]+-[a-z.]+\/\d{7}\)\.$/u.test(record.at(-1)!.item.str),
        unpunctuatedLocator =
          afterAcknowledgments &&
          record.some(
            ({ item }, index) =>
              item.fontName !== first.fontName &&
              /^\d{1,4}$/u.test(item.str) &&
              /^,\s*\d{1,6}\s*\((?:18|19|20)\d{2}\)$/u.test(
                record
                  .slice(index + 1)
                  .map((entry) => entry.item.str.trim())
                  .join(' ')
              )
          ),
        publication =
          unpunctuatedLocator ||
          (journalLane && publisherLocator.test(text)) ||
          /\b(?:18|19|20)\d{2}\)\.$/u.test(record.at(-1)!.item.str) ||
          (afterAcknowledgments &&
            (/\((?:18|19|20)\d{2}\) pp\. [\p{L}\d–-]+(?:, [a-z ]+ ed)?\.$/u.test(text) ||
              (n === 0 && /, \p{Lu}[\p{L}.]*(?: \p{Lu}[\p{L}.]*){0,4} \d{1,4} ?\.$/u.test(text)))),
        stack: string[] = []
      for (const ch of text) {
        if (ch === '(') stack.push(ch)
        if (ch === ')' && !stack.pop()) return
      }
      if (
        stack.length ||
        (!author.test(authorText) && !contactAuthor && !particleAuthor) ||
        (!doi && !/[a-z]{2,}/u.test(text.split(',').slice(1).join(','))) ||
        (text.match(/\p{L}{2,}/gu)?.length ?? 0) <
          (singleLane ? (abbreviatedJournal ? 2 : 3) : 5) ||
        (!publication && !preprint && !contactBook && !inPress && !doi) ||
        (!book &&
          !thesis &&
          !preprint &&
          !inPress &&
          !doi &&
          new Set(record.map((e) => e.item.fontName)).size < 2)
      )
        return
      hasUnpunctuatedLocator ||= unpunctuatedLocator
      for (const e of record) {
        const row = rows.at(-1)
        if (row && row.page === e.page && Math.abs(row.baseline - e.item.transform[5]) < h * 0.45) {
          const last = row.entries.at(-1)!.item
          if (
            last.hasEOL === true ||
            e.item.transform[4] <= last.transform[4] ||
            e.item.transform[4] - last.transform[4] - last.width > h * 1.5
          )
            return
          row.entries.push(e)
        } else {
          if (Math.abs(e.item.height - h) > h * 0.01) return
          rows.push({
            page: e.page,
            baseline: e.item.transform[5],
            record: n,
            first: e === record[0],
            entries: [e]
          })
        }
      }
    }
    if (
      (singleLane || afterCorrespondence) &&
      rows.some(
        (row) =>
          !nativeReferenceRoleRowClosed(
            page,
            row.entries.map(({ index }) => index)
          )
      )
    )
      return
    const left = rows.filter((r) => r.entries[0].item.transform[4] < page.width / 2),
      right = rows.filter((r) => r.entries[0].item.transform[4] > page.width / 2)
    if (
      (!singleLane && !left.length) ||
      !right.length ||
      left.length + right.length !== rows.length ||
      (afterCorrespondence && Math.abs(left[0].baseline - right[0].baseline) > h * 0.1)
    )
      return
    const lanes = singleLane ? [right] : [left, right]
    // The complete hanging lane is independently repeated across paragraph continuations.
    for (const lane of lanes) {
      const continuations = lane.filter((r) => !r.first).map((r) => r.entries[0].item.transform[4])
      if (continuations.length < (compactLane ? 2 : 4)) return
      const x = continuations[0]
      if (
        continuations.some((v) => Math.abs(v - x) > h * 0.05) ||
        lane
          .filter((r) => r.first)
          .some(
            (r) =>
              x - r.entries[0].item.transform[4] < h || x - r.entries[0].item.transform[4] > h * 3
          )
      )
        return
    }
    let previous: (NativeRow & { lane: number }) | undefined
    for (const row of rows) {
      const p = pages.find((p) => p.page === row.page)!,
        lane = row.entries[0].item.transform[4] < p.width / 2 ? 0 : 1,
        boxes = row.entries.map((e) => ({
          x: e.item.transform[4],
          right: e.item.transform[4] + e.item.width,
          y: e.item.transform[5] + e.item.fontDescent! * e.item.height,
          bottom: e.item.transform[5] + e.item.fontAscent! * e.item.height
        }))
      if (
        boxes.some((b) => b.x < 0 || b.y < 0 || b.right > p.width || b.bottom > p.height) ||
        (lane === 0 && Math.max(...boxes.map((b) => b.right)) > p.width / 2 - h * 0.5) ||
        (lane === 1 && Math.min(...boxes.map((b) => b.x)) < p.width / 2 + h * 0.5)
      )
        return
      if (previous) {
        if (row.page === previous.page && lane === previous.lane) {
          const gap = previous.baseline - row.baseline
          if (gap < h * 0.9 || gap > h * 1.7) return
        } else if (row.page === previous.page) {
          if (previous.lane !== 0 || lane !== 1) return
        } else if (
          row.page !== previous.page + 1 ||
          previous.lane !== 1 ||
          lane !== 0 ||
          row.baseline < p.height * 0.85 ||
          previous.baseline > p.height * 0.2
        )
          return
      }
      previous = { ...row, lane }
    }
    const keys = new Set(packet.map((e) => e.key)),
      touching = units.filter((u) => u.items.some((k) => keys.has(k))),
      // A nearby overlaid glyph can share a unit with a citation. Leave that owner alone.
      owners = afterCorrespondence
        ? touching.filter((u) => u.items.every((k) => keys.has(k)))
        : touching,
      claimed = afterCorrespondence
        ? touching.flatMap((u) => u.items.filter((k) => keys.has(k)))
        : owners.flatMap((u) => u.items)
    if (
      claimed.length !== keys.size ||
      new Set(claimed).size !== keys.size ||
      owners.some(
        (u) =>
          u.items.length !== u.originalStrings.length ||
          u.items.some((k, n) => {
            const [page, index] = k.split(':').map(Number)
            return (
              !keys.has(k) ||
              pages.find((p) => p.page === page)!.items[index]?.str !== u.originalStrings[n] ||
              (n &&
                (page < Number(u.items[n - 1].split(':')[0]) ||
                  (page === Number(u.items[n - 1].split(':')[0]) &&
                    index <= Number(u.items[n - 1].split(':')[1]))))
            )
          })
      ) ||
      [...keys].some((k) => units.filter((u) => u.items.includes(k)).length !== 1)
    )
      return
    const firstPage = packet.filter((e) => e.page === start.page),
      boundary = Math.min(...preceding.map((i) => i.transform[5] + i.fontDescent! * i.height))
    if (
      singleLane &&
      raw
        .slice(0, start.index)
        .some(
          (item) =>
            item.str.trim() &&
            item.transform[4] + item.width > page.width / 2 &&
            item.transform[5] < boundary - h
        )
    )
      return
    if (
      firstPage.some((e) => e.item.transform[5] + e.item.fontAscent! * e.item.height > boundary - h)
    )
      return
    return hasUnpunctuatedLocator
      ? owners.filter((unit) => !knownPackets.has(unit.items.join('|')))
      : owners
  }
}

// The second column of a complete decimal bibliography may be above its heading.
// Only assign ownership to native runs inside its closed, independently numbered records.
function nativeTerminalDecimalReferenceContinuation(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): LayoutUnit[] {
  const page = pages.at(-1)
  if (!page || page.rotation || page.page !== pageCount) return []
  const middle = page.width / 2
  const headings = units.filter(
    (unit) =>
      /^References$/iu.test(unit.source) &&
      unit.preserve === 'reference' &&
      isSinglePageUnit(unit, page.page) &&
      unit.fragments[0].rect.right < middle
  )
  if (headings.length !== 1) return []
  const heading = headings[0]
  const anchor = Number(heading.items.at(-1)?.split(':')[1])
  const entries = page.items.flatMap((item, index) =>
    index > anchor && item.str.trim() ? [{ item, index, key: `${page.page}:${index}` }] : []
  )
  const separateNumbers = entries[0]?.item.str === '1.'
  if (!separateNumbers) {
    const folio = entries.pop()
    if (
      !folio ||
      folio.item.str !== String(page.page) ||
      Math.abs(folio.item.transform[4] + folio.item.width / 2 - middle) > page.width * 0.03 ||
      folio.item.transform[5] > page.height * 0.1 ||
      !units.some(
        (unit) => unit.sourceOnly && unit.items.length === 1 && unit.items[0] === folio.key
      )
    )
      return []
  }
  const split = entries.findIndex(({ item }) => item.transform[4] > middle)
  if (split <= 0) return []
  const left = entries.slice(0, split),
    otherColumn = entries.slice(split)
  const caption =
    separateNumbers &&
    units.find(
      (unit) =>
        !unit.sourceOnly &&
        /^Fig\. 1\. \p{Lu}/u.test(unit.source) &&
        isSinglePageUnit(unit, page.page) &&
        unit.fragments[0].rect.x > middle &&
        otherColumn.some(({ key }) => unit.items[0] === key)
    )
  const captionAt = caption ? otherColumn.findIndex(({ key }) => key === caption.items[0]) : -1
  const right = captionAt >= 0 ? otherColumn.slice(0, captionAt) : otherColumn
  const beforeCaption = captionAt >= 0
  const size = left[0].item.height
  // Some templates print the complete initial and surname at the hanging rail.
  // Reuse the independently protected lead and tail when validating that format.
  const wideHanging =
    separateNumbers &&
    !beforeCaption &&
    left[1]?.item.transform[4] - left[0].item.transform[4] > size * 2.2
  const authors =
    /^\p{Lu}\.(?:[-–]\p{Lu}\.)?(?: \p{Lu}\.){0,3} (?:(?:da|de|del|van|von) )?\p{Lu}\p{Ll}+/u
  const longerRecordEnd =
    /(?:\([^()]*\b(?:18|19|20)\d{2}\), pp\. \d{1,4}[–-]\d{1,4}\.|\b(?:18|19|20)\d{2}\), \d{1,2}(?:st|nd|rd|th) ed\.)$/u
  const mark = separateNumbers ? /^([1-9]\d{0,2})\.$/u : /^([1-9]\d{0,2})\.\s+\p{Lu}\./u
  type Marker = { index: number; number: number; item: PdfLayoutTextItem }
  const starts = (lane: typeof entries): Marker[] =>
    lane.flatMap((part, index) => {
      const m = mark.exec(part.item.str)
      return m ? [{ index, number: Number(m[1]), item: part.item }] : []
    })
  const first = starts(left),
    continued = starts(right)
  const recordsClose = (lane: typeof entries, markers: Marker[]): boolean =>
    markers.every((marker, n) => {
      const record = lane.slice(marker.index, markers[n + 1]?.index)
      const text = record.map(({ item }) => item.str).join(' ')
      if (!separateNumbers) return /\((?:18|19|20)\d{2}\)\.\s*\(docu(?:-\s*)?ment\)$/u.test(text)
      const number = marker.item,
        author = record[1]?.item,
        offset = author && author.transform[4] - number.transform[4]
      return (
        !!author &&
        !number.hasEOL &&
        author.fontName === number.fontName &&
        (wideHanging
          ? authors.test(author.str)
          : beforeCaption
            ? /^\p{Lu}\.(?: \p{Lu}\.){0,2} \p{Lu}\p{Ll}+/u.test(author.str)
            : /^(?:\p{Lu}\.){1,3}$/u.test(author.str)) &&
        Math.abs(author.transform[5] - number.transform[5]) < size * 0.01 &&
        offset >= size * (wideHanging ? 2.2 : beforeCaption ? 1.8 : 0.8) &&
        offset <= size * (wideHanging ? 2.5 : beforeCaption ? 2.2 : 1.6) &&
        (/(?:\(|\s)(?:18|19|20)\d{2}\)\.$/u.test(text) ||
          (wideHanging && longerRecordEnd.test(text)))
      )
    })
  if (
    first.length < (beforeCaption ? 8 : 4) ||
    (beforeCaption ? continued.length !== 2 : continued.length < 3) ||
    first[0].index !== 0 ||
    continued[0].index !== 0 ||
    [...first, ...continued].some(
      ({ number, item }, index) => number !== index + 1 || item.fontName !== left[0].item.fontName
    ) ||
    left.some(({ item }) => item.transform[4] + item.width >= middle) ||
    right.some(({ item }) => item.transform[4] <= middle) ||
    left.at(-1)!.item.transform[5] > page.height * 0.15 ||
    right[0].item.transform[5] < page.height * 0.87 ||
    page.height - right[0].item.transform[5] >= heading.fragments[0].rect.y ||
    !recordsClose(left, beforeCaption ? first.slice(-2) : first) ||
    !recordsClose(right, continued)
  )
    return []
  const leftKeys = new Set(left.map(({ key }) => key))
  const protectedKeys = new Set(units.filter(isPreservedReference).flatMap((unit) => unit.items))
  if (
    [...leftKeys].some((key) => !protectedKeys.has(key)) ||
    // A list without a folio must close on independently preserved records.
    (separateNumbers &&
      !beforeCaption &&
      (continued.length < 6 ||
        continued.slice(-2).some((marker) => !protectedKeys.has(right[marker.index].key))))
  )
    return []
  const rows = nativeReferenceRows(right.map(({ item }) => item)),
    markers = new Set(continued.map(({ item }) => item)),
    hanging = rows?.find((row) => !markers.has(row[0]))?.[0].transform[4]
  const laneWidth = (lane: typeof entries): number =>
    lane.reduce((edge, { item }) => Math.max(edge, item.transform[4] + item.width), 0) -
    lane[0].item.transform[4]
  if (
    !rows ||
    hanging === undefined ||
    (beforeCaption
      ? rows.length !== 4 ||
        markers.has(rows[1][0]) ||
        !markers.has(rows[2][0]) ||
        markers.has(rows[3][0]) ||
        Math.abs(laneWidth(left) - laneWidth(right)) > size * 0.2 ||
        otherColumn[captionAt].item.transform[4] - right[0].item.transform[4] < size * 0.65 ||
        otherColumn[captionAt].item.transform[4] - right[0].item.transform[4] > size * 1.35 ||
        rows[3][0].transform[5] - otherColumn[captionAt].item.transform[5] < size * 1.6 ||
        rows[3][0].transform[5] - otherColumn[captionAt].item.transform[5] > size * 2.2
      : rows.filter((row) => !markers.has(row[0])).length < 4) ||
    rows.some(([item], index) => {
      const indent = hanging - item.transform[4],
        gap = index ? rows[index - 1][0].transform[5] - item.transform[5] : size * 1.2
      return (
        (item.fontName !== left[0].item.fontName &&
          !(separateNumbers && !markers.has(item) && /^\d{1,4}$/u.test(item.str))) ||
        Math.abs(item.height - size) > size * 0.03 ||
        gap < size * 1.05 ||
        gap > size * 1.45 ||
        (markers.has(item) ? indent < size || indent > size * 2.5 : Math.abs(indent) > size * 0.05)
      )
    })
  )
    return []
  const wanted = new Map(right.map(({ key, item }) => [key, item.str]))
  const owners = units.filter((unit) => unit.items.some((key) => wanted.has(key)))
  if (
    owners.some(
      (unit) =>
        unit.items.length !== unit.originalStrings.length ||
        unit.items.some((key, index) => wanted.get(key) !== unit.originalStrings[index])
    )
  )
    return []
  const keys = owners.flatMap((unit) => unit.items)
  return keys.length === wanted.size && new Set(keys).size === wanted.size
    ? owners.filter(
        (unit) =>
          !unit.sourceOnly ||
          (beforeCaption &&
            unit.preserve === 'formula' &&
            /^\d+, \d+ \((?:18|19|20)\d{2}\)\.$/u.test(unit.source))
      )
    : []
}

// A flush-left bibliography can turn into a higher column without repeating
// its heading. Match the closed records and the independently protected tail.
function nativeFlushDecimalReferenceContinuation(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): LayoutUnit[] {
  const page = pages.at(-1)
  if (!page || page.rotation || page.page !== pageCount) return []
  const splitX = page.width / 2,
    headings = units.filter(
      (unit) =>
        unit.source === 'REFERENCES' &&
        isPreservedReference(unit) &&
        unit.items.length === 1 &&
        isSinglePageUnit(unit, page.page) &&
        unit.fragments[0].rect.right < splitX
    )
  if (headings.length !== 1) return []
  const [heading] = headings,
    anchor = Number(heading.items[0].split(':')[1]),
    label = page.items[anchor],
    runs = page.items.flatMap((item, n) =>
      n > anchor && item.str.trim() ? [{ item, key: `${page.page}:${n}` }] : []
    ),
    division = runs.findIndex(({ item }) => item.transform[4] > splitX),
    left = runs.slice(0, division),
    right = runs.slice(division),
    h = runs[0]?.item.height,
    near = (a: number, b: number): boolean => Math.abs(a - b) < h * 0.035,
    sourceReferenceKeys = new Set(units.filter(isPreservedReference).flatMap((unit) => unit.items))
  if (
    division <= 0 ||
    !h ||
    !nativeHorizontalSourceItem(label) ||
    label.str !== heading.source ||
    runs[0].item.str !== '1.' ||
    label.height < h * 1.2 ||
    label.height > h * 1.5 ||
    !near(label.transform[4], left[0].item.transform[4]) ||
    left.some(
      ({ item, key }) => item.transform[4] + item.width >= splitX || !sourceReferenceKeys.has(key)
    ) ||
    right.some(
      ({ item }) => item.transform[4] <= splitX || item.transform[4] + item.width > page.width
    ) ||
    left.at(-1)!.item.transform[5] > page.height * 0.13 ||
    right[0].item.transform[5] < page.height * 0.9 ||
    page.height - right[0].item.transform[5] >= heading.fragments[0].rect.y ||
    runs.some(({ item }) => !nativeHorizontalSourceItem(item) || !near(item.height, h))
  )
    return []
  const records = (lane: typeof runs): (typeof runs)[] | undefined => {
    const rows: (typeof runs)[] = [],
      rail = lane[0].item.transform[4],
      font = lane[0].item.fontName
    for (const run of lane) {
      const { item } = run,
        current = rows.at(-1),
        previous = current?.at(-1)?.item
      if (previous && Math.abs(item.transform[5] - previous.transform[5]) < h * 0.01) {
        const overlap = previous.transform[4] + previous.width - item.transform[4]
        if (
          overlap > h * 0.05 &&
          (overlap > h * 0.08 ||
            !(
              (/^\d+$/u.test(previous.str) && /^[-–]$/u.test(item.str)) ||
              (/^[-–]$/u.test(previous.str) && /^\d+$/u.test(item.str)) ||
              /^\p{L}\p{M}$/u.test(item.str.normalize('NFD'))
            ))
        )
          return
        current!.push(run)
        continue
      }
      const pitch = previous ? previous.transform[5] - item.transform[5] : h * 1.215
      if (
        !near(item.transform[4], rail) ||
        item.fontName !== font ||
        pitch < h * 1.19 ||
        pitch > h * 1.25
      )
        return
      rows.push([run])
    }
    const result: (typeof runs)[] = []
    for (const row of rows) {
      const parts = row.map(({ item }) => item)
      const marker = /^[1-9]\d{0,2}\.$/u.test(parts[0].str)
        ? 1
        : /^[1-9]$/u.test(parts[0].str) &&
            /^\d$/u.test(parts[1]?.str ?? '') &&
            parts[2]?.str === '.'
          ? 3
          : 0
      if (marker) {
        const author = parts[marker]
        if (
          !author ||
          !/^\p{Lu}\.$/u.test(author.str) ||
          author.fontName !== font ||
          author.transform[4] - rail < h * 0.8 ||
          author.transform[4] - rail > h * 1.65
        )
          return
        result.push([])
      }
      if (!result.length) return
      result.at(-1)!.push(...row)
    }
    return result
  }
  const first = records(left),
    rest = records(right)
  if (!first || first.length < 6 || !rest || rest.length < 8) return []
  const all = [...first, ...rest]
  if (
    all.some((record, n) => {
      const text = record.map(({ item }) => item.str).join(' ')
      const number = /^((?:\d ?){1,3})\./u.exec(text)?.[1].replaceAll(' ', '')
      return (
        Number(number) !== n + 1 || !text.includes('"') || !/\((?:18|19|20)\d{2}\)\.$/u.test(text)
      )
    }) ||
    rest.slice(-4).some((record) => record.some(({ key }) => !sourceReferenceKeys.has(key)))
  )
    return []
  const wanted = new Map(right.map(({ key, item }) => [key, item.str])),
    owners = units.filter((unit) => unit.items.some((key) => wanted.has(key))),
    keys = owners.flatMap((unit) => unit.items)
  return keys.length === wanted.size &&
    new Set(keys).size === wanted.size &&
    owners.every(
      (unit) =>
        !unit.figure && unit.items.every((key, n) => wanted.get(key) === unit.originalStrings[n])
    )
    ? owners.filter((unit) => !unit.sourceOnly)
    : []
}

// Page-count metadata can hang entirely left of a centered References heading.
function nativeNumberedReferencePageCountWraps(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): LayoutUnit[] {
  return units.filter((wrap, index) => {
    const previous = units[index - 1],
      next = units[index + 1],
      page = pages[wrap.fragments[0]?.page - 1]
    if (
      !isUnclaimed(wrap) ||
      wrap.referenceBoundary ||
      wrap.risks.length ||
      wrap.items.length !== 1 ||
      wrap.fragments.length !== 1 ||
      !/^pages?, (?:to appear in|accepted by|in press in) \p{Lu}.*\.$/u.test(wrap.source) ||
      !page ||
      page.rotation ||
      ![previous, next].every(
        (unit) =>
          unit?.sourceOnly && unit.preserve === 'reference' && isSinglePageUnit(unit, page.page)
      ) ||
      !/, \d{1,3}$/u.test(previous.source)
    )
      return false
    const ordinal = (unit: LayoutUnit): number =>
      Number(/^([1-9]\d*)\. \p{Lu}\./u.exec(unit.source)?.[1])
    if (ordinal(next) !== ordinal(previous) + 1) return false
    const prior = nativeReferenceItems(previous, pages),
      first = prior[0],
      last = prior.at(-1),
      [line] = nativeReferenceItems(wrap, pages),
      [following] = nativeReferenceItems(next, pages)
    if (!first || !last || !line || !following) return false
    const [x, y] = first.transform.slice(4),
      size = first.height,
      indent = line.transform[4] - x,
      pitch = y - line.transform[5]
    return (
      nativeReferenceText([first, last, line, following]) &&
      line.str === wrap.source &&
      line.str === wrap.originalStrings[0] &&
      last.hasEOL === true &&
      line.hasEOL === true &&
      page.items.indexOf(last) + 1 === page.items.indexOf(line) &&
      page.items.indexOf(line) + 1 === page.items.indexOf(following) &&
      [last, line, following].every(
        (item) => item.fontName === first.fontName && item.height === size
      ) &&
      Math.abs(last.transform[5] - y) < size * 0.05 &&
      Math.abs(following.transform[4] - x) < size * 0.05 &&
      Math.abs(line.transform[5] - following.transform[5] - pitch) < size * 0.08 &&
      line.transform[4] + line.width < last.transform[4] + last.width &&
      indent > size &&
      indent < size * 2 &&
      pitch > size &&
      pitch < size * 1.5
    )
  })
}

// Math Reviews locators can occupy the hanging row of a numbered reference.
function nativeMathReviewReferenceLocators(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): LayoutUnit[] {
  const locator =
    /^(?:(?:No\. \d{1,4}, |(?:\d{1,4} )?\((?:18|19|20)\d{2}\), (?:no\. \d{1,4}, )?|no\. \d{1,4}, )?\d{1,6}(?:[-–]\d{1,6})?\. )?MR \d{5,8}$/u
  const ordinal = (item: PdfLayoutTextItem): number =>
    Number(/^([1-9]\d{0,2})\.(?: \p{Lu}|$)/u.exec(item.str)?.[1])
  return units.filter((wrap, index) => {
    const previous = units[index - 1],
      next = units[index + 1],
      page = pages[wrap.fragments[0]?.page - 1]
    if (
      !page ||
      page.rotation ||
      !isUnclaimed(wrap) ||
      wrap.referenceBoundary ||
      wrap.risks.length ||
      wrap.fragments.length !== 1 ||
      !locator.test(wrap.source) ||
      ![previous, next].every(
        (unit) =>
          unit?.sourceOnly &&
          unit.preserve === 'reference' &&
          unit.fragments.every((fragment) => fragment.page === page.page)
      )
    )
      return false
    const prior = nativeReferenceItems(previous, pages),
      last = prior.at(-1),
      closing = nativeReferenceItems(wrap, pages),
      [line] = closing,
      endOfLine = closing.at(-1),
      [following] = nativeReferenceItems(next, pages)
    if (!last || !line || !endOfLine || !following) return false
    const [x, y] = line.transform.slice(4),
      em = line.height,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.07,
      first = prior.find((item) => near(item.transform[5], last.transform[5])),
      start = page.items.indexOf(last),
      end = page.items.indexOf(following),
      pitch = last.transform[5] - y
    if (!first || ordinal(following) !== ordinal(first) + 1) return false
    const packet = page.items.slice(start + 1, end).filter((item) => item.str.trim())
    return (
      nativeReferenceText([first, last, ...closing, following]) &&
      closing.length === wrap.items.length &&
      packet.length === closing.length &&
      closing.every(
        (part, n) => part === packet[n] && near(part.transform[5], y) && near(part.height, em)
      ) &&
      near(last.height, em) &&
      (last.fontName === first.fontName || /^\d{1,4}$/u.test(last.str)) &&
      [first, following].every(
        (item) => item.fontName === endOfLine.fontName && near(item.height, em)
      ) &&
      [first, following].every(
        (item) => x - item.transform[4] > em && x - item.transform[4] < em * 2
      ) &&
      near(y - following.transform[5], pitch) &&
      pitch > em &&
      pitch < em * 1.5 &&
      last.transform[4] + last.width - first.transform[4] > page.width * 0.65 &&
      units
        .slice(0, index - 1)
        .some(
          (unit) =>
            unit.preserve === 'reference' &&
            /^References$/iu.test(unit.source) &&
            isSinglePageUnit(unit, page.page)
        )
    )
  })
}

// An indented locator can close its bracketed reference on the next native row.
function nativeAncillaryReferenceLocators(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): LayoutUnit[] {
  return units.filter((wrap, index) => {
    const entry = units[index - 1],
      preceding = units[index - 2],
      page = pages[wrap.fragments[0]?.page - 1]
    if (
      !page ||
      page.rotation ||
      !isUnclaimed(wrap) ||
      wrap.referenceBoundary ||
      wrap.risks.length ||
      wrap.items.length !== 1 ||
      wrap.fragments.length !== 1 ||
      !/^file at arXiv:\d{4}\.\d{4,5}(?:v\d+)?\.$/u.test(wrap.source) ||
      ![entry, preceding].every(
        (unit) =>
          unit?.sourceOnly && unit.preserve === 'reference' && isSinglePageUnit(unit, page.page)
      ) ||
      !/\bAvailable as an ancillary$/u.test(entry.source)
    )
      return false
    const ordinal = (unit: LayoutUnit): number =>
      Number(/^\[(\d+)\] \p{Lu}/u.exec(unit.source)?.[1])
    if (ordinal(entry) !== ordinal(preceding) + 1) return false
    const [before] = nativeReferenceItems(preceding, pages),
      [last] = nativeReferenceItems(entry, pages),
      [line] = nativeReferenceItems(wrap, pages)
    if (entry.items.length !== 1 || !before || !last || !line) return false
    const [x, y] = last.transform.slice(4),
      size = last.height,
      indent = line.transform[4] - x,
      pitch = y - line.transform[5],
      lineIndex = page.items.indexOf(line),
      eol = page.items[lineIndex + 1]
    return (
      nativeReferenceText([before, last, line]) &&
      last.str === entry.source &&
      line.str === wrap.source &&
      line.str === wrap.originalStrings[0] &&
      last.hasEOL === true &&
      (line.hasEOL === true || (eol?.str === '' && eol.hasEOL === true)) &&
      page.items.indexOf(last) + 1 === lineIndex &&
      [before, line].every((item) => item.fontName === last.fontName && item.height === size) &&
      Math.abs(before.transform[4] - x) < size * 0.05 &&
      Math.abs(before.transform[5] - y - pitch) < size * 0.08 &&
      line.transform[4] + line.width < x + last.width &&
      indent > size &&
      indent < size * 2 &&
      pitch > size &&
      pitch < size * 1.5
    )
  })
}

// A centered heading followed by closed citation-key records can leave their hanging rows unowned.
function nativeDatedKeyReferenceTails(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): LayoutUnit[] {
  const page = pages.at(-1)
  if (!page || page.page !== pageCount || page.rotation) return []
  const headings = units.filter(
    (unit) =>
      isPreservedReference(unit) &&
      unit.source === 'References' &&
      unit.items.length === 1 &&
      isSinglePageUnit(unit, page.page)
  )
  if (headings.length !== 1) return []
  const [title] = nativeReferenceItems(headings[0], pages)
  if (!title || !nativeHorizontalSourceItem(title)) return []
  const items = page.items.filter((item) => item.str.trim())
  const rows = nativeReferenceRows(items.slice(items.indexOf(title) + 1))
  if (!rows || rows.length < 8) return []
  const [affiliation, contact] = rows.slice(-2)
  const bibliography = rows.slice(0, -2)
  const [first] = bibliography[0]
  const [last] = bibliography.at(-1)!
  const [left, top] = first.transform.slice(4)
  const em = first.height
  const pitch = top - bibliography[1][0].transform[5]
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= em * 0.06
  if (
    Math.abs(title.transform[4] + title.width / 2 - page.width / 2) > em * 0.15 ||
    title.fontName === first.fontName ||
    title.height < em * 1.1 ||
    title.transform[5] - top < em * 1.6 ||
    title.transform[5] - top > em * 2.4 ||
    pitch < em ||
    pitch > em * 1.5 ||
    affiliation.length !== 1 ||
    !/^\p{Lu}[\p{L} .,&’'-]{8,100}$/u.test(affiliation[0].str) ||
    last.transform[5] - affiliation[0].transform[5] < pitch * 1.5 ||
    !near(affiliation[0].transform[4], contact[0].transform[4]) ||
    !near(affiliation[0].transform[5] - contact[0].transform[5], pitch) ||
    !/^Email address\s*:\s*\S+@\S+$/iu.test(contact.map((item) => item.str).join(' '))
  )
    return []

  const markers = new Set<string>()
  const hanging = new Set<PdfLayoutTextItem>()
  let open: string | undefined
  let hangingX: number | undefined
  for (const [index, row] of bibliography.entries()) {
    const lead = row[0]
    const marker = /^\[([\p{L}]{1,6}(\d{2})[a-z]?)\](?:\s|$)/u.exec(lead.str)
    const end = /(?:18|19|20)(\d{2})[a-z]?\.$/u.exec(row.at(-1)!.str)?.[1]
    if (!near(top - lead.transform[5], index * pitch) || row.some((item) => !near(item.height, em)))
      return []
    if (marker) {
      if (
        open ||
        markers.has(marker[1]) ||
        !near(lead.transform[4], left) ||
        lead.fontName !== first.fontName ||
        (end && end !== marker[2])
      )
        return []
      markers.add(marker[1])
      open = end ? undefined : marker[2]
    } else {
      hangingX ??= lead.transform[4]
      if (
        !open ||
        end !== open ||
        hangingX - left < em * 2 ||
        hangingX - left > em * 6 ||
        !near(lead.transform[4], hangingX)
      )
        return []
      open = undefined
      for (const item of row) hanging.add(item)
    }
  }
  if (open || markers.size < 4 || hanging.size < 2) return []

  const keys = new Set(
    page.items.flatMap((item, index) => (hanging.has(item) ? [page.page + ':' + index] : []))
  )
  const counts = new Map<string, number>()
  for (const unit of units)
    for (const key of unit.items) if (keys.has(key)) counts.set(key, (counts.get(key) ?? 0) + 1)
  return units.filter(
    (unit) =>
      isUnclaimed(unit) &&
      !unit.figure &&
      !unit.referenceBoundary &&
      unit.fragments.length === 1 &&
      unit.items.length > 0 &&
      unit.items.every((key) => counts.get(key) === 1)
  )
}

// A flush continuation can finish the journal name of a closed numbered record.
function nativeWrappedJournalContinuations(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): LayoutUnit[] {
  const page = pages.at(-1)
  if (!page || page.page !== pageCount || page.rotation) return []
  const onPage = (unit: LayoutUnit | undefined): unit is LayoutUnit =>
    !!unit &&
    unit.fragments.length > 0 &&
    unit.fragments.every((fragment) => fragment.page === page.page)
  const headings = units.filter(
    (unit) => onPage(unit) && unit.preserve === 'reference' && /^References$/iu.test(unit.source)
  )
  if (headings.length !== 1) return []
  const anchor = units.indexOf(headings[0])
  const matchesJournal = (wrap: LayoutUnit, index: number): boolean => {
    const entry = units[index - 1]
    if (
      !onPage(entry) ||
      entry.preserve !== 'reference' ||
      !/^\[[1-9]\d{0,2}\] \p{Lu}/u.test(entry.source) ||
      (wrap.items.length !== 2 && wrap.items.length !== 3)
    )
      return false
    const before = nativeReferenceItems(entry, pages)
    const closing = nativeReferenceItems(wrap, pages)
    const [marker] = before
    const journal = before.at(-1)
    const [nameTail, volume] = closing
    const publication = closing.at(-1)
    const styledVolume =
      closing.length === 3 &&
      /^\p{Lu}[\p{L} .]{3,25}$/u.test(nameTail.str) &&
      /^\d{1,4}$/u.test(volume.str) &&
      volume.fontName !== nameTail.fontName &&
      volume.fontName !== marker?.fontName &&
      /^\((?:18|19|20)\d{2}\), \d{1,6}[-–]\d{1,6}\.$/u.test(publication?.str ?? '')
    const fullLocator =
      publication &&
      /^, \d{1,4}\(\d{1,3}\):\d{1,6}[-–]\d{1,6}, (?:18|19|20)\d{2}\.$/u.test(publication.str)
    if (
      before.length < 2 ||
      !journal ||
      !publication ||
      (closing.length !== 2 && !styledVolume) ||
      !nativeReferenceText([...before, ...closing]) ||
      (!styledVolume && !/^\p{L}{2,24}$/u.test(nameTail.str)) ||
      (!styledVolume && !fullLocator && !/^, (?:18|19|20)\d{2}\.$/u.test(publication.str)) ||
      nameTail.fontName !== journal.fontName ||
      nameTail.fontName === marker.fontName ||
      publication.fontName !== marker.fontName ||
      !journal.hasEOL ||
      nameTail.hasEOL
    )
      return false
    const em = marker.height
    const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.06
    const [left, y] = marker.transform.slice(4)
    const indent = nameTail.transform[4] - left
    const pitch = y - nameTail.transform[5]
    const from = page.items.indexOf(marker)
    const until = page.items.indexOf(publication)
    const packet = page.items.slice(from, until + 1).filter((item) => item.str.trim())
    if (
      !before.every((item) => near(item.transform[5], y)) ||
      ![...before, ...closing].every((item) => near(item.height, em)) ||
      !closing.every(
        (part, index) =>
          near(part.transform[5], nameTail.transform[5]) &&
          (index === 0 ||
            Math.abs(
              part.transform[4] - closing[index - 1].transform[4] - closing[index - 1].width
            ) <
              em * (styledVolume ? 0.4 : 0.06))
      ) ||
      indent < em * (styledVolume ? 0.4 : 1) ||
      indent > em * (styledVolume ? 0.7 : 2) ||
      pitch < em * 1.15 ||
      pitch > em * 1.4 ||
      journal.transform[4] + journal.width - left < page.width * 0.5 ||
      packet.length !== before.length + closing.length ||
      [...before, ...closing].some((item, n) => item !== packet[n]) ||
      (!publication.hasEOL && !(page.items[until + 1]?.str === '' && page.items[until + 1]?.hasEOL))
    )
      return false
    // A complete volume/issue/pages/year locator and the next numbered
    // reference also prove the continuation when the journal appears once.
    const following = units[index + 1]
    const number = Number(/^\[([1-9]\d{0,2})\]/u.exec(entry.source)?.[1])
    const followingMarker =
      onPage(following) &&
      following.preserve === 'reference' &&
      following.source.startsWith(`[${number + 1}] `) &&
      nativeReferenceItems(following, pages)[0]
    if (
      followingMarker &&
      (fullLocator || styledVolume) &&
      /^\p{Lu}[\p{L} .’-]+$/u.test(journal.str) &&
      (journal.str.endsWith('-') ? /^\p{Ll}/u : /^\p{Lu}/u).test(nameTail.str) &&
      nativeReferenceText([followingMarker]) &&
      followingMarker.fontName === marker.fontName &&
      near(followingMarker.height, em) &&
      near(followingMarker.transform[4], left) &&
      near(nameTail.transform[5] - followingMarker.transform[5], pitch) &&
      page.items.slice(until + 1).find((item) => item.str.trim()) === followingMarker
    )
      return true
    if (styledVolume || index <= anchor + 2) return false
    const name = journal.str.endsWith('-')
      ? journal.str.slice(0, -1) + nameTail.str
      : journal.str + ' ' + nameTail.str
    return units
      .slice(anchor + 1, index - 1)
      .some(
        (peer) =>
          onPage(peer) &&
          peer.preserve === 'reference' &&
          /^\[[1-9]\d{0,2}\] \p{Lu}/u.test(peer.source) &&
          nativeReferenceItems(peer, pages).some(
            (item) =>
              item.str === name && item.fontName === nameTail.fontName && near(item.height, em)
          )
      )
  }
  return units.filter((wrap, index) => {
    if (
      index <= anchor + 1 ||
      !onPage(wrap) ||
      wrap.fragments.length !== 1 ||
      !isUnclaimed(wrap) ||
      wrap.referenceBoundary ||
      wrap.risks.length
    )
      return false
    if (matchesJournal(wrap, index)) return true
    if (index <= anchor + 2) return false
    if (
      !/^\p{Lu}[\p{L} .]{2,36},\s*Volume\s+\d{1,4},\s*\d{1,6}[-–]\d{1,6} \((?:19|20)\d{2}\)\.?$/u.test(
        wrap.source
      )
    )
      return false
    const [entry, journal, following] = [units[index - 2], units[index - 1], units[index + 1]]
    if (
      ![entry, journal, following].every((unit) => onPage(unit) && unit.sourceOnly) ||
      journal.preserve !== 'reference' ||
      !/[”"],\s*\p{Lu}\p{L}{2,19}$/u.test(journal.source)
    )
      return false
    const before = [...nativeReferenceItems(entry, pages), ...nativeReferenceItems(journal, pages)],
      closing = nativeReferenceItems(wrap, pages),
      [next] = nativeReferenceItems(following, pages),
      [marker] = before,
      last = before.at(-1)
    if (!marker || !last || !closing.length || !next) return false
    const number = (item: PdfLayoutTextItem): number =>
        Number(/^\[([1-9]\d*)\]$/u.exec(item.str)?.[1]),
      em = marker.height,
      [left, y] = marker.transform.slice(4),
      [line] = closing,
      pitch = y - line.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.08,
      firstIndex = page.items.indexOf(marker),
      nextIndex = page.items.indexOf(next),
      packet = [...before, ...closing, next]
    return (
      number(next) === number(marker) + 1 &&
      nativeReferenceText(packet) &&
      packet.every((part) => near(part.height, em)) &&
      closing.every(
        (part) => part.fontName === marker.fontName && near(part.transform[5], line.transform[5])
      ) &&
      next.fontName === marker.fontName &&
      before.every((part) => near(part.transform[5], y)) &&
      near(line.transform[4], left) &&
      near(next.transform[4], left) &&
      near(line.transform[5] - next.transform[5], pitch) &&
      pitch > em &&
      pitch < em * 1.5 &&
      last.transform[4] + last.width - left > page.width * 0.65 &&
      closing.at(-1)!.transform[4] + closing.at(-1)!.width - left < page.width * 0.45 &&
      packet.every(
        (part, n) => n === 0 || page.items.indexOf(part) > page.items.indexOf(packet[n - 1])
      ) &&
      page.items.slice(firstIndex, nextIndex + 1).filter((item) => item.str.trim()).length ===
        packet.length &&
      wrap.items.every((key) => units.filter((unit) => unit.items.includes(key)).length === 1)
    )
  })
}

// A compact numbered bibliography may fill the right column before a separate
// full-title bibliography. Validate the complete native records in both lanes.
function nativeCompactDecimalReferenceColumns(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): LayoutUnit[] {
  const owners: LayoutUnit[] = []
  const marker = /^([1-9]\d{0,2})\.$/u
  const recordEnd = /\b[A-Za-z]{0,5}\d+\s+\((?:18|19|20)\d{2}\)\.$/u
  const bookEnd =
    /\((?:\p{Lu}[\p{L}'’.-]* ){1,8}(?:Press|Publishing|Publishers), (?:18|19|20)\d{2}\)\.$/u
  const printedYear = /\(((?:18|19|20)\d{2})\)\.$/u
  const authorPrefix = (text: string): string | undefined => /^([^,]+),/u.exec(text)?.[1]
  for (const heading of units) {
    if (
      heading.preserve !== 'reference' ||
      !/^References$/iu.test(heading.source) ||
      heading.items.length !== 1 ||
      heading.fragments.length !== 1
    )
      continue
    const [fragment] = heading.fragments,
      page = pages[fragment.page - 1],
      next = pages[fragment.page],
      titleIndex = Number(heading.items[0].split(':')[1]),
      title = page?.items[titleIndex]
    if (
      !page ||
      !next ||
      page.rotation ||
      next.rotation ||
      fragment.rect.right >= page.width / 2 ||
      !nativeHorizontalSourceItem(title)
    )
      continue
    const expanded = units.find(
      (unit) =>
        unit.preserve === 'reference' &&
        /^(?:References with full titles|Full References)$/iu.test(unit.source) &&
        unit.fragments.length === 1 &&
        unit.fragments[0].page === next.page &&
        unit.fragments[0].rect.y < next.height * 0.15
    )
    if (!expanded) continue
    let entries = page.items.flatMap((item, index) =>
      index > titleIndex && item.str.trim() ? [{ item, key: `${page.page}:${index}` }] : []
    )
    const middle = page.width / 2,
      split = entries.findIndex(({ item }) => item.transform[4] > middle)
    if (split <= 0) continue
    const fullTitle = /^Full References$/iu.test(expanded.source)
    const boundedFullTitle = fullTitle && marker.test(entries[split].item.str)
    const paired = fullTitle && !boundedFullTitle
    const expandedRows = paired
      ? nativeReferenceRows(
          next.items
            .slice(Number(expanded.items.at(-1)!.split(':')[1]) + 1)
            .filter((item) => item.str.trim()),
          true
        )
      : undefined
    const detailed = expandedRows?.flatMap((row, index) => (marker.test(row[0].str) ? [index] : []))
    if (paired && (!expandedRows || !detailed || detailed[0] !== 0)) continue
    if (paired) {
      const offset = entries.slice(split).findIndex(({ item }) => marker.test(item.str))
      if (offset <= 0) continue
      const figureKeys = entries.slice(split, split + offset).map(({ key }) => key)
      const caption = units.find(
        (unit) =>
          isSinglePageUnit(unit, page.page) &&
          /^Fig(?:ure)?\.? [1-9]\d*[.:] /u.test(unit.source) &&
          terminal(unit.source) &&
          unit.items.length === figureKeys.length &&
          unit.items.every((key, index) => key === figureKeys[index])
      )
      if (!caption) continue
      const box = caption.fragments[0].rect,
        lead = entries[split + offset].item,
        gap = page.height - lead.transform[5] - box.bottom
      if (
        Math.abs(lead.transform[4] - box.x) >= lead.height * 0.15 ||
        gap <= 0 ||
        gap >= lead.height * 2
      )
        continue
      entries = [...entries.slice(0, split), ...entries.slice(split + offset)]
    }
    const left = entries.slice(0, split).map(({ item }) => item),
      right = entries.slice(split).map(({ item }) => item),
      font = left[0].height
    if (
      Math.abs(left[0].transform[4] - title.transform[4]) > font * 0.1 ||
      title.transform[5] - left[0].transform[5] < font ||
      title.transform[5] - left[0].transform[5] > font * 3 ||
      left.some((item) => item.transform[4] + item.width >= middle) ||
      right.some(
        (item) => item.transform[4] <= middle || item.transform[4] + item.width > page.width
      ) ||
      left.at(-1)!.transform[5] > page.height * 0.15 ||
      right[0].transform[5] < page.height * (paired ? 0.6 : 0.87)
    )
      continue
    const completeLane = (
      lane: PdfLayoutTextItem[],
      previous: number,
      minimum: number,
      matchesExpandedRecord?: (number: number, author: string, citation: string) => boolean
    ): number => {
      const rows = nativeReferenceRows(lane, true)
      if (!rows) return 0
      const margin = lane[0].transform[4],
        hang = rows[0][1]?.transform[4] ?? margin,
        starts = rows.flatMap((row, index) => (marker.test(row[0].str) ? [index] : []))
      if (
        starts.length < minimum ||
        starts[0] !== 0 ||
        hang - margin < font ||
        hang - margin > font * 3
      )
        return 0
      if (
        rows.some(([item, imprint], index) => {
          const gap = index ? rows[index - 1][0].transform[5] - item.transform[5] : font * 1.3
          const wrappedBookTitle =
            rows[index].length === 2 &&
            rows[index - 1]?.at(-1)?.fontName === item.fontName &&
            imprint.fontName === left[0].fontName &&
            bookEnd.test(imprint.str)
          return (
            (item.fontName !== left[0].fontName &&
              !/^\d{1,4}(?:[-–]\d{1,4})?$/u.test(item.str) &&
              !wrappedBookTitle) ||
            Math.abs(item.height - font) > font * 0.06 ||
            gap < font ||
            gap > font * 1.6 ||
            Math.abs(item.transform[4] - (marker.test(item.str) ? margin : hang)) > font * 0.12
          )
        })
      )
        return 0
      const valid = starts.every((start, index) => {
        const [label, author] = rows[start],
          record = rows
            .slice(start, starts[index + 1])
            .flat()
            .map((item) => item.str)
            .join(' ')
        const position = previous + index
        const detailIndex = detailed?.[position]
        const detail = detailIndex === undefined ? undefined : expandedRows?.[detailIndex]
        const imprint =
          detailIndex === undefined
            ? undefined
            : expandedRows
                ?.slice(detailIndex, detailed?.[position + 1])
                .flat()
                .map((item) => item.str)
                .join(' ')
        const year = printedYear.exec(record)?.[1]
        const authorName = authorPrefix(author?.str ?? '')
        const sameRecord =
          !!detail &&
          detail[0].str === label.str &&
          !!authorName &&
          authorName === authorPrefix(detail[1]?.str ?? '') &&
          !!year &&
          year === printedYear.exec(imprint ?? '')?.[1]
        return (
          Number(marker.exec(label.str)?.[1]) === previous + index + 1 &&
          !!author &&
          Math.abs(author.transform[4] - hang) < font * 0.12 &&
          (matchesExpandedRecord
            ? matchesExpandedRecord(position + 1, author.str, record)
            : /^\p{Lu}(?:[.-]|, (?=\p{Lu}))/u.test(author.str) &&
              (paired ? sameRecord : recordEnd.test(record) || bookEnd.test(record)))
        )
      })
      return valid ? starts.length : 0
    }
    const leftCount = boundedFullTitle ? 0 : completeLane(left, 0, 2)
    const rightCount = leftCount ? completeLane(right, leftCount, 3) : 0
    if (!rightCount) {
      if (paired) continue
      if (
        boundedFullTitle &&
        !nativeHorizontalSourceItem(next.items[Number(expanded.items[0].split(':')[1])])
      )
        continue
      // A locally protected lead and later record bound the missing run. The
      // separately protected expanded records identify each citation in it.
      const present = new Set(units.filter(isPreservedReference).flatMap((unit) => unit.items))
      const leftMarks = left.filter((item) => marker.test(item.str))
      const stop = entries.findIndex(
        ({ item, key }, index) => index > split && marker.test(item.str) && present.has(key)
      )
      if (
        leftMarks.length < 2 ||
        left[0] !== leftMarks[0] ||
        leftMarks.some((item, index) => Number(marker.exec(item.str)?.[1]) !== index + 1) ||
        !entries.slice(0, split).every(({ key }) => present.has(key)) ||
        stop < 0
      )
        continue
      const detailStart = Number(expanded.items.at(-1)!.split(':')[1])
      const copies = new Map<number, string>()
      let number = 0
      for (const unit of units) {
        if (
          !isPreservedReference(unit) ||
          unit.fragments.some((part) => part.page !== next.page) ||
          Number(unit.items[0].split(':')[1]) <= detailStart
        )
          continue
        const start = /^([1-9]\d{0,2})\.\s*(\p{Lu}.*)$/u.exec(unit.source)
        if (start) {
          const following = Number(start[1])
          if (following !== number + 1) break
          number = following
        }
        if (number)
          copies.set(number, (copies.get(number) ?? '') + ' ' + (start?.[2] ?? unit.source).trim())
      }
      const tightAuthor = (text: string): string | undefined =>
        authorPrefix(text)?.normalize('NFKC').replace(/\s+/gu, '')
      const recovered = completeLane(
        right.slice(0, stop - split),
        leftMarks.length,
        3,
        (n, author, citation) => {
          const detailed = copies.get(n)?.trim()
          const name = tightAuthor(author)
          const year = printedYear.exec(citation)?.[1]
          return (
            !!detailed &&
            !!name &&
            !!year &&
            name === tightAuthor(detailed) &&
            year === printedYear.exec(detailed)?.[1] &&
            recordEnd.test(citation)
          )
        }
      )
      if (
        !recovered ||
        Number(marker.exec(entries[stop].item.str)?.[1]) !== leftMarks.length + recovered + 1
      )
        continue
      entries = entries.slice(split, stop)
    } else if (paired && leftCount + rightCount !== detailed?.length) continue
    const wanted = new Map(entries.map(({ key, item }) => [key, item.str])),
      matched = units.filter((unit) => unit.items.some((key) => wanted.has(key))),
      keys = matched.flatMap((unit) => unit.items)
    if (
      keys.length === wanted.size &&
      new Set(keys).size === wanted.size &&
      matched.every((unit) =>
        unit.items.every((key, index) => wanted.get(key) === unit.originalStrings[index])
      )
    )
      owners.push(...matched.filter((unit) => !unit.sourceOnly))
  }
  return owners
}

// A headed bibliography on the last page with native text can cross the
// columns. Each column must independently contain whole bracketed records.
function nativeCompactBracketedReferenceContinuation(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): LayoutUnit[] {
  if (pages.length !== pageCount || pages.some((p, i) => p.page !== i + 1)) return []
  const pageIndex = pages.findLastIndex((p) => p.items.some((i) => i.str.trim())),
    page = pages[pageIndex]
  if (!page || page.rotation !== 0 || pages.length - pageIndex > 2) return []
  const middle = page.width / 2
  const candidates = units.filter(
    (u) =>
      u.preserve === 'reference' &&
      (u.source === 'References' || /^[1-9]\d?\. REFERENCES$/u.test(u.source)) &&
      u.items.length <= 2 &&
      isSinglePageUnit(u, page.page) &&
      u.fragments[0].rect.right < middle
  )
  const compactHeadings = candidates.filter((u) =>
    u.source === 'References'
      ? u.fragments[0].rect.y > page.height * 0.68
      : u.fragments[0].rect.y < page.height * 0.25
  )
  const legacyHeadings = compactHeadings.length
    ? compactHeadings
    : candidates.filter(
        (u) => u.source === 'References' && u.fragments[0].rect.y > page.height * 0.55
      )
  // A terminal numbered hanging bibliography can start higher in its left column.
  const dated = legacyHeadings.length === 0 && page.page === pageCount
  const headings = dated
    ? candidates.filter(
        (u) =>
          u.source === 'References' &&
          u.fragments[0].rect.y > page.height * 0.24 &&
          u.fragments[0].rect.y <= page.height * 0.55
      )
    : legacyHeadings
  if (headings.length !== 1) return []
  const numbered = headings[0].source !== 'References'
  const headingRuns = nativeReferenceItems(headings[0], pages)
  const title = headingRuns.at(-1)
  if (!title) return []
  const index = page.items.indexOf(title)
  if (index < 0) return []
  const packet = page.items.slice(index + 1).filter((i) => i.str.trim()),
    split = packet.findIndex((i) => i.transform[4] > middle),
    left = packet.slice(0, split),
    right = packet.slice(split),
    font = left[0]?.height,
    body = left[0]?.fontName
  if (
    split < 2 ||
    !right.length ||
    !font ||
    !body ||
    !nativeHorizontalSourceItem(title) ||
    (numbered
      ? headingRuns.length !== 2 ||
        title.str !== 'REFERENCES' ||
        !nativeHorizontalSourceItem(headingRuns[0]) ||
        `${headingRuns[0].str} ${title.str}` !== headings[0].source ||
        Math.abs(headingRuns[0].transform[5] - title.transform[5]) > font * 0.05 ||
        headingRuns[0].fontName !== title.fontName
      : headingRuns.length !== 1 || title.str !== 'References') ||
    title.fontName === body ||
    (numbered ? Math.abs(title.height - font) > font * 0.025 : title.height <= font * 1.05) ||
    title.transform[5] - left[0].transform[5] < font ||
    title.transform[5] - left[0].transform[5] > font * 2.4 ||
    page.height - right[0].transform[5] > page.height * 0.16 ||
    left.some((i) => i.transform[4] + i.width >= middle) ||
    right.some((i) => i.transform[4] <= middle) ||
    packet.some(
      (i) =>
        !nativeHorizontalSourceItem(i) ||
        i.height !== font ||
        i.transform[4] < 0 ||
        i.transform[4] + i.width > page.width
    )
  )
    return []
  const lanes = [left, right].map((items) => nativeOrderedRows(items, true))
  const publicationDate = /(?:\(|, )(?:19|20)\d{2}\)/u
  const journalEnd =
    /, [A-Z]?\d{1,5}(?:\(\d{1,4}\))?:[A-Z]?\d+(?:[–-][A-Z]?\d+)?, (?:19|20)\d{2}(?:\.$|, [^.!?]+https?:\/\/[^\s]+\s*\.$)/u
  const terminalJournalColumns =
    !numbered &&
    page.page === pageCount &&
    left.at(-1)!.transform[5] < page.height * 0.16 &&
    right[0].transform[5] > page.height * 0.9 &&
    Math.abs(left[0].transform[4] - title.transform[4] - font * 0.5) < font * 0.1
  const readLanes = (journal: boolean): boolean => {
    let number = 1
    return lanes.every((rows, lane) => {
      if (!rows || rows.length < 4) return false
      const indent = rows[0][0].transform[4],
        records: string[][] = []
      let hanging: number | undefined
      for (const [n, row] of rows.entries()) {
        const first = row[0],
          x = first.transform[4],
          bracket = /^\[(\d{1,3})\]\s+\p{Lu}/u.exec(first.str),
          gap = n ? rows[n - 1][0].transform[5] - first.transform[5] : font
        if (
          gap < font * 0.95 ||
          gap > font * (numbered && bracket ? 2.25 : 1.55) ||
          (!numbered &&
            !journal &&
            first.fontName !== body &&
            !/^(?:https?:|[a-z0-9._-]+[./])/iu.test(first.str))
        )
          return false
        if (bracket) {
          if (
            Number(bracket[1]) !== number++ ||
            first.fontName !== body ||
            Math.abs(x - indent) > font * 0.52
          )
            return false
          records.push([])
        } else {
          if (!records.length || x - indent < font || x - indent > font * 2.5) return false
          hanging ??= x
          if (Math.abs(x - hanging) > font * 0.05) return false
        }
        records.at(-1)!.push(row.map((i) => i.str).join(' '))
      }
      const completed = records.map((p) => p.join(' '))
      if (numbered)
        return (
          records.length >= 5 &&
          records.every((p) => p.length > 1) &&
          completed.every((text) => /\b(?:19|20)\d{2}\b/u.test(text) && terminal(text)) &&
          completed.some((text) => /\b(?:in Proc\.|IEEE|Ph\.D\.|(?:pp|vol)\.)/u.test(text))
        )
      if (journal) {
        const citations = completed.filter((text) => journalEnd.test(text))
        // Numbered explanations may occupy otherwise continuous journal lanes.
        return (
          records.length >= (lane ? 8 : 4) &&
          records.every((record) => record.length > 1) &&
          citations.length >= records.length * 0.75 &&
          completed.every(
            (text) =>
              journalEnd.test(text) ||
              (lane === 1 &&
                /^\[\d{1,3}\] (?:The|We|While|When|Although) \p{L}+/u.test(text) &&
                /\. \p{Lu}/u.test(text) &&
                terminal(text))
          )
        )
      }
      return (
        records.length >= (lane ? 5 : 2) &&
        records.every((p) => p.length > 1) &&
        completed.every((text) => publicationDate.test(text) || /https?:\/\//u.test(text)) &&
        completed.filter((text) => publicationDate.test(text)).length >= completed.length - 1 &&
        completed.some((text) => /\b10\.\d{4,9}\s*\//u.test(text))
      )
    })
  }
  const readPublicationYearLanes = (): boolean => {
    let ordinal = 1
    return lanes.every((rows, lane) => {
      if (!rows?.length) return false
      const indent = rows[0][0].transform[4]
      const starts = new Map<number, number>()
      const records: string[][] = []
      let hanging: number | undefined
      for (const [at, parts] of rows.entries()) {
        const first = parts[0],
          x = first.transform[4]
        const gap = at ? rows[at - 1][0].transform[5] - first.transform[5] : font * 1.14
        const bracket = /^\[([1-9]\d{0,2})\](?: (\p{Lu}.*))?$/u.exec(first.str)
        if (gap < font * 1.04 || gap > font * 1.28) return false
        if (bracket) {
          if (Number(bracket[1]) !== ordinal++ || first.fontName !== body) return false
          const key = bracket[1].length
          const start = starts.get(key) ?? x
          if (Math.abs(x - start) > font * 0.06 || Math.abs(x - indent) > font * 0.58) return false
          starts.set(key, start)
          if (!bracket[2] && (!parts[1] || !/^\p{Lu}/u.test(parts[1].str))) return false
          records.push([])
        } else {
          if (!records.length || x - indent < font * 1.45 || x - indent > font * 2.2) return false
          hanging ??= x
          if (Math.abs(x - hanging) > font * 0.06) return false
        }
        records.at(-1)!.push(parts.map((part) => part.str).join(' '))
      }
      const years = records.map((record) => {
        const text = record.join(' ')
        const year = /\. ((?:18|19|20)\d{2})\. \p{Lu}/u.exec(text)?.[1]
        return year && terminal(text) && record.length >= 2 ? { year, text } : undefined
      })
      return (
        records.length >= (lane ? 5 : 3) &&
        years.every((entry) => entry !== undefined) &&
        years.filter(({ year, text }) => text.includes(`(${year})`)).length >= records.length / 2
      )
    })
  }

  if (
    dated
      ? Math.abs(left[0].transform[4] - title.transform[4] - font * 0.5) > font * 0.1 ||
        right[0].transform[5] <= title.transform[5] + font * 4 ||
        !readPublicationYearLanes()
      : !(terminalJournalColumns && readLanes(true)) &&
        !(compactHeadings.length && readLanes(false))
  )
    return []
  const rightNative = new Set(right)
  const keys = new Set(
    page.items.flatMap((part, n) => (rightNative.has(part) ? [page.page + ':' + n] : []))
  )
  const owners = units.filter((u) => u.items.some((key) => keys.has(key)))
  const counts = new Map<string, number>()
  for (const owner of owners)
    for (const key of owner.items) counts.set(key, (counts.get(key) ?? 0) + 1)
  const writable = owners.filter(isUnclaimed)
  if (
    counts.size !== keys.size ||
    (dated && [...counts.values()].some((count) => count !== 1)) ||
    owners.some(
      (u) =>
        u.referenceBoundary ||
        u.figure ||
        u.fragments.some((f) => f.page !== page.page || f.rect.x <= middle) ||
        u.items.some(
          (k, i) =>
            !keys.has(k) ||
            (dated && page.items[Number(k.split(':')[1])]?.str !== u.originalStrings[i])
        )
    ) ||
    writable.some((u) => u.items.some((key) => counts.get(key) !== 1))
  )
    return []
  return writable
}

// A low left-hand heading can introduce compact references that continue above it on the right.
function nativeCompactAuthorDateContinuation(
  heading: LayoutUnit,
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): string[] {
  if (
    !isPreservedReference(heading) ||
    !/^(?:References|Bibliography)$/iu.test(heading.source) ||
    heading.items.length !== 1 ||
    heading.fragments.length !== 1
  )
    return []
  const fragment = heading.fragments[0],
    page = pages[fragment.page - 1],
    index = Number(heading.items[0].split(':')[1]),
    title = page?.items[index]
  if (
    !page ||
    page.page !== fragment.page ||
    page.rotation !== 0 ||
    !title ||
    title.str !== heading.source ||
    !nativeHorizontalSourceItem(title) ||
    title.transform[5] > page.height * 0.2 ||
    title.transform[4] + title.width > page.width / 2
  )
    return []
  // A lower right column can start inside the page midpoint after a full-width figure.
  const middle = page.width / 2,
    after = page.items.slice(index + 1),
    rightAt = after.findIndex(
      (part) =>
        part.str.trim() &&
        (part.transform[4] > middle ||
          (page.page === pageCount &&
            part.transform[4] >= middle - part.height &&
            part.transform[5] > title.transform[5] + part.height * 4 &&
            part.transform[5] < page.height / 2))
    ),
    rightStart = after[rightAt],
    font = rightStart?.height,
    insetRail = rightStart?.transform[4] <= middle
  if (
    !font ||
    title.fontName === rightStart.fontName ||
    rightStart.transform[5] <= title.transform[5] + font * 3
  )
    return []
  const left = after.slice(0, rightAt).filter((part) => part.str.trim())
  if (
    !left.length ||
    Math.abs(title.transform[4] - left[0].transform[4] + (insetRail ? 0 : font * 0.5)) >
      font * 0.2 ||
    (insetRail && (title.height < font * 1.1 || left.at(-1)!.transform[5] > page.height * 0.08))
  )
    return []
  // The continuation may have an independent colophon. Require definite outdent and vertical gap.
  const rightEnd = after.findIndex(
    (part, at) =>
      at > rightAt && part.str.trim() && part.transform[4] < rightStart.transform[4] - font * 0.3
  )
  const right = after
    .slice(rightAt, rightEnd < 0 ? undefined : rightEnd)
    .filter((part) => part.str.trim())
  if (
    rightEnd >= 0 &&
    !(insetRail && after.slice(rightEnd).every((part) => part.transform[5] < page.height * 0.05)) &&
    (after[rightEnd].transform[4] < rightStart.transform[4] - font ||
      right.at(-1)!.transform[5] - after[rightEnd].transform[5] <= font * 2)
  )
    return []
  const rightItems = new Set(right)
  const domain = nativeProseProofDomain(right)
  if (
    !domain ||
    page.items.some(
      (part) => part.str.trim() && !rightItems.has(part) && nativeProseRowOverlap(part, domain)
    )
  )
    return []
  const records = (items: PdfLayoutTextItem[], edge: number): string[] => {
    // A grave accent can overprint the first letter of the second run of a citation.
    const rows = nativeReferenceRows(items, true, insetRail)
    if (!rows?.length) return []
    const x = rows[0][0].transform[4]
    const entries: string[] = []
    for (const [at, row] of rows.entries()) {
      const indent = row[0].transform[4] - x
      const gap = at ? rows[at - 1][0].transform[5] - row[0].transform[5] : font
      if (
        gap < font * 0.9 ||
        gap > font * 1.5 ||
        (!row.at(-1)!.hasEOL && !(insetRail && at === rows.length - 1)) ||
        row.some(
          (part) =>
            part.fontName !== rightStart.fontName ||
            Math.abs(part.height - font) > font * 0.03 ||
            part.transform[4] < x - font * 0.05 ||
            part.transform[4] + part.width > edge
        )
      )
        return []
      const text = row.map((part) => part.str).join(' ')
      if (Math.abs(indent) < font * 0.05) entries.push(text)
      else if (
        entries.length &&
        (insetRail
          ? Math.abs(indent - font) < font * 0.06
          : indent > font * 0.35 && indent < font * 0.7)
      )
        entries[entries.length - 1] += ' ' + text
      else return []
    }
    return entries.every(
      (entry) =>
        /^\p{Lu}[\p{L}’'-]+ (?:[\p{Lu}][\p{L}-]+ )?[A-Z]\./u.test(entry) &&
        (/[,.] (?:19|20)\d{2}[a-z]?, (?:arXiv:\d{4}\.\d{4,5}|.+(?:, [A-Z]?\d+[.]?| submitted))$/u.test(
          entry
        ) ||
          (insetRail &&
            edge < middle &&
            /[,.] (?:19|20)\d{2}[a-z]?, in .+, pp?\. \d+(?:[–-]\d+)?[.]?$/u.test(entry)))
    )
      ? entries
      : []
  }
  const leftRecords = records(left, insetRail ? rightStart.transform[4] - font * 0.8 : middle),
    rightRecords = records(right, page.width)
  if (
    leftRecords.length < 3 ||
    rightRecords.length < 4 ||
    (insetRail &&
      !rightRecords.every((record) =>
        /, (?:19|20)\d{2}[a-z]?, [\p{L}.& ]+, \d+, [A-Z]?\d+[.]?$/u.test(record)
      )) ||
    !rightRecords.some((record) => right.some((part) => part.str === record)) ||
    rightRecords[0][0] <= leftRecords.at(-1)![0]
  )
    return []
  return after.flatMap((part, at) =>
    rightItems.has(part) ? [`${page.page}:${index + at + 1}`] : []
  )
}

// A terminal bibliography can end with a separate typesetting credit. The
// smaller right-hand records can start above the established left heading.
function nativeTerminalAuthorDateBeforeColophon(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): string[] {
  const page = pages.at(-1)
  if (!page || page.rotation || page.page !== pageCount) return []
  const middle = page.width / 2
  const headings = units.filter(
    (unit) =>
      isPreservedReference(unit) &&
      /^(?:references|bibliography)$/iu.test(unit.source) &&
      unit.items.length === 1 &&
      isSinglePageUnit(unit, page.page) &&
      unit.fragments[0].rect.right < middle
  )
  if (headings.length !== 1) return []
  const heading = headings[0]
  const anchor = Number(heading.items[0].split(':')[1])
  const title = page.items[anchor]
  if (!nativeHorizontalSourceItem(title)) return []
  const packet = page.items.flatMap((item, index) =>
    index > anchor && item.str.trim() ? [{ item, key: `${page.page}:${index}` }] : []
  )
  const turn = packet.findIndex(({ item }) => item.transform[4] >= middle)
  const colophon = packet.findIndex(
    ({ item }, i) =>
      i > turn && /^This (?:paper|article) (?:has been|was) typeset\b/iu.test(item.str)
  )
  const compact = colophon - turn === 3
  if (turn < 4 || (!compact && colophon - turn < 6)) return []
  const left = packet.slice(0, turn)
  const right = packet.slice(turn, colophon)
  const [start, last, credit] = [right[0].item, right.at(-1)!.item, packet[colophon].item]
  const [x, top] = start.transform.slice(4)
  const em = start.height
  const leftStart = left[0].item
  const leftTail = left.findLast(
    ({ item }) => Math.abs(item.transform[4] - leftStart.transform[4]) < em * 0.05
  )!.item
  const preserved = new Set(units.filter(isPreservedReference).flatMap((unit) => unit.items))
  if (
    title.height < em * 1.05 ||
    title.fontName === start.fontName ||
    Math.abs(title.transform[4] - leftStart.transform[4]) > em * 0.05 ||
    title.transform[5] - leftStart.transform[5] < em * 1.2 ||
    title.transform[5] - leftStart.transform[5] > em * 2.4 ||
    leftStart.fontName !== start.fontName ||
    left.at(-1)!.item.transform[5] > page.height * 0.12 ||
    !left.every(({ key }) => preserved.has(key)) ||
    x - middle > em * 2 ||
    top < page.height * 0.85 ||
    top - title.transform[5] < em * 5 ||
    !nativeHorizontalSourceItem(credit) ||
    Math.abs(credit.transform[4] - x) > em * 0.05 ||
    last.transform[5] - credit.transform[5] < em * 2.4
  )
    return []
  const items = right.map(({ item }) => item)
  const domain = nativeProseProofDomain(items)
  const owned = new Set(items)
  if (
    !domain ||
    !nativeReferenceText(items) ||
    page.items.some(
      (item) => item.str.trim() && !owned.has(item) && nativeProseRowOverlap(item, domain)
    )
  )
    return []
  const rows = [...Map.groupBy(items, (item) => item.transform[5]).values()]
  const records: string[] = []
  let indent: number | undefined
  for (const [at, row] of rows.entries()) {
    const [first, suffix] = row
    const offset = first.transform[4] - x
    const pitch = at ? rows[at - 1][0].transform[5] - first.transform[5] : em * 1.25
    if (
      Math.abs(pitch - em * 1.25) > em * 0.08 ||
      row.length > 2 ||
      !row.at(-1)!.hasEOL ||
      row.some(
        (item) =>
          item.fontName !== start.fontName ||
          Math.abs(item.height - em) > em * 0.02 ||
          item.transform[4] + item.width > page.width
      ) ||
      (suffix &&
        (first.hasEOL ||
          !/\p{L}[´¨]$/u.test(first.str) ||
          !/^\p{Ll}/u.test(suffix.str) ||
          Math.abs(suffix.transform[4] - first.transform[4] - first.width) > em * 0.6))
    )
      return []
    const source = row.map((item) => item.str).join('')
    if (Math.abs(offset) < em * 0.05) records.push(source)
    else {
      if (!records.length || offset < em || offset > em * 2.2) return []
      indent ??= offset
      if (Math.abs(offset - indent) > em * 0.05) return []
      records[records.length - 1] += ' ' + source
    }
  }
  const author = /^\p{Lu}[\p{L}’'.-]*(?: [\p{L}’'.-]+){0,3} (?:\p{Lu}\. ?){1,4}(?:,|et al\.,)/u
  const publication = /, (?:18|19|20)\d{2}[a-z]?, [\p{L}&., ]+, \d{1,5}, [A-Z]?\d{1,9}\.?$/u
  if (compact) {
    const consecutive = /^(.+?,) .+, ((?:18|19|20)\d{2})b, /u.exec(records[0] ?? '')
    const preceding = /^(.+?,) .+, ((?:18|19|20)\d{2})a, /u.exec(leftTail.str)
    return records.length === 2 &&
      indent !== undefined &&
      preceding &&
      consecutive &&
      preceding[1] === consecutive[1] &&
      preceding[2] === consecutive[2] &&
      author.test(records[0]) &&
      author.test(records[1]) &&
      publication.test(records[0]) &&
      /, (?:18|19|20)\d{2}[a-z]?, arXiv e-prints, p\. arXiv:\d{4}\.\d{4,5}(?:v\d+)?$/u.test(
        records[1]
      ) &&
      records[1][0] > records[0][0]
      ? right.map(({ key }) => key)
      : []
  }
  return records.length >= 4 &&
    indent !== undefined &&
    records[0][0] >= leftTail.str[0] &&
    records.every((record) => author.test(record) && publication.test(record))
    ? right.map(({ key }) => key)
    : []
}

// A short journal-reference tail can wrap from the foot of the left column
// to the top of a right rail that starts just before the page midpoint.
function nativeTerminalJournalReferenceKeys(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): string[] {
  const page = pages.at(-1)
  if (!page || page.rotation || page.page !== pageCount) return []
  const middle = page.width / 2
  const headings = units.filter(
    (unit) =>
      unit.preserve === 'reference' &&
      /^(?:references|bibliography)$/iu.test(unit.source) &&
      unit.items.length === 1 &&
      isSinglePageUnit(unit, page.page) &&
      unit.fragments[0].rect.right < middle
  )
  if (headings.length !== 1) return []
  const heading = headings[0],
    anchor = Number(heading.items[0].split(':')[1]),
    title = page.items[anchor]
  if (!nativeHorizontalSourceItem(title)) return []
  const entries = page.items.flatMap((item, index) =>
    index > anchor && item.str.trim() ? [{ item, key: `${page.page}:${index}` }] : []
  )
  const body = entries.filter(({ item }) => item.transform[5] >= page.height * 0.05)
  const turn = body.findIndex(
    ({ item }) =>
      item.transform[4] >= middle - item.height * 0.2 &&
      item.transform[5] > Math.max(page.height * 0.85, title.transform[5] + item.height)
  )
  if (turn < 2 || body.length - turn < 2) return []
  const left = body.slice(turn - 2, turn),
    right = body.slice(turn),
    font = right[0].item.height,
    rail = right[0].item.transform[4]
  const citation = /^\p{Lu}[\p{L}’'.-]+ (?:\p{Lu}\.){1,3}, .+$/u
  const journalLocator =
    /(?:, |\. )(?:18|19|20)\d{2}[a-z]?,? [\p{L}][\p{L} .]+, \d{1,5}, [A-Z]?\d{1,9}(?:[–-]\d{1,9})?\.$/u
  const closed = (lane: typeof body, x: number, edge: number): boolean =>
    nativeReferenceRows(lane.map(({ item }) => item))?.length === lane.length &&
    lane.every(({ item }, index) => {
      const [itemX, y] = item.transform.slice(4)
      const gap = index ? lane[index - 1].item.transform[5] - y : font * 1.25
      return (
        item.fontName === right[0].item.fontName &&
        Math.abs(item.height - font) < font * 0.03 &&
        Math.abs(itemX - x) < font * 0.08 &&
        itemX + item.width < edge &&
        item.hasEOL &&
        gap > font * 1.1 &&
        gap < font * 1.4 &&
        citation.test(item.str) &&
        journalLocator.test(item.str)
      )
    })
  const preservedKeys = new Set(
    units.filter((unit) => unit.preserve === 'reference').flatMap((unit) => unit.items)
  )
  if (
    rail > middle + page.width * 0.08 ||
    right.some(({ item }) => item.transform[5] < page.height * 0.8) ||
    left.at(-1)!.item.transform[5] > page.height * 0.1 ||
    !left.every(({ key }) => preservedKeys.has(key)) ||
    !closed(left, title.transform[4], rail) ||
    !closed(right, rail, page.width)
  )
    return []
  return right.map(({ key }) => key)
}

// Faux bold can paint the bibliography heading and journal volumes four times.
function nativeOverprintedReferenceSpan(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): LayoutUnit[] {
  const page = pages.at(-1)
  if (!page || page.page !== pageCount || page.rotation !== 0) return []
  const entries = page.items.flatMap((item, index) => (item.str.trim() ? [{ item, index }] : []))
  const at = entries.findIndex(({ item }) => /^(?:References|Bibliography)$/u.test(item.str))
  if (at < 0) return []
  const heading = entries.slice(at, at + 4).map(({ item }) => item)
  const [title] = heading,
    em = title.height,
    middle = page.width / 2
  const x = (item: PdfLayoutTextItem): number => item.transform[4]
  const y = (item: PdfLayoutTextItem): number => item.transform[5]
  const near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.05
  const sharesFace = (item: PdfLayoutTextItem): boolean =>
    item.fontName === title.fontName && near(item.height, em)
  const corners = new Set(heading.map((item) => `${x(item)}:${y(item)}`))
  if (
    heading.length !== 4 ||
    corners.size !== 4 ||
    new Set(heading.map(x)).size !== 2 ||
    new Set(heading.map(y)).size !== 2 ||
    heading.some(
      (item) =>
        item.str !== title.str ||
        !sharesFace(item) ||
        !near(item.width, title.width) ||
        !near(x(item), x(title)) ||
        !near(y(item), y(title))
    ) ||
    heading.slice(0, 3).some((item) => item.hasEOL) ||
    !heading[3].hasEOL ||
    x(title) < middle ||
    x(title) > middle + em * 2
  )
    return []
  const packet = entries.slice(at + 4).map(({ item }) => item)
  if (
    packet.length < 16 ||
    packet.length > 1000 ||
    !nativeReferenceText([...heading, ...packet]) ||
    packet.some(
      (item) => !sharesFace(item) || x(item) <= x(title) || x(item) + item.width > page.width
    )
  )
    return []
  const rows: PdfLayoutTextItem[][] = []
  for (const item of packet) {
    const last = rows.at(-1)
    if (last && near(y(last[0]), y(item))) last.push(item)
    else rows.push([item])
  }
  const markerRail = x(rows[0][0]),
    bodyRail = x(rows[0][1] ?? rows[0][0])
  if (
    markerRail - x(title) > em * 1.2 ||
    bodyRail - markerRail < em ||
    bodyRail - markerRail > em * 3
  )
    return []
  let prior = title,
    closed = true,
    number = 0,
    hasVolume = false
  for (const [index, row] of rows.entries()) {
    const [first, second] = row,
      pitch = y(prior) - y(first)
    if (pitch < em || pitch > em * 1.25 || (index < rows.length - 1 && !row.at(-1)!.hasEOL))
      return []
    prior = first
    if (near(x(first), markerRail)) {
      if (
        !closed ||
        first.str !== `${++number}.` ||
        !second ||
        !near(x(second), bodyRail) ||
        !/^\p{Lu}\.(?:[ -]|\p{Lu})/u.test(second.str + ' ')
      )
        return []
      closed = false
      hasVolume = false
    } else if (closed || !near(x(first), bodyRail)) return []
    hasVolume ||= row.some((item, n) => {
      const next = row[n + 1],
        suffix = row[n + 2]
      return (
        /^\d{1,4}$/u.test(item.str) &&
        next?.str === item.str &&
        suffix?.str.startsWith(item.str + ',') &&
        near(x(item), x(next)) &&
        near(x(item), x(suffix)) &&
        near(item.width, next.width) &&
        x(item) !== x(next) &&
        y(item) === y(next) &&
        y(item) !== y(suffix)
      )
    })
    closed = /\((?:18|19|20)\d{2}\)\.$/u.test(row.at(-1)!.str)
    if (closed && !hasVolume) return []
  }
  if (!closed || number < 3) return []
  const keys = new Set(entries.slice(at).map(({ index }) => `${page.page}:${index}`))
  const owners = units.filter((unit) => unit.items.some((key) => keys.has(key)))
  const owned = owners.flatMap((unit) => unit.items)
  return owned.length === keys.size &&
    new Set(owned).size === keys.size &&
    owned.every((key) => keys.has(key)) &&
    owners.every((unit) => !unit.figure)
    ? owners
    : []
}

// An explicit native References heading can share a grouped owner with its
// first entry. Keep that complete owner and the closed hanging span intact;
// neither an author-shaped paragraph nor an unbounded suffix establishes it.
function nativeHeadedReferenceSpan(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  pageCount: number | undefined
): LayoutUnit[] {
  const native = (u: LayoutUnit): PdfLayoutTextItem[] => nativeReferenceItems(u, pages)
  const footer = (u: LayoutUnit): boolean =>
    u.fragments.length === 1 &&
    /^\d+$/u.test(u.source) &&
    !!pages[u.fragments[0].page - 1] &&
    u.fragments[0].rect.y > pages[u.fragments[0].page - 1].height * 0.9 &&
    Math.abs(
      (u.fragments[0].rect.x + u.fragments[0].rect.right) / 2 -
        pages[u.fragments[0].page - 1].width / 2
    ) < u.fragments[0].rect.font
  const ownership = new Map<string, number>()
  for (const unit of units)
    for (const key of unit.items) ownership.set(key, (ownership.get(key) ?? 0) + 1)
  const passes: LayoutUnit[][] = []
  for (const [index, unit] of units.entries()) {
    if (unit.preserve === 'reference' || unit.fragments.length !== 1) continue
    const items = native(unit),
      title = items[0],
      first = items[1],
      start = unit.fragments[0]
    if (
      !title ||
      !first ||
      !/^(?:References|Bibliography)$/u.test(title.str) ||
      !nativeReferenceText(items) ||
      title.fontName === first.fontName ||
      Math.abs(title.height - first.height) > title.height * 0.02 ||
      Math.abs(title.transform[4] - first.transform[4]) > title.height * 0.05 ||
      title.transform[5] - first.transform[5] < title.height ||
      title.transform[5] - first.transform[5] > title.height * 1.6
    )
      continue
    const page = pages[start.page - 1]
    if (
      page &&
      page.page === pageCount &&
      pages.length === pageCount &&
      !page.rotation &&
      !unit.figure &&
      !unit.referenceBoundary &&
      unit.items.every((key) => ownership.get(key) === 1) &&
      nativeTerminalHeadedReferenceOwner(unit, items, page)
    ) {
      passes.push([unit])
      continue
    }
    const end = units.findIndex((candidate, n) => {
      if (
        n <= index ||
        n - index > 256 ||
        candidate.fragments.length !== 1 ||
        candidate.risks.length ||
        candidate.kind !== 'heading-candidate'
      )
        return false
      const a = native(candidate),
        r = candidate.fragments[0],
        p = pages[r.page - 1]
      return (
        !!p &&
        r.page > start.page &&
        r.page <= start.page + 8 &&
        r.rect.y < p.height * 0.16 &&
        a.length === 1 &&
        /^[\p{Lu}][\p{L} ]{3,70}$/u.test(candidate.source) &&
        a[0].fontName === title.fontName &&
        Math.abs(a[0].height - title.height) < title.height * 0.02 &&
        Math.abs(a[0].transform[4] - title.transform[4]) < title.height * 0.05 &&
        nativeReferenceText(a) &&
        p.items
          .filter((i) => i.str.trim())
          .every((i) => i === a[0] || i.transform[5] < a[0].transform[5] - title.height * 0.5)
      )
    })
    if (end < 0) continue
    const boundary = units[end],
      body = units[end + 1]
    if (
      !body ||
      body.fragments.length !== 1 ||
      body.kind !== 'prose-candidate' ||
      body.risks.length ||
      body.fragments[0].page !== boundary.fragments[0].page ||
      wordCount(body.source) < 40 ||
      !terminal(body.source)
    )
      continue
    const bodyItems = native(body),
      b = body.fragments[0],
      h = boundary.fragments[0]
    if (
      !nativeReferenceText(bodyItems) ||
      bodyItems.some(
        (i) =>
          i.fontName !== first.fontName || Math.abs(i.height - first.height) > first.height * 0.02
      ) ||
      b.rect.y - h.rect.bottom < first.height * 0.5 ||
      b.rect.y - h.rect.bottom > first.height * 3 ||
      b.rect.right - b.rect.x < pages[b.page - 1].width * 0.5 ||
      b.rect.x < title.transform[4] - first.height * 0.05 ||
      b.rect.x > title.transform[4] + first.height * 4
    )
      continue
    const span = units.slice(index, end).filter((u) => !footer(u)),
      packet = span.flatMap(native),
      keys = new Set(span.flatMap((u) => u.items))
    if (
      span.length < 6 ||
      packet.length > 4096 ||
      packet.length !== keys.size ||
      !nativeReferenceText(packet) ||
      span.some((u) => u.items.some((k) => ownership.get(k) !== 1))
    )
      continue
    let valid = true,
      starts = 0,
      wraps = 0
    for (const page of pages.slice(start.page - 1, h.page - 1)) {
      const owned = span
        .flatMap((u) => u.items)
        .filter((k) => k.startsWith(page.page + ':'))
        .map((k) => Number(k.split(':')[1]))
        .sort((a, b) => a - b)
      const text = owned.map((n) => page.items[n]),
        rows = nativeReferenceRows(text),
        domain = nativeProseProofDomain(text)
      if (
        !owned.length ||
        !rows ||
        !domain ||
        domain.x < 0 ||
        domain.y < 0 ||
        domain.right > page.width ||
        domain.bottom > page.height ||
        page.items.some(
          (i, n) =>
            i.str.trim() && !keys.has(page.page + ':' + n) && nativeTextOverlapsProof(i, domain)
        ) ||
        page.items
          .slice(owned[0], owned.at(-1)! + 1)
          .some((i, n) => i.str.trim() && !keys.has(page.page + ':' + (owned[0] + n)))
      ) {
        valid = false
        break
      }
      for (const row of rows) {
        if (row[0] === title) {
          if (row.length !== 1) valid = false
          continue
        }
        const x = row[0].transform[4],
          left = title.transform[4],
          delta = x - left
        if (
          delta < -first.height * 0.05 ||
          row.some(
            (i) =>
              Math.abs(i.height - first.height) > first.height * 0.02 ||
              i.fontName === title.fontName
          )
        ) {
          valid = false
          break
        }
        if (Math.abs(delta) < first.height * 0.05) starts++
        else if (delta > first.height && delta < first.height * 3) wraps++
        else {
          valid = false
          break
        }
      }
    }
    if (valid && starts >= 3 && wraps >= 3) passes.push(span)
  }
  return passes.length === 1 ? passes[0] : []
}

// A flush bibliography in one owner needs a complete terminal text span and
// repeated citation evidence, since a heading can also introduce ordinary prose.
function nativeTerminalHeadedReferenceOwner(
  unit: LayoutUnit,
  items: PdfLayoutTextItem[],
  page: PdfLayoutPage
): boolean {
  const [title, first] = items,
    em = title.height,
    left = title.transform[4],
    headingIndex = Number(unit.items[0].split(':')[1]),
    suffix = page.items.slice(headingIndex).filter((item) => item.str.trim()),
    folio = suffix.pop()
  if (
    !folio ||
    folio.str !== String(page.page) ||
    folio.transform[5] > page.height * 0.08 ||
    Math.abs(folio.transform[4] - left) > em * 0.05 ||
    folio.fontName !== first.fontName ||
    suffix.length !== items.length ||
    suffix.some((item, index) => item !== items[index])
  )
    return false
  const rows = nativeReferenceRows(items)
  if (!rows || rows.length < 7 || rows[0].length !== 1) return false
  let named = 0,
    dated = 0,
    linked = 0
  for (const [index, row] of rows.slice(1).entries()) {
    const pitch = rows[index][0].transform[5] - row[0].transform[5],
      text = row.map((item) => item.str).join(' ')
    if (
      pitch < em ||
      pitch > em * 1.6 ||
      Math.abs(row[0].transform[4] - left) > em * 0.05 ||
      row.some(
        (item) =>
          Math.abs(item.height - em) > em * 0.06 ||
          item.fontName === title.fontName ||
          item.transform[4] + item.width > page.width
      )
    )
      return false
    if (/^(?:\p{Lu}\. *){1,4}\p{Lu}[\p{L}\p{M}’'-]+(?:,| )/u.test(text)) named++
    if (/\((?:19|20)\d{2}\)/u.test(text)) dated++
    if (/https?:\/\//u.test(text)) linked++
  }
  return named >= 4 && dated >= 4 && linked >= 2
}

export const letterSpacedReferenceHeading = /^R +e +f +e +r +e +n +c +e +s$/iu

// A proved full-page centered heading is not the beginning of a right column.
// Keep both its original Source and the exemption for prose above the heading.
export function nativeCenteredReferenceHeading(
  heading: LayoutUnit,
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): boolean {
  if (
    heading.items.length !== 1 ||
    heading.fragments.length !== 1 ||
    heading.originalStrings.length !== 1
  )
    return false
  const page = pages[heading.fragments[0].page - 1],
    items = nativeReferenceItems(heading, pages),
    item = items[0],
    evidence = page?.nativeReferenceEvidence
  if (
    !page ||
    page.rotation !== 0 ||
    !item ||
    item.str !== heading.source ||
    item.str !== heading.originalStrings[0] ||
    !nativeReferenceText(items) ||
    units.filter((unit) => unit.items.includes(heading.items[0])).length !== 1
  )
    return false
  const [x, y] = item.transform.slice(4)
  if (!Number.isFinite(page.width) || page.width <= 0 || x < 0 || x + item.width > page.width)
    return false
  const centerOffset = Math.abs(x + item.width / 2 - page.width / 2)
  if (
    centerOffset < item.height * 0.05 &&
    (item.str === 'REFERENCES' || letterSpacedReferenceHeading.test(item.str))
  ) {
    const index = Number(heading.items[0].split(':')[1])
    const below = page.items
      .slice(index + 1)
      .filter((next) => next.str.trim() && next.transform[5] < y - item.height * 0.5)
    if (letterSpacedReferenceHeading.test(item.str)) {
      const first = below[0]
      if (!first || y - first.transform[5] > item.height * 3) return false
      const labels = below.filter(
        (part) =>
          Math.abs(part.transform[4] - first.transform[4]) < item.height * 0.1 &&
          /^\[[A-Z][A-Za-z]+\d{2}[a-z]?\]$/u.test(part.str)
      )
      return labels[0] === first && labels.length >= 3 && nativeReferenceText(labels)
    }
    // Both lanes can wrap the year onto a hanging row before their publication locator.
    const middle = page.width / 2
    const turn = below.findIndex((part) => part.transform[4] > middle)
    const [leftStart, rightStart] = [below[0], below[turn]]
    const em = leftStart?.height ?? 0
    if (
      page !== pages.at(-1) &&
      turn >= 6 &&
      rightStart &&
      em < item.height * 0.95 &&
      leftStart.fontName !== item.fontName &&
      y - leftStart.transform[5] > em &&
      y - leftStart.transform[5] < em * 2.6 &&
      Math.abs(leftStart.transform[5] - rightStart.transform[5]) < em * 0.05 &&
      below.every((part) => part.fontName === leftStart.fontName && part.height === em) &&
      below.slice(turn).every((part) => part.transform[4] > middle)
    ) {
      const locator =
        /\b(?:doi: (?:10\.\d{4,9}\/\S+|(?:19|20)\d{2}\/\d{1,8})|arXiv:\d{4}\.\d{4,5}(?:v\d+)?)$/iu
      const left = below.slice(0, turn),
        right = below.slice(turn)
      if (
        [left, right].every(
          (lane) =>
            nativeReferenceText(lane) &&
            lane.filter((part) => /\bdoi: 10\.\d{4,9}\/\S+$/iu.test(part.str)).length >= 2
        ) &&
        nativeClosedAuthorDateRows(left, middle, locator) &&
        nativeClosedAuthorDateRows(right, page.width, locator)
      )
        return true
    }
    // A centered label and distinct, repeated author-year rows in both
    // smaller-type columns distinguish this from a right-column heading.
    return [false, true].every((right) => {
      const column = below.filter((part) => part.transform[4] > page.width / 2 === right)
      const first = column[0]
      if (!first || y - first.transform[5] >= item.height * 3 || first.height >= item.height)
        return false
      const onLead = (part: PdfLayoutTextItem): boolean =>
        Math.abs(part.transform[4] - first.transform[4]) < item.height * 0.1 &&
        part.fontName === first.fontName &&
        part.height === first.height
      const authorYear = /^\p{Lu}[\p{L}’'-]+, (?:\p{Lu}\. ?)+.+\b(?:19|20)\d{2}[a-z]?,/u
      const authors = column.filter((part) => onLead(part) && authorYear.test(part.str))
      if (first.fontName === item.fontName) {
        // A larger title can share a face with both smaller hanging citation lanes.
        const opposite = below.find((part) => part.transform[4] > page.width / 2 !== right)
        return (
          page === pages.at(-1) &&
          first.height < item.height * 0.95 &&
          opposite !== undefined &&
          Math.abs(opposite.transform[5] - first.transform[5]) < first.height * 0.05 &&
          nativeReferenceText(column) &&
          column.every(
            (part) =>
              part.fontName === first.fontName &&
              part.height === first.height &&
              part.transform[4] + part.width <= (right ? page.width : page.width / 2)
          ) &&
          column.filter((author, index) => {
            const tail = column[index + 1]
            if (!tail || !author.hasEOL || !onLead(author) || !authorYear.test(author.str))
              return false
            const pitch = author.transform[5] - tail.transform[5]
            return (
              Math.abs(tail.transform[4] - author.transform[4] - first.height) <
                first.height * 0.15 &&
              pitch > first.height &&
              pitch < first.height * 1.6 &&
              /\d+, \d+$/u.test(tail.str)
            )
          }).length >= 2
        )
      }
      if (authors.length >= 2) return nativeReferenceText(authors)
      // An accent can split the authors and year into separate native runs.
      // On the final page, repeated same-row initials and DOI wraps prove the rail.
      if (
        page !== pages.at(-1) ||
        !nativeReferenceText(column) ||
        column.some((part) => part.fontName !== first.fontName || part.height !== first.height)
      )
        return false
      const boundary = right ? page.width : page.width / 2
      if (
        nativeClosedAuthorDateRows(column, boundary) ||
        nativeSurnameInitialYearRows(column, boundary)
      )
        return true
      const splitAuthors = column.filter((part, at) => {
        if (!onLead(part) || part.hasEOL || !/^\p{Lu}[\p{L}’'-]+, (?:\p{Lu}\. ?)+/u.test(part.str))
          return false
        const [next, after] = column.slice(at + 1, at + 3)
        const accent = next && /^[´¨˚]$/u.test(next.str)
        const tail = accent ? after : next
        if (!tail?.hasEOL || tail.transform[5] !== part.transform[5]) return false
        const gap = tail.transform[4] - part.transform[4] - part.width
        return (
          tail.transform[4] > part.transform[4] &&
          gap < part.height * 0.5 &&
          gap > -part.height * (/[´¨˚]$/u.test(part.str) ? 0.6 : 0.2) &&
          (!accent ||
            (Math.abs(next.transform[5] - part.transform[5]) < part.height * 0.4 &&
              Math.abs(next.transform[4] - tail.transform[4]) < part.height * 0.4)) &&
          authorYear.test(part.str.trimEnd() + ' ' + tail.str)
        )
      })
      return (
        splitAuthors.length >= 2 &&
        column.filter(
          (part) =>
            part.fontName === first.fontName &&
            part.height === first.height &&
            Math.abs(part.transform[4] - first.transform[4] - first.height) < first.height * 0.15 &&
            /\bdoi: 10\.\d{4,9}\/\S+$/iu.test(part.str)
        ).length >= splitAuthors.length
      )
    })
  }
  const font = evidence?.complete && evidence.fonts[item.fontName!]
  return (
    /^(?:References|Bibliography)$/u.test(item.str) &&
    !!font &&
    font.nativeMetrics === true &&
    font.vertical === false &&
    item.fontVertical === false &&
    item.fontAscent === font.ascent &&
    item.fontDescent === font.descent &&
    centerOffset < item.height * 0.02
  )
}

// Column reading order can visit the first lane before its shared centered heading.
function* centeredBibliographyLeads(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): Generator<LayoutUnit> {
  const page = pages.at(-1)
  if (!page || page.rotation !== 0) return
  const heading = units.find(
    (unit) =>
      isPreservedReference(unit) &&
      unit.source === 'REFERENCES' &&
      unit.fragments[0]?.page === page.page &&
      nativeCenteredReferenceHeading(unit, units, pages)
  )
  if (!heading) return

  const [title] = nativeReferenceItems(heading, pages)
  const headingIndex = page.items.indexOf(title)
  const middle = page.width / 2
  const entries = page.items.flatMap((item, index) =>
    index > headingIndex && item.str.trim() ? [[`${page.page}:${index}`, item] as const] : []
  )
  const split = entries.findIndex(([, item]) => item.transform[4] > middle)
  if (split < 1) return
  const left = entries.slice(0, split).map(([, item]) => item)
  const right = entries.slice(split).map(([, item]) => item)
  const first = left[0]
  if (
    title.transform[5] - first.transform[5] < first.height ||
    Math.abs(first.transform[5] - right[0].transform[5]) > first.height * 0.05 ||
    !nativeReferenceText(left) ||
    left.some((item) => item.fontName !== first.fontName || item.height !== first.height) ||
    (!nativeClosedAuthorDateRows(left, middle) &&
      !nativeSurnameInitialYearRows(left, middle) &&
      !nativeClosedAuthorDateRows(
        left,
        middle,
        /\b(?:19|20)\d{2}[a-z]?, [A-Z][A-Za-z.& ]{1,15}, \d{1,5}, [A-Z]?\d{1,8}$/u
      )) ||
    right.some((item) => item.transform[4] <= middle)
  )
    return

  const bibliography = new Map<string, PdfLayoutTextItem>(entries)
  const leftKeys = new Set<string>(entries.slice(0, split).map(([key]) => key))
  const owners = units.filter((unit) => unit.items.some((key) => bibliography.has(key)))
  const seen = new Set<string>()
  for (const owner of owners) {
    const isLeft = leftKeys.has(owner.items[0])
    if (
      owner.figure ||
      owner.referenceBoundary ||
      !isSinglePageUnit(owner, page.page) ||
      (!isLeft && !isPreservedReference(owner)) ||
      (isLeft && owner.preserve && owner.preserve !== 'reference')
    )
      return
    for (const [index, key] of owner.items.entries()) {
      const item = bibliography.get(key)
      if (
        !item ||
        seen.has(key) ||
        leftKeys.has(key) !== isLeft ||
        item.str !== owner.originalStrings[index]
      )
        return
      seen.add(key)
    }
  }
  if (seen.size !== bibliography.size) return
  for (const owner of owners) if (leftKeys.has(owner.items[0])) yield owner
}

// A centered bibliography heading can follow the first left citation in
// extracted column order. Confirm the native heading and its matching right lane.
function* leadingReferencesAtColumnTurn(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): Generator<LayoutUnit> {
  const author = /^\p{L}[\p{L}\p{M} .’'´ˇ-]+, (?:\p{Lu}\. ?){1,3}/u
  const journal = /^[\p{L}.& ]+, \d{1,5}, [A-Z]?\d{1,9}$/u
  for (const [index, heading] of units.entries()) {
    if (
      heading.source !== 'REFERENCES' ||
      !isPreservedReference(heading) ||
      heading.items.length !== 1 ||
      heading.fragments.length !== 1
    )
      continue
    const n = heading.fragments[0].page,
      page = pages[n - 1],
      lead = units[index - 1],
      [right, tail] = units.slice(index + 1, index + 3)
    if (
      !page ||
      page.rotation !== 0 ||
      page.page !== n ||
      !lead ||
      lead.sourceOnly ||
      lead.preserve ||
      lead.referenceBoundary ||
      lead.figure ||
      !author.test(lead.source) ||
      !journal.test(lead.source.split(/ (?:19|20)\d{2}, /u)[1] ?? '') ||
      !right?.sourceOnly ||
      right.preserve !== 'reference' ||
      !author.test(right.source) ||
      !/ (?:19|20)\d{2},$/u.test(right.source) ||
      !tail?.sourceOnly ||
      tail.preserve !== 'reference' ||
      !journal.test(tail.source) ||
      [lead, right, tail].some((unit) => !isSinglePageUnit(unit, n))
    )
      continue
    const [title] = nativeReferenceItems(heading, pages),
      leftRow = nativeReferenceItems(lead, pages),
      [firstRight] = nativeReferenceItems(right, pages),
      [rightTail] = nativeReferenceItems(tail, pages)
    if (
      leftRow.length < 2 ||
      !nativeReferenceText(leftRow) ||
      ![title, firstRight, rightTail].every(nativeHorizontalSourceItem) ||
      right.items.length !== 1 ||
      tail.items.length !== 1
    )
      continue
    const [left] = leftRow,
      em = left.height,
      middle = page.width / 2,
      titleIndex = page.items.indexOf(title),
      leftIndex = page.items.indexOf(left),
      x = firstRight.transform[4],
      y = left.transform[5]
    if (
      Math.abs(title.transform[4] + title.width / 2 - middle) > em * 0.08 ||
      title.height < em * 1.07 ||
      title.fontName === left.fontName ||
      title.transform[5] - y < em * 1.3 ||
      title.transform[5] - y > em * 2.6 ||
      x <= middle ||
      Math.abs(firstRight.transform[5] - y) > em * 0.04 ||
      Math.abs(rightTail.transform[4] - x - em) > em * 0.15 ||
      firstRight.transform[5] - rightTail.transform[5] < em ||
      firstRight.transform[5] - rightTail.transform[5] > em * 2.2 ||
      [firstRight, rightTail, ...leftRow].some(
        (row) => row.fontName !== left.fontName || Math.abs(row.height - em) > em * 0.02
      ) ||
      leftRow.some(
        (row, offset) =>
          Math.abs(row.transform[5] - y) > em * 0.04 ||
          row.transform[4] + row.width >= middle ||
          page.items.indexOf(row) !== leftIndex + offset
      ) ||
      titleIndex < 0 ||
      titleIndex >= leftIndex ||
      page.items.slice(titleIndex + 1, leftIndex).some((row) => row.str.trim()) ||
      page.items.indexOf(firstRight) <= leftIndex + leftRow.length - 1 ||
      page.items[page.items.indexOf(firstRight) + 1] !== rightTail
    )
      continue
    yield lead
  }
}

// Some terminal bibliographies omit commas between surnames and initials.
function nativeSurnameInitialYearRows(column: PdfLayoutTextItem[], rightBoundary: number): boolean {
  const first = column[0]
  const x = first.transform[4]
  const em = first.height
  const name = String.raw`\p{Lu}[\p{L}\p{M}’'-]+ (?:\p{Lu}\. ?){1,3}`
  const authorYear = new RegExp(
    String.raw`^${name}(?:, ${name})*, (?:19|20)\d{2}[a-z]?,(?: |$)`,
    'u'
  )
  let entries = 0
  let wraps = 0
  for (const [index, item] of column.entries()) {
    const offset = item.transform[4] - x
    const pitch = index ? column[index - 1].transform[5] - item.transform[5] : em
    if (pitch < em || pitch > em * 2.2 || item.transform[4] + item.width > rightBoundary)
      return false
    const author = authorYear.test(item.str)
    if (Math.abs(offset) < em * 0.1 && author) entries++
    else if (entries && Math.abs(offset - em) < em * 0.15 && !author) wraps++
    else return false
  }
  return entries >= 3 && wraps > 0
}

// Complete DOI-terminated author-date records establish the hanging rail even
// when an author or publication year crosses a native row boundary.
function nativeClosedAuthorDateRows(
  column: PdfLayoutTextItem[],
  rightBoundary: number,
  locator = /\bdoi: 10\.\d{4,9}\/\S+$/iu
): boolean {
  const first = column[0],
    x = first.transform[4],
    em = first.height,
    rows = [...Map.groupBy(column, (item) => item.transform[5]).values()]
  if (rows.length < 6) return false
  let entries = 0,
    record = ''
  const closed = (text: string): boolean =>
    /\b(?:19|20)\d{2}[a-z]?,/u.test(text) && locator.test(text)
  for (const [n, row] of rows.entries()) {
    const [lead, tail] = row,
      offset = lead.transform[4] - x,
      pitch = n ? rows[n - 1][0].transform[5] - lead.transform[5] : em,
      text = tail ? lead.str.slice(0, -1) + tail.str : lead.str
    if (
      pitch < em ||
      pitch > em * 2.6 ||
      row.length > 2 ||
      row.some((item) => item.transform[4] + item.width > rightBoundary) ||
      (tail &&
        (lead.hasEOL ||
          !tail.hasEOL ||
          !/[´¨˚]$/u.test(lead.str) ||
          !/^\p{Ll}/u.test(tail.str) ||
          Math.abs(tail.transform[4] - lead.transform[4] - lead.width) > em * 0.55))
    )
      return false
    if (Math.abs(offset) < em * 0.1) {
      if ((entries && !closed(record)) || !/^\p{Lu}[\p{L}’'-]+, (?:\p{Lu}\. ?)+/u.test(text))
        return false
      entries++
      record = text
    } else {
      if (!entries || locator.test(record) || tail || Math.abs(offset - em) > em * 0.15)
        return false
      record += ' ' + text
    }
  }
  return entries >= 3 && closed(record)
}
