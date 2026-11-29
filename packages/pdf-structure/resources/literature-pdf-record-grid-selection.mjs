/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { recoverNativeSharedPairRecordGrid } from './literature-pdf-native-shared-pair-record-grid.mjs'
import { recoverNativePairedParentRecordGrid } from './literature-pdf-native-paired-parent-record-grid.mjs'
import { recoverNativeStackedRecordGrid } from './literature-pdf-native-stacked-records.mjs'
import {
  recoverNativeWrappedCountNarrativeGrid,
  recoverNativeSymbolDefinitionGrid,
  recoverNativeConfigurationGrid,
  recoverNativeCitedMeasurementGrid
} from './literature-pdf-native-lined-record-grid.mjs'
import {
  recoverNativeMeasuredRecordGrid,
  recoverNativeGroupedParameterGrid,
  recoverNativeRuledFormulaGrid
} from './literature-pdf-native-measured-record-grid.mjs'
import {
  recoverNestedMeasureRecords,
  recoverIdentifierRecords,
  recoverPairedOutcomeRecords,
  recoverRuledCategoricalRecords
} from './literature-pdf-sectional-records.mjs'
import {
  recoverCountDistributionGrid,
  recoverCountedCategoryGrid,
  recoverRuledCategoryGrid
} from './literature-pdf-native-header-grid.mjs'
import { recoverNumberedMatrix } from './literature-pdf-numbered-matrix.mjs'
import { recoverWrappedProportionGrid } from './literature-pdf-wrapped-proportion-grid.mjs'
import { recoverBinaryComparisonGrid } from './literature-pdf-binary-comparison-grid.mjs'
import {
  recoverAlignedNumericGrid,
  recoverPairedDeviationGrid,
  recoverNumberedCaseGrid,
  recoverCodedRecordGrid,
  recoverRuledTimepointGrid,
  recoverAnchoredStubGrid,
  recoverSingleRowContinuation
} from './literature-pdf-aligned-numeric-grid.mjs'
import {
  recoverMixedCohortGrid,
  recoverStratifiedIntervalGrid
} from './literature-pdf-wrapped-summary-grid.mjs'

// Each family occupies one contiguous interval in the grid precedence order.
export function selectPairedNativeRecordGrid(table, pageItems, captions, sourceRules) {
  return (
    recoverNativePairedParentRecordGrid(table, pageItems, captions, sourceRules) ??
    recoverNativeStackedRecordGrid(table, pageItems, captions, sourceRules) ??
    recoverNativeSharedPairRecordGrid(table, pageItems, captions, sourceRules)
  )
}

export function selectLinedScientificGrid(table, pageItems, captions, sourceRules) {
  return (
    recoverNativeCitedMeasurementGrid(table, pageItems, captions, sourceRules) ??
    recoverNativeConfigurationGrid(table, pageItems, captions, sourceRules) ??
    recoverNativeSymbolDefinitionGrid(table, pageItems, captions, sourceRules) ??
    recoverNativeWrappedCountNarrativeGrid(table, pageItems, captions, sourceRules)
  )
}

export function selectMeasuredScientificGrid(table, pageItems, captions, sourceRules) {
  return (
    recoverNativeRuledFormulaGrid(table, pageItems, captions, sourceRules) ??
    recoverNativeGroupedParameterGrid(table, pageItems, captions, sourceRules) ??
    recoverNativeMeasuredRecordGrid(table, pageItems, captions, sourceRules)
  )
}

export function selectSectionRecordGrid(table, pageItems, sourceRules) {
  return (
    recoverRuledCategoricalRecords(table, pageItems, sourceRules) ??
    recoverNestedMeasureRecords(table, pageItems, sourceRules) ??
    recoverIdentifierRecords(table, pageItems, sourceRules) ??
    recoverPairedOutcomeRecords(table, pageItems, sourceRules)
  )
}

export function selectCategoryCountGrid(table, pageItems, captions, sourceRules) {
  return (
    recoverCountDistributionGrid(table, pageItems, captions, sourceRules) ??
    recoverCountedCategoryGrid(table, pageItems, captions, sourceRules) ??
    recoverRuledCategoryGrid(table, pageItems, captions, sourceRules)
  )
}

export function selectRuledNumericGrid(table, pageItems, captions, rules) {
  return (
    recoverNumberedMatrix(table, pageItems, captions, rules) ??
    recoverWrappedProportionGrid(table, pageItems, captions, rules) ??
    recoverPairedDeviationGrid(table, pageItems, captions, rules) ??
    recoverNumberedCaseGrid(table, pageItems, captions, rules) ??
    recoverSingleRowContinuation(table, pageItems, captions, rules)
  )
}

export function selectCohortComparisonGrid(table, pageItems, captions) {
  return (
    recoverMixedCohortGrid(table, pageItems, captions) ??
    recoverStratifiedIntervalGrid(table, pageItems, captions) ??
    recoverBinaryComparisonGrid(table, pageItems, captions)
  )
}

export function selectAlignedRuledGrid(table, pageItems, captions, rules) {
  return (
    recoverCodedRecordGrid(table, pageItems, captions, rules) ??
    recoverRuledTimepointGrid(table, pageItems, captions, rules) ??
    recoverAnchoredStubGrid(table, pageItems, captions, rules) ??
    recoverAlignedNumericGrid(table, pageItems, captions, rules)
  )
}
