// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { inside } from '../../geometry.mjs'

// A leading model record may contain printed missing values before the first
// dense numeric peer. Retain only a complete native record, not a sparse header
// or a newly inferred row. The general dense-numeric threshold stays unchanged.
export function leadingDenseStatisticalStart(first, groups, columns, rows, objects, inventory) {
  if (first < 1) return first
  const group = groups[first - 1],
    next = groups[first]
  if (group.length !== columns.length || !next?.length) return first
  const ordered = [...group].sort((a, b) => a.rect[0] - b.rect[0])
  const page = ordered[0].sourceItem?.pageNumber
  const height = ordered[0].height,
    baseline = ordered[0].baseline
  const scalar = (text) => /^[<>≤≥−+-]?\d[\d.,]*$/.test(text)
  const missing = (text) => /^(?:–|—|-)$/.test(text)
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isFinite(height) ||
    height <= 0 ||
    !Number.isFinite(baseline) ||
    !ordered.slice(0, 2).every((item) => /^\d+(?:\.\d+)?$/.test(item.text)) ||
    ordered.slice(2).filter((item) => scalar(item.text)).length < 3 ||
    !ordered.slice(2).some((item) => missing(item.text)) ||
    !next.every((item) => item.sourceItem?.pageNumber === page) ||
    Math.min(...next.map((item) => item.rect[1])) <=
      Math.max(...ordered.map((item) => item.rect[3])) ||
    Math.min(...next.map((item) => item.baseline)) - baseline > height * 2 ||
    !objects.some((object) => object.label === 'table column header') ||
    objects.some((object) => object.label === 'table column header' && object.rect[3] >= baseline)
  )
    return first
  const identities = new Set()
  for (const [column, item] of ordered.entries()) {
    const origin = item.sourceItem,
      bounds = columns[column].rect
    if (
      !origin ||
      origin.pageNumber !== page ||
      !Number.isSafeInteger(origin.index) ||
      origin.index < 0 ||
      origin.text !== item.text ||
      item.sourceToken ||
      item.sourceSegment ||
      item.inlineSymbol ||
      !item.horizontal ||
      !Number.isFinite(item.height) ||
      item.height <= 0 ||
      Math.abs(item.height - height) > height * 0.1 ||
      item.baseline !== baseline ||
      !Array.isArray(item.rect) ||
      item.rect.length !== 4 ||
      !item.rect.every(Number.isFinite) ||
      item.rect[0] >= item.rect[2] ||
      item.rect[1] >= item.rect[3] ||
      item.rect[0] < bounds[0] ||
      item.rect[2] > bounds[2] ||
      (!scalar(item.text) && !missing(item.text)) ||
      inventory.some(
        (other) =>
          other !== item &&
          [
            other.sourceItem,
            other.sourceSegment,
            other.sourceToken,
            other.sourceToken?.sourceItem,
            other.sourceToken?.sourceSegment
          ].some((reference) => reference?.pageNumber === page && reference?.index === origin.index)
      )
    )
      return first
    const key = `${page}:${origin.index}`
    if (identities.has(key)) return first
    identities.add(key)
  }
  const modelRows = rows.filter(
    (row) =>
      row.origin === 'model' &&
      ordered.every((item) => {
        const center = (item.rect[0] + item.rect[2]) / 2
        return (
          row.rect[0] <= center &&
          center <= row.rect[2] &&
          row.rect[1] < item.baseline &&
          item.baseline < row.rect[3]
        )
      })
  )
  return modelRows.length === 1 &&
    modelRows[0].rect[3] >= Math.min(...next.map((item) => item.rect[1]))
    ? first - 1
    : first
}

// A complete ruled face can contain a wrapped field/value list. Its two
// terminal separators contradict the proposed independent scalar row; they do
// not authorize a replacement grid or any additional native Source claims.
export function hasNativeFencedListContinuation(group, items, row, columns, rules) {
  if (columns.length !== 3 || !row || !group.length) return false
  const lane = (item) => columns.findIndex((column) => inside(column, item))
  const previous = items.filter((item) => !group.includes(item) && inside(row.rect, item))
  const face = [...previous, ...group]
  const valid = (item) =>
    item.horizontal === true &&
    item.rect?.length === 4 &&
    item.rect.every(Number.isFinite) &&
    item.rect[0] < item.rect[2] &&
    item.rect[1] < item.rect[3] &&
    Number.isFinite(item.baseline) &&
    Number.isFinite(item.height) &&
    item.height > 0 &&
    item.baseline >= item.rect[1] &&
    item.baseline <= item.rect[3] + item.height &&
    Number.isSafeInteger(item.sourceItem?.pageNumber) &&
    item.sourceItem.pageNumber > 0 &&
    Number.isSafeInteger(item.sourceItem?.index) &&
    item.sourceItem.index >= 0 &&
    item.sourceItem.text === item.text &&
    item.text.trim().length > 0 &&
    lane(item) >= 0
  if (!face.every(valid)) return false
  const page = face[0].sourceItem.pageNumber
  if (
    face.some((item) => item.sourceItem.pageNumber !== page) ||
    new Set(face.map((item) => item.sourceItem.index)).size !== face.length
  )
    return false
  const occupied = new Set(group.map(lane))
  if (occupied.size !== 2 || !occupied.has(0) || !occupied.has(1)) return false
  const em = Math.max(...face.map((item) => item.height))
  const groupTop = Math.min(...group.map((item) => item.rect[1]))
  const groupBottom = Math.max(...group.map((item) => item.rect[3]))
  if (
    Math.max(...group.map((item) => item.baseline)) -
      Math.min(...group.map((item) => item.baseline)) >
    em * 0.2
  )
    return false
  const tails = [0, 1].map(
    (column) =>
      previous
        .filter((item) => lane(item) === column)
        .sort((a, b) => b.baseline - a.baseline || b.rect[2] - a.rect[2])[0]
  )
  if (
    !tails.every(Boolean) ||
    !/,$/u.test(tails[0].text.trim()) ||
    !/;$/u.test(tails[1].text.trim()) ||
    Math.abs(tails[0].baseline - tails[1].baseline) > em * 0.2 ||
    tails.some((item) => groupTop <= item.rect[3] || groupTop - item.rect[3] > em * 0.6)
  )
    return false
  for (const column of [0, 1]) {
    const before = previous.filter((item) => lane(item) === column)
    const next = group.filter((item) => lane(item) === column)
    if (
      Math.abs(
        Math.min(...before.map((item) => item.rect[0])) -
          Math.min(...next.map((item) => item.rect[0]))
      ) >
      em * 0.2
    )
      return false
  }
  const provenance = previous.filter((item) => lane(item) === 2)
  if (
    !provenance.length ||
    Math.abs(
      Math.min(...provenance.map((item) => item.baseline)) -
        Math.min(...previous.filter((item) => lane(item) === 0).map((item) => item.baseline))
    ) >
      em * 0.2
  )
    return false
  const left = Math.min(...face.map((item) => item.rect[0])),
    right = Math.max(...face.map((item) => item.rect[2]))
  const horizontal = rules.filter(
    (r) =>
      r.length === 4 && r.every(Number.isFinite) && r[1] === r[3] && r[0] <= left && r[2] >= right
  )
  const top = Math.min(...face.map((item) => item.rect[1]))
  const upper = horizontal.filter((r) => r[1] <= top).sort((a, b) => b[1] - a[1])[0]
  const lower = horizontal.filter((r) => r[1] >= groupBottom).sort((a, b) => a[1] - b[1])[0]
  if (
    !upper ||
    !lower ||
    top - upper[1] > em ||
    lower[1] - groupBottom > em ||
    horizontal.some((r) => r[1] > upper[1] && r[1] < lower[1])
  )
    return false
  // Two complete preceding physical faces establish the same three lanes.
  const boundaries = horizontal.filter((r) => r[1] < upper[1]).sort((a, b) => b[1] - a[1])
  const peerBounds = [...new Set(boundaries.map((r) => r[1]))].slice(0, 2)
  if (peerBounds.length !== 2) return false
  let end = upper[1]
  for (const start of peerBounds) {
    const peer = items.filter((item) => item.rect[1] >= start && item.rect[3] <= end)
    if (
      !peer.length ||
      !peer.every(valid) ||
      peer.some((item) => item.sourceItem.pageNumber !== page) ||
      new Set(peer.map((item) => item.sourceItem.index)).size !== peer.length ||
      new Set(peer.map(lane)).size !== 3
    )
      return false
    end = start
  }
  return true
}
