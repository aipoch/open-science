// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { intersectionArea as intersect } from '../../../shared/geometry.mjs'
import {
  findCaptionedNativePartialRuleTable,
  proveNativeAnchoredLeafHeader,
  proveNativeClosedLeafHeader
} from '../../headers/native-header-grid.mjs'
import { inside, isAdjacentTableScript } from '../../geometry.mjs'
import {
  joinHorizontalTableRules,
  clusterTableRulePositions,
  classifyTableRuleEdge
} from '../../../shared/table-rules.mjs'
import {
  nativeBoundedRecordFrame,
  nativeModelRecordCuts,
  nativeLiteralBaselineGroups,
  nativeCompleteRecordLane,
  nativeSourceFieldGroups,
  hasUniqueNativeRecordCaption
} from './record-evidence.mjs'
import { proveNativeAssignedClosedTableFrame } from '../../evidence.mjs'
import { nativeRecordText, nativeRecordFrame } from './shared.mjs'
import { nativeWholeFontOrigins } from '../../native-leaf-record-repair.mjs'

// Preserve bounded native advance extents only for complete all-owned frames;
// neighboring captions and unowned prose must remain outside the crop.
export function nativeCompleteFrameMargin(plan, cells, items, captions) {
  if (
    ![
      'native-fully-ruled-literal-faces-proved',
      'native-variable-gutter-literal-fields-proved',
      'native-anchored-prose-peer-records-recovered'
    ].includes(plan.repair)
  )
    return
  const crop = plan.cropRect,
    owned = plan.consumed,
    characters = (s) => [...s.replace(/\s/gu, '')].sort().join('')
  if (
    !crop ||
    !owned?.length ||
    characters(owned.map((i) => i.text).join('')) !== characters(cells.map((c) => c.text).join(''))
  )
    return
  const top = Math.min(crop[1], ...owned.map((i) => i.rect[1])),
    bottom = Math.max(crop[3], ...owned.map((i) => i.rect[3]))
  if (crop[1] - top > 2 || bottom - crop[3] > 2) return
  const expanded = [crop[0] - 2, top, crop[2] + 2, bottom],
    isOwned = (i) =>
      owned.includes(i) ||
      owned.some((p) => p.text === i.text && p.rect.every((v, n) => Math.abs(v - i.rect[n]) < 0.02))
  if (
    captions.some((c) => intersect(c.rect, expanded) > 0) ||
    items.some((i) => i.text.trim() && !isOwned(i) && intersect(i.rect, expanded) > 0)
  )
    return
  return expanded
}

export function recoverNativePartialRuleRecords(table, items, captions, rules, runs) {
  const candidates = captions
      .map((c) => findCaptionedNativePartialRuleTable(c, items, rules, runs))
      .filter(Boolean),
    matched = candidates.filter((p) => {
      const a = p.cropRect,
        b = table.cropRect,
        h = Math.max(...p.consumed.map((i) => i.height))
      return a.every((v, n) => Math.abs(v - b[n]) < h * 2)
    })
  if (matched.length !== 1) return
  return { ...matched[0], headerRows: matched[0].headerRows.length }
}

// A closed lower panel can remove a divider that is present in its upper
// panel. Only the actual missing segment permits joining the two leaf faces.
export function recoverNativeClosedPanelFaces(table, items, rules) {
  const crop = table.cropRect,
    h = Math.max(0, ...items.filter((i) => inside(crop, i)).map((i) => i.height))
  if (!h) return
  const horizontal = joinHorizontalTableRules(rules, 1).filter(
    (r) => r[1] >= crop[1] - h && r[1] <= crop[3] + h && r[0] >= crop[0] - h && r[2] <= crop[2] + h
  )
  const full = horizontal
    .filter((r) => Math.abs(r[0] - crop[0]) < h && Math.abs(r[2] - crop[2]) < h)
    .sort((a, b) => a[1] - b[1])
  if (full.length < 4 || full.length > 8) return
  const frame = [full[0][0], full[0][1], full[0][2], full.at(-1)[1]],
    vertical = rules.filter(
      (r) =>
        Math.abs(r[0] - r[2]) < 0.02 &&
        r[0] >= frame[0] - 0.5 &&
        r[0] <= frame[2] + 0.5 &&
        r[1] >= frame[1] - 0.5 &&
        r[3] <= frame[3] + 0.5
    ),
    cuts = clusterTableRulePositions(
      vertical.map((r) => r[0]),
      1
    ).sort((a, b) => a - b)
  const count = cuts.length - 1
  if (
    (count !== 3 && count !== 4) ||
    Math.abs(cuts[0] - frame[0]) > 0.5 ||
    Math.abs(cuts[count] - frame[2]) > 0.5
  )
    return
  const owned = items.filter(
    (i) =>
      i.text.trim() &&
      i.horizontal &&
      i.rect[0] >= frame[0] - 0.05 &&
      i.rect[2] <= frame[2] + 0.05 &&
      i.baseline > frame[1] &&
      i.baseline < frame[3]
  )
  if (
    !owned.length ||
    owned.some(
      (i) => !i.rect.every(Number.isFinite) || i.rect[2] <= i.rect[0] || i.rect[3] <= i.rect[1]
    ) ||
    items.some((i) => i.text.trim() && !i.horizontal && inside(frame, i))
  )
    return
  const ys = clusterTableRulePositions(
      horizontal.filter((r) => r[0] <= cuts[1] + 0.5 && r[2] >= cuts[count] - 0.5).map((r) => r[1]),
      1
    ).sort((a, b) => a - b),
    intervals = ys
      .slice(1)
      .map((bottom, n) => [ys[n], bottom])
      .filter(([top, bottom]) => owned.some((i) => i.baseline > top && i.baseline < bottom))
  if (intervals.length < 8 || intervals.length > 30) return
  const coverage = (segments, start, end) => {
      const parts = segments.filter((r) => r[1] > start && r[0] < end).sort((a, b) => a[0] - b[0])
      let reached = start
      for (const r of parts) {
        if (r[0] > reached + 0.7) return false
        reached = Math.max(reached, r[1])
      }
      return reached >= end - 0.7
    },
    verticalCoverage = (x, top, bottom) =>
      coverage(
        vertical.filter((r) => Math.abs(r[0] - x) < 0.5).map((r) => [r[1], r[3]]),
        top,
        bottom
      ),
    horizontalCoverage = (y, left, right) =>
      coverage(
        horizontal.filter((r) => Math.abs(r[1] - y) < 0.5).map((r) => [r[0], r[2]]),
        left,
        right
      ),
    parents = Array.from({ length: intervals.length * count }, (_, n) => n),
    find = (n) => (parents[n] === n ? n : (parents[n] = find(parents[n]))),
    union = (a, b) => {
      parents[find(a)] = find(b)
    }
  let shared = 0,
    separate = 0
  for (const [row, [top, bottom]] of intervals.entries()) {
    if (
      !verticalCoverage(cuts[0], top, bottom) ||
      !verticalCoverage(cuts[count], top, bottom) ||
      !verticalCoverage(cuts[count === 4 ? 1 : 2], top, bottom) ||
      (count === 4 && !verticalCoverage(cuts[2], top, bottom))
    )
      return
    const missing = count === 4 ? 3 : 1
    if (verticalCoverage(cuts[missing], top, bottom)) separate++
    else {
      if (
        vertical.some(
          (r) => Math.abs(r[0] - cuts[missing]) < 0.5 && r[3] > top + 0.7 && r[1] < bottom - 0.7
        )
      )
        return
      union(row * count + missing - 1, row * count + missing)
      shared++
    }
    if (
      row &&
      Math.abs(intervals[row - 1][1] - top) < 0.7 &&
      !horizontalCoverage(top, cuts[0], cuts[1])
    ) {
      if (
        horizontal.some(
          (r) => Math.abs(r[1] - top) < 0.5 && r[2] > cuts[0] + 0.7 && r[0] < cuts[1] - 0.7
        )
      )
        return
      union((row - 1) * count, row * count)
    }
  }
  if (shared < 2 || separate < 4) return
  const faces = new Map()
  for (let row = 0; row < intervals.length; row++)
    for (let column = 0; column < count; column++) {
      const key = find(row * count + column)
      if (!faces.has(key)) faces.set(key, [])
      faces.get(key).push({ row, column })
    }
  const groups = intervals.map(() => []),
    spans = []
  for (const positions of faces.values()) {
    const row = Math.min(...positions.map((p) => p.row)),
      last = Math.max(...positions.map((p) => p.row)),
      column = Math.min(...positions.map((p) => p.column)),
      right = Math.max(...positions.map((p) => p.column)),
      tokens = owned.filter(
        (i) =>
          i.baseline > intervals[row][0] &&
          i.baseline < intervals[last][1] &&
          i.rect[0] >= cuts[column] - 0.05 &&
          i.rect[2] <= cuts[right + 1] + 0.05
      )
    if (positions.length !== (last - row + 1) * (right - column + 1) || !tokens.length) return
    groups[row].push(...tokens)
    if (last > row || right > column)
      spans.push({
        row,
        column,
        rowSpan: last - row + 1,
        colSpan: right - column + 1,
        items: tokens
      })
  }
  if (groups.flat().length !== owned.length || new Set(groups.flat()).size !== owned.length) return
  return {
    cuts,
    groups,
    spans,
    consumed: owned,
    rowRects: intervals.map(([top, bottom]) => [cuts[0], top, cuts[count], bottom]),
    cropRect: [frame[0] - 0.5, frame[1] - 0.5, frame[2] + 0.5, frame[3] + 0.5],
    repair: 'native-physical-rule-faces-recovered'
  }
}

// An uneven pair of value cells can share a single vertically centered stub.
// Require native dividers and the same printed pitch on every ordinary record.
export function recoverNativeCenteredStubPeers(table, items, captions, rules) {
  const proof = nativeBoundedRecordFrame(table, items, captions, rules)
  if (!proof || proof.full.length !== 3) return
  const { frame, full, h, owned } = proof
  const seeds = nativeModelRecordCuts(table, frame)
  if (seeds.length !== 4) return
  const header = owned.filter((item) => item.baseline < full[1][1])
  const body = owned.filter((item) => item.baseline > full[1][1])
  if (
    header.length !== 3 ||
    header.length + body.length !== owned.length ||
    body.length < 17 ||
    header.some((item) => item.rect[3] >= full[1][1]) ||
    body.some((item) => item.rect[1] <= full[1][1])
  )
    return
  if (
    owned.some((item) => Math.abs(item.height - h) > h * 0.2) ||
    owned.some((item) => item.rect[1] < frame[1] - 0.05)
  )
    return
  const baselines = (group) => nativeLiteralBaselineGroups(group, h).map(([item]) => item.baseline)
  const bodyBaselines = baselines(body)
  const dividers = [
    ...new Set(
      rules
        .filter(
          (rule) =>
            Math.abs(rule[0] - rule[2]) < 0.05 && rule[0] > frame[0] + h && rule[0] < frame[2] - h
        )
        .map((rule) => rule[0])
    )
  ]
    .filter(
      (x) =>
        classifyTableRuleEdge(rules, 0, x, header[0].baseline - 1, header[0].baseline + 1) === 1 &&
        classifyTableRuleEdge(rules, 0, x, bodyBaselines[0], bodyBaselines.at(-1)) === 1
    )
    .sort((a, b) => a - b)
  if (dividers.length !== 2 || dividers.some((x, i) => Math.abs(x - seeds[i + 1]) > h * 0.25))
    return
  const cuts = [frame[0], ...dividers, frame[2]]
  const lane = (item) => nativeCompleteRecordLane(item, cuts, h)
  if (
    owned.some((item) => lane(item) < 0) ||
    new Set(header.map(lane)).size !== 3 ||
    baselines(header).length !== 1 ||
    header.some((item) => !/\p{L}/u.test(item.text))
  )
    return
  const stubs = body.filter((item) => lane(item) === 0).sort((a, b) => a.baseline - b.baseline)
  if (
    stubs.length < 6 ||
    stubs.length > 24 ||
    stubs.some((item) => !/^\p{L}[\p{L}\d-]*$/u.test(item.text.trim()))
  )
    return
  const steps = stubs.slice(1).map((item, i) => item.baseline - stubs[i].baseline)
  const pitch = [...steps].sort((a, b) => a - b)[steps.length >> 1]
  if (pitch < h * 0.85 || pitch > h * 1.5) return
  const tolerance = h * 0.15
  const tall = steps.flatMap((step, i) => (Math.abs(step - pitch) <= tolerance ? [] : [i]))
  if (
    tall.length !== 2 ||
    tall[1] !== tall[0] + 1 ||
    tall.some((i) => Math.abs(steps[i] - pitch * 2) > tolerance)
  )
    return
  const tallIndex = tall[1]
  const records = stubs.map((stub) => [stub])
  for (const item of body.filter((item) => lane(item) > 0)) {
    const offset = Math.abs(item.baseline - stubs[tallIndex].baseline)
    const owner =
      offset <= pitch + tolerance
        ? tallIndex
        : stubs.findIndex((stub) => Math.abs(item.baseline - stub.baseline) <= tolerance)
    if (owner < 0) return
    records[owner].push(item)
  }
  for (let row = 0; row < records.length; row++) {
    const peers = [1, 2].map((column) =>
      baselines(records[row].filter((item) => lane(item) === column))
    )
    if (
      row === tallIndex &&
      peers
        .map((peer) => peer.length)
        .sort()
        .join() !== '2,3'
    )
      return
    if (
      peers.some(
        (peer) =>
          !peer.length ||
          (row !== tallIndex && peer.length !== 1) ||
          Math.abs((peer[0] + peer.at(-1)) / 2 - stubs[row].baseline) > tolerance ||
          peer.slice(1).some((baseline, i) => Math.abs(baseline - peer[i] - pitch) > tolerance)
      )
    )
      return
  }
  // Preserve both halves of the ink around the native rule centerlines.
  const cropRect = frame.map((edge, index) => edge + (index < 2 ? -1 : 1))
  if (
    items.some(
      (item) => item.text.trim() && !owned.includes(item) && intersect(item.rect, cropRect) > 0
    )
  )
    return
  return {
    cuts,
    groups: [header, ...records],
    consumed: owned,
    headerRows: 1,
    baselineHeight: h,
    cropRect,
    repair: 'native-centered-stub-peer-records-recovered'
  }
}

export function recoverNativeAnchoredProsePeers(table, items, captions, rules) {
  const head = proveNativeAnchoredLeafHeader(table, items, captions, rules)
  if (!head || head.columns.length !== 5) return
  const cuts = head.cuts,
    source = head.bodyItems,
    h = Math.max(...source.map((i) => i.height)),
    lane = (i) => nativeCompleteRecordLane(i, cuts, h),
    primary = nativeLiteralBaselineGroups(
      source.filter((i) => i.height > h * 0.8),
      h
    ),
    starts = primary.filter((g) => cuts.slice(1).every((_, c) => g.some((i) => lane(i) === c)))
  if (
    starts.length < 4 ||
    starts.length > 30 ||
    source.some(
      (i) =>
        lane(i) < 0 ||
        !i.rect.every(Number.isFinite) ||
        i.rect[2] <= i.rect[0] ||
        i.rect[3] <= i.rect[1]
    ) ||
    starts[0][0].baseline - Math.min(...source.map((i) => i.baseline)) > h * 0.25
  )
    return
  const records = starts.map(() => [])
  for (const i of source) {
    const n = starts.findLastIndex((g) => i.baseline >= g[0].baseline - h * 0.25)
    if (n < 0) return
    records[n].push(i)
  }
  if (
    records.some((g) => cuts.slice(1).some((_, c) => !g.some((i) => lane(i) === c))) ||
    records.some(
      (g) => new Set(g.filter((i) => lane(i) === 2).map((i) => i.baseline)).size !== 1
    ) ||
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
    repair: 'native-anchored-prose-peer-records-recovered'
  }
}

export function recoverNativeMetricDirectionPeers(table, items, rules, cells) {
  const proof = proveNativeAssignedClosedTableFrame({ ...table, cells }, items, rules)
  if (!proof) return
  const source = proof.sourceTokens,
    frame = proof.cropRect,
    heights = source.map((i) => i.height).sort((a, b) => a - b),
    h = heights[heights.length >> 1],
    full = joinHorizontalTableRules(rules)
      .filter(
        (r) =>
          Math.abs(r[0] - frame[0]) < 0.6 &&
          Math.abs(r[2] - frame[2]) < 0.6 &&
          r[1] >= frame[1] - 0.6 &&
          r[1] <= frame[3] + 0.6
      )
      .sort((a, b) => a[1] - b[1])
  if (full.length !== 3 || source.some((i) => i.height < h * 0.8)) return
  const header = source.filter((i) => i.baseline < full[1][1]),
    body = source.filter((i) => i.baseline > full[1][1]),
    records = nativeLiteralBaselineGroups(body, h),
    fields = records.map((g) => nativeSourceFieldGroups(g, h * 0.6)),
    headerFields = nativeSourceFieldGroups(header, h * 0.6),
    count = fields[0]?.length,
    scalar = /^(?:∞|[+−-]?(?:\d+(?:\.\d+)?|\.\d+))$/u
  if (
    !count ||
    count < 4 ||
    count > 16 ||
    records.length < 2 ||
    records.length > 6 ||
    headerFields.length !== count - 1 ||
    header.some((i) => Math.abs(i.baseline - header[0].baseline) > h * 0.15) ||
    fields.some(
      (f) =>
        f.length !== count ||
        !/\p{L}.*[↑↓]$/u.test(nativeRecordText(f[0])) ||
        f.slice(1).some((g) => !scalar.test(nativeRecordText(g)))
    )
  )
    return
  const domains = Array.from({ length: count }, (_, c) => {
    const g = [...fields.flatMap((f) => f[c]), ...(c ? headerFields[c - 1] : [])]
    return [Math.min(...g.map((i) => i.rect[0])), Math.max(...g.map((i) => i.rect[2]))]
  })
  if (domains.slice(1).some((d, c) => d[0] - domains[c][1] < h * 0.02)) return
  const cuts = [frame[0], ...domains.slice(1).map((d, c) => (domains[c][1] + d[0]) / 2), frame[2]],
    headerCells = Array.from({ length: count }, (_, column) => {
      const g = column ? headerFields[column - 1] : []
      return {
        row: 0,
        column,
        rowSpan: 1,
        colSpan: 1,
        rect: [cuts[column], full[0][1], cuts[column + 1], full[1][1]],
        text: nativeRecordText(g),
        sourceTokens: g,
        sourceRects: g.map((i) => i.rect)
      }
    })
  if (
    source.some((i) => nativeCompleteRecordLane(i, cuts, h) < 0) ||
    new Set([header, ...records].flat()).size !== source.length
  )
    return
  return {
    cuts,
    groups: [header, ...records],
    headerCells,
    headerRows: 1,
    rowRects: [[cuts[0], full[0][1], cuts.at(-1), full[1][1]]],
    consumed: source,
    repair: 'native-metric-direction-peer-gutters-recovered'
  }
}

// A closed data frame can start below an open two-tier header. Repeated
// vertical rails own the leaf lanes and the shorter parent partition.
export function recoverNativeOpenParentRecords(proof, items, rules, rulePaintBounds) {
  const [left, opening, right, bottom] = proof.cropRect,
    first = proof.headerCells.flatMap((cell) => cell.sourceTokens),
    body = [first, ...proof.bodyRecords],
    h = first[0]?.height,
    count = proof.columns.length
  if (count !== 7 || !h || body.length !== 3 || !(rulePaintBounds instanceof Map)) return
  const scalar = /^[+−-]?\d+(?:\.\d+)?$/u
  const complete = body.every(
    (row) =>
      row.length === count &&
      row.every((item, column) => (column ? scalar.test(item.text) : /\p{L}/u.test(item.text)))
  )
  if (!complete) return
  const above = items.filter(
    (i) =>
      i.text.trim() &&
      i.rect[0] < right &&
      i.rect[2] > left &&
      i.rect[3] > opening - h * 4 &&
      i.rect[1] < opening
  )
  if (
    above.length !== count + 2 ||
    above.some(
      (i) =>
        !i.horizontal ||
        i.rect[0] < left ||
        i.rect[2] > right ||
        i.rect[3] >= opening ||
        Math.abs(i.height - h) > h * 0.1 ||
        !/\p{L}/u.test(i.text)
    )
  )
    return
  const bands = nativeLiteralBaselineGroups(above, h)
  if (bands.length !== 2 || bands[0].length !== 2 || bands[1].length !== count) return
  const [parents, leaves] = bands.map((row) => row.toSorted((a, b) => a.rect[0] - b.rect[0]))
  const parentY = parents[0].baseline,
    leafY = leaves[0].baseline
  if (leafY - parentY < h || leafY - parentY > h * 1.5 || opening - leafY > h) return
  const railsAt = (y) =>
    [
      ...new Set(
        rules
          .filter((r) => r[0] === r[2] && r[0] > left && r[0] < right && r[1] < y && r[3] > y)
          .map((r) => r[0])
      )
    ].sort((a, b) => a - b)
  const rails = railsAt(leafY),
    upper = railsAt(parentY)
  if (
    rails.length !== count - 1 ||
    upper.length !== 2 ||
    upper[0] !== rails[0] ||
    upper[1] !== rails[3] ||
    body.some((row) => {
      const bodyRails = railsAt(row[0].baseline)
      return bodyRails.length !== rails.length || bodyRails.some((x, i) => x !== rails[i])
    })
  )
    return
  const footer = rules.filter(
    (r) =>
      r[1] === bottom &&
      r[3] === bottom &&
      Math.abs(r[0] - left) < 0.02 &&
      Math.abs(r[2] - right) < 0.02
  )
  const paint = footer.length === 1 && rulePaintBounds.get(footer[0].join(','))
  if (!paint || !paint.every(Number.isFinite) || paint[3] <= bottom) return
  const cuts = [left, ...rails, right]
  const fits = (item, start, span) =>
    item.rect[0] > cuts[start] && item.rect[2] < cuts[start + span]
  if (
    !parents.every((item, i) => fits(item, 1 + i * 3, 3)) ||
    [leaves, ...body].some((row) => row.some((item, column) => !fits(item, column, 1)))
  )
    return
  const owned = [...parents, ...leaves, ...body.flat()]
  if (nativeWholeFontOrigins(owned)?.length !== owned.length) return
  const top = Math.min(...parents.map((i) => i.rect[1])),
    split =
      (Math.max(...parents.map((i) => i.rect[3])) + Math.min(...leaves.map((i) => i.rect[1]))) / 2,
    rows = [
      [left, top, right, split],
      [left, split, right, opening]
    ]
  if (!(top < split && split < opening)) return
  const cell = (item, row, column, colSpan = 1) => ({
    row,
    column,
    rowSpan: 1,
    colSpan,
    rect: [cuts[column], rows[row][1], cuts[column + colSpan], rows[row][3]],
    text: item?.text ?? '',
    sourceTokens: item ? [item] : [],
    sourceRects: item ? [item.rect] : []
  })
  return {
    cuts,
    groups: [parents, leaves, ...body],
    headerRows: 2,
    rowRects: rows,
    headerCells: [
      cell(undefined, 0, 0),
      ...parents.map((i, n) => cell(i, 0, 1 + n * 3, 3)),
      ...leaves.map((i, n) => cell(i, 1, n))
    ],
    consumed: owned,
    cropRect: [left, top, right, paint[3]],
    repair: 'native-open-parent-header-recovered'
  }
}

export function recoverNativeClosedLeafRecords(
  table,
  items,
  captions,
  rules,
  runs,
  preserveExistingPlan = false,
  originalCrop = table.cropRect,
  rulePaintBounds
) {
  let proof = proveNativeClosedLeafHeader(table, items, captions, rules, runs)
  if (!proof) return
  if (originalCrop[3] > proof.cropRect[3]) {
    const complete = proveNativeClosedLeafHeader(
      { ...table, cropRect: originalCrop },
      items,
      captions,
      rules,
      runs
    )
    // A separator before a final highlighted record is not the footer. Extend
    // only inside the original detector crop, with the same opening/header,
    // matching native endpoints and complete independently owned leaf fields.
    if (
      complete &&
      complete.cropRect[3] > proof.cropRect[3] &&
      complete.cropRect[3] <= originalCrop[3] &&
      complete.cropRect.slice(0, 3).every((v, n) => Math.abs(v - proof.cropRect[n]) < 0.05) &&
      complete.headerCells.length === proof.headerCells.length &&
      complete.headerCells.every((c, n) => c.text === proof.headerCells[n].text) &&
      complete.bodyRecords.length > proof.bodyRecords.length &&
      complete.bodyRecords.every((g) =>
        complete.columns.every((_, c) =>
          g.some(
            (i) =>
              nativeCompleteRecordLane(
                i,
                [...complete.columns.map((v) => v[0]), complete.columns.at(-1)[2]],
                i.height
              ) === c
          )
        )
      )
    )
      proof = complete
  }
  if (!preserveExistingPlan) {
    const openParents = recoverNativeOpenParentRecords(proof, items, rules, rulePaintBounds)
    if (openParents) return openParents
  }
  const cuts = [...proof.columns.map((c) => c[0]), proof.columns.at(-1)[2]],
    h = Math.max(...proof.headerCells.flatMap((c) => c.sourceTokens.map((i) => i.height))),
    lane = (i) => nativeCompleteRecordLane(i, cuts, h),
    source = proof.bodyItems
  if (preserveExistingPlan && proof.cropRect[2] - table.cropRect[2] < h) return
  if (
    source.some(
      (i) =>
        lane(i) < 0 ||
        !i.rect.every(Number.isFinite) ||
        i.rect[2] <= i.rect[0] ||
        i.rect[3] <= i.rect[1]
    )
  )
    return
  let records = proof.bodyRecords
  if (cuts.length > 8) {
    // Four printed prose stubs followed by complete integer/flag/scalar
    // leaves establish starts. Stub wraps cannot create phantom records.
    const primary = nativeLiteralBaselineGroups(
      source.filter((i) => i.height > h * 0.8),
      h
    )
    const anchors = primary
      .filter(
        (g) =>
          /^\d+$/u.test(nativeRecordText(g.filter((i) => lane(i) === 4))) &&
          /^(?:Yes|No)$/u.test(nativeRecordText(g.filter((i) => lane(i) === 5))) &&
          cuts
            .slice(7)
            .every((_, c) =>
              /^[−–—+-]?(?:\d+(?:\.\d+)?|[−–—-])$/u.test(
                nativeRecordText(g.filter((i) => lane(i) === c + 6))
              )
            )
      )
      .map((g) => g[0].baseline)
    if (anchors.length < 4) return
    records = anchors.map(() => [])
    for (const i of source) {
      const n = anchors.findLastIndex((y) => i.baseline >= y - h * 0.65)
      if (n < 0 || (lane(i) >= 4 && Math.abs(i.baseline - anchors[n]) > h * 0.65)) return
      records[n].push(i)
    }
    if (records.some((g) => cuts.slice(1).some((_, c) => !g.some((i) => lane(i) === c)))) return
  } else if (records.some((g) => cuts.slice(1).some((_, c) => !g.some((i) => lane(i) === c))))
    return
  const frame = proof.cropRect
  if (
    items.some(
      (i) =>
        i.horizontal &&
        i.text.trim() &&
        i.rect[0] >= table.cropRect[0] &&
        i.rect[2] <= table.cropRect[2] &&
        i.baseline > proof.headerBottom &&
        i.rect[3] < frame[3] &&
        !proof.originalBody.includes(i)
    )
  )
    return
  if (records.flat().length !== source.length || new Set(records.flat()).size !== source.length)
    return
  return {
    cuts,
    groups: [proof.headerCells.flatMap((c) => c.sourceTokens), ...records],
    headerCells: proof.headerCells,
    headerRows: 1,
    rowRects: proof.rows,
    consumed: [...proof.ownedTokens, ...proof.originalBody],
    cropRect: proof.cropRect,
    repair: 'native-closed-leaf-complete-records-recovered'
  }
}

export function recoverNativeBoundedProseRecords(table, items, captions, rules) {
  const proof = nativeBoundedRecordFrame(table, items, captions, rules)
  if (!proof || proof.full.length > 4) return
  const { frame, full, h, owned } = proof
  const seeds = nativeModelRecordCuts(table, frame)
  if (seeds.length !== 3 && seeds.length !== 4) return
  const count = seeds.length - 1,
    seedLane = (i) =>
      seeds.slice(1).findIndex((x, c) => i.rect[0] >= seeds[c] - h * 0.2 && i.rect[0] < x)
  if (owned.some((i) => seedLane(i) < 0)) return
  const headerless = full.length === 2
  if (headerless && count !== 2) return
  const header = headerless ? [] : owned.filter((i) => i.baseline < full[1][1]),
    body = headerless ? owned : owned.filter((i) => i.baseline > full[1][1])
  if (!body.length || (!headerless && header.length !== count)) return
  const domains = seeds.slice(1).map((_, c) => {
    const lane = owned.filter((i) => seedLane(i) === c)
    return [Math.min(...lane.map((i) => i.rect[0])), Math.max(...lane.map((i) => i.rect[2]))]
  })
  if (
    domains.some((d) => !Number.isFinite(d[0])) ||
    domains.slice(1).some((d, c) => d[0] - domains[c][1] < h * 0.12)
  )
    return
  const cuts = [
    Math.min(frame[0], domains[0][0]) - 0.01,
    ...domains.slice(1).map((d, c) => (domains[c][1] + d[0]) / 2),
    Math.max(frame[2], domains.at(-1)[1]) + 0.01
  ]
  const lane = (i) => nativeCompleteRecordLane(i, cuts, h)
  if (owned.some((i) => lane(i) < 0)) return
  // This fallback owns literal prose baselines, not scientific script faces.
  // Their existing source assignment already binds raised/lowered ink to its
  // adjacent parent; flooring a script baseline would move it to a prior record.
  if (
    body.some((i) =>
      body.some(
        (parent) =>
          parent !== i &&
          lane(parent) === lane(i) &&
          parent.height > i.height / 0.8 &&
          Math.abs(parent.baseline - i.baseline) > i.height * 0.2 &&
          Math.abs(parent.baseline - i.baseline) < parent.height * 0.7 &&
          isAdjacentTableScript(i, parent)
      )
    )
  )
    return
  const bands = nativeLiteralBaselineGroups(body, h)
  const candidates = bands.filter(
    (g) => g.some((i) => lane(i) === count - 1) && g.some((i) => lane(i) === count - 2)
  )
  const prosePeers = candidates.filter((g) =>
    /\p{L}/u.test(nativeRecordText(g.filter((i) => lane(i) === count - 1)))
  )
  if (
    count === 3
      ? prosePeers.length !== candidates.length
      : prosePeers.length < candidates.length * 0.5
  )
    return
  const firstStub = candidates.filter((g) => g.some((i) => lane(i) === 0))
  // Sparse first stubs remain literal only. A short complete middle field
  // and its definition establish each record without inherited factor text.
  const sparse =
    count === 3 &&
    firstStub.length < candidates.length * 0.65 &&
    candidates.every((g) => {
      const stub = g.filter((i) => lane(i) === 1)
      return (
        Math.max(...stub.map((i) => i.rect[2])) - Math.min(...stub.map((i) => i.rect[0])) < h * 12
      )
    })
  let starts = (sparse ? candidates : firstStub).filter((g, n, all) => {
    if (!n || count !== 2) return true
    const previous = nativeRecordText(all[n - 1].filter((i) => lane(i) === 0)),
      current = nativeRecordText(g.filter((i) => lane(i) === 0)),
      balance = [...previous].reduce((v, char) => v + (char === '(' ? 1 : char === ')' ? -1 : 0), 0)
    return (
      !(balance > 0 && current.includes(')')) &&
      !(/[-−]$/u.test(previous) && !/[-−]$/u.test(current))
    )
  })
  const sectionRows = []
  if (count === 2 && full.length === 4) {
    for (let n = 1; n < full.length - 1; n++) {
      const face = bands.filter(
          (g) => g[0].baseline > full[n][1] && g[0].baseline < full[n + 1][1]
        ),
        first = face[0]
      if (
        !first ||
        first.some((i) => lane(i) !== 0) ||
        !/\p{L}/u.test(nativeRecordText(first)) ||
        !face.slice(1).some((g) => candidates.includes(g))
      )
        return
      sectionRows.push(first)
    }
    starts = [...starts, ...sectionRows].sort((a, b) => a[0].baseline - b[0].baseline)
  }
  if (
    starts.length < 4 ||
    starts[0][0].baseline - Math.min(...body.map((i) => i.baseline)) > h * 0.25
  )
    return
  const records = starts.map(() => [])
  for (const i of body) {
    const n = starts.findLastIndex((g) => i.baseline >= g[0].baseline - h * 0.25)
    if (n < 0) return
    records[n].push(i)
  }
  if (
    records.some(
      (g, n) =>
        !sectionRows.includes(starts[n]) &&
        (!g.some((i) => lane(i) === count - 1) || !g.some((i) => lane(i) === count - 2))
    ) ||
    records.flat().length !== body.length
  )
    return
  const spans = sectionRows.map((g) => ({
    row: starts.indexOf(g) + (headerless ? 0 : 1),
    column: 0,
    colSpan: count,
    items: g
  }))
  return {
    cuts,
    groups: headerless ? records : [header, ...records],
    consumed: owned,
    spans,
    cropRect: [cuts[0], frame[1], cuts.at(-1), frame[3]],
    repair: 'native-bounded-literal-prose-records-recovered'
  }
}

export function recoverNativeLiteralPeerFaces(table, items, captions, rules, cells) {
  const proof = nativeBoundedRecordFrame(table, items, captions, rules)
  if (!proof || proof.full.length !== 3) return
  const { frame, full, h } = proof,
    seeds = nativeModelRecordCuts(table, frame)
  if (seeds.length !== 4) return
  const prior = new Set(cells.flatMap((c) => c.sourceRects ?? []).map((r) => r.join(','))),
    source = items.filter(
      (i) =>
        i.horizontal &&
        i.text.trim() &&
        i.rect[0] >= frame[0] - h * 0.2 &&
        i.rect[0] < frame[2] &&
        i.baseline > frame[1] &&
        i.rect[3] <= frame[3] + 0.05
    ),
    lane = (i) =>
      seeds.slice(1).findIndex((right, c) => i.rect[0] >= seeds[c] - 0.05 && i.rect[0] < right)
  if (
    source.some(
      (i) =>
        !prior.has(i.rect.join(',')) ||
        lane(i) < 0 ||
        !i.rect.every(Number.isFinite) ||
        i.rect[2] <= i.rect[0] ||
        i.rect[3] <= i.rect[1] ||
        (lane(i) < 2 && i.rect[2] > seeds[lane(i) + 1] + h * 0.2)
    )
  )
    return
  if (new Set(source.map((i) => i.rect.join(','))).size !== source.length) return
  const header = source.filter((i) => i.baseline < full[1][1]),
    body = source.filter((i) => i.baseline > full[1][1]),
    primary = nativeLiteralBaselineGroups(
      body.filter((i) => i.height >= h * 0.9),
      h
    )
  if (primary.length < 4 || primary.length > 12 || header.some((i) => lane(i) < 0)) return
  if (
    primary.some(
      (g) =>
        [0, 1, 2].some((c) => !g.some((i) => lane(i) === c)) ||
        !/^[\p{L}][\p{L}\s-]{1,24}$/u.test(nativeRecordText(g.filter((i) => lane(i) === 1)))
    )
  )
    return
  // A repeated literal middle label alone does not establish a record. Every
  // native baseline must have independent left and right peers, and a prior
  // cell must demonstrably contain two such complete physical faces.
  if (
    !cells.some(
      (c) =>
        c.column === 1 &&
        primary.filter((g) =>
          g.some(
            (i) => lane(i) === 1 && c.sourceRects?.some((r) => r.every((v, n) => v === i.rect[n]))
          )
        ).length > 1
    )
  )
    return
  const groups = primary.map(() => []),
    scriptParents = new Map()
  for (const i of body) {
    let n = primary.findIndex((g) => Math.abs(i.baseline - g[0].baseline) < h * 0.15)
    if (n < 0) {
      const parents = body.filter(
        (p) =>
          p !== i &&
          lane(p) === lane(i) &&
          p.height > i.height / 0.8 &&
          Math.abs(p.baseline - i.baseline) > i.height * 0.2 &&
          Math.abs(p.baseline - i.baseline) < p.height * 0.7 &&
          isAdjacentTableScript(i, p)
      )
      if (parents.length !== 1) return
      n = primary.findIndex((g) => g.includes(parents[0]))
      if (n < 0) return
      scriptParents.set(i, parents[0])
    }
    groups[n].push(i)
  }
  if (!scriptParents.size || groups.flat().length !== body.length) return
  return {
    cuts: seeds,
    groups: [header, ...groups],
    consumed: source,
    scriptParents,
    repair: 'native-complete-literal-peer-faces-recovered'
  }
}

export function recoverNativeVerticalWrappedRecords(table, items, captions, rules) {
  const proof = nativeBoundedRecordFrame(table, items, captions, rules)
  if (!proof || proof.full.length !== 3) return
  const { frame, full, h, owned } = proof
  const vertical = rules.filter(
    (r) =>
      Math.abs(r[0] - r[2]) < 0.01 &&
      r[0] >= frame[0] - 0.5 &&
      r[0] <= frame[2] + 0.5 &&
      r[1] >= frame[1] - 0.5 &&
      r[3] <= frame[3] + 0.5
  )
  const positions = [...new Set(vertical.map((r) => r[0]))].sort((a, b) => a - b)
  if (positions.length !== 5) return
  for (const x of positions) {
    const parts = vertical.filter((r) => r[0] === x).sort((a, b) => a[1] - b[1])
    if (
      parts[0][1] - frame[1] > 0.5 ||
      frame[3] - parts.at(-1)[3] > 0.5 ||
      parts.some((r, n) => n && r[1] - parts[n - 1][3] > 0.7)
    )
      return
  }
  const cuts = [frame[0], ...positions.slice(1, -1), frame[2]],
    lane = (i) => nativeCompleteRecordLane(i, cuts, h),
    header = owned.filter((i) => i.baseline < full[1][1]),
    body = owned.filter((i) => i.baseline > full[1][1])
  if (
    owned.some((i) => lane(i) < 0) ||
    cuts.slice(1).some((_, c) => !header.some((i) => lane(i) === c))
  )
    return
  const starts = nativeLiteralBaselineGroups(body, h).filter(
    (g) =>
      /^\d+\s*[-−–]\s*\d+$/u.test(nativeRecordText(g.filter((i) => lane(i) === 0))) &&
      /^[\d.]+$/u.test(nativeRecordText(g.filter((i) => lane(i) === 2))) &&
      /^\d+$/u.test(nativeRecordText(g.filter((i) => lane(i) === 3)))
  )
  if (starts.length < 2) return
  const records = starts.map(() => [])
  for (const i of body) {
    const n = starts.findLastIndex((g) => i.baseline >= g[0].baseline - h * 0.25)
    if (n < 0 || (lane(i) !== 1 && Math.abs(i.baseline - starts[n][0].baseline) > h * 0.25)) return
    records[n].push(i)
  }
  if (
    records.some(
      (g) =>
        !/^\d+\s*[x×]\s*\d+\s*[x×]\s*\d+$/u.test(nativeRecordText(g.filter((i) => lane(i) === 1)))
    )
  )
    return
  const sourceTop = Math.min(frame[1], ...owned.map((i) => i.rect[1])) - 0.01
  if (
    captions.some(
      (c) =>
        c.rect[0] < frame[2] &&
        c.rect[2] > frame[0] &&
        c.rect[1] < frame[1] &&
        c.rect[3] >= sourceTop
    )
  )
    return
  const scriptParents = new Map()
  for (const child of header.filter((i) => /^\([\p{L}\d]{1,12}\)$/u.test(i.text.trim()))) {
    const siblings = header.filter((i) => lane(i) === lane(child)),
      parents = siblings.filter(
        (base) =>
          base !== child &&
          /^[\p{L}\d]$/u.test(base.text.trim()) &&
          child.height < base.height * 0.6 &&
          base.baseline - child.baseline > child.height * 0.8 &&
          base.baseline - child.baseline < base.height * 0.9 &&
          child.rect[0] - base.rect[2] > -0.02 &&
          child.rect[0] - base.rect[2] < base.height * 0.25
      )
    if (siblings.length === 2 && parents.length === 1) scriptParents.set(child, parents[0])
  }
  const scriptOffsets = header.flatMap((i) =>
    header
      .filter(
        (base) =>
          base !== i &&
          (scriptParents.get(i) === base ||
            (base.height > i.height / 0.8 && isAdjacentTableScript(i, base)))
      )
      .map((base) => Math.abs(base.baseline - i.baseline))
  )
  return {
    cuts,
    groups: [header, ...records],
    consumed: owned,
    cropRect: [frame[0], sourceTop, frame[2], frame[3]],
    baselineHeight: Math.max(h, ...scriptOffsets.map((offset) => (offset + 0.01) / 0.65)),
    scriptParents,
    repair: 'native-vertical-wrapped-literal-fields-recovered'
  }
}

export function recoverNativePanelFieldUnions(table, items, captions, rules) {
  const proof = nativeBoundedRecordFrame(table, items, captions, rules)
  if (!proof || proof.full.length !== 5) return
  const { frame, full, h, owned } = proof
  const upper = owned.filter((i) => i.baseline > full[1][1] && i.rect[3] < full[2][1]),
    lower = owned.filter((i) => i.baseline > full[3][1] && i.rect[3] < full[4][1]),
    upperRows = nativeLiteralBaselineGroups(upper, h),
    lowerRows = nativeLiteralBaselineGroups(lower, h)
  if (upperRows.length < 3 || lowerRows.length < 3) return
  const fields = (g) => nativeSourceFieldGroups(g, h * 0.55)
  const upperFields = upperRows.map(fields),
    lowerFields = lowerRows.map(fields)
  if (
    upperFields.some((g) => g.length !== 6) ||
    lowerFields.some((g) => g.length !== 4) ||
    lowerFields.some((g) => !/^\d+(?:\.\d+)?\s*±\s*\d+(?:\.\d+)?$/u.test(nativeRecordText(g[1])))
  )
    return
  const titleAndHeader = [
    owned.filter((i) => i.baseline < full[1][1]),
    owned.filter((i) => i.baseline > full[2][1] && i.rect[3] < full[3][1])
  ]
  const sourceHeaders = titleAndHeader.map((g) => nativeLiteralBaselineGroups(g, h))
  if (sourceHeaders.some((g) => g.length !== 2 || !/^[([][a-z][)\]]/u.test(nativeRecordText(g[0]))))
    return
  const headerFields = sourceHeaders.map((g) => fields(g[1]))
  if (headerFields[0].length !== 6 || headerFields[1].length !== 4) return
  const domains = headerFields[0].map((g, c) => [
    Math.min(
      ...g.map((i) => i.rect[0]),
      ...upperFields.flatMap((row) => row[c].map((i) => i.rect[0]))
    ),
    Math.max(
      ...g.map((i) => i.rect[2]),
      ...upperFields.flatMap((row) => row[c].map((i) => i.rect[2]))
    )
  ])
  const lowerDomains = headerFields[1].map((g, c) => [
    Math.min(
      ...g.map((i) => i.rect[0]),
      ...lowerFields.flatMap((row) => row[c].map((i) => i.rect[0]))
    ),
    Math.max(
      ...g.map((i) => i.rect[2]),
      ...lowerFields.flatMap((row) => row[c].map((i) => i.rect[2]))
    )
  ])
  const joins = [[0], [1, 2], [3, 4], [5]]
  for (let c = 0; c < 4; c++) {
    const join = joins[c]
    domains[join[0]][0] = Math.min(domains[join[0]][0], lowerDomains[c][0])
    domains[join.at(-1)][1] = Math.max(domains[join.at(-1)][1], lowerDomains[c][1])
  }
  if (domains.slice(1).some((d, c) => d[0] - domains[c][1] < h * 0.12)) return
  const cuts = [
      frame[0] - 0.01,
      ...domains.slice(1).map((d, c) => (domains[c][1] + d[0]) / 2),
      frame[2] + 0.01
    ],
    spans = []
  const groups = [
    sourceHeaders[0][0],
    sourceHeaders[0][1],
    ...upperRows,
    sourceHeaders[1][0],
    sourceHeaders[1][1],
    ...lowerRows
  ]
  for (const row of [0, upperRows.length + 2])
    spans.push({ row, column: 0, colSpan: 6, items: groups[row] })
  for (let row = upperRows.length + 3; row < groups.length; row++) {
    const g =
      row === upperRows.length + 3 ? headerFields[1] : lowerFields[row - upperRows.length - 4]
    for (const [c, join] of joins.entries()) {
      if (
        g[c].some(
          (i) => i.rect[0] < cuts[join[0]] - 0.05 || i.rect[2] > cuts[join.at(-1) + 1] + 0.05
        )
      )
        return
      spans.push({ row, column: join[0], colSpan: join.length, items: g[c] })
    }
  }
  if (
    groups.flat().length !== owned.length ||
    new Set(groups.flat()).size !== owned.length ||
    [...sourceHeaders[0][1], ...upper].some((i) => nativeCompleteRecordLane(i, cuts, h) < 0)
  )
    return
  return {
    cuts,
    groups,
    spans,
    consumed: owned,
    cropRect: frame,
    repair: 'native-physical-panel-field-unions-recovered'
  }
}

// Short literal stubs start records; continuation text stays in its source
// gutter until the next complete four-field baseline. This owns wrapped text,
// not mathematical meaning or an inferred grouping label.
export function recoverNativeStubAnchoredRecords(table, items, captions, rules) {
  const proof = nativeRecordFrame(table, items, rules, 0.8, 1.25)
  if (!proof) return
  const { frame, full, h, owned } = proof,
    cuts = nativeModelRecordCuts(table, frame)
  if (cuts.length !== 5 || !hasUniqueNativeRecordCaption(captions, frame, h)) return
  const lane = (i) => nativeCompleteRecordLane(i, cuts, h),
    header = owned.filter((i) => i.baseline < full[1][1]),
    body = owned.filter((i) => i.baseline > full[1][1])
  if (owned.some((i) => lane(i) < 0) || !header.length || !body.length) return
  const titles = cuts.slice(1).map((_, c) => nativeRecordText(header.filter((i) => lane(i) === c)))
  const completeHeader = titles.every((text) => text.trim())
  const comparison =
    !titles[0] &&
    titles.slice(1).every((s) => /\p{L}/u.test(s) && /\[(?:\d|,|\s)+\]|\(this paper\)/u.test(s))
  if (!completeHeader && !comparison) return
  const anchors = body
    .filter((i) => lane(i) === 0 && i.height > h * 0.8 && /\p{L}/u.test(i.text))
    .sort((a, b) => a.baseline - b.baseline)
  if (
    anchors.length < 5 ||
    anchors.length > 20 ||
    anchors.some((i, n) => n && i.baseline - anchors[n - 1].baseline < h)
  )
    return
  const records = anchors.map(() => [])
  for (const i of body) {
    const index = anchors.findLastIndex((a) => i.baseline >= a.baseline - h * 0.6)
    if (index < 0) return
    records[index].push(i)
  }
  for (const [n, record] of records.entries()) {
    if (
      record.filter((i) => lane(i) === 0).length !== 1 ||
      cuts.slice(2).some((_, c) => !record.some((i) => lane(i) === c + 1))
    )
      return
    const start = record.filter((i) => Math.abs(i.baseline - anchors[n].baseline) < h * 0.15)
    if (cuts.slice(1).some((_, c) => !start.some((i) => lane(i) === c))) return
    if (record.some((i) => i.baseline >= (anchors[n + 1]?.baseline ?? frame[3]) - h * 0.6)) return
  }
  // Repeated wraps in the last gutter establish a reference column, even
  // when its printed heading changes. Script offsets alone are insufficient.
  if (
    completeHeader &&
    records.filter((record, n) => {
      const field = record.filter(
        (item) => lane(item) === cuts.length - 2 && item.height >= h * 0.8
      )
      const lead = field.filter((item) => Math.abs(item.baseline - anchors[n].baseline) < h * 0.15)
      const left = Math.min(...lead.map((item) => item.rect[0]))
      return field.some(
        (item) =>
          item.baseline > anchors[n].baseline + h * 0.7 && Math.abs(item.rect[0] - left) < h * 0.25
      )
    }).length < 2
  )
    return
  if (records.flat().length !== body.length || new Set(owned).size !== owned.length) return
  return {
    cuts,
    groups: [header, ...records],
    consumed: owned,
    repair: 'native-stub-anchored-wrapped-records-recovered'
  }
}

// Complete rectangular physical faces can prove a continued value table even
// without a repeated header. A missing internal vertical segment authorizes a
// colspan only inside that same closed horizontal face.
export function recoverNativePhysicalValueFaces(table, items, rules) {
  const crop = table.cropRect,
    h = Math.max(0, ...items.filter((i) => inside(crop, i)).map((i) => i.height))
  if (!h || table.structure.objects.filter((o) => o.label === 'table column').length !== 3) return
  const full = joinHorizontalTableRules(rules, 1)
    .filter(
      (r) =>
        r[1] >= crop[1] - h &&
        r[1] <= crop[3] + h &&
        Math.abs(r[0] - crop[0]) < h &&
        Math.abs(r[2] - crop[2]) < h
    )
    .sort((a, b) => a[1] - b[1])
  if (full.length < 7 || full.length > 20) return
  const frame = [full[0][0], full[0][1], full[0][2], full.at(-1)[1]]
  if (full.some((r) => Math.abs(r[0] - frame[0]) > 1 || Math.abs(r[2] - frame[2]) > 1)) return
  const vertical = rules.filter(
    (r) => Math.abs(r[0] - r[2]) < 0.02 && r[1] >= frame[1] - 1 && r[3] <= frame[3] + 1
  )
  const xs = clusterTableRulePositions(
    vertical.map((r) => r[0]),
    1
  ).sort((a, b) => a - b)
  if (
    xs.length !== 4 ||
    Math.abs(xs[0] - frame[0]) > 1 ||
    Math.abs(xs[3] - frame[2]) > 1 ||
    xs[2] < frame[0] + (frame[2] - frame[0]) * 0.6
  )
    return
  const cuts = xs,
    owned = items.filter(
      (i) =>
        i.text.trim() &&
        i.horizontal &&
        i.rect[0] >= frame[0] &&
        i.rect[2] <= frame[2] &&
        i.baseline > frame[1] &&
        i.baseline < frame[3]
    )
  if (items.some((i) => i.text.trim() && !i.horizontal && inside(frame, i))) return
  const groups = [],
    spans = [],
    coverage = (x, top, bottom) => {
      const segs = vertical
        .filter((r) => Math.abs(r[0] - x) < 1 && r[3] > top && r[1] < bottom)
        .sort((a, b) => a[1] - b[1])
      let end = top
      for (const r of segs) {
        if (r[1] > end + 1) return false
        end = Math.max(end, r[3])
      }
      return end >= bottom - 1
    }
  let separate = 0,
    merged = 0
  for (let row = 0; row < full.length - 1; row++) {
    const top = full[row][1],
      bottom = full[row + 1][1],
      group = owned.filter((i) => i.baseline > top && i.baseline < bottom)
    if (
      !group.length ||
      !coverage(cuts[0], top, bottom) ||
      !coverage(cuts[1], top, bottom) ||
      !coverage(cuts[3], top, bottom)
    )
      return
    const hasDivider = coverage(cuts[2], top, bottom),
      left = group.filter((i) => i.rect[2] <= cuts[1]),
      values = group.filter((i) => i.rect[0] >= cuts[1])
    if (left.length + values.length !== group.length || !values.length || (row && !left.length))
      return
    if (row && (!/\p{L}/u.test(nativeRecordText(left)) || left.some((i) => i.height < h * 0.8)))
      return
    if (hasDivider) {
      if (group.some((i) => nativeCompleteRecordLane(i, cuts, h) < 0)) return
      separate++
    } else {
      // Reject a partial/missing divider instead of guessing a merged face.
      if (vertical.some((r) => Math.abs(r[0] - cuts[2]) < 1 && r[3] > top + 1 && r[1] < bottom - 1))
        return
      spans.push({ row, column: 1, colSpan: 2, items: values })
      merged++
    }
    groups.push(group)
  }
  if (
    separate < 4 ||
    merged < 2 ||
    groups.flat().length !== owned.length ||
    new Set(owned).size !== owned.length
  )
    return
  return {
    cuts,
    groups,
    spans,
    consumed: owned,
    cropRect: [frame[0] - 1, frame[1] - 1, frame[2] + 1, frame[3] + 1],
    repair: 'native-continued-physical-value-faces-recovered'
  }
}
