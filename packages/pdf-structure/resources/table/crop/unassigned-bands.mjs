/* eslint-disable @typescript-eslint/explicit-function-return-type */
function unassignedSourceBands(items, cells, unassigned) {
  const key = (rect) => rect.join(',')
  const claimed = new Set(cells.flatMap((cell) => (cell.sourceRects ?? []).map(key)))
  const counts = new Map()
  for (const text of unassigned) counts.set(text, (counts.get(text) ?? 0) + 1)
  const free = items.filter((item) => counts.has(item.text) && !claimed.has(key(item.rect)))
  const occurrences = new Map()
  for (const item of free) occurrences.set(item.text, (occurrences.get(item.text) ?? 0) + 1)
  const candidates = free
    .filter(
      (item) =>
        item.horizontal && item.text.trim() && counts.get(item.text) === occurrences.get(item.text)
    )
    .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])
  const bands = []
  for (const item of candidates) {
    const previous = bands.at(-1)
    if (previous && Math.abs(previous[0].baseline - item.baseline) <= item.height * 0.3)
      previous.push(item)
    else bands.push([item])
  }
  return bands
}

function headerText(tokens) {
  let text = '',
    previous
  for (const item of tokens.slice().sort((a, b) => a.rect[0] - b.rect[0])) {
    if (previous) {
      const gap = item.rect[0] - previous.rect[2]
      const smallCaps = /^\p{Lu}$/u.test(previous.text.trim()) && /^\p{Lu}/u.test(item.text.trim())
      if (
        gap > Math.min(item.height, previous.height) * (smallCaps ? 0.3 : 0.12) ||
        /\s$/u.test(previous.text) ||
        /^\s/u.test(item.text)
      )
        text += ' '
    }
    text += item.text.trim()
    previous = item
  }
  return text
}

function parentSpan(occupied, columns, cells) {
  // Equal repeating leaf groups establish a parent span even when its
  // printed heading is left-aligned with only the first child.
  if (occupied.length >= 2) {
    const stride = occupied[1] - occupied[0]
    const leaves = columns.map((_, c) =>
      cells.find((cell) => cell.row === 0 && cell.column === c && cell.colSpan === 1)?.text.trim()
    )
    if (
      stride > 1 &&
      occupied.at(-1) + stride === columns.length &&
      occupied.every(
        (c, n) =>
          c === occupied[0] + n * stride &&
          leaves.slice(c, c + stride).every((v, j) => v && v === leaves[occupied[0] + j])
      )
    ) {
      return stride
    }
  }
  return 1
}

function insetLanes(items, band, baseline, height, columns) {
  const ordered = band.slice().sort((a, b) => a.rect[0] - b.rect[0])
  if (
    Math.abs(ordered[0].rect[0] - columns[1][0]) > height ||
    ordered.slice(1).some((i, n) => i.rect[0] <= ordered[n].rect[2])
  )
    return
  const peers = items.filter(
    (i) =>
      i.horizontal && i.baseline < baseline - height * 0.6 && i.baseline > baseline - height * 3
  )
  const anchors = peers.filter((i) => Math.abs(i.rect[0] - ordered[0].rect[0]) < height * 0.15)
  if (
    anchors.length < 2 ||
    !anchors.every((anchor) => {
      const line = peers
        .filter((i) => Math.abs(i.baseline - anchor.baseline) < height * 0.2)
        .sort((a, b) => a.rect[0] - b.rect[0])
      return (
        line.length === ordered.length &&
        line.every((i, c) => Math.abs(i.rect[0] - ordered[c].rect[0]) < height * 0.15)
      )
    })
  )
    return
  return [[], ...ordered.map((i) => [i])]
}

function fillVacantStub({ matchingRows, band, cells, columns, baseline, height, top, bottom }) {
  // Fill one vacant stub beside a complete model record. Allow an
  // overhanging last glyph only when it ends before the next printed run.
  if (matchingRows.length !== 1 || band.length !== 1) return false
  const row = matchingRows[0],
    record = cells.filter((cell) => cell.row === row).sort((a, b) => a.column - b.column)
  const [slot, next] = record,
    [item] = band
  if (
    !slot ||
    record.length !== columns.length ||
    slot.column !== 0 ||
    slot.text.trim() ||
    slot.sourceTokens?.length ||
    record.some((cell, c) => cell.column !== c || cell.colSpan !== 1 || cell.rowSpan !== 1) ||
    !record.slice(1).every((cell) => cell.text.trim()) ||
    !(item.rect[0] >= columns[0][0] && item.rect[0] < columns[0][2]) ||
    !next.sourceTokens?.some(
      (i) => i.rect[0] >= item.rect[2] && Math.abs(i.baseline - baseline) < height * 0.25
    )
  )
    return false
  slot.text = item.text.trim()
  slot.sourceTokens = [item]
  slot.sourceRects = [item.rect]
  slot.rect = [
    Math.min(slot.rect[0], item.rect[0]),
    Math.min(slot.rect[1], top),
    Math.max(slot.rect[2], item.rect[2]),
    Math.max(slot.rect[3], bottom)
  ]
  return true
}

// Recover only source ink with a unique row and column owner. The unassigned
// list stores strings, so disambiguate repeated text against actual cell ink.
export function recoverUnassignedBands({
  items,
  cells,
  rows,
  columns,
  unassigned,
  headerRows,
  rules,
  textOf
}) {
  if (!unassigned.length || rows.length < 2 || columns.length < 2) return
  const bands = unassignedSourceBands(items, cells, unassigned)
  const left = columns[0][0],
    right = columns.at(-1)[2]
  const inside = (item, col) => item.rect[0] >= col[0] - 0.25 && item.rect[2] <= col[2] + 0.25
  const ruledBetween = (y1, y2) =>
    rules.some((r) => r[1] === r[3] && r[1] > y1 && r[1] < y2 && r[0] < right && r[2] > left)
  let recoveredTop = Infinity,
    recoveredBottom = -Infinity
  for (const band of bands) {
    const top = Math.min(...band.map((i) => i.rect[1])),
      bottom = Math.max(...band.map((i) => i.rect[3]))
    const height = Math.max(...band.map((i) => i.height)),
      baseline = band[0].baseline
    let lanes = columns.map((col) => band.filter((i) => inside(i, col)))
    const assigned = lanes.flat()
    const uniqueColumns = assigned.length === band.length && new Set(assigned).size === band.length
    const occupied = lanes.flatMap((lane, c) => (lane.length ? [c] : []))
    const matchingRows = rows.flatMap((r, n) =>
      (top + bottom) / 2 >= r.rect[1] && (top + bottom) / 2 <= r.rect[3] ? [n] : []
    )
    // Only a whole native line may become a new row. A token owned by a
    // neighboring model cell on that line prevents a partial second copy.
    const complete = items.every(
      (i) =>
        !i.horizontal ||
        !i.text.trim() ||
        Math.abs(i.baseline - baseline) > height * 0.3 ||
        band.includes(i)
    )
    let at,
      span = 1
    if (
      bottom <= rows[0].rect[1] &&
      rows[0].rect[1] - bottom <= 4 * height &&
      headerRows.includes(0) &&
      complete &&
      uniqueColumns &&
      occupied.length &&
      !ruledBetween(bottom, rows[0].rect[1])
    ) {
      if (bands.some((other) => other !== band && other.some((i) => i.rect[3] <= rows[0].rect[1])))
        continue
      at = 0
      span = parentSpan(occupied, columns, cells)
    } else if (
      !matchingRows.length &&
      complete &&
      uniqueColumns &&
      occupied.length === columns.length
    ) {
      at = rows.findIndex((r) => r.rect[1] > bottom)
      if (at < 0) at = rows.length
      const prev = rows[at - 1]
      const gapEnd = rows[at]?.rect[1] ?? bottom
      if (
        prev &&
        bands.some(
          (other) =>
            other !== band && other[0].baseline > prev.rect[3] && other[0].baseline < gapEnd
        )
      )
        continue
      if (
        !prev ||
        top < prev.rect[3] ||
        top - prev.rect[3] > height * 2 ||
        ruledBetween(prev.rect[3], top) ||
        !columns.every((_, c) =>
          cells.some(
            (cell) =>
              cell.row === at - 1 &&
              cell.column === c &&
              cell.rowSpan === 1 &&
              cell.colSpan === 1 &&
              cell.text.trim()
          )
        )
      )
        continue
    } else if (
      !matchingRows.length &&
      complete &&
      bottom <= rows.at(-1).rect[1] &&
      band.length === columns.length - 1 &&
      band.length >= 2
    ) {
      // An inset section can have different gutters from the wider section
      // below. Use two preceding source lines to establish its local lanes.
      at = rows.findIndex((r) => r.rect[1] > bottom)
      if (
        at < 2 ||
        top < rows[at - 1].rect[3] - height * 0.35 ||
        top - rows[at - 1].rect[3] > height ||
        ruledBetween(rows[at - 1].rect[3], top)
      )
        continue
      const inset = insetLanes(items, band, baseline, height, columns)
      if (!inset) continue
      lanes = inset
    } else if (
      complete &&
      uniqueColumns &&
      occupied.length >= 2 &&
      occupied[0] > 0 &&
      !matchingRows.length &&
      top >= rows.at(-1).rect[3]
    ) {
      const row = rows.length - 1
      if (headerRows.includes(row)) continue
      const targets = occupied.map((column) => {
        const owners = cells.filter(
          (cell) =>
            cell.row === row &&
            cell.rowSpan === 1 &&
            cell.column === column &&
            cell.colSpan === 1 &&
            cell.text.trim() &&
            !cell.textRuns?.length &&
            cell.sourceTokens?.length
        )
        return owners.length === 1 ? owners[0] : undefined
      })
      if (targets.some((cell) => !cell)) continue
      const ends = targets.map((cell) => Math.max(...cell.sourceTokens.map((i) => i.baseline)))
      if (
        ends.some(
          (end) =>
            baseline - end < height * 0.65 ||
            baseline - end > height * 1.8 ||
            ruledBetween(end, baseline)
        )
      )
        continue
      // Outside the model row require a visibly unfinished value (such as an
      // open citation) to distinguish a continuation from a new sparse record.
      if (
        !targets.some(
          (cell) => /\([^()]*$/u.test(cell.text) && /\)/u.test(textOf(lanes[cell.column]))
        )
      )
        continue
      for (const cell of targets) {
        const tokens = lanes[cell.column]
        cell.sourceTokens = [...cell.sourceTokens, ...tokens]
        cell.sourceRects = cell.sourceTokens.map((i) => i.rect)
        cell.text = cell.text.trimEnd() + ' ' + textOf(tokens)
        cell.rect = [cell.rect[0], cell.rect[1], cell.rect[2], Math.max(cell.rect[3], bottom)]
      }
      rows[row].rect = [...rows[row].rect]
      rows[row].rect[3] = Math.max(rows[row].rect[3], bottom)
    } else {
      if (!fillVacantStub({ matchingRows, band, cells, columns, baseline, height, top, bottom }))
        continue
    }
    if (at !== undefined) {
      if (cells.some((cell) => cell.row < at && cell.row + cell.rowSpan > at)) continue
      for (const cell of cells) if (cell.row >= at) cell.row++
      for (let n = 0; n < headerRows.length; n++) if (headerRows[n] >= at) headerRows[n]++
      if (at === 0) headerRows.unshift(0)
      rows.splice(at, 0, { rect: [left, top, right, bottom], origin: 'source-record' })
      for (let c = 0; c < columns.length;) {
        const sourceTokens = lanes[c],
          colSpan = sourceTokens.length ? span : 1
        cells.push({
          row: at,
          column: c,
          rowSpan: 1,
          colSpan,
          rect: [columns[c][0], top, columns[c + colSpan - 1][2], bottom],
          text: at === 0 ? headerText(sourceTokens) : textOf(sourceTokens),
          sourceTokens,
          sourceRects: sourceTokens.map((i) => i.rect)
        })
        c += colSpan
      }
    }
    for (const item of band) unassigned.splice(unassigned.indexOf(item.text), 1)
    recoveredTop = Math.min(recoveredTop, top)
    recoveredBottom = Math.max(recoveredBottom, bottom)
  }
  if (recoveredTop <= recoveredBottom) return [recoveredTop, recoveredBottom]
}
