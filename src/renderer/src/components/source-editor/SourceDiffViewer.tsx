import { sourceTokenRanges } from './source-tokens'
import { useEffect, useState, type ReactNode } from 'react'
import type { CodeHighlighterPlugin, HighlightResult } from '@streamdown/code'
import type { BundledLanguage } from 'shiki'
import type { SourceToken } from './SourceEditor'
import { SourceReader } from './SourceSurface'
import type { Comparison } from './comparison'

export type SourceDiffViewerProps = {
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
      return sourceTokenRanges(
        code,
        tokens,
        run.map((line) => line.offset)
      )
    })
    .catch(() => [])
}

// Adapters own parsing, coordinates and metadata. Only source text enters the document.
export function SourceDiffReader({
  value,
  plugin,
  comparison,
  label,
  language,
  ...props
}: SourceDiffViewerProps & { value: string; plugin?: CodeHighlighterPlugin }): React.JSX.Element {
  const [syntax, setSyntax] = useState<{
    comparison: Comparison
    language: string
    tokens: SourceToken[]
  }>()
  useEffect(() => {
    if (!language || !plugin?.supportsLanguage(language as BundledLanguage)) return
    let active = true
    void Promise.all(
      runs(comparison).map((run) => highlight(run, plugin, language as BundledLanguage))
    ).then((parts) => {
      if (active) setSyntax({ comparison, language, tokens: parts.flat() })
    })
    return () => {
      active = false
    }
  }, [comparison, language, plugin])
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
