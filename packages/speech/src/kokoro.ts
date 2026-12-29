import { createRomanceFrontend, romanceDirectory } from './kokoro-romance.js'

export { prepareMandarinExpressions } from './scientific-text.js'
export { narrationRollout, mandarinAssets, romanceAssets } from './narration-bundles.js'
import { createChineseNarrator } from './kokoro-chinese.js'
import { createKokoroFrontend } from './kokoro-frontend.js'
import { prepareNarrationRuntime, isMultilingualCdnEnabled } from './runtime.js'
import {
  englishKokoroReferences,
  localKokoroVoice,
  kokoroLanguage,
  chineseKokoroRevision,
  type LocalSpeechLanguage,
  type KokoroVoice,
  type SpeechSynthesizer
} from './contracts.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createKokoroDurationModel, KOKORO_DURATION_OUTPUT } from './kokoro-duration.js'

export {
  isMultilingualCdnEnabled,
  narrationRuntimeAssets,
  prepareNarrationRuntime,
  type NarrationRuntimeAsset
} from './runtime.js'

export function kokoroIdentity(speed = 1, voice: KokoroVoice = 'af_heart'): string {
  if (voice === 'zm_009') return `${chineseKokoroRevision}/zm_009/g2p-3/speed-${speed}`
  if (voice === 'af_heart') return `kokoro-js-1.2.1/af_heart/q8/speed-${speed}`
  const frontend =
    (voice === 'ef_dora' || voice === 'ff_siwis') &&
    (isMultilingualCdnEnabled() || romanceDirectory(voice))
      ? 'espeak-035-r1'
      : 'local-g2p-2'
  return `kokoro-v1-${frontend}/${voice}/q8/speed-${speed}`
}
// English checkpoints predate per-voice identities.
export const localNarrationIdentity = (voice: KokoroVoice): string | undefined =>
  voice === 'af_heart' ? undefined : kokoroIdentity(1, voice)

// A reference or name in another script must not abort an otherwise English answer.
// Reject predominantly CJK prose rather than spelling out every character name.
function englishSpeechText(text: string): string {
  const spoken = englishKokoroReferences(text)
  const cjk = spoken.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0
  if (cjk && cjk >= (text.match(/\p{Script=Latin}/gu)?.length ?? 0))
    throw new Error('Unsupported text for this local voice.')
  return spoken
}

type RuntimeTensor = {
  type: string
  data: Float32Array | BigInt64Array
  dims: readonly number[]
}

/** Load only a host-provisioned model in an owned worker. */
export async function createKokoroNarrator(
  modelDirectory: string,
  runtimeDirectory: string,
  threads?: number,
  alignWords = false,
  speed = 1,
  voice: KokoroVoice = 'af_heart'
): Promise<SpeechSynthesizer> {
  const language = kokoroLanguage(voice)
  if (!language || (language !== 'en' && alignWords)) throw new Error('Unsupported local voice.')
  if (language === 'zh') {
    if (speed !== 1) throw Error('Unsupported Chinese speech speed.')
    return createChineseNarrator(
      modelDirectory,
      runtimeDirectory,
      threads ?? 4,
      kokoroIdentity(speed, voice)
    )
  }
  const requireRuntime = await prepareNarrationRuntime(modelDirectory, runtimeDirectory, language)
  const { KokoroTTS } = requireRuntime('kokoro-js') as {
    KokoroTTS: new (
      weights: unknown,
      tokenizer: unknown
    ) => {
      generate(
        text: string,
        options: { voice: string; speed: number }
      ): Promise<{ audio: Float32Array; sampling_rate: number }>
    }
  }
  const { env, AutoTokenizer, StyleTextToSpeech2Model } = requireRuntime(
    '@huggingface/transformers'
  ) as {
    env: { allowRemoteModels: boolean; allowLocalModels: boolean }
    AutoTokenizer: { from_pretrained(directory: string): Promise<unknown> }
    StyleTextToSpeech2Model: {
      from_pretrained(
        directory: string,
        options: {
          dtype: string
          device: string
          subfolder: string
          session_options?: { intraOpNumThreads: number; interOpNumThreads: number }
        }
      ): Promise<unknown>
    }
  }
  env.allowRemoteModels = false
  env.allowLocalModels = true
  // Drain native model loading even if tokenizer loading fails before it finishes.
  const loaded = await Promise.allSettled([
    StyleTextToSpeech2Model.from_pretrained(modelDirectory, {
      dtype: 'q8',
      device: 'cpu',
      subfolder: '',
      ...(threads ? { session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 } } : {})
    }),
    AutoTokenizer.from_pretrained(modelDirectory)
  ])
  const failure = loaded.find((result) => result.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
  const [weights, tokenizer] = loaded.map((result) =>
    result.status === 'fulfilled' ? result.value : undefined
  )
  if (language !== 'en')
    return multilingualNarrator(
      language,
      runtimeDirectory,
      speed,
      requireRuntime,
      weights as Inference,
      tokenizer as Tokenize,
      romanceDirectory(voice, modelDirectory)
    )
  const model = new KokoroTTS(weights, tokenizer)
  let separator: number | undefined
  if (alignWords) {
    const vocabulary = JSON.parse(await readFile(join(modelDirectory, 'tokenizer.json'), 'utf8'))
      .model.vocab
    separator = vocabulary[' ']
  }
  let wordEdges: number[] = []
  let durationModel: Promise<((text: string) => Promise<number>) | undefined> | undefined
  const loadDurationModel = async (): Promise<((text: string) => Promise<number>) | undefined> => {
    const bytes = createKokoroDurationModel(
      await readFile(join(modelDirectory, 'model_quantized.onnx'))
    )
    if (!bytes) return undefined
    const { Tensor, InferenceSession } = requireRuntime('onnxruntime-node') as {
      Tensor: new (
        type: string,
        data: RuntimeTensor['data'],
        dims: readonly number[]
      ) => RuntimeTensor
      InferenceSession: {
        create(
          bytes: Buffer,
          options: { intraOpNumThreads?: number; interOpNumThreads: number }
        ): Promise<{
          run(inputs: Record<string, RuntimeTensor>): Promise<Record<string, RuntimeTensor>>
        }>
      }
    }
    // This second, decoder-free session is lazy and terminates with the owning speech worker.
    const session = await InferenceSession.create(bytes, {
      ...(threads ? { intraOpNumThreads: threads } : {}),
      interOpNumThreads: 1
    })
    let duration = 0
    const predictor = new KokoroTTS(async (feeds: Record<string, RuntimeTensor>) => {
      const inputs = Object.fromEntries(
        Object.entries(feeds).map(([key, tensor]) => [
          key,
          new Tensor(tensor.type, tensor.data, tensor.dims)
        ])
      )
      const result = await session.run(inputs)
      const frames = result[KOKORO_DURATION_OUTPUT]
      if (!frames || frames.type !== 'int64' || frames.data.length !== feeds.input_ids.data.length)
        throw new Error('Invalid Kokoro duration output')
      let total = 0
      wordEdges = [0]
      for (const [index, frame] of frames.data.entries()) {
        const value = Number(frame)
        if (!Number.isSafeInteger(value) || value <= 0)
          throw new Error('Invalid Kokoro duration frame')
        if (alignWords && Number(feeds.input_ids.data[index]) === separator)
          wordEdges.push((total + value / 2) / 40)
        total += value
      }
      // The pinned decoder emits exactly 600 samples at 24 kHz per predicted frame.
      duration = total / 40
      wordEdges.push(duration)
      if (!Number.isFinite(duration) || duration <= 0 || duration > 300)
        throw new Error('Invalid Kokoro duration')
      return { waveform: { data: new Float32Array(1) } }
    }, tokenizer)
    return async (text) => {
      await predictor.generate(text, { voice, speed })
      return duration
    }
  }
  return {
    identity: kokoroIdentity(speed, voice),
    async measureDuration(input) {
      const text = englishSpeechText(input)
      const measure = await (durationModel ??= loadDurationModel())
      if (measure) return measure(text)
      const audio = await model.generate(text, { voice, speed })
      return audio.audio.length / audio.sampling_rate
    },
    async synthesize(input) {
      const text = englishSpeechText(input)
      const audio = await model.generate(text, { voice, speed })
      if (alignWords) {
        const measure = await (durationModel ??= loadDurationModel())
        if (measure) {
          const duration = await measure(text)
          if (
            wordEdges.length === input.trim().split(/\s+/u).length + 1 &&
            Math.abs(duration - audio.audio.length / audio.sampling_rate) < 0.026
          )
            return {
              samples: audio.audio,
              sampleRate: audio.sampling_rate,
              wordEdges: [...wordEdges]
            }
        }
      }
      return { samples: audio.audio, sampleRate: audio.sampling_rate }
    }
  }
}

type Inference = (
  inputs: Record<string, RuntimeTensor>
) => Promise<{ waveform: { data: Float32Array } }>
type Tokenize = (
  phones: string,
  options: { truncation: false }
) => { input_ids: RuntimeTensor & { data: BigInt64Array } }

// The pinned JS generate() only knows English voices. Feed the same validated ONNX model
// directly with target-language phonemes and the corresponding length-dependent style.
async function multilingualNarrator(
  language: Exclude<LocalSpeechLanguage, 'en' | 'zh'>,
  directory: string,
  speed: number,
  load: NodeJS.Require,
  model: Inference,
  tokenize: Tokenize,
  shared?: string
): Promise<SpeechSynthesizer> {
  const voice = localKokoroVoice(language)
  const pronounce =
    shared && (language === 'es' || language === 'fr')
      ? await createRomanceFrontend(shared, directory, language)
      : await createKokoroFrontend(directory, language, async (word) => {
          const { phonemize } = load('phonemizer') as {
            phonemize: (word: string, language: string) => Promise<string[]>
          }
          return phonemize(word, 'en-us')
        })
  const bytes = await readFile(
    join(directory, 'node_modules', 'kokoro-js', 'voices', voice + '.bin')
  )
  const styles = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
  if (styles.length !== 510 * 256 || !styles.every(Number.isFinite))
    throw new Error('Invalid local voice data.')
  const { Tensor } = load('@huggingface/transformers') as {
    Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => RuntimeTensor
  }
  const speedTensor = new Tensor('float32', Float32Array.of(speed), [1])
  return {
    identity: kokoroIdentity(speed, voice),
    async synthesize(text) {
      const audio: Float32Array[] = []
      let total = 0
      for (const part of splitPhones(await pronounce(text))) {
        const { input_ids } = tokenize(part, { truncation: false })
        const length = input_ids.data.length - 2
        // The pinned tokenizer splits by character and silently strips unknown symbols.
        if (
          input_ids.data[0] !== 0n ||
          input_ids.data.at(-1) !== 0n ||
          length !== [...part].length ||
          length < 1 ||
          length > 510 ||
          input_ids.data.subarray(1, -1).some((id) => id === 0n)
        )
          throw new Error('Unsupported local speech phonemes.')
        const index = Math.min(length, 509) * 256
        const style = new Tensor('float32', styles.subarray(index, index + 256), [1, 256])
        const samples = (await model({ input_ids, style, speed: speedTensor })).waveform.data
        total += samples.length
        if (
          total * 2 + 44 > 8 * 1024 * 1024 ||
          !samples.length ||
          !samples.every(Number.isFinite) ||
          !samples.some((v) => Math.abs(v) > 0.00001)
        )
          throw new Error('Invalid local speech output.')
        audio.push(samples)
      }
      if (audio.length === 1) return { sampleRate: 24000, samples: audio[0] }
      const samples = new Float32Array(total)
      let offset = 0
      for (const part of audio) {
        samples.set(part, offset)
        offset += part.length
      }
      return { samples, sampleRate: 24000 }
    }
  }
}

function splitPhones(phones: string): string[] {
  const parts: string[] = []
  let part = ''
  for (const word of phones.split(/ +/u)) {
    if (word.length > 510) throw new Error('Local speech word too long.')
    if (part && part.length + 1 + word.length > 510) {
      parts.push(part)
      part = ''
    }
    part = part ? part + ' ' + word : word
  }
  if (part) parts.push(part)
  if (!parts.length || parts.length > 32) throw new Error('Invalid local speech length.')
  return parts
}
