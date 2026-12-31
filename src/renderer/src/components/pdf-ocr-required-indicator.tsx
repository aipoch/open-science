import type { LocalModelSnapshot } from '../../../shared/local-models'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Download, ScanText, TriangleAlert } from 'lucide-react'
import { Alert } from './ui/alert'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import { Button } from './ui/button'
import { cn } from '@/lib/utils'
import { useSettingsStore } from '@/stores/settings-store'

export function PdfOcrRequiredIndicator({
  required,
  className,
  display = 'icon'
}: {
  required: boolean
  className?: string
  display?: 'icon' | 'notice'
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const [ocrReady, setOcrReady] = useState<boolean>()

  useEffect(() => {
    if (!required) return
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async (): Promise<void> => {
      try {
        const snapshot: LocalModelSnapshot = await window.api.localModels.getSnapshot('ocr')
        const selectedLanguagesInstalled =
          !snapshot.ocrLanguages ||
          snapshot.ocrLanguages
            .filter((language) => language.selected)
            .every((language) => language.installed)
        if (live) setOcrReady(snapshot.availability === 'ready' && selectedLanguagesInstalled)
      } catch {
        if (live) setOcrReady(undefined)
      }
      if (live) timer = setTimeout(() => void poll(), 2500)
    }
    void poll()
    return () => {
      live = false
      if (timer) clearTimeout(timer)
    }
  }, [required])

  if (!required || ocrReady !== false) return null

  const installDescription = t(
    'Install the local OCR component to extract and recognize text from scanned documents.'
  )
  if (display === 'notice') {
    return (
      <Alert
        variant="card"
        level="warning"
        shadow={false}
        className={cn('box-border w-full rounded-xl border border-border bg-card p-0', className)}
      >
        <div
          role="status"
          aria-label={`${t('OCR required')}: ${installDescription}`}
          data-slot="pdf-ocr-required-notice"
          className="flex min-w-0 items-center justify-between gap-3 px-3 py-3 text-left"
        >
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-status-warning-foreground/20 bg-status-warning-surface/70 text-status-warning-foreground dark:border-status-warning-dark-foreground/25 dark:bg-status-warning-dark-surface/60 dark:text-status-warning-dark-foreground">
              <ScanText className="size-[18px]" strokeWidth={1.8} aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-sm leading-tight font-semibold text-foreground">
                  {t('OCR required')}
                </span>
                <span className="inline-flex shrink-0 items-center rounded bg-status-warning-surface/80 px-1.5 py-0.5 text-[11px] leading-tight font-medium text-status-warning-foreground dark:bg-status-warning-dark-surface/70 dark:text-status-warning-dark-foreground">
                  {t('Image-only PDF')}
                </span>
              </div>
              <p className="mt-0.5 text-[13px] leading-snug text-muted-foreground">
                {installDescription}
              </p>
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            className="h-8 shrink-0 gap-1.5 rounded-lg px-3.5 shadow-sm"
            onClick={() => useSettingsStore.getState().openSettingsToLocalOcr()}
          >
            <Download className="size-3.5" strokeWidth={2} aria-hidden="true" />
            {t('Install now')}
          </Button>
        </div>
      </Alert>
    )
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={cn(
            'inline-flex size-6 shrink-0 items-center justify-center rounded-md text-status-warning-foreground transition-colors hover:bg-status-warning-surface focus-visible:keyboard-focus',
            className
          )}
          aria-label={`${installDescription} ${t('Install now')}`}
          onClick={() => useSettingsStore.getState().openSettingsToLocalOcr()}
        >
          <TriangleAlert className="size-3.5" strokeWidth={2} aria-hidden="true" />
        </button>
      </TooltipTrigger>
      <TooltipContent>
        {t('OCR required')} · {installDescription} {t('Install now')}
      </TooltipContent>
    </Tooltip>
  )
}
