import { useMemo } from 'react'

import { findLiteratureSearchMatches } from '../../../../../shared/literature-search-text'

export function LiteratureSearchHighlight({
  text,
  query
}: Readonly<{ text: string; query: string }>): React.JSX.Element {
  const matches = useMemo(() => findLiteratureSearchMatches(text, query), [text, query])

  const parts: React.JSX.Element[] = []
  let cursor = 0
  matches.forEach(({ start, end }, index) => {
    if (start > cursor) parts.push(<span key={`text-${start}`}>{text.slice(cursor, start)}</span>)
    parts.push(
      <mark
        key={`match-${start}`}
        data-literature-search-match={index}
        className="rounded-sm bg-amber-200/70 px-0.5 text-inherit dark:bg-amber-900/80"
      >
        {text.slice(start, end)}
      </mark>
    )
    cursor = end
  })
  if (cursor < text.length) parts.push(<span key="text-tail">{text.slice(cursor)}</span>)
  return <>{parts}</>
}
