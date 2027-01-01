export type PdfSearchPageMatch = Readonly<{ query: string; occurrence: number }>
export type PdfSearchMatchPredicate = (text: string, index: number, query: string) => boolean
export type PdfSearchPageMatches = Readonly<{
  pageNumber: number
  count: number
  matches?: readonly PdfSearchPageMatch[]
}>
export type PdfSearchMatch = Readonly<{
  pageNumber: number
  occurrence: number
  query?: string
}>

export const countPdfSearchOccurrences = (text: string, query: string): number => {
  if (!query) return 0
  let count = 0
  let index = 0
  while ((index = text.indexOf(query, index)) >= 0) {
    count += 1
    index += Math.max(1, query.length)
  }
  return count
}

export const findPdfSearchOccurrences = (
  text: string,
  queries: readonly string[],
  isMatch: PdfSearchMatchPredicate = () => true
): readonly PdfSearchPageMatch[] => {
  const matches: Array<{
    index: number
    queryIndex: number
    query: string
    occurrence: number
  }> = []
  const seenQueries = new Set<string>()

  queries.forEach((query, queryIndex) => {
    const normalizedQuery = query.toLocaleLowerCase()
    if (!normalizedQuery || seenQueries.has(normalizedQuery)) return
    seenQueries.add(normalizedQuery)
    let occurrence = 0
    let index = 0
    while ((index = text.indexOf(normalizedQuery, index)) >= 0) {
      if (isMatch(text, index, query)) {
        matches.push({ index, queryIndex, query, occurrence })
        occurrence += 1
      }
      index += Math.max(1, normalizedQuery.length)
    }
  })

  matches.sort((a, b) => a.index - b.index || a.queryIndex - b.queryIndex)
  return matches.map(({ query, occurrence }) => ({ query, occurrence }))
}

export const resolvePdfSearchMatch = (
  pages: readonly PdfSearchPageMatches[],
  selectedIndex: number
): PdfSearchMatch | undefined => {
  let remaining = selectedIndex
  for (const page of pages) {
    if (remaining < page.count) {
      const match = page.matches?.[remaining]
      return match
        ? { pageNumber: page.pageNumber, ...match }
        : { pageNumber: page.pageNumber, occurrence: remaining }
    }
    remaining -= page.count
  }
  return undefined
}
