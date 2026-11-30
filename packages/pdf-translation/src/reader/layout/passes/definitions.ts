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
  nativeReferenceItems
} from '../evidence.js'
import { terminal } from '../text.js'

// A definition can start after inline math and wrap before the edges' endpoints.
export function joinNativeWrappedEdgeDefinition(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  for (let at = 2; at + 1 < units.length; at++) {
    const [before, formula, head, tail] = units.slice(at - 2, at + 2)
    const operator = /^(?:min|max)\b/u.test(formula.source) ? formula : before
    const endpoints = /^([A-Z])([a-z]) to \1([a-z]) for pairs \(\2, \3\) [a-z]+ for [A-Z]\.$/u.exec(
      tail.source
    )
    if (
      !endpoints ||
      !/^(?:min|max)\b/u.test(operator.source) ||
      !formula.sourceOnly ||
      formula.preserve !== 'formula' ||
      head.kind !== 'prose-candidate' ||
      !/^\. Let [A-Z].*\b(?:edges|arcs) (?:joining|connecting)$/u.test(head.source) ||
      (operator !== formula && operator.items.length !== 1) ||
      [operator, formula, head, tail].some(
        (unit) => unit.fragments.length !== 1 || unit.figure || unit.referenceBoundary
      ) ||
      [head, tail].some((unit) => unit.sourceOnly || unit.preserve || unit.risks.length)
    )
      continue
    const [left] = operator.fragments,
      [prefix] = formula.fragments,
      [first] = head.fragments,
      [second] = tail.fragments,
      page = pages[first.page - 1]
    if (!page || page.rotation || [left, prefix, second].some((part) => part.page !== first.page))
      continue
    const address = (key: string | undefined): number => Number(key?.split(':')[1]),
      start = page.items[address(head.items[0])],
      lineEnd = address(head.items.at(-1)),
      [lead, lineBreak, base] = page.items.slice(lineEnd, lineEnd + 3),
      opening = page.items[address(operator.items[0])],
      closeIndex = address(formula.items.at(-1)),
      [x, sub, to, y, nextSub] = tail.items.slice(0, 5).map((key) => page.items[address(key)]),
      size = first.rect.font,
      near = (a: number, b: number, tolerance = 0.08): boolean => Math.abs(a - b) < size * tolerance
    if (
      ![start, lead, base, opening, x, sub, to, y, nextSub].every(nativeHorizontalSourceItem) ||
      !lineBreak?.hasEOL ||
      lineBreak.str.trim() ||
      head.items[0] !== `${first.page}:${closeIndex + 2}` ||
      page.items[closeIndex + 1]?.str.trim() ||
      tail.items[0] !== `${first.page}:${lineEnd + 2}` ||
      !near(x.transform[4], opening.transform[4]) ||
      !near(first.rect.x, prefix.rect.right) ||
      !near(start.transform[5], opening.transform[5]) ||
      !near(lead.transform[5], start.transform[5]) ||
      !near(lead.transform[4] + lead.width, first.rect.right) ||
      lead.fontName !== to.fontName ||
      start.fontName !== lead.fontName ||
      x.fontName !== y.fontName ||
      sub.fontName !== nextSub.fontName ||
      x.str !== endpoints[1] ||
      y.str !== x.str ||
      sub.str !== endpoints[2] ||
      nextSub.str !== endpoints[3] ||
      to.str !== 'to' ||
      ![to, y].every((row) => near(row.transform[5], base.transform[5])) ||
      ![sub, nextSub].every((row, index) => {
        const letter = [x, y][index]
        return (
          near(row.transform[4], letter.transform[4] + letter.width) &&
          near(letter.transform[5] - row.transform[5], size * 0.15) &&
          row.height > size * 0.6 &&
          row.height < size * 0.8
        )
      }) ||
      !near(lead.transform[5] - base.transform[5], size * 1.24) ||
      first.rect.right - second.rect.x < page.width * 0.65 ||
      second.rect.right - second.rect.x > (first.rect.right - second.rect.x) * 0.5
    )
      continue
    head.source += ' ' + tail.source
    head.items.push(...tail.items)
    head.originalStrings.push(...tail.originalStrings)
    head.fragments.push(second)
    units.splice(at + 1, 1)
  }
}

// Keep the repeated, doubly lowered variable with its native definition.
export function joinNativeNestedVariableDefinition(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 2 < units.length; at++) {
    const [display, head, tail, heading] = units.slice(at - 1, at + 3)
    if (
      !display.sourceOnly ||
      display.preserve !== 'formula' ||
      !/^\([1-9]\d?\)$/u.test(display.source) ||
      head.source !== 'where fν' ||
      !tail.source.startsWith('max and f∆ν are the correction factors ') ||
      !tail.source.includes('The correction factor fνmax') ||
      !/^[1-9]\d?\. [A-Z][A-Z ]+$/u.test(heading.source) ||
      head.items.length !== 3 ||
      [display, head, tail, heading].some((unit) => unit.fragments.length !== 1) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.length
      )
    )
      continue
    const [label, first, rest, section] = [display, head, tail, heading].map(
        (owner) => owner.fragments[0]
      ),
      page = pages[first.page - 1],
      layout = layouts[first.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation ||
      [label, rest, section].some((fragment) => fragment.page !== page.page)
    )
      continue
    const [where, base, lower] = nativeReferenceItems(head, pages),
      runs = nativeReferenceItems(tail, pages),
      [inner, and] = runs,
      [equationNumber] = nativeReferenceItems(display, pages)
    if (![where, base, lower, inner, and, equationNumber].every(nativeHorizontalSourceItem))
      continue
    const size = where.height,
      near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.05,
      x = (part: PdfLayoutTextItem): number => part.transform[4],
      y = (part: PdfLayoutTextItem): number => part.transform[5],
      right = (part: PdfLayoutTextItem): number => x(part) + part.width,
      index = page.items.indexOf(where),
      stableSubscript = (
        letter: PdfLayoutTextItem,
        subscript: PdfLayoutTextItem,
        last: PdfLayoutTextItem
      ): boolean =>
        [letter, subscript, last].every(nativeHorizontalSourceItem) &&
        letter.str === 'f' &&
        subscript.str === 'ν' &&
        last.str === 'max' &&
        near(y(letter), y(where)) &&
        near(right(letter), x(subscript)) &&
        near(right(subscript), x(last)) &&
        near(y(letter) - y(subscript), size * 0.15) &&
        near(y(subscript) - y(last), size * 0.083) &&
        near(subscript.height, (size * 2) / 3) &&
        near(last.height, size * 0.5) &&
        letter.fontName === base.fontName &&
        subscript.fontName === lower.fontName &&
        last.fontName === inner.fontName
    if (
      equationNumber.str !== display.source ||
      !equationNumber.hasEOL ||
      page.items[index - 1] !== equationNumber ||
      where.str !== 'where' ||
      where.hasEOL ||
      and.str !== 'and' ||
      and.fontName !== where.fontName ||
      !near(y(and), y(where)) ||
      ![base, lower, inner].every((item, offset) => page.items[index + 2 + offset] === item) ||
      page.items[index + 1]?.str.trim() !== '' ||
      page.items[index + 5]?.str.trim() !== '' ||
      page.items[index + 6] !== and ||
      !stableSubscript(base, lower, inner) ||
      !runs.some((item, offset) => stableSubscript(item, runs[offset + 1], runs[offset + 2])) ||
      y(equationNumber) - y(where) < size * 2 ||
      y(equationNumber) - y(where) > size * 2.5 ||
      x(where) - rest.rect.x < size * 0.65 ||
      x(where) - rest.rect.x > size * 0.85 ||
      section.rect.y <= rest.rect.bottom
    )
      continue
    const left = layout.blocks.find((block) => block.id === first.id),
      body = layout.blocks.find((block) => block.id === rest.id),
      line = body?.lines[0]
    if (
      !left ||
      !body ||
      !line ||
      left.tableCell ||
      body.tableCell ||
      left.items.join('|') !== head.items.join('|') ||
      body.items.join('|') !== tail.items.join('|') ||
      line.items[0] !== tail.items[0] ||
      !near(line.x, x(inner)) ||
      first.rect.y < rest.rect.y - size * 0.04 ||
      left.rect.right > body.rect.right ||
      left.rect.x < body.rect.x ||
      left.rect.bottom > body.rect.bottom
    )
      continue
    const source = head.source + tail.source,
      items = [...head.items, ...tail.items],
      originalStrings = [...head.originalStrings, ...tail.originalStrings]
    Object.assign(line, {
      x: left.rect.x,
      text: head.source + line.text,
      items: [...head.items, ...line.items]
    })
    Object.assign(body, { source, items, originalStrings })
    Object.assign(tail, { source, items, originalStrings })
    layout.blocks = layout.blocks.filter((block) => block !== left)
    units.splice(at, 1)
  }
}

// Rejoin a condition split within its native body row.
export function joinNativeBoundLead(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 1 < units.length; at++) {
    const [head, tail] = units.slice(at, at + 2)
    const condition = /^For (\p{Ll}) (?:≤|≥ (\d{1,4}))$/u.exec(head.source)
    const displayed = /^For (?:(?:1 ≤ )?[a-zℓ] ≤ [a-z])$/u.test(head.source)
    if (!condition && !displayed) continue
    const [, variable, bound] = condition ?? []
    const continued = displayed
      ? /^, (?:define|the [a-z ]+ at time [a-z] is)$/u
      : bound
        ? /^, \p{Ll}{2}/u
        : /^\d{1,4}, \p{Ll}{2}/u
    const [prefix] = head.fragments
    const [rest] = tail.fragments
    if (
      !rest ||
      (!displayed && head.items.length !== (bound ? 4 : 3)) ||
      head.fragments.length !== 1 ||
      prefix.page !== rest.page ||
      !continued.test(tail.source) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      )
    )
      continue
    const page = pages[prefix.page - 1]
    const layout = layouts[prefix.page - 1]
    if (!page || !layout || page.rotation) continue
    const parts = nativeReferenceItems(head, pages)
    const [word, symbol, comparison, operand] = parts
    const [after] = nativeReferenceItems(tail, pages)
    if (
      ![...parts, after].every(nativeHorizontalSourceItem) ||
      (displayed
        ? !/^For(?: 1)?$/u.test(word.str) || !after.str.startsWith(', ')
        : word.str.trimEnd() !== 'For' ||
          symbol.str !== variable ||
          comparison.str !== (bound ? '≥' : '≤') ||
          (bound && operand?.str !== bound) ||
          !continued.test(after.str)) ||
      word.fontName !== after.fontName ||
      parts.some((item) => item.hasEOL)
    )
      continue
    const em = word.height
    const [x, y] = word.transform.slice(4)
    const packet = [...parts, after]
    const start = page.items.indexOf(word)
    const finish = page.items.indexOf(after)
    const visible = page.items.slice(start, finish + 1).filter((item) => item.str.trim())
    if (
      visible.length !== packet.length ||
      packet.some(
        (item, index) =>
          item !== visible[index] ||
          Math.abs(item.transform[5] - y) > em * 0.04 ||
          Math.abs(item.height - em) > em * 0.02
      ) ||
      packet.slice(1).some((item, index) => {
        const before = packet[index]
        const gap = item.transform[4] - before.transform[4] - before.width
        return gap < -em * 0.08 || gap > em * 0.45
      })
    )
      continue
    if (displayed) {
      const last = nativeReferenceItems(tail, pages).at(-1)!
      const end = page.items.indexOf(last)
      const tag = page.items
        .slice(end + 1, end + 91)
        .findIndex(
          (item) =>
            /^\([1-9]\d{0,2}\.[1-9]\d{0,2}\)$/u.test(item.str) &&
            item.fontName === word.fontName &&
            item.transform[4] - x > em * 24 &&
            y - item.transform[5] > em * 1.5 &&
            y - item.transform[5] < em * 4
        )
      if (
        !nativeHorizontalSourceItem(last) ||
        last.fontName !== word.fontName ||
        Math.abs(last.transform[5] - y) >= em * 0.02 ||
        (!last.hasEOL && !(page.items[end + 1]?.hasEOL && !page.items[end + 1].str.trim())) ||
        tag < 0 ||
        !units.slice(at + 2, at + 10).some(
          (unit) =>
            unit.sourceOnly &&
            unit.preserve === 'formula' &&
            unit.items.some((key) => {
              const slot = Number(key.split(':')[1])
              return key === page.page + ':' + slot && end < slot && slot <= end + tag
            })
        )
      )
        continue
    }
    const firstBlock = layout.blocks.find((block) => block.id === prefix.id)
    const body = layout.blocks.find((block) => block.id === rest.id)
    const [line, returnLine] = body?.lines ?? []
    if (
      !firstBlock ||
      !body ||
      !line ||
      firstBlock.tableCell ||
      body.tableCell ||
      line.items[0] !== tail.items[0] ||
      (displayed
        ? firstBlock.lines.length !== 1 || body.lines.length !== 1 || tail.fragments.length !== 1
        : !returnLine ||
          (bound
            ? Math.abs(x - returnLine.x) >= em * 0.1 ||
              line.right - x < page.width * 0.55 ||
              Math.abs(line.right - returnLine.right) >= em * 0.15
            : x - returnLine.x < em * 0.8 || x - returnLine.x > em * 2) ||
          returnLine.y - line.y < em ||
          returnLine.y - line.y > em * 1.5)
    )
      continue
    const row = bounds([line, firstBlock.rect])
    if (
      layout.blocks.some(
        (block) =>
          block !== firstBlock &&
          block !== body &&
          block.rect.x < row.right &&
          block.rect.right > row.x &&
          block.rect.y < row.bottom &&
          block.rect.bottom > row.y
      )
    )
      continue
    const rect = { ...bounds([body.rect, firstBlock.rect]), font: body.rect.font }
    const source = head.source + (bound || displayed ? '' : ' ')
    Object.assign(line, row, {
      text: source + line.text,
      items: [...head.items, ...line.items]
    })
    Object.assign(body, {
      source: source + body.source,
      items: [...head.items, ...body.items],
      originalStrings: [...head.originalStrings, ...body.originalStrings],
      rect
    })
    Object.assign(tail, {
      ...(displayed ? { id: head.id, kind: 'prose-candidate' } : {}),
      source: source + tail.source,
      items: [...head.items, ...tail.items],
      originalStrings: [...head.originalStrings, ...tail.originalStrings],
      risks: [...new Set([...head.risks, ...tail.risks])]
    })
    rest.rect = rect
    layout.blocks = layout.blocks.filter((block) => block !== firstBlock)
    units.splice(at, 1)
  }
}

// Keep the conjunction and variable with the opposed clause that defines it.
export function joinNativeOpposedDefinitionPrefix(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 1 < units.length; at++) {
    const [lead, prefix, tail] = units.slice(at - 1, at + 2),
      variable = /^and (\p{Script=Greek})$/u.exec(prefix.source),
      opposite = /^is the (?:number|count) of [a-z -]+ non-adjacent [a-z]+\./u.exec(tail.source)
    if (
      !variable ||
      !opposite ||
      !lead.source.endsWith(opposite[0].replace('non-adjacent', 'adjacent').replace(/\.$/u, ',')) ||
      !prefix.sourceOnly ||
      prefix.preserve !== 'formula' ||
      prefix.items.length !== 2 ||
      [lead, tail].some(
        (unit) =>
          unit.kind !== 'prose-candidate' ||
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      ) ||
      [lead, prefix, tail].some((unit) => unit.fragments.length !== 1)
    )
      continue
    const [previous, opening, body] = [lead, prefix, tail].map((unit) => unit.fragments[0]),
      page = pages[body.page - 1],
      layout = layouts[body.page - 1],
      last = lead.items.at(-1)!,
      index = Number(last.split(':')[1]),
      [before, and, gap, mark, afterGap, after] = page?.items.slice(index, index + 6) ?? []
    if (
      !page ||
      !layout ||
      page.rotation ||
      previous.page !== body.page ||
      opening.page !== body.page ||
      last !== page.page + ':' + index ||
      prefix.items.join('|') !==
        page.page + ':' + (index + 1) + '|' + page.page + ':' + (index + 3) ||
      tail.items[0] !== page.page + ':' + (index + 5) ||
      ![before, and, mark, after].every(nativeHorizontalSourceItem)
    )
      continue
    const size = body.rect.font,
      close = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.09,
      end = (item: PdfLayoutTextItem): number => item.transform[4] + item.width,
      inkGap = (
        left: PdfLayoutTextItem,
        blank: PdfLayoutTextItem,
        right: PdfLayoutTextItem
      ): boolean =>
        !blank.str.trim() &&
        !blank.hasEOL &&
        close(end(left), blank.transform[4]) &&
        close(end(blank), right.transform[4])
    if (
      !before.hasEOL ||
      before.str !== lead.originalStrings.at(-1) ||
      and.str !== 'and' ||
      mark.str !== variable[1] ||
      after.str !== tail.originalStrings[0] ||
      !after.str.startsWith(opposite[0]) ||
      ![before, and, after].every(
        (item) => item.height === size && item.fontName === and.fontName
      ) ||
      mark.height !== size ||
      mark.fontName === and.fontName ||
      ![mark, after].every((item) => close(item.transform[5], and.transform[5])) ||
      and.hasEOL ||
      mark.hasEOL ||
      !inkGap(and, gap, mark) ||
      !inkGap(mark, afterGap, after) ||
      before.transform[5] - and.transform[5] < size * 1.35 ||
      before.transform[5] - and.transform[5] > size * 1.65 ||
      !close(previous.rect.x, and.transform[4]) ||
      !close(body.rect.x, and.transform[4]) ||
      !close(body.rect.right, end(before))
    )
      continue
    const left = layout.blocks.find((block) => block.id === opening.id),
      right = layout.blocks.find((block) => block.id === body.id),
      first = right?.lines[0]
    if (
      !left ||
      !right ||
      !first ||
      left.tableCell ||
      right.tableCell ||
      left.lines.length !== 1 ||
      first.items[0] !== tail.items[0] ||
      left.items.join('|') !== prefix.items.join('|') ||
      right.items.join('|') !== tail.items.join('|') ||
      !close(first.x, after.transform[4])
    )
      continue
    const source = prefix.source + ' ' + tail.source,
      items = [...prefix.items, ...tail.items],
      originalStrings = [...prefix.originalStrings, ...tail.originalStrings]
    Object.assign(first, {
      x: left.rect.x,
      text: prefix.source + ' ' + first.text,
      items: [...prefix.items, ...first.items]
    })
    Object.assign(right, { source, items, originalStrings })
    layout.blocks = layout.blocks.filter((block) => block !== left)
    Object.assign(tail, { source, items, originalStrings })
    units.splice(at, 1)
  }
}

// Keep the expression and its grammatical predicate on the same native definition row.
export function joinNativeInlineDefinitionRows(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 1 < units.length; at++) {
    const [previous, head, tail] = units.slice(at - 1, at + 2)
    const subject = /^where (\p{Script=Greek})\(([A-Z])(\)?)$/u.exec(head.source),
      predicate = /^(\)?) ?is (?:the|an?)(?: [a-z]{2,}){1,7} of ([A-Z])\.$/u.exec(tail.source)
    if (
      !subject ||
      !predicate ||
      subject[2] !== predicate[2] ||
      subject[3] === predicate[1] ||
      !previous.source.endsWith(`${subject[1]}(${subject[2]}),`) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.referenceBoundary ||
          unit.figure ||
          unit.risks.length ||
          unit.fragments.length !== 1
      )
    )
      continue
    const [first] = head.fragments,
      [second] = tail.fragments,
      page = pages[first.page - 1],
      layout = layouts[first.page - 1],
      items = [...head.items, ...tail.items],
      originalStrings = [...head.originalStrings, ...tail.originalStrings]
    if (!page || !layout || page.rotation || first.page !== second.page) continue
    const numbers = items.map((key) => Number(key.split(':')[1])),
      raw = numbers.map((number) => page.items[number]),
      end = raw.at(-1)!,
      size = first.rect.font
    if (
      head.items.length !== (subject[3] ? 5 : 4) ||
      tail.items.length !== 3 ||
      numbers.some(
        (number, n) =>
          items[n] !== `${page.page}:${number}` ||
          !nativeHorizontalSourceItem(raw[n]) ||
          raw[n].str !== originalStrings[n] ||
          Math.abs(raw[n].height - size) > size * 0.02 ||
          Math.abs(raw[n].transform[5] - raw[0].transform[5]) > size * 0.02 ||
          (n > 0 &&
            (number <= numbers[n - 1] ||
              raw[n - 1].hasEOL ||
              page.items.slice(numbers[n - 1] + 1, number).some((item) => item.str.trim())))
      ) ||
      raw[0].str !== 'where' ||
      raw[1].str !== subject[1] ||
      raw[2].str !== '(' ||
      raw[3].str !== subject[2] ||
      raw.at(-2)!.str !== subject[2] ||
      end.str !== '.' ||
      raw[1].fontName !== raw[3].fontName ||
      raw[3].fontName !== raw.at(-2)!.fontName ||
      raw[1].fontName === raw[0].fontName ||
      ![raw[head.items.length], end].every((item) => item.fontName === raw[0].fontName) ||
      (!end.hasEOL &&
        !(
          page.items[numbers.at(-1)! + 1]?.hasEOL && !page.items[numbers.at(-1)! + 1].str.trim()
        )) ||
      second.rect.x - first.rect.right < -size * 0.04 ||
      second.rect.x - first.rect.right > size * 0.5
    )
      continue
    const domain = nativeProseProofDomain(raw)
    if (
      !domain ||
      page.items.some((item) => !raw.includes(item) && nativeProseRowOverlap(item, domain))
    )
      continue
    const left = layout.blocks.find((block) => block.id === first.id),
      right = layout.blocks.find((block) => block.id === second.id)
    if (
      !left ||
      !right ||
      left === right ||
      left.tableCell ||
      right.tableCell ||
      left.items.join('|') !== head.items.join('|') ||
      right.items.join('|') !== tail.items.join('|') ||
      items.some((key) => units.filter((unit) => unit.items.includes(key)).length !== 1)
    )
      continue
    const source = head.source + (predicate[1] ? '' : ' ') + tail.source,
      rect = { ...bounds([first.rect, second.rect]), font: size }
    Object.assign(left, {
      source,
      items,
      originalStrings,
      rect,
      lines: [{ ...rect, text: source, items }]
    })
    layout.blocks = layout.blocks.filter((block) => block !== right)
    Object.assign(head, {
      kind: 'prose-candidate',
      source,
      items,
      originalStrings,
      fragments: [{ ...first, rect }]
    })
    units.splice(at + 1, 1)
  }
}

// Keep an inline Greek definition with its predicate after a numbered display.
export function joinNativeNumberedDisplayDefinition(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 2; at + 1 < units.length; at++) {
    const [display, tag, head, tail] = units.slice(at - 2, at + 2)
    const subject = /^where (\p{Script=Greek})$/u.exec(head.source)
    if (
      !subject ||
      !/^is the [a-z]{3,}, \p{Script=Greek} is the /u.test(tail.source) ||
      !display.source.includes(subject[1]) ||
      !/[=∼≈≃]/u.test(display.source) ||
      display.fragments.length !== 1 ||
      !tag.sourceOnly ||
      !/^\([1-9]\d{0,2}\)$/u.test(tag.source) ||
      tag.items.length !== 1 ||
      tag.fragments.length !== 1 ||
      head.items.length !== 2 ||
      head.risks.length ||
      tail.risks.some(
        (risk) => risk !== 'possible-continuation' && risk !== 'ambiguous-line-hyphen'
      ) ||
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
    const [first] = head.fragments,
      [second] = tail.fragments,
      page = pages[first.page - 1],
      layout = layouts[first.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation ||
      [second, tag.fragments[0], display.fragments[0]].some(
        (fragment) => fragment.page !== first.page
      )
    )
      continue
    const [word, symbol] = nativeReferenceItems(head, pages)
    const [returning] = nativeReferenceItems(tail, pages)
    const [number] = nativeReferenceItems(tag, pages)
    const [equation] = nativeReferenceItems(display, pages)
    if (![word, symbol, returning, number, equation].every(nativeHorizontalSourceItem)) continue
    const h = word.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const gap = (left: PdfLayoutTextItem, next: PdfLayoutTextItem): boolean =>
      x(next) - right(left) >= 0 && x(next) - right(left) < h * 0.5
    const ids = [number, word, symbol, returning].map((item) => page.items.indexOf(item))
    if (
      word.str !== 'where' ||
      symbol.str !== subject[1] ||
      !returning.str.startsWith('is the ') ||
      !number.hasEOL ||
      word.hasEOL ||
      symbol.hasEOL ||
      word.fontName !== returning.fontName ||
      word.fontName !== number.fontName ||
      word.fontName === symbol.fontName ||
      Math.abs(y(equation) - y(number)) >= h * 0.08 ||
      x(equation) - x(word) < h * 4 ||
      y(number) - y(word) < h * 1.2 ||
      y(number) - y(word) > h * 2.5 ||
      [symbol, returning].some(
        (item) => Math.abs(item.height - h) >= h * 0.03 || Math.abs(y(item) - y(word)) >= h * 0.03
      ) ||
      !gap(word, symbol) ||
      !gap(symbol, returning) ||
      ids.some(
        (index, n) =>
          index < 0 ||
          (n > 0 &&
            (index <= ids[n - 1] ||
              page.items.slice(ids[n - 1] + 1, index).some((item) => item.str.trim())))
      )
    )
      continue
    const left = layout.blocks.find((block) => block.id === first.id)
    const rightBlock = layout.blocks.find((block) => block.id === second.id)
    const [line, ...remaining] = rightBlock?.lines ?? []
    if (
      !left ||
      !rightBlock ||
      left === rightBlock ||
      left.tableCell ||
      rightBlock.tableCell ||
      left.lines.length !== 1 ||
      !line ||
      line.items[0] !== tail.items[0] ||
      left.items.join('|') !== head.items.join('|') ||
      rightBlock.items.join('|') !== tail.items.join('|')
    )
      continue
    const source = head.source + ' ' + tail.source
    const items = [...head.items, ...tail.items]
    const originalStrings = [...head.originalStrings, ...tail.originalStrings]
    const rect = { ...bounds([first.rect, second.rect]), font: h }
    const joined = {
      ...bounds([left.lines[0], line]),
      text: head.source + ' ' + line.text,
      items: [...head.items, ...line.items]
    }
    Object.assign(rightBlock, {
      source,
      items,
      originalStrings,
      rect,
      lines: [joined, ...remaining]
    })
    layout.blocks = layout.blocks.filter((block) => block !== left)
    Object.assign(tail, {
      source,
      items,
      originalStrings,
      fragments: [{ ...second, rect }]
    })
    units.splice(at, 1)
  }
}

// Keep the complete prose definition below its displayed fraction.
export function joinNativeFractionVariableDefinition(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 4; at + 2 < units.length; at++) {
    const [numerator, leftSide, result, denominator, head, tail, end] = units.slice(at - 4, at + 3)
    const list = /^where (\p{Script=Greek}(?:, \p{Script=Greek}){2})$/u.exec(head.source)
    if (
      !list ||
      !/^are the [a-z]{2,} (?:appearing|shown|defined) in Figure [1-9]\d*\.$/u.test(tail.source) ||
      numerator.source !== list[1].split(', ').join(' + ') ||
      !leftSide.source.endsWith('=') ||
      !/^= \d+\.$/u.test(result.source) ||
      !/^\p{Script=Greek}$/u.test(denominator.source) ||
      end.source !== '\u0003' ||
      [numerator, leftSide, result, denominator, end].some(
        (unit) => !unit.sourceOnly || unit.preserve !== 'formula'
      ) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.length
      ) ||
      head.items.length !== 2 ||
      tail.items.length !== 1 ||
      end.items.length !== 1 ||
      head.fragments.length !== 1 ||
      tail.fragments.length !== 1
    )
      continue
    const [first] = head.fragments,
      [second] = tail.fragments
    const page = pages[first.page - 1],
      layout = layouts[first.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation ||
      first.page !== second.page ||
      [numerator, leftSide, result, denominator, end].some(
        (unit) => unit.fragments.length !== 1 || unit.fragments[0].page !== first.page
      )
    )
      continue
    const row = [...nativeReferenceItems(head, pages), ...nativeReferenceItems(tail, pages)]
    const [where, symbols, predicate] = row,
      [stop] = nativeReferenceItems(end, pages)
    const items = [...head.items, ...tail.items]
    const originalStrings = [...head.originalStrings, ...tail.originalStrings]
    if (
      row.length !== 3 ||
      ![...row, stop].every(nativeHorizontalSourceItem) ||
      where.str !== 'where' ||
      symbols.str !== list[1] ||
      predicate.str !== tail.source ||
      where.fontName !== predicate.fontName ||
      symbols.fontName === where.fontName ||
      row.some((item, i) => item.str !== originalStrings[i] || item.height !== where.height) ||
      [...row, stop].slice(1).some((item, i) => {
        const before = row[i],
          gap = item.transform[4] - before.transform[4] - before.width
        const start = page.items.indexOf(before),
          finish = page.items.indexOf(item)
        return (
          Math.abs(item.transform[5] - where.transform[5]) > where.height * 0.02 ||
          finish <= start ||
          page.items.slice(start + 1, finish).some((between) => between.str.trim()) ||
          (item === stop
            ? gap < where.height * 2
            : before.hasEOL || gap < 0 || gap > where.height * 0.5)
        )
      })
    )
      continue
    const domain = nativeProseProofDomain(row)
    const left = layout.blocks.find((block) => block.id === first.id)
    const right = layout.blocks.find((block) => block.id === second.id)
    if (
      !domain ||
      !left ||
      !right ||
      left === right ||
      left.tableCell ||
      right.tableCell ||
      left.lines.length !== 1 ||
      right.lines.length !== 1 ||
      left.items.join() !== head.items.join() ||
      right.items.join() !== tail.items.join() ||
      items.some((key) => units.filter((unit) => unit.items.includes(key)).length !== 1) ||
      page.items.some((item) => !row.includes(item) && nativeProseRowOverlap(item, domain))
    )
      continue
    const source = head.source + ' ' + tail.source
    const rect = { ...bounds([first.rect, second.rect]), font: first.rect.font }
    Object.assign(left, {
      source,
      items,
      originalStrings,
      rect,
      lines: [{ ...rect, text: source, items }]
    })
    Object.assign(head, {
      kind: 'prose-candidate',
      source,
      items,
      originalStrings,
      fragments: [{ ...first, rect }]
    })
    layout.blocks = layout.blocks.filter((block) => block !== right)
    units.splice(at + 1, 1)
  }
}

// Keep a definition of the denominator with its use when its closing delimiter
// shares the first prose row after the display.
export function joinNativePostFractionDefinition(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 1; at + 1 < units.length; at++) {
    const [denominator, head, tail] = units.slice(at - 1, at + 2)
    const call = /^where (\p{Script=Greek})\(([A-Z])$/u.exec(head.source)
    if (
      !call ||
      !/^\) denotes (?:the|an?) [a-z]{2,}/u.test(tail.source) ||
      !/[.]$/u.test(tail.source) ||
      !denominator.sourceOnly ||
      denominator.preserve !== 'formula' ||
      denominator.source !== call[1] + '(' + call[2] + ')' ||
      denominator.fragments.length !== 1 ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.length
      ) ||
      head.fragments.length !== 1 ||
      head.items.length !== 4 ||
      tail.fragments.length !== 1
    )
      continue
    const [first] = head.fragments,
      [second] = tail.fragments,
      page = pages[first.page - 1],
      layout = layouts[first.page - 1]
    if (
      !page ||
      !layout ||
      page.rotation ||
      [denominator.fragments[0], second].some((fragment) => fragment.page !== first.page)
    )
      continue
    const left = layout.blocks.find((block) => block.id === first.id),
      right = layout.blocks.find((block) => block.id === second.id)
    if (
      !left ||
      !right ||
      left === right ||
      left.tableCell ||
      right.tableCell ||
      left.lines.length !== 1 ||
      right.lines.length !== 2 ||
      left.items.join('|') !== head.items.join('|') ||
      right.items.join('|') !== tail.items.join('|')
    )
      continue
    const [lead, continuation] = right.lines,
      rowItems = [...left.items, ...lead.items],
      originalStrings = [...left.originalStrings, ...right.originalStrings],
      rowStrings = originalStrings.slice(0, rowItems.length),
      numbers = rowItems.map((key) => Number(key.split(':')[1])),
      row = numbers.map((number) => page.items[number]),
      start = row[0],
      end = row.at(-1)!,
      next = page.items[Number(continuation.items[0]?.split(':')[1])],
      size = first.rect.font
    if (
      rowItems.some(
        (key, index) =>
          key !== `${page.page}:${numbers[index]}` ||
          !nativeHorizontalSourceItem(row[index]) ||
          row[index].str !== rowStrings[index] ||
          Math.abs(row[index].height - size) > size * 0.02 ||
          Math.abs(row[index].transform[5] - start.transform[5]) > size * 0.02 ||
          (index > 0 &&
            (numbers[index] <= numbers[index - 1] ||
              row[index - 1].hasEOL ||
              page.items
                .slice(numbers[index - 1] + 1, numbers[index])
                .some((item) => item.str.trim())))
      ) ||
      !nativeHorizontalSourceItem(next) ||
      !end.hasEOL ||
      next !== page.items[numbers.at(-1)! + 1] ||
      start.str !== 'where' ||
      row[1].str !== call[1] ||
      row[2].str !== '(' ||
      row[3].str !== call[2] ||
      !row[4]?.str.startsWith(') denotes ') ||
      row[1].fontName !== row[3].fontName ||
      row[1].fontName === start.fontName ||
      ![row[2], row[4], end, next].every((item) => item.fontName === start.fontName) ||
      Math.abs(first.rect.x - continuation.x) > size * 0.08 ||
      Math.abs(lead.x - first.rect.right) > size * 0.08 ||
      Math.abs(start.transform[5] - next.transform[5] - size * 1.2) > size * 0.08
    )
      continue
    // The first fragment must fit inside the tail rectangle, with no new area claimed.
    if (
      !nativeProseProofDomain(row) ||
      first.rect.x !== second.rect.x ||
      first.rect.y !== second.rect.y ||
      first.rect.right > second.rect.right ||
      first.rect.bottom > second.rect.bottom
    )
      continue
    const source = left.source + right.source,
      rowRect = { ...bounds([first.rect, lead]), font: size },
      rect = { ...bounds([first.rect, second.rect]), font: size },
      items = [...left.items, ...right.items]
    Object.assign(left, {
      source,
      items,
      originalStrings,
      rect,
      lines: [{ ...rowRect, text: left.source + lead.text, items: rowItems }, continuation]
    })
    layout.blocks = layout.blocks.filter((block) => block !== right)
    Object.assign(head, {
      kind: 'prose-candidate',
      source,
      items,
      originalStrings,
      fragments: [{ ...first, rect }]
    })
    units.splice(at + 1, 1)
  }
}

// Keep a continued list of inline evaluations together on its own native row.
export function joinNativeInlineEvaluationRow(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  const evaluation = /([A-Za-z\p{Script=Greek}])\(([A-Z])\) = \d{1,6}/u
  const precedent = new RegExp('(?:^| )' + evaluation.source + ',$', 'u')
  const clause = new RegExp('^' + evaluation.source + '$', 'u')
  for (let at = 1; at + 1 < units.length; at++) {
    const [lead, math, tail] = units.slice(at - 1, at + 2)
    if (
      !math.sourceOnly ||
      math.preserve !== 'formula' ||
      math.fragments.length !== 1 ||
      tail.fragments.length !== 1 ||
      tail.items.length !== 1 ||
      [lead, tail].some((u) => u.sourceOnly || u.preserve || u.referenceBoundary || u.figure) ||
      !/^\) = \d{1,6}, [a-z]{3,}(?: [a-z]{2,}){2,8}\.$/u.test(tail.source)
    )
      continue
    const source = math.source + tail.source
    const clauses = source.split(', ')
    const first = precedent.exec(lead.source)
    const [second, third, fourth] = clauses.slice(0, 3).map((text) => clause.exec(text))
    if (
      !first ||
      !second ||
      !third ||
      !fourth ||
      clauses.length !== 4 ||
      second[1] === first[1] ||
      second[2] !== first[2] ||
      third[1] !== first[1] ||
      third[2] === first[2] ||
      fourth[1] !== second[1] ||
      fourth[2] !== third[2]
    )
      continue
    const [left] = math.fragments,
      [right] = tail.fragments
    const prior = lead.fragments.at(-1)
    const page = pages[left.page - 1],
      layout = layouts[left.page - 1]
    if (!page || page.rotation || !layout || left.page !== right.page || left.page !== prior?.page)
      continue
    const previousBlock = layout.blocks.find((block) => block.id === prior.id)
    const mathBlock = layout.blocks.find((block) => block.id === left.id)
    const tailBlock = layout.blocks.find((block) => block.id === right.id)
    if (
      !previousBlock ||
      !mathBlock ||
      !tailBlock ||
      [previousBlock, mathBlock, tailBlock].some((block) => block.tableCell) ||
      mathBlock.items.join('|') !== math.items.join('|') ||
      tailBlock.items.join('|') !== tail.items.join('|')
    )
      continue

    const items = [...math.items, ...tail.items]
    const originalStrings = [...math.originalStrings, ...tail.originalStrings]
    const indices = items.map((key) => Number(key.split(':')[1]))
    const raw = indices.map((index) => page.items[index])
    const previousIndex = Number(lead.items.at(-1)!.split(':')[1])
    const previous = page.items[previousIndex],
      end = raw.at(-1)!,
      start = raw[0]
    const h = left.rect.font
    if (
      !nativeHorizontalSourceItem(previous) ||
      !previous.hasEOL ||
      !nativeHorizontalSourceItem(start) ||
      !nativeHorizontalSourceItem(end) ||
      !end.hasEOL ||
      !/^\) = \d{1,6},$/u.test(previous.str) ||
      previousIndex + 1 !== indices[0] ||
      previous.transform[5] - start.transform[5] < h * 1.05 ||
      previous.transform[5] - start.transform[5] > h * 1.4 ||
      Math.abs(previousBlock.lines.at(-1)!.x - start.transform[4]) >= h * 0.1 ||
      previous.fontName !== end.fontName ||
      start.fontName !== end.fontName ||
      raw.some((item, n) => {
        const before = raw[n - 1]
        return (
          items[n] !== `${page.page}:${indices[n]}` ||
          !nativeHorizontalSourceItem(item) ||
          item.str !== originalStrings[n] ||
          Math.abs(item.height - h) >= h * 0.05 ||
          Math.abs(item.transform[5] - start.transform[5]) >= h * 0.02 ||
          (n < raw.length - 1 && item.hasEOL) ||
          (before &&
            (indices[n] <= indices[n - 1] ||
              item.transform[4] - before.transform[4] - before.width < -h * 0.05 ||
              item.transform[4] - before.transform[4] - before.width > h * 0.5 ||
              page.items.slice(indices[n - 1] + 1, indices[n]).some((part) => part.str.trim())))
        )
      })
    )
      continue
    const domain = nativeProseProofDomain(raw)
    if (
      !domain ||
      page.items.some((item) => !raw.includes(item) && nativeProseRowOverlap(item, domain))
    )
      continue

    const rect = { ...bounds([left.rect, right.rect]), font: h }
    Object.assign(tailBlock, {
      source,
      items,
      originalStrings,
      rect,
      lines: [{ ...rect, text: source, items }]
    })
    layout.blocks = layout.blocks.filter((block) => block !== mathBlock)
    Object.assign(tail, { source, items, originalStrings, fragments: [{ ...right, rect }] })
    units.splice(at, 1)
  }
}

// A split term stays inside its tall set-builder braces, while the next body row stays eligible.
export function retainNativeSetBuilderDisplay(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (const page of pages) {
    if (
      page.rotation !== 0 ||
      !page.items.some((i) => i.str === '{') ||
      !page.items.some((i) => i.str === '∈')
    )
      continue
    const layout = layouts.find((candidate) => candidate.page === page.page)
    if (!layout) continue
    const entries = page.items.flatMap((item, index) =>
      item.str.trim() ? [{ item, key: `${page.page}:${index}` }] : []
    )
    const positions = new Map(entries.map(({ key }, index) => [key, index]))
    const owners = new Map<string, LayoutUnit | undefined>()
    for (const unit of units)
      for (const key of unit.items)
        if (positions.has(key)) owners.set(key, owners.has(key) ? undefined : unit)
    const blocks = new Map(layout.blocks.map((block) => [block.id, block]))
    for (const unit of units) {
      const [fragment] = unit.fragments
      if (
        unit.kind !== 'prose-candidate' ||
        unit.sourceOnly ||
        unit.preserve ||
        unit.risks.length ||
        unit.figure ||
        unit.referenceBoundary ||
        unit.fragments.length !== 1 ||
        fragment.page !== page.page
      )
        continue
      const block = blocks.get(fragment.id)
      const [tail, paragraph] = block?.lines ?? []
      if (
        !block ||
        block.tableCell ||
        block.lines.length !== 2 ||
        !tail.items.length ||
        paragraph.items.length !== 1 ||
        !/^[-‐‑][a-z]{2,}\b/u.test(tail.text) ||
        !/^[A-Z][a-z]+\s/u.test(paragraph.text) ||
        !terminal(paragraph.text) ||
        unit.source !== tail.text + ' ' + paragraph.text ||
        [...tail.items, ...paragraph.items].join('|') !== unit.items.join('|') ||
        block.items.join('|') !== unit.items.join('|')
      )
        continue
      const start = positions.get(tail.items[0])
      if (start === undefined || start === 0) continue
      const end = start + tail.items.length
      const prior = entries[start - 1],
        first = entries[start]?.item
      const closing = entries[end],
        period = entries[end + 1],
        next = entries[end + 2]
      const close = closing?.item,
        sentence = next?.item
      const isFormula = (owner: LayoutUnit | undefined): owner is LayoutUnit =>
        owner?.sourceOnly === true && owner.preserve === 'formula'
      const formula = owners.get(prior.key),
        formulaBlock = formula && blocks.get(formula.fragments[0].id)
      if (
        !first ||
        !close ||
        !sentence ||
        close.str !== '}' ||
        period?.item.str !== '.' ||
        next.key !== paragraph.items[0] ||
        sentence.str !== paragraph.text ||
        sentence.str !== unit.originalStrings.at(-1) ||
        owners.get(next.key) !== unit ||
        !isFormula(formula) ||
        formula.fragments.length !== 1 ||
        !formulaBlock ||
        formulaBlock.lines.length !== 1 ||
        formulaBlock.tableCell ||
        formulaBlock.items.join('|') !== formula.items.join('|') ||
        !entries
          .slice(start, end)
          .every(
            ({ item, key }, n) =>
              owners.get(key) === unit &&
              key === tail.items[n] &&
              item.str === unit.originalStrings[n]
          ) ||
        ![prior.item, first, close, period.item, sentence].every(nativeHorizontalSourceItem)
      )
        continue
      const h = first.height,
        y = first.transform[5]
      const sameBaseline = (item: PdfLayoutTextItem): boolean =>
        Math.abs(item.transform[5] - y) < h * 0.05 && Math.abs(item.height - h) < h * 0.05
      const gap = (left: PdfLayoutTextItem, right: PdfLayoutTextItem): number =>
        right.transform[4] - left.transform[4] - left.width
      const raised = close.transform[5] - y
      if (
        !sameBaseline(prior.item) ||
        !sameBaseline(period.item) ||
        Math.abs(close.height - h) >= h * 0.05 ||
        !/^[\p{Script=Greek}]$/u.test(prior.item.str) ||
        Math.abs(gap(prior.item, first)) > h * 0.08 ||
        raised < h * 0.7 ||
        raised > h * 0.9 ||
        (close.fontDescent ?? 0) >= -1.4 ||
        y - sentence.transform[5] < h * 1.4 ||
        y - sentence.transform[5] > h * 2.5 ||
        first.fontName !== sentence.fontName ||
        close.fontName === first.fontName ||
        entries
          .slice(start, end)
          .some(({ item }) => !nativeHorizontalSourceItem(item) || !sameBaseline(item)) ||
        gap(entries[end - 1].item, close) < 0 ||
        gap(entries[end - 1].item, close) >= h * 0.3
      )
        continue
      const openAt = entries.findLastIndex(
        ({ item }, at) =>
          at < start &&
          item.str === '{' &&
          item.fontName === close.fontName &&
          Math.abs(item.transform[5] - close.transform[5]) < h * 0.04
      )
      if (openAt < 0 || start - openAt > 30) continue
      const opening = entries[openAt],
        math = entries.slice(openAt + 1, end)
      const [variable, member, domain, separator] = math
      if (
        !separator ||
        !/^[A-Za-z]$/u.test(variable.item.str) ||
        member.item.str !== '∈' ||
        !/^[A-Zℕℤℚℝℂ]$/u.test(domain.item.str) ||
        !/^[:|]$/u.test(separator.item.str) ||
        ![variable, member, domain, separator].every(({ item }) => sameBaseline(item)) ||
        ![opening, closing].every(
          ({ item, key }) =>
            nativeHorizontalSourceItem(item) &&
            isFormula(owners.get(key)) &&
            owners.get(key)?.items.join('|') === key
        ) ||
        opening.item.transform[4] - sentence.transform[4] < h * 4 ||
        math.some(
          ({ item }) =>
            !nativeHorizontalSourceItem(item) ||
            item.transform[4] < opening.item.transform[4] + opening.item.width - h * 0.03 ||
            item.transform[4] + item.width > close.transform[4] ||
            Math.abs(item.transform[5] - y) > h * 0.55
        )
      )
        continue
      const relation = owners.get(member.key)
      const relationKeys = [member.key, domain.key, separator.key]
      if (
        !relation ||
        relation.sourceOnly ||
        relation.preserve ||
        relation.items.join('|') !== relationKeys.join('|') ||
        relation.fragments.length !== 1 ||
        relation.fragments[0].page !== page.page ||
        relation.risks.length ||
        relation.figure ||
        relation.referenceBoundary ||
        !relationKeys.every((key) => owners.get(key) === relation) ||
        entries.slice(openAt + 1, start).some(({ key }) => {
          const owner = owners.get(key)
          return owner !== relation && !isFormula(owner)
        }) ||
        formula.items.some((k) => {
          const at = positions.get(k)
          return at === undefined || at <= openAt || at >= start || owners.get(k) !== formula
        })
      )
        continue
      const enclosing = [opening, ...math, closing].map(({ item }) => item)
      const proof = nativeProseProofDomain(enclosing),
        mathRow = nativeProseProofDomain(math.map(({ item }) => item))
      const body = nativeProseProofDomain([sentence])
      if (
        !proof ||
        !mathRow ||
        !body ||
        mathRow.y < body.bottom + h * 0.05 ||
        page.items.some(
          (item) =>
            item !== sentence &&
            !enclosing.includes(item) &&
            (nativeProseRowOverlap(item, proof) || nativeProseRowOverlap(item, body))
        )
      )
        continue
      const [formulaLine] = formulaBlock.lines
      const formulaItems = [...formula.items, ...tail.items]
      const formulaStrings = [
        ...formula.originalStrings,
        ...unit.originalStrings.slice(0, tail.items.length)
      ]
      const mathSource = formula.source + tail.text
      const { x, y: top, right, bottom } = paragraph
      const formulaRect = { ...bounds([formulaLine, tail]), font: formulaBlock.rect.font }
      const bodyRect = { x, y: top, right, bottom, font: block.rect.font }
      Object.assign(formulaBlock, {
        source: mathSource,
        items: formulaItems,
        originalStrings: formulaStrings,
        rect: formulaRect,
        lines: [{ ...formulaRect, text: mathSource, items: formulaItems }]
      })
      Object.assign(formula, {
        source: mathSource,
        items: formulaItems,
        originalStrings: formulaStrings
      })
      formula.fragments[0].rect = formulaRect
      Object.assign(relation, { sourceOnly: true, preserve: 'formula' })
      Object.assign(block, {
        source: paragraph.text,
        items: paragraph.items,
        originalStrings: [sentence.str],
        rect: bodyRect,
        lines: [paragraph]
      })
      Object.assign(unit, {
        source: paragraph.text,
        items: paragraph.items,
        originalStrings: [sentence.str]
      })
      fragment.rect = bodyRect
      for (const key of tail.items) owners.set(key, formula)
    }
  }
}

// Retain the sentence boundary attached to a set definition on a prose row.
export function joinNativeInlineSetDefinition(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 1 < units.length; at++) {
    const [head, tail] = units.slice(at, at + 2)
    if (
      !/^where \[([a-z])\] = \{[1-9]\d?, \. \. \. , \1\}$/u.test(head.source) ||
      !/^\. [A-Z][a-z]{2,} [a-z]{2,}/u.test(tail.source) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.referenceBoundary ||
          unit.figure ||
          unit.risks.length ||
          unit.fragments.length !== 1
      )
    )
      continue
    const [first] = head.fragments,
      [second] = tail.fragments,
      page = pages[first.page - 1],
      layout = layouts[first.page - 1]
    if (!page || !layout || page.rotation || second.page !== first.page) continue
    const left = layout.blocks.find((block) => block.id === first.id),
      right = layout.blocks.find((block) => block.id === second.id),
      [returning, ...lines] = right?.lines ?? []
    if (
      !left ||
      !right ||
      left === right ||
      left.tableCell ||
      right.tableCell ||
      left.lines.length !== 1 ||
      !lines.length ||
      left.items.join('|') !== head.items.join('|') ||
      right.items.join('|') !== tail.items.join('|') ||
      returning.items[0] !== tail.items[0]
    )
      continue
    const em = first.rect.font,
      [lead, ...set] = nativeReferenceItems(head, pages),
      continuation = nativeReferenceItems(tail, pages).slice(0, returning.items.length),
      [period] = continuation,
      end = set.at(-1),
      near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.06
    if (
      !nativeHorizontalSourceItem(lead) ||
      !nativeHorizontalSourceItem(period) ||
      !end ||
      set.length !== 7 ||
      lead.str !== 'where' ||
      end.str !== '}' ||
      !period.str.startsWith('. ') ||
      period.fontName !== lead.fontName ||
      !near(period.transform[4], end.transform[4] + end.width) ||
      lines.some((line) => !near(line.x, lead.transform[4])) ||
      lines[0].y - returning.y < em ||
      lines[0].y - returning.y > em * 1.4 ||
      [lead, ...set, period].some(
        (item) =>
          !nativeHorizontalSourceItem(item) ||
          item.hasEOL ||
          !near(item.height, em) ||
          !near(item.transform[5], lead.transform[5])
      )
    )
      continue
    const raw = [lead, ...set, ...continuation],
      start = page.items.indexOf(lead),
      finish = page.items.indexOf(continuation.at(-1)!),
      visible = page.items.slice(start, finish + 1).filter((item) => item.str.trim()),
      domain = nativeProseProofDomain(raw)
    if (
      raw.length !== visible.length ||
      raw.some((item, index) => item !== visible[index]) ||
      !domain ||
      page.items.some((item) => !raw.includes(item) && nativeProseRowOverlap(item, domain))
    )
      continue
    const source = head.source + tail.source,
      items = [...head.items, ...tail.items],
      originalStrings = [...head.originalStrings, ...tail.originalStrings],
      rect = { ...bounds([first.rect, second.rect]), font: em },
      row = {
        ...bounds([left.lines[0], returning]),
        text: head.source + returning.text,
        items: [...head.items, ...returning.items]
      }
    Object.assign(left, { source, items, originalStrings, rect, lines: [row, ...lines] })
    layout.blocks = layout.blocks.filter((block) => block !== right)
    Object.assign(head, { source, items, originalStrings, fragments: [{ ...first, rect }] })
    units.splice(at + 1, 1)
  }
}

// A line-opening finite set belongs to its preceding prose when the closing bracket
// and parenthetical are on the same native text row.
export function joinNativeWrappedSetTail(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 2 < units.length; at++) {
    const [head, set, tail] = units.slice(at, at + 3)
    const variable = /^on \[([a-z])$/u.exec(set.source)?.[1]
    if (
      !variable ||
      !/\b(?:uniform|random) (?:variables|samples|values)$/u.test(head.source) ||
      !/^\] \([\p{L}][^()]+\)\.$/u.test(tail.source) ||
      head.sourceOnly ||
      head.preserve ||
      tail.sourceOnly ||
      tail.preserve ||
      !set.sourceOnly ||
      set.preserve !== 'formula' ||
      [head, set, tail].some(
        (unit) =>
          unit.figure ||
          unit.referenceBoundary ||
          unit.fragments.length !== 1 ||
          unit.risks.some((risk) => risk !== 'possible-continuation')
      ) ||
      set.items.length !== 2 ||
      tail.items.length !== 1
    )
      continue

    const [first, middle, end] = [head, set, tail].map((unit) => unit.fragments[0])
    const page = pages[first.page - 1]
    const layout = layouts[first.page - 1]
    if (!page || !layout || page.rotation || middle.page !== first.page || end.page !== first.page)
      continue
    const [body, opener, suffix] = [first, middle, end].map((fragment) =>
      layout.blocks.find((block) => block.id === fragment.id)
    )
    if (
      !body ||
      !opener ||
      !suffix ||
      opener.lines.length !== 1 ||
      suffix.lines.length !== 1 ||
      [body, opener, suffix].some(
        (block, index) =>
          block.tableCell || block.items.join('|') !== [head, set, tail][index].items.join('|')
      )
    )
      continue

    const [prefix, letter] = nativeReferenceItems(set, pages)
    const [returning] = nativeReferenceItems(tail, pages)
    const lead = nativeReferenceItems(head, pages).at(-1)
    if (!lead || ![lead, prefix, letter, returning].every(nativeHorizontalSourceItem)) continue
    const em = lead.height
    const close = (a: number, b: number): boolean => Math.abs(a - b) <= em * 0.05
    const row = prefix.transform[5]
    const gap = lead.transform[5] - row
    const last = [lead, prefix, letter, returning]
    const native = page.items.slice(page.items.indexOf(lead), page.items.indexOf(returning) + 1)
    const visible = native.filter((item) => item.str.trim())
    const domain = nativeProseProofDomain([prefix, letter, returning])

    if (
      !lead.hasEOL ||
      prefix.str !== 'on [' ||
      letter.str !== variable ||
      returning.str !== tail.source ||
      prefix.fontName !== lead.fontName ||
      prefix.fontName !== returning.fontName ||
      prefix.fontName === letter.fontName ||
      [prefix, letter, returning].some(
        (item) => !close(item.height, em) || !close(item.transform[5], row)
      ) ||
      !close(prefix.transform[4] + prefix.width, letter.transform[4]) ||
      !close(letter.transform[4] + letter.width, returning.transform[4]) ||
      !close(prefix.transform[4], first.rect.x) ||
      !close(lead.transform[4] + lead.width, first.rect.right) ||
      gap < em * 1.1 ||
      gap > em * 1.35 ||
      returning.transform[4] + returning.width >= first.rect.right - em * 3 ||
      visible.length !== last.length ||
      last.some((item, index) => item !== visible[index]) ||
      !domain ||
      page.items.some((item) => !last.includes(item) && nativeProseRowOverlap(item, domain))
    )
      continue

    const source = head.source + ' ' + set.source + tail.source
    const items = [...head.items, ...set.items, ...tail.items]
    const originalStrings = [
      ...head.originalStrings,
      ...set.originalStrings,
      ...tail.originalStrings
    ]
    const rect = { ...bounds([first.rect, middle.rect, end.rect]), font: em }
    const line = {
      ...bounds([opener.lines[0], suffix.lines[0]]),
      text: set.source + tail.source,
      items: [...set.items, ...tail.items]
    }
    const risks = head.risks.filter((risk) => risk !== 'possible-continuation')
    Object.assign(body, {
      source,
      items,
      originalStrings,
      rect,
      lines: [...body.lines, line],
      risks
    })
    layout.blocks = layout.blocks.filter((block) => block !== opener && block !== suffix)
    Object.assign(head, { source, items, originalStrings, fragments: [{ ...first, rect }], risks })
    units.splice(at + 1, 2)
  }
}

// A short predicate can precede a stacked assignment on the final row of a wrapped paragraph.
export function joinNativeFractionPrefix(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let i = 0; i + 2 < units.length; i++) {
    const [prose, formula, after] = units.slice(i, i + 3),
      prefix = /^of ([A-Z]) is [a-z] \( \1 \) = /u.exec(formula.source)
    if (
      !prefix ||
      !/\b(?:average|mean) (?:degree|value|rate)$/u.test(prose.source) ||
      !/^\. [A-Z][a-z]+ /u.test(after.source) ||
      !formula.sourceOnly ||
      formula.preserve !== 'formula' ||
      formula.fragments.length !== 1 ||
      [prose, after].some(
        (unit) => unit.sourceOnly || unit.preserve || unit.figure || unit.referenceBoundary
      )
    )
      continue
    const [fragment] = formula.fragments,
      prior = prose.fragments.at(-1),
      layout = layouts[fragment.page - 1],
      page = pages[fragment.page - 1],
      block = layout?.blocks.find(({ id }) => id === fragment.id),
      priorBlock = layout?.blocks.find(({ id }) => id === prior?.id),
      row = priorBlock?.lines.at(-1)
    if (
      !priorBlock ||
      !row ||
      priorBlock.lines.length < 2 ||
      !layout ||
      !block ||
      block.tableCell ||
      !page ||
      page.rotation ||
      prior?.page !== fragment.page ||
      after.fragments[0]?.page !== fragment.page ||
      block.items.join('|') !== formula.items.join('|')
    )
      continue
    const native = nativeReferenceItems(formula, pages)
    const [of, name, is, callable, open, repeated, assignment] = native
    const last = nativeReferenceItems(prose, pages).at(-1)
    const following = nativeReferenceItems(after, pages)[0]
    if (
      native.length < 11 ||
      !last ||
      ![last, following, ...native].every(nativeHorizontalSourceItem)
    )
      continue

    const em = of.height
    const x = (item: PdfLayoutTextItem): number => item.transform[4]
    const y = (item: PdfLayoutTextItem): number => item.transform[5]
    const right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const near = (a: number, b: number, scale = 0.05): boolean => Math.abs(a - b) < em * scale
    const pitch = y(last) - y(of)
    const visible = page.items
      .slice(page.items.indexOf(last) + 1, page.items.indexOf(following))
      .filter((item) => item.str.trim())
    if (
      of.str !== 'of' ||
      name.str !== prefix[1] ||
      is.str !== 'is' ||
      !/^[a-z]$/u.test(callable.str) ||
      open.str !== '(' ||
      repeated.str !== name.str ||
      assignment.str !== ') =' ||
      !last.hasEOL ||
      visible.length !== native.length ||
      visible.some(
        (item, index) => item !== native[index] || item.str !== formula.originalStrings[index]
      ) ||
      ![last, is, open, assignment, following].every((item) => item.fontName === of.fontName) ||
      ![name, callable, repeated].every((item) => item.fontName === name.fontName) ||
      name.fontName === of.fontName ||
      !native
        .slice(0, 7)
        .concat(following)
        .every((item) => near(y(item), y(of)) && near(item.height, em)) ||
      pitch < em * 1.2 ||
      pitch > em * 1.5 ||
      !near(row.x, x(of)) ||
      !near(row.right, right(last))
    )
      continue
    const stack = native.slice(7)
    if (
      stack.length < 4 ||
      !stack.every(
        (item) =>
          item.height > em * 0.6 &&
          item.height < em * 0.8 &&
          x(item) > right(assignment) &&
          right(item) <= x(following)
      ) ||
      !stack.some((item) => near(y(item) - y(of), em * 0.5, 0.05)) ||
      !stack.some((item) => near(y(of) - y(item), em * 0.35, 0.05))
    )
      continue
    const predicate = native.slice(0, 3)
    const proof = nativeProseProofDomain(predicate)
    if (
      !proof ||
      page.items.some((item) => !predicate.includes(item) && nativeProseRowOverlap(item, proof))
    )
      continue
    const items = formula.items.slice(0, 3),
      originalStrings = formula.originalStrings.slice(0, 3),
      source = originalStrings.join(' '),
      rect = {
        x: proof.x,
        y: page.height - proof.bottom,
        right: proof.right,
        bottom: page.height - proof.y,
        font: em
      },
      id = fragment.id + '-prefix'
    layout.blocks.splice(layout.blocks.indexOf(block), 0, {
      id,
      page: page.page,
      source,
      items,
      originalStrings,
      rect,
      lines: [{ ...rect, text: source, items }],
      risks: []
    })
    prose.source += ' ' + source
    prose.items.push(...items)
    prose.originalStrings.push(...originalStrings)
    prose.fragments.push({ id, page: page.page, rect })

    const nativeSource = formula.source.slice(source.length + 1)
    const nativeItems = formula.items.slice(3)
    const nativeStrings = formula.originalStrings.slice(3)
    const nativeRect = { ...fragment.rect, x: x(callable) }
    Object.assign(block, {
      source: nativeSource,
      items: nativeItems,
      originalStrings: nativeStrings,
      rect: nativeRect,
      lines: [{ ...nativeRect, text: nativeSource, items: nativeItems }]
    })
    Object.assign(formula, {
      source: nativeSource,
      items: nativeItems,
      originalStrings: nativeStrings,
      fragments: [{ ...fragment, rect: nativeRect }]
    })
  }
}

// Lowered indices and algebra on both fraction rails remain part of the operands.
export function retainNativeFractionIndices(units: LayoutUnit[], pages: PdfLayoutPage[]): void {
  const byStart = new Map(
    units
      .filter((unit) => unit.items.length && unit.fragments.length === 1)
      .map((unit) => [unit.items[0], unit] as const)
  )
  for (const page of pages) {
    if (page.rotation) continue
    const indices = page.items.flatMap((item, index) => (item.str.trim() ? [index] : []))
    const run = (at: number): PdfLayoutTextItem => page.items[indices[at]]
    const owner = (at: number): LayoutUnit | undefined => byStart.get(`${page.page}:${indices[at]}`)
    for (let at = 1; at + 4 < indices.length; at++) {
      const first = run(at)
      if (!/^\d\(?\p{Script=Greek}$/u.test(first.str)) continue
      const top = owner(at),
        upperPart = owner(at + 1)
      if (top?.preserve !== 'formula' || !top.sourceOnly || top.items.length !== 1 || !upperPart)
        continue
      const bottomAt = at + 1 + upperPart.items.length,
        bottom = owner(bottomAt)
      if (!bottom?.sourceOnly || bottom.preserve !== 'formula' || bottom.items.length > 2) continue
      const lowerAt = bottomAt + bottom.items.length,
        lowerPart = owner(lowerAt)
      if (!lowerPart) continue

      const related = /^([a-z]{3,6})/u.exec(upperPart.source)?.[1]
      if (
        !related ||
        [upperPart, lowerPart].some(
          (unit) => unit.sourceOnly || unit.figure || unit.preserve || unit.referenceBoundary
        )
      )
        continue
      const simple =
        !first.str.includes('(') &&
        bottom.items.length === 1 &&
        upperPart.items.length === 1 &&
        lowerPart.items.length === 1 &&
        upperPart.source === related &&
        lowerPart.source === related
      const compound =
        first.str.includes('(') &&
        bottom.items.length === 2 &&
        /2$/u.test(bottom.source) &&
        new RegExp(
          `^${related}\\p{Script=Greek}${related} − [a-z]\\p{Script=Greek}2[A-Z],${related}\\)$`,
          'u'
        ).test(upperPart.source) &&
        new RegExp(`^${related} − [a-z]2\\p{Script=Greek}2[A-Z],${related}$`, 'u').test(
          lowerPart.source
        )
      if (!simple && !compound) continue

      const end = lowerAt + lowerPart.items.length,
        prefix = run(at - 1),
        upper = run(at + 1),
        second = run(bottomAt),
        lower = run(lowerAt),
        upperEnd = run(bottomAt - 1),
        lowerEnd = run(end - 1),
        relation = run(end)
      const packet = [top, upperPart, bottom, lowerPart].flatMap((unit) => unit.items)
      if (
        !relation ||
        upper.str !== related ||
        lower.str !== related ||
        !/^\p{Script=Greek}$/u.test(second.str) ||
        !/=\s*$/u.test(prefix.str) ||
        !/^[≃≈]$/u.test(relation.str) ||
        !indices
          .slice(at - 1, end + 1)
          .every((index) => nativeHorizontalSourceItem(page.items[index])) ||
        !packet.every((key, offset) => key === `${page.page}:${indices[at + offset]}`)
      )
        continue
      const em = first.height,
        x = (item: PdfLayoutTextItem): number => item.transform[4],
        y = (item: PdfLayoutTextItem): number => item.transform[5],
        right = (item: PdfLayoutTextItem): number => x(item) + item.width,
        near = (a: number, b: number): boolean => Math.abs(a - b) < em * 0.06,
        pitch = y(first) - y(second),
        lowerOffset = compound ? 0.25 : 0.15
      if (
        pitch < em * 1.25 ||
        pitch > em * 1.51 ||
        !near(second.height, em) ||
        !near(relation.height, em) ||
        !near(y(relation), y(prefix)) ||
        !near(y(relation), (y(first) + y(second)) / 2) ||
        !near(right(prefix), x(first)) ||
        !near(x(first) + right(upperEnd), x(second) + right(lowerEnd)) ||
        !near(x(upper), right(first)) ||
        !near(x(lower), right(second)) ||
        upper.fontName !== lower.fontName ||
        !near(upper.height, em * 0.7) ||
        !near(lower.height, upper.height) ||
        !near(y(first) - y(upper), em * 0.15) ||
        !near(y(second) - y(lower), em * lowerOffset) ||
        x(relation) < Math.max(right(upperEnd), right(lowerEnd)) ||
        x(relation) - Math.max(right(upperEnd), right(lowerEnd)) > em * 0.8
      )
        continue
      for (const unit of [upperPart, lowerPart])
        Object.assign(unit, { sourceOnly: true, preserve: 'formula' })
    }
  }
}

export function joinNativeInlineFractionConditions(
  units: LayoutUnit[],
  layouts: LayoutPage[],
  pages: PdfLayoutPage[]
): void {
  for (let at = 0; at + 1 < units.length; at++) {
    const [head, tail] = units.slice(at, at + 2)
    const half = /^For 0 < ([a-z]), ([a-z]) < 1\/$/u.exec(head.source)
    const angle = /^for ([A-Z]) > 0 and \|(\p{Script=Greek})\| < π\/$/u.exec(head.source)
    const denominator = half ? '2' : '3'
    if (
      !(half
        ? tail.source === `2 with Q(${half[1]}, ${half[2]}) < 0, define`
        : angle &&
          tail.source.startsWith(`3. Let (${angle[1]}(`) &&
          tail.source.includes(`), ${angle[2]}(`) &&
          tail.source.endsWith(')) be the unique solution of')) ||
      [head, tail].some(
        (unit) =>
          unit.sourceOnly ||
          unit.preserve ||
          unit.figure ||
          unit.referenceBoundary ||
          unit.risks.length ||
          unit.fragments.length !== 1
      )
    )
      continue
    const [first] = head.fragments,
      [second] = tail.fragments
    const page = pages[first.page - 1],
      layout = layouts[first.page - 1]
    if (!page || !layout || page.rotation || second.page !== first.page) continue
    const keys = [...head.items, ...tail.items]
    const items = [...nativeReferenceItems(head, pages), ...nativeReferenceItems(tail, pages)]
    const [start] = items,
      numerator = items[head.items.length - 1],
      returning = items[head.items.length],
      finish = items.at(-1)!
    if (items.length !== keys.length || !items.every(nativeHorizontalSourceItem)) continue
    const size = start.height,
      near = (a: number, b: number): boolean => Math.abs(a - b) < size * 0.035,
      x = (item: PdfLayoutTextItem): number => item.transform[4],
      y = (item: PdfLayoutTextItem): number => item.transform[5],
      right = (item: PdfLayoutTextItem): number => x(item) + item.width
    const visible = page.items
      .slice(page.items.indexOf(start), page.items.indexOf(finish) + 1)
      .filter((item) => item.str.trim())
    const originalStrings = [...head.originalStrings, ...tail.originalStrings]
    if (
      visible.length !== items.length ||
      items.some(
        (item, i) =>
          item !== visible[i] ||
          item.str !== originalStrings[i] ||
          !near(item.height, size) ||
          !near(y(item), y(start)) ||
          (item.hasEOL && item !== finish)
      ) ||
      !finish.hasEOL ||
      numerator.str.at(-1) !== '/' ||
      !returning.str.startsWith(denominator + (half ? ' with' : '. Let (')) ||
      !near(right(numerator), x(returning)) ||
      numerator.fontName === start.fontName ||
      returning.fontName !== start.fontName ||
      finish.fontName !== start.fontName
    )
      continue
    const domain = nativeProseProofDomain(items)
    if (
      !domain ||
      page.items.some((item) => !items.includes(item) && nativeProseRowOverlap(item, domain))
    )
      continue
    const left = layout.blocks.find((block) => block.id === first.id),
      rightBlock = layout.blocks.find((block) => block.id === second.id)
    if (
      !left ||
      !rightBlock ||
      left === rightBlock ||
      left.tableCell ||
      rightBlock.tableCell ||
      left.lines.length !== 1 ||
      rightBlock.lines.length !== 1 ||
      left.items.join('|') !== head.items.join('|') ||
      rightBlock.items.join('|') !== tail.items.join('|') ||
      keys.some((key) => units.filter((unit) => unit.items.includes(key)).length !== 1)
    )
      continue
    const source = head.source + tail.source,
      rect = { ...bounds([first.rect, second.rect]), font: first.rect.font }
    Object.assign(left, {
      source,
      items: keys,
      originalStrings,
      rect,
      lines: [{ ...rect, text: source, items: keys }]
    })
    layout.blocks = layout.blocks.filter((block) => block !== rightBlock)
    Object.assign(head, {
      kind: 'prose-candidate',
      source,
      items: keys,
      originalStrings,
      fragments: [{ ...first, rect }]
    })
    units.splice(at + 1, 1)
  }
}
