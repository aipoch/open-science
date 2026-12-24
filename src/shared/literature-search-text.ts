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
  const foldedStarts: number[] = []
  const foldedEnds: number[] = []
  let pendingWhitespace: { start: number; end: number } | undefined

  for (const { segment, index } of segmenter.segment(text)) {
    const normalized = segment.normalize('NFKC')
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
        foldedStarts.push(pendingWhitespace.start)
        foldedEnds.push(pendingWhitespace.end)
        pendingWhitespace = undefined
      }
      folded.push(character)
      for (let offset = 0; offset < character.length; offset++) {
        foldedStarts.push(index)
        foldedEnds.push(index + segment.length)
      }
    }
  }

  const foldedText = folded.join('')
  const normalizedText = foldedText.toLowerCase()
  const starts: number[] = []
  const ends: number[] = []
  let foldedOffset = 0
  folded.forEach((character) => {
    const lowerLength = character.toLowerCase().length
    for (let offset = 0; offset < lowerLength; offset++) {
      starts.push(foldedStarts[foldedOffset]!)
      ends.push(foldedEnds[foldedOffset]!)
    }
    foldedOffset += character.length
  })
  const matches: SearchMatch[] = []
  let offset = 0
  while (offset < normalizedText.length && matches.length < limit) {
    const index = normalizedText.indexOf(needle, offset)
    if (index < 0) break
    const end = index + needle.length
    const match = { start: starts[index]!, end: ends[end - 1]! }
    const previous = matches.at(-1)
    if (previous?.start !== match.start || previous.end !== match.end) matches.push(match)
    offset = end
  }
  return matches
}
