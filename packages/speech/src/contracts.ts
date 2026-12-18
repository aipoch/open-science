import { z } from 'zod'

export const speechLanguages = ['en', 'zh', 'ja', 'fr', 'es', 'de', 'ko', 'ru'] as const
export const speechLanguageSchema = z.enum(speechLanguages)
export type SpeechLanguage = z.infer<typeof speechLanguageSchema>

export const miniMaxSpeech = {
  id: 'minimax',
  label: 'MiniMax',
  // Synchronous T2A uses bearer authentication without GroupId. The speech hosts
  // are independent of chat/image gateways; see the regional specs in README.md.
  regions: [
    {
      id: 'china',
      baseUrl: 'https://api.minimax.cn/v1',
      models: ['speech-2.8-hd', 'speech-2.8-turbo']
    },
    {
      id: 'global',
      baseUrl: 'https://api.minimax.io/v1',
      models: ['speech-2.8-hd', 'speech-2.8-turbo']
    }
  ],
  path: '/t2a_v2'
} as const

export function miniMaxSpeechRegion(
  baseUrl: string
): (typeof miniMaxSpeech.regions)[number] | undefined {
  return miniMaxSpeech.regions.find((region) => region.baseUrl === baseUrl)
}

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
