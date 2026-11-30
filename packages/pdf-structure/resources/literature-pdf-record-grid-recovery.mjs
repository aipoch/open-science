/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { recoverNativeEqualFontStackRecordGrid } from './literature-pdf-native-stacked-uncertainty.mjs'
import { recoverTwoCohortSectionGrid } from './literature-pdf-source-records.mjs'
import {
  recoverResourceCohortRecords,
  recoverWrappedCohortStatistics
} from './literature-pdf-sectional-records.mjs'
import {
  recoverClosedCellGrid,
  recoverHeaderlessRuledRecords
} from './literature-pdf-ruled-column-grid.mjs'
import { recoverRepeatedRegressionGrid } from './literature-pdf-regression-grid.mjs'
import {
  recoverCohortSummaryRows,
  recoverCohortDistributionRecords,
  recoverRuledComparisonRecords,
  recoverAlleleDistributionGrid,
  recoverRuledIntervalRecords
} from './literature-pdf-native-header-grid.mjs'
import {
  recoverQuestionnaireGrid,
  recoverStudyParagraphGrid,
  recoverParallelCountLists,
  recoverSharedScoreTimepointGrid
} from './literature-pdf-ruled-narrative-grid.mjs'
import { recoverRuledProgramGrid } from './literature-pdf-program-grid.mjs'
import { recoverRuledScaleCohortGrid } from './literature-pdf-scale-cohort-grid.mjs'
import { recoverRuledSurveyRecordGrid } from './literature-pdf-survey-record-grid.mjs'
import {
  recoverNativeQuestionRecordGrid,
  recoverNativeSparseModelRecordGrid,
  recoverNativeCohortRecordGrid
} from './literature-pdf-long-question-record-grid.mjs'
import {
  recoverWrappedSummaryGrid,
  recoverPairedIntervalGrid
} from './literature-pdf-wrapped-summary-grid.mjs'
import { recoverRecordGrid } from './literature-pdf-record-grid.mjs'

export function recoverRecordGrids(
  tableCrop,
  { pageItems, captions, rules, sourceRules, ruledColumnGrid }
) {
  const grids = {}
  // Each recognition sees the table produced by preceding crop corrections.
  const fromSource = (recognize) => recognize(tableCrop.table, pageItems, captions, sourceRules)
  grids.headerlessRecords = tableCrop.acceptRecords(
    recoverHeaderlessRuledRecords(tableCrop.table, pageItems, captions, rules)
  )
  grids.intervalRecords = tableCrop.acceptRecords(
    recoverRuledIntervalRecords(tableCrop.table, pageItems, captions, rules)
  )
  grids.alleleGrid = tableCrop.acceptRecords(
    recoverAlleleDistributionGrid(tableCrop.table, pageItems, captions, rules)
  )
  grids.regressionBlocks = tableCrop.acceptRecords(
    recoverRepeatedRegressionGrid(tableCrop.table, pageItems, captions, rules)
  )
  grids.wrappedSummaryGrid = recoverWrappedSummaryGrid(tableCrop.table, pageItems, captions, rules)
  grids.comparisonRecords =
    grids.wrappedSummaryGrid ||
    (ruledColumnGrid?.headerRows?.length === 1 && ruledColumnGrid.spans?.length === 0)
      ? undefined
      : recoverRuledComparisonRecords(tableCrop.table, pageItems, captions, rules)
  tableCrop.acceptRecords(grids.comparisonRecords)
  grids.recordCandidate = tableCrop.acceptOptionalCrop(
    recoverRecordGrid(tableCrop.table, pageItems, captions, rules)
  )
  grids.cohortRecords = tableCrop.acceptRecords(
    recoverCohortDistributionRecords(tableCrop.table, pageItems, sourceRules)
  )
  grids.longQuestionGrid = tableCrop.acceptOptionalCrop(fromSource(recoverNativeQuestionRecordGrid))
  grids.sparseModelGrid = tableCrop.acceptOptionalCrop(
    fromSource(recoverNativeSparseModelRecordGrid)
  )
  grids.nativeCohortGrid = tableCrop.acceptOptionalCrop(fromSource(recoverNativeCohortRecordGrid))
  grids.questionnaireGrid = tableCrop.acceptRecords(fromSource(recoverQuestionnaireGrid))
  grids.studyParagraphGrid = tableCrop.acceptRecords(fromSource(recoverStudyParagraphGrid))
  grids.parallelCountLists = tableCrop.acceptRecords(fromSource(recoverParallelCountLists))
  grids.cohortSummaryRows = tableCrop.acceptRecords(fromSource(recoverCohortSummaryRows))
  grids.pairedIntervalGrid = tableCrop.acceptRecords(fromSource(recoverPairedIntervalGrid))
  grids.closedCellGrid = fromSource(recoverClosedCellGrid)
  grids.twoCohortSections = tableCrop.acceptOptionalCrop(fromSource(recoverTwoCohortSectionGrid))
  grids.programGrid = tableCrop.acceptOptionalCrop(fromSource(recoverRuledProgramGrid))
  grids.scaleCohortGrid = fromSource(recoverRuledScaleCohortGrid)
  grids.surveyRecordGrid = fromSource(recoverRuledSurveyRecordGrid)
  grids.resourceCohortGrid = tableCrop.acceptOptionalCrop(fromSource(recoverResourceCohortRecords))
  grids.wrappedCohortStatistics = fromSource(recoverWrappedCohortStatistics)
  grids.sharedScoreGrid = tableCrop.acceptRecords(fromSource(recoverSharedScoreTimepointGrid))
  grids.equalFontStackGrid = tableCrop.acceptOptionalCrop(
    fromSource(recoverNativeEqualFontStackRecordGrid)
  )

  return grids
}
