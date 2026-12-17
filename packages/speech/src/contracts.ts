import { z } from 'zod'

export const speechLanguages = ['en', 'zh', 'ja', 'fr', 'es', 'de', 'ko', 'ru'] as const
export const speechLanguageSchema = z.enum(speechLanguages)
export type SpeechLanguage = z.infer<typeof speechLanguageSchema>

/** Mono PCM. Optional word boundaries are in seconds, including the final end. */
export type SpeechAudio = {
  samples: Float32Array
  sampleRate: number
  wordEdges?: number[]
}

/** One voice per instance. The owner controls transport, cancellation and concurrency. */
export type SpeechSynthesizer = {
  identity: string
  proportionalTiming?: boolean
  measureDuration?(text: string): Promise<number>
  synthesize(text: string): Promise<SpeechAudio>
}
