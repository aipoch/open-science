import { basename } from 'node:path'
import { gzipSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import { createChineseFrontend, normalizeChineseSpeech } from './kokoro-chinese-frontend.js'
import { localKokoroVoice, kokoroLanguage } from './contracts.js'
import { chineseSpeechIds } from './kokoro-chinese.js'
import { createKokoroNarrator, kokoroIdentity, localNarrationIdentity } from './kokoro.js'

const mocks = vi.hoisted(() => ({ read: vi.fn(), prepare: vi.fn() }))
vi.mock('node:fs', () => ({ readFileSync: mocks.read }))
vi.mock('./runtime.js', () => ({ prepareNarrationRuntime: mocks.prepare }))
const files: Record<string, string> = {
  'segment.bin.gz': '100\n你 1 r\n好 1 a\n不 1 d\n是 1 v\n一 1 m\n样 1 n',
  'pronunciation.bin.gz': JSON.stringify({
    reading: { 你: 'n3', 好: 'h3', 不: 'b4', 是: 's4', 一: 'y1', 样: 'a4' },
    soft: [],
    keep: [],
    er: [],
    keepEr: []
  }),
  'en.bin.gz': JSON.stringify({ AI: 'ai' })
}

describe('Mandarin Kokoro v1.1', () => {
  it('maps Mandarin exclusively to the dedicated voice', async () => {
    expect(localKokoroVoice('zh')).toBe('zm_009')
    expect(kokoroLanguage('zm_009')).toBe('zh')
    await expect(
      createKokoroNarrator('model', 'runtime', 1, false, 1, 'zm_yunyang' as never)
    ).rejects.toThrow('Unsupported local voice')
  })
  it.each([
    ['A 组 p < 0.05，B 组 p > 0.10。', 'A 组 p 小于零点零五，B 组 p 大于零点一零。'],
    ['浓度为 4.2 mg/mL。', '浓度为四点二毫克每毫升。'],
    ['变化为 −2.5%。', '变化为负百分之二点五。'],
    ['总数 12,345。', '总数一万二千三百四十五。'],
    ['总量 1,234,567.89。', '总量一百二十三万四千五百六十七点八九。'],
    ['p = 0.032,123 例随访。', 'p 等于零点零三二，一百二十三例随访。'],
    ['坐标为 (0.12,345.6)。', '坐标为，零点一二，三百四十五点六。'],
    ['结果是 5×10⁻⁶。', '结果是五乘以十的负六次方。'],
    ['日期 2024-02-29。', '日期二零二四年二月二十九日。'],
    ['温度从 −5 °C 到 0 °C。', '温度从负五摄氏度到零摄氏度。']
  ])('normalizes %s', (raw, expected) => expect(normalizeChineseSpeech(raw)).toBe(expected))

  it('keeps phrases together, applies tone changes and loads the English lexicon lazily', () => {
    const read = vi.fn((file: string) => files[file])
    const speak = createChineseFrontend(read)
    expect(speak('你好。')).toEqual(['n2h3.'])
    expect(speak('不是一样。')).toEqual(['b2s4/y2a4.'])
    expect(read).toHaveBeenCalledTimes(2)
    expect(speak('你好，AI')).toEqual(['n2h3, ai'])
    const long = speak('不是'.repeat(500))
    expect(long.length).toBeGreaterThan(1)
    expect(long.every((line) => line.length <= 510)).toBe(true)
    expect(long.join('').replaceAll('/', '')).toBe('b2s4'.repeat(500))
    expect(() => speak('未知字符')).toThrow()
    expect(() => speak('。')).toThrow()
  })

  it('does not drop unknown phones, truncate long input, or accept a padding id as a phone', () => {
    const vocab = { n: 1, '3': 2, x: 0 }
    expect([...chineseSpeechIds('n3', vocab)]).toEqual([0n, 1n, 2n, 0n])
    expect(chineseSpeechIds('n'.repeat(510), vocab)).toHaveLength(512)
    for (const s of ['', 'x', 'n?', 'n'.repeat(511)])
      expect(() => chineseSpeechIds(s, vocab)).toThrow()
  })

  it('uses the verified ORT graph, style N-1 and rejects silent or non-finite output without fallback', async () => {
    const run = vi
      .fn()
      .mockResolvedValue({ waveform: { type: 'float32', data: Float32Array.of(0.2) } })
    const create = vi.fn(async () => ({ run }))
    mocks.prepare.mockResolvedValue((id: string) => {
      expect(id).toBe('onnxruntime-node')
      return {
        InferenceSession: { create },
        Tensor: class {
          constructor(
            readonly type: string,
            readonly data: unknown
          ) {}
        }
      }
    })
    const style = new Float32Array(510 * 256)
    style[4 * 256] = 0.5
    mocks.read.mockImplementation((path: string) => {
      const file = basename(path)
      if (file === 'tokenizer.json')
        return Buffer.from(
          JSON.stringify({ model: { vocab: { n: 1, '2': 2, h: 3, '3': 4, '.': 5 } } })
        )
      if (file === 'zm_009.bin') return Buffer.from(style.buffer)
      return gzipSync(files[file])
    })
    const voice = await createKokoroNarrator('model', 'runtime', 4, false, 1.1, 'zm_009')
    expect(voice.identity).toBe(kokoroIdentity(1.1, 'zm_009'))
    expect(voice.identity).not.toBe(kokoroIdentity(1, 'af_heart'))
    expect(mocks.prepare).toHaveBeenCalledWith('model', 'runtime', 'zh', true)
    expect(create).toHaveBeenCalledWith(
      expect.stringMatching(/model_zh_uint8\.onnx$/),
      expect.objectContaining({ intraOpNumThreads: 4 })
    )
    await expect(voice.synthesize('你好。')).resolves.toMatchObject({ sampleRate: 24000 })
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0].style.data[0]).toBe(0.5)
    expect(run.mock.calls[0][0].speed.data[0]).toBeCloseTo(1.1)
    expect([...run.mock.calls[0][0].input_ids.data]).toEqual([0n, 1n, 2n, 3n, 4n, 5n, 0n])
    for (const v of [0, NaN, Infinity]) {
      run.mockResolvedValueOnce({ waveform: { type: 'float32', data: Float32Array.of(v) } })
      await expect(voice.synthesize('你好。')).rejects.toThrow('Invalid Chinese speech output')
    }
    await expect(createKokoroNarrator('model', 'runtime', 4, true, 1, 'zm_009')).rejects.toThrow()
    expect(create).toHaveBeenCalledOnce()
  })
})

it.each([
  ['✅ 结果可靠。', '结果可靠。'],
  ['配比为３：２。', '配比为三比二。'],
  ['浓度为 5 μg/mL。', '浓度为五微克每毫升。'],
  ['浓度为 1 µmol/L。', '浓度为一微摩尔每升。'],
  ['血压 120/80 mmHg。', '血压一百二十比八十毫米汞柱。'],
  ['剂量为 1-3 mg/kg。', '剂量为一到三毫克每千克。'],
  ['样本分为 A/B 两组。', '样本分为 A 斜杠 B 两组。'],
  ['温度为 -10–-5 °C。', '温度为负十到负五摄氏度。'],
  ['比例为 3:2，计算 20-5。', '比例为三比二，计算二十减五。']
])('normalizes %s for Mandarin narration as well as answers', (input, expected) => {
  expect(normalizeChineseSpeech(input)).toBe(expected)
})

// Exercise the entire text -> pronunciation path with a small, independent reading table.
// Unknown symbols and words must not disappear between normalization and inference.
const expressions = [
  ['5 × 10⁻³', '五乘以十的负三次方'],
  ['95% CI: 0.5-1.0', '百分之九十五置信区间：零点五到一点零'],
  ['95% CI: -1.5--0.5', '百分之九十五置信区间：负一点五到负零点五'],
  ['建议在 20-25 °C 下保存', '建议在二十到二十五摄氏度下保存'],
  ['-10--5 °C', '负十到负五摄氏度'],
  ['10 - 5 = 5', '十减五等于五'],
  ['标点：, 。；？！「」()——……', '标点：，。;？！，......'],
  ['10−5 °C', '十减五摄氏度'],
  ['R²=0.85', 'R的平方等于零点八五'],
  ['x₁=2', 'x下标一等于二'],
  ['x² + R²', 'x的平方加R的平方'],
  ['α=0.05', '阿尔法等于零点零五'],
  ['β≤0.10', '贝塔小于等于零点一零'],
  ['1/2', '二分之一'],
  ['3×4', '三乘以四']
]

it('converts prose em dashes into pauses before phoneme conversion', () => {
  const pronounce = createChineseFrontend((file) => files[file])
  expect(normalizeChineseSpeech('你好——一样')).toBe('你好，一样')
  expect(pronounce('你好——一样')).toEqual(pronounce('你好，一样'))
})

it.each(expressions)('pronounces the complete scientific expression %s', (raw, spoken) => {
  const reading = {
    零: 'ling2',
    一: 'yi1',
    二: 'er4',
    三: 'san1',
    四: 'si4',
    五: 'wu3',
    八: 'ba1',
    九: 'jiu3',
    十: 'shi2',
    百: 'bai3',
    负: 'fu4',
    点: 'dian3',
    分: 'fen1',
    之: 'zhi1',
    到: 'dao4',
    减: 'jian3',
    加: 'jia1',
    乘: 'cheng2',
    以: 'yi3',
    的: 'de5',
    次: 'ci4',
    方: 'fang1',
    平: 'ping2',
    标: 'biao1',
    置: 'zhi4',
    信: 'xin4',
    区: 'qu1',
    间: 'jian1',
    建: 'jian4',
    议: 'yi4',
    在: 'zai4',
    摄: 'she4',
    氏: 'shi4',
    度: 'du4',
    下: 'xia4',
    保: 'bao3',
    存: 'cun2',
    等: 'deng3',
    于: 'yu2',
    小: 'xiao3',
    阿: 'a1',
    尔: 'er3',
    法: 'fa3',
    贝: 'bei4',
    塔: 'ta3'
  }
  const pronounce = createChineseFrontend((file) => {
    if (file === 'en.bin.gz') return JSON.stringify({ R: 'ɑɹ', x: 'ɛks' })
    if (file === 'segment.bin.gz') return files[file]
    return JSON.stringify({ reading, soft: [], keep: [], er: [], keepEr: [] })
  })
  expect(normalizeChineseSpeech(raw)).toBe(spoken)
  expect(pronounce(raw)).toEqual(pronounce(spoken))
})
