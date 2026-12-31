import type { SpeechAudio } from './contracts.js'

export const pcmRate = 24000
export type AudioFrame = { data?: unknown; done?: boolean }
export type SpeechPcmChunk = Readonly<{
  data: Uint8Array
  sampleRate: typeof pcmRate
  channels: 1
  isLast: boolean
}>

// Transport chunks can split UTF-8 characters, SSE fields and base64 payloads.
async function* records(chunks: AsyncIterable<Uint8Array>, sse: boolean): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  let fields: string[] = []
  for await (const chunk of chunks) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
    pending = lines.pop()!
    for (const raw of lines) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (!sse) {
        if (line.trim()) yield line
      } else if (line.startsWith('data:')) fields.push(line.slice(5).trimStart())
      else if (!line && fields.length) {
        yield fields.join('\n')
        fields = []
      } else if (line === 'event:error' || line === 'event: error')
        throw new Error('Remote speech request failed')
      else if (line && !/^(?:event:|id:|retry:|:)/.test(line))
        throw new Error('Invalid speech audio stream')
    }
  }
  pending += decoder.decode()
  if (!sse && pending.trim()) yield pending
}

export async function* streamPcmChunks(
  chunks: AsyncIterable<Uint8Array>,
  sse: boolean,
  parse: (value: Record<string, unknown>) => AudioFrame
): AsyncGenerator<SpeechPcmChunk> {
  let nonSilent = false
  let carry: number | undefined
  for await (const record of records(chunks, sse)) {
    let value: unknown
    try {
      value = JSON.parse(record)
    } catch {
      throw new Error('Invalid speech audio stream')
    }
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid speech audio stream')
    const { data, done } = parse(value as Record<string, unknown>)
    if (data != null && data !== '') {
      if (typeof data !== 'string' || data.length % 4 || /[^A-Za-z0-9+/=]/.test(data))
        throw new Error('Invalid speech audio data')
      let bytes = Buffer.from(data, 'base64')
      if (bytes.toString('base64') !== data) throw new Error('Invalid speech audio data')
      if (carry !== undefined) bytes = Buffer.concat([Buffer.from([carry]), bytes])
      carry = bytes.length % 2 ? bytes.at(-1) : undefined
      const aligned = bytes.subarray(0, bytes.length - (bytes.length % 2))
      if (aligned.length) {
        nonSilent ||= aligned.some((byte) => byte !== 0)
        yield { data: aligned, sampleRate: pcmRate, channels: 1, isLast: false }
      }
    }
    if (done) {
      if (carry !== undefined || !nonSilent)
        throw new Error('Invalid speech audio length or silence')
      yield { data: new Uint8Array(), sampleRate: pcmRate, channels: 1, isLast: true }
      return
    }
  }
  throw new Error('Incomplete speech audio stream')
}

export async function streamPcm(
  chunks: AsyncIterable<Uint8Array>,
  sse: boolean,
  parse: (value: Record<string, unknown>) => AudioFrame
): Promise<SpeechAudio> {
  const audio: Buffer[] = []
  for await (const chunk of streamPcmChunks(chunks, sse, parse)) {
    if (chunk.data.length) audio.push(Buffer.from(chunk.data))
    if (chunk.isLast) {
      const pcm = Buffer.concat(audio)
      if (!pcm.length || pcm.length % 2) throw new Error('Invalid speech audio length')
      const samples = new Float32Array(pcm.length / 2)
      for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768
      return { samples, sampleRate: pcmRate }
    }
  }
  throw new Error('Incomplete speech audio stream')
}
