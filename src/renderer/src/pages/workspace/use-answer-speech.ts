import type {
  SpeechPcmChunkRequest,
  SpeechPcmChunkResult,
  SpeechSegmentRequest,
  SpeechSegmentResult
} from '../../../../shared/speech-answer'
import { useCallback, useEffect, useRef, useState } from 'react'
import { projectRendererFailure } from '../../renderer-diagnostics'

const decodeAudio = (base64: string): Blob => {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: 'audio/wav' })
}

const decodePcm = (context: AudioContext, base64: string, sampleRate: number): AudioBuffer => {
  const binary = atob(base64)
  const samples = new Float32Array(binary.length / 2)
  for (let index = 0; index < samples.length; index++) {
    const low = binary.charCodeAt(index * 2)
    const high = binary.charCodeAt(index * 2 + 1)
    const value = (high << 8) | low
    samples[index] = (value >= 0x8000 ? value - 0x10000 : value) / 0x8000
  }
  const buffer = context.createBuffer(1, samples.length, sampleRate)
  buffer.copyToChannel(samples, 0)
  return buffer
}

// Prime one media element during the click's transient user activation for the segment fallback.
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
      const cancelled = Promise.withResolvers<void>()
      let audio: HTMLAudioElement | undefined
      let context: AudioContext | undefined
      let activation: Promise<boolean> | undefined
      let timer: number | undefined
      let failureContext: 'speech-playback' | 'speech-pull' = 'speech-playback'
      let url: string | undefined
      const sources = new Set<AudioBufferSourceNode>()
      const releaseMedia = (): void => {
        if (audio) {
          audio.onended = null
          audio.onerror = null
          audio.pause()
          audio.removeAttribute('src')
        }
        audio = undefined
        if (url) URL.revokeObjectURL(url)
        url = undefined
      }
      const release = (): void => {
        window.clearTimeout(timer)
        releaseMedia()
        for (const source of sources) {
          source.onended = null
          try {
            source.stop()
          } catch {
            // The source may already have ended.
          }
          source.disconnect()
        }
        sources.clear()
        if (context && context.state !== 'closed') void context.close().catch(() => undefined)
        context = undefined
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

      const pullSegments = async (
        request: SpeechSegmentRequest
      ): Promise<SpeechSegmentResult | null> => {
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
      const pullPcm = async (
        request: SpeechPcmChunkRequest
      ): Promise<SpeechPcmChunkResult | undefined> => {
        const readPcmChunk = window.api.speech.readAnswerPcmChunk
        if (typeof readPcmChunk !== 'function') return undefined
        failureContext = 'speech-pull'
        const result = await readPcmChunk(request)
        if (
          result.requestId !== requestId ||
          result.messageId !== messageId ||
          result.sequence !== request.sequence
        )
          throw new Error('Stale speech PCM response.')
        return result
      }
      const primeMedia = (): void => {
        audio = new Audio()
        url = URL.createObjectURL(decodeAudio(SILENT_WAV_BASE64))
        audio.src = url
        void audio.play().catch(() => undefined)
      }
      const playSegments = async (): Promise<void> => {
        const media = audio
        if (!media) throw new Error('Speech media is unavailable.')
        let next = pullSegments({ requestId, messageId, content, sequence: 0 })
        while (activeRef.current === active) {
          const segment = await Promise.race([next, cancelled.promise])
          if (activeRef.current !== active) return
          if (!segment) throw new Error('Unable to load speech media.')
          media.pause()
          media.onended = null
          media.onerror = null
          if (url) URL.revokeObjectURL(url)
          url = URL.createObjectURL(decodeAudio(segment.audioBase64))
          media.src = url
          const ended = Promise.withResolvers<boolean>()
          media.onended = () => ended.resolve(true)
          media.onerror = () => ended.resolve(false)
          const started = await Promise.race([media.play(), ended.promise, cancelled.promise])
          if (started === false) throw new Error('Unable to start speech media.')
          if (activeRef.current !== active) return
          setReadingStatus('playing')
          if (!segment.isLast) next = pullSegments({ requestId, sequence: segment.sequence + 1 })
          const ok = await Promise.race([ended.promise, cancelled.promise])
          if (activeRef.current !== active) return
          if (!ok) throw new Error('Unable to play speech media.')
          if (url) URL.revokeObjectURL(url)
          url = undefined
          if (segment.isLast) {
            release()
            return
          }
          setReadingStatus('loading')
        }
      }
      const playPcm = async (
        player: AudioContext,
        first: Extract<SpeechPcmChunkResult, { supported: true }>
      ): Promise<void> => {
        let nextTime = player.currentTime
        let lastEnded: Promise<void> | undefined
        let chunk = first
        while (activeRef.current === active) {
          failureContext = 'speech-playback'
          if (chunk.pcmBase64) {
            const buffer = decodePcm(player, chunk.pcmBase64, chunk.sampleRate)
            const source = player.createBufferSource()
            source.buffer = buffer
            source.connect(player.destination)
            const now = player.currentTime
            const startAt = nextTime > now ? nextTime : now + 0.01
            const ended = Promise.withResolvers<void>()
            source.onended = () => {
              sources.delete(source)
              source.disconnect()
              ended.resolve()
              if (activeRef.current === active && !sources.size) setReadingStatus('loading')
            }
            sources.add(source)
            source.start(startAt)
            lastEnded = ended.promise
            nextTime = startAt + buffer.duration
            setReadingStatus('playing')
          }
          if (chunk.isLast) break
          // At most 250 ms already scheduled before a single new block of up to 200 ms.
          let waitMs = (nextTime - player.currentTime - 0.25) * 1000
          while (waitMs > 0 && activeRef.current === active) {
            await Promise.race([
              new Promise<void>((resolve) => {
                timer = window.setTimeout(resolve, Math.ceil(waitMs))
              }),
              cancelled.promise
            ])
            waitMs = (nextTime - player.currentTime - 0.25) * 1000
          }
          if (activeRef.current !== active) return
          const next = await Promise.race([
            pullPcm({ requestId, sequence: chunk.sequence + 1 }),
            cancelled.promise
          ])
          if (activeRef.current !== active) return
          if (!next?.supported) throw new Error('Speech PCM stream is unavailable.')
          chunk = next
        }
        if (lastEnded) await Promise.race([lastEnded, cancelled.promise])
      }

      try {
        // Both playback paths need the original click, before a provider or IPC await.
        primeMedia()
        if (
          typeof window.api.speech.readAnswerPcmChunk === 'function' &&
          typeof AudioContext !== 'undefined'
        ) {
          try {
            context = new AudioContext()
            activation = context.resume().then(
              () => true,
              () => false
            )
          } catch {
            // No provider request has started; keep the primed WAV path.
          }
        }
        const ready = activation ? await Promise.race([activation, cancelled.promise]) : false
        if (activeRef.current !== active) return
        const firstPcm =
          context && ready
            ? await Promise.race([
                pullPcm({ requestId, messageId, content, sequence: 0 }),
                cancelled.promise
              ])
            : undefined
        if (activeRef.current !== active) return
        if (context && firstPcm?.supported) {
          releaseMedia()
          await playPcm(context, firstPcm)
        } else await playSegments()
        if (activeRef.current === active) setReadingStatus('idle')
      } catch (error) {
        if (activeRef.current === active) {
          try {
            window.api?.diagnostics?.reportRendererFailure(
              projectRendererFailure('handled-error', error, 'workspace', failureContext)
            )
          } catch {
            // Diagnostics must not interfere with playback cleanup.
          }
          active.cancel()
          setFailedMessageId(messageId)
          setReadingStatus('error')
        }
      } finally {
        if (activeRef.current === active) {
          release()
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
