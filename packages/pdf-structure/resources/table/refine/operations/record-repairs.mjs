// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { proveNativeUniqueWholeFonts } from '../../evidence.mjs'
import {
  nativeLiteralBaselineGroups,
  nativeRecordRuns,
  hasUniqueNativeRecordCaption,
  nativeModelRecordCuts,
  nativeCompleteRecordLane
} from './record-evidence.mjs'
import { union, inside } from '../../geometry.mjs'
import { nativeRecordText, nativeRecordFrame } from './shared.mjs'
import { joinHorizontalTableRules } from '../../../shared/table-rules.mjs'
import { intersectionArea as intersect } from '../../../shared/geometry.mjs'
import {
  nativeWholeFontOrigins,
  nativeChangedCellOrigins
} from '../../native-leaf-record-repair.mjs'
import { proveNativeUnruledPairedParentHeader } from '../../headers/native-header-grid.mjs'

export function preserveNativeClosedBodySpans(
  nativeCells,
  previousCells,
  inventory,
  rules,
  headerRows
) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const sourceKey = (rects) =>
    (rects ?? [])
      .map((r) => JSON.stringify(r))
      .sort()
      .join('|')
  const native = new Map(
    inventory
      .filter((i) => i.sourceItem)
      .map((i) => [`${i.sourceItem.pageNumber}:${i.sourceItem.index}`, i])
  )
  const key = (o) => `${o.pageNumber}:${o.index}`
  for (const prior of previousCells) {
    if (prior.row < headerRows || prior.rowSpan <= 1 || prior.colSpan !== 1 || !prior.text.trim())
      continue
    const cell = nativeCells.find(
      (c) =>
        c.row === prior.row &&
        c.column === prior.column &&
        c.rowSpan === 1 &&
        c.colSpan === 1 &&
        c.text === prior.text &&
        same(c.sourceItems, prior.sourceItems) &&
        sourceKey(c.sourceRects) === sourceKey(prior.sourceRects)
    )
    if (!cell) continue
    const end = prior.row + prior.rowSpan
    const covered = nativeCells.filter(
      (c) => c !== cell && c.column === cell.column && c.row >= cell.row && c.row < end
    )
    if (
      covered.length !== prior.rowSpan - 1 ||
      covered.some(
        (c) =>
          c.rowSpan !== 1 ||
          c.colSpan !== 1 ||
          c.text.trim() ||
          c.sourceRects?.length ||
          c.sourceItems?.length ||
          c.sourceSegments?.length ||
          c.sourceTokens?.length
      )
    )
      continue
    const peers = nativeCells.filter((c) => c.row >= cell.row && c.row < end)
    if (
      Array.from({ length: prior.rowSpan }, (_, n) => cell.row + n).some(
        (row) =>
          peers.filter((c) => c.row === row && c.column !== cell.column && c.text.trim()).length < 2
      )
    )
      continue
    const fonts = []
    let valid = true
    for (const owner of peers.filter((c) => c.text.trim())) {
      const owned = (owner.sourceItems ?? []).map((o) => native.get(key(o)))
      if (
        !owned.length ||
        owned.some((i) => !i) ||
        owner.sourceSegments?.length ||
        sourceKey(owned.map((i) => i.rect)) !== sourceKey(owner.sourceRects)
      ) {
        valid = false
        break
      }
      fonts.push(...owned)
    }
    if (!valid || !proveNativeUniqueWholeFonts(fonts, inventory)) continue
    const left = Math.min(...fonts.map((i) => i.rect[0])),
      right = Math.max(...fonts.map((i) => i.rect[2])),
      top = Math.min(...fonts.map((i) => i.rect[1])),
      bottom = Math.max(...fonts.map((i) => i.rect[3]))
    const horizontal = rules
      .filter(
        (r) =>
          r.length === 4 &&
          r.every(Number.isFinite) &&
          r[1] === r[3] &&
          r[0] <= left &&
          r[2] >= right
      )
      .toSorted((a, b) => a[1] - b[1])
    const opening = horizontal.filter((r) => r[1] < top).at(-1),
      closing = horizontal.find((r) => r[1] > bottom)
    if (!opening || !closing || horizontal.some((r) => r[1] > top && r[1] < bottom)) continue
    const owned = new Set(fonts)
    if (
      inventory.some(
        (i) =>
          i.text?.trim() &&
          Array.isArray(i.rect) &&
          i.rect[0] < right &&
          i.rect[2] > left &&
          i.rect[1] < closing[1] &&
          i.rect[3] > opening[1] &&
          (!owned.has(i) || i.rect[1] <= opening[1] || i.rect[3] >= closing[1])
      )
    )
      continue
    cell.rowSpan = prior.rowSpan
    cell.rect = [
      cell.rect[0],
      Math.min(cell.rect[1], ...fonts.map((i) => i.rect[1])),
      cell.rect[2],
      Math.max(cell.rect[3], ...fonts.map((i) => i.rect[3]))
    ]
    for (const empty of covered) nativeCells.splice(nativeCells.indexOf(empty), 1)
  }
}

// Two independent model labels can share a wide native stub above otherwise
// stable scalar lanes. Split both records only inside their printed fence.
export function recoverNativeFencedComparisonPair(cells, rows, grid, rules, crop, inventory) {
  const count = grid[0]?.length
  if (!count || count < 6 || count > 16 || rows.length !== grid.length) return
  const candidates = []
  const scalar = /^(?:[+−-]?\d+\.\d+|[—–-])$/u
  for (let row = 1; row < rows.length - 1; row++) {
    const donors = cells.filter((cell) => cell.row === row).sort((a, b) => a.column - b.column)
    if (
      donors.length !== count ||
      donors.some(
        (cell, column) => cell.column !== column || cell.rowSpan !== 1 || cell.colSpan !== 1
      )
    )
      continue
    const active = donors.filter((cell) => cell.sourceTokens?.length)
    const tokens = active.flatMap((cell) => cell.sourceTokens)
    const h = Math.max(0, ...tokens.map((token) => token.height))
    if (!h || new Set(tokens).size !== tokens.length) continue
    const layers = nativeLiteralBaselineGroups(tokens, h)
    if (
      layers.length !== 2 ||
      Math.abs(layers[1][0].baseline - layers[0][0].baseline - h) > h * 0.25
    )
      continue
    const rects = layers.map((layer) => union(layer))
    if (rects[0][3] > rects[1][1]) continue
    const isMetric = (cell) =>
      cell.sourceTokens?.length === 2 &&
      layers.every((layer) => {
        const owned = cell.sourceTokens.filter((token) => layer.includes(token))
        return (
          owned.length === 1 &&
          scalar.test(owned[0].text) &&
          owned[0].rect[0] >= cell.rect[0] &&
          owned[0].rect[2] <= cell.rect[2]
        )
      })
    const first = donors.findIndex(isMetric)
    if (first < 2 || first > 5 || count - first < 3 || !donors.slice(first).every(isMetric))
      continue
    const labels = layers.map((layer) =>
      layer.filter((token) =>
        donors.slice(0, first).some((cell) => cell.sourceTokens?.includes(token))
      )
    )
    const labelBounds = labels.map((label) => (label.length ? union(label) : undefined))
    if (
      labels.some(
        (label, index) =>
          !labelBounds[index] ||
          !/\p{L}{3,}/u.test(nativeRecordText(label)) ||
          labelBounds[index][0] > donors[0].rect[0] + h ||
          labelBounds[index][2] <= donors[0].rect[2] ||
          labelBounds[index][2] >= donors[first].rect[0] - h * 0.4
      )
    )
      continue
    const fences = joinHorizontalTableRules(rules).filter(
      (guide) => Math.abs(guide[0] - crop[0]) < h && Math.abs(guide[2] - crop[2]) < h
    )
    const opening = fences.find((guide) => guide[1] <= rects[0][1] && rects[0][1] - guide[1] < h)
    const closing = fences.find((guide) => guide[1] >= rects[1][3] && guide[1] - rects[1][3] < h)
    if (
      !opening ||
      !closing ||
      Math.abs(opening[0] - closing[0]) > 0.02 ||
      Math.abs(opening[2] - closing[2]) > 0.02
    )
      continue
    const frame = [opening[0], opening[1], opening[2], closing[1]]
    const native = inventory.filter((item) => item.text.trim() && intersect(item.rect, frame) > 0)
    const nativeIds = nativeWholeFontOrigins(native)
    const donorIds = nativeChangedCellOrigins(active, inventory, tokens)?.sourceItems
    if (
      !nativeIds ||
      !donorIds ||
      nativeIds.length !== tokens.length ||
      JSON.stringify(nativeIds) !== JSON.stringify(donorIds) ||
      rules.some(
        (rule) =>
          Math.abs(rule[0] - rule[2]) < 0.05 &&
          rule[0] > frame[0] &&
          rule[0] < donors[first].rect[0] &&
          rule[3] > frame[1] &&
          rule[1] < frame[3]
      )
    )
      continue
    if (cells.some((cell) => cell.row < row && cell.row + cell.rowSpan > row)) continue
    candidates.push({
      row,
      donors,
      active,
      layers,
      labels,
      first,
      edges: [frame[1], (rects[0][3] + rects[1][1]) / 2, frame[3]]
    })
  }
  if (candidates.length !== 1) return
  const { row, donors, active, layers, labels, first, edges } = candidates[0]
  const resultCells = [],
    resultRows = [],
    resultGrid = []
  for (const [index, layer] of layers.entries()) {
    const band = [rows[row].rect[0], edges[index], rows[row].rect[2], edges[index + 1]]
    resultRows.push({ rect: band, origin: 'source-native-fenced-comparison-pair' })
    const fields = [
      labels[index],
      ...donors
        .slice(first)
        .map((cell) => cell.sourceTokens.filter((token) => layer.includes(token)))
    ]
    const texts = Array(count).fill('')
    for (const [position, tokens] of fields.entries()) {
      const column = position ? first + position - 1 : 0
      const colSpan = position ? 1 : first
      const origins = nativeChangedCellOrigins(active, inventory, tokens)
      if (origins?.sourceItems?.length !== tokens.length) return
      const text = nativeRecordText(tokens)
      const textRuns = nativeRecordRuns(tokens)
      texts[column] = text
      resultCells.push({
        row: row + index,
        column,
        rowSpan: 1,
        colSpan,
        text,
        rect: [donors[column].rect[0], band[1], donors[column + colSpan - 1].rect[2], band[3]],
        sourceTokens: tokens,
        sourceRects: tokens.map((token) => token.rect),
        ...origins,
        ...(textRuns.some((run) => run.position !== 'normal') ? { textRuns } : {})
      })
    }
    resultGrid.push(texts)
  }
  return { row, cells: resultCells, rows: resultRows, grid: resultGrid }
}

// Recover whole records only from synchronized native numeric baselines, with
// each printed quartet enclosed by matching rules and repeated stub sequence.
export function recoverNativeParallelNumericRows(cells, rows, grid, rules, crop, inventory) {
  const columns = grid[0]?.length
  if (!columns || columns < 8 || columns > 24 || !rows.length) return
  const full = joinHorizontalTableRules(rules).filter(
    (rule) =>
      rule[2] - rule[0] >= (crop[2] - crop[0]) * 0.9 &&
      rule[0] >= crop[0] - 1 &&
      rule[2] <= crop[2] + 1
  )
  const groups = new Map()
  const records = new Map()
  const decimalPair = /^\d+\.\d+\/\d+\.\d+$/u
  for (const [index] of rows.entries()) {
    const row = cells.filter((cell) => cell.row === index).sort((a, b) => a.column - b.column)
    if (
      row.length !== columns ||
      row.some((cell, column) => cell.column !== column || cell.rowSpan !== 1 || cell.colSpan !== 1)
    )
      continue
    const owned = row.flatMap((cell) => cell.sourceTokens ?? [])
    const h = owned[0]?.height
    if (!h || owned.length < columns * 4 || new Set(owned).size !== owned.length) continue
    if (
      row.some((cell) => {
        const tokens = cell.sourceTokens ?? []
        const origins = nativeChangedCellOrigins([cell], inventory, tokens)?.sourceItems
        return !origins || !cell.sourceItems || origins.length !== tokens.length
      })
    )
      continue
    const baselines = nativeLiteralBaselineGroups(owned, h)
    const layers = baselines.map((line) => {
      const matches = row.map((cell) =>
        (cell.sourceTokens ?? []).filter((token) => line.includes(token))
      )
      const texts = matches.map((tokens) => nativeRecordText(tokens).replace(/\s/gu, ''))
      return { matches, texts, first: line[0].baseline, nativeRect: union(line) }
    })
    const body = layers.filter(
      (layer) =>
        /^\d{2,4}$/u.test(layer.texts[0]) &&
        layer.texts.slice(1).every((text) => decimalPair.test(text))
    )
    if (body.length !== 4) continue
    if (
      body.some(
        (layer, i) =>
          i &&
          (layer.first - body[i - 1].first < h * 0.9 || layer.first - body[i - 1].first > h * 1.1)
      ) ||
      body.some((layer, i) => i && Number(layer.texts[0]) >= Number(body[i - 1].texts[0])) ||
      layers.some(
        (layer) =>
          !body.includes(layer) && layer.first >= body[0].first && layer.first <= body.at(-1).first
      ) ||
      !full.some((rule) => rule[1] <= body[0].first && body[0].first - rule[1] < h) ||
      !full.some((rule) => rule[1] >= body.at(-1).first && rule[1] - body.at(-1).first < h)
    )
      continue
    const key = body.map((layer) => layer.texts[0]).join(':')
    groups.set(key, (groups.get(key) ?? 0) + 1)
    records.set(index, { row, layers, key })
  }
  const merged = new Set(
    [...records].filter(([, value]) => groups.get(value.key) > 1).map(([index]) => index)
  )
  if (
    !merged.size ||
    cells.some(
      (cell) =>
        cell.rowSpan > 1 &&
        [...merged].some((index) => index >= cell.row && index < cell.row + cell.rowSpan)
    )
  )
    return
  const nextCells = [],
    nextRows = [],
    nextGrid = []
  for (const [index, row] of rows.entries()) {
    if (!merged.has(index)) {
      nextCells.push(
        ...cells
          .filter((cell) => cell.row === index)
          .map((cell) => ({ ...cell, row: nextRows.length }))
      )
      nextRows.push(row)
      nextGrid.push(grid[index])
      continue
    }
    const record = records.get(index)
    for (const layer of record.layers) {
      const rowIndex = nextRows.length
      const rect = [row.rect[0], layer.nativeRect[1], row.rect[2], layer.nativeRect[3]]
      nextRows.push({ rect, origin: 'source-native-parallel-numeric-row' })
      const texts = Array.from({ length: columns }, () => '')
      for (const [column, tokens] of layer.matches.entries()) {
        const original = record.row[column]
        const text = nativeRecordText(tokens)
        const origins = nativeChangedCellOrigins([original], inventory, tokens)
        if (!origins || (tokens.length && origins.sourceItems?.length !== tokens.length)) return
        const runs = nativeRecordRuns(tokens)
        texts[original.column] = text
        nextCells.push({
          row: rowIndex,
          column: original.column,
          rowSpan: 1,
          colSpan: 1,
          rect: [original.rect[0], rect[1], original.rect[2], rect[3]],
          text,
          sourceTokens: tokens,
          sourceRects: tokens.map((token) => token.rect),
          ...(tokens.length ? origins : {}),
          ...(runs.some((run) => run.position !== 'normal') ? { textRuns: runs } : {})
        })
      }
      nextGrid.push(texts)
    }
  }
  return { cells: nextCells, rows: nextRows, grid: nextGrid }
}

export function recoverCenteredNumericRows({
  items,
  outputCells,
  grid,
  rows,
  headerRows,
  columnRects,
  left,
  right,
  top,
  bottom
}) {
  if (columnRects.length < 10 || !headerRows.length) return
  const cropItems = items.filter(
    (item) =>
      item.rect[0] < right && item.rect[2] > left && item.rect[1] < bottom && item.rect[3] > top
  )
  if (cropItems.some((item) => !item.horizontal)) return
  const source = cropItems
  const median = (values) => values.slice().sort((a, b) => a - b)[values.length >> 1]
  const height = median(source.map((item) => item.height).filter((value) => value > 0))
  if (!source.length || !(height > 0)) return
  const lane = (item) => {
    const center = (item.rect[0] + item.rect[2]) / 2
    return columnRects.findIndex((rect) => center >= rect[0] && center < rect[2])
  }
  if (source.some((item) => lane(item) < 0)) return
  const lines = []
  for (const item of source
    .slice()
    .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
    const line = lines.at(-1)
    if (line && item.baseline - line.baseline <= height * 0.3) {
      line.items.push(item)
      line.baseline = median(line.items.map((token) => token.baseline))
    } else lines.push({ baseline: item.baseline, items: [item] })
  }
  const rowCells = (line) =>
    Array.from({ length: columnRects.length }, (_, column) =>
      line.items.filter((item) => lane(item) === column)
    )
  const text = (tokens) => tokens.map((item) => item.text).join('')
  const numeric = (value) => /^(?:[<>≤≥−+-]?\d[\d.,%]*|[–—−-])$/u.test(value.trim())
  const numericColumns = (line) =>
    rowCells(line).flatMap((tokens, column) =>
      column > 0 && tokens.length === 1 && numeric(text(tokens)) ? [column] : []
    )
  const standalone = (line) => {
    const cells = rowCells(line)
    return (
      /\p{L}/u.test(text(cells[0])) &&
      cells.slice(1).every((tokens) => tokens.length === 1 && numeric(text(tokens)))
    )
  }
  const data = (line) => {
    const cells = rowCells(line)
    return (
      numericColumns(line).length >= 6 &&
      cells
        .slice(1)
        .every((tokens) => !tokens.length || (tokens.length === 1 && numeric(text(tokens)))) &&
      cells[0].every((item) => /^[*∗†‡]$/u.test(item.text))
    )
  }
  const summary = (line) => {
    const cells = rowCells(line)
    const values = numericColumns(line)
    return (
      /\p{L}/u.test(text(cells[0])) &&
      values.length >= 2 &&
      values.length < columnRects.length - 1 &&
      cells
        .slice(1)
        .every((tokens) => !tokens.length || (tokens.length === 1 && numeric(text(tokens))))
    )
  }
  const markers = lines.filter((line) =>
    line.items.every((item) => lane(item) === 0 && /^[*∗†‡]$/u.test(item.text))
  )
  const body = lines.filter((line) => !markers.includes(line))
  const firstBody = body.findIndex((line) => standalone(line) || data(line))
  if (firstBody < 0) return
  const bodyLines = body.slice(firstBody)
  const records = [],
    owned = new Set()
  let sharedSummaryColumns
  for (let index = 0; index < bodyLines.length; index++) {
    const line = bodyLines[index]
    if (standalone(line)) {
      records.push({ lines: [line] })
      for (const item of line.items) owned.add(item)
      continue
    }
    if (!data(line)) return
    const middleIndex = bodyLines.findIndex((candidate, n) => n > index && summary(candidate))
    if (middleIndex < 0) return
    const middle = bodyLines[middleIndex]
    const lower = bodyLines.slice(middleIndex + 1).find(data)
    const summaryColumns = numericColumns(middle)
    const upperColumns = numericColumns(line)
    const lowerColumns = lower && numericColumns(lower)
    const allValueColumns = Array.from({ length: columnRects.length - 1 }, (_, n) => n + 1)
    const taskColumns = allValueColumns.filter((column) => !summaryColumns.includes(column))
    if (
      !lower ||
      summaryColumns.some(
        (column) => upperColumns.includes(column) || lowerColumns.includes(column)
      ) ||
      taskColumns.some(
        (column) => !upperColumns.includes(column) || !lowerColumns.includes(column)
      ) ||
      upperColumns.length !== taskColumns.length ||
      lowerColumns.length !== taskColumns.length ||
      (sharedSummaryColumns &&
        (sharedSummaryColumns.length !== summaryColumns.length ||
          sharedSummaryColumns.some((column, n) => column !== summaryColumns[n]))) ||
      Math.abs(middle.baseline - (line.baseline + lower.baseline) / 2) > height * 0.35
    )
      return
    sharedSummaryColumns ??= summaryColumns
    const record = {
      lines: [line, lower],
      middle,
      summaryColumns,
      stubTokens: [
        ...rowCells(middle)[0],
        ...rowCells(line)[0],
        ...rowCells(lower)[0],
        ...markers
          .filter((marker) => Math.abs(middle.baseline - marker.baseline) <= height)
          .flatMap((marker) => marker.items)
      ]
    }
    records.push(record)
    for (const item of [...line.items, ...middle.items, ...lower.items]) owned.add(item)
    index = bodyLines.indexOf(lower)
  }
  const bodySource = source.filter((item) => item.baseline >= bodyLines[0].baseline - height * 0.35)
  for (const marker of markers) {
    const matches = records.filter(
      (record) => record.middle && Math.abs(record.middle.baseline - marker.baseline) <= height
    )
    if (matches.length !== 1) return
    for (const item of marker.items) owned.add(item)
  }
  if (
    records.filter((record) => record.middle).length < 2 ||
    owned.size !== bodySource.length ||
    bodySource.some((item) => !owned.has(item))
  )
    return
  const firstBodyBaseline = bodyLines[0].baseline
  const sourceHeaderRows = outputCells
    .filter((cell) =>
      (cell.sourceTokens ?? []).some((item) => item.baseline < firstBodyBaseline - height * 0.35)
    )
    .map((cell) => cell.row)
  const headerEnd = Math.max(...headerRows, ...sourceHeaderRows)
  if (!Number.isInteger(headerEnd) || headerEnd >= rows.length) return
  const headers = outputCells.filter((cell) => cell.row <= headerEnd)
  const tokenKey = (item) =>
    `${item.text}\u0000${item.rect.map((value) => value.toFixed(2)).join(',')}`
  const headerTokens = new Set(headers.flatMap((cell) => cell.sourceTokens ?? []).map(tokenKey))
  if (bodySource.some((item) => headerTokens.has(tokenKey(item)))) return
  const previousBodyTokens = outputCells
    .filter((cell) => cell.row > headerEnd)
    .flatMap((cell) => cell.sourceTokens ?? [])
    .map(tokenKey)
  const ownedTokenKeys = new Set([...owned].map(tokenKey))
  if (previousBodyTokens.some((item) => !ownedTokenKeys.has(item))) return
  const cleanableCounts = new Map()
  for (const item of owned) {
    if (source.some((candidate) => !owned.has(candidate) && candidate.text === item.text)) continue
    cleanableCounts.set(item.text, (cleanableCounts.get(item.text) ?? 0) + 1)
  }
  const nextCells = headers.slice()
  const nextGrid = grid.slice(0, headerEnd + 1).map((row) => row.slice())
  const nextRows = rows.slice(0, headerEnd + 1)
  let row = headerEnd + 1
  for (const record of records) {
    const upper = record.lines[0]
    const lower = record.lines.at(-1)
    const topEdge = Math.min(
      ...record.lines.flatMap((line) => line.items.map((item) => item.rect[1]))
    )
    const bottomEdge = Math.max(
      ...record.lines.flatMap((line) => line.items.map((item) => item.rect[3]))
    )
    const split = record.middle
      ? (Math.max(...upper.items.map((item) => item.rect[3])) +
          Math.min(...lower.items.map((item) => item.rect[1]))) /
        2
      : bottomEdge
    const bounds = record.middle
      ? [
          [left, topEdge, right, split],
          [left, split, right, bottomEdge]
        ]
      : [[left, topEdge, right, bottomEdge]]
    if (
      record.lines.some((line, part) =>
        line.items.some((item) => item.rect[1] < bounds[part][1] || item.rect[3] > bounds[part][3])
      )
    )
      return
    for (const rect of bounds) {
      nextRows.push({ rect, origin: 'native-centered-numeric-record' })
      nextGrid.push(Array.from({ length: columnRects.length }, () => ''))
    }
    for (let part = 0; part < record.lines.length; part++) {
      for (let column = 0; column < columnRects.length; column++) {
        const tokens = rowCells(record.lines[part])[column]
        const isCentered = record.middle && (column === 0 || record.summaryColumns.includes(column))
        if (isCentered && part > 0) continue
        const centered = Boolean(isCentered)
        const ownedTokens = centered
          ? column === 0
            ? record.stubTokens
            : rowCells(record.middle)[column]
          : tokens
        if (!ownedTokens.length) continue
        const cellRect = [
          columnRects[column][0],
          bounds[part][1],
          columnRects[column][2],
          centered ? bounds.at(-1)[3] : bounds[part][3]
        ]
        if (
          ownedTokens.some(
            (item) =>
              item.rect[0] < cellRect[0] ||
              item.rect[1] < cellRect[1] ||
              item.rect[2] > cellRect[2] ||
              item.rect[3] > cellRect[3]
          )
        )
          return
        const origins = nativeWholeFontOrigins(ownedTokens)
        if (ownedTokens.some((item) => item.sourceItem) && origins?.length !== ownedTokens.length)
          return
        const cellText = nativeRecordText(ownedTokens, { baselineHeight: height })
        const cell = {
          row: row + part,
          column,
          rowSpan: centered ? 2 : 1,
          colSpan: 1,
          rect: cellRect,
          text: cellText,
          sourceRects: ownedTokens.map((item) => item.rect),
          sourceTokens: ownedTokens
        }
        if (origins?.length) cell.sourceItems = origins
        const textRuns = nativeRecordRuns(ownedTokens, { baselineHeight: height })
        if (textRuns.some((run) => run.position !== 'normal')) cell.textRuns = textRuns
        nextCells.push(cell)
        nextGrid[row + part][column] = cell.text
      }
    }
    row += bounds.length
  }
  return { cells: nextCells, grid: nextGrid, rows: nextRows, cleanableCounts }
}

export function reconcileNativeWrappedReferenceTail(
  table,
  cells,
  items,
  captions,
  rules,
  unassigned,
  repairs,
  issues
) {
  const proof = nativeRecordFrame(table, items, rules, 0.8, 1.25)
  if (
    !proof ||
    proof.full.length !== 3 ||
    !unassigned.length ||
    !hasUniqueNativeRecordCaption(captions, proof.frame, proof.h)
  )
    return
  const { frame, full, h, owned } = proof,
    cuts = nativeModelRecordCuts(table, frame)
  if (cuts.length !== 5) return
  const lane = (i) => nativeCompleteRecordLane(i, cuts, h),
    header = owned.filter((i) => i.baseline < full[1][1])
  if (
    owned.some((i) => lane(i) < 0) ||
    cuts.slice(1).some((_, c) => !header.some((i) => lane(i) === c))
  )
    return
  const body = owned.filter((i) => i.baseline > full[1][1]),
    anchors = body
      .filter((i) => lane(i) === 0 && i.height > h * 0.8 && /\p{L}/u.test(i.text))
      .sort((a, b) => a.baseline - b.baseline)
  if (anchors.length < 5 || anchors.some((i, n) => n && i.baseline - anchors[n - 1].baseline < h))
    return
  for (const [n, anchor] of anchors.entries()) {
    const tokens = body.filter(
      (i) =>
        lane(i) === 3 &&
        i.baseline >= anchor.baseline - h * 0.15 &&
        i.baseline < (anchors[n + 1]?.baseline ?? frame[3]) - (anchors[n + 1] ? h * 0.6 : 0)
    )
    const normal = tokens.filter((i) => i.height > h * 0.8),
      baselines = [...new Set(normal.map((i) => i.baseline))]
    if (baselines.length < 2 || !tokens.some((i) => unassigned.includes(i.text))) continue
    const stubs = cells.filter(
      (c) =>
        c.column === 0 &&
        c.sourceRects?.some((rect) => rect.every((v, k) => Math.abs(v - anchor.rect[k]) < 0.02))
    )
    const stub = stubs.length === 1 && stubs[0],
      cell = stub && cells.find((c) => c.row === stub.row && c.column === 3 && c.colSpan === 1)
    if (!cell || !/^\p{L}{2}/u.test(cell.text)) continue
    const text = nativeRecordText(tokens),
      strip = (s) => s.replace(/\s/gu, '')
    if (!strip(text).startsWith(strip(cell.text)) || strip(text) === strip(cell.text)) continue
    // The existing cell must own the prefix; every added glyph is strictly
    // within its measured native gutter and before the next printed stub.
    if (
      !cell.sourceRects?.every((r) =>
        tokens.some((i) => i.rect.every((v, k) => Math.abs(v - r[k]) < 0.02))
      )
    )
      continue
    cell.text = text
    cell.sourceTokens = tokens
    cell.sourceRects = tokens.map((i) => i.rect)
    cell.rect = [
      cuts[3],
      Math.min(...tokens.map((i) => i.rect[1])),
      cuts[4],
      Math.max(...tokens.map((i) => i.rect[3]))
    ]
    const textRuns = nativeRecordRuns(tokens)
    if (textRuns.some((r) => r.position !== 'normal')) cell.textRuns = textRuns
    else delete cell.textRuns
    for (const i of tokens) {
      const index = unassigned.indexOf(i.text)
      if (index >= 0) unassigned.splice(index, 1)
    }
    repairs.push('native-wrapped-reference-tail-recovered')
  }
  if (!unassigned.length) issues.delete('unassigned-source-text')
}

export function reconcileNativePairedParentStubTail(
  table,
  cells,
  items,
  unassigned,
  repairs,
  issues
) {
  // A proved literal parent header fixes the body row offset. Recover only an
  // otherwise empty final stub continuation beside a complete native value row.
  if (!unassigned.length || !proveNativeUnruledPairedParentHeader(table, items)) return
  const row = Math.max(...cells.map((c) => c.row)),
    stub = cells.find((c) => c.row === row && c.column === 0 && c.colSpan === 1)
  const values = cells.filter((c) => c.row === row && c.column > 0)
  if (
    !stub ||
    values.length !== 6 ||
    values.some((c) => c.colSpan !== 1 || !/^\d+(?:\.\d+)?x\d+(?:\.\d+)?$/u.test(c.text))
  )
    return
  const prefix = stub.sourceTokens ?? [],
    h = prefix[0]?.height,
    baseline = prefix.at(-1)?.baseline
  if (
    !(h > 0) ||
    !Number.isFinite(baseline) ||
    values.some((c) => !c.sourceTokens?.every((i) => Math.abs(i.baseline - baseline) < h * 0.1))
  )
    return
  const candidates = items.filter(
    (i) =>
      i.horizontal &&
      i.text.trim() &&
      i.rect[0] >= stub.rect[0] &&
      i.rect[2] <= stub.rect[2] &&
      i.baseline > baseline + h &&
      i.baseline < baseline + h * 1.3 &&
      inside(table.cropRect, i)
  )
  if (
    candidates.length !== 1 ||
    !unassigned.includes(candidates[0].text) ||
    !/^[\p{L}\d]+\([\p{L}\d]+\)$/u.test(candidates[0].text)
  )
    return
  const tail = candidates[0]
  if (
    items.some(
      (i) =>
        i !== tail &&
        i.text.trim() &&
        i.horizontal &&
        inside(table.cropRect, i) &&
        i.baseline > baseline + h * 0.7
    )
  )
    return
  stub.sourceTokens = [...prefix, tail]
  stub.sourceRects = stub.sourceTokens.map((i) => i.rect)
  stub.text = nativeRecordText(stub.sourceTokens)
  stub.rect = [stub.rect[0], stub.rect[1], stub.rect[2], tail.rect[3]]
  unassigned.splice(unassigned.indexOf(tail.text), 1)
  if (!unassigned.length) issues.delete('unassigned-source-text')
  repairs.push('native-paired-parent-stub-tail-recovered')
}

export function reconcileNativeRepeatedMeasureOwners(cells, rows, repairs) {
  const header = cells
    .filter((c) => c.row === 0)
    .map((c) => c.text)
    .join('|')
  if (!/^Model\/task\|Measure\|/u.test(header)) return
  const measures = cells.filter((c) => c.column === 1 && c.row > 0).sort((a, b) => a.row - b.row)
  if (
    measures.length < 8 ||
    measures.length % 2 ||
    measures.some((c, n) =>
      n % 2 ? !['Numeric bounds', 'EM/F1'].includes(c.text) : c.text !== 'Text ∆'
    )
  )
    return
  const labels = cells.filter((c) => c.column === 0 && c.text && c.row > 0)
  if (labels.length !== measures.length / 2 || labels.some((c) => c.sourceRects.length !== 1))
    return
  const owners = labels.map((label) => {
    const rect = label.sourceRects[0],
      matches = measures.filter(
        (m, n) =>
          n % 2 === 0 &&
          m.sourceRects.some((r) => Math.abs(r[3] - rect[3]) < (rect[3] - rect[1]) * 0.15)
      )
    return matches.length === 1 ? matches[0] : undefined
  })
  if (owners.some((o) => !o) || new Set(owners).size !== labels.length) return
  for (const [n, label] of labels.entries()) {
    const row = owners[n].row
    if (
      !rows[row + 1] ||
      !/\/(?:math|QA)$/u.test(label.text) ||
      measures.find((c) => c.row === row + 1)?.text !==
        (label.text.endsWith('/math') ? 'Numeric bounds' : 'EM/F1')
    )
      return
  }
  if (labels.every((l, n) => l.row === owners[n].row && l.rowSpan === 2)) return
  const stubs = cells.filter((c) => c.column === 0 && c.row > 0)
  for (const c of stubs) cells.splice(cells.indexOf(c), 1)
  for (const [n, label] of labels.entries()) {
    const row = owners[n].row
    cells.push({
      ...label,
      row,
      rowSpan: 2,
      rect: [label.rect[0], rows[row].rect[1], label.rect[2], rows[row + 1].rect[3]],
      origin: 'source-native-record'
    })
  }
  repairs.push('native-repeated-measure-owners-reconciled')
}

// Compact charge and count glyphs can share one attached atom. Use the
// separate native vertical lanes to render the count before the charge.
export function reconcileNativeIonScripts(cells, repairs) {
  for (const cell of cells) {
    if (cell.textRuns?.length !== 4 || cell.sourceTokens?.length !== 3) continue
    const [ordinary, raised, separator, lowered] = cell.textRuns
    if (
      ordinary.position !== 'normal' ||
      !/(?:^|\s)[A-Z][a-z]?$/u.test(ordinary.text) ||
      raised.position !== 'superscript' ||
      !/^[+−-]$/u.test(raised.text) ||
      separator.position !== 'normal' ||
      separator.text !== ' ' ||
      lowered.position !== 'subscript' ||
      !/^[1-9]\d?$/u.test(lowered.text)
    )
      continue
    const [base, charge, count] = [ordinary, raised, lowered].map((run) =>
      cell.sourceTokens.find((item) => item.text === run.text)
    )
    if (
      [base, charge, count].some(
        (item) =>
          !item?.horizontal ||
          item.sourceSegment ||
          item.sourceItem?.text !== item.text ||
          !Number.isSafeInteger(item.sourceItem.index) ||
          item.sourceItem.index < 0 ||
          !Number.isSafeInteger(item.sourceItem.pageNumber) ||
          item.sourceItem.pageNumber < 1 ||
          !Array.isArray(item.rect) ||
          item.rect.length !== 4 ||
          !item.rect.every(Number.isFinite) ||
          item.rect[2] <= item.rect[0] ||
          item.rect[3] <= item.rect[1] ||
          !Number.isFinite(item.baseline) ||
          !(item.height > 0)
      ) ||
      new Set([base, charge, count].map((item) => item.sourceItem.pageNumber)).size !== 1 ||
      charge.sourceItem.index !== base.sourceItem.index + 1 ||
      count.sourceItem.index !== charge.sourceItem.index + 1
    )
      continue
    const h = base.height
    if (
      [charge, count].some(
        (item) =>
          item.height < h * 0.5 ||
          item.height >= h * 0.8 ||
          Math.abs(item.rect[0] - base.rect[2]) > h * 0.03
      ) ||
      Math.abs(charge.height - count.height) > h * 0.03 ||
      Math.abs(charge.rect[0] - count.rect[0]) > h * 0.03 ||
      base.baseline - charge.baseline < h * 0.25 ||
      base.baseline - charge.baseline > h * 0.65 ||
      count.baseline - base.baseline < h * 0.1 ||
      count.baseline - base.baseline > h * 0.45 ||
      charge.rect[3] - count.rect[1] > h * 0.03
    )
      continue
    cell.textRuns = [ordinary, lowered, raised]
    cell.text = cell.textRuns.map((run) => run.text).join('')
    repairs.push('native-ion-scripts-reconciled')
  }
}

export function reconcileNativeLiteralFractions(cells, rules, repairs) {
  for (const cell of cells) {
    const source = cell.sourceTokens ?? []
    for (const numerator of source.filter((i) => /^\d$/u.test(i.text))) {
      const candidates = source.filter(
        (i) =>
          i !== numerator &&
          /^\d$/u.test(i.text) &&
          Math.abs(i.rect[0] - numerator.rect[0]) < numerator.height * 0.1 &&
          i.rect[1] >= numerator.rect[3] &&
          i.rect[1] - numerator.rect[3] < numerator.height * 0.6 &&
          Math.abs(i.height - numerator.height) < numerator.height * 0.1
      )
      if (candidates.length !== 1) continue
      const denominator = candidates[0],
        bar = rules.filter(
          (r) =>
            r[1] === r[3] &&
            r[0] <= numerator.rect[0] + 0.5 &&
            r[2] >= numerator.rect[2] - 0.5 &&
            r[2] - r[0] < numerator.height * 2 &&
            r[1] >= numerator.rect[3] - numerator.height * 0.2 &&
            r[1] <= denominator.rect[1] + numerator.height * 0.2
        )
      if (bar.length !== 1 || !cell.textRuns) continue
      const dn = cell.textRuns.findIndex(
          (r) => r.position === 'subscript' && r.text === denominator.text
        ),
        up = cell.textRuns.findIndex(
          (r) => r.position === 'superscript' && r.text === numerator.text
        )
      if (dn < 0 || up !== dn + 1) continue
      cell.textRuns.splice(
        dn,
        2,
        { text: numerator.text, position: 'superscript' },
        { text: ' ', position: 'normal' },
        { text: denominator.text, position: 'subscript' }
      )
      cell.text = cell.textRuns.map((r) => r.text).join('')
      repairs.push('native-literal-fraction-order-reconciled')
    }
  }
}
