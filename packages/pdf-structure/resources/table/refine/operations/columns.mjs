// @ts-check
/* eslint-disable @typescript-eslint/explicit-function-return-type */

// A compact mathematical table can have one overlapped detector column even
// though the printed header and every body baseline expose the full lane
// sequence.  Recover that shape from measured source runs only; arbitrary
// numeric token counts are intentionally rejected because ranges may emit
// several source glyphs per cell.
export function recoverSourceWideMathColumns(table, columns, pageItems, top, bottom, repairs) {
  if (columns.length !== 7 || !table?.cropRect || !Array.isArray(pageItems)) return false
  const overlaps = columns.some((a, index) =>
    columns.slice(index + 1).some((b) => {
      const overlap = Math.min(a.rect[2], b.rect[2]) - Math.max(a.rect[0], b.rect[0])
      return overlap > Math.min(a.rect[2] - a.rect[0], b.rect[2] - b.rect[0]) * 0.2
    })
  )
  if (!overlaps) return false
  const source = pageItems.filter(
    (item) =>
      item.horizontal &&
      typeof item.text === 'string' &&
      item.text.trim() &&
      item.rect?.every(Number.isFinite) &&
      item.rect[0] >= table.cropRect[0] &&
      item.rect[2] <= table.cropRect[2] &&
      item.rect[1] >= table.cropRect[1] &&
      item.rect[3] <= table.cropRect[3]
  )
  if (source.length < 24) return false
  const heights = source
    .map((item) => item.height)
    .filter((value) => value > 0)
    .sort((a, b) => a - b)
  const height = heights[Math.floor(heights.length / 2)]
  if (!(height > 0)) return false
  const lineGroups = []
  for (const item of source
    .slice()
    .sort((a, b) => a.baseline - b.baseline || a.rect[0] - b.rect[0])) {
    const line = lineGroups.at(-1)
    if (line && Math.abs(line.baseline - item.baseline) <= height * 0.4) {
      line.items.push(item)
      line.baseline = (line.baseline + item.baseline) / 2
    } else lineGroups.push({ baseline: item.baseline, items: [item] })
  }
  const runs = (line) => {
    const output = []
    for (const item of line.items.slice().sort((a, b) => a.rect[0] - b.rect[0])) {
      const previous = output.at(-1)
      const gap = previous ? item.rect[0] - previous.rect[2] : Infinity
      if (previous && gap <= height * 1.25) {
        previous.items.push(item)
        previous.rect[2] = Math.max(previous.rect[2], item.rect[2])
        previous.rect[3] = Math.max(previous.rect[3], item.rect[3])
      } else output.push({ items: [item], rect: [...item.rect] })
    }
    return output.map((run) => ({
      ...run,
      text: run.items
        .map((item) => item.text)
        .join(' ')
        .replace(/\s+/gu, ' ')
        .trim()
    }))
  }
  const numeric = (text) =>
    /\d/u.test(text) && !/[A-Za-z]{2,}/u.test(text) && !/[.!?]$/u.test(text.trim())
  const body = lineGroups
    .map((line) => ({ ...line, runs: runs(line) }))
    .filter(
      (line) =>
        line.runs.length === 8 &&
        /^\p{Lu}$/u.test(line.runs[0].text.trim()) &&
        line.runs.slice(1).every((run) => numeric(run.text))
    )
  if (body.length < 3) return false
  const headerObject = table.structure?.objects?.find(
    (object) => object.label === 'table column header'
  )
  if (!headerObject) return false
  const headerRect = [
    headerObject.rect[0] + table.cropRect[0],
    headerObject.rect[1] + table.cropRect[1],
    headerObject.rect[2] + table.cropRect[0],
    headerObject.rect[3] + table.cropRect[1]
  ]
  const header = lineGroups
    .map((line) => ({ ...line, runs: runs(line) }))
    .filter(
      (line) =>
        line.baseline <= headerRect[3] + height * 0.4 &&
        line.baseline >= headerRect[1] - height * 0.4 &&
        line.runs.length === 8 &&
        line.runs.filter((run) => /\p{L}/u.test(run.text)).length >= 6
    )
    .sort((a, b) => a.baseline - b.baseline)[0]
  if (!header) return false
  const groups = [header.runs, ...body.map((line) => line.runs)]
  const cuts = [columns[0].rect[0]]
  for (let index = 1; index < 8; index++) {
    const left = Math.max(...groups.map((line) => line[index - 1].rect[2]))
    const right = Math.min(...groups.map((line) => line[index].rect[0]))
    if (!(right - left > height * 0.35)) return false
    cuts.push((left + right) / 2)
  }
  cuts.push(columns.at(-1).rect[2])
  if (cuts.some((cut, index) => index && cut <= cuts[index - 1])) return false
  const repaired = cuts.slice(1).map((right, index) => ({
    rect: [cuts[index], top, right, bottom],
    score: 1,
    origin: 'source-wide-math-column'
  }))
  columns.splice(0, columns.length, ...repaired)
  repairs.push('source-wide-math-columns-recovered')
  return true
}
