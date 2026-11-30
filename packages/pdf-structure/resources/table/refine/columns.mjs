// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { intersectionArea as intersect, rectArea as area } from '../../shared/geometry.mjs'
import { recoverSourceWideMathColumns } from './operations/columns.mjs'
import { inside } from '../geometry.mjs'
import { captionKind } from '../../shared/caption-kind.mjs'
import {
  recoverRepeatedIntervalGrid,
  recoverGradedCountGrid,
  recoverTreatmentScheduleGrid,
  recoverCenteredValueGrid
} from '../grids/record-grid.mjs'
import { recoverParenthesizedStubUnitCut } from '../grids/sectional-records.mjs'
import { wholeMeanDeviationColumnPlan } from '../headers/native-header-ownership.mjs'
import { recoverSampleQualifiedHeaderCuts } from '../source-records.mjs'

export function recoverDetectorBands(ctx) {
  const { objects, repairs, recordGrid, tableCrop, top, bottom, captions, left, right } = ctx

  const rows = []
  ctx.rows = rows
  // Remove duplicate row predictions by containment overlap, preserving the higher score.
  for (const row of objects
    .filter((o) => o.label === 'table row')
    .sort((a, b) => (b.score ?? 1) - (a.score ?? 1))) {
    if (
      rows.some((r) => intersect(row.rect, r.rect) / Math.min(area(row.rect), area(r.rect)) > 0.5)
    ) {
      repairs.push('duplicate-row-removed')
    } else rows.push({ ...row, origin: 'model' })
  }
  rows.sort((a, b) => a.rect[1] - b.rect[1])
  const columns = recordGrid
    ? recordGrid.columns.map((rect) => ({ rect }))
    : objects.filter((o) => o.label === 'table column').sort((a, b) => a.rect[0] - b.rect[0])
  ctx.columns = columns
  for (let i = columns.length - 1; i > 0; i--) {
    if (
      intersect(columns[i].rect, columns[i - 1].rect) /
        Math.min(area(columns[i].rect), area(columns[i - 1].rect)) >
      0.7
    ) {
      const drop = (columns[i].score ?? 1) > (columns[i - 1].score ?? 1) ? i - 1 : i
      columns.splice(drop, 1)
      repairs.push('duplicate-column-removed')
    }
  }
  if (!recordGrid)
    recoverSourceWideMathColumns(tableCrop.table, columns, ctx.pageItems, top, bottom, repairs)
  // Rotated continuations occasionally lose one narrow data column in the
  // structure prediction. A populated source cluster in a large model gap is
  // stronger evidence than the empty prediction on either side; insert one
  // source-bounded column and let the normal cell resolver handle its text.
  if (tableCrop.table.readingRotation === 90 || tableCrop.table.readingRotation === 270) {
    const source = ctx.pageItems.filter(
      (item) => item.horizontal && inside(tableCrop.table.cropRect, item)
    )
    for (let index = 0; index < columns.length - 1; index++) {
      const gapStart = columns[index].rect[2]
      const gapEnd = columns[index + 1].rect[0]
      if (gapEnd - gapStart < 1.8 * Math.max(...source.map((item) => item.height), 1)) continue
      const cluster = source.filter((item) => {
        const center = (item.rect[0] + item.rect[2]) / 2
        return center > gapStart && center < gapEnd && /\d/.test(item.text)
      })
      const baselines = new Set(cluster.map((item) => Math.round(item.baseline * 10) / 10))
      if (cluster.length < 4 || baselines.size < 3) continue
      const leftEdge = Math.min(...cluster.map((item) => item.rect[0])) - 1
      const rightEdge = Math.max(...cluster.map((item) => item.rect[2])) + 1
      if (leftEdge <= gapStart || rightEdge >= gapEnd) continue
      columns.splice(index + 1, 0, {
        rect: [leftEdge, top, rightEdge, bottom],
        score: 1,
        origin: 'source-rotated-continuation'
      })
      repairs.push('rotated-continuation-column-recovered')
      break
    }
  }
  // A captionless continuation may be the only rotated table on a page that
  // also contains upright prose. The detector sees the table after the page
  // is normalized, but its row predictions can merge adjacent source lines.
  // Rebuild row bands from repeated source baselines only for this explicit
  // rotated, dense, unmerged shape; ordinary tables retain model rows.
  if (
    (tableCrop.table.readingRotation === 90 || tableCrop.table.readingRotation === 270) &&
    !captions.some((c) => captionKind(c.lines[0]) === 'table') &&
    columns.length >= 6
  ) {
    const sourceLines = ctx.pageItems
      .filter(
        (item) =>
          item.horizontal &&
          inside(tableCrop.table.cropRect, item) &&
          item.rect[3] <= bottom + item.height * 0.1
      )
      .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])
    const groups = []
    for (const item of sourceLines) {
      const group = groups.at(-1)
      if (group && Math.abs(group[0].baseline - item.baseline) <= item.height * 0.35)
        group.push(item)
      else groups.push([item])
    }
    const numericGroups = groups.filter(
      (group) => group.filter((item) => /\d/.test(item.text)).length >= 2
    )
    if (
      groups.length >= 8 &&
      numericGroups.length >= 5 &&
      groups.every((group) => group.every((item) => item.rect[0] >= left && item.rect[2] <= right))
    ) {
      const centers = groups.map(
        (group) => group.reduce((sum, item) => sum + item.baseline, 0) / group.length
      )
      const boundaries = [
        Math.max(top, groups[0][0].rect[1] - groups[0][0].height * 0.35),
        ...centers.slice(1).map((center, index) => (centers[index] + center) / 2),
        Math.min(bottom, groups.at(-1).at(-1).rect[3] + groups.at(-1).at(-1).height * 0.35)
      ]
      rows.splice(
        0,
        rows.length,
        ...groups.map((_, index) => ({
          rect: [left, boundaries[index], right, boundaries[index + 1]],
          origin: 'source-rotated-continuation'
        }))
      )
      repairs.push('rotated-continuation-rows-recovered')
    }
  }
  // A single source header line ending in P can expose a displaced model
  // column (an empty duplicate plus a merged final data/P column). Require
  // complete repeated numeric records under the independently spaced labels.
  if (
    !recordGrid &&
    columns.length >= 4 &&
    captions.some((c) => captionKind(c.lines[0]) === 'table')
  ) {
    const pHeader = ctx.pageItems.find(
      (i) =>
        i.horizontal &&
        /^P(?:[- ]?value)?$/i.test(i.text.trim()) &&
        inside(tableCrop.table.cropRect, i) &&
        i.rect[1] < top + (bottom - top) * 0.15
    )
    if (pHeader) {
      const labels = ctx.pageItems
        .filter(
          (i) =>
            i.horizontal &&
            inside(tableCrop.table.cropRect, i) &&
            Math.abs(i.baseline - pHeader.baseline) < pHeader.height * 0.3
        )
        .sort((a, b) => a.rect[0] - b.rect[0])
      if (
        labels.length === columns.length &&
        labels.at(-1) === pHeader &&
        labels.every(
          (i, n) =>
            /\p{L}/u.test(i.text) && (!n || i.rect[0] - labels[n - 1].rect[2] > pHeader.height)
        )
      ) {
        const xs = [
          left,
          ...labels.slice(1).map((i, n) => (labels[n].rect[2] + i.rect[0]) / 2),
          right
        ]
        const sourceColumns = xs.slice(1).map((x, c) => [xs[c], top, x, bottom])
        const body = ctx.pageItems.filter(
          (i) => i.horizontal && inside(tableCrop.table.cropRect, i) && i.rect[1] > pHeader.rect[3]
        )
        const anchors = body.filter(
          (i) => inside(sourceColumns[1], i) && /^\d+(?:\.\d+)?\s*\(/.test(i.text)
        )
        if (
          anchors.length >= 3 &&
          anchors.every((anchor) =>
            sourceColumns
              .slice(2, -1)
              .every((col) =>
                body.some(
                  (i) =>
                    inside(col, i) &&
                    Math.abs(i.baseline - anchor.baseline) < anchor.height * 0.3 &&
                    /^\d/.test(i.text)
                )
              )
          ) &&
          !body.some((i) => i.rect[0] >= xs[1] && !sourceColumns.some((col) => inside(col, i))) &&
          labels.some((i, n) => !inside([columns[n].rect[0], top, columns[n].rect[2], bottom], i))
        ) {
          columns.splice(0, columns.length, ...sourceColumns.map((rect) => ({ rect })))
          repairs.push('source-comparison-columns-recovered')
        }
      }
    }
  }
}

export function separateLetteredNotes(ctx) {
  const { recordGrid, rows, captions, horizontalRules, tableCrop } = ctx

  // A detector can include the first line of a compact lettered note block.
  // Multiple raised markers below a closing native rule establish the boundary
  // independently of the prose wording; ordinary table rows do not qualify.

  if (
    !recordGrid &&
    rows.length >= 4 &&
    captions.some((c) => captionKind(c.lines[0]) === 'table')
  ) {
    ctx.letteredNoteBoundary = horizontalRules.find((rule) => {
      if (
        Math.abs(rule[0] - tableCrop.table.cropRect[0]) > 18 ||
        Math.abs(rule[2] - tableCrop.table.cropRect[2]) > 18 ||
        rule[1] > tableCrop.table.cropRect[3] ||
        tableCrop.table.cropRect[3] - rule[1] > 30
      )
        return false
      const below = ctx.pageItems.filter(
        (i) =>
          i.horizontal &&
          i.rect[0] >= rule[0] - 2 &&
          i.rect[2] <= rule[2] + 2 &&
          i.rect[1] > rule[1] &&
          i.rect[1] - rule[1] < 18
      )
      const prose = below.filter((i) => i.text.trim().split(/\s+/).length >= 4)
      const markers = below.filter(
        (i) =>
          /^[a-z]$/.test(i.text) &&
          prose.some(
            (p) =>
              p.height > i.height * 1.3 &&
              p.rect[0] > i.rect[2] &&
              p.rect[0] - i.rect[2] < p.height &&
              i.baseline < p.baseline &&
              p.baseline - i.baseline < p.height
          )
      )
      return (
        markers.length >= 2 &&
        markers.every((i) => Math.abs(i.baseline - markers[0].baseline) < 1) &&
        ctx.pageItems.filter(
          (i) =>
            i.horizontal &&
            /^[-−]?\d/.test(i.text) &&
            i.rect[0] >= rule[0] &&
            i.rect[2] <= rule[2] &&
            i.rect[3] <= rule[1] &&
            rule[1] - i.rect[3] < 24
        ).length >= 2
      )
    })?.[1]
    if (ctx.letteredNoteBoundary !== undefined) {
      const retained = rows
        .filter((row) => row.rect[1] < ctx.letteredNoteBoundary)
        .map((row) => ({
          ...row,
          rect: [...row.rect.slice(0, 3), Math.min(row.rect[3], ctx.letteredNoteBoundary)]
        }))
      rows.splice(0, rows.length, ...retained)
    }
  }
}

export function recoverSourceColumnLanes(ctx) {
  const { recordGrid, items, objects, left, right, columns, top, bottom, rows, repairs } = ctx

  // Recover a collapsed repeated header pair only when another pair establishes the
  // header pattern and every source record supports the same empty gutter.
  if (!recordGrid) {
    const headerItems = items.filter(
      (item) =>
        item.horizontal &&
        objects.some(
          (o) =>
            o.label === 'table column header' && inside([left, o.rect[1], right, o.rect[3]], item)
        )
    )
    const pairs = headerItems
      .filter((item) => /^No\.$/i.test(item.text.trim()) || /^[1-9]\d*$/.test(item.text.trim()))
      .flatMap((first) => {
        const second = headerItems.find(
          (item) =>
            (/^No\.$/i.test(first.text.trim())
              ? item.text.trim() === '%'
              : /^[1-9]\d*$/.test(item.text.trim()) &&
                Number(item.text) === Number(first.text) + 1) &&
            item.rect[0] > first.rect[2] &&
            Math.abs(item.baseline - first.baseline) < first.height * 0.35 &&
            !headerItems.some(
              (other) =>
                other !== first &&
                other !== item &&
                other.rect[0] > first.rect[2] &&
                other.rect[2] < item.rect[0] &&
                Math.abs(other.baseline - first.baseline) < first.height * 0.35
            )
        )
        return second ? [{ first, second, ordinal: second.text.trim() !== '%' }] : []
      })
    const boundaries = [
      left,
      ...columns.slice(1).map((c, i) => (columns[i].rect[2] + c.rect[0]) / 2),
      right
    ]
    const sourceColumn = (item) =>
      boundaries.findIndex(
        (x, i) => i < boundaries.length - 1 && inside([x, top, boundaries[i + 1], bottom], item)
      )
    for (const { first, second, ordinal } of pairs
      .slice()
      .sort((a, b) => sourceColumn(b.first) - sourceColumn(a.first))) {
      const column = sourceColumn(first)
      if (
        column < 0 ||
        sourceColumn(second) !== column ||
        (ordinal &&
          headerItems.filter(
            (item) =>
              sourceColumn(item) === column &&
              Math.abs(item.baseline - first.baseline) < first.height * 0.35
          ).length !== 2) ||
        !pairs.some(
          (pair) =>
            pair.first.text.trim() === first.text.trim() &&
            pair.second.text.trim() === second.text.trim() &&
            Math.abs(pair.first.baseline - first.baseline) < first.height * 0.35 &&
            sourceColumn(pair.first) >= 0 &&
            sourceColumn(pair.second) === sourceColumn(pair.first) + 1
        )
      )
        continue
      const split = (first.rect[2] + second.rect[0]) / 2
      const records = []
      for (const item of items
        .filter(
          (item) =>
            item.horizontal &&
            sourceColumn(item) === column &&
            item.baseline > first.baseline + first.height &&
            item.rect[1] < rows.at(-1)?.rect[3]
        )
        .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
        const record = records.find(
          (group) => Math.abs(group[0].baseline - item.baseline) < item.height * 0.35
        )
        if (record) record.push(item)
        else records.push([item])
      }
      if (
        records.length < 4 ||
        !records.every((group) => {
          if (group.some((item) => item.rect[0] < split && item.rect[2] > split)) return false
          const texts = [
            group.filter((item) => item.rect[2] <= split),
            group.filter((item) => item.rect[0] >= split)
          ].map((part) =>
            part
              .map((item) => item.text)
              .join(' ')
              .trim()
          )
          return ordinal
            ? texts.every((text) => /^(?:\d+(?:\.\d+)?|[–—−-])$/.test(text))
            : /^\d+$/.test(texts[0]) && /^(?:[<≤]\s*)?\d+(?:\.\d+)?%?$/.test(texts[1])
        })
      )
        continue
      const original = columns[column]
      columns.splice(
        column,
        1,
        { ...original, rect: [boundaries[column], original.rect[1], split, original.rect[3]] },
        { ...original, rect: [split, original.rect[1], boundaries[column + 1], original.rect[3]] }
      )
      repairs.push(ordinal ? 'repeated-ordinal-column-recovered' : 'count-percent-column-recovered')
    }
  }
}

export function reconcileColumnCuts(ctx) {
  const {
    tableCrop,
    items,
    captions,
    recordGrid,
    columns,
    left,
    top,
    right,
    bottom,
    objects,
    repairs,
    issues,
    externalCaptions,
    sourceRules,
    rows
  } = ctx

  const intervalGrid = recoverRepeatedIntervalGrid(tableCrop.table, items, captions, ctx.rules)
  ctx.intervalGrid = intervalGrid
  const gradedGrid = recoverGradedCountGrid(tableCrop.table, items, captions)
  ctx.gradedGrid = gradedGrid
  const scheduleGrid = recoverTreatmentScheduleGrid(tableCrop.table, items, captions)
  ctx.scheduleGrid = scheduleGrid
  const centeredGrid = recoverCenteredValueGrid(tableCrop.table, items, captions, ctx.rules)
  ctx.centeredGrid = centeredGrid
  const sourceGrid = intervalGrid ?? gradedGrid ?? scheduleGrid ?? centeredGrid
  ctx.sourceGrid = sourceGrid
  if (sourceGrid && !recordGrid?.completeSpans)
    columns.splice(0, columns.length, ...sourceGrid.columns)
  // A detached significance marker can be predicted as a whole extra column.
  // Require an empty child header, repeated percentage records to the left,
  // and a shared group underline; a labelled P/statistic column stays separate.
  for (let c = columns.length - 2; c > 1; c--) {
    const bounds = columns.map((column, i) => [
      i ? (columns[i - 1].rect[2] + column.rect[0]) / 2 : left,
      top,
      i + 1 < columns.length ? (column.rect[2] + columns[i + 1].rect[0]) / 2 : right,
      bottom
    ])
    const header = objects.find((o) => o.label === 'table column header')
    if (!header) continue
    const inHeader = (i) => inside([left, header.rect[1], right, header.rect[3]], i)
    if (items.some((i) => inside(bounds[c], i) && inHeader(i))) continue
    const markers = items.filter((i) => inside(bounds[c], i) && i.rect[1] >= header.rect[3])
    const percentages = items.filter((i) => inside(bounds[c - 1], i) && i.rect[1] >= header.rect[3])
    if (
      !markers.length ||
      markers.some((i) => !/^\*{1,3}$/.test(i.text.trim())) ||
      percentages.length < 4 ||
      percentages.some((i) => !/^\(\d+(?:\.\d+)?\)$/.test(i.text.trim())) ||
      !markers.every((i) =>
        percentages.some((p) => Math.abs(i.baseline - p.baseline) <= p.height * 0.4)
      ) ||
      !ctx.rules.some(
        (r) =>
          r[1] === r[3] &&
          r[1] <= header.rect[1] &&
          header.rect[1] - r[1] <= 24 &&
          r[0] <= bounds[c - 1][0] &&
          r[2] >= Math.max(...markers.map((i) => i.rect[2])) &&
          r[2] <= bounds[c + 1][0] + 2
      )
    )
      continue
    columns[c - 1].rect[2] = columns[c].rect[2]
    columns.splice(c, 1)
    repairs.push('footnote-only-column-joined')
  }
  // Large column overlaps remain an error, not a choice based on input order.
  for (let i = 1; i < columns.length; i++) {
    const a = columns[i - 1].rect,
      b = columns[i].rect
    if (a[2] - b[0] > Math.min(a[2] - a[0], b[2] - b[0]) * 0.25)
      issues.add('overlapping-predicted-columns')
  }
  const unitStubCut =
    externalCaptions.length &&
    recoverParenthesizedStubUnitCut(
      items,
      [left, ...columns.slice(1).map((c, i) => (columns[i].rect[2] + c.rect[0]) / 2), right],
      sourceRules,
      tableCrop.table.cropRect
    )
  if (unitStubCut) {
    columns[0].rect[2] = unitStubCut
    columns[1].rect[0] = unitStubCut
    repairs.push('source-comparison-columns-recovered')
  }
  const cuts = columns.slice(1).map((c, i) => (columns[i].rect[2] + c.rect[0]) / 2)
  ctx.cuts = cuts
  // Some parallel benchmark tables contain a complete numeric row as one
  // source run while the detector predicts fewer leaf columns than the
  // repeated metric sequence. Rebuild only a small deficit from repeated
  // numeric evidence, preserving the measured stub and crop boundaries.
  if (!recordGrid && externalCaptions.length && columns.length >= 8) {
    const numericToken = (value) => /^[<>≤≥−+-]?\d+(?:[.,]\d+)?%?$/.test(value)
    const counts = items
      .filter((item) => item.horizontal && item.rect[0] >= columns[0].rect[2] - 2)
      .map((item) => item.text.trim().split(/\s+/u).filter(numericToken).length)
      .filter((count) => count >= columns.length - 2)
    const frequencies = new Map(
      counts.map((count) => [count, counts.filter((n) => n === count).length])
    )
    const expected = [...frequencies.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0]
    if (
      expected &&
      expected > columns.length &&
      expected <= columns.length + 4 &&
      frequencies.get(expected) >= 3
    ) {
      const stubRight = columns[0].rect[2]
      const width = (right - stubRight) / expected
      columns.splice(
        0,
        columns.length,
        columns[0],
        ...Array.from({ length: expected }, (_, index) => ({
          rect: [stubRight + index * width, top, stubRight + (index + 1) * width, bottom],
          score: 1,
          origin: 'source-wide-numeric-column'
        }))
      )
      cuts.splice(0, cuts.length, ...columns.slice(1).map((column) => column.rect[0]))
      repairs.push('wide-numeric-columns-recovered')
      const firstRow = rows[0]
      const parentHeaders = items.filter(
        (item) =>
          item.horizontal &&
          firstRow &&
          item.rect[3] <= firstRow.rect[1] + 1 &&
          /(?:CLAP\s*\/\s*CLIP|IMAGEBIND)/iu.test(item.text)
      )
      if (firstRow && parentHeaders.length >= 2) {
        rows.unshift({
          rect: [
            left,
            Math.min(...parentHeaders.map((item) => item.rect[1])),
            right,
            Math.max(...parentHeaders.map((item) => item.rect[3]))
          ],
          origin: 'source-native-header'
        })
        firstRow.origin = 'source-native-header'
        const repeatedHeader = rows[2]
        if (
          repeatedHeader &&
          items.some((item) => /R@\d+/u.test(item.text) && inside(repeatedHeader.rect, item))
        )
          repeatedHeader.origin = 'source-native-header'
        repairs.push('wide-multilevel-header-recovered')
      }
    }
  }
}

export function resolveColumnOwnership(ctx) {
  const {
    columns,
    cuts,
    left,
    top,
    right,
    bottom,
    recordGrid,
    externalCaptions,
    tableCrop,
    originalPageItems,
    rows,
    objects,
    nativeRecordContext,
    repairs,
    items
  } = ctx

  const columnRects = columns.map((_, i) => [
    i ? cuts[i - 1] : left,
    top,
    i < cuts.length ? cuts[i] : right,
    bottom
  ])
  ctx.columnRects = columnRects
  const deviationColumnPlan =
    !recordGrid &&
    externalCaptions.length &&
    wholeMeanDeviationColumnPlan({
      table: tableCrop.table,
      items: originalPageItems,
      columnRects,
      rows,
      objects,
      rules: ctx.rules,
      nativeContext: nativeRecordContext
    })
  if (deviationColumnPlan) {
    columns.splice(
      deviationColumnPlan.start,
      columns.length - deviationColumnPlan.start,
      ...deviationColumnPlan.columns
    )
    cuts.splice(0, cuts.length, ...deviationColumnPlan.cuts.slice(1, -1))
    columnRects.splice(
      0,
      columnRects.length,
      ...deviationColumnPlan.cuts
        .slice(0, -1)
        .map((x, n) => [x, top, deviationColumnPlan.cuts[n + 1], bottom])
    )
    repairs.push('whole-source-deviation-columns-recovered')
  }
  const sampleHeaderBottom = Math.max(
    ...objects
      .filter((object) => object.label === 'table column header')
      .map((object) => object.rect[3])
  )
  const qualifiedCuts =
    externalCaptions.length &&
    recoverSampleQualifiedHeaderCuts(
      items,
      [left, ...cuts, right],
      top,
      Number.isFinite(sampleHeaderBottom) ? sampleHeaderBottom : rows[0]?.rect[1]
    )
  if (qualifiedCuts) {
    cuts.splice(0, cuts.length, ...qualifiedCuts.slice(1, -1))
    columnRects.forEach((rect, column) => {
      rect[0] = qualifiedCuts[column]
      rect[2] = qualifiedCuts[column + 1]
    })
    repairs.push('sample-qualified-header-cut-recovered')
  }
  const columnOf = (item) => columnRects.findIndex((c) => inside(c, item))
  ctx.columnOf = columnOf
  // Compact frequency tables may have only a count heading over the value
  // column. Its wrapped lines sit above the first predicted data row.
  if (columns.length === 2 && rows.length >= 4) {
    const heading = items
      .filter((i) => i.horizontal && columnOf(i) === 1 && i.rect[3] < rows[0].rect[1])
      .sort((a, b) => a.baseline - b.baseline)
    const body = items.filter((i) => columnOf(i) === 1 && i.rect[1] >= rows[0].rect[1])
    if (
      heading.length >= 1 &&
      heading.length <= 3 &&
      /^(?:Number of (?:patients|subjects|cases|participants|studies)|n\s*\(%\))$/i.test(
        heading.map((i) => i.text.trim()).join(' ')
      ) &&
      body.length >= 4 &&
      body.every((i) => /^\d+(?:\s*\(\d+(?:\.\d+)?%\)|%)$/.test(i.text.trim())) &&
      rows[0].rect[1] - heading[0].rect[1] <= heading[0].height * 4 &&
      ctx.rules.some(
        (r) =>
          r[1] === r[3] &&
          r[1] >= heading.at(-1).rect[3] &&
          r[1] <= rows[0].rect[1] &&
          r[0] <= columns[0].rect[0] + 2 &&
          r[2] >= columns[1].rect[2] - 2
      )
    ) {
      rows.unshift({
        rect: [left, heading[0].rect[1], right, heading.at(-1).rect[3]],
        origin: 'source-text'
      })
      repairs.push('count-heading-recovered')
    }
  }
}
