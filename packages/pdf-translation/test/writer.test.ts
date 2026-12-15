import { createCanvas } from '@napi-rs/canvas'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolve } from './paths.js'
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFOperator,
  PDFOperatorNames,
  PDFRawStream,
  PDFString,
  StandardFonts,
  clip,
  concatTransformationMatrix,
  decodePDFRawStream,
  degrees,
  endPath,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  rgb,
  setFillingColor,
  setGraphicsState,
  type PDFFont
} from 'pdf-lib'
import type { PDFPageProxy } from 'pdfjs-dist'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { describe, expect, it, vi } from 'vitest'
import {
  PdfGenerationError,
  pdfGenerationFailure,
  type PdfTranslationPdfRequest
} from '../src/contracts/contracts.js'
import { extractPdfTranslationSource } from '../src/reader/extraction/extraction.js'
import { pdfTranslationLayoutFragments } from '../src/reader/extraction/fragments.js'
import { createPdfTranslationSource } from '../src/reader/extraction/source.js'
import { PdfTranslationWriter } from '../src/writer.js'
import { readPdfTranslationCases } from './fixtures/read-cases.js'
import { TestCallerRegistry } from './support/callers.js'

it('round-trips modifier glyphs distinctly from ASCII comparisons in fixed-layout text', async () => {
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([480, 400]),
    caller = lease()
  const source = 'A note about the two ranges in this chart.',
    translation = '注：a˂3，b˃2；x<4，y>1。'
  page.drawText(source, { x: 40, y: 300, size: 12 })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const out = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'modifier-roundtrip',
        data: await pdf.save(),
        pages: [page.getSize()],
        preserveUnsupported: true,
        preserveUnmatched: true,
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 38 / 480, y: 83 / 400, width: 315 / 480, height: 22 / 400 },
                items: [{ index: 0, text: source }]
              }
            ]
          }
        ]
      },
      caller.lease
    )
    expect(out!.layoutFailures).toEqual([])
    task = getDocument({ data: out!.data.slice(), useSystemFonts: false })
    const content = await (await (await task.promise).getPage(1)).getTextContent()
    expect(
      content.items
        .map((i) => ('str' in i ? i.str : ''))
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation)
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each([false, true])(
  'checks the right ink overhang of an owned paragraph row (occupied strip: %s)',
  async (occupied): Promise<void> => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease(),
      line = 'A plain steel rail runs between the flat walls',
      rows = [line, line, line + ',', line, line],
      expectedText = '测量结果已核对。',
      width = font.widthOfTextAtSize(line, 12) - 0.5
    for (const [index, text] of rows.entries()) {
      page.drawText(text, { font, size: 12, x: 40, y: 700 - 15 * index })
    }
    page.drawText('Sidebar.', { font, size: 12, x: 300, y: 700 })
    if (occupied) {
      page.drawRectangle({ x: 40 + width + 0.5, y: 676, width: 0.75, height: 1 })
    }
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const output = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'owned-row-right-overhang',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          preserveUnsupported: true,
          preserveUnmatched: true,
          units: [
            {
              source: rows.join(' '),
              translation: expectedText,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 40 / 600, y: 90 / 800, width: width / 600, height: 75 / 800 },
                  items: rows.map((text, index) => ({ text, index: index * 2 }))
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(output!.layoutFailures).toEqual(
        occupied ? [expect.objectContaining({ code: 'unsupported-layout', unitIndex: 0 })] : []
      )
      task = getDocument({ data: output!.data.slice(), useSystemFonts: true })
      const content = await (await (await task.promise).getPage(1)).getTextContent(),
        text = content.items.flatMap((item) => ('str' in item ? [item.str] : [])).join(' ')
      expect(text).toContain('Sidebar.')
      expect(text).toContain(occupied ? line : expectedText)
      expect(text).not.toContain(occupied ? expectedText : line)
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each([true, false])(
  'allows a descender at an independently verified next-row boundary: %s',
  async (verified) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease(),
      upper = 'The spring study calibrates the model.',
      lower = 'Keep this row.',
      tail = 'An independent note.',
      translation = '此研究校准了模型。',
      lowerSnapshot = verified ? lower : 'A different row.'
    page.drawText(upper, { font, size: 12, x: 40, y: 700 })
    page.drawText(lower, { font, size: 12, x: 40, y: 687 })
    page.drawText(tail, { font, size: 12, x: 40, y: 665 })
    const fragment = (
      top: number,
      bottom: number,
      index: number,
      text: string
    ): PdfTranslationPdfRequest['units'][number]['fragments'][number] => ({
      pageNumber: 1,
      rect: { x: 39 / 600, y: (800 - top) / 800, width: 245 / 600, height: (top - bottom) / 800 },
      items: [{ index, text }]
    })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const output = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'adjacent-descender',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          preserveUnsupported: true,
          preserveUnmatched: true,
          units: [
            { source: upper, translation, fragments: [fragment(713, 698, 0, upper)] },
            {
              source: `${lowerSnapshot} Stale final line.`,
              translation: `${lowerSnapshot} Stale final line.`,
              fragments: [
                fragment(698, 682, 1, lowerSnapshot),
                fragment(678, 660, 2, 'Stale final line.')
              ]
            }
          ]
        },
        caller.lease
      )
      expect(output!.layoutFailures.some(({ unitIndex }) => unitIndex === 0)).toBe(!verified)
      task = getDocument({ data: output!.data.slice(), useSystemFonts: true })
      const content = await (await (await task.promise).getPage(1)).getTextContent()
      const actual = content.items.flatMap((item) => ('str' in item ? [item.str] : [])).join(' ')
      expect(actual).toContain(verified ? translation : upper)
      expect(actual).toContain(lower)
      expect(actual).toContain(tail)
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

function expectSamePixels(actual: Uint8ClampedArray, expected: Uint8ClampedArray): void {
  if (!Buffer.from(actual).equals(Buffer.from(expected))) {
    expect(actual.length).toBe(expected.length)
    const index = actual.findIndex((value, offset) => value !== expected[offset])
    expect(actual[index], `RGBA byte ${index}`).toBe(expected[index])
  }
}

it('keeps translated rows visible above their opaque white backdrops', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([600, 800]),
    caller = lease(),
    sourceRows = [
      'The readings were collected after the instruments reached stable conditions.',
      'The observations were then checked against the recorded reference values.',
      'The final report records the differences and explains the observed variation.'
    ],
    translation =
      '仪器达到稳定状态后开始采集读数。随后将观测结果与已记录的参考值作比较。最后的报告记录了两者之间的差异，并解释了观测值变化的原因。'
  for (const [index, text] of sourceRows.entries()) {
    const y = 700 - index * 14
    page.pushOperators(
      setFillingColor(rgb(1, 1, 1)),
      rectangle(39, y - 4, 405, 14),
      PDFOperator.of(PDFOperatorNames.FillEvenOdd)
    )
    page.drawText(text, { font, size: 11, x: 40, y, color: rgb(0, 0, 0) })
  }
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'opaque-row-backdrops',
        data: await pdf.save(),
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source: sourceRows.join(' '),
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 39 / 600, y: 91 / 800, width: 405 / 600, height: 42 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: output! })
    const target = await (await task.promise).getPage(1),
      rows = (await target.getTextContent()).items
        .filter((item) => 'str' in item)
        .filter(({ str }) => str.trim())
    expect(rows.map(({ str }) => str).join('')).toBe(translation)
    expect(rows.length).toBeGreaterThanOrEqual(2)
    const viewport = target.getViewport({ scale: 2 }),
      canvas = createCanvas(viewport.width, viewport.height),
      context = canvas.getContext('2d')
    await target.render({ canvas: null, canvasContext: context as never, viewport }).promise
    for (const { transform, width } of rows) {
      const [x, baseline] = viewport.convertToViewportPoint(transform[4], transform[5])
      const rgba = context.getImageData(
        Math.floor(x),
        Math.floor(baseline) - 16,
        Math.ceil(width * viewport.scale),
        16
      ).data
      expect(rgba.some((value, index) => index % 4 === 0 && value < 100)).toBe(true)
    }
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it('retains both native lowered callee scripts through a PDF roundtrip', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRomanItalic),
    page = pdf.addPage([612, 792]),
    caller = lease(),
    source = 'Use Qr(t) and Qr(t).',
    translation = '使用Qr(t)与Qr(t)。'
  page.drawText('Use ', { font, size: 12, x: 40, y: 700 })
  for (const [n, x] of [100, 200].entries()) {
    page.drawText('Q', { font, size: 12, x, y: 700 })
    const r = x + font.widthOfTextAtSize('Q', 12) - 0.3,
      end = r + font.widthOfTextAtSize('r', 8) + 0.3
    page.drawText('r', { font, size: 8, x: r, y: 698.2 })
    page.drawText(n ? '(t).' : '(t) and ', { font, size: 12, x: end, y: 700 })
  }
  page.drawText('Neighbor.', { font, size: 12, x: 40, y: 650 })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'native-callee-scripts',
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
                rect: { x: 39 / 612, y: 68 / 792, width: 300 / 612, height: 34 / 792 }
              }
            ]
          },
          {
            source: 'Neighbor.',
            translation: '邻段。',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 39 / 612, y: 128 / 792, width: 270 / 612, height: 24 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    expect(output!.layoutFailures).toEqual([])
    task = getDocument({ data: output!.data.slice(), useSystemFonts: true })
    const items = (await (await (await task.promise).getPage(1)).getTextContent()).items
      .filter((i) => 'str' in i)
      .filter((i) => i.str.trim())
    expect(
      items
        .map((i) => i.str)
        .join('')
        .replace(/\s/gu, '')
    ).toContain(translation)
    const scripts = items.flatMap((i, n) =>
      i.str === 'r' ? [{ item: i, previous: items[n - 1], next: items[n + 1] }] : []
    )
    expect(scripts).toHaveLength(2)
    for (const { item, previous, next } of scripts) {
      expect(previous.str.endsWith('Q')).toBe(true)
      expect(next.str.startsWith('(t)')).toBe(true)
      expect(item.height).toBeCloseTo(8, 3)
      expect(previous.height).toBeCloseTo(12, 3)
      expect(item.transform[5] - previous.transform[5]).toBeCloseTo(-1.8, 3)
      const gap = item.transform[4] - (previous.transform[4] + previous.width)
      expect(gap).toBeGreaterThanOrEqual(-previous.height * 0.1)
      expect(gap).toBeLessThan(previous.height * 0.1)
    }
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each([
  'plus',
  'minus',
  'changed',
  'extra',
  'missing',
  'boundary',
  'arithmetic',
  'unchanged'
] as const)(
  'preserves or safely rejects native signed subscripts: %s',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([400, 300]),
      caller = lease(),
      sign = kind === 'minus' ? '−' : '+',
      source = `Use s${sign} for attention.`,
      translation =
        kind === 'unchanged'
          ? source
          : kind === 'changed'
            ? '使用s−进行注意力计算。'
            : kind === 'extra'
              ? '使用s+和s+进行注意力计算。'
              : kind === 'missing'
                ? '进行注意力计算。'
                : kind === 'boundary'
                  ? '使用s+_进行注意力计算。'
                  : kind === 'arithmetic'
                    ? '使用s+2进行注意力计算。'
                    : `使用s${sign}进行注意力计算。`
    const symbol = await pdf.embedFont(StandardFonts.Symbol)
    page.drawText('Use ', { font, size: 10, x: 30, y: 250 })
    page.drawText('s', { font, size: 10, x: 60, y: 250 })
    page.drawText(sign, { font: sign === '−' ? symbol : font, size: 7, x: 64.5, y: 248.5 })
    page.drawText(' for attention.', { font, size: 10, x: 75, y: 250 })
    page.drawText('Neighbor', { font, size: 10, x: 30, y: 180 })
    const data = await pdf.save()
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const result = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'signed-script',
          data,
          pages: [{ width: 400, height: 300 }],
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 25 / 400, y: 35 / 300, width: 350 / 400, height: 35 / 300 }
                }
              ]
            }
          ],
          preserveUnsupported: true
        },
        caller.lease
      )
      if (['changed', 'extra', 'missing', 'boundary', 'arithmetic'].includes(kind)) {
        expect(result!.layoutFailures).toEqual([
          expect.objectContaining({ code: 'unsupported-layout' })
        ])
        expect(result!.data).toEqual(data)
      } else if (kind === 'unchanged') {
        expect(result!.layoutFailures).toEqual([])
        expect(result!.data).toEqual(data)
      } else {
        expect(result!.layoutFailures).toEqual([])
        task = getDocument({ data: result!.data.slice(), useSystemFonts: true })
        const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
            (item) => 'str' in item
          ),
          base = items.find((item) => item.str.trim() === 's')!,
          script = items.find((item) => item.str.trim() === sign)!
        expect(base).toBeDefined()
        expect(script).toBeDefined()
        expect(base.transform[0]).toBeCloseTo(10, 4)
        expect(script.transform[0]).toBeCloseTo(7, 4)
        expect(script.transform[5] - base.transform[5]).toBeCloseTo(-1.5, 3)
        expect(script.transform[4] - base.transform[4]).toBeCloseTo(4.5, 3)
      }
    } finally {
      await task?.destroy()
      caller.release()
    }
  },
  15000
)

it.each([
  'nested',
  'comparison',
  'changed',
  'missing',
  'extra',
  'prime',
  'unchanged',
  'same-level',
  'same-point',
  'distant'
] as const)(
  'protects native cascading subscripts without flattening: %s',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease(),
      suffix = kind === 'comparison' ? '<t' : 't',
      token = 'xz' + suffix,
      source = `We predict ${token} using context.`,
      translation =
        kind === 'unchanged'
          ? source
          : kind === 'changed'
            ? '我们根据上下文预测xzj。'
            : kind === 'missing'
              ? '我们根据上下文预测。'
              : kind === 'extra'
                ? `我们根据上下文预测${token}与${token}。`
                : kind === 'prime'
                  ? `我们根据上下文预测${token}′。`
                  : `我们根据上下文预测${token}。`,
      lowerPoint = kind === 'same-point' ? 10 : 7,
      innerPoint = kind === 'same-point' ? 10 : 5,
      lowerY = 698.5,
      innerY = kind === 'same-level' ? lowerY : 697.5,
      lowerX = 160 + font.widthOfTextAtSize('x', 10),
      innerX = lowerX + font.widthOfTextAtSize('z', lowerPoint) + (kind === 'distant' ? 20 : 0)
    page.drawText('We predict ', { font, size: 10, x: 40, y: 700 })
    page.drawText('x', { font, size: 10, x: 160, y: 700 })
    page.drawText('z', { font, size: lowerPoint, x: lowerX, y: lowerY })
    page.drawText(suffix, { font, size: innerPoint, x: innerX, y: innerY })
    page.drawText(' using context.', { font, size: 10, x: 220, y: 700 })
    page.drawText('Unchanged neighbor', { font, size: 10, x: 40, y: 630 })
    const data = await pdf.save()
    let loading: ReturnType<typeof getDocument> | undefined
    try {
      const output = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'cascading-native-subscripts',
          data,
          pages: [{ width: 600, height: 800 }],
          preserveUnsupported: true,
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 35 / 600, y: 88 / 800, width: 520 / 600, height: 35 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      if (['changed', 'missing', 'extra', 'prime'].includes(kind)) {
        expect(output!.layoutFailures).toEqual([
          expect.objectContaining({ code: 'unsupported-layout', unitIndex: 0 })
        ])
        expect(output!.data).toEqual(data)
      } else if (kind === 'unchanged') {
        expect(output!.layoutFailures).toEqual([])
        expect(output!.data).toEqual(data)
      } else {
        expect(output!.layoutFailures).toEqual([])
        loading = getDocument({ data: output!.data.slice(), useSystemFonts: true })
        const items = (await (await (await loading.promise).getPage(1)).getTextContent()).items
        expect(
          items
            .filter((item) => 'str' in item)
            .map((item) => item.str)
            .join('')
            .replace(/\s/gu, '')
        ).toContain(translation)
        if (kind === 'nested' || kind === 'comparison') {
          const original = getDocument({ data: data.slice(), useSystemFonts: true })
          try {
            const before = (
              await (await (await original.promise).getPage(1)).getTextContent()
            ).items.filter((item) => 'str' in item)
            const after = items.filter((item) => 'str' in item)
            const a = ['x', 'z', suffix].map((label) =>
              before.find((item) => item.str.trim() === label)!
            )
            const b = ['x', 'z', suffix].map((label) =>
              after.find((item) => item.str.trim() === label)!
            )
            for (let i = 0; i < a.length; i++) {
              expect(b[i]).toBeDefined()
              expect(b[i].transform.slice(0, 4)).toEqual(a[i].transform.slice(0, 4))
              expect(b[i].width).toBeCloseTo(a[i].width, 3)
              for (const axis of [4, 5])
                expect(b[i].transform[axis] - b[0].transform[axis]).toBeCloseTo(
                  a[i].transform[axis] - a[0].transform[axis],
                  3
                )
            }
          } finally {
            await original.destroy()
          }
        }
      }
    } finally {
      await loading?.destroy()
      caller.release()
    }
  },
  15_000
)

it.each([0, 1, 3])(
  'reserves a wrapped native URI left click padding of %s points',
  async (padding) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      mono = await pdf.embedFont(StandardFonts.Courier),
      page = pdf.addPage([600, 800]),
      caller = lease()
    const labels = ['https://example.invalid/', 'team/demo-parser'],
      uri = labels.join(''),
      rows = [
        { x: 350, y: 700 },
        { x: 40, y: 688 }
      ],
      point = 9
    page.drawText('Our implementation is based on ', { font, x: 40, y: 700, size: point })
    for (const [i, label] of labels.entries())
      page.drawText(label, { font: mono, ...rows[i], size: point })
    page.drawText(' and matches the reported accuracy.', { font, x: 160, y: 688, size: point })
    page.drawText('Neighbor 27', { font, x: 40, y: 640, size: point })
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj(
        labels.map((label, i) =>
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: [
                rows[i].x - padding,
                rows[i].y - 2,
                rows[i].x + mono.widthOfTextAtSize(label, point) + 1,
                rows[i].y + 9
              ],
              A: { S: 'URI', URI: PDFString.of(uri) }
            })
          )
        )
      )
    )
    const bytes = await pdf.save(),
      original = getDocument({ data: bytes.slice(), useSystemFonts: true }),
      source =
        'Our implementation is based on ' +
        labels.join(' ') +
        ' and matches the reported accuracy.',
      translation = '我们的实现基于' + uri + '，并达到报告中的准确率。'
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const result = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'native-wrapped-left-padding',
          data: bytes,
          pages: [{ width: 600, height: 800 }],
          preserveUnsupported: true,
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 36 / 600, y: 89 / 800, width: 518 / 600, height: 30 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(result!.layoutFailures).toEqual([])
      task = getDocument({ data: result!.data, useSystemFonts: true })
      const oldPage = await (await original.promise).getPage(1),
        newPage = await (await task.promise).getPage(1),
        before = (await oldPage.getTextContent()).items.filter((i) => 'str' in i),
        after = (await newPage.getTextContent()).items.filter((i) => 'str' in i),
        beforeLinks = await oldPage.getAnnotations(),
        afterLinks = await newPage.getAnnotations()
      expect(
        after
          .filter((i) => i.transform[5] > 670)
          .map((i) => i.str)
          .join('')
          .replace(/\s/gu, '')
      ).toBe(translation)
      expect(afterLinks).toHaveLength(2)
      for (const [index, label] of labels.entries()) {
        const a = before.find((i) => i.str === label)!,
          b = after.find((i) => i.str === label)!,
          link = afterLinks[index],
          old = beforeLinks[index]
        expect(b.transform.slice(0, 4)).toEqual(a.transform.slice(0, 4))
        expect(b.width).toBeCloseTo(a.width, 3)
        expect(link.url).toBe(uri)
        for (const [lo, hi] of [
          [0, 2],
          [1, 3]
        ])
          expect(link.rect[hi] - link.rect[lo]).toBeCloseTo(old.rect[hi] - old.rect[lo], 3)
        for (const [axis, rectAxis] of [
          [4, 0],
          [5, 1]
        ])
          expect(b.transform[axis] - link.rect[rectAxis]).toBeCloseTo(
            a.transform[axis] - old.rect[rectAxis],
            3
          )
      }
      expect(after.find((i) => i.str === 'Neighbor 27')?.transform).toEqual(
        before.find((i) => i.str === 'Neighbor 27')?.transform
      )
    } finally {
      await task?.destroy()
      await original.destroy()
      caller.release()
    }
  }
)

it.each(['empty', 'painted', 'inherited', 'single-page', 'unchanged', 'retained'] as const)(
  'isolates shared graphics states before regenerating pages (%s)',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      states = pdf.context.obj({
        ...(kind === 'empty'
          ? {}
          : {
              Alpha: pdf.context.register(pdf.context.obj({ Type: 'ExtGState', ca: 0.25, CA: 1 })),
              Blend: pdf.context.register(pdf.context.obj({ Type: 'ExtGState', BM: 'Multiply' }))
            })
      }),
      shared = pdf.context.register(states),
      sharedFonts = pdf.context.obj({})
    for (let index = 0; index < 3; index++) {
      const page = pdf.addPage([300, 300])
      page.drawText('A short result.', { font, size: 12, x: 40, y: 240 })
      page.drawText('Unchanged neighbor', { font, size: 10, x: 40, y: 180 })
      if (kind !== 'empty') {
        page.drawRectangle({ x: 40, y: 40, width: 100, height: 80, color: rgb(0, 0, 1) })
        page.pushOperators(pushGraphicsState(), setGraphicsState('Alpha'))
        page.drawRectangle({ x: 60, y: 60, width: 80, height: 80, color: rgb(1, 0, 0) })
        page.pushOperators(popGraphicsState(), pushGraphicsState(), setGraphicsState('Blend'))
        page.drawRectangle({ x: 80, y: 50, width: 80, height: 60, color: rgb(0, 1, 0) })
        page.pushOperators(popGraphicsState())
      }
      const resources = page.node.Resources()!
      resources.set(PDFName.of('ExtGState'), shared)
      for (const [key, value] of resources.lookup(PDFName.of('Font'), PDFDict).entries())
        sharedFonts.set(key, value)
    }
    if (kind === 'inherited') {
      const resources = pdf.context.register(
        pdf.context.obj({ Font: sharedFonts, ExtGState: shared })
      )
      for (const page of pdf.getPages()) {
        pdf.context.lookup(page.node.Parent()!, PDFDict).set(PDFName.of('Resources'), resources)
        page.node.delete(PDFName.of('Resources'))
      }
    }
    const data = await pdf.save(),
      caller = lease(),
      translation =
        kind === 'unchanged'
          ? 'A short result.'
          : kind === 'retained'
            ? '结果'.repeat(500)
            : '完整的结果。',
      units = (kind === 'single-page' ? [1] : [1, 2]).map((pageNumber) => ({
        source: 'A short result.',
        translation,
        fragments: [
          { pageNumber, rect: { x: 40 / 300, y: 45 / 300, width: 170 / 300, height: 24 / 300 } }
        ]
      }))
    const tasks: ReturnType<typeof getDocument>[] = []
    try {
      const output = await new PdfTranslationWriter(entry).generate(
        {
          id: 'shared-states',
          data,
          pages: Array.from({ length: 3 }, () => ({ width: 300, height: 300 })),
          units,
          preserveUnsupported: true
        },
        caller.lease
      )
      if (kind === 'unchanged' || kind === 'retained') {
        expect(output).toEqual(data)
        return
      }
      const result = await PDFDocument.load(output!),
        originalTask = getDocument({ data: data.slice(), useSystemFonts: true }),
        outputTask = getDocument({ data: output!.slice(), useSystemFonts: true })
      tasks.push(originalTask, outputTask)
      const original = await originalTask.promise,
        after = await outputTask.promise
      for (let index = 0; index < 3; index++) {
        const page = result.getPage(index),
          contents = page.node.Contents()!,
          streams = contents instanceof PDFArray ? contents.asArray() : [contents],
          text = streams
            .map((ref) => {
              const stream = result.context.lookup(ref)
              if (!(stream instanceof PDFRawStream)) throw new Error('Expected a content stream')
              return Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1')
            })
            .join(''),
          graphics = page.node.Resources()!.lookup(PDFName.of('ExtGState'), PDFDict)
        for (const match of text.matchAll(/\/([\w]+)\s+gs/gu))
          expect(graphics.lookup(PDFName.of(match[1]))).toBeInstanceOf(PDFDict)
        const sourcePage = await original.getPage(index + 1),
          targetPage = await after.getPage(index + 1),
          items = (await targetPage.getTextContent()).items.filter((item) => 'str' in item)
        expect(items.some((item) => item.str === 'Unchanged neighbor')).toBe(true)
        if (units.some((unit) => unit.fragments[0].pageNumber === index + 1))
          expect(items.map((item) => item.str).join('')).toContain(translation)
        const pixels = async (value: PDFPageProxy): Promise<Uint8ClampedArray> => {
          const viewport = value.getViewport({ scale: 1 }),
            canvas = createCanvas(300, 300),
            context = canvas.getContext('2d')
          await value.render({ canvas: null, canvasContext: context as never, viewport }).promise
          return context.getImageData(0, index === 2 ? 0 : 110, 300, index === 2 ? 300 : 190).data
        }
        expectSamePixels(await pixels(targetPage), await pixels(sourcePage))
      }
    } finally {
      for (const task of tasks) await task.destroy()
      caller.release()
    }
  }
)

it.each([
  'visible',
  'unchanged',
  'transparent',
  'distant',
  'long',
  'rotated',
  'reversed',
  'different-font',
  'nonadjacent'
] as const)(
  'retains unowned inline vector marks without blocking other text (%s)',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      otherFont = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([612, 792]),
      caller = lease(),
      left = 'We use conv2 ',
      right = 'x for features.',
      markX = 40 + font.widthOfTextAtSize(left, 12),
      length = kind === 'long' ? 30 : 5,
      y = kind === 'distant' ? 682 : 700
    page.drawText(left, { font, size: 12, x: 40, y: 700 })
    if (kind === 'nonadjacent') page.drawText('Unrelated label', { font, size: 12, x: 400, y: 740 })
    if (kind === 'rotated')
      page.pushOperators(pushGraphicsState(), concatTransformationMatrix(0, 1, -1, 0, markX, y))
    page.drawLine({
      start:
        kind === 'rotated' ? { x: 0, y: 0 } : { x: markX + (kind === 'reversed' ? length : 0), y },
      end:
        kind === 'rotated'
          ? { x: 0, y: -length }
          : { x: markX + (kind === 'reversed' ? 0 : length), y },
      thickness: 0.5,
      opacity: kind === 'transparent' ? 0 : 1
    })
    if (kind === 'rotated') page.pushOperators(popGraphicsState())
    page.drawText(right, {
      font: kind === 'different-font' ? otherFont : font,
      size: 12,
      x: markX + length + 1,
      y: 700
    })
    page.drawText('Other paragraph.', { font, size: 12, x: 40, y: 650 })
    const data = await pdf.save(),
      original = getDocument({ data: data.slice(), useSystemFonts: true }),
      source = left + right,
      translation = kind === 'unchanged' ? source : '采用卷积特征。',
      retained = ['visible', 'rotated', 'reversed'].includes(kind)
    let target: ReturnType<typeof getDocument> | undefined
    try {
      const result = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'inline-vector-mark',
          data,
          preserveUnsupported: true,
          pages: [{ width: 612, height: 792 }],
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 39 / 612, y: 78 / 792, width: 270 / 612, height: 24 / 792 }
                }
              ]
            },
            {
              source: 'Other paragraph.',
              translation: '其他段落。',
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 39 / 612, y: 128 / 792, width: 270 / 612, height: 24 / 792 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(result!.layoutFailures).toEqual(
        retained
          ? [
              {
                unitIndex: 0,
                code: 'unsupported-layout',
                phase: 'planning',
                pageNumbers: [1],
                fragmentCount: 1
              }
            ]
          : []
      )
      target = getDocument({ data: result!.data, useSystemFonts: true })
      const before = await (await original.promise).getPage(1),
        after = await (await target.promise).getPage(1),
        items = (await after.getTextContent()).items.filter((item) => 'str' in item),
        text = items
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, '')
      expect(text).toContain('其他段落。')
      expect(text.includes('采用卷积特征。')).toBe(!retained && kind !== 'unchanged')
      if (retained || kind === 'unchanged') {
        expect(text).toContain(source.replace(/\s/gu, ''))
        const crop = async (page: PDFPageProxy): Promise<Uint8ClampedArray> => {
          const canvas = createCanvas(1224, 1584),
            context = canvas.getContext('2d')
          await page.render({
            canvas: null,
            canvasContext: context as unknown as CanvasRenderingContext2D,
            viewport: page.getViewport({ scale: 2 })
          }).promise
          return context.getImageData(70, 154, 560, 52).data
        }
        // Retaining the unit must preserve both original glyphs and the path.
        expectSamePixels(await crop(after), await crop(before))
      }
    } finally {
      await target?.destroy()
      await original.destroy()
      caller.release()
    }
  }
)

it.each([
  'visible',
  'reversed',
  'rotated',
  'unchanged',
  'transparent',
  'distant',
  'curve',
  'no-radical',
  'nonadjacent',
  'move',
  'move-increment',
  'missing-increment',
  'changed-increment',
  'duplicate-increment',
  'move-reversed',
  'move-rotated',
  'changed',
  'duplicate',
  'extended',
  'combining',
  'linked',
  'source-extended',
  'nested',
  'multi-object-radicand'
] as const)('retains unowned radical overbars without blocking other text (%s)', async (kind) => {
  const increment = kind.endsWith('-increment'),
    multiple = kind === 'multi-object-radicand',
    operand = multiple ? 'x' : increment ? '∆' : 'dT',
    operandRight = multiple ? 148 : increment ? 115.4 : 120.7
  const pathKind =
    kind === 'move-reversed' ? 'reversed' : kind === 'move-rotated' ? 'rotated' : kind
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    symbol = await pdf.embedFont(StandardFonts.Symbol),
    page = pdf.addPage([612, 792]),
    caller = lease()
  if (multiple)
    page.drawText('The measured process admits this complete bounded expression.', {
      font,
      size: 12,
      x: 40,
      y: 724
    })
  page.drawText('Scale ', { font, size: 12, x: 40, y: 700 })
  if (kind === 'nested') page.drawText('√', { font: symbol, size: 12, x: 93, y: 700 })
  page.drawText(kind === 'no-radical' ? 'R' : '√', {
    font: kind === 'no-radical' ? font : symbol,
    size: 12,
    x: 100,
    y: 700
  })
  if (kind === 'nonadjacent') page.drawText('Unrelated', { font, size: 12, x: 400, y: 740 })
  const y = kind === 'distant' ? 720 : 710.7
  if (kind === 'curve')
    page.drawSvgPath('M 106.6 0 C 110 1 115 1 120.7 0', {
      x: 0,
      y,
      borderWidth: 0.5,
      borderColor: rgb(0, 0, 0)
    })
  else {
    if (pathKind === 'rotated')
      page.pushOperators(pushGraphicsState(), concatTransformationMatrix(0, 1, -1, 0, 106.6, y))
    page.drawLine({
      start:
        pathKind === 'rotated'
          ? { x: 0, y: 0 }
          : { x: pathKind === 'reversed' ? operandRight : 106.6, y },
      end:
        pathKind === 'rotated'
          ? { x: 0, y: -14.1 }
          : { x: pathKind === 'reversed' ? 106.6 : operandRight, y },
      thickness: 0.5,
      opacity: kind === 'transparent' ? 0 : 1
    })
    if (pathKind === 'rotated') page.pushOperators(popGraphicsState())
  }
  page.drawText(operand, { font: increment ? symbol : font, size: 12, x: 107, y: 700 })
  if (multiple) {
    page.drawText('2', { font, size: 8, x: 113, y: 704 })
    page.drawText(' + 2y', { font, size: 12, x: 118, y: 700 })
  }
  page.drawText(kind === 'source-extended' ? '2 is bounded.' : ' is bounded.', {
    font,
    size: 12,
    x: multiple ? 149 : increment ? 116 : 121,
    y: 700
  })
  page.drawText('Other paragraph.', { font, size: 12, x: 40, y: 650 })
  if (kind === 'linked')
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [106, 699, 121, 710],
            Border: [0, 0, 0],
            A: { S: 'URI', URI: PDFString.of('https://example.org/dT') }
          })
        )
      ])
    )
  const moving = ['move', 'move-increment', 'move-reversed', 'move-rotated'].includes(kind),
    translated = multiple
      ? '测量过程的完整尺度√x2 + 2y有界。'
      : moving || kind === 'linked'
        ? `这个模型给出的总体尺度√${operand}有界。`
        : kind === 'changed-increment'
          ? '该尺度√Γ有界。'
          : kind === 'duplicate-increment'
            ? '该尺度√∆与√∆有界。'
            : kind === 'changed'
              ? '该尺度√dX有界。'
              : kind === 'duplicate'
                ? '该尺度√dT与√dT有界。'
                : kind === 'extended'
                  ? '该尺度√dTotal有界。'
                  : kind === 'combining'
                    ? '该尺度√dT\u0302有界。'
                    : '该尺度有界。'
  const data = await pdf.save(),
    nativeSourceBytes = data.slice(),
    source = `${multiple ? 'The measured process admits this complete bounded expression. ' : ''}Scale ${kind === 'nested' ? '√' : ''}${kind === 'no-radical' ? 'R' : '√'}${operand}${multiple ? '2 + 2y' : ''}${kind === 'source-extended' ? '2' : ''} is bounded.`,
    retained = [
      'visible',
      'reversed',
      'rotated',
      'changed',
      'missing-increment',
      'changed-increment',
      'duplicate-increment',
      'duplicate',
      'extended',
      'combining',
      'linked',
      'source-extended',
      'nested',
      'multi-object-radicand'
    ].includes(kind),
    original = getDocument({ data: data.slice(), useSystemFonts: true })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'radical-overbar',
        data,
        preserveUnsupported: true,
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source,
            translation:
              kind === 'unchanged'
                ? source
                : kind === 'source-extended'
                  ? '该尺度√dT2有界。'
                  : kind === 'nested'
                    ? '该尺度√√dT有界。'
                    : translated,
            fragments: [
              {
                pageNumber: 1,
                rect: {
                  x: 39 / 612,
                  y: (multiple ? 54 : 68) / 792,
                  width: (multiple ? 340 : 270) / 612,
                  height: (multiple ? 48 : 34) / 792
                }
              }
            ]
          },
          {
            source: 'Other paragraph.',
            translation: '其他段落。',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 39 / 612, y: 128 / 792, width: 270 / 612, height: 24 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    expect(output!.layoutFailures).toEqual(
      retained
        ? [
            {
              unitIndex: 0,
              code: 'unsupported-layout',
              phase: 'planning',
              pageNumbers: [1],
              fragmentCount: 1
            }
          ]
        : []
    )
    const nativeTargetBytes = increment && moving ? output!.data.slice() : undefined
    target = getDocument({ data: output!.data, useSystemFonts: true })
    const before = await (await original.promise).getPage(1),
      after = await (await target.promise).getPage(1),
      text = (await after.getTextContent()).items
        .flatMap((item) => ('str' in item ? [item.str] : []))
        .join('')
        .replace(/\s/gu, '')
    expect(text).toContain('其他段落。')
    expect(text.includes(translated)).toBe(!retained && kind !== 'unchanged')
    if (moving) {
      const beforeItems = (await before.getTextContent()).items.filter((item) => 'str' in item),
        afterItems = (await after.getTextContent()).items.filter((item) => 'str' in item),
        a = beforeItems.filter((item) => item.str === '√' || item.str === operand),
        b = afterItems.filter((item) => item.str === '√' || item.str === operand)
      expect(a).toHaveLength(2)
      expect(b).toHaveLength(2)
      expect(b.map((item) => item.str)).toEqual(a.map((item) => item.str))
      for (let i = 0; i < 2; i++) {
        expect(b[i].transform.slice(0, 4)).toEqual(a[i].transform.slice(0, 4))
        expect(b[i].transform[4] - b[0].transform[4]).toBeCloseTo(
          a[i].transform[4] - a[0].transform[4],
          3
        )
        expect(b[i].transform[5] - b[0].transform[5]).toBeCloseTo(
          a[i].transform[5] - a[0].transform[5],
          3
        )
      }
      expect(b[0].transform[4]).not.toBe(a[0].transform[4])
      if (increment) {
        const { engine } = await import(pathToFileURL(resolve('resources/pdfium.mjs')).href),
          native = await engine(),
          marks: number[][] = [],
          fonts: string[][] = []
        for (const bytes of [nativeSourceBytes, nativeTargetBytes!]) {
          const document = native.open(bytes),
            page = native.p.FPDF_LoadPage(document.doc, 0)
          try {
            const objects: Array<{ obj: number; type: number; bounds: number[]; text?: string }> =
                native.objects(page),
              roots = objects.filter((object) => object.text?.trim() === '√'),
              bars = objects.filter((object) => object.type === 2)
            expect(roots).toHaveLength(1)
            expect(bars).toHaveLength(1)
            marks.push(bars[0].bounds.map((value, axis) => value - roots[0].bounds[axis % 2]))
            fonts.push(
              objects
                .filter((object) => ['√', operand].includes(object.text?.trim() ?? ''))
                .map((object) => {
                  const font = native.p.FPDFTextObj_GetFont(object.obj),
                    length = native.p.FPDFFont_GetBaseFontName(font, 0, 0),
                    at = native.alloc(length)
                  try {
                    expect(native.p.FPDFFont_GetBaseFontName(font, at, length)).toBe(length)
                    return Buffer.from(native.m.HEAPU8.slice(at, at + length - 1)).toString('utf8')
                  } finally {
                    native.free(at)
                  }
                })
            )
          } finally {
            native.p.FPDF_ClosePage(page)
            document.close()
          }
        }
        for (let axis = 0; axis < 4; axis++) expect(marks[1][axis]).toBeCloseTo(marks[0][axis], 3)
        expect(fonts[0]).toHaveLength(2)
        expect(fonts[1]).toEqual(fonts[0])
      }
    }
    if (retained || kind === 'unchanged') {
      expect(text).toContain(source.replace(/\s/gu, ''))
      const crop = async (page: PDFPageProxy): Promise<Uint8ClampedArray> => {
        const canvas = createCanvas(1224, 1584),
          context = canvas.getContext('2d')
        await page.render({
          canvas: null,
          canvasContext: context as unknown as CanvasRenderingContext2D,
          viewport: page.getViewport({ scale: 2 })
        }).promise
        return context.getImageData(70, 132, 560, 76).data
      }
      expectSamePixels(await crop(after), await crop(before))
    }
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it.each(['wildcard', 'identifier', 'unchanged', 'distant'])(
  'retains a closed wildcard underscore without moving its path (%s)',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([612, 792]),
      caller = lease(),
      start = 100 + font.widthOfTextAtSize('AX', 12) - 0.3,
      suffix = kind === 'identifier' ? 'YZ are shown.' : '* are shown.',
      source = `Band AX ${suffix}`,
      translation = '频带AX如图。',
      retained = kind === 'wildcard' || kind === 'identifier'
    page.drawText('Band ', { font, size: 12, x: 40, y: 700 })
    page.drawText('AX', { font, size: 12, x: 100, y: 700 })
    page.drawLine({
      start: { x: start, y: kind === 'distant' ? 680 : 698.7 },
      end: { x: start + 6, y: kind === 'distant' ? 680 : 698.7 },
      thickness: 0.4
    })
    page.drawText(suffix, { font, size: 12, x: start + 6.3, y: 700 })
    page.drawText('Neighbor.', { font, size: 12, x: 40, y: 650 })
    const data = await pdf.save(),
      before = data.slice()
    try {
      const output = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'native-wildcard-mark',
          data,
          preserveUnsupported: true,
          pages: [{ width: 612, height: 792 }],
          units: [
            {
              source,
              translation: kind === 'unchanged' ? source : translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 39 / 612, y: 68 / 792, width: 300 / 612, height: 34 / 792 }
                }
              ]
            },
            {
              source: 'Neighbor.',
              translation: '邻段。',
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 39 / 612, y: 128 / 792, width: 270 / 612, height: 24 / 792 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(output!.layoutFailures).toHaveLength(retained ? 1 : 0)
      const task = getDocument({ data: output!.data.slice(), useSystemFonts: true })
      try {
        const text = (await (await (await task.promise).getPage(1)).getTextContent()).items
          .flatMap((i) => ('str' in i ? [i.str] : []))
          .join('')
          .replace(/\s/gu, '')
        expect(text).toContain('邻段。')
        expect(text).toContain(
          (retained || kind === 'unchanged' ? source : translation).replace(/\s/gu, '')
        )
      } finally {
        await task.destroy()
      }
      const { engine } = await import(pathToFileURL(resolve('resources/pdfium.mjs')).href),
        native = await engine(),
        bars = []
      for (const bytes of [before, output!.data]) {
        const document = native.open(bytes),
          p = native.p.FPDF_LoadPage(document.doc, 0)
        try {
          bars.push(
            native
              .objects(p)
              .filter((o) => o.type === 2)
              .map((o) => o.bounds)
          )
        } finally {
          native.p.FPDF_ClosePage(p)
          document.close()
        }
      }
      expect(bars[1]).toEqual(bars[0])
    } finally {
      caller.release()
    }
  }
)

it.each([
  'move',
  'move-translated-path',
  'changed',
  'duplicate',
  'overshoot',
  'triple',
  'split',
  'superscript',
  'literal-space',
  'foreign'
])('keeps a whole native root-product object and its prefix bar (%s)', async (kind) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    symbol = await pdf.embedFont(StandardFonts.Symbol),
    page = pdf.addPage([612, 792]),
    caller = lease(),
    secondOrigin = 106.6 + font.widthOfTextAtSize('P', 12) + 2.4
  if (kind === 'foreign')
    page.drawLine({ start: { x: 112, y: 703 }, end: { x: 112, y: 709 }, thickness: 0.2 })
  page.drawText('Scale ', { font, size: 12, x: 40, y: 700 })
  page.drawText('√', { font: symbol, size: 12, x: 100, y: 700 })
  if (kind === 'move-translated-path')
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(1, 0, 0, 1, 106.6, 710.7))
  page.drawLine({
    start: {
      x: kind === 'move-translated-path' ? 0 : 106.6,
      y: kind === 'move-translated-path' ? 0 : 710.7
    },
    end: {
      x:
        kind === 'move-translated-path'
          ? secondOrigin - 0.05 - 106.6
          : kind === 'overshoot'
            ? secondOrigin + 9
            : secondOrigin - 0.05,
      y: kind === 'move-translated-path' ? 0 : 710.7
    },
    thickness: 0.1
  })
  if (kind === 'move-translated-path') page.pushOperators(popGraphicsState())
  page.drawText(
    kind === 'split' ? 'P' : kind === 'triple' ? 'PQR' : kind === 'literal-space' ? 'P Q' : 'PQ',
    {
      font,
      size: 12,
      x: 106.6,
      y: 700
    }
  )
  if (kind === 'split') page.drawText('Q', { font, size: 12, x: secondOrigin, y: 700 })
  if (kind === 'superscript') page.drawText('2', { font, size: 8, x: secondOrigin + 8, y: 704 })
  page.drawText(' is bounded.', { font, size: 12, x: secondOrigin + 17, y: 700 })
  page.drawText('Neighbor.', { font, size: 12, x: 40, y: 650 })
  // One native object, two glyphs with an actual advance gap; no literal space glyph.
  const prepared = await PDFDocument.load(await pdf.save()),
    contents = prepared.getPage(0).node.Contents()!,
    streams = contents instanceof PDFArray ? contents.asArray() : [contents]
  for (const ref of streams) {
    const stream = prepared.context.lookup(ref)
    if (!(stream instanceof PDFRawStream)) throw Error('Expected native content stream')
    const text = Buffer.from(decodePDFRawStream(stream).decode())
      .toString('latin1')
      .replace('<5051> Tj', '[<50> -200 <51>] TJ')
      .replace('<505152> Tj', '[<50> -200 <51> -200 <52>] TJ')
    prepared.context.assign(ref as never, prepared.context.flateStream(text))
  }
  const data = await prepared.save(),
    original = data.slice(),
    source = `Scale √P Q${kind === 'triple' ? ' R' : kind === 'superscript' ? '2' : ''} is bounded.`,
    translation = `原生尺度√P ${kind === 'changed' ? 'R' : 'Q'}${kind === 'duplicate' ? '与√P Q' : kind === 'triple' ? ' R' : kind === 'superscript' ? '²' : ''}有界。`,
    retained = !kind.startsWith('move')
  try {
    const output = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'native-root-product',
        data,
        preserveUnsupported: true,
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 39 / 612, y: 68 / 792, width: 300 / 612, height: 34 / 792 }
              }
            ]
          },
          {
            source: 'Neighbor.',
            translation: '邻段。',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 39 / 612, y: 128 / 792, width: 270 / 612, height: 24 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    expect(output!.layoutFailures).toHaveLength(retained ? 1 : 0)
    const task = getDocument({ data: output!.data.slice(), useSystemFonts: true })
    try {
      const text = (await (await (await task.promise).getPage(1)).getTextContent()).items
        .flatMap((i) => ('str' in i ? [i.str] : []))
        .join('')
        .replace(/\s/gu, '')
      expect(text).toContain('邻段。')
      expect(text).toContain((retained ? source : translation).replace(/\s/gu, ''))
    } finally {
      await task.destroy()
    }
    if (!retained) {
      const { engine } = await import(pathToFileURL(resolve('resources/pdfium.mjs')).href),
        native = await engine(),
        snapshots: number[][][] = []
      for (const bytes of [original, output!.data]) {
        const document = native.open(bytes),
          p = native.p.FPDF_LoadPage(document.doc, 0)
        try {
          const objects = native.objects(p),
            root = objects.find((o) => o.text?.trim() === '√')!,
            variable = objects.find((o) => o.text?.trim() === 'P Q')!,
            bar = objects.filter((o) => o.type === 2)
          expect(root).toBeDefined()
          expect(variable).toBeDefined()
          expect(bar).toHaveLength(1)
          snapshots.push(
            [root, bar[0], variable].map((o) =>
              o.bounds.map((x, axis) => x - root.bounds[axis % 2])
            )
          )
        } finally {
          native.p.FPDF_ClosePage(p)
          document.close()
        }
      }
      for (let i = 0; i < 3; i++)
        for (let axis = 0; axis < 4; axis++)
          expect(snapshots[1][i][axis]).toBeCloseTo(snapshots[0][i][axis], 3)
    }
  } finally {
    caller.release()
  }
})

it.each([false, true])(
  'keeps native overprinted variables without blocking a neighboring translation (changed target: %s)',
  async (changedTarget) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      variable = await pdf.embedFont(StandardFonts.TimesRomanItalic),
      page = pdf.addPage([600, 800]),
      caller = lease()
    page.drawText('Scale ratio (', { font, size: 9, x: 40, y: 700 })
    for (const [letter, x, value] of [
      ['q', 88, '=1.4,'],
      ['v', 118, '=1.2,'],
      ['s', 148, '=1.3)']
    ] as const) {
      for (const [dx, dy] of [
        [0, 0],
        [0.17, 0.21],
        [0.34, 0]
      ])
        page.drawText(letter, { font: variable, size: 9, x: x + dx, y: 700 + dy })
      page.drawText(value, { font, size: 9, x: x + 5, y: 700 })
    }
    page.drawText('The other paragraph remains available.', { font, size: 9, x: 40, y: 650 })
    const data = await pdf.save(),
      original = getDocument({ data: data.slice(), useSystemFonts: true })
    let target: ReturnType<typeof getDocument> | undefined
    try {
      const { source } = await extractPdfTranslationSource({
        document: await original.promise,
        resourceRequestKey: 'overprinted-variables',
        signal: caller.lease.signal
      })
      const ratio = source.units.find((unit) => unit.source.startsWith('Scale ratio'))!,
        other = source.units.find((unit) => unit.source.startsWith('The other paragraph'))!
      expect(ratio.source).toContain('qqq=1.4')
      const output = await new PdfTranslationWriter(entry).generate(
        {
          id: 'overprinted-variables',
          data,
          pages: source.pages,
          preserveUnsupported: true,
          units: [
            {
              ...ratio,
              translation: ratio.source
                .replace('Scale ratio', '缩放比例')
                .replace('qqq', changedTarget ? 'ppp' : 'qqq')
            },
            { ...other, translation: '另一段文字仍然可用。' }
          ]
        },
        caller.lease
      )
      target = getDocument({ data: output!, useSystemFonts: true })
      const originalItems = (await (await (await original.promise).getPage(1)).getTextContent())
          .items,
        targetItems = (await (await (await target.promise).getPage(1)).getTextContent()).items,
        variables = (items: typeof originalItems): Array<{ text: string; transform: number[] }> =>
          items.flatMap((item) =>
            'str' in item && /^[qvs]$/u.test(item.str)
              ? [{ text: item.str, transform: item.transform }]
              : []
          )
      const nativeVariables = variables(originalItems),
        writtenVariables = variables(targetItems)
      expect(nativeVariables).toHaveLength(9)
      expect(writtenVariables.map((item) => item.text)).toEqual(
        nativeVariables.map((item) => item.text)
      )
      // PDFium serializes native matrices from float32 values.
      nativeVariables.forEach((item, index) =>
        item.transform.forEach((value, component) =>
          expect(writtenVariables[index].transform[component]).toBeCloseTo(value, 4)
        )
      )
      const written = targetItems.map((item) => ('str' in item ? item.str : '')).join('')
      expect(written.replace(/\s/gu, '')).toContain(
        changedTarget ? 'Scaleratio(qqq=1.4,vvv=1.2,sss=1.3)' : '缩放比例(qqq=1.4,vvv=1.2,sss=1.3)'
      )
      expect(written).toContain('另一段文字仍然可用。')
    } finally {
      await original.destroy()
      await target?.destroy()
      caller.release()
    }
  }
)

it.each([
  'word',
  'narrow-tail',
  'cross-page',
  'same-column',
  'plain-number',
  'head-anchor',
  'mixed-word'
] as const)(
  'keeps a complete Han word before its owned cross-column citation when safe (%s)',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      first = pdf.addPage([612, 792]),
      second = kind === 'cross-page' ? pdf.addPage([612, 792]) : first,
      caller = lease(),
      tailX = kind === 'same-column' ? 40 : 320,
      tailWidth = kind === 'narrow-tail' ? 40 : 160,
      plain = kind === 'plain-number',
      headLink = kind === 'head-anchor',
      before = plain ? 'See ' : 'See [',
      after = plain ? '.' : '].',
      tailSource = before + '15' + after,
      headSource = headLink ? 'First [3].' : 'First.',
      translation =
        (headLink ? '我们[3]进行反向传' : '我们进行反向传') +
        (kind === 'mixed-word' ? 'A' : '播') +
        (plain ? '15。' : '[15]。')
    const link = (page: typeof first, number: string, x: number, y: number): void => {
      const width = font.widthOfTextAtSize(number, 10)
      page.drawText(number, { font, size: 10, x, y })
      page.node.set(
        PDFName.of('Annots'),
        pdf.context.obj([
          ...(page.node.Annots()?.asArray() ?? []),
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: [x, y - 2, x + width, y + 8],
              Border: [0, 0, 0],
              A: { S: 'URI', URI: PDFString.of('https://example.org/cite' + number) }
            })
          )
        ])
      )
    }
    if (headLink) {
      first.drawText('First [', { font, size: 10, x: 40, y: 100 })
      const x = 40 + font.widthOfTextAtSize('First [', 10)
      link(first, '3', x, 100)
      first.drawText('].', { font, size: 10, x: x + font.widthOfTextAtSize('3', 10), y: 100 })
    } else first.drawText(headSource, { font, size: 10, x: 40, y: 100 })
    second.drawText(before, { font, size: 10, x: tailX, y: 650 })
    const x = tailX + font.widthOfTextAtSize(before, 10)
    link(second, '15', x, 650)
    second.drawText(after, { font, size: 10, x: x + font.widthOfTextAtSize('15', 10), y: 650 })
    first.drawText('Untouched neighbor', { font, size: 10, x: 40, y: 400 })
    const input: PdfTranslationPdfRequest = {
      id: 'owned-citation-word',
      data: await pdf.save(),
      pages: Array.from({ length: pdf.getPageCount() }, () => ({ width: 612, height: 792 })),
      units: [
        {
          source: headSource + ' ' + tailSource,
          translation,
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 40 / 612, y: 682 / 792, width: 180 / 612, height: 14 / 792 }
            },
            {
              pageNumber: kind === 'cross-page' ? 2 : 1,
              rect: { x: tailX / 612, y: 132 / 792, width: tailWidth / 612, height: 14 / 792 }
            }
          ]
        }
      ]
    }
    const snapshots: string[][] = []
    try {
      for (let attempt = 0; attempt < (kind === 'word' ? 2 : 1); attempt++) {
        const output = await new PdfTranslationWriter(entry).generate(input, caller.lease),
          task = getDocument({ data: output!, useSystemFonts: true })
        try {
          const document = await task.promise,
            head = await document.getPage(1),
            tail = await document.getPage(kind === 'cross-page' ? 2 : 1),
            headItems = (await head.getTextContent()).items.filter((item) => 'str' in item),
            tailItems = (await tail.getTextContent()).items.filter((item) => 'str' in item),
            left = headItems.filter(
              (item) => item.str && item.transform[5] > 90 && item.transform[5] < 110
            ),
            right = tailItems.filter(
              (item) => item.str && item.transform[5] > 640 && item.transform[5] < 660
            ),
            texts = [left, right].map((items) =>
              items
                .map((item) => item.str)
                .join('')
                .replace(/\s/gu, '')
            )
          expect(texts.join('')).toBe(translation)
          expect(texts[0].endsWith(kind === 'word' ? '反向' : '反向传')).toBe(true)
          expect(
            texts[1].startsWith(kind === 'word' ? '传播[' : kind === 'mixed-word' ? 'A[' : '播')
          ).toBe(true)
          expect(headItems.some((item) => item.str === 'Untouched neighbor')).toBe(true)
          for (const [index, items] of [left, right].entries())
            for (const item of items) {
              expect(item.transform[0]).toBe(10)
              expect(item.transform[3]).toBe(10)
              expect(item.transform[5]).toBe(index ? 650 : 100)
              expect(item.transform[4]).toBeGreaterThanOrEqual(index ? tailX : 40)
              expect(item.transform[4] + item.width).toBeLessThanOrEqual(
                index ? tailX + tailWidth + 0.001 : 220.001
              )
            }
          const annotation = (await tail.getAnnotations()).find(
            (a) => 'url' in a && a.url === 'https://example.org/cite15'
          )!
          expect(annotation.rect[2] - annotation.rect[0]).toBeCloseTo(
            font.widthOfTextAtSize('15', 10),
            3
          )
          expect(annotation.rect[3] - annotation.rect[1]).toBeCloseTo(10, 3)
          const label = right.find((item) => item.str === '15')!
          expect(label.transform[4]).toBeGreaterThanOrEqual(annotation.rect[0] - 0.001)
          expect(label.transform[4] + label.width).toBeLessThanOrEqual(annotation.rect[2] + 0.001)
          snapshots.push(texts)
        } finally {
          await task.destroy()
        }
      }
      if (snapshots.length === 2) expect(snapshots[1]).toEqual(snapshots[0])
    } finally {
      caller.release()
    }
  }
)

it.each(['word', 'narrow-tail', 'separate-columns', 'distant-rows', 'mixed-token'] as const)(
  'keeps a Han word together across adjacent plain regions when safe (%s)',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([300, 300]),
      caller = lease(),
      tailX = kind === 'separate-columns' ? 150 : 40,
      tailY = kind === 'distant-rows' ? 200 : 235,
      translation = kind === 'mixed-token' ? '我们监测温A变化。' : '我们监测温度变化。'
    page.drawText('First', { font, size: 10, x: 40, y: 250 })
    page.drawText('Second', { font, size: 10, x: tailX, y: tailY })
    page.drawText('Untouched neighbor', { font, size: 10, x: 40, y: 150 })
    const input: PdfTranslationPdfRequest = {
      id: 'adjacent-plain-word',
      data: await pdf.save(),
      pages: [{ width: 300, height: 300 }],
      units: [
        {
          source: 'First Second',
          translation,
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 40 / 300, y: 40 / 300, width: 53 / 300, height: 12 / 300 }
            },
            {
              pageNumber: 1,
              rect: {
                x: tailX / 300,
                y: (290 - tailY) / 300,
                width: (kind === 'narrow-tail' ? 44 : 90) / 300,
                height: 12 / 300
              }
            }
          ]
        }
      ]
    }
    const snapshots: string[][] = []
    try {
      for (let attempt = 0; attempt < (kind === 'word' ? 2 : 1); attempt++) {
        const result = await new PdfTranslationWriter(entry).generate(input, caller.lease),
          task = getDocument({ data: result!, useSystemFonts: true })
        try {
          const items = (
              await (await (await task.promise).getPage(1)).getTextContent()
            ).items.filter((item) => 'str' in item),
            translated = items.filter((item) => item.str && item.transform[5] > 190),
            texts = translated.map((item) => item.str)
          expect(texts.join('')).toBe(translation)
          expect(texts).toHaveLength(2)
          expect(texts[0]).toBe(kind === 'word' ? '我们监测' : '我们监测温')
          expect(items.some((item) => item.str === 'Untouched neighbor')).toBe(true)
          translated.forEach((item, index) => {
            expect(item.transform).toEqual([10, 0, 0, 10, index ? tailX : 40, index ? tailY : 250])
            expect(item.width).toBeLessThanOrEqual(
              index && kind === 'narrow-tail' ? 44.001 : index ? 90.001 : 53.001
            )
          })
          snapshots.push(texts)
        } finally {
          await task.destroy()
        }
      }
      if (snapshots.length === 2) expect(snapshots[1]).toEqual(snapshots[0])
    } finally {
      caller.release()
    }
  }
)

it.each([
  'clause',
  'whitespace',
  'no-boundary',
  'decimal',
  'narrow-tail',
  'native-anchor'
] as const)('keeps a short cross-page tail with its prose clause when safe (%s)', async (kind) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    first = pdf.addPage([612, 792]),
    second = pdf.addPage([612, 792]),
    caller = lease(),
    linked = kind === 'native-anchor',
    firstText = 'The measured values follow this rule.',
    secondText = 'This clause describes the result,',
    finalText = 'continued.',
    translation = linked
      ? '甲'.repeat(20) + '[1]' + '甲'.repeat(4) + '，' + '乙'.repeat(10) + '丙。'
      : '甲'.repeat(kind === 'narrow-tail' ? 23 : 24) +
        (kind === 'decimal'
          ? '0.4'
          : kind === 'no-boundary'
            ? '甲'
            : kind === 'whitespace'
              ? '， '
              : '，') +
        '乙'.repeat(10) +
        '丙。',
    linkWidth = font.widthOfTextAtSize('[1]', 12)
  first.drawText(firstText, { font, size: 12, x: 40, y: 700 })
  if (linked) {
    first.drawText('[1]', { font, size: 12, x: 40, y: 686 })
    first.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [40, 684, 40 + linkWidth, 696],
            Border: [0, 0, 0],
            A: { S: 'URI', URI: PDFString.of('https://example.org/result') }
          })
        )
      ])
    )
  }
  first.drawText(secondText, { font, size: 12, x: 40 + (linked ? linkWidth : 0), y: 686 })
  second.drawText(finalText, { font, size: 12, x: 40, y: 700 })
  second.drawText('Unrelated paragraph.', { font, size: 12, x: 40, y: 660 })
  const input: PdfTranslationPdfRequest = {
    id: 'cross-page-prose-clause',
    data: await pdf.save(),
    pages: [
      { width: 612, height: 792 },
      { width: 612, height: 792 }
    ],
    units: [
      {
        source: `${firstText} ${linked ? '[1]' : ''}${secondText} ${finalText}`,
        translation,
        fragments: [
          { pageNumber: 1, rect: { x: 40 / 612, y: 80 / 792, width: 205 / 612, height: 33 / 792 } },
          {
            pageNumber: 2,
            rect: {
              x: 40 / 612,
              y: 80 / 792,
              width: (kind === 'narrow-tail' ? 100 : 205) / 612,
              height: 20 / 792
            }
          }
        ]
      }
    ]
  }
  const snapshots: string[][] = []
  try {
    for (let attempt = 0; attempt < (kind === 'clause' ? 2 : 1); attempt++) {
      const output = await new PdfTranslationWriter(entry).generate(input, caller.lease),
        task = getDocument({ data: output!, useSystemFonts: true })
      try {
        const document = await task.promise,
          texts: string[] = []
        for (let pageNumber = 1; pageNumber <= 2; pageNumber++) {
          const page = await document.getPage(pageNumber),
            items = (await page.getTextContent()).items.filter((item) => 'str' in item),
            translated = items.filter((item) => item.transform[5] > 680)
          texts.push(translated.map((item) => item.str).join(''))
          for (const item of translated.filter((item) => /[甲乙丙]/u.test(item.str))) {
            expect(Math.hypot(item.transform[2], item.transform[3])).toBeCloseTo(12, 3)
            expect(item.transform[4]).toBeGreaterThanOrEqual(39.99)
            expect(item.transform[4] + item.width).toBeLessThanOrEqual(
              pageNumber === 2 && kind === 'narrow-tail' ? 140.01 : 245.01
            )
          }
          if (pageNumber === 2)
            expect(items.map((item) => item.str).join('')).toContain('Unrelated paragraph.')
          if (linked && pageNumber === 1)
            expect(await page.getAnnotations()).toMatchObject([
              { url: 'https://example.org/result' }
            ])
        }
        expect(texts.join('').replace(/\s/gu, '')).toBe(translation.replace(/\s/gu, ''))
        if (kind === 'whitespace') expect(texts[1].trimStart()).toBe('乙'.repeat(10) + '丙。')
        else if (kind === 'clause') expect(texts[1]).toBe('乙'.repeat(10) + '丙。')
        else expect(texts[1].length).toBeLessThan(8)
        snapshots.push(texts)
      } finally {
        await task.destroy()
      }
    }
    if (snapshots.length === 2) expect(snapshots[1]).toEqual(snapshots[0])
  } finally {
    caller.release()
  }
})

it('replaces a broken-word paragraph across a top-of-page floating table', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    first = pdf.addPage([600, 800]),
    second = pdf.addPage([600, 800]),
    caller = lease(),
    prefix = 'The measured response changes with the input scale of each sample and we ap-',
    tail = 'ply the same setting to all measured samples and report the final response separately.',
    translation = '测量响应随着输入尺度变化。我们对所有样本应用相同的设置，并单独报告最终响应。'
  first.drawText(prefix, { font, size: 8, x: 330, y: 100 })
  second.drawText('Table 2. Measured responses', { font, size: 7, x: 40, y: 715 })
  for (let row = 0; row < 3; row++) {
    second.drawText(row ? `Method ${row}` : 'apply', {
      font,
      size: 8,
      x: 40,
      y: 700 - row * 12
    })
    second.drawText(String(462 - row), { font, size: 8, x: 160, y: 700 - row * 12 })
    second.drawText(String(32 - row), { font, size: 8, x: 230, y: 700 - row * 12 })
  }
  second.drawText(tail, { font, size: 8, x: 40, y: 630 })
  const data = await pdf.save(),
    original = getDocument({ data: data.slice(), useSystemFonts: true })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const { source } = await extractPdfTranslationSource({
      document: await original.promise,
      resourceRequestKey: 'floating-table-continuation',
      signal: caller.lease.signal
    })
    const paragraph = source.units.find((unit) => unit.source.startsWith('The measured'))!
    expect(paragraph.source).toContain('apply the same')
    expect(paragraph.fragments.map((fragment) => fragment.pageNumber)).toEqual([1, 2])
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'floating-table-continuation',
        data,
        pages: source.pages,
        units: [{ ...paragraph, translation }]
      },
      caller.lease
    )
    target = getDocument({ data: output!, useSystemFonts: true })
    const document = await target.promise,
      text = [] as string[],
      paragraphText = [] as string[]
    for (let pageNumber = 1; pageNumber <= 2; pageNumber++) {
      const items = (await (await document.getPage(pageNumber)).getTextContent()).items.filter(
        (item) => 'str' in item
      )
      text.push(items.map((item) => item.str).join(''))
      paragraphText.push(
        items
          .filter((item) => pageNumber === 1 || item.transform[5] < 650)
          .map((item) => item.str)
          .join('')
      )
      if (pageNumber === 2) {
        expect(text.at(-1)).toContain('Table 2. Measured responses')
        for (const row of [0, 1, 2]) {
          const number = items.find((item) => item.str === String(462 - row))!
          expect(number.transform[4]).toBeCloseTo(160, 2)
          expect(number.transform[5]).toBeCloseTo(700 - row * 12, 2)
        }
      }
    }
    expect(paragraphText.join('').replace(/\s/gu, '')).toBe(translation)
    expect(text.join('')).not.toContain('ap-')
    expect(text.join('')).not.toContain('ply the same')
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it('translates a wrapped one-word equation lead with its paragraph', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([612, 792]),
    caller = lease(),
    prefix = 'Applying the same bound to all remaining terms, we',
    translation = '将相同的界应用于所有剩余项，可得'
  page.drawText(prefix, { font, x: 40, y: 700, size: 10 })
  page.drawText('get', { font, x: 40, y: 688, size: 10 })
  page.drawText('z = x + y', { font, x: 130, y: 664, size: 10 })
  const data = await pdf.save(),
    original = getDocument({ data: data.slice(), useSystemFonts: true })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const { source } = await extractPdfTranslationSource({
      document: await original.promise,
      resourceRequestKey: 'equation-lead',
      signal: caller.lease.signal
    })
    expect(source.units.filter((unit) => !unit.sourceOnly).map((unit) => unit.source)).toEqual([
      `${prefix} get`
    ])
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'equation-lead',
        data,
        pages: source.pages,
        units: source.units
          .filter((unit) => !unit.sourceOnly)
          .map((unit) => ({ ...unit, translation }))
      },
      caller.lease
    )
    target = getDocument({ data: output!, useSystemFonts: true })
    const items = (await (await (await target.promise).getPage(1)).getTextContent()).items.filter(
        (item) => 'str' in item
      ),
      text = items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, ''),
      equation = items.find((item) => item.str === 'z = x + y')!
    expect(text).toContain(translation)
    expect(text).not.toContain('get')
    expect(equation.transform[4]).toBeCloseTo(130, 2)
    expect(equation.transform[5]).toBeCloseTo(664, 2)
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; sourceGap: number; reflow: boolean }>(
    'shortened-paragraph-anchor-spacing.jsonl'
  )
)('keeps shortened prose continuous around its link: $name', async ({ sourceGap, reflow }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([600, 800]),
    caller = lease(),
    rows = [
      'This paragraph describes the method and its measured results',
      'across several experiments using the same evaluation setup',
      'and compares the measurements with the previous baseline',
      'before citing the detailed report '
    ],
    linkY = 700 - sourceGap * 3,
    linkX = 40 + font.widthOfTextAtSize(rows[3], 10),
    linkWidth = font.widthOfTextAtSize('[1]', 10),
    translation = '研究结果见报告[1]，结论一致。'
  rows.forEach((text, index) =>
    page.drawText(text, { font, size: 10, x: 40, y: 700 - sourceGap * index })
  )
  page.drawText('[1]', { font, size: 10, x: linkX, y: linkY })
  page.drawText(' with consistent conclusions.', { font, size: 10, x: linkX + linkWidth, y: linkY })
  page.node.set(
    PDFName.of('Annots'),
    pdf.context.obj([
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: [linkX, linkY - 2, linkX + linkWidth, linkY + 9],
          Border: [0, 0, 0],
          A: { S: 'URI', URI: PDFString.of('https://example.org/report') }
        })
      )
    ])
  )
  let document: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'shortened-anchor-spacing',
        data: await pdf.save(),
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source: rows.join(' ') + '[1] with consistent conclusions.',
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: {
                  x: 40 / 600,
                  y: 85 / 800,
                  width: 400 / 600,
                  height: (sourceGap * 3 + 20) / 800
                }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    document = getDocument({ data: output!, useSystemFonts: true })
    const resultPage = await (await document.promise).getPage(1),
      items = (await resultPage.getTextContent()).items.filter((item) => 'str' in item),
      link = (await resultPage.getAnnotations())[0],
      baselines = items.filter((item) => item.str.trim()).map((item) => item.transform[5])
    expect(
      items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation)
    expect(link.url).toBe('https://example.org/report')
    expect(link.rect[2] - link.rect[0]).toBeCloseTo(linkWidth, 2)
    if (reflow) {
      expect(Math.max(...baselines) - Math.min(...baselines)).toBeLessThan(15)
      expect(link.rect[1]).toBeGreaterThan(linkY + 10)
    } else {
      expect(link.rect[1]).toBeCloseTo(linkY - 2, 2)
    }
  } finally {
    await document?.destroy()
    caller.release()
  }
})

async function mapUnknownGlyph(pdf: PDFDocument, font: PDFFont): Promise<void> {
  await pdf.flush()
  // A real PDF mapping to U+0002, which PDFium does NOT classify as a hyphen.
  pdf.context
    .lookup(font.ref, PDFDict)
    .set(
      PDFName.of('ToUnicode'),
      pdf.context.register(
        pdf.context.stream(
          [
            '/CIDInit /ProcSet findresource begin',
            '12 dict begin',
            'begincmap',
            '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
            '/CMapName /UnknownMap def',
            '/CMapType 2 def',
            '1 begincodespacerange',
            '<00> <FF>',
            'endcodespacerange',
            '1 beginbfchar',
            '<41> <0002>',
            'endbfchar',
            'endcmap',
            'CMapName currentdict /CMap defineresource pop',
            'end',
            'end'
          ].join('\n')
        )
      )
    )
}

async function fixture(pageCount = 2): Promise<PdfTranslationPdfRequest> {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (let i = 0; i < pageCount; i++) {
    const page = pdf.addPage([612, 792])
    page.drawText('Cell growth is measured.', { font, x: 40, y: 700, size: 12 })
    page.drawText('p = 0.05; n = 128', { font, x: 40, y: 600, size: 10 })
    page.drawRectangle({ x: 40, y: 200, width: 180, height: 180, borderWidth: 1 })
  }
  return {
    id: 'render',
    data: await pdf.save(),
    pages: pdf.getPages().map((page) => page.getSize()),
    units: Array.from({ length: pageCount }, (_, index) => ({
      source: 'Cell growth is measured.',
      translation: '测量细胞生长。',
      fragments: [
        {
          pageNumber: index + 1,
          rect: { x: 40 / 612, y: 70 / 792, width: 220 / 612, height: 35 / 792 }
        }
      ]
    }))
  }
}

it.each([
  'clear',
  'two-inset-lines',
  'different-font',
  'combined-initial',
  'tight-leading',
  'oversized-initial',
  'rotated-initial',
  'unrelated-heading',
  'neighbor-title',
  'clipped-initial'
] as const)(
  'fits a complete linked drop-cap paragraph only with native three-line inset proof (%s)',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      alternate = await pdf.embedFont(StandardFonts.Courier),
      page = pdf.addPage([612, 792]),
      caller = lease(),
      capital = kind === 'combined-initial' ? 'St' : 'S',
      capitalSize = kind === 'oversized-initial' ? 48 : 42,
      insetX = 40 + font.widthOfTextAtSize(capital, capitalSize) + 2,
      prose = [
        kind === 'unrelated-heading'
          ? 'An unrelated paragraph begins on this row.'
          : kind === 'combined-initial'
            ? 'atement describes the first measured response.'
            : 'tatement describes the first measured response.',
        'The following row describes another measured response.',
        'The third row remains beside the complete initial.',
        'The next line gives the complete result '
      ],
      translation = '这段陈述描述测量响应并保留完整结果1。'
    if (kind === 'clipped-initial')
      page.pushOperators(pushGraphicsState(), rectangle(38, 678, 12, 35), clip(), endPath())
    page.drawText(capital, {
      font,
      size: capitalSize,
      x: 40,
      y: 680,
      rotate: degrees(kind === 'rotated-initial' ? 1 : 0)
    })
    if (kind === 'clipped-initial') page.pushOperators(popGraphicsState())
    prose.forEach((text, index) =>
      page.drawText(text, {
        font: kind === 'different-font' && index === 1 ? alternate : font,
        size: 9,
        x: index === 3 || (kind === 'two-inset-lines' && index === 2) ? 40 : insetX,
        y: index === 3 ? 672 : 704 - index * (kind === 'tight-leading' ? 5 : 10)
      })
    )
    const linkX = 40 + font.widthOfTextAtSize(prose[3], 9),
      linkWidth = font.widthOfTextAtSize('1', 5.5)
    page.drawText('1', { font, size: 5.5, x: linkX, y: 675 })
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [linkX - 0.1, 674, linkX + linkWidth + 0.1, 680],
            Border: [0, 0, 0],
            A: { S: 'URI', URI: PDFString.of('https://example.org/dropcap-reference') }
          })
        )
      ])
    )
    if (kind === 'neighbor-title') page.drawText('Figure title', { font, size: 18, x: 40, y: 635 })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const source =
          capital + prose.join(' ') + '1' + (kind === 'neighbor-title' ? ' Figure title' : ''),
        output = await new PdfTranslationWriter(entry).generate(
          {
            id: 'native-dropcap',
            preserveUnsupported: true,
            data: await pdf.save(),
            pages: [{ width: 612, height: 792 }],
            units: [
              {
                source,
                translation,
                fragments: [
                  {
                    pageNumber: 1,
                    rect: { x: 38 / 612, y: 75 / 792, width: 330 / 612, height: 95 / 792 }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
      task = getDocument({ data: output!, useSystemFonts: true })
      const page = await (await task.promise).getPage(1),
        items = (await page.getTextContent()).items.filter((item) => 'str' in item),
        written = items
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, ''),
        translated = kind === 'clear'
      expect(written).toBe((translated ? translation : source).replace(/\s/gu, ''))
      expect((await page.getAnnotations()).map((annotation) => annotation.url)).toEqual([
        'https://example.org/dropcap-reference'
      ])
      if (translated) {
        expect(items.filter((item) => /[\p{Script=Han}]/u.test(item.str)).length).toBeGreaterThan(0)
        expect(items.find((item) => item.str === '1')?.transform[3]).toBe(5.5)
      }
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each([
  'clear',
  'wrong-items',
  'partial-foreign-object',
  'foreign-paint',
  'other-unit-overlap',
  'different-return-font',
  'tight-leading',
  'formula-prefix',
  'unowned-return',
  'rotated-initial',
  'clipped-initial'
] as const)(
  'requires complete next-fragment native ownership for a two-line numeric initial (%s)',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      alternate = await pdf.embedFont(StandardFonts.Courier),
      page = pdf.addPage([612, 792]),
      caller = lease(),
      inset = 40 + font.widthOfTextAtSize('3', 28.8) + 2,
      rows = [
        kind === 'formula-prefix'
          ? 'D + x = 0 describes the first measured response.'
          : 'D human pose estimation describes the measured response.',
        'A second row remains beside the complete initial.',
        'The returned row uses 2D-to-3D lifting.',
        'The linked result is '
      ],
      source = '3' + rows.join(' ') + '[1]',
      translation = '3D人体姿态估计使用2D-to-3D提升，并保留关联结果[1]。'
    if (kind === 'clipped-initial')
      page.pushOperators(pushGraphicsState(), rectangle(38, 678, 8, 30), clip(), endPath())
    page.drawText('3', {
      font,
      size: 28.8,
      x: 40,
      y: 682,
      rotate: degrees(kind === 'rotated-initial' ? 1 : 0)
    })
    if (kind === 'clipped-initial') page.pushOperators(popGraphicsState())
    rows.forEach((text, index) =>
      page.drawText(text, {
        font: kind === 'different-return-font' && index === 2 ? alternate : font,
        size: 10,
        x: index < 2 ? inset : 40,
        y: index === 1 && kind === 'tight-leading' ? 692 : 696 - index * 12
      })
    )
    const linkX = 40 + font.widthOfTextAtSize(rows[3], 10),
      linkWidth = font.widthOfTextAtSize('[1]', 10)
    page.drawText('[1]', { font, size: 10, x: linkX, y: 660 })
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [linkX, 658, linkX + linkWidth, 668],
            Border: [0, 0, 0],
            A: { S: 'URI', URI: PDFString.of('https://example.org/reference') }
          })
        )
      ])
    )
    if (kind === 'partial-foreign-object')
      page.drawText('Foreign', { font, size: 10, x: 395, y: 660 })
    if (kind === 'foreign-paint')
      page.drawRectangle({ x: 380, y: 674, width: 8, height: 2, color: rgb(0, 0, 0) })
    const bytes = await pdf.save(),
      original = getDocument({ data: bytes.slice(), useSystemFonts: true })
    let output: ReturnType<typeof getDocument> | undefined
    try {
      const items = (await (await (await original.promise).getPage(1)).getTextContent()).items,
        owned = items.flatMap((item, index) =>
          'str' in item &&
          [rows[1], rows[2], rows[3], '[1]'].map((text) => text.trim()).includes(item.str.trim())
            ? [{ index, text: item.str }]
            : []
        )
      const initialItems = items.flatMap((item, index) =>
        'str' in item && ['3', rows[0]].includes(item.str) ? [{ index, text: item.str }] : []
      )
      expect(initialItems.length).toBe(2)
      expect(owned.length).toBe(4)
      if (kind === 'wrong-items') owned[0] = { ...owned[0], text: 'Unrelated source' }
      const data = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'numeric-initial',
          data: bytes,
          preserveUnsupported: true,
          preserveUnmatched: true,
          pages: [{ width: 612, height: 792 }],
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 38 / 612, y: 86 / 792, width: 360 / 612, height: 28 / 792 },
                  items: initialItems
                },
                ...(kind === 'unowned-return'
                  ? []
                  : [
                      {
                        pageNumber: 1,
                        rect: { x: 38 / 612, y: 97 / 792, width: 360 / 612, height: 42 / 792 },
                        items: owned
                      }
                    ])
              ]
            },
            ...(kind === 'other-unit-overlap'
              ? [
                  {
                    source: rows[2],
                    translation: rows[2],
                    fragments: [
                      {
                        pageNumber: 1,
                        rect: { x: 38 / 612, y: 111 / 792, width: 360 / 612, height: 14 / 792 }
                      }
                    ]
                  }
                ]
              : [])
          ]
        },
        caller.lease
      )
      output = getDocument({ data: data!.data, useSystemFonts: true })
      const writtenPage = await (await output.promise).getPage(1),
        written = (await writtenPage.getTextContent()).items
          .flatMap((item) => ('str' in item ? [item.str] : []))
          .join('')
          .replace(/\s/gu, '')
      expect(data!.layoutFailures.length).toBe(kind === 'clear' ? 0 : 1)
      expect(written).toBe(
        (kind === 'clear'
          ? translation
          : source + (kind === 'partial-foreign-object' ? 'Foreign' : '')
        ).replace(/\s/gu, '')
      )
      expect((await writtenPage.getAnnotations()).map((annotation) => annotation.url)).toEqual([
        'https://example.org/reference'
      ])
    } finally {
      await output?.destroy()
      await original.destroy()
      caller.release()
    }
  }
)

it.each([
  'clear',
  'numeric-neighbor',
  'cell-rule',
  'thick-cell-rule',
  'transparent-cell-rule',
  'thick-plot-stroke'
] as const)(
  'uses shared short-line capacity without moving neighbors or crossing a %s boundary',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([612, 792]),
      caller = lease(),
      label = 'Result',
      // The native font margin now permits two readable lines. Use enough
      // text to require a third line in the narrow cells, which must still fail.
      translation = '主要试验的最终疗效结果',
      width = font.widthOfTextAtSize(label, 12),
      neighborX = 40 + width + (kind === 'numeric-neighbor' ? 5 : 40)
    page.drawText(label, { font, size: 12, x: 40, y: 700 })
    page.drawText('17.0', { font, size: 12, x: neighborX, y: 700 })
    if (kind.endsWith('cell-rule') || kind === 'thick-plot-stroke')
      page.drawLine({
        start: { x: 40 + (kind === 'thick-plot-stroke' ? width / 2 : width + 8), y: 696 },
        end: { x: 40 + (kind === 'thick-plot-stroke' ? width / 2 : width + 8), y: 714 },
        thickness: kind === 'thick-cell-rule' || kind === 'thick-plot-stroke' ? 1 : 0.5,
        opacity: kind === 'transparent-cell-rule' ? 0 : 1
      })
    const source = createPdfTranslationSource({
      resourceRequestKey: 'short-line-boundary',
      fingerprint: 'short-line-boundary',
      pages: [{ width: 612, height: 792 }],
      units: [
        {
          id: 'label',
          source: label,
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 40 / 612, y: 78 / 792, width: width / 612, height: 18 / 792 },
              items: [{ index: 0, text: label }]
            }
          ]
        },
        {
          id: 'numeric',
          source: '17.0',
          sourceOnly: true,
          fragments: [
            {
              pageNumber: 1,
              rect: { x: neighborX / 612, y: 78 / 792, width: 26 / 612, height: 18 / 792 },
              items: [{ index: 1, text: '17.0' }]
            }
          ]
        }
      ]
    })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const unit = source.units[0],
        fragments = pdfTranslationLayoutFragments(unit, source),
        output = await new PdfTranslationWriter(entry).generate(
          {
            id: 'short-line-boundary',
            preserveUnsupported: true,
            data: await pdf.save(),
            pages: source.pages,
            units: [{ ...unit, translation, fragments }]
          },
          caller.lease
        )
      expect(fragments[0].rect.width * 612 - width).toBeCloseTo(
        kind === 'numeric-neighbor' ? 3 : 24
      )
      task = getDocument({ data: output!, useSystemFonts: true })
      const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
          (item) => 'str' in item
        ),
        text = items
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, ''),
        numeric = items.find((item) => item.str === '17.0')!
      const translated =
        kind === 'clear' || kind === 'transparent-cell-rule' || kind === 'thick-plot-stroke'
      expect(text.includes(translation)).toBe(translated)
      expect(text.includes(label)).toBe(!translated)
      expect(numeric.transform[4]).toBeCloseTo(neighborX, 4)
      expect(numeric.transform[5]).toBe(700)
      expect(numeric.transform[3]).toBe(12)
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

const entry = (): string => resolve('resources/worker.mjs')
const lease = (): ReturnType<TestCallerRegistry['acquire']> =>
  new TestCallerRegistry().acquire({ leaseId: 'reader', surface: 'electron' })

it.each(['clear', 'next-row', 'horizontal-rule', 'too-long'] as const)(
  'fits an expanded table label on two owned lines with its acronym intact (%s)',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([612, 792]),
      caller = lease(),
      translation = kind === 'too-long' ? '手术结束后的第一个观察日（POD1）' : '术后第1天（POD1）',
      width = font.widthOfTextAtSize('POD1', 8),
      neighborX = 78.064,
      nextBaseline = kind === 'next-row' ? 688.34 : 678.34
    page.drawText('POD1', { font, size: 8, x: 40, y: 700 })
    page.drawText('17.0', { font, size: 8, x: neighborX, y: 700 })
    page.drawText('POD2', { font, size: 8, x: 40, y: nextBaseline })
    if (kind === 'horizontal-rule')
      page.drawLine({ start: { x: 39, y: 693 }, end: { x: 100, y: 693 }, thickness: 0.5 })
    const source = createPdfTranslationSource({
      resourceRequestKey: 'expanded-table-label',
      fingerprint: 'expanded-table-label',
      pages: [{ width: 612, height: 792 }],
      units: [
        {
          id: 'label',
          source: 'POD1',
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 40 / 612, y: 85.2 / 792, width: width / 612, height: 8.8 / 792 },
              items: [{ index: 0, text: 'POD1' }]
            }
          ]
        },
        {
          id: 'numeric',
          source: '17.0',
          sourceOnly: true,
          fragments: [
            {
              pageNumber: 1,
              rect: { x: neighborX / 612, y: 85.2 / 792, width: 16 / 612, height: 8.8 / 792 },
              items: [{ index: 1, text: '17.0' }]
            }
          ]
        },
        {
          id: 'next-row',
          source: 'POD2',
          sourceOnly: true,
          fragments: [
            {
              pageNumber: 1,
              rect: {
                x: 40 / 612,
                y: (792 - nextBaseline - 6.8) / 792,
                width: width / 612,
                height: 8.8 / 792
              },
              items: [{ index: 2, text: 'POD2' }]
            }
          ]
        }
      ]
    })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const unit = source.units[0],
        fragments = pdfTranslationLayoutFragments(unit, source),
        output = await new PdfTranslationWriter(entry).generate(
          {
            id: 'expanded-table-label',
            preserveUnsupported: true,
            data: await pdf.save(),
            pages: source.pages,
            units: [{ ...unit, translation, fragments }]
          },
          caller.lease
        )
      task = getDocument({ data: output!, useSystemFonts: true })
      const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
          (item) => 'str' in item
        ),
        written = items
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, ''),
        translated = kind === 'clear'
      expect(written.includes(translation)).toBe(translated)
      expect(items.some((item) => item.str === 'POD1')).toBe(!translated)
      for (const [text, x, y] of [
        ['17.0', neighborX, 700],
        ['POD2', 40, nextBaseline]
      ] as const) {
        const item = items.find((item) => item.str === text)!
        expect(item.transform[4]).toBeCloseTo(x, 4)
        expect(item.transform[5]).toBeCloseTo(y, 4)
        expect(item.transform[3]).toBe(8)
      }
      if (translated) {
        const first = items.find((item) => item.str.includes('术后'))!,
          acronym = items.find((item) => item.str.includes('POD1'))!
        expect(first.transform[3]).toBe(8)
        expect(first.transform[0] / first.transform[3]).toBeGreaterThanOrEqual(0.85)
        expect(first.transform[5]).toBeGreaterThan(acronym.transform[5])
        expect(acronym.str).toContain('POD1')
        expect(first.transform[5] - acronym.transform[5]).toBeGreaterThanOrEqual(8)
        expect(first.transform[5] - acronym.transform[5]).toBeLessThanOrEqual(8 * 1.35 + 0.05)
      }
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

describe('translated PDF writer', () => {
  it.each(
    readPdfTranslationCases<{
      name: string
      scaleX: number
      scaleY: number
      shear?: number
      valid?: boolean
    }>('orthogonal-text-scaling.jsonl')
  )('$name', async ({ scaleX, scaleY, shear = 0, valid = true }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([612, 792]),
      caller = lease()
    page.pushOperators(concatTransformationMatrix(scaleX, 0, shear * scaleY, scaleY, 40, 700))
    page.drawText('Cell growth is measured.', { font, x: 0, y: 0, size: 12 })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const generation = new PdfTranslationWriter(entry).generate(
        {
          id: 'scaled-prose',
          data: await pdf.save(),
          pages: [{ width: 612, height: 792 }],
          units: [
            {
              source: 'Cell growth is measured.',
              translation: '测量细胞生长。',
              fragments: [
                {
                  pageNumber: 1,
                  rect: {
                    x: 40 / 612,
                    y: (792 - 700 - 13 * scaleY) / 792,
                    width: (220 * scaleX) / 612,
                    height: (20 * scaleY) / 792
                  }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      if (!valid) {
        await expect(generation).rejects.toMatchObject({ failure: { code: 'unsupported-layout' } })
        return
      }
      const result = await generation
      task = getDocument({ data: result!, useSystemFonts: true })
      const text = (await (await (await task.promise).getPage(1)).getTextContent()).items
        .map((i) => ('str' in i ? i.str : ''))
        .join('')
        .replace(/\s/gu, '')
      expect(text).toBe('测量细胞生长。')
    } finally {
      await task?.destroy()
      caller.release()
    }
  })

  it.each(
    readPdfTranslationCases<{ name: string; source: string; valid: boolean; subheader?: boolean }>(
      'partial-native-table-cells.jsonl'
    )
  )('$name', async ({ source, valid, subheader = true }) => {
    const input = await fixture(),
      pdf = await PDFDocument.load(input.data),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.getPage(0),
      caller = lease()
    page.drawText('Method Group', { font, x: 40, y: 500, size: 12 })
    const x = 40 + font.widthOfTextAtSize('Method ', 12)
    if (subheader) page.drawText('(score)', { font, x, y: 480, size: 12 })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const promise = new PdfTranslationWriter(entry).generate(
        {
          ...input,
          data: await pdf.save(),
          preserveUnsupported: true,
          units: [
            ...input.units,
            {
              source,
              translation: '组别（得分）',
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: x / 612, y: 280 / 792, width: 80 / 612, height: 36 / 792 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      if (!valid) {
        await expect(promise).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
        return
      }
      task = getDocument({ data: (await promise)!, useSystemFonts: true })
      const text = (await (await (await task.promise).getPage(1)).getTextContent()).items
        .map((i) => ('str' in i ? i.str : ''))
        .join('')
        .replace(/\s/gu, '')
      expect(text).toContain('测量细胞生长。')
      expect(text).toContain(subheader ? 'MethodGroup(score)' : 'MethodGroup')
      expect(text).not.toContain('组别')
    } finally {
      await task?.destroy()
      caller.release()
    }
  })

  it('replaces prose that starts after a leading punctuation mark in one native text object', async () => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([612, 792]),
      prefixWidth = font.widthOfTextAtSize('. ', 12),
      source = 'Note that this correspondence',
      caller = lease()
    page.drawText(`. ${source}`, { font, x: 40, y: 700, size: 12 })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const result = await new PdfTranslationWriter(entry).generate(
        {
          id: 'leading-punctuation',
          data: await pdf.save(),
          pages: [{ width: 612, height: 792 }],
          units: [
            {
              source,
              translation: '注意这一对应关系',
              fragments: [
                {
                  pageNumber: 1,
                  rect: {
                    x: (40 + prefixWidth) / 612,
                    y: (792 - 700 - 13) / 792,
                    width: (font.widthOfTextAtSize(source, 12) + 2) / 612,
                    height: 16 / 792
                  }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      task = getDocument({ data: result!, useSystemFonts: true })
      const items = (await (await (await task.promise).getPage(1)).getTextContent()).items
      for (const item of items) {
        if ('str' in item && item.str.trim())
          expect(item.transform[4]).toBeGreaterThanOrEqual(40 + prefixWidth - 1)
      }
      const text = items
        .map((i) => ('str' in i ? i.str : ''))
        .join('')
        .replace(/\s/gu, '')
      expect(text).toContain('注意这一对应关系')
      expect(text).not.toContain(source)
    } finally {
      await task?.destroy()
      caller.release()
    }
  })

  it.each(
    readPdfTranslationCases<{ name: string; preserve: boolean }>(
      'overlapping-table-region-preservation.jsonl'
    )
  )('$name', async ({ preserve }) => {
    const input = await fixture(),
      pdf = await PDFDocument.load(input.data),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.getPage(0),
      caller = lease()
    page.drawText('First label.', { font, x: 40, y: 500, size: 12 })
    page.drawText('Second label.', { font, x: 40, y: 480, size: 12 })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const promise = new PdfTranslationWriter(entry).generate(
        {
          ...input,
          data: await pdf.save(),
          preserveUnsupported: preserve,
          units: [
            ...input.units,
            ...['First label.', 'Second label.'].map((source, index) => ({
              source,
              translation: index ? '第二项' : '第一项',
              fragments: [
                {
                  pageNumber: 1,
                  rect: {
                    x: 40 / 612,
                    y: (792 - (index ? 490 : 514)) / 792,
                    width: 150 / 612,
                    height: (index ? 20 : 24.1) / 792
                  }
                }
              ]
            }))
          ]
        },
        caller.lease
      )
      task = getDocument({ data: (await promise)!, useSystemFonts: true })
      const text = (await (await (await task.promise).getPage(1)).getTextContent()).items
        .map((i) => ('str' in i ? i.str : ''))
        .join('')
        .replace(/\s/gu, '')
      expect(text).toContain('测量细胞生长。')
      expect(text).not.toContain('Firstlabel.Secondlabel.')
      expect(text).toContain('第一项')
      expect(text).toContain('第二项')
      const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
        (item): item is import('pdfjs-dist/types/src/display/api').TextItem => 'str' in item
      )
      expect(items.find((i) => i.str === '第一项')!.transform[5]).toBeGreaterThan(
        items.find((i) => i.str === '第二项')!.transform[5]
      )
    } finally {
      await task?.destroy()
      caller.release()
    }
  })

  it.each([
    { count: 1, overlap: false },
    { count: 2, overlap: false },
    { count: 2, overlap: true }
  ])('verifies $count retained table rows with overlap=$overlap', async ({ count, overlap }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      caller = lease(),
      page = pdf.addPage([612, 792]),
      source = '9.80 (7.71 to 11.89)c'
    const fragments = Array.from({ length: count }, (_, index) => {
      const y = 700 - index * 30
      page.drawText('(Above)', { font, x: 40, y: y + 10, size: 12 })
      page.drawText(source, { font, x: 40, y, size: 8 })
      return {
        pageNumber: 1,
        rect: { x: 40 / 612, y: (792 - y - 8) / 792, width: 110 / 612, height: 11 / 792 }
      }
    })
    const input: PdfTranslationPdfRequest = {
      id: 'dense-table',
      data: await pdf.save(),
      pages: [{ width: 612, height: 792 }],
      preserveUnsupported: true,
      units: [
        {
          source: Array(count).fill(source).join(' '),
          translation: '无法在狭窄的单元格中排下这段文字。'.repeat(100),
          fragments
        },
        ...fragments.map((fragment) => ({
          source: '(Above)',
          translation: '上方',
          fragments: [
            {
              ...fragment,
              rect: {
                ...fragment.rect,
                y: fragment.rect.y - 12 / 792,
                height: (overlap ? 13 : 12) / 792
              }
            }
          ]
        }))
      ]
    }
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const writer = new PdfTranslationWriter(entry)
      const result = await writer.generate(input, caller.lease)
      task = getDocument({ data: result!, useSystemFonts: true })
      const doc = await task.promise
      const text = (await (await doc.getPage(1)).getTextContent()).items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
      expect(text.split(source)).toHaveLength(count + 1)
      expect(text.split(overlap ? '(Above)' : '上方')).toHaveLength(count + 1)
      await expect(
        writer.generate(
          {
            ...input,
            units: [{ ...input.units[0], source: 'Unrelated source' }, ...input.units.slice(1)]
          },
          caller.lease
        )
      ).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
    } finally {
      await task?.destroy()
      caller.release()
    }
  })

  it.each([0, 3, 8, -1])(
    'reflows ordinary mixed sizes while protecting unmatched raised glyphs: %s',
    async (raised) => {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        page = pdf.addPage([612, 792]),
        caller = lease()
      page.drawText('Protocol', { font, x: 40, y: 700, size: raised ? 12 : 9 })
      page.drawText(raised === -1 ? ' ' : raised ? 'x' : 'Body text.', {
        font,
        x: raised ? 84 : 40,
        y: raised ? 700 + (raised === -1 ? 3 : raised) : 684,
        size: raised ? 8 : 9.25
      })
      const input: PdfTranslationPdfRequest = {
        id: 'mixed-sizes',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        preserveUnsupported: true,
        units: [
          {
            source: raised === -1 ? 'Protocol' : raised ? 'Protocolx' : 'Protocol Body text.',
            translation: raised === -1 ? '方案。' : raised ? '方案x' : '方案。正文内容。',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 77 / 792, width: 200 / 612, height: 50 / 792 }
              }
            ]
          }
        ]
      }
      let task: ReturnType<typeof getDocument> | undefined
      try {
        const output = await new PdfTranslationWriter(entry).generate(input, caller.lease)
        if (raised > 0) expect(output).toEqual(input.data)
        else {
          task = getDocument({ data: output!, useSystemFonts: true })
          const text = (await (await (await task.promise).getPage(1)).getTextContent()).items
            .map((i) => ('str' in i ? i.str : ''))
            .join('')
            .replace(/\s/gu, '')
          expect(text).toBe(raised === -1 ? '方案。' : '方案。正文内容。')
        }
      } finally {
        await task?.destroy()
        caller.release()
      }
    }
  )

  it('translates a colored heading grouped with ordinary body text', async () => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([600, 800]),
      caller = lease()
    page.drawText('Analysis', { font, size: 10, x: 40, y: 700, color: rgb(0, 0.3, 0.6) })
    page.drawText('The study compared both groups.', {
      font,
      size: 10,
      x: 40,
      y: 684,
      color: rgb(0, 0, 0)
    })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const data = await new PdfTranslationWriter(entry).generate(
        {
          id: 'colored-heading',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source: 'Analysis The study compared both groups.',
              translation: '分析。本研究比较了两组。',
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 40 / 600, y: 80 / 800, width: 240 / 600, height: 50 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      task = getDocument({ data: data! })
      const content = await (await (await task.promise).getPage(1)).getTextContent()
      expect(
        content.items
          .map((item) => ('str' in item ? item.str : ''))
          .join('')
          .replace(/\s/gu, '')
      ).toBe('分析。本研究比较了两组。')
    } finally {
      await task?.destroy()
      caller.release()
    }
  })

  it.each(
    readPdfTranslationCases<{ name: string; nested: boolean }>('merged-table-label-context.jsonl')
  )('$name', async ({ nested }) => {
    const input = await fixture(),
      pdf = await PDFDocument.load(input.data),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      caller = lease()
    const page = pdf.getPage(0)
    page.drawText('Trial result', { font, x: 40, y: 680, size: 12 })
    for (const [text, y] of [
      ['10', 700],
      ['20', 680]
    ] as const)
      page.drawText(text, { font, x: 300, y, size: 12 })
    const data = await pdf.save(),
      units = [
        {
          ...input.units[0],
          source: 'Cell growth is measured.Trial result',
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 40 / 612, y: 70 / 792, width: 220 / 612, height: 60 / 792 }
            }
          ]
        },
        input.units[1],
        ...['10', '20'].map((source, i) => ({
          source,
          translation: source,
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 300 / 612, y: (80 + i * 20) / 792, width: 30 / 612, height: 18 / 792 }
            }
          ]
        }))
      ]
    let actualData = data,
      actualUnits = units
    if (nested) {
      const wrapper = await PDFDocument.create(),
        embedded = await wrapper.embedPdf(data, [0, 1])
      for (const form of embedded)
        wrapper.addPage([612, 792]).drawPage(form, { x: 20, y: 300, xScale: 0.5, yScale: 0.5 })
      actualData = await wrapper.save()
      actualUnits = units.map((unit) => ({
        ...unit,
        fragments: unit.fragments.map((fragment) => ({
          ...fragment,
          rect: {
            x: 20 / 612 + fragment.rect.x / 2,
            y: 96 / 792 + fragment.rect.y / 2,
            width: fragment.rect.width / 2,
            height: fragment.rect.height / 2
          }
        }))
      }))
    }
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const writer = new PdfTranslationWriter(entry)
      if (!nested)
        await expect(
          writer.generate({ ...input, data, units }, caller.lease)
        ).rejects.toMatchObject({
          failure: { code: 'unsupported-layout' }
        })
      const output = await writer.generate(
        { ...input, data: actualData, units: actualUnits, preserveUnsupported: true },
        caller.lease
      )
      task = getDocument({ data: output!, useSystemFonts: true })
      const result = await task.promise,
        first = await (await result.getPage(1)).getTextContent()
      for (const [label, y] of [
        ['Cell growth is measured.', 700],
        ['Trial result', 680],
        ['10', 700],
        ['20', 680]
      ] as const) {
        const item = first.items.find((i) => 'str' in i && i.str === label)
        expect(item && 'transform' in item && item.transform[5]).toBeCloseTo(
          nested ? 300 + y / 2 : y
        )
      }
      const second = await (await result.getPage(2)).getTextContent()
      expect(second.items.map((i) => ('str' in i ? i.str : '')).join('')).toContain(
        '测量细胞生长。'
      )
    } finally {
      await task?.destroy()
      caller.release()
    }
  })

  it.each(
    readPdfTranslationCases<{
      name: string
      proseX: number
      numericX: number
      graphic: string
      translated: boolean
    }>('numeric-column-graphic-separation.jsonl')
  )('$name', async ({ proseX, numericX, graphic, translated }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([612, 792]),
      caller = lease()
    page.drawText('Cells grow.', { font, x: proseX, y: 700, size: 12 })
    page.drawText('Results agree.', { font, x: proseX, y: 684, size: 12 })
    if (graphic.startsWith('form-')) {
      const figure = await PDFDocument.create(),
        figurePage = figure.addPage([80, 50]),
        figureFont = await figure.embedFont(StandardFonts.Helvetica)
      figurePage.drawText('10', { font: figureFont, x: 10, y: 26, size: 12 })
      figurePage.drawText('20', { font: figureFont, x: 10, y: 10, size: 12 })
      if (graphic === 'form-curve')
        figurePage.drawSvgPath('M 0 0 L 12 16 L 24 8 L 36 40', {
          x: 35,
          y: 45,
          borderColor: rgb(0, 0, 0),
          borderWidth: 1
        })
      else
        figurePage.drawRectangle({
          x: 0,
          y: 0,
          width: 80,
          height: 50,
          borderColor: rgb(0, 0, 0),
          borderWidth: 1
        })
      const [embedded] = await pdf.embedPdf(await figure.save())
      page.drawPage(embedded, { x: numericX - 10, y: 674, width: 80, height: 50 })
    } else {
      page.drawText('10', { font, x: numericX, y: 700, size: 12 })
      page.drawText('20', { font, x: numericX, y: 684, size: 12 })
    }
    const plotX = numericX < proseX ? numericX + 40 : proseX + 250
    if (graphic === 'curve' || graphic === 'transparent-curve')
      page.drawSvgPath('M 0 0 L 20 10 L 40 7 L 60 30', {
        x: plotX,
        y: 706,
        borderColor: rgb(0, 0, 0),
        borderWidth: 1,
        borderOpacity: graphic === 'transparent-curve' ? 0 : 1
      })
    if (graphic === 'rectangle')
      page.drawRectangle({
        x: plotX,
        y: 676,
        width: 60,
        height: 30,
        borderWidth: 1,
        borderColor: rgb(0, 0, 0)
      })
    if (graphic === 'line')
      page.drawLine({ start: { x: plotX, y: 706 }, end: { x: plotX + 60, y: 676 }, thickness: 1 })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const result = await new PdfTranslationWriter(entry).generate(
        {
          id: 'numeric-column-separation',
          preserveUnsupported: true,
          data: await pdf.save(),
          pages: [{ width: 612, height: 792 }],
          units: [
            {
              source: 'Cells grow.Results agree.',
              translation: '细胞生长。结果一致。',
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: proseX / 612, y: 78 / 792, width: 200 / 612, height: 35 / 792 }
                }
              ]
            },
            ...['10', '20'].map((source, i) => ({
              source,
              translation: source,
              fragments: [
                {
                  pageNumber: 1,
                  rect: {
                    x: numericX / 612,
                    y: (78 + i * 16) / 792,
                    width: 20 / 612,
                    height: 16 / 792
                  }
                }
              ]
            }))
          ]
        },
        caller.lease
      )
      task = getDocument({ data: result!, useSystemFonts: true })
      const text = (await (await (await task.promise).getPage(1)).getTextContent()).items
        .map((i) => ('str' in i ? i.str : ''))
        .join('')
      expect(text.includes('细胞生长。结果一致。')).toBe(translated)
      expect(text).toContain('10')
      expect(text).toContain('20')
      expect(text.includes('Cells grow.')).toBe(!translated)
    } finally {
      await task?.destroy()
      caller.release()
    }
  })

  it('retains original glyphs when native fitting would go below the readable size floor', async () => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    for (let i = 0; i < 2; i++)
      pdf.addPage([612, 792]).drawText('Trial result', { font, x: 40, y: 700, size: 9 })
    const data = await pdf.save(),
      caller = lease()
    const units = [1, 2].map((pageNumber) => ({
      source: 'Trial result',
      translation: 'Testing A, Research B. 辅助放疗对',
      fragments: [
        {
          pageNumber,
          rect: {
            x: 40 / 612,
            y: (pageNumber === 1 ? 85.24 : 84.35) / 792,
            width: 256.75 / 612,
            height: (pageNumber === 1 ? 8.76 : 20) / 792
          }
        }
      ]
    }))
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const writer = new PdfTranslationWriter(entry)
      await expect(
        writer.generate(
          {
            id: 'ink',
            data,
            pages: [
              { width: 612, height: 792 },
              { width: 612, height: 792 }
            ],
            units
          },
          caller.lease
        )
      ).rejects.toMatchObject({ failure: { code: 'unsupported-layout', pageNumber: 1 } })
      const result = await writer.generateDetailed(
        {
          id: 'ink',
          data,
          pages: [
            { width: 612, height: 792 },
            { width: 612, height: 792 }
          ],
          units,
          preserveUnsupported: true
        },
        caller.lease
      )
      expect(result!.layoutFailures).toEqual([
        {
          unitIndex: 0,
          code: 'unsupported-layout',
          phase: 'glyphs',
          pageNumbers: [1],
          fragmentCount: 1
        }
      ])
      task = getDocument({ data: result!.data, useSystemFonts: true })
      const doc = await task.promise
      const text = async (page: number): Promise<string> =>
        (await (await doc.getPage(page)).getTextContent()).items
          .map((i) => ('str' in i ? i.str : ''))
          .join('')
      expect(await text(1)).toBe('Trial result')
      expect(await text(2)).toBe('Testing A, Research B. 辅助放疗对')
      await task.destroy()
      task = undefined
      const joined = await writer.generate(
        {
          id: 'ink-joined',
          data,
          pages: [
            { width: 612, height: 792 },
            { width: 612, height: 792 }
          ],
          preserveUnsupported: true,
          units: [
            {
              source: 'Trial resultTrial result',
              translation: units[0].translation.repeat(3),
              fragments: units.flatMap((u) => u.fragments)
            }
          ]
        },
        caller.lease
      )
      task = getDocument({ data: joined!, useSystemFonts: true })
      const retained = await task.promise
      for (let i = 1; i <= 2; i++)
        expect(
          (await (await retained.getPage(i)).getTextContent()).items
            .map((i) => ('str' in i ? i.str : ''))
            .join('')
        ).toBe('Trial result')
    } finally {
      await task?.destroy()
      caller.release()
    }
  })
  it('reflows model line wrapping without discarding translated text', async () => {
    const newlines = ['\n', '\r\n', '\r']
    const input = await fixture(newlines.length),
      caller = lease()
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const units = input.units.map((unit, index) => ({
        ...unit,
        translation: `第一行${newlines[index].repeat(2)}第二行`
      }))
      const result = await new PdfTranslationWriter(entry).generate(
        { ...input, units, preserveUnsupported: true },
        caller.lease
      )
      task = getDocument({ data: result!, useSystemFonts: true })
      const doc = await task.promise
      for (const [index, newline] of newlines.entries()) {
        const text = (await (await doc.getPage(index + 1)).getTextContent()).items
          .map((i) => ('str' in i ? i.str : ''))
          .join('')
          .replace(/\s/gu, '')
        expect(text, JSON.stringify(newline)).toContain('第一行第二行')
        expect(text, JSON.stringify(newline)).not.toContain('Cellgrowth')
        expect(units[index].translation).toContain(newline)
      }
    } finally {
      await task?.destroy()
      caller.release()
    }
  })

  it.each(['9.', '18.', '20.'])(
    'matches bibliography label %s independently of years',
    async (label) => {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        page = pdf.addPage([612, 792]),
        caller = lease()
      const width = font.widthOfTextAtSize(label, 12)
      page.drawText(label, { font, x: 40, y: 700, size: 12 })
      page.drawText('Trial published in 2019. 2018. 2020.', {
        font,
        x: 46 + width,
        y: 700,
        size: 12
      })
      page.node.set(
        PDFName.of('Annots'),
        pdf.context.obj([
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: [39.8, 698, 40 + width + 0.1, 711],
              Border: [0, 0, 0],
              A: { S: 'URI', URI: PDFString.of('https://example.org/reference') }
            })
          )
        ])
      )
      const input: PdfTranslationPdfRequest = {
        id: 'bibliography',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source: `${label} Trial published in 2019. 2018. 2020.`,
            translation: `${label} 研究发表于2019年、2018年及2020年。`,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 75 / 792, width: 450 / 612, height: 40 / 792 }
              }
            ]
          }
        ]
      }
      let task: ReturnType<typeof getDocument> | undefined
      try {
        const writer = new PdfTranslationWriter(entry)
        const output = await writer.generate(input, caller.lease)
        task = getDocument({ data: output!, useSystemFonts: true })
        const target = await (await task.promise).getPage(1)
        expect(
          (await target.getTextContent()).items
            .map((i) => ('str' in i ? i.str : ''))
            .join('')
            .replace(/\s/gu, '')
        ).toBe(input.units[0].translation.replace(/\s/gu, ''))
        expect((await target.getAnnotations()).map((a) => a.url)).toEqual([
          'https://example.org/reference'
        ])
        await expect(
          writer.generate(
            {
              ...input,
              units: [{ ...input.units[0], translation: '8. 研究发表于2019年、2018年及2020年。' }]
            },
            caller.lease
          )
        ).rejects.toMatchObject({ failure: { code: 'annotations' } })
      } finally {
        await task?.destroy()
        caller.release()
      }
    }
  )

  it('retains every fragment of an unsupported cross-page translation', async () => {
    const input = await fixture(),
      caller = lease()
    const unit = {
      source: input.units.map((u) => u.source).join(''),
      translation: '测量细胞生长。'.repeat(1000),
      fragments: input.units.flatMap((u) => u.fragments)
    }
    try {
      const writer = new PdfTranslationWriter(entry)
      expect(
        await writer.generate({ ...input, units: [unit], preserveUnsupported: true }, caller.lease)
      ).toEqual(input.data)
      await expect(
        writer.generate(
          { ...input, units: [{ ...unit, source: 'Unrelated' }], preserveUnsupported: true },
          caller.lease
        )
      ).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
    } finally {
      caller.release()
    }
  })

  it('retains a verified unsupported region without blocking other translated pages', async () => {
    const input = await fixture(),
      pdf = await PDFDocument.load(input.data),
      caller = lease()
    pdf.getPage(0).node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [40, 697, 65, 715],
            A: { S: 'URI', URI: PDFString.of('https://example.org') }
          })
        )
      ])
    )
    const data = await pdf.save()
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const writer = new PdfTranslationWriter(entry)
      const output = await writer.generate(
        { ...input, data, preserveUnsupported: true },
        caller.lease
      )
      task = getDocument({ data: output!, useSystemFonts: true })
      const doc = await task.promise
      const first = await doc.getPage(1),
        second = await doc.getPage(2)
      const text = async (page: PDFPageProxy): Promise<string> =>
        (await page.getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join('')
      expect(await text(first)).toContain('Cell growth is measured.')
      expect(await text(second)).toContain('测量细胞生长。')
      expect((await first.getAnnotations())[0].url).toBe('https://example.org/')
      await expect(
        writer.generate(
          {
            ...input,
            data,
            preserveUnsupported: true,
            units: [{ ...input.units[0], source: 'Unrelated source' }]
          },
          caller.lease
        )
      ).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
    } finally {
      await task?.destroy()
      caller.release()
    }
  })

  it.each(['translated', 'unchanged'] as const)(
    'keeps notes and markup in the original while retaining links: %s',
    async (mode) => {
      const input = await fixture(),
        pdf = await PDFDocument.load(input.data),
        caller = lease()
      const types = [
        'Text',
        'FreeText',
        'Line',
        'Square',
        'Circle',
        'Polygon',
        'PolyLine',
        'Highlight',
        'Underline',
        'Squiggly',
        'StrikeOut',
        'Stamp',
        'Caret',
        'Ink',
        'Popup'
      ]
      const annotations = types.map((Subtype) =>
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype,
            Rect: [20, 20, 40, 40]
          })
        )
      )
      for (const [index, uri] of [
        [0, 'https://example.org/first'],
        [8, 'https://example.org/second']
      ] as const)
        annotations.splice(
          index,
          0,
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: [400, 20, 500, 40],
              A: { S: 'URI', URI: PDFString.of(uri) }
            })
          )
        )
      pdf.getPage(0).node.set(PDFName.of('Annots'), pdf.context.obj(annotations))
      const data = await pdf.save(),
        snapshot = data.slice()
      try {
        const output = await new PdfTranslationWriter(entry).generate(
          {
            ...input,
            data,
            units: input.units.map((unit) =>
              mode === 'unchanged' ? { ...unit, translation: unit.source } : unit
            )
          },
          caller.lease
        )
        const translated = await PDFDocument.load(output!)
        const kept = translated.getPage(0).node.Annots()!
        expect(kept.size()).toBe(2)
        expect(
          [0, 1].map((i) =>
            kept
              .lookup(i, PDFDict)
              .lookup(PDFName.of('A'), PDFDict)
              .lookup(PDFName.of('URI'), PDFString)
              .decodeText()
          )
        ).toEqual(['https://example.org/first', 'https://example.org/second'])
        expect(data).toEqual(snapshot)
        expect((await PDFDocument.load(data)).getPage(0).node.Annots()!.size()).toBe(17)
      } finally {
        caller.release()
      }
    }
  )

  it.each([0, 90])(
    'preserves URI and internal links on cropped pages rotated %s',
    async (rotation) => {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica)
      const pages = [pdf.addPage([612, 792]), pdf.addPage([612, 792])]
      pages[0].setCropBox(20, 20, 570, 730)
      pages[0].setRotation(degrees(rotation))
      pages[0].drawText('Cell growth is measured.', {
        font,
        x: 240,
        y: 400,
        size: 12,
        rotate: degrees(rotation)
      })
      pages[0].node.set(
        PDFName.of('Annots'),
        pdf.context.obj([
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: [20, 750, 590, 20],
              Border: [0, 0, 1],
              C: [0, 0, 1],
              A: { S: 'URI', URI: PDFString.of('https://example.org/paper') }
            })
          ),
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: [590, 750, 20, 20],
              Border: [0, 0, 0],
              Dest: [pages[1].ref, 'XYZ', 25, 700, 1]
            })
          ),
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: [40, 695, 220, 710]
            })
          )
        ])
      )
      const data = await pdf.save(),
        original = getDocument({ data: data.slice(), useSystemFonts: true }),
        caller = lease()
      let translated: ReturnType<typeof getDocument> | undefined
      try {
        const document = await original.promise,
          { source } = await extractPdfTranslationSource({
            document,
            resourceRequestKey: 'links',
            signal: caller.lease.signal
          })
        const output = await new PdfTranslationWriter(entry).generate(
          {
            id: 'links',
            data,
            pages: source.pages,
            units: source.units.map((unit) => ({ ...unit, translation: '测量细胞生长。' }))
          },
          caller.lease
        )
        translated = getDocument({ data: output!, useSystemFonts: true })
        const target = await translated.promise,
          before = await (await document.getPage(1)).getAnnotations(),
          after = await (await target.getPage(1)).getAnnotations()
        expect(after).toHaveLength(3)
        for (let i = 0; i < 3; i++) {
          for (const key of ['rect', 'color', 'borderStyle', 'url', 'quadPoints', 'hasAppearance'])
            expect(after[i][key]).toEqual(before[i][key])
        }
        expect(after[0].url).toBe('https://example.org/paper')
        expect(await target.getPageIndex(after[1].dest[0])).toBe(1)
        expect(after[1].dest.slice(1)).toEqual(before[1].dest.slice(1))
        expect(after[2].url).toBeUndefined()
        expect(after[2].dest).toBeUndefined()
        expect(
          (await (await target.getPage(1)).getTextContent()).items
            .filter((i) => 'str' in i)
            .map((i) => i.str)
            .join('')
        ).toBe('测量细胞生长。')
      } finally {
        await translated?.destroy()
        await original.destroy()
        caller.release()
      }
    }
  )

  it.each([
    'uri',
    'internal',
    'superscript',
    'prefix-only',
    'suffix-only',
    'missing',
    'duplicate',
    'source-duplicate',
    'partial',
    'partial-changed',
    'partial-gap-overflow',
    'superscript-reflow',
    'multiline',
    'quad',
    'empty-appearance',
    'empty-appearance-reflow',
    'painted-appearance',
    'state-appearance',
    'rollover-appearance',
    'rollover-state-appearance',
    'overflow'
  ] as const)(
    'preserves original inline citation glyphs through reflow and rejects unsafe alignment: %s',
    async (kind) => {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        citation = await pdf.embedFont(StandardFonts.TimesRoman),
        sheet = pdf.addPage([612, 792]),
        caller = lease()
      const prefix =
          kind === 'suffix-only'
            ? ''
            : kind === 'source-duplicate'
              ? 'Cell [1] growth '
              : 'Cell growth is measured ',
        suffix = kind === 'prefix-only' ? '' : ' in culture.',
        x = 180,
        y = 700,
        width = citation.widthOfTextAtSize('[1]', 12)
      if (prefix) sheet.drawText(prefix, { font, x: 40, y, size: 12 })
      if (kind === 'superscript')
        sheet.drawRectangle({
          x: x - 0.5,
          y: y - 2,
          width: width + 1,
          height: 13,
          color: rgb(1, 0.95, 0.5)
        })
      sheet.drawText('[1]', {
        font: citation,
        x,
        y: kind.startsWith('superscript') ? y + 4 : y,
        size: kind.startsWith('superscript') ? 7 : 12,
        color: kind === 'superscript' ? rgb(0, 0, 1) : rgb(0, 0, 0)
      })
      if (suffix)
        sheet.drawText(suffix, {
          font,
          x: x + width + 2,
          y: kind === 'multiline' ? y - 18 : y,
          size: 12
        })
      sheet.drawRectangle({ x: 40, y: 400, width: 80, height: 80 })
      const rect = [x - 0.5, y - 2, kind.startsWith('partial') ? x + 4 : x + width + 0.5, y + 11]
      sheet.node.set(
        PDFName.of('Annots'),
        pdf.context.obj([
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: rect,
              Border: [0, 0, 0],
              ...(kind.includes('appearance')
                ? {
                    AP: {
                      N:
                        kind === 'state-appearance'
                          ? {
                              On: pdf.context.register(
                                pdf.context.flateStream('0 0 10 10 re f', { BBox: [0, 0, 10, 10] })
                              )
                            }
                          : pdf.context.register(
                              pdf.context.flateStream(
                                kind === 'painted-appearance' ? '0 0 10 10 re f' : ' q Q\n',
                                {
                                  Type: 'XObject',
                                  Subtype: 'Form',
                                  BBox: [0, 0, width + 1, 13],
                                  Resources: {}
                                }
                              )
                            ),
                      ...(kind.startsWith('rollover')
                        ? {
                            R:
                              kind === 'rollover-state-appearance'
                                ? {
                                    On: pdf.context.register(
                                      pdf.context.flateStream('0 0 10 10 re f', {
                                        BBox: [0, 0, 10, 10]
                                      })
                                    )
                                  }
                                : pdf.context.register(
                                    pdf.context.flateStream('0 0 10 10 re f', {
                                      BBox: [0, 0, 10, 10]
                                    })
                                  )
                          }
                        : {})
                    }
                  }
                : {}),
              ...(kind === 'quad'
                ? {
                    QuadPoints: [
                      rect[0],
                      rect[3],
                      rect[2],
                      rect[3],
                      rect[0],
                      rect[1],
                      rect[2],
                      rect[1]
                    ]
                  }
                : {}),
              ...(kind === 'internal'
                ? { Dest: [sheet.ref, 'Fit'] }
                : { A: { S: 'URI', URI: PDFString.of('https://example.org/reference/1') } })
            })
          )
        ])
      )
      const translation =
        kind === 'superscript-reflow' || kind === 'empty-appearance-reflow'
          ? '细胞'.repeat(15) + '[1]。'
          : kind === 'partial-changed'
            ? '测量细胞生长[2]。'
            : kind === 'partial-gap-overflow'
              ? '测量细胞生长[1]' + '培养'.repeat(30)
              : kind === 'missing'
                ? '细胞生长。'
                : kind === 'duplicate'
                  ? '[1]细胞[1]。'
                  : kind === 'overflow'
                    ? '细胞生长'.repeat(40) + '[1]。'
                    : kind === 'prefix-only'
                      ? '细胞生长[1]'
                      : kind === 'suffix-only'
                        ? '[1]细胞生长。'
                        : '测量细胞生长[1]。'
      const data = await pdf.save(),
        original = getDocument({ data: data.slice(), useSystemFonts: true })
      let target: ReturnType<typeof getDocument> | undefined
      try {
        const result = new PdfTranslationWriter(entry).generate(
          {
            id: 'inline-link',
            data,
            pages: [{ width: 612, height: 792 }],
            units: [
              {
                source: prefix + '[1]' + suffix,
                translation,
                fragments: [
                  {
                    pageNumber: 1,
                    rect: { x: 40 / 612, y: 80 / 792, width: 320 / 612, height: 45 / 792 }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
        if (
          ![
            'uri',
            'internal',
            'superscript',
            'superscript-reflow',
            'prefix-only',
            'suffix-only',
            'partial',
            'multiline',
            'empty-appearance',
            'empty-appearance-reflow'
          ].includes(kind)
        ) {
          await expect(result.then(() => 'unexpected success')).rejects.toMatchObject({
            failure: {
              code:
                kind === 'overflow' || kind === 'partial-gap-overflow' ? 'overflow' : 'annotations',
              pageNumber: 1
            }
          })
          return
        }
        target = getDocument({ data: (await result)!, useSystemFonts: true })
        const before = await (await original.promise).getPage(1),
          after = await (await target.promise).getPage(1)
        const oldLinks = await before.getAnnotations(),
          newLinks = await after.getAnnotations()
        if (kind === 'superscript-reflow' || kind === 'empty-appearance-reflow')
          expect(newLinks[0].rect).not.toEqual(oldLinks[0].rect)
        else expect(newLinks[0].rect).toEqual(oldLinks[0].rect)
        expect(newLinks[0].url).toEqual(oldLinks[0].url)
        expect(newLinks[0].hasAppearance).toBe(oldLinks[0].hasAppearance)
        if (kind === 'empty-appearance-reflow') {
          const label = (await after.getTextContent()).items.find(
            (item) => 'str' in item && item.str === '[1]'
          )!
          expect('str' in label && label.transform[4]).toBeGreaterThanOrEqual(newLinks[0].rect[0])
          expect('str' in label && label.transform[4] + label.width).toBeLessThanOrEqual(
            newLinks[0].rect[2]
          )
        }
        if (kind === 'internal')
          expect(await (await target.promise).getPageIndex(newLinks[0].dest[0])).toBe(0)
        const text = await after.getTextContent(),
          prior = await before.getTextContent()
        const items = text.items.filter((i) => 'str' in i),
          oldItem = prior.items.find((i) => 'str' in i && i.str === '[1]')
        expect(
          items
            .map((i) => i.str)
            .join('')
            .replace(/\s/g, '')
        ).toBe(translation)
        if (kind === 'superscript') {
          const pixels = async (page: PDFPageProxy): Promise<Uint8ClampedArray> => {
            const canvas = createCanvas(1224, 1584),
              context = canvas.getContext('2d')
            await page.render({
              canvas: null,
              canvasContext: context as unknown as CanvasRenderingContext2D,
              viewport: page.getViewport({ scale: 2 })
            }).promise
            return context.getImageData(
              Math.ceil(x * 2),
              (792 - y - 11) * 2,
              Math.floor(width * 2),
              26
            ).data
          }
          expectSamePixels(await pixels(after), await pixels(before))
        }
        if (kind === 'partial') {
          const suffixItem = items.find((i) => i.str.includes('。'))!
          // Retaining a larger glyph object must not consume the original gap indentation.
          expect(suffixItem.transform[4]).toBeGreaterThanOrEqual(x + width + 2)
        }
        const retained = items.find((i) => i.str === '[1]')!
        if (kind === 'superscript-reflow' || kind === 'empty-appearance-reflow') {
          expect(retained.width).toBeCloseTo((oldItem as typeof retained).width, 4)
          expect(retained.transform.slice(0, 4)).toEqual(
            (oldItem as typeof retained).transform.slice(0, 4)
          )
          expect(
            items.some(
              (i) =>
                i !== retained &&
                Math.abs(
                  retained.transform[5] - i.transform[5] - (kind === 'superscript-reflow' ? 4 : 0)
                ) < 0.001
            )
          ).toBe(true)
          const dx = retained.transform[4] - (oldItem as typeof retained).transform[4],
            dy = retained.transform[5] - (oldItem as typeof retained).transform[5]
          newLinks[0].rect.forEach((v: number, i: number) =>
            expect(v - oldLinks[0].rect[i]).toBeCloseTo(i % 2 ? dy : dx, 3)
          )
        } else
          expect(retained).toMatchObject({
            transform: (oldItem as typeof retained).transform,
            width: (oldItem as typeof retained).width
          })
      } finally {
        await target?.destroy()
        await original.destroy()
        caller.release()
      }
    }
  )

  it.each(['minimum', 'ink-height', 'overflow'] as const)(
    'fits actual glyph bounds and always tests the minimum font size: %s',
    async (kind) => {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        page = pdf.addPage([612, 792]),
        caller = lease()
      page.drawText('Hi', { font, x: 40, y: 700, size: kind === 'ink-height' ? 8 : 8.2 })
      const translation = kind === 'ink-height' ? 'aa' : '细胞',
        width = kind === 'overflow' ? 13.5 : 16.1,
        data = await pdf.save()
      let task: ReturnType<typeof getDocument> | undefined
      try {
        const pending = new PdfTranslationWriter(entry).generate(
          {
            id: 'minimum-ink',
            data,
            pages: [{ width: 612, height: 792 }],
            units: [
              {
                source: 'Hi',
                translation,
                fragments: [
                  {
                    pageNumber: 1,
                    rect: {
                      x: 40 / 612,
                      // One native line: legal Han wrapping must not provide
                      // a second line that avoids the size/overflow boundary.
                      y: 86 / 792,
                      width: width / 612,
                      height: (kind === 'ink-height' ? 6.5 : 8.5) / 792
                    }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
        if (kind === 'overflow') {
          await expect(pending).rejects.toMatchObject({ failure: { code: 'overflow' } })
          return
        }
        task = getDocument({ data: (await pending)!, useSystemFonts: true })
        const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
          (i) => 'str' in i
        )
        expect(items.map((i) => i.str).join('')).toBe(translation)
        expect(items[0].transform[0]).toBe(8)
      } finally {
        await task?.destroy()
        caller.release()
      }
    }
  )

  // Exercise every rotation with fixed anchors, then vary layout and failure modes once.
  it.each([
    ['multiple', 0],
    ['multiple', 90],
    ['multiple', 180],
    ['multiple', 270],
    ['wrap', 0],
    ['neighbor-edge', 0],
    ['compact', 0],
    ['retained', 0],
    ['overflow', 0],
    ['reordered', 90],
    ['tight', 0],
    ['tight', 90]
  ] as const)(
    'flows around fixed links on existing lines: %s at %i degrees',
    async (kind, rotation) => {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        sheet = pdf.addPage([612, 792]),
        caller = lease()
      sheet.setRotation(degrees(rotation))
      const second =
          kind === 'tight'
            ? 690
            : kind === 'compact'
              ? 690.5
              : kind === 'neighbor-edge'
                ? 686
                : 676,
        point = kind === 'compact' ? 8 : 12,
        rows: readonly (readonly [string, number, number])[] =
          kind === 'retained'
            ? [
                ['Methods: ', 40, 700],
                ['First source line ', 150, 700],
                ['[1]', 340, 700],
                ['second source line ', 40, second],
                ['n = 128', 250, second],
                ['[2]', 340, second]
              ]
            : ['wrap', 'neighbor-edge'].includes(kind)
              ? [
                  [
                    kind === 'neighbor-edge'
                      ? 'First source line touches the next link rectangle '
                      : 'First source line ',
                    40,
                    700
                  ],
                  ['second source line ', 40, second],
                  ['[1]', kind === 'neighbor-edge' ? 200 : 340, second]
                ]
              : [
                  ['First source line ', 40, 700],
                  ['[1]', 340, 700],
                  ['second source line ', 40, second],
                  ['[2]', 340, second]
                ]
      for (const [text, x, y] of rows) sheet.drawText(text, { font, x, y, size: point })
      sheet.node.set(
        PDFName.of('Annots'),
        pdf.context.obj(
          rows
            .filter(([text]) => text.startsWith('['))
            .map(([, x, y]) =>
              pdf.context.register(
                pdf.context.obj({
                  Type: 'Annot',
                  Subtype: 'Link',
                  Rect: [x - 1, y - 1, x + 18, y + (kind === 'compact' ? 6.5 : point)],
                  Border: [0, 0, 0],
                  A: { S: 'URI', URI: PDFString.of('https://example.org/reference') }
                })
              )
            )
        )
      )
      const data = await pdf.save(),
        original = getDocument({ data: data.slice(), useSystemFonts: true }),
        source = rows.map(([text]) => text).join(''),
        translation =
          kind === 'reordered'
            ? '第二行[2]第一行[1]'
            : kind === 'overflow'
              ? '很长'.repeat(300) + '[1]第二行[2]'
              : ['wrap', 'neighbor-edge'].includes(kind)
                ? '测量细胞生长并记录实验结果。'.repeat(4) + '[1]'
                : kind === 'retained'
                  ? 'Methods: 第一行译文[1]第二行译文 n = 128[2]'
                  : '第一行译文[1]第二行译文[2]'
      let target: ReturnType<typeof getDocument> | undefined
      try {
        const before = await (await original.promise).getPage(1),
          viewport = before.getViewport({ scale: 1 }),
          [x1, y1, x2, y2] = viewport.convertToViewportRectangle([40, 655, 480, 715])
        const result = new PdfTranslationWriter(entry).generate(
          {
            id: 'multiline-links',
            data,
            pages: [{ width: viewport.width, height: viewport.height }],
            preserveUnsupported: kind === 'tight' && rotation === 0,
            units: [
              {
                source,
                translation,
                fragments: [
                  {
                    pageNumber: 1,
                    rect: {
                      x: Math.min(x1, x2) / viewport.width,
                      y: Math.min(y1, y2) / viewport.height,
                      width: Math.abs(x2 - x1) / viewport.width,
                      height: Math.abs(y2 - y1) / viewport.height
                    }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
        if (kind === 'tight' && rotation === 0) {
          target = getDocument({ data: (await result)!, useSystemFonts: true })
          const after = await (await target.promise).getPage(1),
            items = (await after.getTextContent()).items.filter((i) => 'str' in i)
          expect(items.map((i) => i.str).join('')).toBe(source)
          return
        }
        if (['overflow', 'tight'].includes(kind)) {
          await expect(result).rejects.toMatchObject({
            failure: { code: kind === 'overflow' ? 'overflow' : 'annotations' }
          })
          return
        }
        target = getDocument({ data: (await result)!, useSystemFonts: true })
        const after = await (await target.promise).getPage(1),
          prior = (await before.getTextContent()).items.filter((i) => 'str' in i),
          items = (await after.getTextContent()).items.filter((i) => 'str' in i)
        expect(
          items
            .map((i) => i.str)
            .join('')
            .replace(/\s/g, '')
        ).toBe(translation.replace(/\s/g, ''))
        if (kind === 'reordered') {
          const links = await after.getAnnotations()
          expect(links).toHaveLength(2)
          for (const [i, link] of links.entries()) {
            expect(link.url).toBe('https://example.org/reference')
            const label = items.find((item) => item.str === `[${i + 1}]`)!
            expect(label).toBeDefined()
            expect(label.transform[4]).toBeGreaterThanOrEqual(link.rect[0] - 1)
            expect(label.transform[4]).toBeLessThanOrEqual(link.rect[2] + 1)
            expect(label.transform[5]).toBeGreaterThanOrEqual(link.rect[1] - 1)
            expect(label.transform[5]).toBeLessThanOrEqual(link.rect[3] + 1)
          }
          return
        }
        expect(await after.getAnnotations()).toEqual(await before.getAnnotations())
        for (const label of ['wrap', 'neighbor-edge'].includes(kind)
          ? ['[1]']
          : kind === 'retained'
            ? ['Methods:', 'n = 128', '[1]', '[2]']
            : ['[1]', '[2]']) {
          const previous = prior.find((i) => i.str === label)!
          const retained = items.find((i) => i.str === label)!
          expect(retained.transform).toEqual(previous.transform)
          expect(retained.width).toBeCloseTo(previous.width, 6)
        }
        const prose = items.filter((i) => i.str.trim() && !i.str.startsWith('['))
        expect(new Set(prose.map((i) => i.transform[5]))).toEqual(new Set([700, second]))
        expect(
          prose.every((i) => i.transform[4] >= 40 && i.transform[4] + i.width <= 480.001)
        ).toBe(true)
      } finally {
        await target?.destroy()
        await original.destroy()
        caller.release()
      }
    }
  )

  it.each([
    ['normal', 0],
    ['normal', 90],
    ['normal', 180],
    ['normal', 270],
    ['overflow', 0],
    ['partial-object', 0],
    ['repeated', 0],
    ['multiline', 0],
    ['whitespace', 0]
  ] as const)(
    'retains unchanged source runs around links: %s, %s degrees',
    async (kind, rotation) => {
      const pdf = await PDFDocument.create(),
        sheet = pdf.addPage([612, 792]),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        retainedFont = await pdf.embedFont(StandardFonts.TimesRomanBoldItalic),
        caller = lease()
      sheet.setRotation(degrees(rotation))
      const prefix = kind === 'partial-object' ? 'Methods: Cell' : 'Methods:',
        changed = kind === 'partial-object' ? 'growth' : 'Cell growth',
        suffix = kind === 'repeated' ? 'Methods:' : 'n = 128'
      for (const [text, x, face] of [
        [prefix, 40, retainedFont],
        [changed, 150, font],
        [suffix, 320, retainedFont],
        ['[1]', 450, font]
      ] as const) {
        sheet.drawText(text, {
          x,
          y: kind === 'multiline' && x === 40 ? 685 : 700,
          size: 12,
          font: face
        })
      }
      sheet.node.set(
        PDFName.of('Annots'),
        pdf.context.obj([
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: [449, 697, 465, 712],
              Border: [0, 0, 0],
              A: { S: 'URI', URI: PDFString.of('https://example.org/reference') }
            })
          )
        ])
      )
      const source = `${prefix} ${changed} ${suffix}[1]`,
        translation =
          kind === 'whitespace'
            ? source.replace('Methods: ', 'Methods:  ')
            : `Methods: ${kind === 'overflow' ? '细胞'.repeat(100) : '细胞生长'} ${suffix}[1]`,
        data = await pdf.save(),
        original = getDocument({ data: data.slice(), useSystemFonts: true })
      let target: ReturnType<typeof getDocument> | undefined
      try {
        const before = await (await original.promise).getPage(1),
          viewport = before.getViewport({ scale: 1 }),
          [x1, y1, x2, y2] = viewport.convertToViewportRectangle([40, 667, 520, 712])
        const result = new PdfTranslationWriter(entry).generate(
          {
            id: 'retained-source-runs',
            data,
            pages: [{ width: viewport.width, height: viewport.height }],
            units: [
              {
                source,
                translation,
                fragments: [
                  {
                    pageNumber: 1,
                    rect: {
                      x: Math.min(x1, x2) / viewport.width,
                      y: Math.min(y1, y2) / viewport.height,
                      width: Math.abs(x2 - x1) / viewport.width,
                      height: Math.abs(y2 - y1) / viewport.height
                    }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
        if (kind === 'overflow') {
          await expect(result).rejects.toMatchObject({
            failure: { code: 'overflow', pageNumber: 1 }
          })
          return
        }
        target = getDocument({ data: (await result)!, useSystemFonts: true })
        const after = await (await target.promise).getPage(1),
          prior = (await before.getTextContent()).items.filter((i) => 'str' in i),
          items = (await after.getTextContent()).items.filter((i) => 'str' in i)
        expect(
          items
            .map((i) => i.str)
            .join('')
            .replace(/\s/g, '')
        ).toBe(translation.replace(/\s/g, ''))
        if (kind === 'multiline') {
          const [oldLink] = await before.getAnnotations(),
            [newLink] = await after.getAnnotations()
          expect(newLink.rect).not.toEqual(oldLink.rect)
          expect(newLink.url).toBe(oldLink.url)
          expect(newLink.rect[2] - newLink.rect[0]).toBeCloseTo(
            oldLink.rect[2] - oldLink.rect[0],
            3
          )
        } else expect(await after.getAnnotations()).toEqual(await before.getAnnotations())
        const labels = kind === 'normal' || kind === 'repeated' ? [prefix, suffix, '[1]'] : ['[1]']
        for (const label of new Set(labels)) {
          const oldItems = prior.filter((i) => i.str === label),
            newItems = items.filter((i) => i.str === label)
          expect(newItems).toHaveLength(oldItems.length)
          oldItems.forEach((old, i) => {
            expect(newItems[i].width).toBeCloseTo(old.width, 4)
            expect(newItems[i].transform.slice(0, 4)).toEqual(old.transform.slice(0, 4))
            if (kind !== 'multiline') expect(newItems[i].transform).toEqual(old.transform)
          })
        }
        if (kind === 'partial-object') expect(items.some((i) => i.str === prefix)).toBe(false)
        if (kind === 'normal' && rotation === 0) {
          const crop = async (page: PDFPageProxy): Promise<Uint8ClampedArray> => {
            const canvas = createCanvas(1224, 1584),
              context = canvas.getContext('2d')
            await page.render({
              canvas: null,
              canvasContext: context as unknown as CanvasRenderingContext2D,
              viewport: page.getViewport({ scale: 2 })
            }).promise
            return context.getImageData(76, 148, 200, 48).data
          }
          expectSamePixels(await crop(after), await crop(before))
        }
      } finally {
        await target?.destroy()
        await original.destroy()
        caller.release()
      }
    }
  )

  it.each([
    'ordered',
    'reversed-annotations',
    'missing',
    'reordered',
    'duplicate',
    'overlap',
    'shared-object',
    'gap-overflow',
    'labels-only'
  ] as const)(
    'preserves reference actions through reflow and rejects ambiguous labels: %s',
    async (kind) => {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        sheet = pdf.addPage([612, 792]),
        caller = lease()
      const labels = ['[1]', '[2]', '[3]'],
        positions = [180, 300, 420]
      sheet.drawText('Cell growth ', { font, x: 40, y: 700, size: 12 })
      for (const [i, label] of labels.entries()) {
        sheet.drawText(label, { font, x: positions[i], y: 700, size: 12 })
        sheet.drawText(i === 2 ? ' in culture.' : ' and growth ', {
          font,
          x: positions[i] + 20,
          y: 700,
          size: 12
        })
      }
      const annotations = positions.map((x, i) =>
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [x - 0.5, 697, x + 15, 712],
            Border: [0, 0, 0],
            ...(i === 1
              ? { Dest: [sheet.ref, 'XYZ', 40, 700, null] }
              : { A: { S: 'URI', URI: PDFString.of('https://example.org/' + i) } })
          })
        )
      )
      if (kind === 'reversed-annotations') annotations.reverse()
      if (kind === 'overlap') {
        pdf.context
          .lookup(annotations[0], PDFDict)
          .set(PDFName.of('Rect'), pdf.context.obj([179.5, 697, 302, 712]))
      }
      if (kind === 'shared-object') annotations.push(annotations[0])
      sheet.node.set(PDFName.of('Annots'), pdf.context.obj(annotations))
      const translation =
        kind === 'missing'
          ? '细胞[1]生长[3]。'
          : kind === 'reordered'
            ? '细胞[2]生长[1]培养[3]。'
            : kind === 'duplicate'
              ? '细胞[1]生长[2]培养[3][2]。'
              : kind === 'gap-overflow'
                ? '细胞[1]' + '生长'.repeat(40) + '([2])培养[3]。'
                : kind === 'labels-only'
                  ? '[1][2][3]'
                  : '细胞[1]生长[2]培养[3]。'
      const data = await pdf.save(),
        original = getDocument({ data: data.slice(), useSystemFonts: true })
      let target: ReturnType<typeof getDocument> | undefined
      try {
        const result = new PdfTranslationWriter(entry).generate(
          {
            id: 'multiple-links',
            data,
            pages: [{ width: 612, height: 792 }],
            units: [
              {
                source: 'Cell growth [1] and growth [2] and growth [3] in culture.',
                translation,
                fragments: [
                  {
                    pageNumber: 1,
                    rect: { x: 40 / 612, y: 80 / 792, width: 520 / 612, height: 45 / 792 }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
        if (!['ordered', 'reversed-annotations', 'gap-overflow', 'reordered'].includes(kind)) {
          await expect(result).rejects.toMatchObject({
            failure: { code: 'annotations', pageNumber: 1 }
          })
          return
        }
        target = getDocument({ data: (await result)!, useSystemFonts: true })
        const before = await (await original.promise).getPage(1),
          after = await (await target.promise).getPage(1)
        const oldLinks = await before.getAnnotations(),
          newLinks = await after.getAnnotations()
        expect(newLinks).toHaveLength(3)
        for (let i = 0; i < oldLinks.length; i++) {
          if (kind === 'gap-overflow' || kind === 'reordered') {
            expect(newLinks[i].rect).not.toEqual(oldLinks[i].rect)
            expect(newLinks[i].rect[2] - newLinks[i].rect[0]).toBeCloseTo(
              oldLinks[i].rect[2] - oldLinks[i].rect[0],
              3
            )
            expect(newLinks[i].rect[3] - newLinks[i].rect[1]).toBeCloseTo(
              oldLinks[i].rect[3] - oldLinks[i].rect[1],
              3
            )
            expect(newLinks[i].rect[0]).toBeGreaterThanOrEqual(40)
            expect(newLinks[i].rect[2]).toBeLessThanOrEqual(560)
            expect(newLinks[i].rect[1]).toBeGreaterThanOrEqual(667)
            expect(newLinks[i].rect[3]).toBeLessThanOrEqual(712)
          } else expect(newLinks[i].rect).toEqual(oldLinks[i].rect)
          expect(newLinks[i].url).toEqual(oldLinks[i].url)
          if (oldLinks[i].dest) {
            expect(newLinks[i].dest.slice(1)).toEqual(oldLinks[i].dest.slice(1))
            expect(await (await target.promise).getPageIndex(newLinks[i].dest[0])).toBe(0)
          }
        }
        const prior = (await before.getTextContent()).items.filter((i) => 'str' in i),
          items = (await after.getTextContent()).items.filter((i) => 'str' in i)
        expect(
          items
            .map((i) => i.str)
            .join('')
            .replace(/\s/g, '')
        ).toBe(translation)
        if (kind === 'gap-overflow') {
          const citation = items.find((i) => i.str === '[2]')!
          const opening = items.find((i) => i.str.trimEnd().endsWith('('))!
          const closing = items.find((i) => i.str.trimStart().startsWith(')'))!
          expect(opening.transform[5]).toBeCloseTo(citation.transform[5], 3)
          expect(closing.transform[5]).toBeCloseTo(citation.transform[5], 3)
        }
        for (const label of labels) {
          const previous = prior.find((i) => i.str === label)!
          const retained = items.find((i) => i.str === label)!
          expect(retained.width).toBeCloseTo(previous.width, 4)
          expect(retained.transform.slice(0, 4)).toEqual(previous.transform.slice(0, 4))
          if (!['gap-overflow', 'reordered'].includes(kind))
            expect(retained.transform).toEqual(previous.transform)
        }
      } finally {
        await target?.destroy()
        await original.destroy()
        caller.release()
      }
    }
  )

  it.each([0, 90, 180, 270])(
    'retains inline anchors on cropped pages rotated %s',
    async (rotation) => {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        sheet = pdf.addPage([612, 792]),
        caller = lease()
      sheet.setCropBox(20, 30, 570, 730)
      sheet.setRotation(degrees(rotation))
      const cos = Math.round(Math.cos((rotation * Math.PI) / 180)),
        sin = Math.round(Math.sin((rotation * Math.PI) / 180)),
        world = (x: number, y: number): [number, number] => [
          240 + cos * x - sin * y,
          400 + sin * x + cos * y
        ]
      const labelX = font.widthOfTextAtSize('Cell growth ', 12) + 1,
        labelWidth = font.widthOfTextAtSize('[1]', 12)
      for (const [text, offset] of [
        ['Cell growth ', 0],
        ['[1]', labelX],
        [' in culture ', labelX + labelWidth + 1],
        ['[2]', labelX + labelWidth + font.widthOfTextAtSize(' in culture ', 12) + 2]
      ] as const) {
        const [x, y] = world(offset, 0)
        sheet.drawText(text, { font, x, y, size: 12, rotate: degrees(rotation) })
      }
      const corners = [world(labelX - 0.1, -3), world(labelX + labelWidth / 2, 12)],
        rect = [
          Math.min(...corners.map((p) => p[0])),
          Math.min(...corners.map((p) => p[1])),
          Math.max(...corners.map((p) => p[0])),
          Math.max(...corners.map((p) => p[1]))
        ]
      const secondCorners = [
        world(labelX + labelWidth + font.widthOfTextAtSize(' in culture ', 12) + 1.9, -3),
        world(labelX + 2 * labelWidth + font.widthOfTextAtSize(' in culture ', 12) + 2.1, 12)
      ]
      const secondRect = [
        Math.min(...secondCorners.map((p) => p[0])),
        Math.min(...secondCorners.map((p) => p[1])),
        Math.max(...secondCorners.map((p) => p[0])),
        Math.max(...secondCorners.map((p) => p[1]))
      ]
      sheet.node.set(
        PDFName.of('Annots'),
        pdf.context.obj([
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: secondRect,
              Border: [0, 0, 0],
              Dest: [sheet.ref, 'Fit']
            })
          ),
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: rect,
              Border: [0, 0, 0],
              Dest: [sheet.ref, 'Fit']
            })
          )
        ])
      )
      const data = await pdf.save(),
        original = getDocument({ data: data.slice(), useSystemFonts: true })
      let target: ReturnType<typeof getDocument> | undefined
      try {
        const { source } = await extractPdfTranslationSource({
          document: await original.promise,
          resourceRequestKey: 'rotated-inline',
          signal: caller.lease.signal
        })
        expect(source.units).toHaveLength(1)
        const translation = '细胞生长[1]培养[2]'
        const output = await new PdfTranslationWriter(entry).generate(
          {
            id: 'rotated-inline',
            data,
            pages: source.pages,
            units: source.units.map((u) => ({ ...u, translation }))
          },
          caller.lease
        )
        target = getDocument({ data: output!, useSystemFonts: true })
        const before = await (await original.promise).getPage(1),
          after = await (await target.promise).getPage(1)
        const oldLinks = await before.getAnnotations(),
          newLinks = await after.getAnnotations()
        expect(newLinks).toHaveLength(2)
        for (let i = 0; i < 2; i++)
          newLinks[i].rect.forEach((value: number, index: number) =>
            expect(value).toBeCloseTo(oldLinks[i].rect[index], 3)
          )
        expect(
          (await after.getTextContent()).items
            .filter((i) => 'str' in i)
            .map((i) => i.str)
            .join('')
            .replace(/\s/g, '')
        ).toBe(translation)
      } finally {
        await target?.destroy()
        await original.destroy()
        caller.release()
      }
    }
  )

  it('rejects sub-word links over changed text and unsupported link actions', async () => {
    for (const kind of ['sub-word', 'launch']) {
      const input = await fixture(),
        pdf = await PDFDocument.load(input.data),
        caller = lease()
      pdf.getPage(0).node.set(
        PDFName.of('Annots'),
        pdf.context.obj([
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: [40, 695, 60, 710],
              A:
                kind === 'launch'
                  ? { S: 'Launch', F: PDFString.of('example.txt') }
                  : { S: 'URI', URI: PDFString.of('https://example.org/') }
            })
          )
        ])
      )
      try {
        await expect(
          new PdfTranslationWriter(entry).generate(
            { ...input, data: await pdf.save() },
            caller.lease
          )
        ).rejects.toMatchObject({ failure: { code: 'annotations', pageNumber: 1 } })
      } finally {
        caller.release()
      }
    }
  })

  it.each(
    readPdfTranslationCases<{
      name: string
      scale: number
      group: 'none' | 'matching' | 'isolated'
      eligible: boolean
    }>('page-sized-form-containers.jsonl')
  )('$name', async ({ scale, group, eligible }) => {
    const leaf = await PDFDocument.create(),
      font = await leaf.embedFont(StandardFonts.Helvetica),
      sourcePage = leaf.addPage([600, 800])
    sourcePage.drawText('The sample remains stable.', { x: 40, y: 700, size: 12, font })
    sourcePage.drawText('Measurements are reproducible.', { x: 40, y: 500, size: 12, font })
    // The Form BBox clips this graphic; flattening must not expose the hidden end.
    sourcePage.drawRectangle({ x: 570, y: 200, width: 80, height: 80, color: rgb(1, 0, 0) })
    const pdf = await PDFDocument.create(),
      embedded = await pdf.embedPage(sourcePage),
      target = pdf.addPage([600, 800])
    target.drawPage(embedded, { x: 30, y: 40, xScale: scale, yScale: scale })
    await pdf.flush()
    if (group !== 'none') {
      const pageGroup = pdf.context.obj({ S: 'Transparency', CS: 'DeviceRGB' }),
        form = pdf.context.lookup(embedded.ref) as unknown as { dict: PDFDict }
      target.node.set(PDFName.of('Group'), pageGroup)
      form.dict.set(
        PDFName.of('Group'),
        group === 'matching'
          ? pageGroup
          : pdf.context.obj({ S: 'Transparency', CS: 'DeviceRGB', I: true })
      )
    }
    const data = await pdf.save(),
      original = getDocument({ data: data.slice(), useSystemFonts: true }),
      caller = lease()
    let translated: ReturnType<typeof getDocument> | undefined
    try {
      const { source } = await extractPdfTranslationSource({
        document: await original.promise,
        resourceRequestKey: 'page-container',
        signal: caller.lease.signal
      })
      const request = {
        id: 'page-container',
        data,
        pages: source.pages,
        units: source.units
          .filter((u) => !u.sourceOnly)
          .map((u) => ({ ...u, translation: '测量结果稳定。' }))
      }
      const generation = new PdfTranslationWriter(entry).generate(request, caller.lease)
      if (!eligible) {
        await expect(generation).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
        return
      }
      const output = await generation
      translated = getDocument({ data: output!, useSystemFonts: true })
      const before = await (await original.promise).getPage(1),
        after = await (await translated.promise).getPage(1)
      const text = (await after.getTextContent()).items
        .filter((i) => 'str' in i)
        .map((i) => i.str)
        .join('')
      expect(text).toContain('测量结果稳定。')
      expect(text).not.toContain('The sample')
      expect(text).not.toContain('Measurements')
      const graphics = async (page: PDFPageProxy): Promise<Uint8ClampedArray> => {
        const viewport = page.getViewport({ scale: 1 }),
          canvas = createCanvas(600, 800),
          context = canvas.getContext('2d')
        await page.render({
          canvas: null,
          canvasContext: context as unknown as CanvasRenderingContext2D,
          viewport
        }).promise
        return context.getImageData(0, 550, 600, 250).data
      }
      expectSamePixels(await graphics(after), await graphics(before))
    } finally {
      await translated?.destroy()
      await original.destroy()
      caller.release()
    }
  })

  it.each(
    readPdfTranslationCases<{ name: string; translation: string }>(
      'native-power-base-adjacency.jsonl'
    )
  )('$name', async ({ translation }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      prefix = 'The measured value a',
      x = 40 + font.widthOfTextAtSize(prefix, 12)
    page.drawText(prefix, { font, x: 40, y: 700, size: 12 })
    page.drawText('2', { font, x, y: 704, size: 8 })
    page.drawText(' remains stable.', { font, x: x + 5, y: 700, size: 12 })
    const caller = lease()
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const data = await new PdfTranslationWriter(entry).generate(
        {
          id: 'power-adjacency',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source: prefix + '2 remains stable.',
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 40 / 600, y: 80 / 800, width: 400 / 600, height: 30 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      task = getDocument({ data: data!, useSystemFonts: true })
      const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
          (i) => 'str' in i
        ),
        base = items.find((i) => i.str.endsWith('a'))!,
        power = items.find((i) => i.str === '2')!
      expect(base).toBeDefined()
      expect(power).toBeDefined()
      expect(Math.abs(power.transform[4] - base.transform[4] - base.width)).toBeLessThan(2)
      expect(power.transform[5] - base.transform[5]).toBeCloseTo(4, 1)
    } finally {
      await task?.destroy()
      caller.release()
    }
  })

  it('retains exact unchanged scientific text bytes, including small italic superscripts', async () => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRomanItalic)
    pdf.addPage([612, 792]).drawText('10² µmol; p = 0.05', { font, x: 40, y: 700, size: 7 })
    const data = await pdf.save(),
      original = getDocument({ data: data.slice(), useSystemFonts: true }),
      caller = lease()
    try {
      const { source } = await extractPdfTranslationSource({
        document: await original.promise,
        resourceRequestKey: 'unchanged',
        signal: caller.lease.signal
      })
      const output = await new PdfTranslationWriter(entry).generate(
        {
          id: 'unchanged',
          data,
          pages: source.pages,
          units: source.units.map((u) => ({ ...u, translation: u.source }))
        },
        caller.lease
      )
      expect(output).toEqual(data)
    } finally {
      await original.destroy()
      caller.release()
    }
  })

  it.each([
    { source: 'SRAM: 19 TB/s (20 MB)', target: 'SRAM：19 TB/s（20 MB）', retained: true },
    { source: 'HBM: 1.5 TB/s (40 GB)', target: 'HBM：1.5 TB/s（40 GB）', retained: true },
    { source: '1 2', target: '12', retained: false },
    { source: 'ℝ', target: 'R', retained: false },
    { source: 'x²', target: 'x2', retained: false },
    { source: '10 MB', target: '10 GB', retained: false },
    { source: 'x + 2', target: 'x - 2', retained: false },
    { source: 'SRAM', target: 'sram', retained: false },
    { source: '10-20', target: '10:20', retained: false },
    { source: '5 µmol', target: '5 μmol', retained: false }
  ])('verifies presentation-only native retention: $source → $target', async (sample) => {
    const pdf = await PDFDocument.create(),
      caller = lease()
    const font = await pdf.embedFont(StandardFonts.TimesRoman)
    pdf.addPage([612, 792]).drawText(sample.source === 'ℝ' ? 'R' : sample.source, {
      font,
      x: 40,
      y: 700,
      size: 9
    })
    if (sample.source === 'ℝ') {
      // Use an explicit mathematical ToUnicode identity. StandardFonts cannot
      // encode this symbol, but the native text must not be folded into Latin R.
      await pdf.flush()
      const dictionary = pdf.context.lookup(font.ref, PDFDict)
      dictionary.set(
        PDFName.of('ToUnicode'),
        pdf.context.register(
          pdf.context.flateStream(
            '/CIDInit /ProcSet findresource begin 12 dict begin begincmap ' +
              '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def ' +
              '/CMapName /MathIdentity def /CMapType 2 def ' +
              '1 begincodespacerange <00> <FF> endcodespacerange ' +
              '1 beginbfchar <52> <211D> endbfchar ' +
              'endcmap CMapName currentdict /CMap defineresource pop end end'
          )
        )
      )
    }
    const data = await pdf.save(),
      unit = {
        source: sample.source,
        translation: sample.target,
        fragments: [
          { pageNumber: 1, rect: { x: 35 / 612, y: 70 / 792, width: 180 / 612, height: 30 / 792 } }
        ]
      },
      writer = new PdfTranslationWriter(entry)
    try {
      const output = await writer.generateDetailed(
        {
          id: 'presentation-retention',
          data,
          pages: [{ width: 612, height: 792 }],
          units: [unit],
          preserveUnsupported: true
        },
        caller.lease
      )
      expect(output).not.toBeNull()
      if (sample.retained) {
        expect(output!.data).toEqual(data)
        expect(output!.layoutFailures).toEqual([])
        // Presentation equivalence cannot bypass verification of actual native ink.
        await expect(
          writer.generateDetailed(
            {
              id: 'presentation-wrong-source',
              data,
              pages: [{ width: 612, height: 792 }],
              units: [
                { ...unit, source: 'HBM: 19 TB/s (20 MB)', translation: 'HBM：19 TB/s（20 MB）' }
              ]
            },
            caller.lease
          )
        ).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
      } else {
        // A real change must either repaint or report a retained-layout failure;
        // it must never silently pass as unchanged mathematical/scientific ink.
        expect(
          output!.layoutFailures.length > 0 || !Buffer.from(output!.data).equals(Buffer.from(data))
        ).toBe(true)
      }
    } finally {
      caller.release()
    }
  })

  it.each(['partial-object', 'nested-form'] as const)(
    'verifies unchanged %s text without claiming deletion ownership',
    async (kind) => {
      const input = await fixture(),
        pdf = await PDFDocument.load(input.data),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        page = pdf.getPage(0),
        caller = lease()
      let x = 40
      const y = 470
      const label = kind === 'partial-object' ? 'FastTree' : '0.3'
      if (kind === 'partial-object') {
        const prefix = 'Results from '
        page.drawText(prefix + label, { x, y, size: 12, font })
        x += font.widthOfTextAtSize(prefix, 12)
      } else {
        const leaf = await PDFDocument.create(),
          leafFont = await leaf.embedFont(StandardFonts.Helvetica),
          leafPage = leaf.addPage([160, 80])
        leafPage.drawText(label, { x: 20, y: 30, size: 12, font: leafFont })
        const wrapper = await PDFDocument.create(),
          wrapperPage = wrapper.addPage([160, 80])
        wrapperPage.drawPage(await wrapper.embedPage(leafPage))
        const [form] = await pdf.embedPdf(await wrapper.save(), [0])
        // Reuse the same nested form twice; neither instance may be changed.
        page.drawPage(form, { x: 40, y: 440 })
        page.drawPage(form, { x: 280, y: 440 })
        x = 60
      }
      const data = await pdf.save(),
        unit = {
          source: label,
          translation: label,
          fragments: [
            {
              pageNumber: 1,
              rect: {
                x: x / 612,
                y: (792 - y - 12) / 792,
                width: font.widthOfTextAtSize(label, 12) / 612,
                height: 16 / 792
              }
            }
          ]
        },
        original = getDocument({ data: data.slice(), useSystemFonts: true }),
        writer = new PdfTranslationWriter(entry)
      let translated: ReturnType<typeof getDocument> | undefined
      const generate = (units: PdfTranslationPdfRequest['units']): Promise<Uint8Array | null> =>
        writer.generate({ ...input, data, units }, caller.lease)
      try {
        expect(await generate([unit])).toEqual(data)
        await expect(
          generate([{ ...unit, source: 'wrong', translation: 'wrong' }])
        ).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
        await expect(
          generate([
            { ...unit, fragments: [{ pageNumber: 1, rect: { ...unit.fragments[0].rect, y: 0.2 } }] }
          ])
        ).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
        // Read-only admission must not make a partial/nested object editable.
        await expect(generate([{ ...unit, translation: '结果' }])).rejects.toMatchObject({
          failure: { code: 'source-mismatch' }
        })
        const output = await writer.generate(
          {
            ...input,
            data,
            units: [...input.units, { ...unit, translation: '结果' }],
            preserveUnsupported: true
          },
          caller.lease
        )
        translated = getDocument({ data: output!, useSystemFonts: true })
        const before = await (await original.promise).getPage(1),
          after = await (await translated.promise).getPage(1)
        const text = (await after.getTextContent()).items
          .filter((item) => 'str' in item)
          .map((item) => item.str)
          .join('')
        expect(text).toContain('测量细胞生长。')
        expect(text).toContain(label)
        const render = async (page: PDFPageProxy): Promise<Buffer> => {
          const viewport = page.getViewport({ scale: 1 }),
            canvas = createCanvas(viewport.width, viewport.height),
            context = canvas.getContext('2d')
          await page.render({
            canvas: null,
            canvasContext: context as unknown as CanvasRenderingContext2D,
            viewport
          }).promise
          return Buffer.from(context.getImageData(0, 200, 612, 592).data)
        }
        expect((await render(after)).equals(await render(before))).toBe(true)
      } finally {
        await translated?.destroy()
        await original.destroy()
        caller.release()
      }
    }
  )

  it.each(['verified', 'numeric-mismatch', 'fragmented-mismatch'] as const)(
    'protects a retained fragment at a changed object boundary: %s',
    async (kind) => {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        caller = lease()
      pdf.addPage([612, 792]).drawText('Results i', { x: 40, y: 470, size: 12, font })
      const boundary = 40 + font.widthOfTextAtSize('Results ', 12)
      const rect = { x: 40 / 612, y: 310 / 792, width: (boundary - 40) / 612, height: 16 / 792 }
      try {
        const input: PdfTranslationPdfRequest = {
          id: 'retained-boundary',
          data: await pdf.save(),
          pages: [{ width: 612, height: 792 }],
          units: [
            { source: 'Results i', translation: '结果', fragments: [{ pageNumber: 1, rect }] }
          ]
        }
        const writer = new PdfTranslationWriter(entry)
        // The whole object fits within the normal two-point glyph-outline tolerance.
        expect(await writer.generate(input, caller.lease)).toBeInstanceOf(Uint8Array)
        expect(
          await writer.generate(
            {
              ...input,
              preserveUnsupported: true,
              units: [
                ...input.units,
                {
                  source:
                    kind === 'verified'
                      ? 'i'
                      : kind === 'numeric-mismatch'
                        ? '1'
                        : 'Unverified fragment',
                  translation: kind === 'verified' ? 'i' : 'unverified',
                  fragments: Array.from({ length: kind === 'fragmented-mismatch' ? 3 : 1 }, () => ({
                    pageNumber: 1,
                    rect: {
                      ...rect,
                      x: boundary / 612,
                      width: font.widthOfTextAtSize('i', 12) / 612
                    }
                  }))
                }
              ]
            },
            caller.lease
          )
        ).toEqual(input.data)
      } finally {
        caller.release()
      }
    }
  )

  it('retains an unverified numeric region while translating independent regions', async () => {
    const input = await fixture(),
      caller = lease()
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const output = await new PdfTranslationWriter(entry).generate(
        {
          ...input,
          preserveUnsupported: true,
          units: [
            ...input.units,
            {
              source: '999',
              translation: '不可替换',
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 40 / 612, y: 180 / 792, width: 220 / 612, height: 35 / 792 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      task = getDocument({ data: output!, useSystemFonts: true })
      const page = await (await task.promise).getPage(1)
      const text = (await page.getTextContent()).items
        .filter((item) => 'str' in item)
        .map((item) => item.str)
        .join('')
      expect(text).toContain('测量细胞生长。')
      expect(text).toContain('p = 0.05; n = 128')
      expect(text).not.toContain('不可替换')
    } finally {
      await task?.destroy()
      caller.release()
    }
  })

  it.each(['kept', 'joined', 'letter', 'number', 'minus'] as const)(
    'matches only engine-verified line-end hyphens: %s',
    async (kind) => {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        page = pdf.addPage([612, 792]),
        caller = lease()
      const count = ['kept', 'joined'].includes(kind) ? 6 : 1
      for (let i = 0; i < count; i++) {
        page.drawText('bio-', { font, x: 40, y: 700 - i * 36, size: 12 })
        page.drawText('medical', { font, x: 40, y: 682 - i * 36, size: 12 })
      }
      const separator = { kept: '-', joined: '', letter: 'Z', number: '2', minus: '−' }[kind]
      const input: PdfTranslationPdfRequest = {
        id: 'hyphens',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source: ('bio' + separator + 'medical ').repeat(count).trim(),
            translation: '医学',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 80 / 792, width: 100 / 612, height: (36 * count) / 792 }
              }
            ]
          }
        ]
      }
      let task: ReturnType<typeof getDocument> | undefined
      try {
        const result = new PdfTranslationWriter(entry).generate(input, caller.lease)
        if (!['kept', 'joined'].includes(kind)) {
          await expect(result.then(() => 'unexpected success')).rejects.toMatchObject({
            failure: { code: 'source-mismatch' }
          })
          return
        }
        task = getDocument({ data: (await result)!, useSystemFonts: true })
        const text = (await (await (await task.promise).getPage(1)).getTextContent()).items
          .filter((item) => 'str' in item)
          .map((item) => item.str)
          .join('')
        expect(text).toBe('医学')
      } finally {
        await task?.destroy()
        caller.release()
      }
    }
  )

  it.each(['outside-edited', 'outside-retained', 'inside', 'boundary', 'second-region'] as const)(
    'scopes unknown-glyph rejection to the source region: %s',
    async (kind) => {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        unknown = await pdf.embedFont(StandardFonts.Courier),
        page = pdf.addPage([612, 792]),
        caller = lease()
      page.drawText('bio-', { font, x: 40, y: 700, size: 12 })
      page.drawText('medical', { font, x: 40, y: 682, size: 12 })
      page.drawText('A', {
        font: unknown,
        x: kind === 'boundary' ? 141 : 40,
        y: kind.startsWith('outside') || kind === 'second-region' ? 500 : 700,
        size: 12
      })
      await mapUnknownGlyph(pdf, unknown)
      const data = await pdf.save()
      const fragments = [
        { pageNumber: 1, rect: { x: 40 / 612, y: 80 / 792, width: 100 / 612, height: 36 / 792 } }
      ]
      if (kind === 'second-region')
        fragments.push({
          pageNumber: 1,
          rect: { x: 40 / 612, y: 280 / 792, width: 20 / 612, height: 20 / 792 }
        })
      let task: ReturnType<typeof getDocument> | undefined
      try {
        const result = new PdfTranslationWriter(entry).generate(
          {
            id: 'regional-hyphens',
            data,
            pages: [{ width: 612, height: 792 }],
            units: [
              {
                source: 'biomedical',
                translation: kind === 'outside-retained' ? 'biomedical' : '医学',
                fragments
              }
            ]
          },
          caller.lease
        )
        if (!kind.startsWith('outside')) {
          await expect(result).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
          return
        }
        const output = (await result)!
        if (kind === 'outside-retained') expect(output).toEqual(data)
        else {
          task = getDocument({ data: output, useSystemFonts: true })
          const text = (await (await (await task.promise).getPage(1)).getTextContent()).items
            .filter((item) => 'str' in item)
            .map((item) => item.str)
            .join('')
          expect(text).toContain('医学')
          expect(text).not.toContain('medical')
        }
      } finally {
        await task?.destroy()
        caller.release()
      }
    }
  )

  it('rejects an unmapped glyph instead of using it as a source wildcard', async () => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      caller = lease()
    pdf.addPage([612, 792]).drawText('A', { font, x: 40, y: 700, size: 12 })
    await mapUnknownGlyph(pdf, font)

    try {
      await expect(
        new PdfTranslationWriter(entry).generate(
          {
            id: 'unknown-glyph',
            data: await pdf.save(),
            pages: [{ width: 612, height: 792 }],
            units: [
              {
                source: 'Z',
                translation: 'Z',
                fragments: [
                  {
                    pageNumber: 1,
                    rect: { x: 40 / 612, y: 80 / 792, width: 20 / 612, height: 20 / 792 }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
      ).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
    } finally {
      caller.release()
    }
  })

  it('does not remove a literal internal hyphen from the source', async () => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      caller = lease()
    pdf.addPage([612, 792]).drawText('well-known', { font, x: 40, y: 700, size: 12 })
    try {
      await expect(
        new PdfTranslationWriter(entry).generate(
          {
            id: 'literal-hyphen',
            data: await pdf.save(),
            pages: [{ width: 612, height: 792 }],
            units: [
              {
                source: 'wellknown',
                translation: 'wellknown',
                fragments: [
                  {
                    pageNumber: 1,
                    rect: { x: 40 / 612, y: 80 / 792, width: 100 / 612, height: 20 / 792 }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
      ).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
    } finally {
      caller.release()
    }
  })

  it('matches long unchanged text without a recursive call stack', async () => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      caller = lease(),
      source = 'i'.repeat(16000)
    pdf.addPage([5000, 100]).drawText(source, { font, x: 10, y: 40, size: 1 })
    const data = await pdf.save()
    try {
      expect(
        await new PdfTranslationWriter(entry).generate(
          {
            id: 'long-source',
            data,
            pages: [{ width: 5000, height: 100 }],
            units: [
              {
                source,
                translation: source,
                fragments: [
                  {
                    pageNumber: 1,
                    rect: { x: 10 / 5000, y: 0.58, width: 4900 / 5000, height: 0.05 }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
      ).toEqual(data)
    } finally {
      caller.release()
    }
  })

  it.each(['cross-page', 'columns', 'overflow', 'duplicate', 'reverse'])(
    'flows a complete paragraph through measured regions: %s',
    async (kind) => {
      const input = await fixture(),
        caller = lease()
      let data = input.data,
        fragments = input.units.flatMap((u) => u.fragments)
      if (kind === 'columns') {
        const pdf = await PDFDocument.create(),
          font = await pdf.embedFont(StandardFonts.Helvetica),
          page = pdf.addPage([612, 792])
        for (const x of [40, 330])
          page.drawText('Cell growth is measured.', { font, x, y: 700, size: 12 })
        data = await pdf.save()
        fragments = [40, 330].map((x) => ({
          pageNumber: 1,
          rect: { ...fragments[0].rect, x: x / 612 }
        }))
      }
      if (kind === 'duplicate') fragments = [fragments[0], fragments[0]]
      if (kind === 'reverse') fragments.reverse()
      const translation = '测量细胞生长。'.repeat(kind === 'overflow' ? 1000 : 10)
      let target: ReturnType<typeof getDocument> | undefined
      try {
        const result = new PdfTranslationWriter(entry).generate(
          {
            ...input,
            data,
            pages: kind === 'columns' ? [input.pages[0]] : input.pages,
            units: [{ source: input.units.map((u) => u.source).join(' '), translation, fragments }]
          },
          caller.lease
        )
        if (['overflow', 'duplicate', 'reverse'].includes(kind)) {
          await expect(result).rejects.toMatchObject({
            failure: { code: kind === 'overflow' ? 'overflow' : 'multi-region' }
          })
          return
        }
        target = getDocument({ data: (await result)!, useSystemFonts: true })
        const document = await target.promise,
          texts = []
        for (let i = 1; i <= document.numPages; i++) {
          const text = (await (await document.getPage(i)).getTextContent()).items
            .filter((item) => 'str' in item)
            .map((item) => item.str)
            .filter((text) => /[\u4e00-\u9fff]/.test(text))
            .join('')
          expect(text.length).toBeGreaterThan(0)
          texts.push(text)
        }
        expect(texts.join('')).toBe(translation)
        if (kind === 'cross-page')
          expect(texts.every((text) => text.length < translation.length)).toBe(true)
      } finally {
        await target?.destroy()
        caller.release()
      }
    }
  )
  it('rejects empty regions without starting a worker and classifies startup failure', async () => {
    const input = await fixture(),
      caller = lease()
    const writer = new PdfTranslationWriter(() => {
      throw new Error('must not start')
    })
    const unit = input.units[1]
    try {
      await expect(
        writer.generate({ ...input, units: [{ ...unit, fragments: [] }] }, caller.lease)
      ).rejects.toMatchObject({ failure: { code: 'invalid-input' } })
      await expect(writer.generate(input, caller.lease)).rejects.toMatchObject({
        failure: { code: 'worker-failed' }
      })
    } finally {
      caller.release()
    }
  })

  it('accepts link omission for content-first reflow requests', async () => {
    const input = await fixture()
    const writer = new PdfTranslationWriter(() => {
      throw new Error('must not start')
    })
    expect(
      writer.valid({
        ...input,
        layout: 'reflow',
        allowLinkOmission: true
      })
    ).toBe(true)
    const navigationPolicy = 'content-first-best-effort' as const
    expect(
      writer.valid({ ...input, layout: 'reflow', navigationPolicy, allowLinkOmission: true })
    ).toBe(true)
    expect(
      writer.valid({ ...input, layout: 'reflow', navigationPolicy, allowLinkOmission: false })
    ).toBe(false)
    expect(
      writer.valid({
        ...input,
        preserveUnsupported: true,
        navigationPolicy,
        allowLinkOmission: true
      })
    ).toBe(false)
  })

  it('writes a single-page translation after the optional form pass exhausts the worker heap', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pdf-form-memory-')),
      caller = lease()
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const path = join(directory, 'worker.mjs')
      await writeFile(
        path,
        `import { workerData } from 'node:worker_threads';
        if (!workerData.skipFormLabels) {
          throw Object.assign(new Error('Fixture worker heap exhausted'), {
            code: 'ERR_WORKER_OUT_OF_MEMORY'
          })
        }
        await import(${JSON.stringify(pathToFileURL(entry()).href)});`
      )
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica),
        page = pdf.addPage([400, 300])
      page.drawText('Cell growth is measured.', { font, size: 12, x: 30, y: 250 })
      const output = await new PdfTranslationWriter(() => path).generateDetailed(
        {
          id: 'optional-form-memory',
          data: await pdf.save(),
          pages: [{ width: 400, height: 300 }],
          preserveUnsupported: true,
          units: [
            {
              source: 'Cell growth is measured.',
              translation: '测量细胞生长。',
              fragments: [{ pageNumber: 1, rect: { x: 0.05, y: 0.1, width: 0.9, height: 0.2 } }]
            }
          ]
        },
        caller.lease
      )
      expect(output?.layoutFailures).toEqual([])
      task = getDocument({ data: output!.data.slice() })
      const translated = await (await task.promise).getPage(1)
      expect((await translated.getTextContent()).items).toContainEqual(
        expect.objectContaining({ str: '测量细胞生长。' })
      )
    } finally {
      await task?.destroy()
      caller.release()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each([
    { layout: undefined, joined: false, incremental: false },
    { layout: undefined, joined: false, incremental: true },
    { layout: undefined, joined: true, incremental: false },
    { layout: 'reflow' as const, joined: false, incremental: false },
    { layout: 'reflow' as const, joined: true, incremental: false }
  ])(
    'keeps healthy pages after a worker failure ($layout, joined=$joined, incremental=$incremental)',
    async ({ layout, joined, incremental }) => {
      const directory = await mkdtemp(join(tmpdir(), 'pdf-partial-')),
        caller = lease()
      let task: ReturnType<typeof getDocument> | undefined
      try {
        const path = join(directory, 'worker.mjs')
        await writeFile(
          path,
          `import { parentPort, workerData } from 'node:worker_threads';
          if (workerData.units.some(u => u.translation === '失败段落。' ||
            (${incremental} && !workerData.incremental && u.translation !== u.source &&
             u.fragments.some(f => f.pageNumber === 1)))) {
            parentPort.postMessage({ failure: { code: 'timeout' } });
          } else await import(${JSON.stringify(pathToFileURL(entry()).href)});`
        )
        const pdf = await PDFDocument.create(),
          font = await pdf.embedFont(StandardFonts.Helvetica)
        for (let i = 0; i < (joined ? 4 : 3); i++)
          pdf.addPage([400, 300]).drawText('Cell growth is measured.', {
            font,
            size: 12,
            x: 30,
            y: 250
          })
        const input: PdfTranslationPdfRequest = {
          id: 'partial',
          layout,
          data: await pdf.save(),
          pages: Array.from({ length: joined ? 4 : 3 }, () => ({ width: 400, height: 300 })),
          preserveUnsupported: true,
          preserveUnmatched: true,
          units: [1, 2, 3].map((number) => ({
            source:
              joined && number === 2
                ? 'Cell growth is measured. Cell growth is measured.'
                : 'Cell growth is measured.',
            translation: number === 2 ? '失败段落。' : '测量细胞生长。',
            fragments: (joined && number === 2
              ? [2, 3]
              : [joined && number === 3 ? 4 : number]
            ).map((pageNumber) => ({
              pageNumber,
              rect: { x: 0.05, y: 0.1, width: 0.9, height: 0.2 }
            }))
          }))
        }
        const baseline = incremental
          ? await new PdfTranslationWriter(entry).generateDetailed(
              {
                ...input,
                units: input.units.map((unit, index) =>
                  index === 1 ? { ...unit, translation: unit.source } : unit
                )
              },
              caller.lease
            )
          : undefined
        const output = await new PdfTranslationWriter(() => path).generateDetailed(
          {
            ...input,
            ...(baseline ? { incremental: { data: baseline.data, pageNumbers: [2, 3] } } : {})
          },
          caller.lease
        )
        expect(output?.layoutFailures).toEqual([
          {
            unitIndex: 1,
            code: 'timeout',
            phase: 'generation',
            pageNumbers: joined ? [2, 3] : [2],
            fragmentCount: joined ? 2 : 1
          }
        ])
        task = getDocument({ data: output!.data.slice() })
        const document = await task.promise
        const texts: string[] = []
        for (let number = 1; number <= document.numPages; number++) {
          const page = await document.getPage(number)
          texts.push(
            (await page.getTextContent()).items
              .flatMap((item) => ('str' in item ? [item.str] : []))
              .join('')
          )
        }
        expect(texts.join('')).toContain('Cell growth is measured.')
        expect(texts.join('').match(/测量细胞生长。/gu)).toHaveLength(2)
        expect(texts.join('')).not.toContain('失败段落。')
        if (layout) expect(output?.reflow?.originalPageNumbers).toContain(2)
      } finally {
        await task?.destroy()
        caller.release()
        await rm(directory, { recursive: true, force: true })
      }
    }
  )

  it.each(['cancel', 'timeout'] as const)(
    'holds the worker slot throughout bounded recovery until %s',
    async (ending) => {
      const directory = await mkdtemp(join(tmpdir(), 'pdf-recovery-')),
        caller = lease(),
        input = { ...(await fixture()), preserveUnsupported: true },
        starts = vi.fn()
      const path = join(directory, 'waiting.mjs')
      await writeFile(path, 'setInterval(() => {}, 1000)')
      const writer = new PdfTranslationWriter(() => {
        starts()
        return path
      })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      try {
        const result = writer.generateDetailed(input, caller.lease).catch(pdfGenerationFailure)
        await vi.advanceTimersByTimeAsync(60000)
        await vi.waitFor(() => expect(starts).toHaveBeenCalledTimes(2))
        await expect(writer.generateDetailed(input, caller.lease)).rejects.toMatchObject({
          failure: { code: 'busy' }
        })
        if (ending === 'cancel') {
          writer.cancel(input.id, caller.lease)
          expect(await result).toBeNull()
          expect(starts).toHaveBeenCalledTimes(2)
        } else {
          await vi.advanceTimersByTimeAsync(30000)
          await vi.waitFor(() => expect(starts).toHaveBeenCalledTimes(3))
          await vi.advanceTimersByTimeAsync(30000)
          expect(await result).toEqual({ code: 'timeout' })
          expect(starts).toHaveBeenCalledTimes(3)
        }
        const retry = writer.generateDetailed(input, caller.lease)
        writer.cancel(input.id, caller.lease)
        expect(await retry).toBeNull()
      } finally {
        caller.release()
        vi.useRealTimers()
        await rm(directory, { recursive: true, force: true })
      }
    }
  )

  it('distinguishes capacity and timeout, reaping workers before allowing a retry', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pdf-generation-'))
    const path = join(directory, 'waiting.mjs')
    await writeFile(path, 'setInterval(() => {}, 1000)')
    const input = await fixture(),
      caller = lease(),
      writer = new PdfTranslationWriter(() => path)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const first = writer.generate(input, caller.lease).catch(pdfGenerationFailure)
      const second = writer
        .generate({ ...input, id: 'second' }, caller.lease)
        .catch(pdfGenerationFailure)
      await expect(writer.generate({ ...input, id: 'third' }, caller.lease)).rejects.toMatchObject({
        failure: { code: 'busy' }
      })
      await expect(writer.generate(input, caller.lease)).rejects.toMatchObject({
        failure: { code: 'busy' }
      })
      await vi.advanceTimersByTimeAsync(60000)
      expect(await first).toEqual({ code: 'timeout' })
      expect(await second).toEqual({ code: 'timeout' })
      const retry = writer.generate(input, caller.lease)
      writer.cancel(input.id, caller.lease)
      expect(await retry).toBeNull()
    } finally {
      caller.release()
      vi.useRealTimers()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('decodes only allowlisted application errors across Electron message wrapping', () => {
    const error = new PdfGenerationError({ code: 'annotations', pageNumber: 2 })
    expect(
      pdfGenerationFailure(new Error(`Error invoking remote method: ${error.message}`))
    ).toEqual({ code: 'annotations', pageNumber: 2 })
    for (const message of [
      'secret source text',
      '[pdf-generation:invented:1]',
      '[pdf-generation:annotations:501]'
    ])
      expect(pdfGenerationFailure(new Error(message))).toEqual({ code: 'worker-failed' })
  })

  it.each([0, 90, 180, 270])('preserves text rotation %s on every page rotation', async (angle) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    for (const rotation of [0, 90, 180, 270]) {
      const page = pdf.addPage([612, 792])
      page.setMediaBox(-60, -40, 612, 792)
      page.setCropBox(-40, -10, 570, 730)
      page.setRotation(degrees(rotation))
      page.drawText('Cell growth is measured.', {
        font,
        x: 240,
        y: 400,
        size: 16,
        rotate: degrees(angle)
      })
      page.drawRectangle({ x: 20, y: 60, width: 100, height: 100 })
    }
    const bytes = await pdf.save(),
      original = getDocument({ data: bytes.slice(), useSystemFonts: true }),
      caller = lease()
    let translated: ReturnType<typeof getDocument> | undefined
    try {
      const document = await original.promise,
        { source } = await extractPdfTranslationSource({
          document,
          resourceRequestKey: 'text-rotation',
          signal: new AbortController().signal
        })
      expect(source.units).toHaveLength(4)
      expect(source.units.filter((unit) => !unit.sourceOnly)).toHaveLength(1)
      const output = await new PdfTranslationWriter(entry).generate(
        {
          id: 'text-rotation',
          data: bytes,
          pages: source.pages,
          units: source.units
            .filter((unit) => !unit.sourceOnly)
            .map((unit) => ({ ...unit, translation: '测量细胞生长。' }))
        },
        caller.lease
      )
      expect(output).toBeInstanceOf(Uint8Array)
      translated = getDocument({ data: output!, useSystemFonts: true })
      const target = await translated.promise
      for (let i = 1; i <= 4; i++) {
        const before = await document.getPage(i),
          after = await target.getPage(i)
        expect(after.rotate).toBe(before.rotate)
        expect(after.view).toEqual(before.view)
        const text = (await after.getTextContent()).items.filter((item) => 'str' in item)
        const translatedPage = before.rotate === angle
        expect(text.map((item) => item.str).join('')).toBe(
          translatedPage ? '测量细胞生长。' : 'Cell growth is measured.'
        )
        const item = text[0],
          sourceItem = (await before.getTextContent()).items.find((item) => 'str' in item)!
        if (!('str' in sourceItem)) throw new Error('missing source text')
        for (let axis = 0; axis < 4; axis++)
          expect(item.transform[axis]).toBeCloseTo(sourceItem.transform[axis], 4)
        expect(Math.hypot(item.transform[4] - 240, item.transform[5] - 400)).toBeLessThan(1)
        const fragment = source.units.find((unit) => unit.fragments[0].pageNumber === i)!
          .fragments[0]
        const render = async (page: PDFPageProxy): Promise<Buffer> => {
          const viewport = page.getViewport({ scale: 1 }),
            canvas = createCanvas(viewport.width, viewport.height),
            context = canvas.getContext('2d')
          await page.render({
            canvas: null,
            canvasContext: context as unknown as CanvasRenderingContext2D,
            viewport
          }).promise
          // Ignore only the admitted replacement rectangle and one antialiasing pixel.
          const r = fragment.rect
          if (translatedPage)
            context.clearRect(
              Math.floor(r.x * viewport.width) - 1,
              Math.floor(r.y * viewport.height) - 1,
              Math.ceil(r.width * viewport.width) + 3,
              Math.ceil(r.height * viewport.height) + 3
            )
          return Buffer.from(context.getImageData(0, 0, canvas.width, canvas.height).data)
        }
        expect((await render(after)).equals(await render(before))).toBe(true)
      }
    } finally {
      await translated?.destroy()
      await original.destroy()
      caller.release()
    }
  })

  it('keeps the 8 pt output minimum across source sizes', async () => {
    const sizes = [8, 7.9999, 7.99, 7.5, 6.3]
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    for (const size of sizes) {
      const page = pdf.addPage([612, 792])
      page.drawText('Cell growth is ', { font, x: 40, y: 700, size })
      page.drawText('measured.', {
        font,
        x: 40 + font.widthOfTextAtSize('Cell growth is ', size),
        y: 700,
        size
      })
    }
    const caller = lease()
    let output: ReturnType<typeof getDocument> | undefined
    try {
      const data = await new PdfTranslationWriter(entry).generate(
        {
          id: 'font-minimum',
          data: await pdf.save(),
          pages: pdf.getPages().map((page) => page.getSize()),
          units: sizes.map((_, index) => ({
            source: 'Cell growth is measured.',
            translation: '细胞生长。',
            fragments: [
              {
                pageNumber: index + 1,
                rect: { x: 40 / 612, y: 80 / 792, width: 200 / 612, height: 30 / 792 }
              }
            ]
          }))
        },
        caller.lease
      )
      output = getDocument({ data: data!, useSystemFonts: true })
      const doc = await output.promise
      for (const [index, size] of sizes.entries()) {
        const items = (await (await doc.getPage(index + 1)).getTextContent()).items
          .filter((i) => 'str' in i)
          .filter((i) => i.str.trim())
        expect(items.map((i) => i.str).join(''), `source size ${size}`).toBe('细胞生长。')
        for (const item of items)
          expect(
            Math.hypot(item.transform[0], item.transform[1]),
            `source size ${size}`
          ).toBeGreaterThanOrEqual(8)
      }
    } finally {
      await output?.destroy()
      caller.release()
    }
  })

  it('retains small source text when its translation cannot fit at 8 pt', async () => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      caller = lease()
    pdf.addPage([612, 792]).drawText('Cell growth.', { font, x: 40, y: 700, size: 6.3 })
    try {
      await expect(
        new PdfTranslationWriter(entry).generate(
          {
            id: 'small-font-overflow',
            data: await pdf.save(),
            pages: [{ width: 612, height: 792 }],
            units: [
              {
                source: 'Cell growth.',
                translation: '测量细胞生长。'.repeat(20),
                fragments: [
                  {
                    pageNumber: 1,
                    rect: { x: 40 / 612, y: 80 / 792, width: 100 / 612, height: 30 / 792 }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
      ).rejects.toMatchObject({ failure: { code: 'overflow', pageNumber: 1 } })
    } finally {
      caller.release()
    }
  })

  it('rejects non-quarter-turn text even with complete object coverage', async () => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    pdf.addPage([612, 792]).drawText('Cell growth is measured.', {
      font,
      x: 40,
      y: 700,
      size: 12,
      rotate: degrees(15)
    })
    const caller = lease()
    try {
      await expect(
        new PdfTranslationWriter(entry).generate(
          {
            id: 'skew',
            data: await pdf.save(),
            pages: [{ width: 612, height: 792 }],
            units: [
              {
                source: 'Cell growth is measured.',
                translation: '测量细胞生长。',
                fragments: [
                  {
                    pageNumber: 1,
                    rect: { x: 20 / 612, y: 0, width: 500 / 612, height: 200 / 792 }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
      ).rejects.toMatchObject({ failure: { code: 'unsupported-layout', pageNumber: 1 } })
    } finally {
      caller.release()
    }
  })

  it.each([0, 90, 180, 270])(
    'maps cropped geometry at page rotation %s while preserving boxes and graphics',
    async (rotation) => {
      const pdf = await PDFDocument.create(),
        font = await pdf.embedFont(StandardFonts.Helvetica)
      const boxes = [
        { media: [0, 0, 612, 792], crop: [20, 30, 570, 730] },
        { media: [-120, -80, 612, 792], crop: [-100, -50, 570, 730] },
        { media: [100, 200, 612, 792], crop: [100, 200, 612, 792] },
        // CropBox exceeds MediaBox: match their intersection, not either raw dictionary.
        { media: [40, 60, 500, 700], crop: [10, 20, 600, 800] }
      ]
      for (const { media, crop } of boxes) {
        const page = pdf.addPage([612, 792])
        page.setRotation(degrees(rotation))
        page.setMediaBox(media[0], media[1], media[2], media[3])
        page.setCropBox(crop[0], crop[1], crop[2], crop[3])
        const left = Math.max(media[0], crop[0]),
          bottom = Math.max(media[1], crop[1]),
          right = Math.min(media[0] + media[2], crop[0] + crop[2]),
          top = Math.min(media[1] + media[3], crop[1] + crop[3])
        const position = (x: number, y: number): { x: number; y: number } => {
          if (rotation === 90) return { x: left + y, y: bottom + x }
          if (rotation === 180) return { x: right - x, y: bottom + y }
          if (rotation === 270) return { x: right - y, y: top - x }
          return { x: left + x, y: top - y }
        }
        page.drawText('Cell growth is measured.', {
          font,
          ...position(40, 80),
          size: 16,
          rotate: degrees(rotation)
        })
        page.drawRectangle({ x: left + 40, y: top - 350, width: 180, height: 180 })
        // Remains in the PDF but outside its visible crop; must not be deleted or exposed.
        page.drawText('Outside crop', {
          font,
          ...position(-200, 80),
          size: 12,
          rotate: degrees(rotation)
        })
      }
      const bytes = await pdf.save(),
        original = getDocument({ data: bytes.slice(), useSystemFonts: true }),
        caller = lease()
      let translated: ReturnType<typeof getDocument> | undefined
      const render = async (page: PDFPageProxy): Promise<Uint8ClampedArray> => {
        const viewport = page.getViewport({ scale: 1 }),
          canvas = createCanvas(viewport.width, viewport.height),
          context = canvas.getContext('2d')
        await page.render({
          canvas: null,
          canvasContext: context as unknown as CanvasRenderingContext2D,
          viewport
        }).promise
        // Everything below the translation region must render identically.
        return context.getImageData(0, 150, canvas.width, canvas.height - 150).data
      }
      try {
        const sourceDocument = await original.promise,
          { source } = await extractPdfTranslationSource({
            document: sourceDocument,
            resourceRequestKey: 'cropped',
            signal: new AbortController().signal
          })
        expect(source.units).toHaveLength(boxes.length)
        const result = await new PdfTranslationWriter(entry).generate(
          {
            id: 'cropped',
            data: bytes,
            pages: source.pages,
            units: source.units.map((unit) => ({ ...unit, translation: '测量细胞生长。' }))
          },
          caller.lease
        )
        expect(result).toBeInstanceOf(Uint8Array)
        const saved = await PDFDocument.load(result!)
        saved.getPages().forEach((page, index) => {
          expect(page.getMediaBox()).toEqual(pdf.getPage(index).getMediaBox())
          expect(page.getCropBox()).toEqual(pdf.getPage(index).getCropBox())
          expect(page.getRotation()).toEqual(pdf.getPage(index).getRotation())
        })
        translated = getDocument({ data: result!, useSystemFonts: true })
        const targetDocument = await translated.promise
        for (let i = 1; i <= boxes.length; i++) {
          const before = await sourceDocument.getPage(i),
            after = await targetDocument.getPage(i),
            viewport = after.getViewport({ scale: 1 })
          expect(after.view).toEqual(before.view)
          expect(viewport.transform).toEqual(before.getViewport({ scale: 1 }).transform)
          const items = (await after.getTextContent()).items.filter((item) => 'str' in item)
          expect(items.map((item) => item.str).join('')).toContain('测量细胞生长。')
          expect(items.map((item) => item.str).join('')).not.toContain('Cell growth')
          const text = items.find((item) => item.str.includes('测量'))!
          const [x, y] = viewport.convertToViewportPoint(text.transform[4], text.transform[5])
          expect(x).toBeCloseTo(40, 0)
          expect(y).toBeGreaterThan(70)
          expect(y).toBeLessThan(90)
          expect(Buffer.from(await render(after)).equals(Buffer.from(await render(before)))).toBe(
            true
          )
        }
        // Remove the crop only for inspection; retained off-page objects remain selectable.
        for (const page of saved.getPages()) page.setCropBox(-500, -500, 2000, 2000)
        for (const page of saved.getPages()) page.setMediaBox(-500, -500, 2000, 2000)
        const expanded = getDocument({ data: await saved.save(), useSystemFonts: true })
        try {
          const doc = await expanded.promise
          for (let i = 1; i <= boxes.length; i++)
            expect(
              (await (await doc.getPage(i)).getTextContent()).items
                .map((item) => ('str' in item ? item.str : ''))
                .join('')
            ).toContain('Outside crop')
        } finally {
          await expanded.destroy()
        }
      } finally {
        await translated?.destroy()
        await original.destroy()
        caller.release()
      }
    }
  )

  it.each(['annotation', 'user-unit', 'clip', 'partial-crop'] as const)(
    'still rejects %s instead of silently changing page content',
    async (kind) => {
      const input = await fixture(),
        pdf = await PDFDocument.load(input.data),
        page = pdf.getPage(0),
        caller = lease()
      if (kind === 'annotation')
        page.node.set(
          PDFName.of('Annots'),
          pdf.context.obj([{ Type: 'Annot', Subtype: 'Widget', Rect: [20, 20, 40, 40] }])
        )
      if (kind === 'user-unit') page.node.set(PDFName.of('UserUnit'), pdf.context.obj(2))
      if (kind === 'partial-crop') page.setCropBox(80, 0, 532, 792)
      if (kind === 'clip') {
        const font = await pdf.embedFont(StandardFonts.Helvetica)
        page.node.delete(PDFName.of('Contents'))
        page.pushOperators(pushGraphicsState(), rectangle(40, 600, 60, 130), clip(), endPath())
        page.drawText('Clipped source', { font, x: 40, y: 700, size: 12 })
        page.pushOperators(popGraphicsState())
      }
      const data = await pdf.save(),
        task = getDocument({ data: data.slice(), useSystemFonts: true })
      try {
        const { source } = await extractPdfTranslationSource({
          document: await task.promise,
          resourceRequestKey: kind,
          signal: new AbortController().signal
        })
        expect(source.units.length).toBeGreaterThan(0)
        await expect(
          new PdfTranslationWriter(entry).generate(
            {
              ...input,
              data,
              pages: source.pages,
              units: source.units.map((unit) => ({ ...unit, translation: '测量细胞生长。' }))
            },
            caller.lease
          )
        ).rejects.toMatchObject({
          failure: {
            code:
              kind === 'annotation'
                ? 'annotations'
                : kind === 'partial-crop'
                  ? 'source-mismatch'
                  : 'unsupported-layout',
            pageNumber: 1
          }
        })
      } finally {
        await task.destroy()
        caller.release()
      }
    }
  )

  it('accepts actual extraction geometry without fixture-supplied margins', async () => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    pdf.addPage([612, 792]).drawText('Cell growth is measured in controlled laboratory cultures.', {
      font,
      x: 40,
      y: 710,
      size: 16
    })
    const bytes = await pdf.save(),
      loading = getDocument({ data: bytes.slice(), useSystemFonts: true })
    const caller = lease()
    try {
      const source = (
        await extractPdfTranslationSource({
          document: await loading.promise,
          resourceRequestKey: 'real',
          signal: new AbortController().signal
        })
      ).source
      expect(source.units).toHaveLength(1)
      const result = await new PdfTranslationWriter(entry).generate(
        {
          id: 'extracted',
          data: bytes,
          pages: source.pages,
          units: source.units.map((u) => ({
            ...u,
            translation: '测量受控实验室培养物中的细胞生长。'
          }))
        },
        caller.lease
      )
      expect(result).toBeInstanceOf(Uint8Array)
    } finally {
      await loading.destroy()
      caller.release()
    }
  })
  it('writes actual selectable Chinese PDF pages and retains nontranslated text', async () => {
    const caller = lease(),
      writer = new PdfTranslationWriter(entry),
      input = await fixture()
    const result = await writer.generate(input, caller.lease)
    expect(result).toBeInstanceOf(Uint8Array)
    expect(result!.length).toBeLessThan(100000)
    const task = getDocument({ data: result!, useSystemFonts: true })
    try {
      const pdf = await task.promise
      expect(pdf.numPages).toBe(2)
      for (let i = 1; i <= 2; i++) {
        const page = await pdf.getPage(i),
          text = (await page.getTextContent()).items
            .map((item) => ('str' in item ? item.str : ''))
            .join('')
        expect(text).toContain('测量细胞生长。')
        expect(text).toContain('p = 0.05; n = 128')
        expect(text).not.toContain('Cell growth is measured.')
        expect(page.getViewport({ scale: 1 })).toMatchObject({
          width: 612,
          height: 792,
          rotation: 0
        })
      }
    } finally {
      await task.destroy()
      caller.release()
    }
  })

  it('expands an underreported fragment to its complete native text object', async () => {
    const caller = lease(),
      input = await fixture(),
      first = input.units[0]
    try {
      const result = await new PdfTranslationWriter(entry).generate(
        {
          ...input,
          id: 'underreported-fragment',
          preserveUnsupported: true,
          units: [
            {
              ...first,
              fragments: [
                {
                  ...first.fragments[0],
                  // The PDF text object is wider than this extracted fragment.
                  // Its complete source still proves that expanding ownership is safe.
                  rect: { ...first.fragments[0].rect, width: 100 / 612 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(result).toBeInstanceOf(Uint8Array)
      const task = getDocument({ data: result!, useSystemFonts: true })
      try {
        const page = await (await task.promise).getPage(1),
          text = (await page.getTextContent()).items
            .map((item) => ('str' in item ? item.str : ''))
            .join('')
        expect(text).toContain('测量细胞生长。')
        expect(text).not.toContain('Cell growth is measured.')
      } finally {
        await task.destroy()
      }
    } finally {
      caller.release()
    }
  })

  it.each(['source', 'overflow', 'glyph', 'dimensions', 'partial-object'] as const)(
    'rejects %s without publishing a partial PDF',
    async (kind) => {
      const caller = lease(),
        input = await fixture()
      const first = input.units[0]
      const request =
        kind === 'source'
          ? { ...input, units: [{ ...first, source: 'Incorrect source' }] }
          : kind === 'overflow'
            ? { ...input, units: [{ ...first, translation: '测量细胞生长。'.repeat(100) }] }
            : kind === 'glyph'
              ? { ...input, units: [{ ...first, translation: '\u{10ffff}' }] }
              : kind === 'dimensions'
                ? { ...input, pages: [{ width: 611, height: 792 }, input.pages[1]] }
                : {
                    ...input,
                    units: [
                      {
                        ...first,
                        fragments: [
                          {
                            pageNumber: 1,
                            rect: { x: 50 / 612, y: 70 / 792, width: 200 / 612, height: 35 / 792 }
                          }
                        ]
                      }
                    ]
                  }
      await expect(
        new PdfTranslationWriter(entry).generate(request, caller.lease)
      ).rejects.toMatchObject({
        failure: {
          code:
            kind === 'source' || kind === 'partial-object'
              ? 'source-mismatch'
              : kind === 'overflow'
                ? 'overflow'
                : kind === 'glyph'
                  ? 'font'
                  : 'unsupported-layout',
          pageNumber: 1
        }
      })
      caller.release()
    }
  )

  it.each(['parent cancel', 'scoped abort'] as const)(
    'cancels only the owning caller and reaps its worker on %s',
    async (reason) => {
      const owner = lease(),
        foreign = lease(),
        writer = new PdfTranslationWriter(entry),
        input = await fixture()
      const execution = new AbortController()
      const scoped = {
        ...owner.lease,
        owner: owner.lease,
        signal: AbortSignal.any([owner.lease.signal, execution.signal])
      }
      const active = writer.generate(input, scoped)
      writer.cancel(input.id, foreign.lease)
      if (reason === 'parent cancel') writer.cancel(input.id, owner.lease)
      else execution.abort()
      expect(await active).toBeNull()
      expect(owner.lease.signal.aborted).toBe(false)
      // The same ID/slot is available after cancellation has resolved.
      expect(await writer.generate(input, foreign.lease)).toBeInstanceOf(Uint8Array)
      owner.release()
      foreign.release()
    }
  )

  it('rejects malformed IPC and already-disconnected callers without starting workers', async () => {
    const owner = lease(),
      writer = new PdfTranslationWriter(() => {
        throw new Error('must not start')
      })
    await expect(writer.generate(null as never, owner.lease)).rejects.toMatchObject({
      failure: { code: 'invalid-input' }
    })
    owner.release()
    await expect(writer.generate(await fixture(), owner.lease)).rejects.toThrow()
  })
})
