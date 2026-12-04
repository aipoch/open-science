// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { intersectionArea as intersect } from '../../../shared/geometry.mjs'
import { joinHorizontalTableRules } from '../../../shared/table-rules.mjs'
import { proveCaptionedNativeDefinitionFrame } from '../../evidence.mjs'
import { nativeRecordFrame } from './shared.mjs'

// Wide native tables can lose their last record when the detector closes at
// the second-to-last baseline. A complete numeric source row followed by one
// full-width native closing rule is sufficient to extend the crop. Requiring
// many columns and rejecting prose keeps this from absorbing the next block.
// Recover two consecutive numeric records only when a native stub separator
// continues through both baselines. The first missing record must cross the
// detector edge; a detached table or paragraph below it cannot extend the crop.
export function recoverSeparatedTerminalRecordsCrop(table, pageItems, rules, captions = []) {
  const crop = table?.cropRect
  const columns = table?.structure?.objects
    ?.filter((object) => object.label === 'table column')
    .sort((a, b) => a.rect[0] - b.rect[0])
  if (!crop || !columns || columns.length < 4 || columns.length > 10) return
  const heights = pageItems
    .filter(
      (i) =>
        i.horizontal &&
        i.rect[0] >= crop[0] &&
        i.rect[2] <= crop[2] &&
        i.rect[1] >= crop[1] &&
        i.rect[1] < crop[3]
    )
    .map((i) => i.height)
    .sort((a, b) => a - b)
  const height = heights[Math.floor(heights.length / 2)]
  if (!(height > 0)) return
  const cuts = [
    crop[0],
    ...columns.slice(1).map((column, n) => crop[0] + (columns[n].rect[2] + column.rect[0]) / 2),
    crop[2]
  ]
  const source = pageItems
    .filter(
      (i) =>
        i.horizontal &&
        i.text.trim() &&
        i.rect[0] >= crop[0] &&
        i.rect[2] <= crop[2] &&
        i.rect[1] >= crop[3] - height * 2 &&
        i.rect[3] <= crop[3] + height * 3
    )
    .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])
  const groups = []
  for (const item of source) {
    const previous = groups.at(-1)
    if (previous && Math.abs(previous[0].baseline - item.baseline) <= height * 0.2)
      previous.push(item)
    else groups.push([item])
  }
  const complete = groups.filter(
    (group) =>
      group.length === columns.length &&
      group.every(
        (i, n) =>
          i.rect[0] >= cuts[n] &&
          i.rect[2] <= cuts[n + 1] &&
          Math.abs(i.height - height) <= height * 0.2
      ) &&
      /^[-+]?\s*\p{L}[^.;:]{0,80}$/u.test(group[0].text.trim()) &&
      group.slice(1).every((i) => /^[−+-]?\d+(?:\.\d+)?%?$/.test(i.text.trim()))
  )
  const tails = complete.filter((group) => group[0].rect[3] > crop[3])
  if (tails.length !== 2 || tails[0][0].rect[1] >= crop[3] || tails[1][0].rect[1] <= crop[3]) return
  const peer = complete.find((group) => group[0].rect[3] <= crop[3])
  if (!peer) return
  const ordered = [peer, ...tails]
  const gaps = ordered.slice(1).map((group, n) => group[0].baseline - ordered[n][0].baseline)
  if (
    gaps.some((gap) => gap < height * 0.8 || gap > height * 1.6) ||
    Math.abs(gaps[0] - gaps[1]) > height * 0.2
  )
    return
  const bottom = Math.max(...tails[1].map((i) => i.rect[3]))
  // The same ruled stub boundary must enclose each new record, including
  // the glyph baseline; short unrelated decoration is insufficient.
  const separator = cuts[1]
  if (
    !ordered.every((group) =>
      rules.some(
        (r) =>
          r[0] === r[2] &&
          Math.abs(r[0] - separator) < height * 0.5 &&
          r[1] <= group[0].rect[1] + height * 0.25 &&
          r[3] >= group[0].rect[3]
      )
    )
  )
    return
  const endingEdges = rules
    .filter(
      (r) =>
        r[0] === r[2] &&
        Math.abs(r[0] - separator) < height * 0.5 &&
        r[1] <= tails[1][0].rect[1] + height * 0.25 &&
        r[3] >= bottom &&
        r[3] - bottom <= height * 0.75
    )
    .map((r) => r[3])
  const inkBottom = Math.max(bottom + height * 0.35, ...endingEdges) + Math.min(1.5, height * 0.2)
  if (
    captions.some(
      (caption) =>
        caption.rect && intersect(caption.rect, [crop[0], crop[3], crop[2], inkBottom]) > 0
    )
  )
    return
  return [crop[0], crop[1], crop[2], inkBottom]
}

// A rotated detector can stop inside the final native ruled lane and omit
// its column prediction entirely. Repeated paired side strokes, a closing
// rule and one scalar per body baseline establish this additional column.
export function recoverRuledTerminalColumn(table, pageItems, rules, captions = []) {
  const crop = table?.cropRect
  const columns = table?.structure?.objects
    ?.filter((o) => o.label === 'table column')
    .sort((a, b) => a.rect[0] - b.rect[0])
  if (!crop || !columns || columns.length < 3 || !Array.isArray(rules)) return
  const heights = pageItems
    .filter(
      (i) =>
        i.horizontal &&
        i.rect[1] >= crop[1] &&
        i.rect[3] <= crop[3] &&
        i.rect[0] >= crop[0] &&
        i.rect[2] <= crop[2]
    )
    .map((i) => i.height)
    .sort((a, b) => a - b)
  const height = heights[Math.floor(heights.length / 2)]
  if (!(height > 0)) return
  const sides = rules.filter(
    (r) =>
      r[0] === r[2] &&
      r[1] >= crop[1] - height &&
      r[3] <= crop[3] + height &&
      r[3] - r[1] >= height * 0.8
  )
  const outerXs = [
    ...new Set(sides.filter((r) => r[0] > crop[2] && r[0] - crop[2] <= height * 3).map((r) => r[0]))
  ]
  const plans = []
  for (const right of outerXs) {
    const rightSides = sides.filter((r) => Math.abs(r[0] - right) < 0.1)
    if (rightSides.length < 4) continue
    const lefts = [
      ...new Set(
        sides
          .filter(
            (r) =>
              r[0] < crop[2] &&
              crop[2] - r[0] <= height * 3 &&
              Math.abs(r[0] - (crop[0] + columns.at(-1).rect[2])) <= height
          )
          .map((r) => r[0])
      )
    ]
    for (const left of lefts) {
      if (right - left < height * 1.5 || right - left > height * 6) continue
      const paired = rightSides.filter((r) =>
        sides.some(
          (s) =>
            Math.abs(s[0] - left) < 0.1 &&
            Math.abs(s[1] - r[1]) < 0.1 &&
            Math.abs(s[3] - r[3]) < 0.1
        )
      )
      if (paired.length < 4) continue
      const lane = pageItems
        .filter(
          (i) =>
            i.horizontal &&
            i.text.trim() &&
            i.rect[0] >= left &&
            i.rect[2] <= right &&
            i.rect[1] >= crop[1] &&
            i.rect[3] <= crop[3]
        )
        .sort((a, b) => a.baseline - b.baseline)
      const values = lane.filter((i) =>
        /^(?:[−+-]?\d+(?:\.\d+)?%?|[−+-]?inf|[-–—])$/i.test(i.text.trim())
      )
      const header = lane.filter(
        (i) =>
          !values.includes(i) &&
          /^[\p{L}\p{N}][\p{L}\p{N} .%/-]{0,20}$/u.test(i.text.trim()) &&
          /\p{L}/u.test(i.text)
      )
      const finiteValues = values.filter((i) => /^[−+-]?\d+(?:\.\d+)?%?$/.test(i.text.trim()))
      if (
        header.length !== 1 ||
        finiteValues.length < 3 ||
        lane.length !== header.length + values.length ||
        header[0].baseline >= values[0].rect[1]
      )
        continue
      if (
        values.some(
          (i, n) =>
            n &&
            (i.baseline - values[n - 1].baseline < height * 0.65 ||
              i.baseline - values[n - 1].baseline > height * 1.8)
        )
      )
        continue
      if (
        !lane.every((i) =>
          paired.some((r) => i.baseline >= r[1] - height * 0.3 && i.baseline <= r[3] + height * 0.3)
        )
      )
        continue
      const lastBottom = Math.max(...values.map((i) => i.rect[3]))
      const closing = joinHorizontalTableRules(rules).some(
        (r) =>
          r[0] <= crop[0] + height &&
          Math.abs(r[2] - right) < height * 0.2 &&
          r[1] >= lastBottom &&
          r[1] - lastBottom <= height &&
          crop[3] - r[1] <= height * 2
      )
      if (
        !closing ||
        captions.some((c) => c.rect && intersect(c.rect, [left, crop[1], right, crop[3]]) > 0)
      )
        continue
      plans.push({
        cropRect: [crop[0], crop[1], right + Math.min(1.5, height * 0.2), crop[3]],
        left,
        right
      })
    }
  }
  if (plans.length === 1) return plans[0]
}

export function recoverWideTableBottomCrop(table, pageItems, rules) {
  const crop = table?.cropRect
  const columns = table?.structure?.objects
    ?.filter((object) => object.label === 'table column')
    .sort((a, b) => a.rect[0] - b.rect[0])
  if (!crop || !columns || columns.length < 8) return
  const widths = crop[2] - crop[0]
  const heights = pageItems
    .map((item) => item.height)
    .filter((height) => Number.isFinite(height) && height > 0)
    .sort((a, b) => a - b)
  const height = heights[Math.floor(heights.length / 2)]
  if (!(height > 0) || widths <= 0) return
  const candidates = pageItems.filter(
    (item) =>
      item.horizontal &&
      item.rect[0] < crop[2] + height &&
      item.rect[2] > crop[0] - height &&
      item.rect[1] >= crop[3] - height * 0.35 &&
      item.rect[1] <= crop[3] + height * 4 &&
      item.rect[3] > crop[3] - height * 0.1
  )
  const groups = []
  for (const item of candidates.sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
    const group = groups.at(-1)
    if (group && Math.abs(group[0].baseline - item.baseline) <= height * 0.3) group.push(item)
    else groups.push([item])
  }
  const complete = groups
    .map((group) => ({
      group,
      numeric: group.filter((item) => /\d/u.test(item.text)).length,
      left: Math.min(...group.map((item) => item.rect[0])),
      right: Math.max(...group.map((item) => item.rect[2])),
      bottom: Math.max(...group.map((item) => item.rect[3]))
    }))
    .filter(
      ({ group, numeric, left, right }) =>
        numeric >= Math.max(4, Math.ceil(columns.length * 0.5)) &&
        right - left >= widths * 0.7 &&
        group.length >= Math.max(5, Math.ceil(columns.length * 0.6))
    )
  if (!complete.length) return
  const last = complete.at(-1)
  const closing = joinHorizontalTableRules(rules)
    .filter(
      (rule) =>
        rule[1] > last.bottom &&
        rule[1] - last.bottom <= height * 1.8 &&
        rule[0] <= crop[0] + height &&
        rule[2] >= crop[2] - height &&
        rule[2] - rule[0] >= widths * 0.8
    )
    .sort((a, b) => a[1] - b[1])[0]
  // Some PDFs place the closing rule after the detector crop, so the rule
  // never reaches the source-rule list.  A complete, numeric terminal row
  // immediately below the crop is still safe to include: require a wide
  // table, coverage across most columns, and a short record-like line so a
  // neighboring prose paragraph cannot expand the table.
  if (!closing) {
    const extension = last.bottom - crop[3]
    const text = last.group.map((item) => item.text).join(' ')
    const letters = (text.match(/\p{L}/gu) ?? []).length
    if (
      extension > 0 &&
      extension <= height * 1.6 &&
      last.group.length >= Math.max(6, Math.ceil(columns.length * 0.7)) &&
      last.numeric >= Math.max(4, Math.ceil(columns.length * 0.5)) &&
      letters <= 60
    )
      return [crop[0], crop[1], crop[2], last.bottom + Math.min(1.5, height * 0.2)]
    return
  }
  const between = pageItems.filter(
    (item) =>
      item.horizontal &&
      item.rect[1] >= crop[3] - height * 0.2 &&
      item.rect[3] <= closing[1] + height * 0.1 &&
      item.rect[0] < crop[2] &&
      item.rect[2] > crop[0] &&
      !last.group.includes(item)
  )
  if (
    between.some((item) => /\p{L}{4}/u.test(item.text) && !/^[A-Za-z]+[-/]?\d*$/u.test(item.text))
  )
    return
  const bottom = Math.min(closing[1] + 1.5, Math.max(crop[3], closing[1] + height * 0.35))
  return bottom > crop[3] ? [crop[0], crop[1], crop[2], bottom] : undefined
}

// A narrow source-text table can lose only the bottom of its final row when
// the detector closes a few pixels early.  Extend the crop only when the
// terminal row is explicitly represented in every predicted column; this
// preserves the grid and cell semantics while recovering the missing ink.
export function recoverCompleteTerminalSourceRowCrop(table, pageItems) {
  const crop = table?.cropRect
  const rows = table?.rows
  const cells = table?.cells
  const columns = table?.structure?.objects?.filter((object) => object.label === 'table column')
  if (!crop || !columns?.length) return
  if (!Array.isArray(rows) || !Array.isArray(cells)) {
    const width = crop[2] - crop[0]
    const height = crop[3] - crop[1]
    if (!(width > 0 && height > 0)) return
    const absoluteColumns = columns.map((column) => [
      column.rect[0] + crop[0],
      column.rect[1] + crop[1],
      column.rect[2] + crop[0],
      column.rect[3] + crop[1]
    ])
    const heights = (pageItems ?? [])
      .map((item) => item.height)
      .filter((value) => Number.isFinite(value) && value > 0)
      .sort((a, b) => a - b)
    const lineHeight = heights[Math.floor(heights.length / 2)]
    if (!(lineHeight > 0)) return
    const source = (pageItems ?? []).filter(
      (item) =>
        item.horizontal &&
        item.rect[1] < crop[3] + lineHeight * 1.6 &&
        item.rect[3] > crop[3] - lineHeight * 0.4 &&
        item.rect[0] < crop[2] &&
        item.rect[2] > crop[0] &&
        item.text.trim()
    )
    const groups = []
    const baselineOf = (item) => (Number.isFinite(item.baseline) ? item.baseline : item.rect[3])
    for (const item of source.sort(
      (a, b) => baselineOf(a) - baselineOf(b) || a.rect[0] - b.rect[0]
    )) {
      const group = groups.at(-1)
      if (group && Math.abs(baselineOf(group[0]) - baselineOf(item)) <= lineHeight * 0.35)
        group.push(item)
      else groups.push([item])
    }
    const terminal = groups
      .filter((group) => group.some((item) => item.rect[3] > crop[3] + 0.5))
      .at(-1)
    if (!terminal || terminal.length < Math.max(5, Math.ceil(absoluteColumns.length * 0.7))) return
    const numeric = terminal.filter((item) => /\d/.test(item.text)).length
    if (numeric < Math.max(4, Math.ceil(absoluteColumns.length * 0.5))) return
    if (
      absoluteColumns.some(
        (column) => !terminal.some((item) => item.rect[0] < column[2] && item.rect[2] > column[0])
      )
    )
      return
    const bottom = Math.max(...terminal.map((item) => item.rect[3]))
    if (bottom - crop[3] > lineHeight * 1.4) return
    return [crop[0], crop[1], crop[2], bottom + Math.min(1.5, lineHeight * 0.2)]
  }
  const lastRow = rows.at(-1)
  const rowIndex = (table.grid?.length ?? 0) - 1
  if (!lastRow || lastRow.origin !== 'source-text' || rowIndex < 0) return
  if (!(lastRow.rect?.[3] > crop[3] + 0.5) || lastRow.rect[1] >= crop[3]) return
  const terminalCells = cells.filter((cell) => cell.row === rowIndex)
  if (
    terminalCells.length < columns.length ||
    terminalCells.some((cell) => !cell.sourceRects?.length)
  )
    return
  const rowItems = (pageItems ?? []).filter(
    (item) =>
      item.horizontal &&
      item.rect[1] < lastRow.rect[3] + 0.5 &&
      item.rect[3] > lastRow.rect[1] - 0.5 &&
      item.rect[0] < crop[2] &&
      item.rect[2] > crop[0]
  )
  if (!rowItems.length) return
  const coveredColumns = columns.filter((column) =>
    rowItems.some((item) => item.rect[0] < column.rect[2] && item.rect[2] > column.rect[0])
  )
  if (coveredColumns.length < columns.length) return
  const heights = rowItems
    .map((item) => item.height)
    .filter((height) => Number.isFinite(height) && height > 0)
  heights.sort((a, b) => a - b)
  const height = heights[Math.floor(heights.length / 2)]
  if (!(height > 0) || lastRow.rect[3] - crop[3] > height * 1.4) return
  return [crop[0], crop[1], crop[2], lastRow.rect[3] + Math.min(1.5, height * 0.2)]
}

// A detector crop can include the first line of the paragraph following a
// ruled table.  Trim only when the final full-width horizontal rule is an
// explicit native boundary and there is source ink for at least two complete
// baselines above it.  The last rule is selected so an interior separator
// cannot shorten a table; no prose heuristics are used to extend the crop.
export function recoverRuledBottomBoundaryCrop(table, pageItems, rules) {
  const crop = table?.cropRect
  if (!crop || !Array.isArray(pageItems) || !Array.isArray(rules)) return
  const width = crop[2] - crop[0]
  if (!(width > 0)) return
  const horizontal = joinHorizontalTableRules(rules)
    .filter(
      (rule) =>
        rule[1] === rule[3] &&
        rule[1] > crop[1] &&
        rule[1] <= crop[3] &&
        rule[0] <= crop[0] + 10 &&
        rule[2] >= crop[2] - 10 &&
        rule[2] - rule[0] >= width * 0.9
    )
    .sort((a, b) => b[1] - a[1])
  if (!horizontal.length) return
  const heights = pageItems
    .map((item) => item.height)
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((a, b) => a - b)
  const height = heights[Math.floor(heights.length / 2)]
  if (!(height > 0)) return
  const columnRects = (table.structure?.objects ?? [])
    .filter((object) => object.label === 'table column' && Array.isArray(object.rect))
    .map((object) => [
      object.rect[0] + crop[0],
      object.rect[1] + crop[1],
      object.rect[2] + crop[0],
      object.rect[3] + crop[1]
    ])
  for (const boundary of horizontal) {
    if (crop[3] - boundary[1] > height * 2.2) continue
    if (
      pageItems.some(
        (item) =>
          item.horizontal &&
          item.rect[1] < boundary[1] &&
          item.rect[3] > crop[3] &&
          item.rect[0] < crop[2] &&
          item.rect[2] > crop[0]
      )
    )
      continue
    const following = pageItems.filter(
      (item) =>
        item.horizontal &&
        item.rect[1] >= boundary[1] - height * 0.05 &&
        item.rect[3] <= crop[3] + height * 0.1 &&
        item.rect[0] >= crop[0] - height &&
        item.rect[2] <= crop[2] + height
    )
    const proseLines = []
    for (const item of following.sort((a, b) => a.baseline - b.baseline)) {
      const line = proseLines.at(-1)
      if (line && Math.abs(line.baseline - item.baseline) <= height * 0.4) line.items.push(item)
      else proseLines.push({ baseline: item.baseline, items: [item] })
    }
    const followingProse = proseLines.some(({ items: line }) => {
      const text = line.map((item) => item.text).join(' ')
      const letters = (text.match(/\p{L}/gu) ?? []).length
      return (
        line.length >= 6 &&
        letters >= 20 &&
        /\p{L}{4}/u.test(text) &&
        !/^[-+−]?\d[\d.,()%\s-]*$/u.test(text)
      )
    })
    if (!followingProse) continue
    const alignedDataRow =
      columnRects.length >= 3 &&
      proseLines.some(({ items: line }) => {
        const occupied = new Set(
          line
            .map((item) =>
              columnRects.findIndex(
                (column) =>
                  item.rect[0] >= column[0] - height * 0.25 &&
                  item.rect[2] <= column[2] + height * 0.25
              )
            )
            .filter((column) => column >= 0)
        )
        return occupied.size >= Math.max(3, columnRects.length - 1)
      })
    if (alignedDataRow) continue
    const body = pageItems.filter(
      (item) =>
        item.horizontal &&
        item.rect[0] >= crop[0] - height &&
        item.rect[2] <= crop[2] + height &&
        item.rect[3] <= boundary[1] + height * 0.15
    )
    const baselines = []
    for (const item of body.sort((a, b) => a.baseline - b.baseline)) {
      const prior = baselines.at(-1)
      if (!prior || Math.abs(prior - item.baseline) > height * 0.4) baselines.push(item.baseline)
    }
    if (baselines.length < 2) continue
    const bottom = boundary[1] + Math.min(2, height * 0.2)
    if (bottom >= crop[3] - height * 0.2) return
    return [crop[0], crop[1], crop[2], bottom]
  }
}

export function recoverNativeParameterDefinitionRecords(table, items, captions, rules) {
  const proofs = captions
    .map((caption) => proveCaptionedNativeDefinitionFrame(table, caption, items, rules))
    .filter((proof) => proof?.kind === 'native-parameter-records')
  if (proofs.length !== 1) return
  const proof = proofs[0]
  if (
    new Set(proof.bodyRecords.flat()).size !== proof.sourceTokens.length ||
    proof.bodyRecords.flat().length !== proof.sourceTokens.length
  )
    return
  return {
    cuts: [...proof.columns.map((c) => c[0]), proof.columns.at(-1)[2]],
    groups: proof.bodyRecords,
    rowRects: proof.rows,
    consumed: proof.sourceTokens,
    cropRect: proof.cropRect,
    repair: 'native-captioned-parameter-records-recovered'
  }
}

export function recoverNativeWrappedFieldRecords(table, items, rules) {
  const proof = nativeRecordFrame(table, items, rules)
  if (!proof || proof.full.length !== 3) return
  const { frame, full, h, owned } = proof
  const header = owned.filter((i) => i.rect[3] < full[1][1]).sort((a, b) => a.rect[0] - b.rect[0])
  if (header.length !== 2 || header[0].text !== 'Source parameter' || header[1].text !== 'Value')
    return
  const start = header[1].rect[0],
    left = header[0].rect[0]
  const body = owned.filter((i) => !header.includes(i))
  const labels = body
    .filter(
      (i) => i.rect[0] < start - h && Math.abs(i.rect[0] - left) < h * 0.25 && i.height >= h * 0.8
    )
    .sort((a, b) => a.baseline - b.baseline)
  const anchors = labels.filter((label) =>
    body.some(
      (i) => i.rect[0] >= start - h * 0.25 && Math.abs(i.baseline - label.baseline) < h * 0.25
    )
  )
  if (anchors.length < 6 || anchors.length === labels.length) return
  const lastLeft = Math.max(
    ...body.filter((i) => i.rect[2] < start - h * 0.25).map((i) => i.rect[2])
  )
  const cuts = [frame[0] - 0.5, (lastLeft + start) / 2, frame[2] + 0.5]
  const groups = [header]
  const bands = anchors.map((a, n) => [
    n ? a.baseline - h * 0.4 : full[1][1],
    n + 1 < anchors.length ? anchors[n + 1].baseline - h * 0.4 : frame[3]
  ])
  for (let n = 0; n < anchors.length; n++) {
    const g = body.filter((i) => {
      const nativeLine =
        i.height < h * 0.8
          ? body
              .filter((a) => a.height >= h * 0.8 && Math.abs(a.baseline - i.baseline) < h * 0.7)
              .sort(
                (a, b) => Math.abs(a.baseline - i.baseline) - Math.abs(b.baseline - i.baseline)
              )[0]
          : undefined
      const y = nativeLine?.baseline ?? i.baseline
      return y >= bands[n][0] && y < bands[n][1]
    })
    if (!g.includes(anchors[n]) || g.filter((i) => i.rect[0] >= cuts[1]).length === 0) return
    // A left-only continuation belongs to the preceding witnessed field, not
    // the midpoint of an empty predicted row.
    const tails = labels.filter(
      (l) =>
        !anchors.includes(l) &&
        l.baseline > anchors[n].baseline &&
        (!anchors[n + 1] || l.baseline < anchors[n + 1].baseline)
    )
    for (const tail of tails) {
      for (const i of body.filter(
        (t) => t.rect[2] < cuts[1] && Math.abs(t.baseline - tail.baseline) < h * 0.25
      )) {
        if (!g.includes(i)) g.push(i)
      }
    }
    groups.push(g)
  }
  const selected = groups.slice(1).flat()
  if (new Set(selected).size !== body.length || selected.length !== body.length) return
  if (groups.slice(1).some((g) => g.some((i) => i.rect[0] < cuts[1] && i.rect[2] > cuts[1]))) return
  return {
    cuts,
    groups,
    consumed: owned,
    cropRect: [
      Math.min(table.cropRect[0], frame[0] - 0.5),
      table.cropRect[1],
      Math.max(table.cropRect[2], frame[2] + 0.5),
      frame[3] + 0.5
    ],
    repair: 'native-wrapped-field-records-recovered'
  }
}
