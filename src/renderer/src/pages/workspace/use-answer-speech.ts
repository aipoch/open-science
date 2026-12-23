import type {
  SpeechPcmChunkRequest,
  SpeechPcmChunkResult,
  SpeechSegmentRequest,
  SpeechSegmentResult
} from '../../../../shared/speech-answer'
import { useCallback, useEffect, useRef, useState } from 'react'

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
      try {
        if (typeof AudioContext !== 'undefined') context = new AudioContext()
      } catch {
        context = undefined
      }
      let url: string | undefined
      const sources = new Set<AudioBufferSourceNode>()
      const release = (): void => {
        if (audio) {
          audio.onended = null
          audio.onerror = null
          audio.pause()
          audio.removeAttribute('src')
        }
        audio = undefined
        for (const source of sources) {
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
        const result = await readPcmChunk(request)
        if (
          result.requestId !== requestId ||
          result.messageId !== messageId ||
          result.sequence !== request.sequence
        )
          throw new Error('Stale speech PCM response.')
        return result
      }
      const playSegments = async (): Promise<void> => {
        audio = new Audio()
        url = URL.createObjectURL(decodeAudio(SILENT_WAV_BASE64))
        audio.src = url
        void audio.play().catch(() => undefined)
        let next = pullSegments({ requestId, messageId, content, sequence: 0 })
        while (activeRef.current === active) {
          const segment = await Promise.race([next, cancelled.promise])
          if (activeRef.current !== active) return
          if (!segment) throw new Error('Unable to load speech audio.')
          audio.pause()
          audio.onended = null
          audio.onerror = null
          if (url) URL.revokeObjectURL(url)
          url = URL.createObjectURL(decodeAudio(segment.audioBase64))
          audio.src = url
          const ended = Promise.withResolvers<boolean>()
          audio.onended = () => ended.resolve(true)
          audio.onerror = () => ended.resolve(false)
          const started = await Promise.race([audio.play(), ended.promise, cancelled.promise])
          if (started === false) throw new Error('Unable to start speech audio.')
          if (activeRef.current !== active) return
          setReadingStatus('playing')
          if (!segment.isLast) next = pullSegments({ requestId, sequence: segment.sequence + 1 })
          const ok = await Promise.race([ended.promise, cancelled.promise])
          if (activeRef.current !== active) return
          if (!ok) throw new Error('Unable to play speech audio.')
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
        first: Extract<SpeechPcmChunkResult, { supported: true }>
      ): Promise<void> => {
        context ??= new AudioContext({ sampleRate: first.sampleRate })
        await context.resume()
        let nextTime = context.currentTime
        let chunk: Extract<SpeechPcmChunkResult, { supported: true }> | undefined = first
        while (chunk && activeRef.current === active) {
          if (chunk.pcmBase64) {
            const buffer = decodePcm(context, chunk.pcmBase64, chunk.sampleRate)
            const source = context.createBufferSource()
            source.buffer = buffer
            source.connect(context.destination)
            const startAt = Math.max(nextTime, context.currentTime + 0.01)
            source.start(startAt)
            source.onended = () => {
              sources.delete(source)
              source.disconnect()
            }
            sources.add(source)
            nextTime = startAt + buffer.duration
            setReadingStatus('playing')
          }
          if (chunk.isLast) break
          const waitMs = Math.max(0, (nextTime - context.currentTime - 0.25) * 1000)
          if (waitMs > 0)
            await Promise.race([
              new Promise<void>((resolve) => window.setTimeout(resolve, waitMs)),
              cancelled.promise
            ])
          if (activeRef.current !== active) return
          const next = await pullPcm({ requestId, sequence: chunk.sequence + 1 })
          if (!next || !next.supported) throw new Error('Speech PCM stream is unavailable.')
          chunk = next
        }
        if (activeRef.current !== active || !context) return
        const remainingMs = Math.max(0, (nextTime - context.currentTime) * 1000 + 50)
        await Promise.race([
          new Promise<void>((resolve) => window.setTimeout(resolve, remainingMs)),
          cancelled.promise
        ])
      }

      try {
        const firstPcm = context
          ? await Promise.race([
              pullPcm({ requestId, messageId, content, sequence: 0 }),
              cancelled.promise
            ])
          : undefined
        if (activeRef.current !== active) return
        if (firstPcm?.supported) await playPcm(firstPcm)
        else await playSegments()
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
