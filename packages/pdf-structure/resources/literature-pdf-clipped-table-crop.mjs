/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { isAdjacentTableScript } from './literature-pdf-table-geometry.mjs'

// Each accepted crop changes the coordinate frame used by the next detector.
export function recoverClippedTableCrop(tableCrop, pageItems, captions, sourceRules) {
  const repairs = []
  const sideBySideCrop = recoverClippedSideBySideCrop(tableCrop.table, pageItems)
  if (sideBySideCrop) {
    tableCrop.rebase(sideBySideCrop, true)
    repairs.push('side-by-side-crop-expanded')
  }
  const clippedLeftLabelCrop = recoverClippedLeftLabelCrop(tableCrop.table, pageItems)
  if (clippedLeftLabelCrop) {
    tableCrop.rebase(clippedLeftLabelCrop, true)
    repairs.push('clipped-left-label-crop-recovered')
  }
  const clippedRightLabelCrop = recoverClippedRightLabelCrop(
    tableCrop.table,
    pageItems,
    sourceRules
  )
  if (clippedRightLabelCrop) {
    tableCrop.rebase(clippedRightLabelCrop, true)
    repairs.push('clipped-right-label-crop-recovered')
  }
  const clippedSimpleBody = recoverClippedSimpleBodyCrop(tableCrop.table, pageItems, captions)
  if (clippedSimpleBody) {
    tableCrop.rebase(clippedSimpleBody.cropRect, true)
    repairs.push('clipped-simple-body-crop-recovered')
    const firstColumn = tableCrop.table.structure.objects
      .filter((object) => object.label === 'table column')
      .sort((a, b) => a.rect[0] - b.rect[0])[0]
    if (firstColumn)
      firstColumn.rect[0] = Math.min(
        firstColumn.rect[0],
        clippedSimpleBody.left - tableCrop.table.cropRect[0]
      )
  }
  return { repairs, recoveredSimpleBody: Boolean(clippedSimpleBody) }
}

// A side-by-side native table can be detected from only its right panel, while
// the source text for the left labels and the terminal highlighted row extends
// just beyond both crop edges. Expand only when both clipped sides contain
// short, row-aligned runs across several existing baselines.
export function recoverClippedSideBySideCrop(table, pageItems) {
  const crop = table?.cropRect
  const objects = table?.structure?.objects
  if (!crop || !Array.isArray(objects) || !Array.isArray(pageItems)) return
  const rows = objects
    .filter((object) => object.label === 'table row')
    .map((object) => [object.rect[1] + crop[1], object.rect[3] + crop[1]])
  if (rows.length < 4) return
  const heights = pageItems
    .map((item) => item.height)
    .filter((height) => Number.isFinite(height) && height > 0)
    .sort((a, b) => a - b)
  const height = heights[Math.floor(heights.length / 2)]
  if (!(height > 0)) return
  const clipped = pageItems.filter(
    (item) =>
      item.horizontal &&
      item.text.trim().length > 0 &&
      item.text.trim().length < 40 &&
      item.rect[3] >= crop[1] - height &&
      item.rect[1] <= crop[3] + height &&
      (item.rect[0] < crop[0] || item.rect[2] > crop[2])
  )
  const left = clipped.filter((item) => item.rect[0] < crop[0] && item.rect[2] > crop[0] - 90)
  const right = clipped.filter((item) => item.rect[2] > crop[2] && item.rect[0] < crop[2] + 90)
  if (left.length < 4 || right.length < 4) return
  const rowOf = (item) => {
    const center = (item.rect[1] + item.rect[3]) / 2
    return rows.findIndex(
      ([top, bottom]) => center >= top - height * 0.45 && center <= bottom + height * 0.45
    )
  }
  const leftRows = new Set(left.map(rowOf).filter((row) => row >= 0))
  const rightRows = new Set(right.map(rowOf).filter((row) => row >= 0))
  if (leftRows.size < 4 || rightRows.size < 4) return
  const interiorRows = new Set(
    pageItems
      .filter(
        (item) =>
          item.rect[0] >= crop[0] &&
          item.rect[2] <= crop[2] &&
          item.rect[1] >= crop[1] &&
          item.rect[3] <= crop[3]
      )
      .map(rowOf)
      .filter((row) => row >= 0)
  )
  const sharedRows = [...leftRows].filter((row) => rightRows.has(row) && interiorRows.has(row))
  if (sharedRows.length < 4) return
  const leftLabels = left.filter(
    (item) => /\p{L}/u.test(item.text.trim()) && !/^[-+]?\d[\d.,%]*$/u.test(item.text.trim())
  )
  if (leftLabels.length < Math.max(2, Math.ceil(leftRows.size / 2))) return
  const cropRect = [
    Math.max(0, Math.min(crop[0], ...left.map((item) => item.rect[0])) - height * 0.2),
    Math.max(0, Math.min(crop[1], ...clipped.map((item) => item.rect[1])) - height * 0.2),
    Math.max(crop[2], ...right.map((item) => item.rect[2])) + height * 0.2,
    Math.max(crop[3], ...clipped.map((item) => item.rect[3])) + height * 0.2
  ]
  if (cropRect[0] === crop[0] && cropRect[2] === crop[2] && cropRect[3] === crop[3]) return
  return cropRect
}

// A detector may start a table at the first visible glyph while a short
// multiline stub label begins just outside that edge.  Expand only when at
// least two letter runs cross the left edge and each one aligns with a
// predicted row; a single nearby prose line must not pull a crop sideways.
export function recoverClippedLeftLabelCrop(table, pageItems) {
  const crop = table?.cropRect
  const objects = table?.structure?.objects
  if (!crop || !Array.isArray(objects) || !Array.isArray(pageItems)) return
  const rows = objects
    .filter((object) => object.label === 'table row')
    .map((object) => [object.rect[1] + crop[1], object.rect[3] + crop[1]])
  if (rows.length < 3) return
  const heights = pageItems
    .map((item) => item.height)
    .filter((height) => Number.isFinite(height) && height > 0)
    .sort((a, b) => a - b)
  const height = heights[Math.floor(heights.length / 2)]
  if (!(height > 0)) return
  const rowOf = (item) => {
    const center = (item.rect[1] + item.rect[3]) / 2
    return rows.findIndex(
      ([top, bottom]) => center >= top - height * 0.45 && center <= bottom + height * 0.45
    )
  }
  const clipped = pageItems.filter(
    (item) =>
      item.horizontal &&
      /\p{L}/u.test(item.text.trim()) &&
      item.text.trim().length <= 40 &&
      item.text.trim().split(/\s+/u).length <= 4 &&
      item.rect[0] < crop[0] &&
      item.rect[2] > crop[0] &&
      item.rect[1] >= crop[1] - height &&
      item.rect[3] <= crop[3] + height
  )
  const aligned = clipped.filter((item) => rowOf(item) >= 0)
  const rowSet = new Set(aligned.map(rowOf))
  if (aligned.length < 2 || rowSet.size < 2) return
  const numericRows = new Set(
    pageItems
      .filter(
        (item) =>
          item.horizontal &&
          item.rect[0] >= crop[0] &&
          item.rect[2] <= crop[2] &&
          rowOf(item) >= 0 &&
          /^[<>≤≥−+-]?\d[\d.,%()±–—+/<>=-]*$/u.test(item.text.trim())
      )
      .map(rowOf)
  )
  // The clipped run must share rows with owned table values. Two short prose
  // lines at the crop edge can otherwise look like a truncated stub lane.
  if ([...rowSet].some((row) => !numericRows.has(row))) return
  // A neighboring prose line can cross the crop edge, but it will not form
  // a compact left-stub run across several predicted rows.
  if (rowSet.size < Math.min(3, rows.length - 1)) return
  const left = Math.min(...aligned.map((item) => item.rect[0]))
  if (!(left < crop[0] - height * 0.4)) return
  return [Math.max(0, left - height * 0.15), crop[1], crop[2], crop[3]]
}

// A narrow table at the page or column edge can retain its model grid while
// clipping the terminal glyphs of a right-hand header/value column. Expand
// only when several short horizontal items cross the same right edge on
// distinct table rows; a single adjacent prose line must not pull the crop.
function recoverClippedTerminalScript(table, pageItems, clipped, rules) {
  const validRect = (r) =>
    Array.isArray(r) && r.length === 4 && r.every(Number.isFinite) && r[0] < r[2] && r[1] < r[3]
  if (
    !validRect(table.cropRect) ||
    !Array.isArray(rules) ||
    rules.some(
      (r) =>
        !Array.isArray(r) ||
        r.length !== 4 ||
        !r.every(Number.isFinite) ||
        !((r[0] < r[2] && r[1] === r[3]) || (r[0] === r[2] && r[1] < r[3]))
    ) ||
    pageItems.some(
      (i) =>
        !validRect(i.rect) ||
        !Number.isFinite(i.baseline) ||
        !Number.isFinite(i.height) ||
        i.height <= 0
    ) ||
    (table.structure?.objects ?? []).some((o) => !validRect(o.rect))
  )
    return
  clipped = clipped.filter((item) => item.rect[0] < table.cropRect[2])
  if (clipped.length !== 1 || !Array.isArray(rules)) return
  const crop = table.cropRect,
    tail = clipped[0]
  if (!/^\d+$/.test(tail.text) || tail.rect[0] >= crop[2]) return
  const chain = [tail]
  for (;;) {
    const first = chain[0]
    const previous = pageItems.filter(
      (item) =>
        !chain.includes(item) &&
        item.horizontal &&
        /^[\d.]+$/.test(item.text) &&
        Math.abs(item.height - tail.height) < tail.height * 0.05 &&
        Math.abs(item.baseline - tail.baseline) < tail.height * 0.05 &&
        Math.abs(first.rect[0] - item.rect[2]) < tail.height * 0.05 &&
        item.rect[0] < first.rect[0]
    )
    if (!previous.length) break
    if (previous.length !== 1 || chain.length >= 12) return
    chain.unshift(previous[0])
  }
  if (!/^\d+\.\d+$/.test(chain.map((item) => item.text).join(''))) return
  const anchors = pageItems.filter(
    (item) =>
      /^[\d.]+$/.test(item.text) &&
      item.rect[2] <= crop[2] &&
      item.rect[0] >= crop[0] &&
      isAdjacentTableScript(chain[0], item)
  )
  if (anchors.length !== 1) return
  const anchor = anchors[0]
  const columns = (table.structure?.objects ?? [])
    .filter((object) => object.label === 'table column')
    .sort((a, b) => b.rect[2] - a.rect[2])
  const rows = (table.structure?.objects ?? []).filter((object) => object.label === 'table row')
  if (columns.length < 2 || rows.length < 3 || anchor.rect[0] < crop[0] + columns[0].rect[0]) return
  const owners = rows.filter((row) =>
    [anchor, ...chain].every((item) => {
      const center = (item.rect[1] + item.rect[3]) / 2
      return center >= crop[1] + row.rect[1] && center <= crop[1] + row.rect[3]
    })
  )
  if (owners.length !== 1) return
  const right = tail.rect[2] + anchor.height * 0.2
  if (right - crop[2] > anchor.height) return
  if (
    pageItems.some(
      (item) =>
        !chain.includes(item) &&
        item.rect[2] > crop[2] &&
        item.rect[0] < right &&
        item.rect[1] < crop[3] &&
        item.rect[3] > crop[1]
    )
  )
    return
  const rails = rules.filter(
    (rule) => rule[1] === rule[3] && rule[0] <= crop[0] + anchor.height && rule[2] >= right
  )
  const top = rails.find(
    (rule) => Math.abs(rule[1] - crop[1]) <= anchor.height && rule[1] < anchor.rect[1]
  )
  const bottom = rails.find(
    (rule) => Math.abs(rule[1] - crop[3]) <= anchor.height && rule[1] > tail.rect[3]
  )
  if (!top || !bottom || Math.abs(top[0] - bottom[0]) > 1 || Math.abs(top[2] - bottom[2]) > 1)
    return
  if (
    rules.some(
      (rule) =>
        rule[0] === rule[2] &&
        rule[0] > anchor.rect[2] &&
        rule[0] < right &&
        rule[1] < tail.rect[3] &&
        rule[3] > anchor.rect[1]
    )
  )
    return
  return [crop[0], crop[1], right, crop[3]]
}

export function recoverClippedRightLabelCrop(table, pageItems, rules) {
  const crop = table?.cropRect
  if (!crop || !Array.isArray(pageItems)) return
  const heights = pageItems
    .map((item) => item.height)
    .filter((height) => Number.isFinite(height) && height > 0)
    .sort((a, b) => a - b)
  const height = heights[Math.floor(heights.length / 2)]
  if (!(height > 0)) return
  const clipped = pageItems.filter(
    (item) =>
      item.horizontal &&
      typeof item.text === 'string' &&
      item.text.trim().length > 0 &&
      item.text.trim().length <= 24 &&
      item.rect[2] > crop[2] + 0.1 &&
      item.rect[0] >= crop[2] - height * 3.5 &&
      item.rect[1] >= crop[1] - height &&
      item.rect[3] <= crop[3] + height
  )
  // A single terminal script needs its own native ownership proof: a touching
  // decimal chain, one larger numeric anchor and a matching ruled table frame.
  const scriptCrop = recoverClippedTerminalScript(table, pageItems, clipped, rules)
  if (scriptCrop) return scriptCrop
  if (clipped.length < 3) return
  const rows = new Set(
    clipped.map((item) => Math.round(((item.rect[1] + item.rect[3]) / 2 - crop[1]) / height))
  )
  if (rows.size < 3) return
  const numericOrHeader = clipped.filter(
    (item) =>
      /[\p{L}\p{N}]/u.test(item.text.trim()) &&
      (/[\p{L}]/u.test(item.text.trim()) ||
        /^[<>≤≥−+-]?\d[\d.,%()±–—+/<>=-]*$/u.test(item.text.trim()))
  )
  const numeric = clipped.filter((item) =>
    /^[<>≤≥−+-]?\d[\d.,%()±–—+/<>=-]*$/u.test(item.text.trim())
  )
  if (numericOrHeader.length < 2 || numeric.length < 2) return
  const columns = (table.structure?.objects ?? [])
    .filter((object) => object.label === 'table column')
    .sort((a, b) => b.rect[2] - a.rect[2])
  const terminalColumn = columns[0]
  if (
    terminalColumn &&
    clipped.some(
      (item) =>
        item.rect[0] < crop[2] - height * 3.5 ||
        item.rect[0] > crop[2] + height * 0.25 ||
        item.rect[0] < crop[0] + terminalColumn.rect[0] - height * 0.5
    )
  )
    return
  const modelRows = (table.structure?.objects ?? []).filter(
    (object) => object.label === 'table row'
  )
  if (modelRows.length) {
    const matchedRows = clipped.map((item) =>
      modelRows.findIndex(
        (row) =>
          item.rect[1] < crop[1] + row.rect[3] + height * 0.35 &&
          item.rect[3] > crop[1] + row.rect[1] - height * 0.35
      )
    )
    const covered = matchedRows.filter((index) => index >= 0)
    if (
      covered.length >= 2 &&
      (covered.length !== clipped.length || new Set(covered).size !== covered.length)
    )
      return
  }
  const right = Math.max(...clipped.map((item) => item.rect[2])) + height * 0.2
  if (!(right > crop[2]) || right - crop[2] > height * 1.5) return
  // A right-edge expansion is safe only when a native horizontal stroke closes
  // the same table below the clipped values. Without that boundary, adjacent
  // prose or a following panel can be mistaken for a missing terminal column.
  const lastClippedBottom = Math.max(...clipped.map((item) => item.rect[3]))
  const closingRule =
    Array.isArray(rules) &&
    rules.some(
      (rule) =>
        rule[1] === rule[3] &&
        rule[1] >= lastClippedBottom &&
        rule[1] - lastClippedBottom <= height * 2 &&
        crop[3] - rule[1] <= height * 2 &&
        rule[0] <= crop[0] + height &&
        rule[2] >= right - height * 0.2
    )
  if (rules !== undefined && !closingRule) return
  return [crop[0], crop[1], right, crop[3]]
}

// A compact captioned table can lose every body row when the detector keeps
// only its header band.  Recover this shape only when two or more clipped
// labels each have the same number of numeric lanes below the header.  The
// repeated label/value proof is deliberately stricter than the general row
// recovery paths so prose beside a one-row table cannot become a grid.
export function recoverClippedSimpleBodyCrop(table, pageItems, captions = []) {
  const crop = table?.cropRect
  const objects = table?.structure?.objects
  if (!crop || !Array.isArray(objects) || !Array.isArray(pageItems)) return
  const rows = objects.filter((object) => object.label === 'table row')
  if (rows.length !== 1 || !captions.some((caption) => /^table\b/i.test(caption?.lines?.[0] ?? '')))
    return
  const heights = pageItems
    .map((item) => item.height)
    .filter((height) => Number.isFinite(height) && height > 0)
    .sort((a, b) => a - b)
  const height = heights[Math.floor(heights.length / 2)]
  if (!(height > 0)) return
  const headerBottom = rows[0].rect[3] + crop[1]
  const numeric = (text) => /^[<>≤≥−+-]?\d[\d.,%()±–—+/<>=-]*$/u.test(text.trim())
  const labels = pageItems.filter(
    (item) =>
      item.horizontal &&
      /\p{L}/u.test(item.text.trim()) &&
      item.text.trim().length <= 40 &&
      item.text.trim().split(/\s+/u).length <= 4 &&
      item.rect[0] < crop[0] &&
      item.rect[2] > crop[0] &&
      item.rect[1] >= headerBottom - height * 0.2 &&
      item.rect[3] <= crop[3] + height
  )
  if (labels.length < 2) return
  const groups = []
  for (const item of pageItems
    .filter((candidate) => candidate.horizontal && candidate.rect[1] >= headerBottom - height * 0.2)
    .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
    const group = groups.at(-1)
    if (group && Math.abs(group[0].baseline - item.baseline) <= height * 0.35) group.push(item)
    else groups.push([item])
  }
  const body = groups.filter((group) => {
    const label = group.find((item) => labels.includes(item))
    const values = group.filter(
      (item) => item !== label && item.rect[0] >= crop[0] && item.rect[2] <= crop[2] + height
    )
    return (
      label &&
      values.length >= 2 &&
      group.length === values.length + 1 &&
      values.every((item) => numeric(item.text))
    )
  })
  if (
    body.length < 2 ||
    body.length !== labels.filter((label) => body.some((group) => group.includes(label))).length
  )
    return
  const laneCounts = body.map(
    (group) => group.filter((item) => item.rect[0] >= crop[0] && numeric(item.text)).length
  )
  if (new Set(laneCounts).size !== 1 || laneCounts[0] < 2) return
  const lanes = body.map((group) =>
    group
      .filter((item) => numeric(item.text))
      .sort((a, b) => a.rect[0] - b.rect[0])
      .map((item) => (item.rect[0] + item.rect[2]) / 2)
  )
  if (
    lanes[0].some(
      (_, lane) =>
        Math.max(...lanes.map((positions) => positions[lane])) -
          Math.min(...lanes.map((positions) => positions[lane])) >
        height
    )
  )
    return
  const left = Math.min(...body.flatMap((group) => group.map((item) => item.rect[0])))
  if (!(left < crop[0] - height * 0.15)) return
  return { cropRect: [Math.max(0, left - height * 0.15), crop[1], crop[2], crop[3]], left }
}
