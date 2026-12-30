import { describe, expect, it } from 'vitest'
import { extractSpeakableAnswer, splitSpeakableAnswer, splitChineseAnswer } from './answer-text'

describe('answer speech text preparation', () => {
  it('keeps prose while removing presentation-only Markdown', () => {
    expect(
      extractSpeakableAnswer(
        '# Result\n\n- [Read the paper](https://example.com)\n- `p < 0.05`\n\n```ts\nconsole.log(1)\n```'
      )
    ).toBe('Result\n\nRead the paper\np < 0.05')
  })

  it('skips Markdown tables', () => {
    expect(extractSpeakableAnswer('Before\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nAfter')).toBe(
      'Before\n\nAfter'
    )
  })

  it('keeps prose immediately after a Markdown table', () => {
    expect(extractSpeakableAnswer('\n| A | B |\n|---|---|\n| 1 | 2 |\nAfter the table.')).toBe(
      'After the table.'
    )
  })

  it('splits long answers at sentence boundaries and then hard limits', () => {
    expect(splitSpeakableAnswer('First sentence. Second sentence! Third sentence?', 30)).toEqual([
      'First sentence.',
      'Second sentence!',
      'Third sentence?'
    ])
    expect(splitSpeakableAnswer('a'.repeat(55), 20)).toEqual([
      'a'.repeat(20),
      'a'.repeat(20),
      'a'.repeat(15)
    ])
  })
})

describe('scientific answer fidelity', () => {
  it.each([
    '3.14',
    '0.001',
    'p = 0.032',
    'p < 0.05',
    'p > 0.10',
    'p ≤ 0.05',
    'p ≥ 0.01',
    'A 组 p < 0.05，B 组 p > 0.10。',
    'p<0.05, q>0.1',
    '95% CI: 1.23–2.45',
    'OR = 1.52',
    'β = -0.032',
    '3.14 × 10^-3',
    '1.2e-5',
    'x_i * y_i',
    '2*3*4',
    'x<y>z',
    'A<B>C',
    'x**2+y**2',
    '0.1~0.2~0.3',
    '37.5°C',
    '0.9% NaCl',
    '~0.05',
    'First.Second. 中文。下一句！',
    'p_value = 0.05'
  ])('preserves %s', (value) => {
    expect(splitSpeakableAnswer(extractSpeakableAnswer(value))).toEqual([value])
  })
  it('keeps visible prose, accessible image descriptions and comparisons but not destinations or hidden markup', () => {
    expect(
      extractSpeakableAnswer(
        '> **Result**: <em>p</em> &lt; 0.05. [Paper](https://example.test) ![Plot](chart.png)'
      )
    ).toBe('Result: p < 0.05. Paper Plot')
    expect(extractSpeakableAnswer('<p>p < 0.05 and q > 0.10</p><script>secret()</script>')).toBe(
      'p < 0.05 and q > 0.10'
    )
    expect(extractSpeakableAnswer('A<i>p</i><em>q</em>')).toBe('Apq')
    expect(extractSpeakableAnswer('<p>p < 0.05</p>')).toBe('p < 0.05')
    expect(extractSpeakableAnswer('A<i>p</i> &lt; 0.05 和**正文**内容')).toBe(
      'Ap < 0.05 和正文内容'
    )
    expect(extractSpeakableAnswer('~~~js\nsecret()\n~~~\n\n[A](https://example.test)')).toBe('A')
    expect(extractSpeakableAnswer('A | B\n---|---\n1 | 2\n**After** 0.01')).toBe('After 0.01')
  })
  it.each(['p < 0.05', '3.14 × 10^-3', '1.2e-5', '37.5°C', '0.9% NaCl'])(
    'keeps %s together at the segment boundary',
    (value) => {
      for (let i = 1; i < value.length; i++) {
        const chunks = splitSpeakableAnswer('甲'.repeat(480 - i) + value + '。')
        expect(chunks.some((chunk) => chunk.includes(value))).toBe(true)
        expect(chunks.every((chunk) => chunk.length <= 480)).toBe(true)
      }
    }
  )
  it('keeps surrogate pairs intact and coalesces short paragraphs', () => {
    const input = 'a'.repeat(479) + '🌙 end'
    const chunks = splitSpeakableAnswer(input)
    expect(chunks.join('')).toBe(input)
    expect(chunks.every((chunk) => chunk.isWellFormed())).toBe(true)
    expect(splitSpeakableAnswer('Short.\n\nAgain.')).toEqual(['Short.\n\nAgain.'])
  })
})

describe('Mandarin answer pull boundaries', () => {
  it.each([
    'p < 0.05',
    '2026-12-29',
    '12,345',
    '1.2 × 10^-3',
    '5×10⁻⁶',
    '4.2 mg/mL',
    'R²=0.85',
    'α=0.05',
    'x₁=2',
    '1/2',
    '3 × 4',
    'sampleCountZh'
  ])('keeps %s intact at every boundary', (term) => {
    for (let n = 1; n <= 36; n++) {
      const text = '研'.repeat(n) + term + '中文'.repeat(24)
      const parts = splitChineseAnswer(text, 128)
      expect(parts.join('')).toBe(text)
      expect(parts.some((p) => p.includes(term))).toBe(true)
    }
  })
  it('keeps a short natural first pull while respecting the overall pull budget', () => {
    const first = '下面先介绍这项研究的结论，'
    const rest = '研究结果表明，两组之间存在显著差异。'.repeat(300)
    const parts = splitChineseAnswer(first + rest, 128)
    expect(parts[0]).toBe(first)
    expect(parts.length).toBeLessThanOrEqual(128)
    expect(parts.join('').replaceAll('\n', '')).toBe(first + rest)
    expect(() => splitChineseAnswer('文本', 1)).toThrow()
    expect(() => splitChineseAnswer('，。', 128)).toThrow()
  })
})

it('normalizes prose em dashes before Chinese synthesis segmentation', () => {
  const input = '字与字之间的呼吸——行距、字距、留白，以及标点挤压时的位置。'
  const parts = splitChineseAnswer(input, 128)
  expect(parts.join('')).toBe('字与字之间的呼吸，行距、字距、留白，以及标点挤压时的位置。')
  expect(parts.join('')).not.toContain('—')
})

it.each([
  ['建议在 20-25 °C 下保存', '20到25 °C'],
  ['95% CI: 0.5-1.0', '0.5到1.0'],
  ['温度为 20-25 °C', '20到25 °C'],
  ['范围为 20 - 25 mg/L', '20到25 mg/L'],
  ['剂量为 1-3 mg', '1到3 mg'],
  ['比例为 3:2', '3比2'],
  ['区间为 -10–-5 °C', '-10到-5 °C'],
  ['误差为 3.14 ± 0.02 mg/L', '3.14 ± 0.02 mg/L']
])('preserves the meaning of %s at Mandarin pull boundaries', (source, unit) => {
  for (let n = 1; n <= 36; n++) {
    const pieces = splitChineseAnswer(
      '研'.repeat(n) + source + '。' + '本组作为对照组。'.repeat(6),
      128
    )
    expect(
      pieces.some((piece) => piece.includes(unit)),
      `prefix ${n}`
    ).toBe(true)
  }
})
