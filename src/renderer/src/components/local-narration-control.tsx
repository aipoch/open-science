import { localModelErrorDescription } from '@/lib/local-model-error'
import { isDesktopRenderer } from '@/lib/interface-scale'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  narrationStatus,
  useVoiceModelSnapshot,
  type VoiceCapability
} from '@/hooks/useVoiceModelSnapshot'
import { AudioLines, Download, Trash2 } from 'lucide-react'
import type { DictationLanguage } from '../../../shared/local-models'
import { localModelDownloadProgress } from '../../../shared/local-models'
import {
  DictationLanguageSelect,
  InstalledDictationLanguageSelect
} from './dictation-language-select'
import { readDictationLanguage } from '../lib/dictation-language'
import { Button } from './ui/button'
import { Alert } from '@/components/ui/alert'
import { DownloadProgressLine } from './DownloadProgressLine'

const size = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MiB`

export function LocalNarrationControl({
  capability = 'research-narration',
  row,
  baseReady = false,
  focusOnOpen = false
}: {
  capability?: VoiceCapability
  row?: { label: string; description?: string }
  baseReady?: boolean
  focusOnOpen?: boolean
} = {}): React.JSX.Element | null {
  const { t } = useTranslation()
  const narration = capability === 'research-narration' || capability === 'kokoro-zh'
  const extension = capability === 'speech-recognition-whisper'
  const showDictationExtension = capability === 'speech-recognition' && isDesktopRenderer()
  const [selected, setSelected] = useState<DictationLanguage>(() => {
    if (!extension) return 'fr'
    return readDictationLanguage() === 'es' ? 'es' : 'fr'
  })
  const { snapshot, failed, pending, run } = useVoiceModelSnapshot(capability)
  const control = useRef<HTMLDivElement>(null)
  const loaded = !!snapshot || failed
  useEffect(() => {
    const target = control.current
    if (!focusOnOpen || !loaded || !target) return
    const panel = target.closest('[data-slot="local-model-card"]')?.parentElement
    if (!panel) return
    // PDF and OCR cards above this one can expand after the initial scroll.
    // Keep the focused card visible only until the user takes over navigation.
    const observer = new ResizeObserver(() => {
      if (document.activeElement === target) target.scrollIntoView({ block: 'nearest' })
    })
    const events = new AbortController()
    const frame = requestAnimationFrame(() => {
      target.focus({ preventScroll: true })
      target.scrollIntoView({ block: 'center' })
      observer.observe(panel)
    })
    const stop = (): void => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      events.abort()
    }
    target.addEventListener('blur', stop, { signal: events.signal })
    for (const type of ['wheel', 'pointerdown', 'keydown'])
      document.addEventListener(type, stop, { capture: true, passive: true, signal: events.signal })
    return stop
  }, [focusOnOpen, loaded])
  const chooseInstallLanguage =
    extension &&
    !snapshot?.installedRevision &&
    ((snapshot?.availability === 'notInstalled' && !snapshot.error) ||
      (snapshot?.installAttemptId &&
        snapshot.availability === 'error' &&
        snapshot.error !== 'incompatible'))
  const installed = snapshot?.availability === 'ready'
  const installing = snapshot?.availability === 'installing'
  const uninstallOnly = installed && !snapshot.error && !snapshot.updateAvailable
  if (!narration && !snapshot) return null
  if (snapshot && !snapshot.recommendedRevision && !narration) {
    return (
      <>
        {snapshot.hasFiles && (
          <div className="flex items-center justify-between gap-2">
            <span>{extension ? t('French and Spanish') : t('Offline voice input')}</span>
            <Button
              size="sm"
              variant="outline"
              disabled={pending || snapshot.inUse || snapshot.error === 'incompatible'}
              onClick={() => void run('remove')}
            >
              {t('Remove')}
            </Button>
          </div>
        )}
        {(failed || snapshot.error) && (
          <Alert
            level="warning"
            variant="inline"
            description={localModelErrorDescription(t, failed ? undefined : snapshot.error)}
          />
        )}
        {showDictationExtension && (
          <LocalNarrationControl capability="speech-recognition-whisper" />
        )}
      </>
    )
  }
  if (extension && !baseReady && !snapshot?.hasFiles && !installing) return null
  const label =
    row?.label ??
    (capability === 'speech-recognition'
      ? t('Offline voice input')
      : extension
        ? installed || installing
          ? t('French and Spanish')
          : t('Dictation language')
        : t('Local speech model (Kokoro)'))
  return (
    <div
      ref={control}
      tabIndex={focusOnOpen ? -1 : undefined}
      role={row ? 'group' : undefined}
      aria-label={row?.label}
      data-slot={row ? 'local-narration-row' : extension ? undefined : 'local-model-card'}
      className={
        row
          ? 'space-y-2 py-3 focus-visible:-outline-offset-2'
          : extension
            ? 'space-y-2 border-t border-border pt-3'
            : 'space-y-3 rounded-xl border border-border bg-card p-4'
      }
    >
      <div
        className={`flex min-w-0 flex-wrap justify-between gap-3 ${row ? 'items-center' : 'items-start'}`}
      >
        <div className={row ? 'min-w-0 flex-1 basis-44' : 'min-w-0 flex-1'}>
          <div className="flex flex-wrap items-center gap-2">
            {!row && !extension && (
              <AudioLines className="size-5 shrink-0 text-primary" aria-hidden="true" />
            )}
            <span className="text-sm font-semibold">{label}</span>
            {chooseInstallLanguage && (
              <DictationLanguageSelect value={selected} onChange={setSelected} disabled={pending} />
            )}
            {(narration || (snapshot && (!extension || installed))) && (
              <span
                role="status"
                className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground"
              >
                {narration
                  ? narrationStatus(t, snapshot, failed).label
                  : installing
                    ? t('Downloading…')
                    : installed
                      ? t('Installed')
                      : t('Not installed')}
              </span>
            )}
          </div>
          {row?.description && (
            <p className="mt-1 text-xs text-muted-foreground">{row.description}</p>
          )}
        </div>
        <div
          className={`ml-auto flex items-center gap-2 text-xs text-muted-foreground ${row ? 'max-w-full flex-wrap justify-end' : 'shrink-0'}`}
        >
          {snapshot?.recommendedRevision &&
            (narration ||
              (installing
                ? snapshot.downloadBytes > 0
                : !snapshot.hasFiles ||
                  (installed && !snapshot.updateAvailable && !snapshot.error))) && (
              <span>{size(installed ? snapshot.installedBytes : snapshot.downloadBytes)}</span>
            )}
          {!installing &&
            snapshot?.recommendedRevision &&
            snapshot.hasFiles &&
            !uninstallOnly &&
            snapshot.error !== 'incompatible' && (
              <Button
                size="sm"
                variant="ghost"
                disabled={pending || snapshot.inUse}
                onClick={() => void run('remove')}
              >
                {installed ? t('Uninstall') : t('Remove')}
              </Button>
            )}
          {snapshot && !snapshot.recommendedRevision ? (
            snapshot.hasFiles && (
              <Button
                size="sm"
                variant="outline"
                disabled={pending || snapshot.inUse || snapshot.error === 'incompatible'}
                onClick={() => void run('remove')}
              >
                {t('Remove')}
              </Button>
            )
          ) : installing ? (
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => void run('cancel')}
            >
              {t('Cancel download')}
            </Button>
          ) : uninstallOnly ? (
            <Button
              size="sm"
              variant="outline"
              disabled={pending || snapshot.inUse}
              onClick={() => void run('remove')}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              {t('Uninstall')}
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={
                pending ||
                !snapshot ||
                (extension && !baseReady) ||
                failed ||
                snapshot.error === 'incompatible' ||
                snapshot.inUse
              }
              onClick={() => void run('install', chooseInstallLanguage ? selected : undefined)}
            >
              <Download className="size-4" aria-hidden="true" />
              {snapshot?.error
                ? t('Retry')
                : snapshot?.updateAvailable
                  ? t('Update')
                  : extension
                    ? t('Install French and Spanish')
                    : t('Install')}
            </Button>
          )}
        </div>
      </div>
      {extension && baseReady && (
        <InstalledDictationLanguageSelect
          disabled={pending}
          extensionReady={installed && !snapshot.error && !snapshot.updateAvailable}
        />
      )}
      {installing && snapshot && (
        <div className={row ? undefined : 'border-t border-border pt-4'}>
          <DownloadProgressLine compact={!!row} progress={localModelDownloadProgress(snapshot)} />
        </div>
      )}
      {capability === 'speech-recognition' && (
        <>
          <p className="text-xs text-muted-foreground">
            {t('Mandarin, English, Cantonese, Japanese and Korean')}
          </p>
          {showDictationExtension && (
            <LocalNarrationControl
              capability="speech-recognition-whisper"
              baseReady={installed && !snapshot?.updateAvailable && !snapshot?.error}
            />
          )}
        </>
      )}
      {narration && !row && (
        <p className="border-t border-border pt-4 text-sm text-muted-foreground">
          {t('Installing the local model does not change the selected voice.')}
        </p>
      )}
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
