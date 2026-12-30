import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { SourceDiffViewer } from '@/components/source-editor/SourceDiffViewer'
import { loadCodeHighlighter } from '@/components/streamdown/use-code-highlighter'
import { diffHighlightLanguage } from '@/components/source-editor/source-language'
import type { Comparison, ComparisonRow } from '@/components/source-editor/comparison'
import type { ToolDiffSection } from './workspace-tool-activity-details'

// Edit tools report excerpts without file coordinates. Preserve the supplied order and
// distinguish an intentional blank record from the delimiter of the preceding record.
function excerpt(value: string | null, kind: 'added' | 'removed', label: string): ComparisonRow[] {
  const rows: ComparisonRow[] = []
  if (!value) return rows
  let start = 0
  for (const match of value.matchAll(/\r\n?|\n/gu)) {
    rows.push({ kind, label, text: value.slice(start, match.index), ending: match[0], spans: [] })
    start = match.index + match[0].length
  }
  if (start < value.length)
    rows.push({ kind, label, text: value.slice(start), ending: '', spans: [] })
  return rows
}

function StaticExcerpt({ comparison }: { comparison: Comparison }): React.JSX.Element {
  return (
    <pre className="max-h-[320px] overflow-auto py-2.5 font-mono text-xs">
      {comparison.rows.map((row, i) => (
        <span
          key={i}
          className={
            row.kind === 'added'
              ? 'block bg-diff-added-surface px-3'
              : 'block bg-diff-removed-surface px-3'
          }
        >
          {row.label ? <span className="sr-only">{row.label} </span> : null}
          <span aria-hidden="true" className="mr-2 select-none">
            {row.kind === 'added' ? '+' : '−'}
          </span>
          {row.text || ' '}
        </span>
      ))}
    </pre>
  )
}

export function WorkspaceToolDiffBlock({
  section
}: {
  section: ToolDiffSection
}): React.JSX.Element {
  const { t } = useTranslation()
  const { oldText, newText, path, label, language } = section
  const comparison = useMemo<Comparison>(
    () => ({
      rows: [
        ...excerpt(oldText, 'removed', t('Removed:')),
        ...excerpt(newText, 'added', t('Added:'))
      ],
      notices: []
    }),
    [oldText, newText, t]
  )
  const fallback = <StaticExcerpt comparison={comparison} />
  return (
    <div
      data-testid="tool-diff-block"
      className="min-w-0 overflow-hidden rounded-md border border-border-200 bg-bg-000"
    >
      {comparison.rows.length ? (
        <SourceDiffViewer
          loadHighlighter={loadCodeHighlighter}
          documentId={path}
          label={label}
          language={diffHighlightLanguage(path, language)}
          comparison={comparison}
          sourceDocument
          fixedColumns
          className="h-auto rounded-none bg-transparent text-xs aria-busy:h-[320px] [&_.cm-scroller]:max-h-[320px] [&_.cm-gutters]:bg-bg-000!"
          fallback={fallback}
        />
      ) : (
        fallback
      )}
    </div>
  )
}
