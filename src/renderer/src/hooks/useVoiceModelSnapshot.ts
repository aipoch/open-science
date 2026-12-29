import { useEffect, useRef, useState } from 'react'
import type { TFunction } from 'i18next'
import type { DictationLanguage, LocalModelSnapshot } from '../../../shared/local-models'
import {
  beginDictationInstall,
  forgetDictationInstall,
  observeDictationInstall,
  pendingDictationInstallId,
  rememberDictationLanguage
} from '../lib/dictation-language'

export type VoiceCapability =
  'research-narration' | 'kokoro-zh' | 'speech-recognition' | 'speech-recognition-whisper'

type NarrationStatus = { label: string; needsInstall?: boolean }

export function narrationStatus(
  t: TFunction,
  snapshot: LocalModelSnapshot | undefined,
  failed: boolean
): NarrationStatus {
  if (failed) return { label: t('Unavailable') }
  if (!snapshot) return { label: t('Checking…') }
  if (
    !snapshot.recommendedRevision ||
    snapshot.error === 'incompatible' ||
    snapshot.error === 'storage'
  )
    return { label: t('Unavailable') }
  if (snapshot.availability === 'installing') return { label: t('Downloading…') }
  if (snapshot.error || snapshot.availability === 'error') return { label: t('Download failed') }
  if (snapshot.updateAvailable) return { label: t('Update available') }
  if (snapshot.availability === 'ready') return { label: t('Installed') }
  return { label: t('Not installed'), needsInstall: true }
}

export function useVoiceModelSnapshot(capability?: VoiceCapability): {
  snapshot?: LocalModelSnapshot
  failed: boolean
  pending: boolean
  run: (action: 'install' | 'cancel' | 'remove', language?: DictationLanguage) => Promise<void>
} {
  const [pending, setPending] = useState(false)
  const extension = capability === 'speech-recognition-whisper'
  const [snapshot, setSnapshot] = useState<LocalModelSnapshot>()
  const [failed, setFailed] = useState(false)
  const mutationRevision = useRef(0)
  const mutationPending = useRef(false)
  const [observed, setObserved] = useState(capability)
  if (observed !== capability) {
    setObserved(capability)
    setSnapshot(undefined)
    setFailed(false)
  }
  useEffect(() => {
    if (!capability) return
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

  const run = async (
    action: 'install' | 'cancel' | 'remove',
    language?: DictationLanguage
  ): Promise<void> => {
    if (!capability || mutationPending.current) return
    mutationPending.current = true
    mutationRevision.current += 1
    setPending(true)
    let attemptId: string | undefined
    try {
      if (action === 'install' && extension && language) attemptId = beginDictationInstall(language)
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

  return { snapshot, failed, pending, run }
}
