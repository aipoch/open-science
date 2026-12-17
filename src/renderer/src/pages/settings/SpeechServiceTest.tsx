import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import type { SpeechMutation, SpeechTestResult } from '../../../../shared/speech-model-settings'
import { SpeechPreviewAudio } from './SpeechPreviewAudio'

type Failure = Extract<SpeechTestResult, { ok: false }>['code']
export function useSpeechPreview(draft: Extract<SpeechMutation, { kind: 'save' }> | undefined): {
  renderPreview: (choiceId: string) => React.JSX.Element
  clearPreview: () => void
} {
  const { t } = useTranslation()
  const [preview, setPreview] = useState<{ id: string; url?: string; error?: Failure }>()
  const request = useRef<string | undefined>(undefined)
  const audio = useRef<HTMLAudioElement>(null)
  const url = useRef<string | undefined>(undefined)
  const reset = (): void => {
    const id = request.current
    request.current = undefined
    if (id) void window.api.settings.cancelSpeechTest(id).catch(() => {})
    audio.current?.pause()
    if (url.current) URL.revokeObjectURL(url.current)
    url.current = undefined
  }
  useEffect(() => reset, [])
  const clearPreview = (): void => {
    reset()
    setPreview(undefined)
  }
  const test = async (id: string): Promise<void> => {
    if (request.current || !draft) return
    const { service, key, revision } = draft
    reset()
    const requestId = crypto.randomUUID()
    request.current = requestId
    setPreview({ id })
    try {
      const result = await window.api.settings.testSpeechModel({
        requestId,
        service,
        key,
        revision,
        choiceId: id
      })
      if (request.current !== requestId) return
      if (!result.ok) {
        setPreview({ id, error: result.code })
        return
      }
      const bytes = Uint8Array.from(atob(result.wav), (c) => c.charCodeAt(0))
      url.current = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }))
      setPreview({ id, url: url.current })
    } catch {
      if (request.current === requestId) setPreview({ id, error: 'service' })
    } finally {
      if (request.current === requestId) request.current = undefined
    }
  }
  const errors: Record<Failure, string> = {
    configuration: t(
      'Check the service name, URL, API key and model, voice and language combinations.'
    ),
    credentials: t('Check the speech service and API key in Settings.'),
    service: t(
      'Speech synthesis failed. Check the service before retrying. Retries may incur charges.'
    ),
    audio: t('The speech service did not return usable WAV audio.'),
    cancelled: t('Cancelled'),
    busy: t('A preview is already in progress.'),
    stale: t('Could not update speech settings. Reopen the page and check the service.')
  }
  const renderPreview = (id: string): React.JSX.Element => {
    const selected = preview?.id === id ? preview : undefined
    const busy = !!preview && !preview.url && !preview.error
    return (
      <div data-slot="speech-preview" className="min-w-0 space-y-2">
        <div className="grid min-h-9 min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-2">
          {selected && busy ? (
            <Button type="button" size="sm" variant="outline" onClick={clearPreview}>
              {t('Cancel')}
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || !draft}
              onClick={() => void test(id)}
            >
              {t('Test voice')}
            </Button>
          )}
          {selected?.url && (
            <SpeechPreviewAudio key={selected.url} audio={audio} url={selected.url} />
          )}
        </div>
        {selected?.error && (
          <Alert
            className="w-full"
            level="warning"
            variant="inline"
            role="alert"
            description={errors[selected.error]}
          />
        )}
      </div>
    )
  }
  return { renderPreview, clearPreview }
}
