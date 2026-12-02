/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { captionKind } from '../shared/caption-kind.mjs'
import { rebaseTableCrop } from './geometry.mjs'
import {
  proveNativeIndependentPanelSources,
  nativeRecoveredCellOrigins,
  proveNativeIndependentCaptionedTableOwners,
  recoverNativeFourFieldOrdinaryOwners
} from './native-leaf-record-repair.mjs'
import {
  classifyTableRuleEdge,
  joinHorizontalTableRules,
  clusterTableRulePositions
} from '../shared/table-rules.mjs'
import {
  nativeCompleteRecordLane,
  nativeLiteralBaselineGroups,
  nativeSourceFieldGroups
} from './refine/operations/record-evidence.mjs'
import { nativeRecordText } from './refine/operations/shared.mjs'
import { recoverCaptionedRuledTables as recoverExistingCaptionedRuledTables } from './regions.mjs'
import {
  intersectionArea as intersect,
  rectArea as area,
  intersectionArea,
  containsRect,
  unionRects
} from '../shared/geometry.mjs'
import { recoverNativeTinyConfigurationRecords } from './refine/operations/ruled-records.mjs'
import { recoverNativeMeasuredHeaderRecords } from './refine/operations/grouped-headers.mjs'
import { recoverNativeSignedScalarRecords } from './grids/native-scalar-record-grid.mjs'
import { proveNativeFinalWholeCellSources } from './refine/operations/source-review.mjs'
import {
  completeNativeTableVisualCrop,
  proveNativeTableReadingOrder
} from './grids/native-text-record-grid.mjs'
import { Util, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { collectTableRules, collectClosedFigureFrames } from '../paint/graphics.mjs'
import { nativeWholeSourceGlyphObservations } from '../shared/symbol-text.mjs'
import { nativeFigurePathPaint } from '../figure/native/complete-form.mjs'
import { createTableRefineContext } from './refine/context.mjs'
import { CROP_PASSES } from './refine/crop-passes.mjs'
import { selectNativeRecordGrid, alignDetectorWithRecordGrid } from './refine/record-selection.mjs'
import { initializeRepairs } from './refine/repairs-ledger.mjs'
import {
  recoverDetectorBands,
  separateLetteredNotes,
  recoverSourceColumnLanes,
  reconcileColumnCuts,
  resolveColumnOwnership
} from './refine/columns.mjs'
import { selectTableItems } from './refine/items.mjs'
import {
  recoverWrappedHeaderRows,
  recoverStackedHeaderBands,
  recoverBracketedHeaders,
  reconcileMixedHeaderGroups,
  restoreCaptionedHeaderBands,
  recoverCountedHeaderGroups,
  recoverCohortHeaderBands,
  resolveRuledCohortHeaders,
  finalizeSourceHeaderBands
} from './refine/headers.mjs'
import { recoverUnruledRows } from './refine/source-rows.mjs'
import {
  recoverRowExtents,
  reconcileFinalNarrativeRow,
  recoverSourceSequenceRows,
  reconcileNumericSections,
  recoverCaptionedRecordBands,
  recoverRuledComparisonTiers,
  recoverIndependentArmRows,
  recoverGroupedBodyRows,
  recoverNativeParentRowSpans,
  reconcileDetachedParentRows,
  reconcileSourceRecordBoundaries,
  recoverCompactRecordRows,
  remapSourceRowSpansAndTitles
} from './refine/rows.mjs'
import {
  proposeSourceHeaderCells,
  proposeDetectorSpans,
  proposeRecordSpans,
  resolveNativeCellMerges
} from './refine/cells.mjs'
import {
  collectHeaderRuns,
  recoverHeaderParents,
  proposeAlignedHeaderSpans,
  reconcileMixedHeaderSpans,
  reconcileStatisticColumns,
  resolveSourceHeaderSpans,
  reconcileUnruledHeaderSlots
} from './refine/header-spans.mjs'
import {
  assignSourceText,
  recoverUnassignedSourceItems,
  reconcileRepeatedRowsAndSpans,
  reconcileCellBounds
} from './refine/cell-ownership.mjs'
import {
  trimUnownedMargins,
  reconcilePeripheralCellText,
  recoverClippedTableBands,
  resolveBoundaryOwnership
} from './refine/output-bounds.mjs'
import {
  selectNativeRecordPlan,
  applyNativeRecordPlan,
  resolveNativeClosingBounds,
  recoverIsolatedPrintedHeader,
  resolveClosingGlyphOwners
} from './refine/record-output.mjs'
import {
  buildOutputGrid,
  recoverTerminalOwners,
  recoverFencedStubOwners,
  recoverOrdinaryRecordOwners,
  recoverPeerAndMergedRecords,
  finalizeOwnedRecords
} from './refine/output-grid.mjs'
import { refineResultHeaders, reviewResultAmbiguity } from './refine/review.mjs'

export {
  reconcileResolvedSpanDiagnostics,
  recoverCenteredGroupedHeaderSpans,
  recoverUnassignedMetricGroupHeader,
  recoverUnassignedWideMetricGroupHeader,
  normalizeNativeRightmostHeader,
  recoverNativeSixColumnMicrobenchmarkRows,
  recoverNativeInlineGroupLabels,
  recoverNativeUnassignedNumericCell
} from './refine/operations/cells.mjs'
export {
  recoverSeparatedTerminalRecordsCrop,
  recoverRuledTerminalColumn,
  recoverWideTableBottomCrop,
  recoverCompleteTerminalSourceRowCrop,
  recoverRuledBottomBoundaryCrop
} from './refine/operations/crop.mjs'
export {
  recoverNativeRightmostNumericColumn,
  recoverGroupedStubSourceRow
} from './refine/operations/grid.mjs'
export {
  recoverNativeFencedComparisonPair,
  recoverNativeParallelNumericRows,
  reconcileNativeIonScripts
} from './refine/operations/record-repairs.mjs'
export { nativeRecordReadingOrder } from './refine/operations/shared.mjs'
export { recoverNativeRuledMetricRecords } from './refine/operations/ruled-records.mjs'
export {
  recoverNativeAssignedFrameCrop,
  recoverNativeClosingRuleCrop,
  recoverNativeRightFrameCrop
} from './refine/operations/output-crop.mjs'

export {
  recoverClippedSideBySideCrop,
  recoverClippedLeftLabelCrop,
  recoverClippedRightLabelCrop,
  recoverClippedSimpleBodyCrop
} from './crop/clipped-table-crop.mjs'

// Offline table reconstruction. Coordinates are source-page pixels; predictions are crop-relative.
// References: microsoft/table-transformer src/inference.py (cell construction) and postprocess.py.
// This is a bounded implementation, not a port or a production copy-eligibility gate.

export { hasTableEvidence } from './evidence.mjs'

export { recoverRuledTable, splitCaptionedTableRegions } from './regions.mjs'

export function constrainCaptionLaneCrop(table, detectorCrop, captions = []) {
  if (!table?.cropRect || !Array.isArray(detectorCrop) || !Array.isArray(captions)) return table
  const candidates = captions
    .filter((caption) => captionKind(caption.lines?.[0] ?? '') === 'table' && caption.rect)
    .map((caption) => {
      const overlap = Math.max(
        0,
        Math.min(caption.rect[2], detectorCrop[2]) - Math.max(caption.rect[0], detectorCrop[0])
      )
      const width = Math.min(caption.rect[2] - caption.rect[0], detectorCrop[2] - detectorCrop[0])
      const verticalGap =
        detectorCrop[3] < caption.rect[1]
          ? caption.rect[1] - detectorCrop[3]
          : caption.rect[3] < detectorCrop[1]
            ? detectorCrop[1] - caption.rect[3]
            : 0
      return { caption, score: width > 0 ? overlap / width : 0, verticalGap }
    })
    .filter(({ score, verticalGap }) => score >= 0.5 && verticalGap <= 60)
    .sort((a, b) => b.score - a.score || a.verticalGap - b.verticalGap)
  const selected = candidates[0]?.caption
  if (!selected) return table
  const next = [...table.cropRect]
  if (detectorCrop[0] >= selected.rect[0] - 8 && next[0] < selected.rect[0] - 8)
    next[0] = selected.rect[0] - 4
  if (detectorCrop[2] <= selected.rect[2] + 8 && next[2] > selected.rect[2] + 8)
    next[2] = selected.rect[2] + 4
  return next.some((value, index) => value !== table.cropRect[index])
    ? rebaseTableCrop(table, next)
    : table
}

// Keep separately ruled and subtitled native panels in the existing parts
// contract. Each panel has independent font gutters and complete record
// anchors; only a painted internal fence establishes a shared stub span.
export function recoverNativeIndependentPanelParts(
  table,
  items,
  captions,
  rules,
  observations = []
) {
  const plan = proveNativeIndependentPanelSources(table, items, captions, rules, observations)
  if (!plan) return
  const parts = plan.panels.map((panel) => {
    const fields = [panel.header, ...panel.records],
      parents = new Map(panel.scriptParents.map(({ child, parent }) => [child, parent])),
      normalBands = panel.records.map((row) =>
        row
          .slice(1)
          .flat()
          .filter((i) => !parents.has(i))
      ),
      bounds = (source) => [
        Math.min(...source.map((i) => i.rect[1])),
        Math.max(...source.map((i) => i.rect[3]))
      ],
      edges = [panel.opening[1], panel.divider[1]]
    for (let n = 1; n < normalBands.length; n++)
      edges.push((bounds(normalBands[n - 1])[1] + bounds(normalBands[n])[0]) / 2)
    edges.push(panel.closing[1])
    const cells = [],
      grid = fields.map((row) => row.map(() => ''))
    for (const [row, leaves] of fields.entries()) {
      for (const [column, source] of leaves.entries()) {
        const covered =
          column === 0 && panel.stubSpans.some((s) => row > s.row && row < s.row + s.rowSpan)
        if (covered) continue
        const span = column === 0 && panel.stubSpans.find((s) => s.row === row),
          rowSpan = span?.rowSpan ?? 1,
          ordered = [...source].sort((a, b) => a.rect[0] - b.rect[0]),
          textRuns = []
        for (const [n, item] of ordered.entries()) {
          const previous = ordered[n - 1],
            parent = parents.get(item),
            position = parent
              ? item.baseline < parent.baseline
                ? 'superscript'
                : 'subscript'
              : 'normal'
          if (
            previous &&
            parent !== previous &&
            item.rect[0] - previous.rect[2] > Math.min(item.height, previous.height) * 0.12
          ) {
            const prior = textRuns.at(-1)
            if (prior?.position === 'normal') prior.text += ' '
            else textRuns.push({ text: ' ', position: 'normal' })
          }
          const prior = textRuns.at(-1)
          if (prior?.position === position) prior.text += item.text
          else textRuns.push({ text: item.text, position })
        }
        const text = textRuns.map((r) => r.text).join(''),
          [top, bottom] = source.length ? bounds(source) : [edges[row], edges[row + rowSpan]]
        cells.push({
          row,
          column,
          rowSpan,
          colSpan: 1,
          rect: [
            panel.cuts[column],
            Math.min(edges[row], top),
            panel.cuts[column + 1],
            Math.max(edges[row + rowSpan], bottom)
          ],
          text,
          sourceRects: ordered.map((i) => i.rect),
          sourceTokens: ordered,
          ...(textRuns.length ? { textRuns } : {})
        })
        grid[row][column] = text
      }
    }
    const conservedCells = nativeRecoveredCellOrigins(table.cells, cells, items)
    if (!conservedCells) return
    return {
      title: panel.subtitle.text,
      grid,
      cells: conservedCells,
      unassigned: [],
      issues: [],
      notes: []
    }
  })
  if (parts.some((part) => !part)) return
  return { parts, cropRect: plan.cropRect }
}

// This seed has independently printed closed faces and two literal fields in
// every face. It supplements a missed detector table without inventing rows,
// headers, formula meanings or a relationship to another boxed region.
export function seedNativeClosedRecordTable(frame, items, rules, pageNumber) {
  const paired = seedNativeCaptionlessDeviationTable(frame, items, rules, pageNumber)
  if (paired) return paired
  if (frame?.kind !== 'native-boxed-table-visual' || !frame.caption || frame.columns?.length !== 2)
    return
  const crop = frame.cropRect,
    source = frame.sourceTokens,
    heights = source
      .map((i) => i.height)
      .filter((h) => h > 0)
      .sort((a, b) => a - b),
    h = heights[heights.length >> 1],
    cuts = [frame.columns[0][0], frame.columns[0][2], frame.columns[1][2]]
  if (!h || Math.abs(cuts[0] - crop[0]) > 0.6 || Math.abs(cuts[2] - crop[2]) > 0.6) return
  if (
    cuts.some((x) => classifyTableRuleEdge(rules, 0, x, crop[1], crop[3]) !== 1) ||
    items.some(
      (i) =>
        i.text.trim() &&
        i.baseline > crop[1] &&
        i.rect[3] <= crop[3] + 0.05 &&
        i.rect[0] >= crop[0] - 0.05 &&
        i.rect[2] <= crop[2] + 0.05 &&
        !source.includes(i)
    )
  )
    return
  const full = joinHorizontalTableRules(rules)
    .filter(
      (r) =>
        r[1] >= crop[1] - 0.05 &&
        r[1] <= crop[3] + 0.05 &&
        Math.abs(r[0] - crop[0]) < 0.05 &&
        Math.abs(r[2] - crop[2]) < 0.05
    )
    .sort((a, b) => a[1] - b[1])
  if (
    (full.length !== 2 && full.length < 5) ||
    full.length > 25 ||
    Math.abs(full[0][1] - crop[1]) > 0.05 ||
    Math.abs(full.at(-1)[1] - crop[3]) > 0.05
  )
    return
  const lane = (i) => nativeCompleteRecordLane(i, cuts, h)
  let faces = full
    .slice(1)
    .map((r, n) => source.filter((i) => i.baseline > full[n][1] && i.rect[3] < r[1] + 0.05))
  if (full.length === 2) {
    const starts = nativeLiteralBaselineGroups(
      source.filter((i) => i.height > h * 0.8),
      h
    ).filter(
      (g) =>
        g.some((i) => lane(i) === 0 && /\p{L}/u.test(i.text)) &&
        g.some((i) => lane(i) === 1 && /^\d/u.test(i.text))
    )
    if (starts.length < 5) return
    faces = starts.map(() => [])
    for (const i of source) {
      const n = starts.findLastIndex((g) => i.baseline >= g[0].baseline - h * 0.25)
      if (n < 0) return
      faces[n].push(i)
    }
  }
  if (
    source.some((i) => !i.horizontal || lane(i) < 0) ||
    new Set(faces.flat()).size !== source.length ||
    faces.flat().length !== source.length ||
    faces.some(
      (g) =>
        !g.some((i) => lane(i) === 0 && /\p{L}/u.test(i.text)) ||
        !/^\d[\d.,\sx×()%\p{L}-]*$/u.test(nativeRecordText(g.filter((i) => lane(i) === 1)))
    )
  )
    return
  const recoveredCrop = [
    crop[0],
    Math.min(crop[1], ...source.map((i) => i.rect[1])) - 0.01,
    crop[2],
    crop[3]
  ]
  const objects = [
    ...cuts.slice(1).map((x, c) => ({
      label: 'table column',
      rect: [cuts[c] - crop[0], 0, x - crop[0], crop[3] - recoveredCrop[1]]
    })),
    ...faces.map((g) => ({
      label: 'table row',
      rect: [
        0,
        Math.min(...g.map((i) => i.rect[1])) - recoveredCrop[1],
        crop[2] - crop[0],
        Math.max(...g.map((i) => i.rect[3])) - recoveredCrop[1]
      ]
    }))
  ]
  return {
    id: `p${pageNumber}-native-closed-record-table`,
    pageNumber,
    cropRect: recoveredCrop,
    structure: { objects }
  }
}

function seedNativeCaptionlessDeviationTable(frame, items, rules, pageNumber) {
  if (
    frame?.kind !== 'native-closed-table-visual' ||
    frame.caption ||
    !(frame.headerTokens?.length >= 2)
  )
    return
  const crop = frame.cropRect,
    source = frame.sourceTokens,
    h = Math.max(...source.map((i) => i.height)),
    full = joinHorizontalTableRules(rules)
      .filter(
        (r) =>
          r[1] >= crop[1] - 0.05 &&
          r[1] <= crop[3] + 0.05 &&
          Math.abs(r[0] - crop[0]) < 0.05 &&
          Math.abs(r[2] - crop[2]) < 0.05
      )
      .sort((a, b) => a[1] - b[1])
  if (
    !h ||
    full.length !== 3 ||
    Math.abs(full[0][1] - crop[1]) > 0.05 ||
    Math.abs(full[2][1] - crop[3]) > 0.05
  )
    return
  const header = source.filter((i) => i.rect[3] < full[1][1]),
    body = source.filter((i) => i.baseline > full[1][1]),
    headerFields = nativeSourceFieldGroups(header, h * 0.5)
  if (
    headerFields.length !== 2 ||
    header.some((i) => Math.abs(i.baseline - header[0].baseline) > h * 0.2) ||
    headerFields.some((g) => !/\p{L}/u.test(nativeRecordText(g)))
  )
    return
  const primary = nativeLiteralBaselineGroups(
    body.filter((i) => i.height > h * 0.8),
    h
  )
  if (primary.length < 4 || primary.length > 12) return
  const records = primary.map(() => [])
  for (const i of body) {
    const distances = primary.map((g) => Math.abs(g[0].baseline - i.baseline)),
      n = distances.indexOf(Math.min(...distances))
    if (distances[n] > h * 0.65) return
    records[n].push(i)
  }
  const fields = records.map((g) => nativeSourceFieldGroups(g, h * 0.5))
  if (
    fields.some(
      (g) =>
        g.length !== 2 ||
        !/\p{L}/u.test(nativeRecordText(g[0])) ||
        !/^\d+(?:\.\d+)?\s*±\s*\d+(?:\.\d+)?$/u.test(nativeRecordText(g[1]))
    )
  )
    return
  const domains = headerFields.map((g, c) => [
    Math.min(...g.map((i) => i.rect[0]), ...fields.flatMap((row) => row[c].map((i) => i.rect[0]))),
    Math.max(...g.map((i) => i.rect[2]), ...fields.flatMap((row) => row[c].map((i) => i.rect[2])))
  ])
  if (domains[1][0] - domains[0][1] < h * 0.4) return
  const cuts = [crop[0] - 0.001, (domains[0][1] + domains[1][0]) / 2, crop[2] + 0.001]
  if (
    source.some((i) => !i.horizontal || nativeCompleteRecordLane(i, cuts, h) < 0) ||
    new Set([header, ...records].flat()).size !== source.length ||
    items.some(
      (i) =>
        i.text.trim() &&
        i.baseline > crop[1] &&
        i.rect[3] < crop[3] &&
        i.rect[0] >= crop[0] - 0.05 &&
        i.rect[2] <= crop[2] + 0.05 &&
        !source.includes(i)
    )
  )
    return
  const recoveredCrop = [cuts[0], crop[1], cuts[2], crop[3]],
    groups = [header, ...records],
    objects = [
      ...cuts.slice(1).map((x, c) => ({
        label: 'table column',
        rect: [cuts[c] - recoveredCrop[0], 0, x - recoveredCrop[0], crop[3] - crop[1]]
      })),
      ...groups.map((g) => ({
        label: 'table row',
        rect: [
          0,
          Math.min(...g.map((i) => i.rect[1])) - crop[1],
          cuts[2] - cuts[0],
          Math.max(...g.map((i) => i.rect[3])) - crop[1]
        ]
      }))
    ]
  return {
    id: `p${pageNumber}-native-closed-deviation-table`,
    pageNumber,
    cropRect: recoveredCrop,
    structure: { objects }
  }
}

export function recoverCaptionedRuledTables(
  items,
  rules,
  captions,
  pageNumber,
  existing = [],
  runs = [],
  rulePaintBounds,
  renderEvidence
) {
  const recovered = recoverExistingCaptionedRuledTables(
    items,
    rules,
    captions,
    pageNumber,
    existing,
    rulePaintBounds,
    runs
  )
  for (const caption of captions.filter((c) => captionKind(c.lines?.[0]) === 'table')) {
    const segmented = recoverNativeCaptionedSegmentedMixed(
      items,
      rules,
      captions,
      pageNumber,
      [...existing, ...recovered],
      rulePaintBounds,
      renderEvidence,
      caption
    )
    if (segmented) recovered.push(segmented)
  }
  const full = joinHorizontalTableRules(rules)
  for (const caption of captions.filter((c) => captionKind(c.lines?.[0]) === 'table')) {
    const em = caption.rect[3] - caption.rect[1]
    const opening = full
      .filter(
        (r) =>
          r[1] > caption.rect[3] &&
          r[1] - caption.rect[3] < em * 3 &&
          Math.abs(r[0] - caption.rect[0]) < em &&
          Math.abs(r[2] - caption.rect[2]) < em
      )
      .sort((a, b) => a[1] - b[1])[0]
    if (!opening) continue
    const frame = full
      .filter(
        (r) =>
          r[1] >= opening[1] &&
          r[1] - opening[1] < em * 6 &&
          Math.abs(r[0] - opening[0]) < 0.02 &&
          Math.abs(r[2] - opening[2]) < 0.02
      )
      .slice(0, 3)
    if (frame.length !== 3) continue
    const crop = [opening[0], opening[1], opening[2], frame[2][1]]
    if (
      [...existing, ...recovered].some(
        (t) => t.cropRect && intersect(t.cropRect, crop) > area(crop) * 0.6
      )
    )
      continue
    const proof =
      recoverNativeTinyConfigurationRecords({ cropRect: crop }, items, rules) ??
      recoverNativeMeasuredHeaderRecords({ cropRect: crop }, items, captions, rules, runs) ??
      ([...existing, ...recovered].every((t) => !t.cropRect || intersect(t.cropRect, crop) === 0)
        ? recoverNativeSignedScalarRecords(
            { cropRect: crop },
            items,
            captions,
            rules,
            rulePaintBounds,
            renderEvidence
          )
        : undefined)
    if (!proof) continue
    const rows = proof.groups.map((g) => [
      crop[0],
      Math.min(...g.map((i) => i.rect[1])),
      crop[2],
      Math.max(...g.map((i) => i.rect[3]))
    ])
    recovered.push({
      id: `p${pageNumber}-native-compact-table-${recovered.length}`,
      recoveredGrid: true,
      cropRect: crop,
      structure: {
        objects: [
          ...rows.map((rect) => ({
            label: 'table row',
            rect: [0, rect[1] - crop[1], crop[2] - crop[0], rect[3] - crop[1]]
          })),
          ...proof.cuts.slice(1).map((x, c) => ({
            label: 'table column',
            rect: [proof.cuts[c] - crop[0], 0, x - crop[0], crop[3] - crop[1]]
          })),
          { label: 'table column header', rect: [0, 0, crop[2] - crop[0], frame[1][1] - crop[1]] }
        ]
      }
    })
  }
  for (const caption of captions) {
    const grouped = recoverNativeCaptionedGroupedMetrics(
      items,
      rules,
      captions,
      caption,
      pageNumber
    )
    if (
      grouped &&
      [...existing, ...recovered].every(
        (table) => !table.cropRect || intersect(table.cropRect, grouped.cropRect) === 0
      )
    ) {
      const count = Math.max(
        0,
        ...[...existing, ...recovered].map((t) =>
          Number(/^page-\d+-table-(\d+)$/u.exec(t.id)?.[1] ?? 0)
        )
      )
      recovered.push({ ...grouped, id: `page-${pageNumber}-table-${count + 1}` })
    }
  }
  return recovered
}

// Return ordinary Table products for two complete independent captions.
// The caller maps these native captions to its existing canonical objects.
export function recoverNativeIndependentCaptionedTables(
  table,
  items,
  captions,
  rules,
  observedRuns = [],
  rulePaintBounds,
  sourceGraphics
) {
  const proof = proveNativeIndependentCaptionedTableOwners(
    table,
    items,
    captions,
    rules,
    observedRuns,
    rulePaintBounds,
    sourceGraphics
  )
  if (!proof) return
  return proof.panels.map((panel, n) => {
    const result = {
      ...table,
      id: `${table.id}-caption-${n + 1}`,
      caption: panel.caption,
      cropRect: panel.cropRect,
      rows: panel.rows,
      grid: panel.grid,
      cells: panel.cells,
      selectedTextItems: panel.source.length
    }
    if (result.captionIssue === 'ambiguous-table-caption') delete result.captionIssue
    return result
  })
}

// Use the same native record serializer as all existing record consumers.
export function recoverNativeFourFieldOrdinaryRecordOwners(
  table,
  items,
  captions,
  rules,
  runs,
  paint,
  graphics,
  operatorContext
) {
  return recoverNativeFourFieldOrdinaryOwners(
    table,
    items,
    captions,
    rules,
    runs,
    paint,
    graphics,
    operatorContext,
    nativeRecordText
  )
}

// This late hook changes only the rendering crop after logical grouping.
export function refineNativeTableVisualCrop(table, items, rules, context) {
  if (
    !table ||
    table.parts !== undefined ||
    table.cropRects !== undefined ||
    !Array.isArray(table.cells) ||
    table.cells.some((c) => !c || typeof c !== 'object') ||
    !Array.isArray(items) ||
    items.some((i) => !i || typeof i !== 'object' || !Array.isArray(i.rect)) ||
    !Array.isArray(rules) ||
    !Array.isArray(context?.sourceContent?.items)
  )
    return
  const proof = proveNativeFinalWholeCellSources(table, items)
  return completeNativeTableVisualCrop(table, proof, items, rules, context)
}

// Reorder only independently proven, adjacent native header peers.
export function orderNativeTableHeaderPeers(tables, items, rules, context) {
  if (!Array.isArray(tables)) return tables
  if (tables.length < 2) return [...tables]
  if (
    tables.some(
      (t) =>
        !t ||
        !Array.isArray(t.cropRect) ||
        t.cropRect.length !== 4 ||
        !t.cropRect.every(Number.isFinite) ||
        t.cropRect[2] <= t.cropRect[0] ||
        t.cropRect[3] <= t.cropRect[1]
    )
  )
    return [...tables]
  if (
    !Array.isArray(items) ||
    items.some((i) => !i || typeof i !== 'object' || !Array.isArray(i.rect))
  )
    return [...tables]
  const result = [...tables],
    proofs = tables.map((t) => {
      if (!Array.isArray(t.cells) || t.cells.some((c) => !c || typeof c !== 'object')) return
      return proveNativeTableReadingOrder(
        t,
        proveNativeFinalWholeCellSources(t, items),
        items,
        rules,
        context
      )
    })
  const groups = new Map()
  for (let i = 0; i < proofs.length; i++) {
    const p = proofs[i]
    if (!p) continue
    const key = p.page + ':' + p.signature
    const group = groups.get(key) ?? []
    group.push({ p, i })
    groups.set(key, group)
  }
  for (const group of groups.values()) {
    if (group.length !== 2) continue
    const [a, b] = group
    if (b.i !== a.i + 1) continue
    const [left, right] = [a.p, b.p].sort((x, y) => x.paint[0] - y.paint[0])
    if (
      left.paint[2] >= right.paint[0] ||
      left.maxIndex >= right.minIndex ||
      left.full[0][1] !== right.full[0][1] ||
      left.full[2][1] !== right.full[2][1]
    )
      continue
    const top = Math.min(left.paint[1], right.paint[1]),
      bottom = Math.max(left.paint[3], right.paint[3])
    if (
      tables.some(
        (t, n) =>
          n !== a.i &&
          n !== b.i &&
          (!Array.isArray(t.cropRect) || (t.cropRect[1] < bottom && t.cropRect[3] > top))
      )
    )
      continue
    result[a.i] = left.table
    result[b.i] = right.table
  }
  return result
}

// A narrow caption does not own the rail width. This separate family requires
// every native segmented face and whole literal source; ordinary numeric-only
// and whole-page packet families keep their existing eligibility unchanged.
function recoverNativeCaptionedSegmentedMixed(
  items,
  rules,
  captions,
  pageNumber,
  existing,
  rulePaintBounds,
  renderEvidence,
  caption
) {
  const context = renderEvidence?.context,
    page = renderEvidence?.page,
    tokens = renderEvidence?.tokens,
    o = context?.operators,
    viewport = context?.viewport,
    finite = (a, n) =>
      (Array.isArray(a) || ArrayBuffer.isView(a)) &&
      a.length === n &&
      Array.from(a).every(Number.isFinite),
    valid = (r) => finite(r, 4) && r[2] > r[0] && r[3] > r[1],
    same = (a, b) => a?.length === b?.length && a.every((n, i) => n === b[i]),
    projected = (b, matrix) => {
      const q = [
        [b[0], b[1]],
        [b[2], b[1]],
        [b[2], b[3]],
        [b[0], b[3]]
      ]
      for (const p of q) Util.applyTransform(p, matrix)
      return [
        Math.min(...q.map((p) => p[0])),
        Math.min(...q.map((p) => p[1])),
        Math.max(...q.map((p) => p[0])),
        Math.max(...q.map((p) => p[1]))
      ]
    }
  if (
    !page ||
    page.pageNumber !== pageNumber ||
    context?.pageNumber !== pageNumber ||
    page.invalidGraphicsBounds !== 0 ||
    !Array.isArray(tokens) ||
    !Array.isArray(items) ||
    !Array.isArray(rules) ||
    !valid(caption.rect) ||
    !finite(viewport?.transform, 6) ||
    viewport.scale !== 1 ||
    viewport.rotation !== 0 ||
    viewport.width !== page.width ||
    viewport.height !== page.height ||
    !(rulePaintBounds instanceof Map) ||
    !Array.isArray(context?.glyphBounds) ||
    !Array.isArray(context?.content?.items)
  )
    return
  const scale = 1.5,
    work = {
      ...viewport,
      width: page.width * scale,
      height: page.height * scale,
      scale,
      transform: viewport.transform.map((n) => n * scale)
    },
    nativePaint = new Map(),
    nativeRules = collectTableRules(o, work, nativePaint)
  if (
    rules.some((r) => !finite(r, 4)) ||
    rules.length !== nativeRules.length ||
    rules.some((r, i) => !same(r, nativeRules[i]))
  )
    return
  const em = caption.rect[3] - caption.rect[1],
    following = captions
      .filter((c) => c !== caption && c.rect[1] > caption.rect[3])
      .sort((a, b) => a.rect[1] - b.rect[1])[0],
    band = rules.filter((r) => r[1] > caption.rect[3] && r[3] < (following?.rect[1] ?? Infinity)),
    horizontal = band.filter((r) => r[1] === r[3]),
    vertical = band.filter((r) => r[0] === r[2])
  if (horizontal.length !== 6 || vertical.length !== 30 || band.length !== 36) return
  const h = [...horizontal].sort((a, b) => a[1] - b[1]),
    xs = [...new Set(vertical.map((r) => r[0]))].sort((a, b) => a - b),
    ys = h.map((r) => r[1]),
    left = h[0][0],
    right = h[0][2]
  if (
    xs.length !== 6 ||
    !(em > 0) ||
    h[0][1] - caption.rect[3] >= em * 3 ||
    h.some((r, i) => r[0] !== left || r[2] !== right || (i && !(r[1] > ys[i - 1]))) ||
    caption.rect[0] <= left ||
    caption.rect[2] >= right ||
    caption.rect[2] - caption.rect[0] >= (right - left) / 2
  )
    return
  const faces = ys.slice(1).flatMap((bottom, row) =>
      xs.slice(1).map((x, column) => ({
        row,
        column,
        rect: [xs[column], ys[row], x, bottom].map((n) => n / scale)
      }))
    ),
    segments = ys
      .slice(1)
      .map((bottom, row) => vertical.filter((r) => r[1] > ys[row] && r[3] < bottom))
  if (
    segments.some((g) => g.length !== 6 || xs.some((x) => g.filter((r) => r[0] === x).length !== 1))
  )
    return
  const measured = nativeWholeSourceGlyphObservations(context.content, o)
  if (!measured) return
  const fonts = new Map()
  for (const f of context.glyphBounds) {
    if (fonts.has(f.fontName) || !Array.isArray(f.glyphs)) return
    const glyphs = new Map()
    for (const g of f.glyphs) {
      if (
        glyphs.has(g.fontChar) ||
        !finite(g.bounds, 4) ||
        g.bounds[0] > g.bounds[2] ||
        g.bounds[1] > g.bounds[3]
      )
        return
      glyphs.set(g.fontChar, g.bounds)
    }
    fonts.set(f.fontName, glyphs)
  }
  const evidence = { images: [], paths: new Map(), texts: new Map(), frames: new Map() }
  collectClosedFigureFrames(o, viewport, evidence)
  if (
    evidence.images.length ||
    evidence.texts.size !== o.fnArray.filter((n) => n === OPS.showText).length
  )
    return
  const states = new Map(),
    margins = new Map(),
    stack = []
  let state = { mode: 0, alpha: 1, plain: true, known: true, miter: 10 },
    groupDepth = 0
  for (const [i, op] of o.fnArray.entries()) {
    const a = o.argsArray[i]
    if (op === OPS.save || op === OPS.paintFormXObjectBegin) {
      stack.push(state)
      state = { ...state }
    } else if (op === OPS.restore || op === OPS.paintFormXObjectEnd) {
      if (!stack.length) return
      state = stack.pop()
    } else if (op === OPS.beginGroup) {
      const g = a?.[0]
      if (
        !g ||
        g.matrix !== null ||
        g.smask !== null ||
        g.knockout !== false ||
        typeof g.isolated !== 'boolean' ||
        !valid(g.bbox)
      )
        return
      groupDepth++
    } else if (op === OPS.endGroup) {
      if (!groupDepth) return
      groupDepth--
    } else if (op === OPS.setTextRenderingMode) state.mode = a?.[0]
    else if (op === OPS.setFillColorN) state.plain = false
    else if (op === OPS.setFillRGBColor) state.plain = /^#[a-f\d]{6}$/iu.test(a?.[0])
    else if (op === OPS.setMiterLimit) state.miter = a?.[0]
    else if (op === OPS.setGState) {
      for (const e of a?.[0] ?? []) {
        if (e[0] === 'ca') state.alpha = e[1]
        else if (
          (e[0] === 'SMask' && e[1] !== false) ||
          (e[0] === 'BM' && !['source-over', 'Normal'].includes(e[1])) ||
          !['CA', 'ca', 'SMask', 'BM', 'LW', 'LC', 'LJ', 'ML', 'D', 'RI', 'FL'].includes(e[0])
        )
          state.known = false
        if (e[0] === 'ML') state.miter = e[1]
      }
    } else if (
      [
        OPS.shadingFill,
        OPS.paintImageXObject,
        OPS.paintImageMaskXObject,
        OPS.paintInlineImageXObject,
        OPS.paintSolidColorImageMask
      ].includes(op)
    )
      return
    if (op === OPS.showText) states.set(i, { ...state, groupDepth })
    if (op === OPS.constructPath) margins.set(i, state.miter)
  }
  if (stack.length || groupDepth) return
  const captionNative = caption.rect.map((n) => n / scale),
    captionTokens = tokens.filter(
      (t) => valid(t.rect) && intersectionArea(t.rect, captionNative) > 0
    )
  if (
    !captionTokens.length ||
    captionTokens
      .map((t) => t.text)
      .join('')
      .replace(/\s/gu, '') !== caption.lines.join('').replace(/\s/gu, '') ||
    captionTokens.some((t) => {
      const r = context.content.items[t.sourceItem?.index]
      return (
        !r ||
        r.str !== t.text ||
        r.sourceItem?.text !== t.text ||
        r.sourceItem.index !== t.sourceItem.index ||
        r.sourceItem.pageNumber !== pageNumber ||
        items.filter((i) => i.sourceItem?.index === t.sourceItem.index).length !== 1
      )
    })
  )
    return
  const glyphInk = new Map()
  for (const g of measured.glyphs) {
    const b = fonts.get(g.fontName)?.get(g.glyph.fontChar)
    if (!b || g.glyph.accent != null) return
    const local = [
        g.start[0] + b[0] * g.size * g.hScale,
        g.start[1] + b[1] * g.size,
        g.start[0] + b[2] * g.size * g.hScale,
        g.start[1] + b[3] * g.size
      ],
      ink = projected(local, Util.transform(viewport.transform, g.transform))
    if (!finite(ink, 4)) return
    glyphInk.set(g, ink)
  }
  const body = [left, ys[0], right, ys.at(-1)].map((n) => n / scale),
    owned = [],
    byFace = faces.map(() => [])
  for (const record of measured.records) {
    const r = record.source,
      glyphs = record.glyphs,
      matches = glyphs.length
        ? faces.filter((f) => glyphs.every((g) => containsRect(f.rect, glyphInk.get(g))))
        : []
    if (!matches.length) continue
    if (
      matches.length !== 1 ||
      !r.str.trim() ||
      r.sourceItem?.pageNumber !== pageNumber ||
      r.sourceItem.index !== record.index ||
      r.sourceItem.text !== r.str ||
      !finite(r.transform, 6) ||
      r.transform[1] !== 0 ||
      r.transform[2] !== 0 ||
      !(r.transform[0] > 0) ||
      r.transform[0] !== r.transform[3] ||
      !Number.isFinite(r.width) ||
      !(r.width > 0) ||
      r.height !== r.transform[0]
    )
      return
    const input = items.filter((t) => t.sourceItem?.index === record.index),
      original = tokens.filter((t) => t.sourceItem?.index === record.index)
    if (
      input.length !== 1 ||
      original.length !== 1 ||
      input[0].sourceSegment ||
      input[0].sourceToken ||
      input[0].text !== r.str ||
      original[0].text !== r.str ||
      !valid(original[0].rect) ||
      !same(
        input[0].rect.map((n) => n / scale),
        original[0].rect
      )
    )
      return
    const style = context.content.styles?.[r.fontName],
      first = glyphs[0],
      anchor = [...first.start]
    Util.applyTransform(anchor, first.transform)
    if (
      !style ||
      style.vertical === true ||
      !Number.isFinite(style.ascent) ||
      !Number.isFinite(style.descent) ||
      !(style.ascent > 0) ||
      style.descent > 0 ||
      original[0].fontAscent !== style.ascent ||
      original[0].fontDescent !== style.descent ||
      !same(anchor, r.transform.slice(4)) ||
      !same(
        [
          first.transform[0] * first.size * first.hScale,
          first.transform[1] * first.size * first.hScale,
          first.transform[2] * first.size,
          first.transform[3] * first.size
        ],
        r.transform.slice(0, 4)
      ) ||
      input[0].sourceItem.pageNumber !== pageNumber ||
      input[0].sourceItem.text !== r.str ||
      original[0].sourceItem.pageNumber !== pageNumber ||
      original[0].sourceItem.text !== r.str
    )
      return
    for (const g of glyphs) {
      const s = states.get(g.operationIndex),
        clip = evidence.texts.get(g.operationIndex)?.clip
      if (
        !s?.known ||
        s.mode !== 0 ||
        s.alpha !== 1 ||
        !s.plain ||
        s.groupDepth !== 0 ||
        g.glyph.isInFont !== true ||
        !valid(clip) ||
        !containsRect(clip, glyphInk.get(g))
      )
        return
    }
    const face = faces.indexOf(matches[0])
    byFace[face].push(record)
    owned.push({ record, token: original[0] })
  }
  if (
    !owned.length ||
    byFace.some((g) => !g.length) ||
    items.some(
      (t) =>
        t.text?.trim() &&
        intersectionArea(
          t.rect.map((n) => n / scale),
          body
        ) > 0 &&
        !owned.some((s) => s.record.index === t.sourceItem?.index)
    )
  )
    return
  for (const [row, seg] of segments.entries()) {
    const ink = unionRects(
      owned
        .filter((s) => byFace.slice(row * 5, row * 5 + 5).some((g) => g.includes(s.record)))
        .flatMap((s) => s.record.glyphs.map((g) => glyphInk.get(g)))
    )
    if (seg.some((r) => r[1] / scale > ink[1] || r[3] / scale < ink[3])) return
  }
  const labels = byFace.map((g) =>
    g
      .map((r) => r.source.str)
      .join('')
      .replace(/\s/gu, '')
  )
  if (
    labels.slice(0, 5).some((s) => !/^\p{L}[\p{L} -]+$/u.test(s)) ||
    ![1, 2, 3, 4].some((c) =>
      [1, 2, 3, 4].every((row) => /^[A-Za-z][A-Za-z-]+$/.test(labels[row * 5 + c]))
    ) ||
    [1, 2, 3, 4].filter((c) =>
      [1, 2, 3, 4].every((row) => /^[\d.,+−-]+$/u.test(labels[row * 5 + c]))
    ).length < 2
  )
    return
  const ownedRules = new Map(),
    paints = [],
    foreignPaints = [],
    finiteBox = (b) => finite(b, 4),
    inv = { o, v: viewport, finite, valid, box: projected, strokeMargins: margins }
  for (const [i, p] of evidence.paths) {
    const a = o.argsArray[i],
      q = a?.[1]?.[0]
    let key
    if (
      a?.[0] === OPS.stroke &&
      finite(q, 6) &&
      q[0] === 0 &&
      q[3] === 1 &&
      p.solidStroke === true &&
      p.strokeAlpha === 1 &&
      p.lineCap === 0 &&
      p.lineWidth > 0
    ) {
      const matrix = Util.transform(work.transform, p.transform),
        u = [q[1], q[2]],
        v = [q[4], q[5]]
      Util.applyTransform(u, matrix)
      Util.applyTransform(v, matrix)
      const r = [
        Math.min(u[0], v[0]),
        Math.min(u[1], v[1]),
        Math.max(u[0], v[0]),
        Math.max(u[1], v[1])
      ]
      if (band.some((b) => same(b, r))) key = r.join(',')
    }
    if (key) {
      if (ownedRules.has(key) || !same(nativePaint.get(key), rulePaintBounds.get(key))) return
      const paint = nativePaint.get(key).map((n) => n / scale)
      if (!valid(p.clip) || !containsRect(p.clip, paint)) return
      ownedRules.set(key, i)
      paints.push(paint)
    } else {
      const physical = nativeFigurePathPaint(inv, i, p)
      if (!physical || !finiteBox(physical.rect) || !Number.isFinite(physical.floor)) return
      foreignPaints.push(physical.rect)
    }
  }
  if (ownedRules.size !== band.length) return
  const crop = unionRects([...paints, ...owned.map((s) => s.token.rect)]),
    ownedGlyphs = new Set(owned.flatMap((s) => s.record.glyphs))
  for (const g of measured.glyphs)
    if (!ownedGlyphs.has(g) && intersectionArea(glyphInk.get(g), crop) > 0) return
  if (
    tokens.some(
      (t) =>
        !owned.some((s) => s.token === t) && valid(t.rect) && intersectionArea(t.rect, crop) > 0
    ) ||
    foreignPaints.some((r) => intersectionArea(r, crop) > 0) ||
    captions.some(
      (c) =>
        c !== caption &&
        intersectionArea(
          c.rect.map((n) => n / scale),
          crop
        ) > 0
    ) ||
    existing.some(
      (t) =>
        t.cropRect &&
        intersectionArea(
          t.cropRect.map((n) => n / scale),
          crop
        ) > 0
    )
  )
    return
  const rect = crop.map((n) => n * scale),
    nativeXs = [rect[0], ...xs.slice(1, -1), rect[2]],
    nativeYs = [rect[1], ...ys.slice(1, -1), rect[3]]
  const pattern = new RegExp('^page-' + pageNumber + '-table-([0-9]+)$'),
    ordinals = existing.map((table) => Number(pattern.exec(table.id)?.[1] ?? 0)),
    ordinal = Math.max(0, ...ordinals) + 1
  if (!ordinals.every(Number.isSafeInteger) || !Number.isSafeInteger(ordinal)) return
  return {
    id: 'page-' + pageNumber + '-table-' + ordinal,
    recoveredGrid: true,
    cropRect: rect,
    caption,
    structure: {
      objects: [
        ...nativeYs.slice(1).map((y, row) => ({
          label: 'table row',
          rect: [0, nativeYs[row] - rect[1], rect[2] - rect[0], y - rect[1]]
        })),
        ...nativeXs.slice(1).map((x, column) => ({
          label: 'table column',
          rect: [nativeXs[column] - rect[0], 0, x - rect[0], rect[3] - rect[1]]
        })),
        { label: 'table column header', rect: [0, 0, rect[2] - rect[0], ys[1] - rect[1]] }
      ]
    }
  }
}

// Confirm all metric text and row group owners in one native closed frame.
function recoverNativeCaptionedGroupedMetrics(items, rules, captions, caption, pageNumber) {
  if (!/^TABLE\s+[IVXLC]+$/iu.test(caption.lines?.[0] ?? '') || caption.lines.length < 2) return
  const center = (r) => (r[0] + r[2]) / 2
  const em = caption.rect[3] - caption.rect[1],
    width = caption.rect[2] - caption.rect[0]
  const top = joinHorizontalTableRules(rules)
    .filter(
      (r) =>
        r[1] > caption.rect[3] &&
        r[1] - caption.rect[3] < em &&
        r[2] - r[0] > width * 0.8 &&
        Math.abs(center(r) - center(caption.rect)) < em * 0.15
    )
    .sort((a, b) => a[1] - b[1])[0]
  if (!top) return
  const nextCaption = Math.min(
    Infinity,
    ...captions
      .filter(
        (c) => c !== caption && c.rect[1] > top[1] && Math.abs(center(c.rect) - center(top)) < em
      )
      .map((c) => c.rect[1])
  )
  const rail = rules.filter(
    (r) =>
      r[0] === r[2] &&
      r[0] >= top[0] - 0.4 &&
      r[0] <= top[2] + 0.4 &&
      r[1] >= top[1] - 0.4 &&
      r[3] < nextCaption
  )
  const cuts = clusterTableRulePositions(rail.map((r) => r[0]))
  if (cuts.length !== 7 || Math.abs(cuts[0] - top[0]) > 0.4 || Math.abs(cuts[6] - top[2]) > 0.4)
    return
  const closing = Math.max(...rail.map((r) => r[3]))
  const bottom = joinHorizontalTableRules(rules).find(
    (r) =>
      Math.abs(r[1] - closing) <= 0.4 &&
      Math.abs(r[0] - top[0]) < 0.05 &&
      Math.abs(r[2] - top[2]) < 0.05
  )
  if (!bottom) return
  // Per-row strokes can leave one wider gap at a shared physical group edge.
  // Require every rail to agree on that empty strip.
  const gaps = cuts.map((x) => {
    let end = top[1]
    const gaps = []
    for (const r of rail.filter((r) => Math.abs(r[0] - x) < 0.5).sort((a, b) => a[1] - b[1])) {
      if (r[1] > end + 1) gaps.push([end, r[1]])
      end = Math.max(end, r[3])
    }
    return end >= bottom[1] - 1 ? gaps : undefined
  })
  const firstGaps = gaps[0]
  if (
    !firstGaps ||
    firstGaps.length > 1 ||
    gaps.some(
      (g) =>
        !g ||
        g.length !== firstGaps.length ||
        g.some((r, i) => r[1] - r[0] > 4 || r.some((v, j) => Math.abs(v - firstGaps[i][j]) > 0.05))
    )
  )
    return
  const source = items.filter(
    (i) =>
      i.text.trim() &&
      i.baseline > top[1] &&
      i.baseline < bottom[1] &&
      i.rect[0] < cuts[6] &&
      i.rect[2] > cuts[0]
  )
  if (
    !source.length ||
    source.some(
      (i) =>
        !i.horizontal ||
        i.sourceItem?.pageNumber !== pageNumber ||
        !Number.isSafeInteger(i.sourceItem.index) ||
        i.sourceItem.text !== i.text ||
        i.sourceSegment ||
        firstGaps.some(([start, end]) => i.baseline > start && i.baseline < end)
    ) ||
    new Set(source.map((i) => i.sourceItem.index)).size !== source.length
  )
    return
  const h = source.map((i) => i.height).sort((a, b) => a - b)[source.length >> 1]
  const groups = nativeLiteralBaselineGroups(source, h)
  if (groups.length < 10 || groups.length > 40 || (groups.length - 1) % 3) return
  const rows = groups.map((group) => {
    const cells = Array.from({ length: 6 }, () => [])
    for (const item of group) {
      const col = cuts.findIndex((x, i) => i < 6 && item.rect[0] > x && item.rect[2] < cuts[i + 1])
      if (col < 0) return
      cells[col].push(item)
    }
    return cells
  })
  if (
    rows.some((r) => !r) ||
    rows[0].some((c) => c.length !== 1 || !/^[\p{L}\d]+$/u.test(c[0].text))
  )
    return
  const sizes = rows.slice(1, 4).map((r) => r[1][0]?.text)
  if (new Set(sizes).size !== 3 || sizes.some((s) => typeof s !== 'string' || !/^\p{Lu}$/u.test(s)))
    return
  if (
    rows
      .slice(1)
      .some(
        (row, i) =>
          row[0].length !== (i % 3 === 1 ? 1 : 0) ||
          (row[0].length && !/\p{L}/u.test(row[0][0].text)) ||
          row[1].length !== 1 ||
          row[1][0].text !== sizes[i % 3] ||
          row.slice(2).some((cell) => cell.length !== 1 || !/^[−+-]?\d+\.\d+$/u.test(cell[0].text))
      )
  )
    return
  const cropRect = [top[0], Math.min(top[1], ...source.map((i) => i.rect[1])), top[2], bottom[1]]
  const [x, y, right, end] = cropRect
  const headerTop = Math.max(...groups[0].map((t) => t.rect[3]))
  const rowObjects = groups.map((g) => ({
    label: 'table row',
    rect: [
      0,
      Math.min(...g.map((t) => t.rect[1])) - y,
      right - x,
      Math.max(...g.map((t) => t.rect[3])) - y
    ]
  }))
  return {
    recoveredGrid: true,
    cropRect,
    caption,
    nativeGroupedMetricPlan: {
      cuts,
      groups,
      consumed: source,
      spans: rows
        .slice(1)
        .filter((_, i) => i % 3 === 1)
        .map((row, i) => ({
          row: i * 3 + 1,
          column: 0,
          rowSpan: 3,
          colSpan: 1,
          items: row[0]
        })),
      repair: 'native-grouped-metric-records-recovered'
    },
    structure: {
      objects: [
        ...rowObjects,
        ...cuts
          .slice(1)
          .map((r, i) => ({ label: 'table column', rect: [cuts[i] - x, 0, r - x, end - y] })),
        { label: 'table column header', rect: [0, 0, right - x, headerTop - y] },
        ...rowObjects
          .slice(1)
          .filter((_, i) => i % 3 === 0)
          .map((o, i) => ({
            label: 'table spanning cell',
            rect: [0, o.rect[1], cuts[1] - x, rowObjects[i * 3 + 3].rect[3]]
          }))
      ]
    }
  }
}
export function refineTable(
  initialTable,
  pageItems,
  captions = [],
  notes = [],
  rules = [],
  observedRuns = [],
  adjacent,
  rulePaintBounds,
  nativeRecordContext,
  nativeFontRoleWitness
) {
  const ctx = createTableRefineContext(
    initialTable,
    pageItems,
    captions,
    notes,
    rules,
    observedRuns,
    adjacent,
    rulePaintBounds,
    nativeRecordContext,
    nativeFontRoleWitness
  )
  for (const pass of CROP_PASSES) pass(ctx)
  selectNativeRecordGrid(ctx)
  alignDetectorWithRecordGrid(ctx)
  initializeRepairs(ctx)
  recoverDetectorBands(ctx)
  separateLetteredNotes(ctx)
  selectTableItems(ctx)
  recoverSourceColumnLanes(ctx)
  reconcileColumnCuts(ctx)
  resolveColumnOwnership(ctx)
  recoverWrappedHeaderRows(ctx)
  recoverStackedHeaderBands(ctx)
  recoverBracketedHeaders(ctx)
  recoverUnruledRows(ctx)
  recoverRowExtents(ctx)
  reconcileFinalNarrativeRow(ctx)
  recoverSourceSequenceRows(ctx)
  reconcileNumericSections(ctx)
  reconcileMixedHeaderGroups(ctx)
  restoreCaptionedHeaderBands(ctx)
  recoverCaptionedRecordBands(ctx)
  recoverRuledComparisonTiers(ctx)
  recoverIndependentArmRows(ctx)
  recoverGroupedBodyRows(ctx)
  recoverNativeParentRowSpans(ctx)
  reconcileDetachedParentRows(ctx)
  reconcileSourceRecordBoundaries(ctx)
  recoverCompactRecordRows(ctx)
  remapSourceRowSpansAndTitles(ctx)
  recoverCountedHeaderGroups(ctx)
  recoverCohortHeaderBands(ctx)
  resolveRuledCohortHeaders(ctx)
  finalizeSourceHeaderBands(ctx)
  proposeSourceHeaderCells(ctx)
  proposeDetectorSpans(ctx)
  proposeRecordSpans(ctx)
  collectHeaderRuns(ctx)
  recoverHeaderParents(ctx)
  proposeAlignedHeaderSpans(ctx)
  reconcileMixedHeaderSpans(ctx)
  reconcileStatisticColumns(ctx)
  resolveSourceHeaderSpans(ctx)
  reconcileUnruledHeaderSlots(ctx)
  resolveNativeCellMerges(ctx)
  assignSourceText(ctx)
  recoverUnassignedSourceItems(ctx)
  reconcileRepeatedRowsAndSpans(ctx)
  reconcileCellBounds(ctx)
  trimUnownedMargins(ctx)
  reconcilePeripheralCellText(ctx)
  recoverClippedTableBands(ctx)
  resolveBoundaryOwnership(ctx)
  selectNativeRecordPlan(ctx)
  applyNativeRecordPlan(ctx)
  resolveNativeClosingBounds(ctx)
  recoverIsolatedPrintedHeader(ctx)
  resolveClosingGlyphOwners(ctx)
  buildOutputGrid(ctx)
  recoverTerminalOwners(ctx)
  recoverFencedStubOwners(ctx)
  recoverOrdinaryRecordOwners(ctx)
  recoverPeerAndMergedRecords(ctx)
  finalizeOwnedRecords(ctx)
  refineResultHeaders(ctx)
  return reviewResultAmbiguity(ctx)
}
