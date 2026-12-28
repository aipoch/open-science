import { Check, ChevronDown, Copy, TriangleAlert } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import type { ProvenanceReadFailure } from '../../../../shared/provenance-read-result'

export const ProvenanceLoadNotice = ({
  failure,
  diagnostics,
  versionNumber,
  contentFailure,
  onRetry
}: {
  failure: ProvenanceReadFailure
  diagnostics: string
  versionNumber?: number
  contentFailure?: 'missing' | 'checksum-mismatch'
  onRetry?: () => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const diagnosticsId = useId()
  const [showDiagnostics, setShowDiagnostics] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex w-full min-w-0 flex-col gap-5 p-4">
      <Alert
        role="alert"
        level={
          contentFailure === 'missing'
            ? 'warning'
            : failure.kind === 'integrity-failed'
              ? 'error'
              : 'warning'
        }
        icon={TriangleAlert}
        title={
          contentFailure
            ? t('Artifact content is unavailable for v{{version}}', { version: versionNumber })
            : failure.kind === 'integrity-failed'
              ? versionNumber === undefined
                ? t('Provenance integrity error')
                : t('Record validation failed for v{{version}}', { version: versionNumber })
              : t('Provenance could not be loaded')
        }
        description={
          <>
            <div>{failure.message}</div>
            {contentFailure ? (
              <p>
                {t(
                  'Restore the original file or publish a new version. Script generation requires verified artifact content; this does not mean the execution records are invalid.'
                )}
              </p>
            ) : failure.kind === 'integrity-failed' ? (
              <p>
                {t(
                  'Keep this version and its diagnostics for investigation. Do not use its records to generate a script.'
                )}
              </p>
            ) : undefined}
          </>
        }
        actions={{
          primary: onRetry ? { label: t('Retry'), onClick: onRetry } : undefined,
          extra: (
            <Button
              variant="link"
              size="sm"
              className="focus-visible:transition-none"
              aria-expanded={showDiagnostics}
              aria-controls={diagnosticsId}
              onClick={() => setShowDiagnostics((shown) => !shown)}
            >
              <ChevronDown
                className={showDiagnostics ? 'size-3.5' : 'size-3.5 -rotate-90'}
                aria-hidden="true"
              />
              {showDiagnostics ? t('Hide diagnostics') : t('View diagnostics')}
            </Button>
          )
        }}
        footer={
          <div
            id={diagnosticsId}
            hidden={!showDiagnostics}
            className="min-w-0 space-y-2 rounded-lg bg-alert-diagnostic p-3"
          >
            {showDiagnostics ? (
              <Button
                aria-live="polite"
                aria-atomic="true"
                variant="outline"
                size="sm"
                className="ml-auto focus-visible:transition-none"
                onClick={() => {
                  setCopyFailed(false)
                  setCopied(false)
                  void Promise.resolve()
                    .then(() => navigator.clipboard.writeText(diagnostics))
                    .then(() => setCopied(true))
                    .catch(() => setCopyFailed(true))
                }}
              >
                <span key={String(copied)} className="button-feedback">
                  {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                  <span>{copied ? t('Copied') : t('Copy diagnostics')}</span>
                </span>
              </Button>
            ) : null}
            <pre
              tabIndex={0}
              aria-label={t('View diagnostics')}
              className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-sm text-xs leading-5 text-muted-foreground select-text focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              {diagnostics}
            </pre>
            {copyFailed ? (
              <p className="text-sm text-danger-000" role="alert">
                {t('Could not copy diagnostics. Select and copy the text above.')}
              </p>
            ) : null}
          </div>
        }
      />
    </div>
  )
}
