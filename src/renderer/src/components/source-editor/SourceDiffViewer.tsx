import { sourceTokenRanges } from './source-tokens'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { CodeHighlighterPlugin, HighlightResult } from '@streamdown/code'
import type { BundledLanguage } from 'shiki'
import type { SourceToken } from './SourceEditor'
import { SourceReader } from './SourceSurface'
import type { Comparison } from './comparison'

type SourceDiffViewerProps = {
  loadHighlighter: () => Promise<CodeHighlighterPlugin | undefined>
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

// Adapters own parsing, coordinates and metadata. Only source text enters the document.
export function SourceDiffViewer({
  loadHighlighter,
  comparison,
  label,
  language,
  ...props
}: SourceDiffViewerProps): React.JSX.Element {
  const value = useMemo(() => comparison.rows.map((row) => row.text).join('\n'), [comparison])
  const [syntax, setSyntax] = useState<{
    comparison: Comparison
    language: string
    tokens: SourceToken[]
  }>()
  useEffect(() => {
    if (!language || language === 'text' || value.length > 128 * 1024) return
    let active = true
    void loadHighlighter().then((plugin) => {
      if (!active || !plugin?.supportsLanguage(language as BundledLanguage)) return
      const segments = runs(comparison)
      const parts: SourceToken[][] = segments.map(() => [])
      let scheduled = false
      const commit = (): void => {
        scheduled = false
        if (active) setSyntax({ comparison, language, tokens: parts.flat() })
      }
      // @streamdown/code drops its callback without settling when async grammar/theme
      // loading fails. Merge each segment independently so one missing callback cannot
      // stall the rest or retain a pending Promise.all closure.
      for (const [index, run] of segments.entries()) {
        const code = run.map((line) => line.text).join('\n')
        const offsets = run.map((line) => line.offset)
        const apply = (result: HighlightResult): void => {
          if (!active) return
          parts[index] = sourceTokenRanges(code, result.tokens, offsets)
          if (!scheduled) {
            scheduled = true
            queueMicrotask(commit)
          }
        }
        try {
          const immediate = plugin.highlight(
            { code, language: language as BundledLanguage, themes: plugin.getThemes() },
            apply
          )
          if (immediate) apply(immediate)
        } catch {
          // Leave this segment unhighlighted so other segments still render.
        }
      }
    })
    return () => {
      active = false
    }
  }, [comparison, language, loadHighlighter, value])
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
