// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { proveNativeClosedLeafHeader } from '../../headers/native-header-grid.mjs'
import { proveNativeAssignedClosedTableFrame } from '../../evidence.mjs'
import { intersectionArea as intersect } from '../../../shared/geometry.mjs'
import { inside } from '../../geometry.mjs'

export function recoverNativeClosedLeafBodyCrop(table, crop, cells, items, captions, rules, runs) {
  const proof = proveNativeClosedLeafHeader(table, items, captions, rules, runs)
  if (!proof || crop[3] <= proof.cropRect[3] + 0.5) return
  const source = [...proof.ownedTokens, ...proof.originalBody],
    assigned = cells.flatMap((c) => c.sourceTokens ?? []),
    h = Math.max(...source.map((i) => i.height)),
    closing = proof.cropRect[3],
    characters = (a) =>
      [
        ...a
          .map((i) => i.text)
          .join('')
          .replace(/\s/gu, '')
      ]
        .sort()
        .join('')
  if (
    crop[3] - closing > h * 2 ||
    !assigned.length ||
    assigned.some(
      (i) =>
        !i.rect.every(Number.isFinite) ||
        i.rect[2] <= i.rect[0] ||
        i.rect[3] <= i.rect[1] ||
        i.rect[3] > closing + 0.05
    ) ||
    characters(assigned) !== characters(source)
  )
    return
  // Notes outside the proved body remain diagnostic source text. Changing
  // only the visual boundary never assigns or discards those native words.
  return [crop[0], crop[1], crop[2], closing + 0.5]
}

// A complete source grid followed by ordinary narrative can share a padded
// detector crop. Keep the closing ink while leaving that narrative in the
// page text path; unmatched scalar or footnote fragments block this trim.
// Restore a slightly truncated right rail only when every ordinary cell has
// an exact native owner and the closed frame independently excludes the
// following clipped paragraph. The source cells and paragraph remain literal.
export function recoverNativeAssignedFrameCrop(table, pageItems, rules, clipped) {
  const { cropRect: crop, grid, cells } = table,
    words = (text) => text.trim().replace(/\s+/gu, ' ')
  if (
    !clipped?.length ||
    table.unassigned?.length ||
    !Array.isArray(table.issues) ||
    table.issues.some((issue) => issue !== 'text-crosses-crop-boundary') ||
    !Array.isArray(grid) ||
    grid.length < 3 ||
    !Array.isArray(grid[0]) ||
    grid[0].length < 2 ||
    grid.some((row) => !Array.isArray(row) || row.length !== grid[0].length) ||
    !Array.isArray(cells) ||
    cells.length !== grid.length * grid[0].length ||
    new Set(cells.map((c) => c.row + ':' + c.column)).size !== cells.length ||
    cells.some(
      (c) =>
        !Number.isSafeInteger(c.row) ||
        !Number.isSafeInteger(c.column) ||
        c.rowSpan !== 1 ||
        c.colSpan !== 1 ||
        !c.text?.trim() ||
        grid[c.row]?.[c.column] !== c.text ||
        c.sourceSegments?.length ||
        !c.sourceTokens?.length ||
        c.sourceTokens.length !== c.sourceRects?.length ||
        words(c.sourceTokens.map((i) => i.text).join(' ')) !== words(c.text)
    )
  )
    return
  const proof = proveNativeAssignedClosedTableFrame(table, pageItems, rules, true)
  if (!proof) return
  const frame = proof.cropRect,
    h = Math.min(...proof.sourceTokens.map((i) => i.height)),
    next = [crop[0], crop[1], frame[2] + 0.5, frame[3] + 0.5]
  if (
    !(h > 0) ||
    frame[2] <= crop[2] ||
    next[2] - crop[2] > h ||
    next[3] >= crop[3] ||
    clipped.some(
      (i) =>
        !i.horizontal ||
        !i.rect?.every(Number.isFinite) ||
        i.rect[1] <= next[3] ||
        i.rect[3] <= crop[3] ||
        proof.sourceTokens.includes(i)
    ) ||
    pageItems.some(
      (i) => i.text?.trim() && !proof.sourceTokens.includes(i) && intersect(i.rect, next) > 0
    ) ||
    proof.sourceTokens.some((i) => !inside(next, i))
  )
    return
  return next
}

export function recoverNativeClosingRuleCrop(crop, cells, pageItems, rules, clipped) {
  if (
    !clipped.length ||
    clipped.some(
      (item) =>
        !item.horizontal ||
        !/^As (?:previously|already) mentioned\b/u.test(item.text.trim()) ||
        item.text.trim().split(/\s+/u).length < 7
    )
  )
    return
  const owned = cells.flatMap((cell) => cell.sourceRects ?? [])
  if (!owned.length) return
  const sourceBottom = Math.max(...owned.map((rect) => rect[3]))
  const height = Math.max(...clipped.map((item) => item.height))
  const proseTop = Math.min(...clipped.map((item) => item.rect[1]))
  const closing = rules
    .filter(
      (rule) =>
        Math.abs(rule[1] - rule[3]) < 0.5 &&
        rule[0] >= crop[0] - height * 0.3 &&
        rule[2] <= crop[2] + height * 0.3 &&
        rule[2] - rule[0] >= (crop[2] - crop[0]) * 0.9 &&
        rule[1] >= sourceBottom &&
        rule[1] - sourceBottom <= height &&
        rule[1] + 1 < proseTop
    )
    .sort((a, b) => b[1] - a[1])[0]
  if (
    !closing ||
    proseTop >= crop[3] ||
    crop[3] - proseTop > height * 0.4 ||
    pageItems.some(
      (item) =>
        item.rect[1] > sourceBottom &&
        item.rect[1] < crop[3] &&
        item.rect[0] < crop[2] &&
        item.rect[2] > crop[0] &&
        !clipped.includes(item)
    )
  )
    return
  return [crop[0], crop[1], crop[2], closing[1] + 1]
}

export function recoverNativeRightFrameCrop(crop, cells, rules, clipped) {
  if (clipped.length !== 1 || !clipped[0].horizontal || clipped[0].text.trim() !== '-') return
  const item = clipped[0]
  const height = item.height
  if (
    item.rect[0] < crop[2] - height * 0.25 ||
    item.rect[2] <= crop[2] ||
    item.rect[2] - crop[2] > height
  )
    return
  const owned = cells.flatMap((cell) => cell.sourceRects ?? [])
  if (!owned.length) return
  const sourceTop = Math.min(...owned.map((rect) => rect[1]))
  const sourceBottom = Math.max(...owned.map((rect) => rect[3]))
  const boundaries = rules.filter(
    (rule) =>
      Math.abs(rule[1] - rule[3]) < 0.5 &&
      rule[0] >= crop[0] &&
      rule[0] - crop[0] <= height &&
      rule[2] > item.rect[2] &&
      rule[2] - crop[2] <= height * 1.5 &&
      rule[2] - rule[0] >= (crop[2] - crop[0]) * 0.95
  )
  const upper = boundaries.find((rule) => rule[1] <= sourceTop && sourceTop - rule[1] <= height)
  const lower =
    upper &&
    boundaries.find(
      (rule) =>
        rule[1] >= sourceBottom &&
        rule[1] - sourceBottom <= height &&
        Math.abs(rule[0] - upper[0]) < 0.5 &&
        Math.abs(rule[2] - upper[2]) < 0.5
    )
  const record = cells.filter((cell) =>
    (cell.sourceRects ?? []).some(
      (rect) => Math.abs((rect[1] + rect[3] - item.rect[1] - item.rect[3]) / 2) < height * 0.25
    )
  )
  if (
    !upper ||
    !lower ||
    item.rect[1] < upper[1] ||
    item.rect[3] > lower[1] ||
    new Set(record.map((cell) => cell.row)).size !== 1 ||
    record.length < 3 ||
    !record.some((cell) => cell.text.trim() === '-')
  )
    return
  return [crop[0], crop[1], lower[2] + 1, crop[3]]
}
