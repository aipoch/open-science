import { pcmRate, type AudioFrame } from './streaming-audio.js'

export function volcengineBody(model: string, text: string): Record<string, unknown> {
  return {
    text,
    model_id: model,
    enable_subtitle: false,
    output_format: { format: 'pcm', sample_rate: pcmRate }
  }
}

export function volcengineFrame(value: Record<string, unknown>): AudioFrame {
  switch (value.event) {
    case 'ready':
    case 'alignment':
      return {}
    case 'audio':
      if (!value.audio) throw new Error('Missing speech audio chunk')
      return { data: value.audio }
    case 'final':
      if (value.is_final !== true || value.reason !== 'TTS_STREAM_FINAL_REASON_CLOSED')
        throw new Error('Invalid speech audio termination')
      return { done: true }
    default:
      throw new Error('Remote speech request failed')
  }
}
