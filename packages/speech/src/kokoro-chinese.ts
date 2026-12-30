import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { createChineseFrontend } from './kokoro-chinese-frontend.js'
import type { SpeechSynthesizer } from './contracts.js'
import { prepareNarrationRuntime } from './runtime.js'

type Tensor = { type: string; data: Float32Array | BigInt64Array; dims: readonly number[] }
type Ort = {
  Tensor: new (type: 'int64' | 'float32', data: Tensor['data'], dims: number[]) => Tensor
  InferenceSession: {
    create(
      path: string,
      options: Record<string, unknown>
    ): Promise<{
      run(feeds: Record<string, Tensor>): Promise<{ waveform: Tensor }>
    }>
  }
}

export function chineseSpeechIds(phones: string, vocab: Record<string, number>): BigInt64Array {
  const ids = Array.from(phones, (c) => vocab[c])
  if (!ids.length || ids.length > 510 || ids.some((x) => !Number.isSafeInteger(x) || x <= 0))
    throw new Error('Unsupported Chinese speech phonemes.')
  return BigInt64Array.from([0, ...ids, 0], BigInt)
}

// Only invoked inside the isolated speech worker, using a lease verified by the model owner.
export async function createChineseNarrator(
  modelDirectory: string,
  runtimeDirectory: string,
  threads: number,
  identity: string,
  speed = 1
): Promise<SpeechSynthesizer> {
  if (!Number.isFinite(speed) || speed < 0.8 || speed > 1.5)
    throw Error('Unsupported Chinese speech speed.')
  const load = await prepareNarrationRuntime(modelDirectory, runtimeDirectory, 'zh', true)
  const { InferenceSession, Tensor } = load('onnxruntime-node') as Ort
  const data = (file: string): Buffer => readFileSync(join(modelDirectory, file))
  const {
    model: { vocab }
  } = JSON.parse(data('tokenizer.json').toString('utf8')) as {
    model: { vocab: Record<string, number> }
  }
  const bytes = data('zm_009.bin')
  if (bytes.length !== 510 * 256 * 4) throw Error('Invalid Chinese voice size.')
  const styles = new Float32Array(bytes.buffer, bytes.byteOffset, 510 * 256)
  if (!styles.every(Number.isFinite)) throw Error('Invalid Chinese voice data.')
  const pronounce = createChineseFrontend((file) =>
    gunzipSync(data(file), { maxOutputLength: 12 * 1024 * 1024 }).toString('utf8')
  )
  const session = await InferenceSession.create(join(modelDirectory, 'model_zh_uint8.onnx'), {
    executionProviders: ['cpu'],
    intraOpNumThreads: threads,
    interOpNumThreads: 1
  })
  const speedTensor = new Tensor('float32', Float32Array.of(speed), [1])
  return {
    identity,
    proportionalTiming: true,
    async synthesize(text) {
      const chunks: Float32Array[] = []
      let total = 0
      for (const phones of pronounce(text)) {
        const ids = chineseSpeechIds(phones, vocab)
        // Style rows are indexed by phoneme length minus one, excluding both padding tokens.
        const offset = (ids.length - 3) * 256
        const { waveform } = await session.run({
          input_ids: new Tensor('int64', ids, [1, ids.length]),
          style: new Tensor('float32', styles.slice(offset, offset + 256), [1, 256]),
          speed: speedTensor
        })
        const samples = waveform?.data
        if (
          waveform?.type !== 'float32' ||
          !(samples instanceof Float32Array) ||
          !samples.length ||
          !samples.every(Number.isFinite) ||
          !samples.some((x) => Math.abs(x) > 1e-5)
        )
          throw Error('Invalid Chinese speech output.')
        total += samples.length
        if (total * 2 + 44 > 8 * 1024 * 1024) throw Error('Chinese speech exceeds segment limit.')
        chunks.push(samples)
      }
      if (chunks.length === 1) return { sampleRate: 24000, samples: chunks[0] }
      const samples = new Float32Array(total)
      let cursor = 0
      for (const chunk of chunks) {
        samples.set(chunk, cursor)
        cursor += chunk.length
      }
      return { sampleRate: 24000, samples }
    }
  }
}
