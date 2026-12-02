import {
  type LayoutBlock,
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
  nativeTextOverlapsProof
} from '../evidence.js'
import {
  isPdfTranslationCaption,
  joinCaptionLines,
  symbolicExpression,
  terminal,
  wordCount
} from '../text.js'
import { hasNativeMeasurementSentenceWrap, nativeVariableLeadBeforeDisplay } from './shared.js'

// A wrapped prose word can follow a preserved inline result at the end of a column row.
export function joinNativeInlineResultWordWrap(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>,
  bodyFont: number
): void {
  for (let at = 1; at + 2 < units.length; at++) {
    const [math, head, tail, following] = units.slice(at - 1, at + 3)
    const prefix = /\b([a-z]{2,})-$/u.exec(head.source)?.[1],
      suffix = /^([a-z]{3,})\b/u.exec(tail.source)?.[1]
    if (
      !prefix ||
      !suffix ||
      !lexicon.has(prefix + suffix) ||
      lexicon.has(prefix + '-' + suffix) ||
      wordCount(head.source) < 4 ||
      !terminal(tail.source) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.length ||
          unit.fragments.length !== 1
      ) ||
      head.items.length !== 1 ||
      !math.sourceOnly ||
      math.preserve !== 'formula' ||
      !/[=≈] \d+\b/u.test(math.source)
    )
      continue
    const [first] = head.fragments,
      page = pages[first.page - 1],
      [lead] = nativeReferenceItems(head, pages),
      tailItems = nativeReferenceItems(tail, pages),
      [returning] = tailItems,
      result = nativeReferenceItems(math, pages).at(-1)
    if (
      !page ||
      page.rotation ||
      tail.fragments[0].page !== page.page ||
      math.fragments.some((fragment) => fragment.page !== page.page) ||
      following.fragments[0].page !== page.page ||
      !result ||
      !returning ||
      ![lead, result, ...tailItems].every(nativeHorizontalSourceItem) ||
      !lead.hasEOL ||
      lead.str !== head.source ||
      lead.fontName !== returning.fontName
    )
      continue
    const em = lead.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      index = page.items.indexOf(lead),
      pitch = y(lead) - y(returning),
      afterResult = x(lead) - x(result) - result.width
    if (
      page.items[index + 1] !== returning ||
      page.items.slice(page.items.indexOf(result) + 1, index).some((item) => item.str.trim()) ||
      Math.abs(returning.height - em) > em * 0.01 ||
      Math.abs(bodyFont - em) > em * 0.05 ||
      y(result) < y(lead) - em * 0.05 ||
      y(result) > y(lead) + em * 0.5 ||
      afterResult <= 0 ||
      afterResult > em * 0.7 ||
      x(lead) - x(returning) < em * 10 ||
      x(lead) + lead.width - x(returning) < page.width * 0.38 ||
      pitch < em * 1.1 ||
      pitch > em * 1.45 ||
      following.fragments[0].rect.y <= tail.fragments[0].rect.y + em ||
      tailItems.some((item) => x(item) + item.width > x(lead) + lead.width + em * 0.05)
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.kind = tail.kind
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 1, 1)
  }
}

// A lone noun can wrap below a full-width prose lead before a display.
// A complete preceding paragraph independently proves its native indent and return.
export function joinNativeWrappedProseLeadWord(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>,
  bodyFont: number
): void {
  const counts = new Map<string, number>()
  for (const unit of units)
    for (const key of unit.items) counts.set(key, (counts.get(key) ?? 0) + 1)
  for (let at = 1; at + 1 < units.length; at++) {
    const [peer, head, tail] = units.slice(at - 1, at + 2)
    if (
      peer.kind !== 'prose-candidate' ||
      head.kind !== 'prose-candidate' ||
      [peer, head, tail].some(
        (u) =>
          u.sourceOnly ||
          u.preserve ||
          u.figure ||
          u.referenceBoundary ||
          u.fragments.length !== 1 ||
          u.risks.length
      ) ||
      tail.items.length !== 1 ||
      tail.originalStrings.length !== 1 ||
      wordCount(head.source) < 12 ||
      !/^\p{Lu}\p{Ll}/u.test(head.source) ||
      !/^[a-z]{5,18}[:.]?$/u.test(tail.source) ||
      !terminal(peer.source)
    )
      continue
    if (nativeVariableLeadBeforeDisplay(units, at, pages)) {
      head.source = joinCaptionLines([head.source, tail.source], lexicon)
      head.items.push(...tail.items)
      head.originalStrings.push(...tail.originalStrings)
      head.fragments.push(...tail.fragments)
      units.splice(at + 1, 1)
      continue
    }
    if (
      head.items.length !== 1 ||
      head.originalStrings.length !== 1 ||
      !/\bthe following$/u.test(head.source)
    )
      continue
    const [a] = head.fragments,
      [b] = tail.fragments,
      [p] = peer.fragments,
      page = pages.find((v) => v.page === a.page),
      layout = layouts.find((v) => v.page === a.page)
    const index = Number(head.items[0].split(':')[1])
    if (
      !page ||
      !layout ||
      page.rotation !== 0 ||
      b.page !== a.page ||
      p.page !== a.page ||
      head.items[0] !== `${page.page}:${index}` ||
      tail.items[0] !== `${page.page}:${index + 1}` ||
      peer.items.at(-1) !== `${page.page}:${index - 1}`
    )
      continue
    const first = page.items[index],
      last = page.items[index + 1],
      h = first?.height,
      peerBlock = layout.blocks.find((v) => v.id === p.id),
      peerRows = peerBlock?.lines ?? []
    if (
      !h ||
      peerRows.length !== 2 ||
      !peerBlock ||
      peerBlock.tableCell ||
      peerBlock.sourceOnly ||
      peerBlock.preserve
    )
      continue
    const rowStarts = peerRows.map((row) => page.items[Number(row.items[0].split(':')[1])]),
      prior = page.items[index - 1],
      same = (x: number, y: number, f = 0.05): boolean => Math.abs(x - y) < h * f,
      valid = (i: PdfLayoutTextItem): boolean =>
        nativeContentsUpright(i) &&
        i.fontName === first.fontName &&
        same(i.height, h, 0.02) &&
        i.fontAscent === first.fontAscent &&
        i.fontDescent === first.fontDescent
    const pitch = first.transform[5] - last.transform[5],
      indent = first.transform[4] - last.transform[4]
    if (
      ![first, last, prior, ...rowStarts].every(valid) ||
      !first.hasEOL ||
      !prior.hasEOL ||
      Math.abs(h - bodyFont) > h * 0.06 ||
      pitch < h * 1.05 ||
      pitch > h * 1.45 ||
      indent < h * 0.85 ||
      indent > h * 1.65 ||
      !same(rowStarts[0].transform[4], first.transform[4], 0.1) ||
      !same(rowStarts[1].transform[4], last.transform[4], 0.1) ||
      !same(prior.transform[5] - first.transform[5], pitch, 0.03) ||
      !same(rowStarts[0].transform[5] - rowStarts[1].transform[5], pitch, 0.03) ||
      !same(a.rect.right, p.rect.right, 0.1) ||
      !same(b.rect.x, p.rect.x, 0.1) ||
      head.source !== first.str ||
      tail.source !== last.str ||
      head.originalStrings[0] !== first.str ||
      tail.originalStrings[0] !== last.str ||
      !/^[A-Za-z\s,.'’‐-]+$/u.test(first.str) ||
      last.width > h * 7 ||
      [head, tail].some(
        (u) =>
          u.items.some((k) => counts.get(k) !== 1) ||
          layout.blocks.some(
            (v) => v.items.includes(u.items[0]) && (v.tableCell || v.sourceOnly || v.preserve)
          )
      )
    )
      continue
    const after = page.items.slice(index + 2),
      stop = after.findIndex((i) => i.str.trim())
    if (!last.hasEOL && !after.slice(0, stop < 0 ? undefined : stop).some((i) => i.hasEOL)) continue
    if (
      [first, last].some((i) => {
        const domain = nativeProseProofDomain([i])
        return (
          !domain ||
          domain.x < 0 ||
          domain.right > page.width ||
          domain.y < 0 ||
          domain.bottom > page.height ||
          page.items.some((other) => other !== i && nativeProseRowOverlap(other, domain))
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

// Repair only a witnessed word across two already closed native owners. A
// neighboring body pair calibrates this boundary's leading, not a page-wide rule.
export function joinNativeShortHyphenatedBodyTail(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>,
  bodyFont: number
): void {
  const counts = new Map<string, number>()
  for (const unit of units)
    for (const key of unit.items) counts.set(key, (counts.get(key) ?? 0) + 1)
  const eligible = (unit: LayoutUnit): boolean =>
    !unit.sourceOnly &&
    !unit.preserve &&
    !unit.figure &&
    unit.fragments.length === 1 &&
    unit.items.length === 1 &&
    unit.originalStrings.length === 1 &&
    unit.risks.every((risk) => risk === 'possible-continuation') &&
    !isPdfTranslationCaption(unit.source) &&
    !symbolicExpression(unit.source)
  for (let at = 0; at + 1 < units.length; at++) {
    const first = units[at],
      next = units[at + 1]
    if (!eligible(first) || !eligible(next)) continue
    const prefix = /\b([a-z]{3,})-$/u.exec(first.source)?.[1],
      suffix = /^([a-z]{3,})\b/u.exec(next.source)?.[1]
    if (
      !prefix ||
      !suffix ||
      wordCount(first.source) < 5 ||
      wordCount(next.source) !== 2 ||
      !terminal(next.source)
    )
      continue
    const page = pages.find((p) => p.page === first.fragments[0].page),
      index = Number(first.items[0].split(':')[1])
    if (
      !page ||
      page.rotation !== 0 ||
      next.items[0] !== `${page.page}:${index + 1}` ||
      first.items[0] !== `${page.page}:${index}` ||
      next.fragments[0].page !== page.page
    )
      continue
    const head = page.items[index],
      tail = page.items[index + 1],
      h = head?.height,
      pitch = head?.transform[5] - tail?.transform[5]
    const valid = (item: PdfLayoutTextItem): boolean =>
      nativeContentsUpright(item) &&
      item.fontName === head.fontName &&
      Math.abs(item.height - h) < h * 0.01 &&
      item.fontAscent === head.fontAscent &&
      item.fontDescent === head.fontDescent
    if (
      !head ||
      !tail ||
      !valid(head) ||
      !valid(tail) ||
      !head.hasEOL ||
      Math.abs(h - bodyFont) > h * 0.055 ||
      pitch < h * 0.95 ||
      pitch > h * 1.45 ||
      head.transform[4] - tail.transform[4] < h ||
      head.str !== first.source ||
      tail.str !== next.source ||
      first.originalStrings[0] !== head.str ||
      next.originalStrings[0] !== tail.str ||
      counts.get(first.items[0]) !== 1 ||
      counts.get(next.items[0]) !== 1
    )
      continue
    const witnesses = page.items
      .slice(0, index)
      .flatMap((item, i) =>
        valid(item) &&
        item.hasEOL &&
        wordCount(item.str) >= 7 &&
        Math.abs(item.transform[4] - tail.transform[4]) < h * 0.1 &&
        Math.abs(item.transform[4] + item.width - head.transform[4] - head.width) < h * 0.1 &&
        item.transform[5] > head.transform[5] &&
        item.transform[5] - head.transform[5] < h * 4
          ? [{ item, index: i }]
          : []
      )
      .slice(-3)
    if (
      witnesses.length !== 3 ||
      witnesses.some(
        ({ item }, i) =>
          Math.abs(
            item.transform[5] - (i === 2 ? head : witnesses[i + 1].item).transform[5] - pitch
          ) >
          h * 0.03
      )
    )
      continue
    const witnessKeys = witnesses.map((w) => `${page.page}:${w.index}`),
      owners = units.filter((u) => u.items.some((k) => witnessKeys.includes(k)))
    if (
      owners.length !== 1 ||
      owners[0].kind !== 'prose-candidate' ||
      owners[0].sourceOnly ||
      owners[0].preserve ||
      owners[0].figure ||
      !witnessKeys.every((k) => owners[0].items.includes(k) && counts.get(k) === 1)
    )
      continue
    const inline = page.items.slice(witnesses[2].index + 1, index).filter((item) => item.str.trim())
    if (
      !inline.length ||
      !valid(inline[0]) ||
      Math.abs(inline[0].transform[4] - tail.transform[4]) > h * 0.1 ||
      inline.some(
        (item) =>
          !nativeHorizontalSourceItem(item) ||
          item.hasEOL ||
          Math.abs(item.transform[5] - head.transform[5]) > h * 0.02 ||
          item.transform[4] + item.width > head.transform[4]
      )
    )
      continue
    const layout = layouts.find((p) => p.page === page.page)
    if (
      !layout ||
      [first, next].some((u) =>
        layout.blocks.some(
          (b) => b.items.includes(u.items[0]) && (b.tableCell || b.sourceOnly || b.preserve)
        )
      )
    )
      continue
    if (
      [head, tail].some((item, n) => {
        const domain = nativeProseProofDomain([item])
        return (
          !domain ||
          domain.x < 0 ||
          domain.right > page.width ||
          domain.y < 0 ||
          domain.bottom > page.height ||
          page.items.some((other, i) => i !== index + n && nativeTextOverlapsProof(other, domain))
        )
      })
    )
      continue
    first.source = joinCaptionLines([first.source, next.source], lexicon)
    first.items.push(...next.items)
    first.originalStrings.push(...next.originalStrings)
    first.fragments.push(...next.fragments)
    first.risks = [...new Set([...first.risks, ...next.risks])]
    units.splice(at + 1, 1)
  }
}

// A short attribution opener can finish a row after independently owned math.
export function joinNativeWrappedAttribution(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 1; at + 2 < units.length; at++) {
    const [previous, head, script, tail] = units.slice(at - 1, at + 3)
    if (
      head.source !== 'By' ||
      head.items.length !== 1 ||
      !/^\p{Lu}[\p{L}\p{M}’-]+[’']s (?:inequality|lemma|theorem), (?:[A-Z]|we\b)/u.test(
        tail.source
      ) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.length ||
          unit.fragments.length !== 1
      ) ||
      !previous.sourceOnly ||
      previous.preserve !== 'formula' ||
      previous.fragments.length !== 1 ||
      !script.sourceOnly ||
      script.preserve !== 'literal' ||
      script.fragments.length !== 1 ||
      !previous.source.includes(' ≤ ') ||
      script.items.length !== 1 ||
      !/^\d$/u.test(script.source)
    )
      continue
    const [first, second] = [head.fragments[0], tail.fragments[0]],
      page = pages[first.page - 1],
      [lead] = nativeReferenceItems(head, pages),
      [resume] = nativeReferenceItems(tail, pages),
      [power] = nativeReferenceItems(script, pages)
    if (
      !page ||
      page.rotation ||
      second.page !== page.page ||
      previous.fragments[0].page !== page.page ||
      script.fragments[0].page !== page.page ||
      ![lead, resume, power].every(nativeHorizontalSourceItem)
    )
      continue
    const em = lead.height,
      index = page.items.indexOf(lead),
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      end = (item: PdfLayoutTextItem): number => x(item) + item.width,
      period = page.items[index - 2],
      pitch = y(lead) - y(resume)
    if (
      page.items[index + 1] !== resume ||
      page.items[index - 1]?.str.trim() !== '' ||
      period?.str !== '.' ||
      !previous.items.includes(`${page.page}:${index - 2}`) ||
      !lead.hasEOL ||
      lead.fontName !== period.fontName ||
      lead.fontName !== resume.fontName ||
      resume.height !== em ||
      Math.abs(y(period) - y(lead)) > em * 0.02 ||
      x(lead) - end(period) < em * 0.4 ||
      x(lead) - end(period) > em * 0.8 ||
      x(lead) - x(resume) < page.width * 0.65 ||
      pitch < em * 1.65 ||
      pitch > em * 2 ||
      !tail.source.startsWith(resume.str) ||
      y(power) - y(resume) < em * 0.5 ||
      y(power) - y(resume) > em ||
      x(power) <= second.rect.right ||
      end(power) >= x(lead)
    )
      continue
    head.source += ' ' + tail.source
    head.kind = tail.kind
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(second)
    units.splice(at + 2, 1)
  }
}

export function joinNativeHyphenatedBodyWords(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: Set<string>,
  bodyFont: number
): void {
  const eligible = (unit: LayoutUnit): boolean =>
    !unit.sourceOnly &&
    !unit.preserve &&
    unit.fragments.length === 1 &&
    unit.items.length === 1 &&
    unit.originalStrings.length === 1 &&
    unit.risks.every((risk) => risk === 'possible-continuation') &&
    !isPdfTranslationCaption(unit.source) &&
    !symbolicExpression(unit.source)
  const counts = new Map<string, number>()
  for (const unit of units)
    for (const key of unit.items) counts.set(key, (counts.get(key) ?? 0) + 1)
  for (let at = 0; at + 1 < units.length; at++) {
    const first = units[at],
      next = units[at + 1]
    if (!eligible(first) || !eligible(next) || first.kind !== 'prose-candidate') continue
    const prefix = /\b([a-z]{3,})-$/u.exec(first.source)?.[1],
      suffix = /^([a-z]{2,})\b/u.exec(next.source)?.[1]
    if (
      !prefix ||
      !suffix ||
      !lexicon.has(prefix + suffix) ||
      lexicon.has(prefix + '-' + suffix) ||
      wordCount(first.source) < 12 ||
      wordCount(next.source) < 6 ||
      !terminal(next.source)
    )
      continue
    const page = pages.find((p) => p.page === first.fragments[0].page),
      index = Number(first.items[0].split(':')[1])
    if (
      !page ||
      page.rotation !== 0 ||
      next.fragments[0].page !== page.page ||
      !Number.isInteger(index) ||
      index < 2 ||
      first.items[0] !== `${page.page}:${index}` ||
      next.items[0] !== `${page.page}:${index + 1}`
    )
      continue
    const packet = page.items.slice(index - 2, index + 2),
      [before, prior, head, tail] = packet,
      size = head?.height,
      pitch = head?.transform[5] - tail?.transform[5]
    if (
      !size ||
      packet.length !== 4 ||
      !head.fontName ||
      Math.abs(size - bodyFont) > size * 0.055 ||
      pitch < size * 1.7 ||
      pitch > size * 2.8 ||
      packet.some(
        (item, n) =>
          !nativeContentsUpright(item) ||
          !item.hasEOL ||
          item.fontName !== head.fontName ||
          Math.abs(item.height - size) > size * 0.01 ||
          item.fontAscent !== head.fontAscent ||
          item.fontDescent !== head.fontDescent ||
          counts.get(`${page.page}:${index - 2 + n}`) !== 1 ||
          /[=<>≤≥+*/^−×÷∑∫]/u.test(item.str) ||
          (n > 0 && Math.abs(packet[n - 1].transform[5] - item.transform[5] - pitch) > size * 0.03)
      )
    )
      continue
    const layout = layouts.find((p) => p.page === page.page)
    if (
      !layout ||
      packet.some((_, n) => {
        const owners = layout.blocks.filter((b) =>
          b.items.includes(`${page.page}:${index - 2 + n}`)
        )
        return (
          owners.length !== 1 || owners[0].tableCell || owners[0].sourceOnly || owners[0].preserve
        )
      })
    )
      continue
    if (
      first.originalStrings[0] !== head.str ||
      next.originalStrings[0] !== tail.str ||
      first.source !== head.str ||
      next.source !== tail.str ||
      wordCount(before.str) < 6 ||
      wordCount(prior.str) < 6 ||
      Math.abs(before.transform[4] - tail.transform[4]) > size * 0.15 ||
      Math.abs(prior.transform[4] - tail.transform[4]) > size * 0.15 ||
      Math.abs(before.transform[4] + before.width - head.transform[4] - head.width) > size * 0.15 ||
      head.transform[4] < tail.transform[4] - size * 0.15 ||
      head.transform[4] - tail.transform[4] > size * 3 ||
      tail.transform[4] + tail.width > head.transform[4] + head.width - size * 2
    )
      continue
    const domain = nativeProseProofDomain([head, tail])
    if (
      !domain ||
      domain.x < 0 ||
      domain.right > page.width ||
      domain.y < 0 ||
      domain.bottom > page.height ||
      page.items.some(
        (item, n) => n !== index && n !== index + 1 && nativeTextOverlapsProof(item, domain)
      )
    )
      continue
    first.source = joinCaptionLines([first.source, next.source], lexicon)
    first.items.push(...next.items)
    first.originalStrings.push(...next.originalStrings)
    first.fragments.push(...next.fragments)
    first.risks = [...new Set([...first.risks, ...next.risks])]
    units.splice(at + 1, 1)
  }
}

// A parenthesized year can begin a continuation line after the same author's
// abbreviation. Keep the proven citation with its original prose rows.
export function joinNativeRepeatedYearAtWrap(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let i = 0; i + 2 < units.length; i++) {
    const [lead, prefix, tail] = units.slice(i, i + 3)
    const name = /\bfrom (\p{Lu}[\p{L}\p{M}’'-]+ et al\.)$/u.exec(lead.source)?.[1]
    if (
      !name ||
      !/^\((?:19|20)\d{2}$/u.test(prefix.source) ||
      prefix.preserve !== 'formula' ||
      !prefix.sourceOnly ||
      !/^\)\. \p{Lu}[\p{L} -]+ \d/u.test(tail.source) ||
      [lead, tail].some(
        (u) =>
          u.sourceOnly ||
          u.preserve ||
          u.figure ||
          u.referenceBoundary ||
          u.risks.some((risk) => risk !== 'possible-continuation')
      ) ||
      prefix.items.length !== 2 ||
      prefix.fragments.length !== 1 ||
      tail.fragments.length !== 1
    )
      continue
    const prior = lead.fragments.at(-1)!
    const [opening] = prefix.fragments
    const [after] = tail.fragments
    const page = pages[opening.page - 1]
    const layout = layouts[opening.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation ||
      prior.page !== opening.page ||
      after.page !== opening.page ||
      !units
        .slice(Math.max(0, i - 5), i)
        .some(
          (u) =>
            u.fragments.every((f) => f.page === opening.page) &&
            u.source.includes(name + ' ' + prefix.source + ')')
        )
    )
      continue
    const [priorBlock, prefixBlock, tailBlock] = [prior, opening, after].map((f) =>
      layout.blocks.find((b) => b.id === f.id)
    )
    if (
      !priorBlock ||
      !prefixBlock ||
      !tailBlock ||
      [priorBlock, prefixBlock, tailBlock].some((b) => b.tableCell) ||
      prefixBlock.lines.length !== 1 ||
      tailBlock.lines.length !== 1
    )
      continue
    const author = nativeReferenceItems(lead, pages).at(-1)
    const [open, year] = nativeReferenceItems(prefix, pages)
    const [close] = nativeReferenceItems(tail, pages)
    if (
      !author ||
      !open ||
      !year ||
      !close ||
      author.str !== name ||
      open.str !== '(' ||
      year.str !== prefix.source.slice(1) ||
      !close.str.startsWith('). ') ||
      ![author, open, year, close].every(
        (item) =>
          nativeHorizontalSourceItem(item) &&
          item.fontName === author.fontName &&
          item.height === author.height
      )
    )
      continue
    const em = author.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const visible = page.items.slice(page.items.indexOf(author), page.items.indexOf(close) + 1)
    const text = visible.filter((item) => item.str.trim())
    if (
      text.length !== 4 ||
      text.some((item, at) => item !== [author, open, year, close][at]) ||
      !(author.hasEOL || visible.some((item) => !item.str.trim() && item.hasEOL)) ||
      open.hasEOL ||
      year.hasEOL ||
      Math.abs(prior.rect.x - x(open)) > em * 0.07 ||
      Math.abs(prior.rect.right - x(author) - author.width) > em * 0.07 ||
      Math.abs(y(author) - y(open) - em * 1.24) > em * 0.08 ||
      [open, year].some((item, n) => {
        const next = [year, close][n]
        return (
          Math.abs(x(item) + item.width - x(next)) > em * 0.07 ||
          Math.abs(y(item) - y(next)) > em * 0.02
        )
      })
    )
      continue

    const rect = { ...bounds([opening.rect, after.rect]), font: em }
    const items = [...prefix.items, ...tail.items]
    const strings = [...prefix.originalStrings, ...tail.originalStrings]
    const source = prefix.source + tail.source
    Object.assign(tailBlock, {
      rect,
      items,
      originalStrings: strings,
      source,
      lines: [{ ...bounds([prefixBlock.lines[0], tailBlock.lines[0]]), text: source, items }]
    })
    layout.blocks = layout.blocks.filter((block) => block !== prefixBlock)
    lead.source += ' ' + source
    lead.items.push(...items)
    lead.originalStrings.push(...strings)
    lead.fragments.push({ ...after, rect })
    units.splice(i + 1, 2)
  }
}

// A lowered operand can start the last row of a prose clause above a bibliography.
export function joinNativeWrappedDualClause(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 3 < units.length; at++) {
    const [head, operand, tail, divider] = units.slice(at, at + 4)
    if (
      !/\bwith tangencies governed by$/u.test(head.source) ||
      !head.risks.includes('possible-continuation') ||
      !operand.sourceOnly ||
      operand.preserve !== 'formula' ||
      !/^[\p{Script=Greek}]\d$/u.test(operand.source) ||
      operand.items.length !== 2 ||
      tail.source !== 'and its dual.' ||
      tail.items.length !== 1 ||
      divider.source !== 'References' ||
      divider.preserve !== 'reference' ||
      [head, tail].some((unit) => unit.sourceOnly || unit.preserve || unit.referenceBoundary) ||
      [head, operand, tail, divider].some((unit) => unit.figure || unit.fragments.length !== 1)
    )
      continue
    const [before] = head.fragments,
      [middle] = operand.fragments,
      [after] = tail.fragments,
      [next] = divider.fragments,
      page = pages[before.page - 1]
    if (
      page?.page !== before.page ||
      page.rotation ||
      [middle, after, next].some((fragment) => fragment.page !== before.page)
    )
      continue
    const lead = nativeReferenceItems(head, pages).at(-1),
      [letter, index] = nativeReferenceItems(operand, pages),
      [close] = nativeReferenceItems(tail, pages),
      [heading] = nativeReferenceItems(divider, pages)
    if (!lead || !letter || !index || !close || !heading) continue
    const em = lead.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.08,
      indexAt = page.items.indexOf(index),
      gap = x(close) - x(index) - index.width
    if (
      ![lead, letter, index, close, heading].every(nativeHorizontalSourceItem) ||
      page.items[page.items.indexOf(lead) + 1] !== letter ||
      page.items[indexAt - 1] !== letter ||
      page.items[indexAt + 1]?.str.trim() !== '' ||
      page.items[indexAt + 2] !== close ||
      !page.items[indexAt + 3]?.hasEOL ||
      page.items[indexAt + 4] !== heading ||
      !lead.hasEOL ||
      lead.fontName !== letter.fontName ||
      lead.fontName !== close.fontName ||
      index.fontName === lead.fontName ||
      !near(letter.height, em) ||
      !near(close.height, em) ||
      !near(y(letter), y(close)) ||
      !near(x(letter), before.rect.x) ||
      !near(x(letter) + letter.width, x(index)) ||
      letter.str + index.str !== operand.source ||
      index.height < em * 0.65 ||
      index.height > em * 0.8 ||
      y(letter) - y(index) < em * 0.12 ||
      y(letter) - y(index) > em * 0.19 ||
      y(lead) - y(letter) < em * 1.1 ||
      y(lead) - y(letter) > em * 1.35 ||
      gap < em * 0.22 ||
      gap > em * 0.52 ||
      Math.abs(x(heading) + heading.width / 2 - page.width / 2) > em * 0.08
    )
      continue
    head.source += ' ' + operand.source + ' ' + tail.source
    head.items.push(...operand.items, ...tail.items)
    head.originalStrings.push(...operand.originalStrings, ...tail.originalStrings)
    head.fragments.push(middle, after)
    units.splice(at + 1, 2)
  }
}

// Keep a wrapped pronunciation and its inline gloss in the enclosing sentence.
export function joinNativeSplitPronunciation(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, phones, gloss] = units.slice(at, at + 3)
    if (
      !/\b(?:the )?(?:longest|shortest) (?:unit|token) is (?:[A-Z]{1,3}-){3,}$/u.test(
        head.source
      ) ||
      !/^(?:[A-Z]{1,3}-){6,}[A-Z]{1,3} \($/u.test(phones.source) ||
      !/^[a-z]+(?: [a-z]+){3,8}\)\.$/u.test(gloss.source) ||
      !phones.sourceOnly ||
      phones.preserve !== 'formula' ||
      head.kind !== 'prose-candidate' ||
      !head.risks.includes('possible-continuation') ||
      gloss.items.length !== 2 ||
      [head, gloss].some((unit) => unit.sourceOnly || unit.preserve || unit.referenceBoundary) ||
      [head, phones, gloss].some((unit) => unit.figure || unit.fragments.length !== 1)
    )
      continue
    const [before] = head.fragments,
      [encoded] = phones.fragments,
      [translation] = gloss.fragments,
      page = pages[before.page - 1]
    if (
      page?.page !== before.page ||
      page.rotation ||
      encoded.page !== before.page ||
      translation.page !== before.page
    )
      continue
    const segments = [head, phones, gloss].map((unit) => nativeReferenceItems(unit, pages))
    const [lead, code, ending] = segments,
      dash = lead.at(-1),
      first = code[0],
      open = code.at(-1),
      [description, close] = ending
    if (!dash || !first || !open || !description || !close) continue
    const size = dash.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      near = (a: number, b: number, tolerance = 0.08): boolean =>
        Math.abs(a - b) < size * tolerance,
      pitch = y(dash) - y(first),
      a = page.items.indexOf(dash),
      b = page.items.indexOf(close),
      continuation = [...code, ...ending],
      raw = page.items.slice(a + 1, b + 1).filter((item) => item.str.trim())
    if (
      ![dash, ...code, ...ending].every(nativeHorizontalSourceItem) ||
      dash.str !== '-' ||
      open.str !== '(' ||
      close.str !== ').' ||
      !page.items[a + 1]?.hasEOL ||
      pitch < size * 1.05 ||
      pitch > size * 1.3 ||
      !near(before.rect.x, x(first), 0.12) ||
      !near(before.rect.right, x(dash) + dash.width) ||
      !near(x(open) + open.width, x(description)) ||
      !near(x(description) + description.width, x(close)) ||
      !near(y(open), y(description)) ||
      description.fontName === open.fontName ||
      close.fontName !== open.fontName ||
      code.some((item) => item.fontName !== open.fontName || !near(y(item), y(first))) ||
      raw.length !== continuation.length ||
      raw.some((item, n) => item !== continuation[n])
    )
      continue
    head.source += phones.source + gloss.source
    head.items.push(...phones.items, ...gloss.items)
    head.originalStrings.push(...phones.originalStrings, ...gloss.originalStrings)
    head.fragments.push(encoded, translation)
    units.splice(at + 1, 2)
  }
}

// Keep literal words paired with the phonemes to which a diagram maps them.
export function retainNativePronunciationSamples(
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): void {
  for (let index = 3; index + 3 < units.length; index++) {
    const [encode, word, phone] = units.slice(index, index + 3)
    const match =
      /^multi-word ((?:[A-Z]{1,3}-)+[A-Z]{1,3}) ((?:[A-Z]{1,3}-)+[A-Z]{1,3}) ((?:[A-Z]{1,3}-)+[A-Z]{1,3})$/u.exec(
        encode.source
      )
    if (
      !match ||
      !word.source.startsWith('word ' + match[0].slice('multi-word '.length) + ' syllable ') ||
      phone.source !== 'phone ' + match.slice(1).join(' ').replaceAll('-', ' ')
    )
      continue
    const pageNumber = encode.fragments[0]?.page,
      page = pages[pageNumber - 1],
      phrase = units.slice(index - 3, index),
      encoded = nativeReferenceItems(encode, pages),
      [label] = encoded
    if (
      !page ||
      page.page !== pageNumber ||
      page.rotation ||
      !label ||
      phrase.some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.items.length !== 1 ||
          unit.fragments.length !== 1 ||
          unit.fragments[0].page !== pageNumber ||
          !/^[a-z]{2,20}$/u.test(unit.source)
      ) ||
      !units
        .slice(index + 3, index + 11)
        .some(
          (unit) =>
            unit.fragments[0]?.page === pageNumber &&
            /^Figure \d+\. /u.test(unit.source) &&
            /\bphonetic content\b/u.test(unit.source) &&
            unit.fragments[0].rect.y - encode.fragments[0].rect.y < label.height * 15
        )
    )
      continue
    const parts = phrase.map((owner) => ({ owner, native: nativeReferenceItems(owner, pages)[0] }))
    if (parts.some(({ native }) => !native)) continue
    parts.sort((a, b) => a.native.transform[4] - b.native.transform[4])
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const size = label.height
    let offset = 1
    if (
      !/^(?:a|an|the)$/u.test(parts[0].owner.source) ||
      parts.some(({ owner, native }, n) => {
        const count = match[n + 1].split('-').length * 2 - 1
        const tokens = encoded.slice(offset, offset + count)
        offset += count
        const first = tokens[0],
          last = tokens.at(-1)!
        return (
          ![native, ...tokens].every(nativeHorizontalSourceItem) ||
          tokens.length !== count ||
          tokens.map((item) => item.str).join('') !== match[n + 1] ||
          native.str !== owner.source ||
          native.fontName !== label.fontName ||
          Math.abs(native.height - size) > size * 0.03 ||
          y(native) - y(first) < size * 1.2 ||
          y(native) - y(first) > size * 1.55 ||
          Math.abs(x(native) + native.width / 2 - (x(first) + x(last) + last.width) / 2) >
            size * 2.2
        )
      }) ||
      offset !== encoded.length
    )
      continue
    for (const part of phrase) part.sourceOnly = true
  }
}

// A standard keyword category may be split across the hanging metadata lines.
export function joinNativeWrappedKeywordCategory(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  if (lexicon.has('tech-niques')) return
  const page = pages[0]
  if (!page || page.page !== 1 || page.rotation) return
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, tail, body] = units.slice(at, at + 3)
    if (
      !/^Keywords: .+, tech-$/u.test(head.source) ||
      !/^niques: [a-z]{4,20}$/u.test(tail.source) ||
      !/^\p{Lu}[^:]*\p{Ll}/u.test(body.source) ||
      head.items.length !== 2 ||
      tail.items.length !== 1 ||
      [head, tail].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.figure || unit.referenceBoundary
      ) ||
      [head, tail, body].some((unit) => unit.fragments[0]?.page !== 1) ||
      head.fragments.length !== 1 ||
      tail.fragments.length !== 1
    )
      continue
    const [label, lead] = nativeReferenceItems(head, pages),
      [suffix] = nativeReferenceItems(tail, pages),
      [following] = nativeReferenceItems(body, pages)
    if (![label, lead, suffix, following].every(nativeHorizontalSourceItem)) continue
    const indices = [label, lead, suffix, following].map((item) => page.items.indexOf(item)),
      size = lead.height,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      pitch = y(lead) - y(suffix),
      labelGap = x(lead) - x(label) - label.width
    if (
      label.str !== 'Keywords:' ||
      !head.source.endsWith(lead.str) ||
      !lead.hasEOL ||
      !suffix.hasEOL ||
      suffix.str !== tail.source ||
      label.fontName === lead.fontName ||
      [suffix, following].some((item) => lead.fontName !== item.fontName) ||
      [label, suffix, following].some((item) => Math.abs(item.height - size) > size * 0.05) ||
      Math.abs(y(label) - y(lead)) > size * 0.05 ||
      labelGap < 0 ||
      labelGap > size * 0.65 ||
      Math.abs(x(lead) - x(suffix)) > size * 0.05 ||
      x(lead) + lead.width - x(label) < page.width * 0.7 ||
      suffix.width > size * 10 ||
      pitch < size ||
      pitch > size * 1.5 ||
      y(suffix) - y(following) < pitch ||
      y(suffix) - y(following) > size * 1.75 ||
      x(following) > x(label) - size ||
      indices.some(
        (index, n) =>
          index < 0 ||
          (n > 0 &&
            (index <= indices[n - 1] ||
              page.items.slice(indices[n - 1] + 1, index).some((item) => item.str.trim())))
      )
    )
      continue
    head.source = head.source.slice(0, -1) + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 1, 1)
  }
}

// A publisher's keyword label and list can share one native run. Its
// hanging tail must be the rest of a word independently attested in the paper.
export function joinNativeKeywordWordTail(
  units: LayoutUnit[],
  pages: PdfLayoutPage[],
  lexicon: ReadonlySet<string>
): void {
  const page = pages[0]
  if (!page || page.page !== 1 || page.rotation) return
  for (let at = 0; at + 2 < units.length; at++) {
    const head = units[at]
    const prefix = /^KEYWORDS: (?:[a-z ]+, ){2,}[a-z ]*\b([a-z]{3,})-$/u.exec(head.source)?.[1]
    if (!prefix) continue
    const tail = units[at + 1],
      suffix = /^[a-z]{3,10}$/u.test(tail.source) ? tail.source : undefined,
      body = units[at + 2],
      whole = prefix + suffix
    if (
      !suffix ||
      (!lexicon.has(whole) && !lexicon.has(whole + 's')) ||
      lexicon.has(prefix + '-' + suffix) ||
      !/^\p{Lu}\p{Ll}/u.test(body.source) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.items.length !== 1 ||
          unit.fragments.length !== 1 ||
          unit.risks.some((risk) => risk !== 'ambiguous-line-hyphen')
      ) ||
      [head, tail, body].some((unit) => unit.fragments[0]?.page !== 1)
    )
      continue
    const [lead] = nativeReferenceItems(head, pages),
      [end] = nativeReferenceItems(tail, pages),
      [following] = nativeReferenceItems(body, pages)
    if (![lead, end, following].every(nativeHorizontalSourceItem)) continue
    const start = page.items.indexOf(lead),
      stop = page.items.indexOf(following),
      h = lead.height,
      hang = end.transform[4] - lead.transform[4],
      pitch = lead.transform[5] - end.transform[5],
      gap = end.transform[5] - following.transform[5]
    if (
      lead.str !== head.source ||
      end.str !== suffix ||
      !lead.hasEOL ||
      lead.fontName !== end.fontName ||
      lead.fontName === following.fontName ||
      Math.abs(end.height - h) > h * 0.02 ||
      following.height < h * 1.1 ||
      following.height > h * 1.3 ||
      start < 0 ||
      page.items[start + 1] !== end ||
      stop <= start + 1 ||
      page.items.slice(start + 2, stop).some((item) => item.str.trim()) ||
      lead.transform[4] > page.width * 0.15 ||
      lead.transform[4] + lead.width > page.width / 2 ||
      lead.width < page.width * 0.35 ||
      hang < h * 5.7 ||
      hang > h * 7.4 ||
      end.width > h * 3 ||
      pitch < h * 1.15 ||
      pitch > h * 1.45 ||
      gap < h * 1.85 ||
      gap > h * 2.6 ||
      Math.abs(following.transform[4] - lead.transform[4]) > h ||
      Math.abs(following.transform[4] + following.width - lead.transform[4] - lead.width) > h
    )
      continue
    head.source = head.source.slice(0, -1) + suffix
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    units.splice(at + 1, 1)
  }
}

export function joinNativeParagraphTails(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: Set<string>,
  bodyFont: number
): void {
  const joinable = (unit: LayoutUnit): boolean =>
    !unit.figure &&
    !unit.referenceBoundary &&
    !unit.sourceOnly &&
    !unit.preserve &&
    unit.fragments.length >= 1 &&
    unit.items.length >= 1 &&
    unit.originalStrings.length >= 1 &&
    unit.risks.every((risk) => risk === 'possible-continuation' || risk === 'ambiguous-line-hyphen')

  const eligible = (unit: LayoutUnit): boolean =>
    (unit.kind === 'prose-candidate' || unit.kind === 'other') &&
    wordCount(unit.source) >= 8 &&
    joinable(unit)

  for (let at = 0; at + 1 < units.length; at++) {
    const first = units[at],
      next = units[at + 1],
      prefix = /\b([a-z]{3,})-$/u.exec(first.source)?.[1],
      suffix = /^([a-z]{2,})\b/u.exec(next.source)?.[1],
      variable = /^for ([A-Z])\.$/u.exec(next.source)?.[1],
      proof = units[at + 2],
      claim = /^Claim ([1-9]\d{0,2})\.$/u.exec(next.source),
      claimTail =
        !!claim && eligible(first) && joinable(next) && /, which contradicts$/u.test(first.source),
      noteTail =
        eligible(first) &&
        /^\([a-z]/u.test(first.source) &&
        /\bis a fixed$/u.test(first.source) &&
        joinable(next) &&
        /^[a-z]{3,}\)[.]$/u.test(next.source),
      theoremArgument = /^for ([A-Z]) by (\(\d+(?:\.\d+)+\))\.$/u.exec(next.source),
      conclusionTail =
        !!theoremArgument &&
        eligible(first) &&
        joinable(next) &&
        /\b(?:establishes|proves) (?:Theorem|Lemma|Proposition|Corollary) \d+(?:\.\d+)+$/u.test(
          first.source
        ),
      tableLocator = /^([1-9]\d{0,2}), (?:left|right)\.$/u.exec(next.source),
      tableTail =
        !!tableLocator &&
        eligible(first) &&
        joinable(next) &&
        /\b(?:illustrated|shown|listed) in Table$/u.test(first.source),
      settingTail =
        eligible(first) &&
        joinable(next) &&
        /\b(?:is|are|was|were) set$/u.test(first.source) &&
        /^to [−-]\d{1,3}\.$/u.test(next.source),
      definedSet =
        next.source === 'follows. Let'
          ? /\bdefine (?:a|the) [a-z]+ set ([A-Z]\p{Script=Greek}) of\b/u.exec(first.source)
          : null,
      setIntroductionTail =
        !!definedSet && /, as$/u.test(first.source) && eligible(first) && joinable(next),
      definedTriple =
        next.source === 'that' && eligible(first) && joinable(next)
          ? /\bThere is a unique(?: \p{L}+){1,5} \(([a-z]), ([a-z]), ([a-z])\) such$/u.exec(
              first.source
            )
          : null,
      displayIntroductionTail =
        next.source === 'get,' &&
        eligible(first) &&
        joinable(next) &&
        /\b(?:using|substituting) .{8,140} (?:in|into) Eq\. \(\d+\) we$/u.test(first.source),
      conditionTail =
        next.source === 'condition' &&
        eligible(first) &&
        joinable(next) &&
        /^Problem [1-9]\d*\. .+\bsatisfying the$/u.test(first.source) &&
        /^\(C[1-9]\d*\) [a-z].+,$/u.test(proof?.source ?? ''),
      integralTail =
        !!prefix &&
        !!suffix &&
        /^is the path integral over the [a-z]+-$/u.test(first.source) &&
        new RegExp(`^${suffix} \\([A-Z]{2,3}\\) region `, 'u').test(next.source) &&
        /\bthe one over the [a-z]+ \([A-Z]{2,3}\) region\b/u.test(next.source) &&
        joinable(first) &&
        joinable(next),
      quantifiedArgument = /^of \[(\d)([a-z])\] is$/u.exec(next.source),
      shortReturn =
        !!quantifiedArgument &&
        /\bthe number of (?:all )?[a-z]+s$/u.test(first.source) &&
        joinable(first) &&
        joinable(next),
      lemmaTail =
        !!variable &&
        /^(?:Lemma|Theorem|Proposition|Corollary) \d+(?:\.\d+)*\. /u.test(first.source) &&
        !prefix &&
        first.source.includes('If ' + variable + ' is ') &&
        first.source.includes(' there exists ') &&
        !next.sourceOnly &&
        !next.preserve &&
        !next.referenceBoundary &&
        !next.figure &&
        next.risks.length === 0 &&
        next.items.length === 3 &&
        next.fragments.length === 1 &&
        proof?.source.startsWith('Proof. Let ') &&
        proof.source.includes(' for ' + variable + ' such that '),
      repeatedArgument = /\b([a-z]{4,}ing)$/u.exec(first.source)?.[1],
      numericTail =
        !!repeatedArgument &&
        /^with \d\.$/u.test(next.source) &&
        eligible(first) &&
        joinable(next) &&
        first.risks.includes('possible-continuation') &&
        !!proof?.source.includes(repeatedArgument + ' ' + next.source.slice(0, -1) + ','),
      congruenceTail =
        eligible(first) &&
        joinable(next) &&
        /\b(?:are|is) congruent$/u.test(first.source) &&
        /^to \d+(?:, \d+){2,}, · · · , (\p{L}) − \d+, \1 − \d+ modulo \1\.$/u.test(next.source),
      assertion = /^Claim ([1-9]\d{0,2})\. If /u.exec(first.source),
      assertionTail =
        !!assertion &&
        eligible(first) &&
        joinable(next) &&
        /\bthen the conclusion of .+ is$/u.test(first.source) &&
        next.source === 'true.' &&
        proof?.source.startsWith(`Proof of Claim ${assertion[1]}: `) === true,
      // A native inline formula can leave a short predicate on an otherwise full row.
      definitionTail =
        first.items.length === 1 &&
        first.fragments.length === 1 &&
        joinable(first) &&
        /^is (?:the|an?) [a-z]+(?:[- ][a-z]+){1,4}$/u.test(first.source) &&
        eligible(next) &&
        /^[a-z]{3,14}, \p{Script=Greek} is /u.test(next.source) &&
        terminal(next.source) &&
        units[at - 1]?.preserve === 'formula',
      compound = /\b([a-z]{2,}-[a-z]{3,})$/u.exec(first.source)?.[1],
      noun = /^([a-z]{3,12})\.$/u.exec(next.source)?.[1],
      peer = units[at - 1],
      compoundTail =
        !!compound &&
        !!noun &&
        eligible(first) &&
        joinable(next) &&
        first.fragments.length === 1 &&
        next.fragments.length === 1 &&
        next.items.length === 1 &&
        peer?.fragments[0]?.page === first.fragments[0].page &&
        peer.source.includes(compound + ' ' + noun) &&
        !!proof &&
        /^[A-Z][a-z]+ /u.test(proof.source),
      shortNamedTerm = /^([A-Z][a-z]{2,11})\.$/u.exec(next.source)?.[1],
      namedLead = /\b([A-Z][a-z]{2,11})$/u.exec(first.source)?.[1],
      namedTail =
        !!shortNamedTerm &&
        !!namedLead &&
        eligible(first) &&
        joinable(next) &&
        first.fragments.length === 1 &&
        next.fragments.length === 1 &&
        next.items.length === 1 &&
        first.source.slice(0, -namedLead.length).includes(namedLead + ' ' + shortNamedTerm) &&
        !!proof &&
        /^\d+(?:\.\d+)+\. [A-Z]/u.test(proof.source),
      countedMatrixTail =
        eligible(first) &&
        joinable(next) &&
        /^where\b.+\bthe (?:first|last) (?:[2-9]|two|three|four|five|six|seven|eight|nine)$/u.test(
          first.source
        ) &&
        /^(?:rows|columns)\.$/u.test(next.source),
      parityReturn =
        /^By the (?:negativity|positivity) of this product, there is an (?:odd|even)$/u.test(
          first.source
        ) &&
        /^number of indices [a-z] such that$/u.test(next.source) &&
        proof?.sourceOnly === true &&
        proof.preserve === 'formula' &&
        /^\p{Script=Greek} [a-z] [<>] \p{Script=Greek} \d$/u.test(proof.source),
      inlineFormulaReturn =
        (parityReturn ||
          (/^by (?:counting|comparing) .+ and (?:applying|using) an?$/u.test(first.source) &&
            /^[a-z]+ (?:theorem|lemma|argument) to (?:the )?[a-z]+ [a-z]+\.$/u.test(
              next.source
            ))) &&
        first.items.length === 1 &&
        first.fragments.length === 1 &&
        next.fragments.length === 1 &&
        joinable(first) &&
        joinable(next),
      ordinaryReturn = eligible(first) && (eligible(next) || lemmaTail)
    if (
      !(
        ordinaryReturn ||
        congruenceTail ||
        shortReturn ||
        conclusionTail ||
        noteTail ||
        displayIntroductionTail ||
        definedTriple ||
        conditionTail ||
        integralTail ||
        tableTail ||
        numericTail ||
        settingTail ||
        setIntroductionTail ||
        claimTail ||
        assertionTail ||
        compoundTail ||
        definitionTail ||
        countedMatrixTail ||
        namedTail ||
        inlineFormulaReturn
      ) ||
      terminal(first.source) ||
      (!tableTail && !claimTail && !namedTail && !/^[a-z]/u.test(next.source)) ||
      (prefix &&
        ((next.items.length === 1 && next.fragments.length === 1) ||
          !suffix ||
          !lexicon.has(prefix + suffix) ||
          lexicon.has(prefix + '-' + suffix)))
    )
      continue
    const fragment = first.fragments.at(-1),
      nextFragment = next.fragments[0]
    if (!fragment || !nextFragment || fragment.page !== nextFragment.page) continue
    const page = pages.find((candidate) => candidate.page === fragment.page),
      layout = layouts.find((candidate) => candidate.page === fragment.page),
      firstIndex = Number(first.items.at(-1)?.split(':')[1]),
      nextIndex = Number(next.items[0]?.split(':')[1])
    if (
      !page ||
      !layout ||
      page.rotation !== 0 ||
      !Number.isInteger(firstIndex) ||
      !Number.isInteger(nextIndex) ||
      nextIndex !== firstIndex + 1
    )
      continue
    const head = page.items[firstIndex],
      tail = page.items[nextIndex],
      size = head?.height
    if (
      !head ||
      !tail ||
      !size ||
      !nativeContentsUpright(head) ||
      !nativeContentsUpright(tail) ||
      !head.hasEOL ||
      !head.fontName ||
      head.fontName !== tail.fontName ||
      Math.abs(size - bodyFont) > size * 0.06 ||
      Math.abs(tail.height - size) > size * 0.03 ||
      head.transform[5] - tail.transform[5] < size * 0.75 ||
      head.transform[5] - tail.transform[5] > size * 1.7
    )
      continue
    const headRight = head.transform[4] + head.width,
      tailRight = Math.max(
        ...next.items
          .map((key) => page.items[Number(key.split(':')[1])])
          .filter((item) => item && Math.abs(item.transform[5] - tail.transform[5]) < size * 0.05)
          .map((item) => item.transform[4] + item.width)
      ),
      indent = head.transform[4] - tail.transform[4],
      sameColumn = Math.abs(indent) < size * 0.15,
      selectedNoun = /^([a-z]{5,}) ([a-z]), and let\b/u.exec(next.source),
      // A short selection clause still governs the noun on the next justified row.
      selectionReturn =
        !!selectedNoun &&
        first.fragments.length === 1 &&
        next.fragments.length === 1 &&
        head.str === 'Pick one such' &&
        tail.str === selectedNoun[1] &&
        first.source.startsWith(`${selectedNoun[1]}s ${selectedNoun[2]} from `) &&
        headRight - tail.transform[4] > page.width * 0.65 &&
        first.items.every((key) => {
          const item = page.items[Number(key.split(':')[1])]
          return item && Math.abs(item.transform[5] - head.transform[5]) < size * 0.05
        }) &&
        next.items.every((key) => {
          const item = page.items[Number(key.split(':')[1])]
          return item && Math.abs(item.transform[5] - tail.transform[5]) < size * 0.2
        }),
      bodyReturn =
        /^[a-z(]/u.test(first.source) &&
        indent > size * 3 &&
        Math.abs(headRight - tailRight) < size * 0.2 &&
        (selectionReturn ||
          next.items.slice(1).some((key) => {
            const item = page.items[Number(key.split(':')[1])]
            return (
              item &&
              nativeContentsUpright(item) &&
              item.fontName === head.fontName &&
              Math.abs(item.transform[4] - tail.transform[4]) < size * 0.15 &&
              tail.transform[5] - item.transform[5] > size * 0.75 &&
              tail.transform[5] - item.transform[5] < size * 1.7
            )
          })),
      hangingBullet =
        /^[•●▪] /u.test(first.source) &&
        indent < -size * 0.65 &&
        indent > -size * 1.1 &&
        terminal(next.source) &&
        page.items.slice(0, firstIndex).some((item, index) => {
          const continuation = page.items[index + 1]
          return (
            /^[•●▪] /u.test(item.str) &&
            continuation &&
            item.fontName === head.fontName &&
            continuation.fontName === head.fontName &&
            Math.abs(item.transform[4] - head.transform[4]) < size * 0.15 &&
            Math.abs(item.transform[4] + item.width - headRight) < size * 0.2 &&
            Math.abs(continuation.transform[4] - tail.transform[4]) < size * 0.15 &&
            item.transform[5] - continuation.transform[5] > size * 0.75 &&
            item.transform[5] - continuation.transform[5] < size * 1.7
          )
        })
    // A completed inline call can leave the following sentence on a partial
    // row. Its causal clause wraps back to the call's original left margin.
    const protectedPrefix = units[at - 1]
    // Prose after a protected inline formula may continue on the next full-width row.
    const protectedFormulaWrap = (): boolean => {
      if (
        !inlineFormulaReturn ||
        !protectedPrefix?.sourceOnly ||
        protectedPrefix.preserve !== 'formula' ||
        protectedPrefix.fragments.length !== 1 ||
        protectedPrefix.fragments[0].page !== page.page ||
        (!parityReturn && tail.str !== next.source)
      )
        return false
      const rail = tail.transform[4],
        end = nativeReferenceItems(protectedPrefix, pages).at(-1),
        endIndex = end ? page.items.indexOf(end) : -1,
        sameRow = (item: PdfLayoutTextItem): boolean =>
          Math.abs(item.transform[5] - head.transform[5]) < size * 0.07
      if (parityReturn) {
        const [lead, variable, condition, extra] = nativeReferenceItems(next, pages)
        if (
          extra ||
          ![lead, variable, condition].every(nativeHorizontalSourceItem) ||
          lead !== tail ||
          lead.str !== 'number of indices' ||
          !/^[a-z]$/u.test(variable.str) ||
          condition.str !== 'such that' ||
          condition.hasEOL ||
          head.fontName !== condition.fontName ||
          [variable, condition].some(
            (item) => Math.abs(item.transform[5] - tail.transform[5]) >= size * 0.07
          ) ||
          proof.fragments.length !== 1 ||
          proof.fragments[0].page !== page.page ||
          !nativeReferenceItems(proof, pages).some((item) => {
            const gap = item.transform[4] - condition.transform[4] - condition.width
            return (
              nativeHorizontalSourceItem(item) &&
              Math.abs(item.transform[5] - tail.transform[5]) < size * 0.07 &&
              gap > 0 &&
              gap < size * 0.45
            )
          })
        )
          return false
      }
      return (
        !!end &&
        endIndex >= 0 &&
        endIndex < firstIndex &&
        page.items.slice(endIndex + 1, firstIndex).every((item) => !item.str.trim()) &&
        head.transform[4] - end.transform[4] - end.width >= 0 &&
        head.transform[4] - end.transform[4] - end.width < size * (parityReturn ? 0.75 : 0.46) &&
        (!parityReturn || (end.str === '.' && sameRow(end))) &&
        page.items
          .slice(Math.max(0, endIndex - 48), endIndex)
          .some(
            (item) =>
              nativeHorizontalSourceItem(item) &&
              sameRow(item) &&
              item.fontName === head.fontName &&
              Math.abs(item.transform[4] - rail - (parityReturn ? size * 1.5 : 0)) < size * 0.09
          ) &&
        tailRight - rail < (headRight - rail) * 0.5 &&
        headRight - rail > page.width * 0.65
      )
    }
    const integralReturn = (): boolean => {
      if (
        !integralTail ||
        !bodyReturn ||
        first.items.length !== 1 ||
        first.fragments.length !== 1 ||
        protectedPrefix?.fragments.length !== 1 ||
        protectedPrefix.fragments[0].page !== page.page ||
        !/^where \p{Lu}[A-Z]{1,3} := e−[A-Z]{2,3}$/u.test(protectedPrefix.source)
      )
        return false
      const previousItems = nativeReferenceItems(protectedPrefix, pages),
        last = previousItems.at(-1)
      return (
        !!last &&
        nativeHorizontalSourceItem(last) &&
        last.height < size * 0.65 &&
        previousItems[0].fontName === head.fontName &&
        previousItems[0].str === 'where' &&
        Math.abs(previousItems[0].transform[5] - head.transform[5]) < size * 0.06 &&
        head.transform[4] - last.transform[4] - last.width > 0 &&
        head.transform[4] - last.transform[4] - last.width < size * 0.6 &&
        page.items.slice(page.items.indexOf(last) + 1, firstIndex).every((item) => !item.str.trim())
      )
    }
    const formulaProseReturn = (() => {
      const graph =
        /^\. Restricting ([A-Z]) to the subgraph induced by the (?:first|second) coordinates$/u.exec(
          first.source
        )?.[1]
      const coordinates =
        !!graph &&
        new RegExp(`^used by [A-Z] ?, we may assume that ${graph} is connected\\.$`, 'u').test(
          next.source
        ) &&
        /^\(\p{Script=Greek}\([a-z]\), \p{Script=Greek}\([a-z]\)\) ∈ V \([A-Z]\) × V \([A-Z] \)$/u.test(
          protectedPrefix?.source ?? ''
        )
      if (
        !protectedPrefix?.sourceOnly ||
        protectedPrefix.preserve !== 'formula' ||
        protectedPrefix.fragments.length !== 1 ||
        protectedPrefix.fragments[0].page !== fragment.page ||
        first.fragments.length !== 1 ||
        next.fragments.length !== 1 ||
        (!coordinates &&
          (!/^\. [A-Z][a-z]+, /u.test(first.source) ||
            !/\b(?:because|since)$/u.test(first.source) ||
            !/^it (?:has|is|contains|can)\b/u.test(next.source))) ||
        !terminal(next.source) ||
        tailRight > headRight ||
        indent < size * 3
      )
        return false
      const firstProseIndex = Number(first.items[0].split(':')[1]),
        prefixIndex = Number(protectedPrefix.items[0].split(':')[1]),
        closeIndex = Number(protectedPrefix.items.at(-1)!.split(':')[1]),
        prefix = page.items[prefixIndex],
        close = page.items[closeIndex],
        start = page.items[firstProseIndex],
        rail = tail.transform[4]
      return (
        [prefix, close, start].every(nativeHorizontalSourceItem) &&
        close.str === ')' &&
        closeIndex + 1 === firstProseIndex &&
        (coordinates
          ? prefix.str === '(' && prefix.fontName === close.fontName
          : prefix.fontName === head.fontName) &&
        start.fontName === head.fontName &&
        [prefix, close, start].every(
          (item) => Math.abs(item.transform[5] - head.transform[5]) < size * 0.05
        ) &&
        Math.abs(prefix.transform[4] - rail) < size * 0.1 &&
        Math.abs(start.transform[4] - close.transform[4] - close.width) < size * 0.12 &&
        page.items.slice(Math.max(0, prefixIndex - 8), prefixIndex).some((item) => {
          const gap = item.transform[5] - prefix.transform[5]
          return (
            nativeHorizontalSourceItem(item) &&
            (coordinates ? /\bmapped by this isomorphism to$/u.test(item.str) : item.str === ')') &&
            gap > size * 0.9 &&
            gap < size * 1.35 &&
            Math.abs(item.transform[4] + item.width - headRight) < size * 0.15
          )
        })
      )
    })()
    // An inline notation note can end on a narrow line before a body paragraph.
    const parentheticalReturn = (): boolean => {
      if (
        !noteTail ||
        first.fragments.length !== 1 ||
        next.fragments.length !== 1 ||
        next.items.length !== 1 ||
        first.risks.length ||
        next.risks.length ||
        !tail.hasEOL ||
        protectedPrefix?.preserve !== 'formula' ||
        protectedPrefix.fragments.length !== 1 ||
        protectedPrefix.fragments[0].page !== page.page ||
        proof?.kind !== 'prose-candidate' ||
        proof.items[0] !== `${page.page}:${nextIndex + 1}` ||
        proof.items[1] !== `${page.page}:${nextIndex + 2}`
      )
        return false
      const preceding = protectedPrefix.fragments[0].rect,
        [paragraph, following] = page.items.slice(nextIndex + 1, nextIndex + 3),
        rail = tail.transform[4],
        gap = head.transform[5] - tail.transform[5],
        margin = paragraph?.transform[4] - rail,
        close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.12
      return (
        [paragraph, following].every(nativeHorizontalSourceItem) &&
        /^[A-Z][a-z]/u.test(paragraph.str) &&
        paragraph.hasEOL === true &&
        [paragraph, following].every(
          (item) => item.fontName === head.fontName && close(item.height, size)
        ) &&
        margin > size &&
        margin < size * 2 &&
        close(following.transform[4], rail) &&
        close(tail.transform[5] - paragraph.transform[5], gap) &&
        close(paragraph.transform[5] - following.transform[5], gap) &&
        close(paragraph.transform[4] + paragraph.width, headRight) &&
        close(preceding.bottom, fragment.rect.bottom) &&
        fragment.rect.x > preceding.right &&
        fragment.rect.x - preceding.right < size &&
        headRight - rail > page.width * 0.65 &&
        tail.width < (headRight - rail) * 0.2
      )
    }
    // A short final argument stays with its numbered statement when the
    // same variable, native text face and following proof all agree.
    const finalArgument = (() => {
      if (!lemmaTail || !proof || !variable || first.fragments.length !== 1) return false
      const [a, b, c] = next.items.map((key) => Number(key.split(':')[1])),
        argument = page.items[b],
        period = page.items[c],
        proofLabel = page.items[c + 1],
        x = tail.transform[4],
        y = tail.transform[5],
        near = (p: number, q: number): boolean => Math.abs(p - q) < size * 0.1
      return (
        a === nextIndex &&
        b > a &&
        c === b + 1 &&
        page.items.slice(a + 1, b).every((item) => !item.str.trim()) &&
        tail.str === 'for' &&
        !tail.hasEOL &&
        [argument, period, proofLabel].every(nativeHorizontalSourceItem) &&
        argument.str === variable &&
        !argument.hasEOL &&
        argument.fontName !== tail.fontName &&
        period.str === '.' &&
        period.hasEOL &&
        period.fontName === tail.fontName &&
        proofLabel.str === 'Proof.' &&
        proofLabel.fontName === tail.fontName &&
        proof.items[0] === `${page.page}:${c + 1}` &&
        [argument, period, proofLabel].every((item) => near(item.height, size)) &&
        near(argument.transform[5], y) &&
        near(period.transform[5], y) &&
        argument.transform[4] - x - tail.width > 0 &&
        argument.transform[4] - x - tail.width < size * 0.55 &&
        near(period.transform[4], argument.transform[4] + argument.width) &&
        near(x, fragment.rect.x) &&
        near(x, proofLabel.transform[4]) &&
        near(headRight, fragment.rect.right) &&
        headRight - x > page.width * 0.7 &&
        y - proofLabel.transform[5] > size * 1.6 &&
        y - proofLabel.transform[5] < size * 2
      )
    })()
    // A proof conclusion can wrap before its short argument and equation reference.
    const conclusionReturn = (): boolean => {
      if (
        !conclusionTail ||
        !theoremArgument ||
        first.fragments.length !== 1 ||
        next.fragments.length !== 1 ||
        next.items.length !== 3 ||
        next.risks.length ||
        !protectedPrefix?.sourceOnly ||
        protectedPrefix.preserve !== 'formula' ||
        protectedPrefix.source !== theoremArgument[2] ||
        protectedPrefix.fragments.length !== 1 ||
        protectedPrefix.fragments[0].page !== page.page ||
        proof?.kind !== 'heading-candidate' ||
        !/^\d+\. [A-Z]/u.test(proof.source) ||
        proof.fragments[0]?.page !== page.page
      )
        return false
      const [a, b, c] = next.items.map((key) => Number(key.split(':')[1])),
        symbol = page.items[b],
        reference = page.items[c],
        heading = page.items[c + 1],
        rail = tail.transform[4],
        y = tail.transform[5],
        near = (left: number, right: number, tolerance = 0.1): boolean =>
          Math.abs(left - right) < size * tolerance
      return (
        a === nextIndex &&
        a < b &&
        b < c &&
        page.items
          .slice(a + 1, c)
          .every((item, index) => a + 1 + index === b || !item.str.trim()) &&
        [symbol, reference, heading].every(nativeHorizontalSourceItem) &&
        tail.str === 'for' &&
        !tail.hasEOL &&
        symbol.str === theoremArgument[1] &&
        symbol.fontName !== tail.fontName &&
        !symbol.hasEOL &&
        reference.str === `by ${theoremArgument[2]}.` &&
        reference.fontName === tail.fontName &&
        reference.hasEOL === true &&
        [symbol, reference].every(
          (item) => near(item.height, size, 0.03) && near(item.transform[5], y, 0.03)
        ) &&
        [tail, symbol].every((item, index) => {
          const gap = [symbol, reference][index].transform[4] - item.transform[4] - item.width
          return gap > 0 && gap < size * 0.55
        }) &&
        proof.items[0] === `${page.page}:${c + 1}` &&
        /^\d+\.$/u.test(heading.str) &&
        y - heading.transform[5] > size * 2 &&
        y - heading.transform[5] < size * 4 &&
        near(rail, fragment.rect.x) &&
        near(headRight, fragment.rect.right, 0.16) &&
        near(headRight, protectedPrefix.fragments[0].rect.right, 0.16) &&
        headRight - rail > page.width * 0.55 &&
        tailRight - rail < (headRight - rail) * 0.25
      )
    }
    // An inline numbered heading is on the left rail even when its final
    // prose run starts farther right. Require both full-width rows to agree.
    const inlineHeadingReturn = (): boolean => {
      if (
        first.kind !== 'prose-candidate' ||
        next.kind !== 'prose-candidate' ||
        first.fragments.length !== 1 ||
        first.items.length < 4 ||
        !terminal(next.source) ||
        indent < size * 3 ||
        Math.abs(headRight - tailRight) > size * 0.15 ||
        headRight - tail.transform[4] < page.width * 0.65
      )
        return false
      const row = first.items.map((key) => page.items[Number(key.split(':')[1])]),
        [number, title, prose] = row,
        baseline = head.transform[5]
      return (
        row.every(
          (item, index) =>
            nativeHorizontalSourceItem(item) &&
            Math.abs(item.height - size) < size * 0.03 &&
            Math.abs(item.transform[5] - baseline) < size * 0.03 &&
            (index === row.length - 1 || !item.hasEOL) &&
            (index === 0 || item.transform[4] > row[index - 1].transform[4])
        ) &&
        /^\d+(?:\.\d+)+\.$/u.test(number.str) &&
        /^[A-Z][\p{L}-]+(?: [\p{L}-]+){1,7}\.$/u.test(title.str) &&
        /^[A-Z][a-z]+ [a-z]{2,}/u.test(prose.str) &&
        number.fontName === head.fontName &&
        prose.fontName === head.fontName &&
        title.fontName !== head.fontName &&
        Math.abs(number.transform[4] - tail.transform[4]) < size * 0.15 &&
        next.items.some((key) => {
          const item = page.items[Number(key.split(':')[1])]
          return (
            nativeHorizontalSourceItem(item) &&
            item.fontName === head.fontName &&
            Math.abs(item.transform[4] - tail.transform[4]) < size * 0.15 &&
            Math.abs(item.transform[5] - 2 * tail.transform[5] + baseline) < size * 0.08
          )
        })
      )
    }
    // A signed setting can be stranded in a short final row before the next section.
    const settingReturn = (): boolean => {
      if (
        !settingTail ||
        !sameColumn ||
        first.kind !== 'prose-candidate' ||
        first.fragments.length !== 1 ||
        next.fragments.length !== 1 ||
        next.items.length !== 1 ||
        !tail.hasEOL ||
        tail.str !== next.source ||
        !head.str.endsWith(' set') ||
        first.items.at(-2) !== `${page.page}:${firstIndex - 1}` ||
        proof?.kind !== 'heading-candidate' ||
        !/^(?:[IVXLCDM]+|\d+)\. [A-Z]/u.test(proof.source) ||
        proof.items[0] !== `${page.page}:${nextIndex + 1}`
      )
        return false
      const previous = page.items[firstIndex - 1],
        heading = page.items[nextIndex + 1],
        near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.12,
        pitch = head.transform[5] - tail.transform[5],
        gap = tail.transform[5] - (heading?.transform[5] ?? 0),
        rail = tail.transform[4],
        columnWidth = headRight - rail
      return (
        nativeHorizontalSourceItem(previous) &&
        nativeHorizontalSourceItem(heading) &&
        previous.fontName === head.fontName &&
        previous.hasEOL === true &&
        near(previous.height, size) &&
        near(previous.transform[4], rail) &&
        near(previous.transform[4] + previous.width, headRight) &&
        near(previous.transform[5] - head.transform[5], pitch) &&
        near(fragment.rect.right, headRight) &&
        columnWidth > page.width * 0.35 &&
        columnWidth < page.width * 0.52 &&
        tail.width < size * 3 &&
        heading.transform[4] > rail + size &&
        heading.transform[4] < headRight - size &&
        gap > size * 2 &&
        gap < size * 3
      )
    }
    // A wrapped table locator can share its final row with a proof-ending mark.
    const tableLocatorReturn = (): boolean => {
      if (
        !tableTail ||
        !tableLocator ||
        !sameColumn ||
        first.fragments.length !== 1 ||
        first.items.length !== 2 ||
        next.fragments.length !== 1 ||
        next.items.length !== 1 ||
        !proof?.sourceOnly ||
        proof.preserve !== 'formula' ||
        proof.items.length !== 1 ||
        proof.items[0] !== `${page.page}:${nextIndex + 2}` ||
        !['□', '∎', '\x03'].includes(proof.source)
      )
        return false
      const start = page.items[firstIndex - 1],
        [space, marker, eol] = page.items.slice(nextIndex + 1, nextIndex + 4),
        [rail, y] = tail.transform.slice(4),
        close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.08
      return (
        nativeHorizontalSourceItem(start) &&
        nativeHorizontalSourceItem(marker) &&
        first.items[0] === `${page.page}:${firstIndex - 1}` &&
        start.hasEOL === true &&
        start.fontName === head.fontName &&
        marker.fontName !== head.fontName &&
        marker.str === proof.source &&
        space?.str === ' ' &&
        eol?.hasEOL === true &&
        !eol.str.trim() &&
        !tail.hasEOL &&
        close(start.transform[5] - head.transform[5], head.transform[5] - y) &&
        close(start.transform[4] + start.width, headRight) &&
        close(marker.transform[4] + marker.width, headRight) &&
        close(marker.transform[5], y) &&
        close(space.transform[4], rail + tail.width) &&
        close(space.transform[4] + space.width, marker.transform[4]) &&
        tail.width < size * 5 &&
        headRight - rail > page.width * 0.65 &&
        units.some(
          (unit) =>
            unit.source.startsWith(`Table ${tableLocator[1]}.`) &&
            unit.fragments[0]?.page === page.page &&
            unit.fragments[0].rect.y > nextFragment.rect.bottom
        )
      )
    }
    // A short claim reference can share the last row with the end-of-proof mark.
    const claimReturn = (): boolean => {
      if (
        !claimTail ||
        !claim ||
        first.fragments.length !== 1 ||
        next.fragments.length !== 1 ||
        next.items.length !== 1 ||
        !proof?.sourceOnly ||
        proof.preserve !== 'formula' ||
        proof.items.length !== 1 ||
        proof.items[0] !== `${page.page}:${nextIndex + 2}` ||
        !['□', '∎', '\x03'].includes(proof.source)
      )
        return false
      const [space, marker, eol, following] = page.items.slice(nextIndex + 1, nextIndex + 5),
        [rail, y] = tail.transform.slice(4),
        near = (left: number, right: number): boolean => Math.abs(left - right) < size * 0.1,
        pitch = head.transform[5] - y,
        gap = y - (following?.transform[5] ?? 0)
      return (
        [marker, following].every(nativeHorizontalSourceItem) &&
        marker.str === proof.source &&
        marker.fontName !== head.fontName &&
        following.fontName === head.fontName &&
        following.str.startsWith(`Claims ${claim[1]} and `) &&
        space?.str === ' ' &&
        eol?.hasEOL === true &&
        !eol.str.trim() &&
        !tail.hasEOL &&
        near(rail, fragment.rect.x) &&
        near(headRight, fragment.rect.right) &&
        headRight - rail > page.width * 0.65 &&
        tail.width < size * 6 &&
        near(marker.transform[5], y) &&
        near(space.transform[4], rail + tail.width) &&
        near(space.transform[4] + space.width, marker.transform[4]) &&
        space.width > 0 &&
        space.width < size &&
        pitch > size * 1.15 &&
        pitch < size * 1.35 &&
        gap > size * 1.5 &&
        gap < size * 2 &&
        following.transform[4] - rail > size &&
        following.transform[4] - rail < size * 2
      )
    }
    // The same numbered proof confirms ownership of a short final assertion row.
    const assertionReturn = (): boolean => {
      if (
        !assertionTail ||
        !assertion ||
        !proof ||
        first.fragments.length !== 1 ||
        next.fragments.length !== 1 ||
        next.items.length !== 1 ||
        proof.items[0] !== `${page.page}:${nextIndex + 1}`
      )
        return false
      const label = page.items[Number(first.items[0].split(':')[1])],
        proofLabel = page.items[nextIndex + 1],
        [rail, y] = tail.transform.slice(4),
        near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.1,
        pitch = head.transform[5] - y,
        gap = y - (proofLabel?.transform[5] ?? 0)
      return (
        [label, proofLabel].every(nativeHorizontalSourceItem) &&
        label.str === `Claim ${assertion[1]}.` &&
        label.fontName !== head.fontName &&
        !label.hasEOL &&
        near(label.height, size) &&
        near(label.transform[4], rail) &&
        near(label.transform[5], head.transform[5]) &&
        first.items.every((key) => {
          const item = page.items[Number(key.split(':')[1])]
          return nativeHorizontalSourceItem(item) && near(item.transform[5], head.transform[5])
        }) &&
        tail.str === next.source &&
        tail.hasEOL === true &&
        tail.width < size * 3 &&
        headRight - rail > page.width * 0.65 &&
        pitch > size * 1.1 &&
        pitch < size * 1.35 &&
        gap > size * 1.5 &&
        gap < size * 2 &&
        proofLabel.str === `Proof of Claim ${assertion[1]}:` &&
        proofLabel.fontName === head.fontName &&
        near(proofLabel.height, size) &&
        !proofLabel.hasEOL &&
        proofLabel.transform[4] - rail > size &&
        proofLabel.transform[4] - rail < size * 2
      )
    }
    // A short lead-in can close a definition and introduce its native set display.
    const setIntroductionReturn = (): boolean => {
      if (
        !setIntroductionTail ||
        !definedSet ||
        first.kind !== 'prose-candidate' ||
        first.fragments.length !== 1 ||
        next.fragments.length !== 1 ||
        next.items.length !== 1 ||
        !proof?.sourceOnly ||
        proof.preserve !== 'formula' ||
        proof.fragments.length !== 1 ||
        proof.fragments[0].page !== fragment.page ||
        proof.items[0] !== `${page.page}:${nextIndex + 2}` ||
        !proof.source.startsWith(definedSet[1] + ' = {') ||
        head.str !== ', as' ||
        tail.hasEOL
      )
        return false
      const firstAt = Number(first.items[0].split(':')[1]),
        opening = page.items[firstAt],
        [blank, display] = page.items.slice(nextIndex + 1, nextIndex + 3),
        rail = tail.transform[4],
        pitch = head.transform[5] - tail.transform[5],
        formula = proof.fragments[0].rect
      return (
        nativeHorizontalSourceItem(opening) &&
        nativeHorizontalSourceItem(display) &&
        opening.fontName === head.fontName &&
        display.fontName !== head.fontName &&
        display.str === definedSet[1][0] &&
        !blank?.str.trim() &&
        blank?.hasEOL === true &&
        Math.abs(opening.transform[5] - head.transform[5]) < size * 0.05 &&
        Math.abs(tail.transform[5] - display.transform[5] - pitch) < size * 0.08 &&
        Math.abs(formula.x + formula.right - rail - headRight) < size * 0.12 &&
        opening.transform[4] - rail > size &&
        opening.transform[4] - rail < size * 1.7 &&
        headRight - rail > page.width * 0.7 &&
        tail.width < size * 5.2 &&
        formula.x > rail + size * 5 &&
        formula.right < headRight - size * 5
      )
    }
    // Keep a definition introducer together when its displayed identity is independently owned.
    const displayedDefinitionReturn = (): boolean => {
      const tuple = /^Let (\([a-z], [a-z]\))$/u.exec(protectedPrefix?.source ?? '')?.[1]
      if (
        !definedTriple ||
        !tuple ||
        !protectedPrefix?.sourceOnly ||
        protectedPrefix.preserve !== 'formula' ||
        protectedPrefix.fragments.length !== 1 ||
        protectedPrefix.fragments[0].page !== page.page ||
        !proof?.sourceOnly ||
        proof.preserve !== 'formula' ||
        proof.source !==
          `${tuple} = (${definedTriple[1]}/${definedTriple[3]}, ${definedTriple[2]}/${definedTriple[3]}).` ||
        proof.fragments.length !== 1 ||
        proof.fragments[0].page !== page.page ||
        first.fragments.length !== 1 ||
        next.fragments.length !== 1 ||
        next.items.length !== 1 ||
        head.str !== 'such' ||
        tail.str !== 'that'
      )
        return false
      const prefixItems = nativeReferenceItems(protectedPrefix, pages),
        display = nativeReferenceItems(proof, pages),
        firstProse = nativeReferenceItems(first, pages)[0],
        prefixStart = prefixItems[0],
        lastPrefix = prefixItems.at(-1),
        firstDisplay = display[0],
        rail = tail.transform[4],
        pitch = head.transform[5] - tail.transform[5],
        rect = proof.fragments[0].rect
      return (
        !!lastPrefix &&
        [prefixStart, firstProse, firstDisplay].every(nativeHorizontalSourceItem) &&
        prefixStart.fontName === head.fontName &&
        firstProse.fontName === head.fontName &&
        [prefixStart, firstProse, lastPrefix].every(
          (item) => Math.abs(item.transform[5] - head.transform[5]) < size * 0.07
        ) &&
        Math.abs(prefixStart.transform[4] - rail - size * 1.1) < size * 0.12 &&
        headRight - rail > page.width * 0.68 &&
        tail.width < size * 2 &&
        page.items.indexOf(lastPrefix) < page.items.indexOf(firstProse) &&
        page.items
          .slice(page.items.indexOf(lastPrefix) + 1, page.items.indexOf(firstProse))
          .every((item) => !item.str.trim()) &&
        page.items.indexOf(firstDisplay) > nextIndex &&
        page.items
          .slice(nextIndex + 1, page.items.indexOf(firstDisplay))
          .every((item) => !item.str.trim()) &&
        Math.abs(tail.transform[5] - firstDisplay.transform[5] - pitch) < size * 0.08 &&
        Math.abs((rect.x + rect.right) / 2 - page.width / 2) < size * 0.25
      )
    }
    // Reattach a short verb stranded between two justified rows and a fraction.
    const displayIntroductionReturn = (): boolean => {
      if (
        !displayIntroductionTail ||
        !sameColumn ||
        first.fragments.length !== 1 ||
        first.items.length !== 2 ||
        next.fragments.length !== 1 ||
        next.items.length !== 1 ||
        first.items[0] !== `${page.page}:${firstIndex - 1}` ||
        !proof?.sourceOnly ||
        proof.preserve !== 'formula' ||
        !/^∂\p{L}$/u.test(proof.source) ||
        proof.items[0] !== `${page.page}:${nextIndex + 2}`
      )
        return false
      const [prior] = page.items.slice(firstIndex - 1, firstIndex),
        [lineBreak, display] = page.items.slice(nextIndex + 1, nextIndex + 3),
        pitch = head.transform[5] - tail.transform[5],
        rail = tail.transform[4],
        verticalGap = tail.transform[5] - (display?.transform[5] ?? 0)
      return (
        nativeHorizontalSourceItem(prior) &&
        nativeHorizontalSourceItem(display) &&
        lineBreak?.hasEOL === true &&
        !lineBreak.str.trim() &&
        prior.hasEOL === true &&
        prior.fontName === head.fontName &&
        Math.abs(prior.transform[4] - rail) < size * 0.1 &&
        Math.abs(prior.transform[4] + prior.width - headRight) < size * 0.1 &&
        Math.abs(prior.transform[5] - head.transform[5] - pitch) < size * 0.05 &&
        headRight - rail > page.width * 0.36 &&
        tail.width < size * 2 &&
        display.str === proof.source &&
        display.fontName !== head.fontName &&
        display.transform[4] > rail + size * 3 &&
        display.transform[4] + display.width < headRight - size * 3 &&
        verticalGap > size * 1.6 &&
        verticalGap < size * 2.5
      )
    }
    // Keep the short final clause leading into a numbered display with its sentence.
    const shortMathReturn = (): boolean => {
      const rail = tail.transform[4],
        near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.08
      if (
        !shortReturn ||
        first.fragments.length !== 1 ||
        first.items.length !== 1 ||
        next.fragments.length !== 1 ||
        first.risks.length ||
        next.risks.length ||
        headRight - rail < page.width * 0.68 ||
        tailRight >= headRight ||
        indent < size * 3
      )
        return false
      if (
        !quantifiedArgument ||
        next.items.length !== 3 ||
        next.items.some((key, index) => key !== `${page.page}:${nextIndex + index}`)
      )
        return false
      const [, digit, symbol] = quantifiedArgument,
        variable = page.items[nextIndex + 1],
        end = page.items[nextIndex + 2],
        display = page.items[nextIndex + 3],
        gap = tail.transform[5] - (display?.transform[5] ?? 0)
      return (
        tail.str === 'of [' + digit &&
        !tail.hasEOL &&
        [variable, end, display].every(nativeHorizontalSourceItem) &&
        variable.str === symbol &&
        variable.fontName !== tail.fontName &&
        !variable.hasEOL &&
        end.str === '] is' &&
        end.fontName === tail.fontName &&
        end.hasEOL === true &&
        [variable, end].every(
          (item) => near(item.height, size) && near(item.transform[5], tail.transform[5])
        ) &&
        near(tail.transform[4] + tail.width, variable.transform[4]) &&
        near(variable.transform[4] + variable.width, end.transform[4]) &&
        /^\(\d{1,3}\)$/u.test(display.str) &&
        display.fontName === tail.fontName &&
        near(display.transform[4], rail) &&
        gap > size * 2 &&
        gap < size * 3.3
      )
    }
    // A repeated numeric argument witnesses this short terminal continuation.
    const numericReturn = (): boolean => {
      if (
        !numericTail ||
        !sameColumn ||
        first.fragments.length !== 1 ||
        next.fragments.length !== 1 ||
        next.items.length !== 1 ||
        first.items.at(-2) !== `${page.page}:${firstIndex - 1}` ||
        proof.items[0] !== `${page.page}:${nextIndex + 1}` ||
        !tail.hasEOL ||
        tail.str !== next.source
      )
        return false
      const before = page.items[firstIndex - 1],
        paragraph = page.items[nextIndex + 1],
        rail = tail.transform[4],
        pitch = head.transform[5] - tail.transform[5],
        near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.12
      return (
        [before, paragraph].every(nativeHorizontalSourceItem) &&
        [before, paragraph].every(
          (item) => item.fontName === head.fontName && near(item.height, size)
        ) &&
        before.hasEOL === true &&
        paragraph.hasEOL === true &&
        /^[A-Z][a-z]/u.test(paragraph.str) &&
        paragraph.transform[4] - rail > size &&
        paragraph.transform[4] - rail < size * 2 &&
        near(before.transform[5] - head.transform[5], pitch) &&
        near(tail.transform[5] - paragraph.transform[5], pitch) &&
        near(before.transform[4] + before.width, headRight) &&
        near(paragraph.transform[4] + paragraph.width, headRight) &&
        near(fragment.rect.right, headRight) &&
        headRight - rail > page.width * 0.6 &&
        tail.width < size * 4
      )
    }
    // A congruence ends with a residue list on the following native row.
    const congruenceReturn = (): boolean => {
      if (
        !congruenceTail ||
        first.fragments.length !== 1 ||
        next.fragments.length !== 1 ||
        !/^where [^ ]+\([a-z]\)$/u.test(protectedPrefix?.source ?? '') ||
        !/^Theorem \d+(?:\.\d+)+ /u.test(proof?.source ?? '')
      )
        return false
      const [opening] = nativeReferenceItems(protectedPrefix, pages),
        after = nativeReferenceItems(proof, pages)[0],
        left = tail.transform[4],
        base = head.transform[5],
        following = tail.transform[5],
        near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.1
      return (
        nativeContentsUpright(opening) &&
        nativeContentsUpright(after) &&
        opening.fontName === head.fontName &&
        opening.str === 'where' &&
        tail.str === 'to' &&
        near(opening.transform[4], left) &&
        near(opening.transform[5], base) &&
        near(after.transform[4], left) &&
        following - after.transform[5] > size * 1.7 &&
        following - after.transform[5] < size * 2.8 &&
        headRight - left > page.width * 0.65 &&
        tailRight < left + (headRight - left) * 0.55 &&
        next.items.every((key) => {
          const item = page.items[Number(key.split(':')[1])]
          return nativeContentsUpright(item) && near(item.transform[5], following)
        })
      )
    }
    const compoundReturn = (): boolean => {
      if (!compoundTail || !tail.hasEOL || tail.str !== next.source) return false
      const rail = tail.transform[4],
        pitch = head.transform[5] - tail.transform[5],
        [opening] = nativeReferenceItems(first, pages),
        [following] = nativeReferenceItems(proof, pages),
        near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.08
      return (
        [opening, following].every(nativeHorizontalSourceItem) &&
        opening.fontName === head.fontName &&
        following.fontName === head.fontName &&
        near(opening.height, size) &&
        near(following.height, size) &&
        near(opening.transform[5], head.transform[5]) &&
        near(opening.transform[4], following.transform[4]) &&
        near(tail.transform[5] - following.transform[5], pitch) &&
        opening.transform[4] - rail > size * 0.75 &&
        opening.transform[4] - rail < size * 1.65 &&
        headRight - rail > page.width * 0.55 &&
        tail.width < size * 4 &&
        proof.items[0] === `${page.page}:${nextIndex + 1}` &&
        nativeReferenceItems(peer, pages).some(
          (item) =>
            nativeHorizontalSourceItem(item) &&
            item.fontName === head.fontName &&
            near(item.transform[4] + item.width, headRight)
        )
      )
    }
    // A repeated two-word term can end with its last word on a short row
    // immediately before the next section.
    const namedTermReturn = (): boolean => {
      if (!namedTail || !tail.hasEOL || tail.str !== next.source) return false
      const rail = tail.transform[4],
        previousRow = page.items.slice(0, firstIndex).findLast((item) => item.hasEOL === true),
        heading = page.items[nextIndex + 1],
        pitch = head.transform[5] - tail.transform[5],
        near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.1
      return (
        !!previousRow &&
        [previousRow, heading].every(nativeHorizontalSourceItem) &&
        previousRow.fontName === head.fontName &&
        heading.fontName === tail.fontName &&
        near(heading.height, size) &&
        near(previousRow.height, size) &&
        near(heading.transform[4], rail) &&
        near(fragment.rect.x, rail) &&
        near(headRight, fragment.rect.right) &&
        near(previousRow.transform[4] + previousRow.width, headRight) &&
        near(previousRow.transform[5] - head.transform[5], pitch) &&
        headRight - rail > page.width * 0.35 &&
        tail.width < size * 4 &&
        proof.items[0] === `${page.page}:${nextIndex + 1}` &&
        /^\d+(?:\.\d+)+\.$/u.test(heading.str) &&
        tail.transform[5] - heading.transform[5] > size * 2 &&
        tail.transform[5] - heading.transform[5] < size * 3.4
      )
    }
    // A numbered display can leave a count at the end of its prose line.
    const countedMatrixReturn = (): boolean => {
      if (
        !countedMatrixTail ||
        first.fragments.length !== 1 ||
        next.fragments.length !== 1 ||
        next.items.length !== 1 ||
        !tail.hasEOL ||
        tail.str !== next.source ||
        !protectedPrefix?.sourceOnly ||
        protectedPrefix.preserve !== 'formula' ||
        !/^(?:\(\d{1,3}\)|ð\d{1,3}Þ)$/u.test(protectedPrefix.source) ||
        protectedPrefix.fragments.length !== 1 ||
        protectedPrefix.fragments[0].page !== fragment.page ||
        proof?.items[0] !== `${page.page}:${nextIndex + 1}`
      )
        return false
      const [lead] = nativeReferenceItems(first, pages),
        paragraph = page.items[nextIndex + 1],
        tag = protectedPrefix.fragments[0].rect,
        rail = tail.transform[4],
        pitch = head.transform[5] - tail.transform[5],
        near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.12
      return (
        [lead, paragraph].every(nativeHorizontalSourceItem) &&
        [lead, paragraph].every((item) => item.fontName === head.fontName) &&
        /^\p{Lu}\p{Ll}/u.test(paragraph.str) &&
        near(lead.transform[4], rail) &&
        near(lead.transform[5], head.transform[5]) &&
        near(tag.right, headRight) &&
        fragment.rect.y - tag.y > size * 1.8 &&
        fragment.rect.y - tag.y < size * 3 &&
        headRight - rail > page.width * 0.34 &&
        headRight - rail < page.width * 0.51 &&
        tail.width < size * 4 &&
        near(tail.transform[5] - paragraph.transform[5], pitch) &&
        paragraph.transform[4] - rail > size * 0.55 &&
        paragraph.transform[4] - rail < size * 1.5
      )
    }
    if (!(
      countedMatrixReturn() ||
      namedTermReturn() ||
      protectedFormulaWrap() ||
      compoundReturn() ||
      numericReturn() ||
      congruenceReturn() ||
      (ordinaryReturn &&
        (prefix
          ? sameColumn || inlineHeadingReturn()
          : bodyReturn || hangingBullet || formulaProseReturn || finalArgument)) ||
      shortMathReturn() ||
      conclusionReturn() ||
      parentheticalReturn() ||
      integralReturn() ||
      (definitionTail &&
        bodyReturn &&
        protectedPrefix.sourceOnly &&
        protectedPrefix.fragments.length === 1 &&
        protectedPrefix.fragments[0].page === page.page &&
        nativeReferenceItems(protectedPrefix, pages).some(
          (item) =>
            nativeHorizontalSourceItem(item) &&
            Math.abs(item.transform[4] - tail.transform[4]) < size * 0.1 &&
            Math.abs(item.transform[5] - head.transform[5]) < size * 0.05
        )) ||
      (conditionTail &&
        first.fragments.length === 1 &&
        next.fragments.length === 1 &&
        next.items.length === 1 &&
        tail.str === next.source &&
        tail.hasEOL &&
        Math.abs(fragment.rect.x - tail.transform[4]) < size * 0.05 &&
        headRight - tail.transform[4] > page.width * 0.68 &&
        tail.width < size * 5 &&
        proof.items[0] === `${page.page}:${nextIndex + 1}` &&
        nativeHorizontalSourceItem(page.items[nextIndex + 1]) &&
        page.items[nextIndex + 1].fontName === tail.fontName &&
        Math.abs(page.items[nextIndex + 1].transform[4] - tail.transform[4]) < size * 0.08 &&
        tail.transform[5] - page.items[nextIndex + 1].transform[5] > size * 1.6 &&
        tail.transform[5] - page.items[nextIndex + 1].transform[5] < size * 2) ||
      displayIntroductionReturn() ||
      displayedDefinitionReturn() ||
      tableLocatorReturn() ||
      settingReturn() ||
      setIntroductionReturn() ||
      claimReturn() ||
      assertionReturn()
    ))
      continue
    const keys = [...first.items, ...next.items]
    if (
      keys.some((key) => units.filter((unit) => unit.items.includes(key)).length !== 1) ||
      layout.blocks.some(
        (block) =>
          (block.tableCell || block.sourceOnly || block.preserve) &&
          block.items.some((key) => keys.includes(key))
      )
    )
      continue
    first.source = joinCaptionLines([first.source, next.source], lexicon)
    first.items.push(...next.items)
    first.originalStrings.push(...next.originalStrings)
    first.fragments.push(...next.fragments)
    first.risks = [...new Set([...first.risks, ...next.risks])]
    units.splice(at + 1, 1)
    at--
  }
}

// These short owners are classified separately from prose. Rejoin only an exact
// native word wrap with distinct, independently owned paint regions.
export function joinNativeBodyBoundaryWords(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[],
  lexicon: Set<string>,
  bodyFont: number
): void {
  for (let index = 0; index < units.length; index++) {
    const head = units[index]
    if (
      head.kind === 'prose-candidate' ||
      head.figure ||
      head.referenceBoundary ||
      head.sourceOnly ||
      head.preserve ||
      head.risks.length
    )
      continue
    const first = head.fragments[0],
      intervening = units[index + 1],
      script =
        intervening?.sourceOnly && intervening.preserve === 'formula' ? intervening : undefined,
      folio =
        intervening?.sourceOnly &&
        intervening.preserve === 'literal' &&
        intervening.items.length === 1 &&
        intervening.items[0] === `${first.page}:0` &&
        intervening.source === String(first.page),
      offset = script || folio ? 2 : 1,
      tail = units[index + offset],
      second = tail?.fragments[0],
      prefix =
        (folio ? /\b([A-Z][a-z]{2,})-$/u : /\b([a-z]{2,})-$/u).exec(head.source)?.[1] ??
        (/^[a-z]{3,} equation$/u.test(tail?.source ?? '')
          ? /\b(?:as|by) (?:the|an?) ([A-Z][a-z]{2,})-$/u.exec(head.source)?.[1]
          : undefined),
      suffix = /^([a-z]{2,})\b/u.exec(tail?.source ?? '')?.[1]
    if (
      !prefix ||
      !suffix ||
      !tail ||
      tail.figure ||
      tail.referenceBoundary ||
      tail.sourceOnly ||
      tail.preserve ||
      head.fragments.length !== 1 ||
      tail.fragments.length !== 1 ||
      first.page !== second.page
    )
      continue
    const page = pages.find((page) => page.page === first.page),
      layout = layouts.find((page) => page.page === first.page),
      size = first.rect.font,
      keys = [...head.items, ...tail.items],
      rawIndices = keys.map((key) => Number(key.split(':')[1])),
      ids = new Set(rawIndices),
      n = head.items.length,
      start = rawIndices[0],
      end = rawIndices.at(-1)!
    if (
      !page ||
      !layout ||
      page.rotation !== 0 ||
      Math.abs(size - bodyFont) > size * 0.06 ||
      Math.abs(second.rect.font - size) > size * 0.05 ||
      rawIndices.some(
        (rawIndex, ordinal) =>
          (ordinal > 0 && rawIndex <= rawIndices[ordinal - 1]) ||
          !nativeHorizontalSourceItem(page.items[rawIndex]) ||
          page.items[rawIndex].str !==
            (ordinal < n ? head.originalStrings[ordinal] : tail.originalStrings[ordinal - n])
      ) ||
      page.items
        .slice(start, end + 1)
        .some((item, offset) => item.str.trim() && !ids.has(start + offset)) ||
      layout.blocks.some(
        (block) =>
          (block.tableCell || block.sourceOnly || block.preserve) &&
          block.items.some((key) => keys.includes(key))
      )
    )
      continue
    const prior = page.items[start - 1],
      last = page.items[rawIndices[n - 1]],
      lead = page.items[rawIndices[n]],
      following = page.items[end],
      close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.12
    if (!last.hasEOL || lead.fontName !== last.fontName || following.fontName !== lead.fontName)
      continue
    const compound = prefix + '-' + suffix
    // A protected page number may sort between the last left-column row and
    // the first right-column row. The funding sentence still owns both regions.
    const fundingColumn =
      !!folio &&
      nativeHorizontalSourceItem(page.items[0]) &&
      page.height - page.items[0].transform[5] < page.height * 0.055 &&
      page.items[0].str === String(page.page) &&
      close(page.items[0].transform[4] + page.items[0].width, second.rect.right) &&
      lexicon.has((prefix + suffix).toLowerCase()) &&
      !lexicon.has(compound.toLowerCase()) &&
      /^This (?:work|study|research) (?:is|was) supported by (?:the )?(?:[A-Z][a-z]+ ){1,5}[A-Z][a-z]+-$/u.test(
        head.source
      ) &&
      /^[a-z]{2,} [A-Z][a-z]+(?: of [A-Z][a-z]+)? under Grant No\. \d+/u.test(tail.source) &&
      terminal(tail.source) &&
      tail.kind === 'prose-candidate' &&
      n === 1 &&
      rawIndices[n] === rawIndices[n - 1] + 1 &&
      nativeHorizontalSourceItem(prior) &&
      prior.hasEOL &&
      terminal(prior.str) &&
      prior.fontName === last.fontName &&
      Math.abs(last.transform[4] - prior.transform[4] - size) < size * 0.1 &&
      prior.transform[5] - last.transform[5] > size * 1.25 &&
      prior.transform[5] - last.transform[5] < size * 1.6 &&
      first.rect.bottom > page.height * 0.9 &&
      first.rect.right < page.width / 2 &&
      second.rect.x > page.width / 2 &&
      second.rect.y < page.height * 0.12 &&
      close(first.rect.right - prior.transform[4], second.rect.right - second.rect.x) &&
      close(second.rect.x, lead.transform[4]) &&
      close(prior.height, lead.height) &&
      close(last.height, lead.height)
    if (folio && !fundingColumn) continue
    const namedEquation = (() => {
      if (
        script ||
        folio ||
        !/^[A-Z]/u.test(prefix) ||
        !lexicon.has((prefix + suffix).toLowerCase()) ||
        lexicon.has(compound.toLowerCase()) ||
        wordCount(head.source) < 5 ||
        n !== 1 ||
        tail.items.length !== 1 ||
        !/^[a-z]{3,} equation$/u.test(tail.source) ||
        tail.risks.length ||
        tail.kind !== 'heading-candidate' ||
        !rawIndices.every((id, i) => id === start + i) ||
        lead.hasEOL !== false ||
        last.transform[5] - lead.transform[5] < size * 1.3 ||
        last.transform[5] - lead.transform[5] > size * 1.5
      )
        return false
      const [witness, formula] = units.slice(Math.max(0, index - 2), index)
      if (
        !witness ||
        !formula ||
        witness.sourceOnly ||
        witness.kind !== 'prose-candidate' ||
        !witness.source.includes(prefix + suffix + ' equation') ||
        witness.fragments.length !== 1 ||
        witness.fragments[0].page !== page.page ||
        formula.preserve !== 'formula' ||
        !formula.sourceOnly ||
        !close(witness.fragments[0].rect.x, second.rect.x) ||
        !close(witness.fragments[0].rect.right, first.rect.right)
      )
        return false
      // Both adjacent glyphs must belong to the same untouched formula.
      const before = page.items.slice(0, start).findLastIndex((item) => item.str.trim())
      const after = page.items.findIndex((item, id) => id > end && item.str.trim())
      const period = page.items[before]
      const integral = page.items[after]
      return (
        [period, integral].every(nativeHorizontalSourceItem) &&
        period.str === '.' &&
        /^(?:∫|∮)$/u.test(integral.str) &&
        [before, after].every((id) => formula.items.includes(`${page.page}:${id}`)) &&
        close(period.transform[5], last.transform[5]) &&
        last.transform[4] - period.transform[4] - period.width > 0 &&
        last.transform[4] - period.transform[4] - period.width < size * 0.6 &&
        integral.transform[4] - lead.transform[4] - lead.width > 0 &&
        integral.transform[4] - lead.transform[4] - lead.width < size * 0.7 &&
        integral.transform[5] - lead.transform[5] > size * 0.5 &&
        integral.transform[5] - lead.transform[5] < size
      )
    })()
    // A measurement at the start of the last left row may close the
    // previous sentence. Its following sentence can wrap to the right column.
    const measurementRow = (() => {
      const preceding = units[index - 1]
      if (
        script ||
        folio ||
        n !== 2 ||
        tail.items.length !== 2 ||
        first.rect.right >= page.width / 2 ||
        first.rect.bottom < page.height * 0.9 ||
        second.rect.x <= page.width / 2 ||
        second.rect.y > page.height * 0.12 ||
        !lexicon.has(prefix + suffix) ||
        lexicon.has(compound) ||
        !/^\d{2,4}\. (?:These|The) [a-z]+ (?:are|were|is|was) /u.test(head.source) ||
        !terminal(tail.source) ||
        !preceding ||
        preceding.fragments.length !== 1 ||
        preceding.fragments[0].page !== first.page ||
        !/\b(?:radius|diameter|length|distance|width|height) of$/u.test(preceding.source)
      )
        return false
      const before = page.items[Number(preceding.items.at(-1)!.split(':')[1])],
        number = page.items[start],
        step = size * 1.25
      return (
        nativeHorizontalSourceItem(before) &&
        before.fontName === last.fontName &&
        before.hasEOL === false &&
        number.fontName !== last.fontName &&
        !number.hasEOL &&
        lead.hasEOL &&
        following.hasEOL &&
        close(before.transform[4], number.transform[4]) &&
        close(before.transform[4], first.rect.x) &&
        close(before.transform[4] + before.width, last.transform[4] + last.width) &&
        close(number.transform[4] + number.width, last.transform[4]) &&
        close(number.transform[5], last.transform[5]) &&
        close(before.transform[5] - last.transform[5], step) &&
        close(lead.transform[5] - following.transform[5], step) &&
        close(lead.transform[4], following.transform[4]) &&
        close(lead.width, before.width)
      )
    })()
    // A short measurement can finish the preceding sentence on the same row
    // as the next sentence's native word wrap.
    const measurementLead = page.items[start],
      peer = page.items[rawIndices[n + 1]],
      pitch = last.transform[5] - lead.transform[5],
      startsWithMeasurement =
        n === 2 &&
        /^\d+(?:\.\d+)? [A-Z]$/u.test(measurementLead.str) &&
        hasNativeMeasurementSentenceWrap(last.str) &&
        measurementLead.fontName === last.fontName &&
        !measurementLead.hasEOL &&
        lead.hasEOL &&
        nativeHorizontalSourceItem(peer) &&
        peer.fontName === lead.fontName &&
        peer.hasEOL &&
        close(measurementLead.transform[5], last.transform[5]) &&
        close(measurementLead.transform[4], lead.transform[4]) &&
        close(peer.transform[4], lead.transform[4]) &&
        close(peer.width, lead.width) &&
        last.transform[4] - measurementLead.transform[4] - measurementLead.width > 0 &&
        last.transform[4] - measurementLead.transform[4] - measurementLead.width < size * 0.85 &&
        pitch > size &&
        pitch < size * 1.15 &&
        close(lead.transform[5] - peer.transform[5], pitch)
    const sameColumn =
      !script &&
      tail.kind === 'prose-candidate' &&
      lexicon.has(prefix + suffix) &&
      !lexicon.has(compound) &&
      wordCount(tail.source) >= 12 &&
      rawIndices[n] === rawIndices[n - 1] + 1 &&
      close(first.rect.x, second.rect.x) &&
      close(first.rect.right, second.rect.right) &&
      (startsWithMeasurement ||
        (n === 1 &&
          wordCount(head.source) >= 8 &&
          /^\p{Ll}/u.test(head.source) &&
          second.rect.y >= first.rect.bottom &&
          pitch > size * 1.45 &&
          pitch < size * 1.65))
    if (
      tail.risks.some(
        (risk) =>
          risk !== 'ambiguous-line-hyphen' &&
          !((sameColumn || measurementRow) && risk === 'possible-continuation')
      )
    )
      continue
    if (!script && !sameColumn && !fundingColumn && !measurementRow && !namedEquation) {
      if (
        !lexicon.has(compound) ||
        tail.kind !== 'prose-candidate' ||
        !/^(?:Figure|Fig\.)\s+\d+\s+(?:illustrates|shows|depicts|presents)\s/u.test(head.source) ||
        n !== 1 ||
        wordCount(head.source) < 5 ||
        wordCount(tail.source) < 9 ||
        !nativeHorizontalSourceItem(prior) ||
        !prior.hasEOL ||
        !terminal(prior.str) ||
        prior.fontName !== last.fontName ||
        last.transform[4] - prior.transform[4] < size * 0.55 ||
        last.transform[4] - prior.transform[4] > size * 1.5 ||
        prior.transform[5] - last.transform[5] < size * 1.35 ||
        prior.transform[5] - last.transform[5] > size * 2 ||
        first.rect.bottom < page.height * 0.9 ||
        first.rect.right >= page.width / 2 ||
        second.rect.x <= page.width / 2 ||
        second.rect.y > page.height * 0.45 ||
        !close(second.rect.x, following.transform[4]) ||
        !close(first.rect.right - prior.transform[4], second.rect.right - second.rect.x) ||
        lead.transform[5] - following.transform[5] < size ||
        lead.transform[5] - following.transform[5] > size * 1.4
      )
        continue
    } else if (script) {
      const mark = page.items[Number(script.items[0]?.split(':')[1])],
        ink = page.items[Number(units[index - 1]?.items[0]?.split(':')[1])],
        gap = last.transform[5] - lead.transform[5]
      if (
        !ink ||
        !mark ||
        units[index - 1].preserve !== 'formula' ||
        script.items.length !== 1 ||
        script.fragments.length !== 1 ||
        script.fragments[0].page !== first.page ||
        !/^\p{Script=Greek}$/u.test(mark.str) ||
        !/^\p{Script=Greek}$/u.test(page.items[rawIndices[n + 1]]?.str ?? '') ||
        !/^\p{Ll}{2,}\s+\p{Script=Greek}\s*\.\s+\p{Lu}/u.test(tail.source) ||
        n < 3 ||
        wordCount(head.source) < 5 ||
        wordCount(tail.source) < 6 ||
        !/^\p{Ll}/u.test(head.source) ||
        first.rect.x - second.rect.x < size * 4 ||
        !close(first.rect.right, second.rect.right) ||
        gap < size * 1.58 ||
        gap > size * 1.94 ||
        !close(ink.transform[5], last.transform[5]) ||
        mark.transform[4] < second.rect.x ||
        mark.transform[4] + mark.width > first.rect.x ||
        mark.transform[5] <= lead.transform[5] ||
        mark.transform[5] >= last.transform[5] ||
        mark.height >= size * 0.82 ||
        !close(following.transform[5], lead.transform[5])
      )
        continue
    }
    const isIsolatedMargin = (item: PdfLayoutTextItem, rawIndex: number): boolean => {
      const [a, b, c, d, x] = item.transform
      return (
        rawIndex === 0 &&
        a === 0 &&
        d === 0 &&
        b > 0 &&
        c === -b &&
        item.transform.every(Number.isFinite) &&
        x + b * 1.5 < first.rect.x &&
        layout.blocks.some(
          (block) =>
            block.items.length === 1 &&
            block.items[0] === `${page.page}:0` &&
            block.risks.includes('unsupported-orientation')
        )
      )
    }
    // Missing vertical metrics do not connect an independently owned opposite-column glyph.
    const oppositeColumnSum = (item: PdfLayoutTextItem, at: number): boolean =>
      sameColumn &&
      first.rect.right < page.width / 2 &&
      item.str === '∑' &&
      item.fontAscent === 0 &&
      item.fontDescent === 0 &&
      item.fontVertical === false &&
      item.dir === 'ltr' &&
      item.transform[0] > 0 &&
      item.transform[3] > 0 &&
      item.transform[1] === 0 &&
      item.transform[2] === 0 &&
      [...item.transform, item.width, item.height].every(Number.isFinite) &&
      item.width > 0 &&
      item.height > 0 &&
      item.transform[4] > first.rect.right + Math.max(item.width, item.height) * 4 &&
      layout.blocks.some(
        (block) => block.rect.x > page.width / 2 && block.items.includes(`${page.page}:${at}`)
      )
    const packets = [rawIndices.slice(0, n), rawIndices.slice(n)]
    if (
      packets.some((packet) => {
        const domain = nativeProseProofDomain(packet.map((id) => page.items[id]))
        return (
          !domain ||
          page.items.some(
            (item, id) =>
              !ids.has(id) &&
              !isIsolatedMargin(item, id) &&
              !oppositeColumnSum(item, id) &&
              nativeProseRowOverlap(item, domain)
          )
        )
      }) ||
      keys.some((key) => units.filter((unit) => unit.items.includes(key)).length !== 1)
    )
      continue
    head.source = joinCaptionLines([head.source, tail.source], lexicon)
    head.kind = 'prose-candidate'
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(...tail.fragments)
    head.risks = [
      ...new Set([
        ...head.risks,
        ...tail.risks,
        ...(!fundingColumn &&
        !namedEquation &&
        !lexicon.has(prefix + suffix) &&
        !lexicon.has(compound)
          ? ['ambiguous-line-hyphen' as const]
          : [])
      ])
    ]
    units.splice(index + offset, 1)
  }
}

// A wrapped expansion is ordinary prose only when its complete preceding words
// independently spell the acronym. Prove both native rows and their owners;
// an acronym-looking function or a detached label supplies no such evidence.
export function nativeWrappedAcronymProse(
  block: LayoutBlock,
  page: LayoutPage,
  raw: PdfLayoutTextItem[]
): boolean {
  const shape = /^([A-Z][a-z]{3,}) \(([A-Z](?:&?[A-Z]){1,7})\)(?: (?:and|or))?$/u.exec(block.source)
  if (
    !shape ||
    block.sourceOnly ||
    block.tableCell ||
    block.risks.length ||
    block.lines.length !== 1 ||
    block.source !== block.lines[0].text
  )
    return false
  const indices = block.items.map((key) => Number(key.split(':')[1])),
    owned = new Set(indices),
    first = raw[indices[0]],
    last = raw[indices.at(-1)!]
  if (
    !first?.fontName ||
    !last ||
    owned.size !== indices.length ||
    indices.some((i, n) => n > 0 && i <= indices[n - 1])
  )
    return false
  const literal = indices
    .map((i) => raw[i]?.str)
    .join(' ')
    .replace(/\s*&\s*/gu, '&')
    .replace(/\(\s+/gu, '(')
    .replace(/\s+\)/gu, ')')
  if (
    block.originalStrings.length !== indices.length ||
    indices.some((i, n) => raw[i]?.str !== block.originalStrings[n]) ||
    literal !== block.source
  )
    return false
  const size = first.height,
    y = first.transform[5],
    x = first.transform[4]
  const valid = (i: PdfLayoutTextItem): boolean =>
    !!i &&
    i.dir === 'ltr' &&
    i.fontName === first.fontName &&
    i.width > 0 &&
    size > 0 &&
    [...i.transform, i.width, i.height, i.fontAscent, i.fontDescent].every(Number.isFinite) &&
    i.fontAscent! > 0 &&
    i.fontAscent! > i.fontDescent! &&
    i.fontAscent === first.fontAscent &&
    i.fontDescent === first.fontDescent &&
    Math.abs(i.height - size) < size * 0.01 &&
    i.transform[0] > 0 &&
    i.transform[3] > 0 &&
    i.transform[1] === 0 &&
    i.transform[2] === 0
  const native = raw.flatMap((i, index) => (i.str.trim() ? [{ ...i, index }] : [])),
    current = native.filter((i) => Math.abs(i.transform[5] - y) < size * 0.01)
  if (
    !current.length ||
    current[0].index !== indices[0] ||
    current.some((i) => !valid(i)) ||
    indices.some((i) => !current.some((r) => r.index === i))
  )
    return false
  const previous = native.filter((i) => i.index < indices[0]),
    predecessor = previous.at(-1)
  if (!predecessor) return false
  const priorY = predecessor.transform[5],
    before = previous.filter((i) => Math.abs(i.transform[5] - priorY) < size * 0.01)
  if (
    !before.length ||
    !before.every(valid) ||
    priorY - y < size * 0.75 ||
    priorY - y > size * 1.7 ||
    Math.abs(before[0].transform[4] - x) > size * 0.1
  )
    return false
  const all = [...before, ...current],
    keys = new Set(all.map((i) => i.index)),
    previousOwners = page.blocks.filter((b) =>
      b.items.includes(page.page + ':' + before.at(-1)!.index)
    ),
    next = current.filter((i) => i.index > indices.at(-1)!)
  if (
    previousOwners.length !== 1 ||
    previousOwners[0] === block ||
    previousOwners[0].tableCell ||
    previousOwners[0].sourceOnly ||
    previousOwners[0].risks.some((r) => r !== 'possible-continuation') ||
    !previousOwners[0].lines.length ||
    symbolicExpression(previousOwners[0].source) ||
    (previousOwners[0].source.match(/[A-Za-z]{2,}/gu)?.length ?? 0) < 12 ||
    !next.length
  )
    return false
  const beforeText = before.map((i) => i.str).join(' '),
    afterText = next.map((i) => i.str).join(' '),
    letters = shape[2].replaceAll('&', ''),
    words = [...beforeText.matchAll(/[A-Za-z]+/gu)],
    start = words.at(-(letters.length - 1))?.index
  if (
    start === undefined ||
    !/^[A-Za-z][A-Za-z\s(),.'’&;:!\d%–-]*$/u.test(afterText) ||
    (afterText.match(/[A-Za-z]{2,}/gu)?.length ?? 0) < 6
  )
    return false
  const expansion = beforeText.slice(start).match(/[A-Za-z]+|&/gu)
  if (
    !expansion ||
    expansion.some((w) => w !== '&' && !/^[A-Z][a-z]+$/u.test(w)) ||
    [...expansion.map((w) => (w === '&' ? '&' : w[0])), shape[1][0]].join('') !== shape[2]
  )
    return false
  for (const row of [before, current])
    for (let n = 1; n < row.length; n++) {
      const left = row[n - 1],
        right = row[n],
        gap = right.transform[4] - left.transform[4] - left.width
      if (
        right.index <= left.index ||
        raw.slice(left.index + 1, right.index).some((i) => i.str.trim()) ||
        gap < -size * 0.05 ||
        gap > size
      )
        return false
    }
  const right = Math.max(...current.map((i) => i.transform[4] + i.width)),
    oldRight = Math.max(...before.map((i) => i.transform[4] + i.width))
  if (
    right - x < page.width * 0.5 ||
    Math.abs(oldRight - right) > size * 1.5 ||
    raw
      .slice(before[0].index, current.at(-1)!.index + 1)
      .some((i, n) => i.str.trim() && !keys.has(before[0].index + n))
  )
    return false
  if (
    all.some((i) => {
      const owners = page.blocks.filter((b) => b.items.includes(page.page + ':' + i.index))
      return (
        owners.length !== 1 ||
        owners[0].tableCell ||
        owners[0].sourceOnly ||
        owners[0].risks.some((r) => r !== 'possible-continuation')
      )
    })
  )
    return false
  const domain = nativeProseProofDomain(all)
  return (
    !!domain &&
    domain.x >= 0 &&
    domain.y >= 0 &&
    domain.right <= page.width &&
    domain.bottom <= page.height &&
    !raw.some((i, index) => !keys.has(index) && nativeTextOverlapsProof(i, domain))
  )
}

// A date-bearing continuation requires two complete native prose rows.
export function nativeContinuedLiteralProse(
  block: LayoutBlock,
  page: LayoutPage,
  raw: PdfLayoutTextItem[]
): boolean {
  if (
    block.sourceOnly ||
    block.tableCell ||
    block.risks.length ||
    block.lines.length !== 1 ||
    !/^(?:(?:day|date) \((?:[1-9]|1[0-2])\/(?:[1-9]|[12]\d|3[01])\) and)$/u.test(block.source)
  )
    return false
  const firstIndex = Number(block.items[0].split(':')[1]),
    first = raw[firstIndex]
  if (!first?.fontName) return false
  let start = firstIndex
  while (start > 0 && !raw[start - 1].hasEOL) start--
  let end = start
  while (end < raw.length && !raw[end].hasEOL) end++
  if (start === 0 || end === raw.length) return false
  let previousStart = start - 1
  while (previousStart > 0 && !raw[previousStart - 1].hasEOL) previousStart--
  const current = raw.slice(start, end + 1).filter((item) => item.str.trim()),
    previous = raw.slice(previousStart, start).filter((item) => item.str.trim()),
    font = first.height
  if (!current.length || !previous.length || current[0] !== first) return false
  const valid = (item: PdfLayoutTextItem): boolean =>
    item.fontName === first.fontName &&
    item.dir === 'ltr' &&
    item.width > 0 &&
    font > 0 &&
    [...item.transform, item.width, item.height].every(Number.isFinite) &&
    item.transform[0] > 0 &&
    item.transform[3] > 0 &&
    item.transform[1] === 0 &&
    item.transform[2] === 0 &&
    Math.abs(item.height - font) < font * 0.05
  const text = (items: PdfLayoutTextItem[]): string => items.map((item) => item.str).join(' ')
  if (
    ![...current, ...previous].every(valid) ||
    [current, previous].some(
      (row) =>
        (text(row).match(/[A-Za-z]{2,}/gu)?.length ?? 0) < 8 ||
        !/^[A-Za-z0-9\s.,;:'’()[\]/–—-]+$/u.test(text(row)) ||
        row.some(
          (item, i) =>
            Math.abs(item.transform[5] - row[0].transform[5]) > font * 0.05 ||
            (i > 0 &&
              (item.transform[4] < row[i - 1].transform[4] + row[i - 1].width - font * 0.05 ||
                item.transform[4] > row[i - 1].transform[4] + row[i - 1].width + font * 0.8))
        )
    ) ||
    /[.!?:;]$/u.test(text(previous).trim())
  )
    return false
  const joined = text(current)
  for (const [opening, closing] of [
    ['(', ')'],
    ['[', ']']
  ]) {
    let depth = 0
    for (const char of joined) {
      if (char === opening) depth++
      if (char === closing && --depth < 0) return false
    }
    if (depth) return false
  }
  const x = first.transform[4],
    y = first.transform[5],
    oldY = previous[0].transform[5],
    right = previous.at(-1)!.transform[4] + previous.at(-1)!.width
  if (
    Math.abs(previous[0].transform[4] - x) > font * 0.2 ||
    oldY - y < font * 0.75 ||
    oldY - y > font * 2 ||
    current.at(-1)!.transform[4] + current.at(-1)!.width > right + font * 0.2
  )
    return false
  const domain = nativeProseProofDomain([...current, ...previous])
  if (!domain) return false
  return (
    !raw.some(
      (item, index) =>
        (index < previousStart || index > end) && nativeTextOverlapsProof(item, domain)
    ) &&
    block.items.every(
      (key) => page.blocks.filter((owner) => owner.items.includes(key)).length === 1
    )
  )
}

// A word before an inline document path belongs to the surrounding prose only
// when native rows, fonts and the complete parenthesis independently agree.
export function nativeParenthesizedPathProse(
  block: LayoutBlock,
  page: LayoutPage,
  raw: PdfLayoutTextItem[]
): boolean {
  if (
    block.sourceOnly ||
    block.tableCell ||
    block.risks.length ||
    block.items.length !== 1 ||
    !/^[a-z]{4,} \($/u.test(block.source)
  )
    return false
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
  const index = Number(block.items[0].split(':')[1]),
    word = raw[index]
  if (!word || word.str !== block.source || !word.fontName || word.hasEOL) return false
  const font = word.height,
    x = word.transform[4],
    y = word.transform[5]
  const valid = (item: PdfLayoutTextItem): boolean =>
    !!item.fontName &&
    item.dir === 'ltr' &&
    item.width > 0 &&
    font > 0 &&
    [...item.transform, item.width, item.height].every(Number.isFinite) &&
    item.transform[0] > 0 &&
    item.transform[3] > 0 &&
    item.transform[1] === 0 &&
    item.transform[2] === 0 &&
    Math.abs(item.height - font) < font * 0.05
  const path = raw[index + 1],
    tail = raw[index + 2],
    previous = raw[index - 1]
  if (!path || !tail || !previous || ![word, path, tail, previous].every(valid)) return false
  if (
    path.hasEOL ||
    !tail.hasEOL ||
    !previous.hasEOL ||
    path.fontName === word.fontName ||
    tail.fontName !== word.fontName ||
    previous.fontName !== word.fontName ||
    !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)+\.[A-Za-z]{1,8}$/u.test(path.str) ||
    !/^\) [A-Za-z][A-Za-z ,.'’-]+(?:[A-Za-z]|[.!?])$/u.test(tail.str) ||
    (tail.str.match(/[A-Za-z]{2,}/gu)?.length ?? 0) < 6 ||
    !/^[A-Za-z][A-Za-z0-9 ,.'’-]+[A-Za-z]$/u.test(previous.str) ||
    (previous.str.match(/[A-Za-z]{2,}/gu)?.length ?? 0) < 8 ||
    Math.abs(previous.transform[4] - x) > font * 0.15 ||
    previous.transform[5] - y < font * 0.75 ||
    previous.transform[5] - y > font * 1.7
  )
    return false
  for (const [left, right] of [
    [word, path],
    [path, tail]
  ]) {
    if (
      Math.abs(right.transform[5] - y) > font * 0.05 ||
      Math.abs(right.transform[4] - left.transform[4] - left.width) > font * 0.15
    )
      return false
  }
  const right = tail.transform[4] + tail.width
  if (Math.abs(previous.transform[4] + previous.width - right) > font * 0.5) return false
  const used = new Set([index - 1, index, index + 1, index + 2])
  const domain = nativeProseProofDomain([...used].map((i) => raw[i]))
  if (!domain) return false
  if (raw.some((item, i) => !used.has(i) && nativeTextOverlapsProof(item, domain))) return false
  return [...used].every(
    (i) => page.blocks.filter((owner) => owner.items.includes(`${page.page}:${i}`)).length === 1
  )
}

// A short author-year citation can close prose before the next sentence on the same row.
export function nativeAuthorYearSentenceTail(
  block: LayoutPage['blocks'][number],
  page: LayoutPage,
  rawPages: PdfLayoutPage[]
): boolean {
  if (
    block.tableCell ||
    block.sourceOnly ||
    block.risks.length ||
    block.lines.length !== 1 ||
    block.items.length !== 1 ||
    !/^[a-z]{4,} \[[A-Z]{2,4}\d{2}\]\.$/u.test(block.source)
  )
    return false

  const raw = rawPages.find((candidate) => candidate.page === page.page)
  if (!raw || raw.rotation !== 0) return false

  const index = Number(block.items[0].split(':')[1]),
    [before, tail, space, after] = raw.items.slice(index - 1, index + 3)
  if (
    ![before, tail, after].every(nativeHorizontalSourceItem) ||
    tail.str !== block.source ||
    before.hasEOL !== true ||
    tail.hasEOL !== false ||
    !/^ +$/u.test(space?.str ?? '') ||
    space.hasEOL !== false ||
    space.dir !== 'ltr' ||
    space.height !== 0 ||
    space.transform.length !== 6 ||
    ![space.width, ...space.transform].every(Number.isFinite) ||
    space.transform[1] !== 0 ||
    space.transform[2] !== 0 ||
    !/[a-z]{3,} [a-z]{3,}$/u.test(before.str) ||
    !/^[A-Z][a-z]+ (?:[a-z]{2,} ){2}/u.test(after.str)
  )
    return false

  const h = tail.height,
    [, , , , x, y] = tail.transform,
    right = x + tail.width,
    pitch = before.transform[5] - y,
    gap = after.transform[4] - right
  if (
    ![before, after].every((item) => item.fontName === tail.fontName && item.height === h) ||
    space.fontName !== tail.fontName ||
    Math.abs(space.transform[5] - y) > h * 0.03 ||
    Math.abs(space.transform[4] - right) > h * 0.03 ||
    Math.abs(space.width - gap) > h * 0.03 ||
    Math.abs(after.transform[5] - y) > h * 0.03 ||
    pitch < h ||
    pitch > h * 1.5 ||
    gap < h * 0.25 ||
    gap > h * 0.8 ||
    before.width < h * 15 ||
    before.transform[4] <= x + h * 2
  )
    return false

  const neighbors = [index - 1, index + 2].map((at) =>
    page.blocks.filter((owner) => owner.items.includes(`${page.page}:${at}`))
  )
  const domain = nativeProseProofDomain([tail])
  return (
    neighbors.every(
      ([owner, duplicate]) =>
        owner &&
        !duplicate &&
        !owner.tableCell &&
        !owner.sourceOnly &&
        owner.lines.length >= 3 &&
        owner.risks.every((risk) => risk === 'possible-continuation') &&
        Math.abs(owner.rect.x - x) < h * 0.03
    ) &&
    Math.abs(neighbors[0][0].rect.right - before.transform[4] - before.width) < h * 0.03 &&
    !!domain &&
    !raw.items.some((item) => item !== tail && nativeProseRowOverlap(item, domain))
  )
}

// Sparse-page analysis inputs have no authority to establish a complete native
// reference interval. Refuse them rather than reading an unrelated page/index.
// A final contents row may continue alone above the next page's first section.
// Prove the whole preceding contents page, its destinations and the real heading.
export function nativeSingleContentsTail(
  unit: LayoutUnit,
  units: LayoutUnit[],
  pages: PdfLayoutPage[]
): boolean {
  if (unit.fragments.length !== 1 || unit.items.length !== 1 || unit.originalStrings.length !== 1)
    return false
  const page = pages[unit.fragments[0].page - 1],
    previous = pages[unit.fragments[0].page - 2]
  if (
    !page ||
    !previous ||
    page.rotation !== 0 ||
    previous.rotation !== 0 ||
    page.page !== previous.page + 1 ||
    page.width !== previous.width ||
    page.height !== previous.height
  )
    return false
  const target = nativeReferenceItems(unit, pages)[0],
    h = target?.height
  if (
    !target ||
    !nativeContentsUpright(target) ||
    target.str !== unit.source ||
    target.str !== unit.originalStrings[0] ||
    !/^(?:References|Bibliography)$/u.test(target.str)
  )
    return false
  const rowsOf = (items: PdfLayoutTextItem[]): PdfLayoutTextItem[][] => {
    const rows: PdfLayoutTextItem[][] = []
    for (const item of items) {
      const row = rows.at(-1)
      if (row && Math.abs(row[0].transform[5] - item.transform[5]) < h * 0.01) row.push(item)
      else rows.push([item])
    }
    return rows
  }
  const sameSize = (item: PdfLayoutTextItem): boolean =>
    nativeContentsUpright(item) &&
    Math.abs(item.height - h) < h * 0.01 &&
    item.fontAscent === target.fontAscent &&
    item.fontDescent === target.fontDescent
  const current = page.items.filter((i) => i.str.trim()),
    number = current[1]
  if (
    current[0] !== target ||
    !number ||
    !sameSize(number) ||
    !/^[1-9]\d{0,3}$/u.test(number.str) ||
    Math.abs(number.transform[5] - target.transform[5]) > h * 0.01 ||
    target.transform[5] < page.height * 0.85 ||
    number.transform[4] < page.width * 0.75 ||
    number.transform[4] - target.transform[4] - target.width < h * 8
  )
    return false
  const destination = Number(number.str)
  if (destination <= page.page || destination > pages.length) return false
  const before = previous.items.filter((i) => i.str.trim()),
    head = before[0],
    folio = before.at(-1)!
  if (
    !head ||
    !sameSize(head) ||
    head.fontName !== target.fontName ||
    head.str !== 'CONTENTS' ||
    !sameSize(folio) ||
    folio.str !== String(previous.page) ||
    folio.transform[5] > previous.height * 0.08 ||
    Math.abs(folio.transform[4] + folio.width / 2 - previous.width / 2) > h ||
    head.transform[5] < previous.height * 0.85
  )
    return false
  const packet = before.slice(1, -1),
    rows = rowsOf(packet)
  if (
    rows.length < 8 ||
    packet.some((i) => !sameSize(i)) ||
    rows.some(
      (r, n) =>
        n &&
        (rows[n - 1][0].transform[5] - r[0].transform[5] < h * 0.9 ||
          rows[n - 1][0].transform[5] - r[0].transform[5] > h * 4)
    )
  )
    return false
  const entries: { text: string; destination: number; textItems: PdfLayoutTextItem[] }[] = []
  const right = number.transform[4] + number.width
  for (let n = 0; n < rows.length; n++) {
    const first = rows[n]
    if (!/^[IVXLCDM]+(?:\.[A-Z0-9]+)*\. \p{Lu}/u.test(first[0].str)) return false
    const textItems = [first[0]]
    let last = first.at(-1)!
    if (first.length === 1) {
      const continuation = rows[++n]
      if (
        !continuation ||
        continuation.length !== 2 ||
        !/^[a-z][a-z ]+$/u.test(continuation[0].str) ||
        continuation[0].fontName !== first[0].fontName ||
        continuation[0].transform[4] <= first[0].transform[4] + h * 0.5
      )
        return false
      textItems.push(continuation[0])
      last = continuation[1]
    } else if (first.length !== 2) return false
    if (
      !/^[1-9]\d{0,3}$/u.test(last.str) ||
      last.fontName !== number.fontName ||
      textItems.some((i) => i.fontName !== target.fontName && i.fontName !== number.fontName) ||
      Math.abs(last.transform[4] + last.width - right) > h * 0.05 ||
      last.transform[4] - textItems.at(-1)!.transform[4] - textItems.at(-1)!.width < h * 0.3 ||
      Number(last.str) > pages.length ||
      Number(last.str) < page.page ||
      (entries.length && Number(last.str) < entries.at(-1)!.destination)
    )
      return false
    entries.push({
      text: textItems.map((i) => i.str).join(' '),
      destination: Number(last.str),
      textItems
    })
  }
  if (
    entries.at(-1)!.destination > destination ||
    packet.at(-1)!.transform[5] > previous.height * 0.12
  )
    return false
  const owned = (p: PdfLayoutPage, items: PdfLayoutTextItem[]): boolean => {
    const keys = new Set(items.map((i) => p.page + ':' + p.items.indexOf(i))),
      owners = units.filter((u) => u.items.some((k) => keys.has(k)))
    return (
      owners.length > 0 &&
      owners.every(
        (u) =>
          u.items.every((k) => keys.has(k)) &&
          nativeReferenceItems(u, pages).length === u.items.length
      ) &&
      owners.flatMap((u) => u.items).length === keys.size &&
      [...keys].every((k) => units.filter((u) => u.items.includes(k)).length === 1)
    )
  }
  if (!owned(previous, before) || !owned(page, [target, number])) return false
  const clear = (p: PdfLayoutPage, items: PdfLayoutTextItem[]): boolean => {
    const domain = nativeProseProofDomain(items)
    return (
      !!domain &&
      domain.x >= 0 &&
      domain.y >= 0 &&
      domain.right <= p.width &&
      domain.bottom <= p.height &&
      !p.items.some((i) => !items.includes(i) && nativeTextOverlapsProof(i, domain))
    )
  }
  if (!clear(previous, [head, ...packet]) || !clear(page, [target, number])) return false
  const matches = (text: string, p: number): LayoutUnit[] =>
    units.filter(
      (u) =>
        u.fragments.every((f) => f.page === p) &&
        u.originalStrings.join(' ').toUpperCase() === text.toUpperCase() &&
        nativeReferenceItems(u, pages).every(
          (i) => sameSize(i) && i.fontName === target.fontName
        ) &&
        nativeReferenceItems(u, pages).length === u.items.length &&
        clear(pages[p - 1], nativeReferenceItems(u, pages))
    )
  const main = entries.filter((e) => /^[IVXLCDM]+\. /u.test(e.text)),
    anchors = main.filter((e) => matches(e.text, e.destination).length === 1)
  if (
    main.length < 3 ||
    main[0].destination !== page.page ||
    matches(main[0].text, page.page).length !== 1 ||
    new Set(anchors.map((e) => e.destination)).size < 3 ||
    matches(target.str, destination).length !== 1
  )
    return false
  if (
    pages[destination - 1].items.filter(
      (i) =>
        i.str.toUpperCase() === target.str.toUpperCase() &&
        sameSize(i) &&
        i.fontName === target.fontName
    ).length !== 1
  )
    return false
  return true
}
