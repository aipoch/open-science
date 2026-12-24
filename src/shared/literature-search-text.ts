import type { SearchMatch } from './search-text'

// Version 1 is also used by the immutable literature search migration. Change the persisted
// normalization only with a new migration so historical and newly written values stay equivalent.
export const normalizeLiteratureSearchTextV1 = (value: string): string =>
  value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

// Keep normalized literature-search matches linked to their original UTF-16 offsets so the
// renderer can highlight the source text while preserving its whitespace and line breaks.
export const findLiteratureSearchMatches = (
  text: string,
  query: string,
  limit = Infinity
): SearchMatch[] => {
  const needle = normalizeLiteratureSearchTextV1(query)
  if (!needle) return []

  const folded: string[] = []
  const starts: number[] = []
  const ends: number[] = []
  let pendingWhitespace: { start: number; end: number } | undefined

  for (const { segment, index } of segmenter.segment(text)) {
    const normalized = segment.normalize('NFKC').toLowerCase()
    for (const character of normalized) {
      if (/\s/u.test(character)) {
        if (folded.length) {
          pendingWhitespace ??= { start: index, end: index + segment.length }
          pendingWhitespace.end = index + segment.length
        }
        continue
      }
      if (pendingWhitespace) {
        folded.push(' ')
        starts.push(pendingWhitespace.start)
        ends.push(pendingWhitespace.end)
        pendingWhitespace = undefined
      }
      for (let offset = 0; offset < character.length; offset++) {
        folded.push(character[offset]!)
        starts.push(index)
        ends.push(index + segment.length)
      }
    }
  }

  const normalizedText = folded.join('')
  const matches: SearchMatch[] = []
  let offset = 0
  while (offset < normalizedText.length && matches.length < limit) {
    const index = normalizedText.indexOf(needle, offset)
    if (index < 0) break
    const end = index + needle.length
    if (
      (index === 0 || starts[index - 1] !== starts[index]) &&
      (end === normalizedText.length || ends[end - 1] !== ends[end])
    ) {
      matches.push({ start: starts[index]!, end: ends[end - 1]! })
    }
    offset = end
  }
  return matches
}
