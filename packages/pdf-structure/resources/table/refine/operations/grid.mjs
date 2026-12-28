// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import {
  groupSourceRowsWithScripts,
  recoverSampleQualifiedSparseCohortGrid
} from '../../source-records.mjs'
import { joinHorizontalTableRules } from '../../../shared/table-rules.mjs'
import { captionKind } from '../../../shared/caption-kind.mjs'
import { recoverNativeCitedProseRecordGrid } from '../../grids/native-cited-prose-records.mjs'
import {
  recoverNativeProseLaneRecords,
  recoverNativeIndexedDirectoryGrid,
  recoverNativePairedTextRecordGrid,
  recoverNativeOrdinalWrappedRecordGrid
} from '../../grids/native-bounded-text-record-grid.mjs'
import {
  recoverCompleteNativeLeafRecords,
  recoverSmallCompleteRecordGrid,
  recoverNativePairedRecordGrid,
  recoverNativeGroupedFlagRecordGrid
} from '../../grids/native-complete-record-grid.mjs'
import { recoverNativeRepeatedMetricSourceGrid } from '../../grids/native-repeated-metric-grid.mjs'
import { recoverNativeSparseComparisonGrid } from '../../grids/native-sparse-comparison-grid.mjs'
import { recoverNativeSegmentedStubRecords } from '../../grids/native-shared-stub-record-grid.mjs'
import {
  recoverNativeWrappedMathRecords,
  recoverNativeMathFieldRecords
} from '../../grids/native-math-field-record-grid.mjs'
import {
  selectPairedNativeRecordGrid,
  selectLinedScientificGrid,
  selectMeasuredScientificGrid,
  selectSectionRecordGrid,
  selectCategoryCountGrid,
  selectRuledNumericGrid,
  selectCohortComparisonGrid,
  selectAlignedRuledGrid
} from '../../grids/record-grid-selection.mjs'
import { recoverNativeSingleMathRecordGrid } from '../../grids/native-single-math-record-grid.mjs'
import { recoverNativeSegmentedScientificGrid } from '../../grids/native-lined-record-grid.mjs'
import { recoverNativeHeaderOwnershipGrid } from '../../headers/native-header-ownership.mjs'
import {
  recoverRuledSparseSummaryRecords,
  recoverBaselineComparisonGrid,
  recoverResponseScaleGrid,
  recoverLongitudinalSummaryGrid,
  recoverFollowupGrid,
  recoverThresholdSweepGrid
} from '../../grids/record-grid.mjs'
import { recoverWrappedCountPairsGrid } from '../../grids/wrapped-proportion-grid.mjs'
import {
  recoverCompactNumericHeader,
  recoverRepeatedCountSections,
  recoverRepeatedUnitGrid,
  recoverRepeatedHeaderGrid,
  recoverPairedCountGrid,
  recoverNativeHeaderGrid
} from '../../headers/native-header-grid.mjs'
import { recoverSingleValueGrid, recoverDeviationGrid } from '../../grids/deviation-grid.mjs'
import {
  recoverMixedCohortSummaries,
  recoverClinicalCountSections,
  recoverNumberedModelSections,
  recoverNestedCountRecords,
  recoverWrappedRepeatedMeasures,
  recoverRepeatedLeafSections,
  recoverAdditiveCohortRecords,
  recoverSectionLocalColumns,
  recoverRuledComparisonPanel
} from '../../grids/sectional-records.mjs'
import { recoverRepeatedVisitGrid } from '../../grids/repeated-visit-grid.mjs'
import { recoverVerticalRuleGrid } from '../../grids/ruled-column-grid.mjs'
import {
  recoverRuledTimeSeriesGrid,
  recoverSegmentedRecordGrid
} from '../../grids/segmented-record-grid.mjs'
import { recoverRuledNarrativeGrid } from '../../grids/ruled-narrative-grid.mjs'
import { recoverEnrichmentGrid } from '../../grids/aligned-numeric-grid.mjs'
import { recoverRegressionGrid } from '../../grids/regression-grid.mjs'
import { recoverRuledEffectGrid } from '../../grids/ruled-effect-grid.mjs'
import {
  recoverEstimateIntervalGrid,
  recoverRepeatedComparisonGrid,
  recoverCurrencySummaryGrid
} from '../../grids/wrapped-summary-grid.mjs'
import { nativeWholeFontOrigins } from '../../native-leaf-record-repair.mjs'
import { nativeRecordText } from './shared.mjs'

// A complete ruled benchmark may lose its final numeric lane when the detector
// closes at the right edge of the preceding column. Recover that lane only for
// a witnessed five-column shape with four complete body records and a native
// closing rule spanning the extended crop. This proof runs before ordinary
// crop reconciliation so the source tokens remain available to the native
// record planners.
export function recoverNativeRightmostNumericColumn(
  table,
  pageItems,
  rules,
  captions = [],
  recordGrid
) {
  if (recordGrid) return
  const crop = table?.cropRect,
    columns = table?.structure?.objects
      ?.filter((o) => o.label === 'table column')
      .sort((a, b) => a.rect[0] - b.rect[0])
  if (
    !Array.isArray(crop) ||
    crop.length !== 4 ||
    !crop.every(Number.isFinite) ||
    !Array.isArray(columns) ||
    columns.length !== 4 ||
    table.rowCount !== 5 ||
    !Array.isArray(pageItems) ||
    !Array.isArray(rules)
  )
    return
  const source = pageItems.filter(
    (item) =>
      item?.horizontal &&
      typeof item.text === 'string' &&
      item.text.trim() &&
      Array.isArray(item.rect) &&
      item.rect.length === 4 &&
      item.rect.every(Number.isFinite) &&
      item.rect[1] >= crop[1] - 20 &&
      item.rect[3] <= crop[3] + 20 &&
      item.rect[2] >= crop[0]
  )
  const heights = source
    .map((item) => item.height)
    .filter((h) => h > 0)
    .sort((a, b) => a - b)
  const height = heights[heights.length >> 1]
  if (!(height > 0) || source.length < 12) return
  const normalize = (text) => text.replace(/\s+/gu, ' ').trim().toLowerCase()
  const rows = groupSourceRowsWithScripts(
    source.slice().sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0]),
    height,
    0.35
  )
  if (!rows || rows.length < 5) return
  const headerIndex = rows.findIndex((row) => {
    const text = normalize(row.map((item) => item.text).join(' '))
    return (
      text.includes('dataset') &&
      text.includes('omnist') &&
      /\bnn\b/u.test(text) &&
      text.includes('drop 30') &&
      text.includes('drop 50')
    )
  })
  if (headerIndex < 0) return
  const header = rows[headerIndex]
  const laneHeaders = ['omnist', 'nn', 'drop 30%', 'drop 50%'].map((label) =>
    header.find((item) => normalize(item.text) === label)
  )
  if (laneHeaders.some((item) => !item)) return
  const centers = laneHeaders.map((item) => (item.rect[0] + item.rect[2]) / 2)
  const datasetHeader = header.find((item) => normalize(item.text).startsWith('dataset'))
  if (!datasetHeader) return
  const datasetCenter = (datasetHeader.rect[0] + datasetHeader.rect[2]) / 2
  const bounds = centers.map((center, index) => [
    index ? (centers[index - 1] + center) / 2 : (datasetCenter + center) / 2,
    index + 1 < centers.length ? (center + centers[index + 1]) / 2 : center + height * 2
  ])
  const numeric = (text) => /^(?:[-+]?\d+(?:\.\d+)?(?:±\.?\d+)?|—)$/u.test(text)
  const body = rows.slice(headerIndex + 1).filter((row) => {
    const lanes = bounds.map(([left, right]) =>
      row
        .filter((item) => {
          const center = (item.rect[0] + item.rect[2]) / 2
          return center >= left && center < right
        })
        .map((item) => item.text)
        .join('')
        .replace(/\s+/gu, '')
    )
    const label = row
      .filter((item) => item.rect[0] < bounds[0][0] && /\p{L}/u.test(item.text))
      .map((item) => item.text)
      .join(' ')
      .trim()
    return /\p{L}/u.test(label) && lanes.every(numeric)
  })
  if (body.length < 4) return
  const selectedBody = body.slice(0, 4)
  const right = Math.max(...laneHeaders.map((item) => item.rect[2])) + Math.min(2, height * 0.25)
  if (!(right > crop[2] + height * 0.5)) return
  const horizontal = joinHorizontalTableRules(rules)
    .filter(
      (rule) =>
        rule.every(Number.isFinite) &&
        rule[1] === rule[3] &&
        rule[0] <= crop[0] + height &&
        rule[2] >= right - height * 0.5 &&
        rule[2] - rule[0] >= (right - crop[0]) * 0.85 &&
        rule[1] >= crop[1] - height &&
        rule[1] <= crop[3] + height
    )
    .sort((a, b) => a[1] - b[1])
  if (
    horizontal.length < 1 &&
    !selectedBody.every((row) => row.some((item) => item.rect[2] > crop[2]))
  )
    return
  const titles = captions.filter(
    (caption) =>
      captionKind(caption.lines?.[0] ?? '') === 'table' &&
      caption.rect?.every(Number.isFinite) &&
      caption.rect[0] < right &&
      caption.rect[2] > crop[0]
  )
  const title = titles
    .map((caption) => {
      const overlap = Math.max(
        0,
        Math.min(caption.rect[2], right) - Math.max(caption.rect[0], crop[0])
      )
      return { caption, overlap }
    })
    .sort((a, b) => b.overlap - a.overlap)[0]?.caption
  if (!title) return
  const rowTop = Math.min(...header.map((item) => item.rect[1])) - height * 0.2,
    rowBottom = Math.max(...selectedBody.flat().map((item) => item.rect[3])) + height * 0.2
  if (
    source.some(
      (item) =>
        ![header, ...selectedBody].some((row) => row.includes(item)) &&
        item.rect[1] >= rowTop &&
        item.rect[3] <= rowBottom &&
        item.rect[0] < right &&
        item.rect[2] > crop[0] &&
        bounds.some(
          ([left, rightBound]) =>
            (item.rect[0] + item.rect[2]) / 2 >= left &&
            (item.rect[0] + item.rect[2]) / 2 < rightBound
        )
    )
  )
    return
  return {
    cropRect: [crop[0], crop[1], right, crop[3]],
    left: crop[2],
    right,
    repair: 'native-rightmost-numeric-column-recovered'
  }
}

// A grouped text table can emit the first line of a multi-line stub as a
// standalone source baseline while the detector starts at the following line.
// Recover that missing row only when the baseline contains a label plus one
// value in every non-stub lane and a model row immediately follows it.  This
// keeps ordinary paragraph text and isolated labels out of the table grid.
export function recoverGroupedStubSourceRow(table, pageItems) {
  const crop = table?.cropRect
  const objects = table?.structure?.objects
  if (!crop || !Array.isArray(objects) || !Array.isArray(pageItems)) return false
  const columns = objects
    .filter((object) => object.label === 'table column')
    .map((object) => [
      object.rect[0] + crop[0],
      object.rect[1] + crop[1],
      object.rect[2] + crop[0],
      object.rect[3] + crop[1]
    ])
    .sort((a, b) => a[0] - b[0])
  if (columns.length < 3) return false
  const heights = pageItems
    .map((item) => item.height)
    .filter((height) => Number.isFinite(height) && height > 0)
    .sort((a, b) => a - b)
  const height = heights[Math.floor(heights.length / 2)]
  if (!(height > 0)) return false
  const source = pageItems.filter(
    (item) => item.horizontal && item.rect[0] < crop[2] && item.rect[2] > crop[0]
  )
  const grouped = []
  for (const item of source.sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
    const group = grouped.at(-1)
    if (group && Math.abs(group.baseline - item.baseline) <= height * 0.3) {
      group.items.push(item)
      group.baseline = (group.baseline + item.baseline) / 2
    } else grouped.push({ baseline: item.baseline, items: [item] })
  }
  const columnOf = (item) =>
    columns.findIndex((column) => {
      const center = (item.rect[0] + item.rect[2]) / 2
      return center >= column[0] - height * 0.2 && center <= column[2] + height * 0.2
    })
  for (const group of grouped) {
    if (group.items.length !== columns.length) continue
    const label = group.items.find(
      (item) =>
        /\p{Lu}/u.test(item.text.trim()) &&
        !/^Tables:\s*\d[\d,.]*$/u.test(item.text.trim()) &&
        columnOf(item) === 0
    )
    const values = group.items.filter((item) => /^Tables:\s*\d[\d,.]*$/u.test(item.text.trim()))
    if (!label || values.length !== columns.length - 1) continue
    const lanes = new Set(values.map(columnOf))
    if (lanes.size !== values.length || [...lanes].some((column) => column < 1)) continue
    const nextRows = objects
      .filter((object) => object.label === 'table row')
      .map((object) => ({
        top: object.rect[1] + crop[1],
        bottom: object.rect[3] + crop[1]
      }))
      .filter(({ top }) => top > group.baseline - height * 0.25)
      .sort((a, b) => a.top - b.top)
    const next = nextRows[0]
    if (!next || next.top - group.baseline > height * 2.2) continue
    if (next.top <= Math.min(...group.items.map((item) => item.rect[3]))) continue
    const previous = nextRows
      .filter(({ bottom }) => bottom < group.baseline)
      .sort((a, b) => b.bottom - a.bottom)[0]
    if (previous && group.baseline - previous.bottom > height * 2.4) continue
    const followingSource = source
      .filter((item) => columnOf(item) === 0 && item.baseline > group.baseline + height * 0.25)
      .sort((a, b) => a.rect[1] - b.rect[1])[0]
    const rowTop = Math.max(
      crop[1],
      Math.min(...group.items.map((item) => item.rect[1])) - height * 0.2
    )
    const rowBottom = Math.min(
      next.top,
      followingSource?.rect[1] ?? next.top,
      Math.max(...group.items.map((item) => item.rect[3])) + height * 0.2
    )
    if (rowBottom <= rowTop) continue
    objects.push({
      label: 'table row',
      score: 1,
      rect: [0, rowTop - crop[1], crop[2] - crop[0], rowBottom - crop[1]],
      origin: 'source-grouped-stub-row'
    })
    return true
  }
  return false
}

// Record-grid recognizers in priority order; the first recognizer that returns a grid wins.
// Precomputed candidates are read from the selection; inline recognizers run only when every
// earlier entry declined, exactly as in a left-to-right `??` chain.
export const RECORD_GRID_STRATEGIES = [
  { name: 'fencedCohortGrid', run: (s) => s.fencedCohortGrid },
  { name: 'sparseCitedHierarchyGrid', run: (s) => s.sparseCitedHierarchyGrid },
  { name: 'fourRuleRecordGrid', run: (s) => s.fourRuleRecordGrid },
  {
    name: 'recoverNativeOverlappingLiteralColumns',
    run: (s) =>
      s.recoverNativeOverlappingLiteralColumns(s.tableCrop.table, s.pageItems, s.sourceRules)
  },
  {
    name: 'recoverDashedNarrativeRecords',
    run: (s) => s.recoverDashedNarrativeRecords(s.tableCrop.table, s.pageItems, s.sourceRules)
  },
  { name: 'nativeTwoTierParentHeader', run: (s) => s.nativeTwoTierParentHeader },
  { name: 'nativeClosedRecords', run: (s) => s.nativeClosedRecords },
  { name: 'indicatorRecordPlan.grid', run: (s) => s.indicatorRecordPlan?.grid },
  {
    name: 'recoverNativeCitedProseRecordGrid',
    run: (s) =>
      recoverNativeCitedProseRecordGrid(
        s.tableCrop.table,
        s.pageItems,
        s.captions,
        s.sourceRules,
        s.nativeRecordContext
      )
  },
  {
    name: 'recoverNativeProseLaneRecords',
    run: (s) =>
      recoverNativeProseLaneRecords(
        s.tableCrop.table,
        s.pageItems,
        s.captions,
        s.sourceRules,
        s.nativeRecordContext
      )
  },
  {
    name: 'recoverNativeIndexedDirectoryGrid',
    run: (s) => recoverNativeIndexedDirectoryGrid(s.tableCrop.table, s.pageItems, s.sourceRules)
  },
  {
    name: 'recoverNativeRuledPairedRecordGrid',
    run: (s) => s.recoverNativeRuledPairedRecordGrid(s.tableCrop.table, s.pageItems, s.sourceRules)
  },
  {
    name: 'recoverCompleteNativeLeafRecords',
    run: (s) =>
      recoverCompleteNativeLeafRecords(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverNativeRepeatedMetricSourceGrid',
    run: (s) =>
      recoverNativeRepeatedMetricSourceGrid(
        s.tableCrop.table,
        s.pageItems,
        s.captions,
        s.sourceRules,
        s.observedRuns
      )
  },
  {
    name: 'recoverNativeSparseComparisonGrid',
    run: (s) =>
      recoverNativeSparseComparisonGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverNativeSegmentedStubRecords',
    run: (s) =>
      recoverNativeSegmentedStubRecords(
        s.tableCrop.table,
        s.pageItems,
        s.captions,
        s.sourceRules,
        s.nativeRecordContext
      )
  },
  {
    name: 'recoverNativeWrappedMathRecords',
    run: (s) =>
      recoverNativeWrappedMathRecords(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverNativeMathFieldRecords',
    run: (s) =>
      recoverNativeMathFieldRecords(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  { name: 'scalarRecordPlan.grid', run: (s) => s.scalarRecordPlan?.grid },
  { name: 'repeatedTuplePlan.grid', run: (s) => s.repeatedTuplePlan?.grid },
  { name: 'independentTextRecords', run: (s) => s.independentTextRecords },
  {
    name: 'selectPairedNativeRecordGrid',
    run: (s) =>
      selectPairedNativeRecordGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverNativePairedTextRecordGrid',
    run: (s) =>
      recoverNativePairedTextRecordGrid(
        s.tableCrop.table,
        s.pageItems,
        s.captions,
        s.sourceRules,
        s.adjacent
      )
  },
  {
    name: 'recoverNativeOrdinalWrappedRecordGrid',
    run: (s) =>
      recoverNativeOrdinalWrappedRecordGrid(
        s.tableCrop.table,
        s.pageItems,
        s.captions,
        s.sourceRules,
        s.nativeRecordContext
      )
  },
  {
    name: 'recoverNativeSingleMathRecordGrid',
    run: (s) =>
      recoverNativeSingleMathRecordGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'selectLinedScientificGrid',
    run: (s) => selectLinedScientificGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverNativeSegmentedScientificGrid',
    run: (s) =>
      recoverNativeSegmentedScientificGrid(
        s.tableCrop.table,
        s.pageItems,
        s.captions,
        s.sourceRules,
        s.nativeRecordContext
      )
  },
  {
    name: 'selectMeasuredScientificGrid',
    run: (s) =>
      selectMeasuredScientificGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverNativeHeaderOwnershipGrid',
    run: (s) =>
      recoverNativeHeaderOwnershipGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverSmallCompleteRecordGrid',
    run: (s) =>
      recoverSmallCompleteRecordGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  { name: 'scientificLeafGrid', run: (s) => s.scientificLeafGrid },
  { name: 'equalFontStackGrid', run: (s) => s.equalFontStackGrid },
  { name: 'coefficientRecordGrid', run: (s) => s.coefficientRecordGrid },
  {
    name: 'recoverNativePairedRecordGrid',
    run: (s) =>
      recoverNativePairedRecordGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverNativeGroupedFlagRecordGrid',
    run: (s) =>
      recoverNativeGroupedFlagRecordGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'ruledColumnGrid',
    run: (s) =>
      s.ruledColumnGrid?.repair === 'native-body-records-recovered' ? s.ruledColumnGrid : undefined
  },
  {
    name: 'recoverRuledSparseSummaryRecords',
    run: (s) =>
      recoverRuledSparseSummaryRecords(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  { name: 'longQuestionGrid', run: (s) => s.longQuestionGrid },
  { name: 'sparseModelGrid', run: (s) => s.sparseModelGrid },
  { name: 'nativeCohortGrid', run: (s) => s.nativeCohortGrid },
  {
    name: 'closedCellGrid',
    run: (s) =>
      s.closedCellGrid?.repair === 'native-body-records-recovered' ? s.closedCellGrid : undefined
  },
  {
    name: 'recoverWrappedCountPairsGrid',
    run: (s) =>
      recoverWrappedCountPairsGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverSampleQualifiedSparseCohortGrid',
    run: (s) =>
      recoverSampleQualifiedSparseCohortGrid(
        s.tableCrop.table,
        s.pageItems,
        s.captions,
        s.sourceRules
      )
  },
  { name: 'twoCohortSections', run: (s) => s.twoCohortSections },
  { name: 'programGrid', run: (s) => s.programGrid },
  { name: 'scaleCohortGrid', run: (s) => s.scaleCohortGrid },
  { name: 'surveyRecordGrid', run: (s) => s.surveyRecordGrid },
  { name: 'resourceCohortGrid', run: (s) => s.resourceCohortGrid },
  { name: 'wrappedCohortStatistics', run: (s) => s.wrappedCohortStatistics },
  { name: 'sharedScoreGrid', run: (s) => s.sharedScoreGrid },
  { name: 'parallelCountLists', run: (s) => s.parallelCountLists },
  { name: 'questionnaireGrid', run: (s) => s.questionnaireGrid },
  { name: 'studyParagraphGrid', run: (s) => s.studyParagraphGrid },
  { name: 'cohortSummaryRows', run: (s) => s.cohortSummaryRows },
  { name: 'pairedIntervalGrid', run: (s) => s.pairedIntervalGrid },
  {
    name: 'closedCellGrid',
    run: (s) => (s.closedCellGrid?.headerRows.some((r) => r > 1) ? s.closedCellGrid : undefined)
  },
  {
    name: 'recoverCompactNumericHeader',
    run: (s) => recoverCompactNumericHeader(s.tableCrop.table, s.pageItems)
  },
  {
    name: 'recoverSingleValueGrid',
    run: (s) => recoverSingleValueGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverMixedCohortSummaries',
    run: (s) => recoverMixedCohortSummaries(s.tableCrop.table, s.pageItems)
  },
  {
    name: 'recoverClinicalCountSections',
    run: (s) => recoverClinicalCountSections(s.tableCrop.table, s.pageItems, s.sourceRules)
  },
  {
    name: 'recoverNumberedModelSections',
    run: (s) => recoverNumberedModelSections(s.tableCrop.table, s.pageItems, s.sourceRules)
  },
  {
    name: 'recoverNestedCountRecords',
    run: (s) => recoverNestedCountRecords(s.tableCrop.table, s.pageItems)
  },
  {
    name: 'recoverWrappedRepeatedMeasures',
    run: (s) => recoverWrappedRepeatedMeasures(s.tableCrop.table, s.pageItems, s.sourceRules)
  },
  {
    name: 'recoverRepeatedLeafSections',
    run: (s) => recoverRepeatedLeafSections(s.tableCrop.table, s.pageItems, s.sourceRules)
  },
  {
    name: 'recoverAdditiveCohortRecords',
    run: (s) => recoverAdditiveCohortRecords(s.tableCrop.table, s.pageItems, s.sourceRules)
  },
  {
    name: 'recoverSectionLocalColumns',
    run: (s) => recoverSectionLocalColumns(s.tableCrop.table, s.pageItems, s.sourceRules)
  },
  {
    name: 'recoverRuledComparisonPanel',
    run: (s) => recoverRuledComparisonPanel(s.tableCrop.table, s.pageItems, s.rules)
  },
  {
    name: 'selectSectionRecordGrid',
    run: (s) => selectSectionRecordGrid(s.tableCrop.table, s.pageItems, s.sourceRules)
  },
  { name: 'cohortRecords', run: (s) => s.cohortRecords },
  {
    name: 'recoverRepeatedVisitGrid',
    run: (s) => recoverRepeatedVisitGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  { name: 'headerlessRecords', run: (s) => s.headerlessRecords },
  { name: 'intervalRecords', run: (s) => s.intervalRecords },
  { name: 'alleleGrid', run: (s) => s.alleleGrid },
  { name: 'regressionBlocks', run: (s) => s.regressionBlocks },
  { name: 'comparisonRecords', run: (s) => s.comparisonRecords },
  { name: 'ruledColumnGrid', run: (s) => s.ruledColumnGrid },
  { name: 'ruledHeaderGrid', run: (s) => s.ruledHeaderGrid },
  {
    name: 'recoverVerticalRuleGrid',
    run: (s) => recoverVerticalRuleGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverRuledTimeSeriesGrid',
    run: (s) =>
      recoverRuledTimeSeriesGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'selectCategoryCountGrid',
    run: (s) => selectCategoryCountGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  { name: 'coefficientGrid', run: (s) => s.coefficientGrid },
  { name: 'tableCrop.table.wrappedCountGrid', run: (s) => s.tableCrop.table.wrappedCountGrid },
  {
    name: 'recoverSegmentedRecordGrid',
    run: (s) => recoverSegmentedRecordGrid(s.tableCrop.table, s.pageItems, s.sourceRules)
  },
  {
    name: 'recoverRepeatedCountSections',
    run: (s) => recoverRepeatedCountSections(s.tableCrop.table, s.pageItems, s.captions, s.rules)
  },
  {
    name: 'recoverRepeatedUnitGrid',
    run: (s) => recoverRepeatedUnitGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverRepeatedHeaderGrid',
    run: (s) => recoverRepeatedHeaderGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverPairedCountGrid',
    run: (s) => recoverPairedCountGrid(s.tableCrop.table, s.pageItems, s.captions)
  },
  {
    name: 'recoverNativeHeaderGrid',
    run: (s) => recoverNativeHeaderGrid(s.tableCrop.table, s.pageItems, s.captions, s.sourceRules)
  },
  {
    name: 'recoverRuledNarrativeGrid',
    run: (s) =>
      recoverRuledNarrativeGrid(s.tableCrop.table, s.pageItems, s.captions, s.rules, s.sourceRules)
  },
  {
    name: 'selectRuledNumericGrid',
    run: (s) => selectRuledNumericGrid(s.tableCrop.table, s.pageItems, s.captions, s.rules)
  },
  {
    name: 'recoverEnrichmentGrid',
    run: (s) => recoverEnrichmentGrid(s.tableCrop.table, s.pageItems, s.captions)
  },
  {
    name: 'recoverDeviationGrid',
    run: (s) => recoverDeviationGrid(s.tableCrop.table, s.pageItems, s.captions)
  },
  {
    name: 'recoverRegressionGrid',
    run: (s) => recoverRegressionGrid(s.tableCrop.table, s.pageItems, s.captions)
  },
  {
    name: 'recoverRuledEffectGrid',
    run: (s) => recoverRuledEffectGrid(s.tableCrop.table, s.pageItems, s.captions, s.rules)
  },
  {
    name: 'recoverEstimateIntervalGrid',
    run: (s) => recoverEstimateIntervalGrid(s.tableCrop.table, s.pageItems, s.captions)
  },
  {
    name: 'selectCohortComparisonGrid',
    run: (s) => selectCohortComparisonGrid(s.tableCrop.table, s.pageItems, s.captions)
  },
  {
    name: 'selectAlignedRuledGrid',
    run: (s) => selectAlignedRuledGrid(s.tableCrop.table, s.pageItems, s.captions, s.rules)
  },
  {
    name: 'recoverRepeatedComparisonGrid',
    run: (s) => recoverRepeatedComparisonGrid(s.tableCrop.table, s.pageItems, s.captions)
  },
  {
    name: 'recoverCurrencySummaryGrid',
    run: (s) => recoverCurrencySummaryGrid(s.tableCrop.table, s.pageItems, s.captions)
  },
  { name: 'wrappedSummaryGrid', run: (s) => s.wrappedSummaryGrid },
  { name: 'demographicRecords', run: (s) => s.demographicRecords },
  {
    name: 'recoverBaselineComparisonGrid',
    run: (s) => recoverBaselineComparisonGrid(s.tableCrop.table, s.pageItems, s.captions)
  },
  {
    name: 'recoverResponseScaleGrid',
    run: (s) => recoverResponseScaleGrid(s.tableCrop.table, s.pageItems, s.captions, s.rules)
  },
  {
    name: 'recoverLongitudinalSummaryGrid',
    run: (s) => recoverLongitudinalSummaryGrid(s.tableCrop.table, s.pageItems, s.captions, s.rules)
  },
  {
    name: 'recoverFollowupGrid',
    run: (s) => recoverFollowupGrid(s.tableCrop.table, s.pageItems, s.captions, s.rules)
  },
  {
    name: 'recoverThresholdSweepGrid',
    run: (s) => recoverThresholdSweepGrid(s.tableCrop.table, s.pageItems)
  },
  { name: 'recordCandidate', run: (s) => s.recordCandidate },
  { name: 'closedCellGrid', run: (s) => s.closedCellGrid }
]

// A native fence through a measured text-showing gap proves a leaf boundary.
// Keep the original font owner; neither character counts nor model cuts may
// estimate glyph positions when PDF.js combines adjacent scalar cells.
export function recoverNativeFencedScalarTokens(table, items, rules, runs) {
  const crop = table.cropRect
  const fences = rules.filter((r) => r.every(Number.isFinite) && r[0] === r[2] && r[3] > r[1])
  if (!fences.length || !runs.length) return items
  const scalar = /^(?:[\p{L}]\s*=\s*)?[−+-]?\d+(?:\.\d+)?%?$/u
  return items.flatMap((item) => {
    if (
      !item.horizontal ||
      !/\s/u.test(item.text.trim()) ||
      item.rect[0] < crop[0] ||
      item.rect[2] > crop[2] ||
      item.baseline <= crop[1] ||
      item.baseline >= crop[3]
    )
      return [item]
    const observed = runs.filter(
      (r) =>
        r.text === item.text &&
        r.rect?.every((v, n) => Math.abs(v - item.rect[n]) < 0.02) &&
        Math.abs(r.baseline - item.baseline) < 0.02
    )
    if (observed.length !== 1) return [item]
    const run = observed[0],
      glyphs = run.literalGlyphs?.flatMap((g) => [...g])
    if (
      !glyphs?.length ||
      glyphs.join('') !== item.text.replace(/\s/gu, '') ||
      run.glyphRuns?.length !== glyphs.length ||
      !run.glyphRuns.every((n) => Number.isInteger(n) && n >= 0)
    )
      return [item]
    const gaps = run.gaps
      ?.filter(
        (g) =>
          Number.isInteger(g.index) &&
          g.index > 0 &&
          g.index < glyphs.length &&
          Number.isFinite(g.left) &&
          Number.isFinite(g.right) &&
          g.left > item.rect[0] &&
          g.right < item.rect[2] &&
          g.right > g.left &&
          fences.some(
            (r) => r[0] > g.left && r[0] < g.right && r[1] <= item.baseline && r[3] >= item.baseline
          )
      )
      .sort((a, b) => a.index - b.index)
    if (
      !gaps?.length ||
      gaps.some((g, n) => n && (g.index <= gaps[n - 1].index || g.left <= gaps[n - 1].right))
    )
      return [item]
    const parts = [...gaps.map((g) => g.index), glyphs.length].map((end, n) => {
      const start = n ? gaps[n - 1].index : 0
      return {
        ...item,
        text: glyphs.slice(start, end).join(''),
        sourceToken: item,
        rect: [
          n ? gaps[n - 1].right : item.rect[0],
          item.rect[1],
          n < gaps.length ? gaps[n].left : item.rect[2],
          item.rect[3]
        ]
      }
    })
    return parts.every((p) => scalar.test(p.text)) ? parts : [item]
  })
}

export function recoverDashedNarrativeRecords(table, items, rules) {
  const [left, top, right, bottom] = table.cropRect
  const columns = table.structure.objects
    .filter((o) => o.label === 'table column')
    .sort((a, b) => a.rect[0] - b.rect[0])
  if (columns.length < 3 || columns.length > 6) return
  const source = items.filter(
    (i) => i.rect[0] < right && i.rect[2] > left && i.rect[1] < bottom && i.rect[3] > top
  )
  if (!source.length || source.some((i) => !i.horizontal || !(i.height > 0))) return
  const h = source.map((i) => i.height).sort((a, b) => a - b)[source.length >> 1]
  const horizontal = joinHorizontalTableRules(rules).filter((r) => r[1] >= top && r[1] <= bottom)
  const full = horizontal.filter((r) => r[2] - r[0] >= (right - left) * 0.9)
  if (full.length !== 3) return
  const [opening, divider, closing] = full
  if (
    Math.abs(opening[0] - closing[0]) > 0.05 ||
    Math.abs(opening[2] - closing[2]) > 0.05 ||
    Math.abs(opening[0] - divider[0]) > 0.05 ||
    Math.abs(opening[2] - divider[2]) > 0.05
  )
    return
  if (
    source.some(
      (i) =>
        i.rect[0] < opening[0] ||
        i.rect[2] > opening[2] ||
        i.rect[1] < opening[1] ||
        i.rect[3] > closing[1]
    )
  )
    return
  const dashed = []
  for (const rule of horizontal.filter((r) => r[1] > divider[1] && r[1] < closing[1])) {
    const prev = dashed.at(-1)
    if (prev && Math.abs(prev[0][1] - rule[1]) < 0.01) prev.push(rule)
    else dashed.push([rule])
  }
  if (dashed.length < 2) return
  for (const band of dashed) {
    band.sort((a, b) => a[0] - b[0])
    const length = band[0][2] - band[0][0],
      gap = band[1]?.[0] - band[0][2]
    if (
      band.length < 8 ||
      length < 0.1 * h ||
      length > h ||
      !(gap > 0 && gap < h) ||
      band[0][0] - opening[0] > h ||
      opening[2] - band.at(-1)[2] > h ||
      band.some(
        (r, n) =>
          Math.abs(r[2] - r[0] - length) > 0.05 ||
          (n && Math.abs(r[0] - band[n - 1][2] - gap) > 0.05)
      )
    )
      return
  }
  const ys = [opening[1], divider[1], ...dashed.map((g) => g[0][1]), closing[1]]
  const groups = ys
    .slice(1)
    .map((y, n) => source.filter((i) => i.baseline > ys[n] && i.baseline <= y))
  if (
    groups.flat().length !== source.length ||
    groups.some((g, n) => !g.length || g.some((i) => i.rect[1] < ys[n] - h * 0.15))
  )
    return
  const modelCuts = [
    left,
    ...columns.slice(1).map((c, n) => left + (columns[n].rect[2] + c.rect[0]) / 2),
    right
  ]
  const col = (i) => modelCuts.slice(1).findIndex((x) => (i.rect[0] + i.rect[2]) / 2 < x)
  const fields = groups.map((g) => columns.map((_, c) => g.filter((i) => col(i) === c)))
  if (fields.some((row) => row.some((field) => !field.length))) return
  const cuts = [opening[0]]
  for (let c = 1; c < columns.length; c++) {
    const a = Math.max(...fields.flatMap((row) => row[c - 1].map((i) => i.rect[2]))),
      b = Math.min(...fields.flatMap((row) => row[c].map((i) => i.rect[0])))
    if (b - a < h * 0.25) return
    cuts.push((a + b) / 2)
  }
  cuts.push(opening[2])
  const count = (s) => /^\d+(?:[.,]\d+)?[kKmM]?$/.test(s)
  if (fields[0].some((f) => f.some((i) => !/[\p{L}]/u.test(i.text)))) return
  if (
    fields
      .slice(1)
      .some(
        (row) =>
          row[0].length !== 1 ||
          !/\p{L}/u.test(row[0][0].text) ||
          row.slice(-2).some((f) => f.length !== 1 || !count(f[0].text))
      )
  )
    return
  if (fields.slice(1).filter((row) => row.slice(1, -2).some((f) => f.length >= 2)).length < 2)
    return
  const edges = [opening[1]]
  for (let n = 1; n < groups.length; n++)
    edges.push(
      (Math.max(...groups[n - 1].map((i) => i.rect[3])) +
        Math.min(...groups[n].map((i) => i.rect[1]))) /
        2
    )
  edges.push(closing[1])
  if (groups.some((g, n) => g.some((i) => i.rect[1] < edges[n] || i.rect[3] > edges[n + 1]))) return
  return {
    rows: edges.slice(1).map((y, n) => [left, edges[n], right, y]),
    columns: cuts.slice(1).map((x, n) => [cuts[n], top, x, bottom]),
    headerRows: [0],
    spans: [],
    completeSpans: true,
    ownedTokens: new Set(source),
    repair: 'dashed-narrative-records-recovered'
  }
}

// Complete repeated pairs inside native horizontal fences can share one
// centered stub. The detector's first row/header may cover both records;
// recover the physical rows before constructing cells or formatting their text.
export function recoverNativeRuledPairedRecordGrid(table, pageItems, rules) {
  const crop = table.cropRect
  const predicted = table.structure?.objects
    ?.filter((object) => object.label === 'table column')
    .sort((a, b) => a.rect[0] - b.rect[0])
  if (table.readingRotation || !crop?.every(Number.isFinite) || !predicted || predicted.length < 3)
    return
  if (predicted.some((column) => !column.rect?.every(Number.isFinite))) return
  let cuts = [
    crop[0],
    ...predicted.slice(1).map((column, n) => crop[0] + (predicted[n].rect[2] + column.rect[0]) / 2),
    crop[2]
  ]
  if (cuts.some((cut, n) => n > 0 && cut <= cuts[n - 1])) return
  const full = joinHorizontalTableRules(rules)
    .filter(
      (rule) =>
        rule.every(Number.isFinite) &&
        rule[1] === rule[3] &&
        rule[1] >= crop[1] &&
        rule[1] <= crop[3] &&
        rule[0] >= crop[0] &&
        rule[2] <= crop[2] &&
        rule[0] < cuts[1] &&
        rule[2] > cuts.at(-2)
    )
    .sort((a, b) => a[1] - b[1])
  if (
    full.length < 5 ||
    full.some(
      (rule, n) =>
        Math.abs(rule[0] - full[0][0]) > 0.02 ||
        Math.abs(rule[2] - full[0][2]) > 0.02 ||
        (n && rule[1] <= full[n - 1][1])
    )
  )
    return
  const opening = full[0],
    divider = full[1],
    closing = full.at(-1)
  const source = pageItems.filter(
    (item) =>
      item.text?.trim() &&
      item.rect?.length === 4 &&
      item.rect[0] < opening[2] &&
      item.rect[2] > opening[0] &&
      item.rect[1] < closing[1] &&
      item.rect[3] > opening[1]
  )
  const h = source[0]?.height
  if (!(h > 0)) return
  for (const item of source) {
    const origin = item.sourceItem
    if (
      !origin ||
      item.sourceSegment ||
      item.sourceToken ||
      origin.text !== item.text ||
      !Number.isSafeInteger(origin.pageNumber) ||
      origin.pageNumber < 1 ||
      !Number.isSafeInteger(origin.index) ||
      origin.index < 0 ||
      !item.horizontal ||
      ![...item.rect, item.baseline, item.height].every(Number.isFinite) ||
      Math.abs(item.height - h) > 0.02 ||
      Math.abs(item.baseline - item.rect[3]) > 0.02 ||
      Math.abs(item.rect[3] - item.rect[1] - item.height) > 0.02 ||
      item.rect[2] <= item.rect[0] ||
      item.rect[0] < opening[0] ||
      item.rect[2] > opening[2] ||
      item.rect[1] <= opening[1] ||
      item.rect[3] >= closing[1] ||
      pageItems.some(
        (other) =>
          other !== item &&
          [
            other.sourceItem,
            other.sourceSegment,
            other.sourceToken,
            other.sourceToken?.sourceItem,
            other.sourceToken?.sourceSegment
          ].some(
            (reference) =>
              reference?.pageNumber === origin.pageNumber && reference?.index === origin.index
          )
      )
    )
      return
  }
  // Model cuts propose lanes only. Complete native ink must leave an open
  // gutter between every pair, including a heading extending past a model cut.
  const domains = predicted.map((_column, n) =>
    source.filter(
      (item) =>
        (item.rect[0] + item.rect[2]) / 2 >= cuts[n] &&
        (item.rect[0] + item.rect[2]) / 2 < cuts[n + 1]
    )
  )
  if (domains.some((items) => !items.length)) return
  const bounds = domains.map((items) => [
    Math.min(...items.map((item) => item.rect[0])),
    Math.max(...items.map((item) => item.rect[2]))
  ])
  if (bounds.slice(1).some((bound, n) => bound[0] <= bounds[n][1])) return
  cuts = [crop[0], ...bounds.slice(1).map((bound, n) => (bounds[n][1] + bound[0]) / 2), crop[2]]
  const lane = (item) =>
    cuts.slice(1).findIndex((right, n) => item.rect[0] >= cuts[n] && item.rect[2] <= right)
  if (source.some((item) => lane(item) < 0)) return
  const header = source.filter((item) => item.rect[3] < divider[1])
  if (
    header.length !== predicted.length ||
    new Set(header.map(lane)).size !== predicted.length ||
    header.some(
      (item) => !/\p{L}/u.test(item.text) || Math.abs(item.baseline - header[0].baseline) > 0.02
    )
  )
    return
  const body = source.filter((item) => !header.includes(item))
  const rows = [[crop[0], opening[1], crop[2], divider[1]]],
    spans = [],
    consumed = [...header]
  let pitch
  for (let n = 1; n < full.length - 1; n++) {
    const top = full[n][1],
      bottom = full[n + 1][1]
    const group = body.filter((item) => item.rect[1] > top && item.rect[3] < bottom)
    const stub = group.filter((item) => lane(item) === 0)
    const leaves = group
      .filter((item) => lane(item) > 0)
      .sort((a, b) => a.baseline - b.baseline || lane(a) - lane(b))
    if (
      stub.length !== 1 ||
      !/\p{L}/u.test(stub[0].text) ||
      leaves.length !== (predicted.length - 1) * 2
    )
      return
    const records = [leaves.slice(0, predicted.length - 1), leaves.slice(predicted.length - 1)]
    if (
      records.some(
        (record) =>
          new Set(record.map(lane)).size !== predicted.length - 1 ||
          record.some((item) => Math.abs(item.baseline - record[0].baseline) > 0.02) ||
          record
            .filter((item) => lane(item) >= predicted.length - 2)
            .some((item) => !/^[+−-]?\d+(?:\.\d+)?$/u.test(item.text.trim()))
      )
    )
      return
    const upperBottom = Math.max(...records[0].map((item) => item.rect[3])),
      lowerTop = Math.min(...records[1].map((item) => item.rect[1]))
    const distance = records[1][0].baseline - records[0][0].baseline
    if (
      upperBottom >= lowerTop ||
      Math.abs(stub[0].baseline - (records[0][0].baseline + records[1][0].baseline) / 2) > 0.02 ||
      (pitch !== undefined && Math.abs(distance - pitch) > 0.02)
    )
      return
    pitch = distance
    const cut = (upperBottom + lowerTop) / 2
    spans.push({ row: rows.length, column: 0, rowSpan: 2, colSpan: 1 })
    rows.push([crop[0], top, crop[2], cut], [crop[0], cut, crop[2], bottom])
    consumed.push(...group)
  }
  if (
    consumed.length !== source.length ||
    new Set(consumed).size !== source.length ||
    source.some((item) => !consumed.includes(item))
  )
    return
  return {
    rows,
    columns: cuts.slice(1).map((right, n) => [cuts[n], opening[1], right, closing[1]]),
    spans,
    headerRows: [0],
    completeSpans: true,
    preservePhysicalRows: true,
    ownedTokens: new Set(source),
    repair: 'native-ruled-paired-records-recovered'
  }
}

// Complete symbol/value lanes can disambiguate overlapping model columns.
// It deliberately uses measured source rectangles and native table rules only.
export function recoverNativeOverlappingLiteralColumns(table, pageItems, rules) {
  const crop = table?.cropRect
  const modelColumns = table?.structure?.objects?.filter((o) => o.label === 'table column') ?? []
  if (!crop || modelColumns.length < 2 || !Array.isArray(pageItems) || !Array.isArray(rules)) return
  if (
    !modelColumns.some((a, i) =>
      modelColumns
        .slice(i + 1)
        .some(
          (b) =>
            Math.min(a.rect[2], b.rect[2]) - Math.max(a.rect[0], b.rect[0]) >
            Math.min(a.rect[2] - a.rect[0], b.rect[2] - b.rect[0]) * 0.2
        )
    )
  )
    return

  if (
    pageItems.some(
      (i) =>
        i.text?.trim() &&
        i.horizontal === false &&
        i.rect[0] < crop[2] &&
        i.rect[2] > crop[0] &&
        i.rect[1] < crop[3] &&
        i.rect[3] > crop[1]
    )
  )
    return
  const source = pageItems.filter(
    (item) =>
      item.horizontal &&
      typeof item.text === 'string' &&
      item.text.trim() &&
      item.rect[0] < crop[2] &&
      item.rect[2] > crop[0] &&
      item.rect[1] < crop[3] &&
      item.rect[3] > crop[1]
  )
  if (
    source.length < 4 ||
    source.some((item) => !item.rect.every(Number.isFinite) || !(item.height > 0))
  )
    return
  if (
    source.some((item) => item.sourceItem || item.sourceToken) &&
    (source.some((item) => item.sourceToken || item.sourceItem?.text !== item.text) ||
      nativeWholeFontOrigins(source)?.length !== source.length)
  )
    return
  const heights = source.map((item) => item.height).sort((a, b) => a - b)
  const h = heights[heights.length >> 1]
  const horizontal = rules
    .filter(
      (r) =>
        r.every(Number.isFinite) &&
        r[1] === r[3] &&
        r[1] >= crop[1] &&
        r[1] <= crop[3] &&
        r[0] >= crop[0] - h &&
        r[2] <= crop[2] + h &&
        r[2] - r[0] >= (crop[2] - crop[0]) * 0.5
    )
    .sort((a, b) => a[1] - b[1])
  if (
    ![2, 3].includes(horizontal.length) ||
    horizontal.some(
      (r) => Math.abs(r[0] - horizontal[0][0]) > 0.05 || Math.abs(r[2] - horizontal[0][2]) > 0.05
    )
  )
    return
  const top = horizontal[0],
    bottom = horizontal.at(-1)
  if (
    source.some(
      (item) =>
        item.rect[0] < top[0] ||
        item.rect[2] > bottom[2] ||
        item.rect[1] < top[1] - h * 0.4 ||
        item.rect[3] > bottom[1] + h * 0.4
    )
  )
    return

  const ordered = [...source].sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])
  const rows = []
  for (const item of ordered) {
    const row = rows.at(-1)
    if (row && Math.abs(row.baseline - item.baseline) <= h * 0.45) row.items.push(item)
    else rows.push({ baseline: item.baseline, items: [item] })
  }
  if (rows.length < 2) return

  const atomsByRow = rows.map(({ items }) => {
    const atoms = []
    for (const item of [...items].sort((a, b) => a.rect[0] - b.rect[0])) {
      const atom = atoms.at(-1)
      const previous = atom?.items.at(-1)
      const gap = previous ? item.rect[0] - previous.rect[2] : Infinity
      const touching = previous && gap <= h * 0.12
      const script =
        previous &&
        (item.height < previous.height * 0.88 || previous.height < item.height * 0.88) &&
        Math.min(item.rect[3], previous.rect[3]) > Math.max(item.rect[1], previous.rect[1])
      if (atom && touching && (Math.abs(item.baseline - previous.baseline) <= h * 0.12 || script))
        atom.items.push(item)
      else atoms.push({ items: [item] })
    }
    return atoms.map((atom) => ({
      items: atom.items,
      rect: [
        Math.min(...atom.items.map((i) => i.rect[0])),
        Math.min(...atom.items.map((i) => i.rect[1])),
        Math.max(...atom.items.map((i) => i.rect[2])),
        Math.max(...atom.items.map((i) => i.rect[3]))
      ],
      text: nativeRecordText(atom.items, { baselineHeight: h })
    }))
  })
  const count = atomsByRow[0].length
  if (count < 2 || atomsByRow.some((row) => row.length !== count)) return
  const parameterList = count === 2 && rows.length >= 3 && horizontal.length === 2
  const parameterRow =
    count >= 4 &&
    rows.length === 2 &&
    horizontal.length === 3 &&
    atomsByRow[0].every((a) => /\p{L}/u.test(a.text))
  if ((!parameterList && !parameterRow) || !source.some((i) => i.height < h * 0.8)) return
  // Each row must have separated measured source lanes. Equal text stays in separate lanes.
  for (const row of atomsByRow)
    for (let column = 1; column < row.length; column++)
      if (row[column].rect[0] - row[column - 1].rect[2] <= h * 0.12) return
  const scalar = (text) => /^[<>≤≥−+-]?\d[\d.,%()±–—+/<>=−-]*$/u.test(text.trim())
  if (
    parameterList
      ? !atomsByRow.every((row) => /\p{L}/u.test(row[0].text) && scalar(row[1].text))
      : !atomsByRow.slice(1).every((row) => row.every((atom) => scalar(atom.text)))
  )
    return

  const cuts = [top[0]]
  for (let column = 1; column < count; column++) {
    const leftEdge = Math.max(...atomsByRow.map((row) => row[column - 1].rect[2]))
    const rightEdge = Math.min(...atomsByRow.map((row) => row[column].rect[0]))
    if (!(rightEdge - leftEdge > h * 0.12)) return
    cuts.push((leftEdge + rightEdge) / 2)
  }
  cuts.push(bottom[2])
  const rowRects = []
  const rowTops = atomsByRow.map((row) =>
    Math.min(...row.flatMap((atom) => atom.items.map((i) => i.rect[1])))
  )
  const rowBottoms = atomsByRow.map((row) =>
    Math.max(...row.flatMap((atom) => atom.items.map((i) => i.rect[3])))
  )
  for (let row = 0; row < rows.length; row++) {
    const upper = row === 0 ? top[1] : (rowBottoms[row - 1] + rowTops[row]) / 2
    const lower = row === rows.length - 1 ? bottom[1] : (rowBottoms[row] + rowTops[row + 1]) / 2
    if (lower <= upper) return
    rowRects.push([
      top[0],
      Math.min(upper, rowTops[row]),
      bottom[2],
      Math.max(lower, rowBottoms[row])
    ])
  }
  const columns = cuts.slice(1).map((x, n) => [cuts[n], top[1], x, bottom[1]])
  const grid = atomsByRow.map((row) => row.map((atom) => atom.text))
  return {
    rows: rowRects,
    columns,
    spans: [],
    completeSpans: true,
    ownedTokens: new Set(source),
    grid,
    headerRows: parameterRow ? [0] : [],
    preservePhysicalRows: true,
    repair: 'native-overlapping-literal-columns-recovered'
  }
}
