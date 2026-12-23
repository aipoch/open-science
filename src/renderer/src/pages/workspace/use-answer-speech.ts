import type { SpeechSegmentRequest, SpeechSegmentResult } from '../../../../shared/speech-answer'
import { useCallback, useEffect, useRef, useState } from 'react'

const decodeAudio = (base64: string): Blob => {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: 'audio/wav' })
}

// Prime one media element during the click's transient user activation. The actual speech
// source arrives after IPC synthesis, but reusing this activated element avoids browser
// autoplay policy rejecting the later audio.play() call on Local Web.
// Both Desktop and Local Web allow blob: media, not data: URLs.
const SILENT_WAV_BASE64 =
  'UklGRsQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YaAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA'

type AnswerSpeechController = Readonly<{
  readingMessageId: string | undefined
  failedMessageId: string | undefined
  readingStatus: 'idle' | 'loading' | 'playing' | 'error'
  read: (messageId: string, content: string) => Promise<void>
  stop: () => void
}>

export const useAnswerSpeech = (scopeId?: string, enabled = true): AnswerSpeechController => {
  const [readingMessageId, setReadingMessageId] = useState<string>()
  const [failedMessageId, setFailedMessageId] = useState<string>()
  const [readingStatus, setReadingStatus] = useState<'idle' | 'loading' | 'playing' | 'error'>(
    'idle'
  )
  const activeRef = useRef<{ cancel: () => void } | undefined>(undefined)

  const stop = useCallback((): void => {
    const active = activeRef.current
    activeRef.current = undefined
    active?.cancel()
    setReadingMessageId(undefined)
    setFailedMessageId(undefined)
    setReadingStatus('idle')
  }, [])

  const read = useCallback(
    async (messageId: string, content: string): Promise<void> => {
      if (!enabled) return
      stop()
      const requestId = crypto.randomUUID()
      const audio = new Audio()
      const cancelled = Promise.withResolvers<void>()
      let url: string | undefined
      const release = (): void => {
        audio.onended = null
        audio.onerror = null
        audio.pause()
        audio.removeAttribute('src')
        if (url) URL.revokeObjectURL(url)
        url = undefined
      }
      const active = {
        cancel: (): void => {
          cancelled.resolve()
          release()
          void window.api?.speech?.cancelReadAnswer?.(requestId).catch(() => undefined)
        }
      }
      activeRef.current = active
      setReadingMessageId(messageId)
      setReadingStatus('loading')

      // Settle a failed prefetch immediately, but report it only after the current audio ends.
      const pull = async (request: SpeechSegmentRequest): Promise<SpeechSegmentResult | null> => {
        try {
          const result = await window.api.speech.readAnswerSegment(request)
          if (
            result.requestId === requestId &&
            result.messageId === messageId &&
            result.sequence === request.sequence
          )
            return result
        } catch {
          // Network, contract and synthesis failures have the same retry action.
        }
        return null
      }
      try {
        url = URL.createObjectURL(decodeAudio(SILENT_WAV_BASE64))
        audio.src = url
        void audio.play().catch(() => undefined)
        let next = pull({ requestId, messageId, content, sequence: 0 })
        while (activeRef.current === active) {
          const segment = await Promise.race([next, cancelled.promise])
          if (activeRef.current !== active) return
          if (!segment) throw new Error('Unable to load speech audio.')
          if (url) release()
          url = URL.createObjectURL(decodeAudio(segment.audioBase64))
          audio.src = url
          const ended = Promise.withResolvers<boolean>()
          audio.onended = () => ended.resolve(true)
          audio.onerror = () => ended.resolve(false)
          const started = await Promise.race([audio.play(), ended.promise, cancelled.promise])
          if (started === false) throw new Error('Unable to start speech audio.')
          if (activeRef.current !== active) return
          setReadingStatus('playing')
          if (!segment.isLast) next = pull({ requestId, sequence: segment.sequence + 1 })
          const ok = await Promise.race([ended.promise, cancelled.promise])
          if (activeRef.current !== active) return
          if (!ok) throw new Error('Unable to play speech audio.')
          release()
          if (segment.isLast) break
          setReadingStatus('loading')
        }
        if (activeRef.current === active) setReadingStatus('idle')
      } catch {
        if (activeRef.current === active) {
          active.cancel()
          setFailedMessageId(messageId)
          setReadingStatus('error')
        }
      } finally {
        if (activeRef.current === active) {
          activeRef.current = undefined
          setReadingMessageId(undefined)
        }
      }
    },
    [enabled, stop]
  )

  useEffect(() => (enabled ? stop : undefined), [enabled, scopeId, stop])

  return { readingMessageId, failedMessageId, readingStatus, read, stop }
}
