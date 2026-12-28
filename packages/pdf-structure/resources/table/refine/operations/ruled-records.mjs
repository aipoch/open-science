// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { nativeRecordFrame, nativeRecordText } from './shared.mjs'
import { isAdjacentTableScript, union, inside } from '../../geometry.mjs'
import { captionKind } from '../../../shared/caption-kind.mjs'
import { splitNativeMeasuredFields } from '../../headers/native-header-grid.mjs'
import { joinHorizontalTableRules } from '../../../shared/table-rules.mjs'
import { nativeWholeFontOrigins } from '../../native-leaf-record-repair.mjs'

export function recoverNativeTinyConfigurationRecords(table, items, rules) {
  const proof = nativeRecordFrame(table, items, rules)
  if (!proof || proof.full.length !== 3) return
  const { frame, full, h, owned } = proof
  const header = owned.filter((i) => i.rect[3] < full[1][1]).sort((a, b) => a.rect[0] - b.rect[0])
  if (header.length < 3 || header.some((i) => Math.abs(i.baseline - header[0].baseline) > h * 0.1))
    return
  const body = owned.filter((i) => !header.includes(i))
  const lane = (i) => header.findLastIndex((t) => i.rect[0] >= t.rect[0] - h * 0.1)
  const anchors = body
    .filter((i) => lane(i) === 0 && i.height >= h * 0.8)
    .map((i) => i.baseline)
    .filter((y, n, a) => !a.slice(0, n).some((v) => Math.abs(v - y) < h * 0.2))
    .sort((a, b) => a - b)
  if (
    anchors.length < 3 ||
    anchors.length > 12 ||
    anchors.slice(1).some((y, n) => y - anchors[n] < h)
  )
    return
  const groups = anchors.map(() => [])
  for (const item of body) {
    const distances = anchors.map((y) => Math.abs(y - item.baseline)),
      min = Math.min(...distances)
    if (min > h * 0.6 || distances.filter((d) => Math.abs(d - min) < h * 0.05).length !== 1) return
    groups[distances.indexOf(min)].push(item)
  }
  // A compact record may contain raised components beside normal-height fields.
  // With a single ordinary band per record the standard grid already owns it.
  if (
    !groups.some((group) =>
      group.some(
        (i) =>
          i.height < h * 0.85 &&
          group.some(
            (parent) =>
              parent.height >= h * 0.85 &&
              lane(parent) === lane(i) &&
              isAdjacentTableScript(i, parent)
          )
      )
    )
  )
    return
  const domains = header.map((t, c) => {
    const tokens = body.filter((i) => lane(i) === c)
    return [
      Math.min(t.rect[0], ...tokens.map((i) => i.rect[0])),
      Math.max(t.rect[2], ...tokens.map((i) => i.rect[2]))
    ]
  })
  if (domains.slice(1).some((d, c) => d[0] - domains[c][1] < h * 0.1)) return
  const cuts = [frame[0], ...domains.slice(1).map((d, c) => (d[0] + domains[c][1]) / 2), frame[2]]
  if (
    groups.some((g) => header.some((_, c) => !g.some((i) => lane(i) === c))) ||
    owned.some((i) => lane(i) < 0 || i.rect[2] > cuts[lane(i) + 1] + h * 0.1)
  )
    return
  return {
    cuts,
    groups: [header, ...groups],
    consumed: owned,
    repair: 'native-compact-configuration-records-recovered'
  }
}

// Every horizontal physical face and both native gutters own all field ink.
// This includes a wrapped final field even if the detector omitted its row.
export function recoverNativeRuledFieldFaces(table, items, captions, rules) {
  const proof = nativeRecordFrame(table, items, rules)
  if (!proof || proof.full.length < 5) return
  const { frame, full, h, owned } = proof
  // A short native fraction bar proves the two stacked literal runs within
  // one ruled face. Font boxes may cross its upper rule; their baselines
  // still belong to that face, including the denominator below the model row.
  const fractionTokens = new Set()
  for (const bar of rules) {
    if (Math.abs(bar[3] - bar[1]) > 0.5 || bar[2] - bar[0] < h * 0.2 || bar[2] - bar[0] > h * 3)
      continue
    const face = full.findIndex((r, n) => n && bar[1] > r[1] && bar[1] < full[n + 1]?.[1])
    if (face < 1) continue
    const parts = owned.filter(
      (i) =>
        i.baseline > full[face][1] &&
        i.baseline < full[face + 1][1] &&
        i.rect[0] >= bar[0] - 0.1 &&
        i.rect[2] <= bar[2] + 0.1 &&
        i.height < h * 0.85
    )
    if (
      parts.some((i) => i.baseline < bar[1]) &&
      parts.some((i) => (i.rect[1] + i.rect[3]) / 2 > bar[1])
    )
      for (const item of parts) fractionTokens.add(item)
  }
  const mathFaces = fractionTokens.size > 0
  if (
    captions.filter(
      (c) =>
        captionKind(c.lines?.[0]) === 'table' &&
        c.rect[3] < frame[1] &&
        frame[1] - c.rect[3] < h * 8 &&
        c.rect[0] < frame[2] &&
        c.rect[2] > frame[0]
    ).length !== 1
  )
    return
  const header = owned
    .filter((i) => i.rect[1] > frame[1] && i.rect[3] < full[1][1])
    .sort((a, b) => a.rect[0] - b.rect[0])
  if (
    header.length !== 2 ||
    header.some(
      (i) =>
        !/^\p{L}[\p{L} -]{0,31}$/u.test(i.text.trim()) ||
        Math.abs(i.baseline - header[0].baseline) > h * 0.15
    ) ||
    header[1].rect[0] - header[0].rect[2] < h * (mathFaces ? 1 : 3)
  )
    return
  const groups = [header]
  const leftLimit = mathFaces ? header[0].rect[2] + 0.1 : header[1].rect[0] - h
  for (let n = 1; n < full.length - 1; n++) {
    if (full[n + 1][1] - full[n][1] < h || full[n + 1][1] - full[n][1] > h * 4) return
    const face = owned.filter((i) =>
      mathFaces
        ? i.baseline > full[n][1] && i.baseline < full[n + 1][1]
        : i.rect[1] > full[n][1] && i.rect[3] < full[n + 1][1]
    )
    const left = face.filter((i) => i.rect[0] < leftLimit),
      right = face.filter((i) => !left.includes(i))
    if (mathFaces) {
      const anchors = left.filter((i) => i.height >= h * 0.85)
      if (
        !anchors.length ||
        !right.length ||
        face.some((i) => i.rect[1] < full[n][1] - h * 0.3) ||
        anchors.some((i) => Math.abs(i.baseline - anchors[0].baseline) > h * 0.15) ||
        face.some(
          (i) =>
            !fractionTokens.has(i) &&
            Math.abs(i.baseline - anchors[0].baseline) > h * 0.3 &&
            !face.some(
              (parent) =>
                /\p{L}/u.test(parent.text) &&
                parent.height >= h * 0.85 &&
                isAdjacentTableScript(i, parent)
            )
        )
      )
        return
      groups.push(face)
      continue
    }
    if (
      !left.length ||
      !right.length ||
      Math.min(...left.map((i) => i.rect[0])) < header[0].rect[0] - h * 0.1 ||
      Math.abs(
        Math.min(...left.map((i) => i.baseline)) -
          Math.min(...right.filter((i) => i.height >= h * 0.8).map((i) => i.baseline))
      ) >
        h * 0.2 ||
      left.some((i) => Math.abs(i.baseline - left[0].baseline) > h * 0.15)
    )
      return
    groups.push(face)
  }
  if (groups.flat().length !== owned.length || new Set(groups.flat()).size !== owned.length) return
  const left = owned.filter((i) => i.rect[0] < leftLimit),
    right = owned.filter((i) => !left.includes(i))
  const gap = [Math.max(...left.map((i) => i.rect[2])), Math.min(...right.map((i) => i.rect[0]))]
  if (gap[1] - gap[0] < h * 0.5) return
  const cuts = [frame[0], (gap[0] + gap[1]) / 2, frame[2]]
  if (owned.some((i) => i.rect[0] < cuts[1] && i.rect[2] > cuts[1])) return
  return {
    cuts,
    groups,
    consumed: owned,
    rowRects: full
      .slice(1)
      .map((r, n) => [
        frame[0],
        Math.min(full[n][1], ...groups[n].map((i) => i.rect[1])),
        frame[2],
        Math.max(r[1], ...groups[n].map((i) => i.rect[3]))
      ]),
    repair: 'native-closed-field-faces-recovered'
  }
}

export function recoverNativeMeasuredFourLeafRecords(table, items, captions, rules, runs) {
  const proof = nativeRecordFrame(table, items, rules, 0.8, 1.25)
  if (!proof || proof.full.length !== 3) return
  const { frame, full, h, owned } = proof
  if (
    captions.filter(
      (c) =>
        captionKind(c.lines?.[0]) === 'table' &&
        c.rect[3] < frame[1] &&
        frame[1] - c.rect[3] < h * 8 &&
        c.rect[0] < frame[2] &&
        c.rect[2] > frame[0]
    ).length !== 1
  )
    return
  const originalHeader = owned.filter((i) => i.rect[3] < full[1][1])
  const ys = [...new Set(originalHeader.map((i) => i.baseline))].sort((a, b) => a - b)
  if (ys.length !== 2 || ys[1] - ys[0] < h * 0.8 || ys[1] - ys[0] > h * 2) return
  const upper = originalHeader.filter((i) => Math.abs(i.baseline - ys[0]) < h * 0.1)
  const originalLeaf = originalHeader.filter((i) => Math.abs(i.baseline - ys[1]) < h * 0.1)
  const splitLeaf = originalLeaf.map((i) => splitNativeMeasuredFields(i, runs, h))
  if (splitLeaf.some((g) => !g)) return
  const leaves = splitLeaf.flat().sort((a, b) => a.rect[0] - b.rect[0])
  if (leaves.length !== 4 || leaves.some((i) => !/[\p{L}]/u.test(i.text))) return
  const originalBody = owned.filter((i) => !originalHeader.includes(i))
  const splitBody = originalBody.map((i) => splitNativeMeasuredFields(i, runs, h))
  if (splitBody.some((g) => !g)) return
  const source = splitBody.flat().sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0]),
    records = []
  for (const i of source) {
    const row = records.at(-1)
    if (row && Math.abs(row[0].baseline - i.baseline) < h * 0.15) row.push(i)
    else records.push([i])
  }
  const complete = records.filter((g) => g.length === 4)
  if (complete.length < 3 || complete[0] !== records[0]) return
  const domains = leaves.map((i, c) => [
    Math.min(i.rect[0], ...complete.map((g) => g[c].rect[0])),
    Math.max(i.rect[2], ...complete.map((g) => g[c].rect[2]))
  ])
  if (domains.slice(1).some((d, c) => d[0] - domains[c][1] < h * 0.15)) return
  const cuts = [frame[0], ...domains.slice(1).map((d, c) => (domains[c][1] + d[0]) / 2), frame[2]]
  const lane = (i) =>
    cuts.slice(1).findIndex((x, c) => i.rect[0] >= cuts[c] - 0.02 && i.rect[2] <= x + 0.02)
  if (source.some((i) => lane(i) < 0) || complete.some((g) => g.some((i, c) => lane(i) !== c)))
    return
  for (const record of records) {
    const fields = cuts.slice(1).map((_, c) => record.filter((i) => lane(i) === c))
    if (fields.every((f) => f.length)) {
      if (
        fields.slice(0, 2).some((f) => !/[\p{L}]/u.test(nativeRecordText(f))) ||
        !/^[\d,]+$/u.test(nativeRecordText(fields[2])) ||
        !/^\d+(?:\.\d+)?%?$/u.test(nativeRecordText(fields[3]))
      )
        return
    } else if (
      fields[1].length ||
      fields[2].length ||
      !/^AUC, /u.test(nativeRecordText(fields[0])) ||
      !/^0\.\d+$/u.test(nativeRecordText(fields[3]))
    )
      return
  }
  const parent = union(upper)
  const underline = joinHorizontalTableRules(rules).filter(
    (r) =>
      r[1] > parent[3] &&
      r[1] < Math.min(...leaves.map((i) => i.rect[1])) &&
      r[0] > cuts[3] - h * 0.5 &&
      r[2] < cuts[4] + h * 0.5 &&
      r[0] < parent[0] + h * 0.4 &&
      r[2] > parent[2] - h * 0.4
  )
  if (underline.length !== 1) return
  const boundary = underline[0][1]
  const headerCells = [
    {
      row: 0,
      column: 3,
      rowSpan: 1,
      colSpan: 1,
      rect: [Math.min(cuts[3], parent[0]), frame[1], Math.max(cuts[4], parent[2]), boundary],
      text: nativeRecordText(upper),
      sourceTokens: upper,
      sourceRects: upper.map((i) => i.rect)
    },
    ...leaves.map((i, column) => ({
      row: 1,
      column,
      rowSpan: 1,
      colSpan: 1,
      rect: [cuts[column], boundary, cuts[column + 1], full[1][1]],
      text: i.text,
      sourceTokens: [i],
      sourceRects: [i.rect]
    }))
  ]
  return {
    cuts,
    groups: [upper, leaves, ...records],
    headerCells,
    headerRows: 2,
    rowRects: [
      [frame[0], frame[1], frame[2], boundary],
      [frame[0], boundary, frame[2], full[1][1]]
    ],
    consumed: [...originalHeader, ...originalBody],
    repair: 'native-measured-four-leaf-records-recovered'
  }
}

export function recoverNativeOperatorRecords(items, crop) {
  if (items.some((item) => !item.horizontal && item.text.trim())) return
  const source = items.filter((item) => item.horizontal && item.text.trim())
  const input = source.filter((item) => item.text.trim() === 'Input')
  const operator = source.filter((item) => item.text.trim() === 'Operator')
  if (input.length !== 1 || operator.length !== 1) return
  const height = operator[0].height
  const header = source
    .filter((item) => Math.abs(item.baseline - operator[0].baseline) < height * 0.25)
    .sort((a, b) => a.rect[0] - b.rect[0])
  const names = header.map((item) => item.text.trim()).join('|')
  if (!['Input|Operator|Output', 'Input|Operator|t|c|n|s'].includes(names)) return
  const cuts = [
    crop[0],
    ...header.slice(1).map((item, index) => (item.rect[0] + header[index].rect[2]) / 2),
    crop[2]
  ]
  const laneOf = (item) =>
    cuts.slice(1).findIndex((right) => (item.rect[0] + item.rect[2]) / 2 < right)
  if (
    header.length === 6 &&
    source.some((item) => {
      const lane = laneOf(item)
      return (
        lane < 0 ||
        item.rect[0] < cuts[lane] - height * 0.3 ||
        item.rect[2] > cuts[lane + 1] + height * 0.3
      )
    })
  )
    return
  const anchors = source
    .filter(
      (item) =>
        laneOf(item) === 1 &&
        item.baseline > operator[0].baseline + height * 0.5 &&
        /^(?:bottleneck|conv2d|avgpool|Conv2D,|Depthwise,|Linear)$/u.test(item.text.trim())
    )
    .sort((a, b) => a.baseline - b.baseline)
  if (
    anchors.length < 3 ||
    anchors.length > 40 ||
    anchors.some(
      (item, index) => index && item.baseline - anchors[index - 1].baseline < height * 0.8
    )
  )
    return
  const groups = [header, ...anchors.map(() => [])]
  for (const item of source.filter((item) => !header.includes(item))) {
    const distances = anchors.map((anchor) => Math.abs(item.baseline - anchor.baseline))
    const min = Math.min(...distances)
    if (
      min > height * 0.8 ||
      distances.filter((distance) => Math.abs(distance - min) < height * 0.05).length !== 1
    )
      return
    groups[distances.indexOf(min) + 1].push(item)
  }
  if (
    groups.flat().length !== source.length ||
    groups.slice(1).some((group) => {
      const lanes = cuts
        .slice(1)
        .map((_, column) => group.filter((item) => laneOf(item) === column))
      return (
        lanes.some((lane) => !lane.length) ||
        (header.length === 6 &&
          (!/^\d+(?:\s*×\s*\d+)+$/u.test(nativeRecordText(lanes[0])) ||
            !/^(?:bottleneck|conv2d(?:\s+\d+\s*×\s*\d+)?|avgpool\s+\d+\s*×\s*\d+)$/u.test(
              nativeRecordText(lanes[1])
            ) ||
            lanes.slice(2).some((lane) => !/^(?:\d+|[-−—]|k)$/u.test(nativeRecordText(lane)))))
      )
    })
  )
    return
  // The recognized header establishes the body scale before smaller fraction
  // glyphs start a record's reading-order row.
  return { cuts, groups, baselineHeight: height, repair: 'native-operator-records-recovered' }
}

export function recoverNativeAcquisitionRecords(items, crop, rules) {
  if (items.some((item) => !item.horizontal && item.text.trim())) return
  const source = items.filter((item) => item.horizontal && item.text.trim())
  if (
    !source.some((item) => item.text.trim() === 'Sequence') ||
    !source.some((item) => item.text.trim() === 'resolution')
  )
    return
  const fields = source
    .filter((item) => /^\d+(?:\.\d+)?T$/u.test(item.text.trim()))
    .sort((a, b) => a.rect[0] - b.rect[0])
  if (
    fields.length !== 3 ||
    fields.some((item) => Math.abs(item.baseline - fields[0].baseline) > item.height * 0.2)
  )
    return
  const height = fields[0].height
  const horizontal = rules
    .filter(
      (rule) =>
        Math.abs(rule[1] - rule[3]) < 0.5 &&
        rule[0] >= crop[0] - 2 &&
        rule[2] <= crop[2] + 2 &&
        rule[2] - rule[0] > (crop[2] - crop[0]) * 0.9
    )
    .sort((a, b) => a[1] - b[1])
  if (horizontal.length !== 4) return
  const cuts = [
    ...new Set(
      rules
        .filter(
          (rule) =>
            Math.abs(rule[0] - rule[2]) < 0.5 &&
            rule[1] >= horizontal[0][1] &&
            rule[3] <= horizontal.at(-1)[1]
        )
        .map((rule) => rule[0])
    )
  ].sort((a, b) => a - b)
  if (
    cuts.length !== 5 ||
    Math.abs(cuts[0] - horizontal[0][0]) > 1 ||
    Math.abs(cuts.at(-1) - horizontal[0][2]) > 1
  )
    return
  const groups = [[], [], []]
  for (const item of source) {
    const row = horizontal.slice(1).findIndex((rule) => item.baseline <= rule[1] + height * 0.05)
    const column = cuts.slice(1).findIndex((right) => (item.rect[0] + item.rect[2]) / 2 < right)
    if (
      row < 0 ||
      column < 0 ||
      item.rect[0] < cuts[column] - height * 0.25 ||
      item.rect[2] > cuts[column + 1] + height * 0.25
    )
      return
    groups[row].push(item)
  }
  if (
    groups[0].length !== 3 ||
    !fields.every((item) => groups[0].includes(item)) ||
    !groups[1].some((item) => item.text.trim() === 'Sequence') ||
    !groups[2].some((item) => item.text.trim() === 'resolution') ||
    groups[2].filter((item) => /mm/u.test(item.text)).length !== 3
  )
    return
  return { cuts, groups, repair: 'native-acquisition-records-recovered' }
}

// This proof is also exposed to the crop pass: the last source column may be
// outside the detector box, even though every native record has its own lane.
export function recoverNativeSparsePairedRuledColumns(table, pageItems, captions, rules) {
  const crop = table?.cropRect,
    page = Number(/^page-(\d+)-/.exec(table?.id ?? '')?.[1])
  if (
    !crop?.every(Number.isFinite) ||
    table.columnCount !== 3 ||
    !Array.isArray(pageItems) ||
    !Array.isArray(rules)
  )
    return
  const width = crop[2] - crop[0]
  const text = pageItems.filter(
    (item) =>
      item.horizontal &&
      typeof item.text === 'string' &&
      item.text.trim() &&
      item.rect?.every(Number.isFinite) &&
      item.rect[0] < crop[2] &&
      item.rect[2] > crop[0] &&
      item.rect[1] < crop[3] &&
      item.rect[3] > crop[1]
  )
  const heights = text
    .map((item) => item.height)
    .filter((h) => h > 0)
    .sort((a, b) => a - b)
  const h = heights[heights.length >> 1]
  if (!(h > 0) || text.length < 10) return
  const titles = captions.filter(
    (caption) =>
      caption.page === page &&
      captionKind(caption.lines?.[0] ?? '') === 'table' &&
      caption.rect?.every(Number.isFinite) &&
      caption.rect[0] < crop[2] &&
      caption.rect[2] > crop[0] &&
      ((caption.rect[3] <= crop[1] && crop[1] - caption.rect[3] <= h * 4) ||
        (caption.rect[1] >= crop[3] && caption.rect[1] - crop[3] <= h * 4))
  )
  if (titles.length !== 1) return
  const horizontal = joinHorizontalTableRules(rules)
    .filter(
      (rule) =>
        rule.every(Number.isFinite) &&
        rule[1] === rule[3] &&
        rule[1] >= crop[1] - h * 0.2 &&
        rule[1] <= crop[3] + h * 0.2 &&
        rule[0] >= crop[0] - h * 0.5 &&
        rule[2] <= crop[2] + h * 0.5 &&
        rule[2] - rule[0] >= width * 0.9
    )
    .sort((a, b) => a[1] - b[1])
  if (
    horizontal.length < 6 ||
    horizontal.some(
      (rule) =>
        Math.abs(rule[0] - horizontal[0][0]) > 0.5 || Math.abs(rule[2] - horizontal[0][2]) > 0.5
    )
  )
    return
  const vertical = rules.filter(
    (rule) =>
      rule.every(Number.isFinite) &&
      Math.abs(rule[0] - rule[2]) <= 0.05 &&
      rule[1] < horizontal.at(-1)[1] &&
      rule[3] > horizontal[0][1]
  )
  const rails = []
  for (const rule of vertical.sort((a, b) => a[0] - b[0])) {
    const prior = rails.at(-1)
    if (prior && Math.abs(prior.x - rule[0]) <= 0.5) prior.rules.push(rule)
    else rails.push({ x: rule[0], rules: [rule] })
  }
  if (
    rails.length !== 5 ||
    Math.abs(rails[0].x - horizontal[0][0]) > 1 ||
    Math.abs(rails.at(-1).x - horizontal[0][2]) > 1
  )
    return
  const bands = horizontal.slice(0, -1).map((rule, row) => {
    const top = rule[1],
      bottom = horizontal[row + 1][1]
    if (!(bottom > top)) return
    const closed = rails.every(({ rules: segments }) =>
      segments.some((segment) => segment[1] <= top + 1 && segment[3] >= bottom - 1)
    )
    return closed ? [top, bottom] : undefined
  })
  if (bands.some((band) => !band) || bands.length < 5 || bands.length !== table.rowCount + 1) return
  const cuts = rails.map(({ x }) => x)
  const lane = (item) =>
    cuts
      .slice(1)
      .findIndex((right, column) => item.rect[0] >= cuts[column] && item.rect[2] <= right)
  const groups = bands.map(([top, bottom]) =>
    text
      .filter((item) => item.baseline > top && item.baseline <= bottom)
      .sort((a, b) => a.rect[1] - b.rect[1] || a.rect[0] - b.rect[0])
  )
  if (
    groups.some((group) => !group.length || group.some((item) => lane(item) < 0)) ||
    groups[0].length !== 4 ||
    groups.flat().length !== text.length
  )
    return
  const header = groups[0].slice().sort((a, b) => a.rect[0] - b.rect[0]),
    headerLanes = header.map(lane),
    labels = header.map((item) => nativeRecordText([item]).trim())
  if (
    headerLanes.some((column, index) => column !== index) ||
    !labels[0] ||
    labels[0] !== labels[2] ||
    !labels[1] ||
    labels[1] !== labels[3] ||
    header.some((item) => !nativeWholeFontOrigins([item])?.length)
  )
    return
  const body = groups.slice(1)
  if (
    body.length < 3 ||
    body.some((group) => {
      const columns = group.map(lane)
      return !columns.includes(0) || !columns.includes(2) || columns.some((column) => column % 2)
    })
  )
    return
  const source = groups.flat()
  const origins = nativeWholeFontOrigins(source)
  if (!origins || origins.length !== source.length) return
  return {
    cuts,
    groups,
    rowRects: bands.map(([top, bottom], row) => [
      cuts[0],
      Math.min(top, ...groups[row].map((item) => item.rect[1])),
      cuts.at(-1),
      Math.max(bottom, ...groups[row].map((item) => item.rect[3]))
    ]),
    headerRows: 1,
    headerCells: header.map((item, column) => ({
      row: 0,
      column,
      rowSpan: 1,
      colSpan: 1,
      rect: [
        cuts[column],
        Math.min(bands[0][0], item.rect[1]),
        cuts[column + 1],
        Math.max(bands[0][1], item.rect[3])
      ],
      text: nativeRecordText([item]),
      sourceRects: [item.rect],
      sourceTokens: [item],
      sourceItems: nativeWholeFontOrigins([item])
    })),
    consumed: source,
    cropRect: [
      Math.min(crop[0], cuts[0] - 0.5),
      crop[1],
      Math.max(crop[2], cuts.at(-1) + 0.5),
      crop[3]
    ],
    repair: 'native-sparse-paired-ruled-columns-recovered'
  }
}

export function recoverNativeSingleBodyRuledColumns(table, pageItems, captions, rules) {
  const crop = table.cropRect
  if (
    !crop ||
    ![0, 1].includes(table.rowCount) ||
    !captions.some((caption) => captionKind(caption.lines?.[0] ?? '') === 'table') ||
    !Array.isArray(pageItems) ||
    !Array.isArray(rules)
  )
    return
  const width = crop[2] - crop[0]
  const height = pageItems
    .filter(
      (item) =>
        item.horizontal &&
        item.rect[0] >= crop[0] &&
        item.rect[2] <= crop[2] &&
        item.rect[1] <= crop[3] &&
        item.rect[3] >= crop[1]
    )
    .map((item) => item.height)
    .filter((value) => value > 0)
    .sort((a, b) => a - b)
  const medianHeight = height[height.length >> 1]
  if (!(medianHeight > 0)) return
  const horizontal = joinHorizontalTableRules(rules)
    .filter(
      (rule) =>
        rule[1] === rule[3] &&
        rule[1] >= crop[1] &&
        rule[1] <= crop[3] &&
        rule[0] >= crop[0] - medianHeight * 0.2 &&
        rule[2] <= crop[2] + medianHeight * 0.2 &&
        rule[2] - rule[0] >= width * 0.9
    )
    .sort((a, b) => a[1] - b[1])
  if (
    horizontal.length !== 3 ||
    horizontal.some(
      (rule) =>
        Math.abs(rule[0] - horizontal[0][0]) > 0.5 || Math.abs(rule[2] - horizontal[0][2]) > 0.5
    )
  )
    return
  const [top, separator, bottom] = horizontal.map((rule) => rule[1])
  const source = pageItems.filter(
    (item) =>
      item.horizontal &&
      item.text.trim() &&
      item.rect[0] >= horizontal[0][0] &&
      item.rect[2] <= horizontal[0][2] &&
      item.baseline > top &&
      item.baseline < bottom
  )
  const header = source.filter((item) => item.baseline <= separator)
  const body = source.filter((item) => item.baseline > separator)
  if (header.length < 4 || body.length < 4) return
  const orderedHeader = header.slice().sort((a, b) => a.rect[0] - b.rect[0])
  const groups = []
  for (const item of orderedHeader) {
    const prior = groups.at(-1)?.at(-1)
    if (prior && item.rect[0] - prior.rect[2] > medianHeight * 1.1) groups.push([item])
    else if (groups.length) groups.at(-1).push(item)
    else groups.push([item])
  }
  if (groups.length !== 4 || groups.some((group) => group.length === 0)) return
  const cuts = [horizontal[0][0]]
  for (let index = 1; index < groups.length; index++) {
    const left = Math.max(...groups[index - 1].map((item) => item.rect[2]))
    const right = Math.min(...groups[index].map((item) => item.rect[0]))
    if (right <= left || right - left > medianHeight * 3) return
    cuts.push((left + right) / 2)
  }
  cuts.push(horizontal[0][2])
  if (cuts.some((cut, index) => index && cut <= cuts[index - 1])) return
  const lanes = [header, body].map(() => Array.from({ length: 4 }, () => []))
  for (const item of body) {
    const column = cuts.slice(1).findIndex((right) => (item.rect[0] + item.rect[2]) / 2 < right)
    if (column < 0 || item.rect[0] < cuts[column] || item.rect[2] > cuts[column + 1]) return
    lanes[1][column].push(item)
  }
  if (lanes[1].some((lane) => lane.length === 0)) return
  // Separate full-sized records are not numerator/denominator continuations.
  // A single model row is insufficient evidence to merge two complete lanes.
  const completeBaselines = lanes[1][0]
    .filter(
      (anchor) =>
        anchor.height >= medianHeight * 0.8 &&
        lanes[1].every((lane) =>
          lane.some(
            (item) =>
              item.height >= medianHeight * 0.8 &&
              Math.abs(item.baseline - anchor.baseline) < medianHeight * 0.2
          )
        )
    )
    .map((item) => item.baseline)
  if (
    completeBaselines.some((y) =>
      completeBaselines.some((other) => Math.abs(y - other) > medianHeight * 0.75)
    )
  )
    return
  const rowRects = [
    [cuts[0], top, cuts.at(-1), separator],
    [cuts[0], separator, cuts.at(-1), bottom]
  ]
  const headerCells = groups.map((items, column) => {
    const sourceItems = nativeWholeFontOrigins(items)
    if (!sourceItems?.length) return undefined
    return {
      row: 0,
      column,
      rowSpan: 1,
      colSpan: 1,
      rect: [cuts[column], top, cuts[column + 1], separator],
      text: nativeRecordText(items),
      sourceRects: items.map((item) => item.rect),
      sourceTokens: items,
      sourceItems
    }
  })
  if (headerCells.some((cell) => !cell)) return
  if (
    source.some((item) => !nativeWholeFontOrigins([item])?.length) ||
    lanes[1].flat().length !== body.length
  )
    return
  return {
    cuts,
    groups: [header, body],
    rowRects,
    headerRows: 1,
    headerCells,
    repair: 'native-ruled-two-row-math-table-recovered'
  }
}

export function recoverNativeRuledMetricRecords(table, pageItems, rules) {
  const crop = table.cropRect
  const inCrop = pageItems.filter((i) => i.horizontal && i.text.trim() && inside(crop, i))
  if (!inCrop.length) return
  const heights = inCrop.map((i) => i.height).sort((a, b) => a - b)
  const height = heights[heights.length >> 1]
  const horizontal = rules
    .filter(
      (rule) =>
        Math.abs(rule[1] - rule[3]) < 0.5 &&
        rule[1] >= crop[1] - height &&
        rule[1] <= crop[3] + height &&
        rule[0] >= crop[0] - height &&
        rule[2] <= crop[2] + height * 1.2 &&
        rule[2] - rule[0] > (crop[2] - crop[0]) * 0.9
    )
    .sort((a, b) => a[1] - b[1])
  if (
    horizontal.length < 5 ||
    horizontal.length % 2 !== 1 ||
    horizontal.some(
      (rule) =>
        Math.abs(rule[0] - horizontal[0][0]) > 0.5 || Math.abs(rule[2] - horizontal[0][2]) > 0.5
    )
  )
    return
  const cuts = [
    ...new Set(
      rules
        .filter(
          (rule) =>
            Math.abs(rule[0] - rule[2]) < 0.5 &&
            rule[1] >= horizontal[1][1] &&
            rule[3] <= horizontal.at(-1)[1]
        )
        .map((rule) => rule[0])
    )
  ].sort((a, b) => a - b)
  if (
    cuts.length < 5 ||
    Math.abs(cuts[0] - horizontal[0][0]) > 0.5 ||
    Math.abs(cuts.at(-1) - horizontal[0][2]) > 0.5
  )
    return
  const frame = [cuts[0], horizontal[0][1] - height * 0.25, cuts.at(-1), horizontal.at(-1)[1]]
  const source = pageItems.filter((item) => inside(frame, item) && item.text.trim())
  if (source.some((item) => !item.horizontal)) return
  const groups = horizontal.slice(1).map(() => [])
  for (const item of source) {
    const row = horizontal.slice(1).findIndex((rule) => item.baseline <= rule[1] + height * 0.05)
    if (row < 0) return
    groups[row].push(item)
  }
  if (!groups[0].length) return
  const laneOf = (item) =>
    cuts.slice(1).findIndex((right) => (item.rect[0] + item.rect[2]) / 2 < right)
  const splitRuledRun = (item, values) => {
    const column = cuts.slice(1).findIndex((right) => item.rect[0] < right)
    const end = cuts.slice(1).findIndex((right) => item.rect[2] <= right + height * 0.1)
    if (column < 0 || end - column + 1 !== values.length) return []
    return values.map((text, index) => ({
      ...item,
      text,
      rect: [
        Math.max(item.rect[0], cuts[column + index]),
        item.rect[1],
        Math.min(item.rect[2], cuts[column + index + 1]),
        item.rect[3]
      ]
    }))
  }
  const leaves = groups[1].slice().sort((a, b) => a.rect[0] - b.rect[0])
  // Two explicit labels in one native text run still have distinct ruled
  // leaves. Partition that run at the actual rule, never at an estimated
  // character width; the original run is consumed only once by this proof.
  const splitLeaves = []
  for (const item of leaves) {
    const column = cuts.slice(1).findIndex((x) => item.rect[0] < x)
    if (column < 0) return
    if (item.rect[2] <= cuts[column + 1] + height * 0.1) {
      splitLeaves.push(item)
      continue
    }
    // Parenthesized qualifiers belong to the preceding label. Every label
    // must account for exactly one of the physical leaves crossed by the run.
    const values = item.text.trim().split(/\s+(?!\()/u)
    const parts = splitRuledRun(item, values)
    if (!parts.length) return
    splitLeaves.push(...parts)
  }
  groups[1] = splitLeaves
  if (!splitLeaves.length || new Set(splitLeaves.map(laneOf)).size !== splitLeaves.length) return
  const statisticLabels = []
  for (let row = 2; row < groups.length; row++) {
    const pieces = []
    for (const item of groups[row]) {
      const parts =
        item.rect[2] <= cuts[laneOf(item) + 1] + height * 0.1 &&
        item.rect[0] >= cuts[laneOf(item)] - height * 0.1
          ? [item]
          : splitRuledRun(item, item.text.trim().split(/\s+/u))
      if (!parts.length) return
      pieces.push(...parts)
    }
    groups[row] = pieces
    const lanes = cuts
      .slice(1)
      .map((_, column) => groups[row].filter((item) => laneOf(item) === column))
    const statistic = nativeRecordText(lanes[1]),
      parity = row % 2
    if (
      !statistic ||
      statisticLabels[1 - parity] === statistic ||
      (statisticLabels[parity] !== undefined && statisticLabels[parity] !== statistic) ||
      Boolean(nativeRecordText(lanes[0])) !== (row % 2 === 0) ||
      lanes
        .slice(2)
        .some(
          (lane) => lane.length !== 1 || !/^(?:\d+(?:\.+\d+)?|inf|-)$/u.test(lane[0].text.trim())
        )
    )
      return
    statisticLabels[parity] = statistic
  }
  const parentCuts = [
    ...new Set(
      rules
        .filter(
          (rule) =>
            Math.abs(rule[0] - rule[2]) < 0.5 &&
            rule[1] >= horizontal[0][1] &&
            rule[3] <= horizontal[1][1]
        )
        .map((rule) => rule[0])
    )
  ].sort((a, b) => a - b)
  const spans = groups[0].map((item) => {
    const parent = parentCuts.slice(1).findIndex((right) => item.rect[2] <= right + height * 0.1)
    const column = cuts.findIndex((left) => Math.abs(left - parentCuts[parent]) < 0.5)
    const end = cuts.findIndex((right) => Math.abs(right - parentCuts[parent + 1]) < 0.5)
    return { row: 0, column, colSpan: end - column, item }
  })
  if (
    parentCuts.length < 3 ||
    !spans.some((span) => span.colSpan > 1) ||
    new Set(spans.map((span) => span.column)).size !== spans.length ||
    spans.some(
      (span) =>
        span.column < 0 || span.colSpan < 1 || span.item.rect[0] < cuts[span.column] - height * 0.1
    )
  )
    return
  return {
    cuts,
    groups,
    consumed: source,
    repair: 'native-ruled-metric-records-recovered',
    spans,
    cropRect: [
      Math.min(crop[0], frame[0]),
      Math.min(crop[1], frame[1]),
      Math.max(crop[2], frame[2] + 1),
      crop[3]
    ]
  }
}
