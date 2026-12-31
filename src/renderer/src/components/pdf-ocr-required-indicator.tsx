import type { LocalModelSnapshot } from '../../../shared/local-models'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { TriangleAlert } from 'lucide-react'
import { Alert } from './ui/alert'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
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

  const installDescription = t('Install OCR component to recognize image-only PDFs.')
  const openOcrSettings = (): void => useSettingsStore.getState().openSettingsToLocalOcr()
  if (display === 'notice') {
    return (
      <Alert
        role="status"
        variant="inline"
        level="warning"
        className={cn('rounded-lg bg-status-warning-surface/40 px-2.5 py-2', className)}
        title={t('OCR required')}
        description={installDescription}
        actions={{ primary: { label: t('Install now'), onClick: openOcrSettings } }}
      />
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
          onClick={openOcrSettings}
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
