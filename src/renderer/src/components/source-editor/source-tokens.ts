import type { HighlightResult } from '@streamdown/code'
import type { SourceToken } from './SourceEditor'

// Guard against @streamdown/code cache-key collisions (length + first/last 100 chars).
export const tokensMatchSource = (tokens: HighlightResult['tokens'], source: string): boolean =>
  tokens.map((line) => line.map((token) => token.content).join('')).join('\n') === source

// Diff sides can omit lines or map them into a non-contiguous display document.
export function sourceTokenRanges(
  code: string,
  tokens: HighlightResult['tokens'],
  offsets?: readonly (number | undefined)[]
): SourceToken[] {
  // Reject stale or partial output, including tokens that cross a line boundary.
  const ranges: SourceToken[] = []
  let position = 0
  for (const [index, line] of tokens.entries()) {
    if (index && code[position++] !== '\n') return []
    const offset = offsets ? offsets[index] : position
    const start = position
    for (const token of line) {
      if (!code.startsWith(token.content, position) || token.content.includes('\n')) return []
      position += token.content.length
      if (offset === undefined || !token.content) continue
      const color = token.htmlStyle?.color ?? token.color
      if (typeof color !== 'string') continue
      const darkColor = token.htmlStyle?.['--shiki-dark']
      const to = offset + position - start
      ranges.push({
        from: to - token.content.length,
        to,
        color,
        darkColor: typeof darkColor === 'string' ? darkColor : undefined,
        fontStyle: token.fontStyle
      })
    }
  }
  return position === code.length ? ranges : []
}
