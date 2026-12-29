import { useState } from 'react'
import { SourceReader } from '@/components/source-editor/SourceSurface'
import { useTranslation } from 'react-i18next'
import { notebookExecutionContextSchema } from '@aipoch/reproducibility/execution-context'

export const ExecutionContextDetails = ({
  value
}: {
  value: unknown
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const context = notebookExecutionContextSchema.safeParse(value)
  if (!context.success) return null
  return (
    <details
      onToggle={(event) => setExpanded(event.currentTarget.open)}
      className="border-b border-border-300/60 pb-3 text-xs"
    >
      <summary className="cursor-pointer font-medium text-text-200">
        {t('Execution context')}
      </summary>
      <p className="mt-2 text-text-300">
        {t('Recorded for diagnostics; random generator states are not restored.')}
      </p>
      {expanded && (
        <SourceReader
          documentId="ExecutionContextDetails"
          language="json"
          className="mt-2 h-auto max-h-64 text-xs [&_.cm-scroller]:max-h-64"
          value={JSON.stringify(context.data, null, 2)}
          contentAttributes={{ 'aria-label': t('Execution context') }}
        />
      )}
    </details>
  )
}
