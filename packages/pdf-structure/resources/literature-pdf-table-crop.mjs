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
import { rebaseTableCrop } from './literature-pdf-table-geometry.mjs'

export class TableCrop {
  #table

  constructor(table) {
    this.#table = table
  }

  get table() {
    return this.#table
  }

  adopt(recovered) {
    if (recovered != null) this.#table = recovered
  }

  replaceDetectorObjects(label, replacements, columnCount) {
    const { structure } = this.#table
    this.#table = {
      ...this.#table,
      ...(columnCount === undefined ? {} : { columnCount }),
      structure: {
        ...structure,
        objects: [...structure.objects.filter((object) => object.label !== label), ...replacements]
      }
    }
  }

  rebase(rect, expandModelBounds = false) {
    this.#table = rebaseTableCrop(this.table, rect, expandModelBounds)
  }

  recoverRecordGrids(pageItems, captions, rules, sourceRules, ruledColumnGrid) {
    const grids = {}
    // Each recognition sees the table produced by preceding crop corrections.
    const fromSource = (recognize) => recognize(this.table, pageItems, captions, sourceRules)
    grids.headerlessRecords = this.acceptRecords(
      recoverHeaderlessRuledRecords(this.table, pageItems, captions, rules)
    )
    grids.intervalRecords = this.acceptRecords(
      recoverRuledIntervalRecords(this.table, pageItems, captions, rules)
    )
    grids.alleleGrid = this.acceptRecords(
      recoverAlleleDistributionGrid(this.table, pageItems, captions, rules)
    )
    grids.regressionBlocks = this.acceptRecords(
      recoverRepeatedRegressionGrid(this.table, pageItems, captions, rules)
    )
    grids.wrappedSummaryGrid = recoverWrappedSummaryGrid(this.table, pageItems, captions, rules)
    grids.comparisonRecords =
      grids.wrappedSummaryGrid ||
      (ruledColumnGrid?.headerRows?.length === 1 && ruledColumnGrid.spans?.length === 0)
        ? undefined
        : recoverRuledComparisonRecords(this.table, pageItems, captions, rules)
    this.acceptRecords(grids.comparisonRecords)
    grids.recordCandidate = this.acceptOptionalCrop(
      recoverRecordGrid(this.table, pageItems, captions, rules)
    )
    grids.cohortRecords = this.acceptRecords(
      recoverCohortDistributionRecords(this.table, pageItems, sourceRules)
    )
    grids.longQuestionGrid = this.acceptOptionalCrop(fromSource(recoverNativeQuestionRecordGrid))
    grids.sparseModelGrid = this.acceptOptionalCrop(fromSource(recoverNativeSparseModelRecordGrid))
    grids.nativeCohortGrid = this.acceptOptionalCrop(fromSource(recoverNativeCohortRecordGrid))
    grids.questionnaireGrid = this.acceptRecords(fromSource(recoverQuestionnaireGrid))
    grids.studyParagraphGrid = this.acceptRecords(fromSource(recoverStudyParagraphGrid))
    grids.parallelCountLists = this.acceptRecords(fromSource(recoverParallelCountLists))
    grids.cohortSummaryRows = this.acceptRecords(fromSource(recoverCohortSummaryRows))
    grids.pairedIntervalGrid = this.acceptRecords(fromSource(recoverPairedIntervalGrid))
    grids.closedCellGrid = fromSource(recoverClosedCellGrid)
    grids.twoCohortSections = this.acceptOptionalCrop(fromSource(recoverTwoCohortSectionGrid))
    grids.programGrid = this.acceptOptionalCrop(fromSource(recoverRuledProgramGrid))
    grids.scaleCohortGrid = fromSource(recoverRuledScaleCohortGrid)
    grids.surveyRecordGrid = fromSource(recoverRuledSurveyRecordGrid)
    grids.resourceCohortGrid = this.acceptOptionalCrop(fromSource(recoverResourceCohortRecords))
    grids.wrappedCohortStatistics = fromSource(recoverWrappedCohortStatistics)
    grids.sharedScoreGrid = this.acceptRecords(fromSource(recoverSharedScoreTimepointGrid))
    grids.equalFontStackGrid = this.acceptOptionalCrop(
      fromSource(recoverNativeEqualFontStackRecordGrid)
    )

    return grids
  }

  acceptRecords(records) {
    if (records) this.rebase(records.cropRect)
    return records
  }

  acceptOptionalCrop(records) {
    if (records?.cropRect) this.rebase(records.cropRect)
    return records
  }
}
