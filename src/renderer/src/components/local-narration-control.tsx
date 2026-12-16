import { localModelErrorDescription } from '@/lib/local-model-error'
import { isDesktopRenderer } from '@/lib/interface-scale'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AudioLines, Download, Trash2 } from 'lucide-react'
import type { DictationLanguage, LocalModelSnapshot } from '../../../shared/local-models'
import { localModelDownloadProgress } from '../../../shared/local-models'
import {
  DictationLanguageSelect,
  InstalledDictationLanguageSelect
} from './dictation-language-select'
import {
  beginDictationInstall,
  forgetDictationInstall,
  observeDictationInstall,
  pendingDictationInstallId,
  readDictationLanguage,
  rememberDictationLanguage
} from '../lib/dictation-language'
import { Button } from './ui/button'
import { Alert } from '@/components/ui/alert'
import { DownloadProgressLine } from './DownloadProgressLine'

const size = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MiB`

export function LocalNarrationControl({
  capability = 'research-narration',
  baseReady = false
}: {
  capability?: 'research-narration' | 'speech-recognition' | 'speech-recognition-whisper'
  baseReady?: boolean
} = {}): React.JSX.Element | null {
  const { t } = useTranslation()
  const extension = capability === 'speech-recognition-whisper'
  const showDictationExtension = capability === 'speech-recognition' && isDesktopRenderer()
  const [selected, setSelected] = useState<DictationLanguage>(() => {
    if (!extension) return 'fr'
    return readDictationLanguage() === 'es' ? 'es' : 'fr'
  })
  const [snapshot, setSnapshot] = useState<LocalModelSnapshot>()
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState(false)
  const mutationRevision = useRef(0)
  const mutationPending = useRef(false)
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async (): Promise<void> => {
      let installing = false
      const revision = mutationRevision.current
      try {
        const observedId = extension ? pendingDictationInstallId() : undefined
        const next = await window.api.localModels.getSnapshot(capability)
        installing = next.availability === 'installing'
        if (live && !mutationPending.current && revision === mutationRevision.current) {
          if (extension) observeDictationInstall(next, observedId)
          setSnapshot(next)
          setFailed(false)
        }
        if (!next.recommendedRevision && !next.hasFiles && !next.error) return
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
  }, [capability, extension])
  const chooseInstallLanguage =
    extension &&
    !snapshot?.installedRevision &&
    ((snapshot?.availability === 'notInstalled' && !snapshot.error) ||
      (snapshot?.installAttemptId &&
        snapshot.availability === 'error' &&
        snapshot.error !== 'incompatible'))
  const run = async (action: 'install' | 'cancel' | 'remove'): Promise<void> => {
    if (mutationPending.current) return
    mutationPending.current = true
    mutationRevision.current += 1
    setPending(true)
    let attemptId: string | undefined
    try {
      if (action === 'install' && chooseInstallLanguage) attemptId = beginDictationInstall(selected)
      const observedId = extension ? pendingDictationInstallId() : undefined
      const next = attemptId
        ? await window.api.localModels.install(capability, attemptId)
        : await window.api.localModels[action](capability)
      if (extension) observeDictationInstall(next, observedId)
      if (extension && action === 'remove' && !next.hasFiles) rememberDictationLanguage('auto')
      setSnapshot(next)
      setFailed(false)
    } catch {
      if (attemptId) forgetDictationInstall(attemptId)
      setFailed(true)
    } finally {
      mutationRevision.current += 1
      mutationPending.current = false
      setPending(false)
    }
  }
  const installed = snapshot?.availability === 'ready'
  const installing = snapshot?.availability === 'installing'
  const uninstallOnly = installed && !snapshot.error && !snapshot.updateAvailable
  if (capability !== 'research-narration' && !snapshot) return null
  if (snapshot && !snapshot.recommendedRevision) {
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
  return (
    <div
      data-slot={extension ? undefined : 'local-model-card'}
      className={
        extension
          ? 'space-y-2 border-t border-border pt-3'
          : 'space-y-3 rounded-xl border border-border bg-card p-4'
      }
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          {!extension && <AudioLines className="size-5 shrink-0 text-primary" aria-hidden="true" />}
          <span className="text-sm font-semibold">
            {capability === 'speech-recognition'
              ? t('Offline voice input')
              : extension
                ? installed || installing
                  ? t('French and Spanish')
                  : t('Dictation language')
                : t('Research narration')}
          </span>
          {chooseInstallLanguage && (
            <DictationLanguageSelect value={selected} onChange={setSelected} disabled={pending} />
          )}
          {snapshot && (!extension || installed) && (
            <span
              role="status"
              className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground"
            >
              {installing ? t('Downloading…') : installed ? t('Installed') : t('Not installed')}
            </span>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          {snapshot &&
            (capability === 'research-narration' ||
              (installing
                ? snapshot.downloadBytes > 0
                : !snapshot.hasFiles ||
                  (installed && !snapshot.updateAvailable && !snapshot.error))) && (
              <span>{size(installed ? snapshot.installedBytes : snapshot.downloadBytes)}</span>
            )}
          {!installing &&
            capability !== 'research-narration' &&
            snapshot?.hasFiles &&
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
          {installing ? (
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
              onClick={() => void run('install')}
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
        <div className="border-t border-border pt-4">
          <DownloadProgressLine progress={localModelDownloadProgress(snapshot)} />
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
      {capability === 'research-narration' && (
        <p className="border-t border-border pt-4 text-sm text-muted-foreground">
          {t('English narration. Downloads the speech engine and model only when installed.')}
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
