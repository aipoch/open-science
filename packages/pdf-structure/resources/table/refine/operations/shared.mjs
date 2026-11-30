// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { nativeMathOverlaySerialization } from '../../grids/native-math-field-record-grid.mjs'
import { joinHorizontalTableRules } from '../../../shared/table-rules.mjs'
import { inside } from '../../geometry.mjs'

export const isSupportedRotatedStubLabel = (item) =>
  !item.horizontal &&
  /^(?:SNR|PSNR|SSIM)\s+(?:0|5|10|15|20|25)$/i.test(item.text.trim()) &&
  item.rect[3] - item.rect[1] >= (item.rect[2] - item.rect[0]) * 1.4

export function nativeRecordReadingOrder(items, baselineHeight) {
  const byPosition = (a, b) =>
    a.rect[0] - b.rect[0] ||
    a.baseline - b.baseline ||
    a.rect[2] - b.rect[2] ||
    a.height - b.height ||
    (a.text < b.text ? -1 : a.text > b.text ? 1 : 0)
  const rows = []
  // Keep the first baseline fixed. A larger body glyph can join a raised
  // script, but must never enlarge the tolerance for the next glyph.
  for (const item of items.slice().sort((a, b) => a.baseline - b.baseline || byPosition(a, b))) {
    const row = rows.at(-1)
    const threshold = (baselineHeight ?? Math.max(row?.minHeight ?? 0, item.height)) * 0.65
    if (row && item.baseline - row.baseline <= threshold) {
      row.items.push(item)
      row.minHeight = Math.min(row.minHeight, item.height)
    } else rows.push({ baseline: item.baseline, minHeight: item.height, items: [item] })
  }
  return rows.flatMap((row) => row.items.sort(byPosition))
}

export function nativeRecordText(items, options) {
  items = nativeMathOverlaySerialization(items, options?.combiningOperators)
  const ordered = nativeRecordReadingOrder(items, options?.baselineHeight)
  return ordered
    .map((item, index) => {
      const prior = ordered[index - 1]
      const gap = prior && item.rect[0] - prior.rect[2]
      return `${
        prior &&
        options?.scriptParents?.get(item) !== prior &&
        (Math.abs(item.baseline - prior.baseline) > Math.max(item.height, prior.height) * 0.65 ||
          gap > Math.min(item.height, prior.height) * 0.12)
          ? ' '
          : ''
      }${item.text.trim()}`
    })
    .join('')
    .replace(/\s+/gu, ' ')
    .trim()
}

export function nativeRecordFrame(table, items, rules, widthRatio = 0.95, margin = 1) {
  const crop = table.cropRect
  const source = items.filter(
    (i) =>
      i.horizontal &&
      i.text.trim() &&
      i.rect[0] >= crop[0] - 10 &&
      i.rect[2] <= crop[2] + 10 &&
      i.rect[1] >= crop[1] &&
      i.rect[3] <= crop[3]
  )
  const h = Math.max(0, ...source.map((i) => i.height))
  if (!h || source.length < 8) return
  const full = joinHorizontalTableRules(rules).filter(
    (r) =>
      r[1] >= crop[1] - h &&
      r[1] <= crop[3] + h &&
      Math.abs(r[0] - crop[0]) < h * margin &&
      Math.abs(r[2] - crop[2]) < h * margin &&
      r[2] - r[0] > (crop[2] - crop[0]) * widthRatio
  )
  if (full.length < 3) return
  const top = full[0],
    bottom = full.at(-1)
  if (full.some((r) => Math.abs(r[0] - top[0]) > 1 || Math.abs(r[2] - top[2]) > 1)) return
  const frame = [top[0], top[1], top[2], bottom[1]]
  const owned = items.filter(
    (i) =>
      i.horizontal &&
      i.text.trim() &&
      i.rect[0] >= frame[0] - 0.5 &&
      i.rect[2] <= frame[2] + 0.5 &&
      i.rect[1] >= frame[1] - h * 0.15 &&
      i.rect[3] <= frame[3] + 0.5
  )
  if (items.some((i) => !i.horizontal && inside(frame, i) && i.text.trim())) return
  return { frame, full, h, owned }
}
