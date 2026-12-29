import { VisibleSource } from '@/components/source-editor/VisibleSource'
import { memo, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { NotebookProcessObservation } from '../../../../shared/notebook-process-monitor'
import { kernelCodeLanguage } from './notebook-cell-utils'

// Mounted only for expanded kernels. Primitive props keep metric polls from re-rendering code.
export const ComputeCellPreview = memo(function ComputeCellPreview({
  code,
  kind,
  truncated
}: {
  code: string
  kind: NotebookProcessObservation['kind']
  truncated: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const lines = useMemo(() => code.split('\n'), [code])
  const language = kernelCodeLanguage(kind)
  const highlightEnabled = code.length <= 8000 && lines.length <= 200
  return (
    <div className="mb-4 overflow-hidden rounded-lg border border-border bg-card">
      <header className="flex items-center justify-between border-b border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        <h3 className="font-medium">{t('Last cell')}</h3>
        <span className="font-mono">
          {kind === 'repl' ? t('JavaScript REPL') : kind === 'shell' ? t('Shell') : kind}
        </span>
      </header>
      <VisibleSource
        documentId={kind}
        value={code}
        label={t('Last cell')}
        maxHeight={256}
        language={highlightEnabled ? language : 'text'}
      >
        <div
          tabIndex={0}
          role="region"
          aria-label={t('Last cell')}
          className="max-h-64 overflow-auto overscroll-contain focus-visible:keyboard-focus"
        >
          <div className="flex min-w-full w-max py-3 font-mono text-xs leading-5">
            <pre
              aria-hidden="true"
              className="sticky left-0 shrink-0 select-none border-r border-border bg-card px-3 text-right text-muted-foreground"
            >
              {lines.map((_, index) => index + 1).join('\n')}
            </pre>
            <pre className="px-4">
              <code>{code}</code>
            </pre>
          </div>
        </div>
      </VisibleSource>
      {truncated && (
        <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
          {t('Preview limited to the first 32,000 characters.')}
        </p>
      )}
    </div>
  )
})
