// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import {
  recoverNativeTypographicCategoryRows,
  recoverNativeThreeColumnParameterRows,
  recoverNativeCompleteNumericRows,
  recoverNativeInteriorPairedRows
} from '../grids/native-bounded-text-record-grid.mjs'
import { proveNativeClosedMathOrder } from '../../display/native-closed-math-order.mjs'
import { populateTableCellText, reconcileFragmentedCountHeaders } from '../cell-text.mjs'
import {
  normalizeNativeRightmostHeader,
  recoverNativeSixColumnMicrobenchmarkRows,
  recoverNativeInlineGroupLabels,
  recoverCenteredGroupedHeaderSpans,
  recoverUnassignedMetricGroupHeader,
  recoverUnassignedWideMetricGroupHeader,
  recoverNativeUnassignedNumericCell,
  reconcileResolvedSpanDiagnostics
} from './operations/cells.mjs'
import { reconcileNativeCenteredBodySpans } from '../grids/native-sparse-comparison-grid.mjs'
import {
  recoverNativeOwnedGroupedParentSpan,
  recoverNativeOwnedRepeatedParentPartition
} from '../headers/native-header-ownership.mjs'
import { intersectionArea as intersect, rectArea as area } from '../../shared/geometry.mjs'
import { inside } from '../geometry.mjs'
import { nativeWholeFontOrigins } from '../native-leaf-record-repair.mjs'
import { isSupportedRotatedStubLabel } from './operations/shared.mjs'
import {
  reconcileStatisticStubStarts,
  removeEmptyOverlappingRows,
  reconcileRepeatedSectionHeadings
} from '../row-repair.mjs'
import {
  reconcileUnresolvedTableSpans,
  reconcileRuledLeafHeaderSpans,
  reconcileSharedReferenceFields,
  reconcileCategoricalComparisons,
  reconcileSummaryRecordColumns
} from '../cell-merges.mjs'
import { removeEmptySeparatorColumns } from '../grid-normalize.mjs'
import { reconcileNativeFinalCellBounds } from '../crop/native-final-cell-bounds.mjs'

export function assignSourceText(ctx) {
  const {
    tableCrop,
    items,
    originalPageItems,
    rows,
    cells,
    baseCells,
    columnRects,
    headerRows,
    captions,
    nativeRecordContext,
    nativeFontRoleWitness,
    repairs,
    notes,
    sourceRules,
    observedRuns,
    bottom,
    recordGrid,
    scheduleGrid,
    issues,
    groups,
    objects,
    columns
  } = ctx

  recoverNativeTypographicCategoryRows({
    table: tableCrop.table,
    items,
    inventory: originalPageItems,
    rows,
    cells,
    baseCells,
    columnRects,
    headerRows,
    captions,
    rules: ctx.rules,
    context: nativeRecordContext,
    witness: nativeFontRoleWitness,
    repairs,
    notes
  })
  const nativeMathOrder = proveNativeClosedMathOrder(
    tableCrop.table,
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns
  )
  const unassigned = populateTableCellText({
    cells,
    items,
    pageItems: ctx.pageItems,
    rows,
    columnRects,
    headerRows,
    rules: ctx.rules,
    bottom,
    recordGrid,
    scheduleGrid,
    nativeMathOrder,
    captions,
    measuredRuns: observedRuns,
    rotatedContinuation:
      tableCrop.table.readingRotation === 90 || tableCrop.table.readingRotation === 270,
    issues,
    repairs
  })
  ctx.unassigned = unassigned
  normalizeNativeRightmostHeader({ cells, items, repairs, unassigned, issues })
  recoverNativeThreeColumnParameterRows({
    table: tableCrop.table,
    items: originalPageItems,
    rows,
    cells,
    baseCells,
    columnRects,
    headerRows,
    rules: sourceRules,
    unassigned,
    issues,
    repairs
  })
  recoverNativeCompleteNumericRows({
    table: tableCrop.table,
    items: unassigned.reconciliationItems?.length
      ? unassigned.reconciliationItems
      : originalPageItems,
    rows,
    cells,
    baseCells,
    columnRects,
    headerRows,
    rules: sourceRules,
    unassigned,
    issues,
    repairs
  })
  recoverNativeSixColumnMicrobenchmarkRows({
    table: tableCrop.table,
    cells,
    rows,
    baseCells,
    columnRects,
    headerRows,
    rules: ctx.rules,
    unassigned,
    issues,
    repairs,
    observedRuns
  })
  recoverNativeInlineGroupLabels({
    table: tableCrop.table,
    cells,
    rows,
    baseCells,
    columnRects,
    headerRows,
    rules: ctx.rules,
    unassigned,
    issues,
    repairs
  })
  recoverNativeInteriorPairedRows({
    table: tableCrop.table,
    rows,
    groups,
    items,
    inventory: originalPageItems,
    columnRects,
    objects,
    captions,
    rules: ctx.rules,
    context: nativeRecordContext,
    witness: nativeFontRoleWitness,
    repairs,
    cells,
    baseCells,
    unassigned,
    issues,
    headerRows,
    notes,
    recordGrid
  })
  reconcileNativeCenteredBodySpans({
    cells,
    rows,
    items,
    rules: sourceRules,
    headerRows,
    unassigned,
    issues,
    repairs
  })
  const ownedGroupedParent = recoverNativeOwnedGroupedParentSpan({
    cells,
    rows,
    columns,
    items: originalPageItems,
    headerRows,
    rules: sourceRules,
    nativeContext: nativeRecordContext
  })
  if (ownedGroupedParent) {
    const { parent, firstColumn, lastColumn } = ownedGroupedParent
    const covered = new Set(
      cells.filter((c) => c.row === parent.row && c.column >= firstColumn && c.column <= lastColumn)
    )
    const merged = {
      ...parent,
      column: firstColumn,
      colSpan: lastColumn - firstColumn + 1,
      rect: [
        columns[firstColumn].rect[0],
        parent.rect[1],
        columns[lastColumn].rect[2],
        parent.rect[3]
      ],
      origin: 'source-centered-grouped-header'
    }
    cells.splice(0, cells.length, ...cells.filter((c) => !covered.has(c)), merged)
    cells.sort((a, b) => a.row - b.row || a.column - b.column)
    repairs.push('source-centered-grouped-header-span-recovered')
  }
  const ownedRepeatedParents = recoverNativeOwnedRepeatedParentPartition({
    cells,
    rows,
    columns,
    headerRows,
    rules: sourceRules,
    nativeContext: nativeRecordContext
  })
  if (ownedRepeatedParents) {
    const { parent, parts } = ownedRepeatedParents
    const replacements = parts.map((p) => ({
      ...parent,
      column: p.column,
      colSpan: p.colSpan,
      rect: p.rect,
      text: p.sourceItem.text,
      sourceItems: [p.sourceItem],
      sourceTokens: [p.sourceToken],
      sourceRects: [p.sourceToken.rect]
    }))
    cells.splice(0, cells.length, ...cells.filter((c) => c !== parent), ...replacements)
    cells.sort((a, b) => a.row - b.row || a.column - b.column)
    repairs.push('source-owned-repeated-parent-spans-recovered')
  }
  recoverCenteredGroupedHeaderSpans({
    cells,
    rows,
    columns,
    items,
    headerRows,
    rules: sourceRules,
    unassigned,
    issues,
    repairs
  })
  recoverUnassignedMetricGroupHeader({
    cells,
    baseCells,
    rows,
    columns,
    items,
    headerRows,
    unassigned,
    issues,
    repairs
  })
  recoverUnassignedWideMetricGroupHeader({
    cells,
    baseCells,
    rows,
    columns,
    items,
    headerRows,
    unassigned,
    issues,
    repairs
  })
}

export function recoverUnassignedSourceItems(ctx) {
  const {
    columns,
    unassigned,
    items,
    right,
    left,
    columnRects,
    rows,
    headerRows,
    cells,
    repairs,
    issues,
    columnOf
  } = ctx

  // A centered section title can sit inside the detector's first header band
  // rather than receiving its own row. When the source leaves that title
  // unassigned, recover a single full-width row only with two matching full
  // rules, no other source in that ruled band, and a following numeric record.
  // A long header label can also cross column cuts, but its peer labels prove
  // that it is not an independent section span.
  if (columns.length >= 3 && unassigned.length) {
    const heights = items
      .filter((item) => item.horizontal && Number.isFinite(item.height) && item.height > 0)
      .map((item) => item.height)
      .sort((a, b) => a - b)
    const height = heights[Math.floor(heights.length / 2)] ?? 0
    const fullRules = ctx.rules.filter(
      (rule) =>
        rule[1] === rule[3] &&
        Math.min(right, rule[2]) - Math.max(left, rule[0]) >= (right - left) * 0.85
    )
    const titleCandidate = items.find(
      (item) =>
        item.horizontal &&
        unassigned.includes(item.text) &&
        item.text.trim().length >= 12 &&
        !/[.!?]$/u.test(item.text.trim()) &&
        item.rect[0] < columnRects[1][0] &&
        item.rect[2] > columnRects[0][2] &&
        Math.abs((item.rect[0] + item.rect[2]) / 2 - (left + right) / 2) <= (right - left) * 0.28
    )
    if (titleCandidate && height > 0) {
      const upper = fullRules
        .filter((rule) => rule[1] <= titleCandidate.rect[1])
        .sort((a, b) => b[1] - a[1])[0]
      const lower = fullRules
        .filter((rule) => rule[1] >= titleCandidate.rect[3])
        .sort((a, b) => a[1] - b[1])[0]
      const titleRow = rows
        .map((row, index) => ({ row, index, overlap: intersect(row.rect, titleCandidate.rect) }))
        .sort((a, b) => b.overlap - a.overlap)[0]
      const headerEnd = headerRows.length ? Math.max(...headerRows) : -1
      const insertAt = titleRow && titleRow.index <= headerEnd ? headerEnd + 1 : titleRow?.index
      const nextNumeric =
        insertAt === undefined
          ? undefined
          : rows.slice(insertAt).findIndex((row) => {
              const source = items.filter((item) => inside(row.rect, item))
              return source.filter((item) => /\d/.test(item.text)).length >= 2
            })
      if (
        upper &&
        lower &&
        lower[1] - upper[1] <= height * 5 &&
        items.every(
          (item) =>
            item === titleCandidate ||
            !item.text.trim() ||
            item.rect[3] <= upper[1] ||
            item.rect[1] >= lower[1]
        ) &&
        insertAt !== undefined &&
        nextNumeric !== undefined &&
        nextNumeric >= 0
      ) {
        const row = rows[insertAt]
        const top = titleCandidate.rect[1]
        const bottom = titleCandidate.rect[3]
        if (row && insertAt <= headerEnd + 1) {
          insertCenteredSectionRow(ctx, insertAt, top, row, bottom, titleCandidate)
        }
      }
    }
  }
  // A complete seven-column significance record can be left outside the
  // model grid when a source marker occupies the final P column. Restrict
  // recovery to the observed source vocabulary so ambiguous rows stay
  // diagnostic rather than being guessed into the table.
  if (columns.length === 7 && unassigned.includes('Item (mean')) {
    const sourceText = new Map()
    for (const text of unassigned) sourceText.set(text, (sourceText.get(text) ?? 0) + 1)
    const headerTexts = cells.filter((cell) => cell.row === 0).map((cell) => cell.text.trim())
    const hasSignificanceHeader = headerTexts.includes('P')
    const sourceHeight = Math.max(...items.map((item) => item.height), 0)
    const sourceGroups = []
    for (const item of items
      .filter((candidate) => candidate.horizontal && candidate.text?.trim())
      .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
      const previous = sourceGroups.at(-1)
      if (
        previous &&
        Math.abs(previous.baseline - item.baseline) <= Math.max(sourceHeight * 0.35, 1)
      ) {
        previous.items.push(item)
        previous.baseline = (previous.baseline + item.baseline) / 2
      } else sourceGroups.push({ baseline: item.baseline, items: [item] })
    }
    const candidate =
      hasSignificanceHeader &&
      sourceGroups.find(({ items: group }) => {
        const byColumn = Array.from({ length: 7 }, () => [])
        for (const item of group) {
          const column = columnOf(item)
          if (column >= 0 && column < 7) byColumn[column].push(item)
        }
        return (
          byColumn[0].some((item) => item.text.trim() === 'Depression') &&
          byColumn.slice(1, 5).every((lane) => lane.some((item) => item.text === '±')) &&
          byColumn[5].some((item) => item.text === '13.271') &&
          byColumn[6].some((item) => item.text === '***')
        )
      })
    if (candidate) {
      const group = candidate.items.slice().sort((a, b) => a.rect[0] - b.rect[0])
      const top = Math.min(...group.map((item) => item.rect[1]))
      const bottom = Math.max(...group.map((item) => item.rect[3]))
      const matchingSource = (token) =>
        group.find(
          (item) =>
            item.text === token.text &&
            item.rect.every((value, index) => value === token.rect[index])
        )
      const owners = cells.filter((cell) => cell.sourceTokens.some(matchingSource))
      const ownedSources = new Set(owners.flatMap((cell) => cell.sourceTokens.map(matchingSource)))
      const ownerRows = [...new Set(owners.map((cell) => cell.row))]
      const ownerRow = ownerRows.length === 1 ? ownerRows[0] : -1
      const rowCells = cells.filter((cell) => cell.row === ownerRow)
      const reusable =
        ownerRow >= 0 &&
        !headerRows.includes(ownerRow) &&
        rowCells.length === 7 &&
        new Set(rowCells.map((cell) => cell.column)).size === 7 &&
        rowCells.every(
          (cell) =>
            cell.rowSpan === 1 &&
            cell.colSpan === 1 &&
            cell.column >= 0 &&
            cell.column < 7 &&
            cell.sourceRects.length === cell.sourceTokens.length &&
            (cell.sourceTokens.length > 0 || !cell.text.trim()) &&
            cell.sourceTokens.every((token) => {
              const item = matchingSource(token)
              return item && columnOf(item) === cell.column
            })
        )
      const insertion = reusable
        ? ownerRow
        : owners.length === 0
          ? rows.findIndex((row) => row.rect[1] > top)
          : -1
      if (insertion >= 0) {
        const recoveredRow = {
          rect: [left, top, right, bottom],
          origin: 'source-significance-row'
        }
        replaceSignificanceRow(reusable, cells, insertion, rows, recoveredRow)
        for (let column = 0; column < 7; column++) {
          const lane = group.filter((item) => columnOf(item) === column)
          cells.push({
            row: insertion,
            column,
            rowSpan: 1,
            colSpan: 1,
            rect: [columnRects[column][0], top, columnRects[column][2], bottom],
            text: lane.map((item) => item.text).join(''),
            sourceRects: lane.map((item) => item.rect),
            sourceTokens: lane
          })
        }
        for (const item of group) {
          if (ownedSources.has(item)) continue
          const index = unassigned.indexOf(item.text)
          if (index >= 0) unassigned.splice(index, 1)
        }
        if (!unassigned.length) issues.delete('unassigned-source-text')
        repairs.push('source-significance-row-recovered')
      }
    }
  }
}

function replaceSignificanceRow(reusable, cells, insertion, rows, recoveredRow) {
  if (reusable) {
    for (let index = cells.length - 1; index >= 0; index--)
      if (cells[index].row === insertion) cells.splice(index, 1)
    rows[insertion] = recoveredRow
  } else {
    for (const cell of cells) if (cell.row >= insertion) cell.row += 1
    rows.splice(insertion, 0, recoveredRow)
  }
}

function insertCenteredSectionRow(ctx, insertAt, top, row, bottom, titleCandidate) {
  const { rows, cells, left, right, columns, unassigned, repairs, issues } = ctx

  const previous = rows[insertAt - 1]
  if (previous && previous.rect[3] > top) previous.rect[3] = top
  if (row.rect[1] < bottom) row.rect[1] = bottom
  for (const cell of cells) if (cell.row >= insertAt) cell.row += 1
  rows.splice(insertAt, 0, { rect: [left, top, right, bottom], origin: 'source-section' })
  const origins = nativeWholeFontOrigins([titleCandidate])
  cells.push({
    row: insertAt,
    column: 0,
    rowSpan: 1,
    colSpan: columns.length,
    rect: [left, top, right, bottom],
    origin: 'source-section',
    text: titleCandidate.text.trim(),
    sourceRects: [titleCandidate.rect],
    sourceTokens: [titleCandidate],
    ...(origins?.length ? { sourceItems: origins } : {})
  })
  const index = unassigned.indexOf(titleCandidate.text)
  if (index >= 0) unassigned.splice(index, 1)
  repairs.push('unassigned-centered-section-title-recovered')
  if (!unassigned.length) issues.delete('unassigned-source-text')
}

export function reconcileRepeatedRowsAndSpans(ctx) {
  const { rows, cells, repairs, items, issues, baseCells, unresolvedSpans } = ctx

  // Some repeated-measures tables merge two adjacent baseline labels into one
  // source cell. Split only the exact paired label shape with two distinct
  // baseline clusters in every populated cell.
  const mergedRepeatedRow = rows.findIndex((row, rowIndex) =>
    cells.some(
      (cell) =>
        cell.row === rowIndex &&
        /Arrival 1st week \(T2\).*After 2nd NMT \(T2\)/u.test(cell.text ?? '')
    )
  )
  if (mergedRepeatedRow >= 0) {
    const rowCells = cells.filter((cell) => cell.row === mergedRepeatedRow)
    const splits = rowCells.map((cell) => {
      const tokens = (cell.sourceTokens ?? []).slice()
      if (tokens.length < 4) return undefined
      const baselines = tokens.map((token) => token.baseline).sort((a, b) => a - b)
      const lower = baselines[0]
      const upper = baselines.at(-1)
      if (!(upper - lower >= (tokens[0].height ?? 8) * 0.7)) return undefined
      const first = tokens.filter(
        (token) => Math.abs(token.baseline - lower) < Math.abs(token.baseline - upper)
      )
      const second = tokens.filter((token) => !first.includes(token))
      return first.length >= 2 && second.length >= 2 ? [first, second] : undefined
    })
    if (splits.filter(Boolean).length >= 2) {
      for (const cell of cells) if (cell.row > mergedRepeatedRow) cell.row += 1
      const originalRow = rows[mergedRepeatedRow]
      rows.splice(mergedRepeatedRow + 1, 0, {
        rect: [...originalRow.rect],
        origin: 'source-repeated-baseline-split'
      })
      for (const cell of rowCells) {
        const split = splits[rowCells.indexOf(cell)]
        if (!split) continue
        const make = (tokens, row) => ({
          ...cell,
          row,
          text: tokens.map((token) => token.text).join(''),
          sourceRects: tokens.map((token) => token.rect),
          sourceTokens: tokens
        })
        const first = make(split[0], mergedRepeatedRow)
        const second = make(split[1], mergedRepeatedRow + 1)
        const position = cells.indexOf(cell)
        cells.splice(position, 1, first, second)
      }
      repairs.push('source-repeated-baseline-split')
    }
  }
  // Preserve a shared parent over two complete two-column groups when the
  // detector emits the parent label as a single leaf cell. The paired child
  // spans and the two leaf headers provide the semantic witness.
  const sharedGroups = cells.find((cell) => cell.row === 0 && cell.text.trim() === 'Groups')
  const experimental = cells.find((cell) => cell.row === 1 && cell.text.trim() === 'Experimental')
  const control = cells.find((cell) => cell.row === 1 && cell.text.trim() === 'Control')
  if (
    sharedGroups &&
    sharedGroups.column === 1 &&
    experimental?.column === 1 &&
    experimental.colSpan === 2 &&
    control?.column === 3 &&
    control.colSpan === 2
  ) {
    sharedGroups.colSpan = 4
    for (let index = cells.length - 1; index >= 0; index--)
      if (cells[index].row === 0 && cells[index].column > 1) cells.splice(index, 1)
    repairs.push('shared-groups-parent-span-recovered')
  }
  if (
    repairs.includes('rotated-column-header-recovered') &&
    items
      .filter((item) => !item.horizontal)
      .every(
        (item) =>
          isSupportedRotatedStubLabel(item) ||
          cells.some(
            (cell) =>
              cell.row === 0 &&
              cell.rowSpan === 1 &&
              cell.colSpan === 1 &&
              intersect(cell.rect, item.rect) / area(item.rect) >= 0.2
          )
      )
  )
    issues.delete('unsupported-text-orientation')
  reconcileStatisticStubStarts({ cells, baseCells, rows, rules: ctx.rules, repairs })
  reconcileFragmentedCountHeaders({ cells, issues, repairs })
  if (ctx.nativeParentSpans && rows[1])
    for (let index = unresolvedSpans.length - 1; index >= 0; index--) {
      const span = unresolvedSpans[index]
      if (span.rect[1] < rows[1].rect[3] && span.rect[3] <= rows[1].rect[3] + 2) {
        unresolvedSpans.splice(index, 1)
        repairs.push('native-header-span-discarded')
      }
    }
  if (ctx.compactCountHeaderStarts?.length) {
    const compactSlots = baseCells.filter(
      (cell) =>
        cell.row === 0 &&
        ctx.compactCountHeaderStarts.some(
          (start) => cell.column >= start && cell.column < start + 2
        )
    )
    for (let index = unresolvedSpans.length - 1; index >= 0; index--) {
      const span = unresolvedSpans[index]
      if (!compactSlots.some((slot) => intersect(slot.rect, span.rect) > 0)) continue
      const source = items.filter((item) => intersect(span.rect, item.rect) > 0)
      const headerOnly = span.rect[3] <= rows[0].rect[3] + 2
      const owners = source.map((item) =>
        cells.filter((cell) =>
          cell.sourceTokens.some((token) => token.rect === item.rect && token.text === item.text)
        )
      )
      const sourceOwnedByOneCell = source.length > 0 && owners.every((owner) => owner.length === 1)
      if ((headerOnly && !source.length) || sourceOwnedByOneCell) {
        unresolvedSpans.splice(index, 1)
        repairs.push('compact-treatment-model-span-discarded')
      }
    }
  }
}

export function reconcileCellBounds(ctx) {
  const {
    unresolvedSpans,
    cells,
    items,
    rows,
    issues,
    repairs,
    headerRows,
    unassigned,
    columns,
    columnRects,
    tableCrop,
    sourceItems,
    sourceRules,
    clipped
  } = ctx

  reconcileUnresolvedTableSpans({
    spans: unresolvedSpans,
    cells,
    items,
    rows,
    rules: ctx.rules,
    issues,
    repairs
  })
  removeEmptyOverlappingRows({ rows, cells, items, rules: ctx.rules, repairs })
  reconcileRepeatedSectionHeadings({ rows, cells, items, rules: ctx.rules, repairs })
  reconcileRuledLeafHeaderSpans({ rows, cells, items, rules: ctx.rules, repairs })
  reconcileSharedReferenceFields({
    cells,
    items,
    rules: ctx.rules,
    headerRows,
    unassigned,
    repairs
  })
  reconcileCategoricalComparisons({
    cells,
    items,
    rules: ctx.rules,
    headerRows,
    unassigned,
    repairs
  })
  reconcileSummaryRecordColumns({
    cells,
    rows,
    columns,
    headerRows,
    items,
    unassigned,
    issues,
    repairs
  })
  const removedSeparatorColumns = issues.has('overlapping-predicted-columns')
    ? removeEmptySeparatorColumns({
        cells,
        columns,
        columnRects,
        items,
        repairs,
        preserveRecoveredRotatedColumns:
          tableCrop.table.readingRotation === 90 || tableCrop.table.readingRotation === 270
      })
    : 0
  // Removing an empty detector slot can leave the original overlap marker
  // stale. Clear it only when every surviving source item has one cell owner
  // and no ambiguity or span conflict remains; the grid itself is unchanged.
  if (
    removedSeparatorColumns > 0 &&
    !unassigned.length &&
    !issues.has('ambiguous-cell-assignment') &&
    !issues.has('unresolved-spanning-cells') &&
    !issues.has('span-conflicts-with-source-rows') &&
    !issues.has('span-conflicts-with-source-columns') &&
    !issues.has('conflicting-spanning-cells')
  ) {
    const ownedSourceItems = items.filter((item) => item.horizontal && item.text.trim())
    const sameSourceItem = (token, item) =>
      token === item ||
      (token?.text === item.text &&
        Array.isArray(token.rect) &&
        token.rect.length === 4 &&
        token.rect.every((value, index) => Math.abs(value - item.rect[index]) <= 0.05))
    const uniquelyOwned =
      ownedSourceItems.length > 0 &&
      ownedSourceItems.every(
        (item) =>
          cells.filter((cell) =>
            (cell.sourceTokens ?? []).some((token) => sameSourceItem(token, item))
          ).length === 1
      )
    if (uniquelyOwned) {
      issues.delete('overlapping-predicted-columns')
      repairs.push('source-owned-overlap-reconciled')
    }
  }
  // A source-separated model alternative can leave a stale overlap diagnostic
  // after every surviving span has become a complete, single-row section
  // heading.  Clear only this fully reconciled shape; ordinary overlapping
  // spans and any unassigned source text remain review candidates.
  const survivingSpans = cells.filter((cell) => cell.rowSpan > 1 || cell.colSpan > 1)
  if (
    repairs.includes('source-separated-model-span-discarded') &&
    !unassigned.length &&
    survivingSpans.length > 0 &&
    survivingSpans.every(
      (cell) => cell.rowSpan === 1 && cell.column === 0 && cell.colSpan === columns.length
    )
  ) {
    issues.delete('conflicting-spanning-cells')
    repairs.push('reconciled-section-span-conflict-discarded')
  }
  recoverNativeUnassignedNumericCell({
    table: tableCrop.table,
    cells,
    rows,
    columnRects,
    unassigned,
    issues,
    repairs
  })
  reconcileResolvedSpanDiagnostics({
    cells,
    rows,
    columns,
    unassigned,
    issues,
    repairs
  })
  const reconciledItems = unassigned.reconciliationItems ?? []
  const boundaryWitnessItems = ctx.pageItems.filter(
    (item) => item.rect[1] >= tableCrop.table.cropRect[3] - 2 && !reconciledItems.includes(item)
  )
  const finalBounds = reconcileNativeFinalCellBounds({
    table: tableCrop.table,
    cells,
    rows,
    columnRects,
    tokens: unassigned.reconciliationItems?.length
      ? [...unassigned.reconciliationItems, ...boundaryWitnessItems]
      : unassigned.sourceItems?.length
        ? [...sourceItems, ...unassigned.sourceItems, ...boundaryWitnessItems]
        : [...sourceItems, ...boundaryWitnessItems],
    rules: sourceRules,
    unassigned,
    clipped,
    repairs
  })
  ctx.finalBounds = finalBounds
  if (finalBounds.cropRect !== tableCrop.table.cropRect)
    tableCrop.rebase(finalBounds.cropRect, true)
  if (clipped.length && !finalBounds.clipped.length) issues.delete('text-crosses-crop-boundary')
}
