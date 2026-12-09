// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { nativeMathOverlaySerialization } from '../../grids/native-math-field-record-grid.mjs'
import { nativeClosedLeafHeaderWordGap } from '../../headers/native-header-grid.mjs'
import { nativeRecordReadingOrder } from './shared.mjs'
import { isAdjacentTableScript, inside } from '../../geometry.mjs'
import { joinHorizontalTableRules } from '../../../shared/table-rules.mjs'
import { captionKind } from '../../../shared/caption-kind.mjs'

export function nativeRecordRuns(items, options) {
  items = nativeMathOverlaySerialization(items, options?.combiningOperators)
  const provedHeaderWordGap = nativeClosedLeafHeaderWordGap(items)
  const ordered = nativeRecordReadingOrder(items, options?.baselineHeight)
  const runs = [],
    signedParents = new Map()
  for (let n = 0; n < ordered.length; n++) {
    const item = ordered[n],
      prior = ordered[n - 1]
    const candidates = ordered.filter(
      (a) =>
        a !== item &&
        a.height > item.height / 0.8 &&
        Math.abs(a.baseline - item.baseline) < a.height * 0.7 &&
        isAdjacentTableScript(item, a)
    )
    let anchor =
      options?.scriptParents?.get(item) ??
      candidates.sort(
        (a, b) => Math.abs(a.rect[2] - item.rect[0]) - Math.abs(b.rect[2] - item.rect[0])
      )[0]
    // Different native font faces can split a raised signed scalar into two
    // touching runs. Continue only a uniquely proved raised sign, on exactly
    // the same small-glyph baseline; punctuation and ordinary digits stay as
    // printed. This operates inside one already owned native record leaf.
    if (
      !anchor &&
      prior &&
      /^[−+-]$/u.test(prior.text.trim()) &&
      /^\d+$/u.test(item.text.trim()) &&
      signedParents.has(prior) &&
      Math.abs(item.rect[0] - prior.rect[2]) < 0.02 &&
      Math.abs(item.baseline - prior.baseline) < 0.02 &&
      Math.abs(item.height - prior.height) < 0.02
    )
      anchor = signedParents.get(prior)
    if (
      anchor &&
      candidates.length === 1 &&
      /^[−+-]$/u.test(item.text.trim()) &&
      item.baseline < anchor.baseline - item.height * 0.2
    )
      signedParents.set(item, anchor)
    const position =
      anchor && Math.abs(anchor.baseline - item.baseline) > item.height * 0.2
        ? item.baseline < anchor.baseline
          ? 'superscript'
          : 'subscript'
        : 'normal'
    if (
      prior &&
      options?.scriptParents?.get(item) !== prior &&
      (Math.abs(item.baseline - prior.baseline) > Math.max(item.height, prior.height) * 0.65 ||
        item.rect[0] - prior.rect[2] >
          (provedHeaderWordGap ?? Math.min(item.height, prior.height) * 0.12))
    )
      runs.push({ text: ' ', position: 'normal' })
    const last = runs.at(-1)
    if (last?.position === position) last.text += item.text.trim()
    else runs.push({ text: item.text.trim(), position })
  }
  return nativeLoweredTerminalScriptRuns(ordered, runs, options) ?? runs
}

export function nativeLoweredTerminalScriptRuns(items, runs, options) {
  if (!options?.sourcePrograms) return
  const same = (a, b) => Math.abs(a - b) < 1e-5,
    rect = (r) =>
      Array.isArray(r) && r.length === 4 && r.every(Number.isFinite) && r[2] > r[0] && r[3] > r[1],
    sameRect = (a, b) => rect(a) && rect(b) && a.every((v, n) => same(v, b[n])),
    font = (i) =>
      i &&
      typeof i === 'object' &&
      typeof i.text === 'string' &&
      i.text.trim() &&
      i.horizontal === true &&
      rect(i.rect) &&
      Number.isFinite(i.height) &&
      i.height > 0 &&
      Number.isFinite(i.baseline) &&
      same(i.height, i.rect[3] - i.rect[1]) &&
      same(i.baseline, i.rect[3]),
    program = (r) =>
      r &&
      typeof r === 'object' &&
      typeof r.text === 'string' &&
      rect(r.rect) &&
      Number.isFinite(r.height) &&
      r.height > 0 &&
      Number.isFinite(r.baseline) &&
      Array.isArray(r.literalGlyphs) &&
      r.literalGlyphs.length > 0 &&
      r.literalGlyphs.every((g) => typeof g === 'string' && g.length > 0) &&
      Array.isArray(r.glyphRuns) &&
      r.glyphRuns.length > 0 &&
      r.glyphRuns.every((n) => Number.isInteger(n) && n >= 0) &&
      r.glyphRuns.length === r.literalGlyphs.reduce((n, g) => n + [...g].length, 0) &&
      r.literalGlyphs.join('') === r.text.replace(/\s/gu, '')
  // Complete-record recovery rebuilds the cells and can lose a shallow script
  // already established by native adjacency. Restore only a whole two-item
  // mathematical owner with matching original glyph programs; the generic
  // script threshold and ordinary smaller baseline text remain unchanged.
  if (
    Array.isArray(items) &&
    items.length === 2 &&
    items.every(font) &&
    Array.isArray(runs) &&
    runs.length === 1 &&
    runs[0].position === 'normal'
  ) {
    const [base, suffix] = [...items].sort((a, b) => a.rect[0] - b.rect[0]),
      cell = options.sourceCell,
      source = options.sourcePrograms,
      pair = [base, suffix]
    if (
      /^\p{Ll}$/u.test(base.text) &&
      /^[\p{L}\p{N}](?: ?[\p{L}\p{N}]){0,2}$/u.test(suffix.text) &&
      suffix.baseline > base.baseline &&
      isAdjacentTableScript(suffix, base) &&
      runs[0].text === base.text + suffix.text &&
      rect(cell?.rect) &&
      cell.sourceItems?.length === 2 &&
      cell.sourceRects?.length === 2 &&
      cell.sourceTokens?.length === 2 &&
      Array.isArray(source) &&
      pair.every(
        (item) =>
          item.sourceItem?.text === item.text &&
          Number.isSafeInteger(item.sourceItem.index) &&
          item.sourceItem.index >= 0 &&
          Number.isSafeInteger(item.sourceItem.pageNumber) &&
          item.sourceItem.pageNumber > 0 &&
          cell.sourceItems.filter(
            (s) =>
              s.pageNumber === item.sourceItem.pageNumber &&
              s.index === item.sourceItem.index &&
              s.text === item.text
          ).length === 1 &&
          cell.sourceRects.filter((r) => sameRect(r, item.rect)).length === 1 &&
          cell.sourceTokens.filter(
            (t) =>
              font(t) &&
              t.text === item.text &&
              sameRect(t.rect, item.rect) &&
              same(t.baseline, item.baseline) &&
              same(t.height, item.height)
          ).length === 1 &&
          item.rect.every((v, n) => (n < 2 ? v >= cell.rect[n] : v <= cell.rect[n])) &&
          source.filter(
            (p) =>
              program(p) &&
              p.text === item.text &&
              sameRect(p.rect, item.rect) &&
              same(p.height, item.height) &&
              same(p.baseline, item.baseline)
          ).length === 1
      ) &&
      base.sourceItem.pageNumber === suffix.sourceItem.pageNumber &&
      base.sourceItem.index !== suffix.sourceItem.index
    )
      return [
        { text: base.text, position: 'normal' },
        { text: suffix.text, position: 'subscript' }
      ]
  }
  if (!Array.isArray(items) || items.length !== 3 || !items.every(font)) return
  if (
    !Array.isArray(runs) ||
    runs.length !== 3 ||
    runs.some(
      (r) =>
        !r ||
        typeof r.text !== 'string' ||
        Object.keys(r).some((k) => k !== 'text' && k !== 'position')
    )
  )
    return
  const ordered = items.slice().sort((a, b) => a.rect[0] - b.rect[0]),
    [parent, previous, suffix] = ordered,
    cell = options.sourceCell,
    source = options.sourcePrograms
  // Complete native fonts and their programs establish one already lowered
  // parent. Continue only a touching terminal fragment on that exact lane;
  // ordinary baseline text and independent direct parents retain precedence.
  if (
    !/^\p{L}$/u.test(parent.text) ||
    ![previous, suffix].every((i) => /^[\p{L}\p{N},]+$/u.test(i.text)) ||
    runs[0].position !== 'normal' ||
    runs[1].position !== 'subscript' ||
    runs[2].position !== 'normal' ||
    runs.some((r, n) => r.text !== ordered[n].text) ||
    !cell ||
    !rect(cell.rect) ||
    !Array.isArray(cell.sourceRects) ||
    cell.sourceRects.length !== 3 ||
    !Array.isArray(cell.sourceTokens) ||
    cell.sourceTokens.length !== 3 ||
    ordered.some(
      (i) =>
        i.rect[0] < cell.rect[0] ||
        i.rect[1] < cell.rect[1] ||
        i.rect[2] > cell.rect[2] ||
        i.rect[3] > cell.rect[3]
    ) ||
    ordered.some(
      (i) =>
        cell.sourceRects.filter((r) => sameRect(r, i.rect)).length !== 1 ||
        cell.sourceTokens.filter(
          (t) =>
            font(t) &&
            sameRect(t.rect, i.rect) &&
            t.text === i.text &&
            same(t.height, i.height) &&
            same(t.baseline, i.baseline)
        ).length !== 1
    ) ||
    !Array.isArray(source) ||
    source.some((r) => !program(r)) ||
    ordered.some(
      (i) =>
        source.filter(
          (r) =>
            r.text === i.text &&
            sameRect(r.rect, i.rect) &&
            same(r.height, i.height) &&
            same(r.baseline, i.baseline)
        ).length !== 1
    ) ||
    new Set(ordered.map((i) => i.rect.join(','))).size !== 3
  )
    return
  const parents = ordered.filter(
    (i) => i !== previous && i.height > previous.height / 0.8 && isAdjacentTableScript(previous, i)
  )
  if (
    parents.length !== 1 ||
    parents[0] !== parent ||
    ordered.some(
      (i) => i !== suffix && i.height > suffix.height / 0.8 && isAdjacentTableScript(suffix, i)
    ) ||
    previous.baseline <= parent.baseline ||
    suffix.baseline <= parent.baseline ||
    !same(previous.height, suffix.height) ||
    !same(previous.baseline, suffix.baseline) ||
    !same(previous.rect[1], suffix.rect[1]) ||
    !same(previous.rect[3], suffix.rect[3]) ||
    Math.abs(suffix.rect[0] - previous.rect[2]) >= 0.02 ||
    parent.rect[2] > previous.rect[0] + 0.02
  )
    return
  return [{ ...runs[0] }, { ...runs[1], text: runs[1].text + runs[2].text }]
}

// A caption and matching full source rules fence the literal table. Rules
// after the detector's bottom belong to neighboring notes, not this frame.
export function nativeBoundedRecordFrame(table, items, captions, rules) {
  const crop = table.cropRect
  const near = items.filter((i) => i.horizontal && i.text.trim() && inside(crop, i))
  const heights = near
    .map((i) => i.height)
    .filter((h) => h > 0)
    .sort((a, b) => a - b)
  const h = heights[heights.length >> 1]
  if (!h) return
  const full = joinHorizontalTableRules(rules)
    .filter(
      (r) =>
        r[1] >= crop[1] - h &&
        r[1] <= crop[3] + 0.5 &&
        Math.abs(r[0] - crop[0]) < h * 1.5 &&
        Math.abs(r[2] - crop[2]) < h * 1.5
    )
    .sort((a, b) => a[1] - b[1])
  if (full.length < 2 || full.length > 6) return
  const first = full[0],
    last = full.at(-1)
  if (full.some((r) => Math.abs(r[0] - first[0]) > 0.05 || Math.abs(r[2] - first[2]) > 0.05)) return
  const frame = [first[0], first[1], first[2], last[1]]
  const nearby = captions.filter(
    (c) =>
      captionKind(c.lines?.[0] ?? '') === 'table' &&
      c.rect[0] < frame[2] &&
      c.rect[2] > frame[0] &&
      ((c.rect[3] <= frame[1] && frame[1] - c.rect[3] < h * 8) ||
        (c.rect[1] >= frame[3] && c.rect[1] - frame[3] < h * 4))
  )
  const above = nearby.filter((c) => c.rect[3] <= frame[1])
  if ((above.length ? above : nearby).length !== 1) return
  const owned = items.filter(
    (i) =>
      i.text.trim() &&
      i.baseline > frame[1] &&
      i.rect[3] <= frame[3] + 0.05 &&
      i.rect[0] >= frame[0] - h * 0.2 &&
      i.rect[2] <= frame[2] + h * 0.2
  )
  if (
    owned.length < 8 ||
    owned.some(
      (i) =>
        !i.horizontal ||
        !i.rect.every(Number.isFinite) ||
        i.rect[2] <= i.rect[0] ||
        i.rect[3] <= i.rect[1]
    ) ||
    new Set(owned).size !== owned.length
  )
    return
  return { frame, full, h, owned }
}

export function nativeLiteralBaselineGroups(items, h) {
  const groups = []
  for (const i of [...items].sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
    const last = groups.at(-1)
    if (last && Math.abs(i.baseline - last[0].baseline) < h * 0.25) last.push(i)
    else groups.push([i])
  }
  return groups
}

export function nativeModelRecordCuts(table, frame) {
  const columns = table.structure.objects
    .filter((o) => o.label === 'table column')
    .sort((a, b) => a.rect[0] - b.rect[0])
  return [
    frame[0],
    ...columns.slice(1).map((c, n) => table.cropRect[0] + (columns[n].rect[2] + c.rect[0]) / 2),
    frame[2]
  ]
}

export function nativeCompleteRecordLane(item, cuts, h) {
  return cuts
    .slice(1)
    .findIndex((right, c) => item.rect[0] >= cuts[c] - h * 0.02 && item.rect[2] <= right + h * 0.02)
}

export function hasUniqueNativeRecordCaption(captions, frame, h) {
  return (
    captions.filter(
      (c) =>
        captionKind(c.lines?.[0] ?? '') === 'table' &&
        c.rect[3] <= frame[1] &&
        frame[1] - c.rect[3] < h * 5 &&
        c.rect[0] < frame[2] &&
        c.rect[2] > frame[0]
    ).length === 1
  )
}

export function nativeSourceFieldGroups(items, gap) {
  const groups = []
  for (const i of items.slice().sort((a, b) => a.rect[0] - b.rect[0])) {
    const last = groups.at(-1)
    if (last && i.rect[0] - Math.max(...last.map((p) => p.rect[2])) < gap) last.push(i)
    else groups.push([i])
  }
  return groups
}
