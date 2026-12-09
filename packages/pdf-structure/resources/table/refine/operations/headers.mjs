// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import {
  recoverUnderlinedCohortPairHeaderBands,
  recoverRuledHeaderBands,
  recoverNativeHeaderHierarchy,
  recoverSiblingHeaderBands
} from '../../source-records.mjs'
import { joinHorizontalTableRules } from '../../../shared/table-rules.mjs'
import { isAdjacentTableScript, inside, union } from '../../geometry.mjs'
import { intersectionArea as intersect } from '../../../shared/geometry.mjs'

export function recoverSourceHeaderTree(source, cuts, rules, top, bottom) {
  const cohortPair = recoverUnderlinedCohortPairHeaderBands(source, cuts, rules, top, bottom)
  if (cohortPair) return cohortPair
  const height = Math.max(...source.map((item) => item.height))
  const sourceTop = Math.min(...source.map((item) => item.rect[1]))
  const nativeTops = [
    ...new Set(
      joinHorizontalTableRules(rules)
        .filter(
          (rule) =>
            Math.abs(rule[1] - top) < height &&
            rule[1] < sourceTop &&
            rule[0] <= cuts[0] + height &&
            rule[2] >= cuts.at(-1) - height
        )
        .map((rule) => rule[1])
    )
  ]
  const headerTop = nativeTops.length === 1 ? nativeTops[0] : top
  const partitioned = recoverRuledHeaderBands(source, cuts, rules, headerTop, bottom)
  const parents = partitioned?.spans.filter((s) => s.row === 0 && s.colSpan >= 2) ?? []
  if (
    partitioned?.rows.length === 2 &&
    parents.length >= 2 &&
    parents.every((p) =>
      rules.some(
        (r) =>
          r[0] === r[2] &&
          Math.abs(r[0] - cuts[p.column]) < height &&
          r[1] < sourceTop &&
          r[3] >= partitioned.rows[0][3]
      )
    )
  )
    return partitioned
  const hierarchy = recoverNativeHeaderHierarchy(source, cuts, rules, headerTop, bottom)
  if (
    hierarchy?.rows.length >= 3 &&
    hierarchy.spans.filter((span) => span.row === 0 && span.colSpan >= 2).length >= 2 &&
    hasNativeNestedHeader(hierarchy, cuts, rules, height, source) &&
    joinHorizontalTableRules(rules).some(
      (rule) =>
        Math.abs(rule[1] - top) < height &&
        rule[1] < Math.min(...source.map((item) => item.rect[1])) &&
        rule[0] <= cuts[0] + height &&
        rule[2] >= cuts.at(-1) - height
    )
  )
    return hierarchy
  const siblings = recoverSiblingHeaderBands(source, cuts, rules, top, bottom)
  if (siblings?.spans.some((span) => span.row === 1 && span.colSpan >= 2)) return siblings
}

// Native underlines must partition a parent into independently ruled children.
// Keep the same bounded alignment witness with a continuous bottom border or
// a source-separated header whose bottom border is interrupted.
export function hasNativeNestedHeader(header, cuts, rules, height, source = []) {
  const parents = header?.spans.filter((s) => s.row === 0 && s.colSpan >= 3) ?? []
  const partitions = parents.map((parent) => ({
    parent,
    children: header.spans
      .filter(
        (s) =>
          s.row === 1 &&
          s.colSpan >= 2 &&
          s.column >= parent.column &&
          s.column + s.colSpan <= parent.column + parent.colSpan
      )
      .sort((a, b) => a.column - b.column)
  }))
  return (
    header?.rows.length >= 3 &&
    // Replacing the header replaces every parent. A partial native tree must
    // not discard a correctly merged model child beside a complete peer.
    partitions.every(({ parent, children }) => {
      if (children.length < 2) return false
      const occupied = new Set(
        children.flatMap((child) =>
          Array.from({ length: child.colSpan }, (_, n) => child.column + n)
        )
      )
      for (let c = parent.column; c < parent.column + parent.colSpan; c++) {
        if (occupied.has(c)) continue
        // A final independent probability leaf need not share the sibling
        // count-pair underline. Its source label and adjacent scripts own
        // the singleton column, with no competing descendant text.
        const glyphs = source.filter(
          (item) => item.rect[0] >= cuts[c] && item.rect[2] <= cuts[c + 1]
        )
        const label = glyphs.filter((item) => /^p$/i.test(item.text))
        if (
          label.length !== 1 ||
          glyphs.some(
            (item) =>
              item !== label[0] &&
              (!/^[a-z](?:,[a-z])*$/i.test(item.text) || !isAdjacentTableScript(item, label[0]))
          ) ||
          label[0].rect[1] < header.rows[1][1] ||
          label[0].rect[3] > header.rows.at(-1)[3]
        )
          return false
      }
      return children.every(
        (child, n) => !n || child.column >= children[n - 1].column + children[n - 1].colSpan
      )
    }) &&
    partitions[source.length ? 'every' : 'some'](({ parent, children }) =>
      [parent, ...children].every((s) =>
        rules.some(
          (r) =>
            r[1] === r[3] &&
            Math.abs(r[1] - header.rows[s.row][3]) < 0.1 &&
            // With all native header ink owned, a model midpoint can sit
            // inside the gutter beyond an inset population underline.
            Math.abs(r[0] - cuts[s.column]) < height * (source.length ? 1.5 : 1) &&
            Math.abs(r[2] - cuts[s.column + s.colSpan]) < height * (source.length ? 1.5 : 1)
        )
      )
    )
  )
}

// Three independently labelled records can prove that a complete estimate line
// belongs with its parenthesized errors, even when the detector leaves its
// glyph centres between rows. Move only that shared boundary; assignment and
// native source rectangles continue through the ordinary cell-text path.
export function recoverNativeCoefficientRecordBoundary({
  rows,
  columnRects,
  items,
  objects,
  rules,
  uniqueSource,
  repairs
}) {
  if (rows.length < 4 || columnRects.length < 3) return
  const cy = (item) => (item.rect[1] + item.rect[3]) / 2
  const column = (item) =>
    columnRects.findIndex((rect) => item.rect[0] >= rect[0] && item.rect[2] <= rect[2])
  const stubs = []
  for (const item of items
    .filter((item) => column(item) === 0 && item.text.trim())
    .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
    const last = stubs.at(-1)
    if (last && Math.abs(last[0].baseline - item.baseline) < item.height * 0.15) last.push(item)
    else stubs.push([item])
  }
  const records = stubs.map((stub, index) => {
    const h = stub[0].height,
      baseline = stub[0].baseline
    if (!(h > 0) || !stub.some((item) => /\p{L}/u.test(item.text))) return
    const middle = stub.reduce((sum, item) => sum + cy(item), 0) / stub.length
    const before = index ? (cy(stubs[index - 1][0]) + middle) / 2 : -Infinity
    const after = index + 1 < stubs.length ? (middle + cy(stubs[index + 1][0])) / 2 : Infinity
    const source = items.filter((item) => cy(item) > before && cy(item) < after)
    if (
      !source.length ||
      source.some(
        (item) => !uniqueSource(item) || column(item) < 0 || Math.abs(item.height - h) > h * 0.1
      )
    )
      return
    const labels = source.filter((item) => column(item) === 0)
    if (labels.length !== stub.length || labels.some((item) => !stub.includes(item))) return
    const upper = [],
      lower = [],
      upperBaselines = [],
      lowerBaselines = []
    for (let c = 1; c < columnRects.length; c++) {
      const parts = source
        .filter((item) => column(item) === c)
        .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])
      if (parts.length < 2) return
      const top = parts.filter((item) => Math.abs(item.baseline - parts[0].baseline) < h * 0.15)
      const bottom = parts.filter((item) => !top.includes(item))
      if (
        !bottom.length ||
        bottom.some((item) => Math.abs(item.baseline - bottom[0].baseline) >= h * 0.15)
      )
        return
      const text = (group) => {
        const ordered = group.slice().sort((a, b) => a.rect[0] - b.rect[0])
        // A split sign can be one scalar only when its native glyph extent
        // touches the number. Separate or overprinted numbers are not one
        // value merely because concatenating their literals parses as one.
        if (
          ordered.some(
            (item, index) => index > 0 && Math.abs(item.rect[0] - ordered[index - 1].rect[2]) > 1e-6
          )
        )
          return ''
        return ordered.map((item) => item.text).join('')
      }
      if (
        !/^[+−-]?\d+(?:\.\d+)?\*{0,3}$/u.test(text(top)) ||
        !/^\([+−-]?\d+(?:\.\d+)?\)$/u.test(text(bottom))
      )
        return
      upper.push(...top)
      lower.push(...bottom)
      upperBaselines.push(top[0].baseline)
      lowerBaselines.push(bottom[0].baseline)
    }
    if (
      Math.max(...upperBaselines) - Math.min(...upperBaselines) >= h * 0.15 ||
      Math.max(...lowerBaselines) - Math.min(...lowerBaselines) >= h * 0.15
    )
      return
    const first = upperBaselines[0],
      second = lowerBaselines[0]
    if (
      Math.abs(baseline - (first + second) / 2) > h * 0.2 ||
      Math.max(...upper.map((item) => item.rect[3])) >=
        Math.min(...lower.map((item) => item.rect[1]))
    )
      return
    const owners = rows.filter((row) => stub.every((item) => inside(row.rect, item)))
    if (owners.length !== 1) return
    return { source, stub, upper, lower, h, gap: second - first, owner: owners[0] }
  })
  const owners = (item) => rows.filter((row) => inside(row.rect, item))
  for (let index = 1; index + 1 < records.length; index++) {
    const previous = records[index - 1],
      current = records[index],
      next = records[index + 1]
    if (!previous || !current || !next) continue
    const sequence = [previous, current, next],
      row = rows.indexOf(current.owner)
    if (
      row < 1 ||
      rows[row - 1] !== previous.owner ||
      rows[row + 1] !== next.owner ||
      sequence.some(
        (record) =>
          Math.abs(record.gap - current.gap) > current.h * 0.15 ||
          Math.abs(record.h - current.h) > current.h * 0.1
      ) ||
      previous.source.some((item) => {
        const assigned = owners(item)
        return assigned.length !== 1 || assigned[0] !== previous.owner
      }) ||
      // The following record can straddle the unchanged lower model edge.
      // Its native stub window proves the record; this repair never touches
      // that edge or steals any already assigned source from either row.
      next.source.some(
        (item) =>
          !inside(next.owner.rect, item) ||
          owners(item).some((owner) => owner !== next.owner && owner !== current.owner)
      ) ||
      current.upper.some((item) => owners(item).length) ||
      [...current.stub, ...current.lower].some((item) => {
        const assigned = owners(item)
        return assigned.length !== 1 || assigned[0] !== current.owner
      })
    )
      continue
    const source = sequence.flatMap((record) => record.source),
      bounds = union(source)
    if (
      objects.some(
        (object) => object.label === 'table spanning cell' && intersect(object.rect, bounds) > 0
      )
    )
      continue
    const previousBottom = Math.max(...previous.source.map((item) => item.rect[3]))
    const top = Math.min(...current.upper.map((item) => item.rect[1]))
    const lowerBottom = Math.max(...current.lower.map((item) => item.rect[3]))
    if (
      top <= previousBottom ||
      lowerBottom > current.owner.rect[3] ||
      rules.some(
        (rule) =>
          rule[1] === rule[3] &&
          rule[1] > previousBottom &&
          rule[1] < lowerBottom &&
          rule[2] > columnRects[1][0] &&
          rule[0] < columnRects.at(-1)[2]
      )
    )
      continue
    const boundary = (previousBottom + top) / 2
    const added = items.filter((item) => cy(item) >= boundary && cy(item) < current.owner.rect[1])
    if (
      added.length !== current.upper.length ||
      added.some((item) => !current.upper.includes(item))
    )
      continue
    previous.owner.rect[3] = Math.min(previous.owner.rect[3], boundary)
    current.owner.rect[1] = boundary
    repairs.push('native-coefficient-record-boundary-recovered')
  }
}
