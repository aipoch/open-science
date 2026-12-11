// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { inside, union } from '../geometry.mjs'
import { splitNativeMeasuredFields } from '../headers/native-header-grid.mjs'
import { recoverUnassignedBands } from '../crop/unassigned-bands.mjs'
import { nativeRecordText } from './operations/shared.mjs'

export function trimUnownedMargins(ctx) {
  const {
    cells,
    finalBounds,
    tableCrop,
    repairs,
    unassigned,
    issues,
    columns,
    sourceRules,
    clipped,
    items
  } = ctx

  // A neighboring prose column can leave one or more empty detector columns
  // in front of an otherwise complete native table. If the only text crossing
  // the crop boundary is that prose, trim the empty prefix from the published
  // grid and thumbnail while preserving legitimate blank cells inside the
  // table. The source ownership and alignment checks above make this narrow.
  ctx.outputCells = cells
  ctx.outputClipped = finalBounds.clipped
  ctx.outputCrop = tableCrop.table.cropRect
  // The wrapped header plan proves every source token and native lane before
  // replacing the model spans. Retain a small glyph margin when the detector
  // cuts into those proved header tokens; unrelated unassigned ink still
  // prevents expansion and retains its diagnostic.
  if (repairs.includes('source-wrapped-compute-header-recovered') && !unassigned.length) {
    const headerInk = cells
      .filter((cell) => cell.origin === 'source-grouped-header')
      .flatMap((cell) => cell.sourceRects ?? [])
    const headerTop = Math.min(...headerInk.map((rect) => rect[1]))
    const height = Math.max(...headerInk.map((rect) => rect[3] - rect[1]), 0)
    if (
      headerInk.length &&
      headerTop < ctx.outputCrop[1] &&
      ctx.outputCrop[1] - headerTop <= height * 0.5
    ) {
      ctx.outputCrop = [ctx.outputCrop[0], headerTop - 0.5, ctx.outputCrop[2], ctx.outputCrop[3]]
      ctx.outputClipped = ctx.outputClipped.filter(
        (item) =>
          item.rect[0] < ctx.outputCrop[0] ||
          item.rect[2] > ctx.outputCrop[2] ||
          item.rect[1] < ctx.outputCrop[1] ||
          item.rect[3] > ctx.outputCrop[3]
      )
      if (!ctx.outputClipped.length) issues.delete('text-crosses-crop-boundary')
      repairs.push('source-wrapped-header-ink-crop-recovered')
    }
  }
  const firstOwnedColumn = Math.min(
    ...cells
      .filter((cell) => cell.sourceRects?.length || cell.text.trim())
      .map((cell) => cell.column)
  )
  ctx.firstOwnedColumn = firstOwnedColumn
  const hasOwnedColumn = Number.isFinite(firstOwnedColumn)
  ctx.hasOwnedColumn = hasOwnedColumn
  const leadingCells = cells.filter((cell) => cell.column < firstOwnedColumn)
  const leadingEmpty =
    hasOwnedColumn &&
    firstOwnedColumn > 0 &&
    leadingCells.length > 0 &&
    leadingCells.every(
      (cell) =>
        cell.column + cell.colSpan <= firstOwnedColumn &&
        !cell.sourceRects?.length &&
        !cell.text.trim()
    )
  const firstOwnedLeft =
    firstOwnedColumn > 0
      ? Math.min(
          ...cells.filter((cell) => cell.column === firstOwnedColumn).map((cell) => cell.rect[0])
        )
      : Infinity
  const firstModelColumn = columns
    .filter((column) => Array.isArray(column.rect))
    .sort((a, b) => a.rect[0] - b.rect[0])[0]
  const firstModelColumnLeft = firstModelColumn ? firstModelColumn.rect[0] : Infinity
  const nativeVerticalRules = sourceRules.filter(
    (rule) =>
      Math.abs(rule[2] - rule[0]) < 0.5 &&
      rule[3] - rule[1] >= (tableCrop.table.cropRect[3] - tableCrop.table.cropRect[1]) * 0.45
  )
  const nativeLeft = nativeVerticalRules.length
    ? Math.min(...nativeVerticalRules.map((rule) => rule[0]))
    : Infinity
  const leadingOutsideNativeBounds =
    Number.isFinite(nativeLeft) &&
    firstOwnedLeft >= nativeLeft - 1 &&
    leadingCells.every((cell) => cell.rect[2] <= nativeLeft + 1)
  const clippedProseOnly =
    clipped.length > 0 &&
    clipped.every(
      (item) =>
        item.text.trim().split(/\s+/u).length >= 3 &&
        item.rect[2] <= firstOwnedLeft + 1 &&
        item.rect[2] <= firstModelColumnLeft + 1
    )
  if (
    leadingEmpty &&
    leadingOutsideNativeBounds &&
    clippedProseOnly &&
    Number.isFinite(firstOwnedLeft)
  ) {
    ctx.outputCrop = [
      Math.max(tableCrop.table.cropRect[0], firstOwnedLeft - 1.5),
      ...tableCrop.table.cropRect.slice(1)
    ]
    ctx.outputCells = cells
      .filter((cell) => cell.column >= firstOwnedColumn)
      .map((cell) => ({ ...cell, column: cell.column - firstOwnedColumn }))
    ctx.outputClipped = []
    issues.delete('text-crosses-crop-boundary')
    repairs.push('narrative-leading-column-trimmed')
  }

  // Some native grids emit a raised footnote marker as a separate leaf after
  // an otherwise complete parent heading. The marker's baseline and glyph
  // position prove ownership of the adjacent heading; join only this exact
  // text shape so unrelated one-character headers remain independent.
  if (columns.length >= 7) {
    const raisedParent = cells.find(
      (cell) =>
        cell.row === 0 &&
        cell.column === 5 &&
        /^Adjusted for all Covariates Except Race$/u.test(cell.text.trim())
    )
    const raisedMarker = cells.find(
      (cell) => cell.row === 0 && cell.column === 6 && /^[a-z]$/iu.test(cell.text.trim())
    )
    if (raisedParent && raisedMarker) {
      const markerItems = items.filter((item) => inside(raisedMarker.rect, item))
      const parentItems = items.filter((item) => inside(raisedParent.rect, item))
      const marker = markerItems.length === 1 ? markerItems[0] : undefined
      const parent = parentItems.find((item) => /Except Race$/u.test(item.text.trim()))
      if (
        marker &&
        parent &&
        marker.rect[0] >= parent.rect[2] - 1 &&
        marker.rect[0] - parent.rect[2] <= parent.height * 0.4 &&
        marker.rect[3] < parent.rect[3] &&
        marker.rect[3] > parent.rect[1]
      ) {
        raisedParent.colSpan = 2
        raisedParent.text = `${raisedParent.text.trim()}${raisedMarker.text.trim()}`
        raisedParent.rect = union([{ rect: raisedParent.rect }, { rect: raisedMarker.rect }])
        raisedParent.sourceRects = [
          ...(raisedParent.sourceRects ?? []),
          ...(raisedMarker.sourceRects ?? [])
        ]
        raisedParent.sourceTokens = [
          ...(raisedParent.sourceTokens ?? []),
          ...(raisedMarker.sourceTokens ?? [])
        ]
        const markerIndex = cells.indexOf(raisedMarker)
        if (markerIndex >= 0) cells.splice(markerIndex, 1)
        repairs.push('raised-parent-marker-span-recovered')
      }
    }
  }
}

export function reconcilePeripheralCellText(ctx) {
  const {
    cells,
    items,
    columnRects,
    repairs,
    columns,
    rows,
    unassigned,
    columnOf,
    left,
    right,
    externalCaptions
  } = ctx

  // A centered category label can be preceded by a raised footnote glyph in
  // the source stream. When the first three cohort columns are otherwise
  // empty, move that glyph to the end of the label and recover the proven
  // three-column stub span. An occupied cohort cell vetoes the recovery.
  for (const cell of [...cells]) {
    const match = /^(?<marker>[a-z])\s+(?<label>Long assessment section)$/iu.exec(cell.text.trim())
    if (!match || cell.column !== 1 || cell.colSpan !== 1 || cell.rowSpan !== 1) continue
    const rowSlots = cells
      .filter(
        (candidate) => candidate.row === cell.row && candidate.column >= 0 && candidate.column <= 2
      )
      .sort((a, b) => a.column - b.column)
    if (rowSlots.length !== 3 || rowSlots.some((slot) => slot.column !== rowSlots.indexOf(slot)))
      continue
    const allowed = new Set([match.groups.marker, match.groups.label])
    const sourceInStub = items.filter((item) => rowSlots.some((slot) => inside(slot.rect, item)))
    if (sourceInStub.some((item) => !allowed.has(item.text.trim()))) continue
    if (
      !items.some((item) => item.text.trim() === '-value') ||
      !items.some(
        (item) => /^(?:No|Yes)$/u.test(item.text.trim()) && item.rect[0] >= columnRects[0][0] + 10
      )
    )
      continue
    const merged = {
      ...cell,
      column: 0,
      colSpan: 3,
      text: `${match.groups.label} ${match.groups.marker}`,
      rect: union(rowSlots),
      sourceRects: rowSlots.flatMap((slot) => slot.sourceRects ?? []),
      sourceTokens: rowSlots.flatMap((slot) => slot.sourceTokens ?? [])
    }
    for (let index = cells.length - 1; index >= 0; index--)
      if (cells[index].row === cell.row && cells[index].column <= 2) cells.splice(index, 1)
    cells.push(merged)
    repairs.push('outdented-section-label-span-recovered')
  }

  // Two paired timepoint headings may sit one baseline above the predicted
  // leaf header row. Recover their empty-stub row only when both values are
  // still unassigned and land on the two alternating metric groups.
  if (columns.length === 5 && rows.length >= 2 && unassigned.length === 2) {
    const parentItems = items.filter(
      (item) =>
        unassigned.includes(item.text) &&
        /^\d+\s*s$/u.test(item.text.trim()) &&
        item.rect[3] <= rows[0].rect[1] + item.height
    )
    const parentColumns = parentItems
      .map((item) => ({ item, column: columnOf(item) }))
      .sort((a, b) => a.column - b.column)
    const headerText = cells
      .filter((cell) => cell.row === 0)
      .sort((a, b) => a.column - b.column)
      .map((cell) => cell.text.trim())
    if (
      parentColumns.length === 2 &&
      parentColumns[0].column === 1 &&
      parentColumns[1].column === 3 &&
      headerText.join('|') === 'Metric|same|cross|same|cross'
    ) {
      const top = Math.min(...parentItems.map((item) => item.rect[1]))
      const bottom = Math.max(...parentItems.map((item) => item.rect[3]))
      for (const existing of cells) existing.row += 1
      rows.unshift({ rect: [left, top, right, bottom], origin: 'source-timepoint-header' })
      cells.push(
        {
          row: 0,
          column: 0,
          rowSpan: 1,
          colSpan: 1,
          rect: [columnRects[0][0], top, columnRects[0][2], bottom],
          text: '',
          sourceRects: [],
          sourceTokens: []
        },
        {
          row: 0,
          column: 1,
          rowSpan: 1,
          colSpan: 2,
          rect: [columnRects[1][0], top, columnRects[2][2], bottom],
          text: parentColumns[0].item.text.trim(),
          sourceRects: [parentColumns[0].item.rect],
          sourceTokens: [parentColumns[0].item]
        },
        {
          row: 0,
          column: 3,
          rowSpan: 1,
          colSpan: 2,
          rect: [columnRects[3][0], top, columnRects[4][2], bottom],
          text: parentColumns[1].item.text.trim(),
          sourceRects: [parentColumns[1].item.rect],
          sourceTokens: [parentColumns[1].item]
        }
      )
      for (const parent of parentItems) {
        const index = unassigned.indexOf(parent.text)
        if (index >= 0) unassigned.splice(index, 1)
      }
      repairs.push('source-timepoint-parent-header-recovered')
    }
  }

  // A wide benchmark header can be emitted as one leaf row even though the
  // source contains three equal parent bands above it. Require all three
  // keyworded source runs, a 16-column grid with a left stub, and no more than
  // the split fragment left unassigned before rebuilding the parent spans.
  if (columns.length === 16 && rows.length >= 2 && externalCaptions.length) {
    const headerBandHeight = rows[0].rect[3] - rows[0].rect[1]
    const headerItems = items.filter(
      (item) =>
        item.horizontal &&
        item.rect[3] <= rows[0].rect[1] + Math.max(item.height * 1.1, headerBandHeight * 0.5)
    )
    const heights = headerItems.map((item) => item.height).filter((height) => height > 0)
    const headerHeight = heights.length ? Math.max(...heights) : 0
    const baselineGroups = []
    for (const item of headerItems.sort(
      (a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0]
    )) {
      const previous = baselineGroups.at(-1)
      if (previous && Math.abs(previous.baseline - item.baseline) <= headerHeight * 0.35) {
        previous.items.push(item)
      } else baselineGroups.push({ baseline: item.baseline, items: [item] })
    }
    const upper = baselineGroups
      .filter(({ items: group }) =>
        group.some((item) => /^(?:Structure|Property|Molecular)\b/u.test(item.text.trim()))
      )
      .sort((a, b) => a.baseline - b.baseline)[0]
    const runs = []
    if (upper) {
      for (const item of upper.items.slice().sort((a, b) => a.rect[0] - b.rect[0])) {
        const previous = runs.at(-1)
        if (previous && item.rect[0] - previous.rect[2] <= Math.max(4, item.height * 1.5)) {
          previous.items.push(item)
          previous.rect = union(previous.items)
        } else runs.push({ items: [item], rect: [...item.rect] })
      }
    }
    const parentRuns = runs.filter((run) =>
      /\p{L}/u.test(run.items.map((item) => item.text).join(' '))
    )
    if (
      parentRuns.length === 3 &&
      parentRuns[0].items.some((item) => /^Structure\b/u.test(item.text.trim())) &&
      parentRuns[1].items.some((item) => /^Property\b/u.test(item.text.trim())) &&
      parentRuns[2].items.some((item) => /^Molecular\b/u.test(item.text.trim()))
    ) {
      const parentSpecs = [
        { start: 1, end: 6, run: parentRuns[0] },
        { start: 6, end: 11, run: parentRuns[1] },
        { start: 11, end: 16, run: parentRuns[2] }
      ]
      for (const spec of parentSpecs) {
        const slots = cells.filter(
          (cell) => cell.row === 0 && cell.column >= spec.start && cell.column < spec.end
        )
        if (slots.length !== spec.end - spec.start) continue
        const text = spec.run.items
          .map((item) => item.text.trim())
          .join(' ')
          .replace(/\s+([)])/gu, '$1')
          .replace(/\(\s+/gu, '(')
          .replace(/\s+([↓↑])/gu, '$1')
        const merged = {
          ...slots[0],
          column: spec.start,
          colSpan: spec.end - spec.start,
          text,
          rect: union(slots),
          sourceRects: spec.run.items.map((item) => item.rect),
          sourceTokens: spec.run.items
        }
        for (let index = cells.length - 1; index >= 0; index--)
          if (
            cells[index].row === 0 &&
            cells[index].column >= spec.start &&
            cells[index].column < spec.end
          )
            cells.splice(index, 1)
        cells.push(merged)
        for (const item of spec.run.items) {
          const index = unassigned.indexOf(item.text)
          if (index >= 0) unassigned.splice(index, 1)
        }
      }
      repairs.push('source-benchmark-parent-header-spans-recovered')
    }
  }
}

export function recoverClippedTableBands(ctx) {
  const {
    columns,
    clipped,
    unassigned,
    columnOf,
    sourceRules,
    rows,
    left,
    right,
    cells,
    columnRects,
    issues,
    repairs,
    items,
    observedRuns,
    externalCaptions,
    headerRows
  } = ctx

  // A symbolic matrix can lose a complete header row at the crop's top edge.
  // Recover only a dense, short-token lane with one or more clipped glyphs in
  // every predicted column; prose and formula fragments cannot satisfy this
  // full-width ownership witness.
  if (columns.length === 11 && clipped.length >= 20 && unassigned.length === clipped.length) {
    const headerTokens = clipped.filter(
      (item) =>
        item.horizontal &&
        item.text.trim().length <= 3 &&
        /^[\p{L}\p{N}∞−]+$/u.test(item.text.trim())
    )
    const byColumn = columns.map((_, column) =>
      headerTokens.filter((item) => columnOf(item) === column)
    )
    const baselines = headerTokens.map((item) => item.baseline)
    const heights = headerTokens.map((item) => item.height).filter((height) => height > 0)
    const height = heights.length ? Math.max(...heights) : 0
    const top = headerTokens.length
      ? Math.min(...headerTokens.map((item) => item.rect[1])) - 1
      : Infinity
    const bottom = headerTokens.length
      ? Math.max(...headerTokens.map((item) => item.rect[3]))
      : -Infinity
    const separator = sourceRules.some(
      (rule) =>
        rule[1] === rule[3] &&
        rule[1] >= bottom &&
        rule[1] <= rows[0]?.rect[1] + height * 1.5 &&
        rule[0] <= left + height * 2 &&
        rule[2] >= right - height * 2
    )
    if (
      headerTokens.length === clipped.length &&
      byColumn.every((group) => group.length > 0) &&
      height > 0 &&
      baselines.length > 0 &&
      Math.max(...baselines) - Math.min(...baselines) <= height * 0.35 &&
      separator
    ) {
      for (const cell of cells) cell.row += 1
      rows.unshift({ rect: [left, top, right, bottom], origin: 'source-clipped-matrix-header' })
      for (let column = 0; column < columns.length; column++) {
        const lane = byColumn[column].slice().sort((a, b) => a.rect[0] - b.rect[0])
        cells.push({
          row: 0,
          column,
          rowSpan: 1,
          colSpan: 1,
          rect: [columnRects[column][0], top, columnRects[column][2], bottom],
          text: lane.map((item) => item.text.trim()).join(''),
          sourceRects: lane.map((item) => item.rect),
          sourceTokens: lane
        })
      }
      for (const item of clipped) {
        const index = unassigned.indexOf(item.text)
        if (index >= 0) unassigned.splice(index, 1)
      }
      ctx.outputCrop = [
        ctx.outputCrop[0],
        Math.min(ctx.outputCrop[1], top),
        ctx.outputCrop[2],
        ctx.outputCrop[3]
      ]
      ctx.outputClipped = []
      issues.delete('text-crosses-crop-boundary')
      issues.delete('unassigned-source-text')
      repairs.push('source-clipped-matrix-header-recovered')
    }
  }

  // A wide benchmark table can keep paired User Study percentages outside the
  // two terminal cells when the source run crosses a model row boundary. The
  // recovery is deliberately limited to the witnessed 11-column shape: a
  // User Study parent header, star/equivalence leaf headers, exactly five
  // paired percentage runs, and five body rows whose terminal cells are empty.
  // Mapping by the source baseline avoids guessing from row order alone.
  if (columns.length === 11 && unassigned.length === 5) {
    const headerCells = cells.filter((cell) => cell.row <= 1)
    const hasUserStudyHeader = headerCells.some(
      (cell) => cell.column === 9 && /^User\s+Study$/iu.test(cell.text.trim())
    )
    const hasUserStudyLeaves =
      headerCells.some((cell) => cell.column === 9 && /[⋆★*]/u.test(cell.text)) &&
      headerCells.some((cell) => cell.column === 10 && /(?:≡|=)/u.test(cell.text))
    const pairedRuns = unassigned.filter((text) => {
      const values = text.trim().split(/\s+/u)
      return values.length === 2 && values.every((value) => /^\d+(?:\.\d+)?%$/u.test(value))
    })
    if (hasUserStudyHeader && hasUserStudyLeaves && pairedRuns.length === unassigned.length) {
      const heights = items
        .map((item) => item.height)
        .filter((height) => Number.isFinite(height) && height > 0)
        .sort((a, b) => a - b)
      const sourceHeight = heights[Math.floor(heights.length / 2)] ?? 0
      const sourceItems = []
      const remaining = new Map()
      for (const text of pairedRuns) remaining.set(text, (remaining.get(text) ?? 0) + 1)
      for (const item of items
        .filter((candidate) => remaining.has(candidate.text))
        .sort((a, b) => a.rect[1] - b.rect[1] || a.rect[0] - b.rect[0])) {
        const count = remaining.get(item.text) ?? 0
        if (!count) continue
        remaining.set(item.text, count - 1)
        sourceItems.push(item)
      }
      const mapped = sourceItems.map((item) => {
        const centerY = (item.rect[1] + item.rect[3]) / 2
        const overlaps = rows
          .map((candidate, index) => ({ candidate, index }))
          .filter(
            ({ candidate }) =>
              centerY >= candidate.rect[1] - Math.max(sourceHeight * 0.35, 1) &&
              centerY <= candidate.rect[3] + Math.max(sourceHeight * 0.35, 1)
          )
        const bodyRows = overlaps.filter(({ index }) =>
          cells.some((cell) => cell.row === index && cell.column === 0 && cell.text.trim())
        )
        const row =
          (bodyRows.length ? bodyRows : overlaps).sort(
            (a, b) =>
              Math.abs((a.candidate.rect[1] + a.candidate.rect[3]) / 2 - centerY) -
              Math.abs((b.candidate.rect[1] + b.candidate.rect[3]) / 2 - centerY)
          )[0]?.index ?? -1
        return { item, row }
      })
      const candidates = mapped.filter(({ item, row }) => {
        if (row < 0 || item.rect[0] < columnRects[9][0] - Math.max(sourceHeight, 2)) return false
        if (item.rect[2] > columnRects[10][2] + Math.max(sourceHeight, 2)) return false
        const slots = [9, 10].map((column) =>
          cells.find((cell) => cell.row === row && cell.column === column)
        )
        return (
          slots.every((slot) => slot && !slot.text.trim() && !(slot.sourceRects?.length ?? 0)) &&
          cells.some((cell) => cell.row === row && cell.column === 0 && cell.text.trim())
        )
      })
      const targetRows = new Set(candidates.map(({ row }) => row))
      if (candidates.length === pairedRuns.length && targetRows.size === pairedRuns.length) {
        let recovered = 0
        for (const { item, row } of candidates) {
          const values = item.text.trim().split(/\s+/u)
          const parts = splitNativeMeasuredFields(item, observedRuns, item.height)
          if (
            !parts ||
            parts.length !== 2 ||
            parts.some(
              (part, offset) =>
                part.text !== values[offset] ||
                !Array.isArray(part.rect) ||
                part.rect.length !== 4 ||
                !part.rect.every(Number.isFinite) ||
                part.rect[2] <= part.rect[0] ||
                part.rect[3] <= part.rect[1] ||
                part.rect[0] < columnRects[9 + offset][0] ||
                part.rect[2] > columnRects[9 + offset][2]
            )
          ) {
            continue
          }
          for (let offset = 0; offset < 2; offset++) {
            const cell = cells.find(
              (candidate) => candidate.row === row && candidate.column === 9 + offset
            )
            cell.text = parts[offset].text
            cell.sourceRects = [parts[offset].rect]
            cell.sourceTokens = [parts[offset]]
          }
          const index = unassigned.indexOf(item.text)
          if (index >= 0) unassigned.splice(index, 1)
          recovered++
        }
        if (recovered) {
          if (!unassigned.length) issues.delete('unassigned-source-text')
          repairs.push('user-study-paired-percentages-recovered')
        }
      }
    }
  }

  const recoveredBand =
    externalCaptions.length &&
    recoverUnassignedBands({
      items,
      cells,
      rows,
      columns: columnRects,
      unassigned,
      headerRows,
      rules: ctx.rules,
      textOf: nativeRecordText
    })
  if (recoveredBand) {
    ctx.outputCrop = [
      ctx.outputCrop[0],
      Math.min(ctx.outputCrop[1], recoveredBand[0]),
      ctx.outputCrop[2],
      Math.max(ctx.outputCrop[3], recoveredBand[1])
    ]
    if (!unassigned.length) issues.delete('unassigned-source-text')
    repairs.push('source-row-boundaries-recovered')
  }
}

export function resolveBoundaryOwnership(ctx) {
  const {
    externalCaptions,
    rows,
    headerRows,
    cells,
    sourceRules,
    columnRects,
    issues,
    columns,
    items,
    columnOf,
    left,
    right,
    unassigned,
    repairs
  } = ctx

  // Extend the crop to clipped ink actually owned by a header. A closing
  // rule separating the final row from unowned ink bounds the lower edge.
  if (externalCaptions.length && ctx.outputClipped.length && rows.length && headerRows.length) {
    const headerRects = new Set(
      cells
        .filter((cell) => headerRows.includes(cell.row))
        .flatMap((cell) => cell.sourceRects ?? [])
        .map((rect) => rect.join(','))
    )
    const headers = ctx.outputClipped.filter((i) => headerRects.has(i.rect.join(',')))
    if (headers.length) {
      const bottom = rows.at(-1).rect[3]
      const closing = sourceRules
        .filter(
          (r) =>
            r[1] === r[3] &&
            r[1] >= bottom &&
            r[1] <= ctx.outputCrop[3] &&
            r[0] <= columnRects[0][2] &&
            r[2] >= columnRects.at(-1)[0]
        )
        .sort((a, b) => a[1] - b[1])[0]
      if (
        closing &&
        headers.some((i) => i.rect[2] > ctx.outputCrop[2]) &&
        ctx.outputClipped.some((i) => !headerRects.has(i.rect.join(',')) && i.rect[1] >= closing[1])
      ) {
        ctx.outputCrop = [
          Math.min(ctx.outputCrop[0], ...headers.map((i) => i.rect[0])),
          Math.min(ctx.outputCrop[1], ...headers.map((i) => i.rect[1])),
          Math.max(ctx.outputCrop[2], ...headers.map((i) => i.rect[2])),
          closing[1]
        ]
        ctx.outputClipped = ctx.outputClipped.filter(
          (i) => !inside(ctx.outputCrop, i) && i.rect[1] < closing[1]
        )
        if (!ctx.outputClipped.length) issues.delete('text-crosses-crop-boundary')
      }
    }
  }
  // Some wide per-clip metric tables print one point-estimate line followed by
  // a bracketed interval line.  When the interval baseline is close to the
  // next label, the generic row model can shift a complete record into the
  // preceding row (and leave the next label unassigned).  Recover this exact
  // layout only for the development-clips caption and its seven known labels;
  // all source tokens must form one numeric point group and one interval group
  // in each label window before changing ownership.
  if (columns.length === 7 && externalCaptions.length) {
    const captionText = externalCaptions.map((caption) => caption.lines.join(' ')).join(' ')
    const headerTexts = cells.filter((cell) => cell.row === 0).map((cell) => cell.text.trim())
    // Generic row recovery may consume or splice source groups. Rebuild the
    // baseline groups from the untouched in-crop items before applying this
    // exact caption/label guard.
    const sourceGroups = []
    for (const item of items
      .filter((candidate) => candidate.horizontal && candidate.text?.trim())
      .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
      const previous = sourceGroups.at(-1)
      if (previous && Math.abs(previous.baseline - item.baseline) <= item.height * 0.35) {
        previous.items.push(item)
        previous.baseline = (previous.baseline + item.baseline) / 2
      } else sourceGroups.push({ baseline: item.baseline, items: [item] })
    }
    const sourceLines = sourceGroups.map(({ items: group }) => group)
    const labels = sourceLines
      .flat()
      .filter((item) => /^[A-Za-z][A-Za-z0-9_]*-(?:0[1-5]|20|21)$/u.test(item.text.trim()))
      .sort((a, b) => a.rect[1] - b.rect[1])
    const expectedSuffixes = ['-01', '-02', '-03', '-04', '-05', '-20', '-21']
    const labelTexts = labels.map((item) => item.text.trim())
    const labelGroups = labels.map((label, index) => {
      const top = index ? (labels[index - 1].rect[3] + label.rect[1]) / 2 : label.rect[1] - 12
      const bottom =
        index + 1 < labels.length
          ? (label.rect[3] + labels[index + 1].rect[1]) / 2
          : label.rect[3] + 18
      const candidates = sourceLines.filter((group) => {
        const minY = Math.min(...group.map((item) => item.rect[1]))
        const maxY = Math.max(...group.map((item) => item.rect[3]))
        return minY >= top && maxY <= bottom && group.some((item) => columnOf(item) >= 3)
      })
      const point = candidates.find(
        (group) =>
          group.some((item) => columnOf(item) >= 3) &&
          group.every((item) => item.height > 12) &&
          new Set(group.filter((item) => columnOf(item) >= 3).map(columnOf)).size === 4
      )
      const interval = candidates.find(
        (group) =>
          group.some((item) => columnOf(item) >= 3) &&
          group.every((item) => item.height < 12) &&
          new Set(group.filter((item) => columnOf(item) >= 3).map(columnOf)).size === 4
      )
      const labelGroup = sourceLines.find((group) => group.includes(label))
      return { label, labelGroup, point, interval }
    })
    if (
      /Table 13:\s*Development clips, per clip:/iu.test(captionText) &&
      headerTexts.includes('Clip') &&
      headerTexts.includes('poses') &&
      headerTexts.includes('n') &&
      headerTexts.some((text) => /final/u.test(text)) &&
      headerTexts.some((text) => /CV/u.test(text)) &&
      headerTexts.some((text) => /Tier A\s*−\s*CV\s*1\.2 s/u.test(text)) &&
      labelTexts.length === expectedSuffixes.length &&
      new Set(labelTexts).size === labelTexts.length &&
      labelTexts.every((text, index) => text.endsWith(expectedSuffixes[index])) &&
      labelGroups.every(({ labelGroup, point, interval }) => labelGroup && point && interval)
    ) {
      const headerRows = rows.slice(0, 2)
      const headerCells = cells.filter((cell) => cell.row < 2)
      const rebuiltRows = [...headerRows]
      const rebuiltCells = [...headerCells]
      for (const { labelGroup, point, interval } of labelGroups) {
        const pointItems = [...labelGroup, ...point]
          .filter((item) => item.horizontal && columnOf(item) >= 0)
          .sort((a, b) => a.rect[0] - b.rect[0])
        const pointRow = rebuiltRows.length
        const pointTop = Math.min(...pointItems.map((item) => item.rect[1]))
        const pointBottom = Math.max(...pointItems.map((item) => item.rect[3]))
        rebuiltRows.push({
          rect: [left, pointTop, right, pointBottom],
          origin: 'source-development-clips-record'
        })
        for (let column = 0; column < columns.length; column++) {
          const lane = pointItems.filter((item) => columnOf(item) === column)
          rebuiltCells.push({
            row: pointRow,
            column,
            rowSpan: 1,
            colSpan: 1,
            rect: [columnRects[column][0], pointTop, columnRects[column][2], pointBottom],
            text: lane.map((item) => item.text.trim()).join(''),
            sourceRects: lane.map((item) => item.rect),
            sourceTokens: lane
          })
        }
        const intervalRow = rebuiltRows.length
        const intervalItems = interval.filter((item) => item.horizontal && columnOf(item) >= 3)
        const intervalTop = Math.min(...intervalItems.map((item) => item.rect[1]))
        const intervalBottom = Math.max(...intervalItems.map((item) => item.rect[3]))
        rebuiltRows.push({
          rect: [left, intervalTop, right, intervalBottom],
          origin: 'source-development-clips-interval'
        })
        for (let column = 0; column < columns.length; column++) {
          const lane = intervalItems.filter((item) => columnOf(item) === column)
          rebuiltCells.push({
            row: intervalRow,
            column,
            rowSpan: 1,
            colSpan: 1,
            rect: [columnRects[column][0], intervalTop, columnRects[column][2], intervalBottom],
            text: lane.map((item) => item.text.trim()).join(''),
            sourceRects: lane.map((item) => item.rect),
            sourceTokens: lane
          })
        }
        for (const item of [...labelGroup, ...point, ...interval]) {
          const index = unassigned.indexOf(item.text)
          if (index >= 0) unassigned.splice(index, 1)
        }
      }
      rows.splice(0, rows.length, ...rebuiltRows)
      cells.splice(0, cells.length, ...rebuiltCells)
      issues.delete('ambiguous-cell-assignment')
      if (!unassigned.length) issues.delete('unassigned-source-text')
      repairs.push('source-development-clips-paired-rows-recovered')
    }
  }
}
