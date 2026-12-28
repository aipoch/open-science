import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { readFilmNarration } from '@aipoch/research-film/export'
import { compactResearchFilmHtml } from './shareable-html'

describe('shareable research film audio', () => {
  it.each(['mix.wav', 'audio'])(
    'preserves the PCM samples and surrounding %s player bytes',
    async (slot) => {
      const frames = 90000
      const pcm = Buffer.alloc(frames * 4)
      for (let frame = 0; frame < frames; frame++) {
        pcm.writeInt16LE((frame % 65536) - 32768, frame * 4)
        pcm.writeInt16LE(32767 - (frame % 65536), frame * 4 + 2)
      }
      const wav = Buffer.from(
        '524946460000000057415645666d7420100000000100020080bb000000ee0200040010006461746100000000',
        'hex'
      )
      wav.writeUInt32LE(pcm.length + 36, 4)
      wav.writeUInt32LE(pcm.length, 40)
      const oldUrl = 'data:audio/wav;base64,' + Buffer.concat([wav, pcm]).toString('base64')
      const prefix =
        '<meta name="open-science-research-video" content="1"><script>window.payload={"' +
        slot +
        '":"'
      const suffix = '"}</script>'
      const original = Buffer.from(prefix + oldUrl + suffix)
      const signal = new AbortController().signal
      const compact = await compactResearchFilmHtml(original, signal)
      expect(compact.length).toBeLessThan(original.length)
      const match = /data:audio\/flac;base64,[A-Za-z0-9+/=]+/.exec(compact.toString())!
      expect(compact.toString()).toBe(prefix + match[0] + suffix)
      const { name, bytes } = readFilmNarration(match[0])
      expect(name).toBe('audio.flac')
      expect(bytes.toString('ascii', 0, 4)).toBe('fLaC')
      // STREAMINFO carries libFLAC's digest of the uncompressed interleaved PCM.
      expect(bytes.subarray(26, 42)).toEqual(createHash('md5').update(pcm).digest())
      expect(readFilmNarration(oldUrl).bytes.subarray(44).equals(pcm)).toBe(true)
      expect(await compactResearchFilmHtml(compact, signal)).toBe(compact)
    }
  )
})
