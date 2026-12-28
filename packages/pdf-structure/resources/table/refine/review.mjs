// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import {
  recoverNativePairedPrintedHeaderOwners,
  recoverNativeCalibratedTerminalSymbolicRecords
} from '../native-leaf-record-repair.mjs'
import {
  recoverGroupedHeaderTiers,
  recoverWrappedHeaderStubContinuation,
  recoverNativeRuledGroupedStubSpans
} from './operations/grouped-headers.mjs'
import { reconcileNativeRuledStubBands } from '../grids/native-sparse-comparison-grid.mjs'
import { reviewNativeTableSources } from '../source-integrity.mjs'
import { repairContinuedTopAlignedStub } from '../row-repair.mjs'
import {
  proveNativeFinalWholeCellSources,
  hasNativeSeparatedRowConflict,
  proveHeaderDividerTailConflict,
  proveWrappedOperatorConflict,
  hasNativeSeparatedColumnConflict,
  hasNativePartialParentColumnConflict,
  hasNativeClosedListColumnConflict,
  FOOTER_PASSES
} from './operations/source-review.mjs'
import {
  hasNativeRepeatedLeafAmbiguity,
  hasNativeLiteralColumnConflict
} from '../conflicts/column-conflicts.mjs'
import {
  hasNativeFolioOnlyTable,
  hasNativeEquationBlock,
  hasClippedNativeHeading,
  hasEquationMatrixFields,
  hasUnclaimedUnderlinedHeading,
  hasNativeClosedFaceRowAmbiguity,
  hasNativeMergedFractionRecords,
  detectNativeTableAmbiguity
} from '../conflicts/native-table-ambiguity.mjs'
import { hasNativeBibliographyAmbiguity } from '../conflicts/native-bibliography-ambiguity.mjs'
import { applyPasses } from '../../shared/pipeline.mjs'
import { nativeRecordText } from './operations/shared.mjs'

const RESULT_PASSES = [
  {
    name: 'recoverNativePairedPrintedHeaderOwners',
    run: (value, { tableCrop, captions, sourceRules, observedRuns, notes, pageItems }) =>
      recoverNativePairedPrintedHeaderOwners(
        tableCrop.table,
        pageItems,
        captions,
        sourceRules,
        observedRuns,
        value,
        notes
      )
  },
  {
    name: 'recoverGroupedHeaderTiers',
    run: (value, { tableCrop, sourceRules, observedRuns, pageItems }) =>
      recoverGroupedHeaderTiers(tableCrop.table, pageItems, sourceRules, observedRuns, value)
  },
  {
    name: 'recoverWrappedHeaderStubContinuation',
    run: (value, { tableCrop, sourceRules, pageItems }) =>
      recoverWrappedHeaderStubContinuation(value, pageItems, tableCrop.table, sourceRules)
  },
  {
    name: 'recoverNativeCalibratedTerminalSymbolicRecords',
    run: (
      value,
      { captions, sourceRules, notes, terminalRecordSeed, rulePaintBounds, pageItems }
    ) =>
      recoverNativeCalibratedTerminalSymbolicRecords(
        value,
        pageItems,
        captions,
        notes,
        sourceRules,
        terminalRecordSeed,
        rulePaintBounds
      )
  },
  {
    name: 'recoverNativeRuledGroupedStubSpans',
    run: (value, { tableCrop, sourceRules, pageItems }) =>
      recoverNativeRuledGroupedStubSpans(value, tableCrop.table, pageItems, sourceRules) ??
      recoverNativeRuledGroupedStubSpans(value, tableCrop.table, pageItems, sourceRules, true)
  },
  {
    name: 'reconcileNativeRuledStubBands',
    run: (value, { sourceRules, pageItems }) =>
      reconcileNativeRuledStubBands(value, pageItems, sourceRules)
  },
  {
    name: 'repairContinuedTopAlignedStub',
    run: (value, { sourceRules, pageItems }) =>
      repairContinuedTopAlignedStub(value, pageItems, sourceRules)
  }
]

export function refineResultHeaders(ctx) {
  const result = applyPasses(ctx.result, RESULT_PASSES, ctx)
  ctx.finalResult = reviewNativeTableSources(result, ctx.originalPageItems)
}

export function reviewResultAmbiguity(ctx) {
  const {
    finalResult,
    originalPageItems,
    sourceRules,
    nativeRecordContext,
    captions,
    observedRuns,
    nativeFontRoleWitness
  } = ctx

  const nativeCellProof = proveNativeFinalWholeCellSources(finalResult, originalPageItems)
  // Ambiguity review can use a complete header/ordinary numeric peer component
  // even when unrelated body cells have measured source segments. The default
  // all-cell proof for actual conflicts remains unchanged. Every slot and every
  // competing source owner is still checked across the original whole table.
  const ambiguityProofs = nativeCellProof
    ? [nativeCellProof]
    : finalResult.cells
        .filter((cell) => cell.row === 0 && cell.text.trim().startsWith('/'))
        .map((right) =>
          proveNativeFinalWholeCellSources(
            finalResult,
            originalPageItems,
            finalResult.cells.filter(
              (cell) =>
                cell.row === 0 ||
                ((cell.column === right.column || cell.column === right.column - 1) &&
                  cell.rowSpan === 1 &&
                  cell.colSpan === 1 &&
                  /^[+−–-]?(?:\d+(?:\.\d*)?|\.\d+)$/u.test(cell.text.trim()))
            )
          )
        )
        .filter(Boolean)
  let repeatedLeafAmbiguity = false
  if (!nativeCellProof) {
    for (const header of finalResult.cells.filter(
      (cell) =>
        cell.row <= 1 && cell.rowSpan === 1 && cell.colSpan === 1 && cell.sourceItems?.length > 1
    )) {
      const proof = proveNativeFinalWholeCellSources(
        finalResult,
        originalPageItems,
        finalResult.cells.filter(
          (cell) =>
            cell.row === header.row || (cell.column === header.column && cell.row > header.row)
        )
      )
      if (proof && hasNativeRepeatedLeafAmbiguity(proof, finalResult, originalPageItems)) {
        repeatedLeafAmbiguity = true
        break
      }
    }
  }
  const ambiguity =
    hasNativeFolioOnlyTable(
      nativeCellProof,
      finalResult,
      originalPageItems,
      sourceRules,
      nativeRecordContext
    ) ||
    hasNativeEquationBlock(nativeCellProof, finalResult, originalPageItems, sourceRules) ||
    hasClippedNativeHeading(nativeCellProof, finalResult, originalPageItems, captions) ||
    hasEquationMatrixFields(nativeCellProof, finalResult, originalPageItems, sourceRules) ||
    hasUnclaimedUnderlinedHeading(nativeCellProof, finalResult, originalPageItems, sourceRules) ||
    hasNativeBibliographyAmbiguity(
      nativeCellProof,
      finalResult,
      originalPageItems,
      sourceRules,
      captions
    ) ||
    repeatedLeafAmbiguity ||
    hasNativeClosedFaceRowAmbiguity(nativeCellProof, finalResult, originalPageItems, sourceRules) ||
    hasNativeMergedFractionRecords(finalResult, originalPageItems, sourceRules) ||
    ambiguityProofs.some(
      (proof) =>
        detectNativeTableAmbiguity(
          proof,
          finalResult,
          originalPageItems,
          sourceRules,
          observedRuns,
          nativeFontRoleWitness
        ).length > 0
    )
  if (nativeCellProof) {
    const nativeConflicts = []
    if (ambiguity) nativeConflicts.push('native-table-structure-ambiguous')
    if (
      hasNativeSeparatedRowConflict(nativeCellProof, originalPageItems, sourceRules) ||
      proveHeaderDividerTailConflict(
        nativeCellProof,
        finalResult,
        originalPageItems,
        sourceRules
      ) ||
      proveWrappedOperatorConflict(
        nativeCellProof,
        originalPageItems,
        sourceRules,
        observedRuns,
        nativeRecordContext?.operators
      )
    )
      nativeConflicts.push('span-conflicts-with-source-rows')
    if (
      hasNativeSeparatedColumnConflict(nativeCellProof, originalPageItems, sourceRules) ||
      hasNativePartialParentColumnConflict(
        nativeCellProof,
        finalResult,
        originalPageItems,
        sourceRules
      ) ||
      hasNativeLiteralColumnConflict(nativeCellProof, originalPageItems, sourceRules) ||
      hasNativeClosedListColumnConflict(
        nativeCellProof,
        finalResult,
        originalPageItems,
        sourceRules
      )
    )
      nativeConflicts.push('span-conflicts-with-source-columns')
    if (nativeConflicts.length)
      return finishFooter({
        ...finalResult,
        issues: [...new Set([...finalResult.issues, ...nativeConflicts])],
        reviewCandidate: false
      })
  }
  if (ambiguity)
    return finishFooter({
      ...finalResult,
      issues: [...new Set([...finalResult.issues, 'native-table-structure-ambiguous'])],
      reviewCandidate: false
    })
  return finishFooter(finalResult)

  function finishFooter(reviewed) {
    return applyPasses(
      reviewed,
      FOOTER_PASSES,
      originalPageItems,
      captions,
      sourceRules,
      nativeRecordText,
      nativeRecordContext
    )
  }
}
