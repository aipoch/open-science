import { pcmRate, type AudioFrame } from './streaming-audio.js'

export function bailianBody(
  model: string,
  voice: string | undefined,
  text: string
): Record<string, unknown> {
  return { model, input: { text, voice, format: 'pcm', sample_rate: pcmRate } }
}

export function bailianFrame(value: Record<string, unknown>): AudioFrame {
  const output = value.output as
    { type?: string; finish_reason?: unknown; audio?: { data?: unknown } } | undefined
  if (value.code || !output) {
    switch (value.code) {
      case 'InvalidApiKey':
      case 'AccessDenied':
        throw new Error('Remote speech API key rejected')
      case 'InvalidParameter':
      case 'ModelNotFound':
        throw new Error('Remote speech configuration rejected')
      case 'Throttling':
      case 'Throttling.RateQuota':
        throw new Error('Remote speech rate limited')
      case 'Arrearage':
      case 'QuotaExhausted':
        throw new Error('Remote speech quota exceeded')
      default:
        throw new Error('Remote speech request failed')
    }
  }
  const done = output.finish_reason === 'stop'
  if (!done && output.finish_reason != null && output.finish_reason !== 'null')
    throw new Error('Invalid speech audio termination')
  const data = output.audio?.data
  if (output.type === 'sentence-synthesis' && !data) throw new Error('Missing speech audio chunk')
  return { data, done }
}
