// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { union, inside } from '../geometry.mjs'
import { intersectionArea as intersect, rectArea as area } from '../../shared/geometry.mjs'
import { splitNativeMeasuredFields } from '../headers/native-header-grid.mjs'
import {
  repairInlineFragmentRows,
  separateCompleteScriptedRecord,
  proveNativeIntervalTerminalRecord
} from '../row-repair.mjs'
import { hasNativeFencedListContinuation } from './operations/rows.mjs'
import { hasHorizontalTableRuleBetween } from '../../shared/table-rules.mjs'
import { groupSourceRowsWithScripts } from '../source-records.mjs'
import { captionKind } from '../../shared/caption-kind.mjs'

export function recoverUnruledRows(ctx) {
  const { recordGrid, rows, repairs } = ctx

  ctx.recoveredIntervalParent = false
  ctx.recoveredNumericSections = false
  ctx.recoveredComparisonStatistics = false
  if (!recordGrid) {
    const bands = {}
    collectSourceBandEvidence(ctx, bands)
    recoverLeadingBands(ctx)
    recoverOverlappingBands(ctx, bands)
    recoverLinkedAndIntermediateBands(ctx)
    reconcileFirstSourceRow(ctx)
    recoverPairedSourceRows(ctx, bands)
    recoverPairedNumericBands(ctx, bands)
    collectNumericRecordLines(ctx, bands)
    recoverNumericRecordBands(ctx, bands)
    recoverReferenceAndIntervalBands(ctx, bands)
  } else {
    rows.splice(
      0,
      rows.length,
      ...recordGrid.rows.map((rect) => ({ rect, origin: 'source-record' }))
    )
    repairs.push('text-supported-study-records-recovered')
  }
}

function collectSourceBandEvidence(ctx, bands) {
  const {
    groups,
    rows,
    columns,
    externalCaptions,
    right,
    left,
    columnOf,
    top,
    items,
    repairs,
    columnRects,
    objects
  } = ctx

  // A full-width ruled band before the column headings is a table title.
  // Require its own two borders and an external table caption; a lone stub
  // label or prose above an uncaptioned grid is not sufficient.
  const title = groups.find((group) => {
    if (!rows.length || columns.length < 3 || !externalCaptions.length) return false
    const rect = union(group),
      height = Math.max(...group.map((i) => i.height))
    const fullRule = (from, to) =>
      ctx.rules.some(
        (r) =>
          r[1] === r[3] &&
          r[1] >= from &&
          r[1] <= to &&
          Math.min(right, r[2]) - Math.max(left, r[0]) >= (right - left) * 0.9
      )
    return (
      group.every((i) => columnOf(i) === 0 && /^[\p{L}\s–-]+$/u.test(i.text)) &&
      rect[3] < rows[0].rect[1] &&
      rows[0].rect[1] - rect[3] < height * 2 &&
      fullRule(Math.max(top, rect[1] - height), rect[1]) &&
      fullRule(rect[3], rows[0].rect[1]) &&
      new Set(items.filter((i) => inside(rows[0].rect, i) && /^\p{L}/u.test(i.text)).map(columnOf))
        .size >= 3
    )
  })
  if (title) {
    const rect = union(title)
    rows.unshift({ rect: [left, rect[1], right, rect[3]], origin: 'ruled-table-title' })
    repairs.push('ruled-table-title-recovered')
  }
  const numericGroup = (group, minimumValues = 2) => {
    const values = columnRects
      .slice(1)
      .map((_, column) =>
        group
          .filter((item) => columnOf(item) === column + 1)
          .map((item) => item.text)
          .join(' ')
          .trim()
      )
      .filter(Boolean)
    // Counts with percentages and significance/interval entries are records too.
    // Require two populated value columns and at least one actual number.
    return (
      values.length >= minimumValues &&
      values.some((text) => /\d/.test(text)) &&
      values.every((text) =>
        /^(?:NS|[–—−…-]|[<>≤≥−+-]?(?:\d|\.\d)[\d.,]*(?:\s*±\s*\d[\d.,]*)?(?:\s*\([\d.,/\s–−+%-]+\))?)$/i.test(
          text
        )
      )
    )
  }
  bands.numericGroup = numericGroup
  const sectionMarker = (item, group) =>
    /^[a-z*†‡]$/.test(item.text) &&
    group.some(
      (anchor) =>
        columnOf(anchor) === 0 &&
        anchor.text.length > 5 &&
        item.height < anchor.height * 0.8 &&
        anchor.baseline - item.baseline > anchor.height * 0.08 &&
        anchor.baseline - item.baseline < anchor.height * 0.5 &&
        Math.abs(item.rect[0] - anchor.rect[2]) <= anchor.height * 0.2
    )
  bands.sectionMarker = sectionMarker
  for (const group of [...groups]) {
    if (group.length !== 1 || !/^[a-z*†‡]$/.test(group[0].text)) continue
    const owner = groups.find(
      (g) =>
        g !== group &&
        sectionMarker(group[0], g) &&
        objects.some(
          (o) =>
            o.label === 'table projected row header' &&
            intersect(o.rect, union(g)) / area(union(g)) > 0.8
        )
    )
    if (owner) {
      owner.push(...group)
      groups.splice(groups.indexOf(group), 1)
    }
  }
  const sectionGroup = (group) =>
    group.every((item) => columnOf(item) === 0 || sectionMarker(item, group)) &&
    /^[\p{L}\s(),]+$/u.test(group.map((item) => item.text).join(' ')) &&
    group
      .map((item) => item.text)
      .join(' ')
      .split(/\s+/).length <= 4
  bands.sectionGroup = sectionGroup
  // A model row can straddle a longer section title and the first record
  // below it. Keep this recovery narrow: the title must occupy the stub,
  // be followed by several populated records, and use table-like copy.
  // This covers small two/three-column grids without treating a prose note
  // beneath a table as a section.
  const sourceSectionGroup = (group) => {
    if (
      !group.length ||
      columns.length < 2 ||
      columns.length > 3 ||
      !group.every((item) => columnOf(item) === 0) ||
      !/^[\p{L}\d][\p{L}\d\s(),:/+–−-]*$/u.test(
        group
          .map((item) => item.text)
          .join(' ')
          .trim()
      )
    )
      return false
    const text = group
      .map((item) => item.text)
      .join(' ')
      .trim()
    if (
      text.split(/\s+/).length > 8 ||
      /^(?:table|figure|note)\b/i.test(text) ||
      /[.!?]$/.test(text)
    )
      return false
    const index = groups.indexOf(group)
    const populated = (candidate) => {
      const occupied = new Set(candidate.map(columnOf).filter((column) => column >= 0))
      return occupied.has(0) && occupied.size >= 2
    }
    const following = groups
      .slice(index + 1, index + 6)
      .filter(
        (candidate) =>
          candidate[0] && candidate[0].baseline - group.at(-1).baseline <= group[0].height * 7
      )
    if (following.filter(populated).length < 2) return false
    const preceding = groups.slice(Math.max(0, index - 3), index)
    return (
      preceding.some(populated) || rows.some((row) => group.some((item) => inside(row.rect, item)))
    )
  }
  bands.sourceSectionGroup = sourceSectionGroup
  const groupedNumericTable =
    columns.length >= 4 &&
    groups.filter((group) => numericGroup(group)).length >= 6 &&
    groups.filter(
      (group, index) =>
        sectionGroup(group.filter((item) => columnOf(item) === 0)) &&
        group.every(
          (item) =>
            columnOf(item) === 0 ||
            (columnOf(item) === columns.length - 1 &&
              /^(?:NS|[<>≤≥]?\s*0?\.\d+)$/i.test(item.text.trim()))
        ) &&
        numericGroup(groups[index + 1] ?? [])
    ).length >= 3
  bands.groupedNumericTable = groupedNumericTable
}

function recoverLeadingBands(ctx) {
  const {
    items,
    rows,
    left,
    right,
    top,
    columns,
    columnRects,
    columnOf,
    repairs,
    externalCaptions,
    cuts
  } = ctx

  // A blank stub cell is common in treatment-group headers. The detector can
  // start at the first data row; recover the entire ruled header band, including
  // wrapped sample sizes, rather than requiring text in that empty stub.
  const leading = items.filter(
    (item) =>
      item.horizontal &&
      (item.rect[1] + item.rect[3]) / 2 < rows[0]?.rect[1] &&
      item.rect[2] > left &&
      item.rect[0] < right &&
      item.rect[3] >= top - item.height
  )
  const headingRun = (run) => /^(?:\p{L}|\d+\s*[-–]\s*\p{L})/u.test(run[0]?.text ?? '')
  if (leading.length && columns.length >= 3) {
    // An occupied stub and joined leaf titles are not a blank-stub header.
    // Use literal native gaps only when complete ruled records independently
    // establish every lane; a model cut through a word is not split evidence.
    const measuredLeading = measureLeadingBands(ctx, leading)
    const {
      centeredGroupParent,
      runs,
      parentColumns,
      parentBounds,
      headerColumns,
      ruledInterval,
      completeRuns,
      sparseParent,
      singleRuledHeading,
      intervalParent,
      bounds,
      ruled,
      displacedEmptyHeader,
      separateRuledHeading,
      firstBand
    } = classifyLeadingHeader(ctx, leading, measuredLeading, headingRun)
    if (
      centeredGroupParent &&
      leading.every(
        (i) =>
          runs[0].includes(i) ||
          (columnOf(i) >= 0 &&
            !parentColumns.includes(columnOf(i)) &&
            i.rect[1] >= parentBounds[3] &&
            rows[0].rect[1] - i.rect[1] < i.height)
      )
    ) {
      const peers = leading.filter((i) => !runs[0].includes(i))
      rows[0].rect[1] = Math.min(rows[0].rect[1], ...peers.map((i) => i.rect[1]))
      rows.unshift({
        rect: [left, parentBounds[1], right, parentBounds[3]],
        origin: 'source-text'
      })
      ctx.recoveredGroupColumns = parentColumns
      repairs.push('treatment-header-recovered')
    } else if (
      (headerColumns.length >= columns.length - 1 ||
        ruledInterval ||
        completeRuns ||
        sparseParent ||
        singleRuledHeading ||
        intervalParent) &&
      bounds[3] - bounds[1] <= Math.max(...leading.map((i) => i.height)) * 4 &&
      ((ruled(top - 2, bounds[1]) &&
        (ruled(bounds[3], rows[0].rect[1] + 2) || displacedEmptyHeader)) ||
        (externalCaptions.length > 0 &&
          bounds[1] - top < Math.max(...leading.map((i) => i.height)) * 2 &&
          rows[0].rect[1] - bounds[3] < Math.max(...leading.map((i) => i.height)) * 2))
    ) {
      const firstItems = items.filter((i) => inside(rows[0].rect, i))
      // Model row padding can begin above a native header divider. A full
      // horizontal rule between the header and every first-record baseline
      // still separates those owners, even when font boxes straddle it.
      const nativeHeaderDivider =
        firstItems.length > 0 &&
        firstItems.every((item) => item.horizontal && Number.isFinite(item.baseline)) &&
        ctx.rules.some(
          (rule) =>
            rule[1] === rule[3] &&
            rule[1] > bounds[3] &&
            rule[1] < Math.min(...firstItems.map((item) => item.baseline)) &&
            rule[0] <= Math.min(...[...leading, ...firstItems].map((item) => item.rect[0])) &&
            rule[2] >= Math.max(...[...leading, ...firstItems].map((item) => item.rect[2]))
        )
      if (
        !intervalParent &&
        !separateRuledHeading &&
        !nativeHeaderDivider &&
        (firstItems.every((i) => columnOf(i) > 0 && /^(?:[()\dnN=¼§\s.,]|Group)/.test(i.text)) ||
          columnRects.filter((_, column) => {
            if (column === 0) return false
            const columnItems = firstItems
              .filter((i) => columnOf(i) === column)
              .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])
            const text = columnItems
              .map((i) => i.text)
              .join(' ')
              .trim()
            // Statistical P values are data even though their first token is a letter.
            return (
              columnItems.some((i) => /^\p{L}/u.test(i.text)) &&
              !/^P\s*(?:[<=>≤≥]|ns\b)/i.test(text)
            )
          }).length >= 2) &&
        !ctx.rules.some(
          (r) =>
            r[1] === r[3] &&
            r[1] > bounds[3] &&
            r[1] < rows[0].rect[1] + (firstBand.some((i) => /^\d+%$/.test(i.text.trim())) ? 1 : 0)
        )
      )
        rows[0].rect[1] = bounds[1]
      else
        rows.unshift({
          rect: [left, bounds[1], right, bounds[3]],
          origin: ruledInterval ? 'source-ruled-interval-header' : 'source-text'
        })
      ctx.recoveredIntervalParent = intervalParent
      repairs.push('treatment-header-recovered')
      // Complete native header leaves already occupy every predicted column.
      // A proximity run crossing their cut does not establish a blank stub.
      const completeExistingHeader =
        headerColumns.length === columns.length &&
        leading.every(
          (item) =>
            columnRects.filter((rect) => item.rect[0] >= rect[0] && item.rect[2] <= rect[2])
              .length === 1
        )
      if (completeRuns && !completeExistingHeader)
        ctx.recoveredHeaderCuts = cuts.map((cut, index) => {
          const run = runs.find((r) => r[0].rect[0] < cut && r.at(-1).rect[2] > cut)
          if (!run) return cut
          // There is one run per value column and a blank stub. Boundary i
          // precedes run i; moving it after that run shifts its whole label
          // into the preceding cell and can even invert the next cell.
          return index
            ? (runs[index - 1].at(-1).rect[2] + runs[index][0].rect[0]) / 2
            : Math.min(cut, runs[0][0].rect[0])
        })
    }
  }
}

function measureLeadingBands(ctx, leading) {
  const { rows, columnRects, columnOf, items, columns, sourceRules, observedRuns, groups } = ctx

  const valid = (i) =>
    i.horizontal &&
    Number.isFinite(i.height) &&
    i.height > 0 &&
    Number.isFinite(i.baseline) &&
    i.rect?.length === 4 &&
    i.rect.every(Number.isFinite) &&
    i.rect[2] > i.rect[0] &&
    i.rect[3] > i.rect[1]
  if (
    rows.length < 3 ||
    !leading.every(valid) ||
    [...columnRects, ...rows.map((r) => r.rect)].some(
      (r) => r.length !== 4 || !r.every(Number.isFinite) || r[2] <= r[0] || r[3] <= r[1]
    ) ||
    !leading.some((i) => columnOf(i) === 0)
  )
    return
  const h = leading[0].height
  if (
    leading.some(
      (i) =>
        Math.abs(i.baseline - leading[0].baseline) > h * 0.15 || Math.abs(i.height - h) > h * 0.1
    )
  )
    return
  const records = rows.map((row) => items.filter((i) => inside(row.rect, i)))
  if (
    records.some(
      (record) =>
        record.length !== columns.length ||
        !record.every(valid) ||
        record.some(
          (i) =>
            Math.abs(i.baseline - record[0].baseline) > h * 0.15 || Math.abs(i.height - h) > h * 0.1
        ) ||
        columnRects.some((_, c) => record.filter((i) => columnOf(i) === c).length !== 1)
    )
  )
    return
  const lanes = columnRects.map((_, c) => records.map((r) => r.find((i) => columnOf(i) === c)))
  if (lanes.slice(1).some((lane) => lane.some((i) => !/^[−+-]?\d+(?:\.\d+)?$/.test(i.text)))) return
  const gutters = lanes
    .slice(1)
    .map((lane, c) => [
      Math.max(...lanes[c].map((i) => i.rect[2])),
      Math.min(...lane.map((i) => i.rect[0]))
    ])
  if (gutters.some(([a, b]) => b - a < h * 0.3)) return
  const bounds = union([...leading, ...records.flat()])
  const ruledBetween = (a, b) =>
    sourceRules.some(
      (r) =>
        r.length === 4 &&
        r.every(Number.isFinite) &&
        r[2] > r[0] &&
        r[1] === r[3] &&
        r[1] >= a &&
        r[1] <= b &&
        r[0] <= bounds[0] &&
        r[2] >= bounds[2]
    )
  if (
    !ruledBetween(
      Math.max(...leading.map((i) => i.rect[3])),
      Math.min(...records[0].map((i) => i.rect[1]))
    ) ||
    records.some(
      (record, n) =>
        !ruledBetween(
          Math.max(...record.map((i) => i.rect[3])),
          n + 1 < records.length ? Math.min(...records[n + 1].map((i) => i.rect[1])) : bounds[3] + h
        )
    )
  )
    return
  const replacements = new Map()
  for (const item of leading) {
    const crossed = gutters.filter(([a, b]) => item.rect[0] < a && item.rect[2] > b)
    if (!crossed.length) continue
    const matches = observedRuns.filter(
      (r) =>
        r.text === item.text &&
        r.rect?.length === 4 &&
        r.rect.every((v, n) => Number.isFinite(v) && Math.abs(v - item.rect[n]) < 0.02)
    )
    if (matches.length !== 1) return
    const run = matches[0]
    if (
      !Number.isFinite(run.height) ||
      run.height <= 0 ||
      !Number.isFinite(run.baseline) ||
      Math.abs(run.height - item.height) > 0.02 ||
      Math.abs(run.baseline - item.baseline) > 0.02 ||
      !Array.isArray(run.glyphRuns) ||
      !run.glyphRuns.length ||
      run.glyphRuns.some((r) => !Number.isInteger(r) || r < 0) ||
      !Array.isArray(run.literalGlyphs) ||
      run.literalGlyphs.some((g) => typeof g !== 'string') ||
      !Array.isArray(run.gaps) ||
      run.gaps.some(
        (g, n) =>
          !Number.isFinite(g.left) ||
          !Number.isFinite(g.right) ||
          g.right <= g.left ||
          g.left < item.rect[0] ||
          g.right > item.rect[2] ||
          !Number.isInteger(g.index) ||
          g.index <= 0 ||
          g.index >= run.glyphRuns.length ||
          (n && (g.index <= run.gaps[n - 1].index || g.left < run.gaps[n - 1].right))
      )
    )
      return
    const gaps = run.gaps.filter((g) => g.right - g.left >= h * 0.3)
    if (
      gaps.length !== crossed.length ||
      crossed.some(([a, b]) => gaps.filter((g) => g.left >= a && g.right <= b).length !== 1)
    )
      return
    // This stricter lane proof permits a 0.3-em gap rather than the
    // standalone helper's 0.4-em threshold.
    const parts = splitNativeMeasuredFields(item, observedRuns, h * 0.75)
    if (!parts || parts.length !== crossed.length + 1 || !parts.every(valid)) return
    replacements.set(item, parts)
  }
  if (!replacements.size) return
  const parts = leading.flatMap((i) => replacements.get(i) ?? [i])
  if (
    parts.length !== columns.length ||
    columnRects.some((_, c) => parts.filter((i) => columnOf(i) === c).length !== 1)
  )
    return
  for (const collection of [items, leading, ...groups]) {
    for (let n = collection.length - 1; n >= 0; n--) {
      const replacement = replacements.get(collection[n])
      if (replacement) collection.splice(n, 1, ...replacement)
    }
  }
  return true
}

function classifyLeadingHeader(ctx, leading, measuredLeading, headingRun) {
  const { columns, items, rows, objects, sourceRules, right, left, columnOf, columnRects, top } =
    ctx

  const bounds = union(leading)
  const runs = []
  for (const i of leading
    .filter((i) => Math.abs(i.baseline - leading[0].baseline) < i.height * 0.4)
    .sort((a, b) => a.rect[0] - b.rect[0])) {
    const last = runs.at(-1)
    if (last && i.rect[0] - last.at(-1).rect[2] < i.height * 0.7) last.push(i)
    else runs.push([i])
  }
  const completeRuns =
    !measuredLeading &&
    runs.length === columns.length - 1 &&
    runs.every((run) => /^\p{L}/u.test(run[0].text))
  const firstBand = items.filter((i) => inside(rows[0].rect, i))
  // Percentage-prefixed interval labels are headings, not numeric records.
  // Require two populated child columns under the label and model header evidence.
  const intervalParent =
    objects.some(
      (o) =>
        o.label === 'table column header' &&
        (intersect(o.rect, rows[0].rect) > 0 || intersect(o.rect, bounds) > 0)
    ) &&
    runs.every((run) =>
      /^(?:\p{L}|\d+(?:\.\d+)?%\s*CI\b)/u.test(run.map((i) => i.text).join(' '))
    ) &&
    runs.some((run) => {
      if (!/^\d+(?:\.\d+)?%\s*CI\b/.test(run.map((i) => i.text).join(' '))) return false
      const textRect = union(run)
      // A short centered parent can be narrower than both child labels.
      // Its source underline establishes the actual group width.
      const underline = sourceRules.find(
        (r) =>
          r[1] === r[3] &&
          r[1] >= textRect[3] &&
          r[1] <= rows[0].rect[1] &&
          r[0] <= textRect[0] &&
          r[2] >= textRect[2] &&
          r[2] - r[0] < (right - left) * 0.6
      )
      const rect = underline ?? textRect
      return (
        new Set(
          firstBand
            .filter(
              (i) =>
                /^\p{L}/u.test(i.text) &&
                i.rect[0] >= rect[0] - i.height &&
                i.rect[2] <= rect[2] + i.height
            )
            .map(columnOf)
        ).size >= 2
      )
    })
  const parentBounds = runs[0]?.length ? union(runs[0]) : bounds
  const parentColumns = columnRects.flatMap((r, n) =>
    Math.min(r[2], parentBounds[2]) - Math.max(r[0], parentBounds[0]) >
    parentBounds[3] - parentBounds[1]
      ? [n]
      : []
  )
  const parentChildren = parentColumns.map(
    (c) =>
      firstBand
        .filter((i) => columnOf(i) === c && /^[\p{L}][\p{L}\s-]*$/u.test(i.text))
        .sort((a, b) => a.baseline - b.baseline)[0]
  )
  const centeredGroupParent =
    runs.length === 1 &&
    runs[0].length === 1 &&
    /\bgroups?$/i.test(leading[0].text.trim()) &&
    parentColumns.length === 2 &&
    parentColumns[0] > 0 &&
    parentColumns[1] === parentColumns[0] + 1 &&
    parentChildren.every(Boolean) &&
    Math.abs(parentChildren[0].baseline - parentChildren[1].baseline) < leading[0].height * 0.2 &&
    parentChildren.every(
      (i) => i.baseline > parentBounds[3] && i.baseline - parentBounds[3] < leading[0].height * 4
    ) &&
    Math.abs(
      union(parentChildren)[0] + union(parentChildren)[2] - parentBounds[0] - parentBounds[2]
    ) < leading[0].height &&
    objects.some(
      (o) => o.label === 'table column header' && parentChildren.every((i) => inside(o.rect, i))
    )
  // A lone parent or the first line of a wrapped parent can sit above all
  // predicted rows. Its own underline and model header evidence distinguish
  // it from prose or an uncaptured data record.
  const singleRuledHeading =
    runs.length === 1 &&
    /^\p{L}/u.test(runs[0][0].text) &&
    objects.some((o) => o.label === 'table column header' && intersect(o.rect, rows[0].rect) > 0) &&
    sourceRules.find((rule) => {
      if (
        rule[1] !== rule[3] ||
        rule[1] < bounds[3] ||
        rule[1] > rows[0].rect[3] ||
        rule[0] > bounds[0] + 1 ||
        rule[2] < bounds[2] - 1 ||
        rule[2] - rule[0] >= (right - left) * 0.8
      )
        return false
      const children = firstBand.filter((i) => i.rect[0] >= rule[0] - 1 && i.rect[2] <= rule[2] + 1)
      return (
        children.length &&
        (new Set(children.map(columnOf)).size >= 2 ||
          (children.some((i) => Math.abs(i.rect[0] - bounds[0]) <= i.height * 0.3) &&
            objects.some(
              (o) =>
                o.label === 'table spanning cell' &&
                inside(o.rect, children[0]) &&
                columnRects.filter((c) => intersect(c, o.rect) / area(o.rect) > 0.2).length >= 2
            )))
      )
    })
  const separateRuledHeading =
    singleRuledHeading && singleRuledHeading[1] <= Math.min(...firstBand.map((i) => i.rect[1])) + 1
  const sparseParent =
    runs.length >= 2 &&
    runs.every(headingRun) &&
    firstBand.length &&
    firstBand.every(
      (i) =>
        !/^\d/.test(i.text.trim()) ||
        /\)/.test(i.text) ||
        (/^\d+%$/.test(i.text.trim()) &&
          firstBand.some(
            (other) =>
              other.text.trim() === 'CI' &&
              Math.abs(other.baseline - i.baseline) < i.height * 0.35 &&
              other.rect[0] >= i.rect[2] &&
              other.rect[0] - i.rect[2] < i.height * 0.5
          ))
    ) &&
    new Set(firstBand.filter((i) => /\p{L}/u.test(i.text)).map(columnOf)).size >= 2
  const headerColumns = columnRects.filter((_, c) => {
    const first = leading
      .filter((i) => columnOf(i) === c)
      .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])[0]
    return first && /^\p{L}/u.test(first.text)
  })
  const ruled = (y0, y1) =>
    ctx.rules
      .filter((r) => r[1] === r[3] && r[1] >= y0 && r[1] <= y1)
      .some(
        (r) =>
          ctx.rules
            .filter((s) => s[1] === s[3] && Math.abs(s[1] - r[1]) < 1)
            .reduce(
              (sum, s) => sum + Math.max(0, Math.min(right, s[2]) - Math.max(left, s[0])),
              0
            ) >=
          (right - left) * 0.9
      )
  // A displaced header prediction may start below all wrapped header text.
  // Its lower rule can sit inside the empty predicted band, rather than
  // above it. Require every column, model-header support and no owned data.
  const displacedEmptyHeader =
    headerColumns.length === columns.length &&
    firstBand.length === 0 &&
    objects.some(
      (o) =>
        o.label === 'table column header' &&
        intersect(o.rect, rows[0].rect) / area(rows[0].rect) > 0.5
    ) &&
    ruled(bounds[3], rows[0].rect[3])
  // A fully ruled regression header can be absent from all model rows.
  // Its interval heading owns two numeric columns, leaving an empty stub.
  const ruledInterval =
    runs.length >= 3 &&
    runs.length === columns.length - 2 &&
    runs.every((run) => /^(?:\p{L}|\d+%\s*CI\b)/u.test(run.map((i) => i.text).join(' '))) &&
    runs.some((run) => /^\d+%\s*CI\b/.test(run.map((i) => i.text).join(' '))) &&
    columnRects.slice(1).every((_, c) =>
      /^[−-]?\d+(?:\.\d+)?$/.test(
        firstBand
          .filter((i) => columnOf(i) === c + 1)
          .map((i) => i.text)
          .join('')
          .trim()
      )
    ) &&
    new Set(firstBand.map(columnOf)).size === columns.length &&
    ruled(top - 2, bounds[1]) &&
    ruled(bounds[3], rows[0].rect[1] + 2)
  return {
    centeredGroupParent,
    runs,
    parentColumns,
    parentBounds,
    headerColumns,
    ruledInterval,
    completeRuns,
    sparseParent,
    singleRuledHeading,
    intervalParent,
    bounds,
    ruled,
    displacedEmptyHeader,
    separateRuledHeading,
    firstBand
  }
}

function recoverOverlappingBands(ctx, bands) {
  const {
    rows,
    groups,
    items,
    left,
    right,
    repairs,
    columns,
    columnOf,
    columnRects,
    objects,
    top,
    bottom,
    tableCrop,
    originalPageItems,
    captions,
    nativeRecordContext,
    rulePaintBounds,
    issues
  } = ctx
  const { sourceSectionGroup, sectionMarker, groupedNumericTable, sectionGroup, numericGroup } =
    bands

  repairInlineFragmentRows({ rows, groups, items, left, right, repairs })
  for (const group of groups) {
    rows.sort((a, b) => a.rect[1] - b.rect[1])
    if (group.every((item) => /^\([−-]?\d.*[–−-].*\)$/.test(item.text.trim()))) continue
    const sourceSection = sourceSectionGroup(group)
    if (
      !rows.length ||
      !columns.length ||
      group.some(
        (item) =>
          !sectionMarker(item, group) &&
          item.height >= Math.max(...group.map((i) => i.height)) * 0.8 &&
          rows.some((r) => inside([left, r.rect[1], right, r.rect[3]], item)) &&
          !sourceSection
      )
    )
      continue
    const cols = new Set(group.map(columnOf).filter((c) => c >= 0))
    const rect = union(group)
    // Repeated subrow labels plus complete numeric values can establish a
    // final record even when the detector cropped off the closing rule.
    const {
      parentHeader,
      sparseCategoryRecord,
      finalStatistic,
      projectedSection,
      numberedSection,
      terminalSectionStatistic,
      finalSubrecord,
      denseSubrecord
    } = classifySourceBand(ctx, rect, cols, group, groupedNumericTable, sectionGroup, numericGroup)
    if (rect[0] < left || rect[2] > right || rect[1] < top || rect[3] > bottom) continue
    if (!parentHeader && !sparseCategoryRecord) {
      const sparseColumns = cols.size < Math.max(2, Math.ceil(columns.length / 2))
      const sectionOrStatistic =
        finalStatistic || projectedSection || numberedSection || terminalSectionStatistic
      if (sparseColumns && !sectionOrStatistic) {
        const betweenNumericRecords =
          groupedNumericTable &&
          sectionGroup(group) &&
          numericGroup(groups[groups.indexOf(group) - 1] ?? [], 1) &&
          numericGroup(groups[groups.indexOf(group) + 1] ?? [])
        if (!betweenNumericRecords) continue
      }
      if (!cols.has(0) && !finalSubrecord && !denseSubrecord) {
        const terminalRule =
          rect[1] >= rows.at(-1).rect[1] &&
          ctx.rules.some(
            (r) =>
              r[1] === r[3] &&
              r[1] >= rect[3] &&
              r[1] - rect[3] <= Math.max(...group.map((i) => i.height)) * 2
          )
        if (!terminalRule) continue
      }
    }
    const overlapping = rows.filter(
      (r) => Math.min(r.rect[3], rect[3]) - Math.max(r.rect[1], rect[1]) > 0
    )
    if (
      sourceSection &&
      overlapping.length &&
      overlapping.every((row) =>
        items
          .filter((item) => inside(row.rect, item) && !group.includes(item))
          .every((item) => item.rect[3] <= rect[1] || item.rect[1] >= rect[3])
      )
    ) {
      for (const row of overlapping) {
        if (row.rect[1] < rect[1]) row.rect[3] = rect[1]
        else row.rect[1] = rect[3]
      }
      rows.push({ rect: [left, rect[1], right, rect[3]], origin: 'source-text', section: true })
      repairs.push('text-supported-section-row-recovered')
      continue
    }
    // A missing record can touch the ink box of both neighboring predicted
    // rows while its text centers lie in their gap. Separate only complete
    // labelled numeric records; wrapped prose/intervals keep their parent row.
    const {
      columnText,
      sequentialRecord,
      compactCountRecord,
      unavailableCountRecord,
      replaceEmptyNeighbor,
      emptyOverlapping,
      completeSignificanceRecord
    } = classifyOverlappingRecords(ctx, group, overlapping)
    if (
      overlapping.length &&
      (columnText[0] || denseSubrecord) &&
      (sequentialRecord ||
        compactCountRecord ||
        unavailableCountRecord ||
        columnText.slice(1).filter((s) => /^[<>≤≥−+-]?\s*\d[\d\s.,()%±*–−+\-/]*$/.test(s)).length >=
          2) &&
      overlapping.every((row) => {
        const owned = items.filter(
          (i) => !group.includes(i) && inside([left, row.rect[1], right, row.rect[3]], i)
        )
        return (
          (replaceEmptyNeighbor && emptyOverlapping.includes(row)) ||
          (completeSignificanceRecord && emptyOverlapping.includes(row)) ||
          (owned.length &&
            (columns.length >= 4 ||
              new Set(owned.map(columnOf)).size >= 2 ||
              (unavailableCountRecord &&
                owned.length === 1 &&
                columnOf(owned[0]) === 0 &&
                /,\s*n$/.test(owned[0].text) &&
                owned[0].rect[1] > rect[3])) &&
            owned.every(
              (i) =>
                Math.abs(i.baseline - group[0].baseline) > Math.max(i.height, group[0].height) * 0.6
            ))
        )
      })
    ) {
      const center = (rect[1] + rect[3]) / 2
      for (const row of emptyOverlapping) rows.splice(rows.indexOf(row), 1)
      for (const row of overlapping) {
        const owned = items.filter(
          (i) => !group.includes(i) && inside([left, row.rect[1], right, row.rect[3]], i)
        )
        if (!owned.length) continue
        if (owned.every((i) => i.baseline < group[0].baseline))
          row.rect[3] = (Math.max(...owned.map((i) => (i.rect[1] + i.rect[3]) / 2)) + center) / 2
        else if (owned.every((i) => i.baseline > group[0].baseline))
          row.rect[1] = (Math.min(...owned.map((i) => (i.rect[1] + i.rect[3]) / 2)) + center) / 2
      }
      rows.push({ rect: [left, rect[1], right, rect[3]], origin: 'source-text' })
      repairs.push('interstitial-record-recovered')
      continue
    }
    if (
      overlapping.length &&
      (numberedSection || ((groupedNumericTable || projectedSection) && sectionGroup(group))) &&
      overlapping.every((row) =>
        items
          .filter((item) => inside(row.rect, item) && !group.includes(item))
          .every((item) => item.rect[3] <= rect[1] || item.rect[1] >= rect[3])
      )
    ) {
      for (const row of overlapping) {
        if (row.rect[1] < rect[1]) row.rect[3] = rect[1]
        else row.rect[1] = rect[3]
      }
      rows.push({
        rect: [left, rect[1], right, rect[3]],
        origin: 'source-text',
        ...(numberedSection ? { section: true } : {})
      })
      repairs.push('text-supported-section-row-recovered')
      continue
    }
    const completeScriptedBoundary =
      overlapping.length === 1 && overlapping[0] === rows.at(-1)
        ? separateCompleteScriptedRecord({
            row: overlapping[0],
            group,
            items,
            columnRects,
            objects
          })
        : undefined
    if (
      overlapping.length === 1 &&
      overlapping[0] === rows.at(-1) &&
      rect[3] > overlapping[0].rect[3] &&
      (finalStatistic || cols.size >= Math.max(2, Math.ceil(columns.length / 2))) &&
      items.some((item) => inside(overlapping[0].rect, item)) &&
      (completeScriptedBoundary !== undefined ||
        items
          .filter((item) => inside(overlapping[0].rect, item))
          .every((item) => item.rect[3] < rect[1])) &&
      (ctx.rules.some(
        (r) =>
          r[1] === r[3] &&
          r[1] >= rect[3] &&
          r[1] - rect[3] <= Math.max(...group.map((i) => i.height)) * 2
      ) ||
        proveNativeIntervalTerminalRecord({
          table: tableCrop.table,
          group,
          groups,
          inventory: originalPageItems,
          rows,
          columns: columnRects,
          objects,
          captions,
          rules: ctx.rules,
          context: nativeRecordContext,
          rulePaintBounds
        }))
    ) {
      if (hasNativeFencedListContinuation(group, items, overlapping[0], columnRects, ctx.rules)) {
        issues.add('native-table-structure-ambiguous')
        continue
      }
      const previousEnd = Math.max(
        ...items.filter((item) => inside(overlapping[0].rect, item)).map((item) => item.rect[3])
      )
      overlapping[0].rect[3] = completeScriptedBoundary ?? (previousEnd + rect[1]) / 2
      rows.push({
        rect: [left, completeScriptedBoundary ?? rect[1], right, rect[3]],
        origin: 'source-text'
      })
      repairs.push('final-record-recovered')
      continue
    }
    if (overlapping.length) {
      // An empty predicted band can end just before the actual text centers.
      // Realign only that one intersecting band, never a populated row or an
      // isolated note. The multi-column evidence and crop bounds above still apply.
      if (
        overlapping.length === 1 &&
        !items.some(
          (item) =>
            inside([left, overlapping[0].rect[1], right, overlapping[0].rect[3]], item) &&
            (!group.includes(item) || item.height >= Math.max(...group.map((i) => i.height)) * 0.8)
        )
      ) {
        overlapping[0].rect = [left, rect[1], right, rect[3]]
        repairs.push('text-supported-row-realigned')
      }
      continue
    }
    rows.push({ rect: [left, rect[1], right, rect[3]], origin: 'source-text' })
    repairs.push('text-supported-row-recovered')
  }
}

function classifySourceBand(
  ctx,
  rect,
  cols,
  group,
  groupedNumericTable,
  sectionGroup,
  numericGroup
) {
  const { rows, columns, columnRects, columnOf, items, objects, groups, right, left } = ctx

  const finalSubrecord =
    rect[1] >= rows[0].rect[3] &&
    !cols.has(0) &&
    cols.has(1) &&
    columns.length >= 4 &&
    columnRects.slice(2).every((_, c) =>
      /^[<>≤≥−+-]?\d[\d\s.,()%±*–−+\-/]*$/.test(
        group
          .filter((i) => columnOf(i) === c + 2)
          .map((i) => i.text)
          .join(' ')
          .trim()
      )
    ) &&
    group
      .filter((i) => columnOf(i) === 1)
      .every(
        (label) =>
          /^\p{L}/u.test(label.text) &&
          items.filter(
            (i) => columnOf(i) === 1 && i.text === label.text && i.baseline < label.baseline
          ).length >= 3
      )
  const parentHeader =
    cols.size >= 1 &&
    group.every((item) => /^\p{L}/u.test(item.text)) &&
    rect[3] < rows[0].rect[1] &&
    rows[0].rect[1] - rect[3] <= Math.max(...group.map((i) => i.height)) * 2 &&
    objects.some((o) => o.label === 'table column header' && intersect(o.rect, rows[0].rect) > 0) &&
    ctx.rules.some(
      (r) =>
        r[1] === r[3] &&
        r[1] > rect[3] &&
        r[1] < rows[0].rect[1] &&
        group.some((item) => item.rect[0] >= r[0] - 1 && item.rect[2] <= r[2] + 1)
    )
  const statisticLabel = (g) =>
    /^[A-Z][A-Z\d]{1,6}\s*\([a-z\s]+\)$/.test(
      g
        .filter((i) => columnOf(i) === 0)
        .map((i) => i.text)
        .join(' ')
    )
  const prior = groups[groups.indexOf(group) - 1] ?? []
  const finalStatistic =
    columns.length >= 7 &&
    statisticLabel(group) &&
    statisticLabel(prior) &&
    group.filter((i) => columnOf(i) > 0).length >= 3 &&
    group.filter((i) => columnOf(i) > 0).every((i) => /^\d+\.\d+$/.test(i.text.trim())) &&
    JSON.stringify(group.map(columnOf)) === JSON.stringify(prior.map(columnOf)) &&
    rect[1] >= union(prior)[3] &&
    rect[1] - union(prior)[3] <= group[0].height &&
    ctx.rules.some(
      (r) =>
        r[1] === r[3] &&
        r[1] >= rect[3] &&
        r[1] - rect[3] <= group[0].height * 2 &&
        Math.min(right, r[2]) - Math.max(left, r[0]) >= (right - left) * 0.9
    )
  const denseSubrecord =
    columns.length >= 8 &&
    cols.has(2) &&
    group.some((i) => columnOf(i) === 2 && /\p{L}/u.test(i.text)) &&
    new Set(group.filter((i) => columnOf(i) >= 3 && /^\d+$/.test(i.text.trim())).map(columnOf))
      .size ===
      columns.length - 3
  // Sparse categorical sections can place one count cell in the center of
  // each treatment group. Their three occupied columns are intentional even
  // though the remaining table columns are empty.
  const sparseCategoryRecord =
    columns.length >= 8 &&
    cols.size === 3 &&
    cols.has(0) &&
    group.some((item) => columnOf(item) === 0 && /^\p{L}/u.test(item.text.trim())) &&
    group
      .filter((item) => columnOf(item) > 0)
      .every((item) => /^[<>≤≥−+-]?\s*\d[\d.,()%±*–−+\-/\s]*$/.test(item.text.trim())) &&
    groups.filter((candidate) => {
      const candidateColumns = new Set(candidate.map(columnOf).filter((column) => column >= 0))
      return (
        candidateColumns.size === 3 &&
        candidateColumns.has(0) &&
        candidate.some((item) => columnOf(item) === 0 && /^\p{L}/u.test(item.text.trim())) &&
        candidate
          .filter((item) => columnOf(item) > 0)
          .every((item) => /^[<>≤≥−+-]?\s*\d[\d.,()%±*–−+\-/\s]*$/.test(item.text.trim()))
      )
    }).length >= 3
  // Lettered sections may repeat the same questionnaire records. Require
  // the preceding letter, aligned stub, and a repeated numeric record below
  // before separating a title from overlapping model row edges.
  const nextGroup =
    groups
      .slice(groups.indexOf(group) + 1)
      .find(
        (g) =>
          !g.every((item) => /^[a-z*†‡]$/.test(item.text) && item.height < group[0].height * 0.8)
      ) ?? []
  const stubText = (g) =>
    g
      .filter((item) => columnOf(item) === 0)
      .map((item) => item.text)
      .join(' ')
  const numberedSection =
    columns.length >= 4 &&
    group.length === 1 &&
    nextGroup.length > 0 &&
    nextGroup[0].baseline - group[0].baseline < group[0].height * 2 &&
    columnOf(group[0]) === 0 &&
    /^[b-z]\. [\p{L} -]{3,60}$/u.test(group[0].text) &&
    groups.some(
      (g) =>
        g[0].baseline < group[0].baseline &&
        g.some(
          (item) =>
            item.text.startsWith(String.fromCharCode(group[0].text.charCodeAt(0) - 1) + '. ') &&
            Math.abs(item.rect[0] - group[0].rect[0]) < group[0].height * 0.2
        )
    ) &&
    new Set(nextGroup.filter((item) => columnOf(item) > 0 && /^\d/.test(item.text)).map(columnOf))
      .size >= 2 &&
    nextGroup.some(
      (item) => columnOf(item) === 0 && item.rect[0] - group[0].rect[0] > group[0].height * 0.5
    ) &&
    groups.some((g) => g[0].baseline < group[0].baseline && stubText(g) === stubText(nextGroup))
  // A continued table may end with a category label and its P value.
  // Repeated category rows, a named P column and the closing source rule
  // establish this sparse record without extending into footnotes.
  const terminalSectionStatistic =
    rows.length >= 2 &&
    groupedNumericTable &&
    sectionGroup(group.filter((item) => columnOf(item) === 0)) &&
    group.some((item) => columnOf(item) === columns.length - 1 && /^0?\.\d+$/.test(item.text)) &&
    group.every((item) => columnOf(item) === 0 || columnOf(item) === columns.length - 1) &&
    items.some(
      (item) =>
        columnOf(item) === columns.length - 1 && item.text === 'P' && item.rect[3] < rows[1].rect[1]
    ) &&
    rect[1] >= rows.at(-1).rect[3] &&
    rect[1] - rows.at(-1).rect[3] <= group[0].height * 2 &&
    ctx.rules.some(
      (rule) =>
        rule[1] === rule[3] &&
        rule[1] >= rect[3] &&
        rule[1] - rect[3] <= group[0].height * 2 &&
        Math.min(right, rule[2]) - Math.max(left, rule[0]) >= (right - left) * 0.9
    )
  const projectedSection =
    columns.length >= 4 &&
    sectionGroup(group) &&
    objects.some(
      (o) => o.label === 'table projected row header' && intersect(o.rect, rect) / area(rect) > 0.8
    ) &&
    [-1, 1].every((offset) =>
      numericGroup(
        (groups[groups.indexOf(group) + offset] ?? []).filter(
          (i) => columnOf(i) < columns.length - 1
        )
      )
    )
  return {
    parentHeader,
    sparseCategoryRecord,
    finalStatistic,
    projectedSection,
    numberedSection,
    terminalSectionStatistic,
    finalSubrecord,
    denseSubrecord
  }
}

function classifyOverlappingRecords(ctx, group, overlapping) {
  const { columnRects, columnOf, columns, groups, items, left, right } = ctx

  const columnText = columnRects.map((_, c) =>
    group
      .filter((i) => columnOf(i) === c)
      .map((i) => i.text)
      .join(' ')
      .trim()
  )
  // Consecutively numbered records can mix numeric and categorical fields.
  // Both neighboring identifiers and a fully populated source baseline are
  // required; a lone list number does not establish a missing table row.
  const sequentialRecord =
    columns.length >= 5 &&
    /^[1-9]\d*$/.test(columnText[0]) &&
    /^\d+$/.test(columnText[1]) &&
    columnText.every(Boolean) &&
    columnText.slice(2).filter((text) => /\p{L}/u.test(text)).length >= 2 &&
    [-1, 1].every((offset) =>
      groups.some((g) => {
        const stub = g.filter((i) => columnOf(i) === 0)
        return (
          stub.length === 1 &&
          stub[0].text.trim() === String(Number(columnText[0]) + offset) &&
          new Set(g.map(columnOf)).size === columns.length &&
          Math.sign(g[0].baseline - group[0].baseline) === offset
        )
      })
    )
  const compactCountRecord =
    columns.length === 2 &&
    /^\p{L}/u.test(columnText[0]) &&
    /^\d+$/.test(columnText[1]) &&
    [-1, 1].every((offset) => {
      const adjacent = groups[groups.indexOf(group) + offset] ?? []
      const label = adjacent.filter((item) => columnOf(item) === 0)
      const value = adjacent.filter((item) => columnOf(item) === 1)
      const stub = group.filter((item) => columnOf(item) === 0)
      return (
        label.length === 1 &&
        value.length === 1 &&
        stub.length === 1 &&
        /^\p{L}/u.test(label[0].text) &&
        /^\d+$/.test(value[0].text) &&
        Math.abs(label[0].rect[0] - stub[0].rect[0]) < stub[0].height * 0.1 &&
        Math.abs(label[0].baseline - stub[0].baseline) < stub[0].height * 1.8
      )
    })
  // Count tables can explicitly mark the comparison as unavailable. The
  // same marker in repeated count records and a following n-section supply
  // evidence without converting that marker into a numeric value.
  const unavailableCountRecord =
    columns.length === 3 &&
    /^\p{L}/u.test(columnText[0]) &&
    /^\d+$/.test(columnText[1]) &&
    /^(?:NA|NE|NR)$/.test(columnText[2]) &&
    groups.filter(
      (g) =>
        g.some((item) => columnOf(item) === 0 && /^\p{L}/u.test(item.text)) &&
        g.some((item) => columnOf(item) === 1 && /^\d+$/.test(item.text)) &&
        g.some((item) => columnOf(item) === 2 && item.text === columnText[2])
    ).length >= 3
  const emptyOverlapping = overlapping.filter(
    (row) => !items.some((item) => inside([left, row.rect[1], right, row.rect[3]], item))
  )
  // A section label and an indented record with every numeric column filled
  // can resolve an empty neighboring prediction. Empty bands or populated
  // numeric neighbors alone do not supply that section/record boundary.
  const sectionOwner = overlapping.find((row) => !emptyOverlapping.includes(row))
  const sectionText = sectionOwner
    ? items.filter((item) =>
        inside([left, sectionOwner.rect[1], right, sectionOwner.rect[3]], item)
      )
    : []
  const replaceEmptyNeighbor =
    overlapping.length === 2 &&
    emptyOverlapping.length === 1 &&
    sectionText.length === 1 &&
    columnOf(sectionText[0]) === 0 &&
    /^\p{L}/u.test(sectionText[0].text) &&
    group.some(
      (item) => columnOf(item) === 0 && item.rect[0] - sectionText[0].rect[0] >= item.height * 0.5
    ) &&
    columnText.slice(1).every((s) => /^[<>≤≥−+-]?\s*\d[\d\s.,()%±*–−+\-/]*$/.test(s))
  const completeSignificanceRecord =
    columns.length === 7 &&
    /^\p{L}/u.test(columnText[0]) &&
    columnText.slice(1, 5).every((text) => /±/.test(text)) &&
    /^\d/.test(columnText[5]) &&
    /^(?:\*+|[<>≤≥−+]?\s*\d)/u.test(columnText[6])
  return {
    columnText,
    sequentialRecord,
    compactCountRecord,
    unavailableCountRecord,
    replaceEmptyNeighbor,
    emptyOverlapping,
    completeSignificanceRecord
  }
}

function recoverLinkedAndIntermediateBands(ctx) {
  const { columns, groups, columnOf, rows, left, right, top, bottom, items, repairs, columnRects } =
    ctx

  // Complete name/URL pairs establish independent records even when a shifted
  // neighbor band touches their glyphs or multiple bands contain their centers.
  // Only replace bands containing these records; prose, headings and wrapped
  // continuations in the same table must retain their existing row ownership.
  const linkGroups =
    columns.length === 2
      ? groups.filter((group) => {
          const label = group.filter((item) => columnOf(item) === 0)
          const value = group.filter((item) => columnOf(item) === 1)
          return (
            label.length &&
            value.length &&
            /^https?:\/\/\S+$/i.test(
              value
                .map((item) => item.text)
                .join(' ')
                .trim()
            )
          )
        })
      : []
  if (linkGroups.length >= 3) {
    const linkItems = new Set(linkGroups.flat())
    for (const group of linkGroups) {
      const owning = rows.filter((row) => group.some((item) => inside(row.rect, item)))
      if (owning.length === 1 && group.every((item) => inside(owning[0].rect, item))) continue
      const rect = union(group)
      if (rect[0] < left || rect[2] > right || rect[1] < top || rect[3] > bottom) continue
      const affected = rows.filter(
        (row) => Math.min(row.rect[3], rect[3]) > Math.max(row.rect[1], rect[1])
      )
      if (
        affected.some((row) => items.some((item) => inside(row.rect, item) && !linkItems.has(item)))
      )
        continue
      const recovered = linkGroups.filter(
        (other) =>
          other === group || other.some((item) => affected.some((row) => inside(row.rect, item)))
      )
      // A source line shared with an unaffected band is still ambiguous.
      if (
        recovered.some((other) =>
          other.some((item) =>
            rows.some((row) => !affected.includes(row) && inside(row.rect, item))
          )
        )
      )
        continue
      for (let i = rows.length - 1; i >= 0; i--) if (affected.includes(rows[i])) rows.splice(i, 1)
      rows.push(
        ...recovered.map((other) => {
          const bounds = union(other)
          return { rect: [left, bounds[1], right, bounds[3]], origin: 'source-text' }
        })
      )
      repairs.push('text-supported-link-records-recovered')
    }
  }
  rows.sort((a, b) => a.rect[1] - b.rect[1])
  // A final confidence interval belongs to the estimate directly above when a
  // closing rule bounds both. Prose notes cannot extend the last record.
  const lastRow = rows.at(-1)
  if (lastRow)
    for (const group of groups.filter((g) => union(g)[1] >= lastRow.rect[3])) {
      const bounds = union(group)
      if (
        !group.every(
          (item) =>
            /^\([−–-]?\d[\d.,]*\s*[–−-]\s*[−–-]?\d[\d.,]*\)$/.test(item.text.trim()) &&
            columnOf(item) > 0 &&
            items.some(
              (prior) =>
                columnOf(prior) === columnOf(item) &&
                inside(lastRow.rect, prior) &&
                /^\d[\d.,]*$/.test(prior.text.trim()) &&
                item.baseline - prior.baseline > 0 &&
                item.baseline - prior.baseline <= item.height * 1.5
            )
        ) ||
        !ctx.rules.some(
          (r) =>
            r[1] === r[3] &&
            r[1] >= bounds[3] &&
            r[1] - bounds[3] <= Math.max(...group.map((i) => i.height)) * 2 &&
            r[0] <= bounds[0] &&
            r[2] >= bounds[2]
        )
      )
        break
      lastRow.rect[3] = bounds[3]
      repairs.push('final-confidence-interval-included')
    }
  // A recovered row initially contains only its first source line. Include tight
  // continuations in the same columns, bounded by the next supported row. A new
  // first-column label, a text gap or an unpopulated column stops the extension;
  // never extend the final row into potential notes below the table.
  for (let index = 0; index < rows.length - 1; index++) {
    const row = rows[index]
    if (row.origin !== 'source-text') continue
    for (const group of groups.filter((group) => union(group)[1] >= row.rect[3])) {
      if (
        union(group)[3] > rows[index + 1].rect[1] ||
        !group.every((item) => {
          const column = columnOf(item)
          return (
            column > 0 &&
            item.rect[0] >= columnRects[column][0] &&
            item.rect[2] <= columnRects[column][2] &&
            items.some(
              (previous) =>
                previous.horizontal &&
                columnOf(previous) === column &&
                inside(row.rect, previous) &&
                item.baseline > previous.baseline &&
                item.baseline - previous.baseline <= Math.max(item.height, previous.height) * 1.5
            )
          )
        })
      )
        break
      row.rect[3] = union(group)[3]
      repairs.push('recovered-row-continuation-included')
    }
  }
  // A model row can begin before the second baseline of the preceding
  // record. Reassign that baseline to the preceding row only when the next
  // row has no other source text in the overlap and every parenthesized
  // value follows a numeric estimate in the preceding row.
  if (columns.length >= 8) {
    const intermediateParenthesized = (text) => /^\([−-]?\d[\d.,]*\)$/.test(text)
    for (let index = 0; index < rows.length - 1; index++) {
      const row = rows[index]
      const next = rows[index + 1]
      const continuation = groups.find((group) => {
        const bounds = union(group)
        const height = Math.max(...group.map((item) => item.height))
        const values = group.filter((item) => intermediateParenthesized(item.text.trim()))
        if (
          bounds[1] < row.rect[3] - height * 0.5 ||
          bounds[1] > next.rect[1] + height * 0.5 ||
          bounds[3] > bottom ||
          values.length < 2 ||
          values.length !== group.length ||
          hasHorizontalTableRuleBetween(ctx.rules, row.rect[3], bounds[1])
        )
          return false
        if (
          items.some(
            (item) => !group.includes(item) && inside(next.rect, item) && item.rect[1] < bounds[3]
          )
        )
          return false
        return values.every((item) => {
          const column = columnOf(item)
          return (
            column > 0 &&
            /^[−-]?\d[\d.,]*$/.test(
              items
                .filter((previous) => columnOf(previous) === column && inside(row.rect, previous))
                .map((previous) => previous.text)
                .join('')
                .replace(/\s/g, '')
            )
          )
        })
      })
      if (continuation) {
        const bounds = union(continuation)
        row.rect[3] = bounds[3]
        next.rect[1] = bounds[3]
        repairs.push('intermediate-parenthesized-continuation-recovered')
      }
    }
  }
  // A wrapped text cell can similarly straddle the next predicted row. Only
  // join a short closing fragment when the prior cell has an unmatched
  // opening delimiter and the next row has no source ink in the overlap.
  for (let index = 0; index < rows.length - 1; index++) {
    const row = rows[index]
    const next = rows[index + 1]
    const continuation = groups.find((group) => {
      const bounds = union(group)
      const height = Math.max(...group.map((item) => item.height))
      const columnsInGroup = new Set(group.map(columnOf))
      const text = group.map((item) => item.text.trim()).join(' ')
      if (
        columnsInGroup.size !== 1 ||
        [...columnsInGroup][0] <= 0 ||
        text.length > 80 ||
        !/[)\]}]$/.test(text) ||
        bounds[1] < row.rect[3] - height * 0.5 ||
        bounds[1] > next.rect[1] + height * 0.5 ||
        bounds[3] > bottom ||
        hasHorizontalTableRuleBetween(ctx.rules, row.rect[3], bounds[1])
      )
        return false
      if (
        items.some(
          (item) => !group.includes(item) && inside(next.rect, item) && item.rect[1] < bounds[3]
        )
      )
        return false
      const column = [...columnsInGroup][0]
      const prior = items
        .filter((item) => columnOf(item) === column && inside(row.rect, item))
        .sort((a, b) => a.baseline - b.baseline)
        .map((item) => item.text.trim())
        .join(' ')
      const open = (prior.match(/[([{]/g) ?? []).length
      const close = (prior.match(/[)\]}]/g) ?? []).length
      return open > close
    })
    if (continuation) {
      const bounds = union(continuation)
      row.rect[3] = bounds[3]
      next.rect[1] = bounds[3]
      repairs.push('intermediate-text-continuation-recovered')
    }
  }
}

function reconcileFirstSourceRow(ctx) {
  const {
    rows,
    externalCaptions,
    right,
    left,
    objects,
    groups,
    columnOf,
    items,
    columnRects,
    columns,
    repairs
  } = ctx

  // A wrapped column header can start just above the model's first row. Recover
  // that line only with a model header, multiple populated columns and nearby
  // continuation text in each same column; never absorb an isolated title/note.
  const firstRow = rows[0]
  if (
    firstRow &&
    (externalCaptions.some(
      (c) =>
        c.rect[3] <= firstRow.rect[1] &&
        firstRow.rect[1] - c.rect[3] <= 90 &&
        Math.min(c.rect[2], right) - Math.max(c.rect[0], left) >=
          Math.min(c.rect[2] - c.rect[0], right - left) * 0.5
    ) ||
      objects.some(
        (o) =>
          o.label === 'table column header' &&
          intersect(o.rect, firstRow.rect) / area(firstRow.rect) > 0.5
      ))
  ) {
    for (const group of [...groups].reverse()) {
      if (group.some((item) => item.rect[1] >= firstRow.rect[1])) continue
      const cols = new Set(group.map(columnOf))
      // Full-width rules can enclose a wrapped header containing sample sizes.
      // They distinguish that band from an isolated annotation above the table.
      const headerRules = ctx.rules.filter(
        (r) => r[1] === r[3] && Math.min(r[2], right) - Math.max(r[0], left) >= (right - left) * 0.9
      )
      const ruledHeader =
        headerRules.some(
          (r) =>
            r[1] <= union(group)[1] &&
            union(group)[1] - r[1] <= Math.max(...group.map((item) => item.height))
        ) &&
        headerRules.some(
          (r) =>
            r[1] >= firstRow.rect[1] &&
            r[1] <= firstRow.rect[3] + Math.max(...group.map((item) => item.height)) &&
            r[1] >= union(group)[3]
        )
      // One column may wrap while all other headings occupy the lower line.
      // Require a model header and alphabetic labels in every column; a lone
      // title above ordinary data must not be folded into the first record.
      // A repeated treatment phrase in a peer heading corroborates the lone
      // prefix even when this heading wraps over a sample-size line.
      const repeatedHeaderPrefix = group.every((item) => {
        if (!/^\p{L}[\p{L} -]*$/u.test(item.text.trim())) return false
        const next = items
          .filter(
            (candidate) =>
              columnOf(candidate) === columnOf(item) &&
              inside(firstRow.rect, candidate) &&
              candidate.baseline > item.baseline &&
              /^[a-z]/.test(candidate.text)
          )
          .sort((a, b) => a.baseline - b.baseline)[0]
        if (!next) return false
        const phrase = item.text.trim() + ' ' + next.text.trim()
        return items.some(
          (peer) =>
            columnOf(peer) !== columnOf(item) &&
            inside(firstRow.rect, peer) &&
            (peer.text === phrase || peer.text.startsWith(phrase + ' '))
        )
      })
      const parallelHeaderTail = group.every((item) => {
        const tail = items.filter(
          (i) =>
            columnOf(i) === columnOf(item) &&
            inside(firstRow.rect, i) &&
            i.baseline > item.baseline &&
            /^\p{L}[\p{L} -]*$/u.test(i.text)
        )
        return (
          tail.filter((i) =>
            items.some(
              (peer) =>
                columnOf(peer) !== columnOf(i) &&
                inside(firstRow.rect, peer) &&
                peer.text === i.text &&
                Math.abs(peer.baseline - i.baseline) < i.height * 0.2
            )
          ).length >= 2
        )
      })
      const singleWrappedHeader =
        cols.size === 1 &&
        (ruledHeader ||
          repeatedHeaderPrefix ||
          parallelHeaderTail ||
          groups.filter((line) => line.some((item) => inside(firstRow.rect, item))).length === 1 ||
          !items.some(
            (item) =>
              inside(firstRow.rect, item) && cols.has(columnOf(item)) && /\d/.test(item.text)
          )) &&
        (ruledHeader ||
          objects.some(
            (o) =>
              o.label === 'table column header' &&
              intersect(o.rect, firstRow.rect) / area(firstRow.rect) > 0.5
          )) &&
        columnRects.filter((bounds) =>
          items.some(
            (item) =>
              item.horizontal &&
              /^\(?\p{L}/u.test(item.text) &&
              inside([bounds[0], firstRow.rect[1], bounds[2], firstRow.rect[3]], item)
          )
        ).length >= Math.max(2, columnRects.length - 1)
      if ((cols.size < 2 && !singleWrappedHeader) || cols.has(-1)) continue
      const continues = (item) =>
        items.some(
          (next) =>
            next.horizontal &&
            columnOf(next) === columnOf(item) &&
            inside([left, firstRow.rect[1], right, firstRow.rect[3]], next) &&
            next.baseline > item.baseline &&
            next.baseline - item.baseline <= Math.max(item.height, next.height) * 1.6
        )
      // A complete label line can mix one-line and wrapped headings. Require
      // continuation in at least two columns to distinguish it from a data row.
      const completeHeader =
        cols.size === columns.length &&
        [...cols].every((column) =>
          /^\p{L}/u.test(group.find((item) => columnOf(item) === column).text)
        ) &&
        new Set(group.filter(continues).map(columnOf)).size >= 2
      if (
        !group.every((item) => {
          const column = columnOf(item)
          const bounds = columnRects[column]
          return (
            ((item.rect[0] >= bounds[0] - 1 && item.rect[2] <= bounds[2] + 1) ||
              ctx.rules.some(
                (r) =>
                  r[1] === r[3] &&
                  r[1] >= item.rect[3] &&
                  r[1] <= firstRow.rect[3] &&
                  r[0] <= item.rect[0] &&
                  r[2] >= item.rect[2]
              )) &&
            (completeHeader || continues(item))
          )
        })
      )
        continue
      firstRow.rect[1] = Math.min(...group.map((item) => item.rect[1]))
      repairs.push('wrapped-header-recovered')
    }
  }
  // Repeated statistical suffixes can fall in the gap below treatment names.
  // Require multiple matching sample-size headings and a separate next record.
  if (rows.length > 1) {
    const header = rows[0]
    for (const group of groups) {
      const bounds = union(group)
      const cols = new Set(group.map(columnOf))
      if (
        (bounds[1] + bounds[3]) / 2 < header.rect[3] ||
        bounds[3] > rows[1].rect[1] ||
        bounds[1] - header.rect[3] > Math.max(...group.map((i) => i.height)) ||
        cols.size < 2 ||
        cols.has(0) ||
        cols.has(-1) ||
        !group.every((i) => /^mean\s*\(SD\)$/i.test(i.text.trim())) ||
        ![...cols].every((c) =>
          /\bn\s*=\s*\d+\)/i.test(
            items
              .filter((i) => columnOf(i) === c && inside(header.rect, i))
              .map((i) => i.text)
              .join(' ')
          )
        )
      )
        continue
      header.rect[3] = bounds[3]
      repairs.push('statistical-header-continuation-recovered')
    }
  }
  // Split a shifted band only when each source line is a complete labelled
  // numeric record. Wrapped labels with values on just one line stay together.
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]
    const lines = groups.filter((group) =>
      group.some((item) => inside([left, row.rect[1], right, row.rect[3]], item))
    )
    if (
      lines.length < 2 ||
      !lines.every((group) => {
        const byColumn = columnRects.map((_, column) =>
          group.filter((item) => columnOf(item) === column)
        )
        return (
          byColumn.every((part) => part.length) &&
          byColumn.slice(1).length >= 2 &&
          byColumn
            .slice(1)
            .every((part) =>
              /^[<>≤≥−+-]?\d[\d\s.,()%–−+\-/]*$/.test(part.map((item) => item.text).join(' '))
            )
        )
      })
    )
      continue
    const bounds = lines.map(union)
    if (
      bounds.some(
        (rect, i) =>
          i && rect[1] - bounds[i - 1][3] < Math.max(...lines[i].map((item) => item.height)) * 0.25
      )
    )
      continue
    rows.splice(
      index,
      1,
      ...bounds.map((rect, i) => ({
        rect: [
          left,
          i ? (bounds[i - 1][3] + rect[1]) / 2 : Math.min(row.rect[1], rect[1]),
          right,
          i < bounds.length - 1 ? (rect[3] + bounds[i + 1][1]) / 2 : Math.max(row.rect[3], rect[3])
        ],
        origin: 'source-text'
      }))
    )
    repairs.push('text-supported-records-separated')
  }
}

function recoverPairedSourceRows(ctx, bands) {
  const {
    groups,
    columnRects,
    columnOf,
    columns,
    externalCaptions,
    objects,
    rows,
    left,
    right,
    repairs
  } = ctx

  // Long review tables often have top-aligned records, a repeated model/category
  // column, and citations. Their wrapped descriptions confuse predicted row bands.
  // Use that repeated source column or a labelled numbered-reference column to
  // establish record starts. Model alignment is still required for ordinary tables.
  const sourceLines = groups.map((group) => {
    const parts = columnRects.map((_, column) =>
      group.filter((item) => columnOf(item) === column).sort((a, b) => a.rect[0] - b.rect[0])
    )
    return {
      group,
      parts,
      texts: parts.map((part) =>
        part
          .map((item) => item.text)
          .join(' ')
          .trim()
      )
    }
  })
  bands.sourceLines = sourceLines
  // Paired treatment columns may share P values and risk intervals. Require
  // repeated centered statistics between complete arm records; blank cells
  // alone do not establish which treatments a value compares.
  if (
    columns.length >= 5 &&
    columns.length % 2 === 1 &&
    externalCaptions.length &&
    objects.some((o) => o.label === 'table column header')
  ) {
    const numeric = (text) => /^[<>≤≥]?[−-]?\d[\d\s.,()%[\]–−±/+-]*$/.test(text)
    const complete = (line) =>
      line.texts[0] &&
      line.parts.slice(1).every((part) => part.length === 1 && numeric(part[0].text))
    const shared = (line) => {
      const values = line.group
        .filter((item) => columnOf(item) !== 0)
        .sort((a, b) => a.rect[0] - b.rect[0])
      return (
        line.texts[0] &&
        values.length === (columns.length - 1) / 2 &&
        values.every((item, i) => {
          const a = columnRects[1 + i * 2][0],
            b = columnRects[2 + i * 2][2]
          return (
            numeric(item.text) &&
            item.rect[0] >= a &&
            item.rect[2] <= b &&
            Math.abs((item.rect[0] + item.rect[2] - a - b) / 2) <= (b - a) * 0.16
          )
        })
      )
    }
    const first = sourceLines.findIndex(complete)
    const body = []
    let valid = first > 0
    for (const line of sourceLines.slice(first)) {
      if (complete(line) || shared(line))
        body.push({ ...line, group: [...line.group], comparisonPairs: !complete(line) })
      else {
        const previous = body.at(-1)
        if (
          !previous ||
          !line.texts[0] ||
          line.group.some((item) => columnOf(item) !== 0) ||
          !/^(?:[a-z(]|[—–]\s*\p{L})/u.test(line.texts[0]) ||
          line.group[0].baseline - previous.group.at(-1).baseline > line.group[0].height * 1.7 ||
          line.group[0].rect[0] < previous.group[0].rect[0] + line.group[0].height * 0.5
        ) {
          valid = false
          break
        }
        previous.group.push(...line.group)
      }
    }
    if (
      valid &&
      body.filter(complete).length >= 3 &&
      body.filter((line) => line.comparisonPairs && /^P\s+value$/i.test(line.texts[0])).length >=
        2 &&
      body.every((line, i) => !i || union(line.group)[1] >= union(body[i - 1].group)[3])
    ) {
      const firstTop = union(body[0].group)[1]
      rows.splice(
        0,
        rows.length,
        ...rows.filter((row) => row.rect[3] <= firstTop),
        ...body.map((line) => ({
          rect: [left, union(line.group)[1], right, union(line.group)[3]],
          origin: 'source-comparison',
          comparisonPairs: line.comparisonPairs
        }))
      )
      ctx.recoveredComparisonStatistics = true
      repairs.push('paired-comparison-statistics-recovered')
    }
  }
  // Repeated count/percentage pairs establish physical rows even when the
  // model drops a percentage line or shifts a category into the next record.
  // Every intervening body line must participate; never bridge prose or notes.
  const pairs = sourceLines.flatMap((line, index) => {
    const count = sourceLines[index - 1]
    const valueColumns = line.texts.flatMap((text, column) => (text ? [column] : []))
    if (
      !count ||
      valueColumns.length < 2 ||
      valueColumns[0] < 1 ||
      valueColumns.some(
        (column, i) =>
          (i && column !== valueColumns[i - 1] + 1) ||
          !/^\d+(?:\.\d+)?%$/.test(line.texts[column]) ||
          !/^\d[\d,]*$/.test(count.texts[column])
      ) ||
      !count.texts.slice(0, valueColumns[0]).some((text) => /\p{L}/u.test(text)) ||
      count.texts
        .slice(valueColumns.at(-1) + 1)
        .some((text) => text && !/^[<>≤≥]?\s*\d+(?:\.\d+)?$/.test(text)) ||
      union(line.group)[1] - union(count.group)[3] > Math.max(...line.group.map((i) => i.height)) ||
      line.group[0].baseline - count.group[0].baseline >
        Math.max(...line.group.map((i) => i.height)) * 1.7
    )
      return []
    return [{ index, valueColumns }]
  })
  if (
    pairs.length >= 6 &&
    pairs.every(
      (pair, i) =>
        (!i || pair.index === pairs[i - 1].index + 2) &&
        JSON.stringify(pair.valueColumns) === JSON.stringify(pairs[0].valueColumns)
    )
  ) {
    const first = pairs[0].index - 1,
      last = pairs.at(-1).index
    const headingLines = sourceLines.slice(0, first)
    const modelHeader = objects.find((o) => o.label === 'table column header')
    const recoverHeaders =
      externalCaptions.length &&
      headingLines.length === 2 &&
      modelHeader &&
      headingLines.every(
        (line) =>
          line.texts.filter(Boolean).length >= 2 &&
          line.texts.filter(Boolean).every((text) => /\p{L}/u.test(text))
      ) &&
      intersect(modelHeader.rect, union(headingLines[1].group)) > 0
    const headers = recoverHeaders
      ? headingLines.map((line) => ({
          rect: [left, union(line.group)[1], right, union(line.group)[3]],
          origin: 'source-text'
        }))
      : rows.filter((row) => row.rect[3] <= union(sourceLines[first].group)[1])
    ctx.pairedRows = { first: headers.length, valueColumns: pairs[0].valueColumns }
    rows.splice(
      0,
      rows.length,
      ...headers,
      ...sourceLines.slice(first, last + 1).map((line) => ({
        rect: [left, union(line.group)[1], right, union(line.group)[3]],
        origin: 'source-paired'
      }))
    )
    repairs.push('text-supported-count-percentage-rows-recovered')
  }
}

function recoverPairedNumericBands(ctx, bands) {
  const {
    columns,
    columnRects,
    columnOf,
    rows,
    items,
    externalCaptions,
    right,
    left,
    objects,
    repairs
  } = ctx
  const { sourceLines } = bands

  // A population followed by two comparison arms can share right-hand summary
  // statistics. Require the same complete/partial record pattern throughout;
  // an isolated blank cell does not establish a rowspan.
  if (!ctx.pairedRows && columns.length >= 6) {
    const numeric = (text) =>
      /^[<>≤≥]?\s*[−-]?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:\s*\(\d+(?:\.\d+)?\)|\s*(?:to|[–−-])\s*[−-]?\s*\d+(?:\.\d+)?)?$/.test(
        text
      )
    const complete = (line) =>
      line.texts.slice(0, 2).every((text) => /\p{L}/u.test(text)) &&
      line.texts.slice(2).every(numeric)
    const first = sourceLines.findIndex(complete)
    const sourceBody = first >= 0 ? sourceLines.slice(first).flatMap((line) => line.group) : []
    const heights = sourceBody.map((i) => i.height).sort((a, b) => a - b)
    const pairedGroups = groupSourceRowsWithScripts(
      sourceBody.sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0]),
      heights[Math.floor(heights.length / 2)],
      0.3
    )
    const body = (pairedGroups ?? []).map((group) => ({
      group,
      texts: columnRects.map((_, c) =>
        group
          .filter((i) => columnOf(i) === c)
          .sort((a, b) => a.rect[0] - b.rect[0])
          .map((i) => i.text)
          .join(' ')
      )
    }))
    const values =
      body[1]?.texts.flatMap((text, column) => (text && column >= 2 ? [column] : [])) ?? []
    const sharedStart = (values.at(-1) ?? columns.length) + 1
    const headers = rows.filter((row) => body.length && row.rect[3] <= union(body[0].group)[1])
    // Repeated Mean / SE / t-value groups share one statistic between the
    // same two arms at each time point. Preserve separate N, mean and SE
    // cells; use the existing paired-row/span owner for interleaved values.
    const shared = columnRects.flatMap((_, c) => (c >= 2 && !values.includes(c) ? [c] : []))
    const bodyBounds = body.length ? union(body.flatMap((line) => line.group)) : undefined
    const headerText = (c) =>
      items
        .filter((i) => columnOf(i) === c && headers.length && inside(headers.at(-1).rect, i))
        .map((i) => i.text)
        .join('')
        .replace(/\s/g, '')
    const pairedSummary =
      columns.length === 6 &&
      externalCaptions.length &&
      /^Mean\(SD\)$/i.test(headerText(2)) &&
      /^Median$/i.test(headerText(3)) &&
      /^Range$/i.test(headerText(4)) &&
      /^P$/i.test(headerText(5)) &&
      body[0]?.texts[1] !== body[1]?.texts[1] &&
      body.every((line, n) => line.texts[1] === body[n % 2].texts[1])
    const repeatedStatistics =
      bodyBounds &&
      externalCaptions.length > 0 &&
      columns.length >= 12 &&
      (columns.length - 3) % 3 === 0 &&
      shared.length === (columns.length - 3) / 3 &&
      shared.every(
        (c, n) =>
          c === 5 + n * 3 &&
          /^tvalue[a-z]?$/.test(headerText(c)) &&
          /^SE$/.test(headerText(c - 1)) &&
          /^Mean[a-z]?$/.test(headerText(c - 2))
      ) &&
      body.every((line, n) => line.texts[1] === body[n % 2].texts[1]) &&
      body[0]?.texts[1] !== body[1]?.texts[1] &&
      [false, true].every((bottom) =>
        ctx.rules.some(
          (r) =>
            r[1] === r[3] &&
            r[0] <= bodyBounds[0] + 1 &&
            r[2] >= bodyBounds[2] - 1 &&
            (bottom
              ? r[1] > union(body.at(-1).group)[3] &&
                r[1] - union(body.at(-1).group)[3] < body[0].group[0].height
              : r[1] < union(body[0].group)[1] &&
                union(body[0].group)[1] - r[1] < body[0].group[0].height)
        )
      ) &&
      !ctx.rules.some(
        (r) =>
          r[1] === r[3] &&
          r[0] < right &&
          r[2] > left &&
          body.some(
            (line, n) =>
              n % 2 === 0 &&
              body[n + 1] &&
              r[1] > union(line.group)[3] &&
              r[1] < union(body[n + 1].group)[1]
          )
      )
    if (
      headers.length &&
      (objects.some((o) => o.label === 'table column header') || pairedSummary) &&
      body.length >= (repeatedStatistics ? 4 : 6) &&
      body.length % 2 === 0 &&
      values.length >= 2 &&
      (repeatedStatistics ||
        pairedSummary ||
        (sharedStart <= columns.length - 2 && values.every((c, i) => c === i + 2))) &&
      body.every((line, index) =>
        index % 2 === 0
          ? complete(line)
          : !line.texts[0] &&
            /\p{L}/u.test(line.texts[1]) &&
            values.every((c) => numeric(line.texts[c])) &&
            shared.every((c) => !line.texts[c])
      ) &&
      body.every(
        (line, index) =>
          !index ||
          (union(line.group)[1] >= union(body[index - 1].group)[3] &&
            line.group[0].baseline - body[index - 1].group[0].baseline <= line.group[0].height * 2)
      )
    ) {
      ctx.pairedRows = { first: headers.length, valueColumns: values }
      rows.splice(
        0,
        rows.length,
        ...headers,
        ...body.map((line) => ({
          rect: [left, union(line.group)[1], right, union(line.group)[3]],
          origin: 'source-paired'
        }))
      )
      repairs.push('text-supported-comparison-rows-recovered')
    }
  }
}

function collectNumericRecordLines(ctx, bands) {
  const { columns, externalCaptions, right, left, captions, columnOf } = ctx
  const { sourceLines } = bands

  // Dense one-line numeric tables provide stronger row boundaries than overlapping
  // model bands. Require complete numeric records plus single-line section labels;
  // wrapped prose or partial value rows make this reconstruction ineligible.
  // Separate mean/SD and count/% columns are intentionally sparse: each
  // variable uses one unit per arm. Repeated unit pairs distinguish these
  // records from an incomplete extraction or a wrapped description.
  const statisticHeader =
    columns.length >= 6 &&
    externalCaptions.length > 0 &&
    sourceLines
      .slice(0, 6)
      .find(
        ({ texts }) =>
          /p[- ]?value/i.test(texts.at(-1)) &&
          (texts.length - 2) % 2 === 0 &&
          texts
            .slice(1, -1)
            .every((text, index) =>
              index % 2 === 0
                ? /^Mean\s*\(SD\)$/i.test(text)
                : /^(?:Number|n)\s*\((?:valid\s*)?%\)$/i.test(text)
            )
      )
  bands.statisticHeader = statisticHeader
  const sparseNumericTable =
    !!statisticHeader ||
    (columns.length >= 6 &&
      sourceLines.slice(0, 6).some(({ texts }) => texts.filter((text) => text === 'P').length >= 2))
  bands.sparseNumericTable = sparseNumericTable
  const intervalValue = (text) =>
    /^\d+(?:\.\d+)?\s*\((?:[−-]?\d+(?:\.\d+)?\s+to\s+[−-]?\d+(?:\.\d+)?|referent)\)$/i.test(text)
  const fullRules = ctx.rules.filter(
    (r) => r[1] === r[3] && Math.min(right, r[2]) - Math.max(left, r[0]) >= (right - left) * 0.9
  )
  bands.fullRules = fullRules
  const twoColumnIntervals =
    columns.length === 2 &&
    externalCaptions.length > 0 &&
    fullRules.length >= 3 &&
    sourceLines.slice(0, 4).some((line) => /\bCI\b/.test(line.texts[1]))
  const ruledNumericTable =
    captions.some((c) => captionKind(c.lines.join(' ')) === 'table') && fullRules.length >= 3
  bands.ruledNumericTable = ruledNumericTable
  const sparseDashTable =
    ruledNumericTable &&
    columns.length >= 6 &&
    sourceLines.filter(
      (line) => line.texts.slice(1).filter((text) => /^[–—−-]$/.test(text)).length >= 2
    ).length >= 8
  if (sparseDashTable)
    for (const line of sourceLines) {
      if (
        /\p{L}/u.test(line.texts[0]) &&
        /^(?:n\s*)?\(%\)$/.test(line.texts[1]) &&
        line.texts.slice(2).every((text) => !text)
      ) {
        line.texts[0] += ' ' + line.texts[1]
        line.texts[1] = ''
        line.sectionSuffix = true
      }
    }
  const numericRecord = ({ texts }) =>
    texts[0] &&
    (!statisticHeader ||
      texts
        .slice(1, -1)
        .every(
          (text, index, values) =>
            index % 2 !== 0 || Number(!!text) + Number(!!values[index + 1]) === 1
        )) &&
    (!twoColumnIntervals || intervalValue(texts[1])) &&
    (texts.length >= 3 || twoColumnIntervals) &&
    texts.slice(1).filter(Boolean).length >= (twoColumnIntervals ? 1 : 2) &&
    texts
      .slice(1)
      .every(
        (text) =>
          ((sparseNumericTable || sparseDashTable) && !text) ||
          (ruledNumericTable && /^[–—−-]$/.test(text)) ||
          /^n\.?s\.?$/i.test(text) ||
          /^(?:\/|(?:N\s*=\s*)?[<>≤≥−+-]?\s*(?:\d|\.\d)[\d\s.,()%–−+±\-/]*)$/i.test(text) ||
          /^\d+\s*\([<>≤≥]\s*\d+(?:\.\d+)?\)$/.test(text) ||
          intervalValue(text)
      )
  bands.numericRecord = numericRecord
  const completeHeader = ruledNumericTable && sourceLines[0]?.texts.every(Boolean)
  bands.completeHeader = completeHeader
  const numericLines = sourceLines.filter(numericRecord)
  bands.numericLines = numericLines
  let firstNumeric = sourceLines.findIndex(numericRecord)
  bands.firstNumeric = firstNumeric
  const stubHeader = sourceLines.slice(0, bands.firstNumeric).find((line) => line.texts[0])
    ?.texts[0]
  const repeatedHeader = (line) => {
    const rect = union(line.group),
      height = Math.max(...line.group.map((item) => item.height))
    return (
      stubHeader &&
      line.texts[0].replace(/[*†‡]+$/u, '') === stubHeader.replace(/[*†‡]+$/u, '') &&
      line.texts.slice(1).every((text) => /\bCI\b/.test(text)) &&
      fullRules.some((r) => r[1] <= rect[1] && rect[1] - r[1] <= height * 1.5) &&
      fullRules.some((r) => r[1] >= rect[3] && r[1] - rect[3] <= height * 1.5)
    )
  }
  bands.repeatedHeader = repeatedHeader
  while (
    bands.firstNumeric > 0 &&
    sourceLines[bands.firstNumeric - 1].texts[0] &&
    sourceLines[bands.firstNumeric - 1].texts.slice(1).every((text) => !text)
  )
    bands.firstNumeric--
  const numericBody = sourceLines
    .slice(bands.firstNumeric)
    .map((line) => ({ ...line, group: [...line.group] }))
  bands.numericBody = numericBody
  const sectionLine = (line) => line.texts[0] && line.texts.slice(1).every((text) => !text)
  bands.sectionLine = sectionLine
  const markedDefinition = (line) =>
    sectionLine(line) && /^[*†‡]\s*[A-Za-z][A-Za-z0-9-]*,\s*\p{L}/u.test(line.texts[0])
  const footerIndex = numericBody.findIndex(markedDefinition)
  if (
    footerIndex > 0 &&
    numericRecord(numericBody[footerIndex - 1]) &&
    numericBody.slice(footerIndex).every(markedDefinition) &&
    fullRules.some(
      (r) =>
        r[1] >= union(numericBody[footerIndex - 1].group)[3] &&
        r[1] <= union(numericBody[footerIndex].group)[1]
    )
  )
    numericBody.splice(footerIndex)
  // A detached small footnote or raised inline sign can form its own baseline group. Keep its
  // original token with the adjacent stub before checking record completeness.
  for (let i = numericBody.length - 1; i >= 0; i--) {
    const line = numericBody[i]
    if (
      !line.group.every(
        (item) =>
          /^[a-z*†‡¹²³123]$/.test(item.text) || (item.inlineSymbol && /^[−+]$/.test(item.text))
      )
    )
      continue
    const owners = numericBody.filter(
      (other, index) =>
        Math.abs(index - i) === 1 &&
        line.group.every((item) =>
          other.group.some(
            (anchor) =>
              columnOf(item) === 0 &&
              columnOf(anchor) === 0 &&
              item.height < anchor.height * 0.8 &&
              anchor.baseline - item.baseline > anchor.height * 0.08 &&
              anchor.baseline - item.baseline < anchor.height * 0.5 &&
              item.rect[0] - anchor.rect[2] >= -anchor.height * 0.1 &&
              item.rect[0] - anchor.rect[2] <= anchor.height * 0.35
          )
        )
    )
    if (owners.length !== 1) continue
    owners[0].group.push(...line.group)
    numericBody.splice(i, 1)
  }
  // A lower-case stub continuation (e.g. "resection") may wrap below an
  // otherwise complete numeric record. Preserve it in that same record.
  for (let i = 1; i < numericBody.length; i++) {
    const line = numericBody[i],
      previous = numericBody[i - 1]
    if (
      sectionLine(line) &&
      (/^[a-z][a-z\s—–-]{1,60}$/.test(line.texts[0]) ||
        (/^(?:[a-z]|[—–]\s*\p{L})/u.test(line.texts[0]) &&
          line.group[0].rect[0] >= previous.group[0].rect[0] + line.group[0].height * 0.5) ||
        (twoColumnIntervals && /^\([a-z][^()]{1,60}\)\s*[*†‡]*$/u.test(line.texts[0])) ||
        (numericRecord(previous) &&
          line.group[0].rect[0] >= previous.group[0].rect[0] + line.group[0].height * 0.5 &&
          (/^\([a-z][^()]{1,60}\)\s*[*†‡]*$/u.test(line.texts[0]) ||
            /^[<>≤≥]\s*\d+(?:\.\d+)?\s*\/\p{L}{1,6}$/u.test(line.texts[0]))) ||
        (ruledNumericTable && /^\([\d.]+[–−-][\d.]+\)$/.test(line.texts[0]))) &&
      (numericRecord(previous) ||
        (sectionLine(previous) &&
          (line.group[0].rect[0] >= previous.group[0].rect[0] + line.group[0].height * 0.5 ||
            (ruledNumericTable && /[-,]$/.test(previous.texts[0]))))) &&
      line.group[0].baseline - Math.max(...previous.group.map((item) => item.baseline)) <=
        line.group[0].height * 1.7 &&
      line.group[0].rect[0] >= previous.group[0].rect[0] - 1
    ) {
      previous.group.push(...line.group)
      previous.texts[0] += ' ' + line.texts[0]
      numericBody.splice(i, 1)
      i--
    }
  }
}

function recoverNumericRecordBands(ctx, bands) {
  const { externalCaptions, rows, right, left, columns, sourceRules, columnOf, repairs } = ctx
  const {
    numericLines,
    numericBody,
    numericRecord,
    fullRules,
    sourceLines,
    completeHeader,
    sparseNumericTable,
    repeatedHeader,
    sectionLine,
    ruledNumericTable,
    statisticHeader
  } = bands

  if (
    (numericLines.length >= 10 ||
      (numericLines.length >= 6 &&
        externalCaptions.length > 0 &&
        bands.firstNumeric > 0 &&
        numericBody.every(numericRecord) &&
        fullRules.some(
          (r) =>
            r[1] >= union(sourceLines[bands.firstNumeric - 1].group)[3] &&
            r[1] <= union(numericBody[0].group)[1]
        ) &&
        fullRules.some(
          (r) =>
            r[1] >= union(numericBody.at(-1).group)[3] &&
            r[1] - union(numericBody.at(-1).group)[3] <= numericBody.at(-1).group[0].height * 2
        ))) &&
    numericLines.length >=
      (numericBody.length + (completeHeader ? 0 : bands.firstNumeric)) *
        (sparseNumericTable ? 0.5 : 0.6) &&
    sourceLines
      .slice(0, bands.firstNumeric)
      .every(
        (line) =>
          completeHeader ||
          line.texts[0] ||
          line.texts.filter(Boolean).length >= 2 ||
          line.group.every((item) => inside(rows[0].rect, item)) ||
          (externalCaptions.length > 0 &&
            line.group.length === 1 &&
            line.group[0].rect[2] - line.group[0].rect[0] >= (right - left) * 0.25 &&
            rows.some(
              (row) =>
                row.rect[1] < union(numericBody[0].group)[1] &&
                line.group.every((item) => inside(row.rect, item))
            ))
      ) &&
    numericBody.every(
      (line, index) =>
        numericRecord(line) ||
        repeatedHeader(line) ||
        (sectionLine(line) &&
          (sparseNumericTable ||
            ruledNumericTable ||
            !index ||
            !sectionLine(numericBody[index - 1])))
    ) &&
    numericBody.every(
      (line, index) => !index || union(line.group)[1] >= union(numericBody[index - 1].group)[3]
    )
  ) {
    const statisticParents =
      statisticHeader &&
      bands.firstNumeric === 2 &&
      sourceLines[1] === statisticHeader &&
      sourceLines[0].group.length === (columns.length - 2) / 2 &&
      sourceLines[0].group.every((parent) =>
        sourceRules.some(
          (rule) =>
            rule[1] === rule[3] &&
            rule[1] >= parent.rect[3] &&
            rule[1] <= union(statisticHeader.group)[1] &&
            rule[0] <= parent.rect[0] &&
            rule[2] >= parent.rect[2] &&
            statisticHeader.group.filter(
              (child) => child.rect[0] >= rule[0] && child.rect[2] <= rule[2]
            ).length === 2
        )
      )
    rows.splice(
      0,
      rows.length,
      ...(statisticParents
        ? sourceLines.slice(0, bands.firstNumeric).map(({ group }) => ({
            rect: [left, union(group)[1], right, union(group)[3]],
            origin: 'source-statistic-header'
          }))
        : completeHeader && bands.firstNumeric > 0
          ? [
              {
                rect: [
                  left,
                  union(sourceLines[0].group)[1],
                  right,
                  union(sourceLines[bands.firstNumeric - 1].group)[3]
                ],
                origin: rows.some((row) => row.origin === 'source-native-header')
                  ? 'source-native-header'
                  : 'source-header'
              }
            ]
          : rows
              .filter(
                (row) =>
                  row.rect[1] < union(numericBody[0].group)[1] &&
                  sourceLines
                    .slice(0, bands.firstNumeric)
                    .some((line) => line.group.some((item) => inside(row.rect, item)))
              )
              .map((row) => ({
                ...row,
                rect: [
                  row.rect[0],
                  row.rect[1],
                  row.rect[2],
                  Math.min(row.rect[3], union(numericBody[0].group)[1])
                ]
              }))),
      ...numericBody.map((line, index) => {
        const { group } = line
        const rect = union(group)
        const next = numericBody[index + 1]
        const section =
          sectionLine(line) &&
          /\p{L}/u.test(line.texts[0]) &&
          next &&
          numericRecord(next) &&
          Math.min(
            ...next.group.filter((item) => columnOf(item) === 0).map((item) => item.rect[0])
          ) -
            rect[0] >=
            Math.max(...group.map((item) => item.height)) * 0.5
        return {
          rect: [left, rect[1], right, rect[3]],
          origin: repeatedHeader(line) ? 'source-repeated-header' : 'source-text',
          section,
          sectionSuffix: line.sectionSuffix,
          statisticRecord: !!statisticHeader && !!numericRecord(line),
          numericRecord: !!numericRecord(line)
        }
      })
    )
    repairs.push('text-supported-numeric-rows-recovered')
    ctx.recoveredNumericSections = numericBody.some(sectionLine)
  }
}

function recoverReferenceAndIntervalBands(ctx, bands) {
  const {
    objects,
    rows,
    left,
    right,
    repairs,
    externalCaptions,
    columnRects,
    columns,
    groups,
    bottom
  } = ctx
  const { sourceLines, sectionLine } = bands

  // Repeated sample-size rows followed by the same number of interval rows
  // establish top-aligned records even when the stub wraps over several lines.
  const sampleLine = ({ texts }) =>
    texts[0] &&
    texts.slice(1).length >= 3 &&
    texts.slice(1).every((text) => /^\(\s*n\s*=\s*\d+\s*\)$/i.test(text))
  const intervalLine = ({ texts }) =>
    texts[0] &&
    texts.slice(1).length >= 3 &&
    texts
      .slice(1)
      .every((text) =>
        /^\d+(?:\.\d+)?\s*\([−-]?\d+(?:\.\d+)?\s*[–−-]\s*[−-]?\d+(?:\.\d+)?\)$/.test(text)
      )
  const sampleStart = sourceLines.findIndex(sampleLine)
  const intervalBody = sourceLines.slice(sampleStart)
  const records = []
  for (const line of intervalBody) {
    if (sampleLine(line) || intervalLine(line)) records.push({ ...line, group: [...line.group] })
    else if (sectionLine(line) && records.length) records.at(-1).group.push(...line.group)
    else break
  }
  const samples = records.flatMap((line, index) => (sampleLine(line) ? [index] : []))
  const stride = samples[1] - samples[0]
  if (
    sampleStart >= 0 &&
    samples.length >= 3 &&
    stride >= 3 &&
    samples.every((index, i) => index === i * stride) &&
    records.length === samples.length * stride &&
    records.flatMap((record) => record.group).length ===
      intervalBody.flatMap((line) => line.group).length &&
    objects.some((o) => o.label === 'table column header') &&
    records.every((record, i) => !i || union(record.group)[1] >= union(records[i - 1].group)[3])
  ) {
    rows.splice(
      0,
      rows.length,
      ...rows.filter((row) => row.rect[3] <= union(records[0].group)[1]),
      ...records.map(({ group }) => ({
        rect: [left, union(group)[1], right, union(group)[3]],
        origin: 'source-text'
      }))
    )
    repairs.push('sample-interval-records-recovered')
  }
  // A repeated model may end in a comma when another model follows on the next
  // line. Ignore that list separator only for matching; retain all original text
  // when constructing cells (including the comma and the continuation).
  const recordKey = (text) => text.replace(/[,，]\s*$/u, '').trim()
  const referenceHeader = sourceLines.find(({ texts }) =>
    /^(?:references?|\(?refs?\.?\)?)$/i.test(texts.at(-1))
  )
  const numberedReferences = externalCaptions.length > 0 && referenceHeader
  const continuedReview =
    externalCaptions.some(
      (caption) =>
        /\bcontinued\b/i.test(caption.lines.join(' ')) &&
        Math.min(caption.rect[2], right) - Math.max(caption.rect[0], left) > 0
    ) && !!referenceHeader
  const minimumRecords = continuedReview ? 3 : 6
  const repeated = columnRects.map((_, column) => {
    const counts = new Map()
    if (column > 0 && column < columns.length - 1) {
      for (const line of sourceLines) {
        const text = recordKey(line.texts[column])
        // Count complete record starts, not the second line of a wrapped model
        // name (which can repeat just as often as its first line).
        if (
          line.parts[0].length &&
          /^\(\s*\p{L}/u.test(line.texts.at(-1)) &&
          /[a-z]{2}/i.test(text)
        )
          counts.set(text, (counts.get(text) ?? 0) + 1)
      }
    }
    return new Set([...counts].filter(([, count]) => count >= minimumRecords).map(([text]) => text))
  })
  const recordStarts = sourceLines.filter(
    ({ parts, texts }) =>
      parts[0]?.length &&
      parts.filter((part) => part.length).length >= 3 &&
      ((numberedReferences &&
        parts[0][0].rect[1] > union(referenceHeader.group)[3] &&
        /^(?:\[\s*\d+(?:\s*[,–−-]\s*\d+)*\s*\]|\(\s*\d+(?:\s*[,–−-]\s*\d+)*\s*\))$/u.test(
          texts.at(-1)
        )) ||
        repeated.some(
          (values, column) =>
            values.size &&
            texts[column] &&
            (values.has(recordKey(texts[column])) || /^\(\s*\p{L}/u.test(texts.at(-1)))
        ))
  )
  const topAligned = recordStarts.filter(({ group }) =>
    rows.some(
      (row) =>
        Math.abs(row.rect[1] - union(group)[1]) <=
        Math.max(...group.map((item) => item.height)) * 1.25
    )
  )
  // Short continued sections can have every model band shifted upward into the
  // preceding wrapped description. Require a citation for every new record and
  // agreement with the model's record count before using these source starts.
  const citationAlignedContinuation =
    continuedReview &&
    recordStarts.length === rows.length - 1 &&
    recordStarts.every(({ texts }) => /^\(\s*\p{L}/u.test(texts.at(-1)))
  if (
    recordStarts.length >= minimumRecords &&
    recordStarts.length >= rows.length * 0.6 &&
    (topAligned.length >= recordStarts.length * 0.6 || citationAlignedContinuation)
  ) {
    const starts = recordStarts.map(({ group }) => union(group)[1])
    const lineBounds = groups.map(union)
    const boundaries = starts.map((start) => {
      const preceding = lineBounds.filter((rect) => rect[3] <= start)
      return preceding.length ? (Math.max(...preceding.map((rect) => rect[3])) + start) / 2 : start
    })
    const headers = rows.filter((row) => row.rect[3] <= starts[0])
    // A continued section may begin with the end of the preceding column's last
    // record. Keep it as an unlabeled row rather than inventing a new owner.
    const carryOver =
      continuedReview && headers.length
        ? groups
            .flat()
            .filter(
              (item) => item.rect[1] >= headers.at(-1).rect[3] && item.rect[3] <= boundaries[0]
            )
        : []
    rows.splice(
      0,
      rows.length,
      ...headers,
      ...(carryOver.length
        ? [{ rect: [left, union(carryOver)[1], right, boundaries[0]], origin: 'source-text' }]
        : []),
      ...boundaries.map((start, index) => ({
        rect: [left, start, right, boundaries[index + 1] ?? bottom],
        origin: 'source-text'
      }))
    )
    repairs.push('text-supported-wrapped-records-recovered')
  }
}
