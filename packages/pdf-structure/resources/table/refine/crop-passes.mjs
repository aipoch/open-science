// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { recoverNativeSegmentedHeaderRecords } from '../headers/native-segmented-header.mjs'
import { recoverNativeRuledCoefficientHeader } from '../grids/native-coefficient-record-grid.mjs'
import {
  boundNativeSideBySideTable,
  recoverNativeRuledIntervalColumns,
  recoverNativeClosedParameterRows,
  recoverNativeClosedProseSymbolRows,
  recoverNativeCaptionedTwoFieldRows,
  recoverNativeDoubleRuledParameterRows
} from '../regions.mjs'
import { recoverNativeScientificColumns } from '../native-scientific-columns.mjs'
import { recoverNativeTwoTierParentHeaderGrid } from '../headers/native-header-ownership.mjs'
import {
  recoverNativeAlignedLiteralLeafColumns,
  recoverNativePrintedLaneTokens,
  recoverNativeClosedSingleRecord,
  recoverNativePairedLiteralRowBands,
  recoverNativeRowlessPrintedPlan,
  recoverNativeFencedPairedLiteralPlan,
  recoverNativeObservedLiteralHeaderRecords,
  recoverNativeCaptionWidthLiteralRecords
} from '../native-leaf-record-repair.mjs'
import {
  recoverNativeParameterDefinitionRecords,
  recoverNativeWrappedFieldRecords,
  recoverRuledTerminalColumn,
  recoverSeparatedTerminalRecordsCrop,
  recoverWideTableBottomCrop,
  recoverCompleteTerminalSourceRowCrop,
  recoverRuledBottomBoundaryCrop
} from './operations/crop.mjs'
import { recoverNativeMeasuredGutterTokens } from '../native-measured-gutters.mjs'
import { recoverNativeIndicatorRecordPlan } from '../grids/native-complete-record-grid.mjs'
import { recoverNativeScalarRecordPlan } from '../grids/native-scalar-record-grid.mjs'
import { recoverNativeRepeatedTuplePlan } from '../grids/native-repeated-tuple-grid.mjs'
import { recoverNativeTextRecordGrid } from '../grids/native-text-record-grid.mjs'
import {
  separateAdjacentNumericPanel,
  recoverCountHeaderFrameCrop
} from '../grids/sectional-records.mjs'
import {
  recoverClippedUnnumberedTitleCrop,
  recoverCaptionSeparatedHeaderCrop,
  recoverClosedNumericFrameCrop,
  recoverClippedColumnHeader
} from '../headers/native-header-grid.mjs'
import { captionKind } from '../../shared/caption-kind.mjs'
import { joinHorizontalTableRules } from '../../shared/table-rules.mjs'
import { inside } from '../geometry.mjs'
import { intersectionArea as intersect, rectArea as area } from '../../shared/geometry.mjs'
import { recoverSegmentedLeafHeaderBand } from '../headers/segmented-header-band.mjs'
import { recoverDemographicRecords } from '../grids/record-grid.mjs'
import { recoverSectionedCoefficientsGrid } from '../grids/regression-grid.mjs'
import { recoverRuledColumnGrid } from '../grids/ruled-column-grid.mjs'
import { recoverRuledHeaderGrid } from '../grids/ruled-stub-grid.mjs'

import { firstResult } from '../../shared/pipeline.mjs'

const CLOSED_RECORD_CANDIDATES = [
  {
    name: 'recoverNativeClosedParameterRows',
    run: ({ tableCrop, pageItems, rules, nativeRecordContext }) =>
      recoverNativeClosedParameterRows(tableCrop.table, pageItems, rules, nativeRecordContext)
  },
  {
    name: 'recoverNativeClosedProseSymbolRows',
    run: ({ tableCrop, pageItems, rules, nativeRecordContext }) =>
      recoverNativeClosedProseSymbolRows(tableCrop.table, pageItems, rules, nativeRecordContext)
  },
  {
    name: 'recoverNativeCaptionedTwoFieldRows',
    run: ({ tableCrop, pageItems, captions, rules, nativeRecordContext }) =>
      recoverNativeCaptionedTwoFieldRows(
        tableCrop.table,
        pageItems,
        captions,
        rules,
        nativeRecordContext
      )
  }
]

function recoverDetectorHeaderCrop(ctx) {
  const { tableCrop, captions, nativeRecordContext, observedRuns } = ctx

  ctx.segmentedHeader = recoverNativeSegmentedHeaderRecords(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules,
    nativeRecordContext
  )
  const leadingCoefficientHeader = recoverNativeRuledCoefficientHeader(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules
  )
  if (
    leadingCoefficientHeader &&
    !tableCrop.table.structure.objects.some(
      (o) =>
        o.label === 'table row' &&
        leadingCoefficientHeader.items.some(
          (i) =>
            i.baseline >= tableCrop.table.cropRect[1] + o.rect[1] &&
            i.baseline <= tableCrop.table.cropRect[1] + o.rect[3]
        )
    )
  ) {
    const rect = leadingCoefficientHeader.rect.map((x, n) => x - tableCrop.table.cropRect[n % 2])
    tableCrop.replaceDetectorObjects('table column header', [
      { label: 'table row', rect },
      { label: 'table column header', rect }
    ])
  }
  ctx.leadingDenseRecordRecovered = false
  ctx.terminalRecordSeed = tableCrop.table
  const sideTableBoundary = boundNativeSideBySideTable(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules
  )
  ctx.sideTableBoundary = sideTableBoundary
  tableCrop.adopt(sideTableBoundary)
  tableCrop.adopt(recoverNativeScientificColumns(tableCrop.table, ctx.pageItems, ctx.rules))
  ctx.nativeTwoTierParentHeader = recoverNativeTwoTierParentHeaderGrid(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules,
    nativeRecordContext
  )
  const nativeIntervalColumns = recoverNativeRuledIntervalColumns(
    tableCrop.table,
    ctx.pageItems,
    ctx.rules,
    observedRuns,
    nativeRecordContext
  )
  ctx.nativeIntervalColumns = nativeIntervalColumns
  tableCrop.adopt(nativeIntervalColumns?.table)
  const nativeClosedRecords = firstResult(CLOSED_RECORD_CANDIDATES, ctx)
  ctx.nativeClosedRecords = nativeClosedRecords
  if (nativeClosedRecords) tableCrop.rebase(nativeClosedRecords.cropRect)
  const alignedLiteralColumns = recoverNativeAlignedLiteralLeafColumns(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules,
    observedRuns
  )
  ctx.alignedLiteralColumns = alignedLiteralColumns
  if (alignedLiteralColumns) {
    const { cuts } = alignedLiteralColumns
    ctx.pageItems = recoverNativePrintedLaneTokens(
      tableCrop.table,
      ctx.pageItems,
      captions,
      ctx.rules,
      observedRuns
    )
    tableCrop.replaceDetectorObjects(
      'table column',
      cuts.slice(1).map((right, n) => ({
        label: 'table column',
        score: 1,
        rect: [
          cuts[n] - tableCrop.table.cropRect[0],
          0,
          right - tableCrop.table.cropRect[0],
          tableCrop.table.cropRect[3] - tableCrop.table.cropRect[1]
        ]
      })),
      cuts.length - 1
    )
  }
}

function adoptNativeRecordCandidates(ctx) {
  const { tableCrop, captions, observedRuns, nativeRecordContext } = ctx

  ctx.closedSingleNativeRecord = recoverNativeClosedSingleRecord(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules,
    observedRuns
  )
  const pairedLiteralRows = recoverNativePairedLiteralRowBands(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules,
    observedRuns
  )
  ctx.pairedLiteralRows = pairedLiteralRows
  if (pairedLiteralRows) {
    tableCrop.replaceDetectorObjects(
      'table row',
      pairedLiteralRows.rows.map((rect) => ({
        label: 'table row',
        score: 1,
        rect: rect.map((v, n) => v - tableCrop.table.cropRect[n % 2])
      }))
    )
  }
  ctx.rowlessNativeRecords = recoverNativeRowlessPrintedPlan(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules
  )
  ctx.fencedPairedNativeRecords = recoverNativeFencedPairedLiteralPlan(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules
  )
  ctx.observedLiteralNativeRecords = recoverNativeObservedLiteralHeaderRecords(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules,
    observedRuns
  )
  ctx.captionWidthNativeRecords = recoverNativeCaptionWidthLiteralRecords(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules
  )
  ctx.doubleRuledParameters = tableCrop.acceptRecords(
    recoverNativeDoubleRuledParameterRows(
      tableCrop.table,
      ctx.pageItems,
      captions,
      ctx.rules,
      nativeRecordContext
    )
  )
  ctx.definitionNativeFields = tableCrop.acceptRecords(
    recoverNativeParameterDefinitionRecords(tableCrop.table, ctx.pageItems, captions, ctx.rules)
  )
  ctx.wrappedNativeFields = tableCrop.acceptRecords(
    recoverNativeWrappedFieldRecords(tableCrop.table, ctx.pageItems, ctx.rules)
  )
  ctx.pageItems = recoverNativeMeasuredGutterTokens(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules,
    observedRuns
  )
  ctx.pageItems = recoverNativePrintedLaneTokens(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules,
    observedRuns
  )
  const indicatorRecordPlan = recoverNativeIndicatorRecordPlan(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules,
    observedRuns
  )
  ctx.indicatorRecordPlan = indicatorRecordPlan
  if (indicatorRecordPlan) ctx.pageItems = indicatorRecordPlan.pageItems
  const scalarRecordPlan = recoverNativeScalarRecordPlan(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules,
    observedRuns
  )
  ctx.scalarRecordPlan = scalarRecordPlan
  if (scalarRecordPlan) ctx.pageItems = scalarRecordPlan.pageItems
  const repeatedTuplePlan = recoverNativeRepeatedTuplePlan(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules,
    observedRuns
  )
  ctx.repeatedTuplePlan = repeatedTuplePlan
  if (repeatedTuplePlan) ctx.pageItems = repeatedTuplePlan.pageItems
  const independentTextRecords = recoverNativeTextRecordGrid(
    tableCrop.table,
    ctx.pageItems,
    captions,
    ctx.rules
  )
  ctx.independentTextRecords = independentTextRecords
  if (independentTextRecords?.cropRect) tableCrop.rebase(independentTextRecords.cropRect)
  tableCrop.adopt(separateAdjacentNumericPanel(tableCrop.table, ctx.pageItems, ctx.rules))
}

function recoverTerminalCrop(ctx) {
  const { tableCrop, captions } = ctx

  ctx.originalCrop = tableCrop.table.cropRect

  const ruledTerminalColumn = recoverRuledTerminalColumn(
    tableCrop.table,
    ctx.pageItems,
    ctx.rules,
    captions
  )
  ctx.ruledTerminalColumn = ruledTerminalColumn
  if (ruledTerminalColumn) {
    tableCrop.rebase(ruledTerminalColumn.cropRect)
    const lastColumn = tableCrop.table.structure.objects
      .filter((o) => o.label === 'table column')
      .sort((a, b) => a.rect[2] - b.rect[2])
      .at(-1)
    lastColumn.rect[2] = ruledTerminalColumn.left - tableCrop.table.cropRect[0]
    tableCrop.table.structure.objects.push({
      label: 'table column',
      score: 1,
      rect: [
        ruledTerminalColumn.left - tableCrop.table.cropRect[0],
        0,
        ruledTerminalColumn.right - tableCrop.table.cropRect[0],
        tableCrop.table.cropRect[3] - tableCrop.table.cropRect[1]
      ]
    })
  }
  const separatedTerminalCrop = recoverSeparatedTerminalRecordsCrop(
    tableCrop.table,
    ctx.pageItems,
    ctx.rules,
    captions
  )
  ctx.separatedTerminalCrop = separatedTerminalCrop
  if (separatedTerminalCrop) tableCrop.rebase(separatedTerminalCrop, true)
  const wideBottomCrop = recoverWideTableBottomCrop(tableCrop.table, ctx.pageItems, ctx.rules)
  ctx.wideBottomCrop = wideBottomCrop
  if (wideBottomCrop) tableCrop.rebase(wideBottomCrop, true)
  const completeTerminalSourceRowCrop = recoverCompleteTerminalSourceRowCrop(
    tableCrop.table,
    ctx.pageItems
  )
  if (completeTerminalSourceRowCrop) tableCrop.rebase(completeTerminalSourceRowCrop, true)
  const ruledBottomBoundaryCrop = recoverRuledBottomBoundaryCrop(
    tableCrop.table,
    ctx.pageItems,
    ctx.rules
  )
  ctx.ruledBottomBoundaryCrop = ruledBottomBoundaryCrop
  if (ruledBottomBoundaryCrop) tableCrop.rebase(ruledBottomBoundaryCrop, true)
}

function reconcileSourceRules(ctx) {
  const { tableCrop, originalCrop, captions } = ctx

  const sourceRules = ctx.rules
  ctx.sourceRules = sourceRules
  const unnumberedTitleCrop = recoverClippedUnnumberedTitleCrop(
    tableCrop.table,
    ctx.pageItems,
    sourceRules
  )
  if (unnumberedTitleCrop) tableCrop.rebase(unnumberedTitleCrop)
  // Several aligned dotted leaders can serve as native group underlines.
  // Require separate, substantial segments near the top of a captioned table.
  const dotted = ctx.pageItems.filter(
    (i) =>
      i.horizontal &&
      /^(?:[.·]\s*){20,}$/.test(i.text.trim()) &&
      i.rect[0] >= originalCrop[0] &&
      i.rect[2] <= originalCrop[2] &&
      i.rect[1] >= originalCrop[1] &&
      i.rect[1] - originalCrop[1] < 45 &&
      i.rect[2] - i.rect[0] > i.height * 10
  )
  if (
    captions.some((c) => captionKind(c.lines[0]) === 'table') &&
    dotted.length >= 2 &&
    dotted.every((i, n) => !n || Math.abs(i.baseline - dotted[0].baseline) < 1)
  )
    ctx.rules = [...ctx.rules, ...dotted.map((i) => [i.rect[0], i.baseline, i.rect[2], i.baseline])]
  // PDF strokes can split one continuous underline at column boundaries.
  // Join only touching collinear pieces, allowing coordinate rounding, not gaps.
  const horizontalRules = joinHorizontalTableRules(ctx.rules)
  ctx.horizontalRules = horizontalRules
  ctx.rules = [...ctx.rules.filter((r) => r[1] !== r[3]), ...horizontalRules]
}

function recoverRuledFrame(ctx) {
  const { tableCrop, captions, sourceRules, originalCrop, horizontalRules } = ctx

  // An inset table can have a detector edge in the neighboring prose column,
  // or through its own stub. Matching header/footer rules and a nearby caption
  // establish ownership independently of that detector edge.
  const captionSeparatedCrop = recoverCaptionSeparatedHeaderCrop(
    tableCrop.table,
    ctx.pageItems,
    captions,
    sourceRules
  )
  if (captionSeparatedCrop) tableCrop.rebase(captionSeparatedCrop)
  const modelColumns = tableCrop.table.structure.objects.filter((o) => o.label === 'table column')
  ctx.modelColumns = modelColumns
  const closedNumericCrop = recoverClosedNumericFrameCrop(
    tableCrop.table,
    ctx.pageItems,
    captions,
    sourceRules
  )
  if (closedNumericCrop) tableCrop.rebase(closedNumericCrop)
  const countHeaderFrameCrop = recoverCountHeaderFrameCrop(
    tableCrop.table,
    ctx.pageItems,
    sourceRules
  )
  if (countHeaderFrameCrop) tableCrop.rebase(countHeaderFrameCrop)
  // A page can end with a ruled category heading whose measurements continue
  // on the next page. Matching native column ends bound its clipped label and
  // probability even though there is no closing horizontal stroke.
  const ends = sourceRules.filter(
    (r) =>
      r[0] === r[2] &&
      r[1] < originalCrop[3] &&
      r[3] > originalCrop[3] &&
      r[3] - originalCrop[3] < 16
  )
  const tailTop = horizontalRules.find(
    (r) =>
      r[1] < originalCrop[3] &&
      originalCrop[3] - r[1] < 20 &&
      Math.abs(r[0] - originalCrop[0]) < 12 &&
      Math.abs(r[2] - originalCrop[2]) < 12
  )
  if (
    tailTop &&
    ends.length >= 4 &&
    ends.every((r) => Math.abs(r[3] - ends[0][3]) < 0.1) &&
    [tailTop[0], tailTop[2]].every((x) => ends.some((r) => Math.abs(r[0] - x) < 1)) &&
    captions.some((c) => captionKind(c.lines[0]) === 'table')
  ) {
    const tail = ctx.pageItems
      .filter(
        (i) =>
          i.horizontal &&
          i.rect[0] >= tailTop[0] &&
          i.rect[2] <= tailTop[2] &&
          i.rect[1] > tailTop[1] &&
          i.rect[3] < ends[0][3]
      )
      .sort((a, b) => a.rect[0] - b.rect[0])
    if (
      tail.length === 2 &&
      /^\p{Lu}[^.;]{4,100}\([^)]*\)$/u.test(tail[0].text) &&
      /^(?:0?\.\d+|1(?:\.0+)?)$/.test(tail[1].text) &&
      tail[1].rect[0] > originalCrop[0] + (originalCrop[2] - originalCrop[0]) * 0.8 &&
      Math.abs(tail[0].baseline - tail[1].baseline) < tail[0].height * 0.2 &&
      tail.every((i) => i.rect[3] > originalCrop[3])
    ) {
      tableCrop.rebase([originalCrop[0], originalCrop[1], originalCrop[2], ends[0][3]])
      tableCrop.table.structure.objects.push({
        label: 'table row',
        score: 1,
        rect: [
          0,
          tailTop[1] - originalCrop[1],
          originalCrop[2] - originalCrop[0],
          ends[0][3] - originalCrop[1]
        ]
      })
    }
  }
  // A final summary can straddle the detector's bottom edge after the last
  // ruled record. Recover only that native baseline, not a following note.
  const tailLabel = ctx.pageItems.find(
    (i) =>
      i.horizontal &&
      /^(?:Mean|Median)(?:\s*\((?:range|IQR|SD)\))?$/i.test(i.text.trim()) &&
      i.rect[0] >= originalCrop[0] &&
      i.rect[0] - originalCrop[0] < i.height * 2 &&
      i.rect[1] < originalCrop[3] &&
      i.rect[3] > originalCrop[3]
  )
  if (
    tailLabel &&
    modelColumns.length >= 3 &&
    captions.some(
      (c) => captionKind(c.lines[0]) === 'table' && c.rect[3] <= originalCrop[1] + 24
    ) &&
    horizontalRules.some(
      (r) =>
        Math.abs(r[0] - originalCrop[0]) < 16 &&
        Math.abs(r[2] - originalCrop[2]) < 16 &&
        r[1] <= tailLabel.rect[1] &&
        tailLabel.rect[1] - r[1] < tailLabel.height
    )
  ) {
    const line = ctx.pageItems.filter(
      (i) =>
        i.horizontal &&
        i.rect[2] > originalCrop[0] &&
        i.rect[0] < originalCrop[2] &&
        Math.abs(i.baseline - tailLabel.baseline) < tailLabel.height * 0.3
    )
    if (
      line.length >= 3 &&
      line.every(
        (i) =>
          i.rect[0] >= originalCrop[0] &&
          i.rect[2] <= originalCrop[2] &&
          Math.abs(i.height - tailLabel.height) < tailLabel.height * 0.2 &&
          (i === tailLabel ||
            (i.rect[0] > tailLabel.rect[2] + tailLabel.height &&
              /^[-+−]?\d+(?:\.\d+)?(?:\s*\([−–+\d., -]+\))?$/.test(i.text.trim())))
      )
    )
      tableCrop.rebase([
        originalCrop[0],
        originalCrop[1],
        originalCrop[2],
        // Native token bounds end at the baseline; retain glyph descenders too.
        Math.max(...line.map((i) => i.rect[3])) + tailLabel.height * 0.35
      ])
  }
}

function recoverContinuedCountBounds(ctx) {
  const { modelColumns, originalCrop, sourceRules, tableCrop, captions, horizontalRules } = ctx

  // A continued numeric table can start halfway through its wrapped first
  // stub. Matching outer side rules establish the opening band; only recover
  // text crossing the detector edge, never a whole preceding paragraph.
  if (modelColumns.length >= 3) {
    const sorted = [...modelColumns].sort((a, b) => a.rect[0] - b.rect[0])
    const stubEnd = originalCrop[0] + (sorted[0].rect[2] + sorted[1].rect[0]) / 2
    const leading = ctx.pageItems.filter(
      (i) =>
        i.horizontal &&
        i.rect[0] >= originalCrop[0] &&
        i.rect[2] <= stubEnd &&
        i.rect[1] < originalCrop[1] &&
        i.rect[3] > originalCrop[1] &&
        originalCrop[1] - i.rect[1] < i.height * 0.3 &&
        /\p{L}/u.test(i.text)
    )
    const sides = sourceRules.filter(
      (r) => r[0] === r[2] && Math.abs(r[1] - originalCrop[1]) < 2 && r[3] > originalCrop[1] + 15
    )
    if (
      leading.length &&
      sides.some(
        (r) =>
          Math.abs(r[0] - originalCrop[0]) < 24 &&
          sides.some(
            (s) =>
              Math.abs(s[0] - originalCrop[2]) < 24 &&
              Math.abs(s[1] - r[1]) < 1 &&
              Math.abs(s[3] - r[3]) < 1
          )
      ) &&
      ctx.pageItems.filter(
        (i) =>
          inside(originalCrop, i) &&
          i.rect[0] > stubEnd &&
          i.baseline < Math.min(...sides.map((r) => r[3])) &&
          /^\d+(?:\.\d+)?%?$/.test(i.text)
      ).length >= 4
    ) {
      tableCrop.rebase([
        originalCrop[0],
        Math.min(...leading.map((i) => i.rect[1])) - 1,
        originalCrop[2],
        originalCrop[3]
      ])
      const firstRow = tableCrop.table.structure.objects
        .filter((o) => o.label === 'table row')
        .sort((a, b) => a.rect[1] - b.rect[1])[0]
      if (firstRow) firstRow.rect[1] = 0
    }
  }
  // A continued table may have only its top/header rules on this page.
  // Preserve a small side overhang when those rules and an otherwise complete
  // numeric record independently own the clipped value.
  const continuedCountTable =
    ctx.pageItems.some(
      (i) =>
        inside(originalCrop, i) &&
        /^\(Table\s+\d+\s+continues on (?:the )?next page\)$/i.test(i.text.trim())
    ) ||
    captions.some(
      (c) =>
        captionKind(c.lines[0]) === 'table' &&
        c.rect[1] >= originalCrop[3] &&
        c.rect[1] - originalCrop[3] < 80
    )
  const sideRule = horizontalRules.find(
    (r) =>
      modelColumns.length >= 3 &&
      r[1] >= originalCrop[1] &&
      r[1] - originalCrop[1] < 45 &&
      Math.abs(r[0] - originalCrop[0]) < 16 &&
      r[2] > originalCrop[2] &&
      r[2] - originalCrop[2] <
        (continuedCountTable ? (originalCrop[2] - originalCrop[0]) * 0.1 : 16) &&
      (continuedCountTable ||
        captions.some(
          (c) => captionKind(c.lines[0]) === 'table' && c.rect[3] <= r[1] && r[1] - c.rect[3] < 30
        ))
  )
  if (sideRule) {
    const clippedValues = ctx.pageItems.filter(
      (i) =>
        i.horizontal &&
        i.rect[0] < originalCrop[2] &&
        i.rect[2] > originalCrop[2] &&
        i.rect[2] <= sideRule[2] + 1 &&
        i.rect[1] > sideRule[1] &&
        i.rect[3] <= originalCrop[3] &&
        /^[-+−<>≤≥]?\d[\d.,·–−+%()\s/-]*$/.test(i.text) &&
        ctx.pageItems.filter(
          (a) =>
            inside(originalCrop, a) &&
            a.rect[2] < i.rect[0] &&
            Math.abs(a.baseline - i.baseline) < i.height * 0.25 &&
            /\d/.test(a.text)
        ).length >= 2
    )
    if (clippedValues.length >= (continuedCountTable ? 3 : 1))
      tableCrop.rebase([originalCrop[0], originalCrop[1], sideRule[2] + 1, originalCrop[3]])
  }
  const border = horizontalRules.find((header) => {
    const width = header[2] - header[0]
    return (
      modelColumns.length >= 2 &&
      header[1] >= originalCrop[1] &&
      header[1] <= originalCrop[1] + (originalCrop[3] - originalCrop[1]) * 0.25 &&
      (originalCrop[2] - originalCrop[0]) / width >= 0.85 &&
      (originalCrop[2] - originalCrop[0]) / width <= 1.2 &&
      modelColumns.every(
        (c) =>
          c.rect[0] + originalCrop[0] >= header[0] - 4 &&
          c.rect[2] + originalCrop[0] <= header[2] + 4
      ) &&
      // Do not trim a genuine text run that straddles a proposed side edge.
      // Prose wholly outside the ruled strip is distinct from an overhanging label.
      !ctx.pageItems.some(
        (i) =>
          i.rect[1] >= header[1] &&
          i.rect[3] <= originalCrop[3] &&
          i.rect[2] > header[0] &&
          i.rect[0] < header[2] &&
          (i.rect[0] < header[0] - 2 || i.rect[2] > header[2] + 2)
      ) &&
      horizontalRules.some(
        (footer) =>
          Math.abs(footer[0] - header[0]) <= 2 &&
          Math.abs(footer[2] - header[2]) <= 2 &&
          ((footer[1] > originalCrop[3] &&
            footer[1] - originalCrop[3] <= 120 &&
            captions.some(
              (c) =>
                captionKind(c.lines[0]) === 'table' &&
                c.rect[1] >= footer[1] &&
                c.rect[1] - footer[1] <= 18 &&
                Math.abs(c.rect[0] - footer[0]) <= 6
            )) ||
            (footer[1] > header[1] + (originalCrop[3] - originalCrop[1]) * 0.7 &&
              footer[1] <= originalCrop[3] &&
              originalCrop[3] - footer[1] <= 16 &&
              ctx.pageItems.some(
                (i) =>
                  i.horizontal &&
                  i.rect[1] >= header[1] &&
                  i.rect[3] <= footer[1] &&
                  ((inside(originalCrop, i) &&
                    i.rect[0] >= header[0] &&
                    i.rect[2] <= header[2] &&
                    (i.rect[0] < originalCrop[0] || i.rect[2] > originalCrop[2])) ||
                    (intersect(i.rect, originalCrop) > 0 &&
                      intersect(i.rect, originalCrop) / area(i.rect) < 0.1 &&
                      (i.rect[0] >= header[2] + i.height || i.rect[2] <= header[0] - i.height)))
              ) &&
              captions.some(
                (c) =>
                  captionKind(c.lines[0]) === 'table' &&
                  ((c.rect[3] <= header[1] && header[1] - c.rect[3] <= 24) ||
                    (c.rect[1] >= header[1] && c.rect[3] - header[1] <= 24)) &&
                  Math.abs(c.rect[0] - header[0]) <= 6
              )))
      )
    )
  })
  if (
    border &&
    ctx.pageItems.some(
      (i) =>
        intersect(i.rect, originalCrop) > 0 &&
        intersect(i.rect, originalCrop) / area(i.rect) < 0.999 &&
        (i.rect[0] < originalCrop[0] || i.rect[1] < originalCrop[1] || i.rect[2] > originalCrop[2])
    )
  ) {
    const headings = ctx.pageItems.filter(
      (i) =>
        i.horizontal &&
        !captions.some((c) => intersect(i.rect, c.rect) / area(i.rect) > 0.8) &&
        i.rect[0] >= border[0] &&
        i.rect[2] <= border[2] &&
        i.rect[3] <= border[1] &&
        i.rect[1] >= originalCrop[1] - (i.rect[3] - i.rect[1])
    )
    const cropRect = [
      border[0] - 2,
      Math.min(originalCrop[1], ...headings.map((i) => i.rect[1] - 2)),
      border[2] + 2,
      originalCrop[3]
    ]
    tableCrop.rebase(cropRect)
  }
}

function recoverSegmentedHeaderCrop(ctx) {
  const {
    modelColumns,
    tableCrop,
    originalCrop,
    horizontalRules,
    captions,
    sourceRules,
    rulePaintBounds
  } = ctx

  // A continued two-column grid may start above the detector crop. Require
  // a label/value pair enclosed by three vertical borders and a shared bottom
  // rule; nearby prose alone cannot extend the table.
  if (modelColumns.length === 2 && tableCrop.table.cropRect === originalCrop) {
    const above = ctx.pageItems.filter(
      (i) =>
        i.horizontal &&
        i.rect[0] >= originalCrop[0] &&
        i.rect[2] <= originalCrop[2] &&
        i.rect[3] < originalCrop[1] &&
        originalCrop[1] - i.rect[1] <= i.height * 2
    )
    const split = originalCrop[0] + (modelColumns[0].rect[2] + modelColumns[1].rect[0]) / 2
    const label = above.filter((i) => i.rect[2] < split)
    const value = above.filter((i) => i.rect[0] > split)
    const bottomRule = horizontalRules.find(
      (r) =>
        r[1] > originalCrop[1] &&
        r[1] - originalCrop[1] < 20 &&
        Math.abs(r[0] - originalCrop[0]) < 2 &&
        Math.abs(r[2] - originalCrop[2]) < 2
    )
    if (
      label.length &&
      value.length &&
      bottomRule &&
      /^\p{L}/u.test(label[0].text) &&
      /^\d+(?:\.\d+)?\s*\([\d.]+%\)$/.test(value.map((i) => i.text).join('')) &&
      Math.max(...above.map((i) => i.baseline)) - Math.min(...above.map((i) => i.baseline)) <
        Math.min(...above.map((i) => i.height)) * 0.4 &&
      [originalCrop[0], null, originalCrop[2]].every((x) =>
        ctx.rules.some(
          (r) =>
            r[0] === r[2] &&
            (x === null
              ? r[0] > Math.max(...label.map((i) => i.rect[2])) &&
                r[0] < Math.min(...value.map((i) => i.rect[0]))
              : Math.abs(r[0] - x) < 2) &&
            r[1] <= Math.min(...above.map((i) => i.rect[1])) &&
            r[3] >= bottomRule[1]
        )
      )
    ) {
      const cropRect = [...originalCrop]
      cropRect[1] = Math.min(...above.map((i) => i.rect[1])) - 1
      tableCrop.rebase(cropRect)
    }
  }
  const segmentedLeafHeader = recoverSegmentedLeafHeaderBand(
    tableCrop.table,
    ctx.pageItems,
    captions,
    sourceRules
  )
  if (segmentedLeafHeader) {
    tableCrop.rebase(segmentedLeafHeader.cropRect)
    tableCrop.table.structure.objects = tableCrop.table.structure.objects.filter(
      (o) =>
        !['table column', 'table column header'].includes(o.label) &&
        !(
          o.label === 'table row' &&
          (o.rect[1] + o.rect[3]) / 2 + tableCrop.table.cropRect[1] <
            segmentedLeafHeader.headerRect[3]
        )
    )
    const headerRect = segmentedLeafHeader.headerRect.map(
      (v, n) => v - tableCrop.table.cropRect[n % 2]
    )
    tableCrop.table.structure.objects.push(
      { label: 'table row', score: 1, rect: headerRect },
      { label: 'table column header', score: 1, rect: headerRect },
      ...segmentedLeafHeader.columnRects.map((rect) => ({
        label: 'table column',
        score: 1,
        rect: rect.map((v, n) => v - tableCrop.table.cropRect[n % 2])
      }))
    )
  }
  ctx.demographicRecords = tableCrop.acceptOptionalCrop(
    recoverDemographicRecords(tableCrop.table, ctx.pageItems, captions, ctx.rules)
  )
  ctx.coefficientGrid = tableCrop.acceptRecords(
    recoverSectionedCoefficientsGrid(tableCrop.table, ctx.pageItems, ctx.rules)
  )
  const ruledColumnGrid = recoverRuledColumnGrid(
    tableCrop.table,
    ctx.pageItems,
    captions,
    sourceRules
  )
  ctx.ruledColumnGrid = ruledColumnGrid
  if (ruledColumnGrid?.ownedTokens instanceof Set && rulePaintBounds instanceof Map) {
    const crop = ruledColumnGrid.cropRect
    const edges = sourceRules.filter(
      (r) =>
        r[1] === r[3] &&
        (r[1] === crop[1] || r[1] === crop[3]) &&
        [...ruledColumnGrid.ownedTokens].every((i) => i.rect[0] >= r[0] && i.rect[2] <= r[2])
    )
    const paint = edges.map((r) => rulePaintBounds.get(r.join(',')))
    if (
      edges.some((r) => r[1] === crop[1]) &&
      edges.some((r) => r[1] === crop[3]) &&
      paint.every((r) => r?.length === 4 && r.every(Number.isFinite))
    ) {
      const expanded = [
        crop[0],
        Math.min(crop[1], ...paint.map((r) => r[1])),
        crop[2],
        Math.max(crop[3], ...paint.map((r) => r[3]))
      ]
      if (
        !ctx.pageItems.some(
          (i) =>
            !ruledColumnGrid.ownedTokens.has(i) &&
            intersect(i.rect, expanded) > 0 &&
            intersect(i.rect, crop) === 0
        )
      )
        ruledColumnGrid.cropRect = expanded
    }
  }
  tableCrop.acceptRecords(ruledColumnGrid)
  ctx.ruledHeaderGrid = tableCrop.acceptOptionalCrop(
    recoverRuledHeaderGrid(tableCrop.table, ctx.pageItems, captions, sourceRules)
  )
  const clippedHeader = recoverClippedColumnHeader(
    tableCrop.table,
    ctx.pageItems,
    ctx.rules,
    captions
  )
  ctx.clippedHeader = clippedHeader
  if (clippedHeader) {
    tableCrop.rebase(clippedHeader.cropRect)
    const rect = clippedHeader.rect.map((v, i) => v - tableCrop.table.cropRect[i % 2])
    tableCrop.table.structure.objects.push(
      { label: 'table row', rect, score: 1 },
      { label: 'table column header', rect, score: 1 },
      ...(clippedHeader.spans ?? []).map((span) => ({
        label: 'table spanning cell',
        rect: span.map((v, i) => v - tableCrop.table.cropRect[i % 2]),
        score: 1
      }))
    )
  }
}

export const CROP_PASSES = [
  // Adopt source-backed detector objects and rebase to supported closed records.
  recoverDetectorHeaderCrop,
  // Keep candidate evidence before adopting a neighboring panel boundary.
  adoptNativeRecordCandidates,
  // Rebase and clip terminal rows and columns.
  recoverTerminalCrop,
  // Preserve the original source rules before filtering caption and footer rules.
  reconcileSourceRules,
  // Rebase to independently supported frame edges.
  recoverRuledFrame,
  // Extend the crop across supported count bands.
  recoverContinuedCountBounds,
  // Rebase to header ink before replacing or adding detector objects.
  recoverSegmentedHeaderCrop
]
