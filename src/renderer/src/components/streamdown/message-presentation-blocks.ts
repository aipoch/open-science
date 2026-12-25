import { createMarkdownFenceScanner } from './code-fence'
import { createIncrementalMarkdownBlocks } from './incremental-markdown-blocks'

const SOFT_LIMIT = 320
const HARD_LIMIT = 640
const MAX_LINES = 12
const MAX_PENDING = 3
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

// Bound lookahead even for a single huge provider update. All offsets are UTF-16
// positions in the original source, never reconstructed Markdown.
const chunkLength = (text: string): number => {
  let lines = 0
  let count = 0
  let preferred = 0
  let fallback = 0
  let lineEnd = 0
  if (text.length <= HARD_LIMIT && !text.includes('\n')) return text.length
  for (const { segment, index } of graphemes.segment(text)) {
    if (++count > HARD_LIMIT) return lineEnd || preferred || fallback
    const end = index + segment.length
    if (segment.endsWith('\n')) {
      lineEnd = end
      if (++lines === MAX_LINES && text.slice(end).trimStart()) return end
    }
    if (count <= SOFT_LIMIT) {
      fallback = end
      if (/[。！？.!?\s]/u.test(segment)) preferred = end
    }
  }
  return text.length
}

// Streamdown can normalize CRLF. Map those tokens back to the provider's offsets.
const tokenEnd = (source: string, start: number, token: string): number => {
  if (source.startsWith(token, start)) return start + token.length
  let end = start
  for (const char of token) {
    if (char === '\n' && source.startsWith('\r\n', end)) end++
    if (!source.startsWith(char, end)) return source.length
    end += char.length
  }
  return end
}

// Match the renderer's handling of quoted and list-nested fences.
export const hasOpenFence = (markdown: string): boolean => {
  const scanner = createMarkdownFenceScanner()
  for (const line of markdown.split('\n')) scanner.feed(line)
  return scanner.isOpen()
}

const createPresentationReader = (): ((
  source: string,
  from: number,
  open: boolean
) => number[]) => {
  const parse = createIncrementalMarkdownBlocks()
  // The parser reuses the same array while draining a burst. Resume at the
  // last token boundary, including when a large token is only partly visible.
  let cursor = { tokens: [] as string[], index: 0, offset: 0 }
  return (source, from, open) => {
    const tokens = parse(source)
    const ends: number[] = []
    if (tokens !== cursor.tokens || from < cursor.offset) cursor = { tokens, index: 0, offset: 0 }
    let end = cursor.offset
    // Only the next reveal is needed while streaming. On close look one
    // block beyond the backlog threshold to decide whether to catch up.
    const limit = open ? 1 : MAX_PENDING + 1
    for (let i = cursor.index; i < tokens.length && ends.length < limit; i++) {
      cursor.index = i
      cursor.offset = end
      const token = tokens[i]!
      end = tokenEnd(source, end, token)
      if (!token.trim()) continue
      while (i + 1 < tokens.length && !tokens[i + 1]!.trim()) {
        end = tokenEnd(source, end, tokens[++i]!)
      }
      if (end <= from) continue
      const complete =
        !open || end < source.length || (/\n[ \t]*\r?\n$/.test(source) && !hasOpenFence(token))
      while (from < end && ends.length < limit) {
        from += chunkLength(source.slice(from, end))
        if (from < end || complete) ends.push(from)
      }
    }
    if (!open && from < source.length && ends.length < limit) ends.push(source.length)
    return ends
  }
}

export { createPresentationReader, MAX_PENDING }
