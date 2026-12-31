import { localModelErrorDescription } from '@/lib/local-model-error'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Check, Download, ScanText, Trash2 } from 'lucide-react'
import { Checkbox } from 'radix-ui'
import type { LocalModelSnapshot } from '../../../shared/local-models'
import { localModelDownloadProgress } from '../../../shared/local-models'
import { Button } from './ui/button'
import { Alert } from '@/components/ui/alert'
import { DownloadProgressLine } from './DownloadProgressLine'
import { cn } from '@/lib/utils'

const size = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MiB`

const languageLabel = (
  code: NonNullable<LocalModelSnapshot['ocrLanguages']>[number]['code'],
  t: TFunction
): string => {
  switch (code) {
    case 'eng':
      return t('English', { context: 'language' })
    case 'chi_sim':
      return t('Simplified Chinese')
    case 'chi_tra':
      return t('Traditional Chinese')
    case 'deu':
      return t('German')
    case 'spa':
      return t('Spanish')
    case 'fra':
      return t('French')
    case 'jpn':
      return t('Japanese')
    case 'kor':
      return t('Korean')
    case 'rus':
      return t('Russian')
  }
}

export function LocalOcrControl({
  compact = false
}: {
  compact?: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const [snapshot, setSnapshot] = useState<LocalModelSnapshot>()
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState(false)
  const mutationRevision = useRef(0)
  const mutationPending = useRef(false)
  const [installedHere, setInstalledHere] = useState(false)
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async (): Promise<void> => {
      let installing = false
      const revision = mutationRevision.current
      try {
        const next = await window.api.localModels.getSnapshot('ocr')
        installing = next.availability === 'installing'
        if (live && !mutationPending.current && revision === mutationRevision.current) {
          setSnapshot(next)
          setFailed(false)
        }
      } catch {
        if (live && !mutationPending.current && revision === mutationRevision.current)
          setFailed(true)
      }
      if (live) timer = setTimeout(() => void poll(), installing ? 750 : 2500)
    }
    void poll()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [])
  const run = async (action: 'install' | 'cancel' | 'remove'): Promise<void> => {
    if (mutationPending.current) return
    mutationPending.current = true
    mutationRevision.current += 1
    setPending(true)
    try {
      setSnapshot(await window.api.localModels[action]('ocr'))
      setFailed(false)
      if (action === 'install') setInstalledHere(true)
    } catch {
      setFailed(true)
    } finally {
      mutationRevision.current += 1
      mutationPending.current = false
      setPending(false)
    }
  }
  const setLanguage = async (
    code: NonNullable<LocalModelSnapshot['ocrLanguages']>[number]['code'],
    selected: boolean
  ): Promise<void> => {
    if (!snapshot?.selectedOcrLanguages) return
    if (mutationPending.current) return
    mutationPending.current = true
    mutationRevision.current += 1
    setPending(true)
    try {
      const languages = selected
        ? [...snapshot.selectedOcrLanguages, code]
        : snapshot.selectedOcrLanguages.filter((value) => value !== code)
      setSnapshot(await window.api.localModels.setOcrLanguages(languages))
      setFailed(false)
    } catch {
      setFailed(true)
    } finally {
      mutationRevision.current += 1
      mutationPending.current = false
      setPending(false)
    }
  }
  const selectedLanguagesInstalled =
    !snapshot?.ocrLanguages ||
    snapshot.ocrLanguages
      .filter((language) => language.selected)
      .every((language) => language.installed)
  const selectedLanguageCount = snapshot?.ocrLanguages
    ? snapshot.ocrLanguages.filter((language) => language.selected).length
    : (snapshot?.selectedOcrLanguages?.length ?? 0)
  const installed = snapshot?.availability === 'ready' && selectedLanguagesInstalled
  const installing = snapshot?.availability === 'installing'
  if (compact && ((!snapshot && !failed) || (installed && !installedHere && !snapshot?.error)))
    return null
  return (
    <div
      data-slot="local-model-card"
      className={cn(
        compact ? 'space-y-2' : 'space-y-3 rounded-xl border border-border bg-card p-4'
      )}
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          {!compact && (
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
              <ScanText className="size-[18px]" strokeWidth={1.8} aria-hidden="true" />
            </span>
          )}
          {compact && <ScanText className="size-4 shrink-0" aria-hidden="true" />}
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="text-[15px] leading-tight font-semibold">
                {t('Text recognition (OCR)')}
              </span>
              {!compact && snapshot && (
                <span
                  role="status"
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] leading-tight font-medium',
                    installed
                      ? 'bg-status-success-surface text-status-success-foreground dark:bg-status-success-dark-surface dark:text-status-success-dark-foreground'
                      : 'bg-status-warning-surface text-status-warning-foreground dark:bg-status-warning-dark-surface dark:text-status-warning-dark-foreground'
                  )}
                >
                  <span
                    className={cn(
                      'size-1.5 rounded-full',
                      installed
                        ? 'bg-status-success-accent'
                        : 'bg-status-warning-foreground dark:bg-status-warning-dark-foreground'
                    )}
                    aria-hidden="true"
                  />
                  {installing ? t('Downloading…') : installed ? t('Installed') : t('Not installed')}
                </span>
              )}
            </div>
            {!compact && (
              <p className="mt-1 text-[13px] leading-snug text-muted-foreground">
                {t(
                  'Recognize scanned documents and image-only PDFs offline. Select language packs as needed.'
                )}
              </p>
            )}
          </div>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          {snapshot && !compact && (
            <span>{size(installed ? snapshot.installedBytes : snapshot.downloadBytes)}</span>
          )}
          {installing ? (
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => void run('cancel')}
            >
              {t('Cancel download')}
            </Button>
          ) : installed && !snapshot?.error && !snapshot?.updateAvailable ? (
            compact ? (
              <span role="status">{t('OCR installed. Read the PDF again.')}</span>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending || snapshot.inUse}
                  onClick={() => void run('remove')}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  {t('Uninstall')}
                </Button>
              </>
            )
          ) : (
            <Button
              size="sm"
              disabled={
                pending ||
                !snapshot ||
                failed ||
                snapshot.error === 'incompatible' ||
                snapshot.inUse
              }
              onClick={() => void run('install')}
            >
              <Download className="size-4" aria-hidden="true" />
              {snapshot?.error
                ? t('Retry')
                : snapshot?.updateAvailable
                  ? t('Update')
                  : t('Install')}
            </Button>
          )}
        </div>
      </div>
      {installing && snapshot && (
        <div className={compact ? undefined : 'border-t border-border pt-4'}>
          <DownloadProgressLine progress={localModelDownloadProgress(snapshot)} />
        </div>
      )}
      {!compact && snapshot?.ocrLanguages ? (
        <fieldset aria-busy={pending} className="space-y-2 border-t border-border pt-4">
          <legend className="sr-only">{t('Select recognition languages')}</legend>
          <div className="mb-2.5 flex items-center justify-between gap-3">
            <span className="text-xs font-medium text-foreground">
              {t('Select recognition languages')}
            </span>
            <span className="text-xs tabular-nums text-muted-foreground">
              {t('Selected OCR languages: {{count}}', { count: selectedLanguageCount })}
            </span>
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            {snapshot.ocrLanguages.map((language) => {
              const label = languageLabel(language.code, t)
              return (
                <Checkbox.Root
                  key={language.code}
                  checked={language.selected}
                  disabled={pending || language.code === 'eng'}
                  aria-label={label}
                  onCheckedChange={(checked) => {
                    if (checked !== 'indeterminate') void setLanguage(language.code, checked)
                  }}
                  className={cn(
                    'group flex min-h-10 items-center gap-2 rounded-lg border px-3 py-2 text-left text-[13px] outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50',
                    language.selected
                      ? 'border-primary bg-primary/10 font-medium text-primary dark:bg-primary/15'
                      : 'border-border bg-muted/40 text-foreground enabled:hover:bg-muted/70 dark:bg-background/40 dark:enabled:hover:bg-muted/60'
                  )}
                >
                  <span
                    className={cn(
                      'flex size-4 shrink-0 items-center justify-center rounded text-primary-foreground',
                      language.selected
                        ? 'bg-primary'
                        : 'border border-border bg-card text-foreground'
                    )}
                  >
                    <Checkbox.Indicator>
                      <Check className="size-3" aria-hidden="true" />
                    </Checkbox.Indicator>
                  </span>
                  <span>{label}</span>
                  {language.code === 'eng' ? (
                    <span className="ml-auto text-[11px] text-status-success-foreground dark:text-status-success-dark-foreground">
                      {t('Default')}
                    </span>
                  ) : null}
                </Checkbox.Root>
              )
            })}
          </div>
        </fieldset>
      ) : null}
      {failed || snapshot?.error ? (
        <Alert
          level="warning"
          variant="inline"
          description={localModelErrorDescription(t, failed ? undefined : snapshot?.error)}
        />
      ) : null}
    </div>
  )
}
