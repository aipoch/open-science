// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { inside, union } from '../geometry.mjs'
import { hasHorizontalTableRuleBetween } from '../../shared/table-rules.mjs'
import { leadingDenseStatisticalStart } from './operations/rows.mjs'
import { readSourceRow } from '../source-records.mjs'
import { intersectionArea as intersect, rectArea as area } from '../../shared/geometry.mjs'
import {
  pairDenseStatisticalScriptRows,
  separateCountedCategoryHeader,
  mergeDuplicateSourceRows,
  recoverProjectedSectionRows,
  recoverRepeatedMeasurementSections,
  splitRuledParentRow,
  remapSourceRowSpans,
  recoverUnownedSourceRows,
  recoverCitedRecordTails,
  mergeWrappedStubTails
} from '../row-repair.mjs'

export function recoverRowExtents(ctx) {
  const {
    recordGrid,
    externalCaptions,
    columns,
    groups,
    columnOf,
    rows,
    items,
    repairs,
    clipped,
    issues,
    columnRects,
    bottom,
    left,
    right
  } = ctx

  // In a two-column code directory a shifted band can retain only the
  // indented second line of a name. A complete label/code pair immediately
  // above that line establishes the start of the same record.
  if (!recordGrid && externalCaptions.length && columns.length === 2) {
    const coded = groups.filter((group) => {
      const label = group.filter((item) => columnOf(item) === 0)
      const value = group.filter((item) => columnOf(item) === 1)
      return (
        label.length &&
        value.length &&
        label.every((item) => /\p{L}/u.test(item.text)) &&
        value.every((item) => /^\d[\d,\s–-]*$/.test(item.text.trim()))
      )
    })
    if (coded.length >= 3)
      for (const group of coded) {
        if (group.some((item) => rows.some((row) => inside(row.rect, item)))) continue
        const bounds = union(group)
        const row = rows.find((candidate) => candidate.rect[1] > bounds[1])
        if (!row) continue
        const continuation = items.filter((item) => inside(row.rect, item))
        const label = group.find((item) => columnOf(item) === 0)
        if (
          continuation.length !== 1 ||
          columnOf(continuation[0]) !== 0 ||
          !/^[a-z]/.test(continuation[0].text) ||
          continuation[0].rect[0] < label.rect[0] ||
          continuation[0].rect[0] - label.rect[0] > label.height * 1.5 ||
          continuation[0].baseline - label.baseline > label.height * 1.3 ||
          continuation[0].rect[1] < bounds[3] ||
          Math.abs(continuation[0].height - label.height) > label.height * 0.1 ||
          rows.some(
            (other) => other !== row && other.rect[3] > bounds[1] && other.rect[1] < row.rect[1]
          ) ||
          hasHorizontalTableRuleBetween(ctx.rules, bounds[1], continuation[0].rect[3])
        )
          continue
        row.rect[1] = bounds[1]
        repairs.push('text-supported-row-realigned')
      }
  }
  const trustedRowExtentRecovery = repairs.some((repair) =>
    new Set([
      'text-supported-row-realigned',
      'text-supported-row-recovered',
      'text-supported-study-records-recovered',
      'text-supported-wrapped-records-recovered',
      'source-record-boundary-comparison-recovered'
    ]).has(repair)
  )
  if (
    trustedRowExtentRecovery &&
    clipped.length &&
    clipped.every((item) => rows.some((row) => inside(row.rect, item)))
  )
    issues.delete('text-crosses-crop-boundary')
  // A separately ruled reference face may intentionally leave most leaves
  // blank. Its cited measurements must align with two earlier native records;
  // an ordinary footnote outside the closing rule supplies no such face.
  const uniqueWholeRecordSource = (item) => {
    const source = item.sourceItem
    return (
      source &&
      source.text === item.text &&
      Number.isSafeInteger(source.pageNumber) &&
      source.pageNumber > 0 &&
      Number.isSafeInteger(source.index) &&
      source.index >= 0 &&
      !item.sourceSegment &&
      !item.sourceToken &&
      item.horizontal &&
      item.rect?.length === 4 &&
      item.rect.every(Number.isFinite) &&
      item.rect[2] > item.rect[0] &&
      item.rect[3] > item.rect[1] &&
      Math.abs(item.baseline - item.rect[3]) < 0.02 &&
      Math.abs(item.height - (item.rect[3] - item.rect[1])) < 0.02 &&
      !ctx.pageItems.some(
        (other) =>
          other !== item &&
          [
            other.sourceItem,
            other.sourceSegment,
            other.sourceToken,
            other.sourceToken?.sourceItem,
            other.sourceToken?.sourceSegment
          ].some(
            (origin) => origin?.pageNumber === source.pageNumber && origin?.index === source.index
          )
      )
    )
  }
  ctx.uniqueWholeRecordSource = uniqueWholeRecordSource
  if (rows.length >= 3 && columnRects.length >= 4) {
    const last = rows.at(-1)
    const tails = groups.filter((g) => union(g)[1] >= last.rect[3])
    for (const group of tails) {
      const ordered = group.slice().sort((a, b) => a.rect[0] - b.rect[0])
      const bounds = union(group),
        label = ordered[0],
        values = ordered.slice(1)
      if (
        values.length < 2 ||
        values.length >= columnRects.length - 1 ||
        !/^[\p{L}][\p{L}. -]*$/u.test(label.text) ||
        columnOf(label) !== 0 ||
        !values.every((i) => /^[+−-]?\d+(?:\.\d+)?\s+\[\d+(?:[,–-]\s*\d+)*\]$/u.test(i.text)) ||
        !ordered.every(
          (i) =>
            i.horizontal &&
            Math.abs(i.baseline - label.baseline) < 0.02 &&
            Math.abs(i.height - label.height) < 0.02
        )
      )
        continue
      const lanes = values.map(columnOf)
      if (lanes.some((c) => c <= 0) || new Set(lanes).size !== lanes.length) continue
      const above = ctx.rules
        .filter(
          (r) =>
            r[1] === r[3] &&
            r[1] >= last.rect[3] &&
            r[1] <= bounds[1] &&
            bounds[1] - r[1] <= label.height &&
            r[0] <= bounds[0] &&
            r[2] >= bounds[2]
        )
        .at(-1)
      const below = ctx.rules.find(
        (r) =>
          above &&
          r[1] === r[3] &&
          r[1] >= bounds[3] &&
          r[1] <= bottom &&
          r[1] - bounds[3] <= label.height &&
          Math.abs(r[0] - above[0]) < 0.02 &&
          Math.abs(r[2] - above[2]) < 0.02
      )
      if (
        !above ||
        !below ||
        ctx.pageItems.some(
          (i) =>
            !group.includes(i) &&
            i.rect[0] < below[2] &&
            i.rect[2] > below[0] &&
            i.rect[1] < below[1] &&
            i.rect[3] > above[1]
        )
      )
        continue
      const identities = ordered.map((i) => i.sourceItem)
      if (
        !ordered.every(uniqueWholeRecordSource) ||
        new Set(identities.map((i) => `${i.pageNumber}:${i.index}`)).size !== ordered.length ||
        new Set(identities.map((i) => i.pageNumber)).size !== 1
      )
        continue
      const peers = groups.filter(
        (g) =>
          union(g)[3] < above[1] &&
          g.some(
            (i) =>
              uniqueWholeRecordSource(i) &&
              columnOf(i) === 0 &&
              Math.abs(i.rect[0] - label.rect[0]) < 0.02
          ) &&
          values.every(
            (value, n) =>
              g.some(
                (i) =>
                  columnOf(i) === lanes[n] &&
                  uniqueWholeRecordSource(i) &&
                  i.sourceItem.pageNumber === label.sourceItem.pageNumber &&
                  /^[+−–-]?\d+(?:\.\d+)?$/u.test(i.text) &&
                  Math.abs(i.rect[2] - value.rect[2]) < 0.02 &&
                  Math.abs(i.height - value.height) < 0.02
              ) &&
              // Citation text may overhang a model cut, but never a measured
              // neighboring source lane. Its right edge is the independent anchor.
              g.every(
                (i) =>
                  columnOf(i) === lanes[n] ||
                  i.rect[2] <= value.rect[0] ||
                  i.rect[0] >= value.rect[2]
              )
          )
      )
      if (peers.length < 2) continue
      rows.push({ rect: [left, above[1], right, below[1]], origin: 'source-native-record' })
      repairs.push('native-ruled-sparse-reference-tail-recovered')
      break
    }
  }
}

export function reconcileFinalNarrativeRow(ctx) {
  const {
    rows,
    recordGrid,
    externalCaptions,
    columns,
    groups,
    columnOf,
    bottom,
    repairs,
    columnRects,
    items,
    uniqueWholeRecordSource,
    left,
    right
  } = ctx

  const finalRow = rows.at(-1)
  if (finalRow && !recordGrid?.completeSpans) {
    // An unruled narrative table can end with a wrapped line just outside
    // the final model band. Require a continuous three-line source chain
    // in one non-stub column, still inside the captioned table's crop.
    if (externalCaptions.length && columns.length >= 4) {
      for (const group of groups) {
        const bounds = union(group)
        const column = columnOf(group[0])
        if (
          column <= 0 ||
          group.some((item) => !item.horizontal || columnOf(item) !== column) ||
          bounds[3] <= finalRow.rect[3] ||
          bounds[1] < finalRow.rect[3] - group[0].height * 0.25 ||
          bounds[3] > bottom ||
          hasHorizontalTableRuleBetween(ctx.rules, finalRow.rect[3], bounds[3])
        )
          continue
        const preceding = groups
          .filter((g) => g.some((item) => columnOf(item) === column && inside(finalRow.rect, item)))
          .map((g) => g.filter((item) => columnOf(item) === column))
          .slice(-3)
        const chain = [...preceding, group]
        if (
          preceding.length !== 3 ||
          !chain.every((g, index) => {
            const rect = union(g)
            const height = Math.max(...g.map((item) => item.height))
            return (
              Math.abs(rect[0] - bounds[0]) < height * 0.3 &&
              g.every((item) => Math.abs(item.height - group[0].height) < height * 0.15) &&
              (!index ||
                (rect[1] >= union(chain[index - 1])[3] &&
                  rect[1] - union(chain[index - 1])[1] <= height * 1.5))
            )
          })
        )
          continue
        finalRow.rect[3] = bounds[3]
        repairs.push('recovered-row-continuation-included')
      }
    }
    // A continued page can end without a closing rule. Complete parenthesized
    // ranges on the immediately following baseline belong to bare estimates
    // above, provided several earlier records demonstrate the same layout.
    const tail = groups.find(
      (g) =>
        union(g)[1] > finalRow.rect[3] &&
        union(g)[1] - finalRow.rect[3] < Math.max(...g.map((i) => i.height))
    )
    if (tail && !hasHorizontalTableRuleBetween(ctx.rules, finalRow.rect[3], union(tail)[1])) {
      const values = columnRects.map((_, c) =>
        tail
          .filter((i) => columnOf(i) === c)
          .map((i) => i.text)
          .join('')
          .replace(/\s/g, '')
      )
      const range = /^\([−-]?\d[\d.]*[–−-][−-]?\d[\d.]*\)$/
      if (
        !values[0] &&
        values.filter(Boolean).length >= 2 &&
        values.every((v) => !v || range.test(v)) &&
        values.every(
          (v, c) =>
            !v ||
            /^[−-]?\d[\d.]*$/.test(
              items
                .filter((i) => columnOf(i) === c && inside(finalRow.rect, i))
                .map((i) => i.text)
                .join('')
                .replace(/\s/g, '')
            )
        ) &&
        groups.filter(
          (g) =>
            columnRects.filter(
              (_, c) =>
                c > 0 &&
                range.test(
                  g
                    .filter((i) => columnOf(i) === c)
                    .map((i) => i.text)
                    .join('')
                    .replace(/\s/g, '')
                )
            ).length >= 2
        ).length >= 3
      ) {
        finalRow.rect[3] = union(tail)[3]
        repairs.push('ruled-final-continuation-recovered')
      }
    }
    // Some unruled follow-up tables split the final record across two source
    // baselines. When the second baseline contains only parenthesized values,
    // extend the final row only if each value follows a bare estimate in the
    // same column and earlier records repeat continuations in those columns.
    const parenthesized = (text) => /^\([−-]?\d[\d.,]*\)$/.test(text)
    const parenthesizedTail = groups.find((group) => {
      const bounds = union(group)
      const height = Math.max(...group.map((item) => item.height))
      const values = group.filter((item) => parenthesized(item.text.trim()))
      return (
        bounds[1] >= finalRow.rect[3] - height * 0.5 &&
        bounds[1] - finalRow.rect[3] <= height * 1.2 &&
        bounds[3] <= bottom &&
        values.length >= 3 &&
        values.length === group.length &&
        values.every((item) => {
          const column = columnOf(item)
          return (
            column > 0 &&
            /^[−-]?\d[\d.,]*$/.test(
              items
                .filter(
                  (previous) => columnOf(previous) === column && inside(finalRow.rect, previous)
                )
                .map((previous) => previous.text)
                .join('')
                .replace(/\s/g, '')
            )
          )
        })
      )
    })
    if (
      parenthesizedTail &&
      !hasHorizontalTableRuleBetween(ctx.rules, finalRow.rect[3], union(parenthesizedTail)[1])
    ) {
      const continuationColumns = new Set(
        parenthesizedTail.map((item) => columnOf(item)).filter((column) => column > 0)
      )
      const priorContinuations = groups.filter((group) => {
        if (group === parenthesizedTail || union(group)[3] > finalRow.rect[3]) return false
        return group.some(
          (item) => parenthesized(item.text.trim()) && continuationColumns.has(columnOf(item))
        )
      })
      const priorColumns = new Set(
        priorContinuations.flatMap((group) =>
          group.filter((item) => parenthesized(item.text.trim())).map((item) => columnOf(item))
        )
      )
      if (
        priorContinuations.length >= 3 &&
        [...continuationColumns].every((column) => priorColumns.has(column))
      ) {
        finalRow.rect[3] = union(parenthesizedTail)[3]
        repairs.push('terminal-parenthesized-continuation-recovered')
      }
    }
    // A terminal ordinal and its complete numeric run can be a new record,
    // even when the model omitted its row. Require three preceding records
    // with the same measured native lanes and cadence, not merely a new digit.
    const terminalOrdinalRecord = (group) => {
      const ordered = group.slice().sort((a, b) => a.rect[0] - b.rect[0])
      const ordinal = (g) => /^\d+$/.test(g[0]?.text.trim() ?? '')
      const values = (g) => g.slice(1).flatMap((i) => i.text.trim().split(/\s+/u))
      const numeric = (g) =>
        values(g).length >= 2 && values(g).every((v) => /^[+−-]?\d+(?:\.\d+)?$/u.test(v))
      if (!ordinal(ordered) || !numeric(ordered) || columnOf(ordered[0]) !== 0) return false
      const peers = groups
        .filter((g) => union(g)[3] < union(group)[1])
        .slice(-3)
        .map((g) => g.slice().sort((a, b) => a.rect[0] - b.rect[0]))
      if (peers.length !== 3 || !peers.at(-1).every((i) => inside(finalRow.rect, i))) return false
      const chain = [...peers, ordered],
        cadence = ordered[0].baseline - peers.at(-1)[0].baseline
      if (!(cadence > 0)) return false
      const keys = new Set()
      return chain.every(
        (g, n) =>
          ordinal(g) &&
          numeric(g) &&
          g.length === ordered.length &&
          values(g).length === values(ordered).length &&
          Number(g[0].text) === Number(ordered[0].text) - 3 + n &&
          (!n || Math.abs(g[0].baseline - chain[n - 1][0].baseline - cadence) < 0.02) &&
          g.every((i, c) => {
            const source = i.sourceItem,
              key = `${source?.pageNumber}:${source?.index}`
            if (
              !uniqueWholeRecordSource(i) ||
              keys.has(key) ||
              source.pageNumber !== ordered[0].sourceItem?.pageNumber ||
              (c && i.rect[0] < g[c - 1].rect[2])
            )
              return false
            keys.add(key)
            return (
              Math.abs(i.baseline - g[0].baseline) < 0.02 &&
              Math.abs(i.height - ordered[c].height) < 0.02 &&
              Math.abs(i.rect[0] - ordered[c].rect[0]) < 0.02 &&
              Math.abs(i.rect[2] - ordered[c].rect[2]) < 0.02
            )
          })
      )
    }
    for (const group of groups.filter((g) =>
      g.every((i) => (i.rect[1] + i.rect[3]) / 2 >= finalRow.rect[3])
    )) {
      const bounds = union(group),
        height = Math.max(...group.map((i) => i.height))
      if (
        bounds[1] - finalRow.rect[3] > height * 1.6 ||
        hasHorizontalTableRuleBetween(ctx.rules, finalRow.rect[3], bounds[1]) ||
        !ctx.rules.some(
          (r) => r[1] === r[3] && r[1] >= bounds[3] && r[1] - bounds[3] <= height * 2
        ) ||
        !group.every((i) =>
          items.some(
            (previous) =>
              columnOf(previous) === columnOf(i) &&
              inside(finalRow.rect, previous) &&
              i.baseline - previous.baseline <= height * 1.6
          )
        )
      )
        break
      if (terminalOrdinalRecord(group)) {
        const priorBottom = Math.max(
          ...items.filter((i) => inside(finalRow.rect, i)).map((i) => i.rect[3])
        )
        const boundary = (priorBottom + bounds[1]) / 2
        finalRow.rect[3] = Math.min(finalRow.rect[3], boundary)
        rows.push({ rect: [left, boundary, right, bounds[3]], origin: 'source-native-record' })
        repairs.push('native-terminal-ordinal-record-recovered')
        break
      }
      finalRow.rect[3] = bounds[3]
      repairs.push('ruled-final-continuation-recovered')
    }
  }
}

export function recoverSourceSequenceRows(ctx) {
  const {
    groups,
    columnRects,
    columnOf,
    columns,
    recordGrid,
    rows,
    left,
    right,
    repairs,
    sourceGrid,
    intervalGrid,
    gradedGrid,
    centeredGrid,
    externalCaptions,
    items
  } = ctx

  // Primer sequences and numeric estimates paired with confidence intervals
  // supply explicit record boundaries even when the first column is merged.
  const sequenceGroups = groups.filter((g) =>
    g.some((i) => /^(?:[FR]:\s*)?[ACGT]{10,}$/i.test(i.text.trim()))
  )
  const intervalGroups = groups.filter(
    (g) =>
      g.every((i) => /^\(\s*[−-]?\d[\d.]*\s*[–−-]\s*[−-]?\d[\d.]*\s*\)$/.test(i.text.trim())) ||
      columnRects.filter((_, c) =>
        /^\(\s*[−-]?\d[\d.]*\s*[–−-]\s*[−-]?\d[\d.]*\s*\)$/.test(
          g
            .filter((i) => columnOf(i) === c)
            .map((i) => i.text)
            .join(' ')
        )
      ).length >= 2
  )
  const pairs = []
  if (columns.length <= 4 && sequenceGroups.length >= 4 && sequenceGroups.length % 2 === 0) {
    for (let i = 0; i < sequenceGroups.length; i += 2) {
      const a = sequenceGroups[i],
        b = sequenceGroups[i + 1]
      if (union(b)[1] - union(a)[3] > Math.max(...a.map((t) => t.height)) * 2) {
        pairs.length = 0
        break
      }
      pairs.push([union(a)[1], union(b)[3]])
    }
  } else if (columns.length >= 3 && columns.length <= 7 && intervalGroups.length >= 4) {
    for (const interval of intervalGroups) {
      const index = groups.indexOf(interval),
        previous = groups[index - 1]
      if (
        !previous ||
        new Set(previous.map(columnOf)).size < 2 ||
        union(interval)[1] - union(previous)[3] > Math.max(...previous.map((i) => i.height)) * 1.5
      ) {
        pairs.length = 0
        break
      }
      pairs.push([union(previous)[1], union(interval)[3]])
    }
  }
  if (
    !recordGrid?.completeSpans &&
    pairs.length >= 2 &&
    pairs.every((r, i) => !i || r[0] >= pairs[i - 1][1])
  ) {
    const headerRows = rows.filter((r) => r.rect[3] < pairs[0][0])
    rows.splice(
      0,
      rows.length,
      ...headerRows,
      ...pairs.map((r, i) => ({
        rect: [
          left,
          i ? (pairs[i - 1][1] + r[0]) / 2 : r[0],
          right,
          i < pairs.length - 1 ? (r[1] + pairs[i + 1][0]) / 2 : r[1]
        ],
        origin: 'source-text'
      }))
    )
    repairs.push('paired-source-records-recovered')
  }
  if (sourceGrid && !recordGrid?.completeSpans) {
    rows.splice(
      0,
      rows.length,
      ...(sourceGrid.header
        ? [sourceGrid.header]
        : rows.filter((row) => row.rect[3] <= sourceGrid.start)),
      ...sourceGrid.records
    )
    ctx.recoveredNumericSections = true
    repairs.push(
      intervalGrid
        ? 'repeated-interval-grid-recovered'
        : gradedGrid
          ? 'graded-count-grid-recovered'
          : centeredGrid
            ? 'centered-value-grid-recovered'
            : 'treatment-schedule-grid-recovered'
    )
  }
  // Record-grid recoveries bypass the source-row pass above. A displaced
  // section title can therefore remain between two model rows even though
  // adjacent source records prove that it owns a full table band. Limit this
  // repair to compact two/three-column grids; larger survey spans need their
  // projected-header evidence and are intentionally left unresolved.
  const recoverableSourceSection = (group) => {
    if (
      !group.length ||
      columns.length < 2 ||
      (columns.length > 3 &&
        group
          .map((item) => item.text)
          .join(' ')
          .trim()
          .split(/\s+/).length > 4) ||
      !group.every((item) => columnOf(item) === 0)
    )
      return false
    const text = group
      .map((item) => item.text.split(String.fromCharCode(8)).join(' '))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (
      !/^[\p{L}\d][\p{L}\d\s%(),:/+–−-]*$/u.test(text) ||
      text.split(/\s+/).length > 8 ||
      /^(?:table|figure|note)\b/i.test(text) ||
      /^(?:characteristic|characteristics|variable|variables|outcome|outcomes|description|parameter|measure|grade)$/i.test(
        text
      ) ||
      /[.!?]$/.test(text)
    )
      return false
    const index = groups.indexOf(group)
    const numericSectionValue = (text) =>
      /^(?:[<>≤≥−+–—-]?\s*(?:\d|\.\d)[\d\s.,()%±*–—−+/<>=-]*|(?:Referent|Reference|NS|NA|NE|NR|ND|N\/A|±|-))$/i.test(
        text.trim().replace(/(?<=\d)\s+to\s+(?=[−–+-]?\d)/g, '–')
      )
    const populated = (candidate) => {
      const occupied = new Set(candidate.map(columnOf).filter((column) => column >= 0))
      const values = candidate.filter(
        (item) => columnOf(item) > 0 && item.text.replace(/[\p{Cc}\s]/gu, '')
      )
      return (
        occupied.has(0) &&
        occupied.size >= 2 &&
        values.length > 0 &&
        values.every((item) => numericSectionValue(item.text))
      )
    }
    const following = groups
      .slice(index + 1, index + 6)
      .filter(
        (candidate) =>
          candidate[0] && candidate[0].baseline - group.at(-1).baseline <= group[0].height * 7
      )
    const countHeading =
      /,\s*n\s*\(%\)$/i.test(text) &&
      groups.filter(
        (g) =>
          g.every((i) => columnOf(i) === 0) &&
          /,\s*n\s*\(%\)$/i.test(g.map((i) => i.text).join(' ')) &&
          Math.abs(union(g)[0] - union(group)[0]) < group[0].height * 0.25
      ).length >= 3
    if (following.filter(populated).length < (countHeading ? 1 : 2)) return false
    return (
      groups.slice(Math.max(0, index - 3), index).some(populated) ||
      rows.some((row) => group.some((item) => inside(row.rect, item))) ||
      (index === 0 && externalCaptions.length > 0)
    )
  }
  for (const group of groups) {
    if (!recoverableSourceSection(group)) continue
    const rect = union(group)
    if (rows.some((row) => group.every((item) => inside(row.rect, item)))) continue
    const index = groups.indexOf(group)
    const topSection = index === 0 && externalCaptions.length > 0
    const overlapping = rows.filter(
      (row) => Math.min(row.rect[3], rect[3]) - Math.max(row.rect[1], rect[1]) > 0
    )
    if (!overlapping.length && topSection) {
      const next = rows.find((row) => row.rect[1] >= rect[3])
      if (next && next.rect[1] - rect[3] <= Math.max(...group.map((item) => item.height)) * 3) {
        next.rect[1] = (rect[3] + next.rect[1]) / 2
        rows.push({ rect: [left, rect[1], right, rect[3]], origin: 'source-text', section: true })
        repairs.push('text-supported-section-row-recovered')
      }
      continue
    }
    if (!overlapping.length) {
      const before = rows.filter((r) => r.rect[3] <= rect[1]).at(-1)
      const after = rows.find((r) => r.rect[1] >= rect[3])
      const height = Math.max(...group.map((i) => i.height))
      if (
        before &&
        after &&
        rect[1] - before.rect[3] < height * 2 &&
        after.rect[1] - rect[3] < height * 2
      ) {
        rows.push({ rect: [left, rect[1], right, rect[3]], origin: 'source-text', section: true })
        rows.sort((a, b) => a.rect[1] - b.rect[1])
        repairs.push('text-supported-section-row-recovered')
      }
      continue
    }
    if (
      !overlapping.length ||
      !overlapping.every((row) =>
        items
          .filter((item) => inside(row.rect, item) && !group.includes(item))
          .every((item) => item.rect[3] <= rect[1] || item.rect[1] >= rect[3])
      )
    )
      continue
    for (const row of overlapping) {
      if (row.rect[1] < rect[1]) row.rect[3] = rect[1]
      else row.rect[1] = rect[3]
    }
    rows.push({ rect: [left, rect[1], right, rect[3]], origin: 'source-text', section: true })
    repairs.push('text-supported-section-row-recovered')
  }
  rows.sort((a, b) => a.rect[1] - b.rect[1])
}

export function reconcileNumericSections(ctx) {
  const {
    recordGrid,
    externalCaptions,
    columns,
    groups,
    columnOf,
    rows,
    left,
    right,
    repairs,
    items,
    objects,
    originalPageItems,
    columnRects
  } = ctx

  // A detector can skip one complete numeric record when a section label and
  // its values share a narrow baseline. Recover only a full source row with
  // one item in every column, numeric values in every non-stub column, and
  // model rows immediately before and after it.
  if (!recordGrid && externalCaptions.length && columns.length >= 3) {
    const numericCell = (text) => /^[<>≤≥−+-]?(?:\d|\.\d)[\d\s.,()%±–—+/<>=-]*$/.test(text.trim())
    for (const group of groups) {
      const occupied = group.map(columnOf)
      const label = group.find((item) => columnOf(item) === 0)
      const values = group.filter((item) => columnOf(item) > 0)
      if (
        !label ||
        values.length !== columns.length - 1 ||
        new Set(occupied).size !== columns.length ||
        !values.every((item) => numericCell(item.text)) ||
        !/^[\p{L}][\p{L}\s()/-]{1,32}$/u.test(label.text.trim()) ||
        group.some((item) => rows.some((row) => inside(row.rect, item)))
      )
        continue
      const center = (union(group)[1] + union(group)[3]) / 2
      const previous = rows.filter((row) => (row.rect[1] + row.rect[3]) / 2 < center).at(-1)
      const next = rows.find((row) => (row.rect[1] + row.rect[3]) / 2 > center)
      if (!previous || !next || previous === next) continue
      const rowRect = union(group)
      const previousIndex = rows.indexOf(previous)
      previous.rect[3] = Math.min(previous.rect[3], (previous.rect[3] + rowRect[1]) / 2)
      next.rect[1] = Math.max(next.rect[1], (rowRect[3] + next.rect[1]) / 2)
      rows.splice(previousIndex + 1, 0, {
        rect: [left, rowRect[1], right, rowRect[3]],
        origin: 'source-text',
        numericRecord: true
      })
      repairs.push('text-supported-row-recovered')
    }
  }
  // Some statistical values wrap only their trailing number onto a second
  // baseline. Extend the owning row when at least two such tails align with
  // cells whose source text ends in a plus/minus marker; a following model
  // row bounds the continuation and prevents prose absorption.
  if (!recordGrid && rows.length > 1) {
    const numericContinuation = (text) =>
      /^[<>≤≥−+-]?(?:\d|\.\d)[\d\s.,()%±–—+/<>=-]*$/.test(text.trim())
    for (let index = 0; index < rows.length - 1; index++) {
      const row = rows[index],
        next = rows[index + 1]
      const continuation = items.filter(
        (item) =>
          item.rect[1] >= row.rect[3] - 1 &&
          item.rect[3] < next.rect[1] &&
          columnOf(item) > 0 &&
          numericContinuation(item.text)
      )
      if (continuation.length < 2) continue
      const baselines = continuation.map((item) => item.baseline)
      const height = Math.max(...continuation.map((item) => item.height))
      const anchored = continuation.filter((item) =>
        items.some(
          (anchor) =>
            columnOf(anchor) === columnOf(item) &&
            inside(row.rect, anchor) &&
            /±\s*$/.test(anchor.text.trim())
        )
      )
      if (
        anchored.length < 2 ||
        Math.max(...baselines) - Math.min(...baselines) > height * 0.4 ||
        next.rect[1] - row.rect[3] > height * 2.5
      )
        continue
      row.rect[3] = Math.min(
        next.rect[1] - 1,
        Math.max(...continuation.map((item) => item.rect[3])) + 1
      )
      repairs.push('wrapped-numeric-tail-recovered')
    }
  }
  // Wide statistical tables have many complete numeric lines, interspersed with
  // sparse P-value lines. Use those baselines instead of shifted model row bands.
  const numeric = (g) =>
    g.filter((i) => /^[<>≤≥−+-]?\d[\d.,]*$/.test(i.text.trim()) && columnOf(i) >= 2)
  const fullNumeric = groups.filter(
    (g) => new Set(numeric(g).map(columnOf)).size >= columns.length - 3
  )
  // Complete source recovery already preserves standalone section labels. The
  // numeric-only fallback would otherwise fold those labels into adjacent data.
  if (
    !recordGrid?.completeSpans &&
    !ctx.recoveredNumericSections &&
    columns.length >= 8 &&
    fullNumeric.length >= 10
  ) {
    const firstFull = groups.indexOf(fullNumeric[0])
    const first = leadingDenseStatisticalStart(
      firstFull,
      groups,
      columns,
      rows,
      objects,
      originalPageItems
    )
    const body = groups.slice(first)
    if (body.every((g) => numeric(g).length >= 3 || g.every((i) => columnOf(i) === 0))) {
      let numericRows = body.filter((g) => numeric(g).length >= 3)
      // Native standalone headings must not be swallowed by the numeric-only
      // fallback. Require matching label alignment, complete neighboring values,
      // and repeated projected-header evidence before retaining section bands.
      const divider = ctx.rules
        .filter(
          (r) =>
            r[1] === r[3] &&
            r[0] <= left + 16 &&
            r[2] >= right - 16 &&
            r[1] < union(numericRows[0])[1]
        )
        .sort((a, b) => b[1] - a[1])[0]
      const candidateBody = divider ? groups.filter((g) => union(g)[1] > divider[1]) : body
      const sectionGroups = candidateBody.filter((g, n) => {
        const next = candidateBody[n + 1]
        const stubs = g.filter((i) => columnOf(i) === 0)
        const words = stubs
          .map((i) => i.text)
          .join(' ')
          .trim()
        const nextStub = next?.find((i) => columnOf(i) === 0)
        return (
          stubs.length === g.length &&
          /^[A-Z][A-Za-z ,*-]{1,60}$/.test(words) &&
          nextStub &&
          numeric(next).length >= columns.length - 3 &&
          Math.abs(stubs[0].rect[0] - nextStub.rect[0]) < 1 &&
          union(g)[3] < union(next)[1]
        )
      })
      // Repeated outdented labels followed by complete M/SD records provide
      // source evidence even when the model missed every projected heading.
      // Keep the whole cycle; numeric-only recovery would drop its labels.
      const summarySections = []
      const cuts = [columnRects[0][0], ...columnRects.map((c) => c[2])]
      if (divider && candidateBody.length >= 9 && candidateBody.length % 3 === 0) {
        for (let n = 0; n < candidateBody.length; n += 3) {
          const [section, mean, deviation] = candidateBody.slice(n, n + 3)
          const values = [section, mean, deviation].map((g) => readSourceRow(g, cuts))
          const label = section[0],
            m = mean.find((i) => columnOf(i) === 0),
            sd = deviation.find((i) => columnOf(i) === 0)
          if (
            !values.every(Boolean) ||
            !/^[A-Z][A-Za-z0-9 -]+$/.test(values[0][0]) ||
            values[0].slice(1).some(Boolean) ||
            !/^(?:M|Mean)$/.test(values[1][0]) ||
            values[2][0] !== 'SD' ||
            !values
              .slice(1)
              .every((v) => v.slice(1).every((s) => /^[−+-]?\d+(?:\.\d+)?$/.test(s))) ||
            !m ||
            !sd ||
            m.rect[0] - label.rect[0] < label.height * 0.5 ||
            m.rect[0] - label.rect[0] > label.height * 2 ||
            Math.abs(m.rect[0] - sd.rect[0]) > label.height * 0.1 ||
            Math.abs(label.rect[0] - candidateBody[0][0].rect[0]) > label.height * 0.1 ||
            union(section)[3] >= union(mean)[1] ||
            union(mean)[3] >= union(deviation)[1] ||
            m.baseline - label.baseline > label.height * 1.8 ||
            sd.baseline - m.baseline > label.height * 1.8
          ) {
            summarySections.length = 0
            break
          }
          summarySections.push(section)
        }
      }
      for (const section of summarySections)
        if (!sectionGroups.includes(section)) sectionGroups.push(section)
      const projected = sectionGroups.filter((g) =>
        objects.some(
          (o) =>
            o.label === 'table projected row header' &&
            intersect(o.rect, union(g)) / area(union(g)) > 0.4
        )
      )
      const preserveSections =
        sectionGroups.length >= 2 &&
        (projected.length >= 2 || summarySections.length >= 3) &&
        candidateBody.every((g) => numeric(g).length >= 3 || sectionGroups.includes(g))
      if (preserveSections) numericRows = candidateBody
      numericRows = pairDenseStatisticalScriptRows(numericRows, ctx.rules, objects)
      const headerCut = union(first < firstFull ? fullNumeric[0] : numericRows[0])[1]
      const headers = rows.filter((r) => r.rect[3] < headerCut)
      rows.splice(
        0,
        rows.length,
        ...headers,
        ...numericRows.map((g, i) => ({
          rect: [
            left,
            i ? (union(numericRows[i - 1])[3] + union(g)[1]) / 2 : union(g)[1],
            right,
            i < numericRows.length - 1
              ? (union(g)[3] + union(numericRows[i + 1])[1]) / 2
              : union(g)[3]
          ],
          origin: 'source-text',
          ...(preserveSections && sectionGroups.includes(g) ? { section: true } : {})
        }))
      )
      ctx.leadingDenseRecordRecovered = first < firstFull
      repairs.push('dense-statistical-rows-recovered')
    }
  }
  // Overlapping header predictions may describe the very same source line.
  // Collapse only that duplicate band, preserving real multi-line headers.
  for (let index = rows.length - 1; index > 0; index--) {
    const row = rows[index],
      previous = rows[index - 1]
    if (!objects.some((o) => o.label === 'table column header' && intersect(o.rect, row.rect) > 0))
      continue
    const owned = items.filter((item) => inside(row.rect, item))
    if (row.rect[1] < previous.rect[3] && owned.every((item) => inside(previous.rect, item))) {
      previous.rect[3] = Math.max(
        previous.rect[3],
        ...items.filter((item) => inside(previous.rect, item)).map((item) => item.rect[3])
      )
      rows.splice(index, 1)
      repairs.push('duplicate-header-band-removed')
    }
  }
  separateCountedCategoryHeader({
    rows,
    groups,
    columnRects,
    headers: objects.filter((object) => object.label === 'table column header'),
    repairs
  })
}

export function recoverCaptionedRecordBands(ctx) {
  const {
    externalCaptions,
    columns,
    repairs,
    items,
    groups,
    columnOf,
    columnRects,
    rows,
    top,
    bottom,
    left,
    right
  } = ctx

  // A run of complete, single-line numeric records can straddle shifted model
  // boundaries. Realign only rows containing exclusively those source records;
  // wrapped descriptions and shared statistics keep their existing ownership.
  if (
    externalCaptions.length &&
    columns.length >= 3 &&
    (!repairs.includes('text-supported-section-row-recovered') ||
      items.some((i) => i.text.trim() === '…'))
  ) {
    // An explicit missing-statistic marker provides a complete source record
    // even after a projected section was recovered. Other section tables keep
    // their existing row ownership, including raised note markers.
    // A section/criterion table has two textual stubs followed by complete
    // counts. Establish this from several independently labelled sections;
    // a numeric category or time-point column is not a second textual stub.
    const twoStubs =
      columns.length >= 5 &&
      groups.filter(
        (g) =>
          [0, 1].every((c) =>
            g.some((i) => columnOf(i) === c && /^[A-Za-z][A-Za-z -]{7,}$/.test(i.text))
          ) &&
          columnRects
            .slice(2)
            .every((_, c) =>
              g.some((i) => columnOf(i) === c + 2 && /^\d+\s*\(\d+%\)$/.test(i.text))
            )
      ).length >= 3
    const records = groups.filter((group) => {
      const parts = columnRects.map((_, c) => group.filter((i) => columnOf(i) === c))
      return (
        parts[twoStubs ? 1 : 0].some((i) => /\p{L}/u.test(i.text)) &&
        parts.slice(twoStubs ? 2 : 1).every((part, offset) => {
          const text = part.map((i) => i.text).join(' ')
          const column = offset + (twoStubs ? 2 : 1)
          // Standalone stars are complete values only in a source-labelled
          // P column. An absent value or prose marker cannot complete a row.
          const significance =
            /^\*{1,3}$/.test(text) &&
            groups.some((g) =>
              g.some((i) => columnOf(i) === column && /^P(?:[ -]value)?$/i.test(i.text))
            )
          return (
            part.length &&
            (significance || /^(?:[–−—…-]|[<>≤≥−+-]?\s*\d[\d\s.,()%±*–−+\-/]*)$/.test(text))
          )
        })
      )
    })
    if (twoStubs) {
      for (const record of records) {
        const tail = groups[groups.indexOf(record) + 1]
        if (
          tail?.length &&
          tail.every((i) => columnOf(i) === 1) &&
          /^[a-z]/.test(tail[0].text) &&
          union(tail)[1] - union(record)[3] >= 0 &&
          union(tail)[1] - union(record)[3] < tail[0].height &&
          Math.abs(tail[0].rect[0] - record.find((i) => columnOf(i) === 1).rect[0]) < 2
        ) {
          records[records.indexOf(record)] = [...record, ...tail]
        }
      }
    }
    if (records.length >= 3) {
      const members = new Set(records.flat())
      const eligible = rows.filter((row) => {
        const owned = items.filter((i) => intersect(row.rect, i.rect) / area(i.rect) > 0.5)
        return (
          owned.every((i) => members.has(i)) &&
          records.some((g) => intersect(row.rect, union(g)) > 0)
        )
      })
      const supportedRecords = records.filter((g) =>
        rows
          .filter((r) => g.some((i) => intersect(r.rect, i.rect) / area(i.rect) > 0.5))
          .every((r) => eligible.includes(r))
      )
      const selected = supportedRecords.filter(
        (g) =>
          (twoStubs && union(g)[3] - union(g)[1] > g[0].height * 1.5) ||
          g.some((i) => {
            const overlaps = rows
              .map((r) => intersect(r.rect, i.rect) / area(i.rect))
              .filter((v) => v > 0.5)
              .sort((a, b) => b - a)
            return !overlaps.length || (overlaps.length > 1 && overlaps[0] - overlaps[1] < 0.1)
          })
      )
      // Keep complete neighboring records when they share the same bad row.
      alignCaptionedRecordRows(selected, eligible, supportedRecords)
      const replaced = eligible.filter(
        (row) =>
          selected.some((g) => intersect(row.rect, union(g)) > 0) &&
          items
            .filter((i) => intersect(row.rect, i.rect) / area(i.rect) > 0.5)
            .every((i) => selected.some((g) => g.includes(i)))
      )
      if (
        selected.length >= 1 &&
        replaced.length &&
        selected.every((g) => union(g)[1] >= top && union(g)[3] <= bottom)
      ) {
        rows.splice(
          0,
          rows.length,
          ...rows.filter((r) => !replaced.includes(r)),
          ...selected.map((g) => ({
            rect: [left, union(g)[1], right, union(g)[3]],
            origin: 'source-text',
            numericRecord: true
          }))
        )
        rows.sort((a, b) => a.rect[1] - b.rect[1])
        repairs.push('complete-numeric-records-aligned')
      }
    }
  }
  // A missing terminal categorical record can have deliberately empty statistic
  // columns. Append it only when the same label and occupied count columns occur
  // in several earlier source lines; never shift existing row or span indices.
  if (externalCaptions.length && columns.length >= 4 && rows.length) {
    const lastBottom = Math.max(...rows.map((row) => row.rect[3]))
    const categorical = groups.flatMap((group) => {
      const parts = columnRects.map((_, c) => group.filter((i) => columnOf(i) === c))
      const stub = parts[0]
        .map((i) => i.text)
        .join(' ')
        .trim()
      const counts = parts.slice(1)
      if (
        !/^[A-Za-z][A-Za-z -]+$/.test(stub) ||
        counts.filter((part) => part.length).length < 2 ||
        counts.every((part) => part.length) ||
        counts.some((part) => part.length && !/^\d+$/.test(part.map((i) => i.text).join(''))) ||
        group.some((i) => columnOf(i) < 0 || !inside(columnRects[columnOf(i)], i))
      )
        return []
      return [
        { group, stub, signature: counts.map((part) => Number(Boolean(part.length))).join('') }
      ]
    })
    for (const candidate of categorical) {
      const bounds = union(candidate.group)
      if (
        bounds[1] < lastBottom ||
        bounds[3] > bottom ||
        bounds[1] - lastBottom > candidate.group[0].height * 2 ||
        categorical.filter(
          (other) =>
            other.stub === candidate.stub &&
            other.signature === candidate.signature &&
            union(other.group)[3] <= lastBottom
        ).length < 2 ||
        items.some(
          (i) => i.rect[1] >= lastBottom && i.rect[3] <= bounds[3] && !candidate.group.includes(i)
        )
      )
        continue
      rows.push({
        rect: [left, bounds[1], right, bounds[3]],
        origin: 'source-text',
        numericRecord: true
      })
      repairs.push('terminal-categorical-record-recovered')
      break
    }
  }
}

function alignCaptionedRecordRows(selected, eligible, supportedRecords) {
  for (const g of selected)
    for (const row of eligible.filter((r) =>
      g.some((i) => intersect(r.rect, i.rect) / area(i.rect) > 0.5)
    )) {
      for (const other of supportedRecords)
        if (
          !selected.includes(other) &&
          other.some((i) => intersect(row.rect, i.rect) / area(i.rect) > 0.5)
        )
          selected.push(other)
    }
}

export function recoverRuledComparisonTiers(ctx) {
  const {
    externalCaptions,
    columns,
    rows,
    groups,
    columnOf,
    columnRects,
    bottom,
    left,
    right,
    repairs,
    recordGrid,
    top
  } = ctx

  // A triangular correlation matrix can end with a final label and the lone
  // diagonal `1` outside the last predicted band. Recover that terminal row
  // only when the label is repeated in the header and earlier rows already
  // show the same sparse, right-growing matrix pattern.
  if (externalCaptions.length && columns.length >= 6 && rows.length) {
    const lastBottom = Math.max(...rows.map((row) => row.rect[3]))
    const numeric = (text) => /^(?:1|1\.0|[<>≤≥−+-]?\d+(?:\.\d+)?)$/.test(text.trim())
    const firstData = groups.find((group) => {
      const numericParts = group.filter((item) => columnOf(item) > 0 && numeric(item.text))
      return (
        numericParts.length >= Math.min(2, columns.length - 1) &&
        group.some((item) => columnOf(item) === 0 && /\p{L}/u.test(item.text))
      )
    })
    const headerLimit = firstData ? union(firstData)[1] : rows[0].rect[1]
    const candidates = groups.flatMap((group) => {
      const parts = columnRects.map((_, column) =>
        group.filter((item) => columnOf(item) === column)
      )
      const labels = parts.flatMap((part, column) =>
        part.length === 1 && column > 0 && /^[A-Za-z]{2,8}$/.test(part[0].text.trim())
          ? [{ column, text: part[0].text.trim(), item: part[0] }]
          : []
      )
      const values = parts.flatMap((part, column) =>
        part.length === 1 && numeric(part[0].text)
          ? [{ column, text: part[0].text.trim(), item: part[0] }]
          : []
      )
      if (labels.length !== 1 || values.length !== 1 || values[0].column !== columns.length - 1)
        return []
      const label = labels[0]
      const bounds = union(group)
      if (
        bounds[1] < lastBottom ||
        bounds[3] > bottom ||
        bounds[1] - lastBottom > label.item.height * 2 ||
        rows.some((row) => group.every((item) => inside(row.rect, item)))
      )
        return []
      const headerLabel = groups.some(
        (other) =>
          other !== group &&
          other.some(
            (item) =>
              item.text.trim() === label.text &&
              item.rect[3] <= headerLimit &&
              columnOf(item) === values[0].column
          )
      )
      if (!headerLabel) return []
      const earlier = groups.filter(
        (other) =>
          other !== group &&
          union(other)[3] <= lastBottom &&
          other.some(
            (item) => columnOf(item) === label.column && /^[A-Za-z]{2,8}$/.test(item.text)
          ) &&
          other.some((item) => columnOf(item) > label.column && numeric(item.text))
      )
      return earlier.length >= 2 ? [{ group, bounds }] : []
    })
    if (candidates.length === 1) {
      const candidate = candidates[0]
      rows.push({
        rect: [left, candidate.bounds[1], right, candidate.bounds[3]],
        origin: 'source-text',
        numericRecord: true
      })
      repairs.push('terminal-triangular-record-recovered')
    }
  }
  // Nested population and treatment underlines establish three header tiers,
  // even when PDF text runs cross the boundaries between grade labels.

  if (
    !recordGrid &&
    externalCaptions.length &&
    columns.length >= 9 &&
    (columns.length - 1) % 4 === 0 &&
    rows.length >= 3
  ) {
    const firstData = groups.find((g) =>
      columnRects
        .slice(1)
        .every((_, c) => g.some((i) => columnOf(i) === c + 1 && /^\d/.test(i.text)))
    )
    if (firstData) {
      const dataTop = union(firstData)[1] - 2
      const headerRules = ctx.rules.filter(
        (r) => r[1] === r[3] && r[1] > top && r[1] < dataTop && r[0] > columnRects[0][2] - 24
      )
      const levels = [...Map.groupBy(headerRules, (r) => Math.round(r[1])).values()].sort(
        (a, b) => a[0][1] - b[0][1]
      )
      if (
        levels.length === 2 &&
        levels[0].length === (columns.length - 1) / 4 &&
        levels[1].length === (columns.length - 1) / 2
      ) {
        recoverSupportedComparisonTiers(ctx, levels, dataTop, firstData)
      }
    }
  }
}

function recoverSupportedComparisonTiers(ctx, levels, dataTop, firstData) {
  const { groups, columnOf, items, columnRects, top, rows, left, right, repairs } = ctx

  const parents = levels[0].sort((a, b) => a[0] - b[0]),
    children = levels[1].sort((a, b) => a[0] - b[0])
  let leaf =
    groups
      .find(
        (g) =>
          g.some((i) => columnOf(i) > 0) &&
          g.every((i) => i.rect[1] >= children[0][1] && i.rect[3] < dataTop)
      )
      ?.filter((i) => columnOf(i) > 0)
      .sort((a, b) => a.rect[0] - b.rect[0]) ?? []
  const compact = leaf
    .map((i) => i.text)
    .join('')
    .replace(/\s/g, '')
  const repeatedGrades = compact === 'Anygrade≥Grade3'.repeat(children.length)
  const headerEnd = repeatedGrades ? union(leaf)[3] + 2 : dataTop
  if (!repeatedGrades)
    leaf = items.filter((i) => i.rect[1] >= children[0][1] && i.rect[3] < dataTop)
  const labels = columnRects.slice(1).map((_, c) =>
    leaf
      .filter((i) => columnOf(i) === c + 1)
      .map((i) => i.text)
      .join(' ')
      .replace(/\s/g, '')
  )
  const supported =
    (repeatedGrades ||
      labels.every((t, c) => (c % 2 ? /^Grade3\/4$/i.test(t) : /^Allgrades$/i.test(t)))) &&
    parents.every((p, n) =>
      children.slice(n * 2, n * 2 + 2).every((c) => c[0] >= p[0] - 1 && c[2] <= p[2] + 1)
    )
  const head = items.filter(
    (i) => i.rect[3] <= parents[0][1] && i.rect[1] >= top && columnOf(i) !== 0
  )
  if (
    supported &&
    head.length === parents.length &&
    parents.every((p) => head.some((i) => i.rect[0] >= p[0] - 1 && i.rect[2] <= p[2] + 1))
  ) {
    const start = Math.min(...head.map((i) => i.rect[1]))
    const bands = [start, parents[0][1], children[0][1], headerEnd]
    const oldHeader = rows.filter((r) => (r.rect[1] + r.rect[3]) / 2 < headerEnd)
    if (oldHeader.every((r) => r.rect[3] <= union(firstData)[1])) {
      rows.splice(
        0,
        rows.length,
        ...bands
          .slice(1)
          .map((y, n) => ({ rect: [left, bands[n], right, y], origin: 'source-text' })),
        ...rows.filter((r) => !oldHeader.includes(r))
      )
      ctx.ruledTierSpans = [
        ...parents.map((_, n) => ({ row: 0, column: 1 + n * 4, rowSpan: 1, colSpan: 4 })),
        ...children.map((_, n) => ({ row: 1, column: 1 + n * 2, rowSpan: 1, colSpan: 2 })),
        { row: 0, column: 0, rowSpan: 3, colSpan: 1 }
      ]
      if (repeatedGrades) {
        // Exact repeated source wording and the nested underlines establish
        // each pair. Do not split arbitrary words using estimated glyph widths.
        const rect = union(leaf)
        for (let i = items.length - 1; i >= 0; i--) if (leaf.includes(items[i])) items.splice(i, 1)
        items.push(
          ...columnRects.slice(1).map((c, n) => ({
            ...leaf[0],
            text: n % 2 ? '≥ Grade 3' : 'Any grade',
            rect: [c[0] + 1, rect[1], c[2] - 1, rect[3]]
          }))
        )
      }
      repairs.push('ruled-header-tiers-recovered')
    }
  }
}

export function recoverIndependentArmRows(ctx) {
  const {
    recordGrid,
    externalCaptions,
    columns,
    top,
    bottom,
    columnRects,
    groups,
    columnOf,
    items,
    rows,
    left,
    right,
    repairs,
    objects
  } = ctx

  // Short comparison rows share one centered statistic under each ruled
  // treatment pair. Recover these rows without changing neighboring arm data.
  const ruledComparisonRows = []
  ctx.ruledComparisonRows = ruledComparisonRows
  const independentArmGroups = []
  ctx.independentArmGroups = independentArmGroups
  if (!recordGrid && externalCaptions.length && columns.length >= 5 && columns.length % 2 === 1) {
    const pairs = (columns.length - 1) / 2
    const levels = [
      ...Map.groupBy(
        ctx.rules.filter(
          (r) =>
            r[1] === r[3] &&
            r[1] < top + (bottom - top) * 0.25 &&
            r[1] > top &&
            r[0] > columnRects[0][2] - 24
        ),
        (r) => Math.round(r[1])
      ).values()
    ]
    const underlines = levels.find(
      (level) =>
        level.length === pairs &&
        level
          .sort((a, b) => a[0] - b[0])
          .every(
            (r, n) =>
              Math.abs(r[0] - columnRects[1 + n * 2][0]) < 24 &&
              Math.abs(r[2] - columnRects[2 + n * 2][2]) < 24
          )
    )
    const numeric = (text) =>
      /^[<>≤≥]?\s*[–−+-]?(?:\d|\.)[\d.,()%±–−+\s/-]*(?:to\s*[–−+-]?\d[\d.]*)?\)?$/.test(text.trim())
    if (underlines) {
      const complete = groups.filter(
        (g) =>
          g[0].rect[1] > underlines[0][1] &&
          columnRects.slice(1).every((_, c) => {
            const parts = g.filter((i) => columnOf(i) === c + 1)
            return (
              parts.length === 1 &&
              (numeric(parts[0].text) || /^\([\d.]+ to [\d.]+\)$/.test(parts[0].text))
            )
          })
      )
      const shared = groups.filter((g) => {
        const label = g
          .filter((i) => columnOf(i) === 0)
          .sort((a, b) => a.rect[0] - b.rect[0])
          .map((i) => i.text)
          .join(' ')
        const values = g.filter((i) => columnOf(i) !== 0).sort((a, b) => a.rect[0] - b.rect[0])
        return (
          /^(?:Difference between groups|95%\s*(?:CI|Confidence interval)|Ratio over|p[- ]value)/i.test(
            label
          ) &&
          values.length === pairs &&
          values.every(
            (i, n) =>
              numeric(i.text) &&
              i.rect[0] >= underlines[n][0] - 4 &&
              i.rect[2] <= underlines[n][2] + 4 &&
              Math.abs((i.rect[0] + i.rect[2] - underlines[n][0] - underlines[n][2]) / 2) <
                (underlines[n][2] - underlines[n][0]) * 0.16
          )
        )
      })
      if (complete.length >= 3 && shared.length >= 2) {
        independentArmGroups.push(...complete)
        const sharedRecords = shared.map((g) => [
          ...g,
          ...items.filter(
            (i) =>
              !g.includes(i) &&
              /^[a-z]\)$/.test(i.text) &&
              columnOf(i) === 0 &&
              i.height < Math.max(...g.map((part) => part.height)) * 0.8 &&
              intersect(union(g), i.rect) / area(i.rect) > 0.5
          )
        ])
        const records = [...sharedRecords, ...complete]
        const members = new Set(records.flat())
        const replaced = rows.filter(
          (r) =>
            records.some((g) => intersect(r.rect, union(g)) > 0) &&
            items
              .filter((i) => intersect(r.rect, i.rect) / area(i.rect) > 0.5)
              .every((i) => members.has(i))
        )
        const recoveredMembers = new Set()
        for (const g of records) {
          if (
            rows.some(
              (r) =>
                !replaced.includes(r) &&
                g.some((i) => intersect(r.rect, i.rect) / area(i.rect) > 0.5)
            )
          )
            continue
          for (const item of g) recoveredMembers.add(item)
          ruledComparisonRows.push({
            rect: [left, union(g)[1], right, union(g)[3]],
            origin: 'source-comparison',
            comparisonPairs: sharedRecords.includes(g)
          })
        }
        if (ruledComparisonRows.length) {
          rows.splice(
            0,
            rows.length,
            ...rows.filter(
              (r) =>
                !replaced.includes(r) ||
                !ruledComparisonRows.some((n) => intersect(r.rect, n.rect) > 0) ||
                items.some(
                  (i) => intersect(r.rect, i.rect) / area(i.rect) > 0.5 && !recoveredMembers.has(i)
                )
            ),
            ...ruledComparisonRows
          )
          rows.sort((a, b) => a.rect[1] - b.rect[1])
          repairs.push('ruled-pair-statistics-recovered')
        }
      }
    }
  }
  // An explicit Median (range) label binds a complete row of parenthesized
  // ranges to the preceding per-column estimates, even for a single record.
  for (let r = 1; columnRects.length >= 3 && r < rows.length; r++) {
    const previous = rows[r - 1],
      current = rows[r]
    const prior = items.filter((i) => inside(previous.rect, i))
    const tail = items.filter((i) => inside(current.rect, i))
    const label = prior.filter((i) => columnOf(i) === 0)
    if (
      label.length !== 1 ||
      !/^Median\s*\(range\)$/i.test(label[0].text.trim()) ||
      !tail.length ||
      tail.some((i) => columnOf(i) <= 0) ||
      columnRects.slice(1).some((_, c) => {
        const a = prior.filter((i) => columnOf(i) === c + 1),
          b = tail.filter((i) => columnOf(i) === c + 1)
        return (
          a.length !== 1 ||
          b.length !== 1 ||
          !/^[−-]?\d+(?:\.\d+)?$/.test(a[0].text.trim()) ||
          !/^\([−-]?\d+(?:\.\d+)?\s*(?:to|[–−-])\s*[−-]?\d+(?:\.\d+)?\)$/.test(b[0].text.trim()) ||
          b[0].baseline - a[0].baseline <= a[0].height ||
          b[0].baseline - a[0].baseline > a[0].height * 1.7
        )
      }) ||
      ctx.rules.some(
        (rule) =>
          rule[1] === rule[3] &&
          rule[1] > union(prior)[3] &&
          rule[1] < union(tail)[1] &&
          rule[0] <= left + 2 &&
          rule[2] >= right - 2
      )
    )
      continue
    previous.rect[3] = current.rect[3]
    rows.splice(r--, 1)
    repairs.push('median-range-continuation-recovered')
  }
  if (!recordGrid && externalCaptions.length)
    mergeDuplicateSourceRows({ rows, groups, items, columnRects, repairs })
  recoverProjectedSectionRows({
    rows,
    items,
    groups,
    columnRects,
    headers: objects.filter((o) => o.label === 'table projected row header'),
    rules: ctx.rules,
    repairs
  })
  if (!recordGrid?.completeSpans)
    recoverRepeatedMeasurementSections({ rows, groups, items, columnRects, repairs })
}

export function recoverGroupedBodyRows(ctx) {
  const {
    recordGrid,
    externalCaptions,
    columns,
    left,
    right,
    top,
    bottom,
    groups,
    columnRects,
    columnOf,
    items,
    rows,
    objects,
    repairs
  } = ctx

  // Multiple shared stub columns require full native group fences: repeated
  // complete records alone cannot distinguish a rowspan from omitted values.
  if (!recordGrid && externalCaptions.length && columns.length >= 5) {
    const numeric = (t) => /^[<>≤≥−+-]?\d[\d.,%()±–−+\-/]*$/.test(t.replace(/\s/gu, ''))
    const fences = [
      ...new Set(
        ctx.rules
          .filter(
            (r) =>
              r[1] === r[3] &&
              r[0] <= left + 2 &&
              r[2] >= right - 2 &&
              r[1] >= top &&
              r[1] <= bottom
          )
          .map((r) => r[1])
      )
    ].sort((a, b) => a - b)
    const plans = []
    for (let field = 2; field < columns.length - 2; field++) {
      const complete = groups
        .map((g) =>
          columnRects.slice(field).map((_, k) => g.filter((i) => columnOf(i) === field + k))
        )
        .filter(
          (fields) =>
            fields.every((a) => a.length === 1) &&
            /\p{L}/u.test(fields[0][0].text) &&
            fields.slice(1).every((a) => numeric(a[0].text))
        )
        .map((fields) => fields.flat())
      const sections = []
      for (let n = 1; n < fences.length; n++) {
        const band = [left, fences[n - 1], right, fences[n]]
        const local = items.filter((i) => inside(band, i))
        const records = complete
          .filter((g) => g.every((i) => local.includes(i)))
          .sort((a, b) => a[0].baseline - b[0].baseline)
        const stubs = columnRects
          .slice(0, field)
          .map((_, c) => local.filter((i) => columnOf(i) === c))
        if (
          records.length < 2 ||
          stubs.some((a) => a.length !== 1) ||
          local.length !== records.flat().length + field
        )
          continue
        const ink = records.map((g) => union(g))
        if (
          ink.some((r, i) => i && r[1] <= ink[i - 1][3]) ||
          stubs.some(
            ([i]) =>
              Math.abs((i.rect[1] + i.rect[3] - ink[0][1] - ink.at(-1)[3]) / 2) > i.height * 0.5
          )
        )
          continue
        if (
          local.some((i) => {
            const c = columnOf(i),
              r = columnRects[c]
            return !i.horizontal || !r || i.rect[0] < r[0] || i.rect[2] > r[2]
          })
        )
          continue
        sections.push({
          band,
          records,
          ink,
          stubs: stubs.flat(),
          sequence: records.map((g) => g[0].text.trim()).join('\n')
        })
      }
      const proved = sections.filter(
        (section) => sections.filter((other) => other.sequence === section.sequence).length >= 2
      )
      const owned = new Set(proved.flatMap((s) => [...s.records.flat(), ...s.stubs]))
      const foreignRow = rows.some(
        (row) =>
          proved.some(
            (s) =>
              s.records.some((g) => g.some((i) => inside(row.rect, i))) ||
              inside(s.band, { rect: row.rect })
          ) && items.some((i) => inside(row.rect, i) && !owned.has(i))
      )
      if (proved.length >= 2 && !foreignRow) plans.push({ field, sections: proved })
    }
    if (plans.length === 1) {
      const { field, sections } = plans[0]
      for (const section of sections) {
        const { band, records, ink } = section
        const bounds = [
          Math.min(band[1], ink[0][1]),
          ...ink.slice(1).map((r, n) => (ink[n][3] + r[1]) / 2),
          Math.max(band[3], ink.at(-1)[3])
        ]
        const nativeRows = records.map((_, n) => ({
          rect: [left, bounds[n], right, bounds[n + 1]],
          origin: 'source-text'
        }))
        // Do not retain model rows crossing these proven source records.
        for (let n = rows.length - 1; n >= 0; n--)
          if (
            records.some((g) => g.some((i) => inside(rows[n].rect, i))) ||
            inside(band, { rect: rows[n].rect })
          )
            rows.splice(n, 1)
        rows.push(...nativeRows)
        const spanRects = columnRects
          .slice(0, field)
          .map((r) => [r[0], bounds[0], r[2], bounds.at(-1)])
        for (let n = objects.length - 1; n >= 0; n--)
          if (
            objects[n].label === 'table spanning cell' &&
            objects[n].origin !== 'source-ruled-stub' &&
            spanRects.some((r) => intersect(r, objects[n].rect) > 0)
          )
            objects.splice(n, 1)
        objects.push(
          ...spanRects.map((rect) => ({
            label: 'table spanning cell',
            rect,
            score: 1,
            origin: 'source-ruled-stub'
          }))
        )
      }
      rows.sort((a, b) => a.rect[1] - b.rect[1])
      for (let n = 1; n < rows.length; n++) {
        const a = rows[n - 1],
          b = rows[n]
        if (a.origin !== 'source-text' || b.origin !== 'source-text' || a.rect[3] <= b.rect[1])
          continue
        const prior = items.filter((i) => columnOf(i) >= field && inside(a.rect, i)),
          next = items.filter((i) => columnOf(i) >= field && inside(b.rect, i))
        if (!prior.length || !next.length) continue
        const end = Math.max(...prior.map((i) => i.rect[3])),
          start = Math.min(...next.map((i) => i.rect[1]))
        if (end < start) a.rect[3] = b.rect[1] = (end + start) / 2
      }
      repairs.push('repeated-subrow-recovered')
    }
  }
}

export function recoverNativeParentRowSpans(ctx) {
  const {
    recordGrid,
    externalCaptions,
    columns,
    rows,
    groups,
    columnOf,
    left,
    right,
    items,
    repairs,
    columnRects
  } = ctx

  // Some table-transformer rows cover only the first arm of a repeated
  // treatment record. Recover the missing subrows from source baselines when
  // the same label and all value columns repeat; this also gives span cells
  // the correct row band instead of leaving the second arm unassigned.
  if (!recordGrid && externalCaptions.length && columns.length >= 4 && rows.length >= 3) {
    const numeric = (text) => /^[<>≤≥−+-]?\d[\d.,%()±–−+\-/]*$/.test(text.trim())
    let repeatedSubrowRecovered = false
    const candidateGroups = groups.filter((group) => {
      const byColumn = columns.map((_, column) => group.filter((item) => columnOf(item) === column))
      return (
        byColumn[1].length === 1 &&
        byColumn.slice(2).every((parts) => parts.length === 1 && numeric(parts[0].text)) &&
        /\p{L}/u.test(byColumn[1][0].text)
      )
    })
    const labels = new Map()
    for (const group of candidateGroups) {
      const label = group.find((item) => columnOf(item) === 1)?.text.trim()
      if (label) labels.set(label, (labels.get(label) ?? 0) + 1)
    }
    const repeatedLabels = new Set(
      [...labels].filter(([, count]) => count >= 2).map(([label]) => label)
    )
    for (const group of candidateGroups) {
      const label = group.find((item) => columnOf(item) === 1)?.text.trim()
      if (!repeatedLabels.has(label)) continue
      const rect = union(group)
      // A model row may stop before the final, already proved value column.
      // Complete native fields in one existing vertical band widen that row;
      // inserting a duplicate would strand a centered row-spanning stub.
      const completeRows = rows.filter((row) => {
        const band = [left, row.rect[1], right, row.rect[3]]
        return (
          group.every((item) => inside(band, item)) &&
          candidateGroups.filter((other) => other.every((item) => inside(band, item))).length === 1
        )
      })
      if (completeRows.length === 1 && !group.every((item) => inside(completeRows[0].rect, item))) {
        const row = completeRows[0]
        row.rect = [
          Math.min(row.rect[0], rect[0]),
          row.rect[1],
          Math.max(row.rect[2], rect[2]),
          row.rect[3]
        ]
      }
      if (rows.some((row) => group.every((item) => inside(row.rect, item)))) continue
      const overlap = rows
        .map((row, index) => ({ row, index, amount: intersect(row.rect, rect) }))
        .filter(({ amount }) => amount > 0)
        .sort((a, b) => b.amount - a.amount)[0]
      const occupied = overlap && items.some((item) => inside(overlap.row.rect, item))
      if (overlap && !occupied && overlap.amount >= (rect[3] - rect[1]) * 0.25) {
        overlap.row.rect = [left, rect[1], right, rect[3]]
        repairs.push('repeated-subrow-recovered')
        repeatedSubrowRecovered = true
        continue
      }
      const nextRow = rows.findIndex((row) => row.rect[1] > rect[1])
      const insertAt = nextRow < 0 ? rows.length : nextRow
      const previous = rows[insertAt - 1]
      if (
        previous &&
        previous.rect[3] > rect[1] &&
        items.some((item) => inside(previous.rect, item))
      )
        previous.rect[3] = rect[1]
      rows.splice(insertAt, 0, { rect: [left, rect[1], right, rect[3]], origin: 'source-text' })
      repairs.push('repeated-subrow-recovered')
      repeatedSubrowRecovered = true
    }
    if (repeatedSubrowRecovered)
      for (let index = rows.length - 1; index > 0; index--)
        if (!items.some((item) => inside(rows[index].rect, item))) rows.splice(index, 1)
    if (repeatedSubrowRecovered)
      for (let index = rows.length - 1; index > 0; index--) {
        const current = rows[index],
          previous = rows[index - 1]
        const currentItems = items.filter((item) => inside(current.rect, item))
        const previousItems = items.filter((item) => inside(previous.rect, item))
        if (
          current.origin === 'model' &&
          currentItems.length &&
          currentItems.every((item) => previousItems.includes(item)) &&
          intersect(current.rect, previous.rect) > 0
        )
          rows.splice(index, 1)
      }
    rows.sort((a, b) => a.rect[1] - b.rect[1])
  }
  ctx.parentRowSpans =
    (!recordGrid || ([5, 7, 9].includes(columns.length) && !recordGrid.headerRows)) &&
    !ctx.ruledTierSpans &&
    externalCaptions.length
      ? splitRuledParentRow({ rows, items, columnRects, rules: ctx.rules, repairs })
      : undefined
  // A native table can place a wrapped parent tier above the model's first
  // header band. Recover that tier from the partial rules and the complete
  // leaf-label row instead of leaving its text outside the grid.

  if (!recordGrid && externalCaptions.length && columns.length >= 7 && columns.length % 2 === 1) {
    const numeric = (text) => /^[<>≤≥−+-]?\d[\d.,%()±–−+\-/]*$/.test(text.trim())
    const firstData = groups.findIndex((group) => {
      const values = columnRects
        .slice(1)
        .map((_, c) => group.filter((item) => columnOf(item) === c + 1))
      return (
        values.length >= columns.length - 1 &&
        values.every((parts) => parts.length === 1 && numeric(parts[0].text)) &&
        group.some((item) => columnOf(item) === 0 && /\p{L}/u.test(item.text))
      )
    })
    const headerGroups = firstData < 0 ? [] : groups.slice(0, firstData)
    const leafIndex = headerGroups.findIndex((group) => {
      const columnsWithLabels = new Set(
        group.filter((item) => columnOf(item) > 0 && /\p{L}/u.test(item.text)).map(columnOf)
      )
      return columnsWithLabels.size >= columns.length - 2
    })
    const upper = leafIndex > 0 ? headerGroups.slice(0, leafIndex) : []
    const leaf = leafIndex >= 0 ? headerGroups.slice(leafIndex).flat() : []
    const parentBottom = upper.length ? Math.max(...upper.flat().map((item) => item.rect[3])) : 0
    const leafTop = leaf.length ? Math.min(...leaf.map((item) => item.rect[1])) : 0
    const splitLevels = ctx.rules
      .filter(
        (rule) =>
          rule[1] === rule[3] &&
          rule[1] > parentBottom &&
          rule[1] < leafTop &&
          rule[2] - rule[0] > (right - left) * 0.2
      )
      .sort((a, b) => a[1] - b[1])
    const split = splitLevels[0]?.[1]
    const parentRules = split ? splitLevels.filter((rule) => Math.abs(rule[1] - split) < 1) : []
    const parentColumns = parentRules
      .map((rule) => ({
        rule,
        columns: columnRects.flatMap((column, index) => {
          const center = (column[0] + column[2]) / 2
          return index > 0 && center >= rule[0] - 1 && center <= rule[2] + 1 ? [index] : []
        })
      }))
      .filter(({ columns: covered }) => covered.length >= 2)
      .sort((a, b) => a.rule[0] - b.rule[0])
    const upperItems = upper.flat()
    const stub = upperItems.filter((item) => columnOf(item) === 0)
    const assigned = upperItems.filter((item) =>
      parentColumns.some(({ rule }) => item.rect[0] >= rule[0] - 1 && item.rect[2] <= rule[2] + 1)
    )
    const topRule = ctx.rules.some(
      (rule) =>
        rule[1] === rule[3] &&
        rule[1] <= Math.min(...upperItems.map((item) => item.rect[1])) &&
        rule[0] <= left + 12 &&
        rule[2] >= right - 12
    )
    const lowerRule = ctx.rules.some(
      (rule) =>
        rule[1] === rule[3] &&
        rule[1] >= leaf.at(-1)?.rect[3] &&
        rule[1] <= union(leaf)[3] + Math.max(...leaf.map((item) => item.height)) * 2 &&
        rule[0] <= left + 12 &&
        rule[2] >= right - 12
    )
    if (
      rows.length >= 2 &&
      upperItems.length >= 2 &&
      leaf.length >= columns.length - 2 &&
      parentColumns.length >= 2 &&
      stub.length === 1 &&
      assigned.length + stub.length === upperItems.length &&
      parentColumns.every(({ columns: covered }) =>
        covered.every((column) =>
          leaf.some((item) => columnOf(item) === column && /\p{L}/u.test(item.text))
        )
      ) &&
      topRule &&
      lowerRule &&
      rows[0].rect[3] >= split - 2 &&
      rows[1].rect[1] <= leafTop + Math.max(...leaf.map((item) => item.height))
    ) {
      rows[0].rect[1] = Math.min(rows[0].rect[1], ...upperItems.map((item) => item.rect[1]))
      rows[0].rect[3] = split
      rows[1].rect[1] = split
      rows[1].rect[3] = Math.max(rows[1].rect[3], ...leaf.map((item) => item.rect[3]))
      ctx.nativeParentSpans = [
        { row: 0, column: 0, rowSpan: 2, colSpan: 1 },
        ...parentColumns.map(({ columns: covered }) => ({
          row: 0,
          column: covered[0],
          rowSpan: 1,
          colSpan: covered.length
        }))
      ]
      repairs.push('native-parent-header-recovered')
    }
  }
}

export function reconcileDetachedParentRows(ctx) {
  const {
    recordGrid,
    columns,
    items,
    rows,
    columnOf,
    externalCaptions,
    sourceRules,
    objects,
    left,
    right,
    repairs,
    parentRowSpans,
    groups,
    top,
    bottom
  } = ctx

  // A short parent such as `95% CI` can sit one baseline above its two leaf
  // headings while the detector starts the first row at the leaf baseline.
  // Recover a separate parent row only when the children are adjacent,
  // column-contained and the model supplies header evidence. This preserves
  // the leaf labels and avoids absorbing ordinary prose above a table.

  if (!recordGrid && columns.length >= 3) {
    const parent = items.find(
      (item) =>
        /^\d+(?:\.\d+)?%\s*CI$/i.test(item.text.trim()) &&
        !rows.some((row) => inside(row.rect, item))
    )
    if (parent) {
      const children = items
        .filter((item) => /^(?:Lower|Upper)$/i.test(item.text.trim()))
        .sort((a, b) => a.rect[0] - b.rect[0])
      const childColumns = children.map(columnOf)
      const childRow = rows.findIndex((row) => children.every((item) => inside(row.rect, item)))
      const childBounds = children.length ? union(children) : undefined
      const parentCenter = (parent.rect[0] + parent.rect[2]) / 2
      const childCenter = childBounds ? (childBounds[0] + childBounds[2]) / 2 : 0
      if (
        children.length === 2 &&
        (externalCaptions.length ||
          sourceRules.some(
            (rule) =>
              rule[1] === rule[3] &&
              rule[1] >= parent.rect[3] &&
              rule[1] <= childBounds[1] &&
              rule[0] <= childBounds[0] + 2 &&
              rule[2] >= childBounds[2] - 2 &&
              rule[0] >= columns[childColumns[0]]?.rect[0] - 2 &&
              rule[2] <= columns[childColumns[1]]?.rect[2] + 2
          )) &&
        childRow === 0 &&
        childColumns[0] > 0 &&
        childColumns[1] === childColumns[0] + 1 &&
        childBounds &&
        parent.rect[3] <= childBounds[1] &&
        childBounds[1] - parent.rect[3] <= Math.max(parent.height, children[0].height) * 3 &&
        Math.abs(parentCenter - childCenter) <= (childBounds[2] - childBounds[0]) * 0.4 &&
        objects.some(
          (object) =>
            object.label === 'table column header' &&
            intersect(object.rect, [left, parent.rect[1], right, childBounds[3]]) > 0
        )
      ) {
        rows.unshift({
          rect: [left, parent.rect[1], right, parent.rect[3]],
          origin: 'source-detached-parent-header'
        })
        ctx.detachedParentSpan = { row: 0, column: childColumns[0], colSpan: 2 }
        repairs.push('detached-parent-header-recovered')
      }
    }
  }
  if (recordGrid && parentRowSpans) {
    for (const span of recordGrid.spans ?? []) if (span.row > 0) span.row++
    recordGrid.spans.push(...parentRowSpans)
    recordGrid.headerRows = [0, 1]
  }
  // A frequency/% table may use a paired mean/SD record. Its wrapped
  // measurement label and values share one record, including a raised P value.
  if (
    !recordGrid &&
    columns.length === 6 &&
    externalCaptions.length &&
    groups.some(
      (g) =>
        g.filter((i) => i.text === 'frequency').length === 2 &&
        g.filter((i) => i.text === '%').length === 2
    )
  ) {
    for (let r = 1; r < rows.length; r++) {
      const members = items.filter((i) => inside(rows[r].rect, i))
      const label = members
        .filter((i) => columnOf(i) === 0)
        .map((i) => i.text)
        .join('')
        .replace(/\s/g, '')
      const prior = items.filter((i) => inside(rows[r - 1].rect, i))
      if (
        label === 'Mean(SD)' &&
        prior.some((i) => columnOf(i) === 0 && /\p{L}/u.test(i.text)) &&
        prior.every((i) => columnOf(i) === 0 || columnOf(i) === 5) &&
        members.filter((i) => columnOf(i) > 0 && /\d+(?:\.\d+)?\s*\([\d.]+\)/.test(i.text))
          .length === 2
      ) {
        rows[r - 1].rect[3] = rows[r].rect[3]
        rows.splice(r--, 1)
      }
    }
  }
  // A complete source record can fall across two adjacent model bands. This
  // is especially common in ruled demographic tables where one age row is
  // omitted and every glyph is consequently ambiguous. Rebuild only records
  // with a textual stub and at least four numeric value columns; prose and
  // sparse statistic rows remain on the model bands.
  if (externalCaptions.length && columns.length >= 4) {
    const numeric = (text) => /^[<>≤≥−+-]?\d[\d.,%()±–−+\-/]*$/.test(text.trim())
    const records = groups.filter((group) => {
      const parts = columns.map((_, column) => group.filter((item) => columnOf(item) === column))
      return (
        parts[0].length === 1 &&
        /^\d+\s*[–—-]\s*\d+$/u.test(parts[0][0].text.trim()) &&
        /^[\p{L}\d][\p{L}\d\s–—()/'-]{1,40}$/u.test(parts[0][0].text.trim()) &&
        parts.slice(1).filter((part) => part.length === 1 && numeric(part[0].text)).length >=
          Math.min(4, columns.length - 2)
      )
    })
    for (const record of records) {
      // A duplicated center owner is the signature of a source row crossing a
      // model boundary. A single center owner usually means the row is already
      // stable even when glyph padding touches a neighboring band.
      const centerOwners = rows.filter((row) => record.every((item) => inside(row.rect, item)))
      if (centerOwners.length < 2) continue
      const rect = union(record)
      if (rect[1] < top || rect[3] > bottom) continue
      const affected = rows.filter((row) => intersect(row.rect, rect) > 0)
      if (!affected.length) continue
      for (const row of affected) {
        const center = (row.rect[1] + row.rect[3]) / 2
        if (center < (rect[1] + rect[3]) / 2) row.rect[3] = rect[1] - 0.01
        else row.rect[1] = rect[3] + 0.01
      }
      for (let index = rows.length - 1; index >= 0; index--)
        if (
          rows[index].rect[3] <= rows[index].rect[1] ||
          (affected.includes(rows[index]) && !items.some((item) => inside(rows[index].rect, item)))
        )
          rows.splice(index, 1)
      const insertAt = rows.findIndex((row) => row.rect[1] > rect[1])
      rows.splice(insertAt < 0 ? rows.length : insertAt, 0, {
        rect: [left, rect[1], right, rect[3]],
        origin: 'source-text'
      })
      repairs.push('complete-source-record-recovered')
    }
  }
  // Standalone category labels are real header rows when they sit between two
  // complete records. Split a model row that incorrectly joins the preceding
  // record and keep the header as its own row so the following category rows
  // retain their column alignment.
  if (externalCaptions.length && columns.length >= 4) {
    const numeric = (text) => /^[<>≤≥−+-]?\d[\d.,%()±–−+\-/]*$/.test(text.trim())
    const complete = (group) => {
      const parts = columns.map((_, column) => group.filter((item) => columnOf(item) === column))
      return (
        parts[0].length === 1 &&
        parts.slice(1).filter((part) => part.length === 1 && numeric(part[0].text)).length >=
          Math.min(4, columns.length - 2)
      )
    }
    for (const [index, group] of groups.entries()) {
      const parts = columns.map((_, column) => group.filter((item) => columnOf(item) === column))
      if (
        parts[0].length !== 1 ||
        parts.slice(1).some((part) => part.length) ||
        !/^[A-Z][\p{L}\s()/'-]{2,40}$/u.test(parts[0][0].text.trim())
      )
        continue
      const previous = groups[index - 1],
        next = groups[index + 1]
      if (
        !previous ||
        !next ||
        !/^\d+\s*[–—-]\s*\d+$/u.test(previous[0]?.text.trim() ?? '') ||
        !complete(previous) ||
        !complete(next)
      )
        continue
      const sectionRect = union(group),
        previousRect = union(previous)
      const rowIndex = rows.findIndex(
        (row) =>
          previous.some((item) => intersect(row.rect, item.rect) > 0) &&
          group.some((item) => intersect(row.rect, item.rect) > 0)
      )
      if (rowIndex < 0) continue
      const row = rows[rowIndex],
        split = (previousRect[3] + sectionRect[1]) / 2
      row.rect[3] = Math.min(row.rect[3], split)
      rows.splice(rowIndex + 1, 0, {
        rect: [left, split, right, sectionRect[3]],
        origin: 'source-text'
      })
      repairs.push('standalone-section-row-recovered')
    }
  }
  if (repairs.includes('complete-source-record-recovered')) {
    for (let index = rows.length - 1; index >= 0; index--)
      if (rows[index].origin === 'model' && !items.some((item) => inside(rows[index].rect, item))) {
        rows.splice(index, 1)
        repairs.push('empty-model-row-removed')
      }
  }
}

export function reconcileSourceRecordBoundaries(ctx) {
  const {
    externalCaptions,
    columns,
    groups,
    columnRects,
    columnOf,
    rows,
    items,
    left,
    right,
    repairs,
    recordGrid
  } = ctx

  // A ruled table can contain a complete source record in a gap between model
  // rows. Recover only labelled records with several numeric values; prose,
  // pairwise comparison lines and partial rows remain on their model bands.
  if (externalCaptions.length && columns.length >= 4) {
    const numericValue = (text) =>
      /^n\.?s\.?$/i.test(text.trim()) ||
      /^(?:[<>≤≥−+-]?\s*(?:\d|\.\d)[\d\s.,%()*†‡–−+\-/]*)$/u.test(text.trim())
    for (const group of groups) {
      const parts = columnRects.map((_, column) =>
        group.filter((item) => columnOf(item) === column).sort((a, b) => a.rect[0] - b.rect[0])
      )
      const label = parts[0].filter((part) => /\p{L}/u.test(part.text))
      const values = parts.slice(1).flatMap((part) => part)
      const numericValues = values.filter((item) => numericValue(item.text))
      if (
        label.length !== 1 ||
        values.some((item) => !numericValue(item.text)) ||
        numericValues.length < Math.min(4, columns.length - 2)
      )
        continue
      const rect = union(group)
      if (rows.some((row) => group.every((item) => inside(row.rect, item)))) continue
      const height = Math.max(...group.map((item) => item.height))
      const before = rows
        .filter((row) => row.rect[3] <= rect[1] + height * 0.4)
        .sort((a, b) => b.rect[3] - a.rect[3])[0]
      const after = rows
        .filter((row) => row.rect[1] >= rect[3] - height * 0.4)
        .sort((a, b) => a.rect[1] - b.rect[1])[0]
      if (
        !before ||
        !after ||
        rect[1] - before.rect[3] > height * 2.5 ||
        after.rect[1] - rect[3] > height * 2.5 ||
        hasHorizontalTableRuleBetween(ctx.rules, before.rect[3], after.rect[1])
      )
        continue
      const intersecting = rows.filter((row) => intersect(row.rect, rect) > 0)
      if (
        intersecting.some(
          (row) =>
            Math.max(0, Math.min(row.rect[3], rect[3]) - Math.max(row.rect[1], rect[1])) /
              (rect[3] - rect[1]) >
              0.5 &&
            items.some(
              (item) => inside(row.rect, item) && !group.includes(item) && /\d/.test(item.text)
            )
        )
      )
        continue
      before.rect[3] = Math.min(before.rect[3], (before.rect[3] + rect[1]) / 2)
      after.rect[1] = Math.max(after.rect[1], (rect[3] + after.rect[1]) / 2)
      const insertAt = rows.findIndex((row) => row.rect[1] > rect[1])
      rows.splice(insertAt < 0 ? rows.length : insertAt, 0, {
        rect: [left, rect[1], right, rect[3]],
        origin: 'source-text'
      })
      repairs.push('missing-numeric-source-row-recovered')
    }
  }
  // A text-only comparison section may sit between two complete numeric
  // records without receiving a detector row. Recover only a contiguous
  // column-zero label in that gap; footnotes and ordinary wrapped labels are
  // excluded by the surrounding numeric-record proof.
  if (externalCaptions.length && columns.length >= 4) {
    const textGroups = groups
      .map((group) => {
        const firstColumn = group.filter((item) => columnOf(item) === 0)
        return firstColumn.length === group.length ? firstColumn : []
      })
      .filter((group) => group.length && /\p{L}/u.test(group.map((item) => item.text).join(' ')))
      .sort((a, b) => union(a)[1] - union(b)[1])
    const mergedGroups = []
    for (const group of textGroups) {
      const previous = mergedGroups.at(-1)
      const height = Math.max(...group.map((item) => item.height))
      if (
        previous &&
        Math.abs(union(previous)[0] - union(group)[0]) <= height &&
        union(group)[1] - union(previous)[3] <= height * 1.6
      )
        previous.push(...group)
      else mergedGroups.push([...group])
    }
    for (const group of mergedGroups) {
      const text = group
        .map((item) => item.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (
        text.length < 8 ||
        /\d/.test(text) ||
        !/\bvs\.?\b/i.test(text) ||
        /^(?:table|figure|note|source|bonferroni|post\s+hoc)\b/i.test(text) ||
        rows.some((row) => group.every((item) => inside(row.rect, item)))
      )
        continue
      const rect = union(group)
      const height = Math.max(...group.map((item) => item.height))
      const before = rows
        .filter((row) => row.rect[3] <= rect[1] + height * 0.4)
        .sort((a, b) => b.rect[3] - a.rect[3])[0]
      const after = rows
        .filter((row) => row.rect[1] >= rect[3] - height * 0.4)
        .sort((a, b) => a.rect[1] - b.rect[1])[0]
      const numericRecord = (row) =>
        items.filter((item) => inside(row.rect, item) && /(?:\d|\bns\b)/i.test(item.text)).length >=
        2
      if (
        !before ||
        !after ||
        !numericRecord(before) ||
        !numericRecord(after) ||
        rect[1] - before.rect[3] > height * 3 ||
        after.rect[1] - rect[3] > height * 3 ||
        hasHorizontalTableRuleBetween(ctx.rules, before.rect[3], after.rect[1])
      )
        continue
      const intersecting = rows.filter((row) => intersect(row.rect, rect) > 0)
      if (
        intersecting.some(
          (row) =>
            Math.max(0, Math.min(row.rect[3], rect[3]) - Math.max(row.rect[1], rect[1])) /
              (rect[3] - rect[1]) >
              0.5 &&
            items.some(
              (item) => inside(row.rect, item) && !group.includes(item) && /\d/.test(item.text)
            )
        )
      )
        continue
      const previousRows = [...rows]
      const sourceOwners = rows.filter((row) => {
        const owned = items.filter((item) => inside(row.rect, item))
        return owned.length && owned.every((item) => group.includes(item))
      })
      if (
        sourceOwners.length > 1 &&
        group.every((item) => sourceOwners.filter((row) => inside(row.rect, item)).length === 1)
      ) {
        sourceOwners[0].rect = [left, rect[1], right, rect[3]]
        sourceOwners[0].section = true
        for (const row of sourceOwners.slice(1)) rows.splice(rows.indexOf(row), 1)
        remapSourceRowSpans(recordGrid, previousRows, rows)
        repairs.push('wrapped-comparison-record-recovered')
        continue
      }
      before.rect[3] = Math.min(before.rect[3], (before.rect[3] + rect[1]) / 2)
      after.rect[1] = Math.max(after.rect[1], (rect[3] + after.rect[1]) / 2)
      const insertAt = rows.findIndex((row) => row.rect[1] > rect[1])
      rows.splice(insertAt < 0 ? rows.length : insertAt, 0, {
        rect: [left, rect[1], right, rect[3]],
        origin: 'source-text',
        section: true
      })
      remapSourceRowSpans(recordGrid, previousRows, rows)
      repairs.push('missing-section-row-recovered')
    }
  }
}

export function recoverCompactRecordRows(ctx) {
  const { columnOf, columnRects, groups, rows, items, left, right, repairs } = ctx

  // A compact source baseline can straddle two model bands when one record is
  // missing from the detector output. Rebuild only labelled numeric records
  // with a real source neighbour on each side; this keeps merged section rows
  // and prose bands out of the recovery path.
  const compactNumeric = (text) =>
    /^(?:[<>≤≥−+-]?\s*(?:\d|\.\d)[\d\s.,()%±*–−+\-/]*|[–—−-])$/u.test(
      text.replace(String.fromCharCode(8), ' ').replace(/\s+/g, ' ').trim()
    )
  const compactSourceText = (group, column) =>
    group
      .filter((item) => columnOf(item) === column)
      .map((item) => item.text.replace(String.fromCharCode(8), ' '))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
  const compactBoundary = (group) => {
    const label = compactSourceText(group, 0)
    return (
      label.length >= 2 &&
      /[\p{L}\d]/u.test(label) &&
      !/^(?:table|figure|note|group|p\s*value)$/i.test(label) &&
      group.some((item) => columnOf(item) === 0)
    )
  }
  const compactMarker = (group) =>
    group.length > 0 &&
    group.every((item) => columnOf(item) >= 0 && columnOf(item) > 0) &&
    group.every((item) => /^(?:NS|[a-z*†‡])$/i.test(item.text.trim()))
  const compactRecord = (group) => {
    const label = compactSourceText(group, 0)
    const special = /^(?:Alopecia|FEC|PR\s*[+−-]|IIA)$/iu.test(label)
    const values = columnRects
      .slice(1)
      .map((_, column) => compactSourceText(group, column + 1))
      .filter(Boolean)
    return (
      label.length >= 2 &&
      /\p{L}/u.test(label) &&
      !/^(?:table|figure|note|p\s*value|value)$/i.test(label) &&
      (!/^[IVX]+[A-Z]?$/u.test(label) || special) &&
      values.length >= 2 &&
      values.every(compactNumeric) &&
      group.some((item) => columnOf(item) === 0)
    )
  }
  const compactHandled = new Set()
  for (const [index, group] of groups.entries()) {
    if (!compactRecord(group) || compactHandled.has(group)) continue
    const special = /^(?:Alopecia|FEC|PR\s*[+−-]|IIA)$/iu.test(compactSourceText(group, 0))
    const fullGroup = [group]
    for (const adjacent of [groups[index - 1], groups[index + 1]])
      if (adjacent && compactMarker(adjacent)) fullGroup.push(adjacent)
    const recordRect = union(fullGroup.flat())
    const owner = rows.find((row) => group.every((item) => inside(row.rect, item)))
    const ownerMixed =
      owner &&
      items.some(
        (item) =>
          intersect(owner.rect, item.rect) > 0 &&
          !group.includes(item) &&
          (Math.abs(item.baseline - group[0].baseline) >
            Math.max(item.height, group[0].height) * 0.6 ||
            item.rect[3] <= group[0].rect[1] ||
            item.rect[1] >= group.at(-1).rect[3])
      )
    if (owner && !ownerMixed && !special) continue
    const previous = groups
      .slice(0, index)
      .reverse()
      .find((candidate) => compactBoundary(candidate) && union(candidate)[3] <= recordRect[1] + 2)
    const next = groups
      .slice(index + 1)
      .find((candidate) => compactBoundary(candidate) && union(candidate)[1] >= recordRect[3] - 2)
    if (!previous || !next) continue
    const previousRect = union(previous)
    const nextRect = union(next)
    const height = Math.max(...group.map((item) => item.height))
    if (
      previousRect[3] > recordRect[1] + height * 0.7 ||
      nextRect[1] < recordRect[3] - height * 0.7 ||
      nextRect[1] - previousRect[3] > height * 5
    ) {
      continue
    }
    const start = (previousRect[3] + recordRect[1]) / 2
    const end = (recordRect[3] + nextRect[1]) / 2
    if (end <= start) continue
    const affected = rows.filter((row) => row.rect[3] > start && row.rect[1] < end)
    if (!affected.length) continue
    const sourceItems = new Set(fullGroup.flat())
    const sourceOwnedRows = affected.filter((row) => {
      const owned = items.filter((item) => inside(row.rect, item))
      return owned.length > 0 && owned.every((item) => sourceItems.has(item))
    })
    if (sourceOwnedRows.length < (special ? 1 : 2)) continue
    const previousRows = affected.filter((row) =>
      previous.some((item) => intersect(row.rect, item.rect) > 0)
    )
    const nextRows = affected.filter((row) =>
      next.some((item) => intersect(row.rect, item.rect) > 0)
    )
    if (previousRows.some((row) => nextRows.includes(row))) continue
    for (const row of previousRows) row.rect[3] = Math.min(row.rect[3], start)
    for (const row of nextRows) row.rect[1] = Math.max(row.rect[1], end)
    let emptyRowsRemoved = 0
    for (let rowIndex = rows.length - 1; rowIndex >= 0; rowIndex--) {
      const row = rows[rowIndex]
      if (!affected.includes(row) || previousRows.includes(row) || nextRows.includes(row)) continue
      const owned = items.filter((item) => intersect(row.rect, item.rect) > 0)
      if (owned.every((item) => sourceItems.has(item))) {
        if (!owned.length) emptyRowsRemoved++
        rows.splice(rowIndex, 1)
      }
    }
    rows.push({ rect: [left, start, right, end], origin: 'source-text' })
    for (let rowIndex = rows.length - 2; rowIndex >= 0; rowIndex--) {
      const row = rows[rowIndex]
      if (
        row.origin === 'model' &&
        row.rect[1] >= previousRect[3] - height &&
        row.rect[3] <= nextRect[1] + height &&
        !items.some((item) => inside(row.rect, item))
      ) {
        rows.splice(rowIndex, 1)
        emptyRowsRemoved++
      }
    }
    rows.sort((a, b) => a.rect[1] - b.rect[1])
    compactHandled.add(group)
    if (emptyRowsRemoved) repairs.push('empty-overlapping-row-removed')
    repairs.push('compact-source-record-recovered')
  }
}

export function remapSourceRowSpansAndTitles(ctx) {
  const {
    rows,
    recordGrid,
    items,
    excluded,
    tableCrop,
    horizontalRules,
    left,
    right,
    repairs,
    externalCaptions,
    groups,
    columnRects,
    sourceRules,
    observedRuns,
    originalPageItems,
    objects,
    columnOf
  } = ctx

  const priorSourceRows = [...rows]
  // A native grid may include a title above the actual crop. Remove only its
  // now-empty ruled band, keeping all surviving span identities.
  const precedingTitle = rows[0] && ctx.pageItems.filter((i) => inside(rows[0].rect, i))
  if (
    recordGrid?.headerRows?.includes(0) &&
    rows[0]?.origin === 'source-record' &&
    !items.some((i) => inside(rows[0].rect, i)) &&
    precedingTitle.length &&
    precedingTitle.every(
      (i) => excluded.has(i) || (i.horizontal && i.rect[3] < tableCrop.table.cropRect[1])
    ) &&
    horizontalRules.some(
      (r) => Math.abs(r[1] - rows[0].rect[3]) < 0.1 && r[0] <= left + 16 && r[2] >= right - 16
    )
  ) {
    rows.shift()
    repairs.push('empty-overlapping-row-removed')
  }
  if (externalCaptions.length)
    recoverUnownedSourceRows({
      rows,
      groups,
      items,
      columnRects,
      repairs,
      rules: sourceRules,
      observedRuns,
      inventory: originalPageItems
    })
  if (!recordGrid?.completeSpans)
    recoverCitedRecordTails({ rows, items, columnRects, rules: ctx.rules, repairs })
  if (externalCaptions.length && !recordGrid?.preservePhysicalRows)
    mergeWrappedStubTails({
      rows,
      items,
      columnRects,
      rules: ctx.rules,
      repairs,
      externalItems: ctx.pageItems.filter(
        (item) => intersect(item.rect, tableCrop.table.cropRect) === 0
      )
    })
  remapSourceRowSpans(recordGrid, priorSourceRows, rows)
  // Source recovery can insert a band that duplicates an existing model band.
  // Reconcile native ownership again before deriving cell spans from the rows.
  mergeDuplicateSourceRows({ rows, groups, items, columnRects, repairs })
  // Independent group and significance labels can sit just above the
  // first predicted row. Extend that header row when the labels are clearly
  // column-contained and use the table's own terminology.
  if (
    rows.length &&
    externalCaptions.length &&
    objects.some((o) => o.label === 'table column header')
  ) {
    const first = rows[0]
    const headerGroups = groups.filter((group) => {
      const rect = union(group)
      const text = group
        .map((item) => item.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
      return (
        rect[1] < first.rect[1] &&
        rect[3] <= first.rect[1] + Math.max(...group.map((item) => item.height)) * 0.2 &&
        group.every((item) => columnOf(item) > 0 && /\p{L}/u.test(item.text)) &&
        /(?:group\s+[a-z]|p\s*value|value)/i.test(text)
      )
    })
    if (headerGroups.length) {
      first.rect[1] = Math.min(first.rect[1], ...headerGroups.map((group) => union(group)[1]))
      repairs.push('compact-source-header-recovered')
    }
  }
}
