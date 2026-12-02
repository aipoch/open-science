// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import {
  nativeBoundedRecordFrame,
  nativeModelRecordCuts,
  nativeCompleteRecordLane,
  nativeLiteralBaselineGroups,
  nativeSourceFieldGroups,
  hasUniqueNativeRecordCaption
} from './record-evidence.mjs'
import { nativeRecordText, nativeRecordFrame } from './shared.mjs'
import { isAdjacentTableScript, inside } from '../../geometry.mjs'
import {
  splitNativeMeasuredFields,
  proveNativePeerScalarLeafHeader,
  proveNativePrintedHeaderAtColumns,
  proveNativeMeasuredHeaderAtColumns
} from '../../headers/native-header-grid.mjs'
import {
  joinHorizontalTableRules,
  clusterTableRulePositions,
  classifyTableRuleEdge
} from '../../../shared/table-rules.mjs'
import { nativeWholeFontOrigins } from '../../native-leaf-record-repair.mjs'

// Complete scalar peer baselines anchor a wrapped prose stub; a continuation
// without an independent scalar peer remains in that same source record.
export function recoverNativeWrappedStubScalarRecords(table, items, captions, rules) {
  const proof = nativeBoundedRecordFrame(table, items, captions, rules)
  if (!proof || proof.full.length !== 3) return
  const { frame, full, h, owned } = proof,
    seeds = nativeModelRecordCuts(table, frame)
  if (seeds.length !== 3 && seeds.length !== 4) return
  const header = owned.filter((i) => i.baseline < full[1][1]).sort((a, b) => a.rect[0] - b.rect[0]),
    body = owned.filter((i) => i.baseline > full[1][1])
  if (
    header.length !== seeds.length - 1 ||
    header.some((i) => Math.abs(i.baseline - header[0].baseline) > h * 0.2)
  )
    return
  const seedLane = (i) =>
      header.includes(i)
        ? header.indexOf(i)
        : seeds.slice(1).findIndex((x, c) => i.rect[0] >= seeds[c] && i.rect[0] < x),
    domains = seeds.slice(1).map((_, c) => {
      const g = owned.filter((i) => seedLane(i) === c)
      return [Math.min(...g.map((i) => i.rect[0])), Math.max(...g.map((i) => i.rect[2]))]
    })
  if (
    domains.some((d) => !d.every(Number.isFinite)) ||
    domains.slice(1).some((d, c) => d[0] - domains[c][1] < h * 0.2)
  )
    return
  const cuts = [frame[0], ...domains.slice(1).map((d, c) => (domains[c][1] + d[0]) / 2), frame[2]],
    lane = (i) => nativeCompleteRecordLane(i, cuts, h)
  if (
    owned.some(
      (i) =>
        lane(i) < 0 ||
        !i.rect.every(Number.isFinite) ||
        i.rect[2] <= i.rect[0] ||
        i.rect[3] <= i.rect[1]
    ) ||
    cuts.slice(1).some((_, c) => !header.some((i) => lane(i) === c))
  )
    return
  const titles = cuts.slice(1).map((_, c) => header.filter((i) => lane(i) === c))
  if (titles.some((g) => g.length !== 1 || !/\p{L}/u.test(g[0].text))) return
  const baselines = nativeLiteralBaselineGroups(
      body.filter((i) => i.height > h * 0.8),
      h
    ),
    starts = baselines.filter((g) => cuts.slice(1).every((_, c) => g.some((i) => lane(i) === c)))
  if (
    starts.length < 2 ||
    starts.length > 40 ||
    starts[0][0].baseline - Math.min(...body.map((i) => i.baseline)) > h * 0.25
  )
    return
  if (
    cuts.length === 3 &&
    starts.some(
      (g) => !/^[+−-]?\d+(?:\.\d+)?$/u.test(nativeRecordText(g.filter((i) => lane(i) === 1)))
    )
  )
    return
  if (
    cuts.length === 4 &&
    (starts.length < 8 ||
      starts.filter((g) =>
        [1, 2].every((c) =>
          /^[+−-]?\d+(?:\.\d+)?$/u.test(nativeRecordText(g.filter((i) => lane(i) === c)))
        )
      ).length < 2)
  )
    return
  const scriptParents = new Map()
  for (const i of body.filter((i) => i.height < h * 0.8)) {
    const parents = body.filter(
      (p) =>
        p !== i &&
        p.height > h * 0.8 &&
        lane(p) === lane(i) &&
        isAdjacentTableScript(i, p) &&
        Math.abs(p.baseline - i.baseline) < h * 0.7
    )
    if (parents.length !== 1) return
    scriptParents.set(i, parents[0])
  }
  const records = starts.map(() => [])
  for (const i of body) {
    const baseline = scriptParents.get(i)?.baseline ?? i.baseline,
      n = starts.findLastIndex((g) => baseline >= g[0].baseline - h * 0.25)
    if (n < 0) return
    if (
      cuts.length === 3 &&
      lane(i) === 1 &&
      Math.abs(i.baseline - starts[n][0].baseline) > h * 0.25
    )
      return
    records[n].push(i)
  }
  if (records.some((g) => cuts.slice(1).some((_, c) => !g.some((i) => lane(i) === c)))) return
  // For the comparison layout every stub itself is one native printed line.
  // This forbids choosing a new start from a wrapped first-stub continuation.
  if (
    cuts.length === 4 &&
    records.some(
      (g) =>
        new Set(g.filter((i) => lane(i) === 0 && i.height > h * 0.8).map((i) => i.baseline))
          .size !== 1
    )
  )
    return
  if (records.flat().length !== body.length || new Set(owned).size !== owned.length) return
  return {
    cuts,
    groups: [header, ...records],
    consumed: owned,
    scriptParents,
    baselineHeight: h,
    repair: 'native-wrapped-stub-scalar-records-recovered'
  }
}

export function recoverNativeSectionScalarPeers(table, items, captions, rules, runs) {
  const proof = nativeBoundedRecordFrame(table, items, captions, rules)
  if (!proof || proof.full.length < 4 || proof.full.length > 6) return
  const { frame, full, h, owned } = proof,
    header = owned.filter((i) => i.baseline < full[1][1]),
    body = owned.filter((i) => i.baseline > full[1][1]),
    primary = nativeLiteralBaselineGroups(
      body.filter((i) => i.height > h * 0.8),
      h
    ),
    fields = primary.map((g) => nativeSourceFieldGroups(g, h * 0.55)),
    scalar = /^[+−-]?\d+(?:\.\d+)?$/u,
    complete = fields
      .map((f, n) => ({ f, g: primary[n] }))
      .filter(
        ({ f }) => f.length === 6 && f.slice(1).every((g) => scalar.test(nativeRecordText(g)))
      )
  if (complete.length < 10 || complete.some(({ f }) => !nativeRecordText(f[0]).trim())) return
  const domains = Array.from({ length: 6 }, (_, c) => [
      Math.min(...complete.flatMap(({ f }) => f[c].map((i) => i.rect[0]))),
      Math.max(...complete.flatMap(({ f }) => f[c].map((i) => i.rect[2])))
    ]),
    initial = [frame[0], ...domains.slice(1).map((d, c) => (domains[c][1] + d[0]) / 2), frame[2]],
    headerFragments = header.flatMap((i) => splitNativeMeasuredFields(i, runs, h) ?? [i])
  for (const i of headerFragments) {
    const x = (i.rect[0] + i.rect[2]) / 2,
      c = initial.slice(1).findIndex((right, n) => x >= initial[n] && x < right)
    if (c < 0) return
    domains[c][0] = Math.min(domains[c][0], i.rect[0])
    domains[c][1] = Math.max(domains[c][1], i.rect[2])
  }
  if (domains.slice(1).some((d, c) => d[0] - domains[c][1] < h * 0.12)) return
  const cuts = [frame[0], ...domains.slice(1).map((d, c) => (domains[c][1] + d[0]) / 2), frame[2]],
    columns = cuts.slice(1).map((right, c) => [cuts[c], frame[1], right, frame[3]]),
    head =
      proveNativePeerScalarLeafHeader(table, items, captions, rules, runs) ??
      proveNativePrintedHeaderAtColumns(table, items, captions, rules, columns, runs)
  if (
    !head ||
    head.columns.length !== columns.length ||
    head.headerCells.some((c) => c.column + (c.colSpan ?? 1) > columns.length)
  )
    return
  const characters = (a) =>
    [
      ...a
        .map((i) => i.text)
        .join('')
        .replace(/\s/gu, '')
    ]
      .sort()
      .join('')
  if (characters(head.headerCells.flatMap((c) => c.sourceTokens)) !== characters(header)) return
  const records = primary.map(() => []),
    smallParents = new Map()
  for (const i of body.filter((i) => i.height <= h * 0.8)) {
    const parents = body.filter(
      (p) =>
        p.height > h * 0.8 &&
        isAdjacentTableScript(i, p) &&
        Math.abs(p.baseline - i.baseline) < h * 0.7
    )
    if (parents.length !== 1) return
    smallParents.set(i, parents[0])
  }
  for (const i of body) {
    const y = smallParents.get(i)?.baseline ?? i.baseline,
      ds = primary.map((g) => Math.abs(g[0].baseline - y)),
      n = ds.indexOf(Math.min(...ds))
    if (ds[n] > h * 0.25) return
    records[n].push(i)
  }
  const headerGroups = head.rows.map((_, r) =>
      head.headerCells.filter((c) => c.row === r).flatMap((c) => c.sourceTokens)
    ),
    groups = [...headerGroups, ...records],
    spans = []
  for (const [n, record] of records.entries()) {
    if (complete.some(({ g }) => g === primary[n])) {
      if (
        cuts
          .slice(1)
          .some((_, c) => !record.some((i) => nativeCompleteRecordLane(i, cuts, h) === c)) ||
        record.some((i) => nativeCompleteRecordLane(i, cuts, h) < 0)
      )
        return
    } else {
      const top = full.findLast((r) => r[1] < primary[n][0].baseline)?.[1]
      if (
        !top ||
        primary[n][0].baseline - top > h * 1.8 ||
        !/\p{L}/u.test(nativeRecordText(record)) ||
        record.some((i) => i.rect[0] < frame[0] || i.rect[2] > frame[2])
      )
        return
      spans.push({ row: headerGroups.length + n, column: 0, colSpan: 6, items: record })
    }
  }
  if (records.flat().length !== body.length || new Set(records.flat()).size !== body.length) return
  return {
    cuts,
    groups,
    spans,
    headerCells: head.headerCells,
    headerRows: headerGroups.length,
    rowRects: head.rows,
    consumed: [...head.ownedTokens, ...body],
    cropRect: head.cropRect,
    baselineHeight: h,
    scriptParents: smallParents,
    repair: 'native-section-scalar-peer-records-recovered'
  }
}

export function recoverNativePeerScalarRecords(table, items, captions, rules, runs) {
  const head = proveNativePeerScalarLeafHeader(table, items, captions, rules, runs)
  if (
    !head ||
    head.columns.length === table.structure.objects.filter((o) => o.label === 'table column').length
  )
    return
  const cuts = head.cuts,
    source = head.bodyItems,
    hs = source.map((i) => i.height).sort((a, b) => a - b),
    h = hs[hs.length >> 1],
    lane = (i) => nativeCompleteRecordLane(i, cuts, h),
    records = nativeLiteralBaselineGroups(source, h)
  if (
    records.length < 3 ||
    source.some((i) => lane(i) < 0) ||
    records.some((g) => cuts.slice(1).some((_, c) => !g.some((i) => lane(i) === c))) ||
    new Set(records.flat()).size !== source.length
  )
    return
  return {
    cuts,
    groups: [head.headerCells.flatMap((c) => c.sourceTokens), ...records],
    headerCells: head.headerCells,
    headerRows: 1,
    rowRects: head.rows,
    consumed: [...head.ownedTokens, ...head.originalBody],
    cropRect: head.cropRect,
    repair: 'native-peer-scalar-leaf-records-recovered'
  }
}

export function recoverNativePairedIntervalRecords(table, items, captions, rules) {
  const proof = nativeBoundedRecordFrame(table, items, captions, rules)
  if (!proof || proof.full.length !== 3) return
  const { frame, full, h, owned } = proof,
    cuts = nativeModelRecordCuts(table, frame),
    lane = (i) => nativeCompleteRecordLane(i, cuts, h)
  if (cuts.length !== 8) return
  const header = owned.filter((i) => i.baseline < full[1][1]),
    body = owned.filter((i) => i.baseline > full[1][1])
  if (header.some((i) => lane(i) < 0)) return
  const starts = nativeLiteralBaselineGroups(
    body.filter((i) => i.height > h * 0.8),
    h
  )
  if (
    starts.length < 4 ||
    starts.some(
      (g) =>
        !g.some((i) => lane(i) === 0) ||
        !g.some((i) => lane(i) === 1) ||
        !/\d+\s*\/\s*\d+/u.test(nativeRecordText(g.filter((i) => lane(i) === 2)))
    )
  )
    return
  const records = starts.map(() => []),
    spans = []
  for (const i of body) {
    const distances = starts.map((g) => Math.abs(g[0].baseline - i.baseline)),
      n = distances.indexOf(Math.min(...distances))
    if (distances[n] > h * 0.65) return
    records[n].push(i)
  }
  for (const [n, g] of records.entries()) {
    const crossing = g.filter((i) => lane(i) < 0)
    if (crossing.length) {
      const right = g.filter((i) => i.rect[0] >= cuts[3] - h * 0.1)
      if (
        !right.length ||
        right.some((i) => /\d/u.test(i.text)) ||
        crossing.some((i) => !right.includes(i)) ||
        !/\p{L}/u.test(nativeRecordText(right))
      )
        return
      spans.push({ row: n + 1, column: 3, colSpan: 4, items: right })
    } else if (cuts.slice(4).some((_, c) => !g.some((i) => lane(i) === c + 3))) return
  }
  if (records.flat().length !== body.length) return
  return {
    cuts,
    groups: [header, ...records],
    spans,
    consumed: owned,
    repair: 'native-paired-interval-literal-records-recovered'
  }
}

export function recoverNativeRepeatedDeviationRecords(table, items, captions, rules, runs) {
  const proof = nativeBoundedRecordFrame(table, items, captions, rules)
  if (!proof || (proof.full.length !== 4 && proof.full.length !== 5)) return
  const { frame, full, owned } = proof,
    h = Math.max(...owned.map((i) => i.height)),
    header = owned.filter((i) => i.baseline < full[1][1]),
    bodyStart = full.length === 5 ? 2 : 1,
    body = owned.filter(
      (i) => i.baseline > full[bodyStart][1] && i.rect[3] < full[bodyStart + 1][1]
    ),
    prefix =
      full.length === 5
        ? owned.filter((i) => i.baseline > full[1][1] && i.rect[3] < full[2][1])
        : [],
    summary = owned.filter((i) => i.baseline > full[bodyStart + 1][1])
  const topHeader = nativeLiteralBaselineGroups(
    header.filter((i) => i.height > h * 0.8),
    h
  )[0]
  if (!topHeader || topHeader.length < 4) return
  const sorted = [...topHeader].sort((a, b) => a.rect[0] - b.rect[0]),
    stubLeft = sorted[1].rect[0]
  const labels = body.filter((i) => i.rect[2] < stubLeft),
    source = body.filter((i) => i.rect[0] >= stubLeft - 0.05)
  if (labels.length < 2 || labels.some((i) => !/\p{L}/u.test(i.text))) return
  const anchors = nativeLiteralBaselineGroups(
    source.filter((i) => i.height > h * 0.8),
    h
  )
  const primaryFields = anchors.map((g) => nativeSourceFieldGroups(g, h * 0.12))
  const leaves = primaryFields[0]?.length
  if (
    !leaves ||
    leaves < 5 ||
    leaves > 13 ||
    (leaves - 1) % 2 ||
    primaryFields.some(
      (g) =>
        g.length !== leaves ||
        !/\p{L}/u.test(nativeRecordText(g[0])) ||
        g.slice(1).some((f) => !/^\d+\.\d+$/u.test(nativeRecordText(f)))
    )
  )
    return
  const records = anchors.map(() => [])
  for (const i of source) {
    const distances = anchors.map((g) => Math.abs(g[0].baseline - i.baseline)),
      n = distances.indexOf(Math.min(...distances))
    if (distances[n] > h * 0.65) return
    records[n].push(i)
  }
  const fields = records.map((g) => nativeSourceFieldGroups(g, h * 0.12))
  if (
    fields.some(
      (g) =>
        g.length !== leaves ||
        g
          .slice(1)
          .some(
            (f) =>
              !/^\d+\.\d+\s*±\d+\.\d+\s*[∗*†]*$/u.test(nativeRecordText(f, { baselineHeight: h }))
          )
    )
  )
    return
  const perGroup = records.length / labels.length
  if (!Number.isInteger(perGroup) || perGroup < 3 || perGroup > 12 || perGroup % 2 !== 1) return
  const pattern = fields.slice(0, perGroup).map((g) => nativeRecordText(g[0]))
  if (
    new Set(pattern).size !== perGroup ||
    fields.some((g, n) => nativeRecordText(g[0]) !== pattern[n % perGroup])
  )
    return
  const orderedLabels = labels.toSorted((a, b) => a.baseline - b.baseline)
  if (
    orderedLabels.some(
      (i, n) => Math.abs(i.baseline - anchors[n * perGroup + (perGroup >> 1)][0].baseline) > h * 0.1
    )
  )
    return
  const summaryFields = nativeSourceFieldGroups(summary, h * 0.4)
  if (
    summaryFields.length !== leaves ||
    !/\p{L}/u.test(nativeRecordText(summaryFields[0])) ||
    summaryFields.slice(1).some((g) => !/^\d+\.\d+$/u.test(nativeRecordText(g)))
  )
    return
  const domains = [
    [Math.min(...labels.map((i) => i.rect[0])), Math.max(...labels.map((i) => i.rect[2]))],
    ...fields[0].map((_, c) => [
      Math.min(...fields.flatMap((g) => g[c].map((i) => i.rect[0]))),
      Math.max(...fields.flatMap((g) => g[c].map((i) => i.rect[2])))
    ])
  ]
  const prefixRecords = nativeLiteralBaselineGroups(prefix, h),
    prefixFields = prefixRecords.map((g) => nativeSourceFieldGroups(g, h * 0.12))
  if (
    prefix.length &&
    (prefixRecords.length < 2 ||
      prefixFields.some(
        (g) =>
          g.length !== leaves ||
          !/\p{L}/u.test(nativeRecordText(g[0])) ||
          g.slice(1).some((f) => !/^(?:\d+\.\d+|[−–—-])$/u.test(nativeRecordText(f)))
      ))
  )
    return
  if (prefix.length) {
    for (let c = 0; c < 2; c++) {
      domains[c][0] = Math.min(domains[c][0], sorted[c].rect[0])
      domains[c][1] = Math.max(domains[c][1], sorted[c].rect[2])
    }
  }
  for (let c = 1; c < leaves; c++) {
    domains[c + 1][0] = Math.min(domains[c + 1][0], ...summaryFields[c].map((i) => i.rect[0]))
    domains[c + 1][1] = Math.max(domains[c + 1][1], ...summaryFields[c].map((i) => i.rect[2]))
    if (prefix.length) {
      domains[c + 1][0] = Math.min(
        domains[c + 1][0],
        ...prefixFields.flatMap((g) => g[c].map((i) => i.rect[0]))
      )
      domains[c + 1][1] = Math.max(
        domains[c + 1][1],
        ...prefixFields.flatMap((g) => g[c].map((i) => i.rect[2]))
      )
    }
  }
  if (domains.slice(1).some((d, c) => d[0] - domains[c][1] < h * 0.1)) return
  const cuts = [frame[0], ...domains.slice(1).map((d, c) => (domains[c][1] + d[0]) / 2), frame[2]],
    columns = cuts.slice(1).map((x, c) => [cuts[c], frame[1], x, frame[3]]),
    headerProof = proveNativePrintedHeaderAtColumns(table, items, captions, rules, columns, runs)
  if (!headerProof || headerProof.rows.length !== 2) return
  const offset = headerProof.rows.length,
    spans = []
  for (const [n, g] of prefixFields.entries()) {
    if (
      g[0].some((i) => i.rect[0] < cuts[0] || i.rect[2] > cuts[2]) ||
      g
        .slice(1)
        .some((field, c) => field.some((i) => nativeCompleteRecordLane(i, cuts, h) !== c + 2))
    )
      return
    spans.push({ row: offset + n, column: 0, colSpan: 2, items: g[0] })
  }
  for (const [n, i] of orderedLabels.entries()) {
    records[n * perGroup + (perGroup >> 1)].push(i)
    spans.push({
      row: offset + prefixRecords.length + n * perGroup,
      column: 0,
      rowSpan: perGroup,
      colSpan: 1,
      items: [i]
    })
  }
  spans.push({
    row: offset + prefixRecords.length + records.length,
    column: 0,
    colSpan: 2,
    items: summaryFields[0]
  })
  const groups = [
    ...headerProof.rows.map((_, r) =>
      headerProof.headerCells.filter((c) => c.row === r).flatMap((c) => c.sourceTokens)
    ),
    ...prefixRecords,
    ...records,
    summary
  ]
  if (new Set(groups.flat()).size !== owned.length || groups.flat().length !== owned.length) return
  return {
    cuts,
    groups,
    headerCells: headerProof.headerCells,
    headerRows: offset,
    rowRects: headerProof.rows,
    spans,
    consumed: owned,
    cropRect: frame,
    baselineHeight: h,
    repair: 'native-repeated-deviation-source-records-recovered'
  }
}

// Repeated literal estimator+[lower,upper] atoms and integer peers prove
// their lanes independently of detector cuts through a decimal or bracket.
export function recoverNativeEstimatorIntervalRecords(table, items, captions, rules, runs) {
  const proof = nativeBoundedRecordFrame(table, items, captions, rules)
  if (!proof || proof.full.length !== 3) return
  const { frame, full, owned } = proof,
    h = Math.max(...owned.map((i) => i.height)),
    header = owned.filter((i) => i.baseline < full[1][1]),
    body = owned.filter((i) => i.baseline > full[1][1]),
    records = nativeLiteralBaselineGroups(body, h),
    fields = records.map((g) => nativeSourceFieldGroups(g, h * 0.55))
  const atom = /^[+−-]?\d+(?:\.\d+)?\s*\[\s*[+−-]?\d+(?:\.\d+)?\s*,\s*[+−-]?\d+(?:\.\d+)?\s*\]$/u
  const kind = (g) =>
    atom.test(nativeRecordText(g))
      ? 'interval'
      : /^\d+$/u.test(nativeRecordText(g))
        ? 'count'
        : /^[−–—-]$/u.test(nativeRecordText(g))
          ? 'missing'
          : undefined
  const n = fields[0]?.length
  if (
    records.length < 4 ||
    records.length > 30 ||
    !n ||
    n < 5 ||
    n > 13 ||
    fields.some((g) => g.length !== n || !/\p{L}/u.test(nativeRecordText(g[0])))
  )
    return
  const pattern = fields[0].slice(1).map(kind)
  if (
    pattern.includes(undefined) ||
    pattern.filter((k) => k === 'interval').length < 2 ||
    !pattern.includes('count') ||
    fields.some((g) =>
      g
        .slice(1)
        .some(
          (f, c) => kind(f) !== pattern[c] && !(kind(f) === 'missing' && pattern[c] === 'interval')
        )
    ) ||
    pattern.some(
      (k, c) => k === 'interval' && fields.filter((g) => kind(g[c + 1]) === 'interval').length < 3
    )
  )
    return
  const domains = fields[0].map((_, c) => [
    Math.min(...fields.flatMap((g) => g[c].map((i) => i.rect[0]))),
    Math.max(...fields.flatMap((g) => g[c].map((i) => i.rect[2])))
  ])
  const bands = nativeLiteralBaselineGroups(header, h)
  if (bands.length !== 2) return
  for (const g of bands.flatMap((g) => nativeSourceFieldGroups(g, h * 0.55))) {
    const matches = domains
      .map((d, c) => ({ d, c }))
      .filter(
        ({ d }) =>
          Math.min(...g.map((i) => i.rect[0])) <= d[1] + 0.05 &&
          Math.max(...g.map((i) => i.rect[2])) >= d[0] - 0.05
      )
    if (matches.length !== 1) return
    const d = matches[0].d
    d[0] = Math.min(d[0], ...g.map((i) => i.rect[0]))
    d[1] = Math.max(d[1], ...g.map((i) => i.rect[2]))
  }
  if (domains.slice(1).some((d, c) => d[0] - domains[c][1] < h * 0.2)) return
  const cuts = [frame[0], ...domains.slice(1).map((d, c) => (domains[c][1] + d[0]) / 2), frame[2]],
    columns = cuts.slice(1).map((x, c) => [cuts[c], frame[1], x, frame[3]]),
    headerProof = proveNativePrintedHeaderAtColumns(table, items, captions, rules, columns, runs)
  if (!headerProof || headerProof.rows.length !== 2) return
  const groups = [
    ...headerProof.rows.map((_, r) =>
      headerProof.headerCells.filter((c) => c.row === r).flatMap((c) => c.sourceTokens)
    ),
    ...records
  ]
  if (
    new Set(groups.flat()).size !== owned.length ||
    groups.flat().length !== owned.length ||
    body.some((i) => nativeCompleteRecordLane(i, cuts, h) < 0)
  )
    return
  return {
    cuts,
    groups,
    headerCells: headerProof.headerCells,
    headerRows: 2,
    rowRects: headerProof.rows,
    consumed: owned,
    cropRect: frame,
    repair: 'native-estimator-interval-fields-recovered'
  }
}

// Integer stubs, literal scientific fields, a native header divider and every
// complete peer baseline prove records independently of predicted empty rows.
export function recoverNativeScientificBaselineRecords(table, items, captions, rules) {
  const proof = nativeRecordFrame(table, items, rules, 0.8, 1.25)
  if (!proof || proof.full.length !== 3) return
  const { frame, full, h, owned } = proof,
    cuts = nativeModelRecordCuts(table, frame)
  if (cuts.length < 7 || cuts.length > 13 || !hasUniqueNativeRecordCaption(captions, frame, h))
    return
  const header = owned.filter((i) => i.baseline < full[1][1]),
    body = owned.filter((i) => i.baseline > full[1][1])
  const lane = (i) => nativeCompleteRecordLane(i, cuts, h)
  if (
    owned.some((i) => lane(i) < 0) ||
    nativeRecordText(header.filter((i) => lane(i) === 0)) !== '1/h' ||
    nativeRecordText(header.filter((i) => lane(i) === 1)) !== 'M'
  )
    return
  if (
    cuts
      .slice(3)
      .some(
        (_, c) =>
          !/^n\s*=\s*\d[\d,]*$/u.test(nativeRecordText(header.filter((i) => lane(i) === c + 2)))
      )
  )
    return
  const anchors = body
    .filter((i) => lane(i) === 0 && i.height > h * 0.8 && /^\d+$/u.test(i.text))
    .sort((a, b) => a.baseline - b.baseline)
  if (
    anchors.length < 4 ||
    anchors.length > 30 ||
    anchors.some((i, n) => n && i.baseline - anchors[n - 1].baseline < h)
  )
    return
  const records = anchors.map(() => [])
  for (const i of body) {
    const distances = anchors.map((a) => Math.abs(i.baseline - a.baseline)),
      index = distances.indexOf(Math.min(...distances))
    if (distances[index] > h * 0.75) return
    records[index].push(i)
  }
  const scientific = /^[−+-]?\d+(?:\.\d+)?\s*×\s*10[−+-]?\d+$/u
  for (const record of records) {
    const fields = cuts
      .slice(1)
      .map((_, c) => nativeRecordText(record.filter((i) => lane(i) === c)))
    if (
      !/^\d+$/u.test(fields[0]) ||
      !/^\d[\d,]*$/u.test(fields[1]) ||
      fields.slice(2).some((s) => !scientific.test(s) && !/^[–—−-]$/u.test(s))
    )
      return
  }
  if (records.flat().length !== body.length || new Set(owned).size !== owned.length) return
  return {
    cuts,
    groups: [header, ...records],
    consumed: owned,
    repair: 'native-scientific-baseline-records-recovered'
  }
}

// Printed E/F witnesses and all native scalar fields prove alternating records.
// Shared printed stubs and right-hand values own the same physical pair only;
// measured TJ gaps authorize the fused model/marker and deviation splits.
export function recoverNativePairedScalarRecords(table, items, captions, rules, runs) {
  if (table.structure.objects.filter((o) => o.label === 'table column').length !== 14) return
  const crop = table.cropRect,
    near = items.filter((i) => i.horizontal && inside(crop, i) && i.text.trim()),
    h = near.map((i) => i.height).sort((a, b) => a - b)[near.length >> 1]
  if (!(h > 0)) return
  const full = joinHorizontalTableRules(rules)
    .filter(
      (r) =>
        r[1] >= crop[1] - h &&
        r[1] <= crop[3] + h &&
        Math.abs(r[0] - crop[0]) < h * 1.25 &&
        Math.abs(r[2] - crop[2]) < h * 1.25 &&
        r[2] - r[0] > (crop[2] - crop[0]) * 0.9
    )
    .sort((a, b) => a[1] - b[1])
  if (
    full.length !== 2 ||
    Math.abs(full[0][0] - full[1][0]) > 0.02 ||
    Math.abs(full[0][2] - full[1][2]) > 0.02
  )
    return
  const frame = [full[0][0], full[0][1], full[0][2], full[1][1]]
  if (!hasUniqueNativeRecordCaption(captions, frame, h)) return
  const owned = items.filter(
    (i) =>
      i.text.trim() &&
      i.horizontal &&
      i.rect[0] >= frame[0] - h * 0.02 &&
      i.rect[2] <= frame[2] + h * 0.02 &&
      i.baseline > frame[1] &&
      i.baseline < frame[3]
  )
  if (items.some((i) => i.text.trim() && !i.horizontal && inside(frame, i))) return
  const split = owned.flatMap((i) => splitNativeMeasuredFields(i, runs, h) ?? [i]),
    markers = split
      .filter((i) => /^[EF]$/u.test(i.text) && i.rect[0] < frame[0] + (frame[2] - frame[0]) * 0.2)
      .sort((a, b) => a.baseline - b.baseline)
  if (
    markers.length < 8 ||
    markers.length % 2 ||
    markers.some(
      (i, n) =>
        i.text !== (n % 2 ? 'F' : 'E') ||
        Math.abs(i.rect[0] - markers[0].rect[0]) > h * 0.1 ||
        (n % 2 &&
          (i.baseline - markers[n - 1].baseline < h ||
            i.baseline - markers[n - 1].baseline > h * 1.3))
    )
  )
    return
  const header = split.filter((i) => i.baseline < markers[0].baseline - h),
    fields = nativeSourceFieldGroups(header, h * 0.3)
  if (
    fields.length !== 13 ||
    nativeRecordText(fields[0]) !== 'Model' ||
    nativeRecordText(fields[1]) !== 'Params.' ||
    fields.some((g) => g.some((i) => Math.abs(i.baseline - header[0].baseline) > h * 0.15))
  )
    return
  const body = split.filter((i) => !header.includes(i)),
    markerLeft = Math.min(...markers.map((i) => i.rect[0])),
    markerRight = Math.max(...markers.map((i) => i.rect[2]))
  const names = body.filter((i) => i.rect[2] < markerLeft && /\p{L}/u.test(i.text)),
    parameters = body.filter((i) => i.rect[0] > markerRight && /^\d+(?:\.\d+)?[kM]$/u.test(i.text))
  if (names.length !== markers.length / 2 || parameters.length !== names.length) return
  let cuts = [
    frame[0],
    (Math.max(...names.map((i) => i.rect[2])) + markerLeft) / 2,
    (markerRight + Math.min(...parameters.map((i) => i.rect[0]))) / 2,
    ...fields
      .slice(2)
      .map(
        (g, n) =>
          (Math.max(...fields[n + 1].map((i) => i.rect[2])) +
            Math.min(...g.map((i) => i.rect[0]))) /
          2
      ),
    frame[2]
  ]
  if (cuts.length !== 15 || cuts.some((x, n) => n && x <= cuts[n - 1])) return
  const domains = cuts.slice(1).map((_, c) => {
    const group = split.filter((i) => {
      const x = (i.rect[0] + i.rect[2]) / 2
      return x >= cuts[c] && x < cuts[c + 1]
    })
    return [Math.min(...group.map((i) => i.rect[0])), Math.max(...group.map((i) => i.rect[2]))]
  })
  if (
    domains.some((d) => !d.every(Number.isFinite)) ||
    domains.slice(1).some((d, c) => {
      if (d[0] > domains[c][1] + h * 0.02) return false
      // A literal trailing source space can end exactly at the next field's
      // first glyph. Do not shrink its recorded geometry or estimate advances.
      // Other complete peer records and both printed headers prove this gutter.
      if (Math.abs(d[0] - domains[c][1]) > h * 0.001) return true
      const border = split.filter(
        (i) =>
          Math.abs(i.rect[2] - domains[c][1]) < h * 0.001 &&
          (i.rect[0] + i.rect[2]) / 2 >= cuts[c] &&
          (i.rect[0] + i.rect[2]) / 2 < cuts[c + 1]
      )
      return !border.length || border.some((i) => !/\s$/u.test(i.text))
    })
  )
    return
  cuts = [frame[0], ...domains.slice(1).map((d, c) => (domains[c][1] + d[0]) / 2), frame[2]]
  const lane = (i) => nativeCompleteRecordLane(i, cuts, h)
  if (body.some((i) => lane(i) < 0)) return
  const groups = markers.map(() => []),
    spans = []
  for (const i of body) {
    const c = lane(i),
      distances = markers.map((m) => Math.abs(i.baseline - m.baseline)),
      nearest = distances.indexOf(Math.min(...distances)),
      pair = nearest - (nearest % 2)
    if (distances[nearest] > h * 0.7) return
    groups[c === 0 || c === 2 || c >= 11 ? pair : nearest].push(i)
  }
  const scalar = /^[−+-]?\d+(?:\.\d+)?(?:\s*±\s*\d+(?:\.\d+)?)?(?:†)?$|^[–—-]$/u
  for (let n = 0; n < groups.length; n++) {
    const values = cuts.slice(1).map((_, c) => groups[n].filter((i) => lane(i) === c))
    if (
      nativeRecordText(values[1]) !== markers[n].text ||
      values.slice(3, 11).some((g) => !scalar.test(nativeRecordText(g)))
    )
      return
    if (n % 2) {
      if (values[0].length || values[2].length || values.slice(11).some((g) => g.length)) return
    } else {
      if (
        !/\p{L}/u.test(nativeRecordText(values[0])) ||
        !/^\d+(?:\.\d+)?[kM]$/u.test(nativeRecordText(values[2])) ||
        values.slice(11).some((g) => !scalar.test(nativeRecordText(g)))
      )
        return
      for (const c of [0, 2, 11, 12, 13])
        spans.push({ row: n + 1, column: c, rowSpan: 2, colSpan: 1, items: values[c] })
    }
  }
  const columns = cuts.slice(1).map((right, c) => [cuts[c], frame[1], right, frame[3]]),
    head = proveNativeMeasuredHeaderAtColumns(table, items, captions, rules, runs, columns, [1])
  if (!head || groups.flat().length !== body.length || new Set(groups.flat()).size !== body.length)
    return
  return {
    cuts,
    groups: [head.headerCells.flatMap((c) => c.sourceTokens), ...groups],
    spans,
    headerCells: head.headerCells,
    headerRows: 1,
    rowRects: head.rows,
    consumed: owned,
    repair: 'native-paired-scalar-source-records-recovered'
  }
}

// Closed repeated posterior faces contain three complete scalar records plus
// literal section/prior/summary lines. Those prose lines cross measured leaf
// gutters and are kept as full-width cells, without inherited group semantics.
export function recoverNativePosteriorSectionRecords(table, items, captions, rules, runs) {
  const proof = nativeRecordFrame(table, items, rules, 0.8, 1.25)
  if (
    !proof ||
    proof.full.length !== 5 ||
    table.structure.objects.filter((o) => o.label === 'table column').length !== 9
  )
    return
  const { frame, full, owned } = proof,
    model = owned.find((i) => i.text === 'Model'),
    h = model?.height
  if (!(h > 0) || !hasUniqueNativeRecordCaption(captions, frame, h * 3)) return
  const header = owned.filter((i) => i.baseline < full[1][1]),
    originalBody = owned.filter((i) => i.baseline > full[1][1]),
    body = originalBody.flatMap((i) => splitNativeMeasuredFields(i, runs, h) ?? [i])
  const anchorTokens = body.filter((i) => i.height > h * 0.8 && i.rect[0] < frame[0] + h * 0.4),
    anchors = []
  for (const i of anchorTokens.slice().sort((a, b) => a.baseline - b.baseline))
    if (!anchors.some((y) => Math.abs(y - i.baseline) < h * 0.15)) anchors.push(i.baseline)
  if (anchors.length !== 21) return
  const records = anchors.map(() => [])
  for (const i of body) {
    let nearest = anchors
      .map((y) => Math.abs(y - i.baseline))
      .indexOf(Math.min(...anchors.map((y) => Math.abs(y - i.baseline))))
    if (i.text === '√') {
      const bars = rules.filter(
        (r) =>
          r[1] === r[3] &&
          Math.abs(r[0] - i.rect[2]) < h * 0.05 &&
          Math.abs(r[1] - i.baseline) < h * 0.1 &&
          r[2] - r[0] < h * 1.2
      )
      const following = anchors.findIndex((y) => y - i.baseline > h * 0.7 && y - i.baseline < h)
      if (
        bars.length !== 1 ||
        following < 0 ||
        !body.some(
          (a) =>
            Math.abs(a.baseline - anchors[following]) < h * 0.1 &&
            Math.abs(a.rect[0] - bars[0][0]) < h * 0.05 &&
            Math.abs(a.rect[2] - bars[0][2]) < h * 0.2
        )
      )
        return
      nearest = following
    } else if (Math.abs(i.baseline - anchors[nearest]) > h * 0.65) return
    records[nearest].push(
      i.text === '√' ? { ...i, baseline: anchors[nearest], sourceToken: i.sourceToken ?? i } : i
    )
  }
  const scalarRows = [],
    primaryFields = [],
    spans = []
  const scalar = /^[−+-]?\d+(?:\.\d+)?(?:\s*±\s*\d+(?:\.\d+)?)?$|^[–—-]$/u
  for (let section = 0; section < 3; section++) {
    const start = section * 7,
      faceTop = full[section + 1][1],
      faceBottom = full[section + 2][1]
    if (
      records
        .slice(start, start + 7)
        .flat()
        .some((i) => i.baseline < faceTop || i.baseline > faceBottom)
    )
      return
    const label = nativeRecordText(records[start]),
      singular = nativeRecordText(records[start + 1]),
      minimal = nativeRecordText(records[start + 2]),
      summary = nativeRecordText(records[start + 6])
    if (
      !/^[A-Z]{2,5}\s+\p{L}[\p{L}\d+−()\s,]*;.*=\s*\d/u.test(label) ||
      !/: priors for singular:/u.test(singular) ||
      !/: priors for minimal:/u.test(minimal) ||
      !/^ln.*: free, fixed/u.test(summary) ||
      (summary.match(/±/gu) ?? []).length !== 2
    )
      return
    for (const n of [start, start + 1, start + 2, start + 6])
      spans.push({ row: n + 1, column: 0, colSpan: 9, items: records[n] })
    for (let n = start + 3; n < start + 6; n++) {
      const normal = records[n].filter(
          (i) => i.height > h * 0.8 && Math.abs(i.baseline - anchors[n]) < h * 0.15
        ),
        stubRight = nativeModelRecordCuts(table, frame)[1]
      const fields = [
        normal.filter((i) => i.rect[2] < stubRight),
        ...nativeSourceFieldGroups(
          normal.filter((i) => i.rect[0] >= stubRight),
          h * 0.35
        )
      ]
      if (
        fields.length !== 9 ||
        !/^\p{L}(?:,\s*\p{L})?$/u.test(nativeRecordText(fields[0])) ||
        fields.slice(1).some((g) => !scalar.test(nativeRecordText(g)))
      )
        return
      scalarRows.push(n)
      primaryFields.push(fields)
    }
  }
  const fields = primaryFields.map((primary, n) => {
    const groups = primary.map(() => [])
    for (const i of records[scalarRows[n]]) {
      const c = primary.findLastIndex(
        (g) => i.rect[0] >= Math.min(...g.map((a) => a.rect[0])) - h * 0.02
      )
      if (
        c < 0 ||
        (c < 8 && i.rect[2] > Math.min(...primary[c + 1].map((a) => a.rect[0])) - h * 0.01)
      )
        return
      groups[c].push(i)
    }
    return groups
  })
  if (fields.some((g) => !g)) return
  const initial = nativeModelRecordCuts(table, frame),
    headFields = initial
      .slice(1)
      .map((_, c) =>
        header.filter(
          (i) =>
            (i.rect[0] + i.rect[2]) / 2 >= initial[c] &&
            (i.rect[0] + i.rect[2]) / 2 < initial[c + 1]
        )
      )
  const domains = initial
    .slice(1)
    .map((_, c) => [
      Math.min(
        ...headFields[c].map((i) => i.rect[0]),
        ...fields.flatMap((g) => g[c].map((i) => i.rect[0]))
      ),
      Math.max(
        ...headFields[c].map((i) => i.rect[2]),
        ...fields.flatMap((g) => g[c].map((i) => i.rect[2]))
      )
    ])
  if (
    headFields.some((g) => !g.length) ||
    domains.slice(1).some((d, c) => d[0] <= domains[c][1] + h * 0.01)
  )
    return
  const cuts = [
    frame[0] - h * 0.01,
    ...domains.slice(1).map((d, c) => (domains[c][1] + d[0]) / 2),
    frame[2] + h * 0.01
  ]
  if (
    header.some((i) => nativeCompleteRecordLane(i, cuts, h) < 0) ||
    fields.flat(2).some((i) => nativeCompleteRecordLane(i, cuts, h) < 0) ||
    records.flat().length !== body.length ||
    new Set(records.flat()).size !== body.length
  )
    return
  return {
    cuts,
    groups: [header, ...records],
    spans,
    consumed: owned,
    repair: 'native-posterior-section-records-recovered'
  }
}

export function recoverNativePairedPrecisionColumns(table, items, captions, rules) {
  if (table.columnCount !== 10 || table.rowCount < 10) return
  const proof = nativeBoundedRecordFrame(table, items, captions, rules)
  if (!proof) return
  const { frame, full, h, owned } = proof
  if (
    full.length !== 5 ||
    full[1][1] - full[0][1] >= h * 0.4 ||
    full[4][1] - full[3][1] >= h * 0.4 ||
    nativeWholeFontOrigins(owned)?.length !== owned.length
  )
    return
  const rails = rules.filter(
    (r) => r[0] === r[2] && r[0] > frame[0] && r[0] < frame[2] && r[1] < frame[3] && r[3] > frame[1]
  )
  const walls = clusterTableRulePositions(rails.map((r) => r[0]))
  if (
    walls.length !== 2 ||
    walls.some(
      (x) => classifyTableRuleEdge(rails, 0, x, full[1][1] + h * 0.25, full[3][1] - h * 0.25) !== 1
    )
  )
    return
  const headlines = owned.filter((item) => item.rect[3] < full[2][1])
  const first = Math.min(...headlines.map((item) => item.baseline))
  const parents = headlines
    .filter((item) => Math.abs(item.baseline - first) < 0.05)
    .sort((a, b) => a.rect[0] - b.rect[0])
  const leaves = headlines.filter((item) => !parents.includes(item))
  if (
    parents.length !== 2 ||
    !leaves.length ||
    parents.some(
      (item, i) =>
        !/\p{L}/u.test(item.text) ||
        item.rect[0] <= walls[i] ||
        item.rect[2] >= (walls[i + 1] ?? frame[2]) ||
        Math.abs((item.rect[0] + item.rect[2] - walls[i] - (walls[i + 1] ?? frame[2])) / 2) >
          h * 0.3
    )
  )
    return
  const values = owned
    .filter((item) => !headlines.includes(item))
    .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])
  if (!values.length || values.some((item) => !/^\d+(?:\.\d+)?$/u.test(item.text))) return
  const rows = []
  for (const item of values) {
    const row = rows.at(-1)
    if (row && Math.abs(row[0].baseline - item.baseline) < 0.05) row.push(item)
    else rows.push([item])
  }
  if (rows.length !== table.rowCount || rows.some((r) => r.length < 7)) return
  for (const row of rows) row.sort((a, b) => a.rect[0] - b.rect[0])
  const lanes = []
  for (const item of [...values].sort((a, b) => a.rect[2] - b.rect[2])) {
    const lane = lanes.at(-1)
    if (lane && Math.abs(lane[0].rect[2] - item.rect[2]) < 0.05) lane.push(item)
    else lanes.push([item])
  }
  if (lanes.length !== 11 || lanes.some((lane) => lane.length < 3)) return
  const gaps = lanes
    .slice(0, -1)
    .map((lane, i) => [
      Math.max(...lane.map((item) => item.rect[2])),
      Math.min(...lanes[i + 1].map((item) => item.rect[0]))
    ])
  if (gaps.some(([left, right]) => right - left < h * 0.12)) return
  const cuts = [frame[0], ...gaps.map(([left, right]) => (left + right) / 2), frame[2]]
  for (const [index, column] of [1, 6].entries()) {
    const [left, right] = gaps[column - 1]
    if (walls[index] <= left || walls[index] >= right) return
    cuts[column] = walls[index]
  }
  const columnOf = (item) =>
    cuts.findIndex((x, i) => i && item.rect[0] >= cuts[i - 1] && item.rect[2] <= x) - 1
  const leafColumns = new Set(leaves.map(columnOf))
  if (
    leafColumns.size !== 11 ||
    leafColumns.has(-2) ||
    rows.some(
      (row, i) =>
        columnOf(row[0]) !== 0 ||
        !/^\d+$/u.test(row[0].text) ||
        (i > 0 && Number(row[0].text) !== Number(rows[i - 1][0].text) + 1) ||
        new Set(row.map(columnOf)).size !== row.length
    )
  )
    return
  return {
    cuts,
    groups: [parents, leaves, ...rows],
    spans: parents.map((item, i) => ({ row: 0, column: i * 5 + 1, rowSpan: 1, colSpan: 5, item })),
    consumed: owned,
    headerRows: 2,
    baselineHeight: h,
    repair: 'native-paired-precision-columns-recovered'
  }
}

export function recoverNativeDenseDeviationRecords(table, items, rules) {
  const proof = nativeRecordFrame(table, items, rules)
  if (!proof) return
  const { frame, full, h, owned } = proof
  const header = owned.filter((i) => i.rect[3] < full[1][1]).sort((a, b) => a.rect[0] - b.rect[0])
  if (
    header.length !== 6 ||
    header[0].text !== 'Dataset' ||
    header[1].text !== 'Method' ||
    header.some((i) => Math.abs(i.baseline - header[0].baseline) > h * 0.1)
  )
    return
  const stubCut = (header[0].rect[2] + header[1].rect[0]) / 2
  const stubs = owned.filter((i) => i.rect[2] < stubCut && i.rect[1] > full[1][1])
  const source = owned
    .filter((i) => !header.includes(i) && !stubs.includes(i))
    .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])
  const groups = []
  for (const item of source) {
    const last = groups.at(-1)
    if (last && Math.abs(item.baseline - last[0].baseline) < h * 0.12) last.push(item)
    else groups.push([item])
  }
  if (
    groups.length < 6 ||
    groups.some((g) =>
      g.some((i) => i.baseline !== g[0].baseline && Math.abs(i.baseline - g[0].baseline) > h * 0.12)
    )
  )
    return
  const firstMetric = Math.min(
    ...groups
      .flat()
      .filter((i) => /%/u.test(i.text))
      .map((i) => i.rect[0])
  )
  if (!Number.isFinite(firstMetric)) return
  const methodRight = Math.max(
    ...groups
      .flat()
      .filter((i) => i.rect[2] < firstMetric && /[A-Za-z]/u.test(i.text))
      .map((i) => i.rect[2])
  )
  const metricCuts = header.slice(2, 5).map((i, n) => (i.rect[2] + header[n + 3].rect[0]) / 2)
  const cuts = [frame[0], stubCut, (methodRight + firstMetric) / 2, ...metricCuts, frame[2]]
  for (const g of groups) {
    const lanes = cuts
      .slice(1)
      .map((x, c) => g.filter((i) => i.rect[0] >= cuts[c] && i.rect[2] <= x))
    if (
      lanes.flat().length !== g.length ||
      lanes[0].length ||
      !lanes[1].length ||
      !/^[\p{L}\d -]+$/u.test(nativeRecordText(lanes[1]))
    )
      return
    if (
      lanes
        .slice(2)
        .some((l) => !/^\d+(?:\.\d+)?%\s*±\s*\d+(?:\.\d+)?%\s*[•◦]?$/u.test(nativeRecordText(l)))
    )
      return
  }
  const spans = []
  for (let f = 1; f < full.length - 1; f++) {
    const records = groups
      .map((g, n) => ({ g, n }))
      .filter(({ g }) => g[0].baseline > full[f][1] && g[0].baseline < full[f + 1][1])
    const label = stubs.filter((i) => i.rect[1] > full[f][1] && i.rect[3] < full[f + 1][1])
    if (records.length < 2 || !label.length || records.some(({ n }, k) => n !== records[0].n + k))
      return
    spans.push({
      row: records[0].n + 1,
      column: 0,
      rowSpan: records.length,
      colSpan: 1,
      items: label
    })
  }
  if (spans.flatMap((s) => s.items).length !== stubs.length) return
  return {
    cuts,
    groups: [header, ...groups],
    spans,
    consumed: owned,
    cropRect: [
      Math.min(table.cropRect[0], frame[0] - 0.5),
      table.cropRect[1],
      Math.max(table.cropRect[2], frame[2] + 0.5),
      table.cropRect[3]
    ],
    repair: 'native-dense-deviation-records-recovered'
  }
}

export function recoverNativeClosedScalarFaces(table, items, rules) {
  const proof = nativeRecordFrame(table, items, rules)
  if (!proof) return
  const { frame, h, owned } = proof
  const vertical = rules.filter(
    (r) =>
      r[0] === r[2] &&
      r[0] >= frame[0] - 0.5 &&
      r[0] <= frame[2] + 0.5 &&
      r[1] >= frame[1] - 1 &&
      r[3] <= frame[3] + 1
  )
  const cuts = clusterTableRulePositions(vertical.map((r) => r[0]))
  if (cuts.length < 3 || Math.abs(cuts[0] - frame[0]) > 1 || Math.abs(cuts.at(-1) - frame[2]) > 1)
    return
  if (cuts.some((x) => classifyTableRuleEdge(vertical, 0, x, frame[1], frame[3]) !== 1)) return
  const horizontal = joinHorizontalTableRules(rules),
    ys = clusterTableRulePositions(
      horizontal
        .filter(
          (r) =>
            r[0] >= frame[0] - 1 && r[2] <= frame[2] + 1 && r[1] >= frame[1] && r[1] <= frame[3]
        )
        .map((r) => r[1])
    )
  if (ys.length < 6) return
  const groups = ys.slice(1).map(() => []),
    spans = []
  for (let c = 0; c < cuts.length - 1; c++) {
    for (let r = 0; r < groups.length;) {
      let end = r + 1
      while (
        end < ys.length &&
        classifyTableRuleEdge(horizontal, 1, ys[end], cuts[c], cuts[c + 1]) === 0
      )
        end++
      if (
        end >= ys.length ||
        classifyTableRuleEdge(horizontal, 1, ys[r], cuts[c], cuts[c + 1]) !== 1 ||
        classifyTableRuleEdge(horizontal, 1, ys[end], cuts[c], cuts[c + 1]) !== 1
      )
        return
      const face = owned.filter(
        (i) =>
          (i.rect[0] + i.rect[2]) / 2 >= cuts[c] &&
          (i.rect[0] + i.rect[2]) / 2 < cuts[c + 1] &&
          (i.rect[1] + i.rect[3]) / 2 >= ys[r] &&
          (i.rect[1] + i.rect[3]) / 2 < ys[end]
      )
      if (
        !face.length ||
        face.some(
          (i) =>
            i.rect[0] < cuts[c] - 0.5 ||
            i.rect[2] > cuts[c + 1] + 0.5 ||
            i.rect[1] < ys[r] - h * 0.2 ||
            i.rect[3] > ys[end] + 0.5
        )
      )
        return
      groups[r].push(...face)
      if (end - r > 1) spans.push({ row: r, column: c, rowSpan: end - r, colSpan: 1, items: face })
      r = end
    }
  }
  if (groups.flat().length !== owned.length || new Set(groups.flat()).size !== owned.length) return
  const lanes = groups.map((g) =>
    cuts.slice(1).map((x, c) => g.filter((i) => i.rect[0] >= cuts[c] - 0.5 && i.rect[2] <= x + 0.5))
  )
  if (lanes.some((row, n) => row.flat().length !== groups[n].length)) return
  if (!spans.length || lanes[0].some((tokens) => !tokens.length)) return
  return { cuts, groups, spans, consumed: owned, repair: 'native-closed-scalar-records-recovered' }
}

export function recoverNativeScalarPairRecords(table, items, rules) {
  const proof = nativeRecordFrame(table, items, rules)
  if (!proof) return
  const { frame, full, h, owned } = proof
  const columns = clusterTableRulePositions(
    rules
      .filter(
        (r) =>
          r[0] === r[2] &&
          r[1] >= frame[1] &&
          r[3] <= frame[3] &&
          r[0] > frame[0] &&
          r[0] < frame[2]
      )
      .map((r) => r[0])
  )
  if (columns.length !== 7) return
  const cuts = [frame[0], ...columns, frame[2]]
  const header = owned.filter((i) => i.baseline < full[1][1]).sort((a, b) => a.rect[0] - b.rect[0])
  const stubHeaders = header
    .filter((i) => i.rect[2] <= cuts[1])
    .sort((a, b) => a.rect[0] - b.rect[0])
  if (stubHeaders.length !== 3) return
  const [modeHeader, ...layerHeaders] = stubHeaders
  const layerLeft = Math.min(...layerHeaders.map((i) => i.rect[0]))
  if (
    modeHeader.rect[2] >= layerLeft ||
    Math.max(...layerHeaders.map((i) => i.rect[0])) >=
      Math.min(...layerHeaders.map((i) => i.rect[2]))
  )
    return
  const body = owned.filter((i) => !header.includes(i)),
    numeric = body.filter((i) => i.rect[0] >= cuts[1])
  const baselines = clusterTableRulePositions(numeric.map((i) => i.baseline))
  if (baselines.length !== 6) return
  const groups = [],
    consumed = [...header],
    spans = []
  for (const baseline of baselines) {
    const row = body.filter(
      (i) =>
        Math.abs(i.baseline - baseline) < h * 0.2 && i.rect[0] >= frame[0] && i.rect[0] < cuts[1]
    )
    const script = body.filter(
      (i) => i.rect[0] < cuts[1] && !row.includes(i) && row.some((a) => isAdjacentTableScript(i, a))
    )
    row.push(...script)
    const values = numeric.filter((i) => Math.abs(i.baseline - baseline) < h * 0.2)
    const pairs = nativeRecordText(values).match(/\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?/gu)
    // The first rule marks the start of metric leaves; layer is the native
    // terminal integer immediately before that rule.
    const layerItems = body.filter(
      (i) =>
        i.rect[0] < cuts[1] &&
        i.rect[0] > layerLeft - h &&
        Math.abs(i.baseline - baseline) < h * 0.2 &&
        /^\d+$/u.test(i.text)
    )
    if (layerItems.length !== 1 || pairs?.length !== 7) return
    const runItems = values.filter((i) => i.rect[0] >= cuts[1])
    if (
      columns.some(
        (x) =>
          classifyTableRuleEdge(
            rules,
            0,
            x,
            Math.min(...runItems.map((i) => i.rect[1])),
            Math.max(...runItems.map((i) => i.rect[3]))
          ) !== 1
      )
    )
      return
    const compact = nativeRecordText(runItems).replace(/\s/gu, '')
    if (pairs.map((p) => p.replace(/\s/gu, '')).join('') !== compact) return
    const leaves = pairs.map((text, c) => ({
      text: text.replace(/\s*\/\s*/u, ' / '),
      horizontal: true,
      rect: [
        cuts[c + 1] + 0.5,
        Math.min(...runItems.map((i) => i.rect[1])),
        cuts[c + 2] - 0.5,
        Math.max(...runItems.map((i) => i.rect[3]))
      ],
      baseline,
      height: h
    }))
    const stub = row.filter((i) => !layerItems.includes(i))
    if (!stub.length) return
    groups.push([...stub, ...layerItems, ...leaves])
    consumed.push(...row, ...values)
  }
  // Preserve the two explicit three-record mode labels as a native stub,
  // rather than assigning their centered ink to an arbitrary metric row.
  const modes = body.filter((i) => !consumed.includes(i))
  if (full.length !== 4) return
  const modeGroups = [
    modes.filter((i) => i.baseline < full[2][1]),
    modes.filter((i) => i.baseline > full[2][1])
  ]
  if (modeGroups.some((group) => !group.length) || modeGroups.flat().length !== modes.length) return
  const faces = [
    [full[1][1], full[2][1]],
    [full[2][1], frame[3]]
  ]
  if (
    faces.some(
      ([top, bottom], n) =>
        baselines.filter((y) => y > top && y < bottom).length !== 3 ||
        modeGroups[n].some((i) => i.rect[1] < top || i.rect[3] > bottom)
    )
  )
    return
  for (const group of groups) {
    if (group.some((i) => i.rect[0] < frame[0] || i.rect[2] > frame[2] + 0.5)) return
  }
  // Native mode/model ink shares the first physical lane. Keep the mode text
  // only at each first complete record with its original source ownership.
  const modelLeft = Math.min(
    ...groups
      .flat()
      .filter((i) => !/^\d+$/u.test(i.text) && i.rect[0] < cuts[1])
      .map((i) => i.rect[0])
  )
  const modelRight = Math.max(
    ...groups
      .flat()
      .filter((i) => !/^\d+$/u.test(i.text) && i.rect[0] < cuts[1])
      .map((i) => i.rect[2])
  )
  if (modelLeft <= Math.max(...modes.map((i) => i.rect[2])) - 0.5 || modelRight >= layerLeft) return
  const logicalCuts = [cuts[0], modelLeft, (modelRight + layerLeft) / 2, ...cuts.slice(1)]
  spans.push({
    row: 0,
    column: 0,
    rowSpan: 1,
    colSpan: 2,
    items: [modeHeader]
  })
  for (const [n, mode] of modeGroups.entries())
    spans.push({ row: 1 + n * 3, column: 0, rowSpan: 3, colSpan: 1, items: mode })
  const newHeader = [...header]
  return {
    cuts: logicalCuts,
    groups: [newHeader, ...groups],
    spans,
    consumed: owned,
    repair: 'native-scalar-pair-records-recovered'
  }
}
