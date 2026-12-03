import { setImmediate } from 'node:timers/promises'
import { assertResearchVideoPlayerSize } from '@aipoch/research-film/contracts'

// These are the two JSON slots emitted by the stage/replay and scene players.
const slots = ['"mix.wav":"', '"audio":"']
const wavPrefix = 'data:audio/wav;base64,'

export async function compactResearchFilmHtml(html: Buffer, signal: AbortSignal): Promise<Buffer> {
  assertResearchVideoPlayerSize(html.length)
  if (!html.subarray(0, 4096).includes('<meta name="open-science-research-video" content="1">'))
    return html
  for (const slot of slots) {
    const field = html.indexOf(slot + wavPrefix)
    if (field < 0) continue
    const start = field + slot.length
    const audio = start + wavPrefix.length
    const end = html.indexOf('"', audio)
    if (end < 0) return html
    const wav = Buffer.from(html.toString('latin1', audio, end), 'base64')
    // Only convert the exact PCM16 layout written by encodeVideoWav. Keep other assets intact.
    if (
      wav.length < 46 ||
      wav.toString('latin1', 0, 4) !== 'RIFF' ||
      wav.readUInt32LE(4) !== wav.length - 8 ||
      wav.toString('latin1', 8, 16) !== 'WAVEfmt ' ||
      wav.readUInt32LE(16) !== 16 ||
      wav.readUInt16LE(20) !== 1 ||
      wav.readUInt16LE(34) !== 16 ||
      wav.toString('latin1', 36, 40) !== 'data' ||
      wav.readUInt32LE(40) !== wav.length - 44
    )
      return html
    const channels = wav.readUInt16LE(22)
    const sampleRate = wav.readUInt32LE(24)
    const frames = (wav.length - 44) / (2 * channels)
    if (
      ![1, 2].includes(channels) ||
      !Number.isInteger(frames) ||
      sampleRate < 1 ||
      sampleRate > 655350
    )
      return html
    signal.throwIfAborted()
    const { default: flac } = await import('@audio/encode-flac')
    const encoder = await flac({ channels, sampleRate, frames })
    try {
      const chunks: Uint8Array[] = []
      for (let startFrame = 0; startFrame < frames; startFrame += 65536) {
        signal.throwIfAborted()
        const count = Math.min(frames - startFrame, 65536)
        const samples = Array.from({ length: channels }, (_, channel) => {
          const plane = new Float32Array(count)
          for (let i = 0; i < count; i++) {
            const offset = 44 + 2 * ((startFrame + i) * channels + channel)
            plane[i] = wav.readInt16LE(offset) / 32768
          }
          return plane
        })
        chunks.push(encoder.encode(samples))
        await setImmediate()
      }
      chunks.push(encoder.flush())
      const encoded = Buffer.concat(chunks)
      const header = encoder.head?.()
      if (header) encoded.set(header)
      const url = 'data:audio/flac;base64,' + encoded.toString('base64')
      if (url.length >= end - start) return html
      return Buffer.concat([html.subarray(0, start), Buffer.from(url), html.subarray(end)])
    } finally {
      encoder.free()
    }
  }
  return html
}
