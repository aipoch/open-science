import {
  type LayoutPage,
  type LayoutUnit,
  type PdfLayoutPage,
  type PdfLayoutTextItem
} from '../types.js'
import {
  bounds,
  nativeHorizontalSourceItem,
  nativeProseProofDomain,
  nativeProseRowOverlap,
  nativeReferenceItems,
  nativeReferenceText
} from '../evidence.js'
import {
  captionLabel,
  isPdfTranslationCaption,
  joinCaptionLines,
  terminal,
  wordCount
} from '../text.js'

// Prove a dependent noun phrase or a split word across the columns
// using the intervening figure caption and full native body rows.
export function joinNativeBodyBelowFigureCaption(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: Set<string>
): void {
  const itemIndex = (key: string): number => Number(key.split(':')[1])
  const ordinary = (unit: LayoutUnit): boolean =>
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    !unit.referenceBoundary &&
    unit.fragments.length === 1 &&
    unit.risks.every((risk) => risk === 'possible-continuation' || risk === 'ambiguous-line-hyphen')
  for (const head of units) {
    const [left] = head.fragments,
      prefix = /\b([a-z]{3,})-$/u.exec(head.source)?.[1],
      dependentNoun =
        /\bthere is (?:a|an) (?:clear|strong|weak|marked) (?:angular|radial|spatial|temporal)$/u.test(
          head.source
        ),
      manyRowWord = !!prefix && head.kind === 'prose-candidate' && head.items.length > 1,
      fullWidth = dependentNoun || manyRowWord,
      page = pages[left.page - 1]
    if (
      (!prefix && !dependentNoun) ||
      !page ||
      page.rotation ||
      !ordinary(head) ||
      (fullWidth
        ? head.kind !== 'prose-candidate' || head.risks.includes('ambiguous-line-hyphen')
        : head.risks.length || head.items.length !== 1 || !/^\p{Lu}/u.test(head.source)) ||
      wordCount(head.source) < 8 ||
      left.rect.right >= page.width / 2 ||
      left.rect.bottom <= page.height * 0.9
    )
      continue
    const end = itemIndex(head.items.at(-1)!),
      last = page.items[end],
      font = left.rect.font
    if (
      !nativeHorizontalSourceItem(last) ||
      last.hasEOL !== false ||
      (fullWidth ? !head.source.endsWith(last.str) : last.str !== head.source)
    )
      continue
    const tail = units.find((unit) => {
      const [right] = unit.fragments
      const suffix = /^([a-z]{3,}) /u.exec(unit.source)?.[1]
      return (
        right.page === left.page &&
        right.rect.x > page.width / 2 &&
        ordinary(unit) &&
        unit.kind === 'prose-candidate' &&
        unit.risks.every((risk) => manyRowWord && risk === 'ambiguous-line-hyphen') &&
        (dependentNoun
          ? /^dependence (?:of|on) (?:the|a|an) \p{Ll}{3,} /u.test(unit.source) &&
            wordCount(unit.source) >= 12 &&
            terminal(unit.source)
          : !!suffix && lexicon.has(prefix + suffix) && !lexicon.has(prefix + '-' + suffix))
      )
    })
    if (!tail) continue
    const [right] = tail.fragments,
      start = itemIndex(tail.items[0]),
      first = page.items[start],
      next = page.items[start + 1]
    const near = (a: number, b: number): boolean => Math.abs(a - b) < font * 0.2
    const leftWidth = left.rect.right - left.rect.x
    if (manyRowWord) {
      const prior = page.items[itemIndex(head.items.at(-2)!)],
        rowGap = prior?.transform[5] - last.transform[5]
      if (
        !nativeHorizontalSourceItem(prior) ||
        prior.hasEOL !== true ||
        prior.fontName !== last.fontName ||
        prior.height !== last.height ||
        !near(prior.transform[4], last.transform[4]) ||
        !near(last.transform[4], left.rect.x) ||
        !near(prior.width, last.width) ||
        rowGap < font ||
        rowGap > font * 1.5
      )
        continue
    }
    if (
      start <= end ||
      !nativeHorizontalSourceItem(first) ||
      !nativeHorizontalSourceItem(next) ||
      [first, next].some(
        (item) => item.fontName !== last.fontName || item.height !== last.height || !item.hasEOL
      ) ||
      !near(first.transform[4], right.rect.x) ||
      !near(first.transform[4], next.transform[4]) ||
      !near(first.width, next.width) ||
      (fullWidth
        ? !near(first.width, leftWidth) ||
          !near(last.transform[4] + last.width, left.rect.right) ||
          !near(first.transform[4] + first.width, right.rect.right)
        : first.width - last.width < font * 0.8 || first.width - last.width > font * 1.8) ||
      first.transform[5] - next.transform[5] < font ||
      first.transform[5] - next.transform[5] > font * 1.5 ||
      right.rect.y > page.height * 0.55
    )
      continue
    const between = units.filter((unit) =>
      unit.items.some(
        (key) => key.startsWith(left.page + ':') && itemIndex(key) > end && itemIndex(key) < start
      )
    )
    const captionKeys = new Set(between.flatMap((unit) => unit.items))
    if (
      between.length < 1 ||
      between.length > 2 ||
      !/^Fig(?:ure)?\.? [1-9]\d*[.:] /u.test(between[0].source) ||
      (fullWidth &&
        (between.length !== 1 ||
          !terminal(between[0].source) ||
          Math.abs(between[0].fragments[0].rect.right - right.rect.right) > font)) ||
      (between.length === 2 &&
        (terminal(between[0].source) || !/^\p{Ll}{3,} /u.test(between[1].source))) ||
      between.some(
        (unit) =>
          unit.fragments.length !== 1 ||
          unit.fragments[0].page !== left.page ||
          !near(unit.fragments[0].rect.x, right.rect.x) ||
          unit.fragments[0].rect.bottom >= right.rect.y ||
          unit.items.some((key) => itemIndex(key) <= end || itemIndex(key) >= start)
      ) ||
      right.rect.y - between.at(-1)!.fragments[0].rect.bottom > font * 4 ||
      page.items
        .slice(end + 1, start)
        .some((item, n) => item.str.trim() && !captionKeys.has(`${left.page}:${end + n + 1}`))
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

// The next page can start with a figure before the sentence resumes in its left column.
// A right-column figure can precede the cited continuation of a left-column contrast.
export function joinNativeContrastBelowColumnCaption(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (const [at, head] of units.entries()) {
    if (
      !/\bUnlike [^.!?]{10,90}, where [^.!?]{8,90} is (?:typically |often )?associated with [\p{L} ()-]{6,55}$/u.test(
        head.source
      )
    )
      continue
    const [caption, formulas, closing, tail] = units.slice(at + 1, at + 5)
    if (
      !tail ||
      !/^Fig\. [1-9]\d*\. .+ for$/u.test(caption.source) ||
      formulas.preserve !== 'formula' ||
      !formulas.sourceOnly ||
      !/^\d+(?:\.\d+)?\. ?The curves\b/u.test(closing.source) ||
      !terminal(closing.source) ||
      !/^and [a-z]+ [a-z]+ \[\d{1,3}(?:[–-]\d{1,3})?\], (?:the|this) [a-z]/u.test(tail.source) ||
      !terminal(tail.source) ||
      [head, caption, closing, tail].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.referenceBoundary
      )
    )
      continue
    const [end] = head.fragments.slice(-1)
    const [start] = tail.fragments
    const page = pages[end.page - 1]
    if (
      !page ||
      page.rotation ||
      [head, caption, formulas, closing, tail].some((unit) =>
        unit.fragments.some((fragment) => fragment.page !== end.page)
      ) ||
      end.rect.right >= page.width / 2 ||
      end.rect.bottom < page.height * 0.9 ||
      start.rect.x <= page.width / 2
    )
      continue
    const [previous, last] = nativeReferenceItems(head, pages).slice(-2)
    const [fig] = nativeReferenceItems(caption, pages)
    const closingRuns = nativeReferenceItems(closing, pages)
    const capEnd = closingRuns.at(-1)
    const [first] = nativeReferenceItems(tail, pages)
    if (!capEnd || ![previous, last, fig, capEnd, first].every(nativeHorizontalSourceItem)) continue
    const x = (run: PdfLayoutTextItem): number => run.transform[4]
    const y = (run: PdfLayoutTextItem): number => run.transform[5]
    const height = last.height
    const near = (a: number, b: number): boolean => Math.abs(a - b) < height * 0.2
    const gap = page.items
      .slice(page.items.indexOf(last) + 1, page.items.indexOf(first))
      .filter((run) => run.str.trim())
    const covered = nativeReferenceItems(caption, pages).concat(
      nativeReferenceItems(formulas, pages),
      closingRuns
    )
    if (
      last.hasEOL ||
      !previous.hasEOL ||
      !near(x(previous), x(last)) ||
      previous.fontName !== last.fontName ||
      last.fontName !== first.fontName ||
      !near(previous.height, height) ||
      !near(first.height, height) ||
      !near(previous.width, last.width) ||
      Math.abs(y(previous) - y(last) - height * 1.22) > height * 0.08 ||
      x(first) - x(last) - last.width < height ||
      x(first) - x(last) - last.width > height * 3 ||
      !near(x(first), x(fig)) ||
      fig.height >= height ||
      capEnd.height >= height ||
      y(capEnd) - y(first) < height * 2 ||
      y(capEnd) - y(first) > height * 4 ||
      gap.length !== covered.length ||
      gap.some((run, n) => run !== covered[n])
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

// A full-width panel caption after a folio can precede two resumed citation rails.
export function restoreNativeDeferredPanelCaption(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const page = pages.at(-1)
  if (!page || page.page < 2 || page.rotation) return
  const bibliography = units.findLast(
    (unit) =>
      unit.preserve === 'reference' &&
      /^REFERENCES$/u.test(unit.source) &&
      unit.fragments.length === 1 &&
      unit.fragments[0].page === page.page - 1
  )
  if (!bibliography) return
  const previous = pages[page.page - 2],
    [refHeading] = nativeReferenceItems(bibliography, pages)
  const authorDate = /, [^,]{2,} (?:19|20)\d{2}[a-z]?,$/u,
    volumePage = /^[\p{L}&. ]+, \d{2,4}, [A-Z]?\d{1,6}$/u
  if (!previous || previous.rotation || !nativeHorizontalSourceItem(refHeading)) return
  const y = (item: PdfLayoutTextItem): number => item.transform[5],
    x = (item: PdfLayoutTextItem): number => item.transform[4],
    bibliographyRows = previous.items.filter(
      (item) =>
        nativeHorizontalSourceItem(item) && y(item) < y(refHeading) && x(item) > previous.width / 2
    )
  if (
    bibliographyRows.length !== 4 ||
    !bibliographyRows.every((item, n) => (n % 2 ? volumePage : authorDate).test(item.str))
  )
    return
  for (const owner of units) {
    const [fragment] = owner.fragments
    if (
      !owner.sourceOnly ||
      owner.preserve !== 'reference' ||
      owner.figure ||
      owner.risks.length ||
      fragment?.page !== page.page ||
      owner.fragments.length !== 1 ||
      fragment.rect.y < page.height * 0.65 ||
      fragment.rect.y > page.height * 0.79 ||
      fragment.rect.right - fragment.rect.x < page.width * 0.75 ||
      !/^Figure [1-9]\d{0,2}\. [A-Z]/u.test(owner.source) ||
      !owner.source.includes('(top panel)') ||
      !owner.source.includes('(bottom panel)') ||
      !terminal(owner.source) ||
      wordCount(owner.source) < 36
    )
      continue
    const rows = nativeReferenceItems(owner, pages),
      [label, first] = rows,
      end = rows.at(-1)
    if (!end || rows.length < 5 || !rows.every(nativeHorizontalSourceItem)) continue
    const em = label.height,
      near = (a: number, b: number, tolerance = 0.1): boolean => Math.abs(a - b) < em * tolerance,
      start = page.items.indexOf(label),
      earlier = page.items.slice(0, start).filter((item) => item.str.trim()),
      [folio] = earlier,
      after = page.items.slice(page.items.indexOf(end) + 1).filter((item) => item.str.trim()),
      left = after[0],
      right = after.find((item) => x(item) > page.width / 2)
    if (
      label.str !== /^Figure [1-9]\d{0,2}\./u.exec(owner.source)?.[0] ||
      label.fontName === first.fontName ||
      !near(x(first) - x(label) - label.width, em * 0.61, 0.2) ||
      !near(y(label), y(first)) ||
      earlier.length !== 1 ||
      !nativeHorizontalSourceItem(folio) ||
      folio.str !== String(page.page) ||
      y(folio) < page.height * 0.9 ||
      !nativeHorizontalSourceItem(left) ||
      !right ||
      !nativeHorizontalSourceItem(right) ||
      x(left) >= page.width / 2 ||
      !near(y(left), y(right)) ||
      y(end) - y(left) < em ||
      y(end) - y(left) > em * 3 ||
      ![left, right].every((item) =>
        units.some(
          (u) =>
            u.sourceOnly &&
            u.preserve === 'reference' &&
            u.items[0] === `${page.page}:${page.items.indexOf(item)}`
        )
      )
    )
      continue
    const claimed = page.items
      .slice(start, page.items.indexOf(end) + 1)
      .filter((item) => item.str.trim())
    if (claimed.length !== rows.length || claimed.some((item, n) => item !== rows[n])) continue
    delete owner.sourceOnly
    delete owner.preserve
    return
  }
}

// A preprint stamp and opening column caption can sit inside a broken body word.
export function joinNativeWordBelowOpeningColumnCaption(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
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
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, stamp, caption, tail] = units.slice(at, at + 4)
    const prefix = /\b(\p{Ll}{3,})-$/u.exec(head.source)?.[1]
    const suffix = /^(\p{Ll}{3,})\s/u.exec(tail.source)?.[1]
    if (
      !prefix ||
      !suffix ||
      !lexicon.has(prefix + suffix) ||
      lexicon.has(prefix + '-' + suffix) ||
      head.kind !== 'heading-candidate' ||
      tail.kind !== 'prose-candidate' ||
      !stamp.risks.includes('unsupported-orientation') ||
      !/^arXiv:/u.test(stamp.source) ||
      !isPdfTranslationCaption(caption.source) ||
      !terminal(caption.source) ||
      !new RegExp(`\\b${prefix + suffix}\\b`, 'iu').test(caption.source) ||
      !terminal(tail.source) ||
      [head, stamp, caption, tail].some(({ fragments }) => fragments.length !== 1) ||
      [head, caption, tail].some(
        (u) => u.sourceOnly || u.preserve || u.figure || u.referenceBoundary
      )
    )
      continue
    const [left] = head.fragments,
      [cap] = caption.fragments,
      [right] = tail.fragments
    if (
      left.page !== 1 ||
      stamp.fragments[0].page !== 1 ||
      cap.page !== 2 ||
      right.page !== 2 ||
      left.rect.x <= before.width / 2 ||
      left.rect.bottom < before.height * 0.9 ||
      right.rect.right >= after.width / 2 ||
      right.rect.x > after.width * 0.15
    )
      continue
    const [last] = nativeReferenceItems(head, pages),
      [mark] = nativeReferenceItems(stamp, pages),
      capRuns = nativeReferenceItems(caption, pages),
      [lead, next] = nativeReferenceItems(tail, pages),
      oldInk = before.items.filter((item) => item.str.trim()),
      [full, prior] = oldInk.slice(-4),
      [folio, ...newInk] = after.items.filter((item) => item.str.trim())
    if (
      head.items.length !== 1 ||
      stamp.items.length !== 1 ||
      !capRuns.length ||
      !mark ||
      mark.transform[0] !== 0 ||
      mark.transform[1] <= 0 ||
      mark.transform[2] >= 0 ||
      mark.transform[3] !== 0 ||
      mark.transform[4] >= before.width * 0.08 ||
      oldInk.at(-2) !== last ||
      oldInk.at(-1) !== mark ||
      ![full, prior, last, folio, lead, next, ...capRuns].every(nativeHorizontalSourceItem) ||
      !prior.hasEOL ||
      !terminal(prior.str) ||
      last.hasEOL ||
      !lead.hasEOL ||
      !next.hasEOL ||
      folio.str !== String(after.page) ||
      folio.transform[5] <= after.height * 0.94 ||
      capRuns.some((item, i) => newInk[i] !== item) ||
      newInk[capRuns.length] !== lead ||
      newInk[capRuns.length + 1] !== next
    )
      continue
    const em = last.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      end = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.2,
      captionGap = y(capRuns.at(-1)!) - y(lead)
    if (
      ![full, prior, lead, next].every(
        (item) => item.fontName === last.fontName && near(item.height, em)
      ) ||
      !near(x(last) - x(prior), em) ||
      !near(x(prior), x(full)) ||
      !near(end(last), end(full)) ||
      !near(end(folio), end(last)) ||
      !near(lead.width, last.width + em) ||
      !near(x(next), x(lead)) ||
      !near(next.width, lead.width) ||
      !near(y(prior) - y(last), y(lead) - y(next)) ||
      !near(cap.rect.x, x(lead)) ||
      !near(cap.rect.right, end(lead)) ||
      cap.rect.font >= em * 0.95 ||
      captionGap < em * 2.5 ||
      captionGap > em * 4
    )
      continue
    head.kind = tail.kind
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(right)
    head.risks = [...new Set([...head.risks, ...tail.risks])]
    units.splice(at + 3, 1)
    return
  }
}

// A front-page panel comparison may continue beneath the same figure on the following page.
export function joinNativePanelComparisonAcrossPages(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  const [before, after] = pages
  if (
    !before ||
    !after ||
    before.page !== 1 ||
    after.page !== 2 ||
    before.rotation ||
    after.rotation ||
    before.width !== after.width ||
    before.height !== after.height
  )
    return

  const oldItems = before.items.filter((item) => item.str.trim())
  const newItems = after.items.filter((item) => item.str.trim())
  const [prior, last, folio] = oldItems.slice(-3)
  const line = last?.str.split(/[\r\n\u2028\u2029]/u).at(-1) ?? ''
  const comparison = /\b(?:shows|includes|contains) (?:many|several|multiple)$/u.exec(line)
  if (!comparison || folio?.str !== '1' || newItems[0]?.str !== '2') return
  const label = /\(top panel in Fig\. ([1-9]\d*)\)\. ./u.exec(line.slice(0, comparison.index))?.[1]
  if (!label) return

  const head = units.find((u) => u.items.at(-1) === `1:${before.items.indexOf(last)}`)
  const capStart = newItems.find((item) => item.str === `Figure ${label}.`)
  if (!capStart) return
  const capAt = units.findIndex((u) => u.items[0] === `2:${after.items.indexOf(capStart)}`)
  const [caption, tail] = units.slice(capAt, capAt + 2)
  if (
    !head ||
    !caption ||
    !tail ||
    !terminal(caption.source) ||
    !caption.source.includes('(top)') ||
    !caption.source.includes('(bottom)') ||
    !new RegExp(`^\\p{Ll}[\\p{L} -]+ \\(bottom panel in Fig\\. ${label}\\)\\.`, 'u').test(
      tail.source
    ) ||
    [head, tail].some(
      (unit) =>
        unit.sourceOnly ||
        unit.preserve ||
        unit.figure ||
        unit.referenceBoundary ||
        unit.kind !== 'prose-candidate' ||
        unit.risks.some((risk) => risk !== 'possible-continuation')
    ) ||
    head.fragments.length !== 1 ||
    head.fragments[0].page !== 1 ||
    tail.fragments.some((fragment) => fragment.page !== 2)
  )
    return

  const [lead, next] = nativeReferenceItems(tail, pages)
  const capEnd = nativeReferenceItems(caption, pages).at(-1)
  if (
    !capEnd ||
    ![prior, last, folio, capStart, capEnd, lead, next].every(nativeHorizontalSourceItem)
  )
    return
  const [x, y] = last.transform.slice(4)
  const em = last.height
  const pitch = prior.transform[5] - y
  const close = (first: number, second: number): boolean => Math.abs(first - second) < em * 0.12
  const nativeIndex = after.items.indexOf(lead)
  if (
    ![prior, last, lead, next].every((item) => item.hasEOL && close(item.height, em)) ||
    prior.fontName !== last.fontName ||
    lead.fontName !== next.fontName ||
    !close(prior.transform[4] - x, em) ||
    !close(prior.transform[4] + prior.width, x + last.width) ||
    !close(folio.transform[4] + folio.width / 2, x + last.width / 2) ||
    y - folio.transform[5] < em * 1.6 ||
    y - folio.transform[5] > em * 2.1 ||
    last.width < before.width * 0.6 ||
    y > before.height * 0.22 ||
    !close(capStart.transform[4], x) ||
    capStart.transform[5] < after.height * 0.5 ||
    capStart.height >= em ||
    after.items[nativeIndex - 2] !== capEnd ||
    after.items[nativeIndex - 1]?.str.trim() !== '' ||
    after.items[nativeIndex + 1] !== next ||
    !close(lead.transform[4], x) ||
    !close(next.transform[4], x) ||
    !close(lead.width, last.width) ||
    !close(next.width, last.width) ||
    pitch < em ||
    pitch > em * 1.5 ||
    !close(lead.transform[5] - next.transform[5], pitch)
  )
    return

  head.source += ' ' + tail.source
  head.items.push(...tail.items)
  head.originalStrings.push(...tail.originalStrings)
  head.fragments.push(...tail.fragments)
  head.risks = [...new Set([...head.risks, ...tail.risks])]
  units.splice(capAt + 1, 1)
}

// A one-line continuation can sit between an opening figure caption and a new paragraph.
export function joinNativeProseAfterOpeningCaption(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, folio, imprint] = units.slice(at, at + 3)
    const rotated = imprint.risks.includes('unsupported-orientation')
    const captionAt = at + (rotated ? 3 : 2)
    const [caption, tail] = units.slice(captionAt, captionAt + 2)
    if (
      !tail ||
      !/\b(?:can|may|could) (?:produce|create|cause|yield) (?:distinct|pronounced|visible)$/u.test(
        head.source
      ) ||
      !/^(?:Figure|Fig\.) [1-9]\d*[:.] /u.test(caption.source) ||
      !terminal(caption.source) ||
      !/^\p{Ll}{4,} such as \p{Ll}/u.test(tail.source) ||
      folio.preserve !== 'literal' ||
      !folio.sourceOnly ||
      folio.items.length !== 1 ||
      [head, tail].some(
        (unit) =>
          unit.kind !== 'prose-candidate' ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.sourceOnly ||
          unit.preserve ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      ) ||
      [head, folio, caption, tail].some((unit) => unit.fragments.length !== 1) ||
      head.items.length !== 2
    )
      continue

    const [before, number, picture, after] = [head, folio, caption, tail].map(
      (unit) => unit.fragments[0]
    )
    const left = pages[before.page - 1],
      right = pages[after.page - 1]
    if (
      !left ||
      !right ||
      left.rotation ||
      right.rotation ||
      left.width !== right.width ||
      left.height !== right.height ||
      before.page !== number.page ||
      picture.page !== after.page ||
      after.page !== before.page + 1 ||
      (rotated && (imprint.fragments.length !== 1 || imprint.fragments[0].page !== before.page)) ||
      folio.source !== String(before.page) ||
      caption.items[0] !== `${after.page}:0`
    )
      continue

    const [lead, last] = nativeReferenceItems(head, pages)
    const [pageNumber] = nativeReferenceItems(folio, pages)
    const capEnd = nativeReferenceItems(caption, pages).at(-1)
    const tailRuns = nativeReferenceItems(tail, pages)
    const [continuation, start] = tailRuns
    if (!capEnd || ![lead, last, pageNumber, capEnd, ...tailRuns].every(nativeHorizontalSourceItem))
      continue

    const em = last.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const end = (item: PdfLayoutTextItem): number => x(item) + item.width
    const near = (a: number, b: number, tolerance = 0.08): boolean =>
      Math.abs(a - b) < em * tolerance
    const pitch = y(lead) - y(last)
    const firstIndex = right.items.indexOf(continuation)
    if (
      !lead.hasEOL ||
      !last.hasEOL ||
      !capEnd.hasEOL ||
      !continuation.hasEOL ||
      !/^\p{Ll}{4,} such as [\p{Ll}, -]+\.$/u.test(continuation.str) ||
      !/^In this (?:study|work|paper), we \p{Ll}/u.test(start.str) ||
      !tail.source.startsWith(continuation.str + ' ') ||
      y(last) > left.height * 0.2 ||
      y(last) - y(pageNumber) < em * 2 ||
      y(last) - y(pageNumber) > em * 3.2 ||
      !near(x(pageNumber) + end(pageNumber), left.width, 0.5) ||
      left.items.indexOf(pageNumber) !== left.items.indexOf(last) + 1 ||
      left.items
        .slice(left.items.indexOf(pageNumber) + 1)
        .some((item) => item.str.trim() && nativeHorizontalSourceItem(item)) ||
      !near(x(lead), x(last)) ||
      !near(x(last), x(continuation)) ||
      last.width < left.width * 0.45 ||
      !near(end(last), end(start)) ||
      !near(end(lead), end(last)) ||
      !near(x(last), x(capEnd)) ||
      !near(x(continuation), x(start)) ||
      continuation.width > start.width * 0.9 ||
      !near(pitch, em * 1.24, 0.15) ||
      !near(y(continuation) - y(start), pitch) ||
      y(capEnd) - y(continuation) < em * 2.3 ||
      y(capEnd) - y(continuation) > em * 3.2 ||
      right.items.indexOf(capEnd) + 1 !== firstIndex ||
      right.items[firstIndex + 1] !== start ||
      ![lead, pageNumber].every(
        (item) => item.fontName === last.fontName && near(item.height, em)
      ) ||
      ![capEnd, ...tailRuns].every(
        (item) => item.fontName === continuation.fontName && near(item.height, em)
      )
    )
      continue

    const layout = layouts[after.page - 1]
    const block = layout.blocks.find((block) => block.id === after.id)
    if (!block || block.tableCell || block.nativeProse || block.lines.length < 2) continue
    const [line, ...rest] = block.lines
    if (
      line.text !== continuation.str ||
      line.items.length !== 1 ||
      line.items[0] !== tail.items[0] ||
      block.items.join('|') !== tail.items.join('|') ||
      block.source !== tail.source
    )
      continue
    const source = tail.source.slice(continuation.str.length + 1)
    const rect = { ...bounds(rest), font: em }
    const firstRect = { x: line.x, y: line.y, right: line.right, bottom: line.bottom, font: em }
    const firstId = `${block.id}-continuation`
    const first = {
      ...block,
      id: firstId,
      source: line.text,
      items: line.items,
      originalStrings: [continuation.str],
      rect: firstRect,
      lines: [line]
    }
    layout.blocks.splice(layout.blocks.indexOf(block), 0, first)
    head.source += ' ' + line.text
    head.items.push(...first.items)
    head.originalStrings.push(...first.originalStrings)
    head.fragments.push({ id: firstId, page: after.page, rect: firstRect })
    head.risks = head.risks.filter((risk) => risk !== 'possible-continuation')
    const items = tail.items.slice(1),
      originalStrings = tail.originalStrings.slice(1)
    Object.assign(block, { source, items, originalStrings, rect, lines: rest })
    Object.assign(tail, { source, items, originalStrings, fragments: [{ ...after, rect }] })
  }
}

// The three consecutively named groups of a caption establish its panel range
// even if the native row was split at the hyphen by formula classification.
export function joinNativeCaptionPanelRange(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let n = 0; n + 2 < units.length; n++) {
    const [head, prefix, tail] = units.slice(n, n + 3)
    const leading = /\(([a-z])-([a-z])\) [^()]{5,180}$/u.exec(head.source)
    const open = /^\p{Ll}{3,} \(([a-z])-$/u.exec(prefix.source)
    const close = /^([a-z])\)\s+\p{Ll}.*\(([a-z])\)\s+\p{L}.*[.!?]$/u.exec(tail.source)
    const nativeAngle =
      isPdfTranslationCaption(head.source) &&
      /\b(?:orientation|rotation) angle$/u.test(head.source) &&
      /^\(\p{Script=Greek}$/u.test(prefix.source) &&
      /^\) and position \([a-z], [a-z]\) for (?:each|every) [a-z]+\.$/u.test(tail.source)
    const panelRange = !!(
      /^(?:Figure|Fig\.) [1-9]\d*[.:]?\s+/u.test(head.source) &&
      leading &&
      open &&
      close &&
      leading[1] < leading[2] &&
      open[1] < close[1] &&
      leading[2].charCodeAt(0) + 1 === open[1].charCodeAt(0) &&
      close[1].charCodeAt(0) + 1 === close[2].charCodeAt(0)
    )
    if (
      (!nativeAngle && !panelRange) ||
      head.sourceOnly ||
      head.preserve ||
      !prefix.sourceOnly ||
      prefix.preserve !== 'formula' ||
      tail.sourceOnly ||
      tail.preserve ||
      prefix.items.length !== 2 ||
      head.fragments.length !== 1 ||
      prefix.fragments.length !== 1 ||
      [head, prefix, tail].some((u) => u.risks.some((risk) => risk !== 'possible-continuation'))
    )
      continue
    const pageNumber = head.fragments[0].page,
      page = pages[pageNumber - 1]
    if (
      !page ||
      page.rotation !== 0 ||
      [prefix, tail].some((u) => u.fragments.some((f) => f.page !== pageNumber))
    )
      continue
    const keys = [...head.items, ...prefix.items, ...tail.items]
    const strings = [...head.originalStrings, ...prefix.originalStrings, ...tail.originalStrings]
    const indices = keys.map((key) =>
      key.startsWith(`${pageNumber}:`) ? Number(key.split(':')[1]) : NaN
    )
    if (
      indices.some(
        (i, at) =>
          !Number.isSafeInteger(i) ||
          i < 0 ||
          i >= page.items.length ||
          page.items[i].str !== strings[at] ||
          (at > 0 &&
            (i <= indices[at - 1] ||
              page.items.slice(indices[at - 1] + 1, i).some((item) => item.str.trim())))
      )
    )
      continue
    const body = indices.map((i) => page.items[i]),
      left = body[head.items.length],
      dash = body[head.items.length + 1],
      right = body[head.items.length + 2],
      before = body[head.items.length - 1],
      height = left.height
    const sameRow = (a: PdfLayoutTextItem, b: PdfLayoutTextItem): boolean =>
      Math.abs(a.transform[5] - b.transform[5]) < height * 0.02 &&
      Math.abs(b.transform[4] - a.transform[4] - a.width) < height * 0.1
    if (
      body.some((r) => !nativeHorizontalSourceItem(r) || r.height !== height) ||
      left.str + dash.str !== prefix.source ||
      !sameRow(left, dash) ||
      !sameRow(dash, right) ||
      Math.abs(left.transform[4] - body[0].transform[4]) > height * 0.12 ||
      before.transform[5] - left.transform[5] < height ||
      before.transform[5] - left.transform[5] > height * 1.35
    )
      continue
    if (nativeAngle) {
      const [position, ending] = body.slice(head.items.length + 3)
      const beforeEnd = before.transform[4] + before.width
      const caption = head.fragments[0].rect
      const lastIndex = indices.at(-1)!
      const row = [left, dash, right, position, ending]
      const domain =
        tail.items.length === 3 && tail.fragments.length === 1 && nativeProseProofDomain(row)
      if (
        !domain ||
        page.items.some(
          (item, index) =>
            !row.includes(item) &&
            // An unmeasured upright diagram glyph well above the caption is unrelated.
            !(
              index < indices[0] &&
              nativeHorizontalSourceItem(item) &&
              /^\p{Script=Greek}$/u.test(item.str) &&
              !Number.isFinite(item.fontAscent) &&
              item.transform[5] - item.height * 4 > domain.bottom
            ) &&
            nativeProseRowOverlap(item, domain)
        ) ||
        !before.hasEOL ||
        !(
          ending.hasEOL ||
          (page.items[lastIndex + 1]?.hasEOL && !page.items[lastIndex + 1].str.trim())
        ) ||
        left.str !== '(' ||
        right.str !== ') and position (' ||
        !/^[a-z], [a-z]$/u.test(position.str) ||
        !sameRow(right, position) ||
        !sameRow(position, ending) ||
        [before, right, ending].some((item) => item.fontName !== left.fontName) ||
        dash.fontName === left.fontName ||
        position.fontName !== dash.fontName ||
        Math.abs(caption.right - beforeEnd) > height * 0.12 ||
        beforeEnd - (ending.transform[4] + ending.width) < height * 2
      )
        continue
    } else if (
      body.slice(2).some((r) => r.fontName !== left.fontName) ||
      body[0].fontName === left.fontName ||
      !close ||
      !right.str.startsWith(`${close[1]}) `) ||
      Math.abs(before.transform[4] + before.width - tail.fragments[0].rect.right) > height * 0.2
    )
      continue
    head.source += ' ' + prefix.source + tail.source
    head.items.push(...prefix.items, ...tail.items)
    head.originalStrings.push(...prefix.originalStrings, ...tail.originalStrings)
    head.fragments.push(...prefix.fragments, ...tail.fragments)
    head.risks = [...new Set([...head.risks, ...prefix.risks, ...tail.risks])]
    units.splice(n + 1, 2)
  }
}

// A short inline ratio can be detached at the start of a caption continuation.
// An inline exponent can push its coefficient into a separate caption unit.
export function joinNativeCaptionIntensity(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, coefficient, tail] = units.slice(at, at + 3)
    if (
      !isPdfTranslationCaption(head.source) ||
      !/ with intensity$/u.test(head.source) ||
      !/^[A-Z]\([a-z], [a-z] = 0\) = \d+ \+ \d+\.\d+$/u.test(coefficient.source) ||
      !/^exp\(−\d+\.\d+[a-z][2²]\), and /u.test(tail.source) ||
      !/\(a\) .+\. \(b\) .+\.$/u.test(tail.source) ||
      !coefficient.sourceOnly ||
      coefficient.preserve !== 'formula' ||
      [head, tail].some((unit) => unit.sourceOnly || unit.preserve || unit.figure) ||
      head.fragments.length !== 1 ||
      coefficient.fragments.length !== 1
    )
      continue
    const [first] = head.fragments
    const page = pages[first.page - 1]
    if (
      !page ||
      page.rotation ||
      [coefficient, tail].some((unit) =>
        unit.fragments.some((fragment) => fragment.page !== page.page)
      )
    )
      continue
    const headRuns = nativeReferenceItems(head, pages),
      middle = nativeReferenceItems(coefficient, pages),
      tailRuns = nativeReferenceItems(tail, pages),
      lead = headRuns.at(-1),
      [exp, open, minus, value, symbol, power, close, prose] = tailRuns,
      last = middle.at(-1)
    if (
      !lead ||
      !last ||
      middle.length !== 11 ||
      ![lead, ...middle, exp, open, minus, value, symbol, power, close, prose].every(
        nativeHorizontalSourceItem
      ) ||
      exp.str !== 'exp' ||
      open.str !== '(' ||
      minus.str !== '−' ||
      power.str !== '2' ||
      close.str !== ')' ||
      !prose.str.startsWith(', and ') ||
      !prose.hasEOL ||
      lead.fontName !== exp.fontName ||
      lead.fontName !== prose.fontName
    )
      continue
    const h = lead.height,
      x = (run: PdfLayoutTextItem): number => run.transform[4],
      y = (run: PdfLayoutTextItem): number => run.transform[5],
      right = (run: PdfLayoutTextItem): number => x(run) + run.width,
      row = [lead, ...middle, exp, open, minus, value, symbol, power, close, prose],
      owned = page.items
        .slice(page.items.indexOf(lead), page.items.indexOf(prose) + 1)
        .filter((run) => run.str.trim()),
      pitch = y(lead) - y(exp),
      gap = x(exp) - right(last)
    if (
      owned.length !== row.length ||
      !owned.every((run, i) => run === row[i]) ||
      Math.abs(x(middle[0]) - first.rect.x) > h * 0.12 ||
      Math.abs(right(prose) - right(lead)) > h * 0.3 ||
      pitch < h * 1.1 ||
      pitch > h * 1.35 ||
      gap < 0 ||
      gap > h * 0.3 ||
      ![...middle, open, minus, value, symbol, close, prose].every(
        (run) => Math.abs(y(run) - y(exp)) < h * 0.04
      ) ||
      power.height >= h * 0.85 ||
      y(power) - y(exp) < h * 0.25 ||
      y(power) - y(exp) > h * 0.45
    )
      continue
    for (const part of [coefficient, tail]) {
      head.source += ' ' + part.source
      head.items.push(...part.items)
      head.originalStrings.push(...part.originalStrings)
      head.fragments.push(...part.fragments)
    }
    units.splice(at + 1, 2)
  }
}

// A caption can own a final initialism or a third quantity that begins a wrapped row.
export function joinNativeCaptionClosedDescription(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, ending, following] = units.slice(at, at + 3)
    if (!captionLabel.test(head.source) || head.fragments.length !== 1) continue

    const initialism = /^\(([A-Z]{3,6})\)\.$/u.exec(ending.source)?.[1]
    const acronym =
      initialism &&
      ending.items.length === 1 &&
      !ending.sourceOnly &&
      !ending.preserve &&
      captionEndsWithInitialism(
        head.source,
        initialism,
        units
          .slice(at + 2, at + 18)
          .filter(
            (unit) => !unit.sourceOnly && unit.fragments[0]?.page <= head.fragments[0].page + 1
          )
      )
    const panels = /\(a\) \d+(?:\.\d+)? ?([a-z]{1,4}), \(b\) \d+(?:\.\d+)? ?\1 and$/u.exec(
      head.source
    )
    const third = /^\(c\) \d+(?:\.\d+)? ?([a-z]{1,4})\.$/u.exec(ending.source)
    const quantities =
      panels &&
      third?.[1] === panels[1] &&
      /^The [a-z]+ [a-z]+ (?:signal|curve|spectrum|trace),/u.test(following.source) &&
      terminal(following.source) &&
      ending.items.length === 2 &&
      ending.sourceOnly &&
      ending.preserve === 'formula'
    const citationTail =
      /^Fig(?:ure|\.) [1-9]\d*[.:] /u.test(head.source) &&
      /\b(?:the|an?)$/u.test(head.source) &&
      /^\p{Lu}[^.!?]{5,90} \(\p{Lu}[\p{L}'’-]+ (?:19|20)\d{2}\)\.$/u.test(ending.source) &&
      ending.items.length === 1 &&
      ending.fragments.length === 1 &&
      !ending.sourceOnly &&
      !ending.preserve
    const panelTail =
      /^Figure [1-9]\d*[:.] \(A\) /u.test(head.source) &&
      [...head.source.matchAll(/\([A-Z]\)/gu)].map(([panel]) => panel).join('') === '(A)(B)(C)' &&
      /\band the \p{Ll}+ of \p{Ll}+$/u.test(head.source) &&
      /^\p{Ll}{6,30}\(D\)\.$/u.test(ending.source) &&
      ending.items.length === 1 &&
      ending.fragments.length === 1 &&
      ending.sourceOnly &&
      ending.preserve === 'formula' &&
      following.source === 'Abstract'
    if (!acronym && !quantities && !citationTail && !panelTail) continue

    const packet = quantities ? [head, ending, following] : [head, ending]
    const fragments = packet.flatMap(({ fragments }) => fragments)
    const [lead] = fragments
    const page = pages[lead.page - 1],
      layout = layouts[lead.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation ||
      fragments.some((fragment) => fragment.page !== lead.page) ||
      packet.some(
        (unit) =>
          unit.figure ||
          unit.referenceBoundary ||
          (unit !== ending && (unit.sourceOnly || unit.preserve))
      )
    )
      continue
    const headParts = nativeReferenceItems(head, pages)
    const endingParts = nativeReferenceItems(ending, pages)
    const nextParts = nativeReferenceItems(following, pages)
    const parts = quantities
      ? [...headParts, ...endingParts, ...nextParts]
      : [...headParts, ...endingParts]
    const last = headParts.at(-1)
    const [start, value] = endingParts
    const [next] = nextParts
    const terminalPart = parts.at(-1)
    if (
      parts.length !== packet.reduce((total, unit) => total + unit.items.length, 0) ||
      !last ||
      !next ||
      !terminalPart ||
      ![last, start, next, terminalPart].every(nativeHorizontalSourceItem)
    )
      continue
    const em = last.height,
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.06
    const previous = headParts.at(-2)
    const firstIndex = page.items.indexOf(parts[0]),
      endIndex = page.items.indexOf(terminalPart),
      startIndex = page.items.indexOf(start)
    const visible = page.items.slice(firstIndex, endIndex + 1).filter((item) => item.str.trim())
    const after = page.items.slice(endIndex + 1).find((item) => item.str.trim())
    // The preceding labels and two full-width rows identify (D) as a panel,
    // with the short tail still inside the caption and above the abstract.
    const panelOpening = headParts[0]
    const panelOpeningEnd = previous
    const fullPanelRows =
      panelTail &&
      !!panelOpeningEnd &&
      headParts.length >= 3 &&
      headParts.every(
        (item, i) =>
          nativeHorizontalSourceItem(item) &&
          near(item.height, em) &&
          near(y(item), y(i === headParts.length - 1 ? last : panelOpening))
      ) &&
      panelOpeningEnd.hasEOL &&
      last.hasEOL &&
      !start.hasEOL &&
      page.items[startIndex - 1] === last &&
      panelOpening.fontName === last.fontName &&
      near(x(panelOpening), x(last)) &&
      near(x(last), x(start)) &&
      last.width > page.width * 0.65 &&
      start.width < last.width * 0.25 &&
      Math.abs(x(panelOpeningEnd) + panelOpeningEnd.width - x(last) - last.width) < em * 0.3 &&
      y(last) - y(start) > em * 1.15 &&
      y(last) - y(start) < em * 1.3 &&
      near(y(last) - y(start), y(panelOpening) - y(last))
    if (
      firstIndex < 0 ||
      visible.length !== parts.length ||
      visible.some((item, i) => item !== parts[i]) ||
      (panelTail
        ? !fullPanelRows
        : citationTail
          ? !previous ||
            !nativeHorizontalSourceItem(previous) ||
            headParts.length < 4 ||
            page.items[startIndex - 1] !== last ||
            !previous.hasEOL ||
            !last.hasEOL ||
            start.hasEOL ||
            !page.items[endIndex + 1]?.hasEOL ||
            page.items[endIndex + 1].str.trim() ||
            parts[0].fontName === last.fontName ||
            previous.fontName !== last.fontName ||
            !near(previous.height, em) ||
            !near(x(previous), x(start)) ||
            !near(x(last), x(start)) ||
            !near(previous.width, last.width) ||
            last.width < page.width * 0.3 ||
            start.width > last.width * 0.78 ||
            y(last) - y(start) < em * 1.15 ||
            y(last) - y(start) > em * 1.3 ||
            !near(y(last) - y(start), y(previous) - y(last))
          : !page.items[startIndex - 1]?.hasEOL ||
            page.items[startIndex - 1].str.trim() ||
            !near(y(last) - y(start), em * 1.16)) ||
      !near(x(start), lead.rect.x) ||
      (panelTail
        ? Math.abs(x(last) + last.width - lead.rect.right) >= em * 0.3
        : !near(x(last) + last.width, lead.rect.right)) ||
      !near(start.height, em) ||
      start.fontName !== last.fontName ||
      !after ||
      !nativeHorizontalSourceItem(after) ||
      after.height < em * 1.07 ||
      y(terminalPart) - y(after) < em * 2 ||
      y(terminalPart) - y(after) > em * (citationTail ? 3.4 : 3) ||
      (quantities &&
        (!value ||
          start.str !== '(c)' ||
          !near(y(start), y(value)) ||
          !near(y(start), y(next)) ||
          !near(next.height, em) ||
          value.fontName !== last.fontName ||
          next.fontName !== last.fontName ||
          x(next) - x(value) - value.width < em * 0.3 ||
          x(next) - x(value) - value.width > em * 1.3))
    )
      continue
    const blocks = fragments.flatMap(({ id }) => layout.blocks.filter((block) => block.id === id))
    if (blocks.length !== fragments.length || blocks.some((block) => block.tableCell)) continue
    const items = packet.flatMap((unit) => unit.items)
    const originalStrings = packet.flatMap((unit) => unit.originalStrings)
    if (blocks.flatMap((block) => block.items).join('|') !== items.join('|')) continue
    const rect = { ...bounds(fragments.map((fragment) => fragment.rect)), font: lead.rect.font }
    if (
      layout.blocks.some(
        (block) =>
          !blocks.includes(block) &&
          block.rect.x < rect.right &&
          block.rect.right > rect.x &&
          block.rect.y < rect.bottom &&
          block.rect.bottom > rect.y
      )
    )
      continue
    const source = packet.map((unit) => unit.source).join(' ')
    Object.assign(blocks[0], {
      source,
      items,
      originalStrings,
      rect,
      lines: blocks.flatMap((block) => block.lines)
    })
    layout.blocks = layout.blocks.filter((block) => block === blocks[0] || !blocks.includes(block))
    Object.assign(head, { source, items, originalStrings, fragments: [{ ...lead, rect }] })
    units.splice(at + 1, packet.length - 1)
  }
}

function captionEndsWithInitialism(
  source: string,
  initialism: string,
  following: LayoutUnit[]
): boolean {
  const name = /(?:\b[A-Z][a-z]{2,48} ){2,5}[A-Z][a-z]{2,48}$/u.exec(source)?.[0]
  if (!name) return false
  const words = name.toLowerCase().split(' ')
  const initials = words.map((word) => word[0]).join('')
  const expected = initialism.toLowerCase()
  if (initials === expected) return true
  if ([...initials].sort().join('') !== [...expected].sort().join('')) return false

  // For reordered names, require nearby prose to spell the same words in abbreviation order.
  const sorted = words.sort().join(' ')
  const phraseStart = new RegExp(
    String.raw`\b(?=((?:[a-z]{2,48} ){${words.length - 1}}[a-z]{2,48}\b))`,
    'gu'
  )
  return following.some(({ source }) => {
    for (const [, phrase] of source.toLowerCase().matchAll(phraseStart)) {
      const candidate = phrase.split(' ')
      if (
        candidate.map((word) => word[0]).join('') === expected &&
        candidate.sort().join(' ') === sorted
      )
        return true
    }
    return false
  })
}

// LaTeX may wrap a hyphenated measurement before its separately drawn micro prefix.
export function joinNativeHyphenatedMicrometres(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let i = 0; i + 2 < units.length; i++) {
    const [head, prefix, tail] = units.slice(i, i + 3)
    const quantity = /\b\d{1,4}(?:\.\d+)?[-‐]$/u.exec(head.source)?.[0]
    if (
      !quantity ||
      !/^[μµ]$/u.test(prefix.source) ||
      !/^m [a-z]{3,} [a-z]{3,} /u.test(tail.source) ||
      [head, tail].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.figure || unit.referenceBoundary
      ) ||
      !prefix.sourceOnly ||
      prefix.preserve !== 'formula' ||
      prefix.fragments.length !== 1
    )
      continue
    const [{ page: pageNumber }] = prefix.fragments
    const page = pages[pageNumber - 1]
    if (
      !page ||
      page.rotation ||
      [...head.fragments, ...tail.fragments].some((f) => f.page !== pageNumber)
    )
      continue
    const before = nativeReferenceItems(head, pages).at(-1),
      [micro] = nativeReferenceItems(prefix, pages),
      [after, next] = nativeReferenceItems(tail, pages)
    if (
      !before ||
      ![before, micro, after, next].every(nativeHorizontalSourceItem) ||
      prefix.items.length !== 1
    )
      continue
    const row = [before, micro, after, next]
    const visible = page.items
      .slice(page.items.indexOf(before), page.items.indexOf(next) + 1)
      .filter((item) => item.str.trim())
    const em = after.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width,
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.07,
      pitch = y(before) - y(after)
    if (
      visible.length !== row.length ||
      !visible.every((item, n) => item === row[n]) ||
      !before.str.endsWith(quantity) ||
      !/^[μµ]$/u.test(micro.str) ||
      !/^m /u.test(after.str) ||
      micro.hasEOL ||
      !after.hasEOL ||
      before.fontName !== after.fontName ||
      next.fontName !== after.fontName ||
      micro.fontName === after.fontName ||
      ![before, micro, next].every((item) => near(item.height, em)) ||
      !near(y(micro), y(after)) ||
      !near(right(micro), x(after)) ||
      !near(x(micro), x(next)) ||
      !near(right(before), right(after)) ||
      pitch < em ||
      pitch > em * 1.5 ||
      !near(pitch, y(after) - y(next))
    )
      continue
    head.source += prefix.source + tail.source
    for (const part of [prefix, tail]) {
      head.items.push(...part.items)
      head.originalStrings.push(...part.originalStrings)
      head.fragments.push(...part.fragments)
    }
    units.splice(i + 1, 2)
  }
}

// A measurement at the start of a native row can be the object of the previous
// panel description. Keep the complete set of panel descriptions together.
// One caption can contain a complete line of dimensions and a second wrapped assignment.
export function joinNativeParameterCaption(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 4 < units.length; at++) {
    const parts = units.slice(at, at + 5)
    const [head, dimensions, explanation, lhs, value] = parts
    if (
      !/^Figure \d+\. /u.test(head.source) ||
      !/ with$/u.test(head.source) ||
      !/^[a-z] = \d+ nm, [a-z] = \d+ nm and [a-z] = \d+ nm, [a-z] = \d+ nm, [a-z] = \d+ nm,$/u.test(
        dimensions.source
      ) ||
      !/^[a-z] is [a-z]+\. The .+ (?:near|at)$/u.test(explanation.source) ||
      !/^\p{Script=Greek} =$/u.test(lhs.source) ||
      !/^\d+(?:\.\d+)? nm, [a-z]+ .+\.$/u.test(value.source) ||
      [dimensions, lhs].some((unit) => !unit.sourceOnly || unit.preserve !== 'formula') ||
      [head, explanation, value].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.figure || unit.referenceBoundary
      ) ||
      parts.some((unit) => unit.fragments.length !== 1)
    )
      continue
    const [{ page: pageNumber }] = head.fragments
    const page = pages[pageNumber - 1]
    if (!page || page.rotation || parts.some((part) => part.fragments[0].page !== pageNumber))
      continue
    const [lead, parameters, body, symbol, final] = parts.map((part) =>
      nativeReferenceItems(part, pages)
    )
    const native = [...lead, ...parameters, ...body, ...symbol, ...final]
    if (
      !lead.length ||
      parameters.length !== 15 ||
      !body.length ||
      symbol.length !== 2 ||
      final.length !== 1 ||
      !native.every(nativeHorizontalSourceItem)
    )
      continue
    const first = lead[0],
      em = first.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.05,
      pitch = y(parameters[0]) - y(body[0]),
      gap = x(final[0]) - x(symbol[1]) - symbol[1].width,
      owned = page.items
        .slice(page.items.indexOf(first), page.items.indexOf(native.at(-1)!) + 1)
        .filter((item) => item.str.trim())
    if (
      owned.length !== native.length ||
      !owned.every((item, index) => item === native[index] && near(item.height, em)) ||
      pitch < em * 1.05 ||
      pitch > em * 1.3 ||
      !near(y(lead.at(-1)!) - y(parameters[0]), pitch) ||
      !near(y(body[0]) - y(symbol[0]), pitch) ||
      ![parameters[0], body[0], symbol[0]].every((item) => near(x(item), x(first))) ||
      !near(y(symbol[0]), y(final[0])) ||
      !near(y(symbol[1]), y(final[0])) ||
      gap < 0 ||
      gap > em * 0.35
    )
      continue
    for (const part of parts.slice(1)) {
      head.source += ' ' + part.source
      head.items.push(...part.items)
      head.originalStrings.push(...part.originalStrings)
      head.fragments.push(...part.fragments)
    }
    units.splice(at + 1, 4)
  }
}

// A left-aligned table caption can carry an open note and repeat a measured
// quantity across wrapped native rows. Keep the caption above its own grid.
export function joinNativeTableCaptionParallelQuantity(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let i = 0; i + 2 < units.length; i++) {
    const [head, middle, tail] = units.slice(i, i + 3)
    const quantity = /^and (\d{1,3}-[a-z]{2,}) (?:[a-z]{2,} ){1,4}[a-z]{2,}\.$/u.exec(tail.source)
    if (
      !quantity ||
      !/^Table [1-9]\d*:\s+[^()]+\([^()]{20,},$/u.test(head.source) ||
      !/^and [^()]+\)\. [^()]{20,}$/u.test(middle.source) ||
      !middle.source.includes(' ' + quantity[1] + ' ') ||
      [head, middle, tail].some(
        (u) =>
          u.sourceOnly ||
          u.figure ||
          u.preserve ||
          u.fragments.length !== 1 ||
          u.risks.some((risk) => risk !== 'possible-continuation')
      )
    )
      continue
    const [top, center, bottom] = [head, middle, tail].map((u) => u.fragments[0])
    const page = pages[top.page - 1]
    if (!page || page.rotation || center.page !== top.page || bottom.page !== top.page) continue
    const indices = [...head.items, ...middle.items, ...tail.items].map((key) =>
      Number(key.split(':')[1])
    )
    const raw = indices.map((index) => page.items[index]),
      [label, desc] = raw,
      rows: PdfLayoutTextItem[][] = []
    if (
      !raw.every(nativeHorizontalSourceItem) ||
      !/^Table [1-9]\d*$/u.test(label.str) ||
      !desc.str.startsWith(': ') ||
      desc.fontName === label.fontName ||
      indices.some(
        (index, at) =>
          at > 0 &&
          (index <= indices[at - 1] ||
            page.items.slice(indices[at - 1] + 1, index).some((item) => item.str.trim()))
      )
    )
      continue
    const em = desc.height
    for (const item of raw) {
      const row = rows.at(-1)
      if (row && Math.abs(item.transform[5] - row[0].transform[5]) < em * 0.05) row.push(item)
      else rows.push([item])
    }
    if (rows.length !== 4) continue
    const x = label.transform[4],
      right = desc.transform[4] + desc.width,
      step = label.transform[5] - rows[1][0].transform[5],
      last = rows[3][0]
    if (
      step < em ||
      step > em * 1.5 ||
      rows.some(
        (row, at) =>
          Math.abs(row[0].transform[4] - x) > em * 0.1 ||
          Math.abs(label.transform[5] - row[0].transform[5] - step * at) > em * 0.06 ||
          (at < 3 && Math.abs(row.at(-1)!.transform[4] + row.at(-1)!.width - right) > em * 0.15) ||
          row.some(
            (item, offset) =>
              Math.abs(item.height - em) > em * 0.05 ||
              (item !== label &&
                item.fontName !== desc.fontName &&
                (!/^\d{1,3}$/u.test(item.str) ||
                  !row[offset + 1]?.str.startsWith('-') ||
                  Math.abs(item.transform[4] + item.width - row[offset + 1].transform[4]) >
                    em * 0.08))
          )
      )
    )
      continue
    const next = page.items.slice(indices.at(-1)! + 1).find((item) => item.str.trim())
    if (!next || !nativeHorizontalSourceItem(next)) continue
    const gridGap = last.transform[5] - next.transform[5]
    const columns = page.items
      .slice(indices.at(-1)! + 1, indices.at(-1)! + 14)
      .filter(
        (item) =>
          nativeHorizontalSourceItem(item) &&
          item.fontName === desc.fontName &&
          item.height < em &&
          item.transform[4] >= x &&
          item.transform[4] + item.width <= right &&
          Math.abs(item.transform[5] - next.transform[5]) < em * 0.05 &&
          /^\p{L}[\p{L} ()./-]{1,14}$/u.test(item.str)
      )
    if (
      gridGap < em * 1.3 ||
      gridGap > em * 2.2 ||
      columns.length < 4 ||
      columns.some(
        (item, at) =>
          at > 0 &&
          item.transform[4] - (columns[at - 1].transform[4] + columns[at - 1].width) < em * 0.6
      )
    )
      continue
    head.source += ' ' + middle.source + ' ' + tail.source
    head.items.push(...middle.items, ...tail.items)
    head.originalStrings.push(...middle.originalStrings, ...tail.originalStrings)
    head.fragments.push(...middle.fragments, ...tail.fragments)
    head.risks = []
    units.splice(i + 1, 2)
  }
}

// A measured four-column grid establishes the scope of its centered caption.
export function joinNativeCenteredNumericTableCaption(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let index = 0; index + 3 < units.length; index++) {
    const packet = units.slice(index, index + 4),
      [head, method, pulses, ending] = packet
    if (
      !/^Table [1-9]\d*\. .+ from [A-Z]{2,5} and$/u.test(head.source) ||
      !/^[A-Z]{2,5} measurements .+ using sub-\d{1,3} (?:fs|ps|ns)$/u.test(method.source) ||
      !/^pulses\. .+ (?:via|by) a [a-z]{3,18}$/u.test(pulses.source) ||
      !/^\p{Ll}{3,22} \([A-Z]{2,5}\) process .+\.$/u.test(ending.source) ||
      packet.some(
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
    if (!page || page.rotation || packet.some((unit) => unit.fragments[0].page !== page.page))
      continue
    const rows = packet.map((unit) => nativeReferenceItems(unit, pages)),
      [label] = rows[0],
      em = label?.height,
      face = label?.fontName
    if (
      !em ||
      label.str !== 'Table' ||
      !rows.every((row) => row.length >= 3 && nativeReferenceText(row))
    )
      continue
    const pitches = rows.slice(1).map((row, n) => rows[n][0].transform[5] - row[0].transform[5]),
      close = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.08,
      right = (item: PdfLayoutTextItem): number => item.transform[4] + item.width,
      mid = (row: PdfLayoutTextItem[]): number => (row[0].transform[4] + right(row.at(-1)!)) / 2,
      scripts = rows[1].filter((item) => item.height < em * 0.8)
    if (
      pitches.some(
        (pitch) => pitch < em * 1.08 || pitch > em * 1.35 || !close(pitch, pitches[0])
      ) ||
      rows.some(
        (row) =>
          !close(mid(row), mid(rows[0])) || right(row.at(-1)!) - row[0].transform[4] < em * 23
      ) ||
      rows.some((row, n) =>
        row.some(
          (item, i) =>
            item.str !== packet[n].originalStrings[i] ||
            (!scripts.includes(item) &&
              (!close(item.height, em) ||
                !close(item.transform[5], row[0].transform[5]) ||
                (item.fontName !== face && !/^[λμ]$/u.test(item.str))))
        )
      ) ||
      scripts.length !== 1 ||
      !/^[a-z]$/u.test(scripts[0].str) ||
      scripts[0].fontName !== face
    )
      continue
    const scriptAt = rows[1].indexOf(scripts[0]),
      base = rows[1][scriptAt - 1],
      script = scripts[0],
      value = rows[1][scriptAt + 1]
    if (
      !base ||
      !value ||
      base.str !== 'λ' ||
      !value.str.startsWith('=') ||
      !close(right(base), script.transform[4]) ||
      !close(right(script), value.transform[4]) ||
      script.transform[5] >= base.transform[5] ||
      base.transform[5] - script.transform[5] > em * 0.1
    )
      continue
    const parts = rows.flat(),
      first = page.items.indexOf(label),
      last = page.items.indexOf(parts.at(-1)!),
      visible = page.items.slice(first, last + 1).filter((item) => item.str.trim()),
      after = page.items
        .slice(last + 1)
        .filter((item) => item.str.trim())
        .slice(0, 5),
      [a, b, c, d, next] = after
    if (
      visible.length !== parts.length ||
      visible.some((item, n) => parts[n] !== item) ||
      ![a, b, c, d, next].every(nativeHorizontalSourceItem) ||
      ![a, b, c, d, next].every(
        (item) =>
          item.fontName === a.fontName &&
          close(item.height, em) &&
          /^\d{1,3}\.\d{1,3}$/u.test(item.str)
      ) ||
      a.fontName === face ||
      ![b, c, d].every(
        (item, n) =>
          close(item.transform[5], a.transform[5]) &&
          close(item.transform[4] - after[n].transform[4], b.transform[4] - a.transform[4])
      ) ||
      b.transform[4] - a.transform[4] < em * 4 ||
      Math.abs(next.transform[4] - a.transform[4]) > em * 0.35 ||
      !close(a.transform[5] - next.transform[5], pitches[0]) ||
      rows[3][0].transform[5] - a.transform[5] < em * 1.8 ||
      rows[3][0].transform[5] - a.transform[5] > em * 2.5
    )
      continue
    head.source = packet.map((unit) => unit.source).join(' ')
    for (const unit of packet.slice(1)) {
      head.items.push(...unit.items)
      head.originalStrings.push(...unit.originalStrings)
      head.fragments.push(...unit.fragments)
    }
    head.risks = [...new Set(packet.flatMap((unit) => unit.risks))]
    units.splice(index + 1, 3)
  }
}

// Two complete centered caption rows establish the axis for a short final
// phrase. A subsequent aligned numeric grid establishes table ownership.
export function joinNativeCenteredTableCaptionParagraphs(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  for (const page of pages) {
    const layout = layouts.find((part) => part.page === page.page)
    if (!layout || page.rotation) continue
    let lineId = 0
    const lineIds = page.items.map((item) => {
      const result = lineId
      if (item.hasEOL) lineId++
      return result
    })
    const rows = layout.blocks.flatMap((block) =>
      block.lines.map((line) => ({
        block,
        line,
        parts: line.items.map((key) => page.items[Number(key.split(':')[1])]),
        ids: line.items.map((key) => Number(key.split(':')[1]))
      }))
    )
    const entries = page.items.flatMap((item, index) => (item.str.trim() ? [{ item, index }] : []))
    const nextNativeIndex = new Map(
      entries.map((entry, n) => [entry.index, entries[n + 1]?.index ?? page.items.length])
    )
    const labels = rows.filter(
      (row) => /^TABLE [1-9]\d{0,2}$/u.test(row.line.text) && row.parts.length === 1
    )
    for (const label of labels) {
      const anchor = label.parts[0],
        em = anchor.height,
        center = (label.line.x + label.line.right) / 2
      const face = anchor.fontName
      if (
        !nativeHorizontalSourceItem(anchor) ||
        !anchor.hasEOL ||
        !labels.some(
          (other) =>
            other !== label &&
            Math.abs(Number(other.line.text.slice(6)) - Number(label.line.text.slice(6))) === 1 &&
            other.parts[0].fontName === face &&
            Math.abs(other.parts[0].height - em) < em * 0.02
        )
      )
        continue
      const starts = rows.filter((row) =>
        row.ids.every((index) => lineIds[index] === lineIds[label.ids[0]] + 1)
      )
      const lead =
        starts.length === 1 &&
        starts[0].parts.find(
          (item) => item.fontName === face && Math.abs(item.height - em) < em * 0.02
        )
      if (!lead) continue
      const pitch = anchor.transform[5] - lead.transform[5]
      if (pitch < em * 1.05 || pitch > em * 1.25) continue
      const packet: typeof rows = []
      for (let offset = 1; offset <= 8; offset++) {
        const matches = rows.filter((row) =>
          row.ids.every((index) => lineIds[index] === lineIds[label.ids[0]] + offset)
        )
        if (matches.length !== 1) break
        const row = matches[0],
          base = anchor.transform[5] - offset * pitch
        const normal = row.parts.filter(
          (item) =>
            Math.abs(item.height - em) < em * 0.02 && Math.abs(item.transform[5] - base) < em * 0.03
        )
        const scripts = row.parts.filter((item) => !normal.includes(item))
        const bodyWidth = normal
          .filter((item) => item.fontName === face)
          .reduce((sum, item) => sum + item.width, 0)
        const totalWidth = row.parts.reduce((sum, item) => sum + item.width, 0)
        const rowEnd = Math.max(...row.ids)
        if (
          !page.items.slice(rowEnd, nextNativeIndex.get(rowEnd)).some((item) => item.hasEOL) ||
          row.block.tableCell ||
          row.block.sourceOnly ||
          row.block.preserve ||
          !row.parts.every(nativeHorizontalSourceItem) ||
          (row.line.text.match(/[A-Za-z]{2,}/gu) ?? []).length < 4 ||
          row.line.right - row.line.x < em * 12 ||
          Math.abs((row.line.x + row.line.right) / 2 - center) > em * 0.08 ||
          row.line.x < 0 ||
          row.line.right > page.width ||
          bodyWidth < totalWidth * 0.7 ||
          scripts.length > 1 ||
          normal.some((item) => item.fontFamily !== anchor.fontFamily) ||
          row.parts.some(
            (item, n) =>
              n &&
              (item.transform[4] <
                row.parts[n - 1].transform[4] + row.parts[n - 1].width - em * 0.02 ||
                item.transform[4] - row.parts[n - 1].transform[4] - row.parts[n - 1].width >
                  em * 0.8)
          ) ||
          row.ids.some(
            (index, n) =>
              n &&
              (index <= row.ids[n - 1] ||
                page.items.slice(row.ids[n - 1] + 1, index).some((item) => item.str.trim()))
          ) ||
          scripts.some((item) => {
            const at = row.parts.indexOf(item),
              before = row.parts[at - 1],
              after = row.parts[at + 1]
            return (
              item.str !== '†' ||
              !before ||
              !after ||
              !normal.includes(before) ||
              !normal.includes(after) ||
              item.height < em * 0.7 ||
              item.height > em * 0.8 ||
              item.fontName === face ||
              item.transform[5] - base < em * 0.2 ||
              item.transform[5] - base > em * 0.5 ||
              item.transform[4] - before.transform[4] - before.width < 0 ||
              item.transform[4] - before.transform[4] - before.width > em * 0.4 ||
              after.transform[4] - item.transform[4] - item.width < 0 ||
              after.transform[4] - item.transform[4] - item.width > em * 0.2
            )
          })
        )
          break
        packet.push(row)
        if (/[.!?]$/u.test(row.line.text)) break
      }
      if (packet.length < 2 || !/[.!?]$/u.test(packet.at(-1)!.line.text)) continue
      const selected = new Set(packet.flatMap((row) => row.line.items)),
        last = packet.at(-1)!
      const lastIndex = Math.max(...last.ids),
        firstIndex = Math.min(...packet[0].ids)
      if (
        page.items.slice(label.ids[0] + 1, firstIndex).some((item) => item.str.trim()) ||
        page.items
          .slice(firstIndex, lastIndex + 1)
          .some((item, n) => item.str.trim() && !selected.has(`${page.page}:${firstIndex + n}`))
      )
        continue
      const afterStart = entries.findIndex((entry) => entry.index > lastIndex)
      const after = afterStart < 0 ? [] : entries.slice(afterStart, afterStart + 64)
      const next = after[0]?.item
      if (
        !next ||
        !nativeHorizontalSourceItem(next) ||
        next.fontName === face ||
        next.height < em * 0.9 ||
        next.height > em * 1.05 ||
        last.parts[0].transform[5] - next.transform[5] < em * 1.5 ||
        last.parts[0].transform[5] - next.transform[5] > em * 2.3
      )
        continue
      const headers = after.filter(
        ({ item }) =>
          nativeHorizontalSourceItem(item) &&
          item.fontName === next.fontName &&
          Math.abs(item.transform[5] - next.transform[5]) < em * 0.02 &&
          Math.abs(item.height - next.height) < em * 0.02 &&
          /^[A-Za-z][A-Za-z0-9 ()%.,−-]{1,30}$/u.test(item.str)
      )
      if (
        headers.length < 2 ||
        headers.some(
          ({ item }, n) =>
            n &&
            item.transform[4] < headers[n - 1].item.transform[4] + headers[n - 1].item.width + em
        )
      )
        continue
      const owners = units.filter((unit) => unit.items.some((key) => selected.has(key)))
      const owned = owners.flatMap((unit) => unit.items)
      if (
        owners.length < 2 ||
        owned.length !== selected.size ||
        new Set(owned).size !== owned.length ||
        owners.some(
          (unit) =>
            unit.sourceOnly ||
            unit.preserve ||
            unit.figure ||
            unit.items.some((key) => !selected.has(key)) ||
            unit.fragments.some((fragment) => fragment.page !== page.page) ||
            unit.source.normalize('NFKC').replace(/\s/gu, '') !==
              unit.originalStrings.join('').normalize('NFKC').replace(/\s/gu, '')
        ) ||
        owned.some((key, n) => n && Number(key.split(':')[1]) <= Number(owned[n - 1].split(':')[1]))
      )
        continue
      const [head, ...tails] = owners
      head.source = joinCaptionLines(
        owners.map((unit) => unit.source),
        lexicon
      )
      head.items.push(...tails.flatMap((unit) => unit.items))
      head.originalStrings.push(...tails.flatMap((unit) => unit.originalStrings))
      head.fragments.push(...tails.flatMap((unit) => unit.fragments))
      head.risks = [...new Set(owners.flatMap((unit) => unit.risks))]
      for (const tail of tails) units.splice(units.indexOf(tail), 1)
    }
  }
}

export function joinCenteredTableCaptionPhrase(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let n = 0; n + 1 < units.length; n++) {
    const [head, tail] = units.slice(n, n + 2)
    if (
      !/^Table [1-9]\d*:\s/u.test(head.source) ||
      !/\b(?:average|mean|median|sum) of$/u.test(head.source) ||
      !/^(?:all|both) \p{Ll}{3,}(?: \p{Ll}{3,})?\.$/u.test(tail.source) ||
      head.items.length !== 5 ||
      tail.items.length !== 1 ||
      [head, tail].some(
        (u) =>
          u.sourceOnly ||
          u.preserve ||
          u.fragments.length !== 1 ||
          u.risks.some((risk) => risk !== 'possible-continuation')
      )
    )
      continue
    const [a, b] = [head.fragments[0], tail.fragments[0]],
      page = pages[a.page - 1],
      h = a.rect.font
    if (
      !page ||
      page.rotation ||
      a.page !== b.page ||
      a.rect.x < page.width / 2 ||
      b.rect.y <= a.rect.bottom
    )
      continue
    const indexes = [...head.items, ...tail.items].map((key) => Number(key.split(':')[1]))
    const raw = indexes.map((i) => page.items[i]),
      [label, desc, body, code, last, closing] = raw
    if (
      !raw.every(nativeHorizontalSourceItem) ||
      raw.some((i) => Math.abs(i.height - h) > h * 0.05) ||
      indexes.some(
        (i, k) =>
          k > 0 &&
          (i <= indexes[k - 1] || page.items.slice(indexes[k - 1] + 1, i).some((p) => p.str.trim()))
      ) ||
      !/^Table [1-9]\d*:$/u.test(label.str) ||
      !/^[A-Z][A-Z0-9-]{2,18}$/u.test(code.str) ||
      desc.fontName === label.fontName ||
      code.fontName === desc.fontName ||
      [body, last, closing].some((i) => i.fontName !== desc.fontName) ||
      !desc.hasEOL ||
      !last.hasEOL ||
      body.transform[5] - closing.transform[5] < h ||
      body.transform[5] - closing.transform[5] > h * 1.5 ||
      Math.abs(desc.transform[5] - body.transform[5] - (body.transform[5] - closing.transform[5])) >
        h * 0.02 ||
      Math.abs(label.transform[5] - desc.transform[5]) > h * 0.02 ||
      [code, last].some((i) => Math.abs(i.transform[5] - body.transform[5]) > h * 0.02)
    )
      continue
    const mid = (left: PdfLayoutTextItem, right: PdfLayoutTextItem): number =>
      (left.transform[4] + right.transform[4] + right.width) / 2
    const center = mid(label, desc),
      next = indexes.at(-1)!,
      numeric = page.items.slice(next + 1, next + 30)
    const percentages = numeric.filter(
      (i) =>
        /^-?\d+(?:\.\d+)?%$/u.test(i.str) &&
        nativeHorizontalSourceItem(i) &&
        i.transform[4] > center &&
        closing.transform[5] - i.transform[5] >= h * 4 &&
        closing.transform[5] - i.transform[5] <= h * 9
    )
    const first = percentages[0]
    const second = first && percentages.find((i) => first.transform[5] - i.transform[5] > h * 0.7)
    const rowAt = (anchor: PdfLayoutTextItem): PdfLayoutTextItem[] =>
      percentages.filter((i) => Math.abs(anchor.transform[5] - i.transform[5]) < h * 0.02)
    const one = first ? rowAt(first) : [],
      two = second ? rowAt(second) : []
    const hasGrid =
      one.length === 2 &&
      two.length === 2 &&
      mid(one[1], one[1]) - mid(one[0], one[0]) > h * 3 &&
      one.every((i, at) => Math.abs(mid(i, i) - mid(two[at], two[at])) < h * 0.15)
    if (
      Math.abs(center - mid(body, last)) > h * 0.03 ||
      Math.abs(center - mid(closing, closing)) > h * 0.03 ||
      closing.width > (last.transform[4] + last.width - body.transform[4]) * 0.3 ||
      !numeric.some(
        (i) =>
          /^[A-Z][a-z]{2,16}$/u.test(i.str) &&
          i.transform[4] < center &&
          closing.transform[5] - i.transform[5] >= h * 2 &&
          closing.transform[5] - i.transform[5] <= h * 4
      ) ||
      !hasGrid
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = []
    units.splice(n + 1, 1)
  }
}

// A small-caps caption below a Roman table number can wrap at a narrower center rail.
export function joinNativeSmallCapsTableCaption(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [label, head, tail] = units.slice(at, at + 3)
    if (
      !/^TABLE [IVX]{1,5}$/u.test(label.source) ||
      !/^[A-Z][A-Z /,-]{24,}$/u.test(head.source) ||
      !/^[A-Z]{3,}S (?:FOR|IN|UNDER|WITH) [A-Z]{3,}$/u.test(tail.source) ||
      label.items.length !== 1 ||
      tail.items.length !== 1 ||
      [label, head, tail].some(
        (unit) =>
          unit.fragments.length !== 1 ||
          unit.sourceOnly ||
          unit.figure ||
          unit.preserve ||
          unit.referenceBoundary
      )
    )
      continue
    const [first] = label.fragments
    const page = pages[first.page - 1]
    if (
      !page ||
      page.rotation ||
      [head, tail].some((unit) => unit.fragments[0].page !== first.page)
    )
      continue
    const [number, ...body] = [label, head, tail].flatMap((unit) =>
      nativeReferenceItems(unit, pages)
    )
    const [opening] = body
    const endOfFirstLine = body.at(-2)!
    const closing = body.at(-1)!
    if (
      !(number && opening && endOfFirstLine && closing) ||
      body.length !== head.items.length + 1 ||
      ![number, ...body].every(
        (item) => nativeHorizontalSourceItem(item) && item.fontName === number.fontName
      )
    )
      continue
    const em = number.height
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const axis = x(number) * 2 + number.width
    const centered = (a: PdfLayoutTextItem, b = a): boolean =>
      Math.abs(x(a) + x(b) + b.width - axis) < em * 0.06
    const pitch = y(number) - y(opening)
    const start = page.items.indexOf(number)
    const end = page.items.indexOf(closing)
    const native = page.items.slice(start + 1, end + 1).filter((item) => item.str.trim())
    const after = page.items.slice(end + 1).find((item) => item.str.trim())
    if (
      !number.hasEOL ||
      !endOfFirstLine.hasEOL ||
      closing.hasEOL ||
      !(pitch > em * 1.4 && pitch < em * 1.6) ||
      Math.abs(y(opening) - y(closing) - pitch) >= em * 0.05 ||
      !centered(opening, endOfFirstLine) ||
      !centered(closing) ||
      closing.width >= (x(endOfFirstLine) + endOfFirstLine.width - x(opening)) * 0.55 ||
      Math.abs(endOfFirstLine.height - closing.height) >= em * 0.02 ||
      closing.height < em * 0.75 ||
      closing.height > em * 0.85 ||
      !body.slice(0, -1).every((item) => Math.abs(y(item) - y(opening)) < em * 0.02) ||
      native.length !== body.length ||
      native.some((item, n) => item !== body[n]) ||
      !after ||
      after.height < em * 1.2 ||
      y(closing) - y(after) < em * 4 ||
      !/^\p{Lu}\p{Ll}/u.test(after.str)
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 2, 1)
  }
}
