// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { repairNativeEmptyCellRectangles, proveNativeMeasuredCellSplits } from '../cell-text.mjs'
import { recoverNativeFusedStackedScalarOwners } from '../grids/native-stacked-uncertainty.mjs'
import { recoverNativeAssignedFrameCrop } from './operations/output-crop.mjs'
import { proveNativeAssignedClosedTableFrame } from '../evidence.mjs'
import { intersectionArea as intersect } from '../../shared/geometry.mjs'
import { inside } from '../geometry.mjs'
import {
  proveNativeTerminalFencedSection,
  recoverRuledInteriorSectionRows
} from '../native-fenced-section.mjs'
import {
  nativeWholeFontOrigins,
  proveNativeUnprintedSeparatorFaces,
  proveNativeTerminalLiteralOwners,
  nativeChangedCellOrigins,
  proveNativeUniqueCenteredLiteralHeadings,
  nativeRecoveredCellOrigins,
  proveNativeWrappedLiteralDescriptionOwners,
  proveNativePartialRuleParentOwners,
  proveNativeFencedSingleLineStubOwners,
  proveNativeFencedCompositeStubOwners,
  proveNativeFencedMultilineStubOwners,
  proveNativeFencedPairedRecordOwners,
  proveNativeTjAnchorLiteralLeaves,
  proveNativeCompleteOrdinaryRecordOwners,
  proveNativeFencedTwoLineStubOwners,
  proveNativeCompleteRecordRowOwners,
  proveNativeNoteCalibratedHeaderMarker,
  proveNativeTerminalOrdinaryPeerRecords,
  proveNativeMiddleOrdinaryPeerRecords,
  proveNativeFencedMergedRecordOwners,
  proveNativeSingleOrdinaryRecordOwners,
  proveNativeCalibratedWrappedLeafOwners,
  recoverNativeFirstRecordContinuations
} from '../native-leaf-record-repair.mjs'
import { nativeRecordRuns } from './operations/record-evidence.mjs'
import { nativeRecordText } from './operations/shared.mjs'
import {
  recoverNativeFencedComparisonPair,
  recoverCenteredNumericRows,
  recoverNativeParallelNumericRows
} from './operations/record-repairs.mjs'

export function buildOutputGrid(ctx) {
  const {
    rows,
    columns,
    cells,
    hasOwnedColumn,
    firstOwnedColumn,
    repairs,
    observedRuns,
    tableCrop,
    sourceRules,
    nativeRecordContext,
    issues,
    unassigned,
    items,
    columnRects,
    captions
  } = ctx

  const grid = rows.map(() =>
    Array.from(
      {
        length:
          columns.length - (ctx.outputCells === cells || !hasOwnedColumn ? 0 : firstOwnedColumn)
      },
      () => ''
    )
  )
  ctx.grid = grid
  if (
    repairNativeEmptyCellRectangles(
      ctx.outputCells,
      rows,
      columns.map((c) => c.rect)
    )
  )
    repairs.push('native-empty-slot-rectangle-restored')
  for (const cell of ctx.outputCells) grid[cell.row][cell.column] = cell.text
  for (const proof of proveNativeMeasuredCellSplits(
    { cells: ctx.outputCells, grid },
    ctx.pageItems,
    observedRuns
  )) {
    const { cell, parts } = proof,
      neighbor = ctx.outputCells.find((c) => c.row === cell.row && c.column === cell.column + 1)
    if (neighbor && (neighbor.text.trim() || neighbor.sourceTokens?.length)) continue
    const replacements = parts.map((part, n) => {
      const header = ctx.outputCells.find((c) => c.row === 0 && c.column === cell.column + n),
        replacement = {
          ...cell,
          column: cell.column + n,
          colSpan: 1,
          rect: [header.rect[0], cell.rect[1], header.rect[2], cell.rect[3]],
          text: part.text,
          sourceTokens: [part],
          sourceRects: [part.rect]
        }
      delete replacement.textRuns
      return replacement
    })
    if (neighbor) ctx.outputCells.splice(ctx.outputCells.indexOf(neighbor), 1)
    ctx.outputCells.splice(ctx.outputCells.indexOf(cell), 1, ...replacements)
    for (const c of replacements) grid[c.row][c.column] = c.text
    repairs.push(proof.repair)
  }
  const fusedStackedScalar = recoverNativeFusedStackedScalarOwners(
    {
      cropRect: ctx.outputCrop,
      readingRotation: tableCrop.table.readingRotation,
      cells: ctx.outputCells,
      grid
    },
    ctx.pageItems,
    sourceRules,
    observedRuns,
    nativeRecordContext
  )
  if (fusedStackedScalar) {
    const { donor, target, label, targetTokens, runs, donorOrigins, targetOrigins } =
      fusedStackedScalar
    const left = {
      ...donor,
      ...donorOrigins,
      text: label.text,
      sourceTokens: [label],
      sourceRects: [label.rect]
    }
    const right = {
      ...target,
      ...targetOrigins,
      text: runs.map((r) => r.text).join(''),
      textRuns: runs,
      sourceTokens: targetTokens,
      sourceRects: targetTokens.map((i) => i.rect)
    }
    if (left.sourceItems === undefined) delete left.sourceItems
    if (right.sourceItems === undefined) delete right.sourceItems
    ctx.outputCells = ctx.outputCells.map((cell) =>
      cell === donor ? left : cell === target ? right : cell
    )
    grid[left.row][left.column] = left.text
    grid[right.row][right.column] = right.text
    repairs.push('native-measured-prose-scalar-cell-split')
  }
  const restoredFrame = recoverNativeAssignedFrameCrop(
    { cropRect: ctx.outputCrop, grid, cells: ctx.outputCells, issues: [...issues], unassigned },
    ctx.pageItems,
    sourceRules,
    ctx.outputClipped
  )
  if (restoredFrame) {
    ctx.outputCrop = restoredFrame
    ctx.outputClipped = []
    issues.delete('text-crosses-crop-boundary')
    repairs.push('native-assigned-closed-frame-restored')
  }
  const assignedFrame =
    !ctx.leadingDenseRecordRecovered &&
    proveNativeAssignedClosedTableFrame(
      { cropRect: ctx.outputCrop, grid, cells: ctx.outputCells },
      ctx.pageItems,
      sourceRules
    )
  if (assignedFrame) {
    const closedCrop = [
      Math.max(ctx.outputCrop[0], assignedFrame.cropRect[0] - 2),
      ctx.outputCrop[1],
      Math.min(ctx.outputCrop[2], assignedFrame.cropRect[2] + 2),
      ctx.outputCrop[3]
    ]
    const bounded = (r) => [
      Math.max(r[0], closedCrop[0]),
      Math.max(r[1], closedCrop[1]),
      Math.min(r[2], closedCrop[2]),
      Math.min(r[3], closedCrop[3])
    ]
    const cellRects = ctx.outputCells.map((c) => bounded(c.rect)),
      rowRects = rows.map((r) => bounded(r.rect))
    if (
      closedCrop.some((v, n) => Math.abs(v - ctx.outputCrop[n]) > 0.05) &&
      [...cellRects, ...rowRects].every((r) => r[2] > r[0] && r[3] > r[1])
    ) {
      ctx.outputCrop = closedCrop
      ctx.outputCells.forEach((cell, n) => {
        cell.rect = cellRects[n]
      })
      rows.forEach((row, n) => {
        row.rect = rowRects[n]
      })
      ctx.outputClipped = ctx.outputClipped.filter(
        (i) => intersect(i.rect, ctx.outputCrop) > 0 && !inside(ctx.outputCrop, i)
      )
      if (!ctx.outputClipped.length) issues.delete('text-crosses-crop-boundary')
      repairs.push('native-assigned-closed-frame-crop-trimmed')
    }
  }
  // This Source-only repair follows crop proofs and grants no new crop authority.
  const terminalSection = proveNativeTerminalFencedSection({
    table: { ...tableCrop.table, cropRect: ctx.outputCrop },
    items,
    rows,
    columnRects,
    cells: ctx.outputCells,
    unassigned,
    captions,
    spans: [],
    rules: ctx.rules,
    context: nativeRecordContext
  })
  if (terminalSection) {
    const { item, insertAt, rect } = terminalSection
    for (const cell of ctx.outputCells) if (cell.row >= insertAt) cell.row++
    rows.splice(insertAt, 0, { rect, origin: 'source-section' })
    ctx.outputCells.push({
      row: insertAt,
      column: 0,
      rowSpan: 1,
      colSpan: columns.length,
      rect,
      origin: 'source-section',
      text: item.text,
      sourceRects: [item.rect],
      sourceTokens: [item],
      sourceItems: nativeWholeFontOrigins([item])
    })
    grid.splice(insertAt, 0, [item.text, ...Array(columns.length - 1).fill('')])
    unassigned.splice(unassigned.indexOf(item.text), 1)
    repairs.push('native-terminal-fenced-section-recovered')
    if (!unassigned.length) issues.delete('unassigned-source-text')
  }
}

export function recoverTerminalOwners(ctx) {
  const {
    grid,
    notes,
    tableCrop,
    captions,
    sourceRules,
    repairs,
    observedRuns,
    unassigned,
    issues,
    rows
  } = ctx

  const unprintedFaces = proveNativeUnprintedSeparatorFaces(
    {
      cropRect: ctx.outputCrop,
      grid,
      cells: ctx.outputCells,
      notes,
      readingRotation: tableCrop.table.readingRotation
    },
    ctx.pageItems,
    captions,
    sourceRules
  )
  if (unprintedFaces) {
    const { keep, cuts } = unprintedFaces
    ctx.outputCells = ctx.outputCells
      .filter((c) => keep.includes(c.column))
      .map((cell) => {
        const column = keep.indexOf(cell.column)
        return {
          ...cell,
          column,
          rect: [cuts[column], cell.rect[1], cuts[column + 1], cell.rect[3]]
        }
      })
    grid.splice(0, grid.length, ...grid.map((row) => keep.map((column) => row[column])))
    repairs.push('native-unprinted-separator-faces-recovered')
  }
  const literalOwnerTable = {
    cropRect: ctx.outputCrop,
    grid,
    cells: ctx.outputCells,
    notes,
    readingRotation: tableCrop.table.readingRotation
  }
  ctx.literalOwnerTable = literalOwnerTable
  const terminalOwners = proveNativeTerminalLiteralOwners(
    literalOwnerTable,
    ctx.pageItems,
    captions,
    sourceRules
  )
  if (terminalOwners) {
    const { donors, groups, cut, baselineHeight } = terminalOwners
    for (const [row, donor] of donors.entries()) {
      const replacements = groups[row].map((sourceTokens, n) => {
        const runs = nativeRecordRuns(sourceTokens, { baselineHeight }),
          cell = {
            ...donor,
            ...nativeChangedCellOrigins([donor], ctx.pageItems, sourceTokens),
            column: 4 + n,
            rect: [n ? cut : donor.rect[0], donor.rect[1], n ? donor.rect[2] : cut, donor.rect[3]],
            text: nativeRecordText(sourceTokens, { baselineHeight }),
            sourceTokens,
            sourceRects: sourceTokens.map((i) => i.rect)
          }
        if (runs.some((r) => r.position !== 'normal')) cell.textRuns = runs
        else delete cell.textRuns
        return cell
      })
      ctx.outputCells.splice(ctx.outputCells.indexOf(donor), 1, ...replacements)
      grid[row].splice(4, 1, ...replacements.map((c) => c.text))
    }
    repairs.push('native-terminal-literal-owners-recovered')
  }
  const centeredHeadings = proveNativeUniqueCenteredLiteralHeadings(
    { ...literalOwnerTable, cells: ctx.outputCells },
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns
  )
  if (centeredHeadings) {
    const { headings, original, cuts, top, bottom, baselineHeight } = centeredHeadings,
      headers = headings.map((sourceTokens, column) => ({
        row: 0,
        column,
        rowSpan: 1,
        colSpan: 1,
        rect: [cuts[column], top, cuts[column + 1], bottom],
        text: nativeRecordText(sourceTokens, { baselineHeight }),
        sourceTokens,
        sourceRects: sourceTokens.map((i) => i.rect),
        origin: 'source-printed-header'
      }))
    const conservedHeaders = nativeRecoveredCellOrigins(ctx.outputCells, headers, ctx.pageItems)
    if (conservedHeaders) {
      ctx.outputCells = [...conservedHeaders, ...ctx.outputCells.filter((c) => c.row > 0)]
      grid[0] = conservedHeaders.map((c) => c.text)
      for (const i of original) {
        const n = unassigned.indexOf(i.text)
        if (n >= 0) unassigned.splice(n, 1)
      }
      if (!unassigned.length) issues.delete('unassigned-source-text')
      // The complete body owners and this unique, fully contained six-heading
      // partition specifically replace the conflicting old header ownership.
      issues.delete('span-conflicts-with-source-columns')
      repairs.push('native-unique-centered-literal-headings-recovered')
    }
  }
  const wrappedDescriptionOwners = proveNativeWrappedLiteralDescriptionOwners(
    { ...literalOwnerTable, cells: ctx.outputCells },
    ctx.pageItems,
    captions,
    sourceRules
  )
  if (wrappedDescriptionOwners) {
    const {
        headings,
        records,
        retained,
        cuts,
        rowCuts,
        top,
        divider,
        source,
        scriptParents,
        baselineHeight
      } = wrappedDescriptionOwners,
      options = { baselineHeight, scriptParents },
      replacements = []
    for (let row = 0; row < 5; row++) {
      for (let column = 0; column < 5; column++) {
        const prior =
          row && column !== 1
            ? retained.find((p) => p.cell.row === row && p.column === column)
            : undefined
        if (prior) {
          replacements.push({ ...prior.cell, column })
          continue
        }
        const sourceTokens = row ? records[row - 1][column] : headings[column],
          runs = nativeRecordRuns(sourceTokens, options)
        replacements.push({
          row,
          column,
          rowSpan: 1,
          colSpan: 1,
          rect: [
            cuts[column],
            row ? rowCuts[row - 1] : top,
            cuts[column + 1],
            row ? rowCuts[row] : divider
          ],
          text: nativeRecordText(sourceTokens, options),
          ...(runs.some((r) => r.position !== 'normal') ? { textRuns: runs } : {}),
          sourceTokens,
          sourceRects: sourceTokens.map((i) => i.rect),
          origin: row ? 'source-complete-record' : 'source-printed-header'
        })
      }
    }
    ctx.outputCells = replacements
    grid.splice(
      0,
      grid.length,
      ...rows.map((_, row) => replacements.filter((c) => c.row === row).map((c) => c.text))
    )
    for (const i of source) {
      const n = unassigned.indexOf(i.text)
      if (n >= 0) unassigned.splice(n, 1)
    }
    if (!unassigned.length) issues.delete('unassigned-source-text')
    // Five separated native faces specifically replace the old overlapping
    // model columns; each existing ordinary peer owner was checked first.
    issues.delete('overlapping-predicted-columns')
    repairs.push('native-wrapped-literal-description-owners-recovered')
  }
}

export function recoverFencedStubOwners(ctx) {
  const {
    literalOwnerTable,
    captions,
    sourceRules,
    observedRuns,
    grid,
    repairs,
    unassigned,
    alignedLiteralColumns,
    issues,
    rows
  } = ctx

  const partialRuleParents = proveNativePartialRuleParentOwners(
    { ...literalOwnerTable, cells: ctx.outputCells },
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns
  )
  if (partialRuleParents) {
    for (const { donors, sourceTokens, rect } of partialRuleParents.replacements) {
      const donor = donors[0],
        replacement = {
          ...donor,
          colSpan: 2,
          rect,
          text: nativeRecordText(sourceTokens, partialRuleParents),
          sourceTokens,
          sourceRects: sourceTokens.map((i) => i.rect)
        }
      delete replacement.textRuns
      ctx.outputCells.splice(ctx.outputCells.indexOf(donor), 1, replacement)
      ctx.outputCells.splice(ctx.outputCells.indexOf(donors[1]), 1)
      grid[0][donor.column] = replacement.text
      grid[0][donor.column + 1] = ''
    }
    repairs.push('native-partial-rule-parent-owners-recovered')
  }
  const fencedSingleLineStubs = proveNativeFencedSingleLineStubOwners(
    { ...literalOwnerTable, cells: ctx.outputCells },
    ctx.pageItems,
    captions,
    sourceRules
  )
  if (fencedSingleLineStubs) {
    for (const { row, rowSpan, donors, sourceTokens, rect } of fencedSingleLineStubs.replacements) {
      const replacement = {
        ...donors[0],
        row,
        rowSpan,
        rect,
        text: sourceTokens[0].text,
        sourceTokens,
        sourceRects: sourceTokens.map((i) => i.rect)
      }
      delete replacement.textRuns
      ctx.outputCells.splice(ctx.outputCells.indexOf(donors[0]), 1, replacement)
      for (const donor of donors.slice(1)) ctx.outputCells.splice(ctx.outputCells.indexOf(donor), 1)
      grid[row][0] = replacement.text
      for (let next = row + 1; next < row + rowSpan; next++) grid[next][0] = ''
    }
    repairs.push('native-fenced-single-line-stub-owners-recovered')
  }
  const fencedCompositeStubs = proveNativeFencedCompositeStubOwners(
    { ...literalOwnerTable, cells: ctx.outputCells, grid, unassigned },
    ctx.pageItems,
    captions,
    sourceRules
  )
  if (fencedCompositeStubs) {
    for (const { row, rowSpan, donors, original, rect } of fencedCompositeStubs.replacements) {
      const replacement = { ...original, row, rowSpan, rect }
      ctx.outputCells.splice(ctx.outputCells.indexOf(donors[0]), 1, replacement)
      for (const donor of donors.slice(1)) ctx.outputCells.splice(ctx.outputCells.indexOf(donor), 1)
      grid[row][0] = replacement.text
      for (let next = row + 1; next < row + rowSpan; next++) grid[next][0] = ''
    }
    repairs.push('native-fenced-composite-stub-owners-recovered')
  }
  if (alignedLiteralColumns) repairs.push('native-aligned-literal-leaf-columns-recovered')
  const fencedMultilineStubs = proveNativeFencedMultilineStubOwners(
    { ...literalOwnerTable, cells: ctx.outputCells },
    ctx.pageItems,
    captions,
    sourceRules
  )
  if (fencedMultilineStubs) {
    for (const { row, rowSpan, donors, sourceTokens, rect } of fencedMultilineStubs.replacements) {
      const donor = donors[0],
        textRuns = []
      for (const run of nativeRecordRuns(sourceTokens, fencedMultilineStubs)) {
        const last = textRuns.at(-1)
        if (last?.position === run.position) last.text += run.text
        else textRuns.push({ ...run })
      }
      const replacement = {
        ...donor,
        ...nativeChangedCellOrigins(donors, ctx.pageItems, sourceTokens),
        row,
        rowSpan,
        rect,
        text: nativeRecordText(sourceTokens, fencedMultilineStubs),
        textRuns,
        sourceTokens,
        sourceRects: sourceTokens.map((i) => i.rect)
      }
      ctx.outputCells.splice(ctx.outputCells.indexOf(donor), 1, replacement)
      for (const other of donors.slice(1)) ctx.outputCells.splice(ctx.outputCells.indexOf(other), 1)
      grid[row][0] = replacement.text
      for (let next = row + 1; next < row + rowSpan; next++) grid[next][0] = ''
    }
    // Every native-fenced stub and independent record was proved; only this
    // source-row conflict is resolved by the projected existing partitions.
    issues.delete('span-conflicts-with-source-rows')
    repairs.push('native-fenced-multiline-stub-owners-recovered')
  }
  const fencedPairedRecords = proveNativeFencedPairedRecordOwners(
    { ...literalOwnerTable, cells: ctx.outputCells, rows, unassigned },
    ctx.pageItems,
    captions,
    sourceRules
  )
  if (fencedPairedRecords) {
    const { headerRows, records, projections, baselineHeight } = fencedPairedRecords,
      newRows = rows.slice(0, headerRows),
      newGrid = grid.slice(0, headerRows),
      replacements = new Map()
    for (const p of projections) {
      const projected = []
      for (const [peer, index] of p.indices.entries()) {
        if (p.split === undefined) {
          newRows.push(rows[p.oldRow])
          newGrid.push(grid[p.oldRow])
          projected.push(...p.donors.map((c) => ({ ...c, row: p.newRow })))
          continue
        }
        const oldRow = rows[p.oldRow],
          rowRect = [...oldRow.rect]
        rowRect[peer ? 1 : 3] = p.split
        newRows.push({ ...oldRow, rect: rowRect })
        const cells = records[index].map((sourceTokens, column) => {
          const donor = p.donors[column],
            rect = [...donor.rect]
          rect[peer ? 1 : 3] = p.split
          const cell = {
            ...donor,
            ...nativeChangedCellOrigins([donor], ctx.pageItems, sourceTokens),
            row: p.newRow + peer,
            rect,
            text: nativeRecordText(sourceTokens, { baselineHeight }),
            sourceTokens,
            sourceRects: sourceTokens.map((i) => i.rect)
          }
          if (cell.sourceItems === undefined) delete cell.sourceItems
          return cell
        })
        projected.push(...cells)
        newGrid.push(cells.map((c) => c.text))
      }
      replacements.set(p.oldRow, projected)
    }
    const emitted = new Set()
    ctx.outputCells = ctx.outputCells.flatMap((cell) => {
      const replacement = replacements.get(cell.row)
      if (!replacement) return [cell]
      if (emitted.has(cell.row)) return []
      emitted.add(cell.row)
      return replacement
    })
    rows.splice(0, rows.length, ...newRows)
    grid.splice(0, grid.length, ...newGrid)
    repairs.push('native-fenced-paired-records-recovered')
  }
}

export function recoverOrdinaryRecordOwners(ctx) {
  const {
    literalOwnerTable,
    rows,
    unassigned,
    captions,
    sourceRules,
    observedRuns,
    grid,
    issues,
    repairs,
    pairedLiteralRows,
    notes
  } = ctx

  const tjAnchorLeaves = proveNativeTjAnchorLiteralLeaves(
    { ...literalOwnerTable, cells: ctx.outputCells, rows, unassigned },
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns
  )
  if (tjAnchorLeaves) {
    const { cuts, groups, rowRects } = tjAnchorLeaves
    const projectedCells = groups.flatMap((group, row) =>
      group.map((token, column) => ({
        row,
        column,
        rowSpan: 1,
        colSpan: 1,
        rect: [cuts[column], rowRects[row][1], cuts[column + 1], rowRects[row][3]],
        text: token.text,
        sourceRects: [token.rect],
        sourceTokens: [token]
      }))
    )
    const conservedCells = nativeRecoveredCellOrigins(
      ctx.outputCells,
      projectedCells,
      ctx.pageItems
    )
    if (conservedCells) {
      ctx.outputCells = conservedCells
      rows.splice(
        0,
        rows.length,
        ...rowRects.map((rect) => ({ rect, origin: 'source-native-record' }))
      )
      grid.splice(0, grid.length, ...groups.map((group) => group.map((token) => token.text)))
      // The complete native column partition resolves only the old overlapping
      // model columns; other diagnostics and crop ownership remain unchanged.
      issues.delete('overlapping-predicted-columns')
      repairs.push('native-tj-anchor-literal-leaves-recovered')
    }
  }
  if (pairedLiteralRows) repairs.push('native-paired-literal-row-bands-recovered')
  const completeOrdinaryRecords = proveNativeCompleteOrdinaryRecordOwners(
    { ...literalOwnerTable, cells: ctx.outputCells, grid, unassigned },
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns
  )
  if (completeOrdinaryRecords) {
    const { cuts, groups, rowRects } = completeOrdinaryRecords
    const projectedCells = groups.flatMap((group, row) =>
      group.map((token, column) =>
        token.sourceTokens
          ? token
          : {
              row,
              column,
              rowSpan: 1,
              colSpan: 1,
              rect: [cuts[column], rowRects[row][1], cuts[column + 1], rowRects[row][3]],
              text: token.text,
              sourceRects: [token.rect],
              sourceTokens: [token]
            }
      )
    )
    const conservedCells = nativeRecoveredCellOrigins(
      ctx.outputCells,
      projectedCells,
      ctx.pageItems
    )
    if (conservedCells) {
      ctx.outputCells = conservedCells
      rows.splice(
        0,
        rows.length,
        ...rowRects.map((rect) => ({ rect, origin: 'source-native-record' }))
      )
      grid.splice(0, grid.length, ...groups.map((group) => group.map((token) => token.text)))
      unassigned.splice(0, unassigned.length)
      issues.delete('unassigned-source-text')
      repairs.push('native-complete-ordinary-record-owners-recovered')
    }
  }
  const fencedTwoLineStubs = proveNativeFencedTwoLineStubOwners(
    { ...literalOwnerTable, cells: ctx.outputCells, grid, unassigned },
    ctx.pageItems,
    captions,
    sourceRules
  )
  if (fencedTwoLineStubs) {
    for (const {
      row,
      rowSpan,
      donors,
      rect,
      sourceTokens,
      text
    } of fencedTwoLineStubs.replacements) {
      const replacement = {
        ...donors[0],
        ...nativeChangedCellOrigins(donors, ctx.pageItems, sourceTokens),
        row,
        rowSpan,
        rect,
        sourceTokens,
        text,
        sourceRects: sourceTokens.map((i) => i.rect)
      }
      ctx.outputCells.splice(ctx.outputCells.indexOf(donors[0]), 1, replacement)
      ctx.outputCells.splice(ctx.outputCells.indexOf(donors[1]), 1)
      grid[row][0] = text
      grid[row + 1][0] = ''
    }
    repairs.push('native-fenced-two-line-stub-owners-recovered')
  }
  const completeRecordRows = proveNativeCompleteRecordRowOwners(
    { ...literalOwnerTable, cells: ctx.outputCells, grid, rows, unassigned },
    ctx.pageItems,
    captions,
    sourceRules
  )
  if (completeRecordRows) {
    const { keep } = completeRecordRows,
      indices = new Map(keep.map((old, row) => [old, row]))
    ctx.outputCells = ctx.outputCells
      .filter((c) => indices.has(c.row))
      .map((c) => ({ ...c, row: indices.get(c.row) }))
    rows.splice(0, rows.length, ...keep.map((row) => rows[row]))
    grid.splice(0, grid.length, ...keep.map((row) => grid[row]))
    repairs.push('native-complete-record-row-owners-recovered')
  }
  const referenceMarker = proveNativeNoteCalibratedHeaderMarker(
    { ...literalOwnerTable, cells: ctx.outputCells, grid },
    ctx.pageItems,
    captions,
    sourceRules,
    notes
  )
  if (referenceMarker) {
    const { target, baseToken, markerToken, baselineHeight } = referenceMarker,
      options = { baselineHeight, scriptParents: new Map([[markerToken, baseToken]]) },
      text = nativeRecordText(target.sourceTokens, options),
      textRuns = nativeRecordRuns(target.sourceTokens, options)
    ctx.outputCells = ctx.outputCells.map((c) => (c === target ? { ...c, text, textRuns } : c))
    grid[target.row][target.column] = text
  }
  const terminalOrdinaryPeers = proveNativeTerminalOrdinaryPeerRecords(
    { ...literalOwnerTable, cells: ctx.outputCells, grid, rows },
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns
  )
  if (terminalOrdinaryPeers) {
    const { row, donors, groups, split, top, bottom } = terminalOrdinaryPeers,
      replacements = groups.flatMap((group, n) =>
        group.map((token, column) => {
          const donor = donors[column],
            cell = {
              ...donor,
              ...nativeChangedCellOrigins([donor], ctx.pageItems, [token]),
              row: row + n,
              rect: [donor.rect[0], n ? split : top, donor.rect[2], n ? bottom : split],
              text: token.text,
              sourceTokens: [token],
              sourceRects: [token.rect]
            }
          delete cell.textRuns
          return cell
        })
      ),
      oldRow = rows[row]
    let emitted = false
    ctx.outputCells = ctx.outputCells.flatMap((cell) => {
      if (cell.row !== row) return [cell]
      if (emitted) return []
      emitted = true
      return replacements
    })
    rows.splice(
      row,
      1,
      { ...oldRow, rect: [oldRow.rect[0], top, oldRow.rect[2], split] },
      { ...oldRow, rect: [oldRow.rect[0], split, oldRow.rect[2], bottom] }
    )
    grid.splice(row, 1, ...groups.map((group) => group.map((i) => i.text)))
    repairs.push('native-terminal-ordinary-peer-records-recovered')
  }
}

export function recoverPeerAndMergedRecords(ctx) {
  const {
    literalOwnerTable,
    grid,
    rows,
    captions,
    sourceRules,
    observedRuns,
    tableCrop,
    repairs,
    unassigned,
    rulePaintBounds
  } = ctx

  const middleOrdinaryPeers = proveNativeMiddleOrdinaryPeerRecords(
    { ...literalOwnerTable, cells: ctx.outputCells, grid, rows },
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns,
    nativeRecordText
  )
  if (middleOrdinaryPeers) {
    const { row, donors, groups, residual, edges } = middleOrdinaryPeers,
      fields = [...groups, residual],
      replacements = fields.flatMap((group, n) =>
        group.map((tokens, column) => {
          const donor = donors[column],
            cell = {
              ...donor,
              ...nativeChangedCellOrigins([donor], ctx.pageItems, tokens),
              row: row + n,
              rect: [donor.rect[0], edges[n], donor.rect[2], edges[n + 1]],
              text: nativeRecordText(tokens),
              sourceTokens: tokens,
              sourceRects: tokens.map((i) => i.rect)
            },
            textRuns = nativeRecordRuns(tokens)
          if (textRuns.some((r) => r.position !== 'normal') || donor.textRuns?.length)
            cell.textRuns = textRuns
          else delete cell.textRuns
          return cell
        })
      ),
      oldRow = rows[row]
    let emitted = false
    ctx.outputCells = ctx.outputCells.flatMap((cell) => {
      if (cell.row !== row)
        return cell.row > row ? [{ ...cell, row: cell.row + groups.length }] : [cell]
      if (emitted) return []
      emitted = true
      return replacements
    })
    rows.splice(
      row,
      1,
      ...fields.map((_, n) => ({
        ...oldRow,
        rect: [oldRow.rect[0], edges[n], oldRow.rect[2], edges[n + 1]]
      }))
    )
    grid.splice(row, 1, ...fields.map((group) => group.map((tokens) => nativeRecordText(tokens))))
  }
  const comparisonPair =
    !tableCrop.table.readingRotation &&
    recoverNativeFencedComparisonPair(
      ctx.outputCells,
      rows,
      grid,
      sourceRules,
      ctx.outputCrop,
      ctx.pageItems
    )
  if (comparisonPair) {
    const { row, cells: recovered, rows: bands, grid: values } = comparisonPair
    ctx.outputCells = [
      ...ctx.outputCells.filter((cell) => cell.row < row),
      ...recovered,
      ...ctx.outputCells
        .filter((cell) => cell.row > row)
        .map((cell) => ({ ...cell, row: cell.row + 1 }))
    ]
    rows.splice(row, 1, ...bands)
    grid.splice(row, 1, ...values)
    repairs.push('native-fenced-comparison-pair-recovered')
  }
  const fencedMergedRecords = proveNativeFencedMergedRecordOwners(
    {
      ...literalOwnerTable,
      cells: ctx.outputCells,
      grid,
      rows,
      unassigned,
      clipped: ctx.outputClipped
    },
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns
  )
  if (fencedMergedRecords) {
    const rowMap = new Map(),
      replacements = new Map(),
      newRows = [rows[0]],
      newGrid = [grid[0]]
    let next = 1
    for (const group of fencedMergedRecords.groups) {
      if (!group.merged) {
        for (const oldRow of group.oldRows) {
          rowMap.set(oldRow, next++)
          newRows.push(rows[oldRow])
          newGrid.push(grid[oldRow])
        }
        continue
      }
      const cells = group.donors.flatMap((donor, column) =>
        column === 0
          ? [{ ...donor, row: next, rowSpan: group.records.length }]
          : group.records.map((record, n) => ({
              ...donor,
              ...nativeChangedCellOrigins([donor], ctx.pageItems, [record[column - 1]]),
              row: next + n,
              rect: [donor.rect[0], group.ys[n], donor.rect[2], group.ys[n + 1]],
              text: record[column - 1].text,
              sourceTokens: [record[column - 1]],
              sourceRects: [record[column - 1].rect]
            }))
      )
      for (const [n, record] of group.records.entries()) {
        newRows.push({
          ...rows[group.oldRows[0]],
          rect: [
            rows[group.oldRows[0]].rect[0],
            group.ys[n],
            rows[group.oldRows[0]].rect[2],
            group.ys[n + 1]
          ]
        })
        newGrid.push([n ? '' : group.stubCell.text, ...record.map((t) => t.text)])
      }
      replacements.set(group.oldRows[0], cells)
      next += group.records.length
    }
    const emitted = new Set()
    ctx.outputCells = ctx.outputCells.flatMap((cell) => {
      if (!replacements.has(cell.row))
        return rowMap.has(cell.row) ? [{ ...cell, row: rowMap.get(cell.row) }] : [cell]
      if (emitted.has(cell.row)) return []
      emitted.add(cell.row)
      return replacements.get(cell.row)
    })
    rows.splice(0, rows.length, ...newRows)
    grid.splice(0, grid.length, ...newGrid)
    repairs.push('native-fenced-merged-records-recovered')
  }
  const singleOrdinaryRecord = proveNativeSingleOrdinaryRecordOwners(
    {
      cropRect: ctx.outputCrop,
      cells: ctx.outputCells,
      grid,
      rows,
      unassigned,
      clipped: ctx.outputClipped,
      readingRotation: tableCrop.table.readingRotation
    },
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns,
    rulePaintBounds
  )
  if (singleOrdinaryRecord) {
    const { cuts, ys, donors, cropRect } = singleOrdinaryRecord
    ctx.outputCells = donors.flatMap(({ cell, matches }) =>
      matches.map(({ token, column }) => ({
        ...cell,
        ...nativeChangedCellOrigins([cell], ctx.pageItems, [token]),
        column,
        rect: [cuts[column], ys[cell.row], cuts[column + 1], ys[cell.row + 1]],
        text: token.text,
        sourceTokens: [token],
        sourceRects: [token.rect]
      }))
    )
    for (const [row, r] of rows.entries()) r.rect = [cuts[0], ys[row], cuts.at(-1), ys[row + 1]]
    grid.splice(
      0,
      grid.length,
      ...rows.map((_, row) =>
        Array.from(
          { length: cuts.length - 1 },
          (_, column) => ctx.outputCells.find((c) => c.row === row && c.column === column).text
        )
      )
    )
    ctx.outputCrop = cropRect
    repairs.push('native-single-ordinary-record-leaves-recovered')
  }
}

export function finalizeOwnedRecords(ctx) {
  const {
    literalOwnerTable,
    grid,
    rows,
    unassigned,
    issues,
    captions,
    sourceRules,
    observedRuns,
    repairs,
    tableCrop,
    notes,
    nativeRecordContext,
    items,
    headerRows,
    columnRects,
    left,
    right,
    top,
    bottom,
    segmentedHeader,
    excludedCaptionItems
  } = ctx

  const calibratedWrappedLeaves = proveNativeCalibratedWrappedLeafOwners(
    {
      ...literalOwnerTable,
      cropRect: ctx.outputCrop,
      cells: ctx.outputCells,
      grid,
      rows,
      unassigned,
      clipped: ctx.outputClipped,
      issues: [...issues]
    },
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns,
    nativeRecordText
  )
  if (calibratedWrappedLeaves) {
    const replacements = new Map(
      calibratedWrappedLeaves.replacements.map((p) => [p.cell, p.replacement])
    )
    ctx.outputCells = ctx.outputCells.map((cell) => replacements.get(cell) ?? cell)
    for (const { replacement } of calibratedWrappedLeaves.replacements)
      grid[replacement.row][replacement.column] = replacement.text
    unassigned.splice(0, unassigned.length)
    issues.delete('unassigned-source-text')
    repairs.push('native-calibrated-wrapped-leaf-owners-recovered')
  }

  const firstContinuations = recoverNativeFirstRecordContinuations(
    {
      ...tableCrop.table,
      cropRect: ctx.outputCrop,
      cells: ctx.outputCells,
      grid,
      unassigned,
      clipped: ctx.outputClipped,
      notes
    },
    ctx.pageItems,
    captions,
    sourceRules,
    nativeRecordContext
  )
  if (firstContinuations) {
    const replacements = new Map(
      firstContinuations.replacements.map((p) => [p.cell, p.replacement])
    )
    ctx.outputCells = ctx.outputCells.map((c) => replacements.get(c) ?? c)
    for (const { replacement } of firstContinuations.replacements)
      grid[replacement.row][replacement.column] = replacement.text
    unassigned.splice(0, unassigned.length)
    issues.delete('unassigned-source-text')
    repairs.push('native-first-record-continuations-recovered')
  }
  const numericRows = recoverCenteredNumericRows({
    items,
    outputCells: ctx.outputCells,
    grid,
    rows,
    headerRows,
    columnRects,
    left,
    right,
    top,
    bottom
  })
  if (numericRows) {
    ctx.outputCells = numericRows.cells
    grid.splice(0, grid.length, ...numericRows.grid)
    rows.splice(0, rows.length, ...numericRows.rows)
    const counts = numericRows.cleanableCounts
    for (let index = unassigned.length - 1; index >= 0; index--) {
      const count = counts.get(unassigned[index]) ?? 0
      if (count) {
        const value = unassigned[index]
        unassigned.splice(index, 1)
        counts.set(value, count - 1)
      }
    }
    if (!unassigned.length) issues.delete('unassigned-source-text')
    repairs.push('native-centered-numeric-rows-recovered')
  }
  const splitNumericRows =
    !tableCrop.table.readingRotation &&
    recoverNativeParallelNumericRows(
      ctx.outputCells,
      rows,
      grid,
      sourceRules,
      ctx.outputCrop,
      ctx.pageItems
    )
  if (splitNumericRows) {
    ctx.outputCells = splitNumericRows.cells
    rows.splice(0, rows.length, ...splitNumericRows.rows)
    grid.splice(0, grid.length, ...splitNumericRows.grid)
    repairs.push('native-parallel-numeric-rows-recovered')
  }
  const interiorSections =
    !tableCrop.table.readingRotation &&
    recoverRuledInteriorSectionRows({
      cells: ctx.outputCells,
      rows,
      items,
      rules: ctx.rules,
      grid,
      unassigned
    })
  if (interiorSections) {
    repairs.push('native-ruled-interior-sections-recovered')
    if (!unassigned.length) issues.delete('unassigned-source-text')
  }
  const segmentedHeaderUnresolved =
    segmentedHeader && (segmentedHeader.ambiguous || !repairs.includes(segmentedHeader.repair))
  ctx.result = {
    id: tableCrop.table.id,
    cropRect: ctx.outputCrop,
    grid,
    cells: ctx.outputCells,
    rows: rows.map(({ rect, origin }) => ({ rect, origin })),
    unassigned,
    clipped: ctx.outputClipped.map((i) => ({ text: i.text, rect: i.rect })),
    excludedCaptionItems: excludedCaptionItems.map((i) => i.text),
    issues: [
      ...new Set([
        ...issues,
        ...(segmentedHeaderUnresolved ? ['native-table-structure-ambiguous'] : [])
      ])
    ],
    repairs,
    reviewCandidate: issues.size === 0 && !segmentedHeaderUnresolved,
    selectedTextItems: items.length
  }
}
