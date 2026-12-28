import { readPdfTranslationCases } from './fixtures/read-cases.js'
import { expect, it } from 'vitest'
import { resolve } from './paths.js'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { PdfTranslationWriter } from '../src/writer.js'
import { TestCallerRegistry } from './support/callers.js'
import { resolveInlineFractions, type FractionItem } from '../resources/math-fractions.mjs'
import {
  resolveScientificScriptSpans,
  resolveNestedScriptGroups,
  resolveOrdinalSuffixIndices,
  resolveExplicitTransposeIndices,
  resolveExplicitPowerIndices,
  resolveExplicitScriptIndices,
  type ScientificScriptMarker
} from '../resources/scientific-scripts.mjs'

it.each([
  {
    formula: '[2, 5]m',
    suffix: '5]m',
    parts: [
      ['5]', 'CMR10', 0, 40, 7],
      ['m', 'CMMI8', 4, 48, 5]
    ]
  },
  {
    formula: 'ℓ∞',
    suffix: 'ℓ∞',
    parts: [
      ['ℓ', 'CMMI10', 0, 40, 5],
      ['∞', 'CMSY8', -1.6, 46, 6]
    ]
  },
  {
    formula: 'v ′',
    suffix: 'v ′',
    parts: [
      ['v', 'CMBX10', 0, 40, 5],
      ['′', 'CMSY8', 4, 46, 2]
    ]
  },
  {
    formula: '3−q',
    suffix: '−q',
    parts: [
      ['use 3', 'CMR10', 0, 30, 17],
      ['−', 'CMSY8', 4, 48, 4],
      ['q', 'CMMI8', 4, 53, 4]
    ]
  }
] as const)('keeps native script placement for $formula', ({ formula, suffix, parts }) => {
  const source = `Samples use ${formula} as a reference.`,
    target = `样本以 ${formula} 为参考。`,
    markers: ScientificScriptMarker[] = parts.map(([label, fontName, rise, x, width], i) => ({
      label,
      sourceOffset: source.lastIndexOf(label, source.indexOf(formula) + formula.length - 1),
      sourceIndices: [i],
      fontName,
      rise,
      baseline: 100 + rise,
      scale: rise ? 0.73 : 1,
      bounds: [x, 99 + rise, x + width, (rise ? 106 : 109) + rise]
    }))
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual([
    expect.objectContaining({
      label: suffix,
      sourceIndices: formula === '3−q' ? [1, 2] : [0, 1],
      baselineIndex: 0,
      targetOffset: target.indexOf(formula) + formula.length - suffix.length,
      needsInlineReflow: true
    })
  ])
  expect(resolveNestedScriptGroups(source, target.replace(formula, '4'), markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(source, target, [
      ...markers.slice(0, -1),
      { ...markers.at(-1)!, fontName: 'Helvetica' }
    ])
  ).toEqual([])
})

it('preserves an exponent raised above a native exponent', () => {
  const expression = '(3v)−v2qpR v',
    source = `Use ${expression}.`,
    target = `使用 ${expression}。`,
    start = source.indexOf(expression),
    labels = ['(3', 'v', ')', '−', 'v', '2', 'q', 'p', 'R', 'v'],
    offsets = [0, 2, 3, 4, 5, 6, 7, 8, 9, 11],
    fonts = [
      'CMR10',
      'CMMI10',
      'CMR10',
      'CMSY8',
      'CMMI8',
      'CMR6',
      'CMMI10',
      'CMMI8',
      'CMMI10',
      'CMMI8'
    ],
    rises = [0, 0, 0, 4, 4, 6.8, 0, 4, 0, 4],
    markers: ScientificScriptMarker[] = labels.map((label, i) => ({
      label,
      sourceOffset: start + offsets[i],
      sourceIndices: [i],
      fontName: fonts[i],
      scale: i === 5 ? 0.55 : rises[i] ? 0.73 : 1,
      rise: rises[i],
      baseline: 100 + rises[i],
      bounds: [30 + i * 5, 98 + rises[i], 34 + i * 5, 109 + rises[i]]
    }))
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual([
    {
      label: expression,
      sourceOffset: start,
      targetOffset: target.indexOf(expression),
      sourceIndices: labels.map((_label, index) => index),
      baselineIndex: 2,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, target.replace('v2', 'v3'), markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(source, target, [
      ...markers.slice(0, 5),
      { ...markers[5], rise: 4, baseline: 104 },
      ...markers.slice(6)
    ])
  ).toEqual([])
})

it('uses sentence boundaries to match repeated ratios in different rows', () => {
  const expression = 'qR 4/7',
    source = `Expect ${expression} items. The upper bound is ${expression}.`,
    target = `上限是 ${expression}。共有 ${expression} 个条目。`,
    start = source.indexOf(expression),
    markers: ScientificScriptMarker[] = [
      {
        label: 'qR',
        sourceOffset: start,
        sourceIndices: [3],
        fontName: 'CMMI10',
        scale: 1,
        rise: 0,
        baseline: 100,
        bounds: [30, 98, 45, 109]
      },
      {
        label: '4',
        sourceOffset: start + 3,
        sourceIndices: [4],
        fontName: 'CMR8',
        scale: 0.73,
        rise: 4,
        baseline: 104,
        bounds: [46, 103, 50, 109]
      }
    ]
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual([
    {
      label: 'qR 4',
      sourceOffset: start,
      targetOffset: target.lastIndexOf(expression),
      sourceIndices: [3, 4],
      baselineIndex: 3,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, target.replace(' 个条目', ''), markers)).toEqual([])
  expect(resolveNestedScriptGroups(source, target.replace('/7 个', '/9 个'), markers)).toEqual([])
})

it.each([
  {
    expression: 'mQ(R)/|R||Q|',
    fonts: [
      'CMMI10',
      'CMMI8',
      'CMR10',
      'CMMI10',
      'CMR10',
      'CMMI10',
      'CMSY10',
      'CMMI10',
      'CMSY10',
      'CMSY8',
      'CMMI8',
      'CMSY8'
    ],
    rises: [0, -1.6, 0, 0, 0, 0, 0, 0, 0, 4, 4, 4],
    shared: 0,
    baselineIndex: 1,
    changed: 'mQ(R)/|R||S|'
  },
  {
    expression: '(3x)−x−2r|S(z)|T',
    fonts: [
      'CMMI10',
      'CMR10',
      'CMSY8',
      'CMMI8',
      'CMSY8',
      'CMR8',
      'CMMI10',
      'CMSY8',
      'CMMI8',
      'CMR8',
      'CMMI8',
      'CMR8',
      'CMSY8',
      'CMMI10'
    ],
    rises: [0, 0, 4, 4, 4, 4, 0, 4, 4, 4, 4, 4, 4, 0],
    shared: 2,
    baselineIndex: 2,
    changed: '(3x)−x−4r|S(z)|T'
  }
])('keeps every native script level in an inline expression: $expression', (sample) => {
  const prefix = 'We use ',
    source = prefix + sample.expression + '.',
    target = '这里使用 ' + sample.expression + '。',
    sourceOffset = prefix.length + sample.shared,
    label = sample.expression.slice(sample.shared),
    markers: ScientificScriptMarker[] = Array.from(label, (glyph, index) => ({
      label: glyph,
      sourceOffset: sourceOffset + index,
      sourceIndices: [index + 1],
      fontName: sample.fonts[index],
      scale: sample.rises[index] ? 0.73 : 1,
      rise: sample.rises[index],
      baseline: 100 + sample.rises[index],
      bounds: [30 + index * 5, 98 + sample.rises[index], 34 + index * 5, 109 + sample.rises[index]]
    }))
  if (sample.shared)
    markers.unshift({
      label: source.slice(0, sourceOffset),
      sourceOffset: 0,
      sourceIndices: [0],
      fontName: 'CMR10',
      scale: 1,
      rise: 0,
      baseline: 100,
      bounds: [5, 98, 29, 109]
    })
  const offsets = Array.from(label, (_glyph, index) => index + 1)
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual([
    {
      label,
      sourceOffset,
      targetOffset: target.indexOf(label),
      sourceIndices: offsets,
      baselineIndex: sample.baselineIndex,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(
    resolveNestedScriptGroups(source, target.replace(sample.expression, sample.changed), markers)
  ).toEqual([])
  const raisedIndex = markers.findIndex(({ rise }) => rise > 0)
  const flat = markers.map((marker, index) =>
    index === raisedIndex ? { ...marker, baseline: 100, rise: 0 } : marker
  )
  expect(resolveNestedScriptGroups(source, target, flat)).toEqual([])
})

it('proves a logarithmic order exponent with extracted spacing', () => {
  const source = 'Rate Q O(1/ log log m).',
    target = '速率约为 Q^O(1/log log m)。',
    labels = ['Q', 'O', '(1', '/', 'log log', 'm', ')'],
    starts = [5, 7, 8, 10, 12, 20, 21],
    markers: ScientificScriptMarker[] = labels.map((label, i) => ({
      label,
      sourceOffset: starts[i],
      sourceIndices: [i],
      fontName: i === 0 ? 'CMMI10' : i === 1 || i === 3 || i === 5 ? 'CMMI8' : 'CMR8',
      scale: i === 0 ? 1 : 0.73,
      rise: i === 0 ? 0 : 4,
      baseline: i === 0 ? 100 : 104,
      bounds: [30 + i * 5, i === 0 ? 100 : 103, 34 + i * 5, i === 0 ? 107 : 109]
    }))
  expect(resolveExplicitScriptIndices(source, target, markers, 10)).toEqual([1, 2, 3, 4, 5, 6])
  expect(
    resolveExplicitScriptIndices(source, target.replace('log log', 'log'), markers, 10)
  ).toEqual([])
  expect(resolveExplicitScriptIndices(source, target + target, markers, 10)).toEqual([])
  expect(
    resolveExplicitScriptIndices(
      source,
      target,
      [...markers.slice(0, 4), { ...markers[4], baseline: 100, rise: 0 }, ...markers.slice(5)],
      10
    )
  ).toEqual([])
})

it('keeps the native membership range with a parenthesized indexed variable', () => {
  const expression = '(bk)k∈J',
    prefix = 'Consider ',
    source = `${prefix}${expression} for comparison.`,
    target = `考虑序列 ${expression}。`,
    start = prefix.length,
    labels = [`${prefix}(`, 'b', 'k', ')', 'k', '∈', 'J'],
    fonts = ['CMR12', 'CMMI12', 'CMMI8', 'CMR12', 'CMMI8', 'CMSY8', 'CMMI8'],
    offsets = [
      0,
      ...labels
        .slice(0, -1)
        .map((_label, i) => labels.slice(0, i + 1).reduce((sum, label) => sum + label.length, 0))
    ],
    markers: ScientificScriptMarker[] = labels.map((label, i) => {
      const lowered = [2, 4, 5, 6].includes(i)
      return {
        label,
        sourceOffset: offsets[i],
        sourceIndices: [4 + i],
        fontName: fonts[i],
        scale: lowered ? 0.67 : 1,
        rise: lowered ? -1.8 : 0,
        baseline: lowered ? 48.2 : 50,
        bounds: i === 0 ? [20, 47, 45, 59] : [41 + i * 5, 47, 45 + i * 5, lowered ? 52 : 59]
      }
    })
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual([
    {
      label: 'bk)k∈J',
      sourceOffset: start + 1,
      targetOffset: target.indexOf(expression) + 1,
      sourceIndices: [5, 6, 7, 8, 9, 10],
      baselineIndex: 7,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, target.replace('∈J', '∈K'), markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(
      source,
      target,
      markers.map((marker, i) => (i === 5 ? { ...marker, rise: 0, baseline: 50 } : marker))
    )
  ).toEqual([])
})

it('keeps a native exponent attached to its complete function call', () => {
  const expression = 'qR3(W)k',
    source = `The model predicts ${expression} for early samples.`,
    translation = `该模型对早期样本的预测值为 ${expression}。`,
    sourceOffset = source.indexOf('(W)k'),
    glyphs = [
      { label: '(', fontName: 'CMR10', start: 20, end: 22, bottom: 47, top: 58 },
      { label: 'W', fontName: 'CMMI10', start: 23, end: 31, bottom: 50, top: 58 },
      { label: ')', fontName: 'CMR10', start: 32, end: 34, bottom: 47, top: 58 },
      { label: 'k', fontName: 'CMMI8', start: 35, end: 39, bottom: 54, top: 59 }
    ],
    markers: ScientificScriptMarker[] = glyphs.map((glyph, index) => ({
      sourceOffset: sourceOffset + index,
      sourceIndices: [6 + index],
      label: glyph.label,
      fontName: glyph.fontName,
      bounds: [glyph.start, glyph.bottom, glyph.end, glyph.top],
      baseline: index === 3 ? 54 : 50,
      scale: index === 3 ? 0.73 : 1,
      rise: index === 3 ? 4 : 0
    }))
  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
    {
      label: '(W)k',
      sourceOffset,
      targetOffset: translation.indexOf('(W)k'),
      sourceIndices: [6, 7, 8, 9],
      baselineIndex: 8,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  for (const changed of ['qX3(W)k', 'qR3(W)k2', `${expression}，${expression}`]) {
    expect(
      resolveNestedScriptGroups(source, translation.replace(expression, changed), markers)
    ).toEqual([])
  }
  expect(
    resolveNestedScriptGroups(source, translation, [
      ...markers.slice(0, 3),
      { ...markers[3], baseline: 50, rise: 0 }
    ])
  ).toEqual([])
})

it('retains the raised numerator of a native inline ratio', () => {
  const source = 'The normalized value is rX 4/7.',
    target = '归一化后的数值是 rX 4/7。',
    sourceOffset = source.indexOf('rX'),
    markers: ScientificScriptMarker[] = [
      {
        label: 'rX',
        sourceOffset,
        sourceIndices: [2],
        fontName: 'CMMI10',
        scale: 1,
        rise: 0,
        baseline: 50,
        bounds: [10, 48, 24, 58]
      },
      {
        label: '4',
        sourceOffset: sourceOffset + 3,
        sourceIndices: [3],
        fontName: 'CMR8',
        scale: 0.73,
        rise: 4,
        baseline: 54,
        bounds: [25, 54, 29, 60]
      }
    ]
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual([
    {
      label: 'rX 4',
      sourceOffset,
      targetOffset: target.indexOf('rX'),
      sourceIndices: [2, 3],
      baselineIndex: 2,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, target.replace('/7', '/8'), markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(source, target, [
      markers[0],
      { ...markers[1], baseline: 50, rise: 0 }
    ])
  ).toEqual([])
})

it('keeps a shared comparison glyph and its native lowered index together', () => {
  const source = 'The interval is 1 < 𝑥max ≤ 8.',
    translation = '区间为 1 < 𝑥max ≤ 8。',
    label = '< 𝑥max',
    sourceOffset = source.indexOf(label),
    markers: ScientificScriptMarker[] = [
      {
        sourceOffset,
        label: '< 𝑥',
        scale: 1,
        rise: 0,
        baseline: 50,
        sourceIndices: [4],
        bounds: [20, 50, 33, 56]
      },
      {
        sourceOffset: sourceOffset + '< 𝑥'.length,
        label: 'max',
        scale: 0.73,
        rise: -1.4,
        baseline: 48.6,
        sourceIndices: [5],
        bounds: [33.2, 48.5, 41, 52.5]
      }
    ]
  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
    {
      sourceOffset,
      targetOffset: translation.indexOf(label),
      label,
      sourceIndices: [4, 5],
      baselineIndex: 4,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, translation.replace('max', 'min'), markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(source, translation, [
      markers[0],
      { ...markers[1], sourceIndices: [6] }
    ])
  ).toEqual([])
})

it('preserves separately painted blackboard capitals and their lowered letters', () => {
  const source = 'The model uses Kq beside Kq.',
    translation = '模型在 Kq 旁使用 Kq。',
    starts = [...source.matchAll(/Kq/g)].map(({ index }) => index),
    targets = [...translation.matchAll(/Kq/g)].map(({ index }) => index),
    markers: ScientificScriptMarker[] = starts.flatMap((sourceOffset, index) => [
      {
        sourceOffset,
        label: 'K',
        scale: 1,
        rise: 0,
        baseline: 680,
        fontName: index ? 'MSBM10' : 'SAMPLE+MSBM10',
        sourceIndices: [index * 3],
        bounds: [100, 680, 107, 688]
      },
      {
        sourceOffset: sourceOffset + 1,
        label: 'q',
        scale: 0.7,
        rise: -1.5,
        baseline: 678.5,
        fontName: 'CMMI8',
        sourceIndices: [index * 3 + 1],
        bounds: [107.2, 677, 111, 682]
      }
    ])
  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual(
    starts.map((sourceOffset, index) => ({
      sourceOffset,
      targetOffset: targets[index],
      label: 'Kq',
      sourceIndices: [index * 3, index * 3 + 1],
      baselineIndex: index * 3,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }))
  )
  for (const changed of ['模型使用 Kq。', '模型在 Kq 旁使用 Kq2。', translation + ' Kq'])
    expect(resolveNestedScriptGroups(source, changed, markers)).toEqual([])
  expect(resolveNestedScriptGroups(source, translation, markers.slice(0, 2))).toEqual([])
  expect(
    resolveNestedScriptGroups(
      source,
      translation,
      markers.map((marker) =>
        marker.label === 'q' ? { ...marker, rise: 0, baseline: 680 } : marker
      )
    )
  ).toEqual([])
})

it('keeps each raised capital attached to its original blackboard base', () => {
  const source = 'The set is compact in RX and converges pointwise in RX.',
    target = '该集合在 RX 中紧，并在 RX 中逐点收敛。',
    starts = [...source.matchAll(/RX/gu)].map(({ index }) => index),
    targets = [...target.matchAll(/RX/gu)].map(({ index }) => index),
    markers: ScientificScriptMarker[] = starts.flatMap((sourceOffset, index) => [
      {
        sourceOffset,
        label: 'R',
        scale: 1,
        rise: 0,
        baseline: 80,
        fontName: 'MSBM10',
        sourceIndices: [index * 3],
        bounds: [100, 80, 108.2, 88.2]
      },
      {
        sourceOffset: sourceOffset + 1,
        label: 'X',
        scale: 0.67,
        rise: 4.32,
        baseline: 84.32,
        fontName: 'CMMI8',
        sourceIndices: [index * 3 + 1],
        bounds: [108.7, 84.32, 115.5, 89.76]
      }
    ])
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual(
    starts.map((sourceOffset, index) => ({
      sourceOffset,
      targetOffset: targets[index],
      label: 'RX',
      sourceIndices: [index * 3, index * 3 + 1],
      baselineIndex: index * 3,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }))
  )
  expect(resolveNestedScriptGroups(source, target.replace('RX', 'RY'), markers)).toEqual([])
  expect(resolveNestedScriptGroups(source, target.replace('RX', 'RX×k'), markers)).toEqual([])
  expect(resolveNestedScriptGroups(source, target, markers.slice(0, 2))).toEqual([])
})

it('keeps exact blackboard dimensions beside their original set relation', () => {
  const source = 'Consider Zk and a sample ∈ Zk.',
    translation = '考虑 Zk 及样本 ∈ Zk。',
    [first, second] = [...source.matchAll(/Zk/gu)].map(({ index }) => index),
    pair = (offset: number, index: number): ScientificScriptMarker[] => [
      {
        sourceOffset: offset,
        label: 'Z',
        scale: 1,
        rise: 0,
        baseline: 680,
        fontName: 'MSBM10',
        sourceIndices: [index],
        bounds: [100, 680, 107, 688]
      },
      {
        sourceOffset: offset + 1,
        label: 'k',
        scale: 0.67,
        rise: 4.2,
        baseline: 684.2,
        fontName: 'CMMI8',
        sourceIndices: [index + 1],
        bounds: [107.5, 684.2, 112, 688.1]
      }
    ],
    markers: ScientificScriptMarker[] = [
      ...pair(first, 1),
      {
        sourceOffset: second - 2,
        label: '∈',
        scale: 1,
        rise: 0,
        baseline: 680,
        fontName: 'CMSY10',
        sourceIndices: [3],
        bounds: [91, 679, 98, 686]
      },
      ...pair(second, 4)
    ]

  const groups = resolveNestedScriptGroups(source, translation, markers)
  expect(groups.map(({ label, sourceIndices }) => [label, sourceIndices])).toEqual([
    ['Zk', [1, 2]],
    ['Zk', [4, 5]]
  ])
  expect(groups.every((group) => group.nativeScriptGroup && group.needsInlineReflow)).toBe(true)
  expect(resolveNestedScriptGroups(source, translation.replace('∈', '⊂'), markers)).toEqual([])
})

it('keeps the raised order and lowered index attached to their blackboard letter', () => {
  const source = 'We use P(t)4r.',
    translation = '此处使用 P(t)4r。',
    start = source.indexOf('P'),
    runs = [
      ['P', 'MSBM10', 0, [100, 680, 107, 687]],
      ['(', 'CMR7', 5.2, [107.9, 684.1, 109.8, 691]],
      ['t', 'CMMI7', 5.2, [110.5, 685.1, 113.8, 689]],
      [')', 'CMR7', 5.2, [114.4, 684.1, 116.2, 691]],
      ['4', 'CMR7', -2.7, [107.5, 677.2, 110.6, 682]],
      ['r', 'CMMI7', -2.7, [111.1, 677.2, 114, 681.9]]
    ] as const,
    markers = runs.map(([label, fontName, rise, bounds], index): ScientificScriptMarker => ({
      label,
      fontName,
      sourceOffset: start + index,
      rise,
      baseline: 680 + rise,
      scale: index ? 0.7 : 1,
      bounds: [...bounds],
      sourceIndices: [index]
    }))
  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
    {
      sourceOffset: start,
      targetOffset: translation.indexOf('P'),
      label: 'P(t)4r',
      sourceIndices: [0, 1, 2, 3, 4, 5],
      baselineIndex: 0,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, translation.replace('4r', '5r'), markers)).toEqual([])
  expect(resolveNestedScriptGroups(source, translation, markers.slice(0, -1))).toEqual([])
  const displaced = markers.map((marker) =>
    marker.label === '4' ? { ...marker, baseline: 680, rise: 0 } : marker
  )
  expect(resolveNestedScriptGroups(source, translation, displaced)).toEqual([])
})

it.each(['separate base', 'shared base'] as const)(
  'keeps both native exponent levels by the decimal base (%s)',
  (variant) => {
    const source = 'A bound 17x3 gives a count.',
      translation = '上界为 17x3。',
      base = variant === 'shared base' ? 'bound 17' : '17',
      firstOffset = source.indexOf('x'),
      runs = [
        [base, 'CMR10', firstOffset - base.length, 680, [100, 680, 108, 687]],
        ['x', 'CMMI7', firstOffset, 684, [109, 683.9, 113, 687.2]],
        ['3', 'CMR5', firstOffset + 1, 687, [114.25, 686.9, 116.9, 690.3]]
      ] as const,
      markers = runs.map(
        ([label, fontName, sourceOffset, baseline, bounds], index): ScientificScriptMarker => ({
          label,
          fontName,
          sourceOffset,
          rise: baseline - 680,
          baseline,
          scale: [1, 0.7, 0.5][index],
          bounds: [...bounds],
          sourceIndices: [index]
        })
      ),
      label = variant === 'shared base' ? 'x3' : '17x3'

    expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
      {
        sourceOffset: source.indexOf(label),
        targetOffset: translation.indexOf(label),
        label,
        sourceIndices: variant === 'shared base' ? [1, 2] : [0, 1, 2],
        baselineIndex: 0,
        nativeScriptGroup: true,
        needsInlineReflow: true
      }
    ])
    expect(resolveNestedScriptGroups(source, translation.replace('17', '19'), markers)).toEqual([])
    expect(
      resolveNestedScriptGroups(
        source,
        translation,
        markers.map((marker) => (marker.label === '3' ? { ...marker, baseline: 684 } : marker))
      )
    ).toEqual([])
  }
)

it.each(['native', 'flat', 'missing base', 'different target'] as const)(
  'keeps a lowered index on a native difference symbol (%s)',
  (variant) => {
    const source = 'Estimate ∆z.',
      target = variant === 'different target' ? '估计∆k。' : '估计∆z。',
      offset = source.indexOf('∆'),
      index: ScientificScriptMarker = {
        label: 'z',
        sourceOffset: offset + 1,
        scale: 0.7,
        rise: variant === 'flat' ? 0 : -1.5,
        sourceIndices: [4],
        bounds: [108, 699, 112, 704]
      },
      markers: ScientificScriptMarker[] = [index]
    if (variant !== 'missing base') {
      markers.push({
        label: '∆',
        sourceOffset: offset,
        scale: 1,
        rise: 0,
        sourceIndices: [3],
        bounds: [100, 700, 108, 708]
      })
    }
    expect(resolveScientificScriptSpans(source, target, markers)).toEqual(
      variant === 'native'
        ? [
            {
              start: 3,
              end: 4,
              scale: 0.7,
              rise: -1.5,
              sourceIndices: [4],
              sourceOffsets: [offset + 1]
            }
          ]
        : []
    )
  }
)

it('retains lowered indices when an unchanged product uses the equivalent delta glyph', () => {
  const source = 'Measure ∆p∆r.',
    target = '测量 ΔpΔr。',
    markers = [...source.matchAll(/∆[a-z]/gu)].flatMap(({ index, 0: pair }, i) => [
      {
        label: pair[0],
        sourceOffset: index,
        scale: 1,
        rise: 0,
        sourceIndices: [i * 2],
        bounds: [100 + i * 14, 700, 108 + i * 14, 708]
      },
      {
        label: pair[1],
        sourceOffset: index + 1,
        scale: 0.7,
        rise: -1.5,
        sourceIndices: [i * 2 + 1],
        bounds: [108 + i * 14, 699, 112 + i * 14, 704]
      }
    ])
  expect(resolveScientificScriptSpans(source, target, markers).map(({ start }) => start)).toEqual([
    4, 6
  ])
  expect(
    resolveScientificScriptSpans(source, target.replace('Δp', 'Δk'), markers).map(
      ({ start }) => start
    )
  ).toEqual([6])
  expect(resolveScientificScriptSpans(source, target, [markers[1], markers[3]])).toEqual([])
})

it.each([
  'valid',
  'missing-body',
  'foreign-body',
  'nonadjacent',
  'raised',
  'changed-call',
  'distant',
  'missing-bounds'
] as const)('keeps native lowered callee scripts before repeated arguments: %s', (fault) => {
  const source = 'Use Qr(t) and Qr(t).',
    target = '使用Qr(t)与Qr(t)。',
    markers: ScientificScriptMarker[] = [...source.matchAll(/Qr\(t\)/gu)].flatMap((m, n) => [
      {
        label: 'Q',
        sourceOffset: m.index,
        scale: 1,
        rise: 0,
        sourceIndices: [10 + n * 5],
        bounds: [100 + n * 40, 700, 108 + n * 40, 708]
      },
      {
        label: 'r',
        sourceOffset: m.index + 1,
        scale: 2 / 3,
        rise: -1.8,
        sourceIndices: [11 + n * 5],
        bounds: [108 + n * 40, 698.5, 112 + n * 40, 704]
      }
    ])
  for (const marker of markers) {
    if (fault === 'foreign-body' && marker.label === 'Q') marker.label = 'R'
    if (fault === 'nonadjacent' && marker.label === 'r') marker.sourceIndices[0]++
    if (fault === 'raised' && marker.label === 'r') marker.rise = 1.8
    if (fault === 'distant' && marker.label === 'r') marker.bounds = [130, 698.5, 134, 704]
    if (fault === 'missing-bounds') delete marker.bounds
  }
  const spans = resolveScientificScriptSpans(
    source,
    fault === 'changed-call' ? target.replaceAll('(t)', '(u)') : target,
    fault === 'missing-body' ? markers.filter((m) => m.label !== 'Q') : markers
  )
  expect(spans).toEqual(
    fault === 'valid'
      ? [...target.matchAll(/Qr\(t\)/gu)].map((m, n) => ({
          start: m.index + 1,
          end: m.index + 2,
          scale: 2 / 3,
          rise: -1.8,
          sourceIndices: [11 + n * 5],
          sourceOffsets: [[...source.matchAll(/Qr\(t\)/gu)][n].index + 1]
        }))
      : []
  )
})

it.each([
  'valid',
  'flat',
  'missing-lower',
  'foreign-object',
  'far-factor',
  'far-index',
  'misaligned-body',
  'raised-index',
  'different-index-size',
  'changed-target',
  'extra-target',
  'identifier-suffix',
  'invalid-bounds'
] as const)('keeps a complete native indexed product: %s', (fault) => {
  const source = 'Use aijbkl.',
    translation = '使用 aijbkl。',
    offset = source.indexOf('aijbkl'),
    markers: ScientificScriptMarker[] = [
      {
        label: 'a',
        sourceOffset: offset,
        sourceIndices: [10],
        scale: 1,
        rise: 0,
        bounds: [100, 98, 105, 105]
      },
      {
        label: 'ij',
        sourceOffset: offset + 1,
        sourceIndices: [11],
        scale: 0.7,
        rise: -1.5,
        bounds: [105.4, 98.5, 111.4, 103]
      },
      {
        label: 'b',
        sourceOffset: offset + 3,
        sourceIndices: [12],
        scale: 1,
        rise: 0,
        bounds: [112, 98, 117, 105]
      },
      {
        label: 'kl',
        sourceOffset: offset + 4,
        sourceIndices: [13],
        scale: 0.7,
        rise: -1.5,
        bounds: [117.4, 98.5, 124.4, 103]
      }
    ]
  if (fault === 'flat')
    for (const marker of markers) {
      marker.scale = 1
      marker.rise = 0
    }
  if (fault === 'missing-lower') markers.pop()
  if (fault === 'foreign-object') markers[2].sourceIndices = [14]
  if (fault === 'far-factor')
    for (const marker of markers.slice(2))
      marker.bounds = marker.bounds!.map((v, i) => v + (i % 2 === 0 ? 20 : 0)) as [
        number,
        number,
        number,
        number
      ]
  if (fault === 'far-index') markers[1].bounds = [120, 98.5, 126, 103]
  if (fault === 'misaligned-body') markers[2].rise = 2
  if (fault === 'raised-index') markers[1].rise = 1.5
  if (fault === 'different-index-size') markers[3].scale = 0.6
  if (fault === 'invalid-bounds') markers[1].bounds = [106, 98.5, 105, 103]
  const target =
    fault === 'changed-target'
      ? '使用 aijbkm。'
      : fault === 'extra-target'
        ? translation + ' aijbkl'
        : fault === 'identifier-suffix'
          ? translation.replace('aijbkl', 'aijbkl_')
          : translation
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual(
    fault === 'valid'
      ? [
          {
            sourceOffset: offset,
            targetOffset: translation.indexOf('aijbkl'),
            label: 'aijbkl',
            sourceIndices: [10, 11, 12, 13],
            baselineIndex: 10,
            indexedProduct: true
          }
        ]
      : []
  )
})

it.each(['valid', 'missing', 'extra', 'changed'] as const)(
  'preserves both native lowered factors or the complete source product: %s',
  async (fault) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.HelveticaOblique),
      page = pdf.addPage([612, 792]),
      registry = new TestCallerRegistry(),
      caller = registry.acquire({ leaseId: 'indexed-product', surface: 'electron' }),
      source = 'Value aijbkl is stable.',
      translation =
        fault === 'missing'
          ? '结果保持稳定。'
          : fault === 'extra'
            ? '结果 aijbkl aijbkl 保持稳定。'
            : fault === 'changed'
              ? '结果 aijbkm 保持稳定。'
              : '结果 aijbkl 保持稳定。'
    page.drawText('Value ', { font, size: 12, x: 40, y: 700 })
    let x = 40 + font.widthOfTextAtSize('Value ', 12)
    for (const [text, size, y] of [
      ['a', 12, 700],
      ['ij', 8, 698.2],
      ['b', 12, 700],
      ['kl', 8, 698.2]
    ] as const) {
      page.drawText(text, { font, size, x, y })
      x += font.widthOfTextAtSize(text, size) + 0.2
    }
    page.drawText(' is stable.', { font, size: 12, x, y: 700 })
    page.drawText('Unchanged nearby label.', { font, size: 10, x: 400, y: 650 })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const bytes = await new PdfTranslationWriter(() => resolve('resources/worker.mjs')).generate(
        {
          id: 'indexed-product',
          data: await pdf.save(),
          pages: [{ width: 612, height: 792 }],
          preserveUnsupported: true,
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 40 / 612, y: 78 / 792, width: 400 / 612, height: 20 / 792 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      task = getDocument({ data: bytes!, useSystemFonts: true })
      const document = await task.promise,
        items = (await (await document.getPage(1)).getTextContent()).items.filter(
          (i) => 'str' in i
        ),
        factors = ['a', 'ij', 'b', 'kl'].map((label) => items.find((i) => i.str === label)!)
      expect(
        items
          .filter((i) => i.transform[5] > 680)
          .map((i) => i.str)
          .join('')
          .replace(/\s/gu, '')
      ).toBe((fault === 'valid' ? translation : source).replace(/\s/gu, ''))
      expect(factors.every(Boolean)).toBe(true)
      for (const [base, lower] of [
        [factors[0], factors[1]],
        [factors[2], factors[3]]
      ]) {
        expect(base.transform[3]).toBeCloseTo(12, 3)
        expect(lower.transform[3]).toBeCloseTo(8, 3)
        expect(lower.transform[5] - base.transform[5]).toBeCloseTo(-1.8, 2)
      }
      expect(factors[0].transform[5]).toBeCloseTo(factors[2].transform[5], 3)
      expect(items.find((item) => item.str === 'Unchanged nearby label.')!.transform).toEqual([
        10, 0, 0, 10, 400, 650
      ])
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each(
  readPdfTranslationCases<{
    name: string
    source: string
    translation: string
    markers: ScientificScriptMarker[]
    expected: ReturnType<typeof resolveNestedScriptGroups>
  }>('spaced-native-script-groups.jsonl')
)('proves spaced native script ownership: $name', ({ source, translation, markers, expected }) => {
  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual(expected)
  for (const suffix of ['q', '2', '_', '′', '\u0302', '𝑎']) {
    expect(
      resolveNestedScriptGroups(
        source,
        translation.replace(expected[0].label, expected[0].label + suffix),
        markers
      )
    ).toEqual([])
  }
  for (const target of [
    translation + ` Z ${expected[0].label}`,
    translation.replace('Z', 'Y'),
    translation.replace(expected[0].label, 'C')
  ])
    expect(resolveNestedScriptGroups(source, target, markers)).toEqual([])
  for (const change of [
    'flat',
    'size',
    'offset',
    'gap',
    'nan',
    'missing',
    'duplicate',
    'index',
    'prefix',
    'far-above',
    'bounds'
  ] as const) {
    const m = markers.map((marker) => ({ ...structuredClone(marker) }))
    if (change === 'flat') m[1].rise = 0
    if (change === 'size') m[1].scale = 1
    if (change === 'offset') m[1].sourceOffset++
    if (change === 'gap') m[1].bounds = [120, 104, 124, 109]
    if (change === 'nan') m[0].rise = NaN
    if (change === 'missing') m.shift()
    if (change === 'duplicate') m.push({ ...m[1] })
    if (change === 'index') m[1].sourceIndices = [15]
    if (change === 'prefix') m[0].label = 'word Z'
    if (change === 'far-above') m[1].rise = 50
    if (change === 'bounds') m[0].bounds = [90, 100, 80, 108]
    expect(resolveNestedScriptGroups(source, translation, m)).toEqual([])
  }
  if (markers.length === 3) {
    for (const change of ['upper', 'scale', 'alignment', 'far-below']) {
      const m = markers.map((marker) => ({ ...structuredClone(marker) }))
      if (change === 'upper') m[2].rise = 4
      if (change === 'scale') m[2].scale = 0.6
      if (change === 'alignment') m[2].bounds = [87, 97.5, 91, 102.5]
      if (change === 'far-below') m[2].rise = -50
      expect(resolveNestedScriptGroups(source, translation, m)).toEqual([])
    }
  }
})

it.each(['s+', 's−'])('keeps native signed subscript tokens complete (%s)', (label) => {
  const source = `😀 Use ${label}.`,
    translation = `使用${label}。`,
    offset = source.indexOf(label)
  const markers = [
    {
      label: label[0],
      sourceOffset: offset,
      sourceIndices: [10],
      scale: 1,
      rise: 0,
      bounds: [100, 100, 104, 104.5]
    },
    {
      label: label[1],
      sourceOffset: offset + 1,
      sourceIndices: [11],
      scale: 0.7,
      rise: -1.5,
      bounds: [104.5, 98.5, 109, 102.8]
    }
  ] satisfies ScientificScriptMarker[]
  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
    {
      sourceOffset: offset,
      targetOffset: translation.indexOf(label),
      label,
      sourceIndices: [10, 11],
      baselineIndex: 10
    }
  ])
  for (const suffix of ['q', '2', '_', '′', '\u0302', '𝑎', '+', '−']) {
    expect(
      resolveNestedScriptGroups(source, translation.replace(label, label + suffix), markers)
    ).toEqual([])
    const longer = source.replace(label, label + suffix)
    expect(resolveNestedScriptGroups(longer, translation, markers)).toEqual([])
  }
  for (const target of [
    '使用s。',
    translation.replace(label, label === 's+' ? 's−' : 's+'),
    translation + label
  ])
    expect(resolveNestedScriptGroups(source, target, markers)).toEqual([])
  for (const change of [
    'same-level',
    'same-size',
    'far-below',
    'distant',
    'duplicate',
    'missing',
    'indices',
    'offset',
    'nan',
    'bounds'
  ] as const) {
    const m = structuredClone(markers)
    if (change === 'same-level') m[1].rise = 0
    if (change === 'same-size') m[1].scale = 1
    if (change === 'far-below') m[1].rise = -100
    if (change === 'distant') m[1].bounds = [130, 98, 135, 102]
    if (change === 'duplicate') m.push({ ...m[1], sourceIndices: [12] })
    if (change === 'missing') m.shift()
    if (change === 'indices') m[1].sourceIndices = [12]
    if (change === 'offset') m[1].sourceOffset++
    if (change === 'nan') m[1].scale = NaN
    if (change === 'bounds') m[1].bounds = [] as unknown as [number, number, number, number]
    expect(resolveNestedScriptGroups(source, translation, m)).toEqual([])
  }
})

it.each(['xzt', 'xzj', 'xz<t', 'ab2', 'ab≥2'])(
  'preserves three native cascading subscript runs (%s)',
  (label) => {
    const source = `😀 Use ${label}.`,
      translation = `😀使用${label}。`,
      offset = source.indexOf(label)
    const markers = [
      {
        label: label[0],
        sourceOffset: offset,
        sourceIndices: [10],
        scale: 1,
        rise: 0,
        bounds: [100, 100, 105, 104.5]
      },
      {
        label: label[1],
        sourceOffset: offset + 1,
        sourceIndices: [11],
        scale: 0.7,
        rise: -1.5,
        bounds: [105.2, 98.5, 108.5, 101.7]
      },
      {
        label: label.slice(2),
        sourceOffset: offset + 2,
        sourceIndices: [12],
        scale: 0.5,
        rise: -2.5,
        bounds: [108.8, 97.5, 112, 100.6]
      }
    ] satisfies ScientificScriptMarker[]
    expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
      {
        sourceOffset: offset,
        targetOffset: translation.indexOf(label),
        label,
        sourceIndices: [10, 11, 12],
        baselineIndex: 10
      }
    ])
    for (const target of [
      translation.replace(label, 'uvw'),
      translation + label,
      translation.replace(label, ''),
      translation.replace(label, label + '′'),
      translation.replace(label, '𝑎' + label),
      translation.replace(label, label + '\u0302'),
      translation.replace(label, label + '_'),
      translation.replace(label, label + 'a')
    ])
      expect(resolveNestedScriptGroups(source, target, markers)).toEqual([])
    for (const change of [
      'empty',
      'nan',
      'duplicate',
      'indices',
      'offset',
      'flat',
      'same-level',
      'same-point',
      'far-below',
      'distant',
      'overlap',
      'missing',
      'raised'
    ] as const) {
      const m = structuredClone(markers)
      if (change === 'empty') m[2].bounds = [] as unknown as [number, number, number, number]
      if (change === 'nan') m[2].rise = NaN
      if (change === 'duplicate') m.push({ ...m[2], sourceIndices: [13] })
      if (change === 'indices') m[2].sourceIndices = [14]
      if (change === 'offset') m[2].sourceOffset++
      if (change === 'flat') m[1].rise = m[2].rise = 0
      if (change === 'same-level') m[2].rise = m[1].rise
      if (change === 'same-point') m[2].scale = m[1].scale
      if (change === 'far-below') m[2].rise = -100
      if (change === 'distant') m[2].bounds = [140, 97.5, 145, 100.6]
      if (change === 'overlap') m[2].bounds = [105.2, 97.5, 110, 100.6]
      if (change === 'missing') m.shift()
      if (change === 'raised') m[2].rise = 1
      expect(resolveNestedScriptGroups(source, translation, m)).toEqual([])
    }
    const source2 = `${source} ${label}.`,
      translation2 = `${translation}与${label}。`,
      delta = source2.lastIndexOf(label) - offset
    const twice = [
      ...markers,
      ...markers.map((m) => ({
        ...m,
        sourceOffset: m.sourceOffset + delta,
        sourceIndices: m.sourceIndices.map((i) => i + 10)
      }))
    ]
    expect(
      resolveNestedScriptGroups(source2, translation2, twice).map((g) => g.targetOffset)
    ).toEqual([translation2.indexOf(label), translation2.lastIndexOf(label)])
    expect(resolveNestedScriptGroups(source2, translation, twice)).toEqual([])
  }
)

it.each([
  'z00',
  'z0L',
  ...readPdfTranslationCases<{ label: string }>('native-perpendicular-script-token.jsonl').map(
    (record) => record.label
  )
])('keeps short paired native token %s subject to the full native proof', (label) => {
  const source = `😀 Use ${label}.`,
    translation = `😀使用${label}。`,
    offset = source.indexOf(label)
  const markers = [
    {
      label: label[0],
      sourceOffset: offset,
      sourceIndices: [10],
      scale: 1,
      rise: 0,
      bounds: [100, 100, 104, 104.5]
    },
    {
      label: label[1],
      sourceOffset: offset + 1,
      sourceIndices: [11],
      scale: 0.7,
      rise: 3.615,
      bounds: [104.1, 103.6, 107.5, 108.4]
    },
    {
      label: label[2],
      sourceOffset: offset + 2,
      sourceIndices: [12],
      scale: 0.7,
      rise: -2.542,
      bounds: [104.1, 97.45, 107.5, 102.1]
    }
  ] satisfies ScientificScriptMarker[]
  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
    {
      sourceOffset: offset,
      targetOffset: translation.indexOf(label),
      label,
      sourceIndices: [10, 11, 12],
      baselineIndex: 10
    }
  ])
  for (const target of [
    translation.replace(label, 'z01'),
    translation + label,
    translation.replace(label, label + '′'),
    translation.replace(label, label + '_'),
    translation.replace(label, label + '⊥')
  ])
    expect(resolveNestedScriptGroups(source, target, markers)).toEqual([])
  for (const change of ['bounds', 'indices', 'level', 'flat', 'duplicate', 'offset'] as const) {
    const altered = structuredClone(markers)
    if (change === 'bounds') altered[2].bounds = [120, 97, 125, 102]
    if (change === 'indices') altered[2].sourceIndices = [18]
    if (change === 'level') altered[2].rise = 3
    if (change === 'flat') altered[1].rise = altered[2].rise = 0
    if (change === 'duplicate') altered.push({ ...altered[2], sourceIndices: [18] })
    if (change === 'offset') altered[2].sourceOffset++
    expect(resolveNestedScriptGroups(source, translation, altered)).toEqual([])
  }
  expect(resolveNestedScriptGroups('abc', 'abc', markers)).toEqual([])
})

it.each([
  'exact',
  'repeated',
  'surrogate-prefix',
  'flat',
  'same-level',
  'different-scale',
  'nan',
  'empty-bounds',
  'inverted-bounds',
  'distant',
  'unaligned',
  'far-below',
  'wrong-adjacency',
  'duplicate-marker',
  'missing-base',
  'changed',
  'extra-target',
  'source-prefix',
  'source-underscore',
  'target-underscore',
  'source-combining',
  'target-combining',
  'source-prime',
  'target-prime',
  'oversized-label'
] as const)('preserves complete paired native script groups (%s)', (kind) => {
  let source = 'Constant cFP322.',
    translation = '常数cFP322。'
  if (kind === 'repeated') {
    source += ' And cFP322.'
    translation += '与cFP322。'
  }
  if (kind === 'surrogate-prefix') {
    source = '😀 ' + source
    translation = '😀更多' + translation
  }
  if (kind === 'changed') translation = '常数cFP321。'
  if (kind === 'extra-target') translation += 'cFP322'
  if (kind === 'source-prefix') source = 'AcFP322'
  if (kind === 'source-underscore') source = '_cFP322'
  if (kind === 'target-underscore') translation = 'cFP322_'
  if (kind === 'source-combining') source = 'cFP322\u0302'
  if (kind === 'target-combining') translation = 'cFP322\u0302'
  if (kind === 'source-prime') source = 'cFP322′'
  if (kind === 'target-prime') translation = "cFP322'"
  if (kind === 'oversized-label') {
    source = 'cFP1282'
    translation = source
  }
  const offset = source.indexOf('cFP'),
    upper = kind === 'oversized-label' ? 'FP128' : 'FP32',
    markers = [
      {
        label: 'c',
        sourceOffset: offset,
        sourceIndices: [10],
        scale: 1,
        rise: 0,
        bounds: [100, 100, 104, 104.5]
      },
      {
        label: upper,
        sourceOffset: offset + 1,
        sourceIndices: [11],
        scale: 0.7,
        rise: 3.615,
        bounds: [104.1, 103.6, 118.5, 108.4]
      },
      {
        label: '2',
        sourceOffset: offset + 1 + upper.length,
        sourceIndices: [12],
        scale: 0.7,
        rise: -2.542,
        bounds: [104.4, 97.45, 107.5, 102.1]
      }
    ] satisfies ScientificScriptMarker[]
  if (kind === 'flat') markers[1].rise = 0
  if (kind === 'same-level') markers[2].rise = 2
  if (kind === 'different-scale') markers[2].scale = 0.55
  if (kind === 'nan') markers[1].rise = NaN
  if (kind === 'empty-bounds') markers[1].bounds = [] as unknown as [number, number, number, number]
  if (kind === 'inverted-bounds') markers[1].bounds = [120, 103, 110, 108]
  if (kind === 'distant') markers[1].bounds = [140, 103, 154, 108]
  if (kind === 'unaligned') markers[2].bounds = [105.5, 97, 108, 102]
  if (kind === 'far-below') {
    markers[2].rise = -20
    markers[2].bounds = [104.4, 80, 107.5, 84]
  }
  if (kind === 'wrong-adjacency') markers[2].sourceIndices = [15]
  if (kind === 'duplicate-marker') markers.push({ ...markers[1], sourceIndices: [16] })
  if (kind === 'missing-base') markers.shift()
  const groups = resolveNestedScriptGroups(source, translation, markers)
  expect(groups).toEqual(
    ['exact', 'repeated', 'surrogate-prefix'].includes(kind)
      ? [
          {
            sourceOffset: offset,
            targetOffset: translation.indexOf('cFP322'),
            label: 'cFP322',
            sourceIndices: [10, 11, 12],
            baselineIndex: 10
          }
        ]
      : []
  )
})

it.each(['FP32', '0'])(
  'moves or safely retains a complete paired native script stack (%s)',
  async (upper) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman)
    const samples = ['move', 'changed', 'count', 'reordered', 'prime', 'unchanged'].map((kind) => {
      const page = pdf.addPage([600, 800])
      page.drawText('Constant ', { font, size: 10, x: 40, y: 700 })
      page.drawText('c', { font, size: 10, x: 85, y: 700 })
      page.drawText(upper, { font, size: 7, x: 89.5, y: 703.6 })
      page.drawText('2', { font, size: 7, x: 89.5, y: 697.45 })
      page.drawText(' stays stable.', { font, size: 10, x: 107, y: 700 })
      const source = `Constant c${upper}2 stays stable.`,
        translated =
          kind === 'changed'
            ? `常数c${upper}1保持稳定。`
            : kind === 'count'
              ? `常数c${upper}2和c${upper}2保持稳定。`
              : kind === 'reordered'
                ? `常数c2${upper}保持稳定。`
                : kind === 'prime'
                  ? `常数c${upper}2′保持稳定。`
                  : kind === 'unchanged'
                    ? source
                    : `原来的量化常数c${upper}2在这里保持稳定。`,
        retained = kind !== 'move' && kind !== 'unchanged'
      return { kind, source, translated, retained }
    })
    const bytes = await pdf.save(),
      registry = new TestCallerRegistry(),
      caller = registry.acquire({ leaseId: 'paired-stack', surface: 'electron' }),
      original = getDocument({ data: bytes.slice(), useSystemFonts: true })
    let target: ReturnType<typeof getDocument> | undefined
    try {
      const result = await new PdfTranslationWriter(() =>
        resolve('resources/worker.mjs')
      ).generateDetailed(
        {
          id: 'paired-stack',
          data: bytes,
          pages: pdf.getPages().map((page) => page.getSize()),
          preserveUnsupported: true,
          units: samples.map(({ source, translated }, index) => ({
            source,
            translation: translated,
            fragments: [
              {
                pageNumber: index + 1,
                rect: { x: 39 / 600, y: 85 / 800, width: 340 / 600, height: 40 / 800 }
              }
            ]
          }))
        },
        caller.lease
      )
      expect(result!.layoutFailures).toEqual(
        samples.flatMap(({ retained }, index) =>
          retained
            ? [
                {
                  unitIndex: index,
                  code: 'unsupported-layout',
                  phase: 'planning',
                  pageNumbers: [index + 1],
                  fragmentCount: 1
                }
              ]
            : []
        )
      )
      target = getDocument({ data: result!.data, useSystemFonts: true })
      for (const [index, { kind, source, translated, retained }] of samples.entries()) {
        const before = (
            await (await (await original.promise).getPage(index + 1)).getTextContent()
          ).items.filter((i) => 'str' in i),
          after = (
            await (await (await target.promise).getPage(index + 1)).getTextContent()
          ).items.filter((i) => 'str' in i),
          select = (items: typeof before): typeof before =>
            ['c', upper, '2'].map((text) => items.find((i) => i.str.trim() === text)!)
        const a = select(before),
          b = select(after)
        expect(a.every(Boolean) && b.every(Boolean), kind).toBe(true)
        for (let i = 0; i < 3; i++) {
          expect(b[i].transform.slice(0, 4)).toEqual(a[i].transform.slice(0, 4))
          for (const coordinate of [4, 5])
            expect(b[i].transform[coordinate] - b[0].transform[coordinate]).toBeCloseTo(
              a[i].transform[coordinate] - a[0].transform[coordinate],
              3
            )
        }
        if (kind === 'move') expect(b[0].transform[4]).not.toBe(a[0].transform[4])
        else {
          const snapshot = (items: typeof before): Array<{ text: string; transform: number[] }> =>
            items
              .filter((i) => i.str.trim())
              .map((i) => ({
                text: i.str.trim(),
                transform: i.transform.map((n) => +n.toFixed(3))
              }))
          expect(snapshot(after), kind).toEqual(snapshot(before))
        }
        expect(
          after
            .map((i) => i.str)
            .join('')
            .replace(/\s/gu, '')
        ).toContain((retained ? source : translated).replace(/\s/gu, ''))
      }
    } finally {
      await target?.destroy()
      await original.destroy()
      caller.release()
      registry.dispose()
    }
  }
)

it.each([
  'exact',
  'folded',
  'surrogate-prefix',
  'flat',
  'equal-size',
  'raised',
  'missing-base',
  'wrong-adjacency',
  'distant',
  'far-below',
  'no-vertical-overlap',
  'empty-bounds',
  'nan',
  'duplicate-marker',
  'mixed-source-prefix',
  'mixed-source-suffix',
  'mixed-target-prefix',
  'mixed-target-suffix',
  'ascii-collision',
  'font-collision',
  'extra-target',
  'changed-letter',
  'operator',
  'math-digit',
  'citation',
  'nested',
  'independent-formula'
] as const)('preserves complete native mathematical-letter groups (%s)', (kind) => {
  let source = 'Block 𝐵𝑐 size.',
    translation = '块𝐵𝑐大小。'
  if (kind === 'folded') translation = '块Bc大小。'
  if (kind === 'surrogate-prefix') {
    source = '😀 Block 𝐵𝑐 size.'
    translation = '😀𝐴 条件下的Bc大小。'
  }
  if (kind === 'mixed-source-prefix') source = 'A𝐵𝑐 size.'
  if (kind === 'mixed-source-suffix') source = '𝐵𝑐x size.'
  if (kind === 'mixed-target-prefix') translation = '𝐴Bc'
  if (kind === 'mixed-target-suffix') translation = 'Bc𝒅'
  if (kind === 'ascii-collision') {
    source += ' Bc'
    translation = 'Bc'
  }
  if (kind === 'font-collision') {
    source += ' 𝑩𝒄'
    translation = 'Bc'
  }
  if (kind === 'extra-target') translation = 'Bc和Bc'
  if (kind === 'changed-letter') translation = 'Bd'
  if (kind === 'operator') {
    source = 'Block 𝐵𝛁 size.'
    translation = '𝐵𝛁'
  }
  if (kind === 'math-digit') {
    source = 'Block 𝐵𝟏 size.'
    translation = 'B1'
  }
  if (kind === 'citation') {
    source = 'Reference 𝐵𝑐.'
    translation = '引用Bc。'
  }
  if (kind === 'nested') {
    source = 'Block 𝐵𝑐𝑑.'
    translation = 'Bcd'
  }
  const offset = source.indexOf('𝐵'),
    suffix = [...source.slice(offset)][1],
    markers = [
      {
        label: '𝐵',
        sourceOffset: offset,
        sourceIndices: [10],
        scale: 1,
        rise: 0,
        bounds: [0, 100, 6, 107]
      },
      {
        label: suffix,
        sourceOffset: offset + 2,
        sourceIndices: [11],
        scale: 0.72,
        rise: -1.5,
        bounds: [6.7, 98.5, 10, 102]
      }
    ] satisfies ScientificScriptMarker[]
  if (kind === 'flat') markers[1].rise = 0
  if (kind === 'equal-size') markers[1].scale = 1
  if (kind === 'raised' || kind === 'citation') markers[1].rise = 2
  if (kind === 'wrong-adjacency') markers[1].sourceIndices = [14]
  if (kind === 'distant') markers[1].bounds = [40, 98, 44, 103]
  if (kind === 'far-below') {
    markers[1].rise = -100
    markers[1].bounds = [6.7, 0, 10, 4]
  }
  if (kind === 'no-vertical-overlap') markers[1].bounds = [6.7, 94, 10, 98]
  if (kind === 'empty-bounds') markers[1].bounds = [] as unknown as [number, number, number, number]
  if (kind === 'nan') markers[1].rise = NaN
  if (kind === 'missing-base') markers.shift()
  if (kind === 'duplicate-marker') markers.push({ ...markers[1], sourceIndices: [12] })
  if (kind === 'independent-formula') markers.length = 0
  const groups = resolveNestedScriptGroups(source, translation, markers),
    expected = ['exact', 'folded', 'surrogate-prefix'].includes(kind)
  expect(groups).toHaveLength(expected ? 1 : 0)
  if (expected) {
    const label = kind === 'exact' ? '𝐵𝑐' : 'Bc'
    expect(groups[0]).toEqual({
      sourceOffset: offset,
      targetOffset: translation.indexOf(label),
      label,
      sourceIndices: [10, 11],
      baselineIndex: 10
    })
    expect(source.slice(groups[0].sourceOffset, groups[0].sourceOffset + 4)).toBe('𝐵𝑐')
    expect(translation.slice(groups[0].targetOffset, groups[0].targetOffset + label.length)).toBe(
      label
    )
  }
})

it('maps repeated mathematical identifiers in order without borrowing a missing native group', () => {
  const source = '𝐵𝑐 and 𝐵𝑐',
    translation = '😀Bc与Bc',
    markers: ScientificScriptMarker[] = [0, 9].flatMap((offset, index) => [
      {
        label: '𝐵',
        sourceOffset: offset,
        sourceIndices: [index * 2],
        scale: 1,
        rise: 0,
        bounds: [0, 100, 6, 107]
      },
      {
        label: '𝑐',
        sourceOffset: offset + 2,
        sourceIndices: [index * 2 + 1],
        scale: 0.72,
        rise: -1.5,
        bounds: [6.7, 98.5, 10, 102]
      }
    ])
  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
    { sourceOffset: 0, targetOffset: 2, label: 'Bc', sourceIndices: [0, 1], baselineIndex: 0 },
    { sourceOffset: 9, targetOffset: 5, label: 'Bc', sourceIndices: [2, 3], baselineIndex: 2 }
  ])
  expect(resolveNestedScriptGroups(source, translation, markers.slice(2))).toEqual([
    { sourceOffset: 9, targetOffset: 5, label: 'Bc', sourceIndices: [2, 3], baselineIndex: 2 }
  ])
  expect(resolveNestedScriptGroups(source, 'Bc', markers)).toEqual([])
})

it.each([
  ['σ', 17, 100, 10, false],
  [', σ', 17, 100, 10, false],
  ['; x', 17, 100, 10, false],
  [', . . . , q', 17, 100, 10, false],
  [', . . . , σ', 17, 100, 10, false],
  [', . . , q', 17, 100, 10, true],
  ['text q', 17, 100, 10, true],
  [', . . . , q', 5, 100, 10, true],
  [', word', 17, 100, 10, true],
  [', σ', 5, 100, 10, true],
  [', σ', 17, 110, 10, true],
  [', σ', 17, 100, 7, true]
])(
  'distinguishes paired scripts beside a punctuation-prefixed base from a fraction: %s/%s/%s/%s',
  (text, right, baseline, fontSize, fraction) => {
    const items: FractionItem[] = [
      { i: 1, text, fontSize, baseline, bounds: [0, 97, right, 108] },
      { i: 2, text: '2', fontSize: 7, baseline: 104, bounds: [18, 103, 22, 110] },
      { i: 3, text: '1', fontSize: 7, baseline: 96, bounds: [18, 95, 22, 102] }
    ]
    const fractions = resolveInlineFractions(items, 100, 10)
    expect(fractions.map((value) => value.label)).toEqual(fraction ? ['2/1'] : [])
    if (fraction) expect(fractions[0].indices).toEqual([2, 3])
  }
)

it('keeps native paired scripts after an ellipsis-prefixed variable out of division', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([160, 140]),
    base = ', . . . , q',
    right = 20 + font.widthOfTextAtSize(base, 10)
  page.drawText(base, { x: 20, y: 100, size: 10, font })
  page.drawText('U', { x: right, y: 103.6, size: 7, font })
  page.drawText('k', { x: right, y: 97.5, size: 7, font })
  const task = getDocument({ data: await pdf.save(), useSystemFonts: true })
  try {
    const content = await (await (await task.promise).getPage(1)).getTextContent(),
      items: FractionItem[] = content.items.flatMap((item, i) =>
        'str' in item && item.str.trim()
          ? [
              {
                i,
                text: item.str,
                fontSize: item.height,
                baseline: item.transform[5],
                bounds: [
                  item.transform[4],
                  item.transform[5],
                  item.transform[4] + item.width,
                  item.transform[5] + item.height
                ] as [number, number, number, number]
              }
            ]
          : []
      )
    expect(items.map((item) => item.text)).toEqual([base, 'U', 'k'])
    expect(resolveInlineFractions(items, 100, 10)).toEqual([])
    expect(resolveInlineFractions(items.slice(1), 100, 10).map((value) => value.label)).toEqual([
      'U/k'
    ])
  } finally {
    await task.destroy()
  }
})

it.each(
  readPdfTranslationCases<{
    name: string
    source: string
    translation: string
    markers: ScientificScriptMarker[]
    expected: Array<{ start: number; end: number; rise?: number; scale?: number }>
    sourceOffsets?: number[]
  }>('scientific-script-identity-and-ambiguity.jsonl')
)('$name', ({ source, translation, markers, expected, sourceOffsets }) => {
  const spans = resolveScientificScriptSpans(source, translation, markers)
  expect(spans).toHaveLength(expected.length)
  expect(spans).toMatchObject(expected)
  if (sourceOffsets) expect(spans[0].sourceOffsets).toEqual(sourceOffsets)
})

it.each([
  {
    name: 'finite numeric alphabet retains its native matrix exponent',
    change: 'none',
    accepted: true
  },
  {
    name: 'finite alphabet dimensions are not restricted to N and D',
    change: 'letters',
    accepted: true
  },
  {
    name: 'single native matrix exponent run keeps its full identity',
    change: 'single',
    accepted: true
  },
  {
    name: 'changed finite alphabet cannot borrow a native exponent',
    change: 'values',
    accepted: false
  },
  {
    name: 'changed dimension cannot borrow a native exponent',
    change: 'dimension',
    accepted: false
  },
  {
    name: 'extra finite-set occurrence cannot borrow one exponent',
    change: 'extra',
    accepted: false
  },
  { name: 'prose in braces is not a finite numeric alphabet', change: 'prose', accepted: false },
  {
    name: 'ordinary closing brace plus letters is not an exponent',
    change: 'not-set',
    accepted: false
  },
  { name: 'flat dimension is not a native raised exponent', change: 'flat', accepted: false },
  {
    name: 'mixed script scales cannot prove one matrix exponent',
    change: 'scale',
    accepted: false
  },
  { name: 'mixed script rises cannot prove one matrix exponent', change: 'rise', accepted: false },
  {
    name: 'raised closing brace cannot prove a body attachment',
    change: 'brace-rise',
    accepted: false
  },
  {
    name: 'small closing brace cannot prove a body attachment',
    change: 'brace-size',
    accepted: false
  },
  {
    name: 'missing closing brace cannot prove a body attachment',
    change: 'missing-brace',
    accepted: false
  },
  {
    name: 'duplicate closing brace cannot prove unique attachment',
    change: 'duplicate-brace',
    accepted: false
  },
  {
    name: 'missing dimension glyph cannot prove a complete exponent',
    change: 'missing',
    accepted: false
  },
  { name: 'unowned dimension glyph cannot prove an exponent', change: 'unowned', accepted: false },
  {
    name: 'shared dimension glyph cannot prove unique ownership',
    change: 'shared',
    accepted: false
  },
  {
    name: 'missing native dimension bounds cannot prove attachment',
    change: 'bounds',
    accepted: false
  },
  {
    name: 'dimension in the next column cannot own this brace',
    change: 'detached',
    accepted: false
  },
  { name: 'overlapping nearby dimension cannot own this brace', change: 'left', accepted: false },
  {
    name: 'baseline dimension bounds cannot prove a raised attachment',
    change: 'baseline',
    accepted: false
  }
])('$name', ({ change, accepted }) => {
  const dimension = change === 'letters' ? 'M×K' : 'N×D',
    source =
      change === 'prose'
        ? `{ab} ${dimension}`
        : change === 'not-set'
          ? `} ${dimension}`
          : `R ∈ {0, 1}${dimension}`,
    translation =
      change === 'values'
        ? `采用 R ∈ {0,2}${dimension}`
        : change === 'dimension'
          ? '采用 R ∈ {0,1}N×K'
          : change === 'extra'
            ? `采用 R ∈ {0,1}${dimension}，R ∈ {0,1}${dimension}`
            : `采用 ${source.replace('0, 1', '0,1')}`,
    offset = source.indexOf(dimension),
    markers: ScientificScriptMarker[] = [
      {
        sourceOffset: source.indexOf('}'),
        label: '}',
        scale: change === 'brace-size' ? 0.7 : 1,
        rise: change === 'brace-rise' ? 3 : 0,
        sourceIndices: [0],
        bounds: [0, -3, 4, 8]
      },
      ...[...dimension].map((label, index): ScientificScriptMarker => ({
        sourceOffset: offset + index,
        label,
        scale: change === 'flat' ? 1 : change === 'scale' && index === 1 ? 0.6 : 0.73,
        rise: change === 'flat' ? 0 : change === 'rise' && index === 1 ? 4.2 : 3.958,
        sourceIndices:
          change === 'unowned' && index === 1
            ? []
            : [change === 'shared' && index === 1 ? 1 : index + 1],
        bounds:
          change === 'bounds' && index === 0
            ? undefined
            : [
                [5, 13.5, 19][index] + (change === 'detached' ? 30 : change === 'left' ? -5 : 0),
                change === 'baseline' ? -3 : 3,
                [12, 17.5, 25][index] + (change === 'detached' ? 30 : change === 'left' ? -5 : 0),
                (index === 1 ? 7.5 : 9) - (change === 'baseline' ? 6 : 0)
              ]
      }))
    ]
  if (change === 'single')
    markers.splice(1, 3, { ...markers[1], label: dimension, bounds: [5, 3, 25, 9] })
  if (change === 'missing-brace') markers.shift()
  if (change === 'duplicate-brace') markers.push({ ...markers[0], sourceIndices: [4] })
  if (change === 'missing') markers.splice(2, 1)
  const spans = resolveScientificScriptSpans(source, translation, markers)
  expect(spans).toHaveLength(accepted ? 1 : 0)
  if (accepted) {
    const start = translation.indexOf(dimension)
    expect(spans[0]).toMatchObject({
      start,
      end: start + dimension.length,
      scale: 0.73,
      rise: 3.958
    })
    expect(spans[0].sourceIndices).toEqual(change === 'single' ? [1] : [1, 2, 3])
  }
})

it.each([
  {
    name: 'spacing hat',
    source: 'At Hˆi.',
    translation: '采用Hˆi。',
    scale: 2 / 3,
    rise: -1,
    accepted: true
  },
  {
    name: 'spacing hat with native space',
    source: 'At Wˆ i.',
    translation: '采用Wˆ i。',
    scale: 2 / 3,
    rise: -1,
    accepted: true
  },
  {
    name: 'combining hat',
    source: 'At H\u0302i.',
    translation: '采用H\u0302i。',
    scale: 2 / 3,
    rise: -1,
    accepted: true
  },
  {
    name: 'changed base',
    source: 'At Hˆi.',
    translation: '采用Wˆi。',
    scale: 2 / 3,
    rise: -1,
    accepted: false
  },
  {
    name: 'changed hat spelling',
    source: 'At Hˆi.',
    translation: '采用H\u0302i。',
    scale: 2 / 3,
    rise: -1,
    accepted: false
  },
  {
    name: 'ordinary baseline',
    source: 'At Hˆi.',
    translation: '采用Hˆi。',
    scale: 1,
    rise: 0,
    accepted: false
  },
  {
    name: 'missing occurrence',
    source: 'At Hˆi and Hˆi.',
    translation: '采用Hˆi。',
    scale: 2 / 3,
    rise: -1,
    accepted: false
  }
])(
  'keeps native subscript ownership after a $name',
  ({ source, translation, scale, rise, accepted }) => {
    const offset = source.indexOf('i'),
      spans = resolveScientificScriptSpans(source, translation, [
        { sourceOffset: offset, label: 'i', scale, rise, sourceIndices: [17] }
      ])
    expect(spans).toEqual(
      accepted
        ? [
            {
              start: translation.indexOf('i'),
              end: translation.indexOf('i') + 1,
              scale,
              rise,
              sourceIndices: [17],
              sourceOffsets: [offset]
            }
          ]
        : []
    )
  }
)

it.each(
  readPdfTranslationCases<{
    name: string
    source: string
    markers: ScientificScriptMarker[]
    expected: number[]
  }>('native-ordinal-suffixes.jsonl')
)('$name', ({ source, markers, expected }) => {
  expect(resolveOrdinalSuffixIndices(source, markers, 12)).toEqual(expected)
})

it('generates scientific subscripts from actual PDF objects', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  const samples = [
    { kind: 'extra-occurrence' },
    { kind: 'changed-punctuation' },
    { kind: 'grouped-dimension', scripted: { prefix: 'k', labels: ['2', 'x', '2'] } },
    { kind: 'raised-matrix-dimension', scripted: { prefix: 'R', labels: ['K', '×', 'H'] } },
    { kind: 'variable-before-prose-qualifier', scripted: { prefix: 'd', labels: ['model'] } },
    { kind: 'named-variable', scripted: { prefix: 'rate', labels: ['q'] } },
    { kind: 'indexed-expression', scripted: { prefix: 'H', labels: ['j', '-', '2'] } },
    { kind: 'multiple-regions', scripted: { prefix: 'H', labels: ['j'] } },
    { kind: 'explicit-transpose', scripted: { prefix: 'J', labels: ['T'] } },
    { kind: 'parenthesized-coordinate', scripted: { prefix: 'x', labels: ['(', 'k', ')'] } },
    { kind: 'standalone-parenthesized-index', scripted: { prefix: '', labels: ['(', 'q', ')'] } },
    { kind: 'indexed-range', scripted: { prefix: 'x', labels: ['1', '...', 'N'] } },
    { kind: 'indicator-predicate', scripted: { prefix: 'x1', labels: ['x>', '0'] } },
    { kind: 'matrix-indicator', scripted: { prefix: 'D', labels: ['1', '[', 'x', '>', '0]'] } }
  ].map(({ kind, scripted }, index) => {
    const page = pdf.addPage([612, 792]),
      pageNumber = index + 1
    const parts = scripted
      ? [
          { text: 'At ' + scripted.prefix, small: false },
          ...scripted.labels.map((text) => ({ text, small: true })),
          {
            text: kind === 'variable-before-prose-qualifier' ? '-dimensional keys.' : '.',
            small: false
          }
        ]
      : [
          { text: 'At A', small: false },
          { text: kind === 'changed-punctuation' ? '0,' : '0', small: true },
          { text: ' and A', small: false },
          { text: '0', small: true },
          { text: '.', small: false }
        ]
    let x = 40
    for (const part of parts) {
      const size = part.small ? 8 : 12
      page.drawText(part.text, {
        font,
        x,
        y: part.small
          ? [
              'raised-matrix-dimension',
              'explicit-transpose',
              'parenthesized-coordinate',
              'standalone-parenthesized-index'
            ].includes(kind)
            ? 703
            : 697
          : 700,
        size
      })
      x += font.widthOfTextAtSize(part.text, size)
    }
    if (kind === 'multiple-regions') {
      x = 40
      for (const part of parts) {
        const size = part.small ? 8 : 12
        page.drawText(part.text, { font, x, y: part.small ? 647 : 650, size })
        x += font.widthOfTextAtSize(part.text, size)
      }
    }
    const translation =
      kind === 'variable-before-prose-qualifier'
        ? '采用dmodel维度的键。'
        : kind === 'explicit-transpose'
          ? '采用J^T。'
          : kind === 'multiple-regions'
            ? '采用Hj，再Hj。'
            : scripted
              ? '采用' + scripted.prefix + scripted.labels.join('') + '。'
              : kind === 'extra-occurrence'
                ? '先A0，再A0，最后A0。'
                : '先A0，再A0。'
    const text = parts.map((part) => part.text).join('')
    return {
      kind,
      scripted,
      unit: {
        source: kind === 'multiple-regions' ? text + ' ' + text : text,
        translation,
        fragments: (kind === 'multiple-regions' ? [75, 125] : [75]).map((top) => ({
          pageNumber,
          rect: { x: 40 / 612, y: top / 792, width: 280 / 612, height: 45 / 792 }
        }))
      }
    }
  })
  const registry = new TestCallerRegistry(),
    caller = registry.acquire({ leaseId: 'script-reader', surface: 'electron' })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(() => resolve('resources/worker.mjs')).generate(
      {
        id: 'scientific-script',
        data: await pdf.save(),
        pages: pdf.getPages().map((page) => page.getSize()),
        preserveUnsupported: true,
        units: samples.map(({ unit }) => unit)
      },
      caller.lease
    )
    task = getDocument({ data: output!, useSystemFonts: true })
    const document = await task.promise
    for (const [
      index,
      {
        kind,
        scripted,
        unit: { translation }
      }
    ] of samples.entries()) {
      const content = await (await document.getPage(index + 1)).getTextContent(),
        items = content.items.filter((item) => 'str' in item)
      expect(
        items
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, ''),
        kind
      ).toBe(translation)
      if (kind === 'explicit-transpose') {
        expect(items.some((item) => item.str.includes('J^T'))).toBe(true)
        continue
      }
      const digits = items.filter((item) => item.str === (scripted?.labels.join('') ?? '0'))
      expect(digits, kind).toHaveLength(
        kind === 'multiple-regions' ? 2 : scripted ? 1 : kind === 'extra-occurrence' ? 3 : 2
      )
      for (const digit of digits) {
        const identifier = items.find(
          (item) =>
            item.str.endsWith(scripted?.prefix ?? 'A') &&
            Math.abs(item.transform[4] + item.width - digit.transform[4]) < 1
        )
        expect(identifier, kind).toBeDefined()
        expect(digit.transform[3]).toBeLessThan(identifier!.transform[3])
        expect(digit.transform[5]).toBeCloseTo(
          identifier!.transform[5] +
            ([
              'raised-matrix-dimension',
              'parenthesized-coordinate',
              'standalone-parenthesized-index'
            ].includes(kind)
              ? 3
              : -3),
          1
        )
      }
    }
  } finally {
    await task?.destroy()
    caller.release()
    registry.dispose()
  }
})

it.each(
  readPdfTranslationCases<{
    name: string
    source: string
    translation: string
    markers: ScientificScriptMarker[]
    expected: number[]
  }>('native-transpose-caret-representation.jsonl')
)('$name', ({ source, translation, markers, expected }) => {
  expect(resolveExplicitTransposeIndices(source, translation, markers)).toEqual(expected)
})

it.each(
  readPdfTranslationCases<{ name: string; translation: string }>(
    'indexed-set-bound-anchor-ownership.jsonl'
  )
)('$name', async ({ translation }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([612, 792]),
    parts = [
      { text: 'At {x', size: 12, rise: 0 },
      { text: '}', size: 12, rise: 0 },
      { text: 'K', size: 8, rise: 3 },
      { text: 'k', size: 8, rise: -3 },
      { text: '=1', size: 8, rise: -3 },
      { text: '.', size: 12, rise: 0 }
    ]
  let x = 40
  for (const part of parts) {
    page.drawText(part.text, { font, x, y: 700 + part.rise, size: part.size })
    x += font.widthOfTextAtSize(part.text, part.size)
  }
  const registry = new TestCallerRegistry(),
    caller = registry.acquire({ leaseId: 'indexed-set', surface: 'electron' })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(() => resolve('resources/worker.mjs')).generate(
      {
        id: 'indexed-set',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source: 'At {x}Kk=1.',
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 72 / 792, width: 300 / 612, height: 55 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: output! })
    const content = await (await (await task.promise).getPage(1)).getTextContent(),
      items = content.items.filter((item) => 'str' in item)
    expect(
      items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation.replace(/\s/gu, ''))
    const upper = items.find((item) => item.str === 'K')!,
      lower = items.find((item) => item.str === 'k=1')!
    expect(upper).toBeDefined()
    expect(lower).toBeDefined()
    expect(upper.transform[5] - lower.transform[5]).toBeCloseTo(6, 1)
    expect(upper.transform[3]).toBeCloseTo(lower.transform[3], 2)
  } finally {
    await task?.destroy()
    caller.release()
    registry.dispose()
  }
})

it('keeps native primes and distinct script levels in translated scientific prose', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    symbol = await pdf.embedFont(StandardFonts.Symbol),
    page = pdf.addPage([612, 792]),
    examples = [
      {
        source: 'At g′(x).',
        translation: '采用g′(x)。',
        parts: [
          { text: 'At g', rise: 0 },
          { text: '′', rise: 3 },
          { text: '(x).', rise: 0 }
        ]
      },
      {
        source: 'At NtrBN.',
        translation: '采用NtrBN。',
        parts: [
          { text: 'At N', rise: 0 },
          { text: 'tr', rise: 3 },
          { text: 'BN', rise: -3 },
          { text: '.', rise: 0 }
        ]
      }
    ]
  for (const [index, example] of examples.entries()) {
    let x = 40
    for (const part of example.parts) {
      const selected = part.text === '′' ? symbol : font,
        size = part.rise ? 8 : 12
      page.drawText(part.text, { font: selected, x, y: 700 - index * 100 + part.rise, size })
      x += selected.widthOfTextAtSize(part.text, size)
    }
  }
  const registry = new TestCallerRegistry(),
    caller = registry.acquire({ leaseId: 'scientific-levels', surface: 'electron' })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(() => resolve('resources/worker.mjs')).generate(
      {
        id: 'scientific-levels',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        units: examples.map((example, index) => ({
          source: example.source,
          translation: example.translation,
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 40 / 612, y: (72 + index * 100) / 792, width: 300 / 612, height: 55 / 792 }
            }
          ]
        }))
      },
      caller.lease
    )
    task = getDocument({ data: output! })
    const content = await (await (await task.promise).getPage(1)).getTextContent(),
      items = content.items.filter((item) => 'str' in item)
    expect(
      items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe(examples.map((example) => example.translation).join(''))
    const upper = items.find((item) => item.str === 'tr')!,
      lower = items.find((item) => item.str === 'BN')!
    expect(upper).toBeDefined()
    expect(lower).toBeDefined()
    expect(upper.transform[5] - lower.transform[5]).toBeCloseTo(6, 1)
    expect(items.some((item) => item.str === '′')).toBe(true)
  } finally {
    await task?.destroy()
    caller.release()
    registry.dispose()
  }
})

it.each(
  readPdfTranslationCases<{
    name: string
    source: string
    translation: string
    markers: ScientificScriptMarker[]
    bodySize: number
    expected: number[]
  }>('native-explicit-negative-power.jsonl')
)('$name', ({ source, translation, markers, bodySize, expected }) => {
  expect(resolveExplicitPowerIndices(source, translation, markers, bodySize)).toEqual(expected)
})

it('generates exact explicit negative powers from separately raised native sign and digit', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    symbol = await pdf.embedFont(StandardFonts.Symbol),
    page = pdf.addPage([612, 792])
  let x = 40
  for (const part of [
    { text: 'Rate 10', font, size: 12, y: 700 },
    { text: '−', font: symbol, size: 8, y: 704 },
    { text: '3', font, size: 8, y: 704 },
    { text: ' is used.', font, size: 12, y: 700 }
  ]) {
    page.drawText(part.text, { font: part.font, x, y: part.y, size: part.size })
    x += part.font.widthOfTextAtSize(part.text, part.size)
  }
  const registry = new TestCallerRegistry(),
    caller = registry.acquire({ leaseId: 'negative-power', surface: 'electron' })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(() => resolve('resources/worker.mjs')).generate(
      {
        id: 'negative-power',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source: 'Rate 10⁻³ is used.',
            translation: '采用10^(-3)。',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 72 / 792, width: 300 / 612, height: 45 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: output! })
    const content = await (await (await task.promise).getPage(1)).getTextContent()
    expect(
      content.items
        .filter((item) => 'str' in item)
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe('采用10^(-3)。')
  } finally {
    await task?.destroy()
    caller.release()
    registry.dispose()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; change: string; accepted: boolean }>(
    'nested-script-native-compound.jsonl'
  )
)('$name', async ({ change, accepted }) => {
  const { resolveNestedScriptGroups } = await import('../resources/scientific-scripts.mjs')
  const source = 'Apply ABα(j),β(j) now.',
    label = 'ABα(j),β(j)',
    parts = ['AB', 'α', '(', 'j', ')', ',β', '(', 'j', ')']
  let offset = source.indexOf(label)
  const markers = parts.map((text, index) => {
    const low = /^[,αβ]+$/.test(text)
    const marker = {
      sourceOffset: offset,
      label: text,
      sourceIndices: [index],
      scale: index === 0 ? 1 : low ? 0.7 : 0.5,
      rise: index === 0 ? 0 : low ? -2 : change === 'lowered-index' ? -2 : 0.2
    }
    offset += text.length
    return change === 'flat' ? { ...marker, scale: 1, rise: 0 } : marker
  })
  const target =
    change === 'label'
      ? 'ABα(j),γ(j)'
      : change === 'duplicate'
        ? `${label} ${label}`
        : change === 'extended'
          ? `${label}X`
          : label
  const result = resolveNestedScriptGroups(
    source,
    `现在使用 ${target}。`,
    change === 'missing' ? markers.filter((_, i) => i !== 3) : markers
  )
  expect(result).toHaveLength(accepted ? 1 : 0)
  if (accepted)
    expect(result[0]).toMatchObject({
      label,
      sourceOffset: 6,
      targetOffset: 5,
      sourceIndices: parts.map((_, i) => i)
    })
})

it.each([
  { name: 'complete native nested stack', change: 'none', accepted: true },
  { name: 'other native letters use the same stack', change: 'letters', accepted: true },
  { name: 'lower index serialized before upper parameter', change: 'order', accepted: true },
  { name: 'changed stack base is rejected', change: 'base', accepted: false },
  { name: 'changed inner index is rejected', change: 'index', accepted: false },
  { name: 'duplicated target stack is rejected', change: 'duplicate', accepted: false },
  { name: 'embedded target stack is rejected', change: 'extended', accepted: false },
  { name: 'missing source stack object is rejected', change: 'missing', accepted: false },
  { name: 'shared source stack object is rejected', change: 'shared', accepted: false },
  { name: 'flat source letters are not nested scripts', change: 'flat', accepted: false },
  { name: 'inner index below the body is rejected', change: 'inner-baseline', accepted: false },
  { name: 'inner index above its parameter is rejected', change: 'inner-raised', accepted: false },
  { name: 'inner index at the outer size is rejected', change: 'inner-size', accepted: false },
  { name: 'neighboring upper letter is rejected', change: 'upper-position', accepted: false },
  { name: 'neighboring inner index is rejected', change: 'inner-position', accepted: false },
  { name: 'neighboring lower index is rejected', change: 'lower-position', accepted: false },
  { name: 'stack without native bounds is rejected', change: 'bounds', accepted: false }
])('$name', ({ change, accepted }) => {
  const label = change === 'letters' ? 'GMjk' : change === 'order' ? 'FiLi' : 'FLii',
    order = change === 'order' ? [0, 3, 1, 2] : [0, 1, 2, 3],
    styles = [
      { scale: 1, rise: 0, bounds: [0, 0, 8.1, 7.2] },
      { scale: 0.7, rise: 4.43, bounds: [8.46, 4.74, 13.01, 9.5] },
      { scale: 0.5, rise: 3.43, bounds: [13.9, 3.69, 15.65, 7.06] },
      { scale: 0.7, rise: -2.78, bounds: [7.32, -2.53, 9.43, 2.15] }
    ],
    markers: ScientificScriptMarker[] = order.map((styleIndex, index) => ({
      sourceOffset: 4 + index,
      label: label[index],
      scale: change === 'flat' ? 1 : styles[styleIndex].scale,
      rise:
        change === 'flat'
          ? 0
          : styleIndex === 2 && change === 'inner-baseline'
            ? -1
            : styleIndex === 2 && change === 'inner-raised'
              ? 5
              : styles[styleIndex].rise,
      sourceIndices: [change === 'shared' && styleIndex === 2 ? 1 : styleIndex],
      ...(change === 'bounds'
        ? {}
        : { bounds: styles[styleIndex].bounds as [number, number, number, number] })
    }))
  if (change === 'inner-size') markers[2] = { ...markers[2], scale: 0.7 }
  for (const [kind, index] of [
    ['upper-position', 1],
    ['inner-position', 2],
    ['lower-position', 3]
  ] as const)
    if (change === kind) markers[index] = { ...markers[index], bounds: [40, 5, 44, 8] }
  const target =
      change === 'base'
        ? 'GLii'
        : change === 'index'
          ? 'FLji'
          : change === 'duplicate'
            ? `${label}和${label}`
            : change === 'extended'
              ? `X${label}`
              : label,
    groups = resolveNestedScriptGroups(
      `Use ${label} now.`,
      `采用${target}。`,
      change === 'missing' ? markers.filter((_, index) => index !== 2) : markers
    )
  expect(groups).toHaveLength(accepted ? 1 : 0)
  if (accepted)
    expect(groups[0]).toEqual({
      sourceOffset: 4,
      targetOffset: 2,
      label,
      sourceIndices: order
    })
})

it.each([
  { change: 'none', accepted: true },
  { change: 'flat', accepted: true },
  { change: 'neighbor', accepted: false },
  { change: 'duplicate', accepted: false }
])('native nested stack preserves every level: $change', async ({ change, accepted }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([612, 792]),
    registry = new TestCallerRegistry(),
    caller = registry.acquire({ leaseId: 'nested-stack', surface: 'electron' })
  page.drawText('Use ', { font, size: 12, x: 40, y: 700 })
  const x = 40 + font.widthOfTextAtSize('Use ', 12),
    upperX = x + font.widthOfTextAtSize('F', 12)
  page.drawText('F', { font, size: 12, x, y: 700 })
  page.drawText('L', {
    font,
    size: change === 'flat' ? 12 : 8,
    x: upperX,
    y: change === 'flat' ? 700 : 704
  })
  page.drawText('i', {
    font,
    size: change === 'flat' ? 12 : 6,
    x:
      change === 'neighbor'
        ? upperX + 40
        : upperX + font.widthOfTextAtSize('L', change === 'flat' ? 12 : 8),
    y: change === 'flat' ? 700 : 703
  })
  page.drawText('i', {
    font,
    size: change === 'flat' ? 12 : 8,
    x: change === 'flat' ? upperX + font.widthOfTextAtSize('Li', 12) : upperX,
    y: change === 'flat' ? 700 : 697
  })
  page.drawText(' now.', { font, size: 12, x: upperX + 50, y: 700 })
  const source = 'Use FLii now.',
    translation = change === 'duplicate' ? '采用FLii和FLii。' : '采用FLii。'
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const bytes = await new PdfTranslationWriter(() => resolve('resources/worker.mjs')).generate(
      {
        id: 'nested-stack',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        preserveUnsupported: true,
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 75 / 792, width: 250 / 612, height: 30 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: bytes! })
    const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
      (item) => 'str' in item
    )
    expect(
      items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe((accepted ? translation : source).replace(/\s/gu, ''))
    if (accepted && change !== 'flat') {
      const base = items.find((item) => item.str === 'F')!,
        upper = items.find((item) => item.str === 'L')!,
        inner = items.find((item) => item.str === 'i' && Math.abs(item.transform[3] - 6) < 0.01)!,
        lower = items.find((item) => item.str === 'i' && Math.abs(item.transform[3] - 8) < 0.01)!
      expect(base.transform[3]).toBeCloseTo(12, 3)
      expect(upper.transform[3]).toBeCloseTo(8, 3)
      expect(inner.transform[5] - base.transform[5]).toBeCloseTo(3, 3)
      expect(upper.transform[5] - base.transform[5]).toBeCloseTo(4, 3)
      expect(lower.transform[5] - base.transform[5]).toBeCloseTo(-3, 3)
      expect(inner.transform[4] - upper.transform[4]).toBeCloseTo(font.widthOfTextAtSize('L', 8), 3)
    }
  } finally {
    await task?.destroy()
    caller.release()
    registry.dispose()
  }
})

it.each(
  readPdfTranslationCases<{
    name: string
    source: string
    translation: string
    markers: ScientificScriptMarker[]
    expected: number[]
    native?: boolean
  }>('native-ordinal-suffixes.jsonl').filter((record) => record.native)
)(
  'native ordinal translation and unchanged fallback: $name',
  async ({ source, translation, markers, expected }) => {
    const suffix = markers[1]
    for (const targetText of [translation, source]) {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        page = pdf.addPage([612, 792]),
        registry = new TestCallerRegistry(),
        caller = registry.acquire({ leaseId: 'ordinal-reader', surface: 'electron' })
      const before = source.slice(0, suffix.sourceOffset),
        after = source.slice(suffix.sourceOffset + suffix.label.length)
      page.drawText(before, { font, size: 12, x: 40, y: 700 })
      const x = 40 + font.widthOfTextAtSize(before, 12)
      page.drawText(suffix.label, { font, size: 12 * suffix.scale, x, y: 700 + suffix.rise })
      page.drawText(after, {
        font,
        size: 12,
        x: x + font.widthOfTextAtSize(suffix.label, 12 * suffix.scale),
        y: 700
      })
      let task: ReturnType<typeof getDocument> | undefined
      try {
        const bytes = await new PdfTranslationWriter(() =>
          resolve('resources/worker.mjs')
        ).generate(
          {
            id: 'ordinal',
            data: await pdf.save(),
            pages: [{ width: 612, height: 792 }],
            preserveUnsupported: true,
            units: [
              {
                source,
                translation: targetText,
                fragments: [
                  {
                    pageNumber: 1,
                    rect: { x: 40 / 612, y: 75 / 792, width: 400 / 612, height: 25 / 792 }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
        task = getDocument({ data: bytes!, useSystemFonts: true })
        const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
          (i) => 'str' in i
        )
        const retained = !expected.length || targetText === source
        expect(
          items
            .map((i) => i.str)
            .join('')
            .replace(/\s/gu, '')
        ).toBe((retained ? source : targetText).replace(/\s/gu, ''))
        if (retained) {
          const originalSuffix = items.find((i) => i.str === suffix.label)!
          expect(originalSuffix.transform[0]).toBeCloseTo(12 * suffix.scale, 4)
          expect(originalSuffix.transform[5]).toBeCloseTo(700 + suffix.rise, 4)
        }
      } finally {
        await task?.destroy()
        caller.release()
      }
    }
  }
)

it.each(
  readPdfTranslationCases<{
    name: string
    base: string
    upper: string
    lower: string
    translation: string
    accepted: boolean
    lead?: string
    explicit?: boolean
  }>('native-paired-script-reflow.jsonl')
)('$name', async ({ base, upper, lower, translation, accepted, lead, explicit }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    leadingPage = lead ? pdf.addPage([612, 792]) : undefined,
    page = pdf.addPage([612, 792]),
    registry = new TestCallerRegistry(),
    caller = registry.acquire({ leaseId: 'paired-scripts', surface: 'electron' }),
    source = `${lead ? lead + ' ' : ''}Value ${base}${upper}${lower} is stable.`,
    prefix = `Value ${base}`,
    x = 40 + font.widthOfTextAtSize(prefix, 12)
  if (lead) leadingPage!.drawText(lead, { font, size: 12, x: 40, y: 700 })
  if (lower === '⊥' || explicit) {
    page.drawText('Value ', { font, size: 12, x: 40, y: 700 })
    page.drawText(base, { font, size: 12, x: 40 + font.widthOfTextAtSize('Value ', 12), y: 700 })
  } else page.drawText(prefix, { font, size: 12, x: 40, y: 700 })
  const upperFont = explicit ? await pdf.embedFont(StandardFonts.Symbol) : font
  page.drawText(upper, { font: upperFont, size: 8, x, y: 704 })
  const lowerFont = lower === '⊥' ? await pdf.embedFont(StandardFonts.Symbol) : font
  page.drawText(lower, { font: lowerFont, size: 8, x, y: 697 })
  page.drawText(' is stable.', {
    font,
    size: 12,
    x:
      x + Math.max(8, upperFont.widthOfTextAtSize(upper, 8), lowerFont.widthOfTextAtSize(lower, 8)),
    y: 700
  })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const bytes = await new PdfTranslationWriter(() => resolve('resources/worker.mjs')).generate(
      {
        id: 'paired-scripts',
        data: await pdf.save(),
        pages: pdf.getPages().map(() => ({ width: 612, height: 792 })),
        preserveUnsupported: true,
        units: [
          {
            source,
            translation,
            fragments: [
              ...(lead
                ? [
                    {
                      pageNumber: 1,
                      rect: { x: 40 / 612, y: 75 / 792, width: 400 / 612, height: 25 / 792 }
                    }
                  ]
                : []),
              {
                pageNumber: lead ? 2 : 1,
                rect: { x: 40 / 612, y: 75 / 792, width: 400 / 612, height: 25 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: bytes!, useSystemFonts: true })
    const document = await task.promise,
      items = (await (await document.getPage(lead ? 2 : 1)).getTextContent()).items.filter(
        (i) => 'str' in i
      ),
      leadingText = lead
        ? (await (await document.getPage(1)).getTextContent()).items
            .flatMap((i) => ('str' in i ? [i.str] : []))
            .join('')
        : ''
    if (lead && accepted) expect(leadingText).not.toContain(base + upper + lower)
    expect((leadingText + items.map((i) => i.str).join('')).replace(/\s/gu, '')).toBe(
      (accepted ? translation.replace('²', '2') : source).replace(/\s/gu, '')
    )
    if (explicit && accepted) {
      const script = items.find((i) => i.str === 'ᵢ')!,
        body = items.find((i) => i.str.endsWith(base))!
      expect(script.transform[3]).toBeLessThan(body.transform[3])
      expect(script.transform[5]).toBeLessThan(body.transform[5])
      return
    }
    const above = items.find((i) => i.str === upper)!,
      below = items.find((i) => i.str === lower)!,
      body = items.find((i) => i.str.endsWith(base))!
    expect(above.transform[3]).toBeCloseTo(8, 3)
    expect(below.transform[3]).toBeCloseTo(8, 3)
    expect(above.transform[5] - body.transform[5]).toBeCloseTo(4, 1)
    expect(below.transform[5] - body.transform[5]).toBeCloseTo(-3, 1)
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{
    name: string
    source: string
    translation: string
    markers: ScientificScriptMarker[]
    expected: number[]
  }>('native-asymptotic-power-notation.jsonl')
)('$name', ({ source, translation, markers, expected }) => {
  expect([
    ...resolveExplicitPowerIndices(source, translation, markers, 12),
    ...resolveExplicitScriptIndices(source, translation, markers, 12)
  ]).toEqual(expected)
})

it.each(
  readPdfTranslationCases<{ name: string; translation: string; raised: boolean; matched: boolean }>(
    'compact-slashed-derivative.jsonl'
  )
)('$name', async ({ translation, raised, matched }) => {
  const source = 'The derivative ∂g/∂zj−2 remains bounded.',
    prefix = 'The derivative ',
    labels = ['∂', 'g', '/', '∂', 'z', 'j', '−', '2']
  let offset = prefix.length
  const markers = labels.map((label, index) => {
    const marker = {
      sourceOffset: offset,
      label,
      sourceIndices: [index],
      scale: index === 2 ? 1 : index >= 5 ? 5.5 / 12 : 8 / 12,
      rise: index < 2 && raised ? 3 : index >= 5 ? -2 : 0
    }
    offset += label.length
    return marker
  })
  const groups = resolveNestedScriptGroups(source, translation, markers)
  expect(groups).toHaveLength(matched ? 1 : 0)
  if (!matched) return
  expect(groups[0]).toMatchObject({ baselineIndex: 2, sourceIndices: labels.map((_, i) => i) })
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    symbol = await pdf.embedFont(StandardFonts.Symbol),
    page = pdf.addPage([612, 792]),
    caller = new TestCallerRegistry().acquire({
      leaseId: 'derivative',
      surface: 'electron'
    })
  page.drawText(prefix, { font, x: 40, y: 700, size: 12 })
  let x = 40 + font.widthOfTextAtSize(prefix, 12)
  for (const marker of markers) {
    const face = /[∂−]/u.test(marker.label) ? symbol : font,
      size = marker.scale * 12
    page.drawText(marker.label, { font: face, x, y: 700 + marker.rise, size })
    x += face.widthOfTextAtSize(marker.label, size)
  }
  page.drawText(' remains bounded.', { font, x, y: 700, size: 12 })
  let output: ReturnType<typeof getDocument> | undefined
  try {
    const bytes = await new PdfTranslationWriter(() => resolve('resources/worker.mjs')).generate(
      {
        id: 'slashed-derivative',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 77 / 792, width: 350 / 612, height: 25 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    output = getDocument({ data: bytes!, useSystemFonts: true })
    const items = (await (await (await output.promise).getPage(1)).getTextContent()).items.filter(
      (item) => 'str' in item
    )
    expect(
      items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation.replace(/\s/gu, ''))
    const numerator = items.find((item) => item.str === 'g')!,
      slash = items.find((item) => item.str === '/')!,
      denominator = items.find((item) => item.str === 'z')!
    expect(numerator.transform[5] - slash.transform[5]).toBeCloseTo(3, 3)
    expect(denominator.transform[5]).toBeCloseTo(slash.transform[5], 3)
    expect(numerator.height).toBeCloseTo(8, 3)
  } finally {
    await output?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; translation: string; valid: boolean }>(
    'native-signed-unit-power-reflow.jsonl'
  )
)('$name', async ({ translation, valid }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    symbol = await pdf.embedFont(StandardFonts.Symbol),
    page = pdf.addPage([612, 792])
  let x = 40
  for (const part of [
    { text: 'Rate kg', small: false },
    { text: '−', small: true },
    { text: '1', small: true },
    { text: ' and min ', small: false },
    { text: '−', small: true },
    { text: ' ', small: true },
    { text: '1', small: true },
    { text: ' and h', small: false },
    { text: '−', small: true },
    { text: '1', small: true },
    { text: '.', small: false }
  ]) {
    const face = part.text === '−' ? symbol : font,
      size = part.small ? 8 : 12
    page.drawText(part.text, { font: face, size, x, y: part.small ? 704 : 700 })
    x += face.widthOfTextAtSize(part.text, size)
  }
  const registry = new TestCallerRegistry(),
    caller = registry.acquire({ leaseId: 'unit-powers', surface: 'electron' })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const writer = new PdfTranslationWriter(() => resolve('resources/worker.mjs'))
    const promise = writer.generate(
      {
        id: 'unit-powers',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source: 'Rate kg−1 and min −1 and h−1.',
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 72 / 792, width: 300 / 612, height: 45 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    if (!valid) {
      await expect(promise).rejects.toMatchObject({ failure: { code: 'annotations' } })
      return
    }
    task = getDocument({ data: (await promise)! })
    const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
      (item) => 'str' in item
    )
    expect(
      items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation)
    const raised = items.filter((item) => /^[−1]+$/u.test(item.str))
    expect(
      raised
        .map((item) => item.str)
        .join('')
        .split('−')
    ).toHaveLength(4)
    expect(
      raised
        .map((item) => item.str)
        .join('')
        .split('1')
    ).toHaveLength(4)
    for (const item of raised) {
      expect(item.transform[3]).toBe(8)
      expect(item.transform[5]).toBeGreaterThan(700)
    }
  } finally {
    await task?.destroy()
    caller.release()
    registry.dispose()
  }
})

it.each([false, true])(
  'retains a native significance marker and rejects duplication: %s',
  async (duplicate) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([612, 792])
    page.drawText('Caption ', { font, size: 12, x: 40, y: 700 })
    const x = 40 + font.widthOfTextAtSize('Caption ', 12)
    page.drawText('#', { font, size: 8, x, y: 704 })
    page.drawText('P < 0.05 compared with T0.', {
      font,
      size: 12,
      x: x + font.widthOfTextAtSize('#', 8),
      y: 700
    })
    const registry = new TestCallerRegistry(),
      caller = registry.acquire({ leaseId: 'significance', surface: 'electron' })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const translation = duplicate ? '图注#P < 0.05，与T0相比#。' : '图注#P < 0.05，与T0相比。'
      const promise = new PdfTranslationWriter(() => resolve('resources/worker.mjs')).generate(
        {
          id: 'significance',
          data: await pdf.save(),
          pages: [{ width: 612, height: 792 }],
          units: [
            {
              source: 'Caption #P < 0.05 compared with T0.',
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 40 / 612, y: 72 / 792, width: 300 / 612, height: 45 / 792 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      if (duplicate) {
        await expect(promise).rejects.toMatchObject({ failure: { code: 'annotations' } })
        return
      }
      task = getDocument({ data: (await promise)! })
      const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
        (item) => 'str' in item
      )
      expect(
        items
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, '')
      ).toBe(translation.replace(/\s/gu, ''))
      expect(items.find((item) => item.str === '#')).toMatchObject({
        transform: [8, 0, 0, 8, expect.any(Number), 704]
      })
    } finally {
      await task?.destroy()
      caller.release()
      registry.dispose()
    }
  }
)

// Native script size/baseline and exact target identity still own the entire
// dimension; admitting × does not make changed operators or prose scripts safe.
it.each([
  { name: 'unchanged matrix dimension', translation: '采用RK×H。', styles: [3, 3, 3], expected: 1 },
  { name: 'changed dimension operator', translation: '采用RK+H。', styles: [3, 3, 3], expected: 0 },
  { name: 'missing dimension operand', translation: '采用RK×。', styles: [3, 3, 3], expected: 0 },
  { name: 'ordinary baseline operands', translation: '采用RK×H。', styles: [0, 0, 0], expected: 0 },
  { name: 'mixed script baselines', translation: '采用RK×H。', styles: [3, -3, 3], expected: 0 }
])('$name', ({ translation, styles, expected }) => {
  const spans = resolveScientificScriptSpans('At RK×H.', translation, [
    { label: 'R', sourceOffset: 3, sourceIndices: [1], scale: 1, rise: 0 },
    ...['K', '×', 'H'].map((label, i) => ({
      label,
      sourceOffset: 4 + i,
      sourceIndices: [2 + i],
      scale: 2 / 3,
      rise: styles[i]
    }))
  ])
  expect(spans.filter((span) => span.sourceIndices.length === 3)).toHaveLength(expected)
})

it.each([
  {
    name: 'lowered variable before translated prose qualifier',
    source: 'Use dmodel-dimensional keys.',
    target: '采用dmodel维度的键。',
    rise: -2,
    expected: 1
  },
  {
    name: 'changed variable before prose qualifier',
    source: 'Use dmodel-dimensional keys.',
    target: '采用dother维度的键。',
    rise: -2,
    expected: 0
  },
  {
    name: 'ordinary hyphenated word has no script identity',
    source: 'Use dmodel-dimensional keys.',
    target: '采用dmodel维度的键。',
    rise: 0,
    expected: 0
  },
  {
    name: 'raised ordinary suffix is not a scientific identifier',
    source: 'Use graphbased-dimensional keys.',
    target: '采用graphbased维度的键。',
    rise: 2,
    expected: 0
  }
])('$name', ({ source, target, rise, expected }) => {
  const prefix = source.startsWith('Use graph') ? 'graph' : 'd',
    suffix = source.startsWith('Use graph') ? 'based' : 'model'
  expect(
    resolveScientificScriptSpans(source, target, [
      { label: 'Use ' + prefix, sourceOffset: 0, sourceIndices: [1], scale: 1, rise: 0 },
      { label: suffix, sourceOffset: 4 + prefix.length, sourceIndices: [2], scale: 0.7, rise }
    ])
  ).toHaveLength(expected)
})

it.each([
  { name: 'keeps a raised symbol in its original font', target: '♦', copies: 1, accepted: true },
  {
    name: 'does not replace a raised symbol with another',
    target: '♥',
    copies: 1,
    accepted: false
  },
  { name: 'does not drop a raised symbol', target: '', copies: 1, accepted: false },
  { name: 'does not duplicate one raised symbol', target: '♦♦', copies: 1, accepted: false },
  { name: 'keeps repeated unchanged raised symbols', target: '♦♦', copies: 2, accepted: true },
  { name: 'does not omit one of two raised symbols', target: '♦', copies: 2, accepted: false }
])('$name', async ({ target, copies, accepted }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    symbol = await pdf.embedFont(StandardFonts.Symbol),
    page = pdf.addPage([612, 792])
  page.drawText('Comparison results on', { font, size: 12, x: 40, y: 714 })
  page.drawText('WikiText. ', { font, size: 12, x: 40, y: 700 })
  let x = 40 + font.widthOfTextAtSize('WikiText. ', 12)
  for (let copy = 0; copy < copies; copy++) {
    page.drawText('♦', { font: symbol, size: 8, x, y: 704 })
    x += symbol.widthOfTextAtSize('♦', 8)
  }
  page.drawText(' indicates contemporary work.', { font, size: 12, x, y: 700 })
  const registry = new TestCallerRegistry(),
    caller = registry.acquire({ leaseId: 'raised-caption-symbol', surface: 'electron' })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const writer = new PdfTranslationWriter(() => resolve('resources/worker.mjs')),
      translation = `WikiText比较结果，${target}表示同时期工作。`,
      promise = writer.generate(
        {
          id: 'raised-caption-symbol',
          data: await pdf.save(),
          pages: [{ width: 612, height: 792 }],
          units: [
            {
              source: `Comparison results on WikiText. ${'♦'.repeat(copies)} indicates contemporary work.`,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 40 / 612, y: 64 / 792, width: 280 / 612, height: 40 / 792 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
    if (!accepted) {
      await expect(promise).rejects.toMatchObject({ failure: { code: 'annotations' } })
      return
    }
    task = getDocument({ data: (await promise)!, useSystemFonts: true })
    const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
      (item) => 'str' in item
    )
    expect(
      items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation)
    const symbols = items.filter((item) => item.str.includes('♦'))
    expect(
      symbols
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe('♦'.repeat(copies))
    for (const item of symbols) {
      expect(item.height).toBeCloseTo(8, 3)
      expect(item.transform[5]).toBeGreaterThan(700)
    }
  } finally {
    await task?.destroy()
    caller.release()
    registry.dispose()
  }
})

it.each([true, false])(
  'requires distinct centered tiers inside a ceiling fraction: %s',
  (aligned) => {
    const items: FractionItem[] = [
      { i: 0, text: '⌈', fontSize: 10, baseline: 100, bounds: [4, 98, 8, 108] },
      { i: 1, text: '𝑟', fontSize: 7.2, baseline: 104, bounds: [9, 104, 13.5, 110] },
      { i: 2, text: '3', fontSize: 5.5, baseline: 106.5, bounds: [14, 106, 17, 112] },
      {
        i: 3,
        text: '5',
        fontSize: 7.2,
        baseline: 96.5,
        bounds: [11.2, 96, aligned ? 15.2 : 18.5, 102]
      },
      { i: 4, text: '⌉', fontSize: 10, baseline: 100, bounds: [18.5, 98, 22.5, 108] }
    ]
    const result = resolveInlineFractions(items, 100, 10)
    expect(result.map(({ label }) => label)).toEqual(aligned ? ['⌈ 𝑟³/5 ⌉'] : [])
    if (aligned) expect(result[0].indices).toEqual([0, 1, 2, 3, 4])
  }
)

it.each(['4', '16', '128', '1024'])(
  'centered small letter-over-integer tiers preserve their complete fraction: %s',
  (denominator) => {
    const items: FractionItem[] = [
      { i: 1, text: 'H', fontSize: 7, baseline: 104, bounds: [20, 103, 27, 110] },
      { i: 2, text: denominator, fontSize: 7, baseline: 96, bounds: [20, 95, 27, 102] }
    ]
    expect(resolveInlineFractions(items, 100, 10).map((value) => value.label)).toEqual([
      'H/' + denominator
    ])
  }
)

it.each([
  'body-size',
  'not-centered',
  'same-tier',
  'long-denominator',
  'numeric-expression',
  'competing-denominators',
  'adjacent-scripts',
  'intervening-native-item',
  'reversed-native-order'
])(
  'letter-over-integer resolution retains fraction geometry and grammar safeguards: %s',
  (fault) => {
    const items: FractionItem[] = [
      { i: 1, text: 'H', fontSize: 7, baseline: 104, bounds: [20, 103, 27, 110] },
      { i: 2, text: '4', fontSize: 7, baseline: 96, bounds: [20, 95, 27, 102] }
    ]
    if (fault === 'body-size') items[0].fontSize = items[1].fontSize = 10
    if (fault === 'not-centered') items[1].bounds = [30, 95, 37, 102]
    if (fault === 'same-tier') items[1].baseline = 104
    if (fault === 'long-denominator') items[1].text = '10000'
    if (fault === 'numeric-expression') items[1].text = '4+1'
    if (fault === 'competing-denominators')
      items.push({ i: 3, text: '8', fontSize: 7, baseline: 97, bounds: [20, 96, 27, 103] })
    if (fault === 'adjacent-scripts')
      items.unshift({ i: 0, text: 'x', fontSize: 10, baseline: 100, bounds: [10, 97, 19, 108] })
    if (fault === 'intervening-native-item') {
      items[1].i = 3
      items.push({
        i: 2,
        text: 'intervening',
        fontSize: 10,
        baseline: 100,
        bounds: [40, 97, 90, 108]
      })
    }
    if (fault === 'reversed-native-order') items[1].i = 0
    expect(resolveInlineFractions(items, 100, 10)).toEqual([])
  }
)

it.each([
  'norm',
  'no-opener',
  'mismatched-opener',
  'distant-opener',
  'raised-opener',
  'no-variable'
])('paired norm scripts do not become a fraction without changing genuine tiers: %s', (variant) => {
  const { page } = readPdfTranslationCases<{
    page: { items: Array<{ str: string; width: number; transform: number[] }> }
  }>('norm-script-native-body.jsonl')[0]
  const items: FractionItem[] = page.items.map((item, i) => {
    const [fontSize, , , , x, y] = item.transform
    return {
      i,
      text: item.str,
      fontSize,
      baseline: y,
      bounds: [x, y - fontSize * 0.25, x + item.width, y + fontSize * 0.8]
    }
  })
  const opener = items.find((item) => item.text === '‖')!
  if (variant === 'no-opener') opener.text = ''
  if (variant === 'mismatched-opener') opener.text = '|'
  if (variant === 'distant-opener') {
    opener.bounds[0] -= 50
    opener.bounds[2] -= 50
  }
  if (variant === 'raised-opener') opener.baseline += 10
  if (variant === 'no-variable') items.find((item) => item.text === 'w')!.text = '+'
  const base = items.find((item) => item.text === 'λ')!
  expect(
    resolveInlineFractions(items, base.baseline, base.fontSize).map((value) => value.label)
  ).toEqual(variant === 'norm' ? [] : ['2/2'])
})

it.each(
  readPdfTranslationCases<{
    name: string
    source: string
    translation: string
    markers: ScientificScriptMarker[]
    bodySize: number
    expected: number[]
  }>('native-unicode-negative-power.jsonl').concat(
    readPdfTranslationCases('shared-prose-negative-power.jsonl')
  )
)(
  'proves complete unchanged Unicode negative powers: $name',
  ({ source, translation, markers, bodySize, expected }) => {
    expect(resolveExplicitPowerIndices(source, translation, markers, bodySize)).toEqual(expected)
    if (expected.length) {
      for (const value of [NaN, Infinity, -Infinity]) {
        const changed = structuredClone(markers)
        changed[1] = { ...changed[1], rise: value }
        expect(resolveExplicitPowerIndices(source, translation, changed, bodySize)).toEqual([])
      }
    }
  }
)

it.each([
  ['f N', 100, 10, false],
  ['plain body prose', 100, 10, true],
  ['f N', 110, 10, true],
  ['f N', 100, 7, true]
] as const)(
  'distinguishes a complete body math product from neighboring fraction tiers: %s',
  (text, baseline, fontSize, fraction) => {
    const items: FractionItem[] = [
      { i: 0, text, baseline, fontSize, bounds: [40, 97, 54, 108] },
      { i: 1, text: '4', baseline: 103.6, fontSize: 7, bounds: [55, 102, 59, 109] },
      { i: 2, text: '+', baseline: 97.5, fontSize: 7, bounds: [54, 96, 60, 103] }
    ]
    expect(resolveInlineFractions(items, 100, 10).map((v) => v.label)).toEqual(
      fraction ? ['4/(+)'] : []
    )
  }
)

it('retains genuine numeric fraction candidates after a native product', () => {
  const items: FractionItem[] = [
    { i: 0, text: 'f N', fontSize: 10, baseline: 100, bounds: [40, 97, 54, 108] },
    { i: 1, text: '1', fontSize: 7, baseline: 103.6, bounds: [55, 102, 59, 109] },
    { i: 2, text: '2', fontSize: 7, baseline: 97.5, bounds: [54, 96, 60, 103] }
  ]
  expect(resolveInlineFractions(items, 100, 10).map((fraction) => fraction.label)).toEqual(['1/2'])
})

it.each([
  { denominatorText: '2', sourceFraction: '1/2', targetFraction: '1/2', ruled: true },
  { denominatorText: '2r', sourceFraction: '12r', targetFraction: '1/(2r)', ruled: true },
  { denominatorText: '2r', sourceFraction: '12r', targetFraction: '1/(3r)', ruled: true },
  { denominatorText: '2r', sourceFraction: '12r', targetFraction: '1/(2r)', ruled: false }
])(
  'keeps a complete native fraction with its proved dividing rule ($sourceFraction, $targetFraction, $ruled)',
  async ({ denominatorText, sourceFraction, targetFraction, ruled }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([240, 200])
    page.drawText('Product', { font, size: 10, x: 40, y: 150 })
    page.drawText('f N', { font, size: 10, x: 80, y: 150 })
    const width = font.widthOfTextAtSize(denominatorText, 7)
    page.drawText('1', { font, size: 7, x: 95 + (width - 3.5) / 2, y: 153.6 })
    if (ruled)
      page.drawLine({
        start: { x: 94.5, y: 152.7 },
        end: { x: 95.5 + width, y: 152.7 },
        thickness: 0.2
      })
    page.drawText(denominatorText, { font, size: 7, x: 95, y: 147.5 })
    page.drawText('term.', { font, size: 10, x: 106, y: 150 })
    const data = await pdf.save(),
      registry = new TestCallerRegistry(),
      caller = registry.acquire({ leaseId: 'numeric-product-fraction', surface: 'electron' }),
      writer = new PdfTranslationWriter(() => resolve('resources/worker.mjs'))
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const out = await writer.generate(
        {
          id: 'numeric-product-fraction',
          data,
          pages: [{ width: 240, height: 200 }],
          preserveUnsupported: true,
          units: [
            {
              source: `Product f N ${sourceFraction} term.`,
              translation: `乘积 f N ${targetFraction} 项。`,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 39 / 240, y: 38 / 200, width: 100 / 240, height: 20 / 200 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      task = getDocument({ data: out!, useSystemFonts: true })
      const doc = await task.promise,
        items = (await (await doc.getPage(1)).getTextContent()).items.filter((i) => 'str' in i)
      const text = items.map((i) => i.str).join('')
      if (!ruled || targetFraction.includes('3r')) {
        expect(text).toContain('Product')
        return
      }
      expect(text).toContain('乘积')
      const numerator = items.find((i) => i.str === '1')!,
        denominator = items.find((i) => i.str === denominatorText)!
      expect(numerator).toBeDefined()
      expect(denominator).toBeDefined()
      expect(numerator.transform[5]).toBeGreaterThan(denominator.transform[5])
      expect(numerator.transform[4] + numerator.width / 2).toBeCloseTo(
        denominator.transform[4] + denominator.width / 2,
        1
      )
    } finally {
      await task?.destroy()
      caller.release()
      registry.dispose()
    }
  }
)

it.each([
  'valid',
  'opening-only',
  'surrogate-prefix',
  'missing-inner',
  'missing-operator',
  'duplicate-marker',
  'foreign-index',
  'wrong-source',
  'partial-opening',
  'native-alias',
  'changed-target',
  'extra-target',
  'missing-target',
  'target-space',
  'target-suffix',
  'source-prefix',
  'source-duplicate',
  'flat-inner',
  'flat-outer',
  'wrong-scale',
  'wrong-inner-position',
  'wrong-outer-position',
  'distant',
  'other-column',
  'unmatched-parentheses',
  'invalid-bounds',
  'nonfinite',
  'source-math-prefix',
  'source-math-suffix',
  'target-math-prefix',
  'target-math-suffix'
] as const)('keeps a whole native parenthesized differential: %s', (fault) => {
  const source =
      (fault === 'surrogate-prefix' ? '😀 ' : '') +
      (fault === 'source-prefix'
        ? 'Use A= (∂x)λ.'
        : fault === 'opening-only'
          ? 'Use (∂x)λ.'
          : 'Use = (∂x)λ.'),
    offset = source.indexOf(fault === 'opening-only' ? '(' : '= ('),
    opening = fault === 'opening-only' ? '(' : '= (',
    operator = offset + opening.length,
    markers: ScientificScriptMarker[] = [
      {
        label: opening,
        sourceOffset: offset,
        sourceIndices: [10],
        scale: 1,
        rise: 0,
        bounds: [100, 100, 115, 110]
      },
      {
        label: '∂',
        sourceOffset: operator,
        sourceIndices: [11],
        scale: 1,
        rise: 0,
        bounds: [116, 102, 121, 109]
      },
      {
        label: 'x',
        sourceOffset: operator + 1,
        sourceIndices: [12],
        scale: 0.7,
        rise: -1.5,
        bounds: [121.3, 100.5, 125, 105]
      },
      {
        label: ')',
        sourceOffset: operator + 2,
        sourceIndices: [13],
        scale: 1,
        rise: 0,
        bounds: [126, 100, 128, 110]
      },
      {
        label: 'λ',
        sourceOffset: operator + 3,
        sourceIndices: [14],
        scale: 0.7,
        rise: 3.5,
        bounds: [129, 104.5, 133, 109]
      }
    ]
  let admitted = source,
    target = '使用 ' + opening + '∂x)λ。'
  if (fault === 'surrogate-prefix') target = '😀' + target
  if (fault === 'missing-inner') markers.splice(2, 1)
  if (fault === 'missing-operator') markers.splice(1, 1)
  if (fault === 'duplicate-marker') markers.push({ ...markers[2], sourceIndices: [15] })
  if (fault === 'foreign-index') markers[2].sourceIndices = [20]
  if (fault === 'wrong-source') markers[2].label = 'y'
  if (fault === 'partial-opening') {
    markers[0].label = 'Use = ('
    markers[0].sourceOffset = 0
  }
  if (fault === 'native-alias') markers[4].label = 'µ'
  if (fault === 'changed-target') target = target.replace('λ', 'ρ')
  if (fault === 'extra-target') target += opening + '∂x)λ'
  if (fault === 'missing-target') target = '使用导数。'
  if (fault === 'target-space') target = target.replace('= (', '=\u00a0(')
  if (fault === 'target-suffix') target = target.replace('λ。', 'λ_。')
  if (fault === 'source-duplicate') admitted += ' = (∂x)λ'
  if (fault === 'flat-inner') markers[2].rise = 0
  if (fault === 'flat-outer') markers[4].rise = 0
  if (fault === 'wrong-scale') markers[4].scale = 0.6
  if (fault === 'wrong-inner-position') markers[2].bounds = [121.3, 105, 125, 109.5]
  if (fault === 'wrong-outer-position') markers[4].bounds = [129, 100, 133, 104]
  if (fault === 'distant') markers[4].bounds = [150, 104.5, 154, 109]
  if (fault === 'other-column') markers[1].bounds = [200, 102, 205, 109]
  if (fault === 'unmatched-parentheses') markers[3].bounds = [126, 102, 128, 112]
  if (fault === 'invalid-bounds') markers[4].bounds = [133, 104.5, 129, 109]
  if (fault === 'nonfinite') markers[2].rise = NaN
  if (fault === 'source-math-prefix') {
    admitted = source.slice(0, offset) + '𝑨' + source.slice(offset)
    for (const marker of markers) marker.sourceOffset += 2
  }
  if (fault === 'source-math-suffix') admitted = source.replace('λ.', 'λ𝑨.')
  if (fault === 'target-math-prefix') target = target.replace(opening, '𝑨' + opening)
  if (fault === 'target-math-suffix') target = target.replace('λ。', 'λ𝑨。')
  const groups = resolveNestedScriptGroups(admitted, target, markers)
  expect(groups).toEqual(
    ['valid', 'opening-only', 'surrogate-prefix'].includes(fault)
      ? [
          {
            sourceOffset: offset,
            targetOffset: target.indexOf(opening),
            label: opening + '∂x)λ',
            sourceIndices: [10, 11, 12, 13, 14],
            baselineIndex: 10,
            nativeScriptGroup: true
          }
        ]
      : []
  )
})

it.each([
  'valid',
  'greek-pair',
  'surrogate-prefix',
  'two-spaces',
  'tab',
  'newline',
  'nbsp',
  'missing-base',
  'missing-raised',
  'duplicate-marker',
  'foreign-index',
  'wrong-source',
  'borrowed-prefix',
  'body-sized',
  'lowered',
  'same-center',
  'far',
  'other-row',
  'invalid-bounds',
  'nonfinite',
  'source-suffix',
  'target-suffix',
  'changed-target',
  'missing-target',
  'extra-target',
  'source-duplicate',
  'collapsed-target',
  'source-math-prefix',
  'source-math-suffix',
  'target-math-prefix',
  'target-math-suffix'
] as const)('keeps an exact spaced native tensor: %s', (fault) => {
  const suffix = fault === 'greek-pair' ? 'ρσ' : 'ρs',
    prefix = fault === 'surrogate-prefix' ? '😀 ' : '',
    gap =
      fault === 'two-spaces'
        ? '  '
        : fault === 'tab'
          ? '\t'
          : fault === 'newline'
            ? '\n'
            : fault === 'nbsp'
              ? '\u00a0'
              : ' ',
    source = prefix + 'Use T' + gap + suffix + (fault === 'source-suffix' ? '_' : '.'),
    offset = source.indexOf('T'),
    markers: ScientificScriptMarker[] = [
      {
        label: 'T',
        sourceOffset: offset,
        sourceIndices: [20],
        scale: 1,
        rise: 0,
        bounds: [100, 100, 107, 107]
      },
      {
        label: suffix,
        sourceOffset: offset + 1 + gap.length,
        sourceIndices: [21],
        scale: 0.7,
        rise: 3.5,
        bounds: [107.5, 102, 115.5, 106.5]
      }
    ]
  let admitted = source,
    target = prefix + '使用 T ' + suffix + '。'
  if (fault === 'missing-base') markers.shift()
  if (fault === 'missing-raised') markers.pop()
  if (fault === 'duplicate-marker') markers.push({ ...markers[1], sourceIndices: [22] })
  if (fault === 'foreign-index') markers[1].sourceIndices = [23]
  if (fault === 'wrong-source') markers[1].label = 'ρt'
  if (fault === 'borrowed-prefix') {
    markers[0].sourceOffset = offset - 1
    markers[0].label = ' T'
  }
  if (fault === 'body-sized') markers[1].scale = 1
  if (fault === 'lowered') markers[1].rise = -1.5
  if (fault === 'same-center') markers[1].bounds = [107.5, 101, 115.5, 106]
  if (fault === 'far') markers[1].bounds = [120, 102, 128, 106.5]
  if (fault === 'other-row') markers[1].bounds = [107.5, 115, 115.5, 119.5]
  if (fault === 'invalid-bounds') markers[1].bounds = [115.5, 102, 107.5, 106.5]
  if (fault === 'nonfinite') markers[0].scale = Infinity
  if (fault === 'target-suffix') target = target.replace('。', '_。')
  if (fault === 'changed-target') target = target.replace(suffix, 'ρt')
  if (fault === 'missing-target') target = '张量。'
  if (fault === 'extra-target') target += 'T ' + suffix
  if (fault === 'source-duplicate') admitted += ' T ' + suffix
  if (fault === 'collapsed-target') target = target.replace('T ', 'T')
  if (fault === 'source-math-prefix') {
    admitted = source.slice(0, offset) + '𝑨' + source.slice(offset)
    for (const marker of markers) marker.sourceOffset += 2
  }
  if (fault === 'source-math-suffix') admitted = source.replace(suffix + '.', suffix + '𝑨.')
  if (fault === 'target-math-prefix') target = target.replace('T ', '𝑨T ')
  if (fault === 'target-math-suffix') target = target.replace(suffix + '。', suffix + '𝑨。')
  expect(resolveNestedScriptGroups(admitted, target, markers)).toEqual(
    ['valid', 'greek-pair', 'surrogate-prefix'].includes(fault)
      ? [
          {
            sourceOffset: offset,
            targetOffset: target.indexOf('T'),
            label: 'T ' + suffix,
            sourceIndices: [20, 21],
            baselineIndex: 20,
            nativeScriptGroup: true
          }
        ]
      : []
  )
})

it.each([
  'valid',
  'missing-operator',
  'wrong-operator',
  'missing-lower',
  'wrong-lower',
  'foreign-index',
  'flat-lower',
  'large-lower',
  'distant-operator',
  'distant-base',
  'wrong-row',
  'changed-target',
  'extra-target',
  'target-suffix',
  'borrowed-word'
] as const)('keeps the whole native differential tensor prefix: %s', (fault) => {
  const source = fault === 'borrowed-word' ? 'Use AρT ρσ.' : 'Use ∇ρT ρσ.',
    offset = source.indexOf(fault === 'borrowed-word' ? 'Aρ' : '∇'),
    markers: ScientificScriptMarker[] = [
      {
        label: fault === 'borrowed-word' ? 'A' : '∇',
        sourceOffset: offset,
        sourceIndices: [30],
        scale: 1,
        rise: 0,
        bounds: [87, 100, 94, 107]
      },
      {
        label: 'ρ',
        sourceOffset: offset + 1,
        sourceIndices: [31],
        scale: 0.7,
        rise: -1.5,
        bounds: [94.5, 98, 99, 102.5]
      },
      {
        label: 'T',
        sourceOffset: offset + 2,
        sourceIndices: [32],
        scale: 1,
        rise: 0,
        bounds: [100, 100, 107, 107]
      },
      {
        label: 'ρσ',
        sourceOffset: offset + 4,
        sourceIndices: [33],
        scale: 0.7,
        rise: 3.5,
        bounds: [107.5, 102, 115.5, 106.5]
      }
    ]
  let target = '使用 ∇ρT ρσ。'
  if (fault === 'missing-operator') markers.shift()
  if (fault === 'wrong-operator') markers[0].label = '∂'
  if (fault === 'missing-lower') markers.splice(1, 1)
  if (fault === 'wrong-lower') markers[1].label = 'σ'
  if (fault === 'foreign-index') markers[1].sourceIndices = [40]
  if (fault === 'flat-lower') markers[1].rise = 0
  if (fault === 'large-lower') markers[1].scale = 1
  if (fault === 'distant-operator') markers[0].bounds = [70, 100, 77, 107]
  if (fault === 'distant-base') markers[2].bounds = [103, 100, 110, 107]
  if (fault === 'wrong-row') markers[0].bounds = [87, 104, 94, 111]
  if (fault === 'changed-target') target = target.replace('∇ρ', '∇σ')
  if (fault === 'extra-target') target += '∇ρT ρσ'
  if (fault === 'target-suffix') target = target.replace('。', '_。')
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual(
    fault === 'valid'
      ? [
          {
            sourceOffset: offset,
            targetOffset: target.indexOf('∇'),
            label: '∇ρT ρσ',
            sourceIndices: [30, 31, 32, 33],
            baselineIndex: 32,
            nativeScriptGroup: true
          }
        ]
      : []
  )
})

it.each([
  'complete',
  'flat order',
  'foreign glyph',
  'wrong index position',
  'changed order'
] as const)('retains a complete native raised order and lowered index (%s)', (shape) => {
  const source = 'The coefficient is σ(4)234 = 2.4.',
    target = shape === 'changed order' ? '系数为 σ(5)234 = 2.4。' : '系数为 σ(4)234 = 2.4。',
    label = 'σ(4)234',
    start = source.indexOf(label)
  const markers: ScientificScriptMarker[] = [
    {
      label: 'σ',
      sourceOffset: start,
      sourceIndices: [10],
      scale: 1,
      rise: 0,
      bounds: [20, 40, 26, 47]
    },
    {
      label: '(',
      sourceOffset: start + 1,
      sourceIndices: [11],
      scale: 0.8,
      rise: 5,
      bounds: [27, 46, 29, 52]
    },
    {
      label: '4',
      sourceOffset: start + 2,
      sourceIndices: [12],
      scale: 0.75,
      rise: shape === 'flat order' ? 0 : 5,
      bounds: [29.5, 46, 32.5, 52]
    },
    {
      label: ')',
      sourceOffset: start + 3,
      sourceIndices: [shape === 'foreign glyph' ? 24 : 13],
      scale: 0.8,
      rise: 5,
      bounds: [33, 46, 35, 52]
    },
    {
      label: '234',
      sourceOffset: start + 4,
      sourceIndices: [14],
      scale: 0.75,
      rise: -3,
      bounds: shape === 'wrong index position' ? [30, 36, 40, 41] : [27, 36, 37, 41]
    }
  ]
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual(
    shape === 'complete'
      ? [
          {
            sourceOffset: start,
            targetOffset: target.indexOf(label),
            label,
            sourceIndices: [10, 11, 12, 13, 14],
            baselineIndex: 10,
            nativeScriptGroup: true
          }
        ]
      : []
  )
})

it.each([10, 11, 13])(
  'fits the native terminal operator advance at the column edge (%i)',
  async (length) => {
    const pdf = await PDFDocument.create(),
      text = await pdf.embedFont(StandardFonts.TimesRoman),
      symbols = await pdf.embedFont(StandardFonts.Symbol),
      page = pdf.addPage([612, 792]),
      left = 315,
      baseline = 435
    let x = left
    const draw = (value: string, size: number, rise: number, font = text, gap = 0): void => {
      page.drawText(value, { x, y: baseline + rise, size, font })
      x += font.widthOfTextAtSize(value, size) + gap
    }
    draw('For both configurations, the measured response is ', 9, 0, text, 0.12)
    draw('χ', 9, 0, symbols, 0.12)
    const scriptLeft = x
    draw('(', 7.2, 4.9, text, 0.12)
    draw('3', 7, 4.9, text, 0.12)
    draw(')', 7.2, 4.9, text, 0.12)
    page.drawText('1111', { x: scriptLeft, y: baseline - 3.2, font: text, size: 7 })
    x = Math.max(x, scriptLeft + text.widthOfTextAtSize('1111', 7)) + 3
    for (const value of ['= (', '2', ' ± ', '1', ') ', '×']) draw(value, 9.34, 0)

    const right = x,
      source = 'For both configurations, the measured response is χ(3)1111 = (2 ± 1) ×',
      translation = '配置不同条件下测得的响应值为' + '量'.repeat(length) + 'χ(3)1111=(2±1)×',
      registry = new TestCallerRegistry(),
      caller = registry.acquire({ leaseId: 'terminal-advance', surface: 'electron' })
    let target: ReturnType<typeof getDocument> | undefined
    try {
      const result = await new PdfTranslationWriter(() =>
        resolve('resources/worker.mjs')
      ).generateDetailed(
        {
          id: 'terminal-advance',
          data: await pdf.save(),
          pages: [{ width: 612, height: 792 }],
          preserveUnsupported: true,
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: {
                    x: left / 612,
                    y: 345 / 792,
                    width: (right - left) / 612,
                    height: 16 / 792
                  }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(result).toBeDefined()
      const overflow = length === 13
      expect(result!.layoutFailures.map(({ code }) => code)).toEqual(overflow ? ['overflow'] : [])
      target = getDocument({ data: result!.data, useSystemFonts: true })
      const content = await (await (await target.promise).getPage(1)).getTextContent(),
        items = content.items.filter((item) => 'str' in item)
      expect(
        items
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, '')
      ).toBe((overflow ? source : translation).replace(/\s/gu, ''))
      const operator = items.find((item) => item.str.trim() === '×')!
      expect(operator.transform[4] + operator.width).toBeLessThanOrEqual(right + 0.001)
    } finally {
      await target?.destroy()
      caller.release()
      registry.dispose()
    }
  }
)

it.each(['complete', 'flat script', 'detached script', 'changed target'] as const)(
  'moves a terminal native logarithmic mass ratio with its generated operator: %s',
  (variant) => {
    const source = 'The display uses log10M⋆/M⊙.',
      target = variant === 'changed target' ? '图中采用 log10M⋆/M●。' : '图中采用 log10M⋆/M⊙。',
      parts = [
        ['The display uses log', 'CMR9', 1, 0, 61, 146],
        ['10', 'CMR6', 2 / 3, -2.2, 147.2, 153.6],
        ['M', 'CMMI9', 1, 0, 154.7, 163.8],
        ['⋆', 'CMMI6', 2 / 3, -1, 163.6, 166.7],
        ['/M', 'CMMI9', 1, 0, 167.5, 180.6],
        ['⊙', 'CMSY6', 2 / 3, -1, 180.4, 185.3]
      ] as const,
      markers: ScientificScriptMarker[] = parts.map(
        ([label, fontName, scale, drop, left, right], index) => {
          const rise = label === '⋆' && variant === 'flat script' ? 0 : drop,
            offset = label === '⊙' && variant === 'detached script' ? 6 : 0,
            baseline = 700 + rise
          return {
            label,
            fontName,
            scale,
            rise,
            baseline,
            sourceOffset: parts.slice(0, index).reduce((size, [text]) => size + text.length, 0),
            bounds: [left + offset, baseline, right + offset, baseline + 8 * scale],
            sourceIndices: [index]
          }
        }
      )

    expect(resolveNestedScriptGroups(source, target, markers)).toEqual(
      variant === 'complete'
        ? [
            {
              sourceOffset: source.indexOf('10'),
              targetOffset: target.indexOf('10'),
              label: '10M⋆/M⊙',
              sourceIndices: [1, 2, 3, 4, 5],
              baselineIndex: 2,
              nativeScriptGroup: true,
              needsInlineReflow: true
            }
          ]
        : []
    )
    if (variant === 'changed target')
      expect(resolveNestedScriptGroups(source, source, markers)).toHaveLength(1)
  }
)

it.each(['raised', 'flat', 'changed exponent'] as const)(
  'matches an explicit mass power to its complete native script group: %s',
  (variant) => {
    const expression = 'M⋆ = 6 × 10¹²M⊙'
    const source = 'The sample mass is ' + expression + '.'
    const expected = variant === 'changed exponent' ? '13' : '12'
    const target = '测得 M⋆ = 6 × 10^' + expected + 'M⊙。'
    const objects = [
      ['M', 'M', 'CMMI10', 1, 0, 100, 110],
      ['⋆', '⋆', 'CMMI7', 0.7, -1.5, 109.7, 113.2],
      ['= 6', '= 6', 'CMR10', 1, 0, 118.2, 133.5],
      ['×', '×', 'CMSY10', 1, 0, 137.9, 142.7],
      ['10', '10', 'CMR10', 1, 0, 147.4, 156.1],
      ['¹²', '12', 'CMR7', 0.7, 3.6, 157.3, 164.1],
      ['M', 'M', 'CMMI10', 1, 0, 165.4, 175.4],
      ['⊙', '⊙', 'CMSY7', 0.7, -1.5, 175.2, 180.3]
    ] as const
    let cursor = source.indexOf(expression)
    const markers: ScientificScriptMarker[] = objects.map(
      ([spelling, label, fontName, scale, offset, left, right], index) => {
        const sourceOffset = source.indexOf(spelling, cursor)
        cursor = sourceOffset + spelling.length
        const rise = variant === 'flat' && label === '12' ? 0 : offset
        const baseline = 700 + rise
        return {
          sourceOffset,
          label,
          fontName,
          scale,
          rise,
          baseline,
          bounds: [left, baseline, right, baseline + 7 * scale],
          sourceIndices: [index]
        }
      }
    )
    expect(resolveNestedScriptGroups(source, target, markers)).toEqual(
      variant === 'raised'
        ? [
            {
              sourceOffset: source.indexOf(expression),
              targetOffset: target.indexOf('M⋆'),
              label: expression.replace('¹²', '^12'),
              sourceLabel: expression,
              sourceIndices: [0, 1, 2, 3, 4, 5, 6, 7],
              baselineIndex: 0,
              nativeScriptGroup: true,
              needsInlineReflow: true
            }
          ]
        : []
    )
  }
)

it.each(['native', 'other face', 'separate row', 'ambiguous target'] as const)(
  'keeps proven lowered small-cap indices as complete native groups (%s)',
  (variant) => {
    const token = 'uA b'
    const source = 'Compare ' + token + ' with the control.'
    const target = variant === 'ambiguous target' ? '比较uA b和uA b。' : '比较uA b与基准。'
    const start = source.indexOf(token)
    const markers: ScientificScriptMarker[] = [
      {
        label: 'u',
        sourceOffset: start,
        fontName: 'CMMI10',
        baseline: 100,
        scale: 1,
        rise: 0,
        bounds: [50, 98, 56, 107],
        sourceIndices: [3]
      },
      {
        label: 'A',
        sourceOffset: start + 1,
        fontName: 'CMR7',
        baseline: 98.4,
        scale: 0.7,
        rise: 0,
        bounds: [56, 98.4, 61, 103],
        sourceIndices: [4]
      },
      {
        label: 'b',
        sourceOffset: start + 3,
        fontName: variant === 'other face' ? 'CMR10' : 'CMCSC10',
        baseline: variant === 'separate row' ? 94 : 98.4,
        scale: 1,
        rise: 0,
        bounds: [63, 98.4, 66, 103.4],
        sourceIndices: [5]
      }
    ]
    expect(resolveNestedScriptGroups(source, target, markers)).toEqual(
      variant === 'native'
        ? [
            {
              sourceOffset: start,
              targetOffset: target.indexOf(token),
              label: token,
              sourceIndices: [3, 4, 5],
              baselineIndex: 3,
              nativeScriptGroup: true,
              needsInlineReflow: true
            }
          ]
        : []
    )
  }
)

it.each(['native', 'flat', 'changed dimension'] as const)(
  'retains a blackboard-bold space with an attached dimension product (%s)',
  (variant) => {
    const expression = 'RN×k'
    const source = 'The observation lies in V ∈ ' + expression + '.'
    const target =
      '观测值位于 V ∈ ' + (variant === 'changed dimension' ? 'RN×m' : expression) + '。'
    const start = source.indexOf(expression)
    const parts = [
      ['R', 'MSBM10', 1, 0, 40, 47],
      ['N', 'CMMI7', 0.7, 3.5, 48, 54],
      ['×', 'CMSY7', 0.7, 3.5, 55, 59],
      ['k', 'CMMI7', 0.7, 3.5, 60, 64]
    ] as const
    const markers: ScientificScriptMarker[] = parts.map(
      ([label, fontName, scale, observedRise, left, right], index) => {
        const rise = variant === 'flat' ? 0 : observedRise
        const baseline = 500 + rise
        return {
          label,
          fontName,
          scale,
          rise,
          baseline,
          sourceOffset: start + index,
          sourceIndices: [index],
          bounds: [left, baseline, right, baseline + 7 * scale]
        }
      }
    )

    expect(resolveNestedScriptGroups(source, target, markers)).toEqual(
      variant === 'native'
        ? [
            {
              sourceOffset: start,
              targetOffset: target.indexOf(expression),
              label: expression,
              sourceIndices: [0, 1, 2, 3],
              baselineIndex: 0,
              nativeScriptGroup: true,
              needsInlineReflow: true
            }
          ]
        : []
    )
  }
)

it.each(['native', 'distant', 'missing occurrence'] as const)(
  'keeps a geometry-proven raised prime on its native capital: %s',
  (shape) => {
    const label = 'Q ′′'
    const source = 'Let ' + label + ' be the estimate.'
    const target =
      shape === 'missing occurrence' ? '令 Q 为估计值。' : '令 ' + label + ' 为估计值。'
    const markers: ScientificScriptMarker[] = [
      {
        label: 'Q',
        sourceOffset: 4,
        fontName: 'CMMI10',
        baseline: 100,
        scale: 1,
        rise: 0,
        bounds: [70, 100, 78, 108],
        sourceIndices: [4]
      },
      {
        label: '′′',
        sourceOffset: 6,
        fontName: 'CMSY8',
        baseline: 104.2,
        scale: 0.73,
        rise: 4.2,
        bounds: [shape === 'distant' ? 81 : 78.6, 104.5, 83, 109],
        sourceIndices: [5]
      }
    ]
    expect(resolveNestedScriptGroups(source, target, markers)).toEqual(
      shape === 'native'
        ? [
            {
              sourceOffset: 4,
              targetOffset: 2,
              label,
              sourceIndices: [4, 5],
              baselineIndex: 4,
              nativeScriptGroup: true,
              needsInlineReflow: true
            }
          ]
        : []
    )
  }
)

it('keeps a raised derivative prime with the same native argument', () => {
  const label = 'g ′'
  const source = 'We use ' + label + '(t) here.'
  const target = '此处使用 ' + label + '(t)。'
  const start = source.indexOf(label)
  const markers: ScientificScriptMarker[] = [
    {
      label: 'g',
      fontName: 'CMMI10',
      sourceOffset: start,
      baseline: 100,
      rise: 0,
      scale: 1,
      bounds: [70, 98, 75, 107],
      sourceIndices: [4]
    },
    {
      label: '′',
      fontName: 'CMSY7',
      sourceOffset: start + 2,
      baseline: 103.6,
      rise: 3.6,
      scale: 0.7,
      bounds: [75.8, 103.9, 77.6, 107.5],
      sourceIndices: [5]
    }
  ]

  expect(resolveNestedScriptGroups(source, target, markers)).toEqual([
    {
      sourceOffset: start,
      targetOffset: target.indexOf(label),
      label,
      sourceIndices: [4, 5],
      baselineIndex: 4,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, target.replace('(t)', '(u)'), markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(source, target, [
      markers[0],
      { ...markers[1], bounds: [78, 103.9, 80, 107.5] }
    ])
  ).toEqual([])
})

it('keeps a native upper and lower index after an attached coefficient', () => {
  const source = 'The result is 12Kpq in both trials.',
    target = '两个试验的结果均为 12Kpq。',
    start = source.indexOf('Kpq'),
    runs = [
      ['K', 'CMMI10', 0, [80, 100, 87, 107]],
      ['p', 'CMMI7', 3.5, [87.7, 103, 91, 108]],
      ['q', 'CMMI7', -2.5, [87.1, 97, 91, 101]]
    ] as const,
    markers: ScientificScriptMarker[] = runs.map(([label, fontName, rise, bounds], index) => ({
      label,
      fontName,
      scale: index === 0 ? 1 : 0.7,
      rise,
      bounds: [...bounds],
      baseline: 100 + rise,
      sourceOffset: start + index,
      sourceIndices: [4 + index]
    }))

  expect(resolveNestedScriptGroups(source, target, markers)).toEqual([
    {
      sourceOffset: start,
      targetOffset: target.indexOf('Kpq'),
      label: 'Kpq',
      sourceIndices: [4, 5, 6],
      baselineIndex: 4,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, target.replace('12Kpq', '14Kpq'), markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(source, target, [
      markers[0],
      markers[1],
      { ...markers[2], bounds: [92, 97, 96, 101] }
    ])
  ).toEqual([])
  expect(
    resolveNestedScriptGroups(
      source.replace('12Kpq', '3.12Kpq'),
      target.replace('12Kpq', '4.12Kpq'),
      markers.map((marker) => ({ ...marker, sourceOffset: marker.sourceOffset + 2 }))
    )
  ).toEqual([])
})

it('pins a signed power and its returning quantity symbol to their native row', () => {
  const token = '10⁻⁷x'
  const source = `The result is ∼ ${token}.`
  const target = `结果约为 ∼ ${token}。`
  const start = source.indexOf(token)
  const rows = [
    ['10', 'CMR10', 0, 1, 0, [100, 100, 109, 107]],
    ['−', 'CMSY7', 2, 0.7, 3.6, [110, 105, 114, 106]],
    ['7', 'CMR7', 3, 0.7, 3.6, [115, 104, 119, 109]],
    ['x', 'CMMI10', 4, 1, 0, [120, 100, 125, 107]]
  ] as const
  const markers: ScientificScriptMarker[] = rows.map(
    ([label, fontName, offset, scale, rise, bounds], index) => ({
      sourceOffset: start + offset,
      label,
      fontName,
      scale,
      rise,
      baseline: 100 + rise,
      sourceIndices: [index],
      bounds: [...bounds]
    })
  )
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual([
    {
      sourceOffset: start,
      targetOffset: target.indexOf(token),
      label: token,
      sourceIndices: [0, 1, 2, 3],
      baselineIndex: 0,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, target.replace('⁷', '⁶'), markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(source, target, [
      ...markers.slice(0, 3),
      { ...markers[3], bounds: [127, 100, 132, 107] }
    ])
  ).toEqual([])
})

it('retains a slightly raised native definition operator as one inline group', () => {
  const source = 'For every input, f(u) := u + 1.',
    target = '对于每个输入，f(u) := u + 1。',
    start = source.indexOf(':=')
  const markers: ScientificScriptMarker[] = [
    {
      label: ':',
      fontName: 'LMRoman10-Regular',
      scale: 1,
      rise: 0,
      baseline: 100.35,
      sourceOffset: start,
      sourceIndices: [4],
      bounds: [20, 100.35, 21.1, 104.65]
    },
    {
      label: '=',
      fontName: 'LMRoman10-Regular',
      scale: 1,
      rise: 0,
      baseline: 100,
      sourceOffset: start + 1,
      sourceIndices: [5],
      bounds: [21.85, 101.3, 28.1, 103.45]
    }
  ]
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual([
    {
      sourceOffset: start,
      targetOffset: target.indexOf(':='),
      label: ':=',
      sourceIndices: [4, 5],
      baselineIndex: 5,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, target.replace(':=', '='), markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(source, target, [
      markers[0],
      { ...markers[1], bounds: [25, 101.3, 29, 103.45] }
    ])
  ).toEqual([])
})

it('moves a complete native symbolic exponent with its base', () => {
  const power = '4q−1',
    source = `The estimate is ${power} in both trials.`,
    translation = `两次试验的估计均为 ${power}。`,
    start = source.indexOf(power)
  const runs = [
    ['4', 'LMRoman10-Regular', 0, [20, 100, 25, 107]],
    ['q', 'LMMathItalic7-Regular', 3.8, [26, 103.6, 30, 107.8]],
    ['−', 'LMMathSymbols7-Regular', 3.8, [31, 105.3, 36, 105.6]],
    ['1', 'LMRoman7-Regular', 3.8, [37, 103.8, 40, 108.4]]
  ] as const
  const markers: ScientificScriptMarker[] = runs.map(([label, fontName, rise, bounds], index) => ({
    label,
    fontName,
    scale: index ? 0.7 : 1,
    rise,
    baseline: 100 + rise,
    sourceOffset: start + index,
    sourceIndices: [index],
    bounds: [...bounds]
  }))

  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
    {
      sourceOffset: start,
      targetOffset: translation.indexOf(power),
      label: power,
      sourceIndices: [0, 1, 2, 3],
      baselineIndex: 0,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, translation.replace(power, '4q−2'), markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(source, translation, [
      ...markers.slice(0, 3),
      { ...markers[3], bounds: [41, 103.8, 44, 108.4] }
    ])
  ).toEqual([])
})

it.each([
  ['ref', 'TeXGyreTermesX-Regular'],
  ['ℓ', 'SAMPLE+NewTXMI7']
])('keeps a native mathematical italic base with a lowered %s suffix', (suffix, fontName) => {
  const label = `𝑙${suffix}`,
    source = `We measure ${label} once.`,
    target = `测得 ${label}。`,
    sourceOffset = source.indexOf(label),
    markers: ScientificScriptMarker[] = [
      {
        sourceOffset,
        label: '𝑙',
        scale: 1,
        rise: 0,
        baseline: 100,
        fontName: 'SAMPLE+NewTXMI',
        bounds: [30, 100, 34, 106],
        sourceIndices: [8]
      },
      {
        sourceOffset: sourceOffset + '𝑙'.length,
        label: suffix,
        scale: 0.72,
        rise: -1.3,
        baseline: 98.7,
        fontName,
        bounds: [33.8, 98.6, 41, 102.5],
        sourceIndices: [9]
      }
    ]
  expect(resolveNestedScriptGroups(source, target, markers)).toEqual([
    {
      sourceOffset,
      targetOffset: target.indexOf(label),
      label,
      sourceIndices: [8, 9],
      baselineIndex: 8,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, target.replace(label, '𝑙none'), markers)).toEqual([])
  expect(resolveNestedScriptGroups(source, target + ' ' + label, markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(source, target, [
      markers[0],
      { ...markers[1], baseline: 100, rise: 0 }
    ])
  ).toEqual([])
})

it('keeps a mathematical letter and its two native Cambria Math script levels', () => {
  const source = 'The graph 𝐺21(4) is complete.'
  const translation = '完全图 𝐺21(4) 有足够的顶点。'
  const start = source.indexOf('𝐺')
  const runs = [
    ['𝐺', 0, 0, [60, 100, 68, 108]],
    ['21', 2, -3.5, [67.8, 96.5, 76.5, 102]],
    ['(', 4, 6.5, [69.6, 104.5, 72.2, 112.5]],
    ['4', 5, 6.5, [73, 106.5, 76.5, 112]],
    [')', 6, 6.5, [77.5, 104.5, 80.2, 112.5]]
  ] as const
  const markers = runs.map(([label, offset, rise, bounds], index): ScientificScriptMarker => ({
    label,
    fontName: 'CambriaMath',
    sourceOffset: start + offset,
    rise,
    baseline: 100 + rise,
    scale: index ? 0.71 : 1,
    bounds: [...bounds],
    sourceIndices: [index]
  }))
  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
    {
      sourceOffset: start,
      targetOffset: translation.indexOf('𝐺'),
      label: '𝐺21(4)',
      sourceIndices: [0, 1, 2, 3, 4],
      baselineIndex: 0,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, translation.replace('21', '31'), markers)).toEqual([])
  expect(resolveNestedScriptGroups(source, translation, markers.slice(0, -1))).toEqual([])
})

it('keeps an indexed sequence and its lowered range together', () => {
  const label = '(Qk)k≤3'
  const source = `We compare ${label} before the update.`
  const translation = `更新前比较 ${label}。`
  const sourceOffset = source.indexOf(label)
  const runs = [
    ['(', 0, 'LMRoman10-Regular', [32, 98, 35, 108]],
    ['Q', 0, 'LMMathItalic10-Regular', [36, 100, 43, 107]],
    ['k', -1.5, 'LMMathItalic8-Regular', [42.5, 98.4, 47, 102]],
    [')', 0, 'LMRoman10-Regular', [48, 98, 51, 108]],
    ['k', -1.5, 'LMMathItalic8-Regular', [52, 98.4, 56, 102]],
    ['≤', -1.5, 'LMMathSymbols8-Regular', [57, 98, 62, 104]],
    ['3', -1.5, 'LMRoman8-Regular', [63, 98.5, 67, 104]]
  ] as const
  const markers = runs.map(([part, rise, fontName, bounds], index): ScientificScriptMarker => ({
    label: part,
    fontName,
    sourceOffset: sourceOffset + index,
    rise,
    baseline: 100 + rise,
    scale: rise ? 0.73 : 1,
    bounds: [...bounds],
    sourceIndices: [index]
  }))
  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
    {
      sourceOffset,
      targetOffset: translation.indexOf(label),
      label,
      sourceIndices: [0, 1, 2, 3, 4, 5, 6],
      baselineIndex: 0,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  expect(resolveNestedScriptGroups(source, translation.replace('≤3', '≤4'), markers)).toEqual([])
  const [opening, base, index, closing, lower, relation, bound] = markers
  expect(
    resolveNestedScriptGroups(source, translation, [
      opening,
      base,
      index,
      closing,
      { ...lower, baseline: 100, rise: 0 },
      relation,
      bound
    ])
  ).toEqual([])
})
it.each([3.5, 0])(
  'preserves only the raised symbolic exponent of a shared numeral (%s)',
  (rise) => {
    const source = 'The bound is 3k for this sequence.'
    const translation = '这个数列的上界为 3k。'
    const start = source.indexOf('k')
    const markers: ScientificScriptMarker[] = [
      {
        sourceOffset: 0,
        label: 'The bound is 3',
        baseline: 200,
        scale: 1,
        rise: 0,
        fontName: 'CMR10',
        bounds: [20, 198, 85, 207],
        sourceIndices: [4]
      },
      {
        sourceOffset: start,
        label: 'k',
        baseline: 200 + rise,
        scale: 0.7,
        rise,
        fontName: 'CMMI7',
        bounds: [86, 199 + rise, 90, 203 + rise],
        sourceIndices: [5]
      }
    ]
    expect(resolveNestedScriptGroups(source, translation, markers)).toEqual(
      rise
        ? [
            {
              sourceOffset: start,
              targetOffset: translation.indexOf('k'),
              label: 'k',
              sourceIndices: [5],
              baselineIndex: 4,
              nativeScriptGroup: true,
              needsInlineReflow: true
            }
          ]
        : []
    )
  }
)

it.each([
  [9, 6, 3.81],
  [10, 7, 3.62]
])('keeps an attached symbolic superscript in Computer Modern %s', (body, script, rise) => {
  const label = '∼ V k'
  const source = `The estimate is ${label} in this range.`
  const translation = `这个范围内的估计值 ${label}。`
  const sourceOffset = source.indexOf(label)
  const runs = [
    ['∼', `CMSY${body}`, 1, 0, [20, 101, 26, 103]],
    ['V', `CMMI${body}`, 1, 0, [29, 100, 35.5, 106.2]],
    ['k', `CMMI${script}`, script / body, rise, [36, 100 + rise, 39, 104 + rise]]
  ] as const
  const markers: ScientificScriptMarker[] = runs.map(
    ([part, fontName, scale, elevation, bounds], index) => ({
      label: part,
      fontName,
      scale,
      rise: elevation,
      baseline: 100 + elevation,
      bounds: [...bounds],
      sourceOffset: sourceOffset + index * 2,
      sourceIndices: [index + 4]
    })
  )
  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
    {
      sourceOffset,
      targetOffset: translation.indexOf(label),
      label,
      sourceIndices: [4, 5, 6],
      baselineIndex: 5,
      nativeScriptGroup: true,
      needsInlineReflow: true
    }
  ])
  const [relation, base, exponent] = markers
  expect(resolveNestedScriptGroups(source, translation.replace('V k', 'V m'), markers)).toEqual([])
  expect(resolveNestedScriptGroups(source, translation + label, markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(source, translation, [
      relation,
      base,
      { ...exponent, rise: 0, baseline: 100 }
    ])
  ).toEqual([])
  expect(
    resolveNestedScriptGroups(source, translation, [
      relation,
      base,
      { ...exponent, bounds: [40, 100 + rise, 43, 104 + rise] }
    ])
  ).toEqual([])
})

it('preserves the lowered restriction operand and its nested star as a native group', () => {
  const source = 'Restrict the function ↾Q∗ before comparison.',
    translation = '比较前使用限制 ↾Q∗。',
    start = source.indexOf('↾'),
    markers: ScientificScriptMarker[] = [
      {
        label: '↾',
        fontName: 'MSAM10',
        sourceOffset: start,
        scale: 1,
        rise: 0,
        baseline: 600,
        bounds: [40, 598, 42.2, 609],
        sourceIndices: [5]
      },
      {
        label: 'Q',
        fontName: 'CMMI8',
        sourceOffset: start + 1,
        scale: 0.67,
        rise: -1.8,
        baseline: 598.2,
        bounds: [43.2, 598.0, 50.4, 604],
        sourceIndices: [6]
      },
      {
        label: '∗',
        fontName: 'CMSY6',
        sourceOffset: start + 2,
        scale: 0.5,
        rise: 0.5,
        baseline: 600.5,
        bounds: [51.4, 600.7, 54, 603],
        sourceIndices: [7]
      }
    ]
  expect(resolveNestedScriptGroups(source, translation, markers)).toEqual([
    expect.objectContaining({ label: '↾Q∗', sourceIndices: [5, 6, 7], needsInlineReflow: true })
  ])
  expect(resolveNestedScriptGroups(source, translation.replace('Q∗', 'Q∗∗'), markers)).toEqual([])
  expect(
    resolveNestedScriptGroups(source, translation, [
      markers[0],
      { ...markers[1], rise: 0, baseline: 600 },
      markers[2]
    ])
  ).toEqual([])
})
