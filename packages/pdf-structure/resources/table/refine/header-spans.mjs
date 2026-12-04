// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { removeOverlappingMergeProposals, applySourceHeaderSpans } from '../cell-merges.mjs'
import { intersectionArea as intersect, rectArea as area } from '../../shared/geometry.mjs'
import { inside, union } from '../geometry.mjs'

export function collectHeaderRuns(ctx) {
  const {
    objects,
    baseCells,
    proposals,
    recordGrid,
    rows,
    left,
    right,
    items,
    groups,
    columnRects
  } = ctx

  // A missing horizontal header span needs model header evidence plus populated child columns.
  const headers = objects.filter((o) => o.label === 'table column header')
  for (const column of ctx.mixedHeaderColumns) {
    const slots = baseCells.filter((c) => c.column === column && c.row <= 1)
    removeOverlappingMergeProposals(proposals, slots)
    proposals.push({ slots, origin: 'wrapped-interval-header' })
  }
  const headerRows = ctx.sourceHeaderBands
    ? ctx.sourceHeaderBands.rows.map((_, n) => n)
    : recordGrid?.headerRows
      ? [...recordGrid.headerRows]
      : rows.flatMap((r, i) =>
          recordGrid?.headerRows?.includes(i) ||
          r.origin === 'source-native-header' ||
          r.origin === 'source-statistic-header' ||
          r.origin === 'source-underlined-parent' ||
          r.origin === 'small-caps-header' ||
          r.origin === 'source-repeated-header' ||
          r.origin === 'source-ruled-interval-header' ||
          r.origin === 'source-detached-parent-header' ||
          headers.some(
            (h) =>
              intersect([left, r.rect[1], right, r.rect[3]], h.rect) /
                area([left, r.rect[1], right, r.rect[3]]) >
              0.5
          )
            ? [i]
            : []
        )
  ctx.headerRows = headerRows
  // A native event-count title over two repeated arm/sample-size labels
  // establishes both header tiers even when no model header is present.
  if (!recordGrid && !headerRows.length && rows[1]) {
    const parents = items.filter(
      (i) => inside(rows[0].rect, i) && /^Number of (?:events|patients)$/.test(i.text.trim())
    )
    const children = items.filter(
      (i) => inside(rows[1].rect, i) && /^[A-Z][A-Za-z]* \d+ years \(n?$/.test(i.text.trim())
    )
    if (
      parents.length === 1 &&
      children.length === 2 &&
      children[0].text.replace(/\d+/, '') === children[1].text.replace(/\d+/, '') &&
      children.every((i) => Math.abs(i.baseline - children[0].baseline) < 1) &&
      ctx.rules.some(
        (r) =>
          r[1] === r[3] &&
          r[1] > parents[0].rect[3] &&
          r[1] < children[0].rect[1] &&
          r[0] <= children[0].rect[0] &&
          r[2] >= children[1].rect[2]
      )
    )
      headerRows.push(0, 1)
  }
  const preceding = headerRows[0] - 1
  ctx.preceding = preceding
  if (
    preceding >= 0 &&
    rows[preceding].origin === 'source-text' &&
    rows[preceding + 1].rect[1] - rows[preceding].rect[3] <=
      (rows[preceding].rect[3] - rows[preceding].rect[1]) * 2
  )
    headerRows.unshift(preceding)

  // PDF text operators split a single label (e.g. N, =, 125) into fragments.
  // Join only tightly adjacent fragments on the same baseline, not separate columns.
  const headerRuns = new Map(
    headerRows.map((row) => {
      const runs = []
      for (const group of groups) {
        let run
        for (const item of group
          .filter((i) => inside([left, rows[row].rect[1], right, rows[row].rect[3]], i))
          .sort((a, b) => a.rect[0] - b.rect[0])) {
          if (run && item.rect[0] - run.rect[2] <= item.height * 0.4) {
            run.rect = union([run, item])
          } else {
            run = { rect: [...item.rect], horizontal: true }
            runs.push(run)
          }
        }
      }
      // A raised note marker belongs to the adjacent heading, not to a second
      // parent label. Keep its source token intact for superscript rendering.
      for (let i = runs.length - 1; i >= 0; i--) {
        const marker = runs[i]
        const source = items.filter((item) => inside(marker.rect, item))
        if (source.length !== 1 || !/^[a-zA-Z\d*†‡]$/.test(source[0].text)) continue
        const owners = runs.filter(
          (run) =>
            run !== marker &&
            marker.rect[3] - marker.rect[1] < (run.rect[3] - run.rect[1]) * 0.8 &&
            marker.rect[0] - run.rect[2] >= -1 &&
            marker.rect[0] - run.rect[2] <= (run.rect[3] - run.rect[1]) * 0.35 &&
            marker.rect[3] < run.rect[3] &&
            marker.rect[3] > run.rect[1]
        )
        if (owners.length === 1) {
          owners[0].rect = union([owners[0], marker])
          rows[row].rect[1] = Math.min(rows[row].rect[1], marker.rect[1])
          for (const cell of baseCells.filter((c) => c.row === row))
            cell.rect[1] = rows[row].rect[1]
          runs.splice(i, 1)
        }
      }
      return [row, runs]
    })
  )
  ctx.headerRuns = headerRuns
  ctx.center = (r) => (r.rect[0] + r.rect[2]) / 2
  ctx.populatedColumns = (row) =>
    columnRects.flatMap((c, column) =>
      headerRuns
        .get(row)
        ?.some(
          (run) =>
            intersect([c[0], rows[row].rect[1], c[2], rows[row].rect[3]], run.rect) /
              area(run.rect) >
            0.8
        )
        ? [column]
        : []
    )
}

export function recoverHeaderParents(ctx) {
  const {
    headerRows,
    headerRuns,
    proposals,
    populatedColumns,
    sourceRules,
    rows,
    right,
    left,
    center,
    columnRects,
    baseCells,
    items,
    columns
  } = ctx

  for (const row of [...headerRows].reverse()) {
    const runs = headerRuns.get(row)
    const childSpans = proposals.filter(
      (p) => p.origin === 'text-supported-header-span' && p.slots.every((s) => s.row === row + 1)
    )
    const childGroups = [
      ...childSpans.map((p) => p.slots.map((s) => s.column)),
      ...(headerRuns.has(row + 1) ? populatedColumns(row + 1) : [])
        .filter((column) => !childSpans.some((p) => p.slots.some((s) => s.column === column)))
        .map((column) => [column])
    ]
    for (const run of runs) {
      // A native parent underline defines its children more precisely than
      // proximity to the parent text. In particular, the left stub must not
      // become a child of the first treatment group just because it is nearest.
      const underline = sourceRules.find(
        (r) =>
          r[1] === r[3] &&
          r[1] >= run.rect[3] &&
          r[1] < (rows[row + 1]?.rect[3] ?? 0) &&
          r[0] <= run.rect[0] &&
          r[2] >= run.rect[2] &&
          r[2] - r[0] < (right - left) * 0.8 &&
          runs.filter((other) => center(other) > r[0] && center(other) < r[2]).length === 1
      )
      let columnsForRun = childGroups
        .filter((columns) => {
          if (underline) {
            const children =
              headerRuns
                .get(row + 1)
                ?.filter((child) =>
                  columns.some(
                    (column) =>
                      center(child) >= columnRects[column][0] &&
                      center(child) <= columnRects[column][2]
                  )
                ) ?? []
            return (
              children.length > 0 &&
              children.every(
                (child) => child.rect[0] >= underline[0] - 1 && child.rect[2] <= underline[2] + 1
              )
            )
          }
          const x = (columnRects[columns[0]][0] + columnRects[columns.at(-1)][2]) / 2
          const distances = runs
            .map((other) => ({ other, distance: Math.abs(center(other) - x) }))
            .sort((a, b) => a.distance - b.distance)
          return (
            distances[0].other === run &&
            (!distances[1] || distances[1].distance - distances[0].distance > 2)
          )
        })
        .flat()
        .sort((a, b) => a - b)
      // A shared units line needs both an adjacent populated header row and a
      // model span covering that full range; text width alone cannot imply it.
      if (runs.length === 1 && headerRuns.has(row - 1)) {
        const above = populatedColumns(row - 1)
        if (
          above.length > 1 &&
          proposals.some((p) =>
            above.every((column) => p.slots.some((s) => s.row === row && s.column === column))
          )
        )
          columnsForRun = above
      }
      if (
        columnsForRun.length < 2 ||
        columnsForRun.at(-1) - columnsForRun[0] + 1 !== columnsForRun.length
      )
        continue
      const slots = baseCells.filter((c) => c.row === row && columnsForRun.includes(c.column))
      const rect = union(slots)
      if (
        intersect(rect, run.rect) / area(run.rect) < 0.95 ||
        (!underline &&
          slots.filter((c) => intersect(c.rect, run.rect) / area(run.rect) > 0.05).length < 2) ||
        Math.abs(center(run) - center({ rect })) > (rect[2] - rect[0]) * 0.25 ||
        runs.some(
          (other) =>
            other !== run &&
            intersect(rect, other.rect) > 0 &&
            !(
              items.some(
                (i) => inside(run.rect, i) && /^Number of (?:events|patients)$/.test(i.text.trim())
              ) &&
              intersect(rect, other.rect) / area(other.rect) < 0.1 &&
              center(other) < rect[0]
            )
        )
      )
        continue
      // This source-supported partition replaces overlapping model alternatives
      // only inside the recognized header. Body spans keep the conflict guards.
      removeOverlappingMergeProposals(proposals, slots, headerRows)
      proposals.push({ slots, origin: 'text-supported-header-span' })
    }
  }
  // A recovered ruled CI heading spans the two endpoints in its data row.
  for (const row of headerRows.filter((r) => rows[r].origin === 'source-ruled-interval-header')) {
    const interval = items.find((i) => inside(rows[row].rect, i) && /^\d+%\s*CI\b/.test(i.text))
    if (!interval) continue
    const slots = baseCells.filter((c) => c.row === row && c.column >= columns.length - 2)
    if (
      slots.length === 2 &&
      intersect(union(slots), interval.rect) / area(interval.rect) > 0.95 &&
      !items.some((i) => i !== interval && inside(union(slots), i))
    )
      proposals.push({ slots, origin: 'text-supported-header-span' })
  }
  // Beside a recovered interval span, single-column labels may wrap over both
  // header lines. Keep those words together without merging any data row.
  if (
    ctx.recoveredIntervalParent &&
    headerRows[0] === 0 &&
    headerRows.includes(1) &&
    proposals.some(
      (p) => p.origin === 'text-supported-header-span' && p.slots.every((s) => s.row === 0)
    )
  ) {
    for (const column of populatedColumns(0)) {
      const slots = baseCells.filter((c) => c.column === column && c.row <= 1)
      const label = items
        .filter((i) => inside(union(slots), i))
        .sort((a, b) => a.baseline - b.baseline)
      if (
        slots.length === 2 &&
        label.length > 0 &&
        label.every(
          (i, index) =>
            /\p{L}/u.test(i.text) &&
            (!index ||
              Math.abs(i.baseline - label[0].baseline) < i.height * 0.35 ||
              (i.baseline - label[index - 1].baseline <= i.height * 1.5 &&
                Math.abs((i.rect[0] + i.rect[2]) / 2 - (label[0].rect[0] + label[0].rect[2]) / 2) <=
                  i.height))
        ) &&
        !proposals.some((p) => p.slots.some((s) => slots.includes(s)))
      )
        proposals.push({ slots, origin: 'wrapped-interval-header' })
    }
  }
}

export function proposeAlignedHeaderSpans(ctx) {
  const {
    headerRows,
    headerRuns,
    rows,
    proposals,
    columnRects,
    baseCells,
    center,
    items,
    populatedColumns,
    left,
    right,
    sourceRules
  } = ctx

  // Ruled headers supply stronger evidence than text-centre proximity, especially
  // for left-aligned group labels. Require a closed box and populated child columns.
  for (const row of [...headerRows].reverse()) {
    if (!headerRuns.has(row + 1)) continue
    // An underline can delimit an unboxed parent header. Require its endpoints
    // to follow the populated child labels and exclude every other parent label.
    for (const rule of ctx.rules.filter(
      (r) =>
        r[3] - r[1] <= 1 &&
        r[1] >= rows[row].rect[3] - 1 &&
        r[3] <= Math.min(...headerRuns.get(row + 1).map((run) => run.rect[1])) + 1
    )) {
      // A left-aligned ancestor may cover multiple merged treatment headers.
      // Their validated spans and a matching underline define the full range,
      // even when another sample-size row intervenes before the leaf labels.
      const mergedChildren = proposals.filter(
        (p) =>
          p.slots.length >= 2 &&
          p.slots.every((cell) => cell.row === row + 1) &&
          union(p.slots)[0] >= rule[0] - 16 &&
          union(p.slots)[2] <= rule[2] + 16
      )
      const parentRuns = headerRuns
        .get(row)
        .filter((run) => run.rect[0] >= rule[0] - 1 && run.rect[2] <= rule[2] + 1)
      const childColumnsFromSpans = [
        ...new Set(mergedChildren.flatMap((p) => p.slots.map((cell) => cell.column)))
      ].sort((a, b) => a - b)
      if (
        mergedChildren.length >= 2 &&
        parentRuns.length === 1 &&
        childColumnsFromSpans.at(-1) - childColumnsFromSpans[0] + 1 ===
          childColumnsFromSpans.length &&
        Math.abs(columnRects[childColumnsFromSpans[0]][0] - rule[0]) <= 16 &&
        Math.abs(columnRects[childColumnsFromSpans.at(-1)][2] - rule[2]) <= 16
      ) {
        const slots = baseCells.filter(
          (cell) => cell.row === row && childColumnsFromSpans.includes(cell.column)
        )
        if (intersect(union(slots), parentRuns[0].rect) / area(parentRuns[0].rect) > 0.95) {
          removeOverlappingMergeProposals(proposals, slots, headerRows)
          proposals.push({ slots, origin: 'ruled-header-span' })
          continue
        }
      }
      const children = headerRuns
        .get(row + 1)
        .filter((run) => run.rect[0] >= rule[0] - 2 && run.rect[2] <= rule[2] + 2)
      const parents = headerRuns
        .get(row)
        .filter((run) => run.rect[0] < rule[2] && run.rect[2] > rule[0])
      const stacked = parents.slice().sort((a, b) => a.rect[1] - b.rect[1])
      const wrappedLabel =
        stacked.length > 1 &&
        stacked.every(
          (run, index) =>
            !index ||
            (run.rect[1] >= stacked[index - 1].rect[3] &&
              run.rect[1] - stacked[index - 1].rect[3] <= run.rect[3] - run.rect[1] &&
              (Math.abs(center(run) - center(stacked[0])) <= (run.rect[3] - run.rect[1]) * 0.5 ||
                (Math.abs(run.rect[0] - stacked[0].rect[0]) <= 1 &&
                  /^\([Nn]\s*=\s*\d+\)$/.test(
                    items
                      .filter((item) => inside(run.rect, item))
                      .sort((a, b) => a.rect[0] - b.rect[0])
                      .map((item) => item.text)
                      .join('')
                  ))))
        )
      if (wrappedLabel) parents.splice(0, parents.length, { rect: union(parents) })
      // A trial heading may cover several already merged treatment headings.
      // Its underline follows the leaf labels, not the inset treatment text.
      const leaves = (headerRuns.get(row + 2) ?? []).filter(
        (run) => run.rect[0] >= rule[0] - 2 && run.rect[2] <= rule[2] + 2
      )
      const leafColumns = populatedColumns(row + 2).filter((column) =>
        leaves.some(
          (run) => run.rect[0] >= columnRects[column][0] && run.rect[2] <= columnRects[column][2]
        )
      )
      const childSpans = proposals.filter(
        (p) =>
          p.slots.length >= 2 &&
          p.slots.every((s) => s.row === row + 1 && leafColumns.includes(s.column))
      )
      const covered = childSpans.flatMap((p) => p.slots.map((s) => s.column))
      const leafTexts = leafColumns.map((column) => {
        const text = items
          .filter((item) =>
            inside(baseCells.find((s) => s.row === row + 2 && s.column === column).rect, item)
          )
          .sort((a, b) => a.rect[0] - b.rect[0])
          .map((item) => item.text)
          .join('')
          .replace(/\s/g, '')
        return text
      })
      const sampleLeaves =
        leaves.length >= 3 &&
        leafTexts.every((text) => /^\(n=\d+\)$|^P$/i.test(text)) &&
        leafTexts.filter((text) => /^\(n=\d+\)$/i.test(text)).length >= 2 &&
        leafTexts.includes('P')
      const stackedBand =
        children.length === 1 &&
        childSpans.length === 1 &&
        ctx.rules.some(
          (r) =>
            r[1] === r[3] &&
            r[1] > rule[1] + 1 &&
            r[1] < Math.min(...leaves.map((l) => l.rect[1])) &&
            Math.abs(r[0] - rule[0]) <= 2 &&
            Math.abs(r[2] - rule[2]) <= 2
        )
      const nested =
        sampleLeaves ||
        ((childSpans.length >= 2 || stackedBand) &&
          covered.length === leafColumns.length &&
          new Set(covered).size === leafColumns.length &&
          leafColumns.every((c) => covered.includes(c)))
      const edgeLabels = nested ? leaves : children
      // Some underlines end at the wider first data record rather than the
      // header text (e.g. a percentage followed by a status marker).
      const bodyEdge =
        !nested && rows[row + 2]
          ? items.filter(
              (i) =>
                inside([left, rows[row + 2].rect[1], right, rows[row + 2].rect[3]], i) &&
                i.rect[0] >= rule[0] - 2 &&
                i.rect[2] <= rule[2] + 2
            )
          : []
      const parallelGroup =
        children.length >= 2 &&
        ctx.rules.some(
          (other) =>
            other !== rule &&
            other[1] === other[3] &&
            Math.abs(other[1] - rule[1]) < 1 &&
            (other[2] < rule[0] || other[0] > rule[2]) &&
            Math.abs((other[2] - other[0]) / (rule[2] - rule[0]) - 1) < 0.2 &&
            headerRuns
              .get(row + 1)
              .filter((run) => run.rect[0] >= other[0] - 2 && run.rect[2] <= other[2] + 2)
              .length === children.length
        )
      const followsBodyEdge =
        bodyEdge.some((i) => /\d/.test(i.text)) &&
        Math.abs(Math.max(...bodyEdge.map((i) => i.rect[2])) - rule[2]) <= 2
      // Wrapped sample-size headings may be inset from the underline. In that
      // case, require the rule to follow both outer child-column boundaries.
      // The same evidence applies to an ancestor of already validated groups.
      const sampleLine = wrappedLabel
        ? items
            .filter((i) => inside(stacked.at(-1).rect, i))
            .sort((a, b) => a.rect[0] - b.rect[0])
            .map((i) => i.text)
            .join('')
            .replace(/\s/g, '')
        : ''
      const edgeColumns = columnRects.flatMap((c, column) =>
        edgeLabels.some((run) => run.rect[0] >= c[0] && run.rect[2] <= c[2]) ? [column] : []
      )
      const edgeHeight = Math.max(...edgeLabels.map((run) => run.rect[3] - run.rect[1]))
      const countParent =
        parents.length === 1 &&
        /^[\p{L} ]{2,50}\([Nn]\)$/u.test(
          items
            .filter((i) => inside(parents[0].rect, i))
            .sort((a, b) => a.rect[0] - b.rect[0])
            .map((i) => i.text)
            .join('')
        ) &&
        Math.abs(center(parents[0]) - (rule[0] + rule[2]) / 2) < 1
      const followsChildBorders =
        (nested ||
          countParent ||
          /^\(n=\d+\)$/i.test(sampleLine) ||
          (parents.length === 1 &&
            edgeColumns.length >= 3 &&
            Math.abs(center(parents[0]) - (rule[0] + rule[2]) / 2) <= edgeHeight * 2)) &&
        edgeColumns.length >= 2 &&
        edgeColumns.at(-1) - edgeColumns[0] + 1 === edgeColumns.length &&
        Math.abs(columnRects[edgeColumns[0]][0] - rule[0]) <= edgeHeight + 1 &&
        Math.abs(columnRects[edgeColumns.at(-1)][2] - rule[2]) <= edgeHeight + 1
      if (
        (!nested && children.length < 2) ||
        parents.length !== 1 ||
        (!followsChildBorders &&
          Math.abs(Math.min(...edgeLabels.map((c) => c.rect[0])) - rule[0]) >
            (nested ? Math.max(2, (rows[row].rect[3] - rows[row].rect[1]) * 1.5) : 2)) ||
        (!followsChildBorders &&
          !(nested && stackedBand) &&
          !followsBodyEdge &&
          Math.abs(Math.max(...edgeLabels.map((c) => c.rect[2])) - rule[2]) >
            Math.max(2, (rows[row].rect[3] - rows[row].rect[1]) * (parallelGroup ? 2.5 : 1.5))) ||
        parents[0].rect[0] < rule[0] - 1 ||
        parents[0].rect[2] > rule[2] + 1
      )
        continue
      const childColumns = nested
        ? leafColumns
        : populatedColumns(row + 1).filter((column) =>
            children.some(
              (run) =>
                run.rect[0] >= columnRects[column][0] - 2 &&
                run.rect[2] <= columnRects[column][2] + 2
            )
          )
      if (
        childColumns.length < 2 ||
        childColumns.at(-1) - childColumns[0] + 1 !== childColumns.length
      )
        continue
      const slots = baseCells.filter(
        (cell) => cell.row === row && childColumns.includes(cell.column)
      )
      if (intersect(union(slots), parents[0].rect) / area(parents[0].rect) < 0.95) continue
      removeOverlappingMergeProposals(proposals, slots, headerRows)
      proposals.push({ slots, origin: 'ruled-header-span', wrappedLabel })
      // With a confirmed two-tier header, labels without child labels occupy
      // both header rows; do not carry them into the first data record.
      for (const column of populatedColumns(row).filter(
        (column) => !childColumns.includes(column) && !populatedColumns(row + 1).includes(column)
      )) {
        const vertical = baseCells.filter(
          (cell) => cell.column === column && [row, row + 1].includes(cell.row)
        )
        if (!proposals.some((p) => p.slots.some((s) => vertical.includes(s))))
          proposals.push({ slots: vertical, origin: 'ruled-header-span' })
      }
    }
    for (const run of headerRuns.get(row)) {
      const verticals = sourceRules.filter(
        (r) => r[2] - r[0] <= 1 && r[1] <= run.rect[1] && r[3] >= run.rect[3]
      )
      const l = verticals.filter((r) => r[0] <= run.rect[0]).sort((a, b) => b[0] - a[0])[0]
      const r = verticals.filter((r) => r[2] >= run.rect[2]).sort((a, b) => a[2] - b[2])[0]
      if (!l || !r || verticals.some((v) => v[0] > l[0] + 1 && v[2] < r[2] - 1)) continue
      const top = Math.max(l[1], r[1]),
        bottom = Math.min(l[3], r[3])
      const closed = [top, bottom].every((y) => {
        let end = l[0]
        for (const h of sourceRules
          .filter((h) => h[3] - h[1] <= 1 && Math.abs(h[1] - y) <= 1)
          .sort((a, b) => a[0] - b[0])) {
          if (h[0] <= end + 1) end = Math.max(end, h[2])
        }
        return end >= r[2] - 1
      })
      const headerPadding =
        (ctx.recoveredIntervalParent && row === 0) ||
        ['source-statistic-header', 'source-text'].includes(rows[row].origin)
          ? rows[row].rect[3] - rows[row].rect[1]
          : 4
      if (
        !closed ||
        top < rows[row].rect[1] - headerPadding ||
        bottom > Math.min(rows[row].rect[3] + headerPadding, rows[row + 1].rect[1])
      )
        continue
      const slots = baseCells.filter(
        (s) => s.row === row && s.rect[0] >= l[0] - 4 && s.rect[2] <= r[2] + 4
      )
      if (
        slots.length < 2 ||
        Math.abs(slots[0].rect[0] - l[0]) > 4 ||
        Math.abs(slots.at(-1).rect[2] - r[2]) > 4 ||
        !slots.every((s) => populatedColumns(row + 1).includes(s.column)) ||
        headerRuns
          .get(row)
          .some((other) => other !== run && other.rect[0] < r[2] && other.rect[2] > l[0])
      )
        continue
      removeOverlappingMergeProposals(proposals, slots, [row])
      proposals.push({ slots, origin: 'ruled-header-span' })
    }
  }
}

export function reconcileMixedHeaderSpans(ctx) {
  const {
    headerRows,
    headerRuns,
    proposals,
    populatedColumns,
    items,
    baseCells,
    sourceRules,
    rows,
    preceding,
    repairs,
    columns,
    columnOf
  } = ctx

  // Repeated metric sequences identify sibling groups when a printed underline
  // is shorter than its group. Require each group's left divider through the
  // parent band and no interior divider, rather than extending an underline.
  for (const row of headerRows) {
    if (!headerRuns.has(row + 1)) continue
    const childSpans = proposals.filter(
      (p) =>
        p.slots.every((s) => s.row === row + 1) &&
        ['text-supported-header-span', 'ruled-header-span'].includes(p.origin)
    )
    const children = [
      ...new Set([
        ...populatedColumns(row + 1),
        ...childSpans.flatMap((p) => p.slots.map((s) => s.column))
      ])
    ]
      .filter((c) => c > 0)
      .sort((a, b) => a - b)
    if (children.length < 6 || children[0] !== 1 || children.some((c, i) => c !== i + 1)) continue
    const labels = children.map((column) =>
      items
        .filter((i) =>
          inside(baseCells.find((s) => s.row === row + 1 && s.column === column).rect, i)
        )
        .sort((a, b) => a.rect[0] - b.rect[0])
        .map((i) => i.text)
        .join('')
        .replace(/\s/g, '')
        .toLowerCase()
    )
    const size = labels.indexOf(labels[0], 1)
    if (
      size < 3 ||
      labels.length % size ||
      new Set(labels.slice(0, size)).size !== size ||
      labels.some(
        (label, i) =>
          label !== labels[i % size] ||
          (!/\p{L}/u.test(label) &&
            !(
              label === '' && childSpans.some((p) => p.slots.some((s) => s.column === children[i]))
            ))
      )
    )
      continue
    const spans = []
    for (let start = 0; start < children.length; start += size) {
      const slots = baseCells.filter(
        (s) => s.row === row && children.slice(start, start + size).includes(s.column)
      )
      const bounds = union(slots)
      const parents = headerRuns.get(row).filter((run) => inside(bounds, run))
      if (parents.length !== 1) break
      const parent = parents[0].rect
      const dividers = sourceRules.filter(
        (r) => r[2] - r[0] <= 1 && r[1] <= parent[1] + 1 && r[3] >= parent[3] - 1
      )
      if (
        !dividers.some((r) => Math.abs(r[0] - bounds[0]) <= 4) ||
        dividers.some((r) => r[0] > bounds[0] + 4 && r[0] < bounds[2] - 4) ||
        !ctx.rules.some(
          (r) =>
            r[1] === r[3] &&
            r[1] >= parent[3] &&
            r[1] <= rows[row + 1].rect[3] &&
            r[0] <= parent[0] &&
            r[2] >= parent[2]
        )
      )
        break
      spans.push(slots)
    }
    if (spans.length !== children.length / size) continue
    for (const slots of spans) {
      removeOverlappingMergeProposals(proposals, slots)
      proposals.push({ slots, origin: 'ruled-header-span', joinedLabel: true })
    }
  }
  for (const group of ctx.mixedHeaderGroups) {
    const slots = baseCells.filter((c) => c.row === 0 && group.includes(c.column))
    removeOverlappingMergeProposals(proposals, slots)
    proposals.push({ slots, origin: 'ruled-header-span', joinedLabel: true })
  }
  // A recovered parent row can leave a centered stub stranded in the lower
  // header. Extend it only across consecutive header rows, with no dividing
  // rule or second label, and alongside a source-supported group heading.
  if (
    preceding === 0 &&
    headerRows.length >= 2 &&
    headerRows.length <= 3 &&
    headerRows.every((row, index) => row === index) &&
    proposals.some(
      (p) =>
        ['ruled-header-span', 'text-supported-header-span'].includes(p.origin) &&
        p.slots.length >= 2 &&
        p.slots.every((s) => s.row === 0 && s.column > 0)
    )
  ) {
    const slots = baseCells.filter((c) => c.column === 0 && headerRows.includes(c.row))
    const rect = union(slots)
    const label = items.filter((i) => i.horizontal && inside(rect, i))
    const height = Math.max(...label.map((i) => i.height))
    const textRect = label.length ? union(label) : undefined
    if (
      textRect &&
      label.some((i) => /\p{L}/u.test(i.text)) &&
      label.every((i) => Math.abs(i.baseline - label[0].baseline) <= height * 0.35) &&
      Math.abs(textRect[1] + textRect[3] - rect[1] - rect[3]) <= height &&
      !items.some((i) => i.horizontal && inside(slots[0].rect, i)) &&
      !ctx.rules.some(
        (r) =>
          Math.abs(r[3] - r[1]) < 1 &&
          r[1] > rect[1] &&
          r[1] < rect[3] &&
          r[0] < textRect[2] &&
          r[2] > textRect[0]
      ) &&
      !proposals.some(
        (p) => p.slots.some((s) => slots.includes(s)) && p.slots.some((s) => !slots.includes(s))
      )
    ) {
      for (let i = proposals.length - 1; i >= 0; i--)
        if (proposals[i].slots.every((s) => slots.includes(s))) proposals.splice(i, 1)
      proposals.push({ slots, origin: 'ruled-header-span' })
      repairs.push('centered-stub-header-recovered')
    }
  }
  // A sparse statistic can span a group's child rows, but never its following
  // section title. Trim an edge overlap with a proven stub-only section;
  // retain conflicts when there is source text on both sides of that boundary.
  for (const p of proposals) {
    if (
      new Set(p.slots.map((s) => s.column)).size !== 1 ||
      p.slots[0]?.column === 0 ||
      p.slots.length < 2
    )
      continue
    const section = proposals
      .filter(
        (q) =>
          q !== p &&
          (q.sectionHeader || q.origin === 'source-section') &&
          new Set(q.slots.map((s) => s.row)).size === 1 &&
          q.slots.length === columns.length &&
          q.slots[0].row >= p.slots[0].row &&
          q.slots.some((s) => p.slots.includes(s))
      )
      .sort((a, b) => a.slots[0].row - b.slots[0].row)[0]
    if (!section) continue
    const sectionItems = items.filter((i) => inside(union(section.slots), i))
    const spanItems = items.filter((i) => inside(union(p.slots), i))
    const end = section.slots[0].row
    const retained = p.slots.filter((s) => (end === p.slots[0].row ? s.row > end : s.row < end))
    if (
      !sectionItems.length ||
      !sectionItems.every((i) => columnOf(i) === 0 && /\p{L}/u.test(i.text)) ||
      !spanItems.length ||
      !spanItems.every(
        (i) =>
          /^(?:NS|[–—−-]|[<>≤≥]?\s*0?\.\d+)$/i.test(i.text.trim()) && inside(union(retained), i)
      )
    )
      continue
    p.slots = retained
    repairs.push('statistic-span-section-boundary-recovered')
  }
}

export function reconcileStatisticColumns(ctx) {
  const {
    columns,
    items,
    headerRows,
    rows,
    columnOf,
    proposals,
    baseCells,
    repairs,
    columnRects,
    groups,
    ruledStubGrid,
    independentArmGroups,
    recordGrid,
    externalCaptions,
    right,
    left,
    top
  } = ctx

  // Repeated grade distributions have one comparison P value for the entire
  // section. Extend an existing partial model span only when every source row
  // has a consecutive grade and complete values in the other data columns.
  const statisticColumn = columns.length - 1
  const gradeHeader = items.some(
    (i) => headerRows.some((r) => inside(rows[r].rect, i)) && /\bgrade\b/i.test(i.text)
  )
  const pHeader = items.some(
    (i) =>
      headerRows.some((r) => inside(rows[r].rect, i)) &&
      columnOf(i) === statisticColumn &&
      /^P(?:\s|$|\()/i.test(i.text.trim())
  )
  if (gradeHeader && pHeader) {
    const sections = [
      ...new Set(
        proposals
          .filter(
            (p) =>
              (p.sectionHeader || p.origin === 'source-section') &&
              p.slots.length === columns.length &&
              new Set(p.slots.map((s) => s.row)).size === 1
          )
          .map((p) => p.slots[0].row)
      )
    ].sort((a, b) => a - b)
    const distributions = sections.map((section, index) => {
      const end = sections[index + 1] ?? rows.length
      const body = baseCells.filter((c) => c.row > section && c.row < end)
      const values = body.map((cell) => ({
        cell,
        text: items
          .filter((i) => inside(cell.rect, i))
          .map((i) => i.text)
          .join(' ')
          .trim()
      }))
      const statistics = values.filter((v) => v.cell.column === statisticColumn && v.text)
      const valid =
        end - section >= 4 &&
        statistics.length === 1 &&
        /^[<>≤≥]?\s*0?\.\d+$/.test(statistics[0].text) &&
        values
          .filter((v) => v.cell.column < statisticColumn)
          .every((v) =>
            v.cell.column === 0
              ? v.text === String(v.cell.row - section - 1)
              : /^\(?\d+(?:\.\d+)?\)?$/.test(v.text)
          )
      return valid ? body.filter((c) => c.column === statisticColumn) : undefined
    })
    if (distributions.filter(Boolean).length >= 2)
      for (const slots of distributions) {
        if (!slots) continue
        const partial = proposals.find(
          (p) =>
            p.origin === 'model-span' &&
            p.slots.length > 1 &&
            p.slots.length < slots.length &&
            p.slots.every((s) => slots.includes(s))
        )
        if (!partial) continue
        if (
          ctx.rules.some(
            (r) =>
              r[1] === r[3] &&
              r[0] <= slots[0].rect[0] &&
              r[2] >= slots[0].rect[2] &&
              r[1] > slots[0].rect[1] + 1 &&
              r[1] < slots.at(-1).rect[3] - 1
          )
        )
          continue
        partial.slots = slots
        repairs.push('grade-statistic-span-recovered')
      }
  }
  // A shared comparison P value can establish the extent of a graded group.
  // Recover only a wrapped grade/time stub beside consecutive complete counts.
  for (const comparison of [...proposals]) {
    if (
      comparison.origin !== 'model-span' ||
      columns.length < 5 ||
      comparison.slots.length < 3 ||
      !comparison.slots.every((s) => s.column === columns.length - 1)
    )
      continue
    const groupRows = [...new Set(comparison.slots.map((s) => s.row))].sort((a, b) => a - b)
    if (groupRows[0] > 1) groupRows.unshift(groupRows[0] - 1)
    if (groupRows.some((r, i) => headerRows.includes(r) || (i && r !== groupRows[i - 1] + 1)))
      continue
    const textAt = (row, column) =>
      items
        .filter((i) => inside(baseCells.find((c) => c.row === row && c.column === column).rect, i))
        .map((i) => i.text)
        .join(' ')
        .trim()
    if (
      !groupRows.every(
        (r, i) =>
          (i ? textAt(r, 1) === String(i) : /^(?:None|0)$/i.test(textAt(r, 1))) &&
          columnRects.slice(2, -1).every((_, c) => /^\d+$/.test(textAt(r, c + 2)))
      )
    )
      continue
    const pValues = groupRows.map((r) => textAt(r, columns.length - 1)).filter(Boolean)
    if (pValues.length !== 1 || !/^0?\.\d+$/.test(pValues[0])) continue
    const slots = baseCells.filter((c) => c.column === 0 && groupRows.includes(c.row))
    const label = items
      .filter((i) => inside(union(slots), i))
      .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])
    if (!label.length) continue
    const height = label[0].height
    const lines = groups.map((g) => g.filter((i) => label.includes(i))).filter((g) => g.length)
    const text = lines.map((g) => g.map((i) => i.text).join(' '))
    if (
      lines.length < 2 ||
      lines.length > 3 ||
      !/\bgrade\s+at$/i.test(text[0]) ||
      !/^\d+\s+(?:days?|weeks?|months?)\b/i.test(text[1]) ||
      (text[2] && !/^[a-z]/.test(text[2])) ||
      lines.some(
        (g, i) =>
          Math.abs(g[0].rect[0] - lines[0][0].rect[0]) > height * 0.5 ||
          (i && g[0].baseline - lines[i - 1][0].baseline > height * 1.6)
      )
    )
      continue
    removeOverlappingMergeProposals(proposals, slots)
    comparison.slots = baseCells.filter(
      (c) => c.column === columns.length - 1 && groupRows.includes(c.row)
    )
    proposals.push({ slots, origin: 'source-graded-stub' })
    repairs.push('graded-stub-span-recovered')
  }
  if (ruledStubGrid) {
    proposals.splice(
      0,
      proposals.length,
      ...ruledStubGrid.cells
        .filter((c) => c.rowSpan > 1 || c.colSpan > 1)
        .map((c) => ({
          origin: 'source-ruled-stub',
          slots: baseCells.filter(
            (slot) =>
              slot.row >= c.row &&
              slot.row < c.row + c.rowSpan &&
              slot.column >= c.column &&
              slot.column < c.column + c.colSpan
          )
        }))
    )
  }
  for (const g of independentArmGroups) {
    for (let i = proposals.length - 1; i >= 0; i--) {
      const slots = proposals[i].slots
      if (
        new Set(slots.map((s) => s.column)).size > 1 &&
        slots.some((s) => s.column > 0 && intersect(s.rect, union(g)) > 0) &&
        g.filter((item) => columnOf(item) > 0 && slots.some((slot) => inside(slot.rect, item)))
          .length >= 2
      )
        proposals.splice(i, 1)
    }
  }
  // A boxed questionnaire prompt precedes its actual column headings. The
  // enclosing native rules establish one full-width cell across the first row.
  if (!recordGrid && columns.length >= 3 && rows.length >= 3 && externalCaptions.length) {
    const prompt = groups.find(
      (g) =>
        g.length === 1 &&
        /\?$/.test(g[0].text.trim()) &&
        g[0].rect[2] - g[0].rect[0] > (right - left) * 0.7 &&
        g[0].rect[1] >= top &&
        g[0].rect[3] < rows[1].rect[1]
    )
    if (prompt) {
      const rect = union(prompt)
      const borders = ctx.rules.filter(
        (r) => r[1] === r[3] && r[0] <= left + 8 && r[2] >= right - 8
      )
      if (
        borders.some((r) => r[1] <= rect[1] && rect[1] - r[1] < prompt[0].height) &&
        borders.some((r) => r[1] >= rect[3] && r[1] < rows[1].rect[1])
      ) {
        const slots = baseCells.filter((c) => c.row === 0)
        removeOverlappingMergeProposals(proposals, slots)
        proposals.push({ slots, origin: 'source-ruled-stub' })
      }
    }
  }
}

export function resolveSourceHeaderSpans(ctx) {
  const {
    recordGrid,
    externalCaptions,
    columns,
    baseCells,
    items,
    rows,
    columnRects,
    proposals,
    headerRows,
    repairs,
    parentRowSpans,
    clippedWrappedHeader
  } = ctx

  if (!recordGrid && externalCaptions.length) {
    // Native treatment underlines retain both halves of a frequency/% header,
    // even when a sample-size suffix lands in the second predicted column.
    if (
      columns.length === 6 &&
      baseCells.some(
        (c) =>
          c.row === 1 &&
          c.column === 1 &&
          items.some((i) => inside(c.rect, i) && i.text === 'frequency')
      )
    ) {
      const parents = ctx.rules.filter(
        (r) =>
          r[1] === r[3] &&
          r[1] > rows[0].rect[1] &&
          r[1] < rows[1].rect[1] &&
          r[0] > columnRects[0][2] - 16
      )
      for (const rule of parents) {
        const slots = baseCells.filter(
          (c) =>
            c.row === 0 &&
            (c.rect[0] + c.rect[2]) / 2 > rule[0] &&
            (c.rect[0] + c.rect[2]) / 2 < rule[2]
        )
        const tokens = items.filter(
          (i) =>
            i.rect[1] >= rows[0].rect[1] &&
            i.rect[3] < rule[1] &&
            i.rect[0] >= rule[0] - 1 &&
            i.rect[2] <= rule[2] + 1
        )
        if (
          slots.length === 2 &&
          /\(n=\d+\)/i.test(
            tokens
              .map((i) => i.text)
              .join('')
              .replace(/\s/g, '')
          )
        ) {
          removeOverlappingMergeProposals(proposals, slots)
          proposals.push({ slots, origin: 'source-ruled-stub' })
        }
      }
    }
    // Repeated change columns establish paired treatment parents above them.
    if (
      columns.length === 5 &&
      [2, 4].every((c) =>
        baseCells.some(
          (b) =>
            b.row === 1 &&
            b.column === c &&
            items
              .filter((i) => inside(b.rect, i))
              .map((i) => i.text)
              .join('')
              .replace(/\s/g, '') === 'ChangefromBaseline'
        )
      )
    ) {
      for (const c of [1, 3]) {
        const slots = baseCells.filter((b) => b.row === 0 && (b.column === c || b.column === c + 1))
        if (
          slots.length === 2 &&
          items.some((i) => inside(slots[0].rect, i) && /\p{L}/u.test(i.text)) &&
          !items.some((i) => inside(slots[1].rect, i))
        ) {
          removeOverlappingMergeProposals(proposals, slots)
          proposals.push({ slots, origin: 'source-ruled-stub' })
        }
      }
    }
    // An internal count/percentage heading starts a new section. An age label
    // above it must not span that later header's empty stub.
    if (columns.length === 3)
      for (let r = 1; r < rows.length; r++) {
        const heading = [1, 2].map((c) =>
          items
            .filter((i) => inside(baseCells.find((b) => b.row === r && b.column === c).rect, i))
            .map((i) => i.text)
            .join('')
            .trim()
        )
        if (heading.join('|') === 'n|%') {
          const slots = baseCells.filter((c) => c.column === 0 && (c.row === r - 1 || c.row === r))
          removeOverlappingMergeProposals(proposals, slots)
        }
      }
  }
  // Repeated N/value leaves establish a timepoint pair even when its title
  // is left-aligned over N instead of centered. Require consecutive numbered
  // timepoints, adjacent leaf columns, and no text in the second parent slot.
  if (rows.length >= 3 && headerRows.includes(0) && headerRows.includes(1)) {
    const textAt = (row, column) =>
      items
        .filter((i) => {
          const cell = baseCells.find((c) => c.row === row && c.column === column)
          return cell && inside(cell.rect, i)
        })
        .map((i) => i.text)
        .join(' ')
        .trim()
    const pairs = []
    for (let c = 1; c < columns.length - 1; c++) {
      const parent = /^T\s*(\d+)$/i.exec(textAt(0, c))
      if (
        parent &&
        /^n$/i.test(textAt(1, c)) &&
        /^(?:Value,?\s*)?mean\s*\(SD\)$/i.test(textAt(1, c + 1)) &&
        !textAt(0, c + 1)
      )
        pairs.push({ column: c, number: Number(parent[1]) })
    }
    if (
      pairs.length >= 3 &&
      pairs.every(
        (p, n) =>
          !n || (p.column === pairs[n - 1].column + 2 && p.number === pairs[n - 1].number + 1)
      )
    ) {
      for (const pair of pairs) {
        const slots = baseCells.filter(
          (c) => c.row === 0 && c.column >= pair.column && c.column <= pair.column + 1
        )
        removeOverlappingMergeProposals(proposals, slots)
        proposals.push({ slots, origin: 'source-ruled-stub' })
      }
      repairs.push('header-span-inferred')
    }
  }
  if (parentRowSpans) applySourceHeaderSpans(proposals, baseCells, parentRowSpans, 2)
  if (ctx.ruledTierSpans) applySourceHeaderSpans(proposals, baseCells, ctx.ruledTierSpans, 3)
  if (ctx.nativeParentSpans) applySourceHeaderSpans(proposals, baseCells, ctx.nativeParentSpans, 2)
  if (ctx.detachedParentSpan) {
    const slots = baseCells.filter(
      (cell) =>
        cell.row === ctx.detachedParentSpan.row &&
        cell.column >= ctx.detachedParentSpan.column &&
        cell.column < ctx.detachedParentSpan.column + ctx.detachedParentSpan.colSpan
    )
    if (slots.length === ctx.detachedParentSpan.colSpan)
      proposals.push({ slots, origin: 'source-detached-parent-header' })
  }
  if (ctx.recoveredGroupColumns) {
    const slots = baseCells.filter(
      (c) => c.row === 0 && ctx.recoveredGroupColumns.includes(c.column)
    )
    removeOverlappingMergeProposals(proposals, slots)
    proposals.push({ slots, origin: 'text-supported-header-span' })
  }
  if (clippedWrappedHeader) {
    const slots = baseCells.filter(
      (c) =>
        c.column === clippedWrappedHeader.column &&
        (c.rect[1] + c.rect[3]) / 2 >= clippedWrappedHeader.rect[1] &&
        (c.rect[1] + c.rect[3]) / 2 <= clippedWrappedHeader.rect[3]
    )
    if (slots.length === 2) {
      removeOverlappingMergeProposals(proposals, slots)
      proposals.push({ slots, origin: 'source-ruled-stub', joinedLabel: true })
    }
  }
  if (recordGrid?.completeSpans) {
    proposals.splice(
      0,
      proposals.length,
      ...recordGrid.spans.map((span) => ({
        origin: 'text-supported-study-span',
        slots: baseCells.filter(
          (cell) =>
            cell.row >= span.row &&
            cell.row < span.row + span.rowSpan &&
            cell.column >= span.column &&
            cell.column < span.column + (span.colSpan ?? 1)
        )
      }))
    )
  }
}

export function reconcileUnruledHeaderSlots(ctx) {
  const {
    headerRows,
    recordGrid,
    rows,
    items,
    objects,
    right,
    left,
    baseCells,
    proposals,
    bracketHeaders,
    columnOf,
    top,
    bottom,
    columns,
    repairs
  } = ctx

  // A multi-tier header may be represented by a source word, a native
  // underline, and a low-confidence model spanning-cell box. Require all
  // three pieces plus populated child headings before recovering the parent.
  // This keeps ordinary underlined labels and fixture grids untouched.
  for (const row of headerRows) {
    if (recordGrid) continue
    const childRow = rows[row + 1]
    if (!childRow) continue
    for (const item of items.filter(
      (candidate) =>
        candidate.horizontal &&
        (inside(rows[row].rect, candidate) ||
          (row === headerRows[0] &&
            candidate.rect[3] <= rows[row].rect[1] + candidate.height * 0.2 &&
            candidate.rect[3] >= rows[row].rect[1] - candidate.height * 4)) &&
        /\p{L}/u.test(candidate.text) &&
        objects.some(
          (object) =>
            object.label === 'table spanning cell' &&
            intersect(object.rect, candidate.rect) / area(candidate.rect) > 0.1
        )
    )) {
      const underline = ctx.rules
        .filter(
          (rule) =>
            rule[1] === rule[3] &&
            rule[1] >= item.rect[3] - 1 &&
            rule[1] <= rows[row].rect[3] + item.height &&
            rule[0] <= item.rect[0] + item.height &&
            rule[2] >= item.rect[2] - item.height &&
            rule[2] - rule[0] < (right - left) * 0.8
        )
        .sort((a, b) => Math.abs(a[1] - item.rect[3]) - Math.abs(b[1] - item.rect[3]))[0]
      if (!underline) continue
      const slots = baseCells.filter(
        (cell) => cell.row === row && cell.rect[2] > underline[0] && cell.rect[0] < underline[2]
      )
      const childSlots = baseCells.filter(
        (cell) => cell.row === row + 1 && cell.rect[2] > underline[0] && cell.rect[0] < underline[2]
      )
      const childItems = items.filter(
        (candidate) =>
          inside(childRow.rect, candidate) &&
          candidate.rect[2] > underline[0] &&
          candidate.rect[0] < underline[2] &&
          /\p{L}/u.test(candidate.text)
      )
      if (slots.length < 2 || childSlots.length < 2 || childItems.length < 2) continue
      const spanWidth = underline[2] - underline[0]
      const modelSpan = objects.find(
        (object) =>
          object.label === 'table spanning cell' &&
          intersect(object.rect, item.rect) / area(item.rect) > 0.1 &&
          object.rect[2] - object.rect[0] >= spanWidth * 0.55
      )
      if (!modelSpan) continue
      const span = union(slots)
      if (
        Math.abs((item.rect[0] + item.rect[2]) / 2 - (span[0] + span[2]) / 2) >
        (span[2] - span[0]) * 0.35
      )
        continue
      removeOverlappingMergeProposals(proposals, slots, headerRows)
      proposals.push({ slots, origin: 'text-supported-header-span' })
    }
  }
  // Underlined parents can leave a two-line stub in the gap between header
  // bands. Its source text and the empty parent stub establish one vertical
  // header cell; keep the treatment underlines and child columns unchanged.
  if (rows[0]?.origin === 'source-native-header' && bracketHeaders.length >= 2 && rows[1]) {
    const stubSlots = baseCells.filter((cell) => cell.column === 0 && cell.row <= 1)
    const gap = items.filter((item) => {
      const center = (item.rect[1] + item.rect[3]) / 2
      return center > rows[0].rect[3] && center < rows[1].rect[1]
    })
    if (
      stubSlots.length === 2 &&
      gap.length &&
      gap.every((item) => columnOf(item) === 0 && /\p{L}/u.test(item.text)) &&
      !items.some((item) => inside(stubSlots[0].rect, item)) &&
      items.some((item) => inside(stubSlots[1].rect, item) && /\p{L}/u.test(item.text)) &&
      bracketHeaders.every((frame) => frame[0] > stubSlots[0].rect[2] - 2)
    ) {
      removeOverlappingMergeProposals(proposals, stubSlots)
      proposals.push({ slots: stubSlots, origin: 'source-wrapped-header-stub' })
    }
  }
  // A wide schedule can place a prose note across several empty model columns.
  // Treat it as a source-backed spanning cell only when the text is wholly
  // inside one source row, the covered slots contain no other source text, and
  // the row has an adjacent stub/header anchor. This avoids pulling crop-edge
  // prose or footnotes into the table merely because they cross column bounds.
  for (const item of items.filter(
    (i) =>
      i.horizontal &&
      i.text.trim().length >= 45 &&
      i.rect[0] >= left &&
      i.rect[2] <= right &&
      i.rect[1] >= top &&
      i.rect[3] <= bottom
  )) {
    const wideTokens = item.text.trim().split(/\s+/u)
    const numericWideRun =
      wideTokens.length >= 8 &&
      wideTokens.filter((token) => /^[<>≤≥−+-]?\d+(?:[.,]\d+)?%?$/.test(token)).length >= 8 &&
      wideTokens.slice(1).every((token) => /^[<>≤≥−+-]?\d+(?:[.,]\d+)?%?$/.test(token))
    if (numericWideRun && columns.length >= 8) continue
    const row = rows.findIndex(
      (candidate) =>
        item.rect[1] >= candidate.rect[1] - item.height * 0.25 &&
        item.rect[3] <= candidate.rect[3] + item.height * 0.25
    )
    if (row < 0) continue
    const slots = baseCells.filter(
      (cell) => cell.row === row && intersect(cell.rect, item.rect) / area(item.rect) > 0.01
    )
    if (slots.length < 2) continue
    const unionRect = union(slots)
    const rowItems = items.filter(
      (candidate) =>
        candidate !== item &&
        candidate.horizontal &&
        intersect(unionRect, candidate.rect) / area(candidate.rect) > 0.5
    )
    if (rowItems.length) continue
    const hasAnchor =
      row === 0 ||
      items.some(
        (candidate) =>
          candidate !== item &&
          candidate.horizontal &&
          candidate.rect[2] <= slots[0].rect[0] + 1 &&
          candidate.baseline >= rows[row].rect[1] - candidate.height * 0.25 &&
          candidate.rect[3] <= rows[row].rect[3] + candidate.height * 0.25 &&
          columnOf(candidate) === 0 &&
          /\p{L}/u.test(candidate.text)
      )
    if (!hasAnchor) continue
    if (proposals.some((proposal) => proposal.slots.some((slot) => slots.includes(slot)))) continue
    proposals.push({ slots, origin: 'source-wide-text-span' })
    repairs.push('source-wide-text-span-recovered')
  }
}
