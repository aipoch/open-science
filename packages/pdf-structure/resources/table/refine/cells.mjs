// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { intersectionArea as intersect, rectArea as area } from '../../shared/geometry.mjs'
import { removeOverlappingMergeProposals, resolveTableCellMerges } from '../cell-merges.mjs'
import { inside, union } from '../geometry.mjs'
import { proveNativeFencedSectionRows } from '../native-fenced-section.mjs'

export function proposeSourceHeaderCells(ctx) {
  const {
    rows,
    columnRects,
    columnOf,
    groups,
    cuts,
    clippedHeader,
    columns,
    items,
    objects,
    repairs,
    recordGrid,
    bracketHeaders
  } = ctx

  const baseCells = rows.flatMap((r, row) =>
    columnRects.map((c, column) => ({
      row,
      column,
      rowSpan: 1,
      colSpan: 1,
      rect: [
        row === 0 && ctx.recoveredHeaderCuts && column ? ctx.recoveredHeaderCuts[column - 1] : c[0],
        row === 0 && ctx.stackedHeaderCellRect && column === columnOf(groups[0][0])
          ? ctx.stackedHeaderCellRect[1]
          : r.rect[1],
        row === 0 && ctx.recoveredHeaderCuts && column < cuts.length
          ? ctx.recoveredHeaderCuts[column]
          : c[2],
        r.rect[3]
      ],
      origin: 'model-grid'
    }))
  )
  ctx.baseCells = baseCells
  if (
    clippedHeader?.dividedHeaderCut !== undefined &&
    !ctx.sourceHeaderBands &&
    columns.length === 2
  ) {
    baseCells[0].rect[2] = baseCells[1].rect[0] = clippedHeader.dividedHeaderCut
  }
  ctx.unresolvedSpans = []
  const proposals = []
  ctx.proposals = proposals
  // Statistical parent headers are sometimes emitted as one source token
  // while the model leaves the child columns as separate empty cells. Require
  // a first-row table header, explicit mixed-model wording, and a matching
  // detector spanning cell before restoring the parent span.
  const statisticalParent = items.find(
    (item) =>
      item.horizontal && /^linear\s+mixed\s+model\s+statistical\s+tests$/iu.test(item.text.trim())
  )
  if (statisticalParent && rows[0]) {
    const row = rows.findIndex(
      (candidate) =>
        intersect(candidate.rect, statisticalParent.rect) / area(statisticalParent.rect) > 0.5
    )
    const start =
      row >= 0
        ? columnRects.findIndex(
            (column) =>
              statisticalParent.rect[0] >= column[0] && statisticalParent.rect[0] < column[2]
          )
        : -1
    const detectorSpan =
      row === 0 &&
      start >= 0 &&
      objects
        .filter((object) => object.label === 'table spanning cell')
        .map((object) => ({
          object,
          slots: baseCells.filter(
            (cell) => cell.row === row && intersect(cell.rect, object.rect) / area(cell.rect) > 0.2
          )
        }))
        .filter(
          ({ object, slots }) =>
            slots.length >= 4 &&
            object.rect[0] <= statisticalParent.rect[0] + statisticalParent.height &&
            object.rect[2] >= statisticalParent.rect[2] - statisticalParent.height
        )
        .sort((a, b) => b.slots.length - a.slots.length)[0]
    if (detectorSpan && detectorSpan.slots.every((cell) => cell.column >= start)) {
      removeOverlappingMergeProposals(proposals, detectorSpan.slots)
      proposals.push({
        slots: detectorSpan.slots,
        origin: 'source-ruled-stub',
        joinedLabel: true
      })
      repairs.push('statistical-parent-header-recovered')
    }
  }
  // A statistical section title can cross the stub and comparison columns
  // while the same row already owns numeric model statistics on the right.
  // Recover only long, descriptive section labels with several populated
  // numeric columns, leaving ordinary wrapped records untouched.
  for (const item of items.filter(
    (candidate) =>
      candidate.horizontal &&
      candidate.text.trim().length >= 18 &&
      /(?:well-being|subscale|score)/iu.test(candidate.text)
  )) {
    let row = rows.findIndex(
      (candidate) => intersect(candidate.rect, item.rect) / area(item.rect) > 0.5
    )
    if (row <= 0) continue
    const currentStubCell = baseCells.find((cell) => cell.row === row && cell.column === 0)
    const currentStub =
      currentStubCell &&
      items.some(
        (source) =>
          inside(currentStubCell.rect, source) &&
          source.baseline < item.baseline - item.height * 1.5 &&
          /\p{L}/u.test(source.text)
      )
    const nextRow = rows[row + 1]
    const nextContinuationCount = nextRow
      ? baseCells
          .filter((cell) => cell.row === row + 1 && cell.column > 0)
          .filter((cell) =>
            items.some(
              (source) =>
                inside(cell.rect, source) &&
                Math.abs(source.baseline - item.baseline) <= item.height * 1.6 &&
                /^\([^)]*\)$/.test(source.text.trim())
            )
          ).length
      : 0
    if (currentStub && nextContinuationCount >= 2) row += 1
    const valueStart = baseCells
      .filter((cell) => cell.row === row && cell.column > 0)
      .find((cell) =>
        items
          .filter(
            (source) =>
              inside(cell.rect, source) &&
              Math.abs(source.baseline - item.baseline) <= item.height * 1.6
          )
          .some((source) =>
            /^(?:[<>≤≥−+-]?\d[\d.,]*(?:\s*\([^)]*\))?|\(\d[^)]*\))$/.test(source.text.trim())
          )
      )?.column
    if (valueStart === undefined || valueStart < 3) continue
    const slots = baseCells.filter((cell) => cell.row === row && cell.column < valueStart)
    if (slots.length < 3 || !slots.some((slot) => intersect(slot.rect, item.rect) > 0)) continue
    const numericCount = baseCells
      .filter((cell) => cell.row === row && cell.column >= valueStart)
      .filter((cell) =>
        items
          .filter(
            (source) =>
              inside(cell.rect, source) &&
              Math.abs(source.baseline - item.baseline) <= item.height * 1.6
          )
          .some((source) => /\d/.test(source.text))
      ).length
    if (numericCount < 3) continue
    removeOverlappingMergeProposals(proposals, slots)
    proposals.push({ slots, origin: 'source-section', sectionHeader: true })
    repairs.push('statistical-section-span-recovered')
  }
  for (const group of ctx.sourceGroupedHeaderSpans ?? []) {
    const slots = baseCells.filter((cell) => cell.row === 0 && group.columns.includes(cell.column))
    if (slots.length === 3)
      proposals.push({ slots, origin: 'text-supported-header-span', joinedLabel: true })
  }
  if (ctx.compactCountHeaderStarts) {
    for (const start of ctx.compactCountHeaderStarts) {
      const slots = baseCells.filter(
        (cell) => cell.row === 0 && cell.column >= start && cell.column < start + 2
      )
      if (slots.length === 2) {
        removeOverlappingMergeProposals(proposals, slots)
        proposals.push({ slots, origin: 'source-ruled-stub' })
      }
    }
  }
  // A count-section label can extend into empty data columns while its
  // P value remains in the final column. Repeated same-table count headings
  // establish that the trailing N (%) belongs to the label, not a value.
  if (
    !recordGrid &&
    columns.length >= 4 &&
    groups.filter((g) =>
      /^[\p{L} ,‐-]+, N \(%\)$/u.test(
        g
          .filter((i) => columnOf(i) < columns.length - 1)
          .map((i) => i.text)
          .join(' ')
      )
    ).length >= 3
  ) {
    for (let row = 1; row < rows.length - 1; row++) {
      const slots = baseCells.filter((c) => c.row === row && c.column < columns.length - 1)
      const source = items
        .filter((i) => inside(union(slots), i))
        .sort((a, b) => a.rect[0] - b.rect[0])
      const value = items.filter((i) =>
        inside(baseCells.find((c) => c.row === row && c.column === columns.length - 1).rect, i)
      )
      if (
        source.length >= 2 &&
        /^[\p{L} ,‐-]+, N \(%\)$/u.test(source.map((i) => i.text).join(' ')) &&
        source.every(
          (i, n) =>
            !n ||
            (Math.abs(i.baseline - source[0].baseline) < i.height * 0.2 &&
              i.rect[0] - source[n - 1].rect[2] < i.height)
        ) &&
        value.length === 1 &&
        /^0?\.\d+$/.test(value[0].text) &&
        source.some((i) => columnOf(i) > 0)
      )
        proposals.push({ slots, origin: 'source-section' })
    }
  }
  for (const frame of bracketHeaders) {
    const slots = baseCells.filter(
      (cell) =>
        cell.row === 0 &&
        (cell.rect[0] + cell.rect[2]) / 2 >= frame[0] &&
        (cell.rect[0] + cell.rect[2]) / 2 <= frame[2]
    )
    if (slots.length >= 2) proposals.push({ slots, origin: 'source-bracket-header' })
  }
  rows.forEach((row, index) => {
    if (row.sectionSuffix)
      proposals.push({
        slots: baseCells.filter((cell) => cell.row === index),
        origin: 'source-section'
      })
  })
}

export function proposeDetectorSpans(ctx) {
  const {
    centeredGrid,
    proposals,
    baseCells,
    rows,
    columns,
    externalCaptions,
    items,
    left,
    right,
    columnRects,
    columnOf,
    objects,
    repairs,
    recordGrid,
    scheduleGrid,
    unresolvedSpans
  } = ctx

  for (const span of centeredGrid?.spans ?? []) {
    proposals.push({
      slots: baseCells.filter(
        (cell) =>
          cell.row === span.row &&
          cell.column >= span.column &&
          cell.column < span.column + span.colSpan
      ),
      origin: 'source-centered-values'
    })
  }
  // A ruled header may contain a group name, sample size and n (%) on three
  // baselines. These are one leaf label per column, not parent/child columns.
  let unitHeaderRect
  if (rows.length >= 3 && columns.length >= 3 && externalCaptions.length) {
    const head = items.filter((i) => inside([left, rows[0].rect[1], right, rows[1].rect[3]], i))
    const tails = columnRects.map((_, c) =>
      head
        .filter((i) => columnOf(i) === c && inside(rows[1].rect, i))
        .map((i) => i.text)
        .join(' ')
        .trim()
    )
    if (
      head.length &&
      tails.filter(Boolean).length >= 2 &&
      tails.every((t) => !t || /^n\s*\(\s*%\s*\)$/i.test(t)) &&
      columnRects.every((_, c) =>
        head.some((i) => columnOf(i) === c && inside(rows[0].rect, i) && /\p{L}/u.test(i.text))
      ) &&
      objects.filter(
        (o) =>
          o.label === 'table spanning cell' &&
          intersect(o.rect, rows[0].rect) > 0 &&
          intersect(o.rect, rows[1].rect) > 0
      ).length >= 2
    ) {
      const ink = union(head),
        height = Math.max(...head.map((i) => i.height))
      const borders = ctx.rules.filter(
        (r) => r[1] === r[3] && Math.min(right, r[2]) - Math.max(left, r[0]) >= (right - left) * 0.9
      )
      if (
        borders.some((r) => r[1] <= ink[1] && ink[1] - r[1] <= height) &&
        borders.some((r) => r[1] >= ink[3] && r[1] - ink[3] <= height) &&
        !borders.some((r) => r[1] > ink[1] && r[1] < ink[3])
      ) {
        unitHeaderRect = [left, rows[0].rect[1], right, rows[1].rect[3]]
        for (let column = 0; column < columns.length; column++)
          proposals.push({
            slots: baseCells.filter((c) => c.column === column && c.row <= 1),
            origin: 'source-unit-header'
          })
        repairs.push('ruled-unit-header-recovered')
      }
    }
  }
  for (const [row, band] of rows.entries())
    if (band.origin === 'ruled-table-title')
      proposals.push({ slots: baseCells.filter((c) => c.row === row), origin: 'ruled-table-title' })
  for (const span of objects.filter(
    (o) => !recordGrid && /spanning cell|projected row header/.test(o.label)
  )) {
    if (
      unitHeaderRect &&
      span.label === 'table spanning cell' &&
      span.rect[1] >= unitHeaderRect[1] - 2 &&
      span.rect[3] <= unitHeaderRect[3] + 2
    )
      continue
    const slots = baseCells.filter((c) => intersect(c.rect, span.rect) / area(c.rect) > 0.5)
    if (span.origin === 'source-ruled-stub') {
      removeOverlappingMergeProposals(proposals, slots)
      proposals.push({ slots, origin: 'source-ruled-stub' })
      continue
    }
    if (
      ctx.compactCountHeaderStarts?.some((start) =>
        slots.some((cell) => cell.row === 0 && cell.column >= start && cell.column < start + 2)
      )
    )
      continue
    const spanSource = items.filter(
      (item) => intersect(item.rect, span.rect) / area(item.rect) > 0.5
    )
    // A numeric category followed by a value in every data column is a
    // complete record, even if the detector labels its row as a section.
    if (
      span.label === 'table projected row header' &&
      slots.length === columns.length &&
      new Set(slots.map((cell) => cell.row)).size === 1
    ) {
      const values = slots.map((cell) =>
        items
          .filter((i) => inside(cell.rect, i))
          .map((i) => i.text)
          .join(' ')
      )
      if (values.every((value) => /^[<>≤≥−+-]?\d[\d\s.,()%–−±/+-]*$/.test(value))) continue
    }
    // A source-recovered section already owns this projected header's text.
    // Keep predictions crossing another source row subject to normal validation.
    if (
      span.label === 'table projected row header' &&
      spanSource.length &&
      rows.some((row) => row.section && spanSource.every((item) => inside(row.rect, item)))
    )
      continue
    if (
      spanSource.length &&
      baseCells.some(
        (cell) =>
          cell.column === 0 &&
          rows[cell.row].recoveredWrappedStub &&
          spanSource.every((item) => intersect(cell.rect, item.rect) / area(item.rect) > 0.8)
      )
    )
      continue
    if (
      (scheduleGrid || centeredGrid) &&
      spanSource.length &&
      spanSource.every((item) =>
        rows.some((row) => (row.numericRecord || row.section) && inside(row.rect, item))
      )
    )
      continue
    if (
      ctx.recoveredComparisonStatistics &&
      spanSource.length &&
      spanSource.every((item) =>
        rows.some((row) => row.origin === 'source-comparison' && inside(row.rect, item))
      )
    )
      continue
    // Recovered source records/header bands supersede fragments of a model span.
    // Only ignore it when all of its text is now accounted for in the recovered area.
    if (
      spanSource.length &&
      ((repairs.includes('sample-interval-records-recovered') &&
        spanSource.every((item) =>
          baseCells.some(
            (cell) => rows[cell.row].origin === 'source-text' && inside(cell.rect, item)
          )
        )) ||
        (slots.some((cell) => rows[cell.row].numericRecord) &&
          spanSource.every((item) =>
            baseCells.some(
              (cell) =>
                (rows[cell.row].numericRecord || rows[cell.row].section) && inside(cell.rect, item)
            )
          )) ||
        spanSource.every((item) =>
          rows.some((row) => row.origin === 'small-caps-header' && inside(row.rect, item))
        ))
    )
      continue
    if (
      slots.length > 1 &&
      new Set(slots.map((s) => s.row)).size === 1 &&
      spanSource.length &&
      objects.some((o) => o.label === 'table column header' && intersect(o.rect, span.rect) > 0) &&
      slots.some(
        (cell) =>
          spanSource.every((item) => inside(cell.rect, item)) &&
          ctx.rules.some(
            (r) =>
              r[1] === r[3] &&
              r[1] >= Math.max(...spanSource.map((i) => i.rect[3])) &&
              r[1] <= cell.rect[3] + 3 &&
              r[0] >= cell.rect[0] &&
              r[2] <= cell.rect[2] &&
              r[0] <= Math.min(...spanSource.map((i) => i.rect[0])) + 1 &&
              r[2] >= Math.max(...spanSource.map((i) => i.rect[2])) - 1
          )
      )
    )
      continue
    if (ctx.pairedRows && slots.some((s) => s.row >= ctx.pairedRows.first)) continue
    if (slots.length < 2) {
      // A model span over an already reconstructed single cell needs no merge.
      // Empty or genuinely cross-cell predictions remain unresolved.
      const spanItems = items.filter(
        (item) => intersect(item.rect, span.rect) / area(item.rect) > 0.5
      )
      if (
        !slots.length ||
        !spanItems.length ||
        spanItems.some((item) => intersect(item.rect, slots[0].rect) / area(item.rect) <= 0.8)
      )
        unresolvedSpans.push(span)
      continue
    }
    // A low-confidence model span can absorb one source value together with
    // empty neighboring slots in a sparse record. Keep true section headings,
    // but let source ownership restore the value to its single column when the
    // same row has another populated cell.
    const spanRows = new Set(slots.map((slot) => slot.row))
    if (spanRows.size === 1 && spanSource.length) {
      const row = [...spanRows][0]
      const sourceCell = baseCells.filter(
        (cell) => cell.row === row && spanSource.every((item) => columnOf(item) === cell.column)
      )
      const otherSource = items.some(
        (item) =>
          item.horizontal &&
          inside(rows[row].rect, item) &&
          !spanSource.includes(item) &&
          !sourceCell.some((cell) => inside(cell.rect, item))
      )
      if (
        row > 1 &&
        sourceCell.length === 1 &&
        otherSource &&
        spanSource.every((item) => columnOf(item) === sourceCell[0].column)
      ) {
        repairs.push('source-cell-span-discarded')
        continue
      }
    }
    proposals.push({
      slots,
      origin: 'model-span',
      sectionHeader: span.label === 'table projected row header'
    })
  }
}

export function proposeRecordSpans(ctx) {
  const {
    recordGrid,
    proposals,
    baseCells,
    rows,
    ruledComparisonRows,
    columns,
    columnRects,
    items,
    columnOf
  } = ctx

  for (const span of recordGrid?.spans ?? []) {
    proposals.push({
      slots: baseCells.filter(
        (cell) =>
          cell.column >= span.column &&
          cell.column < span.column + (span.colSpan ?? 1) &&
          cell.row >= span.row &&
          cell.row < span.row + span.rowSpan
      ),
      origin: 'text-supported-study-span'
    })
  }
  // An outdented standalone label followed by a complete numeric record is a
  // section heading. Replace partial model merges confined to that same row.
  for (const [row, band] of rows.entries()) {
    if (band.comparisonPairs) {
      if (ruledComparisonRows.includes(band)) {
        for (let i = proposals.length - 1; i >= 0; i--)
          if (proposals[i].slots.some((s) => s.row === row)) proposals.splice(i, 1)
      }
      for (let column = 1; column < columns.length; column += 2)
        proposals.push({
          slots: baseCells.filter(
            (cell) => cell.row === row && cell.column >= column && cell.column < column + 2
          ),
          origin: 'source-comparison-pair'
        })
    }
    if (!band.section) continue
    for (let index = proposals.length - 1; index >= 0; index--) {
      if (
        proposals[index].slots.every((slot) => slot.row === row) ||
        (band.centeredSection && proposals[index].slots.some((slot) => slot.row === row))
      )
        proposals.splice(index, 1)
    }
    proposals.push({
      slots: baseCells.filter((cell) => cell.row === row),
      origin: band.scheduleNote ? 'source-schedule-note' : 'source-section'
    })
  }
  // A ruled category block with one P value shares it across its category
  // records. Stop at the source border, never carry it into another variable.
  const categoryStatisticColumn = columns.length - 1
  for (let row = 1; row < rows.length; row++) {
    if (!rows[row - 1].section || !rows[row].statisticRecord) continue
    const border = ctx.rules
      .filter(
        (rule) =>
          rule[1] === rule[3] &&
          rule[1] >= rows[row].rect[3] &&
          rule[0] <= columnRects[categoryStatisticColumn][0] + 4 &&
          rule[2] >= columnRects[categoryStatisticColumn][2] - 4
      )
      .sort((a, b) => a[1] - b[1])[0]
    if (!border) continue
    let end = row
    while (end < rows.length && rows[end].statisticRecord && rows[end].rect[3] <= border[1]) end++
    if (
      end - row < 2 ||
      border[1] - rows[end - 1].rect[3] > rows[end - 1].rect[3] - rows[end - 1].rect[1]
    )
      continue
    const slots = baseCells.filter(
      (cell) => cell.column === categoryStatisticColumn && cell.row >= row && cell.row < end
    )
    const values = items.filter((item) => slots.some((slot) => inside(slot.rect, item)))
    if (values.length !== 1 || !/^[<>≤≥]?\s*(?:\d+(?:\.\d+)?|\.\d+)$/.test(values[0].text.trim()))
      continue
    if (proposals.some((p) => p.slots.some((slot) => slots.includes(slot)))) continue
    proposals.push({ slots, origin: 'source-category-statistic' })
  }
  if (ctx.pairedRows) {
    for (let column = 0; column < columns.length; column++) {
      if (ctx.pairedRows.valueColumns.includes(column)) continue
      const starts = rows.flatMap((row, index) =>
        index >= ctx.pairedRows.first &&
        items.some((item) => columnOf(item) === column && inside(row.rect, item))
          ? [index]
          : []
      )
      for (const [i, row] of starts.entries()) {
        const nextGroup =
          column > 0
            ? rows.findIndex(
                (candidate, index) =>
                  index > row &&
                  items.some((item) => columnOf(item) === 0 && inside(candidate.rect, item))
              )
            : -1
        const end = Math.min(starts[i + 1] ?? rows.length, nextGroup < 0 ? rows.length : nextGroup)
        if (end - row < 2) continue
        proposals.push({
          slots: baseCells.filter(
            (cell) => cell.column === column && cell.row >= row && cell.row < end
          ),
          origin: 'text-supported-paired-span'
        })
      }
    }
  }
}

export function resolveNativeCellMerges(ctx) {
  const {
    items,
    columnRects,
    rows,
    headerRows,
    baseCells,
    columns,
    proposals,
    repairs,
    right,
    left,
    clippedHeader,
    unresolvedSpans,
    tableCrop,
    nativeRecordContext,
    headerRuns,
    recordGrid,
    populatedColumns,
    issues
  } = ctx

  // Section headings in long native tables are often emitted as one wide text
  // run. The run starts inside the stub, crosses several model columns, and
  // shares its baseline with P-value/footnote fragments. Those fragments can
  // leave every individual overlap below the normal ownership threshold. A
  // full-row source span is safe when the stub margin, heading punctuation,
  // same-baseline fragments, and a following numeric record agree.
  for (const item of items.filter(
    (candidate) =>
      candidate.horizontal &&
      candidate.text.trim().length >= 20 &&
      columnRects.length > 0 &&
      candidate.rect[0] <= columnRects[0][0] + (columnRects[0][2] - columnRects[0][0]) * 0.15 &&
      candidate.rect[2] > columnRects[0][2] + candidate.height &&
      /^\p{Lu}[\p{L}\s,'’–—-]+\(/u.test(candidate.text.trim()) &&
      !/[.!?]$/u.test(candidate.text.trim())
  )) {
    const row = rows
      .map((candidate, index) => ({
        candidate,
        index,
        overlap: intersect(candidate.rect, item.rect)
      }))
      .filter(({ overlap }) => overlap > 0)
      .sort((a, b) => b.overlap - a.overlap)[0]
    if (!row || headerRows.includes(row.index)) {
      continue
    }
    const height = item.height
    const sameBaseline = items.filter(
      (candidate) =>
        candidate !== item &&
        Math.abs(candidate.baseline - item.baseline) <= height * 0.35 &&
        intersect(rows[row.index].rect, candidate.rect) > 0
    )
    const statFragment = (text) => /^(?:P|=\s*[.]?\d+(?:[a-z]\)?)?|[();,a-z])$/iu.test(text.trim())
    // An inline footnote can split the qualifier from its parenthesized
    // heading. Its semicolon and the explicit following P expression keep
    // it distinct from a populated value in a neighboring column.
    const qualifiedStatistic =
      sameBaseline.some((candidate) => candidate.text.trim() === 'P') &&
      sameBaseline.some((candidate) => /^=\s*[.]?\d/.test(candidate.text.trim()))
    const summaryQualifier = /^,?(?:Mean±SD|Median\(IQR\))$/i.test(
      sameBaseline
        .slice()
        .sort((a, b) => a.rect[0] - b.rect[0])
        .map((i) => i.text)
        .join('')
        .replace(/\s/g, '')
    )
    if (
      sameBaseline.some(
        (candidate) =>
          !statFragment(candidate.text) &&
          !summaryQualifier &&
          !(qualifiedStatistic && /^[\p{L} -]+;$/u.test(candidate.text.trim()))
      )
    ) {
      continue
    }
    const next = rows
      .slice(row.index + 1)
      .find(
        (candidate) =>
          items.filter((source) => inside(candidate.rect, source) && /\d/.test(source.text))
            .length >= 2
      )
    if (!next) {
      continue
    }
    const slots = baseCells.filter((cell) => cell.row === row.index)
    if (slots.length !== columns.length) continue
    removeOverlappingMergeProposals(proposals, slots)
    if (proposals.some((proposal) => proposal.slots.some((slot) => slots.includes(slot)))) continue
    proposals.unshift({ slots, origin: 'source-section', sectionHeader: true })
    repairs.push('source-wide-section-span-recovered')
  }
  // Section labels in long ruled tables can cross the stub boundary while a
  // model row contains only a footnote marker. A closing rule and populated
  // numeric rows below establish a full-width section row without treating
  // ordinary row labels as merged cells.
  for (const item of items.filter(
    (candidate) =>
      candidate.horizontal &&
      candidate.text.trim().length >= 12 &&
      columnRects.length > 0 &&
      candidate.rect[0] <= columnRects[0][2] + candidate.height &&
      candidate.rect[2] > columnRects[0][2] + candidate.height
  )) {
    const row = rows.findIndex((candidate) => inside(candidate.rect, item))
    if (row < 0 || headerRows.includes(row)) continue
    const rowItems = items.filter((candidate) => inside(rows[row].rect, candidate))
    if (rowItems.some((candidate) => candidate !== item && /\d/.test(candidate.text))) continue
    // A ruled section title can be followed by an empty interstitial model row
    // before the next numeric record. Skip only rows with no source text; any
    // populated row still terminates the section candidate.
    const nextIndex = rows
      .slice(row + 1)
      .findIndex((candidate) => items.some((source) => inside(candidate.rect, source)))
    if (nextIndex < 0) continue
    const nextRow = row + 1 + nextIndex
    const next = rows[nextRow]
    const nextItems = items.filter((candidate) => inside(next.rect, candidate))
    if (nextItems.filter((candidate) => /\d/.test(candidate.text)).length < 2) continue
    if (
      !ctx.rules.some(
        (rule) =>
          rule[1] === rule[3] &&
          rule[1] >= item.rect[3] &&
          rule[1] <= next.rect[1] + item.height &&
          ctx.rules
            .filter(
              (candidate) => candidate[1] === candidate[3] && Math.abs(candidate[1] - rule[1]) < 1
            )
            .reduce(
              (width, candidate) =>
                width + Math.max(0, Math.min(right, candidate[2]) - Math.max(left, candidate[0])),
              0
            ) >=
            (right - left) * 0.9
      )
    )
      continue
    const slots = baseCells.filter((cell) => cell.row === row)
    if (slots.length !== columns.length) continue
    // The projected-row model span often covers both the title and the empty
    // spacer row. Once source evidence proves a ruled section title, discard
    // that broader prediction so the title owns exactly one row.
    removeOverlappingMergeProposals(proposals, slots)
    if (proposals.some((proposal) => proposal.slots.some((slot) => slots.includes(slot)))) continue
    proposals.push({ slots, origin: 'source-section' })
    repairs.push('source-section-span-recovered')
  }
  if (
    clippedHeader?.dividedHeaderCut !== undefined &&
    !ctx.sourceHeaderBands &&
    columns.length === 2
  )
    removeOverlappingMergeProposals(proposals, baseCells.slice(0, 2), [0])
  if (clippedHeader?.spans?.length && !ctx.sourceHeaderBands) {
    for (const span of clippedHeader.spans) {
      const slots = baseCells.filter((c) => intersect(c.rect, span) / area(c.rect) > 0.5)
      if (slots.length < 2 || !slots.every((c) => headerRows.includes(c.row))) continue
      for (let n = proposals.length - 1; n >= 0; n--)
        if (proposals[n].slots.some((c) => slots.includes(c))) proposals.splice(n, 1)
      proposals.push({ slots, origin: 'source-ruled-stub' })
    }
  }
  if (ctx.sourceHeaderBands) {
    for (let n = proposals.length - 1; n >= 0; n--)
      if (proposals[n].slots.some((c) => headerRows.includes(c.row))) proposals.splice(n, 1)
    for (const span of ctx.sourceHeaderBands.spans)
      proposals.push({
        slots: baseCells.filter(
          (c) =>
            c.row >= span.row &&
            c.row < span.row + span.rowSpan &&
            c.column >= span.column &&
            c.column < span.column + span.colSpan
        ),
        origin: 'source-ruled-stub'
      })
    for (let n = unresolvedSpans.length - 1; n >= 0; n--)
      if (unresolvedSpans[n].rect[3] <= ctx.sourceHeaderBands.bottom) unresolvedSpans.splice(n, 1)
    repairs.push('header-span-inferred')
  }
  const fencedSectionRows = proveNativeFencedSectionRows({
    table: tableCrop.table,
    items,
    rows,
    columnRects,
    spans: proposals.map((proposal) => proposal.slots),
    rules: ctx.rules,
    context: nativeRecordContext
  })
  for (const row of fencedSectionRows ?? []) {
    proposals.push({
      slots: baseCells.filter((cell) => cell.row === row),
      origin: 'source-section'
    })
    repairs.push('native-fenced-section-ownership-recovered')
  }
  ctx.cells = resolveTableCellMerges({
    proposals,
    baseCells,
    items,
    rows,
    headerRows,
    headerRuns,
    rules: ctx.rules,
    recordGrid,
    populatedColumns,
    issues,
    repairs
  })
}
