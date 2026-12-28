// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { recoverRecordGrids } from '../grids/record-grid-recovery.mjs'
import {
  proveNativeScientificLeafGutters,
  recoverNativeScientificLeafRecordGrid
} from '../native-scientific-leaf-gutters.mjs'
import { recoverNativeCoefficientRecordGrid } from '../grids/native-coefficient-record-grid.mjs'
import { recoverNativeFencedCohortGrid } from '../grids/native-fenced-cohort-grid.mjs'
import { recoverNativeSparseCitedHierarchyGrid } from '../grids/native-sparse-cited-hierarchy.mjs'
import { recoverNativeFourRuleRecordGrid } from '../grids/native-four-rule-records.mjs'
import { firstResult } from '../../shared/pipeline.mjs'
import {
  RECORD_GRID_STRATEGIES,
  recoverDashedNarrativeRecords,
  recoverNativeOverlappingLiteralColumns,
  recoverNativeRuledPairedRecordGrid,
  recoverNativeRightmostNumericColumn,
  recoverNativeFencedScalarTokens,
  recoverGroupedStubSourceRow
} from './operations/grid.mjs'
import { recoverClippedTableCrop } from '../crop/clipped-table-crop.mjs'

export function selectNativeRecordGrid(ctx) {
  const {
    tableCrop,
    captions,
    sourceRules,
    ruledColumnGrid,
    originalPageItems,
    nativeRecordContext,
    adjacent,
    coefficientGrid,
    demographicRecords,
    independentTextRecords,
    indicatorRecordPlan,
    nativeClosedRecords,
    nativeTwoTierParentHeader,
    observedRuns,
    repeatedTuplePlan,
    ruledHeaderGrid,
    scalarRecordPlan
  } = ctx

  const {
    headerlessRecords,
    intervalRecords,
    alleleGrid,
    regressionBlocks,
    wrappedSummaryGrid,
    comparisonRecords,
    recordCandidate,
    cohortRecords,
    longQuestionGrid,
    sparseModelGrid,
    nativeCohortGrid,
    questionnaireGrid,
    studyParagraphGrid,
    parallelCountLists,
    cohortSummaryRows,
    pairedIntervalGrid,
    closedCellGrid,
    twoCohortSections,
    programGrid,
    scaleCohortGrid,
    surveyRecordGrid,
    resourceCohortGrid,
    wrappedCohortStatistics,
    sharedScoreGrid,
    equalFontStackGrid
  } = recoverRecordGrids(tableCrop, {
    pageItems: ctx.pageItems,
    captions,
    rules: ctx.rules,
    sourceRules,
    ruledColumnGrid
  })
  ctx.closedCellGrid = closedCellGrid
  ctx.comparisonRecords = comparisonRecords
  ctx.regressionBlocks = regressionBlocks
  ctx.alleleGrid = alleleGrid
  ctx.intervalRecords = intervalRecords
  ctx.headerlessRecords = headerlessRecords
  const scientificLeafProof = proveNativeScientificLeafGutters(
    tableCrop.table,
    ctx.pageItems,
    captions,
    sourceRules
  )
  const scientificLeafGrid = recoverNativeScientificLeafRecordGrid(
    tableCrop.table,
    ctx.pageItems,
    captions,
    sourceRules,
    scientificLeafProof
  )
  const coefficientRecordGrid = recoverNativeCoefficientRecordGrid(
    tableCrop.table,
    ctx.pageItems,
    captions,
    sourceRules
  )
  const fencedCohortGrid = recoverNativeFencedCohortGrid(
    tableCrop.table,
    originalPageItems,
    captions,
    sourceRules,
    nativeRecordContext
  )
  ctx.fencedCohortGrid = fencedCohortGrid
  const sparseCitedHierarchyGrid = recoverNativeSparseCitedHierarchyGrid(
    tableCrop.table,
    originalPageItems,
    captions,
    sourceRules,
    nativeRecordContext
  )
  const fourRuleRecordGrid =
    !fencedCohortGrid && !sparseCitedHierarchyGrid
      ? recoverNativeFourRuleRecordGrid(
          tableCrop.table,
          originalPageItems,
          captions,
          sourceRules,
          nativeRecordContext
        )
      : undefined
  ctx.recordGrid = firstResult(RECORD_GRID_STRATEGIES, {
    adjacent,
    alleleGrid,
    captions,
    closedCellGrid,
    coefficientGrid,
    coefficientRecordGrid,
    cohortRecords,
    cohortSummaryRows,
    comparisonRecords,
    demographicRecords,
    equalFontStackGrid,
    fencedCohortGrid,
    fourRuleRecordGrid,
    headerlessRecords,
    independentTextRecords,
    indicatorRecordPlan,
    intervalRecords,
    longQuestionGrid,
    nativeClosedRecords,
    nativeCohortGrid,
    nativeRecordContext,
    nativeTwoTierParentHeader,
    observedRuns,
    pageItems: ctx.pageItems,
    pairedIntervalGrid,
    parallelCountLists,
    programGrid,
    questionnaireGrid,
    recordCandidate,
    recoverDashedNarrativeRecords,
    recoverNativeOverlappingLiteralColumns,
    recoverNativeRuledPairedRecordGrid,
    regressionBlocks,
    repeatedTuplePlan,
    resourceCohortGrid,
    ruledColumnGrid,
    ruledHeaderGrid,
    rules: ctx.rules,
    scalarRecordPlan,
    scaleCohortGrid,
    scientificLeafGrid,
    sharedScoreGrid,
    sourceRules,
    sparseCitedHierarchyGrid,
    sparseModelGrid,
    studyParagraphGrid,
    surveyRecordGrid,
    tableCrop,
    twoCohortSections,
    wrappedCohortStatistics,
    wrappedSummaryGrid
  })
}

export function alignDetectorWithRecordGrid(ctx) {
  const { recordGrid, tableCrop, captions, sourceRules, observedRuns, closedCellGrid } = ctx

  // Keep the rightmost-lane crop recovery on detector-owned tables. A native
  // record grid has its own column geometry; mutating only the detector
  // structure would leave the active grid unchanged and silently discard the
  // recovered lane.
  if (!recordGrid) {
    ctx.rightmostNumericColumn = recoverNativeRightmostNumericColumn(
      tableCrop.table,
      ctx.pageItems,
      ctx.rules,
      captions,
      recordGrid
    )
    if (ctx.rightmostNumericColumn) {
      tableCrop.rebase(ctx.rightmostNumericColumn.cropRect, true)
      const lastColumn = tableCrop.table.structure.objects
        .filter((o) => o.label === 'table column')
        .sort((a, b) => a.rect[2] - b.rect[2])
        .at(-1)
      if (lastColumn) {
        lastColumn.rect[2] = ctx.rightmostNumericColumn.left - tableCrop.table.cropRect[0]
        tableCrop.table.structure.objects.push({
          label: 'table column',
          score: 1,
          rect: [
            ctx.rightmostNumericColumn.left - tableCrop.table.cropRect[0],
            0,
            ctx.rightmostNumericColumn.right - tableCrop.table.cropRect[0],
            tableCrop.table.cropRect[3] - tableCrop.table.cropRect[1]
          ]
        })
      }
    }
  }
  if (!recordGrid)
    ctx.pageItems = recoverNativeFencedScalarTokens(
      tableCrop.table,
      ctx.pageItems,
      sourceRules,
      observedRuns
    )
  if (
    (recordGrid === closedCellGrid ||
      recordGrid?.repair === 'native-body-records-recovered' ||
      recordGrid?.repair === 'native-count-footer-crop-recovered') &&
    recordGrid?.cropRect &&
    recordGrid.cropRect.some((v, n) => v !== tableCrop.table.cropRect[n])
  ) {
    tableCrop.rebase(recordGrid.cropRect, true)
  }
  ctx.clippedCrop = recoverClippedTableCrop(tableCrop, ctx.pageItems, captions, sourceRules)
  let [left, top, right, bottom] = tableCrop.table.cropRect
  ctx.bottom = bottom
  ctx.right = right
  ctx.top = top
  ctx.left = left
  ctx.groupedStubRowRecovered = recoverGroupedStubSourceRow(tableCrop.table, ctx.pageItems)
  ctx.objects = tableCrop.table.structure.objects.map((o) => ({
    ...o,
    rect: o.rect.map((v, i) => v + (i % 2 ? top : left))
  }))
}
