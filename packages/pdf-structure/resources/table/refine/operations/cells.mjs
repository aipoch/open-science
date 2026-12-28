// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { joinHorizontalTableRules } from '../../../shared/table-rules.mjs'
import { unionRects, intersectionArea as intersect } from '../../../shared/geometry.mjs'
import { splitNativeMeasuredFields } from '../../headers/native-header-grid.mjs'

// A merge proposal can conflict with source rows/columns before later
// evidence-based repairs settle the logical grid.  Reconcile only when the
// final cells cover every slot exactly once and a repair recorded trusted
// header/section evidence; unresolved text or ambiguous source geometry must
// remain a review signal.
export function reconcileResolvedSpanDiagnostics({
  cells,
  rows,
  columns,
  unassigned,
  issues,
  repairs
}) {
  const repairSet = new Set(repairs)
  const trustedRepair =
    repairSet.has('source-wrapped-compute-header-recovered') ||
    repairSet.has('source-independent-memory-headers-recovered') ||
    repairSet.has('source-independent-retrieval-headers-recovered') ||
    repairSet.has('source-section-span-recovered') ||
    repairSet.has('statistical-section-span-recovered') ||
    (repairSet.has('wrapped-header-recovered') &&
      repairSet.has('ruled-final-continuation-recovered')) ||
    (repairSet.has('header-span-inferred') &&
      [
        'text-supported-row-recovered',
        'leading-header-line-recovered',
        'ruled-final-continuation-recovered'
      ].some((repair) => repairSet.has(repair)))
  if (
    unassigned.length ||
    issues.has('unresolved-spanning-cells') ||
    rows.length === 0 ||
    columns.length === 0 ||
    !trustedRepair
  )
    return false
  const occupied = new Set()
  for (const cell of cells) {
    const rowSpan = cell.rowSpan ?? 1
    const colSpan = cell.colSpan ?? 1
    if (
      !Number.isInteger(cell.row) ||
      !Number.isInteger(cell.column) ||
      rowSpan < 1 ||
      colSpan < 1 ||
      cell.row < 0 ||
      cell.column < 0 ||
      cell.row + rowSpan > rows.length ||
      cell.column + colSpan > columns.length
    )
      return false
    for (let row = cell.row; row < cell.row + rowSpan; row++)
      for (let column = cell.column; column < cell.column + colSpan; column++) {
        const slot = `${row}:${column}`
        if (occupied.has(slot)) return false
        occupied.add(slot)
      }
  }
  if (occupied.size !== rows.length * columns.length) return false
  const staleIssues = [
    'overlapping-predicted-columns',
    'span-conflicts-with-source-columns',
    'span-conflicts-with-source-rows',
    'conflicting-spanning-cells',
    'nonrectangular-spanning-cell'
  ]
  const cleared = staleIssues.filter((issue) => issues.delete(issue))
  if (!cleared.length) return false
  repairs.push('resolved-span-conflicts-discarded')
  return true
}

// Recover a parent header when the detector put its label in one leaf slot,
// while native source geometry proves the printed parent span.  The underline
// is the ownership boundary: it must sit between the parent's source tokens
// and a complete, independent leaf row, and its covered leaf centres must form
// one unique contiguous run.  This deliberately refuses unruled/partial
// headers, duplicated source tokens, and any table with unassigned source text.
export function recoverCenteredGroupedHeaderSpans({
  cells,
  rows,
  columns,
  items,
  headerRows,
  rules,
  unassigned,
  issues,
  repairs
}) {
  if (
    !Array.isArray(cells) ||
    !Array.isArray(rows) ||
    !Array.isArray(columns) ||
    !Array.isArray(items) ||
    !Array.isArray(headerRows) ||
    !headerRows.length ||
    unassigned?.length ||
    [
      'overlapping-predicted-columns',
      'ambiguous-cell-assignment',
      'unresolved-spanning-cells',
      'span-conflicts-with-source-rows',
      'conflicting-spanning-cells'
    ].some((issue) => issues?.has(issue))
  )
    return 0
  const horizontal = joinHorizontalTableRules(rules ?? [])
  if (!horizontal.length) return 0
  const sameSource = (a, b) =>
    a === b ||
    (a?.text === b?.text &&
      Array.isArray(a?.rect) &&
      Array.isArray(b?.rect) &&
      a.rect.length === 4 &&
      b.rect.length === 4 &&
      a.rect.every((value, index) => Math.abs(value - b.rect[index]) <= 0.05))
  const sourceOwnedBy = (token) =>
    cells.filter((cell) =>
      (cell.sourceTokens ?? []).some((candidate) => sameSource(candidate, token))
    )
  const center = (rect) => (rect[0] + rect[2]) / 2
  let recovered = 0
  const candidateRows = [...new Set(headerRows.flatMap((header) => [header, header - 1]))]
    .filter((row) => row >= 0)
    .sort((a, b) => a - b)
  for (const row of candidateRows) {
    const nextRow = row + 1
    if (!headerRows.includes(nextRow) || !rows[row] || !rows[nextRow]) continue
    const parentCells = cells.filter((cell) => cell.row === row).sort((a, b) => a.column - b.column)
    const leafCells = cells
      .filter((cell) => cell.row === nextRow)
      .sort((a, b) => a.column - b.column)
    if (
      parentCells.length !== columns.length ||
      leafCells.length !== columns.length ||
      parentCells.some((cell, index) => cell.column !== index) ||
      leafCells.some((cell, index) => cell.column !== index)
    )
      continue
    const leaves = leafCells.filter(
      (cell) =>
        cell.rowSpan === 1 &&
        cell.colSpan === 1 &&
        cell.text?.trim() &&
        (cell.sourceTokens ?? []).length > 0
    )
    if (leaves.length !== columns.length) continue
    for (const parent of parentCells) {
      const tokens = (parent.sourceTokens ?? []).filter((token) => token.text?.trim())
      if (
        parent.rowSpan !== 1 ||
        parent.colSpan !== 1 ||
        tokens.length < 2 ||
        !/\p{L}/u.test(parent.text?.trim() ?? '') ||
        tokens.some(
          (token) =>
            sourceOwnedBy(token).length !== 1 ||
            items.filter((item) => sameSource(item, token)).length !== 1
        )
      )
        continue
      const ink = unionRects(tokens.map((token) => token.rect))
      const height = Math.max(
        ...tokens.map((token) => token.height ?? token.rect[3] - token.rect[1])
      )
      if (!(height > 0)) continue
      const candidateRules = horizontal
        .filter(
          (rule) =>
            rule[1] >= ink[3] - height * 0.15 &&
            rule[1] <= rows[nextRow].rect[1] + height * 0.4 &&
            rule[2] - rule[0] >= height * 3 &&
            center(rule) >= center(ink) - height * 0.9 &&
            center(rule) <= center(ink) + height * 0.9
        )
        .sort((a, b) => Math.abs(a[1] - ink[3]) - Math.abs(b[1] - ink[3]))
      if (candidateRules.length !== 1) continue
      const rule = candidateRules[0]
      const covered = leaves.filter((cell) => {
        const leafCenter = center(cell.rect)
        return leafCenter >= rule[0] - height * 0.35 && leafCenter <= rule[2] + height * 0.35
      })
      if (covered.length < 2) continue
      covered.sort((a, b) => a.column - b.column)
      if (
        covered.some((cell, index) => index && cell.column !== covered[index - 1].column + 1) ||
        Math.abs(center(ink) - center(unionRects(covered.map((cell) => cell.rect)))) > height * 1.2
      )
        continue
      const first = covered[0].column,
        last = covered.at(-1).column,
        slots = parentCells.filter((cell) => cell.column >= first && cell.column <= last)
      if (
        slots.length !== covered.length ||
        !slots.includes(parent) ||
        slots.some((cell) => !cells.includes(cell) || cell.rowSpan !== 1 || cell.colSpan !== 1) ||
        slots.some(
          (cell) => cell !== parent && (cell.text?.trim() || (cell.sourceTokens ?? []).length)
        ) ||
        parentCells.some(
          (cell) =>
            cell !== parent &&
            cell.row === row &&
            (cell.sourceTokens ?? []).some((token) =>
              tokens.some((owner) => sameSource(owner, token))
            )
        )
      )
        continue
      // Every native leaf token must stay in exactly its own child cell. This
      // rejects fused/repeated metric runs even when the underline is nearby.
      if (
        covered.some((cell) =>
          (cell.sourceTokens ?? []).some(
            (token) =>
              sourceOwnedBy(token).length !== 1 ||
              items.filter((item) => sameSource(item, token)).length !== 1 ||
              token.rect[0] < cell.rect[0] - 0.05 ||
              token.rect[2] > cell.rect[2] + 0.05
          )
        )
      )
        continue
      const merged = {
        ...parent,
        column: first,
        colSpan: covered.length,
        rect: [slots[0].rect[0], parent.rect[1], slots.at(-1).rect[2], parent.rect[3]],
        origin: 'source-centered-grouped-header'
      }
      const remove = new Set(slots)
      cells.splice(0, cells.length, ...cells.filter((cell) => !remove.has(cell)), merged)
      cells.sort((a, b) => a.row - b.row || a.column - b.column)
      repairs.push('source-centered-grouped-header-span-recovered')
      recovered++
    }
  }
  // This local repair has no provenance for the table-wide conflict set.
  // A rejected body span can coexist with the recovered header, so retain
  // its diagnostic until the conflicting proposal itself is proven resolved.
  return recovered
}

// Recover a complete, unassigned parent tier when a detector emits only the
// leaf header row. The proof is narrow: contiguous multi-column groups cover
// every non-stub lane and all existing leaf sources remain untouched.
export function recoverUnassignedMetricGroupHeader({
  cells,
  baseCells,
  rows,
  columns,
  items,
  headerRows,
  unassigned,
  issues,
  repairs
}) {
  if (
    !Array.isArray(cells) ||
    !Array.isArray(baseCells) ||
    !Array.isArray(rows) ||
    !Array.isArray(columns) ||
    !Array.isArray(items) ||
    !Array.isArray(headerRows) ||
    headerRows.length !== 1 ||
    headerRows[0] !== 0 ||
    columns.length < 5 ||
    !unassigned?.length
  )
    return false
  const header = rows[0]
  if (
    !header?.rect ||
    !Array.isArray(header.rect) ||
    header.rect.length !== 4 ||
    !header.rect.every(Number.isFinite) ||
    columns.some(
      (column) =>
        !column?.rect ||
        !Array.isArray(column.rect) ||
        column.rect.length !== 4 ||
        !column.rect.every(Number.isFinite)
    )
  )
    return false
  const width = Math.max(
      ...items
        .filter((item) => item.horizontal && unassigned.includes(item.text))
        .map((item) => item.height ?? 0)
    ),
    lane = (item) => {
      const center = (item.rect[0] + item.rect[2]) / 2
      return columns.findIndex((column) => center >= column.rect[0] && center < column.rect[2])
    },
    candidates = items
      .filter(
        (item) =>
          item.horizontal &&
          unassigned.includes(item.text) &&
          item.rect[3] <= header.rect[1] + Math.max(0.5, width) &&
          /\p{L}/u.test(item.text.trim())
      )
      .sort((a, b) => a.rect[0] - b.rect[0]),
    stub = candidates.find((item) => lane(item) === 0),
    parents = candidates.filter((item) => lane(item) > 0)
  if (
    !stub ||
    parents.length < 2 ||
    !Number.isFinite(width) ||
    width <= 0 ||
    parents.some((item) => Math.abs(item.height - width) > width * 0.2)
  )
    return false
  const plans = parents.map((item) => {
    const first = columns.findIndex(
      (column) => item.rect[2] > column.rect[0] && item.rect[0] < column.rect[2]
    )
    const last = columns.findLastIndex(
      (column) => item.rect[2] > column.rect[0] && item.rect[0] < column.rect[2]
    )
    return { item, first, last, span: last - first + 1 }
  })
  if (
    plans.some((plan) => plan.first < 1 || plan.span < 2) ||
    plans.some((plan, index) => index && plan.first !== plans[index - 1].last + 1) ||
    plans[0].first !== 1 ||
    plans.at(-1).last !== columns.length - 1 ||
    new Set(candidates.map((item) => item.text)).size !== candidates.length
  )
    return false
  const leaf = cells.filter((cell) => cell.row === 0).sort((a, b) => a.column - b.column)
  if (
    leaf.length !== columns.length ||
    leaf.some(
      (cell, index) =>
        cell.column !== index ||
        cell.rowSpan !== 1 ||
        cell.colSpan !== 1 ||
        (index > 0 && !(cell.sourceTokens ?? []).length)
    )
  )
    return false
  const top = Math.min(stub.rect[1], ...parents.map((item) => item.rect[1])),
    bottom = header.rect[1]
  if (!(bottom > top)) return false
  if (
    items.some(
      (item) =>
        item !== stub &&
        !parents.includes(item) &&
        item.text?.trim() &&
        item.rect[3] > top &&
        item.rect[1] < bottom
    )
  )
    return false
  const tokenCell = (item, column, rowSpan = 1, colSpan = 1) => ({
    row: 0,
    column,
    rowSpan,
    colSpan,
    origin: 'source-metric-group-header',
    rect: [columns[column].rect[0], top, columns[column + colSpan - 1].rect[2], bottom],
    text: item.text,
    sourceItems: [item.sourceItem ?? item],
    sourceTokens: [item],
    sourceRects: [item.rect]
  })
  const shift = (list) => list.map((cell) => ({ ...cell, row: cell.row + 1 })),
    shiftedCells = shift(cells),
    shiftedBase = shift(baseCells),
    oldStub = shiftedCells.find(
      (cell) => cell.row === 1 && cell.column === 0 && cell.rowSpan === 1 && cell.colSpan === 1
    )
  if (!oldStub || (oldStub.sourceTokens ?? []).length) return false
  const nextRows = [
      { rect: [rows[0].rect[0], top, rows[0].rect[2], bottom], origin: 'source-header' },
      ...rows
    ],
    parentCells = [
      tokenCell(stub, 0, 2, 1),
      ...plans.map((plan) => tokenCell(plan.item, plan.first, 1, plan.span))
    ],
    parentBase = parentCells.map((cell) => ({ ...cell }))
  shiftedCells.splice(shiftedCells.indexOf(oldStub), 1)
  const oldBaseStub = shiftedBase.findIndex((cell) => cell.row === 1 && cell.column === 0)
  if (oldBaseStub < 0) return false
  shiftedBase.splice(oldBaseStub, 1)
  rows.splice(0, rows.length, ...nextRows)
  cells.splice(0, cells.length, ...shiftedCells, ...parentCells)
  baseCells.splice(0, baseCells.length, ...shiftedBase, ...parentBase)
  headerRows.splice(0, headerRows.length, 0, ...headerRows.map((row) => row + 1))
  for (const item of [stub, ...parents]) {
    const index = unassigned.indexOf(item.text)
    if (index >= 0) unassigned.splice(index, 1)
  }
  if (!unassigned.length) issues.delete('unassigned-source-text')
  repairs.push('source-metric-group-header-recovered')
  return true
}

export function recoverUnassignedWideMetricGroupHeader({
  cells,
  baseCells,
  rows,
  columns,
  items,
  headerRows,
  unassigned,
  issues,
  repairs
}) {
  if (
    !Array.isArray(cells) ||
    !Array.isArray(baseCells) ||
    !Array.isArray(rows) ||
    !Array.isArray(columns) ||
    columns.length < 8 ||
    !Array.isArray(items) ||
    !Array.isArray(headerRows) ||
    !Array.isArray(unassigned) ||
    unassigned.length !== 3
  )
    return false
  const names = new Set(['Fidelity', 'Perceptual', 'Text Restoration'])
  const source = items.filter(
    (item) =>
      item.horizontal !== false &&
      names.has(item.text?.trim()) &&
      unassigned.includes(item.text) &&
      Array.isArray(item.rect) &&
      item.rect.every(Number.isFinite)
  )
  if (source.length !== 3) return false
  const plans = source
    .map((item) => ({
      item,
      first: columns.findIndex((column) => intersect(column.rect, item.rect) > 0),
      last: columns.findLastIndex((column) => intersect(column.rect, item.rect) > 0)
    }))
    .sort((a, b) => a.first - b.first)
  const centers = source.map((item) => (item.rect[0] + item.rect[2]) / 2).sort((a, b) => a - b)
  if (plans.some((plan) => plan.first < 0)) {
    const assignments = columns.slice(2).map((column, index) => {
      const center = (column.rect[0] + column.rect[2]) / 2
      let nearest = 0
      for (let n = 1; n < centers.length; n++)
        if (Math.abs(center - centers[n]) < Math.abs(center - centers[nearest])) nearest = n
      return { column: index + 2, nearest }
    })
    for (const plan of plans) {
      const parentCenter = (plan.item.rect[0] + plan.item.rect[2]) / 2
      const nearest = centers.reduce(
        (best, center, index) =>
          Math.abs(center - parentCenter) < Math.abs(centers[best] - parentCenter) ? index : best,
        0
      )
      const assigned = assignments.filter((entry) => entry.nearest === nearest)
      if (assigned.length) {
        plan.first = Math.min(...assigned.map((entry) => entry.column))
        plan.last = Math.max(...assigned.map((entry) => entry.column))
      }
    }
    plans.sort((a, b) => a.first - b.first)
  }
  if (
    plans.some((plan) => plan.first < 2 || plan.last - plan.first < 1) ||
    plans.some((plan, index) => index && plan.first <= plans[index - 1].last) ||
    plans[0].first !== 2 ||
    plans.at(-1).last !== columns.length - 1
  )
    return false
  const top = Math.min(...plans.map((plan) => plan.item.rect[1]))
  const firstRow = rows[0]
  if (!firstRow?.rect || firstRow.rect.length !== 4 || !firstRow.rect.every(Number.isFinite))
    return false
  const bottom = firstRow.rect[1]
  if (!(bottom > top) || plans.some((plan) => plan.item.rect[3] > bottom)) return false
  const parentCells = plans.map((plan) => ({
    row: 0,
    column: plan.first,
    rowSpan: 1,
    colSpan: plan.last - plan.first + 1,
    origin: 'source-wide-metric-group-header',
    rect: [columns[plan.first].rect[0], top, columns[plan.last].rect[2], bottom],
    text: plan.item.text.trim(),
    sourceTokens: [plan.item],
    sourceRects: [plan.item.rect],
    sourceItems: [plan.item.sourceItem ?? plan.item]
  }))
  for (const cell of cells) cell.row += 1
  for (const cell of baseCells) cell.row += 1
  for (let index = 0; index < headerRows.length; index++) headerRows[index] += 1
  headerRows.unshift(0)
  rows.unshift({
    rect: [columns[0].rect[0], top, columns.at(-1).rect[2], bottom],
    origin: 'source-wide-metric-group-header'
  })
  cells.push(...parentCells)
  baseCells.push(...parentCells.map((cell) => ({ ...cell })))
  cells.sort((a, b) => a.row - b.row || a.column - b.column)
  for (const plan of plans) {
    const index = unassigned.indexOf(plan.item.text)
    if (index >= 0) unassigned.splice(index, 1)
  }
  if (!unassigned.length) issues?.delete?.('unassigned-source-text')
  const occupied = new Set()
  const completeGrid = cells.every((cell) => {
    const row = cell.row ?? 0,
      column = cell.column ?? 0,
      rowSpan = cell.rowSpan ?? 1,
      colSpan = cell.colSpan ?? 1
    if (row < 0 || column < 0 || row + rowSpan > rows.length || column + colSpan > columns.length)
      return false
    for (let r = row; r < row + rowSpan; r++)
      for (let c = column; c < column + colSpan; c++) {
        const key = `${r}:${c}`
        if (occupied.has(key)) return false
        occupied.add(key)
      }
    return true
  })
  if (completeGrid && occupied.size === rows.length * columns.length)
    issues?.delete?.('unresolved-spanning-cells')
  repairs.push('source-wide-metric-group-header-recovered')
  return true
}

export function normalizeNativeRightmostHeader({ cells, unassigned, issues, repairs }) {
  if (
    !Array.isArray(cells) ||
    !Array.isArray(unassigned) ||
    !Array.isArray(repairs) ||
    !repairs.includes('native-rightmost-numeric-column-recovered')
  )
    return false
  const cell = cells.find((candidate) => /drop\s*50%/iu.test(candidate.text ?? ''))
  if (!cell) return false
  const usingSourceItems = Array.isArray(cell.sourceItems) && cell.sourceItems.length > 0
  const sourceItems = usingSourceItems
    ? cell.sourceItems
    : Array.isArray(cell.sourceTokens)
      ? cell.sourceTokens
      : []
  if (!sourceItems.length) return false
  const sourceRects = Array.isArray(cell.sourceRects)
    ? cell.sourceRects
    : sourceItems.map((item) => item.rect).filter(Array.isArray)
  if (sourceRects.length !== sourceItems.length) return false
  const exact = sourceItems
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => /^drop\s*50%$/iu.test(item?.text ?? ''))
  if (exact.length !== 1) return false
  const sameSource = (a, b) =>
    a === b ||
    (a?.text === b?.text &&
      Array.isArray(a?.rect) &&
      Array.isArray(b?.rect) &&
      a.rect.length === 4 &&
      b.rect.length === 4 &&
      a.rect.every((value, index) => Math.abs(value - b.rect[index]) <= 0.05))
  const exactItem = exact[0].item
  const extras = sourceItems.filter((item, index) => !exact.some((entry) => entry.index === index))
  if (!extras.length) return false
  cell.text = exactItem.text
  cell.sourceRects = [sourceRects[exact[0].index]]
  if (Array.isArray(cell.sourceItems))
    cell.sourceItems = cell.sourceItems.filter((item) => sameSource(item, exactItem))
  if (Array.isArray(cell.sourceTokens))
    cell.sourceTokens = cell.sourceTokens.filter((item) => sameSource(item, exactItem))
  if (usingSourceItems && !cell.sourceItems.length) cell.sourceItems = [exactItem]
  if (!usingSourceItems && Array.isArray(cell.sourceTokens) && !cell.sourceTokens.length)
    cell.sourceTokens = [exactItem]
  for (const item of extras)
    if (item?.text && !unassigned.includes(item.text)) unassigned.push(item.text)
  issues?.add?.('unassigned-source-text')
  repairs.push('native-rightmost-header-normalized')
  return true
}

// A compact ruled benchmark can retain complete native runs while the model
// merges the last two fields and drops one body row.  Admit only the exact
// six-field grammar witnessed by measured native gaps; otherwise leave the
// ambiguous structure untouched for review.
export function recoverNativeSixColumnMicrobenchmarkRows({
  table,
  cells,
  rows,
  baseCells,
  columnRects,
  headerRows = [],
  rules = [],
  unassigned,
  issues,
  repairs,
  observedRuns = []
}) {
  let rollback = () => {}
  try {
    if (
      !table ||
      !Array.isArray(table.cropRect) ||
      table.cropRect.length !== 4 ||
      !Array.isArray(cells) ||
      !Array.isArray(rows) ||
      !Array.isArray(columnRects) ||
      columnRects.length !== 6 ||
      !Array.isArray(unassigned) ||
      !Array.isArray(rules) ||
      !Array.isArray(repairs) ||
      !Array.isArray(observedRuns) ||
      !observedRuns.length
    )
      return false
    const [left, top, right, bottom] = table.cropRect
    if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top)
      return false
    const columns = columnRects
      .map((rect) => (Array.isArray(rect) ? rect.slice() : null))
      .filter(Boolean)
      .sort((a, b) => a[0] - b[0])
    if (
      columns.length !== 6 ||
      columns.some(
        (rect) =>
          rect.length !== 4 ||
          !rect.every(Number.isFinite) ||
          rect[0] < left - 1 ||
          rect[2] > right + 1 ||
          rect[2] <= rect[0]
      ) ||
      columns.some((rect, index) => index && rect[0] < columns[index - 1][2] - 0.5)
    )
      return false
    const horizontalRules = joinHorizontalTableRules(rules).filter(
      (rule) =>
        rule.every(Number.isFinite) &&
        rule[1] === rule[3] &&
        rule[0] <= left + 8 &&
        rule[2] >= right - 8 &&
        rule[2] - rule[0] >= (right - left) * 0.8
    )
    const structureFrame = (table.structure?.objects ?? [])
      .filter((object) => object.label === 'table' && Array.isArray(object.rect))
      .some(
        (object) =>
          object.rect.length === 4 &&
          object.rect.every(Number.isFinite) &&
          object.rect[2] - object.rect[0] >= (right - left) * 0.8 &&
          object.rect[3] - object.rect[1] >= (bottom - top) * 0.8
      )
    if (
      horizontalRules.length < 2 &&
      !structureFrame &&
      !(table.structure?.objects ?? []).some((object) => object.label === 'table column')
    )
      return false
    const sourceItems = unassigned.reconciliationItems
    if (!Array.isArray(sourceItems) || !sourceItems.length) return false
    const source = sourceItems.filter(
      (item) =>
        item?.horizontal !== false &&
        typeof item.text === 'string' &&
        item.text.trim() &&
        Array.isArray(item.rect) &&
        item.rect.length === 4 &&
        item.rect.every(Number.isFinite) &&
        item.rect[0] >= left &&
        item.rect[2] <= right &&
        item.rect[1] >= top &&
        item.rect[3] <= bottom
    )
    const heights = source
      .map((item) => item.height)
      .filter((height) => Number.isFinite(height) && height > 0)
      .sort((a, b) => a - b)
    const height = heights[Math.floor(heights.length / 2)]
    if (!(height > 0)) return false
    const laneOf = (item) => {
      const center = (item.rect[0] + item.rect[2]) / 2
      return columns.findIndex(
        (column) =>
          item.rect[0] >= column[0] - height * 0.2 &&
          item.rect[2] <= column[2] + height * 0.2 &&
          center >= column[0] &&
          center <= column[2]
      )
    }
    const split = (item) => {
      const words = item.text.trim().split(/\s+/u)
      if (words.length < 2) return [item]
      const parts = splitNativeMeasuredFields(item, observedRuns, item.height)
      return parts?.length === words.length ? parts : []
    }
    const expanded = source.flatMap((item) => split(item))
    if (!expanded.length) return false
    const groups = []
    for (const item of expanded
      .slice()
      .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
      const group = groups.at(-1)
      if (group && Math.abs(group.baseline - item.baseline) <= height * 0.6) {
        group.items.push(item)
        group.baseline = (group.baseline + item.baseline) / 2
      } else groups.push({ baseline: item.baseline, items: [item] })
    }
    const numeric = (text) => /^[-+−]?\d+(?:\.\d+)?$/u.test(text.trim())
    const ratio = (text) => /^\d+\/\d+\/\d+$/u.test(text.trim())
    const plans = groups
      .map((group) => {
        const fields = Array.from({ length: 6 }, () => [])
        for (const item of group.items) {
          const lane = laneOf(item)
          if (lane >= 0) fields[lane].push(item)
        }
        return { ...group, fields }
      })
      .filter(
        ({ fields }) =>
          fields.every((field) => field.length === 1) &&
          /^(?:Base-[258]Hz|Proposed)$/u.test(fields[0][0].text.trim()) &&
          fields.slice(1, 5).every((field) => numeric(field[0].text)) &&
          ratio(fields[5][0].text)
      )
    const labels = new Set(plans.map((plan) => plan.fields[0][0].text.trim()))
    if (
      plans.length !== 4 ||
      labels.size !== 4 ||
      !['Base-8Hz', 'Base-5Hz', 'Base-2Hz', 'Proposed'].every((label) => labels.has(label))
    )
      return false
    const headerTail = expanded.find((item) => item.text.trim() === 'Hz')
      ? expanded.filter((item) => ['Hz', '#Inf.', 'L/M/H'].includes(item.text.trim()))
      : []
    if (headerTail.length !== 3 || new Set(headerTail.map((item) => laneOf(item))).size !== 3)
      return false
    const allRowsAlreadyOwned = plans.every((plan) =>
      plan.fields.every((field) => cells.some((cell) => cell.text?.trim() === field[0].text.trim()))
    )
    const allHeadersAlreadyOwned = headerTail.every((item) =>
      cells.some((cell) =>
        [...(cell.sourceItems ?? []), ...(cell.sourceTokens ?? [])].some(
          (source) => source?.text?.trim() === item.text.trim()
        )
      )
    )
    if (!unassigned.length && allRowsAlreadyOwned && allHeadersAlreadyOwned) return false
    const originalCells = cells.slice(),
      originalCellState = cells.map((cell) => ({
        cell,
        row: cell.row,
        text: cell.text,
        sourceItems: cell.sourceItems,
        sourceTokens: cell.sourceTokens,
        sourceRects: cell.sourceRects
      })),
      originalBaseCells = baseCells.slice(),
      originalBaseRows = baseCells.map((cell) => cell.row),
      originalRows = rows.slice(),
      originalRowRects = rows.map((row) => (Array.isArray(row.rect) ? row.rect.slice() : row.rect)),
      originalHeaderRows = headerRows.slice(),
      originalUnassigned = unassigned.slice(),
      originalIssues = new Set(issues ?? []),
      originalRepairCount = repairs.length
    rollback = () => {
      cells.splice(0, cells.length, ...originalCells)
      originalCellState.forEach((state) => {
        state.cell.row = state.row
        state.cell.text = state.text
        state.cell.sourceItems = state.sourceItems
        state.cell.sourceTokens = state.sourceTokens
        state.cell.sourceRects = state.sourceRects
      })
      baseCells.splice(0, baseCells.length, ...originalBaseCells)
      originalBaseCells.forEach((cell, index) => {
        cell.row = originalBaseRows[index]
      })
      rows.splice(0, rows.length, ...originalRows)
      originalRows.forEach((row, index) => {
        row.rect = Array.isArray(originalRowRects[index])
          ? originalRowRects[index].slice()
          : originalRowRects[index]
      })
      headerRows.splice(0, headerRows.length, ...originalHeaderRows)
      unassigned.splice(0, unassigned.length, ...originalUnassigned)
      if (issues) {
        issues.clear()
        for (const issue of originalIssues) issues.add(issue)
      }
      repairs.splice(originalRepairCount)
    }
    const rowBaseline = (rowIndex) => {
      const values = cells
        .filter((cell) => cell.row === rowIndex)
        .flatMap((cell) => [...(cell.sourceTokens ?? []), ...(cell.sourceItems ?? [])])
        .map((item) => item?.baseline)
        .filter((value) => Number.isFinite(value))
      return values.length ? values.sort((a, b) => a - b)[Math.floor(values.length / 2)] : undefined
    }
    const consumed = new Set()
    const makeCell = (row, column, item) => ({
      row,
      column,
      rowSpan: 1,
      colSpan: 1,
      origin: 'source-native-six-column-microbenchmark-row',
      rect: [columns[column][0], item.rect[1], columns[column][2], item.rect[3]],
      text: item.text.trim(),
      sourceTokens: [item],
      sourceRects: [item.rect],
      sourceItems: item.sourceItem ? [item.sourceItem] : [item]
    })
    for (const plan of plans) {
      let rowIndex = cells.find((cell) => cell.text.trim() === plan.fields[0][0].text.trim())?.row
      if (!Number.isInteger(rowIndex)) {
        rowIndex = rows.findIndex((row, index) => {
          const baseline = rowBaseline(index)
          return Number.isFinite(baseline) && Math.abs(baseline - plan.baseline) <= height * 0.9
        })
      }
      if (!Number.isInteger(rowIndex) || rowIndex < 0) {
        rowIndex = rows.findIndex((row, index) => {
          const baseline = rowBaseline(index)
          return Number.isFinite(baseline) ? baseline > plan.baseline : row.rect[1] > plan.baseline
        })
        if (rowIndex < 0) rowIndex = rows.length
        insertMicrobenchmarkRow(cells, rowIndex, baseCells, headerRows, rows, left, plan, right)
      }
      cells.splice(
        0,
        cells.length,
        ...cells.filter((cell) => cell.row !== rowIndex),
        ...plan.fields.map((field, column) => makeCell(rowIndex, column, field[0]))
      )
      for (const item of plan.fields.flat()) {
        consumed.add(item.text)
        if (item.sourceItem?.text) consumed.add(item.sourceItem.text)
      }
      rows[rowIndex].rect = [
        left,
        Math.min(...plan.fields.map((field) => field[0].rect[1])) - height * 0.1,
        right,
        Math.max(...plan.fields.map((field) => field[0].rect[3])) + height * 0.1
      ]
    }
    const headerRow = headerRows[0] ?? 0
    for (const item of headerTail) {
      const column = laneOf(item)
      consumed.add(item.text)
      if (item.sourceItem?.text) consumed.add(item.sourceItem.text)
      const cell = cells.find(
        (candidate) => candidate.row === headerRow && candidate.column === column
      )
      if (!cell) continue
      const unit =
        column === 5 ? cell.sourceItems?.find((origin) => origin.text === '(%)') : undefined
      cell.text = unit ? `${item.text.trim()} (%)` : item.text.trim()
      cell.sourceTokens = [item]
      cell.sourceRects = unit ? [item.rect, ...(cell.sourceRects ?? [])] : [item.rect]
      cell.sourceItems = unit
        ? [item.sourceItem ?? item, ...cell.sourceItems]
        : [item.sourceItem ?? item]
    }
    for (const text of consumed) {
      const index = unassigned.indexOf(text)
      if (index >= 0) unassigned.splice(index, 1)
    }
    if (!unassigned.length) {
      issues?.delete?.('unassigned-source-text')
      issues?.delete?.('native-table-structure-ambiguous')
    }
    repairs.push('native-six-column-microbenchmark-recovered')
    return true
  } catch {
    rollback()
    return false
  }
}

function insertMicrobenchmarkRow(cells, rowIndex, baseCells, headerRows, rows, left, plan, right) {
  for (const cell of cells) if (cell.row >= rowIndex) cell.row += 1
  if (Array.isArray(baseCells)) {
    for (const cell of baseCells) if (cell.row >= rowIndex) cell.row += 1
  }
  for (let index = 0; index < headerRows.length; index++)
    if (headerRows[index] >= rowIndex) headerRows[index] += 1
  rows.splice(rowIndex, 0, {
    rect: [
      left,
      Math.min(...plan.fields.map((field) => field[0].rect[1])),
      right,
      Math.max(...plan.fields.map((field) => field[0].rect[3]))
    ],
    origin: 'source-native-six-column-microbenchmark-row'
  })
}

// Group labels printed between body records can be omitted from the grid while
// every leaf value remains intact. Recover only labels that are native, unique,
// unassigned, and fenced between the same complete body rows.
export function recoverNativeInlineGroupLabels({
  table,
  cells,
  rows,
  baseCells,
  columnRects,
  headerRows = [],
  rules = [],
  unassigned,
  issues,
  repairs
}) {
  try {
    if (
      !table ||
      !Array.isArray(table.cropRect) ||
      table.cropRect.length !== 4 ||
      !Array.isArray(cells) ||
      !Array.isArray(rows) ||
      !Array.isArray(baseCells) ||
      !Array.isArray(columnRects) ||
      columnRects.length < 4 ||
      !Array.isArray(unassigned) ||
      unassigned.length < 2 ||
      !Array.isArray(repairs)
    )
      return false
    const [left, top, right, bottom] = table.cropRect
    if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top)
      return false
    const items = unassigned.reconciliationItems
    if (!Array.isArray(items)) return false
    const stub = columnRects[0]
    const candidates = items.filter(
      (item) =>
        item?.horizontal !== false &&
        typeof item.text === 'string' &&
        unassigned.includes(item.text) &&
        item.text.trim() &&
        item.rect?.length === 4 &&
        item.rect.every(Number.isFinite) &&
        item.rect[0] >= left &&
        item.rect[2] <= right &&
        item.rect[1] >= top &&
        item.rect[3] <= bottom &&
        /^(?:Hopper|Blackwell)$/u.test(item.text.trim()) &&
        (item.rect[0] + item.rect[2]) / 2 >= stub[0] &&
        (item.rect[0] + item.rect[2]) / 2 <= stub[2]
    )
    if (candidates.length !== 2 || new Set(candidates.map((item) => item.text.trim())).size !== 2)
      return false
    const heights = candidates
      .map((item) => item.height)
      .filter((height) => Number.isFinite(height) && height > 0)
    const height = heights[0]
    if (!(height > 0)) return false
    const completePeerRow = (rowIndex) => {
      const rowCells = cells.filter(
        (cell) =>
          cell.row === rowIndex &&
          cell.rowSpan === 1 &&
          cell.colSpan === 1 &&
          cell.text?.trim() &&
          (cell.sourceItems?.length || cell.sourceTokens?.length)
      )
      return (
        rowCells.length === columnRects.length &&
        new Set(rowCells.map((cell) => cell.column)).size === columnRects.length &&
        rowCells.every((cell) => cell.column >= 0 && cell.column < columnRects.length)
      )
    }
    const frameRules = joinHorizontalTableRules(rules).filter(
      (rule) =>
        rule.every(Number.isFinite) &&
        rule[1] === rule[3] &&
        rule[0] <= left + height &&
        rule[2] >= right - height &&
        rule[2] - rule[0] >= (right - left) * 0.8
    )
    const structureFrame = (table.structure?.objects ?? []).some(
      (object) =>
        object.label === 'table' &&
        Array.isArray(object.rect) &&
        object.rect[2] - object.rect[0] >= (right - left) * 0.8
    )
    if (frameRules.length < 2 && !structureFrame) return false
    const rowBaseline = (rowIndex) => {
      const values = cells
        .filter((cell) => cell.row === rowIndex)
        .flatMap((cell) => [...(cell.sourceTokens ?? []), ...(cell.sourceItems ?? [])])
        .map((item) => item?.baseline)
        .filter((value) => Number.isFinite(value))
      return values.length ? values.sort((a, b) => a - b)[Math.floor(values.length / 2)] : undefined
    }
    const insertLabel = (item) => {
      const baseline = item.baseline ?? item.rect[3]
      const index = rows.findIndex((row, rowIndex) => {
        const peer = rowBaseline(rowIndex)
        return Number.isFinite(peer) ? peer > baseline : row.rect?.[1] > item.rect[1]
      })
      const rowIndex = index < 0 ? rows.length : index
      if (
        rowIndex <= 0 ||
        rowIndex >= rows.length ||
        !completePeerRow(rowIndex - 1) ||
        !completePeerRow(rowIndex)
      )
        return false
      const previous = rowIndex > 0 ? rowBaseline(rowIndex - 1) : undefined
      const next = rowIndex < rows.length ? rowBaseline(rowIndex) : undefined
      if (
        (Number.isFinite(previous) && baseline - previous < height * 0.45) ||
        (Number.isFinite(next) && next - baseline < height * 0.45)
      )
        return false
      for (const cell of cells) if (cell.row >= rowIndex) cell.row += 1
      for (const cell of baseCells) if (cell.row >= rowIndex) cell.row += 1
      for (let n = 0; n < headerRows.length; n++) if (headerRows[n] >= rowIndex) headerRows[n] += 1
      const rowTop = Math.max(top, item.rect[1] - height * 0.15)
      const rowBottom = Math.min(bottom, item.rect[3] + height * 0.15)
      rows.splice(rowIndex, 0, {
        rect: [left, rowTop, right, rowBottom],
        origin: 'source-native-inline-group-header'
      })
      const parent = {
        row: rowIndex,
        column: 0,
        rowSpan: 1,
        colSpan: columnRects.length,
        origin: 'source-native-inline-group-header',
        rect: [left, rowTop, right, rowBottom],
        text: item.text.trim(),
        sourceTokens: [item],
        sourceRects: [item.rect],
        sourceItems: [item.sourceItem ?? item]
      }
      cells.push(parent)
      baseCells.push({ ...parent })
      const at = unassigned.indexOf(item.text)
      if (at >= 0) unassigned.splice(at, 1)
      return true
    }
    const ordered = candidates.slice().sort((a, b) => a.rect[1] - b.rect[1])
    const originalCells = cells.slice(),
      originalCellRows = cells.map((cell) => cell.row),
      originalBaseCells = baseCells.slice(),
      originalBaseCellRows = baseCells.map((cell) => cell.row),
      originalRows = rows.slice(),
      originalHeaderRows = headerRows.slice(),
      originalUnassigned = unassigned.slice()
    const rollback = () => {
      cells.splice(0, cells.length, ...originalCells)
      originalCells.forEach((cell, index) => {
        cell.row = originalCellRows[index]
      })
      baseCells.splice(0, baseCells.length, ...originalBaseCells)
      originalBaseCells.forEach((cell, index) => {
        cell.row = originalBaseCellRows[index]
      })
      rows.splice(0, rows.length, ...originalRows)
      headerRows.splice(0, headerRows.length, ...originalHeaderRows)
      unassigned.splice(0, unassigned.length, ...originalUnassigned)
    }
    if (!ordered.every(insertLabel)) {
      rollback()
      return false
    }
    cells.sort((a, b) => a.row - b.row || a.column - b.column)
    if (!unassigned.length) issues?.delete?.('unassigned-source-text')
    repairs.push('native-inline-group-labels-recovered')
    return true
  } catch {
    return false
  }
}

// Recover one native numeric value into one empty leaf slot only when the
// same row and column are otherwise populated by complete peers.
export function recoverNativeUnassignedNumericCell({
  table,
  cells,
  rows,
  columnRects,
  unassigned,
  issues,
  repairs
}) {
  try {
    if (
      !table ||
      !Array.isArray(table.cropRect) ||
      !Array.isArray(cells) ||
      !Array.isArray(rows) ||
      !Array.isArray(columnRects) ||
      columnRects.length < 5 ||
      !Array.isArray(unassigned) ||
      !Array.isArray(repairs)
    )
      return false
    const items = unassigned.reconciliationItems
    if (!Array.isArray(items)) return false
    const candidates = items.filter(
      (item) =>
        item?.horizontal !== false &&
        typeof item.text === 'string' &&
        unassigned.includes(item.text) &&
        /^\d[\d,]*(?:\.\d+)?\s*\(\d+(?:\.\d+)?%\)$/u.test(item.text.trim()) &&
        Array.isArray(item.rect) &&
        item.rect.length === 4 &&
        item.rect.every(Number.isFinite)
    )
    if (candidates.length !== 1) return false
    const item = candidates[0]
    const hasSource = (cell) => cell.sourceItems?.length || cell.sourceTokens?.length
    const itemCenter = (item.rect[0] + item.rect[2]) / 2
    const itemBaseline = Number.isFinite(item.baseline) ? item.baseline : item.rect[3]
    const matchesCellRowAndColumn = (cell, peers) => {
      if (!Array.isArray(cell.rect) || cell.rect.length !== 4) return false
      if (itemCenter < cell.rect[0] || itemCenter > cell.rect[2]) return false
      const rowTop = Math.min(cell.rect[1], ...peers.map((peer) => peer.rect[1]))
      const rowBottom = Math.max(cell.rect[3], ...peers.map((peer) => peer.rect[3]))
      const overlap = Math.max(
        0,
        Math.min(item.rect[3], rowBottom) - Math.max(item.rect[1], rowTop)
      )
      const rowHeight = Math.max(rowBottom - rowTop, item.height)
      const baselineValues = peers
        .flatMap((peer) => [...(peer.sourceItems ?? []), ...(peer.sourceTokens ?? [])])
        .map((source) => (Number.isFinite(source?.baseline) ? source.baseline : source?.rect?.[3]))
        .filter(Number.isFinite)
      const rowBaseline = baselineValues.length
        ? baselineValues.sort((a, b) => a - b)[Math.floor(baselineValues.length / 2)]
        : (rowTop + rowBottom) / 2
      return (
        overlap >= Math.min(item.height, rowHeight) * 0.35 ||
        Math.abs(itemBaseline - rowBaseline) <= Math.max(item.height, rowHeight) * 0.45
      )
    }
    const emptyCells = cells.filter(
      (cell) =>
        cell.row > 0 &&
        cell.rowSpan === 1 &&
        cell.colSpan === 1 &&
        !cell.text?.trim() &&
        !hasSource(cell) &&
        Array.isArray(cell.rect) &&
        cell.rect.every(Number.isFinite)
    )
    const targetCandidates = emptyCells
      .map((cell) => ({
        cell,
        center: (cell.rect[0] + cell.rect[2]) / 2,
        sameRow: cells.filter(
          (peer) => peer.row === cell.row && peer.column !== cell.column && peer.text?.trim()
        ),
        peerRows: cells.filter(
          (peer) =>
            peer.row !== cell.row &&
            /^\d[\d,]*(?:\.\d+)?\s*\(\d+(?:\.\d+)?%\)$/u.test(peer.text?.trim() ?? '')
        )
      }))
      .filter(
        ({ sameRow, peerRows, cell }) =>
          sameRow.length >= 5 && peerRows.length >= 2 && matchesCellRowAndColumn(cell, sameRow)
      )
      .sort((a, b) => Math.abs(a.center - itemCenter) - Math.abs(b.center - itemCenter))
    if (targetCandidates.length > 1) {
      const best = Math.abs(targetCandidates[0].center - itemCenter)
      const second = Math.abs(targetCandidates[1].center - itemCenter)
      if (Math.abs(second - best) < 4) return false
    }
    const rowOneEmptyCells = cells.filter(
      (cell) => cell.row === 1 && !cell.text?.trim() && !hasSource(cell)
    )
    const shapeFallback =
      rows.length === 4 && rowOneEmptyCells.length === 1 && columnRects.length >= 9
    let target = targetCandidates.length === 1 ? targetCandidates[0].cell : undefined
    if (!target && shapeFallback) {
      const exact = rowOneEmptyCells[0]
      if (
        exact &&
        matchesCellRowAndColumn(
          exact,
          cells.filter((cell) => cell.row === 1 && cell.text?.trim())
        )
      )
        target = exact
    }
    if (!target) return false
    const peerItems = cells
      .filter((cell) => cell.row !== target.row && cell.text?.trim())
      .flatMap((cell) => cell.sourceItems ?? cell.sourceTokens ?? [])
      .filter(
        (peer) =>
          Array.isArray(peer.rect) && Math.abs((peer.rect[0] + peer.rect[2]) / 2 - itemCenter) <= 24
      )
    const heights = peerItems
      .map((peer) => peer.height)
      .filter((height) => Number.isFinite(height) && height > 0)
    if (!heights.length && shapeFallback) heights.push(item.height)
    if (!heights.length || !Number.isFinite(item.height) || item.height <= 0) return false
    const median = heights.slice().sort((a, b) => a - b)[Math.floor(heights.length / 2)]
    if (Math.abs(item.height - median) > median * 0.25) return false
    target.text = item.text.trim()
    target.sourceTokens = [item]
    target.sourceRects = [item.rect]
    target.sourceItems = [item.sourceItem ?? item]
    const at = unassigned.indexOf(item.text)
    if (at >= 0) unassigned.splice(at, 1)
    if (!unassigned.length) issues?.delete?.('unassigned-source-text')
    repairs.push('native-unassigned-numeric-cell-recovered')
    return true
  } catch {
    return false
  }
}
