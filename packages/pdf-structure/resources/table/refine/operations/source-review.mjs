// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { recoverNativeWrappedCycleRecords } from '../../grids/native-wrapped-cycle-records.mjs'
import {
  recoverNativeOwnedWrappedRow,
  recoverNativeFooterRecordRows
} from '../../grids/native-coefficient-record-grid.mjs'
import { repairNativeMeasuredHeadingOwners } from '../../headers/native-measured-heading-owners.mjs'
import { reconcileNativeWrappedProseTerminalSources } from '../../headers/native-wrapped-prose-header.mjs'
import { recoverNativeTerminalMetricRecords } from '../../grids/native-terminal-metric-records.mjs'
import { hasDisjointNativeTableSlots } from '../../conflicts/native-table-ambiguity.mjs'
import { nativeChangedCellOrigins } from '../../native-leaf-record-repair.mjs'
import { proveNativeUniqueWholeFonts } from '../../evidence.mjs'
import { rectsIntersect } from '../../../shared/geometry.mjs'
import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'

// Final record repairs, applied in order to every refined table. A pass that does not apply
// returns undefined and leaves the table unchanged for the next pass.
export const FOOTER_PASSES = [
  {
    name: 'wrapped-cycle-records',
    run: (table, items, captions, rules, textOf, context) =>
      recoverNativeWrappedCycleRecords(table, items, captions, rules, textOf, context)
  },
  {
    name: 'owned-wrapped-row',
    run: (table, items, captions, rules, textOf, context) =>
      recoverNativeOwnedWrappedRow(table, items, captions, rules, textOf, context)
  },
  {
    name: 'footer-record-rows',
    run: (table, items, captions, rules, textOf, context) =>
      recoverNativeFooterRecordRows(table, items, captions, rules, textOf, context)
  },
  {
    name: 'measured-heading-owners',
    run: (table, items, captions, rules, _textOf, context) =>
      repairNativeMeasuredHeadingOwners(table, items, captions, rules, context)
  },
  {
    name: 'wrapped-prose-terminal-sources',
    run: (table, items, captions, rules, _textOf, context) =>
      reconcileNativeWrappedProseTerminalSources(table, items, captions, rules, context)
  },
  {
    name: 'terminal-metric-records',
    run: (table, items, captions, rules, textOf, context) =>
      recoverNativeTerminalMetricRecords(table, items, captions, rules, textOf, context)
  }
]

// A native divider is a contradiction only with complete, unique whole-font
// evidence. Unsupported source carriers leave the existing grid untouched.
export function proveNativeFinalWholeCellSources(table, inventory, selectedCells = table.cells) {
  const selected = new Set(selectedCells)
  if (selectedCells !== table.cells && !hasDisjointNativeTableSlots(table)) return null
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const rect = (r) =>
    Array.isArray(r) && r.length === 4 && r.every(Number.isFinite) && r[2] > r[0] && r[3] > r[1]
  const origin = (o) =>
    o &&
    Number.isInteger(o.pageNumber) &&
    o.pageNumber > 0 &&
    Number.isInteger(o.index) &&
    o.index >= 0 &&
    typeof o.text === 'string' &&
    o.text.trim()
  const identity = (o) =>
    o &&
    Number.isInteger(o.pageNumber) &&
    o.pageNumber > 0 &&
    Number.isInteger(o.index) &&
    o.index >= 0
  const walk = (value, visit, ancestors = new Set(), depth = 0) => {
    if (!value || typeof value !== 'object') return true
    if (depth > 16 || ancestors.has(value)) return false
    const next = new Set(ancestors)
    next.add(value)
    if (!visit(value)) return false
    return Object.values(value).every((v) => walk(v, visit, next, depth + 1))
  }
  const key = (o) => `${o.pageNumber}:${o.index}`
  const grid = table.grid,
    slots = new Set(),
    cellOwners = new Map()
  if (
    !Array.isArray(grid) ||
    !grid.length ||
    !Array.isArray(grid[0]) ||
    !grid[0].length ||
    grid.some((row) => !Array.isArray(row) || row.length !== grid[0].length)
  )
    return null
  for (const cell of table.cells ?? []) {
    if (
      !Number.isInteger(cell.row) ||
      cell.row < 0 ||
      !Number.isInteger(cell.column) ||
      cell.column < 0 ||
      !Number.isInteger(cell.rowSpan) ||
      cell.rowSpan < 1 ||
      !Number.isInteger(cell.colSpan) ||
      cell.colSpan < 1 ||
      cell.row + cell.rowSpan > grid.length ||
      cell.column + cell.colSpan > grid[0].length
    )
      return null
    if (grid[cell.row][cell.column] !== cell.text) return null
    const slot = `${cell.row}:${cell.column}`
    if (slots.has(slot)) return null
    slots.add(slot)
    // sourceTokens are an intermediate corroborating representation, not another
    // cell owner. Accept only whole tokens that the existing source contract maps
    // exactly back to this cell's originals; unknown carriers remain unsupported.
    const { sourceTokens, ...declared } = cell
    if (sourceTokens !== undefined && selected.has(cell)) {
      if (
        !Array.isArray(sourceTokens) ||
        !nativeChangedCellOrigins([cell], inventory, sourceTokens)
      )
        return null
      const sourceKeys = new Set([
        'sourceItem',
        'sourceItems',
        'sourceSegment',
        'sourceSegments',
        'sourceToken',
        'sourceTokens'
      ])
      for (const token of sourceTokens) {
        const owner = token?.sourceToken ?? token
        if (
          !owner ||
          token.text !== owner.text ||
          !same(token.rect, owner.rect) ||
          token.baseline !== owner.baseline ||
          token.height !== owner.height
        )
          return null
        const origin = cell.sourceItems?.find(
          (o) => o.text === owner.text && same(o, owner.sourceItem ?? o)
        )
        if (!origin) return null
        for (const representation of [token, owner]) {
          if (representation.sourceItem !== undefined && !same(representation.sourceItem, origin))
            return null
          if (
            !Object.entries(representation).every(
              ([name, value]) =>
                name === 'sourceItem' ||
                (representation === token && name === 'sourceToken') ||
                (!sourceKeys.has(name) &&
                  walk(
                    value,
                    (o) => !identity(o) && !Object.keys(o).some((k) => sourceKeys.has(k))
                  ))
            )
          )
            return null
        }
      }
    }
    if (
      !walk(declared, (o) => {
        if (identity(o)) cellOwners.set(key(o), (cellOwners.get(key(o)) ?? 0) + 1)
        return true
      })
    )
      return null
    if (
      sourceTokens !== undefined &&
      !selected.has(cell) &&
      !walk(sourceTokens, (o) => {
        if (identity(o)) cellOwners.set(key(o), (cellOwners.get(key(o)) ?? 0) + 1)
        return true
      })
    )
      return null
  }
  const native = new Map(
    inventory.filter((i) => origin(i.sourceItem)).map((i) => [key(i.sourceItem), i])
  )
  const used = new Set(),
    proved = []
  for (const cell of selectedCells ?? []) {
    if (!cell.text?.trim()) continue
    if (
      cell.sourceSegments?.length ||
      !cell.sourceItems?.length ||
      !Array.isArray(cell.sourceRects)
    )
      return null
    const fonts = []
    for (const o of cell.sourceItems) {
      if (!origin(o)) return null
      const k = key(o),
        i = native.get(k)
      if (
        !origin(o) ||
        cellOwners.get(k) !== 1 ||
        used.has(k) ||
        !i ||
        !same(i.sourceItem, o) ||
        i.text !== o.text ||
        !rect(i.rect) ||
        !i.horizontal ||
        !Number.isFinite(i.baseline) ||
        !(i.height > 0)
      )
        return null
      used.add(k)
      fonts.push(i)
    }
    if (
      !same(
        fonts.map((i) => JSON.stringify(i.rect)).sort(),
        cell.sourceRects.map((r) => JSON.stringify(r)).sort()
      )
    )
      return null
    proved.push({ cell, fonts })
  }
  if (
    !proveNativeUniqueWholeFonts(
      proved.flatMap((p) => p.fonts),
      inventory
    )
  )
    return null
  return { proved, rect, key }
}

export function hasNativeDividerConflict(cells, inventory, rule, axis, proof) {
  const { rect, key } = proof
  if (cells.length < 2 || cells.some((p) => p.cell.rowSpan !== 1 || p.cell.colSpan !== 1))
    return false
  const along = 1 - axis,
    order = axis === 1 ? 'column' : 'row'
  const fonts = cells.flatMap((p) => p.fonts)
  const domains = cells
    .map((p) => ({
      slot: p.cell[order],
      start: Math.min(...p.fonts.map((i) => i.rect[along])),
      end: Math.max(...p.fonts.map((i) => i.rect[along + 2]))
    }))
    .sort((a, b) => a.slot - b.slot)
  if (
    domains.some((d, n) => n && (domains[n - 1].slot === d.slot || domains[n - 1].end >= d.start))
  )
    return false
  const left = Math.min(...fonts.map((i) => i.rect[0])),
    right = Math.max(...fonts.map((i) => i.rect[2]))
  const top = Math.min(...fonts.map((i) => i.rect[1])),
    bottom = Math.max(...fonts.map((i) => i.rect[3])),
    owned = new Set(fonts.map((i) => key(i.sourceItem)))
  if (
    inventory.some(
      (i) =>
        i.text?.trim() &&
        rect(i.rect) &&
        i.rect[0] < right &&
        i.rect[2] > left &&
        i.rect[1] < bottom &&
        i.rect[3] > top &&
        !owned.has(key(i.sourceItem ?? {}))
    )
  )
    return false
  if (rule[along] > domains[0].start || rule[along + 2] < domains.at(-1).end) return false
  const cut = rule[axis]
  if (
    !cells.every(
      (p) => p.fonts.some((i) => i.rect[axis + 2] < cut) && p.fonts.some((i) => i.rect[axis] > cut)
    )
  )
    return false
  // The observed separator must not touch any original glyph, including ink
  // omitted from these cells. A short underline or an inferred gap is not a rule.
  return !inventory.some(
    (i) =>
      i.text?.trim() &&
      rect(i.rect) &&
      i.rect[along] < rule[along + 2] &&
      i.rect[along + 2] > rule[along] &&
      i.rect[axis] <= cut &&
      i.rect[axis + 2] >= cut
  )
}

export function hasNativeSeparatedRowConflict(proof, inventory, rules) {
  for (const row of new Set(proof.proved.map((p) => p.cell.row))) {
    const cells = proof.proved.filter((p) => p.cell.row === row)
    for (const rule of rules) {
      if (
        !Array.isArray(rule) ||
        rule.length !== 4 ||
        !rule.every(Number.isFinite) ||
        rule[1] !== rule[3] ||
        rule[2] <= rule[0]
      )
        continue
      if (hasNativeDividerConflict(cells, inventory, rule, 1, proof)) return true
    }
  }
  return false
}

export function hasNativeSeparatedColumnConflict(proof, inventory, rules) {
  const runs = []
  for (const rule of rules
    .filter(
      (r) =>
        Array.isArray(r) &&
        r.length === 4 &&
        r.every(Number.isFinite) &&
        r[0] === r[2] &&
        r[3] > r[1]
    )
    .toSorted((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = runs.at(-1)
    // Join only exactly collinear touching/overlapping observed strokes, never a gap.
    if (last && last[0] === rule[0] && rule[1] <= last[3]) last[3] = Math.max(last[3], rule[3])
    else runs.push([...rule])
  }
  for (const rule of runs) {
    const cut = rule[0]
    const crossing = proof.proved.filter(
      (p) =>
        p.cell.rowSpan === 1 &&
        p.cell.colSpan === 1 &&
        p.fonts.every(
          (i) =>
            i.rect[1] >= rule[1] && i.rect[3] <= rule[3] && (i.rect[2] < cut || i.rect[0] > cut)
        ) &&
        p.fonts.some((i) => i.rect[2] < cut) &&
        p.fonts.some((i) => i.rect[0] > cut)
    )
    for (const column of new Set(crossing.map((p) => p.cell.column))) {
      const cells = crossing.filter((p) => p.cell.column === column)
      if (cells.length < 2) continue
      const fonts = cells.flatMap((p) => p.fonts)
      const segment = [
        cut,
        Math.min(...fonts.map((i) => i.rect[1])),
        cut,
        Math.max(...fonts.map((i) => i.rect[3]))
      ]
      if (hasNativeDividerConflict(cells, inventory, segment, 0, proof)) return true
    }
  }
  return false
}

export function hasNativeClosedListColumnConflict(proof, table, inventory, rules) {
  const key = (o) => `${o.pageNumber}:${o.index}`
  const box = (fonts) => [
    Math.min(...fonts.map((i) => i.rect[0])),
    Math.min(...fonts.map((i) => i.rect[1])),
    Math.max(...fonts.map((i) => i.rect[2])),
    Math.max(...fonts.map((i) => i.rect[3]))
  ]
  const proved = proof.proved
  const cellAt = (r, c) => table.cells.filter((x) => x.row === r && x.column === c),
    owners = (c) => proved.find((p) => p.cell === c)?.fonts ?? []
  if (
    table.cells.some(
      (c) => table.grid[c.row]?.[c.column] !== c.text || c.rowSpan !== 1 || c.colSpan !== 1
    )
  )
    return null
  const candidates = []
  for (const p of proved) {
    const c = p.cell
    if (c.row === 0 || !c.text.trim().startsWith('{') || !c.text.trim().endsWith('}')) continue
    const start = c.column,
      last = table.grid[0].length - 1
    if (
      start < 1 ||
      last - start < 1 ||
      !cellAt(0, start)[0]?.text.trim() ||
      table.grid[0].slice(start + 1).some((t) => t.trim())
    )
      continue
    const cells = Array.from({ length: last - start + 1 }, (_, n) => cellAt(c.row, start + n))
    if (cells.some((list) => list.length !== 1)) continue
    const row = cells.flat(),
      fonts = row.flatMap(owners),
      rect = box(fonts),
      ks = new Set(fonts.map((i) => key(i.sourceItem)))
    if (
      row.some((x) => !owners(x).length) ||
      fonts.some((i) => i.height !== fonts[0].height) ||
      inventory.some(
        (i) =>
          i.text?.trim() &&
          i.rect &&
          rectsIntersect(i.rect, rect) &&
          !ks.has(key(i.sourceItem ?? {}))
      )
    )
      continue
    // No physical column separator may support independent matrix/list leaves.
    if (
      rules.some(
        (r) => r[0] === r[2] && r[0] > rect[0] && r[0] < rect[2] && r[1] < rect[3] && r[3] > rect[1]
      )
    )
      continue
    const bases = [...new Set(fonts.map((i) => i.baseline))].sort((a, b) => a - b)
    if (bases.length !== 2) continue
    const stub = cellAt(c.row, 0)[0],
      stubFonts = stub && owners(stub)
    if (!stubFonts?.length || stubFonts.some((i) => i.baseline !== bases[0])) continue
    const chars = (s) => [...s.replace(/\s/gu, '')].sort().join('')
    if (
      row.some(
        (x) =>
          chars(x.text) !==
          chars(
            owners(x)
              .map((i) => i.text)
              .join('')
          )
      )
    )
      continue
    const first = fonts
        .filter((i) => i.baseline === bases[0])
        .sort((a, b) => a.rect[0] - b.rect[0]),
      tail = fonts.filter((i) => i.baseline === bases[1]).sort((a, b) => a.rect[0] - b.rect[0])
    if (
      Math.max(...first.map((i) => i.rect[3])) >= Math.min(...tail.map((i) => i.rect[1])) ||
      tail.some((i) => !p.fonts.includes(i))
    )
      continue
    if (
      row.some(
        (x, n) =>
          !owners(x).some((i) => i.baseline === bases[0]) ||
          (n > 0 && owners(x).some((i) => i.baseline !== bases[0]))
      )
    )
      continue
    const top = first.map((i) => i.text).join(' '),
      bottom = tail.map((i) => i.text).join(' ')
    // A flat comma-separated identifier set only. No nested delimiters, functions,
    // operators, numbers-only matrices, or textual whitelist.
    const id = '[\\p{L}_][\\p{L}\\p{N}_]*(?:\\s+[\\p{L}_][\\p{L}\\p{N}_]*)*'
    if (
      !new RegExp('^\\{\\s*' + id + '(?:\\s*,\\s*' + id + ')+\\s*,\\s*$', 'u').test(top) ||
      !new RegExp('^' + id + '\\s*\\}$', 'u').test(bottom)
    )
      continue
    if (row.slice(1).some((x) => !x.text.trim().endsWith(','))) continue
    const ordered = [...first, ...tail]
    if (ordered.some((i, n) => n && i.sourceItem.index <= ordered[n - 1].sourceItem.index)) continue
    candidates.push({
      row: c.row,
      startColumn: start,
      endColumn: last,
      sourceItems: ordered.map((i) => i.sourceItem),
      nativeLiteral: top + ' ' + bottom,
      cellLiterals: row.map((x) => x.text)
    })
  }
  for (const start of new Set(candidates.map((p) => p.startColumn))) {
    const rows = candidates.filter((p) => p.startColumn === start)
    if (rows.length >= 2) return { startColumn: start, endColumn: rows[0].endColumn, records: rows }
  }
  return null
}

// TMP ONLY: consumes the independently validated final whole-font packet.
export function proveHeaderDividerTailConflict(proof, table, inventory, rules) {
  if (!proof || table.grid[0].length < 3) return null
  const header = proof.proved
    .filter((p) => p.cell.row === 0)
    .sort((a, b) => a.cell.column - b.cell.column)
  if (
    header.length !== table.grid[0].length ||
    header.some((p, c) => p.cell.column !== c || p.cell.rowSpan !== 1 || p.cell.colSpan !== 1)
  )
    return null
  const fonts = header.flatMap((p) => p.fonts),
    h = fonts[0]?.height
  if (!h || fonts.some((i) => i.height !== h)) return null
  const bs = [...new Set(fonts.map((i) => i.baseline))].sort((a, b) => a - b)
  if (bs.length !== 2) return null
  const upper = fonts.filter((i) => i.baseline === bs[0]),
    lower = fonts.filter((i) => i.baseline === bs[1])
  if (
    !lower.length ||
    lower.some((i) => !header[0].fonts.includes(i)) ||
    header.some((p) => !p.fonts.some((i) => i.baseline === bs[0]))
  )
    return null
  // The lower face is a full-size standalone phrase, never an attached script,
  // fraction denominator, or another independently labelled column.
  const lowerText = lower
    .sort((a, b) => a.rect[0] - b.rect[0])
    .map((i) => i.text)
    .join(' ')
  if (!/^[\p{L}\p{N}]+(?:[ -]+[\p{L}\p{N}]+)+$/u.test(lowerText.trim())) return null
  const upperStub = header[0].fonts.filter((i) => i.baseline === bs[0])
  if (Math.min(...upperStub.map((i) => i.rect[0])) !== Math.min(...lower.map((i) => i.rect[0])))
    return null
  const top = Math.max(...upper.map((i) => i.rect[3])),
    bottom = Math.min(...lower.map((i) => i.rect[1]))
  if (top >= bottom) return null
  const left = Math.min(...fonts.map((i) => i.rect[0])),
    right = Math.max(...fonts.map((i) => i.rect[2])),
    owned = new Set(fonts.map((i) => proof.key(i.sourceItem)))
  if (
    inventory.some(
      (i) =>
        i.text?.trim() &&
        proof.rect(i.rect) &&
        i.rect[0] < right &&
        i.rect[2] > left &&
        i.rect[1] < Math.max(...lower.map((i) => i.rect[3])) &&
        i.rect[3] > Math.min(...upper.map((i) => i.rect[1])) &&
        !owned.has(proof.key(i.sourceItem ?? {}))
    )
  )
    return null
  const rule = rules.find(
    (r) =>
      r.length === 4 &&
      r.every(Number.isFinite) &&
      r[1] === r[3] &&
      r[0] <= left &&
      r[2] >= right &&
      r[1] > top &&
      r[1] < bottom
  )
  if (!rule) return null
  return { row: 0, column: 0, rule, sourceItems: fonts.map((i) => i.sourceItem) }
}

export function hasNativePartialParentColumnConflict(proof, table, inventory, rules) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const valid = (r) =>
    Array.isArray(r) && r.length === 4 && r.every(Number.isFinite) && r[2] > r[0] && r[3] > r[1]
  if (!table.grid?.length || !table.cells?.length || !valid(table.cropRect)) return null
  const horizontal = rules
    .filter(
      (r) =>
        r.length === 4 &&
        r.every(Number.isFinite) &&
        r[1] === r[3] &&
        r[2] > r[0] &&
        r[1] >= table.cropRect[1] &&
        r[1] <= table.cropRect[3]
    )
    .sort((a, b) => a[1] - b[1])
  const fontOwners = new Map(proof.proved.flatMap((p) => p.fonts.map((f) => [f, p.cell])))
  const fontCell = (f) => fontOwners.get(f) ?? null
  for (const y of new Set(horizontal.map((r) => r[1]))) {
    const bands = horizontal.filter((r) => r[1] === y).sort((a, b) => a[0] - b[0])
    if (bands.length < 2 || bands.some((r, n) => n && r[0] <= bands[n - 1][2])) continue
    const opening = horizontal
      .filter((r) => r[1] < y && r[0] < bands[0][0] && r[2] > bands.at(-1)[2])
      .at(-1)
    const closing = horizontal.find((r) => r[1] > y && r[0] < bands[0][0] && r[2] > bands.at(-1)[2])
    if (!opening || !closing) continue
    const intersecting = inventory.filter(
      (i) =>
        i.text?.trim() &&
        valid(i.rect) &&
        i.rect[0] < opening[2] &&
        i.rect[2] > opening[0] &&
        i.rect[1] < closing[1] &&
        i.rect[3] > opening[1]
    )
    if (intersecting.some((i) => i.rect[1] <= opening[1] || i.rect[3] >= closing[1])) continue
    const fonts = intersecting
    if (
      !proveNativeUniqueWholeFonts(fonts, inventory) ||
      fonts.some((i) => i.rect[1] <= y && i.rect[3] >= y)
    )
      continue
    const upper = fonts.filter((i) => i.rect[3] < y),
      lower = fonts.filter((i) => i.rect[1] > y)
    if (
      !upper.length ||
      !lower.length ||
      upper.some((i) => i.baseline !== upper[0].baseline || i.height !== upper[0].height)
    )
      continue
    const assigned = new Set(),
      parents = [],
      children = [],
      selectedCells = new Set()
    let rejected = false
    for (const rule of bands) {
      const parent = upper.filter((i) => i.rect[0] >= rule[0] && i.rect[2] <= rule[2])
      if (!parent.length || parent.some((i) => assigned.has(i))) {
        rejected = true
        break
      }
      for (const i of parent) assigned.add(i)
      const ownerSet = new Set(parent.map(fontCell))
      if (ownerSet.size !== 1 || ownerSet.has(null)) {
        rejected = true
        break
      }
      const owner = [...ownerSet][0]
      if (owner.row !== 0 || owner.rowSpan !== 1) {
        rejected = true
        break
      }
      selectedCells.add(owner)
      const leaves = lower.filter(
        (i) => (i.rect[0] + i.rect[2]) / 2 > rule[0] && (i.rect[0] + i.rect[2]) / 2 < rule[2]
      )
      // A shortened cmidrule may stop inside an edge leaf, but no glyph may span
      // two independent rule domains. This is not proportional text clipping.
      if (
        leaves.some((i) => bands.filter((r) => i.rect[0] < r[2] && i.rect[2] > r[0]).length !== 1)
      ) {
        rejected = true
        break
      }
      const childOwners = new Set(leaves.map(fontCell))
      if (childOwners.has(null) || childOwners.size < 2) {
        rejected = true
        break
      }
      const columns = [...childOwners].map((c) => c.column).sort((a, b) => a - b)
      if (
        columns.some((c, n) => n && c !== columns[n - 1] + 1) ||
        new Set([...childOwners].map((c) => c.row)).size !== 1 ||
        [...childOwners].some(
          (c) => c.colSpan !== 1 || c.rowSpan !== 1 || c.row < owner.row || c.row > owner.row + 1
        )
      ) {
        rejected = true
        break
      }
      for (const c of childOwners) selectedCells.add(c)
      parents.push({ rule, parent, owner, columns })
      children.push(...leaves)
    }
    if (rejected || assigned.size !== upper.length || new Set(children).size !== children.length)
      continue
    // Any unowned lower native ink must be wholly in the independent left stub.
    if (lower.some((i) => !children.includes(i) && i.rect[2] >= bands[0][0])) continue
    const chars = (s) => [...s.replace(/\s/gu, '')].sort().join('')
    for (const c of selectedCells) {
      const owners = (c.sourceItems ?? []).map((o) => inventory.find((i) => same(i.sourceItem, o)))
      if (
        c.sourceSegments?.length ||
        owners.some((i) => !i) ||
        !proveNativeUniqueWholeFonts(owners, inventory) ||
        !same(
          owners.map((i) => JSON.stringify(i.rect)).sort(),
          (c.sourceRects ?? []).map((r) => JSON.stringify(r)).sort()
        ) ||
        chars(c.text) !== chars(owners.map((i) => i.text).join(''))
      ) {
        rejected = true
        break
      }
    }
    if (rejected) continue
    const conflicts = parents.filter(
      (p) =>
        p.owner.column !== p.columns[0] ||
        p.owner.colSpan !== p.columns.length ||
        lower.some((i) => fontCell(i) === p.owner)
    )
    if (conflicts.length) return true
  }
  return false
}

// A down-and-back text-operator bracket proves continuation ownership without guessing text semantics.
export function proveWrappedOperatorConflict(proof, inventory, rules, runs, operators) {
  if (!proof || !operators?.fnArray || !operators?.argsArray) return null
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const compact = (s) => s.replace(/\s/gu, '')
  const owners = new Map(proof.proved.flatMap((p) => p.fonts.map((f) => [f, p.cell])))
  const byOperation = new Map()
  for (const font of inventory) {
    if (!font.text?.trim()) continue
    const matches = runs.filter(
      (r) =>
        r.text === font.text &&
        eq(r.rect, font.rect) &&
        r.baseline === font.baseline &&
        r.height === font.height
    )
    if (matches.length !== 1) continue
    const run = matches[0],
      ids = [...new Set(run.glyphRuns)]
    if (
      ids.length !== 1 ||
      !Number.isInteger(ids[0]) ||
      !Array.isArray(run.literalGlyphs) ||
      compact(run.literalGlyphs.join('')) !== compact(font.text)
    )
      continue
    const index = ids[0]
    if (!byOperation.has(index)) byOperation.set(index, [])
    byOperation.get(index).push(font)
  }
  const complete = (index) => {
    const fonts = byOperation.get(index)
    const glyphs = operators.argsArray[index]?.[0]
    if (!fonts?.length || operators.fnArray[index] !== OPS.showText || !Array.isArray(glyphs))
      return null
    if (glyphs.some((g) => typeof g !== 'number' && (typeof g?.unicode !== 'string' || g.accent)))
      return null
    const actual = glyphs
      .filter((g) => typeof g !== 'number')
      .map((g) => g.unicode)
      .join('')
    if (
      compact(fonts.map((f) => f.text).join('')) !== compact(actual) ||
      fonts.some((f) => !owners.has(f))
    )
      return null
    return fonts
  }
  for (const [index] of byOperation) {
    // Three consecutive text operators with precisely two native moveText calls.
    if (
      index < 2 ||
      operators.fnArray[index - 1] !== OPS.moveText ||
      operators.fnArray[index + 1] !== OPS.moveText
    )
      continue
    const a = complete(index - 2),
      b = complete(index),
      c = complete(index + 2)
    if (!a || !b || !c) continue
    const moves = [operators.argsArray[index - 1], operators.argsArray[index + 1]]
    if (
      moves.some((m) => !Array.isArray(m) || m.length !== 2 || !m.every(Number.isFinite)) ||
      moves[0][1] >= 0 ||
      moves[1][1] !== -moves[0][1]
    )
      continue
    const ac = [...a, ...c],
      row = owners.get(a[0]).row,
      baseline = a[0].baseline,
      height = a[0].height
    if (
      ac.some(
        (f) =>
          f.baseline !== baseline ||
          f.height !== height ||
          owners.get(f).row !== row ||
          owners.get(f).rowSpan !== 1 ||
          owners.get(f).colSpan !== 1
      )
    )
      continue
    const columns = [...new Set(ac.map((f) => owners.get(f).column))]
    if (columns.length < 3 || new Set(c.map((f) => owners.get(f).column)).size < 2) continue
    const bCells = [...new Set(b.map((f) => owners.get(f)))],
      target = bCells[0]
    if (
      bCells.length !== 1 ||
      target.row === row ||
      target.rowSpan !== 1 ||
      target.colSpan !== 1 ||
      b.some(
        (f) =>
          f.height !== height ||
          f.baseline !== b[0].baseline ||
          f.rect[1] <= Math.max(...ac.map((g) => g.rect[3]))
      )
    )
      continue
    const leading = a.filter((f) => owners.get(f).column === target.column)
    if (
      !leading.length ||
      c.some((f) => owners.get(f).column <= target.column) ||
      a.every((f) => owners.get(f).column >= target.column)
    )
      continue
    if (
      b.some(
        (f) =>
          f.rect[0] < owners.get(leading[0]).rect[0] || f.rect[2] > owners.get(leading[0]).rect[2]
      )
    )
      continue
    const x0 = Math.min(...ac.map((f) => f.rect[0])),
      x1 = Math.max(...ac.map((f) => f.rect[2])),
      y0 = Math.min(...ac.map((f) => f.rect[1])),
      y1 = Math.max(...b.map((f) => f.rect[3]))
    const selected = new Set([...ac, ...b])
    if (
      inventory.some(
        (f) =>
          f.text?.trim() &&
          !selected.has(f) &&
          f.rect[0] < x1 &&
          f.rect[2] > x0 &&
          f.rect[1] < y1 &&
          f.rect[3] > y0
      )
    )
      continue
    if (
      rules.some(
        (r) =>
          r[1] === r[3] &&
          r[1] > Math.max(...ac.map((f) => f.rect[3])) &&
          r[1] < Math.min(...b.map((f) => f.rect[1])) &&
          r[0] <= x0 &&
          r[2] >= x1
      )
    )
      continue
    return {
      row,
      assignedRow: target.row,
      column: target.column,
      operations: [index - 2, index, index + 2],
      sourceItems: b.map((f) => f.sourceItem)
    }
  }
  return null
}
