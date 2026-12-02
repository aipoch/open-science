import { expect, it } from 'vitest'
import {
  createPdfTranslationSource,
  type PdfTranslationFragment
} from '@aipoch/pdf-translation/reader'
import { fixedFormulaPrefix } from './pdf-formula-prefix'
import { isRangeDashInk } from './pdf-translation-link-verification'

it.each([
  'matched',
  'wrong figure',
  'missing link context',
  'mixed boundary',
  'ordinary letter'
] as const)('copies only a verified prefix before a split expression: %s', (mode) => {
  const f = (y: number, ...items: [number, string][]): PdfTranslationFragment => ({
    pageNumber: 1,
    rect: { x: 0.2, y, width: 0.6, height: 0.009 },
    items: items.map(([index, text]) => ({ index, text }))
  })
  const text = 'See Figure 8. Next,',
    ctrl = mode === 'ordinary letter' ? 'A' : '\u0002'
  const units = [
    {
      id: 'a',
      source: text + ' Other findings (4 XY',
      fragments: [
        f(0.1, [0, text]),
        f(mode === 'mixed boundary' ? 0.1 : 0.12, [1, 'Other findings']),
        f(0.14, [2, '(4 '], [4, 'XY'])
      ]
    },
    { id: 'b', source: ctrl, sourceOnly: true as const, fragments: [f(0.14, [3, ctrl])] },
    { id: 'c', source: 'ab) follow.', fragments: [f(0.14, [5, 'ab) follow.'])] }
  ]
  const source = createPdfTranslationSource({
    resourceRequestKey: 'sample',
    fingerprint: 'sample',
    pages: [{ width: 400, height: 500 }],
    units
  })
  const translated =
    mode === 'wrong figure'
      ? '参见图9。接着，后续说明。'
      : mode === 'missing link context'
        ? '接着，后续说明。'
        : '参见图8。接着，后续说明。'
  const plan = fixedFormulaPrefix(source, 0, translated)
  if (mode === 'matched') {
    expect(plan?.translation).toBe('参见图8。接着，')
    expect(plan?.source).toBe(text)
    expect(plan?.keep).toHaveLength(4)
  } else expect(plan).toBeUndefined()
})

it.each(['dash', 'letter', 'blank', 'broken', 'thick'] as const)(
  'proves only a single thin strip of ink: %s',
  (shape) => {
    const width = 14,
      height = 18,
      bytes = new Uint8ClampedArray(width * height * 4).fill(255)
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const draw =
          shape === 'dash'
            ? y === 8
            : shape === 'broken'
              ? y === 7 || y === 10
              : shape === 'thick'
                ? y >= 5 && y <= 13
                : shape === 'letter'
                  ? y === 8 || (x === 2 && y >= 6 && y <= 11)
                  : false
        if (draw) bytes[(y * width + x) * 4] = 0
      }
    expect(isRangeDashInk(bytes, width, height, 3)).toBe(shape === 'dash')
  }
)
