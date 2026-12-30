import type { HighlightResult } from '@streamdown/code'
import { loadCodeHighlighter } from './use-code-highlighter'

const MAX_CACHED_HIGHLIGHTS = 50

type SourceHighlight = Pick<HighlightResult, 'tokens'>

const highlightBySource = new Map<string, SourceHighlight>()

const rememberHighlight = (source: string, highlight: SourceHighlight): SourceHighlight => {
  highlightBySource.delete(source)
  highlightBySource.set(source, highlight)
  while (highlightBySource.size > MAX_CACHED_HIGHLIGHTS) {
    const oldest = highlightBySource.keys().next().value
    if (oldest === undefined) break
    highlightBySource.delete(oldest)
  }
  return highlight
}

const highlightMermaidSource = (
  source: string,
  apply: (highlight: SourceHighlight) => void
): void => {
  const cached = highlightBySource.get(source)
  if (cached !== undefined) {
    apply(cached)
    return
  }

  void loadCodeHighlighter().then((plugin) => {
    if (!plugin || !plugin.supportsLanguage('mermaid')) return
    const deliver = (result: HighlightResult): void => {
      apply(highlightBySource.get(source) ?? rememberHighlight(source, { tokens: result.tokens }))
    }
    const immediate = plugin.highlight(
      { code: source, language: 'mermaid', themes: plugin.getThemes() },
      deliver
    )
    if (immediate) deliver(immediate)
  })
}

export { highlightMermaidSource }
