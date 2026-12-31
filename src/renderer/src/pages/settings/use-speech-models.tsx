import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { speechLanguageSchema } from '@aipoch/speech/contracts'
import { filmLanguageName } from '@/lib/film-language'
import { speechSettingsAvailable } from '@/lib/session-package-capabilities'
import { Alert } from '@/components/ui/alert'
import {
  speechLabel,
  supportsSpeechModel,
  type SpeechMutation,
  type SpeechSnapshot
} from '../../../../shared/speech-model-settings'

export function useSpeechModels(refresh = true): {
  available: boolean
  externalAvailable: boolean
  snapshot?: SpeechSnapshot
  notice: React.JSX.Element | null
  busy: boolean
  run: (request?: SpeechMutation) => Promise<boolean>
  label: string
  choiceLabel: typeof speechLabel
} {
  const { t } = useTranslation()
  const available = speechSettingsAvailable()
  const [snapshot, setSnapshot] = useState<SpeechSnapshot>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const generation = useRef(0)
  const run = useCallback(
    async (request?: SpeechMutation): Promise<boolean> => {
      if (!available || pending.current) return false
      const version = ++generation.current
      if (request) {
        pending.current = true
        setBusy(true)
      }
      try {
        const next = await (request
          ? window.api.settings.updateSpeechModels(request)
          : window.api.settings.getSpeechModels())
        if (version !== generation.current) return false
        setSnapshot(next)
        setError(false)
        return true
      } catch {
        if (version === generation.current) setError(true)
        return false
      } finally {
        if (request) {
          pending.current = false
          if (version === generation.current) setBusy(false)
        }
      }
    },
    [available]
  )
  useEffect(() => {
    const reload = (): void => {
      void run()
    }
    reload()
    if (refresh) window.addEventListener('focus', reload)
    return () => {
      generation.current += 1
      window.removeEventListener('focus', reload)
    }
  }, [run, refresh])
  const choiceLabel: typeof speechLabel = (service, choice) =>
    [speechLabel(service, choice), filmLanguageName(choice.language, t)].join(' · ')
  const binding = snapshot?.defaultBinding
  const selected = snapshot?.services.find((s) => s.id === binding?.serviceId)
  const choice = selected?.choices.find((c) => c.id === binding?.choiceId)
  const externalAvailable =
    !!selected?.configured &&
    !!choice &&
    supportsSpeechModel(selected, choice.modelId) &&
    speechLanguageSchema.safeParse(choice.language).success
  const label = !snapshot
    ? error
      ? t('Unavailable')
      : t('Loading…')
    : !binding
      ? snapshot.defaultLocalLanguage === 'unavailable'
        ? t('Unavailable')
        : `${t('Local Kokoro')} · ${filmLanguageName(snapshot.defaultLocalLanguage ?? 'en', t)}`
      : externalAvailable
        ? choiceLabel(selected, choice)
        : t('Unavailable')
  const notice = error ? (
    <Alert
      level="warning"
      variant="inline"
      role="alert"
      description={t('Could not update speech settings. Reopen the page and check the service.')}
    />
  ) : null
  return { available, externalAvailable, snapshot, notice, busy, run, label, choiceLabel }
}
