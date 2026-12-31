import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  prepare: vi.fn(),
  read: vi.fn(),
  graph: vi.fn(),
  create: vi.fn(),
  run: vi.fn(),
  audio: vi.fn(),
  weights: vi.fn(),
  tokenizer: vi.fn(),
  generate: vi.fn(),
  env: { allowRemoteModels: true, allowLocalModels: false }
}))
vi.mock('./runtime.js', () => ({
  prepareNarrationRuntime: state.prepare,
  isMultilingualCdnEnabled: () => false
}))
vi.mock('node:fs/promises', () => ({ readFile: state.read }))
vi.mock('./kokoro-duration.js', () => ({
  createKokoroDurationModel: state.graph,
  KOKORO_DURATION_OUTPUT: 'duration'
}))

import { normalizeKokoroText } from './kokoro-frontend.js'
import { gzipSync } from 'node:zlib'
import { createKokoroNarrator } from './kokoro.js'

beforeEach(() => {
  vi.clearAllMocks()
  state.read.mockResolvedValue(Buffer.from('installed model'))
  state.graph.mockReturnValue(Buffer.from('derived model'))
  state.run.mockResolvedValue({
    duration: { type: 'int64', data: new BigInt64Array([2n, 4n, 2n]), dims: [3] }
  })
  state.create.mockResolvedValue({ run: state.run })
  state.weights.mockResolvedValue('full-model')
  state.tokenizer.mockResolvedValue('shared-tokenizer')
  state.audio.mockResolvedValue({ audio: new Float32Array(2400), sampling_rate: 24000 })
  const modules = {
    'kokoro-js': {
      KokoroTTS: class {
        constructor(
          private readonly weights: unknown,
          private readonly tokenizer: unknown
        ) {}
        async generate(text: string, options: unknown): Promise<unknown> {
          state.generate(text, options, this.tokenizer)
          if (typeof this.weights !== 'function') return state.audio(text)
          const result = await this.weights({
            input_ids: { type: 'int64', data: new BigInt64Array([0n, 1n, 0n]), dims: [1, 3] },
            style: { type: 'float32', data: new Float32Array(256), dims: [1, 256] },
            speed: { type: 'float32', data: new Float32Array([1]), dims: [1] }
          })
          return { audio: result.waveform.data, sampling_rate: 24000 }
        }
      }
    },
    '@huggingface/transformers': {
      Tensor: class {
        constructor(
          readonly type: string,
          readonly data: Float32Array,
          readonly dims: number[]
        ) {}
      },
      env: state.env,
      AutoTokenizer: { from_pretrained: state.tokenizer },
      StyleTextToSpeech2Model: { from_pretrained: state.weights }
    },
    'onnxruntime-node': {
      Tensor: class {
        constructor(
          readonly type: string,
          readonly data: unknown,
          readonly dims: readonly number[]
        ) {}
      },
      InferenceSession: { create: state.create }
    }
  }
  state.prepare.mockResolvedValue((name: keyof typeof modules) => modules[name])
})

describe('Kokoro duration adapter', () => {
  it.each([
    ['jf_alpha', 'ja', '研究', '研究\t1\t1\t0\tケンキュウ', 'keɴkʲuː'],
    ['ff_siwis', 'fr', 'Bonjour', 'bonjour\tbɔ̃ʒˈuʁ', 'bɔ̃ʒˈuʁ'],
    ['ef_dora', 'es', 'Hola', '', 'ˈola']
  ] as const)(
    'feeds %s phonemes and style to ONNX instead of English generate()',
    async (voice, language, text, dict, phones) => {
      const styles = Buffer.alloc(522240)
      styles.writeFloatLE(0.75, phones.length * 256 * 4)
      state.read.mockImplementation(async (path: string) =>
        path.endsWith('.bin') ? styles : gzipSync(dict)
      )
      const infer = vi.fn(async () => ({ waveform: { data: Float32Array.of(0.5) } }))
      const tok = vi.fn((s: string) => ({
        input_ids: { data: BigInt64Array.from([0n, ...Array(s.length).fill(1n), 0n]) }
      }))
      state.weights.mockResolvedValueOnce(infer)
      state.tokenizer.mockResolvedValueOnce(tok)
      const narrator = await createKokoroNarrator('models', 'runtime', 1, false, 1, voice)
      expect(state.prepare).toHaveBeenCalledWith('models', 'runtime', language)
      expect(narrator.identity).toContain(voice)
      expect(await narrator.synthesize(text)).toMatchObject({
        sampleRate: 24000,
        samples: Float32Array.of(0.5)
      })
      expect(tok).toHaveBeenCalledWith(phones, { truncation: false })
      expect(infer).toHaveBeenCalledWith(
        expect.objectContaining({
          style: expect.objectContaining({
            data: expect.objectContaining({ 0: 0.75 }),
            dims: [1, 256]
          })
        })
      )
      expect(state.generate).not.toHaveBeenCalled()
      if (language === 'ja') {
        await expect(narrator.synthesize('不认识')).rejects.toThrow('Unsupported')
        const long = await narrator.synthesize(Array(130).fill(text).join(' '))
        expect(long.samples.length).toBeGreaterThan(1)
        expect(
          tok.mock.calls
            .slice(1)
            .map(([s]) => s)
            .join(' ')
        ).toBe(Array(130).fill(phones).join(' '))
        expect(tok.mock.calls.every(([s]) => s.length <= 510)).toBe(true)
      }
    }
  )
  it('preserves comparison directions, fractional zeros, signs and percentages', () => {
    expect(normalizeKokoroText('12,5 %', 'es').trim()).toBe('doce coma cinco por ciento')
    expect(normalizeKokoroText('24', 'fr').trim()).toBe('vingt quatre')
  })
  it('distinguishes ranges, scientific notation, sentence commas and negative values', () => {
    expect(normalizeKokoroText('20–25、−3.2 × 10^-4', 'ja').replace(/\s/g, '')).toBe(
      'ニジュウカラニジュウゴ、マイナスサンテンニカケルジュウノマイナスヨンジョウ'
    )
    expect(normalizeKokoroText('1，234', 'ja').trim()).toContain(',')
    expect(normalizeKokoroText('300', 'ja').trim()).toBe('サンビャク')
  })
  it('rejects a foreign script before the English library spells out character names', async () => {
    const narrator = await createKokoroNarrator('models', 'runtime')
    await expect(narrator.synthesize('你好')).rejects.toThrow('Unsupported')
    expect(state.generate).not.toHaveBeenCalled()
  })

  it('drains native initialization before reporting a tokenizer failure', async () => {
    let finish!: (value: string) => void
    state.weights.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        finish = resolve
      })
    )
    state.tokenizer.mockRejectedValueOnce(new Error('tokenizer failed'))
    const settled = vi.fn()
    const result = createKokoroNarrator('models', 'runtime').catch((error) => {
      settled()
      return error
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).not.toHaveBeenCalled()
    finish('full-model')
    expect(await result).toEqual(new Error('tokenizer failed'))
    expect(settled).toHaveBeenCalledOnce()
  })

  it('loads the duration graph only on demand and reuses the existing voice preparation', async () => {
    const narrator = await createKokoroNarrator('models', 'runtime', 2)
    expect((await narrator.synthesize('Heat leaves.')).samples).toHaveLength(2400)
    expect(state.read).not.toHaveBeenCalled()
    expect(state.create).not.toHaveBeenCalled()
    expect(await narrator.measureDuration!('Heat')).toBe(0.2)
    expect(await narrator.measureDuration!('Heat leaves')).toBe(0.2)
    expect(state.read).toHaveBeenCalledOnce()
    expect(state.graph).toHaveBeenCalledWith(Buffer.from('installed model'))
    expect(state.create).toHaveBeenCalledExactlyOnceWith(Buffer.from('derived model'), {
      intraOpNumThreads: 2,
      interOpNumThreads: 1
    })
    expect(state.run).toHaveBeenCalledTimes(2)
    expect(state.audio).toHaveBeenCalledExactlyOnceWith('Heat leaves.')
    expect(
      state.generate.mock.calls.every(
        ([, options, tokenizer]) =>
          JSON.stringify(options) === JSON.stringify({ voice: 'af_heart', speed: 1 }) &&
          tokenizer === 'shared-tokenizer'
      )
    ).toBe(true)
    expect(state.env).toEqual({ allowRemoteModels: false, allowLocalModels: true })
  })

  it('uses full synthesis for an unrecognized model without changing its audio', async () => {
    state.graph.mockReturnValue(undefined)
    const narrator = await createKokoroNarrator('models', 'runtime')
    expect(await narrator.measureDuration!('one')).toBe(0.1)
    expect(await narrator.measureDuration!('two')).toBe(0.1)
    expect(state.read).toHaveBeenCalledOnce()
    expect(state.create).not.toHaveBeenCalled()
    expect(state.audio.mock.calls).toEqual([['one'], ['two']])
  })

  it.each([
    { type: 'float32', data: new Float32Array([2, 4, 2]) },
    { type: 'int64', data: new BigInt64Array([2n]) },
    { type: 'int64', data: new BigInt64Array([2n, 0n, 2n]) },
    { type: 'int64', data: new BigInt64Array([2n, -1n, 2n]) },
    { type: 'int64', data: new BigInt64Array([2n, 12000n, 2n]) }
  ])('rejects invalid duration tensors', async (tensor) => {
    state.run.mockResolvedValue({ duration: tensor })
    const narrator = await createKokoroNarrator('models', 'runtime')
    await expect(narrator.measureDuration!('Heat')).rejects.toThrow('Invalid Kokoro duration')
  })

  it('propagates graph integrity and session failures to the existing worker owner', async () => {
    state.graph.mockImplementationOnce(() => {
      throw new Error('integrity')
    })
    const first = await createKokoroNarrator('models', 'runtime')
    await expect(first.measureDuration!('Heat')).rejects.toThrow('integrity')
    state.create.mockRejectedValueOnce(new Error('session failed'))
    const second = await createKokoroNarrator('models', 'runtime')
    await expect(second.measureDuration!('Heat')).rejects.toThrow('session failed')
  })
})

it('separates Japanese decimal values from the next observation and preserves scientific powers', () => {
  const ja = (s: string): string => normalizeKokoroText(s, 'ja').replace(/\s/g, '')
  expect(ja('0.032,123人')).toBe('ゼロテンゼロサンニ,ヒャクニジュウサン人')
  expect(ja('0.032,123人')).not.toEqual(ja('0.032123人'))
  expect(ja('1,234.56')).toEqual(ja('1234.56'))
  expect(ja('5×10⁻³')).toEqual(ja('5×10^-3'))
  expect(ja('5×10³')).toEqual(ja('5×10^3'))
  expect(ja('−.05')).toEqual(ja('−0.05'))
})

it.each([
  ['图2', 'Figure 2'],
  ['See Figure 2 for details.', 'See Figure 2 for details.'],
  ['See 图 2 for details.', 'See Figure 2 for details.'],
  ['See 圖2 and 表 1.', 'See Figure 2 and Table 1.'],
  ['Refer to the paper by 王 et al. (2023).', 'Refer to the paper by Wang et al. (2023).'],
  ['The paper is titled 水温变化.', 'The paper is titled 水温变化.'],
  ['See the appendix あ for details.', 'See the appendix あ for details.']
])('uses the same English reading for duration and playback: %s', async (input, expected) => {
  const narrator = await createKokoroNarrator('models', 'runtime')
  await narrator.measureDuration!(input)
  await narrator.synthesize(input)
  expect(state.generate.mock.calls.map(([text]) => text)).toEqual([expected, expected])
})

it.each(['实验结论见图 2。', '请检查 AI 回答。', 'これは日本語です。'])(
  'blocks a mismatched English track before inference: %s',
  async (text) => {
    const narrator = await createKokoroNarrator('models', 'runtime')
    await expect(narrator.synthesize(text)).rejects.toThrow('Unsupported')
    await expect(narrator.measureDuration!(text)).rejects.toThrow('Unsupported')
    expect(state.generate).not.toHaveBeenCalled()
  }
)
