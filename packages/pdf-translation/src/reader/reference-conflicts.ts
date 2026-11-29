import type { PdfLayoutTextItem, PdfTranslationLayout } from './layout.js'
import {
  bounds,
  nativeHorizontalSourceItem,
  nativeAffineTextItem,
  nativeAffineTextDomain,
  nativeProseProofDomain,
  nativeTextOverlapsProof
} from './layout-evidence.js'
import { joinCaptionLines, terminal, wordCount } from './layout-text.js'
import type { ReferenceOwnership, LayoutSource } from './reference-ownership.js'

type LayoutPage = PdfTranslationLayout['pages'][number]
type LayoutUnit = PdfTranslationLayout['units'][number]
type ReferenceConflictContext = {
  raw: LayoutSource
  units: LayoutUnit[]
  pages: LayoutPage[]
  firstContent: ReadonlyMap<number, LayoutUnit>
  rawItems: Map<number, PdfLayoutTextItem[]>
  joinedReferenceTails: Set<LayoutUnit>
  lexicon: ReadonlySet<string>
}

export function restoreReferenceConflicts(
  ownership: ReferenceOwnership,
  context: ReferenceConflictContext
): void {
  // A restored unit must never become the independent witness for a later restoration.
  const independentlyEligible = new Set(context.units.filter((unit) => !unit.sourceOnly))
  restoreBodyBelowRunningHeader(ownership, context)
  restoreSectionPreambles(ownership, context, independentlyEligible)
  restoreSupplementCaptions(ownership, context)
}

function restoreBodyBelowRunningHeader(
  ownership: ReferenceOwnership,
  { raw, units }: ReferenceConflictContext
): void {
  const referenceOverrides = ownership.overrides
  // A book-style folio may carry "REFERENCES" above the last section. The
  // facing byline rail and lower numbered bibliography delimit the body.
  for (const header of new Set(referenceOverrides.values())) {
    if (
      header.source !== 'REFERENCES' ||
      header.items.length !== 1 ||
      header.fragments.length !== 1
    )
      continue
    const [fragment] = header.fragments,
      page = raw.pages[fragment.page - 1],
      previous = raw.pages[fragment.page - 2]
    if (
      !page ||
      !previous ||
      page !== raw.pages.at(-1) ||
      page.page < 3 ||
      page.rotation ||
      previous.rotation
    )
      continue
    const current = page.items.filter((item) => item.str.trim()),
      [running, number, firstBody] = current,
      [priorNumber, byline, priorBody] = previous.items.filter((item) => item.str.trim()),
      cover = raw.pages[0].items.filter((item) => item.str.trim()),
      em = running.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      center = (item: PdfLayoutTextItem): number => x(item) + item.width / 2,
      headerNear = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.04
    if (
      !header.items.every((key) => key === `${page.page}:${page.items.indexOf(running)}`) ||
      running.str !== header.source ||
      ![running, number, priorNumber, byline, firstBody, priorBody].every(
        nativeHorizontalSourceItem
      ) ||
      number.str !== String(page.page) ||
      priorNumber.str !== String(previous.page) ||
      page.width !== previous.width ||
      page.height !== previous.height ||
      page.height - y(running) > page.height * 0.065 ||
      !cover.slice(1, 4).some((item) => item.str === byline.str) ||
      !/^\p{Lu}{2,}(?: \p{Lu}{2,}){1,4}$/u.test(byline.str) ||
      [number, priorNumber, byline].some(
        (item) =>
          item.fontName !== running.fontName ||
          !headerNear(y(item), y(running)) ||
          !headerNear(item.height, em)
      ) ||
      !headerNear(center(running), page.width / 2) ||
      !headerNear(center(byline), page.width / 2) ||
      x(priorNumber) > page.width * 0.15 ||
      x(number) < page.width * 0.85 ||
      !headerNear(x(priorNumber) + x(number) + number.width, page.width) ||
      y(running) - y(firstBody) < em * 2 ||
      y(byline) - y(priorBody) < em * 2
    )
      continue
    const headings = current.filter(
      (item) =>
        item.str === 'References' &&
        nativeHorizontalSourceItem(item) &&
        item.fontName !== running.fontName &&
        item.height > em * 1.25 &&
        Math.abs(center(item) - page.width / 2) < em * 0.1 &&
        y(item) < page.height * 0.5
    )
    if (headings.length !== 1) continue
    const [bibliography] = headings,
      at = current.indexOf(bibliography),
      citations = current.slice(at + 1).filter((item) => /^\[[1-9]\d?\]$/u.test(item.str)),
      first = citations[0]
    if (
      citations.length < 3 ||
      first !== current[at + 1] ||
      y(bibliography) - y(first) < bibliography.height ||
      y(bibliography) - y(first) > bibliography.height * 2.1 ||
      citations.some((label, n) => {
        const name = current[current.indexOf(label) + 1]
        return (
          ![label, name].every(nativeHorizontalSourceItem) ||
          label.str !== `[${n + 1}]` ||
          name.fontName !== label.fontName ||
          label.fontName !== first.fontName ||
          !headerNear(x(label), x(first)) ||
          !headerNear(y(label), y(name)) ||
          x(name) - x(label) < bibliography.height ||
          !/^\p{Lu}/u.test(name.str)
        )
      })
    )
      continue
    const caption = units.find(
      (unit) =>
        referenceOverrides.get(unit) === header &&
        unit.fragments.length === 1 &&
        unit.fragments[0].page === page.page &&
        /^Figure [1-9]\d*\. \p{Lu}/u.test(unit.source) &&
        terminal(unit.source)
    )
    if (!caption) continue
    const nativeFloor = page.items.indexOf(bibliography)
    for (const [unit, heading] of referenceOverrides) {
      if (heading !== header || unit.preserve !== 'reference') continue
      const captionOrProse =
        unit === caption ||
        /^\d+\. \p{Lu}[\p{L}-]+(?: \p{L}[\p{L}-]+){2,12}$/u.test(unit.source) ||
        (wordCount(unit.source) >= 12 && /^\p{Lu}/u.test(unit.source))
      if (
        captionOrProse &&
        unit.fragments.every(
          (part) => part.page === page.page && part.rect.y >= caption.fragments[0].rect.y
        ) &&
        unit.items.every((key) => {
          const index = Number(key.split(':')[1])
          return (
            key === `${page.page}:${index}` &&
            index < nativeFloor &&
            nativeHorizontalSourceItem(page.items[index])
          )
        })
      ) {
        ownership.release(unit)
      }
    }
  }
}

function restoreSectionPreambles(
  ownership: ReferenceOwnership,
  { units, pages, rawItems, firstContent }: ReferenceConflictContext,
  independentlyEligible: ReadonlySet<LayoutUnit>
): void {
  const referenceOverrides = ownership.overrides
  for (const [index, heading] of units.entries()) {
    const reference = referenceOverrides.get(heading),
      body = units[index + 1],
      boundary = units[index + 2]
    if (
      !reference ||
      referenceOverrides.get(body) !== reference ||
      heading.kind !== 'heading-candidate' ||
      firstContent.get(heading.fragments[0].page) !== heading ||
      !boundary ||
      !independentlyEligible.has(boundary)
    )
      continue
    const witnesses = units.slice(0, units.indexOf(reference))
    if (
      witnesses.some(
        (witness, at) =>
          independentlyEligible.has(witness) &&
          independentlyEligible.has(witnesses[at + 1]) &&
          nativeClosedReferencePreamble(
            heading,
            body,
            boundary,
            witness,
            witnesses[at + 1],
            units,
            pages,
            rawItems
          )
      )
    ) {
      ownership.release(heading)
      ownership.release(body)
    }
  }
}

function restoreSupplementCaptions(
  ownership: ReferenceOwnership,
  { units, pages, rawItems, lexicon, joinedReferenceTails }: ReferenceConflictContext
): void {
  const referenceOverrides = ownership.overrides
  for (const label of units) {
    if (joinedReferenceTails.has(label)) continue
    const caption = nativePlainSupplementCaption(label, units, pages, rawItems, referenceOverrides)
    if (!caption) continue
    const page = pages.find((page) => page.page === label.fragments[0].page)!,
      blocks = caption.owners.flatMap((owner) =>
        owner.fragments.map((fragment) => page.blocks.find((block) => block.id === fragment.id)!)
      ),
      first = page.blocks.find((block) => block.id === label.fragments[0].id)!,
      lines = caption.rows.map((row) => {
        const keys = row.map((item) => `${page.page}:${item.index}`),
          parts = blocks
            .flatMap((block) => block.lines)
            .filter((line) => line.items.some((key) => keys.includes(key)))
        return {
          ...bounds(parts),
          text: row.map((item) => item.str).join(' '),
          items: keys
        }
      }),
      source = joinCaptionLines(
        lines.map((line) => line.text),
        lexicon
      ),
      keys = caption.rows.flat().map((item) => `${page.page}:${item.index}`),
      originalStrings = caption.rows.flat().map((item) => item.str),
      rect = { ...bounds(lines), font: first.rect.font }
    first.source = label.source = source
    first.items = label.items = keys
    first.originalStrings = label.originalStrings = originalStrings
    first.rect = rect
    first.lines = lines
    label.fragments = [{ id: first.id, page: page.page, rect }]
    ownership.release(first)
    ownership.release(label)
    page.blocks = page.blocks.filter((block) => block === first || !blocks.includes(block))
    for (const owner of caption.owners) if (owner !== label) joinedReferenceTails.add(owner)
  }
  for (const label of units) {
    if (joinedReferenceTails.has(label)) continue
    const prefix = nativeSupplementCaptionPrefix(label, units, pages, rawItems, referenceOverrides)
    if (prefix) ownership.release(prefix)
  }
}

// Restore only a whole, originally eligible first baseline; all protected
// mathematical caption owners and every source/fragment remain unchanged.
function nativeSupplementCaptionPrefix(
  labelUnit: LayoutUnit,
  units: LayoutUnit[],
  pages: LayoutPage[],
  rawItems: Map<number, PdfLayoutTextItem[]>,
  overrides: ReadonlyMap<LayoutUnit, LayoutUnit>
): LayoutUnit | undefined {
  if (
    labelUnit.fragments.length !== 1 ||
    !overrides.has(labelUnit) ||
    !/^Extended Data Fig\. [1-9]\d*(?:\s|$)/u.test(labelUnit.source)
  )
    return
  const number = labelUnit.fragments[0].page
  const page = pages.find((p) => p.page === number)!,
    items = rawItems.get(number)!,
    entries = items.flatMap((item, index) => (item.str.trim() ? [{ item, index }] : [])),
    labels = entries.filter(({ item }) => /^Extended(?: Data Fig\. [1-9]\d*)?$/u.test(item.str)),
    label = labels[0]
  if (labels.length !== 1) return
  const h = label.item.height,
    footers = entries.filter(
      ({ item, index }) =>
        index > label.index &&
        item.str === String(number) &&
        item.transform[5] < page.height * 0.1 &&
        Math.abs(item.transform[4] + item.width / 2 - page.width / 2) < item.height
    )
  if (footers.length !== 1) return
  const footer = footers[0]
  if (
    !nativeAffineTextItem(footer.item) ||
    entries.at(-1) !== footer ||
    pages.filter(
      (p) =>
        p.page !== number &&
        rawItems
          .get(p.page)!
          .some(
            (i) =>
              i.str === String(p.page) &&
              nativeAffineTextItem(i) &&
              i.fontName === footer.item.fontName &&
              Math.abs(i.height - footer.item.height) < 1e-6 &&
              Math.abs(i.transform[5] - footer.item.transform[5]) < 1e-6
          )
    ).length < 3
  )
    return
  const packet = entries.filter(({ index }) => index >= label.index && index < footer.index),
    keys = new Set(packet.map(({ index }) => number + ':' + index)),
    owners = units.filter((u) => u.items.some((k) => keys.has(k))),
    first = packet.filter(
      ({ item }) =>
        Math.abs(item.transform[5] - label.item.transform[5]) < 1e-6 &&
        Math.abs(item.height - h) < 1e-6
    ),
    labelParts = [],
    firstKeys = first.map(({ index }) => number + ':' + index)
  for (const entry of first) {
    labelParts.push(entry)
    if (/^Extended Data Fig\. [1-9]\d*$/u.test(labelParts.map(({ item }) => item.str).join(' ')))
      break
  }
  if (!/^Extended Data Fig\. [1-9]\d*$/u.test(labelParts.map(({ item }) => item.str).join(' ')))
    return
  const prefix = first.slice(labelParts.length),
    prefixKeys = prefix.map(({ index }) => number + ':' + index),
    prefixOwners = units.filter((u) => u.items.some((k) => prefixKeys.includes(k))),
    owner = prefixOwners[0]
  if (
    prefixOwners.length !== 1 ||
    !owner ||
    !owner.sourceOnly ||
    !overrides.has(owner) ||
    owner.risks.length ||
    owner.fragments.length !== 1 ||
    owner.items.length !== prefixKeys.length ||
    owner.items.some(
      (k, n) =>
        k !== prefixKeys[n] || owner.originalStrings[n] !== items[Number(k.split(':')[1])]?.str
    )
  )
    return
  const singleRowTitle =
    /^[A-Za-z][A-Za-z\s,.’'–-]+\. a$/u.test(prefix[0]?.item.str ?? '') &&
    prefix[0].item.fontName === label.item.fontName &&
    /^[A-Za-z\d\s,.;:()’'–-]+$/u.test(prefix.map(({ item }) => item.str).join(' ')) &&
    !/-$/u.test(prefix.at(-1)!.item.str)
  // A wrapped title can end in a separate, protected caption owner. Use that
  // continuation only as evidence; recover this complete first-row owner alone.
  const wrappedTitle = (): boolean => {
    const style = (item: PdfLayoutTextItem): boolean =>
      item.fontName === label.item.fontName &&
      item.height === h &&
      item.fontAscent === label.item.fontAscent &&
      item.fontDescent === label.item.fontDescent &&
      item.fontVertical === false
    if (
      prefix.length < 5 ||
      prefix.some(
        ({ item }, n) =>
          !style(item) ||
          !/^[A-Za-z]+(?:[’'–-][A-Za-z]+)*$/u.test(item.str) ||
          (n !== prefix.length - 1 && item.hasEOL !== false)
      ) ||
      !/^[A-Z]/u.test(prefix[0].item.str) ||
      prefix.at(-1)!.item.hasEOL !== true ||
      prefix.some(
        ({ item }, n) =>
          n > 0 &&
          (item.transform[4] - prefix[n - 1].item.transform[4] - prefix[n - 1].item.width < 0 ||
            item.transform[4] - prefix[n - 1].item.transform[4] - prefix[n - 1].item.width >
              h * 1.5)
      )
    )
      return false
    const [continuation, comma, body] = entries.filter(({ index }) => index > prefix.at(-1)!.index)
    if (!continuation || !comma || !body) return false
    const gap = comma.item.transform[4] - continuation.item.transform[4] - continuation.item.width,
      bodyGap = body.item.transform[4] - comma.item.transform[4] - comma.item.width,
      rowGap = prefix.at(-1)!.item.transform[5] - continuation.item.transform[5],
      key = number + ':' + continuation.index
    return (
      style(continuation.item) &&
      /^([A-Za-z]+(?:[’'–-][A-Za-z]+)*\s+){2,}[A-Za-z]+(?:[’'–-][A-Za-z]+)*\. a$/u.test(
        continuation.item.str
      ) &&
      continuation.item.hasEOL === false &&
      continuation.index === prefix.at(-1)!.index + 1 &&
      Math.abs(continuation.item.transform[4] - label.item.transform[4]) <= 1e-6 &&
      rowGap >= h * 0.9 &&
      rowGap <= h * 1.7 &&
      comma.item.str === ',' &&
      comma.item.fontName !== label.item.fontName &&
      comma.item.fontName === body.item.fontName &&
      comma.item.height === h &&
      body.item.height === h &&
      [comma, body].every(
        ({ item }) => Math.abs(item.transform[5] - continuation.item.transform[5]) <= 1e-6
      ) &&
      /^[A-Z][A-Za-z-]+\s+[A-Za-z]/u.test(body.item.str) &&
      gap >= -1e-6 &&
      gap <= h * 0.1 &&
      bodyGap >= 0 &&
      bodyGap <= h * 1.5 &&
      units.filter((u) => u.items.includes(key)).length === 1 &&
      labelUnit.items.includes(key)
    )
  }
  if (!singleRowTitle && !wrappedTitle()) return
  if (
    owners.flatMap((u) => u.items).length !== keys.size ||
    new Set(owners.flatMap((u) => u.items)).size !== keys.size ||
    owners.some((u) =>
      u.items.some(
        (k, n) => !keys.has(k) || u.originalStrings[n] !== items[Number(k.split(':')[1])]?.str
      )
    ) ||
    [...keys].some((k) => units.filter((u) => u.items.includes(k)).length !== 1)
  )
    return
  if (
    packet.some(
      ({ item }) =>
        !nativeAffineTextItem(item) ||
        item.transform[1] !== 0 ||
        item.transform[2] !== 0 ||
        item.transform[0] <= 0 ||
        Math.abs(item.transform[3] - item.height) > 1e-6 ||
        item.height < h * 0.7 ||
        item.height > h * 1.01
    )
  )
    return
  if (
    first.some(
      ({ item }, n) =>
        !nativeAffineTextItem(item) ||
        Math.abs(item.height - h) > 1e-6 ||
        item.fontAscent !== label.item.fontAscent ||
        item.fontDescent !== label.item.fontDescent ||
        (n && item.transform[4] - first[n - 1].item.transform[4] - first[n - 1].item.width < -1e-6)
    ) ||
    firstKeys.some((k, n) => n && Number(k.split(':')[1]) <= Number(firstKeys[n - 1].split(':')[1]))
  )
    return
  const last = packet.at(-1)!,
    domain = nativeProseProofDomain(prefix.map(({ item }) => item)),
    whole = nativeProseProofDomain(packet.map(({ item }) => item)),
    main = packet.filter(({ item }) => Math.abs(item.height - h) < 1e-6),
    baselines = nativeCaptionBaselines(main, h)
  if (
    !domain ||
    !whole ||
    domain.x < 0 ||
    domain.y < 0 ||
    domain.right > page.width ||
    domain.bottom > page.height ||
    !/[.!?]$/u.test(last.item.str) ||
    last.item.transform[5] - footer.item.transform[5] < h * 2 ||
    baselines.some(
      (b, n) => n && (baselines[n - 1] - b < h * 0.9 || baselines[n - 1] - b > h * 1.7)
    ) ||
    packet.some(
      ({ item }) => baselines.filter((b) => Math.abs(b - item.transform[5]) < h * 0.45).length !== 1
    )
  )
    return
  for (const { item } of entries.filter(({ index }) => !keys.has(number + ':' + index))) {
    if (!nativeTextOverlapsProof(item, whole)) continue
    const box = nativeAffineTextDomain(item)
    if (
      !box ||
      box.x < 0 ||
      box.y < 0 ||
      box.right > page.width ||
      box.bottom > page.height ||
      (box.x < whole.right && box.right >= whole.x && box.bottom > whole.y && box.y < whole.bottom)
    )
      return
  }
  return owner
}
function nativeCaptionBaselines(main: { item: PdfLayoutTextItem }[], h: number): number[] {
  const clusters: number[][] = []
  for (const { item } of main) {
    let c = clusters.find((c) => Math.abs(c[0] - item.transform[5]) < h * 0.45)
    if (!c) {
      c = []
      clusters.push(c)
    }
    c.push(item.transform[5])
  }
  return clusters
    .map(
      (c) =>
        c.toSorted(
          (a, b) =>
            c.filter((x) => Math.abs(x - b) < 1e-6).length -
            c.filter((x) => Math.abs(x - a) < 1e-6).length
        )[0]
    )
    .sort((a, b) => b - a)
}

// Bibliography state must not override a separately closed, originally eligible
// supplementary caption. This is a plain native-text proof, not a crop boundary
// or mathematical-caption parser; protected owners never participate.
function nativePlainSupplementCaption(
  label: LayoutUnit,
  units: LayoutUnit[],
  pages: LayoutPage[],
  rawItems: Map<number, PdfLayoutTextItem[]>,
  overrides: ReadonlyMap<LayoutUnit, LayoutUnit>
): { owners: LayoutUnit[]; rows: (PdfLayoutTextItem & { index: number })[][] } | undefined {
  const match = /^(Extended Data (Fig\.|Table) [1-9]\d*)\s/u.exec(label.source),
    page = pages.find((page) => page.page === label.fragments[0]?.page),
    raw = page && rawItems.get(page.page)
  if (!match || !page || !raw || !overrides.has(label)) return
  const firstIndex = Number(label.items[0].split(':')[1]),
    first = raw[firstIndex],
    font = first?.height,
    native = (item: PdfLayoutTextItem): boolean =>
      !!item &&
      item.dir === 'ltr' &&
      !!item.fontName &&
      item.width > 0 &&
      item.height > 0 &&
      item.transform.length === 6 &&
      [...item.transform, item.width, item.height, item.fontAscent, item.fontDescent].every(
        Number.isFinite
      ) &&
      item.fontAscent! > 0 &&
      item.fontAscent! > item.fontDescent! &&
      item.transform[0] > 0 &&
      Math.abs(item.transform[3] - item.height) < 1e-6 &&
      item.transform[1] === 0 &&
      item.transform[2] === 0,
    footers = raw.flatMap((item, index) =>
      item.str === String(page.page) &&
      index > firstIndex &&
      item.transform[5] < page.height * 0.1 &&
      Math.abs(item.transform[4] + item.width / 2 - page.width / 2) < item.height
        ? [{ item, index }]
        : []
    )
  if (!first || first.str !== match[1] || footers.length !== 1) return
  const footer = footers[0]
  if (
    !native(footer.item) ||
    raw.slice(footer.index + 1).some((item) => item.str.trim()) ||
    pages.filter(
      (other) =>
        other.page !== page.page &&
        rawItems
          .get(other.page)!
          .some(
            (item) =>
              item.str === String(other.page) &&
              native(item) &&
              item.fontName === footer.item.fontName &&
              Math.abs(item.height - footer.item.height) < 1e-6 &&
              Math.abs(item.transform[5] - footer.item.transform[5]) < 1e-6 &&
              Math.abs(item.transform[4] + item.width / 2 - other.width / 2) < item.height
          )
    ).length < 3
  )
    return
  const packet = raw.flatMap((item, index) =>
      index >= firstIndex &&
      index < footer.index &&
      item.str.trim() &&
      (match[2] !== 'Table' || Math.abs(item.transform[5] - first.transform[5]) < font * 0.01)
        ? [{ ...item, index }]
        : []
    ),
    keys = new Set(packet.map((item) => `${page.page}:${item.index}`)),
    owners = units.filter((unit) => unit.items.some((key) => keys.has(key)))
  if (
    !packet.length ||
    owners.some(
      (unit) =>
        !overrides.has(unit) ||
        !unit.sourceOnly ||
        unit.risks.length ||
        unit.fragments.length !== 1 ||
        unit.fragments[0].page !== page.page ||
        unit.items.some((key) => !keys.has(key)) ||
        unit.items.length !== unit.originalStrings.length ||
        unit.items.some(
          (key, n) =>
            raw[Number(key.split(':')[1])]?.str !== unit.originalStrings[n] ||
            (n > 0 && Number(key.split(':')[1]) <= Number(unit.items[n - 1].split(':')[1]))
        )
    ) ||
    new Set(owners.flatMap((unit) => unit.items)).size !== packet.length ||
    owners.flatMap((unit) => unit.items).length !== packet.length ||
    packet.some(
      (item) =>
        !native(item) ||
        Math.abs(item.height - font) > font * 0.01 ||
        item.fontAscent !== first.fontAscent ||
        item.fontDescent !== first.fontDescent ||
        !/^[A-Za-z\d\s,.;:()’'–-]+$/u.test(item.str)
    )
  )
    return
  const title = packet[1],
    body = packet.find(
      (item, n) => n > 1 && item.fontName !== first.fontName && /[a-z]{3,}/u.test(item.str)
    )
  if (
    !title ||
    title.fontName !== first.fontName ||
    !/[.!?]$/u.test(title.str) ||
    !body ||
    (title.str.match(/[A-Za-z]{2,}/gu)?.length ?? 0) < 3 ||
    Math.abs(title.transform[5] - first.transform[5]) > font * 0.01
  )
    return
  const rows: (PdfLayoutTextItem & { index: number })[][] = []
  for (const item of packet) {
    const row = rows.at(-1)
    if (row && Math.abs(row[0].transform[5] - item.transform[5]) < font * 0.01) {
      const last = row.at(-1)!,
        gap = item.transform[4] - last.transform[4] - last.width
      if (gap < -font * 0.05 || gap > font * 1.5) return
      row.push(item)
    } else {
      if (
        row &&
        (row[0].transform[5] - item.transform[5] < font * 0.9 ||
          row[0].transform[5] - item.transform[5] > font * 1.7 ||
          Math.abs(item.transform[4] - first.transform[4]) > font * 0.1)
      )
        return
      rows.push([item])
    }
  }
  const last = packet.at(-1)!,
    after = raw.slice(last.index + 1).find((item) => item.str.trim()),
    domain = nativeProseProofDomain(packet)
  if (
    !/[.!?]$/u.test(last.str) ||
    !domain ||
    domain.right - domain.x < page.width * 0.5 ||
    domain.x < 0 ||
    domain.y < 0 ||
    domain.right > page.width ||
    domain.bottom > page.height ||
    !after ||
    last.transform[5] - after.transform[5] < font * 1.7 ||
    raw.some(
      (item, index) => !keys.has(`${page.page}:${index}`) && nativeTextOverlapsProof(item, domain)
    ) ||
    (match[2] === 'Table' &&
      !nativePlainCaptionTableBoundary(raw, last.index, first, footer.index, native))
  )
    return
  return { owners, rows }
}

// The single-row table caption must end before a separate native table header
// and two ordered data rows. A sentence-ending period alone is not a boundary.
function nativePlainCaptionTableBoundary(
  items: PdfLayoutTextItem[],
  lastIndex: number,
  first: PdfLayoutTextItem,
  footerIndex: number,
  native: (item: PdfLayoutTextItem) => boolean
): boolean {
  const suffix = items.flatMap((item, index) =>
      index > lastIndex && index < footerIndex && item.str.trim() ? [{ item, index }] : []
    ),
    next = suffix[0]?.item
  if (
    !next ||
    first.transform[5] - next.transform[5] < first.height * 1.7 ||
    first.transform[5] - next.transform[5] > first.height * 4
  )
    return false
  const header = suffix.filter(
      ({ item }) => Math.abs(item.transform[5] - next.transform[5]) < 1e-6
    ),
    h = next.height
  if (
    header.length < 4 ||
    header.length > 12 ||
    header.some(
      ({ item }, n) =>
        !native(item) ||
        Math.abs(item.height - h) > 1e-6 ||
        item.fontAscent !== next.fontAscent ||
        item.fontDescent !== next.fontDescent ||
        !/^[A-Za-z][A-Za-z .]{0,29}$/u.test(item.str) ||
        (n > 0 &&
          item.transform[4] - header[n - 1].item.transform[4] - header[n - 1].item.width < h)
    ) ||
    suffix.slice(0, header.length).some((entry, n) => entry !== header[n]) ||
    header.filter(({ item }) => item.fontName === next.fontName).length < 4
  )
    return false
  let after = header.at(-1)!.index
  for (const number of [1, 2]) {
    const following = suffix.filter(({ index }) => index > after),
      start = following.find(({ item }) => Math.abs(item.height - h) < 1e-6),
      row = following.filter(
        ({ item }) =>
          start &&
          Math.abs(item.transform[5] - start.item.transform[5]) < 1e-6 &&
          Math.abs(item.height - h) < 1e-6
      ),
      columns = row.map(({ item }) =>
        header.findIndex(
          ({ item: label }, column) =>
            item.transform[4] >= label.transform[4] - h &&
            item.transform[4] + item.width <=
              (header[column + 1]?.item.transform[4] ?? Infinity) - h
        )
      )
    if (
      !start ||
      start.item.str !== String(number) ||
      !native(start.item) ||
      next.transform[5] - start.item.transform[5] < h * 0.9 ||
      Math.abs(start.item.transform[4] - next.transform[4]) > h ||
      row.length < 4 ||
      row.length > header.length ||
      new Set(columns).size !== row.length ||
      columns.includes(-1) ||
      row.some(
        ({ item }, n) =>
          !native(item) ||
          item.fontName !== next.fontName ||
          item.fontAscent !== next.fontAscent ||
          item.fontDescent !== next.fontDescent ||
          (n > 0 && item.transform[4] < row[n - 1].item.transform[4] + row[n - 1].item.width)
      )
    )
      return false
    if (number === 2) {
      const previous = suffix.find(({ index }) => index === after)!.item
      if (
        previous.transform[5] - start.item.transform[5] < h * 0.9 ||
        previous.transform[5] - start.item.transform[5] > h * 2.5
      )
        return false
    }
    after = Math.max(
      ...following
        .filter(({ item }) => Math.abs(item.transform[5] - start.item.transform[5]) < h * 0.7)
        .map(({ index }) => index)
    )
  }
  return true
}

// A closed ordinary paragraph before an independently eligible section can
// retain its original eligibility without ending bibliography mode. Native
// section/body style must already occur together before the bibliography.
function nativeClosedReferencePreamble(
  heading: LayoutUnit,
  body: LayoutUnit,
  boundary: LayoutUnit,
  witness: LayoutUnit,
  witnessBody: LayoutUnit,
  units: LayoutUnit[],
  pages: LayoutPage[],
  rawItems: Map<number, PdfLayoutTextItem[]>
): boolean {
  if (
    [heading, body, boundary, witness, witnessBody].some(
      (unit) => unit.risks.length || unit.fragments.length !== 1
    ) ||
    [boundary, witness].some((unit) => unit.kind !== 'heading-candidate') ||
    [body, witnessBody].some((unit) => unit.kind !== 'prose-candidate') ||
    !/^[A-Z][A-Za-z ]{3,70}$/u.test(heading.source) ||
    boundary.fragments[0].page !== heading.fragments[0].page ||
    body.fragments[0].page !== heading.fragments[0].page ||
    witnessBody.fragments[0].page !== witness.fragments[0].page
  )
    return false
  const native = (unit: LayoutUnit): PdfLayoutTextItem[] =>
    unit.items.map((key) => {
      const [page, index] = key.split(':').map(Number)
      return rawItems.get(page)![index]
    })
  const title = native(heading)[0],
    paragraph = native(body),
    first = paragraph[0]
  if (!title?.fontName || !first?.fontName) return false
  const style = (unit: LayoutUnit, font: PdfLayoutTextItem): boolean =>
    native(unit).every(
      (item) =>
        item.dir === 'ltr' &&
        item.width > 0 &&
        item.fontName === font.fontName &&
        Math.abs(item.height - font.height) < font.height * 0.01
    )
  const prose = (unit: LayoutUnit): boolean => {
    const items = native(unit)
    if (
      items.length < 3 ||
      wordCount(unit.source) < 40 ||
      (unit.source.match(/[.!?](?:\s|$)/gu)?.length ?? 0) < 3 ||
      !/^[A-Z][A-Za-z ()’'.,;:!?-]+[.!?]$/u.test(unit.source) ||
      !style(unit, first) ||
      items.length !== unit.originalStrings.length ||
      items.some((item, index) => item.str !== unit.originalStrings[index])
    )
      return false
    return items.every(
      (item, n) =>
        Math.abs(item.transform[4] - first.transform[4]) < first.height * 0.1 &&
        (!n ||
          (items[n - 1].hasEOL === true &&
            items[n - 1].transform[5] - item.transform[5] > first.height * 0.9 &&
            items[n - 1].transform[5] - item.transform[5] < first.height * 1.5))
    )
  }
  if (
    ![heading, boundary, witness].every((unit) => style(unit, title)) ||
    !prose(body) ||
    !prose(witnessBody) ||
    Math.abs(body.fragments[0].rect.x - witnessBody.fragments[0].rect.x) > first.height * 0.1 ||
    Math.abs(
      body.fragments[0].rect.right -
        body.fragments[0].rect.x -
        (witnessBody.fragments[0].rect.right - witnessBody.fragments[0].rect.x)
    ) >
      first.height * 0.1 ||
    [boundary, witness].some(
      (unit) =>
        Math.abs(unit.fragments[0].rect.x - heading.fragments[0].rect.x) > first.height * 0.1
    )
  )
    return false
  const closed = (parts: LayoutUnit[]): boolean => {
    const page = pages.find((page) => page.page === parts[0].fragments[0].page)!,
      raw = rawItems.get(page.page)!,
      keys = parts.flatMap((unit) => unit.items),
      indices = keys.map((key) => Number(key.split(':')[1])),
      owned = new Set(indices),
      domain = nativeProseProofDomain(parts.flatMap(native))
    return (
      !!domain &&
      domain.x >= 0 &&
      domain.y >= 0 &&
      domain.right <= page.width &&
      domain.bottom <= page.height &&
      owned.size === keys.length &&
      indices.every((at, n) => !n || at > indices[n - 1]) &&
      keys.every((key) => units.filter((unit) => unit.items.includes(key)).length === 1) &&
      raw
        .slice(indices[0], indices.at(-1)! + 1)
        .every((item, n) => !item.str.trim() || owned.has(indices[0] + n)) &&
      !raw.some((item, n) => !owned.has(n) && nativeTextOverlapsProof(item, domain))
    )
  }
  const gaps = [
    body.fragments[0].rect.y - heading.fragments[0].rect.bottom,
    boundary.fragments[0].rect.y - body.fragments[0].rect.bottom,
    witnessBody.fragments[0].rect.y - witness.fragments[0].rect.bottom
  ]
  return (
    gaps.every((gap) => gap > first.height * 0.3 && gap < first.height * 3) &&
    closed([heading, body, boundary]) &&
    closed([witness, witnessBody])
  )
}
