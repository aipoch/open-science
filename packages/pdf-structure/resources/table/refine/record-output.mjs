// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { recoverNativeOverlayMathRecords } from '../grids/native-math-field-record-grid.mjs'
import {
  recoverNativeRuledGroupedStubColumns,
  recoverNativeProvedHeaderRecords
} from './operations/grouped-headers.mjs'
import {
  recoverNativePrintedLeafPlan,
  recoverNativeLiteralKeyedPeers,
  recoverNativeCenteredLiteralPeers,
  recoverNativeCompactLiteralRecords,
  nativeWholeFontOrigins,
  nativeRecoveredCellOrigins,
  nativeCellOriginsMatch,
  recoverNativeIsolatedPrintedHeader,
  nativeChangedCellOrigins,
  recoverNativeUnownedFirstRecord,
  proveNativeStubClosingGlyphOwners,
  proveNativeDescriptiveRunOwners
} from '../native-leaf-record-repair.mjs'
import {
  proveNativeVariableGutterLeafGrid,
  proveNativeFullyRuledLiteralGrid,
  proveNativePeerScalarLeafHeader
} from '../headers/native-header-grid.mjs'
import {
  recoverNativeMetricDirectionPeers,
  recoverNativePartialRuleRecords,
  recoverNativeClosedPanelFaces,
  recoverNativeCenteredStubPeers,
  recoverNativeAnchoredProsePeers,
  recoverNativeStubAnchoredRecords,
  recoverNativePhysicalValueFaces,
  recoverNativeClosedLeafRecords,
  recoverNativeLiteralPeerFaces,
  recoverNativeBoundedProseRecords,
  recoverNativeVerticalWrappedRecords,
  recoverNativePanelFieldUnions,
  nativeCompleteFrameMargin
} from './operations/printed-records.mjs'
import {
  recoverNativeWrappedStubScalarRecords,
  recoverNativeSectionScalarPeers,
  recoverNativePeerScalarRecords,
  recoverNativeScientificBaselineRecords,
  recoverNativePairedScalarRecords,
  recoverNativePosteriorSectionRecords,
  recoverNativePairedPrecisionColumns,
  recoverNativeDenseDeviationRecords,
  recoverNativeClosedScalarFaces,
  recoverNativeScalarPairRecords,
  recoverNativePairedIntervalRecords,
  recoverNativeRepeatedDeviationRecords,
  recoverNativeEstimatorIntervalRecords
} from './operations/numeric-records.mjs'
import {
  recoverNativeRuledFieldFaces,
  recoverNativeMeasuredFourLeafRecords,
  recoverNativeTinyConfigurationRecords,
  recoverNativeOperatorRecords,
  recoverNativeAcquisitionRecords,
  recoverNativeSparsePairedRuledColumns,
  recoverNativeSingleBodyRuledColumns,
  recoverNativeRuledMetricRecords
} from './operations/ruled-records.mjs'
import { nativeRecordText } from './operations/shared.mjs'
import {
  preserveNativeClosedBodySpans,
  reconcileNativeRepeatedMeasureOwners,
  reconcileNativeWrappedReferenceTail,
  reconcileNativePairedParentStubTail,
  reconcileNativeLiteralFractions,
  reconcileNativeIonScripts
} from './operations/record-repairs.mjs'
import { nativeRecordRuns } from './operations/record-evidence.mjs'
import {
  recoverNativeStackedScientificFractions,
  recoverNativeIndexedReciprocal,
  rejectNativeLetterFractionScriptMetadata
} from '../cell-text.mjs'
import { inside, isAdjacentTableScript } from '../geometry.mjs'
import { intersectionArea as intersect } from '../../shared/geometry.mjs'
import {
  recoverNativeClosedLeafBodyCrop,
  recoverNativeRightFrameCrop,
  recoverNativeClosingRuleCrop
} from './operations/output-crop.mjs'

import { firstResult } from '../../shared/pipeline.mjs'

// Native operator records and a fully ruled acquisition grid can establish
// every row and leaf lane independently of a merged detector prediction.
// Rebuild only a complete proof: each selected source token has one owner.
const RECORD_PLAN_STRATEGIES = [
  { name: 'nativeGroupedMetricPlan', run: (ctx) => ctx.tableCrop.table.nativeGroupedMetricPlan },
  {
    name: 'segmentedHeader',
    run: (ctx) => (ctx.segmentedHeader?.groups ? ctx.segmentedHeader : undefined)
  },
  {
    name: 'recoverNativeOverlayMathRecords',
    run: (ctx) =>
      recoverNativeOverlayMathRecords(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules
      )
  },
  {
    name: 'recoverNativeRuledGroupedStubColumns',
    run: (ctx) =>
      recoverNativeRuledGroupedStubColumns(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.columns,
        ctx.sourceRules
      )
  },
  { name: 'closedSingleNativeRecord', run: (ctx) => ctx.closedSingleNativeRecord },
  { name: 'fencedPairedNativeRecords', run: (ctx) => ctx.fencedPairedNativeRecords },
  { name: 'rowlessNativeRecords', run: (ctx) => ctx.rowlessNativeRecords },
  { name: 'captionWidthNativeRecords', run: (ctx) => ctx.captionWidthNativeRecords },
  { name: 'observedLiteralNativeRecords', run: (ctx) => ctx.observedLiteralNativeRecords },
  {
    name: 'recoverNativePrintedLeafPlan',
    run: (ctx) =>
      !ctx.nativeTwoTierParentHeader && !ctx.fencedCohortGrid
        ? recoverNativePrintedLeafPlan(
            ctx.tableCrop.table,
            ctx.pageItems,
            ctx.captions,
            ctx.sourceRules,
            ctx.observedRuns
          )
        : undefined
  },
  {
    name: 'recoverNativeLiteralKeyedPeers',
    run: (ctx) =>
      recoverNativeLiteralKeyedPeers(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules,
        ctx.outputCells
      )
  },
  {
    name: 'recoverNativeCenteredLiteralPeers',
    run: (ctx) =>
      recoverNativeCenteredLiteralPeers(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules,
        ctx.outputCells
      )
  },
  {
    name: 'recoverNativeCompactLiteralRecords',
    run: (ctx) =>
      recoverNativeCompactLiteralRecords(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules,
        ctx.observedRuns
      )
  },
  {
    name: 'proveNativeVariableGutterLeafGrid',
    run: (ctx) =>
      proveNativeVariableGutterLeafGrid(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules
      )
  },
  {
    name: 'recoverNativeMetricDirectionPeers',
    run: (ctx) =>
      recoverNativeMetricDirectionPeers(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.sourceRules,
        ctx.outputCells
      )
  },
  {
    name: 'recoverNativePartialRuleRecords',
    run: (ctx) =>
      recoverNativePartialRuleRecords(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules,
        ctx.observedRuns
      )
  },
  {
    name: 'proveNativeFullyRuledLiteralGrid',
    run: (ctx) =>
      !ctx.recordGrid
        ? proveNativeFullyRuledLiteralGrid(
            ctx.tableCrop.table,
            ctx.pageItems,
            ctx.captions,
            ctx.sourceRules
          )
        : undefined
  },
  {
    name: 'recoverNativeClosedPanelFaces',
    run: (ctx) => recoverNativeClosedPanelFaces(ctx.tableCrop.table, ctx.pageItems, ctx.sourceRules)
  },
  {
    name: 'recoverNativeWrappedStubScalarRecords',
    run: (ctx) =>
      recoverNativeWrappedStubScalarRecords(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules
      )
  },
  {
    name: 'recoverNativeCenteredStubPeers',
    run: (ctx) =>
      recoverNativeCenteredStubPeers(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules
      )
  },
  {
    name: 'recoverNativeSectionScalarPeers',
    run: (ctx) =>
      recoverNativeSectionScalarPeers(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules,
        ctx.observedRuns
      )
  },
  {
    name: 'recoverNativePeerScalarRecords',
    run: (ctx) =>
      !ctx.recordGrid
        ? recoverNativePeerScalarRecords(
            ctx.tableCrop.table,
            ctx.pageItems,
            ctx.captions,
            ctx.sourceRules,
            ctx.observedRuns
          )
        : undefined
  },
  {
    name: 'recoverNativeAnchoredProsePeers',
    run: (ctx) =>
      !ctx.recordGrid
        ? recoverNativeAnchoredProsePeers(
            ctx.tableCrop.table,
            ctx.pageItems,
            ctx.captions,
            ctx.sourceRules
          )
        : undefined
  },
  { name: 'doubleRuledParameters', run: (ctx) => ctx.doubleRuledParameters },
  { name: 'definitionNativeFields', run: (ctx) => ctx.definitionNativeFields },
  { name: 'wrappedNativeFields', run: (ctx) => ctx.wrappedNativeFields },
  {
    name: 'recoverNativeScientificBaselineRecords',
    run: (ctx) =>
      recoverNativeScientificBaselineRecords(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules
      )
  },
  {
    name: 'recoverNativeStubAnchoredRecords',
    run: (ctx) =>
      recoverNativeStubAnchoredRecords(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules
      )
  },
  {
    name: 'recoverNativePhysicalValueFaces',
    run: (ctx) =>
      recoverNativePhysicalValueFaces(ctx.tableCrop.table, ctx.pageItems, ctx.sourceRules)
  },
  {
    name: 'recoverNativePairedScalarRecords',
    run: (ctx) =>
      recoverNativePairedScalarRecords(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules,
        ctx.observedRuns
      )
  },
  {
    name: 'recoverNativePosteriorSectionRecords',
    run: (ctx) =>
      recoverNativePosteriorSectionRecords(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules,
        ctx.observedRuns
      )
  },
  {
    name: 'recoverNativePairedPrecisionColumns',
    run: (ctx) =>
      recoverNativePairedPrecisionColumns(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules
      )
  },
  {
    name: 'recoverNativeDenseDeviationRecords',
    run: (ctx) =>
      recoverNativeDenseDeviationRecords(ctx.tableCrop.table, ctx.pageItems, ctx.sourceRules)
  },
  {
    name: 'recoverNativeClosedScalarFaces',
    run: (ctx) =>
      recoverNativeClosedScalarFaces(ctx.tableCrop.table, ctx.pageItems, ctx.sourceRules)
  },
  {
    name: 'recoverNativeScalarPairRecords',
    run: (ctx) =>
      recoverNativeScalarPairRecords(ctx.tableCrop.table, ctx.pageItems, ctx.sourceRules)
  },
  {
    name: 'recoverNativeRuledFieldFaces',
    run: (ctx) =>
      recoverNativeRuledFieldFaces(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules
      )
  },
  {
    name: 'recoverNativeMeasuredFourLeafRecords',
    run: (ctx) =>
      recoverNativeMeasuredFourLeafRecords(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules,
        ctx.observedRuns
      )
  },
  {
    name: 'recoverNativeTinyConfigurationRecords',
    run: (ctx) =>
      recoverNativeTinyConfigurationRecords(ctx.tableCrop.table, ctx.pageItems, ctx.sourceRules)
  },
  {
    name: 'recoverNativeProvedHeaderRecords',
    run: (ctx) =>
      !ctx.nativeTwoTierParentHeader && !ctx.fencedCohortGrid
        ? recoverNativeProvedHeaderRecords(
            ctx.tableCrop.table,
            ctx.pageItems,
            ctx.captions,
            ctx.sourceRules,
            ctx.observedRuns
          )
        : undefined
  },
  {
    name: 'recoverNativeOperatorRecords',
    run: (ctx) => recoverNativeOperatorRecords(ctx.items, ctx.tableCrop.table.cropRect)
  },
  {
    name: 'recoverNativeAcquisitionRecords',
    run: (ctx) =>
      recoverNativeAcquisitionRecords(ctx.items, ctx.tableCrop.table.cropRect, ctx.sourceRules)
  },
  {
    name: 'recoverNativeSparsePairedRuledColumns',
    run: (ctx) =>
      recoverNativeSparsePairedRuledColumns(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules
      )
  },
  {
    name: 'recoverNativeSingleBodyRuledColumns',
    run: (ctx) =>
      recoverNativeSingleBodyRuledColumns(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules
      )
  },
  {
    name: 'recoverNativeRuledMetricRecords',
    run: (ctx) =>
      recoverNativeRuledMetricRecords(ctx.tableCrop.table, ctx.pageItems, ctx.sourceRules)
  },
  {
    name: 'recoverNativeClosedLeafRecords',
    run: (ctx) =>
      recoverNativeClosedLeafRecords(
        ctx.tableCrop.table,
        ctx.pageItems,
        ctx.captions,
        ctx.sourceRules,
        ctx.observedRuns,
        Boolean(ctx.recordGrid),
        ctx.originalCrop,
        ctx.rulePaintBounds
      )
  }
]

export function selectNativeRecordPlan(ctx) {
  ctx.nativeRecordPlan =
    firstResult(RECORD_PLAN_STRATEGIES, ctx) ??
    (!ctx.recordGrid
      ? (recoverNativeLiteralPeerFaces(
          ctx.tableCrop.table,
          ctx.pageItems,
          ctx.captions,
          ctx.sourceRules,
          ctx.outputCells
        ) ??
        recoverNativeBoundedProseRecords(
          ctx.tableCrop.table,
          ctx.pageItems,
          ctx.captions,
          ctx.sourceRules
        ) ??
        recoverNativeVerticalWrappedRecords(
          ctx.tableCrop.table,
          ctx.pageItems,
          ctx.captions,
          ctx.sourceRules
        ) ??
        recoverNativePairedIntervalRecords(
          ctx.tableCrop.table,
          ctx.pageItems,
          ctx.captions,
          ctx.sourceRules
        ) ??
        recoverNativePanelFieldUnions(
          ctx.tableCrop.table,
          ctx.pageItems,
          ctx.captions,
          ctx.sourceRules
        ) ??
        recoverNativeRepeatedDeviationRecords(
          ctx.tableCrop.table,
          ctx.pageItems,
          ctx.captions,
          ctx.sourceRules,
          ctx.observedRuns
        ) ??
        recoverNativeEstimatorIntervalRecords(
          ctx.tableCrop.table,
          ctx.pageItems,
          ctx.captions,
          ctx.sourceRules,
          ctx.observedRuns
        ))
      : undefined)
}

export function applyNativeRecordPlan(ctx) {
  const {
    nativeRecordPlan,
    originalPageItems,
    sourceRules,
    rows,
    columns,
    tableCrop,
    cells,
    observedRuns,
    rulePaintBounds,
    fencedPairedNativeRecords,
    unassigned,
    closedSingleNativeRecord,
    issues,
    rowlessNativeRecords,
    captions,
    repairs
  } = ctx

  if (nativeRecordPlan) {
    const { cuts, groups, repair } = nativeRecordPlan
    const groupEntries =
      groups instanceof Map
        ? [...groups.entries()]
        : Array.isArray(groups)
          ? groups.map((group, row) => [row, group])
          : Object.entries(groups ?? {}).map(([row, group]) => [Number(row), group])
    const nativeRows = []
    const nativeCells = []
    for (const [row, group] of groupEntries) {
      const rowTop =
        nativeRecordPlan.rowRects?.[row]?.[1] ?? Math.min(...group.map((item) => item.rect[1]))
      const rowBottom =
        nativeRecordPlan.rowRects?.[row]?.[3] ?? Math.max(...group.map((item) => item.rect[3]))
      nativeRows.push({
        rect: [cuts[0], rowTop, cuts.at(-1), rowBottom],
        origin: 'source-native-record'
      })
      if (nativeRecordPlan.headerCells && row < nativeRecordPlan.headerRows) {
        nativeCells.push(
          ...nativeRecordPlan.headerCells
            .filter((cell) => cell.row === row)
            .map((cell) => {
              const sourceKey = (rects) =>
                (rects ?? [])
                  .map((rect) => rect.join(','))
                  .sort()
                  .join('|')
              const prior = ctx.outputCells.find(
                (old) =>
                  old.textRuns?.some((run) => run.position !== 'normal') &&
                  old.text.replace(/\s/gu, '') === cell.text.replace(/\s/gu, '') &&
                  sourceKey(old.sourceRects) === sourceKey(cell.sourceRects)
              )
              return prior
                ? { ...cell, text: prior.text, textRuns: prior.textRuns.map((run) => ({ ...run })) }
                : { ...cell }
            })
        )
        continue
      }
      for (let column = 0; column < cuts.length - 1; column++) {
        const span = nativeRecordPlan.spans?.find(
          (candidate) => candidate.row === row && candidate.column === column
        )
        if (
          nativeRecordPlan.spans?.some(
            (candidate) =>
              candidate.row <= row &&
              row < candidate.row + (candidate.rowSpan ?? 1) &&
              candidate.column <= column &&
              column < candidate.column + candidate.colSpan &&
              (candidate.row !== row || candidate.column !== column)
          )
        )
          continue
        const lane = span
          ? (span.items ?? [span.item])
          : group.filter(
              (item) =>
                (item.rect[0] + item.rect[2]) / 2 >= cuts[column] &&
                (item.rect[0] + item.rect[2]) / 2 < cuts[column + 1]
            )
        nativeCells.push({
          row,
          column,
          rowSpan: span?.rowSpan ?? 1,
          colSpan: span?.colSpan ?? 1,
          // A measured variable gutter may have a different physical field
          // boundary on each printed record; retain that native rectangle.
          rect: span?.rect
            ? [...span.rect]
            : [
                Math.min(cuts[column], ...lane.map((item) => item.rect[0])),
                Math.min(rowTop, ...lane.map((item) => item.rect[1])),
                Math.max(cuts[column + (span?.colSpan ?? 1)], ...lane.map((item) => item.rect[2])),
                span?.rowSpan
                  ? Math.max(...groups[row + span.rowSpan - 1].map((item) => item.rect[3]))
                  : Math.max(rowBottom, ...lane.map((item) => item.rect[3]))
              ],
          text: nativeRecordText(lane, {
            baselineHeight: nativeRecordPlan.baselineHeight,
            scriptParents: nativeRecordPlan.scriptParents,
            combiningOperators: nativeRecordPlan.combiningOperators
          }),
          // A proved zero-advance overlay keeps its whole original owner;
          // its equality's existing positive region represents this field.
          sourceRects: lane
            .filter((item) => !nativeRecordPlan.combiningOperators?.has(item))
            .map((item) => item.rect),
          sourceTokens: lane,
          ...(nativeWholeFontOrigins(lane)?.length
            ? { sourceItems: nativeWholeFontOrigins(lane) }
            : {})
        })
      }
    }
    // A new body proof cannot discard independently established rich header
    // serialization or native header spans. Match the exact literal owners,
    // and retain a span only over newly proved empty header faces.
    for (const cell of nativeCells.filter((c) => c.row < (nativeRecordPlan.headerRows ?? 0))) {
      const sourceKey = (rects) =>
          (rects ?? [])
            .map((r) => r.join(','))
            .sort()
            .join('|'),
        prior = ctx.outputCells.find(
          (old) =>
            old.row === cell.row &&
            old.column === cell.column &&
            old.colSpan === cell.colSpan &&
            old.text.replace(/\s/gu, '') === cell.text.replace(/\s/gu, '') &&
            sourceKey(old.sourceRects) === sourceKey(cell.sourceRects)
        )
      if (!prior) continue
      if (prior.textRuns?.some((r) => r.position !== 'normal')) {
        cell.text = prior.text
        cell.textRuns = prior.textRuns.map((r) => ({ ...r }))
      }
      if (
        prior.origin === 'source-grouped-header' &&
        prior.rowSpan > cell.rowSpan &&
        prior.row + prior.rowSpan <= nativeRecordPlan.headerRows
      ) {
        const covered = nativeCells.filter(
          (c) =>
            c !== cell &&
            c.row >= cell.row &&
            c.row < cell.row + prior.rowSpan &&
            c.column >= cell.column &&
            c.column < cell.column + cell.colSpan
        )
        if (covered.every((c) => !c.text.trim() && !c.sourceRects.length)) {
          cell.rowSpan = prior.rowSpan
          cell.rect[3] = nativeRows[cell.row + cell.rowSpan - 1].rect[3]
          for (const empty of covered) nativeCells.splice(nativeCells.indexOf(empty), 1)
        }
      }
    }
    // Preserve a shared body ancestor only when native closed rules prove the
    // same complete group and the new plan merely introduces empty covered faces.
    preserveNativeClosedBodySpans(
      nativeCells,
      ctx.outputCells,
      originalPageItems,
      sourceRules,
      nativeRecordPlan.headerRows ?? 0
    )
    // The source proof can rebuild ordinary headers as well as body cells.
    // Repartition existing origins before committing any of that new plan.
    const groupedStubOwnership =
      nativeRecordPlan.repair === 'native-ruled-grouped-stub-columns-recovered' &&
      (() => {
        const ownedTokens = nativeCells.flatMap((cell) => cell.sourceTokens ?? [])
        const consumedOrigins = nativeWholeFontOrigins(nativeRecordPlan.consumed)
        const ownedOrigins = nativeWholeFontOrigins(ownedTokens)
        const originKey = (origin) => JSON.stringify([origin.pageNumber, origin.index, origin.text])
        return (
          consumedOrigins?.length === nativeRecordPlan.consumed.length &&
          ownedOrigins?.length === ownedTokens.length &&
          ownedOrigins.map(originKey).sort().join('|') ===
            consumedOrigins.map(originKey).sort().join('|') &&
          nativeCells.every((cell) =>
            (cell.sourceRects ?? []).every((rect) =>
              rect.every((value, index) =>
                index < 2 ? value >= cell.rect[index] - 0.05 : value <= cell.rect[index] + 0.05
              )
            )
          )
        )
      })() &&
      nativeCells.every((cell) => {
        const origins = nativeWholeFontOrigins(cell.sourceTokens ?? [])
        return (
          origins?.length === (cell.sourceTokens ?? []).length &&
          (cell.sourceItems?.length ?? 0) === origins.length
        )
      })
    const conservedNativeCells = groupedStubOwnership
      ? nativeCells
      : nativeRecoveredCellOrigins(ctx.outputCells, nativeCells, ctx.pageItems)
    if (conservedNativeCells) {
      rows.splice(0, rows.length, ...nativeRows)
      columns.splice(
        0,
        columns.length,
        ...cuts.slice(1).map((right, index) => ({
          rect: [cuts[index], tableCrop.table.cropRect[1], right, tableCrop.table.cropRect[3]]
        }))
      )
      cells.splice(0, cells.length, ...conservedNativeCells)
      ctx.outputCells = cells
      for (const cell of ctx.outputCells) {
        const runs = nativeRecordRuns(cell.sourceTokens, {
          baselineHeight: nativeRecordPlan.baselineHeight,
          scriptParents: nativeRecordPlan.scriptParents,
          combiningOperators: nativeRecordPlan.combiningOperators,
          sourceCell: cell,
          sourcePrograms:
            nativeRecordPlan.repair === 'native-closed-leaf-complete-records-recovered'
              ? observedRuns
              : undefined
        })
        const fractionRuns =
          recoverNativeStackedScientificFractions(cell.sourceTokens, sourceRules, runs) ??
          recoverNativeIndexedReciprocal(cell.sourceTokens, rulePaintBounds, runs)
        if (fractionRuns) {
          cell.text = fractionRuns.map((run) => run.text).join('')
          cell.textRuns = fractionRuns.length > 1 ? fractionRuns : undefined
        }
        if (nativeRecordPlan === fencedPairedNativeRecords) {
          mergeAdjacentNormalRuns(runs)
        }
        if (!fractionRuns && !cell.textRuns && runs.some((run) => run.position !== 'normal'))
          cell.textRuns = runs
      }
      for (const item of nativeRecordPlan.consumed ?? groups.flat()) {
        const index = unassigned.indexOf(item.text)
        if (index >= 0) unassigned.splice(index, 1)
      }
      for (const issue of closedSingleNativeRecord === nativeRecordPlan
        ? ['missing-row-or-column']
        : [
            'ambiguous-cell-assignment',
            'unresolved-spanning-cells',
            'overlapping-predicted-columns',
            'span-conflicts-with-source-rows',
            'span-conflicts-with-source-columns',
            'conflicting-spanning-cells'
          ])
        issues.delete(issue)
      if (!unassigned.length) issues.delete('unassigned-source-text')
      if (
        rowlessNativeRecords === nativeRecordPlan ||
        fencedPairedNativeRecords === nativeRecordPlan ||
        repair === 'native-ruled-two-row-math-table-recovered'
      )
        issues.delete('missing-row-or-column')
      if (nativeRecordPlan.cropRect) {
        ctx.outputCrop =
          closedSingleNativeRecord === nativeRecordPlan
            ? nativeRecordPlan.cropRect
            : (nativeCompleteFrameMargin(
                nativeRecordPlan,
                ctx.outputCells,
                ctx.pageItems,
                captions
              ) ?? nativeRecordPlan.cropRect)
        ctx.outputClipped = ctx.outputClipped.filter((item) => !inside(ctx.outputCrop, item))
        if (
          repair === 'native-centered-stub-peer-records-recovered' ||
          rowlessNativeRecords === nativeRecordPlan ||
          closedSingleNativeRecord === nativeRecordPlan
        )
          ctx.outputClipped = ctx.outputClipped.filter(
            (item) => intersect(item.rect, ctx.outputCrop) > 0
          )
        if (!ctx.outputClipped.length) issues.delete('text-crosses-crop-boundary')
      }
      repairs.push(repair)
    }
  }
}

function mergeAdjacentNormalRuns(runs) {
  for (let n = runs.length - 1; n > 0; n--) {
    if (runs[n].position === 'normal' && runs[n - 1].position === 'normal') {
      runs[n - 1].text += runs[n].text
      runs.splice(n, 1)
    }
  }
}

export function resolveNativeClosingBounds(ctx) {
  const {
    rows,
    repairs,
    tableCrop,
    captions,
    sourceRules,
    unassigned,
    issues,
    observedRuns,
    columns,
    rulePaintBounds
  } = ctx

  reconcileNativeRepeatedMeasureOwners(ctx.outputCells, rows, repairs)
  reconcileNativeWrappedReferenceTail(
    tableCrop.table,
    ctx.outputCells,
    ctx.pageItems,
    captions,
    sourceRules,
    unassigned,
    repairs,
    issues
  )
  reconcileNativePairedParentStubTail(
    tableCrop.table,
    ctx.outputCells,
    ctx.pageItems,
    unassigned,
    repairs,
    issues
  )
  const peerHeader = proveNativePeerScalarLeafHeader(
    tableCrop.table,
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns
  )
  if (peerHeader && peerHeader.columns.length === columns.length) {
    const previous = ctx.outputCells.filter((c) => c.row === 0),
      original = (i) => i.sourceToken ?? i,
      headerOwned = (i) =>
        peerHeader.ownedTokens.has(original(i)) ||
        [...peerHeader.ownedTokens].some(
          (p) =>
            p.text === original(i).text &&
            p.rect.every((v, n) => Math.abs(v - original(i).rect[n]) < 0.02)
        ),
      oldCharacters = [
        ...previous
          .map((c) => c.text)
          .join('')
          .replace(/\s/gu, '')
      ]
        .sort()
        .join(''),
      newCharacters = [
        ...peerHeader.headerCells
          .map((c) => c.text)
          .join('')
          .replace(/\s/gu, '')
      ]
        .sort()
        .join('')
    const replacementHeaders = peerHeader.headerCells.map((c) => {
      const origins = nativeWholeFontOrigins(c.sourceTokens ?? [])
      return { ...c, ...(origins?.length ? { sourceItems: origins } : {}) }
    })
    if (
      (!previous.some((c) => Object.hasOwn(c, 'sourceItems')) ||
        replacementHeaders.every((c) => c.sourceItems?.length)) &&
      previous.every((c) =>
        nativeCellOriginsMatch(
          c,
          (c.sourceTokens ?? []).map((t) => {
            const matches = ctx.pageItems.filter(
              (i) => i.text === t.text && i.rect.every((v, n) => Math.abs(v - t.rect[n]) < 0.02)
            )
            return matches.length === 1 ? matches[0] : {}
          })
        )
      ) &&
      (oldCharacters !== newCharacters ||
        (oldCharacters === newCharacters &&
          previous.length === peerHeader.headerCells.length &&
          previous.every(
            (c) =>
              c.rowSpan === 1 &&
              c.colSpan === 1 &&
              !c.textRuns &&
              Object.keys(c).every((key) =>
                [
                  'row',
                  'column',
                  'rowSpan',
                  'colSpan',
                  'rect',
                  'origin',
                  'text',
                  'sourceTokens',
                  'sourceRects',
                  'sourceItems'
                ].includes(key)
              ) &&
              (c.sourceTokens ?? []).every((token) =>
                Object.keys(token).every((key) =>
                  ['text', 'rect', 'baseline', 'height'].includes(key)
                )
              )
          ) &&
          previous.some((c) => !c.text.trim() && !(c.sourceRects?.length ?? 0)) &&
          previous.some((c) =>
            (c.sourceRects ?? []).some((r) => {
              const leaf = peerHeader.columns[c.column]
              return leaf && (r[0] < leaf[0] - 0.02 || r[2] > leaf[2] + 0.02)
            })
          ))) &&
      previous.every((c) => (c.sourceTokens ?? []).every(headerOwned)) &&
      ctx.outputCells
        .filter((c) => c.row > 0)
        .every((c) => (c.sourceTokens ?? []).every((i) => !headerOwned(i)))
    ) {
      for (const c of previous) ctx.outputCells.splice(ctx.outputCells.indexOf(c), 1)
      ctx.outputCells.push(...replacementHeaders)
      rows[0].rect = [...peerHeader.rows[0]]
      for (const i of peerHeader.ownedTokens) {
        const n = unassigned.indexOf(i.text)
        if (n >= 0) unassigned.splice(n, 1)
      }
      if (!unassigned.length) issues.delete('unassigned-source-text')
      repairs.push('native-peer-scalar-header-ownership-recovered')
    }
  }
  reconcileNativeLiteralFractions(ctx.outputCells, sourceRules, repairs)
  reconcileNativeIonScripts(ctx.outputCells, repairs)
  rejectNativeLetterFractionScriptMetadata(ctx.outputCells, sourceRules)
  const preserveClosingPaint = (crop) => {
    // Native rule centers may trim whitespace, but not their measured paint.
    if (rulePaintBounds instanceof Map)
      for (const rule of sourceRules) {
        const paint = rulePaintBounds.get(rule.join(','))
        if (
          rule[1] === rule[3] &&
          rule[1] <= crop[3] &&
          paint?.[1] <= crop[3] &&
          paint[3] > crop[3] &&
          paint[3] <= ctx.outputCrop[3] &&
          paint[0] >= ctx.outputCrop[0] &&
          paint[2] <= ctx.outputCrop[2]
        )
          crop[3] = paint[3]
      }
    return crop
  }
  const nativeBodyCrop = recoverNativeClosedLeafBodyCrop(
    tableCrop.table,
    ctx.outputCrop,
    ctx.outputCells,
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns
  )
  if (nativeBodyCrop) {
    ctx.outputCrop = preserveClosingPaint(nativeBodyCrop)
    ctx.outputClipped = ctx.outputClipped.filter((i) => i.rect[1] < ctx.outputCrop[3])
    if (!ctx.outputClipped.length) issues.delete('text-crosses-crop-boundary')
    repairs.push('native-closed-leaf-body-crop-trimmed')
  }
  const rightFrameCrop = recoverNativeRightFrameCrop(
    ctx.outputCrop,
    ctx.outputCells,
    sourceRules,
    ctx.outputClipped
  )
  if (rightFrameCrop) {
    ctx.outputCrop = rightFrameCrop
    for (const item of ctx.outputClipped.filter((candidate) => inside(ctx.outputCrop, candidate)))
      unassigned.push(item.text)
    ctx.outputClipped = ctx.outputClipped.filter((item) => !inside(ctx.outputCrop, item))
    if (!ctx.outputClipped.length) issues.delete('text-crosses-crop-boundary')
    issues.add('unassigned-source-text')
    repairs.push('native-right-frame-crop-recovered')
  }
  const closingRuleCrop =
    !unassigned.length &&
    recoverNativeClosingRuleCrop(
      ctx.outputCrop,
      ctx.outputCells,
      ctx.pageItems,
      sourceRules,
      ctx.outputClipped
    )
  if (closingRuleCrop) {
    ctx.outputCrop = preserveClosingPaint(closingRuleCrop)
    ctx.outputClipped = ctx.outputClipped.filter((item) => item.rect[1] < ctx.outputCrop[3])
    if (!ctx.outputClipped.length) issues.delete('text-crosses-crop-boundary')
    repairs.push('native-closing-rule-crop-trimmed')
  }
}

export function recoverIsolatedPrintedHeader(ctx) {
  const { tableCrop, sourceRules, rows, unassigned, issues, repairs } = ctx

  let isolatedHeader = recoverNativeIsolatedPrintedHeader(
    tableCrop.table,
    ctx.pageItems,
    sourceRules,
    ctx.outputCells,
    rows
  )
  const isolatedCellOrigins = new Map(),
    isolatedHeaderOrigins = new Map()
  if (isolatedHeader) {
    const plan = isolatedHeader,
      same = (a, b) => a.text === b.text && a.rect.every((v, n) => Math.abs(v - b.rect[n]) < 0.02),
      isHeader = (token) => plan.header.some((font) => same(font, token)),
      trackOrigins = ctx.outputCells.some((cell) => Object.hasOwn(cell, 'sourceItems'))
    if (plan.mode === 'leading-index' || plan.mode === 'insert') {
      for (const cell of ctx.outputCells) {
        if (!(cell.sourceTokens ?? []).some(isHeader)) continue
        const origins = nativeChangedCellOrigins(
          [cell],
          ctx.pageItems,
          cell.sourceTokens.filter((token) => !isHeader(token))
        )
        if (!origins) {
          isolatedHeader = undefined
          break
        }
        isolatedCellOrigins.set(cell, origins)
      }
    }
    if (isolatedHeader) {
      const groups =
        plan.mode === 'leading-index' ? plan.header.map((token) => [token]) : plan.groups
      for (const group of groups ?? []) {
        const donors = ctx.outputCells.filter((cell) =>
            (cell.sourceTokens ?? []).some((token) => group.some((font) => same(font, token)))
          ),
          origins = nativeChangedCellOrigins(donors, ctx.pageItems, group, trackOrigins)
        if (!origins) {
          isolatedHeader = undefined
          break
        }
        isolatedHeaderOrigins.set(plan.mode === 'leading-index' ? group[0] : group, origins)
      }
    }
  }
  if (isolatedHeader) {
    const { header, groups, cuts, opening, divider, h, mode } = isolatedHeader
    const isHeader = (i) =>
      header.some(
        (t) => t.text === i.text && t.rect.every((v, n) => Math.abs(v - i.rect[n]) < 0.02)
      )
    if (mode === 'leading-index') {
      splitPrintedIndexCells(
        ctx,
        header,
        isHeader,
        isolatedCellOrigins,
        isolatedHeaderOrigins,
        cuts
      )
    } else if (mode === 'insert') {
      for (const cell of ctx.outputCells) {
        const removed = (cell.sourceTokens ?? []).filter(isHeader)
        if (removed.length) {
          // Only the independent plain printed prefix is removed; existing
          // fraction/radical text and script positions retain their order.
          removeIsolatedHeaderPrefix(isolatedHeader, cell, removed, isHeader, isolatedCellOrigins)
        }
        cell.row++
        cell.rect[0] = cuts[cell.column]
        cell.rect[2] = cuts[cell.column + cell.colSpan]
      }
      rows[0].rect[1] = Math.min(
        ...ctx.outputCells.filter((c) => c.row === 1).flatMap((c) => c.sourceRects.map((r) => r[1]))
      )
      rows.unshift({
        rect: [opening[0], opening[1], opening[2], divider[1]],
        origin: 'source-printed-header'
      })
    } else ctx.outputCells = ctx.outputCells.filter((c) => c.row !== 0)
    const headers = (groups ?? []).map((group, n) => {
      const column = mode === 'insert' ? n : n * 2
      // A printed accent overlaps its base glyph horizontally. Preserve the
      // native operator order instead of moving it behind the bracket by x.
      const preserveNativeOrder = group.some((i) => i.text === 'ˆ')
      const textRuns = preserveNativeOrder
        ? group.flatMap((i, j) => {
            const parent = group.find(
              (p) =>
                p.height > i.height / 0.8 &&
                isAdjacentTableScript(i, p) &&
                Math.abs(p.baseline - i.baseline) < p.height * 0.7
            )
            const position =
              parent && Math.abs(parent.baseline - i.baseline) > i.height * 0.2
                ? i.baseline < parent.baseline
                  ? 'superscript'
                  : 'subscript'
                : 'normal'
            return [
              ...(j && i.rect[0] - group[j - 1].rect[2] > h * 0.12
                ? [{ text: ' ', position: 'normal' }]
                : []),
              { text: i.text.trim(), position }
            ]
          })
        : nativeRecordRuns(group)
      const text = preserveNativeOrder
        ? textRuns.map((r) => r.text).join('')
        : nativeRecordText(group)
      return {
        ...isolatedHeaderOrigins.get(group),
        row: 0,
        column,
        rowSpan: 1,
        colSpan: mode === 'insert' ? 1 : 2,
        rect: [
          Math.min(cuts[column], ...group.map((i) => i.rect[0])),
          opening[1],
          Math.max(cuts[column + (mode === 'insert' ? 1 : 2)], ...group.map((i) => i.rect[2])),
          divider[1]
        ],
        text,
        ...(textRuns.some((r) => r.position !== 'normal') ? { textRuns } : {}),
        sourceTokens: group,
        sourceRects: group.map((i) => i.rect),
        origin: 'source-printed-header'
      }
    })
    ctx.outputCells.unshift(...headers)
    for (const i of header) {
      const n = unassigned.indexOf(i.text)
      if (n >= 0) unassigned.splice(n, 1)
    }
    ctx.outputCrop[0] = Math.min(ctx.outputCrop[0], opening[0])
    ctx.outputCrop[1] = Math.min(ctx.outputCrop[1], opening[1])
    ctx.outputCrop[2] = Math.max(ctx.outputCrop[2], opening[2])
    if (!unassigned.length) issues.delete('unassigned-source-text')
    repairs.push('native-isolated-printed-header-recovered')
    if (
      mode === 'replace-pairs' &&
      isolatedHeader.columnOwnershipProved &&
      !unassigned.length &&
      issues.delete('span-conflicts-with-source-columns')
    )
      repairs.push('native-paired-header-column-boundaries-proved')
  }
}

function removeIsolatedHeaderPrefix(isolatedHeader, cell, removed, isHeader, isolatedCellOrigins) {
  const prefix = isolatedHeader.prefixes?.[cell.column] ?? removed.map((i) => i.text).join(' ')
  if (cell.text.startsWith(prefix)) cell.text = cell.text.slice(prefix.length).trimStart()
  if (cell.textRuns?.[0]?.position === 'normal' && cell.textRuns[0].text.startsWith(prefix)) {
    cell.textRuns[0] = {
      ...cell.textRuns[0],
      text: cell.textRuns[0].text.slice(prefix.length).trimStart()
    }
    if (!cell.textRuns[0].text) cell.textRuns.shift()
  }
  cell.sourceTokens = cell.sourceTokens.filter((i) => !isHeader(i))
  cell.sourceRects = cell.sourceRects.filter(
    (r) => !removed.some((i) => i.rect.every((v, n) => Math.abs(v - r[n]) < 0.02))
  )
  Object.assign(cell, isolatedCellOrigins.get(cell))
  if (cell.sourceItems === undefined) delete cell.sourceItems
  cell.rect[1] = Math.min(...cell.sourceTokens.map((i) => i.rect[1]))
}

function splitPrintedIndexCells(
  ctx,
  header,
  isHeader,
  isolatedCellOrigins,
  isolatedHeaderOrigins,
  cuts
) {
  const indexedCells = []
  for (const cell of ctx.outputCells) {
    if (cell.column === 0) {
      const token = header[cell.row],
        prefix = token.text.trim()
      cell.text = cell.text.slice(prefix.length).trimStart()
      if (cell.textRuns?.[0]?.text.startsWith(prefix)) {
        cell.textRuns[0] = {
          ...cell.textRuns[0],
          text: cell.textRuns[0].text.slice(prefix.length).trimStart()
        }
        if (!cell.textRuns[0].text) cell.textRuns.shift()
      }
      cell.sourceTokens = cell.sourceTokens.filter((i) => !isHeader(i))
      cell.sourceRects = cell.sourceRects.filter(
        (r) => !token.rect.every((v, n) => Math.abs(v - r[n]) < 0.02)
      )
      Object.assign(cell, isolatedCellOrigins.get(cell))
      if (cell.sourceItems === undefined) delete cell.sourceItems
      indexedCells.push({
        ...isolatedHeaderOrigins.get(token),
        row: cell.row,
        column: 0,
        rowSpan: 1,
        colSpan: 1,
        rect: [cuts[0], cell.rect[1], cuts[1], cell.rect[3]],
        text: prefix,
        sourceTokens: [token],
        sourceRects: [token.rect],
        origin: 'source-indexed-leaf'
      })
    }
    cell.column++
    cell.rect[0] = cuts[cell.column]
    cell.rect[2] = cuts[cell.column + cell.colSpan]
  }
  ctx.outputCells.unshift(...indexedCells)
}

export function resolveClosingGlyphOwners(ctx) {
  const {
    tableCrop,
    captions,
    sourceRules,
    rows,
    unassigned,
    nativeRecordContext,
    issues,
    repairs,
    observedRuns
  } = ctx

  const unownedFirst = recoverNativeUnownedFirstRecord(
    tableCrop.table,
    ctx.pageItems,
    captions,
    sourceRules,
    ctx.outputCells,
    rows,
    unassigned,
    nativeRecordContext
  )
  if (unownedFirst) {
    const { row, groups, rect, boundary, cuts } = unownedFirst
    rows[row].rect[1] = Math.max(rows[row].rect[1], boundary)
    for (const cell of ctx.outputCells) {
      if (cell.row === row) cell.rect[1] = Math.max(cell.rect[1], boundary)
      if (cell.row >= row) cell.row++
    }
    rows.splice(row, 0, { rect, origin: 'source-unowned-record' })
    for (const [column, sourceTokens] of groups.entries()) {
      const textRuns = nativeRecordRuns(sourceTokens)
      ctx.outputCells.push({
        row,
        column,
        rowSpan: 1,
        colSpan: 1,
        rect: [cuts[column], rect[1], cuts[column + 1], rect[3]],
        text: nativeRecordText(sourceTokens),
        ...(textRuns.some((r) => r.position !== 'normal') ? { textRuns } : {}),
        sourceTokens,
        sourceRects: sourceTokens.map((i) => i.rect),
        origin: 'source-unowned-record'
      })
      for (const item of sourceTokens) unassigned.splice(unassigned.indexOf(item.text), 1)
    }
    if (!unassigned.length) issues.delete('unassigned-source-text')
    repairs.push('native-unowned-first-record-recovered')
  }
  const closingGlyphOwners = proveNativeStubClosingGlyphOwners(
    tableCrop.table,
    ctx.pageItems,
    captions,
    sourceRules,
    ctx.outputCells
  )
  if (closingGlyphOwners) {
    const { moves, cuts, baselineHeight } = closingGlyphOwners
    for (const { donor, target, glyph } of moves) {
      const donorOrigins = nativeChangedCellOrigins(
          [donor],
          ctx.pageItems,
          donor.sourceTokens.filter((i) => i !== glyph)
        ),
        targetOrigins = nativeChangedCellOrigins([donor, target], ctx.pageItems, [
          ...target.sourceTokens,
          glyph
        ])
      donor.sourceTokens = donor.sourceTokens.filter((i) => i !== glyph)
      target.sourceTokens = [...target.sourceTokens, glyph]
      Object.assign(donor, donorOrigins)
      Object.assign(target, targetOrigins)
      for (const cell of [donor, target]) {
        if (cell.sourceItems === undefined) delete cell.sourceItems
        cell.sourceRects = cell.sourceTokens.map((i) => i.rect)
        cell.text = nativeRecordText(cell.sourceTokens, { baselineHeight })
        const runs = nativeRecordRuns(cell.sourceTokens, { baselineHeight })
        if (runs.some((r) => r.position !== 'normal')) cell.textRuns = runs
        else delete cell.textRuns
      }
      target.rect[2] = cuts[1]
      donor.rect[0] = cuts[1]
    }
    repairs.push('native-stub-closing-glyph-owner-recovered')
  }
  const descriptiveRunOwners = proveNativeDescriptiveRunOwners(
    tableCrop.table,
    ctx.pageItems,
    captions,
    sourceRules,
    observedRuns,
    ctx.outputCells
  )
  if (descriptiveRunOwners) {
    const { target, donor, parts, cut, baselineHeight } = descriptiveRunOwners
    for (const [n, cell] of [target, donor].entries()) {
      cell.sourceTokens = [parts[n]]
      cell.sourceRects = [parts[n].rect]
      cell.text = nativeRecordText(cell.sourceTokens, { baselineHeight })
      const runs = nativeRecordRuns(cell.sourceTokens, { baselineHeight })
      if (runs.some((r) => r.position !== 'normal')) cell.textRuns = runs
      else delete cell.textRuns
    }
    target.rect[2] = cut
    donor.rect[0] = cut
    repairs.push('native-descriptive-run-owners-recovered')
  }
}
