import { z } from 'zod'

export const speechLanguages = ['en', 'zh', 'ja', 'fr', 'es', 'de', 'ko', 'ru'] as const
export const speechLanguageSchema = z.enum(speechLanguages)
export type SpeechLanguage = z.infer<typeof speechLanguageSchema>

export const localSpeechLanguages = ['en', 'zh', 'ja', 'es', 'fr'] as const
export const localSpeechLanguageSchema = z.enum(localSpeechLanguages)
export type LocalSpeechLanguage = z.infer<typeof localSpeechLanguageSchema>

export const localKokoroVoices = {
  en: 'af_heart',
  zh: 'zm_009',
  ja: 'jf_alpha',
  es: 'ef_dora',
  fr: 'ff_siwis'
} as const satisfies Record<LocalSpeechLanguage, string>
export type KokoroVoice = (typeof localKokoroVoices)[LocalSpeechLanguage]
export const chineseKokoroRevision = 'kokoro-zh-v11-uint8-r1'
export const kokoroWeightsFile = (voice: KokoroVoice): string =>
  voice === 'zm_009' ? 'model_zh_uint8.onnx' : 'model_quantized.onnx'
export const kokoroLanguage = (voice: KokoroVoice): LocalSpeechLanguage | undefined =>
  localSpeechLanguages.find((code) => localKokoroVoices[code] === voice)

export const localKokoroVoice = (language: LocalSpeechLanguage): KokoroVoice =>
  localKokoroVoices[language]

// Keep caption text intact. Expand only unambiguous references for the English voice,
// not arbitrary Han text (a character in a title is not necessarily a surname).
const citationSurnames: Record<string, string> = {
  王: 'Wang',
  李: 'Li',
  张: 'Zhang',
  張: 'Zhang',
  刘: 'Liu',
  劉: 'Liu',
  陈: 'Chen',
  陳: 'Chen',
  杨: 'Yang',
  楊: 'Yang',
  赵: 'Zhao',
  趙: 'Zhao',
  黄: 'Huang',
  黃: 'Huang',
  周: 'Zhou',
  吴: 'Wu',
  吳: 'Wu'
}
export const englishKokoroReferences = (text: string): string =>
  text
    .replace(/(?<!\p{L})[图圖]\s*(?=\d)/gu, 'Figure ')
    .replace(/(?<!\p{L})表\s*(?=\d)/gu, 'Table ')
    .replace(/(?<!\p{L})\p{Script=Han}(?=\s+et al\b)/giu, (name) => citationSurnames[name] ?? name)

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

const bailianSpeechRegions = [
  {
    id: 'beijing',
    label: 'China (Beijing)',
    host: 'cn-beijing.maas.aliyuncs.com',
    models: ['qwen-audio-3.1-tts-flash', 'qwen-audio-3.1-tts-plus']
  },
  {
    id: 'singapore',
    label: 'Singapore',
    host: 'ap-southeast-1.maas.aliyuncs.com',
    models: ['qwen-audio-3.1-tts-flash', 'qwen-audio-3.1-tts-plus']
  },
  {
    id: 'frankfurt',
    label: 'Germany (Frankfurt)',
    host: 'eu-central-1.maas.aliyuncs.com',
    models: ['qwen-audio-3.1-tts-flash']
  }
] as const

export const bailianSpeech = {
  id: 'bailian',
  label: 'Bailian',
  host: bailianSpeechRegions[0].host,
  regions: bailianSpeechRegions,
  path: '/api/v1/services/audio/tts/SpeechSynthesizer',
  models: [...new Set(bailianSpeechRegions.flatMap((region) => region.models))]
} as const

export type BailianSpeechRegionId = (typeof bailianSpeechRegions)[number]['id']

export const volcengineSpeech = {
  id: 'volcengine',
  label: 'Volcengine',
  baseUrl: 'https://voice.cn-beijing.volces.com',
  models: ['doubao-seed-tts-3.0']
} as const

export const speechVendors = {
  minimax: miniMaxSpeech,
  bailian: bailianSpeech,
  volcengine: volcengineSpeech
}
export type SpeechVendorId = keyof typeof speechVendors

export function bailianBaseUrl(
  workspace: string,
  region: BailianSpeechRegionId = 'beijing'
): string {
  const id = workspace.trim()
  const host = bailianSpeech.regions.find((item) => item.id === region)?.host
  return id && host ? `https://${id}.${host}` : ''
}

export function bailianSpeechRegion(
  baseUrl: string
): (typeof bailianSpeech.regions)[number] | undefined {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.port || url.pathname !== '/' || url.search || url.hash)
    return undefined
  const hostname = url.hostname
  return bailianSpeech.regions.find(
    (region) => hostname.endsWith(`.${region.host}`) && hostname !== region.host
  )
}

export function bailianWorkspace(base: string): string {
  const region = bailianSpeechRegion(base)
  if (!region) return ''
  const hostname = new URL(base).hostname
  return hostname.slice(0, -(region.host.length + 1))
}

export function speechModels(vendor: SpeechVendorId, base: string): readonly string[] {
  switch (vendor) {
    case 'minimax':
      return miniMaxSpeechRegion(base)?.models ?? []
    case 'bailian':
      return bailianSpeechRegion(base)?.models ?? []
    case 'volcengine':
      return base === volcengineSpeech.baseUrl ? volcengineSpeech.models : []
  }
}

export function speechPath(vendor: SpeechVendorId, voice: string): string {
  if (vendor === 'volcengine')
    return `/api/v3/text-to-speech/${encodeURIComponent(voice)}/streaming`
  return speechVendors[vendor].path
}

export function validCloudVoice(vendor: SpeechVendorId, voice: string): boolean {
  return vendor === 'minimax' ? !!voice.trim() : /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(voice)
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
