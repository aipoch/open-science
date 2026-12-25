import { useEffect, useState } from 'react'
import { Alert } from '@/components/ui/alert'
import { Globe2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { SourcePreviewLoadState } from '../../../../../shared/source-preview'
const getFailureCode = (
  state: Extract<SourcePreviewLoadState, { phase: 'failed' }>
): string | undefined => {
  if (state.errorDescription && /^ERR_[A-Z0-9_]{1,80}$/u.test(state.errorDescription)) {
    return `${state.errorDescription}${state.errorCode === undefined ? '' : ` (${state.errorCode})`}`
  }
  return state.errorCode === undefined ? undefined : String(state.errorCode)
}

const getFailureDescription = (
  state: Extract<SourcePreviewLoadState, { phase: 'failed' }>,
  t: ReturnType<typeof useTranslation>['t']
): string => {
  if (state.errorDescription === 'ERR_BROWSER_UNAVAILABLE')
    return t('Could not start Chrome, Edge or Chromium on the host. Check the installation.')
  switch (state.failure) {
    case 'navigation-blocked':
      return t('The link leads to an address that cannot be opened in the sidebar.')
    case 'process-gone':
      return t('The page preview stopped unexpectedly. Try opening it again.')
    case 'blocked':
      return t('A security policy blocked this page in the sidebar.')
    case 'certificate':
      return t('A secure connection to this source could not be established.')
    case 'network':
      switch (state.errorCode) {
        case -7:
        case -118:
          return t('The connection timed out. Try again later.')
        case -102:
          return t('The site refused the connection.')
        case -105:
          return t('The site address could not be resolved. Check the link and your connection.')
        case -106:
          return t('You are offline. Reconnect and try again.')
        default:
          return t('The source could not be reached.')
      }
  }
}

export const SourcePreviewSkeleton = (): React.JSX.Element => {
  const { t } = useTranslation()

  return (
    <div
      data-source-preview-skeleton=""
      role="status"
      aria-label={t('Loading preview…')}
      className="absolute inset-0 z-10 overflow-hidden bg-bg-000 px-5 py-6"
    >
      <div className="mx-auto flex w-full max-w-xl animate-pulse flex-col gap-4 motion-reduce:animate-none">
        <div className="h-5 w-3/5 rounded-sm bg-bg-300" />
        <div className="flex flex-col gap-2.5">
          <div className="h-3 w-full rounded-sm bg-bg-300" />
          <div className="h-3 w-11/12 rounded-sm bg-bg-300" />
          <div className="h-3 w-4/5 rounded-sm bg-bg-300" />
        </div>
        <div className="mt-2 h-32 w-full rounded-sm bg-bg-300" />
        <div className="flex flex-col gap-2.5">
          <div className="h-3 w-full rounded-sm bg-bg-300" />
          <div className="h-3 w-5/6 rounded-sm bg-bg-300" />
        </div>
      </div>
    </div>
  )
}

export function BrowserFailure({
  loadState,
  displayedUrl,
  retry
}: {
  loadState: Extract<SourcePreviewLoadState, { phase: 'failed' }>
  displayedUrl?: string
  retry: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div data-source-preview-error="" className="absolute inset-0 z-10 overflow-y-auto bg-bg-000">
      {/* Matching 40% offsets make the top gap 80% of the previous centered gap. */}
      <div
        data-source-preview-error-content=""
        className="absolute left-1/2 top-[40%] flex w-full -translate-x-1/2 -translate-y-[40%] justify-center px-5"
      >
        <Alert
          level="warning"
          icon={Globe2}
          role="alert"
          title={t('Could not load this source')}
          description={getFailureDescription(loadState, t)}
          diagnostics={{
            mode: 'disclosure',
            label: t('Diagnostics'),
            text: getFailureCode(loadState)
          }}
          actions={{
            primary: { label: t('Try again'), onClick: retry },
            secondary: displayedUrl
              ? {
                  label: t('Open source in browser'),
                  onClick: () => window.open(displayedUrl, '_blank', 'noreferrer')
                }
              : undefined
          }}
        />
      </div>
    </div>
  )
}

export function BrowserLoading({
  loading,
  initial
}: {
  loading: boolean
  initial: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const [progress, setProgress] = useState<number | null>(loading ? 0.08 : null)
  const [previous, setPrevious] = useState(loading)
  if (previous !== loading) {
    setPrevious(loading)
    setProgress(loading ? 0.08 : 1)
  }
  useEffect(() => {
    if (!loading) {
      const timer = window.setTimeout(() => setProgress(null), 250)
      return () => window.clearTimeout(timer)
    }
    let value = 0.08
    let timer: number
    const tick = (): void => {
      value = Math.min(0.9, value + Math.max(0.015, (0.9 - value) * 0.12))
      setProgress(value)
      if (value < 0.9) timer = window.setTimeout(tick, 350)
    }
    timer = window.setTimeout(tick, 350)
    return () => window.clearTimeout(timer)
  }, [loading])
  return progress === null ? null : (
    <>
      {loading && initial && <SourcePreviewSkeleton />}
      <div
        data-source-preview-progress=""
        role="progressbar"
        aria-label={t('Loading preview…')}
        className="absolute inset-x-0 top-0 z-20 h-0.5 overflow-hidden bg-primary/15 pointer-events-none"
      >
        <div
          data-source-preview-progress-fill=""
          className="h-full w-full origin-left bg-primary transition-transform duration-200 ease-out motion-reduce:transition-none"
          style={{ transform: `scaleX(${progress})` }}
        />
      </div>
    </>
  )
}
