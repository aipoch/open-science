/* eslint-disable @typescript-eslint/explicit-function-return-type */
// Called only after the native glyph splitter has proved every fragment's width.
// Offsets refer to the original UTF-16 string, including its literal whitespace.
export function measuredSourceRanges(item, fragments) {
  const origin = item.sourceItem
  if (!origin || origin.text !== item.str || item.sourceSegment) return undefined
  let cursor = 0
  const ranges = []
  for (const fragment of fragments) {
    const start = item.str.indexOf(fragment, cursor)
    if (!fragment.trim() || start < cursor || item.str.slice(cursor, start).trim()) return undefined
    cursor = start + fragment.length
    ranges.push({ ...origin, start, end: cursor })
  }
  return item.str.slice(cursor).trim() ? undefined : ranges
}
