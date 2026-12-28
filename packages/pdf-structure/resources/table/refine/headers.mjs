// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import {
  joinHorizontalTableRules,
  hasHorizontalTableRuleBetween
} from '../../shared/table-rules.mjs'
import { intersectionArea as intersect, rectArea as area } from '../../shared/geometry.mjs'
import {
  recoverWrappedSampleHeaderBand,
  recoverClippedHeading
} from '../headers/native-header-grid.mjs'
import { union, inside } from '../geometry.mjs'
import { captionKind } from '../../shared/caption-kind.mjs'
import {
  repairWrappedTableRows,
  remapSourceRowSpans,
  coalesceSampleSizeHeader,
  repairCompleteNarrativeBoundary,
  repairCompletePairedIdentifierBoundary,
  repairCompleteWholeHyphenatedHeaderBand,
  repairCompletePairedDomainTopology,
  recoverNativeTerminalRuledBand
} from '../row-repair.mjs'
import { recoverRuledStubGrid } from '../grids/ruled-stub-grid.mjs'
import {
  recoverClosedNativeHeaderBands,
  recoverSegmentedCohortHeaderBands,
  recoverSplitBorderHeaderBands,
  recoverSegmentedParentBands,
  recoverRuledHeaderBands,
  recoverRepeatedHeaderHierarchy,
  readSourceRow
} from '../source-records.mjs'
import {
  recoverSourceHeaderTree,
  hasNativeNestedHeader,
  recoverNativeCoefficientRecordBoundary
} from './operations/headers.mjs'
import { proveNativePostfixHeaderCuts } from '../headers/native-postfix-header.mjs'

export function recoverWrappedHeaderRows(ctx) {
  const {
    items,
    clippedCrop,
    rows,
    columns,
    columnOf,
    left,
    right,
    repairs,
    recordGrid,
    externalCaptions,
    sourceRules,
    bottom
  } = ctx

  const groups = []
  ctx.groups = groups
  for (const item of items
    .filter((i) => i.horizontal)
    .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
    const group = groups.find(
      (g) => Math.abs(g[0].baseline - item.baseline) <= Math.max(g[0].height, item.height) * 0.35
    )
    if (group) group.push(item)
    else groups.push([item])
  }
  if (clippedCrop.recoveredSimpleBody && rows.length === 1 && columns.length >= 3) {
    const numeric = (text) => /^[<>≤≥−+-]?\d[\d.,%()±–—+/<>=-]*$/u.test(text.trim())
    const bodyGroups = groups.filter((group) => {
      const parts = columns.map((_, column) => group.filter((item) => columnOf(item) === column))
      const values = parts.slice(1)
      return (
        parts[0].length === 1 &&
        /\p{L}/u.test(parts[0][0].text.trim()) &&
        values.filter((part) => part.length === 1 && numeric(part[0].text)).length >= 2 &&
        values.every((part) => part.length === 0 || (part.length === 1 && numeric(part[0].text))) &&
        group[0].rect[1] > rows[0].rect[3]
      )
    })
    if (bodyGroups.length >= 2) {
      rows[0].rect[3] =
        (rows[0].rect[3] + Math.min(...bodyGroups.map((group) => group[0].rect[1]))) / 2
      rows.push(
        ...bodyGroups.map((group) => ({
          rect: [
            left,
            Math.min(...group.map((item) => item.rect[1])),
            right,
            Math.max(...group.map((item) => item.rect[3]))
          ],
          origin: 'source-text'
        }))
      )
      rows.sort((a, b) => a.rect[1] - b.rect[1])
      repairs.push('clipped-simple-body-rows-recovered')
    }
  }
  // Wide benchmark tables can place two complete records inside one broad model
  // row. The model then serializes every value pair into one cell, even though
  // the source has two independent baselines. Recover those physical rows before
  // cell ownership is resolved. Require near-complete numeric lanes in every
  // baseline and no full-width rule between them; wrapped prose and ordinary
  // multiline cells therefore remain on their original model row.
  if (!recordGrid && externalCaptions.length && columns.length >= 8 && rows.length >= 2) {
    const numericValue = (text) => /^[<>≤≥−+-]?\d[\d.,%()±–—+/<>=-]*$/.test(text.trim())
    const lane = (group) => {
      const byColumn = new Map()
      for (const item of group) {
        const column = columnOf(item)
        if (column >= 0) {
          if (!byColumn.has(column)) byColumn.set(column, [])
          byColumn.get(column).push(item)
        }
      }
      const values = [...byColumn.entries()].filter(
        ([column, parts]) => column > 0 && parts.length === 1 && numericValue(parts[0].text)
      )
      return { byColumn, values }
    }
    // Intersecting ink can extend into the adjacent model row. Assign each
    // baseline group once against the original rows before replacing any row;
    // an ambiguous center cannot prove that this row contains two records.
    const groupOwners = new Map(
      groups.map((group) => [
        group,
        rows.filter((row) =>
          group.every((item) => {
            const center = (item.rect[1] + item.rect[3]) / 2
            return center >= row.rect[1] && center < row.rect[3]
          })
        )
      ])
    )
    // A detector can combine two independently captioned, three-rule tables.
    // Their row domains are established by the later complete-owner splitter;
    // do not reinterpret that composite owner's existing row geometry here.
    const horizontal = joinHorizontalTableRules(sourceRules, 0.01, 0)
    const captionFrames = externalCaptions.flatMap((caption) => {
      const edges = horizontal
        .filter(
          (rule) =>
            Math.abs(rule[0] - caption.rect[0]) < 0.02 &&
            Math.abs(rule[2] - caption.rect[2]) < 0.02 &&
            rule[1] > caption.rect[3] &&
            rule[1] < bottom
        )
        .sort((a, b) => a[1] - b[1])
      if (
        edges.length !== 3 ||
        edges[0][1] - caption.rect[3] >= Math.min(...items.map((item) => item.height)) ||
        edges[0][2] <= left ||
        edges[0][0] >= right
      )
        return []
      return [{ caption, edges, rect: [edges[0][0], edges[0][1], edges[0][2], edges[2][1]] }]
    })
    const independentCaptionDomains =
      captionFrames.length === 2 &&
      captionFrames[0].caption.page === captionFrames[1].caption.page &&
      (captionFrames[0].rect[2] < captionFrames[1].rect[0] ||
        captionFrames[1].rect[2] < captionFrames[0].rect[0]) &&
      items.every(
        (item) =>
          item.horizontal &&
          captionFrames.filter(
            ({ rect, edges }) =>
              item.rect.every((v, n) => (n < 2 ? v >= rect[n] : v <= rect[n])) &&
              !edges.some((edge) => item.rect[1] < edge[1] && item.rect[3] > edge[1])
          ).length === 1
      )
    let recovered = false
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index]
      const candidates = groups
        .filter(
          (group) =>
            (independentCaptionDomains ||
              (groupOwners.get(group).length === 1 && groupOwners.get(group)[0] === row)) &&
            group.every((item) => intersect(row.rect, item.rect) > 0)
        )
        .sort((a, b) => a[0].baseline - b[0].baseline)
      if (candidates.length < 2) continue
      const height = Math.max(...candidates.flat().map((item) => item.height))
      if (
        candidates.some(
          (group, n) =>
            !group.length ||
            (n && group[0].baseline - candidates[n - 1].at(-1).baseline < height * 0.7) ||
            (n && group[0].baseline - candidates[n - 1].at(-1).baseline > height * 2.5)
        )
      )
        continue
      const lanes = candidates.map(lane)
      if (
        lanes.some(
          ({ byColumn, values }) =>
            byColumn.size < columns.length - 1 ||
            values.length < columns.length - 3 ||
            !byColumn.get(0)?.some((item) => /\p{L}/u.test(item.text))
        )
      )
        continue
      if (
        candidates.slice(1).some((group, n) => {
          const top = Math.max(...candidates[n].map((item) => item.rect[3]))
          const bottom = Math.min(...group.map((item) => item.rect[1]))
          return ctx.rules.some(
            (rule) =>
              rule[1] === rule[3] &&
              rule[1] > top &&
              rule[1] < bottom &&
              rule[0] <= left + height &&
              rule[2] >= right - height
          )
        })
      )
        continue
      const bounds = [row.rect[1]]
      for (let n = 1; n < candidates.length; n++) {
        const above = Math.max(...candidates[n - 1].map((item) => item.rect[3]))
        const below = Math.min(...candidates[n].map((item) => item.rect[1]))
        bounds.push((above + below) / 2)
      }
      bounds.push(row.rect[3])
      const replacement = candidates.map((group, n) => ({
        rect: [left, bounds[n], right, bounds[n + 1]],
        origin: 'source-text'
      }))
      rows.splice(index, 1, ...replacement)
      recovered = true
      repairs.push('stacked-wide-record-rows-recovered')
    }
    if (recovered) rows.sort((a, b) => a.rect[1] - b.rect[1])
  }
}

export function recoverStackedHeaderBands(ctx) {
  const {
    recordGrid,
    rows,
    tableCrop,
    captions,
    sourceRules,
    repairs,
    objects,
    groups,
    columnRects,
    externalCaptions,
    columns,
    right,
    left,
    columnOf,
    bottom,
    items
  } = ctx

  // A single ruled sample header can wrap only its cohort labels above the
  // detector row. Native band ownership keeps all four titles in one row.
  const wrappedSampleBand =
    !recordGrid && rows.length
      ? recoverWrappedSampleHeaderBand(tableCrop.table, ctx.pageItems, captions, sourceRules)
      : undefined
  if (wrappedSampleBand) {
    rows[0].rect[1] = Math.min(rows[0].rect[1], wrappedSampleBand[1])
    repairs.push('leading-header-line-recovered')
  }
  ctx.clippedWrappedHeader = !recordGrid
    ? recoverClippedHeading({
        rows,
        objects,
        groups,
        columnRects,
        rules: ctx.rules,
        repairs,
        captioned: externalCaptions.length > 0
      })
    : undefined
  // A continued narrative table can start with the tail of the previous
  // page's record, with every stub column blank. A ruled repeated header and
  // the next complete record bound that tail; do not invent values for blanks
  // or let a shifted model row absorb the final line of the earlier record.
  if (
    !recordGrid &&
    columns.length >= 4 &&
    externalCaptions.some((c) => /\bcontinued\b/i.test(c.lines.join(' ')))
  ) {
    const header = objects.find((o) => o.label === 'table column header')
    const headerBottom =
      header &&
      ctx.rules
        .filter(
          (r) =>
            r[1] === r[3] &&
            r[1] >= header.rect[3] - 4 &&
            r[1] <= header.rect[3] + 20 &&
            r[2] - r[0] >= (right - left) * 0.9
        )
        .sort((a, b) => a[1] - b[1])[0]?.[1]
    const next =
      headerBottom &&
      groups.find(
        (g) =>
          union(g)[1] > headerBottom &&
          g.some((i) => columnOf(i) === 0) &&
          new Set(g.map(columnOf)).size >= Math.ceil(columns.length / 2)
      )
    if (next) {
      const start = union(next)[1]
      const tail = groups.filter((g) => union(g)[1] >= headerBottom && union(g)[3] < start)
      const tailItems = tail.flat()
      const nextRow = rows.find((row) => next.every((i) => inside(row.rect, i)))
      if (
        nextRow &&
        tail.length >= 3 &&
        new Set(tailItems.map(columnOf)).size >= 2 &&
        tailItems.every((i) => columnOf(i) > 0) &&
        tail.every(
          (g, n) =>
            !n ||
            g[0].baseline - tail[n - 1][0].baseline <=
              Math.max(g[0].height, tail[n - 1][0].height) * 1.6
        ) &&
        !rows.some((row) => row !== nextRow && tailItems.some((i) => inside(row.rect, i))) &&
        !ctx.rules.some((r) => r[1] === r[3] && r[1] > headerBottom && r[1] < start)
      ) {
        const split = (union(tailItems)[3] + start) / 2
        rows.push({ rect: [left, headerBottom, right, split], origin: 'source-text' })
        nextRow.rect[1] = split
        repairs.push('text-supported-row-recovered')
        // A tight final wrap within the same populated column is still part
        // of the last record, provided it remains inside the detector crop.
        for (const g of groups.filter((g) => (union(g)[1] + union(g)[3]) / 2 > nextRow.rect[3])) {
          if (
            union(g)[3] > bottom ||
            !g.every(
              (i) =>
                columnOf(i) > 0 &&
                !rows.some((row) => row !== nextRow && inside(row.rect, i)) &&
                items.some(
                  (p) =>
                    inside(nextRow.rect, p) &&
                    columnOf(p) === columnOf(i) &&
                    i.baseline > p.baseline &&
                    i.baseline - p.baseline <= i.height * 1.6
                )
            ) ||
            ctx.rules.some((r) => r[1] === r[3] && r[1] >= nextRow.rect[3] && r[1] <= union(g)[1])
          )
            break
          nextRow.rect[3] = union(g)[3]
          repairs.push('recovered-row-continuation-included')
        }
      }
    }
  }
  // A wrapped header can start above every model row. Recover its leading
  // line only when the following header text supplies explicit ownership:
  // a confidence level or a parent title aligned with its sample size.

  if (!recordGrid && rows.length && externalCaptions.length && groups[0]?.length) {
    const leading = groups[0]
    const rect = union(leading)
    const height = Math.max(...leading.map((item) => item.height))
    const next = groups[1] ?? []
    // A single parent label can sit on its own line above the final leaf
    // heading (for example, “Three-Way” above “Interaction”). The model may
    // detect only the lower line. Require the same column, a full-width top
    // rule, and the native column-header band before extending that cell.
    const stackedHeaderColumn =
      leading.length === 1 &&
      next.find(
        (item) =>
          columnOf(item) >= 0 &&
          columnOf(item) === columnOf(leading[0]) &&
          /^[A-Z]/.test(item.text.trim()) &&
          item.rect[1] > leading[0].rect[3] &&
          item.rect[1] - leading[0].rect[3] <= height * 1.5
      )
    const headerBand = objects.find(
      (object) =>
        object.label === 'table column header' && next.some((item) => inside(object.rect, item))
    )
    const fullWidthRule = (rule) =>
      rule[1] === rule[3] &&
      rule[0] <= (headerBand?.rect[0] ?? left) + 2 &&
      rule[2] >= (headerBand?.rect[2] ?? right) - 2
    const stackedHeader =
      stackedHeaderColumn &&
      /\p{L}/u.test(leading[0].text) &&
      headerBand &&
      ctx.rules.some(
        (rule) => fullWidthRule(rule) && rule[1] <= rect[1] && rect[1] - rule[1] <= height * 1.5
      ) &&
      ctx.rules.some(
        (rule) =>
          fullWidthRule(rule) &&
          rule[1] >= headerBand.rect[3] - height &&
          rule[1] <= headerBand.rect[3] + height
      )
    const confidencePrefix =
      leading.length === 1 &&
      /^(?:90|95|99)%$/.test(leading[0].text.trim()) &&
      next.some(
        (item) =>
          /^confidence$/i.test(item.text.trim()) &&
          Math.abs(item.rect[0] - rect[0]) < 1 &&
          item.baseline - leading[0].baseline < height * 1.5
      )
    // A centered population title above its sample-size line is one wrapped
    // header. Matching native rules bound both, independently of model cuts.
    const sampleChild =
      leading.length === 1 &&
      /^[\p{L}][\p{L}\s()/-]*$/u.test(leading[0].text.trim()) &&
      objects.some((o) => o.label === 'table column header') &&
      items.find(
        (i) =>
          /^N\s*=\s*\d+\s*\(%\)$/i.test(i.text.trim()) &&
          i.baseline - leading[0].baseline > height * 0.8 &&
          i.baseline - leading[0].baseline < height * 1.6 &&
          Math.abs(i.rect[0] + i.rect[2] - rect[0] - rect[2]) < height * 0.5 &&
          objects.some((o) => o.label === 'table column header' && inside(o.rect, i))
      )
    const ruledSample =
      sampleChild &&
      ctx.rules.some(
        (a) =>
          a[1] === a[3] &&
          a[1] <= rect[1] &&
          rect[1] - a[1] < height &&
          a[0] <= rect[0] &&
          a[2] >= rect[2] &&
          ctx.rules.some(
            (b) =>
              b[1] === b[3] &&
              b[1] >= sampleChild.rect[3] &&
              b[1] - sampleChild.rect[3] < height &&
              Math.abs(a[0] - b[0]) < 0.1 &&
              Math.abs(a[2] - b[2]) < 0.1
          )
      )
    const parentTitle =
      leading.length === 1 &&
      /\p{L}/u.test(leading[0].text) &&
      objects.some(
        (object) =>
          object.label === 'table spanning cell' &&
          object.rect[0] <= rect[0] &&
          object.rect[2] >= rect[2] &&
          inside(rows[0].rect, { rect: object.rect }) &&
          /^\([Nn]\s*=\s*\d+\)$/.test(
            items
              .filter((item) => inside(object.rect, item))
              .sort((a, b) => a.rect[0] - b.rect[0])
              .map((item) => item.text)
              .join('')
          ) &&
          items.some((item) => inside(object.rect, item) && Math.abs(item.rect[0] - rect[0]) < 1)
      )
    if (
      (stackedHeader || confidencePrefix || parentTitle || ruledSample) &&
      rect[3] < rows[0].rect[1] &&
      rows[0].rect[1] - rect[1] < height * 2 &&
      (ruledSample ||
        objects.some(
          (object) => object.label === 'table column header' && inside(object.rect, next[0])
        )) &&
      !ctx.rules.some(
        (rule) =>
          rule[1] === rule[3] &&
          rule[1] > rect[3] &&
          rule[1] < rows[0].rect[1] &&
          rule[0] <= rect[0] &&
          rule[2] >= rect[2]
      )
    ) {
      if (stackedHeader) ctx.stackedHeaderCellRect = rect
      else rows[0].rect[1] = rect[1]
      repairs.push('leading-header-line-recovered')
    }
  }
}

export function recoverBracketedHeaders(ctx) {
  const {
    recordGrid,
    rows,
    externalCaptions,
    groups,
    columnOf,
    columnRects,
    repairs,
    left,
    right,
    columns,
    captions,
    items,
    top,
    bottom,
    issues,
    objects
  } = ctx

  const bracketHeaders = []
  ctx.bracketHeaders = bracketHeaders
  // A first-row prediction can start inside the ascenders of a real header.
  // Extend only across one shared text baseline occupying multiple columns.
  if (!recordGrid && rows.length && externalCaptions.length && groups[0]?.length) {
    const heading = groups[0],
      rect = union(heading)
    const height = Math.max(...heading.map((i) => i.height))
    const headerColumns = new Set(heading.map(columnOf).filter((c) => c >= 0))
    if (
      rect[1] < rows[0].rect[1] &&
      rect[3] > rows[0].rect[1] &&
      rows[0].rect[1] - rect[1] < height &&
      headerColumns.size >= 2 &&
      heading.every(
        (i) =>
          /\p{L}/u.test(i.text) &&
          columnRects[columnOf(i)] &&
          i.rect[0] >= columnRects[columnOf(i)][0] - 1 &&
          i.rect[2] <= columnRects[columnOf(i)][2] + 1
      )
    ) {
      rows[0].rect[1] = rect[1]
      repairs.push('clipped-first-header-recovered')
    } else if (
      heading.length === 1 &&
      columnOf(heading[0]) === 0 &&
      /^(?:Characteristic|Characteristics|Variable|Variables|Outcome|Outcomes)$/i.test(
        heading[0].text
      ) &&
      rect[3] < rows[0].rect[1] &&
      rows[0].rect[1] - rect[3] < height * 1.5 &&
      ctx.rules.some(
        (r) =>
          r[1] === r[3] &&
          r[1] <= rect[1] &&
          rect[1] - r[1] < height &&
          r[0] <= left + 4 &&
          r[2] >= right - 4
      ) &&
      ctx.rules.some(
        (r) =>
          r[1] === r[3] &&
          r[1] > rect[3] &&
          r[1] < rows[0].rect[1] &&
          r[0] <= rect[0] &&
          r[2] >= rect[2]
      )
    ) {
      rows.unshift({ rect: [left, rect[1], right, rect[3]], origin: 'source-native-header' })
      repairs.push('ruled-stub-header-recovered')
    } else if (
      rect[3] < rows[0].rect[1] &&
      rows[0].rect[1] - rect[3] < height * 2 &&
      heading.some((i) => /(?:\([Nn]|\b\d+-year\b)/.test(i.text)) &&
      (heading.some((i) => /\b\d+-year\b/.test(i.text)) ||
        (heading.some(
          (i) => columnOf(i) === 0 && /^(?:Characteristics?|Variables?|Outcomes?)$/i.test(i.text)
        ) &&
          heading.filter((i) => /\([Nn]/.test(i.text)).length === columns.length - 1) ||
        ctx.rules.some(
          (r) =>
            r[1] === r[3] &&
            r[1] >= rect[3] &&
            r[1] <= rows[0].rect[1] + 1 &&
            r[2] - r[0] < (right - left) * 0.8 &&
            heading.some(
              (i) => /\([Nn]/.test(i.text) && r[0] <= i.rect[0] + 1 && r[2] >= i.rect[2] - 1
            )
        )) &&
      heading.every((i) =>
        ctx.rules.some(
          (r) =>
            r[1] === r[3] &&
            r[1] >= rect[3] &&
            r[1] <= rows[0].rect[1] + 1 &&
            r[0] <= i.rect[0] + 1 &&
            r[2] >= i.rect[2] - 1
        )
      )
    ) {
      rows.unshift({ rect: [left, rect[1], right, rect[3]], origin: 'source-native-header' })
      repairs.push('ruled-statistical-header-recovered')
      bracketHeaders.push(
        ...ctx.rules.filter(
          (r) =>
            r[1] === r[3] &&
            r[1] >= rect[3] &&
            r[1] <= rows[1].rect[1] + 1 &&
            r[2] - r[0] < (right - left) * 0.8 &&
            heading.some((i) => r[0] <= i.rect[0] + 1 && r[2] >= i.rect[2] - 1)
        )
      )
    }
  }
  if (
    !bracketHeaders.length &&
    rows.length &&
    captions.length &&
    groups[0]?.length >= 2 &&
    groups[0].every(
      (i) =>
        /\p{L}/u.test(i.text) &&
        i.rect[3] < rows[0].rect[1] &&
        rows[0].rect[1] - i.rect[3] < i.height * 2
    )
  ) {
    for (const item of groups[0]) {
      const frame = ctx.rules.find(
        (r) =>
          r[1] === r[3] &&
          Math.abs(r[1] - item.rect[1]) <= 2 &&
          r[0] < item.rect[0] &&
          r[2] > item.rect[2] &&
          [r[0], r[2]].every((x) =>
            ctx.rules.some(
              (v) =>
                v[0] === v[2] &&
                Math.abs(v[0] - x) < 1 &&
                v[1] <= item.rect[1] + 1 &&
                v[3] >= item.rect[1] + item.height * 0.6
            )
          )
      )
      if (frame) bracketHeaders.push(frame)
    }
    if (
      bracketHeaders.length === groups[0].length &&
      bracketHeaders.every((r, i) => !i || r[0] > bracketHeaders[i - 1][2])
    ) {
      rows.unshift({
        rect: [left, union(groups[0])[1], right, union(groups[0])[3]],
        origin: 'source-header'
      })
      repairs.push('bracketed-parent-header-recovered')
    } else bracketHeaders.splice(0)
  }
  // A detected table can have columns but no predicted rows. Recover only a
  // captioned, enclosed header followed by complete labelled numeric records.
  if (!rows.length && columns.length >= 3 && columns.length <= 8) {
    const numericRecord = (group) =>
      group.some((item) => columnOf(item) === 0 && /\p{L}/u.test(item.text)) &&
      columnRects.slice(1).every((_, column) =>
        /^[<>≤≥−+-]?\d[\d\s.,()%±*–−+\-/]*$/.test(
          group
            .filter((item) => columnOf(item) === column + 1)
            .sort((a, b) => a.rect[0] - b.rect[0])
            .map((item) => item.text)
            .join(' ')
            .trim()
        )
      )
    const first = groups.findIndex(numericRecord)
    const header = groups.slice(0, first).flat()
    const records = []
    let complete = first > 0
    for (const group of groups.slice(first)) {
      if (numericRecord(group)) records.push([...group])
      else if (
        records.length &&
        group.every((item) => columnOf(item) === 0 && /^\p{L}/u.test(item.text)) &&
        union(group)[1] >= union(records.at(-1))[3] &&
        group[0].baseline - records.at(-1).at(-1).baseline <= group[0].height * 1.7
      )
        records.at(-1).push(...group)
      else complete = false
    }
    const bounds = union(items)
    const outerRule = (y0, y1) =>
      ctx.rules.some(
        (r) =>
          r[1] === r[3] &&
          r[1] >= y0 &&
          r[1] <= y1 &&
          Math.min(right, r[2]) - Math.max(left, r[0]) >= (right - left) * 0.9
      )
    if (
      complete &&
      records.length >= 2 &&
      header.length &&
      new Set(header.map(columnOf).filter((column) => column > 0)).size === columns.length - 1 &&
      header.every((item) => /\p{L}/u.test(item.text)) &&
      captions.some(
        (caption) =>
          captionKind(caption.lines[0]) === 'table' &&
          caption.rect[3] <= top &&
          top - caption.rect[3] < 40 &&
          Math.min(right, caption.rect[2]) - Math.max(left, caption.rect[0]) > (right - left) * 0.7
      ) &&
      outerRule(top - 2, bounds[1]) &&
      outerRule(bounds[3], bottom + 2)
    ) {
      const bands = [header, ...records]
      rows.push(
        ...bands.map((band) => ({
          rect: [left, union(band)[1], right, union(band)[3]],
          origin: 'source-text'
        }))
      )
      issues.delete('missing-row-or-column')
      repairs.push('missing-numeric-row-bands-recovered')
    }
  }
  // A model data row may start slightly above the header underline. Without
  // respecting that rule, the preceding text header is absorbed into record one.
  if (
    !recordGrid &&
    rows.length >= 2 &&
    columns.length >= 2 &&
    externalCaptions.length &&
    !objects.some((o) => o.label === 'table column header')
  ) {
    const separator = ctx.rules.find((r) => {
      if (
        r[1] !== r[3] ||
        Math.min(right, r[2]) - Math.max(left, r[0]) < (right - left) * 0.9 ||
        r[1] < rows[0].rect[1] ||
        r[1] > rows[0].rect[1] + 3
      )
        return false
      const heading = items.filter((i) => i.horizontal && i.rect[3] <= r[1])
      return (
        heading.length &&
        heading.every((i) => /\p{L}/u.test(i.text)) &&
        new Set(heading.map(columnOf)).size === columns.length &&
        r[1] - Math.min(...heading.map((i) => i.rect[1])) <
          Math.max(...heading.map((i) => i.height)) * 4 &&
        ctx.rules.some(
          (above) =>
            above[1] === above[3] &&
            above[1] <= union(heading)[1] &&
            above[1] >= top - 2 &&
            Math.abs(above[0] - r[0]) < 2 &&
            Math.abs(above[2] - r[2]) < 2
        )
      )
    })
    if (separator) {
      const heading = items.filter((i) => i.horizontal && i.rect[3] <= separator[1])
      rows[0].rect[1] = separator[1]
      rows.unshift({ rect: [left, union(heading)[1], right, separator[1]], origin: 'source-text' })
      repairs.push('ruled-text-header-recovered')
    }
  }
}

export function reconcileMixedHeaderGroups(ctx) {
  const {
    groups,
    columnRects,
    columnOf,
    objects,
    columns,
    externalCaptions,
    right,
    left,
    rows,
    repairs
  } = ctx

  // Small capitals share a baseline but have different top edges. A model cut
  // through that baseline can strand half a heading in the next row. Require
  // two spanning parent labels above column-contained leaf labels and data.
  const numericStart = groups.findIndex((group) => {
    const values = columnRects.slice(1).map((_, c) =>
      group
        .filter((item) => columnOf(item) === c + 1)
        .map((item) => item.text)
        .join(' ')
        .trim()
    )
    return (
      values.filter((value) => /^[<>≤≥−+-]?\d[\d\s.,()%–−+±\-/]*$/.test(value)).length >= 2 &&
      group.some((item) => columnOf(item) === 0 && item.text.trim())
    )
  })
  const modelHeaderTop = Math.min(
    ...objects.filter((o) => o.label === 'table column header').map((o) => o.rect[1])
  )
  const headerGroups =
    numericStart < 0
      ? []
      : groups.slice(0, numericStart).filter((group) => union(group)[3] >= modelHeaderTop)
  // Numeric-row recovery can leave parent names and sample sizes in the same
  // band as their leaf labels. Parallel source underlines establish the split.
  const leafHeader = groups[numericStart - 1]
  ctx.mixedHeaderColumns = []
  ctx.mixedHeaderGroups = []
  if (numericStart >= 2 && leafHeader && columns.length >= 5 && externalCaptions.length) {
    const leafRect = union(leafHeader)
    const parentItems = groups.slice(0, numericStart - 1).flat()
    const parentRect = union(parentItems)
    const underlines = ctx.rules
      .filter(
        (r) =>
          r[1] === r[3] &&
          r[1] >= Math.min(...parentItems.map((i) => i.rect[3])) &&
          r[1] <= leafRect[1] + 1 &&
          r[2] - r[0] < (right - left) * 0.8
      )
      .sort((a, b) => a[0] - b[0])
    const children = underlines.map((r) =>
      leafHeader.filter((i) => i.rect[0] >= r[0] - 2 && i.rect[2] <= r[2] + 2)
    )
    const groupedParents = parentItems.filter((i) =>
      underlines.some((r) => i.rect[0] >= r[0] - 1 && i.rect[2] <= r[2] + 1)
    )
    const independentParents = parentItems.filter((i) => !groupedParents.includes(i))
    const independentColumns = [...new Set(independentParents.map(columnOf))]
    // Statistical comparison headings can occupy both header lines beside
    // underlined treatment groups. Require a complete P-value label in each
    // independent column; never infer a group from proximity alone.
    const mixed =
      groupedParents.length > 0 &&
      independentColumns.length > 0 &&
      independentColumns.every((column) => {
        const parent = independentParents.filter((i) => columnOf(i) === column)
        const child = leafHeader.filter((i) => columnOf(i) === column)
        return (
          column > 0 &&
          parent.some((i) => /\p{L}/u.test(i.text)) &&
          /^\(p\s*value\)$/i.test(
            child
              .map((i) => i.text)
              .join(' ')
              .trim()
          ) &&
          [...parent, ...child].every(
            (i) =>
              i.rect[0] >= columnRects[column][0] - 1 && i.rect[2] <= columnRects[column][2] + 1
          ) &&
          !children.some((g) => g.some((i) => columnOf(i) === column))
        )
      })
    const groupRect = mixed ? union(groupedParents) : parentRect
    const oldHeader = rows.filter((r) => r.rect[1] < leafRect[3])
    if (
      underlines.length >= 2 &&
      groupRect[3] < leafRect[1] &&
      leafRect[3] - parentRect[1] <= Math.max(...leafHeader.map((i) => i.height)) * 5 &&
      objects.some((o) => o.label === 'table column header' && intersect(o.rect, leafRect) > 0) &&
      underlines.every(
        (r, n) =>
          (!n || (r[0] > underlines[n - 1][2] && Math.abs(r[1] - underlines[0][1]) < 1)) &&
          r[1] >= groupRect[3] &&
          parentItems.some(
            (i) => /\p{L}/u.test(i.text) && i.rect[0] >= r[0] && i.rect[2] <= r[2]
          ) &&
          new Set(children[n].map(columnOf)).size >= 2
      ) &&
      (mixed || independentParents.length === 0) &&
      leafHeader.every(
        (i) =>
          columnOf(i) === 0 ||
          children.some((g) => g.includes(i)) ||
          (mixed && independentColumns.includes(columnOf(i)))
      ) &&
      oldHeader.length === 1 &&
      oldHeader.every((r) => r.rect[3] < union(groups[numericStart])[1])
    ) {
      const split = (groupRect[3] + leafRect[1]) / 2
      rows.splice(
        0,
        oldHeader.length,
        { rect: [left, parentRect[1], right, split], origin: 'source-underlined-parent' },
        { rect: [left, split, right, leafRect[3]], origin: 'source-underlined-parent' }
      )
      repairs.push('underlined-parent-band-recovered')
      if (mixed) {
        ctx.mixedHeaderColumns = independentColumns
        ctx.mixedHeaderGroups = children.map((g) => [...new Set(g.map(columnOf))])
      }
    }
  }
  const smallCaps = headerGroups.some((group) =>
    group.some(
      (item) =>
        /^[A-Z]+$/.test(item.text) &&
        group.some(
          (other) =>
            other !== item &&
            /^[A-Z]+$/.test(other.text) &&
            Math.abs(other.baseline - item.baseline) < 0.01 &&
            other.height >= item.height * 1.2 &&
            Math.abs(item.rect[0] - other.rect[2]) < item.height * 0.1
        )
    )
  )
  const parentIndex = smallCaps
    ? headerGroups.findIndex((group) => {
        const runs = []
        for (const item of [...group].sort((a, b) => a.rect[0] - b.rect[0])) {
          const last = runs.at(-1)
          if (last && item.rect[0] - last.rect[2] <= item.height * 0.5)
            last.rect = union([last, item])
          else runs.push({ rect: [...item.rect] })
        }
        return (
          runs.filter(
            (run) =>
              columnRects.filter(
                (bounds) =>
                  intersect([bounds[0], run.rect[1], bounds[2], run.rect[3]], run.rect) /
                    area(run.rect) >
                  0.05
              ).length >= 2
          ).length >= 2
        )
      })
    : -1
  if (
    parentIndex >= 0 &&
    parentIndex < headerGroups.length - 1 &&
    objects.some((o) => o.label === 'table column header') &&
    headerGroups
      .slice(parentIndex + 1)
      .every((group) => group.every((item) => columnOf(item) >= 0)) &&
    headerGroups
      .slice(parentIndex + 1)
      .flat()
      .some((item) => /\p{L}/u.test(item.text))
  ) {
    const parent = union(headerGroups.slice(0, parentIndex + 1).flat())
    const leaf = union(headerGroups.slice(parentIndex + 1).flat())
    if (parent[3] < leaf[1]) {
      const split = (parent[3] + leaf[1]) / 2
      rows.splice(
        0,
        rows.length,
        { rect: [left, parent[1], right, split], origin: 'small-caps-header' },
        { rect: [left, split, right, leaf[3]], origin: 'small-caps-header' },
        ...rows.filter((row) => row.rect[3] >= union(groups[numericStart])[3])
      )
      repairs.push('small-caps-header-recovered')
    }
  }
}

export function restoreCaptionedHeaderBands(ctx) {
  const {
    tableCrop,
    rows,
    items,
    columnOf,
    columnRects,
    repairs,
    recordGrid,
    comparisonRecords,
    regressionBlocks,
    alleleGrid,
    intervalRecords,
    headerlessRecords,
    groups,
    right,
    externalCaptions,
    objects,
    columns,
    cuts
  } = ctx

  if (tableCrop.table.splitCaptionedRegion) {
    // Discard empty bands left where the detector crossed the second caption.
    for (let r = rows.length - 1; r >= 0; r--)
      if (!items.some((i) => inside(rows[r].rect, i))) rows.splice(r, 1)
    // A dangling conjunction belongs to the next lowercase stub when the
    // continuation carries a complete numeric record on the same baseline.
    for (const prefix of items.filter(
      (i) => columnOf(i) === 0 && /\b(?:and|or)$/.test(i.text.trim())
    )) {
      const tail = items
        .filter(
          (i) =>
            columnOf(i) === 0 &&
            /^[a-z]/.test(i.text) &&
            i.baseline > prefix.baseline &&
            i.baseline - prefix.baseline < prefix.height * 1.8 &&
            Math.abs(i.rect[0] - prefix.rect[0]) < prefix.height
        )
        .sort((a, b) => a.baseline - b.baseline)[0]
      if (
        !tail ||
        columnRects
          .slice(1)
          .some(
            (_, c) =>
              !items.some(
                (i) =>
                  columnOf(i) === c + 1 &&
                  Math.abs(i.baseline - tail.baseline) < tail.height * 0.35 &&
                  /^\d+$/.test(i.text.trim())
              )
          )
      )
        continue
      const nearest = (item) =>
        rows.reduce(
          (best, row, r) =>
            Math.abs((row.rect[1] + row.rect[3]) / 2 - item.baseline + item.height / 2) <
            Math.abs(
              (rows[best].rect[1] + rows[best].rect[3]) / 2 - item.baseline + item.height / 2
            )
              ? r
              : best,
          0
        )
      const r = nearest(prefix),
        next = nearest(tail)
      if (next !== r + 1) continue
      rows[next].rect[1] = prefix.rect[1]
      rows.splice(r, 1)
      repairs.push('split-table-wrapped-label-recovered')
    }
  }
  if (
    !recordGrid ||
    ![comparisonRecords, regressionBlocks, alleleGrid, intervalRecords, headerlessRecords].includes(
      recordGrid
    )
  ) {
    const priorRows = [...rows]
    repairWrappedTableRows({
      rows,
      items,
      groups,
      columnRects,
      rules: ctx.rules,
      right,
      repairs,
      captioned: externalCaptions.length > 0,
      headers: objects.filter((o) => o.label === 'table column header')
    })
    // Source spans use row indices. Merging a wrapped row must not shift a
    // later section's span onto the next populated numeric record.
    remapSourceRowSpans(recordGrid, priorRows, rows)
  }
  // A wrapped stub label may sit one baseline above a complete numeric row
  // while the model starts the row at the lower line. Extend that owner's band
  // upward only when the label is unowned and the following line has the same
  // stub plus at least two numeric value columns.
  if (externalCaptions.length) {
    for (let index = 0; index + 1 < groups.length; index++) {
      const head = groups[index],
        tail = groups[index + 1]
      const headColumns = new Set(head.map(columnOf)),
        tailColumns = new Set(tail.map(columnOf))
      const owner = rows.find((row) => tail.every((item) => inside(row.rect, item)))
      const values = tail.filter(
        (item) => columnOf(item) > 0 && /^[<>≤≥−+-]?\d[\d.,%()±–−+\-/]*$/.test(item.text.trim())
      )
      if (
        !owner ||
        headColumns.size !== 1 ||
        !headColumns.has(0) ||
        !tailColumns.has(0) ||
        head.some((item) => rows.some((row) => inside(row.rect, item))) ||
        head.length !== 1 ||
        !/^[A-Z][\p{L}\s-]*$/u.test(head[0].text.trim()) ||
        values.length < 2 ||
        head[0].baseline - tail[0].baseline > 0 ||
        tail[0].baseline - head[0].baseline > head[0].height * 1.6 ||
        hasHorizontalTableRuleBetween(ctx.rules, head[0].rect[3], tail[0].rect[1])
      )
        continue
      owner.rect[1] = Math.min(owner.rect[1], head[0].rect[1])
      repairs.push('wrapped-source-label-recovered')
    }
  }
  // A ruled face can contain several source records with shared statistics.
  // Do not collapse an already verified grid back into physical rule bands.
  const ruledStubGrid =
    externalCaptions.length && !recordGrid?.completeSpans
      ? recoverRuledStubGrid(tableCrop.table.cropRect, columns, items, ctx.rules)
      : undefined
  ctx.ruledStubGrid = ruledStubGrid
  if (ruledStubGrid) {
    const { xs, ys } = ruledStubGrid
    rows.splice(
      0,
      rows.length,
      ...ys.slice(1).map((y, r) => ({
        rect: [xs[0], ys[r], xs.at(-1), y],
        origin: 'source-ruled-stub'
      }))
    )
    columnRects.splice(
      0,
      columnRects.length,
      ...xs.slice(1).map((x, c) => [xs[c], ys[0], x, ys.at(-1)])
    )
    cuts.splice(0, cuts.length, ...xs.slice(1, -1))
    ctx.recoveredHeaderCuts = undefined
    repairs.push('closed-stub-grid-recovered')
  }
}

export function recoverCountedHeaderGroups(ctx) {
  const {
    rows,
    columns,
    externalCaptions,
    groups,
    items,
    columnOf,
    columnRects,
    repairs,
    recordGrid,
    right,
    left,
    objects,
    top
  } = ctx

  // Some tables put compact group headers, each with an inline sample size,
  // above the detected header band. The labels are not model spans, but
  // repeated n/% child pairs and numeric records below give a deterministic
  // two-column parent layout. Recover only that complete pattern so ordinary
  // prose above a table is not claimed as a header.

  if (rows.length >= 3 && columns.length >= 6 && externalCaptions.length) {
    const leadingGroups = groups.filter((group) => {
      const rect = union(group),
        height = Math.max(...group.map((item) => item.height))
      const compact = group
        .map((item) => item.text)
        .join('')
        .replace(/\s+/g, '')
      return (
        rect[3] < rows[0].rect[1] &&
        rows[0].rect[1] - rect[3] <= height * 3 &&
        /^(?:[\p{L}\d]+\(?n=\d+\)){3,}$/u.test(compact) &&
        group.filter((item) => /^[\p{L}][\p{L}\d]*\s*\(?$/u.test(item.text)).length >= 3
      )
    })
    const leading = leadingGroups[0]
    const childRow = rows[1]
    if (leading && childRow) {
      const childItems = items.filter(
        (item) =>
          inside(childRow.rect, item) && /^(?:n|%)$/i.test(item.text.trim()) && columnOf(item) > 0
      )
      const childColumns = [...new Set(childItems.map(columnOf))].sort((a, b) => a - b)
      const labelItems = leading.filter(
        (item) =>
          /^[\p{L}][\p{L}\d]*\s*\(?$/u.test(item.text) && !/^(?:n|c|p)$/i.test(item.text.trim())
      )
      const starts = labelItems
        .map((label) =>
          childColumns.reduce(
            (best, column) =>
              Math.abs(
                (columnRects[column][0] + columnRects[column][2]) / 2 -
                  (label.rect[0] + label.rect[2]) / 2
              ) <
              Math.abs(
                (columnRects[best][0] + columnRects[best][2]) / 2 -
                  (label.rect[0] + label.rect[2]) / 2
              )
                ? column
                : best,
            childColumns[0] ?? -1
          )
        )
        .filter((column, index, all) => column >= 0 && all.indexOf(column) === index)
      const numericRows = rows.slice(2).filter((row) => {
        const values = items.filter(
          (item) => inside(row.rect, item) && childColumns.includes(columnOf(item))
        )
        return values.filter((item) => /\d/.test(item.text)).length >= childColumns.length
      })
      if (
        starts.length === 3 &&
        childColumns.length >= 6 &&
        starts.every((column, index) => column === childColumns[index * 2]) &&
        numericRows.length >= 2
      ) {
        ctx.compactCountHeaderStarts = starts
        rows[0].rect[1] = Math.min(rows[0].rect[1], union(leading)[1])
        repairs.push('compact-treatment-header-recovered')
      }
    }
  }
  // A missed parent tier above two repeated statistical triplets needs its
  // own row. Native underlines delimit each parent; the six leaf headings
  // must already belong to the first model row and remain separate cells.

  if (!recordGrid && externalCaptions.length && columns.length === 7 && rows.length) {
    const leading = groups[0] ?? [],
      leaf = groups[1] ?? []
    const height = Math.max(...leading.map((item) => item.height))
    const parentRect = union(leading),
      leafRect = union(leaf)
    const frames = ctx.rules
      .filter(
        (rule) =>
          rule[1] === rule[3] &&
          rule[1] > parentRect[3] &&
          rule[1] < leafRect[1] &&
          rule[2] - rule[0] < (right - left) * 0.6
      )
      .sort((a, b) => a[0] - b[0])
    const parents = frames.map((rule) => ({
      rule,
      tokens: leading.filter((item) => item.rect[0] >= rule[0] - 1 && item.rect[2] <= rule[2] + 1),
      columns: columnRects.flatMap((rect, column) =>
        (rect[0] + rect[2]) / 2 >= rule[0] && (rect[0] + rect[2]) / 2 <= rule[2] ? [column] : []
      )
    }))
    if (
      leading.length >= 2 &&
      parentRect[3] < rows[0].rect[1] &&
      leafRect[1] - parentRect[3] <= height * 2 &&
      leaf.every((item) => inside(rows[0].rect, item)) &&
      objects.some(
        (object) =>
          object.label === 'table column header' && leaf.every((item) => inside(object.rect, item))
      ) &&
      parents.length === 2 &&
      parents[0].rule[2] < parents[1].rule[0] &&
      Math.abs(parents[0].rule[1] - parents[1].rule[1]) < 1 &&
      leading.every((item) => parents.some((parent) => parent.tokens.includes(item))) &&
      parents.every(
        ({ tokens, columns: covered }, index) =>
          tokens.some((item) => /\p{L}/u.test(item.text)) &&
          tokens.every((item, n) => !n || item.rect[0] - tokens[n - 1].rect[2] <= height * 0.5) &&
          covered.length === 3 &&
          covered.every((column, n) => column === 1 + index * 3 + n) &&
          covered
            .map((column) =>
              leaf
                .filter((item) => columnOf(item) === column)
                .map((item) => item.text)
                .join('')
                .replace(/\s+/g, '')
                .toLowerCase()
            )
            .join('|') === 'oddsratio|95%ci|p-value'
      )
    ) {
      ctx.sourceGroupedHeaderSpans = parents
      const split = parents[0].rule[1]
      rows[0].rect[1] = split
      rows.unshift({
        rect: [left, parentRect[1], right, split],
        origin: 'source-detached-parent-header'
      })
      repairs.push('ruled-group-header-recovered')
    }
  }
  // A native header may continue on a short line immediately above the first
  // model row. Recover only a same-column continuation inside a captioned
  // table; a nearby rule or a non-header row keeps the source independent.
  if (!recordGrid && rows.length && externalCaptions.length) {
    const modelHeader = objects.find((object) => object.label === 'table column header')
    const firstRow = rows[0]
    const headerOverlap =
      modelHeader &&
      intersect([left, firstRow.rect[1], right, firstRow.rect[3]], modelHeader.rect) /
        area([left, firstRow.rect[1], right, firstRow.rect[3]])
    if (modelHeader && headerOverlap > 0.5) {
      const lowerHeaderItems = items.filter(
        (item) =>
          item.horizontal &&
          inside(firstRow.rect, item) &&
          columnOf(item) >= 0 &&
          /\p{L}/u.test(item.text)
      )
      const statisticalContinuation = (item) =>
        /(?:post\s+hoc|pairwise|statistical|comparison|p[- ]?value)/iu.test(
          items
            .filter(
              (peer) =>
                peer.horizontal &&
                Math.abs(peer.baseline - item.baseline) <= item.height * 0.35 &&
                Math.abs(peer.rect[1] - item.rect[1]) <= item.height * 0.35 &&
                peer.rect[1] >= item.rect[1] - item.height * 0.2 &&
                peer.rect[3] <= firstRow.rect[1]
            )
            .sort((a, b) => a.rect[0] - b.rect[0])
            .map((peer) => peer.text)
            .join(' ')
        )
      const continuations = items.filter(
        (item) =>
          item.horizontal &&
          item.rect[3] <= firstRow.rect[1] &&
          firstRow.rect[1] - item.rect[3] <= item.height * 2.5 &&
          item.rect[1] >= top &&
          item.rect[0] >= left &&
          item.rect[2] <= right &&
          item.text.trim().length >= 3 &&
          /\p{Ll}/u.test(item.text) &&
          statisticalContinuation(item) &&
          !/[.!?]$/u.test(item.text.trim()) &&
          lowerHeaderItems.some(
            (headerItem) =>
              columnOf(headerItem) === columnOf(item) &&
              Math.abs(headerItem.rect[0] - item.rect[0]) <= item.height * 2
          ) &&
          !ctx.rules.some(
            (rule) =>
              rule[1] === rule[3] &&
              rule[1] > item.rect[3] &&
              rule[1] < firstRow.rect[1] &&
              rule[0] <= item.rect[0] &&
              rule[2] >= item.rect[2]
          )
      )
      if (continuations.length) {
        const topmost = Math.min(...continuations.map((item) => item.rect[1]))
        firstRow.rect[1] = topmost
        repairs.push('detached-header-continuation-recovered')
      }
    }
  }
}

export function recoverCohortHeaderBands(ctx) {
  const {
    objects,
    columnRects,
    externalCaptions,
    recordGrid,
    items,
    sourceRules,
    top,
    rows,
    repairs,
    left,
    right
  } = ctx

  const modelHeaderBottom = Math.max(
    ...objects.filter((o) => o.label === 'table column header').map((o) => o.rect[3])
  )
  const cohortCuts = [columnRects[0]?.[0], ...columnRects.map((c) => c[2])]
  // A complete native header face tree can refine a recovered body grid too.
  // Retain the body's row objects so existing source spans survive the new
  // header depth. Decline if replacing a predicted header would lose body ink.
  if (
    Number.isFinite(modelHeaderBottom) &&
    externalCaptions.length &&
    !(recordGrid?.completeSpans && recordGrid.headerRows?.length > 1)
  ) {
    const height = Math.max(...items.map((item) => item.height))
    const edges = joinHorizontalTableRules(sourceRules)
      .filter(
        (rule) =>
          rule[1] === rule[3] &&
          rule[0] <= cohortCuts[0] + height &&
          rule[2] >= cohortCuts.at(-1) - height &&
          Math.abs(rule[1] - modelHeaderBottom) <= height * 2
      )
      .sort((a, b) => Math.abs(a[1] - modelHeaderBottom) - Math.abs(b[1] - modelHeaderBottom))
    for (const edge of edges) {
      const source = items.filter(
        (item) => item.horizontal && (item.rect[1] + item.rect[3]) / 2 < edge[1]
      )
      // The detected crop can start just inside a closed native frame. Use
      // its unique nearby top border only when it precedes all header ink
      // and does not cross caption ink; the closed-face proof stays exact.
      const sourceTop = Math.min(...source.map((item) => item.rect[1]))
      const nativeTops = [
        ...new Set(
          joinHorizontalTableRules(sourceRules)
            .filter(
              (rule) =>
                rule[1] === rule[3] &&
                Math.abs(top - rule[1]) < height &&
                rule[1] < sourceTop &&
                rule[0] <= cohortCuts[0] + height &&
                rule[2] >= cohortCuts.at(-1) - height &&
                !externalCaptions.some(
                  (caption) => caption.rect[3] > rule[1] && caption.rect[1] < sourceTop
                )
            )
            .map((rule) => rule[1])
        )
      ]
      const headerTop = nativeTops.length === 1 ? nativeTops[0] : top
      const recovered =
        recoverClosedNativeHeaderBands(source, cohortCuts, sourceRules, headerTop, edge[1]) ??
        recoverSourceHeaderTree(source, cohortCuts, sourceRules, headerTop, edge[1])
      if (!recovered) continue
      const body = rows.filter((row) => (row.rect[1] + row.rect[3]) / 2 > edge[1])
      const bodyItems = items.filter((item) => !source.includes(item))
      if (
        !body.length ||
        body.some((row) => source.some((item) => inside(row.rect, item))) ||
        bodyItems.some((item) => !body.some((row) => inside(row.rect, item)))
      )
        continue
      const previous = [...rows]
      rows.splice(
        0,
        rows.length,
        ...recovered.rows.map((rect) => ({ rect, origin: 'source-header' })),
        ...body
      )
      remapSourceRowSpans(recordGrid, previous, rows)
      ctx.sourceHeaderBands = { ...recovered, bottom: edge[1] }
      repairs.push('ruled-group-header-recovered')
      break
    }
  }
  // A native header tree may end in an ink gap instead of a full-width rule.
  // Strict hierarchy/sibling evidence can replace only its header rows, even
  // when the body already has a source grid. Preserve every body token/span.
  if (
    !ctx.sourceHeaderBands &&
    Number.isFinite(modelHeaderBottom) &&
    externalCaptions.length &&
    !(recordGrid?.completeSpans && recordGrid.headerRows?.length > 1)
  ) {
    const height = Math.max(
      ...items.filter((item) => item.rect[3] <= modelHeaderBottom).map((item) => item.height)
    )
    // The model can label the first body record as a header. Only nearby
    // physical ink gaps are candidates; the strict tree proves its topology.
    const ends = [...new Set(items.map((item) => item.rect[3]))]
      .filter((end) => Math.abs(end - modelHeaderBottom) <= height * 2)
      .sort((a, b) => Math.abs(a - modelHeaderBottom) - Math.abs(b - modelHeaderBottom))
    for (const end of ends) {
      const source = items.filter(
        (item) => item.horizontal && item.rect[1] >= top && item.rect[3] <= end
      )
      const bodyItems = items.filter((item) => !source.includes(item))
      const upperBottom = Math.max(...source.map((item) => item.rect[3]))
      const lowerTop = Math.min(...bodyItems.map((item) => item.rect[1]))
      if (source.length < 6 || lowerTop <= upperBottom || lowerTop - upperBottom >= height * 3)
        continue
      const bottom = (upperBottom + lowerTop) / 2
      const recovered = recoverSourceHeaderTree(source, cohortCuts, sourceRules, top, bottom)
      const body = rows.filter((row) => (row.rect[1] + row.rect[3]) / 2 > bottom)
      if (
        recovered &&
        body.length >= 2 &&
        !body.some((row) => source.some((item) => inside(row.rect, item))) &&
        bodyItems.every((item) => body.some((row) => inside(row.rect, item)))
      ) {
        const previous = [...rows]
        rows.splice(
          0,
          rows.length,
          ...recovered.rows.map((rect) => ({ rect, origin: 'source-header' })),
          ...body
        )
        remapSourceRowSpans(recordGrid, previous, rows)
        ctx.sourceHeaderBands = { ...recovered, bottom }
        repairs.push('ruled-group-header-recovered')
        break
      }
    }
  }
  const cohortHeight = Math.max(
    ...items.filter((i) => i.rect[3] <= modelHeaderBottom).map((i) => i.height)
  )
  ctx.cohortEdges = !recordGrid
    ? sourceRules
        .filter(
          (r) =>
            r[1] === r[3] &&
            Math.abs(r[1] - modelHeaderBottom) < cohortHeight * 1.5 &&
            recoverSegmentedCohortHeaderBands(
              items.filter((i) => i.rect[3] <= r[1]),
              cohortCuts,
              sourceRules,
              top,
              r[1]
            )
        )
        .map((r) => [left, r[1], right, r[1]])
    : []
}

export function resolveRuledCohortHeaders(ctx) {
  const {
    recordGrid,
    captions,
    items,
    cohortEdges,
    objects,
    columnRects,
    sourceRules,
    top,
    right,
    left,
    externalCaptions,
    rows
  } = ctx

  if (
    !recordGrid &&
    !ctx.sourceHeaderBands &&
    (captions.some((c) => captionKind(c.lines[0]) === 'table') ||
      items.some((i) =>
        /^\(Table\s+\d+\s+continues on (?:the )?next page\)$/i.test(i.text.trim())
      ) ||
      cohortEdges.length)
  ) {
    const modelHeaders = objects.filter((o) => o.label === 'table column header')
    const headerBottom = Math.max(...modelHeaders.map((o) => o.rect[3]))
    const sourceCuts = [columnRects[0]?.[0], ...columnRects.map((c) => c[2])]
    const height = Math.max(...items.filter((i) => i.rect[3] <= headerBottom).map((i) => i.height))
    // Bridge tiny stroke gaps only for a complete, source-proven top/leaf
    // partition. Do not widen the rule tolerance for other header recognizers.
    const splitBorderEdges = joinHorizontalTableRules(sourceRules, height * 0.1).filter(
      (r) =>
        Math.abs(r[1] - headerBottom) < height * 2 &&
        recoverSplitBorderHeaderBands(
          items.filter((i) => i.rect[3] <= r[1]),
          sourceCuts,
          sourceRules,
          top,
          r[1]
        )
    )
    // Use the nearest native header border. A later body-row rule can also
    // lie within the tolerance; treating it as a header bottom absorbs data.
    for (const rule of [...ctx.rules, ...splitBorderEdges, ...cohortEdges]
      .filter(
        (r) =>
          r[1] === r[3] &&
          (r[2] - r[0] > (right - left) * 0.9 ||
            // A padded crop can include a neighboring frame. A rule covering
            // every native table glyph still spans the actual table width.
            (items.length && items.every((i) => i.rect[0] >= r[0] && i.rect[2] <= r[2])) ||
            // A blank stub header leaves the native header baseline inset.
            // Accept that edge only under a full-width top border and when
            // every header glyph lies on the ruled side of the empty stub.
            (r[0] <= sourceCuts[1] + height &&
              r[2] >= right - height &&
              items.filter((i) => i.rect[3] <= r[1]).length >= 6 &&
              items
                .filter((i) => i.rect[3] <= r[1])
                .every((i) => i.rect[0] >= r[0] - 1 && i.rect[2] <= r[2] + 1) &&
              ctx.rules.some(
                (edge) =>
                  edge[1] === edge[3] &&
                  edge[1] >= top &&
                  edge[1] < Math.min(...items.map((i) => i.rect[1])) &&
                  edge[0] <= left + height &&
                  edge[2] >= right - height
              ))) &&
          Math.abs(r[1] - headerBottom) < height * 2
      )
      .sort((a, b) => Math.abs(a[1] - headerBottom) - Math.abs(b[1] - headerBottom))
      .slice(0, 1)) {
      const source = items.filter((i) => i.rect[3] <= rule[1])
      if (source.length < 6) continue
      // A padded crop may begin inside an already excluded external caption.
      // Do not expand recovered header rows back across that caption: the
      // caller uses row extents to associate its title independently of cells.
      const firstSource = Math.min(...source.map((i) => i.rect[1]))
      const headerTop = Math.max(
        top,
        ...externalCaptions
          .filter(
            (c) =>
              c.rect[1] < top &&
              c.rect[3] > top &&
              c.rect[3] < firstSource &&
              c.rect[0] < right &&
              c.rect[2] > left
          )
          .map((c) => (c.rect[3] + firstSource) / 2)
      )
      const segmented =
        recoverSegmentedCohortHeaderBands(source, sourceCuts, sourceRules, headerTop, rule[1]) ??
        recoverSplitBorderHeaderBands(source, sourceCuts, sourceRules, headerTop, rule[1]) ??
        recoverSegmentedParentBands(source, sourceCuts, sourceRules, headerTop, rule[1])
      const header =
        segmented ?? recoverRuledHeaderBands(source, sourceCuts, sourceRules, headerTop, rule[1])
      const recovered =
        header?.rows.length > 1
          ? header
          : recoverRepeatedHeaderHierarchy(source, sourceCuts, headerTop, rule[1])
      if (!recovered) continue
      const parents = recovered.spans.filter((s) => s.row === 0 && s.colSpan >= 3)
      const wrappedPeer =
        parents.length >= 3 &&
        parents.some((s) => {
          const tokens = source.filter((i) =>
            inside(
              [
                sourceCuts[s.column],
                recovered.rows[0][1],
                sourceCuts[s.column + s.colSpan],
                recovered.rows[0][3]
              ],
              i
            )
          )
          return (
            tokens.length >= 2 &&
            Math.max(...tokens.map((i) => i.baseline)) -
              Math.min(...tokens.map((i) => i.baseline)) >
              height * 0.8
          )
        })
      const splitLeaf =
        header?.rows.length > 1 &&
        sourceCuts.slice(1).some((x, c) => {
          const leaf = source.filter(
            (i) => i.rect[1] > header.rows.at(-1)[1] && i.rect[0] >= sourceCuts[c] && i.rect[2] <= x
          )
          return (
            leaf.length > 1 &&
            new Set(leaf.map((i) => rows.findIndex((r) => inside(r.rect, i)))).size > 1
          )
        })
      const ruledPeers =
        header?.rows.length > 1 &&
        header.spans.filter((s) => {
          if (s.row !== 0 || s.colSpan < 2) return false
          const peers = source.filter(
            (i) =>
              i.rect[0] >= sourceCuts[s.column] &&
              i.rect[2] <= sourceCuts[s.column + s.colSpan] &&
              i.rect[3] <= header.rows[0][3]
          )
          return (
            Math.max(...peers.map((i) => i.baseline)) - Math.min(...peers.map((i) => i.baseline)) >
            height * 2
          )
        }).length >= 2
      // Complete text ownership does not prove the model's parent span.
      // A native root and a full partition of independently underlined child
      // groups establish the hierarchy even when no header text is missing.
      const nestedRuledParent = hasNativeNestedHeader(header, sourceCuts, ctx.rules, height)
      // A native parent underline plus separate textual children proves a
      // two-tier span even when the model assigned every glyph to one row.
      const nativeParentGroups = header?.spans.filter((s) => s.row === 0 && s.colSpan >= 2) ?? []
      const pairedCountParents =
        header?.rows.length === 2 &&
        nativeParentGroups.length >= 2 &&
        nativeParentGroups.every((s) => {
          if (s.colSpan !== 2) return false
          const upper = source.filter(
            (i) =>
              i.rect[3] <= header.rows[0][3] &&
              i.rect[0] >= sourceCuts[s.column] &&
              i.rect[2] <= sourceCuts[s.column + 2]
          )
          const text = upper
            .map((i) => i.text)
            .join('')
            .replace(/\s/g, '')
          return (
            /\p{L}{3}/u.test(text) &&
            /\(?n=\d+\)/i.test(text) &&
            [0, 1].every((n) => {
              const label = source
                .filter(
                  (i) =>
                    (i.rect[1] + i.rect[3]) / 2 > header.rows[0][3] &&
                    i.rect[0] >= sourceCuts[s.column + n] &&
                    i.rect[2] <= sourceCuts[s.column + n + 1]
                )
                .map((i) => i.text)
                .join('')
                .trim()
              return n ? label === '%' : /^(?:n|No\.)$/i.test(label)
            })
          )
        })
      const leftAlignedParents =
        header?.rows.length === 2 &&
        nativeParentGroups.length >= 2 &&
        nativeParentGroups.every((s) => {
          const upper = source.filter(
            (i) =>
              i.rect[3] <= header.rows[0][3] &&
              (i.rect[0] + i.rect[2]) / 2 >= sourceCuts[s.column] &&
              (i.rect[0] + i.rect[2]) / 2 < sourceCuts[s.column + s.colSpan]
          )
          return (
            upper.length &&
            ctx.rules.some(
              (r) =>
                r[1] === r[3] &&
                Math.abs(r[1] - header.rows[0][3]) < 0.1 &&
                Math.abs(union(upper)[0] - r[0]) < height * 0.6 &&
                upper.every((i) => i.rect[0] >= r[0] - 1 && i.rect[2] <= r[2] + 1)
            )
          )
        })
      const nativeParent =
        header?.rows.length === 2 &&
        header.spans.some((s) => {
          if (s.row !== 0 || s.colSpan < 2) return false
          const upper = source
            .filter(
              (i) =>
                i.rect[3] <= header.rows[0][3] &&
                (i.rect[0] + i.rect[2]) / 2 >= sourceCuts[s.column] &&
                (i.rect[0] + i.rect[2]) / 2 < sourceCuts[s.column + s.colSpan]
            )
            .sort((a, b) => a.rect[0] - b.rect[0])
          if (
            !upper.some((i) => /\p{L}{3}/u.test(i.text)) ||
            upper.some((i, n) => n && i.rect[0] - upper[n - 1].rect[2] > height * 0.8)
          )
            return false
          const underline = ctx.rules.find(
            (r) =>
              r[1] === r[3] &&
              Math.abs(r[1] - header.rows[0][3]) < 0.1 &&
              upper.every((i) => i.rect[0] >= r[0] - 1 && i.rect[2] <= r[2] + 1)
          )
          if (
            !underline ||
            (!leftAlignedParents &&
              Math.abs((union(upper)[0] + union(upper)[2] - underline[0] - underline[2]) / 2) >
                height * 0.6)
          )
            return false
          return Array.from({ length: s.colSpan }, (_, n) => s.column + n).every((c) =>
            source.some(
              (i) =>
                (i.rect[1] + i.rect[3]) / 2 > header.rows[0][3] &&
                i.rect[0] >= sourceCuts[c] &&
                i.rect[2] <= sourceCuts[c + 1] &&
                (/\p{L}/u.test(i.text) || (pairedCountParents && i.text.trim() === '%'))
            )
          )
        })
      if (
        !source.some((i) => !rows.some((r) => inside(r.rect, i))) &&
        !wrappedPeer &&
        !splitLeaf &&
        !ruledPeers &&
        !nestedRuledParent &&
        !segmented &&
        !nativeParent &&
        !pairedCountParents
      )
        continue
      const body = rows.filter((r) => (r.rect[1] + r.rect[3]) / 2 > rule[1])
      if (
        !body.length ||
        body.some((r) => source.some((i) => inside(r.rect, i))) ||
        items.some(
          (i) =>
            i.rect[1] > rule[1] &&
            rows.some((r) => !body.includes(r) && inside(r.rect, i)) &&
            !body.some((r) => inside(r.rect, i))
        )
      )
        continue
      ctx.sourceHeaderBands = { ...recovered, bottom: rule[1] }
      rows.splice(
        0,
        rows.length,
        ...recovered.rows.map((rect) => ({ rect, origin: 'source-header' })),
        ...body
      )
      break
    }
  }
}

export function finalizeSourceHeaderBands(ctx) {
  const {
    recordGrid,
    externalCaptions,
    objects,
    items,
    top,
    columnRects,
    sourceRules,
    left,
    right,
    rows,
    repairs,
    uniqueWholeRecordSource,
    tableCrop,
    nativeRecordContext,
    groups,
    originalPageItems,
    cuts
  } = ctx

  // An unframed table can still have a fully underlined header tree. Repeated
  // sample-qualified parents and identical leaf roles delimit that tree;
  // a clear native gap separates it from the first body record.
  if (!recordGrid && !ctx.sourceHeaderBands && externalCaptions.length) {
    const headerBottom = Math.max(
      ...objects.filter((o) => o.label === 'table column header').map((o) => o.rect[3])
    )
    const source = items.filter(
      (i) => i.horizontal && i.rect[1] >= top && i.rect[3] <= headerBottom
    )
    const bodySource = items.filter((i) => i.horizontal && i.rect[3] > headerBottom)
    const upperBottom = Math.max(...source.map((i) => i.rect[3]))
    const lowerTop = Math.min(...bodySource.map((i) => i.rect[1]))
    const height = Math.max(...source.map((i) => i.height))
    if (
      source.length >= 6 &&
      bodySource.length &&
      lowerTop > upperBottom &&
      lowerTop - upperBottom < height * 3
    ) {
      const bottom = (upperBottom + lowerTop) / 2
      const sourceCuts = [columnRects[0][0], ...columnRects.map((c) => c[2])]
      // The detector's padding can overlap the preceding caption. A native
      // top border before every header glyph owns the crop's upper edge.
      const headerTop = Math.max(
        top,
        ...sourceRules
          .filter(
            (r) =>
              r[1] === r[3] &&
              r[1] >= top &&
              r[1] < Math.min(...source.map((i) => i.rect[1])) &&
              r[0] <= left + height &&
              r[2] >= right - height
          )
          .map((r) => r[1])
      )
      const recovered = recoverRuledHeaderBands(source, sourceCuts, sourceRules, headerTop, bottom)
      const parents = recovered?.spans.filter((s) => s.row === 0 && s.colSpan >= 2) ?? []
      const cohorts = parents.filter((s) =>
        /\(n=\d+\)/i.test(
          source
            .filter(
              (i) =>
                i.rect[3] <= recovered.rows[0][3] &&
                i.rect[0] >= sourceCuts[s.column] &&
                i.rect[2] <= sourceCuts[s.column + s.colSpan]
            )
            .map((i) => i.text)
            .join('')
            .replace(/\s/g, '')
        )
      )
      const leaves = cohorts.map((s) =>
        readSourceRow(
          source.filter(
            (i) =>
              i.rect[1] >= recovered.rows[0][3] - height * 0.05 &&
              i.rect[0] >= sourceCuts[s.column] &&
              i.rect[2] <= sourceCuts[s.column + s.colSpan]
          ),
          sourceCuts
        )
      )
      const roles = leaves.map((v, n) =>
        v?.slice(cohorts[n].column, cohorts[n].column + cohorts[n].colSpan)
      )
      const body = rows.filter((r) => (r.rect[1] + r.rect[3]) / 2 > bottom)
      if (
        recovered?.rows.length >= 3 &&
        cohorts.length >= 2 &&
        roles.every(
          (v) => v?.every((s) => /\p{L}/u.test(s)) && JSON.stringify(v) === JSON.stringify(roles[0])
        ) &&
        body.length >= 2 &&
        !body.some((r) => source.some((i) => inside(r.rect, i))) &&
        (source.some((i) => !rows.some((r) => inside(r.rect, i))) ||
          (hasNativeNestedHeader(recovered, sourceCuts, sourceRules, height) &&
            sourceRules.some(
              (r) =>
                r[1] === r[3] &&
                r[1] >= top &&
                r[1] < Math.min(...source.map((i) => i.rect[1])) &&
                r[0] <= left + height &&
                r[2] >= right - height
            )))
      ) {
        ctx.sourceHeaderBands = { ...recovered, bottom }
        rows.splice(
          0,
          rows.length,
          ...recovered.rows.map((rect) => ({ rect, origin: 'source-header' })),
          ...body
        )
        repairs.push('ruled-group-header-recovered')
      }
    }
  }
  if (!recordGrid && !ctx.sourceHeaderBands)
    coalesceSampleSizeHeader({
      rows,
      items,
      columnRects,
      headers: objects.filter((o) => o.label === 'table column header'),
      rules: ctx.rules,
      repairs
    })
  recoverNativeCoefficientRecordBoundary({
    rows,
    columnRects,
    items,
    objects,
    rules: ctx.rules,
    uniqueSource: uniqueWholeRecordSource,
    repairs
  })
  const postfixHeader = proveNativePostfixHeaderCuts({
    table: tableCrop.table,
    items,
    rows,
    columnRects,
    rules: sourceRules,
    context: nativeRecordContext,
    recoveredHeaderCuts: ctx.recoveredHeaderCuts
  })
  if (postfixHeader.qualified) {
    ctx.recoveredHeaderCuts = postfixHeader.cuts
    repairs.push('native-calibrated-postfix-header-recovered')
  }
  if (!recordGrid && !ctx.sourceHeaderBands && !postfixHeader.qualified) {
    repairCompleteNarrativeBoundary({
      rows,
      items,
      groups,
      columnRects,
      rules: ctx.rules,
      objects,
      repairs
    })
    repairCompletePairedIdentifierBoundary({
      rows,
      items,
      columnRects,
      rules: ctx.rules,
      objects,
      repairs
    })
    repairCompleteWholeHyphenatedHeaderBand({
      rows,
      items,
      inventory: originalPageItems,
      columnRects,
      rules: ctx.rules,
      objects,
      repairs,
      context: nativeRecordContext
    })
  }
  if (!recordGrid && !ctx.sourceHeaderBands && !postfixHeader.qualified)
    repairCompletePairedDomainTopology({
      rows,
      items,
      inventory: originalPageItems,
      columnRects,
      rules: ctx.rules,
      objects,
      repairs,
      context: nativeRecordContext
    })
  if (
    !recordGrid &&
    externalCaptions.length &&
    !objects.some((o) => o.label === 'table spanning cell')
  )
    recoverNativeTerminalRuledBand({
      rows,
      items,
      columnRects,
      rules: sourceRules,
      crop: tableCrop.table.cropRect,
      repairs,
      cuts,
      inventory: originalPageItems
    })
}
