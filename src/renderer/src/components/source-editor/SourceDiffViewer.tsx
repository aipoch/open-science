import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { CodeHighlighterPlugin, HighlightResult } from '@streamdown/code'
import type { BundledLanguage } from 'shiki'
import { useCodeHighlighter } from '../streamdown/use-code-highlighter'
import type { SourceToken } from './SourceEditor'
import { SourceReader } from './SourceSurface'
import type { Comparison } from './comparison'

type Props = {
  documentId: string
  comparison: Comparison
  label: string
  language?: string
  fallback: ReactNode
  className: string
  fixedColumns?: boolean
  sourceDocument?: boolean
}

type Run = { text: string; offset?: number }[]

// Context informs both lexers but is displayed once using the new side's syntax.
// Neither a deletion nor an omitted region can carry parser state into the next addition.
function runs({ rows, notices }: Comparison): Run[] {
  const boundaries = new Set(notices.filter((n) => n.kind !== 'newline').map((n) => n.before))
  const result: Run[] = []
  let old: Run = [],
    next: Run = []
  let offset = 0
  for (const [index, row] of rows.entries()) {
    if (row.hunkStart || boundaries.has(index)) {
      result.push(old, next)
      old = []
      next = []
    }
    if (row.kind !== 'added')
      old.push({ text: row.text, offset: row.kind === 'removed' ? offset : undefined })
    if (row.kind !== 'removed') next.push({ text: row.text, offset })
    offset += row.text.length + 1
  }
  result.push(old, next)
  return result.filter((run) => run.some((line) => line.offset !== undefined))
}

function highlight(
  run: Run,
  plugin: CodeHighlighterPlugin,
  language: BundledLanguage
): Promise<SourceToken[]> {
  const code = run.map((line) => line.text).join('\n')
  return new Promise<HighlightResult>((resolve) => {
    const result = plugin.highlight({ code, language, themes: plugin.getThemes() }, resolve)
    if (result) resolve(result)
  })
    .then(({ tokens }) => {
      // The highlighter caches results. Reject a partial or stale match before applying any ranges.
      if (tokens.map((line) => line.map((token) => token.content).join('')).join('\n') !== code)
        return []
      const ranges: SourceToken[] = []
      for (const [index, line] of tokens.entries()) {
        const offset = run[index]?.offset
        if (offset === undefined) continue
        let from = offset
        for (const token of line) {
          const to = from + token.content.length
          const color = token.htmlStyle?.color ?? token.color
          const darkColor = token.htmlStyle?.['--shiki-dark']
          if (typeof color === 'string' && to > from)
            ranges.push({
              from,
              to,
              color,
              darkColor: typeof darkColor === 'string' ? darkColor : undefined,
              fontStyle: token.fontStyle
            })
          from = to
        }
      }
      return ranges
    })
    .catch(() => [])
}

// Adapters own parsing, coordinates and metadata. Only source text enters the document.
export function SourceDiffViewer({
  comparison,
  label,
  language,
  ...props
}: Props): React.JSX.Element {
  const value = useMemo(() => comparison.rows.map((row) => row.text).join('\n'), [comparison])
  const enabled = !!language && language !== 'text' && value.length <= 128 * 1024
  const plugin = useCodeHighlighter(enabled)
  const [syntax, setSyntax] = useState<{
    comparison: Comparison
    language: string
    tokens: SourceToken[]
  }>()
  useEffect(() => {
    if (!enabled || !plugin?.supportsLanguage(language as BundledLanguage)) return
    let active = true
    void Promise.all(
      runs(comparison).map((run) => highlight(run, plugin, language as BundledLanguage))
    ).then((parts) => {
      if (active) setSyntax({ comparison, language, tokens: parts.flat() })
    })
    return () => {
      active = false
    }
  }, [comparison, enabled, language, plugin])
  return (
    <SourceReader
      {...props}
      comparison={comparison}
      value={value}
      tokens={
        syntax?.comparison === comparison && syntax.language === language
          ? syntax.tokens
          : undefined
      }
      contentAttributes={{ 'aria-label': label }}
    />
  )
}
