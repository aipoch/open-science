// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import {
  proveNativeMeasuredLeafHeader,
  proveNativeRepeatedLeafHeader,
  splitNativeMeasuredFields,
  proveNativeOrdinalMetricHeader,
  proveNativeMeasuredTieredHeader,
  proveNativeTieredHeader,
  proveNativeNarrativeHeader
} from '../../headers/native-header-grid.mjs'
import { nativeCompleteRecordLane } from './record-evidence.mjs'
import { inside, isAdjacentTableScript } from '../../geometry.mjs'
import { joinHorizontalTableRules } from '../../../shared/table-rules.mjs'
import { nativeRecordText } from './shared.mjs'
import { pairDenseStatisticalScriptRows } from '../../row-repair.mjs'
import { nativeWholeFontOrigins, nativeCellOriginsMatch } from '../../native-leaf-record-repair.mjs'
import { intersectionArea as intersect, rectArea as area } from '../../../shared/geometry.mjs'

export function recoverNativeMeasuredHeaderRecords(table, items, captions, rules, runs) {
  const proof = proveNativeMeasuredLeafHeader(table, items, captions, rules, runs)
  if (!proof) return
  const cuts = proof.columns.map((c) => c[0])
  cuts.push(proof.columns.at(-1)[2])
  return {
    cuts,
    groups: [proof.headerCells.flatMap((c) => c.sourceTokens), ...proof.bodyRecords],
    headerCells: proof.headerCells,
    headerRows: 1,
    rowRects: proof.rows,
    consumed: [...proof.ownedTokens, ...proof.originalBody],
    repair: 'native-measured-leaf-body-records-recovered'
  }
}

export function recoverNativeRepeatedLeafRecords(table, items, captions, rules, runs) {
  const proof = proveNativeRepeatedLeafHeader(table, items, captions, rules, runs)
  if (!proof) return
  const cuts = [...proof.columns.map((c) => c[0]), proof.columns.at(-1)[2]],
    frame = [cuts[0], proof.rows[0][1], cuts.at(-1), proof.columns[0][3]]
  const original = items.filter(
    (i) =>
      i.text.trim() &&
      i.horizontal &&
      i.rect[0] >= frame[0] &&
      i.rect[2] <= frame[2] &&
      i.baseline > proof.headerBottom &&
      i.baseline < frame[3]
  )
  const source = original.flatMap((i) =>
    nativeCompleteRecordLane(i, cuts, i.height) < 0
      ? (splitNativeMeasuredFields(i, runs, i.height) ?? [i])
      : [i]
  )
  const h = Math.max(...proof.headerCells.flatMap((c) => c.sourceTokens.map((i) => i.height))),
    lane = (i) => nativeCompleteRecordLane(i, cuts, h)
  if (
    !source.length ||
    source.some((i) => lane(i) < 0) ||
    items.some((i) => i.text.trim() && !i.horizontal && inside(frame, i))
  )
    return
  const boundaries = joinHorizontalTableRules(rules)
    .filter(
      (r) =>
        r[1] >= proof.headerBottom &&
        r[1] <= frame[3] &&
        Math.abs(r[0] - frame[0]) < 1 &&
        Math.abs(r[2] - frame[2]) < 1
    )
    .sort((a, b) => a[1] - b[1])
  if (boundaries.length < 4) return
  const records = []
  for (let n = 0; n < boundaries.length - 1; n++) {
    const face = source.filter(
      (i) => i.baseline > boundaries[n][1] && i.baseline < boundaries[n + 1][1]
    )
    if (!face.length) return
    const primary = face.filter((i) => i.height > h * 0.8),
      baselines = [...new Set(primary.map((i) => i.baseline))].sort((a, b) => a - b)
    const anchors = baselines.filter((y) =>
      cuts
        .slice(2)
        .every((_, c) =>
          /^[−+-]?\d+(?:\.\d+)?$/u.test(
            nativeRecordText(
              primary.filter((i) => lane(i) === c + 1 && Math.abs(i.baseline - y) < h * 0.1)
            )
          )
        )
    )
    if (anchors.length) {
      const grouped = anchors.map(() => [])
      for (const i of face) {
        const index = anchors.findLastIndex((y) => i.baseline >= y - h * 0.6)
        if (index < 0) return
        grouped[index].push(i)
      }
      if (grouped.some((g) => !g.some((i) => lane(i) === 0 && /\p{L}/u.test(i.text)))) return
      records.push(...grouped)
    } else {
      // A repeated full leaf header, or one labeled physical citation face,
      // owns its complete literal block, including its wrapped second line.
      const fields = cuts
        .slice(1)
        .map((_, c) => nativeRecordText(face.filter((i) => lane(i) === c)))
      if (
        !fields[0] ||
        !(
          fields.every((s) => /\p{L}/u.test(s)) ||
          (!fields[1] && !fields[2] && /^\d[\d.,\s[\]]+$/u.test(fields[3]))
        )
      )
        return
      records.push(face)
    }
  }
  if (records.flat().length !== source.length || new Set(source).size !== source.length) return
  return {
    cuts,
    groups: [proof.headerCells.flatMap((c) => c.sourceTokens), ...records],
    headerCells: proof.headerCells,
    headerRows: 1,
    rowRects: proof.rows,
    consumed: [...proof.ownedTokens, ...original],
    repair: 'native-repeated-leaf-wrapped-records-recovered'
  }
}

export function recoverNativeProvedHeaderRecords(table, items, captions, rules, runs = []) {
  const ordinal = proveNativeOrdinalMetricHeader(table, items, captions, rules)
  if (ordinal) {
    const cuts = [...ordinal.columns.map((c) => c[0]), ordinal.columns.at(-1)[2]]
    return {
      cuts,
      groups: [ordinal.headerCells.flatMap((c) => c.sourceTokens), ...ordinal.bodyRecords],
      headerCells: ordinal.headerCells,
      headerRows: 1,
      rowRects: ordinal.rows,
      consumed: [...ordinal.ownedTokens, ...ordinal.originalBody],
      repair: 'native-ordinal-metric-body-records-recovered'
    }
  }
  const repeated = recoverNativeRepeatedLeafRecords(table, items, captions, rules, runs)
  if (repeated) return repeated
  const measured = recoverNativeMeasuredHeaderRecords(table, items, captions, rules, runs)
  if (measured) return measured
  const tiered =
    proveNativeMeasuredTieredHeader(table, items, captions, rules, runs) ??
    proveNativeTieredHeader(table, items, captions, rules)
  const narrative = tiered ? undefined : proveNativeNarrativeHeader(table, items, captions, rules)
  const proof = tiered ?? narrative
  if (!proof) return
  const cuts = proof.columns.map((c) => c[0])
  cuts.push(proof.columns.at(-1)[2])
  let source =
    proof.bodyItems ??
    items.filter(
      (i) =>
        i.horizontal !== false &&
        i.text.trim() &&
        i.rect[0] >= cuts[0] - 0.02 &&
        i.rect[2] <= cuts.at(-1) + 0.02 &&
        i.rect[1] > proof.headerBottom &&
        i.rect[3] < proof.columns[0][3]
    )
  const originalSource = proof.originalBody ?? source
  if (!source.length) return
  const heights = source.map((i) => i.height).sort((a, b) => a - b),
    h = heights[heights.length >> 1]
  const columnOf = (i) =>
    cuts.findIndex(
      (x, c) =>
        c < cuts.length - 1 && i.rect[0] >= x - h * 0.02 && i.rect[2] <= cuts[c + 1] + h * 0.02
    )
  let records = [],
    spans = []
  if (tiered) {
    source = source.flatMap((item) => {
      if (columnOf(item) >= 0 || !/^\p{L}[\p{L}\d-]*\s+\d+\.\d+$/u.test(item.text.trim()))
        return [item]
      const matches = runs.filter(
        (r) => r.text === item.text && r.rect.every((v, n) => Math.abs(v - item.rect[n]) < 0.02)
      )
      if (
        matches.length !== 1 ||
        new Set(matches[0].glyphRuns).size !== 1 ||
        matches[0].literalGlyphs.join('') !== item.text.replace(/\s/gu, '')
      )
        return [item]
      const gaps = matches[0].gaps.filter(
        (g) => Math.abs((g.left + g.right) / 2 - cuts[1]) < h && g.right - g.left > h * 0.25
      )
      if (gaps.length !== 1) return [item]
      const parts = item.text.trim().split(/\s+/u),
        gap = gaps[0]
      if (gap.index !== [...parts[0]].length) return [item]
      cuts[1] = (gap.left + gap.right) / 2
      return [
        { ...item, text: parts[0], rect: [item.rect[0], item.rect[1], gap.left, item.rect[3]] },
        { ...item, text: parts[1], rect: [gap.right, item.rect[1], item.rect[2], item.rect[3]] }
      ]
    })
  } else if (source.some((i) => columnOf(i) < 0)) return
  if (tiered) {
    for (const i of source
      .slice()
      .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
      const prior = records.at(-1)
      if (prior && Math.abs(prior[0].baseline - i.baseline) < h * 0.25) prior.push(i)
      else records.push([i])
    }
    // Tiered-header recovery rebuilds body rows independently of the earlier
    // dense fallback. Pair only stub scripts here. Numeric-cell underlines in
    // another lane cannot separate the stub's script from its native anchor.
    const scriptRows = records.filter((record) => record.every((item) => item.height < h * 0.8))
    if (
      scriptRows.length &&
      scriptRows.every((record) => record.every((item) => columnOf(item) === 0))
    )
      records = pairDenseStatisticalScriptRows(
        records,
        rules.filter(
          (rule) => Math.max(rule[0], rule[2]) > cuts[0] && Math.min(rule[0], rule[2]) < cuts[1]
        ),
        table.structure.objects.map((object) => ({
          ...object,
          rect: object.rect.map((value, n) => value + table.cropRect[n % 2])
        })),
        items
      )
    let complete = 0
    for (const record of records) {
      const lanes = cuts.slice(1).map((_, c) => record.filter((i) => columnOf(i) === c))
      const prefix = tiered.kind === 'measured-tiered' && tiered.prefixColumns === 2 ? 2 : 1
      if (lanes.slice(1).every((l) => !l.length) && record.every((i) => columnOf(i) >= 0)) continue
      if (
        record.every((i) => !/[0-9]/u.test(i.text)) &&
        record.some((i) => columnOf(i) < 0) &&
        Math.min(...record.map((i) => i.rect[0])) < cuts[1] &&
        /\p{L}/u.test(nativeRecordText(record))
      ) {
        spans.push({
          row: proof.rows.length + records.indexOf(record),
          column: 0,
          rowSpan: 1,
          colSpan: cuts.length - 1,
          items: record
        })
        continue
      }
      // A complete numeric record cannot omit a font crossing its proposed
      // leaf cuts. Explicit full-width section labels keep their path above.
      if (record.some((item) => columnOf(item) < 0)) return
      if (
        lanes.slice(0, prefix).some((l) => !l.length || !/\p{L}/u.test(nativeRecordText(l))) ||
        lanes
          .slice(prefix)
          .some(
            (l) =>
              !/^[+−–-]?(?:\d[\d.,]*(?:\s*\/\s*\d[\d.,]*)?%?|[−–—-])$/u.test(nativeRecordText(l))
          )
      )
        return
      complete++
    }
    if (complete < 3) return
  } else {
    const ordinal =
      proof.headerCells[0].sourceTokens.length === 2 &&
      proof.headerCells[0].sourceTokens[0].text === '#'
    const candidates = source.filter(
      (i) => columnOf(i) === (ordinal ? 0 : 1) && (!ordinal || /^\d+$/u.test(i.text.trim()))
    )
    const anchors = [...new Set(candidates.map((i) => i.baseline))]
      .filter((y) => {
        const same = source.filter((i) => Math.abs(i.baseline - y) < h * 0.15)
        return cuts.slice(2).every((_, c) => same.some((i) => columnOf(i) === c + 1))
      })
      .sort((a, b) => a - b)
    if (anchors.length < 4 || anchors[0] - Math.min(...source.map((i) => i.baseline)) > h * 0.15)
      return
    for (let n = 0; n < anchors.length; n++) {
      const record = source.filter(
        (i) =>
          i.baseline >= anchors[n] - h * 0.15 &&
          (n === anchors.length - 1 || i.baseline < anchors[n + 1] - h * 0.15)
      )
      if (
        !record.length ||
        cuts.slice(2).some((_, c) => !record.some((i) => columnOf(i) === c + 1))
      )
        return
      records.push(record)
    }
    if (!ordinal) {
      // Benchmark labels can occupy several explicitly aligned arms. Own only
      // the printed label block, bounded by the next aligned benchmark start.
      const stubs = source.filter((i) => columnOf(i) === 0)
      const starts = stubs.filter((i) => anchors.some((y) => Math.abs(y - i.baseline) < h * 0.15))
      if (
        !starts.length ||
        starts.length === anchors.length ||
        Math.abs(starts[0].baseline - anchors[0]) > h * 0.15
      )
        return
      for (let n = 0; n < starts.length; n++) {
        const row = anchors.findIndex((y) => Math.abs(y - starts[n].baseline) < h * 0.15)
        const end =
          n + 1 < starts.length
            ? anchors.findIndex((y) => Math.abs(y - starts[n + 1].baseline) < h * 0.15)
            : records.length
        if (end <= row) return
        const tokens = stubs.filter(
          (i) =>
            i.baseline >= anchors[row] - h * 0.15 &&
            (end === records.length || i.baseline < anchors[end] - h * 0.15)
        )
        spans.push({
          row: proof.rows.length + row,
          column: 0,
          rowSpan: end - row,
          colSpan: 1,
          items: tokens
        })
      }
    }
  }
  if (records.flat().length !== source.length || new Set(records.flat()).size !== source.length)
    return
  const headerCells = proof.headerCells.map((cell) => ({
    ...cell,
    rect: [cuts[cell.column], cell.rect[1], cuts[cell.column + cell.colSpan], cell.rect[3]]
  }))
  const groups = proof.rows
    .map((_, r) => headerCells.filter((c) => c.row === r).flatMap((c) => c.sourceTokens))
    .concat(records)
  return {
    cuts,
    groups,
    spans,
    headerCells,
    headerRows: proof.rows.length,
    rowRects: proof.rows,
    consumed: [...proof.ownedTokens, ...originalSource],
    repair: tiered
      ? 'native-tiered-header-body-records-recovered'
      : 'native-narrative-body-records-recovered'
  }
}

export function recoverNativeRuledGroupedStubColumns(table, pageItems, columns, rules) {
  const crop = table?.cropRect
  if (
    !crop?.every(Number.isFinite) ||
    !Array.isArray(pageItems) ||
    !Array.isArray(columns) ||
    !Array.isArray(rules) ||
    columns.length < 7
  )
    return
  const width = crop[2] - crop[0]
  if (!(width > 0)) return
  if (
    pageItems.some(
      (item) =>
        item.horizontal &&
        typeof item.text === 'string' &&
        item.text.trim() &&
        item.rect?.every(Number.isFinite) &&
        item.rect[0] < crop[2] &&
        item.rect[2] > crop[0] &&
        item.rect[1] < crop[3] &&
        item.rect[3] > crop[1] &&
        (item.rect[0] < crop[0] ||
          item.rect[2] > crop[2] ||
          item.rect[1] < crop[1] ||
          item.rect[3] > crop[3])
    )
  )
    return
  const text = pageItems.filter(
    (item) =>
      item.horizontal &&
      typeof item.text === 'string' &&
      item.text.trim() &&
      item.rect?.every(Number.isFinite) &&
      item.rect[0] >= crop[0] &&
      item.rect[2] <= crop[2] &&
      item.rect[1] >= crop[1] &&
      item.rect[3] <= crop[3]
  )
  const origins = nativeWholeFontOrigins(text)
  if (!origins || origins.length !== text.length) return

  const horizontal = joinHorizontalTableRules(rules)
    .filter(
      (rule) =>
        rule.every(Number.isFinite) &&
        rule[1] === rule[3] &&
        rule[1] >= crop[1] &&
        rule[1] <= crop[3] &&
        rule[0] <= crop[0] + width * 0.05 &&
        rule[2] >= crop[2] - width * 0.05 &&
        rule[2] - rule[0] >= width * 0.9
    )
    .sort((a, b) => a[1] - b[1])
  const uniqueHorizontal = horizontal.filter(
    (rule, index) => index === 0 || Math.abs(rule[1] - horizontal[index - 1][1]) > 0.5
  )
  if (uniqueHorizontal.length < 4) return
  const top = uniqueHorizontal[0]
  const bodyFences = uniqueHorizontal.slice(1)
  if (bodyFences.length < 3 || bodyFences[0][1] <= top[1]) return

  const vertical = rules.filter(
    (rule) =>
      rule.every(Number.isFinite) &&
      Math.abs(rule[0] - rule[2]) <= 0.05 &&
      rule[1] >= top[1] - 1 &&
      rule[3] <= uniqueHorizontal.at(-1)[1] + 1
  )
  const rails = []
  for (const rule of vertical.sort((a, b) => a[0] - b[0])) {
    const prior = rails.at(-1)
    if (prior && Math.abs(prior.x - rule[0]) <= 0.5) prior.segments.push([rule[1], rule[3]])
    else rails.push({ x: rule[0], segments: [[rule[1], rule[3]]] })
  }
  const covers = (segments, start, end) => {
    let reached
    for (const [a, b] of segments.sort((x, y) => x[0] - y[0])) {
      if (reached === undefined) {
        if (b < start) continue
        if (a > start + 2.5) return false
        reached = b
        if (reached >= end - 2) return true
        continue
      }
      if (b < reached - 0.2) continue
      if (a > reached + 0.2) return false
      reached = Math.max(reached, b)
      if (reached >= end - 2) return true
    }
    return false
  }
  const stubRails = rails.filter(
    ({ x, segments }) =>
      x > crop[0] + width * 0.04 &&
      x < crop[0] + width * 0.4 &&
      bodyFences
        .slice(0, -1)
        .every((fence, index) => covers(segments, fence[1], bodyFences[index + 1][1]))
  )
  if (stubRails.length !== 2) return
  const [datasetRight, methodRight] = stubRails.map((rail) => rail.x)
  if (!(datasetRight < methodRight)) return

  const oldCuts = [crop[0], ...columns.map((column) => column.rect[2])]
  if (
    oldCuts.length !== columns.length + 1 ||
    oldCuts.some((value, index) => index > 0 && value <= oldCuts[index - 1])
  )
    return
  const bodyBands = bodyFences
    .slice(0, -1)
    .map((fence, index) => [fence[1], bodyFences[index + 1][1]])
  const recordItems = text.filter(
    (item) => item.baseline > bodyFences[0][1] && item.baseline < bodyFences.at(-1)[1]
  )
  const metricItems = recordItems.filter((item) => (item.rect[0] + item.rect[2]) / 2 >= methodRight)
  const baselines = []
  for (const item of metricItems.sort((a, b) => a.baseline - b.baseline)) {
    const prior = baselines.at(-1)
    if (prior && Math.abs(prior.baseline - item.baseline) <= Math.max(0.6, item.height * 0.12))
      prior.items.push(item)
    else baselines.push({ baseline: item.baseline, items: [item] })
  }
  const metricCount = columns.length - 1
  const metricCenters = Array.from({ length: metricCount }, (_, column) =>
    baselines.map(({ items }) => {
      const ordered = [...items].sort(
        (a, b) => (a.rect[0] + a.rect[2]) / 2 - (b.rect[0] + b.rect[2]) / 2
      )
      return ordered[column] ? (ordered[column].rect[0] + ordered[column].rect[2]) / 2 : NaN
    })
  )
  const median = (values) => {
    const sorted = values.slice().sort((a, b) => a - b)
    return sorted[Math.floor(sorted.length / 2)]
  }
  const anchors = metricCenters.map(median)
  if (
    anchors.length !== metricCount ||
    anchors.some(
      (center, index) => !Number.isFinite(center) || (index > 0 && center <= anchors[index - 1])
    )
  )
    return
  const metricCuts = [
    methodRight,
    ...anchors.slice(1).map((center, index) => (anchors[index] + center) / 2),
    crop[2]
  ]
  if (
    baselines.some(({ items }) => {
      const ordered = [...items].sort(
        (a, b) => (a.rect[0] + a.rect[2]) / 2 - (b.rect[0] + b.rect[2]) / 2
      )
      return (
        ordered.length !== metricCount ||
        ordered.some(
          (item, column) =>
            item.rect[0] < metricCuts[column] || item.rect[2] > metricCuts[column + 1]
        )
      )
    })
  )
    return
  const cuts = [crop[0], datasetRight, methodRight, ...metricCuts.slice(1)]
  if (
    cuts.length !== columns.length + 2 ||
    cuts.some((value, index) => index && value <= cuts[index - 1])
  )
    return
  const lane = (item) => {
    const center = (item.rect[0] + item.rect[2]) / 2
    return cuts.slice(1).findIndex((right, column) => center >= cuts[column] && center < right)
  }
  if (
    baselines.length < 4 ||
    baselines.some(({ items }) => {
      const lanes = items.map(lane)
      return (
        lanes.length !== cuts.length - 3 ||
        lanes.some((column) => column < 2) ||
        new Set(lanes).size !== lanes.length
      )
    })
  )
    return

  const methods = recordItems.filter(
    (item) =>
      (item.rect[0] + item.rect[2]) / 2 > datasetRight &&
      (item.rect[0] + item.rect[2]) / 2 < methodRight
  )
  if (methods.length !== baselines.length) return
  const bands = bodyBands.map(([start, end]) => {
    const records = baselines.filter(({ baseline }) => baseline > start && baseline < end)
    const labels = recordItems.filter(
      (item) =>
        (item.rect[0] + item.rect[2]) / 2 < datasetRight &&
        item.baseline > start &&
        item.baseline < end
    )
    return { start, end, records, labels }
  })
  if (
    bands.length < 2 ||
    bands.some(
      (band) =>
        band.records.length < 2 ||
        band.records.length !== bands[0].records.length ||
        band.labels.length !== 1 ||
        band.labels.some(
          (label) =>
            label.rect[0] < crop[0] ||
            label.rect[2] > datasetRight ||
            label.rect[1] < band.start ||
            label.rect[3] > band.end
        ) ||
        band.records.some(
          ({ items }) =>
            !methods.some((method) => Math.abs(method.baseline - items[0].baseline) < 0.2)
        )
    )
  )
    return

  const headers = text.filter((item) => item.baseline <= bodyFences[0][1] && item.baseline > top[1])
  const upperHeaderBaseline = Math.min(...headers.map((item) => item.baseline))
  const upperHeader = headers.filter((item) => Math.abs(item.baseline - upperHeaderBaseline) < 0.5)
  const lowerHeader = headers.filter((item) => !upperHeader.includes(item))
  if (upperHeader.length < 2 || lowerHeader.length < 4) return
  const headerDivider =
    (upperHeaderBaseline + Math.min(...lowerHeader.map((item) => item.baseline))) / 2
  const headerGroups = [upperHeader, lowerHeader]
  const groups = [
    ...headerGroups,
    ...baselines.map(({ items }) => [
      ...items,
      methods.find((method) => Math.abs(method.baseline - items[0].baseline) < 0.2)
    ])
  ]
  const spans = bands.map((band, index) => ({
    row: 2 + index * band.records.length,
    column: 0,
    rowSpan: band.records.length,
    colSpan: 1,
    item: band.labels[0],
    items: band.labels,
    rect: [crop[0], band.start, datasetRight, band.end]
  }))
  const consumed = [...headerGroups.flat(), ...recordItems]
  if (consumed.length !== text.length || new Set(consumed).size !== text.length) return

  return {
    cuts,
    groups,
    rowRects: [
      [crop[0], top[1], cuts.at(-1), headerDivider],
      [crop[0], headerDivider, cuts.at(-1), bodyFences[0][1]],
      ...baselines.map(({ items }) => [
        crop[0],
        Math.min(...items.map((item) => item.rect[1])),
        cuts.at(-1),
        Math.max(...items.map((item) => item.rect[3]))
      ])
    ],
    spans,
    consumed,
    repair: 'native-ruled-grouped-stub-columns-recovered'
  }
}

export function recoverNativeRuledGroupedStubSpans(
  result,
  table,
  pageItems,
  rules,
  meanDeviation = false
) {
  const crop = result?.cropRect ?? table?.cropRect
  const reject = () => undefined
  if (
    !crop?.every(Number.isFinite) ||
    !Array.isArray(result?.cells) ||
    !Array.isArray(result?.grid) ||
    !Array.isArray(pageItems) ||
    !Array.isArray(rules) ||
    result.grid.length !== result.cells.reduce((max, cell) => Math.max(max, cell.row + 1), 0) ||
    !Array.isArray(result.grid[0]) ||
    result.grid[0].length < 4
  )
    return reject()
  const width = crop[2] - crop[0]
  if (!(width > 0)) return reject()
  if (
    pageItems.some(
      (item) =>
        item.horizontal &&
        typeof item.text === 'string' &&
        item.text.trim() &&
        item.rect?.every(Number.isFinite) &&
        item.rect[0] < crop[2] &&
        item.rect[2] > crop[0] &&
        item.rect[1] < crop[3] &&
        item.rect[3] > crop[1] &&
        (item.rect[0] < crop[0] ||
          item.rect[2] > crop[2] ||
          item.rect[1] < crop[1] ||
          item.rect[3] > crop[3])
    )
  )
    return reject()
  const text = pageItems.filter(
    (item) =>
      item.horizontal &&
      typeof item.text === 'string' &&
      item.text.trim() &&
      item.rect?.every(Number.isFinite) &&
      item.rect[0] >= crop[0] &&
      item.rect[2] <= crop[2] &&
      item.rect[1] >= crop[1] &&
      item.rect[3] <= crop[3]
  )
  const origins = nativeWholeFontOrigins(text)
  if (!origins || origins.length !== text.length) return reject()
  const heights = text.map((item) => item.height).filter((height) => height > 0)
  const sortedHeights = heights.sort((a, b) => a - b)
  const height = sortedHeights[sortedHeights.length >> 1]
  if (!(height > 0)) return reject()
  const horizontal = joinHorizontalTableRules(rules)
    .filter(
      (rule) =>
        rule.every(Number.isFinite) &&
        rule[1] === rule[3] &&
        rule[1] >= crop[1] - 0.5 &&
        rule[1] <= crop[3] + 0.5 &&
        rule[0] <= crop[0] + width * 0.05 &&
        rule[2] >= crop[2] - width * 0.05 &&
        rule[2] - rule[0] >= width * 0.9
    )
    .sort((a, b) => a[1] - b[1])
  const fences = horizontal.filter(
    (rule, index) => index === 0 || Math.abs(rule[1] - horizontal[index - 1][1]) > 0.5
  )
  if (fences.length < 4) return reject()

  const sourceOf = (cell) => cell.sourceTokens ?? []
  const sameOwner = (a, b) =>
    a.pageNumber === b.pageNumber && a.index === b.index && a.text === b.text
  // The separate mean/deviation mode only moves an already owned group stub.
  // Every metric must retain its three complete original fonts and origins;
  // the ordinary scalar proof below keeps its existing contract.
  const measured = (cell) => {
    if (
      cell.rowSpan !== 1 ||
      cell.colSpan !== 1 ||
      !/^[+−-]?\d+(?:\.\d+)?\s+±\s+\d+(?:\.\d+)?$/u.test(cell.text) ||
      sourceOf(cell).length !== 3 ||
      cell.sourceRects?.length !== 3
    )
      return false
    const fonts = sourceOf(cell).map((token) =>
      text.filter(
        (item) =>
          item.text === token.text &&
          item.height === token.height &&
          item.baseline === token.baseline &&
          item.rect.every((v, n) => v === token.rect[n])
      )
    )
    return (
      fonts.every((f) => f.length === 1 && f[0].sourceItem?.text === f[0].text) &&
      nativeCellOriginsMatch(cell, fonts.flat()) &&
      cell.sourceItems?.length === 3 &&
      sourceOf(cell)[1].text === '±' &&
      /^[+−-]?\d+(?:\.\d+)?$/u.test(sourceOf(cell)[0].text) &&
      /^\d+(?:\.\d+)?$/u.test(sourceOf(cell)[2].text) &&
      sourceOf(cell).every(
        (t, n) =>
          t.baseline === sourceOf(cell)[0].baseline &&
          t.height === sourceOf(cell)[0].height &&
          t.rect.every((v, k) => v === cell.sourceRects[n][k]) &&
          (!n || t.rect[0] > sourceOf(cell)[n - 1].rect[2])
      )
    )
  }
  const metricCount = result.grid[0].length - 2
  const numericRows = []
  for (const row of result.grid.keys()) {
    const cells = result.cells.filter((cell) => cell.row === row && cell.column >= 2)
    const numeric = cells.filter((cell) =>
      meanDeviation ? measured(cell) : /^(?:[+−-]?\d+(?:\.\d+)?|[–—])$/u.test(cell.text.trim())
    )
    if (!numeric.length) continue
    if (
      numeric.length !== metricCount ||
      numeric.some(
        (cell) => !sourceOf(cell).length || nativeRecordText(sourceOf(cell)) !== cell.text
      )
    )
      return reject()
    const tokens = numeric.flatMap(sourceOf)
    const baselines = tokens.map((item) => item.baseline).sort((a, b) => a - b)
    if (Math.max(...baselines) - Math.min(...baselines) > height * 0.25) return reject()
    numericRows.push({ row, baseline: baselines[baselines.length >> 1], cells: numeric, tokens })
  }
  if (numericRows.length < 4) return reject()
  const stubCells = result.cells.filter((cell) => cell.column === 0 && cell.text.trim())
  const bands = []
  for (let index = 0; index < fences.length - 1; index++) {
    const top = fences[index][1]
    const bottom = fences[index + 1][1]
    const records = numericRows.filter(
      (record) => record.baseline > top + height * 0.2 && record.baseline < bottom - height * 0.2
    )
    if (records.length < 2) continue
    const labels = text.filter((item) => {
      const centerX = (item.rect[0] + item.rect[2]) / 2
      return (
        centerX >= Math.min(...stubCells.map((cell) => cell.rect[0])) &&
        centerX < Math.max(...stubCells.map((cell) => cell.rect[2])) &&
        item.baseline > top + height * 0.2 &&
        item.baseline < bottom - height * 0.2 &&
        !/^(?:[+−-]?\d+(?:\.\d+)?|[–—])$/u.test(item.text.trim())
      )
    })
    if (labels.length === 1) bands.push({ top, bottom, records, label: labels[0] })
  }
  if (
    bands.length < 2 ||
    bands.length > 3 ||
    bands.reduce((sum, band) => sum + band.records.length, 0) !== numericRows.length ||
    new Set(bands.flatMap((band) => band.records.map((record) => record.row))).size !==
      numericRows.length
  )
    return reject()

  if (
    meanDeviation &&
    !supportsMeanDeviationBands(bands, result, text, height, rules, sourceOf, crop)
  )
    return reject()

  const plans = []
  for (const band of bands) {
    const records = band.records.sort((a, b) => a.row - b.row)
    if (records.some((record, index) => index > 0 && record.row !== records[index - 1].row + 1))
      return reject()
    const labelOrigin = nativeWholeFontOrigins([band.label])?.[0]
    const labelCells = stubCells.filter(
      (cell) =>
        labelOrigin &&
        (cell.sourceItems ?? []).some((origin) => sameOwner(origin, labelOrigin)) &&
        (cell.sourceRects ?? []).some((rect) =>
          rect.every((value, index) => Math.abs(value - band.label.rect[index]) < 0.02)
        )
    )
    if (
      labelCells.length !== 1 ||
      !records.some((record) => record.row === labelCells[0].row) ||
      (!meanDeviation && band.label.rect[0] < labelCells[0].rect[0]) ||
      (!meanDeviation && band.label.rect[2] > labelCells[0].rect[2]) ||
      band.label.rect[1] < band.top ||
      band.label.rect[3] > band.bottom ||
      sourceOf(labelCells[0]).length !== 1 ||
      result.cells.some(
        (cell) =>
          cell !== labelCells[0] &&
          cell.column === 0 &&
          cell.row >= records[0].row &&
          cell.row <= records.at(-1).row &&
          (cell.rowSpan ?? 1) > 1
      )
    )
      return reject()
    const row = records[0].row
    const rowSpan = records.length
    const rect = [labelCells[0].rect[0], band.top, labelCells[0].rect[2], band.bottom]
    if (
      (!meanDeviation || labelCells[0].row !== row || labelCells[0].rowSpan !== rowSpan) &&
      sourceOf(labelCells[0]).some((item) =>
        item.rect.some((value, index) => (index < 2 ? value < rect[index] : value > rect[index]))
      )
    )
      return reject()
    plans.push({ cell: labelCells[0], row, rowSpan, rect })
  }
  if (
    plans.some((plan, index) =>
      plans.some((other, otherIndex) => otherIndex !== index && plan.cell === other.cell)
    )
  )
    return reject()

  const changedPlans = meanDeviation
    ? plans.filter((p) => p.cell.row !== p.row || p.cell.rowSpan !== p.rowSpan)
    : plans
  if (meanDeviation && (changedPlans.length !== 1 || plans.length - changedPlans.length !== 2))
    return reject()
  const cells = result.cells
    .filter((cell) => {
      if (cell.column !== 0 || cell.text.trim()) return true
      return !changedPlans.some(
        (plan) => cell.row >= plan.row && cell.row < plan.row + plan.rowSpan
      )
    })
    .map((cell) => {
      const plan = changedPlans.find((candidate) => candidate.cell === cell)
      return plan ? { ...cell, row: plan.row, rowSpan: plan.rowSpan, rect: plan.rect } : cell
    })
  const grid = result.grid.map((row) => [...row])
  for (const plan of changedPlans) {
    grid[plan.cell.row][0] = ''
    grid[plan.row][0] = plan.cell.text
  }
  const ownerKey = (origin) => JSON.stringify([origin.pageNumber, origin.index, origin.text])
  const beforeOwners = result.cells
    .flatMap((cell) => cell.sourceItems ?? [])
    .map(ownerKey)
    .sort()
  const afterOwners = cells
    .flatMap((cell) => cell.sourceItems ?? [])
    .map(ownerKey)
    .sort()
  if (
    beforeOwners.length !== afterOwners.length ||
    beforeOwners.some((owner, index) => owner !== afterOwners[index])
  )
    return reject()
  return {
    ...result,
    cells,
    grid,
    repairs: [
      ...new Set([
        ...result.repairs,
        meanDeviation
          ? 'native-ruled-mean-deviation-stub-span-recovered'
          : 'native-ruled-grouped-stub-spans-recovered'
      ])
    ]
  }
}

export function recoverGroupedHeaderTiers(table, items, rules, runs, result) {
  if (result.repairs.includes('native-independent-printed-header-proved')) return
  const count = result.grid[0]?.length
  if (!(count >= 5)) return
  // Some open grouped headers have no usable full-width rule and the model
  // leaves the first boolean record with the header fragments.  Recover only
  // the narrow, source-proved shape: one detector span over the first two
  // columns, two header baselines, and at least three complete rows made of
  // check/cross indicators followed by scalar values.
  const openBoolean = recoverOpenBooleanHeader(result, count, table, items)
  if (openBoolean) return openBoolean
  const full = joinHorizontalTableRules(rules).filter(
    (r) =>
      r[1] >= table.cropRect[1] &&
      r[1] <= table.cropRect[3] &&
      r[0] >= table.cropRect[0] &&
      r[2] <= table.cropRect[2] &&
      r[2] - r[0] >= (table.cropRect[2] - table.cropRect[0]) * 0.85
  )
  if (full.length < 2) return
  const candidateRows = result.grid
    .map((row, n) => ({ row, n }))
    .filter(({ row }) => row.slice(2).every((t) => /^[+−<>≤≥-]?\d/u.test(t.trim())))
  if (candidateRows.length < 2) return
  const bodyStart = candidateRows[0].n
  const sectionRow = result.grid
    .slice(0, bodyStart)
    .map((row, index) => ({ row, index }))
    .find(
      ({ row, index }) =>
        row[0]?.trim() &&
        row.slice(1).every((text) => !text.trim()) &&
        result.cells.some(
          (cell) =>
            cell.row === index &&
            cell.column === 0 &&
            cell.colSpan >= count - 1 &&
            cell.text === row[0] &&
            cell.sourceTokens?.length
        )
    )
  const contentStart = sectionRow?.index ?? bodyStart
  const lastBodyRow = result.grid.findLastIndex((row) => row.some((text) => text.trim()))
  if (lastBodyRow < bodyStart) return
  const bodyCells = result.cells.filter((c) => c.row >= contentStart && c.row <= lastBodyRow)
  const bodyRows = result.grid.slice(contentStart, lastBodyRow + 1)
  const bodyInk = bodyCells.flatMap((c) => c.sourceTokens ?? [])
  if (!bodyInk.length) return
  const firstTop = Math.min(...bodyInk.map((i) => i.rect[1]))
  const sectionCell =
    sectionRow && result.cells.find((cell) => cell.row === sectionRow.index && cell.text)
  const sectionBaselines = (sectionCell?.sourceTokens ?? []).map((token) => token.baseline)
  if (sectionRow && !sectionBaselines.length) return
  const dividerLimit = sectionRow
    ? Math.min(...sectionBaselines)
    : Math.min(...bodyInk.map((i) => i.baseline))
  const divider = full.filter((r) => r[1] < dividerLimit).at(-1)
  const opening = full[0]
  if (
    !divider ||
    divider === opening ||
    Math.abs(divider[0] - opening[0]) > 0.1 ||
    Math.abs(divider[2] - opening[2]) > 0.1
  )
    return
  const sources = items.filter(
    (i) =>
      i.rect[0] >= table.cropRect[0] &&
      i.rect[2] <= table.cropRect[2] &&
      i.baseline > opening[1] &&
      i.baseline < divider[1]
  )
  if (!sources.length || sources.some((i) => !i.horizontal || !(i.height > 0))) return
  const h = sources.map((i) => i.height).sort((a, b) => a - b)[sources.length >> 1]
  if (sources.some((i) => i.rect[1] < opening[1] - h * 0.15 || i.rect[3] > divider[1])) return
  const cuts = []
  for (let c = 0; c < count; c++) {
    const peers = bodyCells.filter((cell) => cell.column === c && cell.colSpan === 1 && cell.text)
    if (peers.length < 2 || peers.some((cell) => !cell.rect)) return
    const first = peers[0].rect
    if (
      peers.some(
        (cell) =>
          Math.abs(cell.rect[0] - first[0]) > 0.05 || Math.abs(cell.rect[2] - first[2]) > 0.05
      )
    )
      return
    if (!c) cuts.push(first[0])
    else if (Math.abs(cuts.at(-1) - first[0]) > 0.05) return
    cuts.push(first[2])
  }
  const parts = sources.flatMap((i) => splitNativeMeasuredFields(i, runs, i.height) ?? [i])
  const firstBaseline = Math.min(...parts.map((i) => i.baseline))
  const firstTier = parts
    .filter((i) => Math.abs(i.baseline - firstBaseline) < h * 0.25 && i.rect[0] >= cuts[1])
    .sort((a, b) => a.rect[0] - b.rect[0])
  const pairedParents = []
  if (
    firstTier.length >= 4 &&
    firstTier.length % 2 === 0 &&
    firstTier.every(
      (item, n) => n % 2 || /^[\p{L}][\p{L}\p{N}_{}]*\s*=?$/u.test(item.text.trim())
    ) &&
    firstTier.every((item, n) => {
      if (!(n % 2)) return true
      const label = firstTier[n - 1].text.trim()
      return label.endsWith('=')
        ? /^\s*\d+(?:\.\d+)?$/u.test(item.text)
        : /^=\s*\d+(?:\.\d+)?$/u.test(item.text)
    })
  ) {
    for (let n = 0; n < firstTier.length; n += 2) {
      const label = firstTier[n],
        value = firstTier[n + 1],
        start = 1 + (n / 2) * 2
      if (
        Math.abs(label.baseline - value.baseline) >= h * 0.1 ||
        value.rect[0] - label.rect[2] > h * 0.8 ||
        start + 2 > count ||
        label.rect[0] < cuts[start] ||
        value.rect[2] > cuts[start + 2]
      ) {
        pairedParents.length = 0
        break
      }
      pairedParents.push({
        ...label,
        text: `${label.text.trim()} ${value.text.trim()}`.replace(/\s*=\s*/u, ' = '),
        rect: [
          label.rect[0],
          Math.min(label.rect[1], value.rect[1]),
          value.rect[2],
          Math.max(label.rect[3], value.rect[3])
        ],
        sourceTokens: [...(label.sourceTokens ?? [label]), ...(value.sourceTokens ?? [value])]
      })
    }
    if (pairedParents.length === firstTier.length / 2) {
      const firstTierSet = new Set(firstTier)
      parts.splice(
        0,
        parts.length,
        ...parts.filter((item) => !firstTierSet.has(item)),
        ...pairedParents
      )
    }
  }
  const lastBaseline = Math.max(...parts.map((i) => i.baseline))
  const bottomTier = parts
    .filter((i) => Math.abs(i.baseline - lastBaseline) < h * 0.25 && i.rect[0] >= cuts[1])
    .sort((a, b) => a.rect[0] - b.rect[0])
  if (!bottomTier.length) return
  const firstLeaf = cuts
    .slice(1)
    .findIndex((x, c) => bottomTier[0].rect[0] >= cuts[c] && bottomTier[0].rect[2] <= x)
  if (![1, 2].includes(firstLeaf)) return
  const stub = parts.filter(
    (i) =>
      i.rect[0] >= cuts[0] &&
      i.rect[0] < cuts[firstLeaf] &&
      (i.rect[0] + i.rect[2]) / 2 <= cuts[firstLeaf] &&
      i.rect[2] <= cuts[firstLeaf] + h * 0.6
  )
  if (stub.length !== firstLeaf || stub.some((i) => !/\p{L}/u.test(i.text))) return
  stub.sort((a, b) => a.rect[0] - b.rect[0])
  if (
    stub.some(
      (i, c) => i.rect[0] < cuts[c] || i.rect[2] > cuts[c + 1] + (c === firstLeaf - 1 ? h * 0.6 : 0)
    )
  )
    return
  const tiers = []
  for (const i of parts
    .filter((i) => !stub.includes(i))
    .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
    const last = tiers.at(-1)
    if (last && Math.abs(last[0].baseline - i.baseline) < h * 0.25) last.push(i)
    else tiers.push([i])
  }
  for (let row = 0; row < tiers.length - 1; row++) {
    const merged = []
    for (const item of tiers[row].sort((a, b) => a.rect[0] - b.rect[0])) {
      const previous = merged.at(-1)
      if (
        previous &&
        /^[↑↓]$/u.test(item.text.trim()) &&
        /\p{L}/u.test(previous.text) &&
        Math.abs(previous.baseline - item.baseline) < h * 0.1 &&
        item.rect[0] >= previous.rect[2] &&
        item.rect[0] - previous.rect[2] <= h * 0.5
      ) {
        merged[merged.length - 1] = {
          ...previous,
          text: `${previous.text.trim()} ${item.text.trim()}`,
          rect: [
            Math.min(previous.rect[0], item.rect[0]),
            Math.min(previous.rect[1], item.rect[1]),
            Math.max(previous.rect[2], item.rect[2]),
            Math.max(previous.rect[3], item.rect[3])
          ],
          sourceTokens: [...(previous.sourceTokens ?? [previous]), ...(item.sourceTokens ?? [item])]
        }
      } else merged.push(item)
    }
    tiers[row] = merged
  }
  if (
    ![2, 3].includes(tiers.length) ||
    tiers.some((tier) => !tier.some((i) => /\p{L}/u.test(i.text)))
  )
    return
  let leaf = tiers.at(-1).sort((a, b) => a.rect[0] - b.rect[0])
  const leafRow = sectionRow ? sectionRow.index - 1 : bodyStart - 1
  const modelLeaves = result.cells
    .filter((cell) => cell.row === leafRow && cell.column >= firstLeaf && cell.colSpan === 1)
    .sort((a, b) => a.column - b.column)
  const sourceTokensForLeaf = (cell) => {
    const origins = cell.sourceItems
    if (!Array.isArray(origins) || origins.length < 2) return
    const tokens = origins.map((origin) => {
      const matches = sources.filter((source) =>
        nativeWholeFontOrigins([source])?.some(
          (owned) =>
            owned.pageNumber === origin.pageNumber &&
            owned.index === origin.index &&
            owned.text === origin.text
        )
      )
      return matches.length === 1 ? matches[0] : undefined
    })
    return tokens.every(Boolean) ? tokens : undefined
  }
  if (
    modelLeaves.length === count - firstLeaf &&
    modelLeaves.every((cell, column) => {
      return cell.column === firstLeaf + column && sourceTokensForLeaf(cell)?.length > 0
    })
  ) {
    leaf = modelLeaves.map((cell) => {
      const sourceTokens = sourceTokensForLeaf(cell)
      return {
        ...sourceTokens[0],
        text: nativeRecordText(sourceTokens),
        rect: cell.rect,
        baseline: Math.min(...sourceTokens.map((token) => token.baseline)),
        sourceTokens
      }
    })
  }
  const headerCuts = [...cuts]
  for (let n = 1; n < leaf.length; n++) {
    const previous = leaf[n - 1].rect[2],
      next = leaf[n].rect[0],
      edge = cuts[firstLeaf + n]
    const midpoint = (previous + next) / 2
    if (previous <= next && next - previous <= h * 1.5 && Math.abs(midpoint - edge) <= h * 0.3)
      headerCuts[firstLeaf + n] = midpoint
  }
  if (
    leaf.length !== count - firstLeaf ||
    leaf.some(
      (i, c) => i.rect[0] < headerCuts[c + firstLeaf] || i.rect[2] > headerCuts[c + firstLeaf + 1]
    )
  )
    return
  return buildSupportedHeaderTiers({
    leaf,
    firstLeaf,
    tiers,
    cuts,
    h,
    rules,
    opening,
    sources,
    divider,
    firstTop,
    stub,
    headerCuts,
    parts,
    result,
    contentStart,
    bodyInk,
    bodyCells,
    count,
    bodyRows,
    lastBodyRow
  })
}

export function recoverWrappedHeaderStubContinuation(result, items, table, rules) {
  if (result.grid.length < 3 || !result.cells.length) return
  const crop = table.cropRect
  const headers = (table.structure?.objects ?? [])
    .filter((object) => object.label === 'table column header')
    .map((object) => [
      object.rect[0] + crop[0],
      object.rect[1] + crop[1],
      object.rect[2] + crop[0],
      object.rect[3] + crop[1]
    ])
  if (!headers.length) return
  const width = result.grid[0].length
  const cells = [...result.cells]
  const rows = result.grid.map((row) => row.slice())
  for (let column = 1; column < width; column++) {
    const upper = cells.find((cell) => cell.row === 0 && cell.column === column)
    const lower = cells.find((cell) => cell.row === 1 && cell.column === column)
    if (
      !upper ||
      !lower ||
      upper.colSpan !== 1 ||
      lower.colSpan !== 1 ||
      upper.rowSpan !== 1 ||
      lower.rowSpan !== 1 ||
      !upper.text.trim() ||
      !lower.text.trim() ||
      !upper.sourceTokens?.length ||
      !lower.sourceTokens?.length
    )
      continue
    const sources = [...upper.sourceTokens, ...lower.sourceTokens]
    if (
      new Set(sources).size !== sources.length ||
      sources.some((item) => !item.rect?.every(Number.isFinite) || !Number.isFinite(item.baseline))
    )
      continue
    const heights = sources
      .map((item) => item.height)
      .filter((height) => height > 0)
      .sort((a, b) => a - b)
    const height = heights[heights.length >> 1]
    if (!(height > 0)) continue
    // A wrapped label is a header only when both model ownership and a native
    // closing rule keep every continuation above the first body record.
    const sourceBottom = Math.max(...sources.map((item) => item.rect[3]))
    const header = headers.find((rect) =>
      sources.every(
        (item) =>
          item.rect[0] >= rect[0] - height * 0.25 &&
          item.rect[2] <= rect[2] + height * 0.25 &&
          item.rect[1] >= rect[1] - height * 0.25 &&
          item.rect[3] <= rect[3] + height * 0.25
      )
    )
    if (
      !header ||
      !rules.some(
        (rule) =>
          Math.abs(rule[1] - rule[3]) < 0.5 &&
          rule[0] <= header[0] + height &&
          rule[2] >= header[2] - height &&
          rule[1] >= sourceBottom &&
          Math.abs(rule[1] - header[3]) <= height
      )
    )
      continue
    // Script offsets are not wrapped lines. Require two separated full-size
    // text baselines before joining a continuation to this header face.
    // Cell source records omit orientation; use their unique original fonts
    // for the same script predicate used by cell text formatting.
    const upperFonts = upper.sourceTokens.map((source) => {
      const matches = items.filter(
        (item) =>
          item.text === source.text &&
          item.rect?.every((value, n) => Math.abs(value - source.rect[n]) < 0.02)
      )
      return matches.length === 1 ? matches[0] : undefined
    })
    if (upperFonts.some((item) => !item?.horizontal)) continue
    const upperHeight = Math.max(...upperFonts.map((item) => item.height))
    const upperBaselines = upperFonts
      .filter(
        (item) =>
          item.height >= upperHeight * 0.8 &&
          !upperFonts.some((anchor) => anchor !== item && isAdjacentTableScript(item, anchor))
      )
      .map((item) => item.baseline)
      .sort((a, b) => a - b)
      .filter((baseline, index, all) => !index || baseline - all[index - 1] > upperHeight * 0.35)
    const lowerBaseline = Math.min(...lower.sourceTokens.map((item) => item.baseline))
    if (
      upperBaselines.length < 2 ||
      lowerBaseline <= upperBaselines.at(-1) ||
      lowerBaseline - upperBaselines.at(-1) > height * 1.8
    )
      continue
    if (
      Math.abs(upper.rect[0] - lower.rect[0]) > height * 0.2 ||
      Math.abs(upper.rect[2] - lower.rect[2]) > height * 0.2 ||
      lower.rect[1] - upper.rect[3] > height * 0.2 ||
      lower.rect[1] < upper.rect[1]
    )
      continue
    const sourceFonts = sources.map((source) => {
      if (source.sourceItem || source.sourceToken?.sourceItem) return source
      const matches = items.filter(
        (item) =>
          item.text === source.text &&
          item.rect?.every((value, n) => Math.abs(value - source.rect[n]) < 0.02)
      )
      return matches.length === 1 ? matches[0] : undefined
    })
    if (sourceFonts.some((source) => !source)) continue
    const sourceItems = nativeWholeFontOrigins(sourceFonts)
    if (!sourceItems?.length) continue
    if (
      upper.sourceItems &&
      JSON.stringify(upper.sourceItems) !==
        JSON.stringify(nativeWholeFontOrigins(sourceFonts.slice(0, upper.sourceTokens.length)))
    )
      continue
    if (
      lower.sourceItems &&
      JSON.stringify(lower.sourceItems) !==
        JSON.stringify(nativeWholeFontOrigins(sourceFonts.slice(upper.sourceTokens.length)))
    )
      continue
    const textRuns = []
    for (const donor of [upper, lower]) {
      if (donor.textRuns && donor.textRuns.map((run) => run.text).join('') !== donor.text) break
      const runs = (donor.textRuns ?? [{ text: donor.text, position: 'normal' }]).map((run) => ({
        ...run
      }))
      if (runs.length) {
        runs[0].text = runs[0].text.trimStart()
        runs.at(-1).text = runs.at(-1).text.trimEnd()
      }
      if (textRuns.length) textRuns.push({ text: ' ', position: 'normal' })
      textRuns.push(...runs)
    }
    const text = `${upper.text.trim()} ${lower.text.trim()}`
    if (textRuns.map((run) => run.text).join('') !== text) continue
    const replacement = {
      ...upper,
      rowSpan: 2,
      text,
      ...(upper.textRuns || lower.textRuns ? { textRuns } : {}),
      rect: [upper.rect[0], upper.rect[1], upper.rect[2], lower.rect[3]],
      sourceTokens: sources,
      sourceRects: sources.map((item) => item.rect),
      sourceItems
    }
    cells.splice(cells.indexOf(upper), 1, replacement)
    cells.splice(cells.indexOf(lower), 1)
    rows[0][column] = replacement.text
    rows[1][column] = ''
    return {
      ...result,
      cells,
      grid: rows,
      repairs: [...result.repairs, 'native-wrapped-header-stub-recovered']
    }
  }
}

function supportsMeanDeviationBands(bands, result, text, height, rules, sourceOf, crop) {
  const size = bands[0].records.length
  if (bands.length !== 3 || size < 2 || size > 6 || bands.some((b) => b.records.length !== size))
    return false
  for (const band of bands) {
    const first = Math.min(...band.records.map((r) => r.row)),
      last = first + size,
      selected = result.cells.filter((c) => c.row >= first && c.row < last),
      fonts = text.filter((i) => i.rect[1] > band.top && i.rect[3] < band.bottom),
      used = new Set(),
      labelCell = selected.find((c) => c.column === 0 && c.text.trim())
    if (
      !labelCell ||
      !nativeCellOriginsMatch(labelCell, [band.label]) ||
      Math.abs(band.label.baseline - band.records.reduce((s, r) => s + r.baseline, 0) / size) >
        height * 0.2 ||
      rules.some(
        (r) =>
          r[1] === r[3] &&
          r[1] > band.top &&
          r[1] < band.bottom &&
          r[0] < labelCell.rect[2] &&
          r[2] > labelCell.rect[0]
      )
    )
      return false
    for (const cell of selected) {
      if (cell.sourceSegments?.length) return false
      if (cell.column === 0 && !cell.text.trim()) {
        if (
          Object.keys(cell).some(
            (k) =>
              ![
                'row',
                'column',
                'rowSpan',
                'colSpan',
                'rect',
                'origin',
                'text',
                'sourceTokens',
                'sourceRects',
                'sourceItems',
                'sourceSegments',
                'textRuns'
              ].includes(k) ||
              ((/^source/u.test(k) || k === 'textRuns') &&
                (!Array.isArray(cell[k]) || cell[k].length))
          )
        )
          return false
        continue
      }
      if (
        cell.column === 1 &&
        (cell.rowSpan !== 1 ||
          cell.colSpan !== 1 ||
          !/^\d+$/u.test(cell.text) ||
          sourceOf(cell).length !== 1)
      )
        return false
      const native = sourceOf(cell).map((token) =>
        fonts.filter(
          (i) =>
            i.text === token.text &&
            i.height === token.height &&
            i.baseline === token.baseline &&
            i.rect.every((v, n) => v === token.rect[n])
        )
      )
      if (
        !native.length ||
        cell.sourceItems?.length !== native.length ||
        native.some(
          (a) => a.length !== 1 || used.has(a[0]) || a[0].sourceItem?.text !== a[0].text
        ) ||
        !nativeCellOriginsMatch(cell, native.flat())
      )
        return false
      for (const [font] of native) used.add(font)
    }
    if (used.size !== fonts.length || fonts.some((f) => !used.has(f))) return false
  }
  // Model leaf rectangles may cut a complete deviation font. Independent
  // native gutters establish the existing owners without changing a leaf.
  const bodyRows = new Set(bands.flatMap((b) => b.records.map((r) => r.row))),
    lanes = Array.from({ length: result.grid[0].length }, (_, column) =>
      result.cells.filter((c) => bodyRows.has(c.row) && c.column === column).flatMap(sourceOf)
    ),
    projections = lanes.map((fonts) => [
      Math.min(...fonts.map((f) => f.rect[0])),
      Math.max(...fonts.map((f) => f.rect[2]))
    ])
  if (
    lanes.some((fonts) => !fonts.length) ||
    projections.some(
      (p, n) => p[0] < crop[0] || p[1] > crop[2] || (n && p[0] <= projections[n - 1][1])
    )
  )
    return false
  return true
}

function recoverOpenBooleanHeader(result, count, table, items) {
  if (!result.unassigned?.length || count !== 6) return
  const span = (table.structure?.objects ?? [])
    .filter((object) => object.label === 'table spanning cell')
    .map((object) => [
      object.rect[0] + table.cropRect[0],
      object.rect[1] + table.cropRect[1],
      object.rect[2] + table.cropRect[0],
      object.rect[3] + table.cropRect[1]
    ])
    .find(
      (candidate) => candidate[2] - candidate[0] > (table.cropRect[2] - table.cropRect[0]) * 0.1
    )
  if (!span) return
  const columns = result.cells
    .filter((cell) => cell.row === 0 && cell.colSpan === 1)
    .sort((a, b) => a.column - b.column)
  if (columns.length !== count || columns.some((cell, column) => cell.column !== column)) return
  const source = items.filter(
    (item) =>
      item.horizontal &&
      item.rect?.every(Number.isFinite) &&
      item.rect[0] >= table.cropRect[0] &&
      item.rect[2] <= table.cropRect[2] &&
      item.rect[1] >= table.cropRect[1] &&
      item.rect[3] <= table.cropRect[3]
  )
  const heights = source
    .map((item) => item.height)
    .filter((height) => height > 0)
    .sort((a, b) => a - b)
  const height = heights[Math.floor(heights.length / 2)]
  if (!(height > 0)) return
  const lines = groupBooleanHeaderLines(source, height)
  const makeRuns = (line) => {
    const output = []
    for (const item of line.items.slice().sort((a, b) => a.rect[0] - b.rect[0])) {
      const previous = output.at(-1)
      const gap = previous ? item.rect[0] - previous.rect[2] : Infinity
      if (previous && gap <= height * 1.25) {
        previous.items.push(item)
        previous.rect[2] = Math.max(previous.rect[2], item.rect[2])
        previous.rect[3] = Math.max(previous.rect[3], item.rect[3])
      } else output.push({ items: [item], rect: [...item.rect] })
    }
    return output.map((run) => ({
      ...run,
      text: nativeRecordText(run.items, { baselineHeight: height })
    }))
  }
  const scalar = (text) =>
    /^[<>≤≥−+-]?(?:\d+(?:[.,]\d+)?|\.\d+)(?:%|[↑↓])?$/u.test(text.replace(/\s+/gu, ''))
  const indicator = (text) => /^[✓✗×xX]$/u.test(text.trim())
  const columnOf = (run) => {
    const center = (run.rect[0] + run.rect[2]) / 2
    const matches = columns.filter(
      (cell) => center >= cell.rect[0] - height * 0.7 && center <= cell.rect[2] + height * 0.7
    )
    return matches.length === 1 ? matches[0].column : -1
  }
  const expandRuns = (runs) => {
    const byColumn = new Map()
    for (const run of runs) {
      for (const item of run.items) {
        const column = columnOf({ rect: item.rect })
        if (column < 0) continue
        const group = byColumn.get(column) ?? { items: [], rect: [...item.rect] }
        group.items.push(item)
        group.rect[0] = Math.min(group.rect[0], item.rect[0])
        group.rect[1] = Math.min(group.rect[1], item.rect[1])
        group.rect[2] = Math.max(group.rect[2], item.rect[2])
        group.rect[3] = Math.max(group.rect[3], item.rect[3])
        byColumn.set(column, group)
      }
    }
    return [...byColumn.entries()]
      .sort(([a], [b]) => a - b)
      .map(([column, run]) => ({
        ...run,
        column,
        text: nativeRecordText(run.items, { baselineHeight: height })
      }))
  }
  const body = lines
    .map((line) => ({ ...line, runs: makeRuns(line) }))
    .filter(
      (line) =>
        line.runs.length === count &&
        indicator(line.runs[0].text) &&
        indicator(line.runs[1].text) &&
        line.runs.slice(2).every((run) => scalar(run.text))
    )
  if (body.length < 3) return
  const firstBody = body[0]
  const spanColumns = columns.filter((cell) => intersect(cell.rect, span) / area(cell.rect) > 0.25)
  if (spanColumns.length !== 2 || spanColumns[0].column !== 0) return
  const parentLine = lines
    .map((line) => ({ ...line, runs: makeRuns(line) }))
    .filter((line) => line.baseline < firstBody.baseline - height * 0.5)
    .map((line) => {
      const parentItems = line.items.filter((item) => intersect(item.rect, span) > 0)
      const other = line.items.filter((item) => !parentItems.includes(item))
      return {
        ...line,
        parentItems,
        parentText: nativeRecordText(parentItems, { baselineHeight: height }),
        otherRuns: makeRuns({ items: other })
      }
    })
    .find(
      (line) =>
        line.parentItems.length >= 1 &&
        line.parentItems.every(
          (item) =>
            item.rect[0] >= span[0] &&
            item.rect[2] <= span[2] &&
            item.rect[1] >= span[1] &&
            item.rect[3] <= span[3]
        ) &&
        /\p{L}{3}/u.test(line.parentText) &&
        expandRuns(line.otherRuns).filter((run) => run.column >= spanColumns.at(-1).column + 1)
          .length >= 2
    )
  if (!parentLine) return
  const childLine = lines
    .map((line) => ({ ...line, runs: makeRuns(line) }))
    .filter((line) => line.baseline > parentLine.baseline && line.baseline < firstBody.baseline)
    .find((line) => {
      const expanded = expandRuns(line.runs)
      const mapped = expanded.map((run) => run.column)
      return (
        mapped.filter((column) => spanColumns.some((cell) => cell.column === column)).length ===
          spanColumns.length &&
        expanded.every((run, index) => {
          const column = mapped[index]
          return column >= 0 && /\p{L}|[|λ−]/u.test(run.text)
        })
      )
    })
  if (!childLine) return
  const topRuns = expandRuns(parentLine.otherRuns).filter(
    (run) => run.column >= spanColumns.at(-1).column + 1
  )
  const topColumns = topRuns.map((run) => run.column)
  if (
    topRuns.length !== count - spanColumns.length ||
    new Set(topColumns).size !== topRuns.length ||
    topColumns.some((column, index) => column !== spanColumns.length + index) ||
    topRuns.some((run) => !/\p{L}|[|λ−]/u.test(run.text))
  )
    return
  const childRuns = expandRuns(childLine.runs)
  const childColumns = childRuns.map((run) => run.column)
  if (
    childRuns.length !== spanColumns.length ||
    new Set(childColumns).size !== childRuns.length ||
    childColumns.some((column, index) => column !== spanColumns[index].column)
  )
    return
  const used = new Set([
    ...parentLine.parentItems,
    ...topRuns.flatMap((run) => run.items),
    ...childRuns.flatMap((run) => run.items),
    ...body.flatMap((line) => line.runs.flatMap((run) => run.items))
  ])
  if (
    source.some(
      (item) =>
        !used.has(item) && item.rect[1] < firstBody.items[0].rect[1] && /\p{L}/u.test(item.text)
    )
  )
    return
  const top =
    Math.min(
      ...parentLine.parentItems.map((item) => item.rect[1]),
      ...topRuns.flatMap((run) => run.items.map((item) => item.rect[1]))
    ) -
    height * 0.25
  const split = (parentLine.baseline + childLine.baseline) / 2
  const bodyEdges = body.map((line, index) => ({
    top: index
      ? (body[index - 1].items.at(-1).rect[3] + line.items[0].rect[1]) / 2
      : (childLine.items.at(-1).rect[3] + line.items[0].rect[1]) / 2,
    bottom:
      index + 1 < body.length
        ? (line.items.at(-1).rect[3] + body[index + 1].items[0].rect[1]) / 2
        : line.items.at(-1).rect[3] + height * 0.4
  }))
  const cell = (row, column, text, tokens, rect, colSpan = 1, rowSpan = 1) => {
    const origins = nativeWholeFontOrigins(tokens)
    return {
      row,
      column,
      colSpan,
      rowSpan,
      text,
      rect,
      sourceTokens: tokens,
      sourceRects: tokens.map((token) => token.rect),
      ...(origins?.length === tokens.length ? { sourceItems: origins } : {})
    }
  }
  const headerCells = [
    cell(
      0,
      spanColumns[0].column,
      parentLine.parentText,
      parentLine.parentItems,
      [spanColumns[0].rect[0], top, spanColumns.at(-1).rect[2], split],
      spanColumns.length
    ),
    ...topRuns.map((run, index) => {
      const column = topColumns[index]
      return cell(
        0,
        column,
        run.text,
        run.items,
        [columns[column].rect[0], top, columns[column].rect[2], childLine.items.at(-1).rect[3]],
        1,
        2
      )
    }),
    ...childRuns.map((run) => {
      const column = run.column
      return cell(1, column, run.text, run.items, [
        columns[column].rect[0],
        split,
        columns[column].rect[2],
        bodyEdges[0].top
      ])
    })
  ]
  const bodyCells = body.flatMap((line, row) =>
    line.runs.map((run) => {
      const column = columnOf(run)
      return cell(row + 2, column, run.text, run.items, [
        columns[column].rect[0],
        bodyEdges[row].top,
        columns[column].rect[2],
        bodyEdges[row].bottom
      ])
    })
  )
  const grid = [
    Array(count).fill(''),
    Array(count).fill(''),
    ...body.map((line) => {
      const row = Array(count).fill('')
      line.runs.forEach((run) => {
        const column = columnOf(run)
        row[column] = run.text
      })
      return row
    })
  ]
  for (const header of headerCells) grid[header.row][header.column] = header.text
  const unassigned = result.unassigned.slice()
  for (const key of ['sourceItems', 'reconciliationItems']) {
    const values = result.unassigned?.[key]
    if (Array.isArray(values))
      Object.defineProperty(unassigned, key, { value: values.slice(), enumerable: false })
  }
  for (const item of used) {
    const index = unassigned.indexOf(item.text)
    if (index >= 0) unassigned.splice(index, 1)
  }
  const issues = result.issues.filter(
    (issue) => issue !== 'unassigned-source-text' || unassigned.length
  )
  return {
    ...result,
    cells: [...headerCells, ...bodyCells],
    grid,
    rows: [
      {
        rect: [columns[0].rect[0], top, columns.at(-1).rect[2], split],
        origin: 'native-open-grouped-header'
      },
      {
        rect: [columns[0].rect[0], split, columns.at(-1).rect[2], bodyEdges[0].top],
        origin: 'native-open-grouped-header'
      },
      ...bodyEdges.map((edge) => ({
        rect: [columns[0].rect[0], edge.top, columns.at(-1).rect[2], edge.bottom],
        origin: 'native-open-grouped-body'
      }))
    ],
    unassigned,
    issues,
    repairs: [...result.repairs, 'native-open-grouped-header-recovered'],
    reviewCandidate: issues.length === 0
  }
}

function groupBooleanHeaderLines(source, height) {
  const lines = []
  for (const item of source
    .slice()
    .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
    const line = lines.at(-1)
    if (line && Math.abs(line.baseline - item.baseline) <= height * 0.35) {
      line.items.push(item)
      line.baseline = (line.baseline + item.baseline) / 2
    } else lines.push({ baseline: item.baseline, items: [item] })
  }
  return lines
}

function buildSupportedHeaderTiers({
  leaf,
  firstLeaf,
  tiers,
  cuts,
  h,
  rules,
  opening,
  sources,
  divider,
  firstTop,
  stub,
  headerCuts,
  parts,
  result,
  contentStart,
  bodyInk,
  bodyCells,
  count,
  bodyRows,
  lastBodyRow
}) {
  const scopeTiers = [
    leaf.map((item, c) => ({ item, start: c + firstLeaf, end: c + firstLeaf + 1 }))
  ]
  for (let level = tiers.length - 2; level >= 0; level--) {
    const labels = tiers[level].sort((a, b) => a.rect[0] - b.rect[0]),
      children = scopeTiers[0],
      answers = []
    const visit = (n, from, scopes) => {
      if (answers.length >= 2) return
      if (n === labels.length) {
        if (from === children.length) answers.push(scopes)
        return
      }
      const item = labels[n]
      for (let end = from + 1; end <= children.length; end++) {
        const kids = children.slice(from, end),
          start = kids[0].start,
          stop = kids.at(-1).end
        const x0 = Math.min(...kids.map((k) => k.item.rect[0])),
          x1 = Math.max(...kids.map((k) => k.item.rect[2]))
        if (
          item.rect[0] < cuts[start] ||
          item.rect[2] > cuts[stop] ||
          Math.abs((item.rect[0] + item.rect[2] - x0 - x1) / 2) > h * 0.8
        )
          continue
        if (tiers.length === 3) {
          const under = rules.filter(
            (r) =>
              r[1] === r[3] &&
              r[1] > item.baseline &&
              r[1] < Math.min(...kids.map((k) => k.item.rect[1])) &&
              r[0] <= item.rect[0] + item.height * 0.4 &&
              r[2] >= item.rect[2] - item.height * 0.4 &&
              r[0] >= cuts[start] - item.height * 0.4 &&
              r[2] <= cuts[stop] + item.height * 0.4
          )
          // Some native tables use open grouped headers with no underline.
          // Their children still form a unique, fully covering geometric
          // partition below, so absence of a rule is acceptable; conflicting
          // multiple underlines remain ambiguous.
          if (under.length > 1) continue
        }
        visit(n + 1, end, [...scopes, { item, start, end: stop }])
      }
    }
    visit(0, 0, [])
    if (answers.length === 0 && labels.length >= 2 && children.length === labels.length * 2) {
      const leftAlignedPairs = labels.every((item, n) => {
        const first = children[n * 2].item,
          next = children[(n + 1) * 2]?.item,
          pair = children.slice(n * 2, n * 2 + 2).map((child) => child.item.text),
          firstPair = children.slice(0, 2).map((child) => child.item.text)
        return (
          Math.abs(item.rect[0] - first.rect[0]) <= h * 0.3 &&
          item.rect[2] >= first.rect[2] &&
          (!next || item.rect[2] < next.rect[0]) &&
          pair.every((text, c) => text === firstPair[c])
        )
      })
      if (leftAlignedPairs) {
        answers.push(
          labels.map((item, n) => ({
            item,
            start: children[n * 2].start,
            end: children[n * 2 + 1].end
          }))
        )
      }
    }
    const spanning = answers[0]?.filter((s) => s.end - s.start > 1) ?? []
    const singleTopParent =
      level === 0 &&
      labels.length === 1 &&
      spanning.length === 1 &&
      spanning[0].start === children[0].start &&
      spanning[0].end === children.at(-1).end
    if (answers.length !== 1 || (spanning.length < 2 && !singleTopParent)) return
    scopeTiers.unshift(answers[0])
  }
  const edges = [Math.min(opening[1], ...sources.map((i) => i.rect[1]))]
  for (let n = 1; n < tiers.length; n++)
    edges.push(
      (Math.max(...tiers[n - 1].map((i) => i.rect[3])) +
        Math.min(...tiers[n].map((i) => i.rect[1]))) /
        2
    )
  edges.push(Math.min(divider[1], firstTop))
  if (
    tiers.some((tier, n) => tier.some((i) => i.rect[1] < edges[n] || i.rect[3] > edges[n + 1])) ||
    stub.some((i) => i.rect[1] < edges[0] || i.rect[3] > edges.at(-1))
  )
    return
  const firstLeafItems = tiers.at(-1).sort((a, b) => a.rect[0] - b.rect[0])
  const lastStub = stub.at(-1)
  if (lastStub?.rect[2] > headerCuts[firstLeaf]) {
    const gapEnd = firstLeafItems[0]?.rect[0]
    if (
      !(gapEnd > lastStub.rect[2]) ||
      gapEnd - lastStub.rect[2] > h ||
      lastStub.rect[2] - headerCuts[firstLeaf] > h * 0.6
    )
      return
    headerCuts[firstLeaf] = (lastStub.rect[2] + gapEnd) / 2
  }
  const key = (i) => `${i.text}\0${i.rect.join(',')}`
  const sourceKeys = new Set([...sources, ...parts].map(key))
  const previousHeader = result.cells.filter((c) => c.row < contentStart)
  const previousHeaderKeys = new Set(previousHeader.flatMap((c) => c.sourceTokens ?? []).map(key))
  const originKey = (i) => JSON.stringify([i.pageNumber, i.index, i.text])
  const knownOrigins = new Set(
    sources.flatMap((i) => nativeWholeFontOrigins([i]) ?? []).map(originKey)
  )
  if (
    previousHeader.some((cell) =>
      (cell.sourceTokens ?? []).some(
        (i) =>
          !sourceKeys.has(key(i)) &&
          !sourceKeys.has(key(i.sourceToken ?? i)) &&
          !(
            cell.sourceItems?.length &&
            cell.sourceItems.every((o) => knownOrigins.has(originKey(o))) &&
            sources.some(
              (source) =>
                Math.abs(source.baseline - i.baseline) < 0.05 &&
                nativeWholeFontOrigins([source])?.some((o) =>
                  cell.sourceItems.some(
                    (owned) => originKey(owned) === originKey(o) && owned.text === source.text
                  )
                ) &&
                i.rect[0] >= source.rect[0] &&
                i.rect[2] <= source.rect[2] &&
                i.rect[1] >= source.rect[1] &&
                i.rect[3] <= source.rect[3]
            )
          )
      )
    )
  )
    return
  if (bodyInk.some((i) => i.baseline < divider[1])) return
  const make = (item, row, column, colSpan, rowSpan) => {
    const sourceTokens = item.sourceTokens ?? [item]
    const origins = nativeWholeFontOrigins(sourceTokens)
    if (item.sourceItem && !origins?.length) return
    return {
      row,
      column,
      colSpan,
      rowSpan,
      text: item.text,
      rect: [headerCuts[column], edges[row], headerCuts[column + colSpan], edges[row + rowSpan]],
      sourceTokens,
      sourceRects: sourceTokens.map((token) => token.rect),
      ...(origins?.length ? { sourceItems: origins } : {})
    }
  }
  const headerCells = [
    ...stub.map((i, c) => make(i, 0, c, 1, tiers.length)),
    ...scopeTiers.flatMap((tier, row) =>
      tier.map((s) => make(s.item, row, s.start, s.end - s.start, 1))
    )
  ]
  if (headerCells.some((c) => !c)) return
  const shift = tiers.length - contentStart
  const cells = [...headerCells, ...bodyCells.map((c) => ({ ...c, row: c.row + shift }))]
  const grid = [...tiers.map(() => Array(count).fill('')), ...bodyRows.map((row) => row.slice())]
  for (const cell of headerCells) grid[cell.row][cell.column] = cell.text
  const unassigned = result.unassigned.slice()
  for (const item of sources) {
    if (previousHeaderKeys.has(key(item))) continue
    const n = unassigned.indexOf(item.text)
    if (n >= 0) unassigned.splice(n, 1)
  }
  // Cell assignment may have split a whole native header font into words.
  // Rebuilding that exact owner also resolves its derived fragments; equal
  // words elsewhere in the table are not evidence of the same ownership.
  for (const fragment of result.unassigned.sourceItems ?? []) {
    if (previousHeaderKeys.has(key(fragment)) || !fragment.sourceItem) continue
    const owner = sources.find(
      (source) =>
        source.sourceItem &&
        originKey(source.sourceItem) === originKey(fragment.sourceItem) &&
        fragment.rect[0] >= source.rect[0] &&
        fragment.rect[1] >= source.rect[1] &&
        fragment.rect[2] <= source.rect[2] &&
        fragment.rect[3] <= source.rect[3] &&
        source.text === source.sourceItem.text
    )
    if (!owner) continue
    const index = unassigned.indexOf(fragment.text)
    if (index >= 0) unassigned.splice(index, 1)
  }
  const issues = result.issues.filter((i) => i !== 'unassigned-source-text' || unassigned.length)
  return {
    ...result,
    cells,
    grid,
    rows: [
      ...tiers.map((_, n) => ({
        rect: [cuts[0], edges[n], cuts.at(-1), edges[n + 1]],
        origin: 'native-grouped-header'
      })),
      ...result.rows.slice(contentStart, lastBodyRow + 1)
    ],
    unassigned,
    issues,
    repairs: [...result.repairs, 'native-grouped-header-tiers-recovered'],
    reviewCandidate: issues.length === 0
  }
}
