import { useMemo, useState } from 'react'
import { parsePatch, type StructuredPatch } from 'diff'
import type { TFunction } from 'i18next'
import { ChevronDown, FileCode2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useCodeHighlighter } from './streamdown/use-code-highlighter'
import { SourceDiffReader, type SourceDiffViewerProps } from './source-editor/SourceDiffViewer'
import type { Comparison } from './source-editor/comparison'

export function SourceDiffViewer(props: SourceDiffViewerProps): React.JSX.Element {
  const { comparison, language } = props
  const value = useMemo(() => comparison.rows.map((row) => row.text).join('\n'), [comparison])
  const enabled = !!language && language !== 'text' && value.length <= 128 * 1024
  const plugin = useCodeHighlighter(enabled)
  return <SourceDiffReader {...props} value={value} plugin={enabled ? plugin : undefined} />
}

type DiffViewerProps = {
  name: string
  patch?: string
  language?: string
  unavailable?: React.ReactNode
  defaultOpen?: boolean
}

function projectPatch({ hunks }: StructuredPatch, t: TFunction): Comparison | undefined {
  const rows: Comparison['rows'] = []
  const notices: Comparison['notices'] = []
  let previousEnd = 1
  for (const hunk of hunks) {
    // parsePatch already moves zero-length ranges to the next line.
    const omitted = hunk.oldStart - previousEnd
    previousEnd = hunk.oldStart + hunk.oldLines
    if (omitted > 0)
      notices.push({
        before: rows.length,
        label: t('{{count}} unchanged lines omitted', {
          count: omitted,
          defaultValue_one: '{{count}} unchanged line omitted'
        })
      })
    let oldLine = hunk.oldStart
    let newLine = hunk.newStart
    for (const [index, line] of hunk.lines.entries()) {
      const marker = line[0]
      if (marker === '\\') {
        const previous = rows.at(-1)
        if (!previous || !index || !previous.ending) return
        previous.ending = ''
        notices.push({
          before: rows.length,
          kind: 'newline',
          label: t('No newline at end of file')
        })
        continue
      }
      const text = line.slice(1).replace(/\r$/, '')
      if (/[\r\n]/u.test(text)) return
      const kind = marker === '-' ? 'removed' : marker === '+' ? 'added' : 'context'
      rows.push({
        text,
        ending: line.endsWith('\r') ? '\r\n' : '\n',
        kind,
        number: kind === 'removed' ? oldLine : newLine,
        label: kind === 'removed' ? t('Removed:') : kind === 'added' ? t('Added:') : undefined,
        hunkStart: index === 0,
        spans: []
      })
      if (kind !== 'added') oldLine++
      if (kind !== 'removed') newLine++
    }
  }
  return rows.length ? { rows, notices } : undefined
}

/** Shared unified-patch presentation. Callers retain loading, errors and mutation ownership. */
export function DiffViewer({
  name,
  patch,
  language,
  unavailable,
  defaultOpen = false
}: DiffViewerProps): React.JSX.Element {
  const { t } = useTranslation()
  const parsed = useMemo(() => {
    if (!patch || patch.length > 128 * 1024) return undefined
    try {
      // parsePatch normalizes zero-length ranges to the next line; do not offset them again.
      const files = parsePatch(patch)
      // A viewer represents exactly one file; never silently discard additional files or bad input.
      return files.length === 1 && files[0].hunks.length ? files[0] : undefined
    } catch {
      return undefined
    }
  }, [patch])
  const lines = parsed?.hunks.flatMap((hunk) => hunk.lines)
  const added = lines?.filter((line) => line.startsWith('+')).length ?? 0
  const removed = lines?.filter((line) => line.startsWith('-')).length ?? 0
  const [open, setOpen] = useState(defaultOpen)
  const comparison = useMemo(
    () => (open && parsed ? projectPatch(parsed, t) : undefined),
    [open, parsed, t]
  )
  const resolvedLanguage = language ?? name.split('.').pop()?.toLowerCase() ?? 'text'
  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group/diff mt-3 min-w-0 overflow-hidden bg-background"
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded px-2 py-2 hover:bg-muted active:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <ChevronDown
          aria-hidden="true"
          className="size-4 shrink-0 -rotate-90 group-open/diff:rotate-0"
        />
        <FileCode2 aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 break-all text-[13px] font-medium">{name}</span>
        {parsed ? (
          <span className="flex shrink-0 gap-2 font-mono text-[13px] tabular-nums">
            <span className="text-diff-added-foreground">
              <span className="sr-only">{t('Added:')} </span>+{added}
            </span>
            <span className="text-diff-removed-foreground">
              <span className="sr-only">{t('Removed:')} </span>−{removed}
            </span>
          </span>
        ) : null}
      </summary>
      {open && (
        <div role="region" aria-label={name}>
          {comparison ? (
            <SourceDiffViewer
              documentId={name}
              comparison={comparison}
              language={resolvedLanguage}
              label={name}
              fixedColumns
              fallback={<pre className="max-h-[55vh] overflow-auto whitespace-pre">{patch}</pre>}
              className="h-auto rounded-none bg-background aria-busy:h-[55vh] [&_.cm-scroller]:max-h-[55vh] [&_.cm-gutters]:bg-background!"
            />
          ) : patch ? (
            <pre tabIndex={0} className="m-0 overflow-x-auto p-3 whitespace-pre">
              {patch}
            </pre>
          ) : (
            <div className="px-3 py-3 font-sans text-muted-foreground">{unavailable}</div>
          )}
        </div>
      )}
    </details>
  )
}
