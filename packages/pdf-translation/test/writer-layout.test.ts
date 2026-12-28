import { createCanvas, GlobalFonts } from '@napi-rs/canvas'
import { resolve } from './paths.js'
import {
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFRawStream,
  PDFString,
  StandardFonts,
  beginText,
  clip,
  concatTransformationMatrix,
  degrees,
  endPath,
  endText,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  rgb,
  setFontAndSize,
  setTextMatrix,
  showText
} from 'pdf-lib'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { expect, it } from 'vitest'
import { PdfGenerationError, type PdfTranslationPdfRequest } from '../src/contracts/contracts.js'
import { extractPdfTranslationSource } from '../src/reader/extraction/extraction.js'
import { getPdfTranslationTextContent } from '../src/reader/extraction/text-content.js'
import { PdfTranslationWriter } from '../src/writer.js'
import { readPdfTranslationCases } from './fixtures/read-cases.js'
import { TestCallerRegistry } from './support/callers.js'

const entry = (): string => resolve('resources/worker.mjs')
const lease = (): ReturnType<TestCallerRegistry['acquire']> =>
  new TestCallerRegistry().acquire({ leaseId: 'reader', surface: 'electron' })

it('translates prose containing repeated formula baselines instead of retaining the paragraph', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    symbol = await pdf.embedFont(StandardFonts.Symbol),
    page = pdf.addPage([600, 800])
  page.drawText('The ratio ', { font, size: 12, x: 40, y: 700 })
  page.drawText('√', { font: symbol, size: 12, x: 95, y: 707 })
  page.drawText('1 - ', { font, size: 12, x: 104, y: 700 })
  page.drawText('β', { font: symbol, size: 12, x: 129, y: 700 })
  page.drawText('2', { font, size: 8, x: 145, y: 704 })
  page.drawText(' remains stable.', { font, size: 12, x: 151, y: 700 })
  const caller = lease()
  try {
    const data = await new PdfTranslationWriter(entry).generate(
      {
        id: 'formula-baseline-prose',
        preserveUnsupported: true,
        data: await pdf.save(),
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source: 'The ratio √1 - β2 remains stable.',
            translation: '比值\u2060 √1 - β₂ 保持稳定。',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 600, y: 80 / 800, width: 300 / 600, height: 40 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    expect(data).toBeTruthy()
    const document = await getDocument({ data: data!, useSystemFonts: true }).promise,
      items = (await (await document.getPage(1)).getTextContent()).items
        .filter((item) => 'str' in item)
        .map((item) => item.str)
        .join('')
    expect(items).toContain('比值')
    expect(items).not.toContain('The ratio')
    await document.destroy()
  } finally {
    caller.release()
  }
})

it('uses source leading for dense Chinese references without reducing the minimum font size', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([600, 800]),
    caller = lease(),
    source = ['Dense reference one', 'Dense reference two', 'Dense reference end'],
    translation = '汉字'.repeat(12)
  for (const [index, text] of source.entries())
    page.drawText(text, { font, size: 8, x: 40, y: 700 - index * 10 })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const data = await new PdfTranslationWriter(entry).generate(
      {
        id: 'dense-reference',
        data: await pdf.save(),
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source: source.join(' '),
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 600, y: 94 / 800, width: 80 / 600, height: 28.2 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: data! })
    const items = (await (await (await task.promise).getPage(1)).getTextContent()).items
      .filter((item) => 'str' in item)
      .filter((item) => item.str)
    expect(
      items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation)
    expect(items.every((item) => item.transform[3] >= 8)).toBe(true)
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each([1, 2])('preserves raised scientific digits across %s fragments', async (count) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    caller = lease()
  const page = pdf.addPage([600, 800])
  page.drawText('Value x', { font, size: 12, x: 40, y: 700 })
  page.drawText('2', { font, size: 8, x: 40 + font.widthOfTextAtSize('Value x', 12), y: 708 })
  if (count === 2) pdf.addPage([600, 800]).drawText('Tail.', { font, size: 12, x: 40, y: 700 })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const data = await new PdfTranslationWriter(entry).generate(
      {
        id: 'raised-' + count,
        data: await pdf.save(),
        pages: pdf.getPages().map(() => ({ width: 600, height: 800 })),
        units: [
          {
            source: 'Value x2' + (count === 2 ? ' Tail.' : ''),
            translation: '数值x2。' + (count === 2 ? '后续。' : ''),
            fragments: pdf.getPages().map((_, index) => ({
              pageNumber: index + 1,
              rect: { x: 40 / 600, y: 70 / 800, width: 200 / 600, height: 60 / 800 }
            }))
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: data! })
    const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
      (item) => 'str' in item
    )
    const identifier = items.find((item) => item.str.endsWith('x'))!,
      exponent = items.find((item) => item.str === '2')!
    expect(identifier).toBeDefined()
    expect(exponent).toBeDefined()
    expect(exponent.transform[5] - identifier.transform[5]).toBeCloseTo(8, 1)
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each([
  { sourcePrefix: 'Figure', targetPrefix: '图', columns: true },
  { sourcePrefix: 'Fig.', targetPrefix: '圖', columns: false },
  { sourcePrefix: 'Table', targetPrefix: '表', columns: true },
  { sourcePrefix: 'Value', targetPrefix: '值', columns: true }
])(
  'keeps a typed reference prefix with its native panel in the owning region: $sourcePrefix',
  async ({ sourcePrefix, targetPrefix, columns }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      first = pdf.addPage([600, 800]),
      second = columns ? first : pdf.addPage([600, 800]),
      caller = lease(),
      x = columns ? 320 : 40,
      panelX = x + font.widthOfTextAtSize(sourcePrefix + ' ', 12),
      panelWidth = font.widthOfTextAtSize('2(a)', 12),
      translation = `测量结果说明。${targetPrefix} 2(a) 展示结果。`
    first.drawText('A measured outcome', { font, size: 12, x: 40, y: 700 })
    second.drawText(sourcePrefix + ' ', { font, size: 12, x, y: 700 })
    second.drawText('2(a)', { font, size: 12, x: panelX, y: 700 })
    second.drawText(' displays the next result.', {
      font,
      size: 12,
      x: panelX + panelWidth,
      y: 700
    })
    second.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [panelX - 0.1, 697, panelX + panelWidth + 0.1, 709],
            Border: [0, 0, 0],
            A: { S: 'URI', URI: PDFString.of('https://example.org/panel-2a') }
          })
        )
      ])
    )
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const output = await new PdfTranslationWriter(entry).generate(
        {
          id: 'typed-reference-region',
          data: await pdf.save(),
          pages: pdf.getPages().map(() => ({ width: 600, height: 800 })),
          preserveUnsupported: true,
          units: [
            {
              source: `A measured outcome ${sourcePrefix} 2(a) displays the next result.`,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 40 / 600, y: 80 / 800, width: 160 / 600, height: 40 / 800 }
                },
                {
                  pageNumber: columns ? 1 : 2,
                  rect: { x: x / 600, y: 80 / 800, width: 240 / 600, height: 40 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      task = getDocument({ data: output!, useSystemFonts: true })
      const document = await task.promise
      let written = ''
      const located = [] as Array<{ text: string; page: number; transform: number[] }>
      for (let number = 1; number <= document.numPages; number++) {
        const page = await document.getPage(number),
          items = (await page.getTextContent()).items.filter((item) => 'str' in item)
        written += items.map((item) => item.str).join('')
        located.push(
          ...items.map((item) => ({ text: item.str, page: number, transform: item.transform }))
        )
        if (number === (columns ? 1 : 2))
          expect((await page.getAnnotations()).map((annotation) => annotation.url)).toEqual([
            'https://example.org/panel-2a'
          ])
      }
      expect(written.replace(/\s/gu, '')).toBe(translation.replace(/\s/gu, ''))
      const prefix = located.find((item) => item.text.includes(targetPrefix))!,
        panel = located.find((item) => item.text === '2(a)')!
      expect(panel.page).toBe(columns ? 1 : 2)
      expect(panel.transform[4]).toBeGreaterThanOrEqual(x)
      expect(panel.transform[3]).toBe(12)
      if (sourcePrefix === 'Value') {
        // A bare measurement has no typed reference identity. Its prose prefix
        // can use the preceding region without changing the native panel owner.
        expect(prefix.transform[4]).toBeLessThan(x)
      } else {
        expect(prefix.page).toBe(panel.page)
        expect(prefix.transform[4]).toBeGreaterThanOrEqual(x)
        expect(prefix.transform[5]).toBeCloseTo(panel.transform[5], 2)
      }
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each(['clause', 'several lines', 'no punctuation', 'lower right'] as const)(
  'uses a verified clause boundary for an empty column: %s',
  async (shape) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease(),
      left = 'The verified device records measurements',
      right = 'and reports repeatable outcomes.',
      rightY = shape === 'lower right' ? 415 : 700,
      multiline = shape === 'several lines',
      head = multiline
        ? '在多个独立样本上重新检查后研究组确认所有误差均低于规定阈值从而可以采用同一方案继续测量。'
        : '该样本经过独立检查' + (shape === 'no punctuation' ? '' : '，'),
      tail = multiline
        ? '研究组随后按原有步骤检查每个采集记录并将所有可靠结果交给后续的分析团队进行复核。'
        : '随后记录测量结果。',
      leftLines = multiline
        ? [
            'The procedure was checked under the',
            'same conditions with every sample.',
            left,
            'that meet the repeatability threshold.'
          ]
        : [left],
      rightLines = multiline
        ? [right, 'These outcomes go through a second', 'review by a separate research team.']
        : [right]
    for (const [index, text] of leftLines.entries())
      page.drawText(text, { font, size: 10, x: 40, y: 520 - index * 12 })
    for (const [index, text] of rightLines.entries())
      page.drawText(text, { font, size: 10, x: 320, y: rightY - index * 12 })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const output = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'two-column-clause',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          preserveUnsupported: true,
          units: [
            {
              source: [...leftLines, ...rightLines].join(' '),
              translation: head + tail,
              fragments: [
                {
                  pageNumber: 1,
                  rect: {
                    x: 38 / 600,
                    y: 268 / 800,
                    width: 230 / 600,
                    height: (25 + 12 * (leftLines.length - 1)) / 800
                  }
                },
                {
                  pageNumber: 1,
                  rect: {
                    x: 318 / 600,
                    y: (788 - rightY) / 800,
                    width: 230 / 600,
                    height: (25 + 12 * (rightLines.length - 1)) / 800
                  }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(output!.layoutFailures).toEqual([])
      task = getDocument({ data: output!.data.slice(), useSystemFonts: true })
      const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
        (item) => 'str' in item && item.str.trim()
      )
      expect(items.map((item) => item.str).join('')).toBe(head + tail)
      expect(items.every((item) => item.transform[3] === 10)).toBe(true)
      const translatedRight = items
        .filter((item) => item.transform[4] > 300)
        .map((item) => item.str)
        .join('')
      expect(translatedRight).toBe(shape === 'clause' || multiline ? tail : '')
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each(['columns', 'pages', 'reordered-pages'] as const)(
  'reflows a linked paragraph across %s without duplicating text or moving links to another region',
  async (layout) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      first = pdf.addPage([600, 800]),
      second = layout === 'columns' ? first : pdf.addPage([600, 800]),
      caller = lease()
    const fragments = [
      { pageNumber: 1, rect: { x: 40 / 600, y: 80 / 800, width: 200 / 600, height: 60 / 800 } },
      {
        pageNumber: layout === 'columns' ? 1 : 2,
        rect: {
          x: (layout === 'columns' ? 320 : 40) / 600,
          y: 80 / 800,
          width: 200 / 600,
          height: 60 / 800
        }
      }
    ]
    const links = [] as ReturnType<typeof pdf.context.register>[]
    for (const [index, page] of [first, second].entries()) {
      const x = fragments[index].rect.x * 600,
        prose = index ? 'More evidence' : 'One result',
        label = String(index + 1),
        linkX = x + font.widthOfTextAtSize(prose, 12) + 2,
        width = font.widthOfTextAtSize(label, 8)
      page.drawText(prose, { font, size: 12, x, y: 700 })
      page.drawText(label, { font, size: 8, x: linkX, y: 704 })
      links.push(
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [linkX - 0.2, 703, linkX + width + 0.2, 712],
            Border: [0, 0, 0],
            A: { S: 'URI', URI: PDFString.of('https://example.org/' + label) }
          })
        )
      )
      page.node.set(
        PDFName.of('Annots'),
        pdf.context.obj(layout === 'columns' ? links : [links[index]])
      )
    }
    const input: PdfTranslationPdfRequest = {
      id: 'cross-region-' + layout,
      data: await pdf.save(),
      pages: pdf.getPages().map(() => ({ width: 600, height: 800 })),
      preserveUnsupported: true,
      units: [
        {
          source: 'One result1 More evidence2',
          translation:
            layout === 'reordered-pages' ? '更多证据2，一个结果1。' : '一个结果1，更多证据2。',
          fragments
        }
      ]
    }
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const output = await new PdfTranslationWriter(entry).generate(input, caller.lease)
      if (layout === 'reordered-pages') {
        expect(output).toEqual(input.data)
        return
      }
      task = getDocument({ data: output! })
      const document = await task.promise
      let text = ''
      for (let number = 1; number <= document.numPages; number++) {
        const page = await document.getPage(number)
        text += (await page.getTextContent()).items
          .map((item) => ('str' in item ? item.str : ''))
          .join('')
        const annotations = await page.getAnnotations()
        expect(annotations.map((link) => link.url)).toEqual(
          layout === 'columns'
            ? ['https://example.org/1', 'https://example.org/2']
            : ['https://example.org/' + number]
        )
        for (const [index, link] of annotations.entries()) {
          const region = fragments[layout === 'columns' ? index : number - 1].rect
          expect(link.rect[0]).toBeGreaterThanOrEqual(region.x * 600)
          expect(link.rect[2]).toBeLessThanOrEqual((region.x + region.width) * 600)
        }
      }
      expect(text.replace(/\s/gu, '')).toBe(input.units[0].translation)
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each(
  readPdfTranslationCases<{ name: string; marker: string }>('caption-native-footnote-symbols.jsonl')
)('preserves native caption glyphs: $name', async ({ marker }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    symbol = marker === '∗' ? await pdf.embedFont(StandardFonts.Symbol) : font,
    page = pdf.addPage([600, 800]),
    parts = ['Caption ', marker, 'P < .001 and ', marker, 'P < .001.']
  let x = 40
  for (const text of parts) {
    const small = text === marker,
      face = small ? symbol : font,
      size = small ? 8 : 12
    page.drawText(text, { font: face, size, x, y: small ? 704 : 700 })
    x += face.widthOfTextAtSize(text, size)
  }
  const input = {
    id: 'caption-footnote',
    data: await pdf.save(),
    pages: [{ width: 600, height: 800 }],
    units: [
      {
        source: parts.join(''),
        translation: `说明${marker}P < .001；另一组${marker}P < .001。`,
        fragments: [
          {
            pageNumber: 1,
            rect: { x: 40 / 600, y: 80 / 800, width: 400 / 600, height: 80 / 800 }
          }
        ]
      }
    ]
  }
  const caller = lease(),
    writer = new PdfTranslationWriter(entry)
  const data = await writer.generate(input, caller.lease)
  const task = getDocument({ data: data! })
  try {
    const target = await (await task.promise).getPage(1),
      items = (await target.getTextContent()).items.filter((item) => 'str' in item)
    expect(
      items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe(input.units[0].translation.replace(/\s/gu, ''))
    const symbols = items.filter((item) => item.str === marker)
    expect(symbols).toHaveLength(2)
    expect(symbols.every((item) => item.transform[3] === 8)).toBe(true)
    for (const item of symbols) {
      const body = items.find((other) => other.str.startsWith('P'))!
      expect(item.transform[5]).toBeGreaterThan(body.transform[5])
    }
  } finally {
    await task.destroy()
  }
  // A retained symbol must not exempt unrelated missing glyphs from validation.
  if (marker === '∗') {
    input.units[0].translation += '🧪'
    await expect(writer.generate(input, caller.lease)).rejects.toMatchObject({
      failure: { code: 'font' }
    })
  }
})

it.each(['references', 'subscripts', 'formula', 'greek'] as const)(
  'reflows repeated inline %s without changing text, identifiers or link actions',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800])
    const parts =
      kind === 'references'
        ? [
            { text: 'One result', small: false },
            { text: '1', small: true },
            { text: ' and another result', small: false },
            { text: '1', small: true },
            { text: '.', small: false }
          ]
        : kind === 'greek'
          ? [
              { text: 'χ', small: false },
              { text: '2', small: true },
              { text: ' tests compare 2 groups.', small: false }
            ]
          : kind === 'formula'
            ? [
                { text: 'CO', small: false },
                { text: '2', small: true },
                { text: ' was measured in 2 samples.', small: false }
              ]
            : [
                { text: 'Baseline A', small: false },
                { text: '0', small: true },
                { text: ' then A', small: false },
                { text: '1', small: true },
                { text: '.', small: false }
              ]
    const symbolFont = kind === 'greek' ? await pdf.embedFont(StandardFonts.Symbol) : font
    let x = 40
    const annotations: ReturnType<typeof pdf.context.register>[] = []
    for (const part of parts) {
      if (kind === 'references' && part.small) x += 2
      const size = part.small ? 8 : 12,
        y = part.small ? (kind === 'references' || kind === 'greek' ? 704 : 697) : 700,
        partFont = part.text === 'χ' ? symbolFont : font,
        width = partFont.widthOfTextAtSize(part.text, size)
      page.drawText(part.text, { x, y, font: partFont, size })
      if (kind === 'references' && part.small)
        annotations.push(
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: [x - 0.2, y - 1, x + width + 0.2, y + 8],
              Border: [0, 0, 0],
              A: { S: 'URI', URI: PDFString.of('https://example.org/reference/1') }
            })
          )
        )
      x += width + (kind === 'references' && part.small ? 2 : 0)
    }
    if (annotations.length) page.node.set(PDFName.of('Annots'), pdf.context.obj(annotations))
    const source = parts.map((part) => part.text).join(''),
      translation =
        kind === 'references'
          ? '一个结果1与另一个结果1。'
          : kind === 'greek'
            ? '两组采用χ2检验。'
            : kind === 'formula'
              ? '2 个样本中测量 CO2。'
              : '先A1，再A0。',
      caller = lease()
    const data = await new PdfTranslationWriter(entry).generate(
      {
        id: 'inline-' + kind,
        data: await pdf.save(),
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 600, y: 80 / 800, width: 400 / 600, height: 60 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    expect(data).toBeTruthy()
    const task = getDocument({ data: data! })
    try {
      const document = await task.promise,
        target = await document.getPage(1),
        items = (await target.getTextContent()).items.filter((item) => 'str' in item)
      expect(
        items
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, '')
      ).toBe(translation.replace(/\s/gu, ''))
      const links = await target.getAnnotations()
      expect(links).toHaveLength(annotations.length)
      expect(links.every((link) => link.url === 'https://example.org/reference/1')).toBe(true)
      if (kind === 'formula' || kind === 'greek') {
        const subscript = items.find((item) => item.str === '2' && item.transform[3] === 8)!,
          identifier = items.find((item) => item.str.endsWith(kind === 'greek' ? 'χ' : 'CO'))!
        expect(subscript).toBeDefined()
        expect(identifier).toBeDefined()
        expect(subscript.transform[4]).toBeCloseTo(identifier.transform[4] + identifier.width, 0)
        if (kind === 'greek')
          expect(subscript.transform[5]).toBeGreaterThan(identifier.transform[5])
        else expect(subscript.transform[5]).toBeLessThan(identifier.transform[5])
      }
    } finally {
      await task.destroy()
      caller.release()
    }
  }
)

it.each(
  readPdfTranslationCases<{
    name: string
    translation: string
    valid: boolean
    nativeText?: string
    repeated?: boolean
    numericRange?: boolean
  }>('native-math-symbol-font-coverage.jsonl')
)(
  'retains publisher font for a matched inline math symbol: $name',
  async ({ translation, valid, nativeText = '∼', repeated = false, numericRange = false }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      symbol = await pdf.embedFont(StandardFonts.Symbol),
      page = pdf.addPage([600, 800])
    page.drawText('Value x ', { font, size: 12, x: 40, y: 700 })
    const x = 40 + font.widthOfTextAtSize('Value x ', 12)
    page.drawText(nativeText, { font: symbol, size: 12, x, y: 700 })
    let right = x + symbol.widthOfTextAtSize(nativeText, 12)
    if (repeated) {
      const middle = numericRange ? '25% and 11%' : ' y and z '
      page.drawText(middle, { font, size: 12, x: right, y: 700 })
      right += font.widthOfTextAtSize(middle, 12)
      page.drawText(nativeText, { font: symbol, size: 12, x: right, y: 700 })
      right += symbol.widthOfTextAtSize(nativeText, 12)
    }
    page.drawText(numericRange ? '34% is stable.' : ' y is stable.', {
      font,
      size: 12,
      x: right,
      y: 700
    })
    const input = {
      id: 'native-math-font',
      data: await pdf.save(),
      pages: [{ width: 600, height: 800 }],
      units: [
        {
          source: `Value x ${nativeText}${repeated ? `${numericRange ? '25% and 11%' : ' y and z '}${nativeText}` : ''}${numericRange ? '34% is stable.' : ' y is stable.'}`,
          translation,
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 40 / 600, y: 80 / 800, width: 400 / 600, height: 80 / 800 }
            }
          ]
        }
      ]
    }
    const caller = lease(),
      writer = new PdfTranslationWriter(entry)
    try {
      if (!valid) {
        await expect(writer.generate(input, caller.lease)).rejects.toMatchObject({
          failure: { code: 'font' }
        })
        return
      }
      const data = await writer.generate(input, caller.lease),
        task = getDocument({ data: data! })
      try {
        const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
          (item) => 'str' in item
        )
        expect(
          items
            .map((item) => item.str)
            .join('')
            .replace(/\s/gu, '')
        ).toBe(translation.replace(/\s/gu, ''))
        expect(items.filter((item) => item.str === nativeText)).toHaveLength(
          numericRange ? 1 : repeated ? 2 : 1
        )
      } finally {
        await task.destroy()
      }
    } finally {
      caller.release()
    }
  }
)

it.each(
  readPdfTranslationCases<{
    name: string
    preserve: boolean
    clipped?: boolean
    borrowed?: boolean
  }>('embedded-figure-region-preflight.jsonl')
)(
  'preflights embedded figures before changing prose: $name',
  async ({ preserve, clipped, borrowed }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([600, 800])
    const figure = await PDFDocument.create(),
      figurePage = figure.addPage([20, 20])
    figurePage.drawRectangle({ x: 0, y: 0, width: 20, height: clipped ? 200 : 20 })
    const [embedded] = await pdf.embedPdf(await figure.save())
    page.drawPage(embedded, { x: 80, y: 695, width: 20, height: 20 })
    if (!borrowed) page.drawText('Figure label.', { font, size: 12, x: 40, y: 700 })
    const bodyY = borrowed ? 730 : clipped ? 750 : 600
    page.drawText('Body text.', { font, size: 12, x: 40, y: bodyY })
    const input = {
      id: 'embedded-figure',
      preserveUnsupported: preserve,
      data: await pdf.save(),
      pages: [{ width: 600, height: 800 }],
      units: [
        {
          source: 'Figure label.',
          translation: '图中标签。',
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 40 / 600, y: 80 / 800, width: 300 / 600, height: 60 / 800 }
            }
          ]
        },
        {
          source: 'Body text.',
          translation: '正文内容。',
          fragments: [
            {
              pageNumber: 1,
              rect: {
                x: 40 / 600,
                y: (800 - bodyY - 20) / 800,
                width: 300 / 600,
                height: (borrowed ? 60 : 35) / 800
              }
            }
          ]
        }
      ].filter((_, index) => !borrowed || index === 1)
    }
    const caller = lease(),
      writer = new PdfTranslationWriter(entry)
    try {
      if (!preserve) {
        await expect(writer.generate(input, caller.lease)).rejects.toMatchObject({
          failure: { code: 'unsupported-layout' }
        })
        return
      }
      const data = await writer.generate(input, caller.lease),
        task = getDocument({ data: data! })
      try {
        const text = (await (await (await task.promise).getPage(1)).getTextContent()).items
          .map((item) => ('str' in item ? item.str : ''))
          .join('')
        if (!borrowed) expect(text).toContain('Figure label.')
        expect(text).toContain('正文内容。')
        expect(text).not.toContain('Body text.')
      } finally {
        await task.destroy()
      }
    } finally {
      caller.release()
    }
  }
)

it.each(
  readPdfTranslationCases<{ name: string; translation: string }>(
    'scientific-count-native-reflow.jsonl'
  )
)('$name', async ({ translation }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([612, 792]),
    caller = lease()
  const prefix = 'We ran 4 × 10',
    x = 40 + font.widthOfTextAtSize(prefix, 12)
  page.drawText(prefix, { font, x: 40, y: 700, size: 12 })
  page.drawText('5', { font, x, y: 705, size: 8 })
  page.drawText(' trials.', { font, x: x + font.widthOfTextAtSize('5', 8), y: 700, size: 12 })
  const data = await pdf.save(),
    original = getDocument({ data: data.slice(), useSystemFonts: true })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const { source } = await extractPdfTranslationSource({
      document: await original.promise,
      resourceRequestKey: 'scientific-count',
      signal: caller.lease.signal
    })
    expect(source.units).toHaveLength(1)
    expect(source.units[0].source).toBe('We ran 4 × 10⁵ trials.')
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'scientific-count',
        data,
        pages: source.pages,
        units: source.units.map((unit) => ({ ...unit, translation }))
      },
      caller.lease
    )
    target = getDocument({ data: output!, useSystemFonts: true })
    const text = await (await (await target.promise).getPage(1)).getTextContent()
    expect(
      text.items
        .filter((item) => 'str' in item)
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation.replace(/\s/gu, ''))
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; native: string; source: string; accepted?: boolean }>(
    'native-math-source-mismatch.jsonl'
  )
)('$name', async ({ native, source, accepted }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    sheet = pdf.addPage([612, 792]),
    caller = lease()
  sheet.drawText(native, { font, x: 40, y: 700, size: 12 })
  const data = await pdf.save()
  try {
    const request = new PdfTranslationWriter(entry).generate(
      {
        id: 'unproven-math',
        data,
        preserveUnsupported: true,
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source,
            translation: '该数值保持不变。',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 72 / 792, width: 480 / 612, height: 50 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    if (!accepted) {
      await expect(request).rejects.toMatchObject({
        failure: { code: 'source-mismatch', pageNumber: 1 }
      })
    } else {
      const document = await getDocument({ data: (await request)! }).promise
      try {
        const text = (await (await document.getPage(1)).getTextContent()).items
          .map((item) => ('str' in item ? item.str : ''))
          .join('')
        expect(text.replace(/\s/gu, '')).toBe('该数值保持不变。')
      } finally {
        await document.destroy()
      }
    }
  } finally {
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{
    name: string
    headingY: number
    linkTop?: number
    linkBottom?: number
    accepted: boolean
  }>('neighbor-link-hit-area-boundaries.jsonl')
)(
  'checks actual ownership of neighboring link hit areas: $name',
  async ({ headingY, linkTop, linkBottom, accepted }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([600, 800]),
      url = 'https://example.org/reference'
    page.drawText('Linked heading', { font, size: 12, x: 40, y: headingY })
    page.drawText('Nearby body.', { font, size: 12, x: 40, y: 700 })
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [40, linkBottom ?? 710, 120, linkTop ?? headingY + 12],
            A: { S: 'URI', URI: PDFString.of(url) }
          })
        )
      ])
    )
    const caller = lease(),
      writer = new PdfTranslationWriter(entry)
    try {
      const request = writer.generate(
        {
          id: 'neighbor-link',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source: 'Nearby body.',
              translation: '相邻正文。',
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 40 / 600, y: 80 / 800, width: 200 / 600, height: 30 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      if (!accepted) {
        await expect(request).rejects.toMatchObject({ failure: { code: 'annotations' } })
        return
      }
      const task = getDocument({ data: (await request)! })
      try {
        const result = await (await task.promise).getPage(1),
          text = (await result.getTextContent()).items
            .map((item) => ('str' in item ? item.str : ''))
            .join(''),
          annotations = await result.getAnnotations()
        expect(text).toContain('相邻正文。')
        expect(text).toContain('Linked heading')
        expect(text).not.toContain('Nearby body.')
        expect(annotations).toHaveLength(1)
        expect(annotations[0].url).toBe(url)
        expect(annotations[0].rect).toEqual([40, linkBottom ?? 710, 120, linkTop ?? headingY + 12])
      } finally {
        await task.destroy()
      }
    } finally {
      caller.release()
    }
  }
)

it.each(
  readPdfTranslationCases<{
    name: string
    target: string
    rule: boolean
    ruleFirst?: boolean
    priorLink?: boolean
    numerator?: string
    denominator?: string
    denominatorShift?: number
    spacedIndex?: boolean
    accepted: boolean
  }>('native-fraction-prose-reflow.jsonl')
)(
  'retains native fraction glyphs while translating prose: $name',
  async ({
    target,
    rule,
    ruleFirst,
    priorLink,
    numerator = '32',
    denominator = '8',
    denominatorShift = 0,
    spacedIndex,
    accepted
  }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([600, 800]),
      caller = lease(),
      width = font.widthOfTextAtSize(numerator, 8),
      fractionX = priorLink ? 100 : 80
    const drawRule = (): void => {
      page.drawLine({
        start: { x: fractionX, y: 702 },
        end: { x: fractionX + width, y: 702 },
        thickness: 0.4
      })
    }
    if (rule && ruleFirst) drawRule()
    page.drawText('Ratio ', { font, x: 40, y: 700, size: 12 })
    if (priorLink) {
      page.drawText('1', { font, x: 74, y: 700, size: 12 })
      page.node.set(
        PDFName.of('Annots'),
        pdf.context.obj([
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: [73, 699, 82, 713],
              A: { S: 'URI', URI: PDFString.of('https://example.org/reference/1') }
            })
          )
        ])
      )
    }
    page.drawText(numerator, { font, x: fractionX, y: 705, size: 8 })
    page.drawText(denominator, {
      font,
      x: fractionX + (width - font.widthOfTextAtSize(denominator, 8)) / 2 + denominatorShift,
      y: 695,
      size: 8
    })
    if (rule && !ruleFirst) drawRule()
    page.drawText(' samples.', { font, x: fractionX + width + 3, y: 700, size: 12 })
    if (spacedIndex) {
      page.drawText('d', { font, x: 40, y: 680, size: 12 })
      page.drawText('q q', { font, x: 47, y: 678, size: 8 })
    }
    try {
      const request = new PdfTranslationWriter(entry).generate(
        {
          id: 'native-fraction',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source: `Ratio ${priorLink ? '1 ' : ''}${numerator}/${denominator} samples.${spacedIndex ? ' dq q' : ''}`,
              translation: target,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 35 / 600, y: 75 / 800, width: 250 / 600, height: 50 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      if (!accepted) {
        await expect(request).rejects.toMatchObject({ failure: { code: 'annotations' } })
        return
      }
      const task = getDocument({ data: (await request)! })
      try {
        const outputPage = await (await task.promise).getPage(1)
        if (priorLink) {
          const annotations = await outputPage.getAnnotations()
          expect(annotations).toHaveLength(1)
          expect(annotations[0].url).toBe('https://example.org/reference/1')
        }
        const items = (await outputPage.getTextContent()).items.filter(
          (item): item is import('pdfjs-dist/types/src/display/api').TextItem => 'str' in item
        )
        expect(items.map((item) => item.str).join('')).toContain('样本')
        expect(items.map((item) => item.str).join('')).not.toContain('Ratio')
        if (spacedIndex) {
          expect(
            items
              .map((item) => item.str)
              .join('')
              .replace(/\s/gu, '')
          ).toContain('dqq')
          const index = items.find((item) => item.str.replace(/\s/gu, '') === 'qq')!
          expect(index.height).toBeCloseTo(8, 2)
        }
        const top = items.find((item) => item.str === numerator)!,
          bottom = items.find((item) => item.str === denominator)!
        expect(top.height).toBeCloseTo(8, 2)
        expect(bottom.height).toBeCloseTo(8, 2)
        expect(top.transform[5] - bottom.transform[5]).toBeCloseTo(10, 2)
      } finally {
        await task.destroy()
      }
    } finally {
      caller.release()
    }
  }
)

it.each(
  readPdfTranslationCases<{
    name: string
    neighborY: number
    accepted: boolean
    neighborBottom?: number
    neighborText?: string
    neighborSize?: number
    tallPrefix?: boolean
  }>('partial-neighbor-text-edge-trim.jsonl')
)(
  '$name',
  async ({
    neighborY,
    accepted,
    neighborBottom,
    neighborText = 'UPPER',
    neighborSize = 12,
    tallPrefix
  }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([600, 800]),
      caller = lease()
    if (tallPrefix) page.drawText('(', { font, x: 40, y: 700, size: 14 })
    page.drawText('Body text.', { font, x: tallPrefix ? 55 : 40, y: 700, size: 12 })
    page.drawText(neighborText, { font, x: 90, y: neighborY, size: neighborSize })
    try {
      const request = new PdfTranslationWriter(entry).generate(
        {
          id: 'partial-neighbor',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source: tallPrefix ? '(Body text.' : 'Body text.',
              translation: '正文。',
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 35 / 600, y: 87 / 800, width: 110 / 600, height: 23 / 800 }
                }
              ]
            },
            ...(neighborBottom === undefined
              ? []
              : [
                  {
                    source: 'UPPER',
                    translation: 'UPPER',
                    fragments: [
                      {
                        pageNumber: 1,
                        rect: {
                          x: 85 / 600,
                          y: (800 - neighborY - 12) / 800,
                          width: 60 / 600,
                          height: (neighborY + 12 - neighborBottom) / 800
                        }
                      }
                    ]
                  }
                ])
          ]
        },
        caller.lease
      )
      if (!accepted) {
        await expect(request).rejects.toMatchObject({ failure: { code: 'unsupported-layout' } })
        return
      }
      const document = await getDocument({ data: (await request)! }).promise
      try {
        const items = (await (await document.getPage(1)).getTextContent()).items.filter(
          (item): item is import('pdfjs-dist/types/src/display/api').TextItem => 'str' in item
        )
        expect(items.map((item) => item.str).join('')).toContain('正文。')
        const neighbor = items.find((item) => item.str === neighborText)!
        expect(neighbor.transform[4]).toBeCloseTo(90, 3)
        expect(neighbor.transform[5]).toBeCloseTo(neighborY, 3)
        expect(items.map((item) => item.str).join('')).not.toContain('Body text.')
      } finally {
        await document.destroy()
      }
    } finally {
      caller.release()
    }
  }
)

it.each(
  readPdfTranslationCases<{
    name: string
    generated: boolean
    bottom: number
    rejected: boolean
    wrap?: boolean
  }>('native-link-hitbox-versus-glyph-ink.jsonl')
)(
  'fits link glyph ink independently of its unchanged hitbox: $name',
  async ({ generated, bottom, rejected, wrap }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      sheet = pdf.addPage([612, 792]),
      caller = lease(),
      source = 'Cell growth Table 1 improves.',
      prefix = 'Cell growth Table ',
      x = 40 + font.widthOfTextAtSize(prefix, 10),
      width = font.widthOfTextAtSize('1', 10),
      translation = wrap
        ? '细胞'.repeat(5) + '（表1）' + '培养'.repeat(12) + '。'
        : '细胞生长（表1）得到改善。'
    if (generated) sheet.drawText(source, { font, x: 40, y: 700, size: 10 })
    else {
      sheet.drawText(prefix, { font, x: 40, y: 700, size: 10 })
      sheet.drawText('1', { font, x, y: 700, size: 10 })
      sheet.drawText(' improves.', { font, x: x + width, y: 700, size: 10 })
    }
    sheet.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [x - 0.5, bottom, x + width + 0.5, 708.9],
            Border: [0, 0, 0],
            A: { S: 'URI', URI: PDFString.of('https://example.org/reference/1') }
          })
        )
      ])
    )
    const data = await pdf.save(),
      original = getDocument({ data: data.slice(), useSystemFonts: true })
    let target: ReturnType<typeof getDocument> | undefined
    try {
      const result = new PdfTranslationWriter(entry).generate(
        {
          id: 'padded-link-glyph',
          data,
          pages: [{ width: 612, height: 792 }],
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: {
                    x: 40 / 612,
                    y: (792 - 708.5) / 792,
                    width: (wrap ? 150 : 260) / 612,
                    height: (wrap ? 55 : 11) / 792
                  }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      if (rejected) {
        await expect(result).rejects.toMatchObject({
          failure: { code: 'annotations', pageNumber: 1 }
        })
        return
      }
      target = getDocument({ data: (await result)!, useSystemFonts: true })
      const before = await (await original.promise).getPage(1),
        after = await (await target.promise).getPage(1),
        oldLink = (await before.getAnnotations())[0],
        newLink = (await after.getAnnotations())[0]
      expect(
        (await after.getTextContent()).items
          .filter((i) => 'str' in i)
          .map((i) => i.str)
          .join('')
          .replace(/\s/gu, '')
      ).toBe(translation)
      expect(newLink.url).toBe(oldLink.url)
      expect(newLink.rect[2] - newLink.rect[0]).toBeCloseTo(oldLink.rect[2] - oldLink.rect[0], 3)
      expect(newLink.rect[3] - newLink.rect[1]).toBeCloseTo(oldLink.rect[3] - oldLink.rect[1], 3)
      // Publisher hit padding may already extend below the text owner.
      // Reflow must stay inside that original envelope, without enlarging it.
      expect(newLink.rect[1]).toBeGreaterThanOrEqual(
        Math.min(oldLink.rect[1], 708.5 - (wrap ? 55 : 11) - 2) - 0.001
      )
      expect(newLink.rect[3]).toBeLessThanOrEqual(708.5 + 2)
    } finally {
      await target?.destroy()
      await original.destroy()
      caller.release()
    }
  }
)

it.each(
  readPdfTranslationCases<{ name: string; translations: string[] }>(
    'shared-glyph-distinct-unicode.jsonl'
  )
)('keeps separate Unicode identities for shared outlines: $name', async ({ translations }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([612, 792])
  const units = translations.map((translation, index) => {
    const source = `Ordinary source paragraph ${index + 1}.`,
      y = 700 - index * 100
    page.drawText(source, { font, x: 40, y, size: 12 })
    return {
      source,
      translation,
      fragments: [
        {
          pageNumber: 1,
          rect: { x: 40 / 612, y: (792 - y - 20) / 792, width: 500 / 612, height: 60 / 792 }
        }
      ]
    }
  })
  const registry = new TestCallerRegistry(),
    caller = registry.acquire({ leaseId: 'unicode-aliases', surface: 'electron' }),
    writer = new PdfTranslationWriter(() => resolve('resources/worker.mjs'))
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await writer.generate(
      {
        id: 'unicode-aliases',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        units
      },
      caller.lease
    )
    task = getDocument({ data: output! })
    const content = await (await (await task.promise).getPage(1)).getTextContent(),
      text = content.items
        .flatMap((item) => ('str' in item ? [item.str] : []))
        .join('')
        .replace(/\s/gu, '')
    expect(text).toBe(translations.join('').replace(/\s/gu, ''))
    expect(text).toContain('•')
    expect(text).toContain('·')
  } finally {
    await task?.destroy()
    caller.release()
    registry.dispose()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; separator: string }>(
    'native-citation-separator-wrap.jsonl'
  )
)('$name', async ({ separator }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([612, 792]),
    caller = lease(),
    annotations = []
  page.drawText('References ', { font, x: 40, y: 700, size: 12 })
  for (let i = 0; i < 5; i++) {
    const x = 40 + (i % 3) * 25,
      y = 680 - Math.floor(i / 3) * 18,
      label = `[${i + 1}]`
    page.drawText(label, { font, x, y, size: 12 })
    page.drawText(i === 4 ? '.' : ';', {
      font,
      x: x + font.widthOfTextAtSize(label, 12) + 1,
      y,
      size: 12
    })
    annotations.push(
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: [x, y - 2, x + font.widthOfTextAtSize(label, 12), y + 10],
          Border: [0, 0, 0],
          A: { S: 'URI', URI: PDFString.of(`https://example.org/citation/${i + 1}`) }
        })
      )
    )
  }
  page.node.set(PDFName.of('Annots'), pdf.context.obj(annotations))
  const translation =
      '引用（' + Array.from({ length: 5 }, (_, i) => `[${i + 1}]`).join(separator) + '）。',
    data = await pdf.save()
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const bytes = await new PdfTranslationWriter(entry).generate(
      {
        id: 'citation-separator-wrap',
        data,
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source: 'References [1];[2];[3];[4];[5].',
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 80 / 792, width: 85 / 612, height: 100 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    target = getDocument({ data: bytes!, useSystemFonts: true })
    const result = await target.promise,
      p = await result.getPage(1),
      content = await p.getTextContent(),
      links = await p.getAnnotations()
    expect(
      content.items
        .flatMap((x) => ('str' in x ? [x.str] : []))
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation)
    expect(links).toHaveLength(5)
    expect(links.map((x) => x.url)).toEqual(
      Array.from({ length: 5 }, (_, i) => `https://example.org/citation/${i + 1}`)
    )
    expect(new Set(links.map((x) => Math.round(x.rect[1]))).size).toBeGreaterThan(1)
  } finally {
    await target?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; translation: string; rise: number; valid: boolean }>(
    'native-raised-footnote-spelling.jsonl'
  )
)(
  'preserves source-proven raised footnote spelling: $name',
  async ({ translation, rise, valid }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800])
    page.drawText('1', { font, size: 7, x: 40, y: 700 + rise })
    page.drawText('See the supplementary note.', { font, size: 12, x: 44, y: 700 })
    const caller = lease(),
      writer = new PdfTranslationWriter(entry)
    const request = {
      id: 'raised-footnote',
      data: await pdf.save(),
      pages: [{ width: 600, height: 800 }],
      units: [
        {
          source: '1See the supplementary note.',
          translation,
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 40 / 600, y: 80 / 800, width: 350 / 600, height: 50 / 800 }
            }
          ]
        }
      ]
    }
    try {
      if (!valid) {
        await expect(writer.generate(request, caller.lease)).rejects.toMatchObject({
          failure: { code: 'annotations' }
        })
        return
      }
      const data = await writer.generate(request, caller.lease)
      const task = getDocument({ data: data! })
      try {
        const output = await (await task.promise).getPage(1)
        const items = (await output.getTextContent()).items.filter((item) => 'str' in item)
        expect(
          items
            .map((item) => item.str)
            .join('')
            .replace(/\s/gu, '')
            .normalize('NFKC')
        ).toBe(translation.normalize('NFKC'))
        const marker = items.find((item) => item.str === '1')!
        const prose = items.find((item) => item.str.includes('参见'))!
        expect(marker.transform[3]).toBe(7)
        expect(marker.transform[5]).toBeGreaterThan(prose.transform[5])
      } finally {
        await task.destroy()
      }
    } finally {
      caller.release()
    }
  }
)

it.each(
  readPdfTranslationCases<{
    name: string
    rotation: number
    figureTop: number
    figureX?: number
    translated: boolean
  }>('embedded-figure-adjacent-region.jsonl')
)('$name', async ({ rotation, figureTop, figureX = 120, translated }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([600, 800]),
    figure = await PDFDocument.create()
  figure.addPage([20, 20]).drawRectangle({ x: 0, y: 0, width: 20, height: 20 })
  const [embedded] = await pdf.embedPdf(await figure.save())
  page.drawPage(embedded, { x: figureX, y: figureTop - 20, width: 20, height: 20 })
  page.drawText('Figure label.', { font, size: 12, x: 40, y: 700 })
  page.setRotation(degrees(rotation))
  const width = rotation % 180 ? 800 : 600,
    height = rotation % 180 ? 600 : 800,
    rect =
      rotation === 90
        ? { x: 695 / 800, y: 40 / 600, width: 21 / 800, height: 300 / 600 }
        : rotation === 180
          ? { x: 260 / 600, y: 695 / 800, width: 300 / 600, height: 21 / 800 }
          : rotation === 270
            ? { x: 84 / 800, y: 260 / 600, width: 21 / 800, height: 300 / 600 }
            : { x: 40 / 600, y: 84 / 800, width: 300 / 600, height: 21 / 800 },
    caller = lease()
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'adjacent-figure',
        preserveUnsupported: true,
        data: await pdf.save(),
        pages: [{ width, height }],
        units: [
          {
            source: 'Figure label.',
            translation: '图中标签。',
            fragments: [{ pageNumber: 1, rect }]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: output!, useSystemFonts: true })
    const target = await (await task.promise).getPage(1),
      text = (await target.getTextContent()).items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
    expect(text).toContain(translated ? '图中标签。' : 'Figure label.')
    const viewport = target.getViewport({ scale: 1 }),
      canvas = createCanvas(viewport.width, viewport.height),
      context = canvas.getContext('2d')
    await target.render({
      canvas: null,
      canvasContext: context as unknown as CanvasRenderingContext2D,
      viewport
    }).promise
    const [x, y] = viewport.convertToViewportPoint(figureX + 10, figureTop - 10)
    expect([...context.getImageData(Math.floor(x), Math.floor(y), 1, 1).data]).toEqual([
      0, 0, 0, 255
    ])
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{
    name: string
    point: number
    leading: number
    height: number
    translation: string
  }>('native-cjk-line-ink-spacing.jsonl')
)(
  'fits actual CJK ink within separate admitted rows: $name',
  async ({ point, leading, height, translation }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      symbol = await pdf.embedFont(StandardFonts.Symbol),
      page = pdf.addPage([612, 792])
    const lines = Array.from(
      { length: 7 },
      (_, i) =>
        `Synthetic record ${i + 1} describes a separate test line with generic measurements.`
    )
    for (const [i, line] of lines.entries()) {
      page.drawText(line, { font, size: point, x: 108, y: 460 - i * leading })
      if (i !== 4) continue
      const x = 108 + font.widthOfTextAtSize(lines[4], point)
      page.drawText('C ', { font, size: point, x, y: 460 - 4 * leading })
      page.drawText('∼', {
        font: symbol,
        size: point,
        x: x + font.widthOfTextAtSize('C ', point),
        y: 460 - 4 * leading
      })
      page.drawText(' N(0, 1)', {
        font,
        size: point,
        x: x + font.widthOfTextAtSize('C ', point) + symbol.widthOfTextAtSize('∼', point),
        y: 460 - 4 * leading
      })
    }
    lines[4] += 'C ∼ N(0, 1)'
    const caller = lease()
    try {
      const data = await new PdfTranslationWriter(entry).generate(
        {
          id: 'cjk-native-row-spacing',
          data: await pdf.save(),
          pages: [{ width: 612, height: 792 }],
          preserveUnsupported: true,
          units: [
            {
              source: lines.join(' '),
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: {
                    x: 108 / 612,
                    y: (792 - 467.654) / 792,
                    width: 396 / 612,
                    height: height / 792
                  }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      const task = getDocument({ data: data! })
      try {
        const text = (await (await (await task.promise).getPage(1)).getTextContent()).items
          .map((item) => ('str' in item ? item.str : ''))
          .join('')
          .replace(/\s/gu, '')
        expect(text).toBe(translation.replace(/\s/gu, ''))
        expect(text).not.toContain('Synthetic')
      } finally {
        await task.destroy()
      }
    } finally {
      caller.release()
    }
  }
)

it('fits dense mixed-script prose at a bounded intermediate leading', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([600, 800]),
    lines = Array.from(
      { length: 7 },
      (_, i) => `Test row ${i + 1} holds a generic intermediate result for review.`
    ),
    sentence =
      '通用检查，Model Record #000/00-0000.ICA 编号 000/00-0000.Z00（Generic Label 000/00-0000.F00） Mixed RunTag 000/00-0000.V00。检查清单包含 V0，word Mellow Window 000/00-0000.A00（Screen Index 000/00-0000.R0）。 ',
    translation = sentence.repeat(3).slice(0, 382).trimEnd() + '。'
  for (const [i, line] of lines.entries())
    page.drawText(line, { font, size: 8.9664, x: 50, y: 650 - i * 10.96 })
  const caller = lease()
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'bounded-intermediate-leading',
        data: await pdf.save(),
        pages: [{ width: 600, height: 800 }],
        preserveUnsupported: true,
        preserveUnmatched: true,
        units: [
          {
            source: lines.join(' '),
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 50 / 600, y: 143 / 800, width: 242 / 600, height: 75.6 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    expect(output?.layoutFailures).toEqual([])
    task = getDocument({ data: output!.data })
    const items = (await (await (await task.promise).getPage(1)).getTextContent()).items
      .filter((item) => 'str' in item)
      .filter((item) => item.str)
    const text = items.map((item) => item.str).join('')
    expect(text.replace(/\s/gu, '')).toBe(translation.replace(/\s/gu, ''))
    expect(new Set(items.map((item) => item.transform[5].toFixed(3))).size).toBe(8)
    expect(items.every((item) => item.transform[3] >= 8)).toBe(true)
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; top: number; translated: boolean }>(
    'footnote-link-baseline-fit.jsonl'
  )
)('$name', async ({ top, translated }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([600, 800]),
    prefix = 'Work at Lab. Code at ',
    url = 'example.org/code',
    baseline = 62.138,
    source = '*' + prefix + url,
    translation = '*该工作完成于实验室期间。代码可从 ' + url + ' 获取'
  page.drawText('*', { font, size: 6, x: 40, y: 65.947 })
  page.drawText(prefix + url, { font, size: 9, x: 44, y: baseline })
  const linkX = 44 + font.widthOfTextAtSize(prefix, 9),
    uri = 'https://' + url
  page.node.set(
    PDFName.of('Annots'),
    pdf.context.obj([
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: [linkX, 58.153, linkX + font.widthOfTextAtSize(url, 9) + 2, 69.76],
          Border: [0, 0, 0],
          A: { S: 'URI', URI: PDFString.of(uri) }
        })
      )
    ])
  )
  const caller = lease()
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'footnote-baseline',
        data: await pdf.save(),
        preserveUnsupported: true,
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: {
                  x: 40 / 600,
                  y: (800 - top) / 800,
                  width: 400 / 600,
                  height: (top - 60.1) / 800
                }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: output!, useSystemFonts: true })
    const target = await (await task.promise).getPage(1),
      items = (await target.getTextContent()).items,
      text = items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
        .replace(/\s/gu, '')
    expect(text).toBe((translated ? translation : source).replace(/\s/gu, ''))
    expect(await target.getAnnotations()).toEqual([expect.objectContaining({ url: uri })])
    if (translated) {
      const body = items.find((item) => 'str' in item && item.str.includes('该工作'))
      expect(body && 'transform' in body && body.transform[5]).toBeGreaterThan(baseline)
    }
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; neighbor: boolean; translated: boolean }>(
    'oversized-link-hit-area.jsonl'
  )
)('$name', async ({ neighbor, translated }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([600, 800]),
    prefix = 'The method described by ',
    label = 'Parker et al.',
    suffix = ' [2018] is used.',
    source = prefix + label + suffix,
    translation = '遵循 Parker 等人 [2018] 的方法。',
    linkX = 40 + font.widthOfTextAtSize(prefix, 10),
    originalRect = [linkX, 694, linkX + font.widthOfTextAtSize(label, 10), 714],
    uri = 'https://example.org/reference/2018'
  page.drawText(source, { font, size: 10, x: 40, y: 700 })
  if (neighbor) page.drawText('Neighbor', { font, size: 10, x: 65, y: 712 })
  page.node.set(
    PDFName.of('Annots'),
    pdf.context.obj([
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: originalRect,
          Border: [0, 0, 0],
          A: { S: 'URI', URI: PDFString.of(uri) }
        })
      )
    ])
  )
  const caller = lease()
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'oversized-hit-area',
        data: await pdf.save(),
        preserveUnsupported: true,
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 600, y: 90 / 800, width: 380 / 600, height: 12.5 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: output!, useSystemFonts: true })
    const target = await (await task.promise).getPage(1),
      text = (await target.getTextContent()).items
        .map((i) => ('str' in i ? i.str : ''))
        .join('')
        .replace(/\s/gu, ''),
      [link] = await target.getAnnotations()
    expect(text).toContain((translated ? translation : source).replace(/\s/gu, ''))
    expect(link.url).toBe(uri)
    expect(link.rect[2] - link.rect[0]).toBeCloseTo(originalRect[2] - originalRect[0], 3)
    expect(link.rect[3] - link.rect[1]).toBeCloseTo(20, 3)
    if (translated) {
      expect(link.rect[0]).not.toBeCloseTo(originalRect[0], 1)
      expect(link.rect[1]).toBeGreaterThanOrEqual(694 - 0.001)
      expect(link.rect[3]).toBeLessThanOrEqual(714 + 0.001)
    } else {
      expect(text).toContain('Neighbor')
      for (const [index, value] of originalRect.entries())
        expect(link.rect[index]).toBeCloseTo(value, 4)
    }
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{
    name: string
    change: string
    translated?: boolean
    rejected?: boolean
  }>('verified-ink-versus-region-margins.jsonl')
)('$name', async ({ change, translated, rejected }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([600, 800]),
    rotated = change === 'rotated',
    partial = change === 'partial',
    first = 'First glyph.',
    neighbor = partial ? 'Xm' : 'Neighbor.'
  page.drawText(first, {
    font,
    size: 12,
    x: rotated ? 60 : 40,
    y: rotated ? 650 : 700,
    ...(['italic', 'excessive-shear'].includes(change)
      ? { ySkew: degrees(change === 'italic' ? 12 : 25) }
      : {}),
    ...(rotated ? { rotate: degrees(90) } : {})
  })
  page.drawText(neighbor, {
    font,
    size: 12,
    x: rotated ? 74 : 40,
    y: rotated ? 650 : change === 'ink' ? 696 : 686,
    ...(rotated ? { rotate: degrees(90) } : {})
  })
  if (change === 'multi-fragment') page.drawText('Again.', { font, size: 12, x: 40, y: 650 })
  const x = partial ? 40 + font.widthOfTextAtSize('X', 12) : 40,
    request = {
      id: 'ink-margin',
      data: await pdf.save(),
      pages: [{ width: 600, height: 800 }],
      preserveUnsupported: true,
      units: [
        {
          source: first,
          translation: '第一条说明。',
          fragments: [
            {
              pageNumber: 1,
              rect: rotated
                ? { x: 50 / 600, y: 60 / 800, width: 18 / 600, height: 100 / 800 }
                : { x: 40 / 600, y: 90 / 800, width: 150 / 600, height: 14 / 800 }
            }
          ]
        },
        {
          source: partial ? 'm' : change === 'multi-fragment' ? `${neighbor} Again.` : neighbor,
          translation: partial
            ? 'm'
            : change === 'multi-fragment'
              ? `${neighbor} Again.`
              : neighbor,
          fragments: [
            {
              pageNumber: 1,
              rect: rotated
                ? { x: 61 / 600, y: 60 / 800, width: 24 / 600, height: 100 / 800 }
                : {
                    x: x / 600,
                    y: (change === 'ink' ? 90 : change === 'multi-fragment' ? 103 : 102) / 800,
                    width: 120 / 600,
                    height: (change === 'ink' ? 24 : 16) / 800
                  }
            },
            ...(change === 'multi-fragment'
              ? [
                  {
                    pageNumber: 1,
                    rect: { x: 40 / 600, y: 140 / 800, width: 120 / 600, height: 16 / 800 }
                  }
                ]
              : [])
          ]
        }
      ]
    },
    caller = lease(),
    writer = new PdfTranslationWriter(entry)
  try {
    if (rejected) {
      await expect(writer.generate(request, caller.lease)).rejects.toBeDefined()
      return
    }
    const data = await writer.generate(request, caller.lease),
      task = getDocument({ data: data! })
    try {
      const items = (await (await (await task.promise).getPage(1)).getTextContent()).items
      const text = items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
        .replace(/\s/gu, '')
      expect(text.includes('第一条说明。')).toBe(translated)
      expect(text.includes('Firstglyph.')).toBe(!translated)
      expect(text).toContain(neighbor)
      if (partial) {
        const original = getDocument({ data: request.data })
        try {
          const before = await (await (await original.promise).getPage(1)).getTextContent()
          const geometry = (
            values: typeof items
          ): { text: string; transform: number[]; width: number; height: number }[] =>
            values
              .filter((item) => 'str' in item)
              .map((item) => ({
                text: item.str,
                transform: item.transform,
                width: item.width,
                height: item.height
              }))
          expect(geometry(items)).toEqual(geometry(before.items))
        } finally {
          await original.destroy()
        }
      }
    } finally {
      await task.destroy()
    }
  } finally {
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; top: number; height: number; translated: boolean }>(
    'native-font-fit-floor.jsonl'
  )
)('$name', async ({ top, height, translated }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    source = 'Trial result',
    translation = 'Testing A, Research B. 辅助放疗对',
    page = pdf.addPage([612, 792])
  page.drawText(source, { font, x: 40, y: 700, size: 9 })
  const caller = lease()
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'native-font-fit',
        data: await pdf.save(),
        preserveUnsupported: true,
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: {
                  x: 40 / 612,
                  y: (792 - top) / 792,
                  width: 256.75 / 612,
                  height: height / 792
                }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: output!, useSystemFonts: true })
    const target = await (await task.promise).getPage(1),
      items = (await target.getTextContent()).items.filter((i) => 'str' in i)
    expect(items.map((i) => i.str).join('')).toBe(translated ? translation : source)
    if (translated)
      for (const item of items) {
        expect(Math.hypot(item.transform[0], item.transform[1])).toBeGreaterThanOrEqual(8)
        expect(Math.hypot(item.transform[0], item.transform[1])).toBeLessThan(9)
      }
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; pages: number[]; unchanged: number[] }>(
    'native-planning-page-reuse.jsonl'
  )
)(
  'preserves page ownership through planning snapshot lifecycle: $name',
  async ({ pages, unchanged }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    pdf.addPage([612, 792])
    pdf.addPage([612, 792])
    const units = pages.map((pageNumber, index) => {
      const source = `Sample ${index + 1}.`,
        translation = unchanged.includes(index) ? source : `样本${index + 1}。`,
        y = 700 - index * 65
      pdf.getPage(pageNumber - 1).drawText(source, { font, x: 40, y, size: 12 })
      return {
        source,
        translation,
        fragments: [
          {
            pageNumber,
            rect: { x: 40 / 612, y: (792 - y - 15) / 792, width: 220 / 612, height: 35 / 792 }
          }
        ]
      }
    })
    const registry = new TestCallerRegistry(),
      caller = registry.acquire({ leaseId: 'page-reuse', surface: 'electron' })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const output = await new PdfTranslationWriter(entry).generate(
        {
          id: 'page-reuse',
          data: await pdf.save(),
          pages: [
            { width: 612, height: 792 },
            { width: 612, height: 792 }
          ],
          units
        },
        caller.lease
      )
      task = getDocument({ data: output! })
      const document = await task.promise
      for (let pageNumber = 1; pageNumber <= 2; pageNumber++) {
        const text = (await (await document.getPage(pageNumber)).getTextContent()).items
          .filter((item) => 'str' in item)
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, '')
        for (const unit of units) {
          if (unit.fragments[0].pageNumber === pageNumber)
            expect(text).toContain(unit.translation.replace(/\s/gu, ''))
          else expect(text).not.toContain(unit.translation.replace(/\s/gu, ''))
        }
      }
    } finally {
      await task?.destroy()
      caller.release()
      registry.dispose()
    }
  }
)

it.each(
  readPdfTranslationCases<{ name: string; crossPage: boolean; accepted: boolean }>(
    'generated-link-fragment-reflow.jsonl'
  )
)('$name', async ({ crossPage, accepted }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([600, 800]),
    nextPage = crossPage ? pdf.addPage([600, 800]) : page,
    caller = lease()
  page.drawText('Start method.', { font, size: 12, x: 40, y: 700 })
  nextPage.drawText('See Fig. 2 next.', { font, size: 12, x: 40, y: 650 })
  const left = 40 + font.widthOfTextAtSize('See ', 12),
    right = left + font.widthOfTextAtSize('Fig. 2', 12)
  nextPage.node.set(
    PDFName.of('Annots'),
    pdf.context.obj([
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: [left, 648, right, 661],
          Border: [0, 0, 0],
          A: { S: 'URI', URI: PDFString.of('https://example.org/figure/2') }
        })
      )
    ])
  )
  const translation = '见图2，应用这个方法进行测量并且记录所有结果。'
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const request = new PdfTranslationWriter(entry).generate(
      {
        id: 'generated-link-reflow',
        data: await pdf.save(),
        pages: Array.from({ length: crossPage ? 2 : 1 }, () => ({ width: 600, height: 800 })),
        units: [
          {
            source: 'Start method. See Fig. 2 next.',
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 600, y: 87 / 800, width: 110 / 600, height: 18 / 800 }
              },
              {
                pageNumber: crossPage ? 2 : 1,
                rect: { x: 40 / 600, y: 137 / 800, width: 110 / 600, height: 18 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    if (!accepted) {
      await expect(request).rejects.toBeInstanceOf(PdfGenerationError)
      return
    }
    task = getDocument({ data: (await request)!, useSystemFonts: true })
    const output = await (await task.promise).getPage(1),
      text = (await output.getTextContent()).items
        .flatMap((item) => ('str' in item ? [item.str] : []))
        .join('')
        .replace(/\s/gu, ''),
      links = await output.getAnnotations()
    expect(text).toBe(translation)
    expect(links).toHaveLength(1)
    expect(links[0].url).toBe('https://example.org/figure/2')
    expect(links[0].rect[1]).toBeGreaterThan(680)
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{
    name: string
    baseline: number
    outsideX?: boolean
    translated: boolean
  }>('tall-footnote-hit-area-prose.jsonl')
)('$name', async ({ baseline, outsideX, translated }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([600, 800]),
    caller = lease(),
    linkRect = [outsideX ? 20 : 40, 698, 120, 738]
  page.drawText('Author', { font, x: 40, y: 700, size: 12 })
  page.drawText('*', { font, x: 80, y: 706, size: 7 })
  page.drawText('Research institute', { font, x: 40, y: baseline, size: 12 })
  page.drawText('Contact details', { font, x: 40, y: 677, size: 12 })
  page.drawText('Untouched neighbor', { font, x: 250, y: 690, size: 12 })
  page.node.set(
    PDFName.of('Annots'),
    pdf.context.obj([
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: linkRect,
          Border: [0, 0, 0],
          A: { S: 'URI', URI: PDFString.of('https://example.org/author-note') }
        })
      )
    ])
  )
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const data = (await new PdfTranslationWriter(entry).generate(
      {
        id: 'tall-footnote-affiliation',
        preserveUnsupported: true,
        data: await pdf.save(),
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source: 'Author* Research institute Contact details',
            translation: 'Author* 科研机构 联系方式',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 600, y: 85 / 800, width: 140 / 600, height: 43 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    ))!
    task = getDocument({ data, useSystemFonts: true })
    const output = await (await task.promise).getPage(1),
      items = (await output.getTextContent()).items.filter((item) => 'str' in item),
      text = items.map((item) => item.str).join(''),
      links = await output.getAnnotations()
    expect(text.includes('科研机构')).toBe(translated)
    expect(text.includes('Research institute')).toBe(!translated)
    expect(text).toContain('Untouched neighbor')
    expect(links).toHaveLength(1)
    expect(links[0].url).toBe('https://example.org/author-note')
    links[0].rect.forEach((n: number, i: number) => expect(n).toBeCloseTo(linkRect[i], 2))
    const marker = items.find((item) => item.str === '*')!
    expect(marker.transform[4]).toBeCloseTo(80, 2)
    expect(marker.transform[5]).toBeCloseTo(706, 2)
    expect(marker.height).toBeCloseTo(7, 2)
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it('uses reserved space above the source baseline for wrapped prose with a raised exponent', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([600, 800]),
    caller = lease(),
    source = 'Estimate x2.',
    translation = '此处给出关于变量x2的完整定义以及需要满足的条件。'
  page.drawText('Estimate x', { font, x: 40, y: 700, size: 12 })
  const at = 40 + font.widthOfTextAtSize('Estimate x', 12)
  page.drawText('2', { font, x: at, y: 704, size: 8 })
  page.drawText('.', { font, x: at + font.widthOfTextAtSize('2', 8), y: 700, size: 12 })
  const data = await new PdfTranslationWriter(entry).generate(
    {
      id: 'borrowed-top',
      data: await pdf.save(),
      pages: [{ width: 600, height: 800 }],
      units: [
        {
          source,
          translation,
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 40 / 600, y: 72 / 800, width: 120 / 600, height: 38 / 800 }
            }
          ]
        }
      ]
    },
    caller.lease
  )
  const task = getDocument({ data: data! })
  try {
    const content = await (await (await task.promise).getPage(1)).getTextContent()
    expect(
      content.items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation)
  } finally {
    await task.destroy()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; fontSize: number; source: string; translation: string }>(
    'small-chart-label-font-floor.jsonl'
  )
)('$name', async ({ fontSize, source, translation }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([600, 800]),
    caller = lease()
  page.drawText(source, { font, size: fontSize, x: 40, y: 700 })
  const width = font.widthOfTextAtSize(source, fontSize) + 1
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const data = await new PdfTranslationWriter(entry).generate(
      {
        id: 'small-chart-label',
        data: await pdf.save(),
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: {
                  x: 40 / 600,
                  y: (100 - fontSize * 0.8) / 800,
                  width: width / 600,
                  height: fontSize / 800
                }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: data! })
    const items = (await (await (await task.promise).getPage(1)).getTextContent()).items
      .filter((item) => 'str' in item)
      .filter((item) => item.str.trim())
    expect(items.map((item) => item.str).join('')).toBe(translation)
    for (const item of items) {
      expect(item.height).toBeGreaterThanOrEqual(fontSize - 0.001)
      expect(item.height).toBeLessThanOrEqual(fontSize + 0.5)
      expect(item.transform[4]).toBeGreaterThanOrEqual(39.999)
      expect(item.transform[4] + item.width).toBeLessThanOrEqual(40 + width + 0.001)
    }
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; label: string; translation: string }>(
    'native-citation-punctuation-descenders.jsonl'
  )
)('$name', async ({ label, translation }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([600, 800]),
    caller = lease(),
    x = 60,
    width = font.widthOfTextAtSize(label, 10),
    source = `See ${label} for details.`
  page.drawText('See ', { font, size: 10, x: 40, y: 700 })
  page.drawText(label, { font, size: 10, x, y: 700 })
  page.drawText(' for details.', { font, size: 10, x: x + width, y: 700 })
  const rect = [x + 1, 699, x + width - 1, 708]
  page.node.set(
    PDFName.of('Annots'),
    pdf.context.obj([
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: rect,
          Border: [0, 0, 0],
          A: { S: 'URI', URI: PDFString.of('https://example.org/citation') }
        })
      )
    ])
  )
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const data = await new PdfTranslationWriter(entry).generate(
      {
        id: 'citation-ink',
        data: await pdf.save(),
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 600, y: 90 / 800, width: 140 / 600, height: 50 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    target = getDocument({ data: data!, useSystemFonts: true })
    const output = await (await target.promise).getPage(1),
      annotation = (await output.getAnnotations())[0]
    expect(
      (await output.getTextContent()).items
        .map((i) => ('str' in i ? i.str : ''))
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation.replace(/\s/gu, ''))
    expect(annotation.url).toBe('https://example.org/citation')
    expect(annotation.rect[2] - annotation.rect[0]).toBeCloseTo(rect[2] - rect[0], 3)
    expect(annotation.rect[3] - annotation.rect[1]).toBeCloseTo(rect[3] - rect[1], 3)
    expect(annotation.rect).not.toEqual(rect)
  } finally {
    await target?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; ruleY: number; translated: boolean }>(
    'raster-rule-grazing-header.jsonl'
  )
)('$name', async ({ ruleY, translated }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([612, 792]),
    canvas = createCanvas(1, 1),
    caller = lease()
  canvas.getContext('2d').fillRect(0, 0, 1, 1)
  const image = await pdf.embedPng(canvas.toBuffer('image/png'))
  page.drawImage(image, { x: 30, y: ruleY, width: 150, height: 0.4 })
  page.drawText('Header', { font, size: 12, x: 40, y: 700 })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const data = await new PdfTranslationWriter(entry).generate(
      {
        id: 'raster-rule-header',
        data: await pdf.save(),
        preserveUnsupported: true,
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source: 'Header',
            translation: '表头',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 82 / 792, width: 110 / 612, height: 15 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: data!, useSystemFonts: true })
    const output = await (await task.promise).getPage(1),
      items = (await output.getTextContent()).items.filter((item) => 'str' in item),
      text = items.map((item) => item.str).join('')
    expect(text).toBe(translated ? '表头' : 'Header')
    if (translated) {
      const native = items[0]
      expect(native.transform[3]).toBeGreaterThanOrEqual(8)
      expect(native.transform[5]).toBeLessThan(ruleY)
    }
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each([false, true])(
  'localizes parenthesized URL text while preserving the original action (%s)',
  async (uriIncludesParenthesis) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([600, 800]),
      url = 'https://example.org/trial/',
      prefix = 'Registration (',
      source = `${prefix}${url}) completed.`,
      translation = `注册（${url}）完成。`,
      uri = url + (uriIncludesParenthesis ? ')' : ''),
      linkX = 40 + font.widthOfTextAtSize(prefix, 10),
      caller = lease()
    page.drawText(source, { font, size: 10, x: 40, y: 700 })
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [linkX, 698, linkX + font.widthOfTextAtSize(url + ')', 10), 710],
            Border: [0, 0, 0],
            A: { S: 'URI', URI: PDFString.of(uri.replaceAll(')', '\\)')) }
          })
        )
      ])
    )
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const data = await new PdfTranslationWriter(entry).generate(
        {
          id: 'parenthesized-url',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 36 / 600, y: 88 / 800, width: 450 / 600, height: 28 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      task = getDocument({ data: data!.slice(), useSystemFonts: true })
      const target = await (await task.promise).getPage(1)
      const text = (await target.getTextContent()).items
        .map((i) => ('str' in i ? i.str : ''))
        .join('')
        .replace(/\s/gu, '')
      expect(text).toBe(translation)
      const output = await PDFDocument.load(data!)
      expect(
        output
          .getPage(0)
          .node.Annots()!
          .lookup(0, PDFDict)
          .lookup(PDFName.of('A'), PDFDict)
          .lookup(PDFName.of('URI'), PDFString)
          .decodeText()
      ).toBe(uri)
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each(['redundant', 'effective', 'blank', 'single-letter'] as const)(
  'preserves effective clipping while translating %s clipped text',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([600, 800]),
      source = kind === 'single-letter' ? 'T' : 'A complete caption.',
      translation = kind === 'single-letter' ? '总计' : '完整的图注。',
      caller = lease()
    page.pushOperators(
      pushGraphicsState(),
      rectangle(35, 695, kind === 'effective' ? 35 : 300, 25),
      clip(),
      endPath()
    )
    page.drawText(kind === 'blank' ? ' ' : source, { font, size: 10, x: 40, y: 700 })
    page.pushOperators(popGraphicsState())
    if (kind === 'blank') page.drawText(source, { font, size: 10, x: 40, y: 700 })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const data = await new PdfTranslationWriter(entry).generate(
        {
          id: 'clipped-caption',
          data: await pdf.save(),
          preserveUnsupported: true,
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 35 / 600, y: 85 / 800, width: 300 / 600, height: 25 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      task = getDocument({ data: data!, useSystemFonts: true })
      const target = await (await task.promise).getPage(1)
      const text = (await target.getTextContent()).items
        .map((i) => ('str' in i ? i.str : ''))
        .join('')
        .replace(/\s/gu, '')
      expect(text).toBe((kind === 'effective' ? source : translation).replace(/\s/gu, ''))
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each(
  readPdfTranslationCases<{
    name: string
    cells: string[]
    translations: Array<string | null>
    gap: number
    width?: number
    rule?: boolean
    sourceItems?: boolean
    crop?: number
    splitItems?: boolean
    scale?: number
    ligature?: boolean
  }>('shared-native-table-run-replacement.jsonl')
)(
  '$name',
  async ({
    cells,
    translations,
    gap,
    width,
    rule,
    sourceItems,
    splitItems,
    scale = 1,
    ligature = false,
    crop = 0
  }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(ligature ? StandardFonts.TimesRoman : StandardFonts.Helvetica),
      page = pdf.addPage([612, 792]),
      caller = lease(),
      separator = ' '.repeat(gap),
      // Standard-font drawText emits one Tj without kerning adjustments;
      // widthOfTextAtSize includes kerning pairs that are not painted.
      runWidth = (value: string): number =>
        (ligature ? (value.match(/fi|./gu) ?? []) : [...value]).reduce(
          // Times /fi has a 556-unit native advance; it is one glyph,
          // distinct from the standard font's two-letter kerning pair.
          (sum, char) =>
            sum + (ligature && char === 'fi' ? 5.56 : font.widthOfTextAtSize(char, 10)),
          0
        )
    const positions = cells.map(
      (_, i) => 40 + runWidth(cells.slice(0, i).join(separator) + (i ? separator : ''))
    )
    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(1, 0, 0, scale, 0, 700 * (1 - scale))
    )
    page.drawText(ligature ? cells.join(separator).replace(/fi/gu, 'A') : cells.join(separator), {
      font,
      size: 10,
      x: 40,
      y: 700
    })
    page.pushOperators(popGraphicsState())
    if (ligature) {
      await pdf.flush()
      const dict = pdf.context.lookup(font.ref, PDFDict)
      dict.set(
        PDFName.of('Encoding'),
        pdf.context.obj({
          Type: 'Encoding',
          BaseEncoding: 'WinAnsiEncoding',
          Differences: [65, 'fi']
        })
      )
      dict.set(
        PDFName.of('ToUnicode'),
        pdf.context.register(
          pdf.context.stream(
            '/CIDInit /ProcSet findresource begin\n' +
              '12 dict begin begincmap\n' +
              '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n' +
              '/CMapName /LigatureMap def /CMapType 2 def\n' +
              '1 begincodespacerange <00> <FF> endcodespacerange\n' +
              '1 beginbfchar <41> <00660069> endbfchar\n' +
              'endcmap CMapName currentdict /CMap defineresource pop end end'
          )
        )
      )
    }
    if (rule) {
      const canvas = createCanvas(1, 1),
        context = canvas.getContext('2d')
      context.fillRect(0, 0, 1, 1)
      const image = await pdf.embedPng(canvas.toBuffer('image/png'))
      page.drawImage(image, { x: 36, y: 708.3, width: width!, height: 0.4 })
    }
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const generation = new PdfTranslationWriter(entry).generate(
        {
          id: 'shared-table-run',
          data: await pdf.save(),
          pages: [{ width: 612, height: 792 }],
          units: cells.flatMap((source, i) =>
            translations[i]
              ? [
                  {
                    source,
                    translation: translations[i]!,
                    fragments: [
                      {
                        pageNumber: 1,
                        ...(sourceItems
                          ? {
                              items: (splitItems ? source.split(' ') : [source]).map(
                                (text, index) => ({ index, text })
                              )
                            }
                          : {}),
                        rect: {
                          x: (positions[i] - (sourceItems ? 0.1 : 4) + crop) / 612,
                          y: (792 - 708.5) / 792,
                          width: (width ?? runWidth(source) + 8) / 612,
                          height: 11 / 792
                        }
                      }
                    ]
                  }
                ]
              : []
          )
        },
        caller.lease
      )
      if (crop) {
        await expect(generation).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
        return
      }
      const output = await generation
      task = getDocument({ data: output!, useSystemFonts: true })
      const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
        (item): item is import('pdfjs-dist/types/src/display/api').TextItem => 'str' in item
      )
      const text = items
        .map((i) => i.str)
        .join('')
        .replace(/\s/gu, '')
      for (const [i, source] of cells.entries()) {
        expect(text).toContain((translations[i] ?? source).replace(/\s/gu, ''))
        if (translations[i]) {
          if (!cells.some((cell, index) => cell === source && !translations[index]))
            expect(text).not.toContain(source.replace(/\s/gu, ''))
        } else {
          const values = items.filter(
            (item) =>
              item.str.trim() &&
              item.transform[4] >= positions[i] - 0.01 &&
              item.transform[4] < positions[i] + runWidth(source) - 0.01
          )
          expect(
            values
              .map((item) => item.str)
              .join('')
              .replace(/\s/gu, '')
          ).toBe(source.replace(/\s/gu, ''))
          expect(values[0].transform[4]).toBeCloseTo(positions[i], 2)
          expect(values.every((item) => Math.abs(item.transform[5] - 700) < 0.01)).toBe(true)
        }
      }
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each(
  readPdfTranslationCases<{ name: string; join: string; valid: boolean }>(
    'cross-column-word-hyphen-linked-citation.jsonl'
  )
)('$name', async ({ join, valid }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([612, 792]),
    caller = lease(),
    annotations = []
  for (const [i, x] of [40, 330].entries()) {
    const prefix = i ? 'medical results [' : 'See [',
      label = '7',
      suffix = i ? '].' : '] for bio-'
    page.drawText(prefix, { font, size: 12, x, y: 700 })
    const linkX = x + font.widthOfTextAtSize(prefix, 12),
      width = font.widthOfTextAtSize(label, 12)
    page.drawText(label, { font, size: 12, x: linkX, y: 700 })
    page.drawText(suffix, { font, size: 12, x: linkX + width, y: 700 })
    annotations.push(
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: [linkX - 0.2, 698, linkX + width + 0.2, 712],
          Border: [0, 0, 0],
          A: { S: 'URI', URI: PDFString.of('https://example.org/reference/7') }
        })
      )
    )
  }
  page.node.set(PDFName.of('Annots'), pdf.context.obj(annotations))
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const pending = new PdfTranslationWriter(entry).generate(
      {
        id: 'column-hyphen',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source: `See [7] for bio${join}medical results [7].`,
            translation: '参见[7]的生物医学结果[7]。',
            fragments: [40, 330].map((x) => ({
              pageNumber: 1,
              rect: { x: x / 612, y: 80 / 792, width: 200 / 612, height: 50 / 792 }
            }))
          }
        ]
      },
      caller.lease
    )
    if (!valid) {
      await expect(pending).rejects.toMatchObject({
        failure: { code: expect.stringMatching(/source-mismatch|annotations/) }
      })
      return
    }
    task = getDocument({ data: (await pending)! })
    const output = await (await task.promise).getPage(1),
      links = await output.getAnnotations()
    expect(
      (await output.getTextContent()).items
        .flatMap((i) => ('str' in i ? [i.str] : []))
        .join('')
        .replace(/\s/gu, '')
    ).toBe('参见[7]的生物医学结果[7]。')
    expect(links.map((l) => l.url)).toEqual([
      'https://example.org/reference/7',
      'https://example.org/reference/7'
    ])
    links.forEach((link, i) => {
      expect(link.rect[0]).toBeGreaterThanOrEqual([40, 330][i])
      expect(link.rect[2]).toBeLessThanOrEqual([240, 530][i])
    })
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
    width: number
    fits: boolean
  }>('compact-cjk-table-header-fit.jsonl')
)('$name', async ({ source, translation, width, fits }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([612, 792]),
    caller = lease()
  page.drawText(source, { font, size: 8, x: 40, y: 700 })
  page.drawText('32.6', { font, size: 10, x: 70, y: 685 })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const result = new PdfTranslationWriter(entry).generate(
      {
        id: 'compact-header',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 84 / 792, width: width / 612, height: 11 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    if (!fits) {
      await expect(result).rejects.toMatchObject({ failure: { code: 'overflow' } })
      return
    }
    task = getDocument({ data: (await result)! })
    const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
      (i) => 'str' in i
    )
    expect(
      items
        .map((i) => i.str)
        .join('')
        .replace(/\s/gu, '')
    ).toContain(translation)
    const number = items.find((i) => i.str === '32.6')!
    expect(number.transform).toEqual([10, 0, 0, 10, 70, 685])
    const label = items.filter((i) => i.str !== '32.6' && i.str.trim())
    for (const item of label) {
      expect(item.transform[3]).toBeGreaterThanOrEqual(8)
      expect(item.transform[0] / item.transform[3]).toBeGreaterThanOrEqual(0.85)
      expect(item.transform[4]).toBeGreaterThanOrEqual(39.99)
      expect(item.transform[4] + item.width).toBeLessThanOrEqual(40 + width + 0.1)
    }
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{
    name: string
    font: 'TimesRoman' | 'TimesRomanBold'
    prefix: string
    translation: string
  }>('native-prefix-positive-side-bearing.jsonl')
)('$name', async ({ font: fontName, prefix, translation }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts[fontName]),
    page = pdf.addPage([612, 792]),
    caller = lease()
  let x = 40
  for (const [text, size, y] of [
    [prefix, 12, 700],
    [' remains stable during every iteration and uses x', 12, 700],
    ['1', 8, 697],
    [' to calculate the result.', 12, 700]
  ] as const) {
    page.drawText(text, { font, x, y, size })
    x += font.widthOfTextAtSize(text, size)
  }
  const data = await pdf.save(),
    original = getDocument({ data: data.slice(), useSystemFonts: true })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const { source } = await extractPdfTranslationSource({
      document: await original.promise,
      resourceRequestKey: 'numbered-prefix',
      signal: caller.lease.signal
    })
    expect(source.units).toHaveLength(1)
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'numbered-prefix',
        data,
        pages: source.pages,
        units: source.units.map((unit) => ({ ...unit, translation }))
      },
      caller.lease
    )
    target = getDocument({ data: output!, useSystemFonts: true })
    const content = await (await (await target.promise).getPage(1)).getTextContent(),
      items = content.items.filter((item) => 'str' in item).filter((item) => item.str.trim()),
      retainedPrefix = items.find((item) => item.str === prefix)
    expect(retainedPrefix).toBeDefined()
    expect(retainedPrefix!.transform[4]).toBeGreaterThanOrEqual(40 - 0.001)
    expect(
      items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
        .normalize('NFKC')
    ).toBe(translation.replace(/\s/gu, '').normalize('NFKC'))
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; width: number; translated: boolean; author?: string }>(
    'compact-cjk-linked-label-fit.jsonl'
  )
)('$name', async ({ width, translated, author = 'Riley' }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([612, 792]),
    caller = lease(),
    source = `w/ Linear Init (${author} et al., 2022)`,
    translation = `w/ Linear 初始化（${author} 等人，2022）`,
    labels = [`${author} et al.`, '2022'],
    rectangles = labels.map((label) => {
      const x = 40 + font.widthOfTextAtSize(source.slice(0, source.indexOf(label)), 9)
      return [x, 698, x + font.widthOfTextAtSize(label, 9), 710]
    })
  page.drawText(source, { font, size: 9, x: 40, y: 700 })
  page.drawText('32.6', { font, size: 9, x: 240, y: 700 })
  page.node.set(
    PDFName.of('Annots'),
    pdf.context.obj(
      rectangles.map((Rect, i) =>
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect,
            Border: [0, 0, 0],
            A: { S: 'URI', URI: PDFString.of(`https://example.org/reference/${i}`) }
          })
        )
      )
    )
  )
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'compact-linked-label',
        data: await pdf.save(),
        preserveUnsupported: true,
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 82 / 792, width: width / 612, height: 13 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: output!, useSystemFonts: true })
    const target = await (await task.promise).getPage(1),
      items = (await target.getTextContent()).items.filter((i) => 'str' in i),
      text = items
        .map((i) => i.str)
        .join('')
        .replace(/\s/gu, ''),
      annotations = await target.getAnnotations()
    expect(text).toContain((translated ? translation : source).replace(/\s/gu, ''))
    expect(items.find((i) => i.str === '32.6')!.transform).toEqual([9, 0, 0, 9, 240, 700])
    expect(annotations).toHaveLength(2)
    annotations.forEach((link, i) => {
      expect(link.url).toBe(`https://example.org/reference/${i}`)
      expect(link.rect[2] - link.rect[0]).toBeCloseTo(rectangles[i][2] - rectangles[i][0], 3)
      expect(link.rect[3] - link.rect[1]).toBeCloseTo(12, 3)
      expect(link.rect[0]).toBeGreaterThanOrEqual(39.99)
      expect(link.rect[2]).toBeLessThanOrEqual(40 + width + 0.01)
    })
    if (translated) {
      const prose = items.find((i) => i.str.includes('初始化'))!
      expect(prose.transform[3]).toBeGreaterThanOrEqual(8)
      expect(prose.transform[0] / prose.transform[3]).toBeGreaterThanOrEqual(0.85)
      expect(prose.transform[0] / prose.transform[3]).toBeLessThan(1)
      for (const label of [author, '2022']) {
        const item = items.find((i) => i.str.includes(label))!
        expect(item.transform[0] / item.transform[3]).toBeCloseTo(1, 4)
      }
    } else {
      annotations.forEach((link, i) =>
        rectangles[i].forEach((v, j) => expect(link.rect[j]).toBeCloseTo(v, 3))
      )
    }
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it('keeps a wrapped caption operator with its prose through native translation', async () => {
  const [example] = readPdfTranslationCases<{
      items: Array<{ text: string; x: number; y: number; size: number }>
      expected: string[]
      translation: string
    }>('wrapped-prose-operator-prefix.jsonl'),
    pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    symbolFont = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([600, 800]),
    caller = lease()
  for (const item of example.items) {
    page.drawText(item.text, {
      font: item.text === '=' ? symbolFont : font,
      x: item.x,
      y: 800 - item.y,
      size: item.size
    })
  }
  const data = await pdf.save(),
    original = getDocument({ data: data.slice(), useSystemFonts: true })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const { source } = await extractPdfTranslationSource({
        document: await original.promise,
        resourceRequestKey: 'wrapped-caption-operator',
        signal: caller.lease.signal
      }),
      units = source.units.filter((unit) => !unit.sourceOnly)
    expect(units.map((unit) => unit.source)).toEqual(example.expected)
    expect(units[0].fragments).toHaveLength(1)
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'wrapped-caption-operator',
        data,
        pages: source.pages,
        units: units.map((unit) => ({ ...unit, translation: example.translation }))
      },
      caller.lease
    )
    target = getDocument({ data: output!, useSystemFonts: true })
    const text = (await (await (await target.promise).getPage(1)).getTextContent()).items
      .map((item) => ('str' in item ? item.str : ''))
      .join('')
      .replace(/\s/gu, '')
    expect(text).toBe(example.translation.replace(/\s/gu, ''))
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it('reflows a hanging caption without consuming notes or the preceding page', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Courier),
    first = pdf.addPage([600, 800]),
    page = pdf.addPage([600, 800]),
    caller = lease(),
    before = 'The preceding page discusses a separate method that accepts',
    note = 'A note about the table.',
    body = 'The following paragraph describes a separate experiment.'
  first.drawText(before, { font, x: 40, y: 80, size: 10 })
  page.drawText(note, { font, x: 40, y: 720, size: 10 })
  page.drawText('Table 2: Results for all measured values across several input conditions', {
    font,
    x: 40,
    y: 700,
    size: 10
  })
  page.drawText('using an identical sequence and shared evaluation parameters', {
    font,
    x: 100,
    y: 688,
    size: 10
  })
  page.drawText('with the same settings.', { font, x: 100, y: 676, size: 10 })
  page.drawText(body, { font, x: 40, y: 640, size: 10 })
  const data = await pdf.save(),
    original = getDocument({ data: data.slice(), useSystemFonts: true })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const { source } = await extractPdfTranslationSource({
      document: await original.promise,
      resourceRequestKey: 'hanging-caption',
      signal: caller.lease.signal
    })
    const caption = source.units.find((unit) => unit.source.startsWith('Table 2:'))!
    expect(caption.source).toContain('conditions using an identical sequence')
    expect(caption.source).toContain('with the same settings.')
    expect(caption.fragments.map((fragment) => fragment.pageNumber)).toEqual([2])
    for (const text of [before, note, body])
      expect(source.units.some((unit) => unit.source === text)).toBe(true)
    const translation = '表 2：在相同输入序列和评估参数下，各条件的测量结果。',
      output = await new PdfTranslationWriter(entry).generate(
        {
          id: 'hanging-caption',
          data,
          pages: source.pages,
          units: [{ ...caption, translation }]
        },
        caller.lease
      )
    target = getDocument({ data: output!, useSystemFonts: true })
    const result = await target.promise,
      text = (await (await result.getPage(2)).getTextContent()).items
        .flatMap((i) => ('str' in i ? [i.str] : []))
        .join('')
    expect(text).toContain(translation)
    expect(text).toContain(note)
    expect(text).toContain(body)
    expect(
      (await (await result.getPage(1)).getTextContent()).items.some(
        (i) => 'str' in i && i.str === before
      )
    ).toBe(true)
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it('translates prose beside a word-variable fraction without moving its native tiers', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    math = await pdf.embedFont(StandardFonts.TimesRomanItalic),
    symbol = await pdf.embedFont(StandardFonts.Symbol),
    page = pdf.addPage([600, 800]),
    caller = lease()
  page.drawText('The rate follows', { font, x: 40, y: 700, size: 10 })
  page.drawText('(1', { font, x: 110, y: 700, size: 10 })
  page.drawText('−', { font: symbol, x: 121, y: 700, size: 10 })
  const left = 131,
    width = math.widthOfTextAtSize('max step', 7),
    right = left + width
  page.drawText('step', {
    font: math,
    x: left + (width - math.widthOfTextAtSize('step', 7)) / 2,
    y: 704,
    size: 7
  })
  page.drawText('max step', { font: math, x: left, y: 696.5, size: 7 })
  page.drawLine({ start: { x: left, y: 702 }, end: { x: right, y: 702 }, thickness: 0.4 })
  page.drawText(')', { font, x: right + 2, y: 700, size: 10 })
  page.drawText('rate', { font: math, x: right + 6, y: 704, size: 7 })
  page.drawText('and remains stable.', { font, x: right + 25, y: 700, size: 10 })
  const data = await pdf.save(),
    original = getDocument({ data: data.slice(), useSystemFonts: true })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const document = await original.promise,
      originalItems = (await (await document.getPage(1)).getTextContent()).items.filter(
        (i) => 'str' in i
      ),
      { source } = await extractPdfTranslationSource({
        document,
        resourceRequestKey: 'word-variable-fraction',
        signal: caller.lease.signal
      }),
      prose = source.units.filter((unit) => !unit.sourceOnly)
    expect(prose.map((unit) => unit.source)).toEqual(['The rate follows', 'and remains stable.'])
    expect(source.units.some((unit) => unit.sourceOnly && unit.source.includes('max step'))).toBe(
      true
    )
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'word-variable-fraction',
        data,
        pages: source.pages,
        units: prose.map((unit, index) => ({
          ...unit,
          translation: index ? '并保持稳定。' : '速率遵循'
        }))
      },
      caller.lease
    )
    target = getDocument({ data: output!, useSystemFonts: true })
    const items = (await (await (await target.promise).getPage(1)).getTextContent()).items.filter(
      (i) => 'str' in i
    )
    expect(items.map((i) => i.str).join('')).toContain('速率遵循')
    expect(items.map((i) => i.str).join('')).toContain('并保持稳定。')
    for (const text of ['step', 'max step', 'rate']) {
      const expected = originalItems.find((i) => i.str === text)!
      const actual = items.find((i) => i.str === text)!
      expect(actual).toBeDefined()
      expected.transform.forEach((value, index) =>
        expect(actual.transform[index]).toBeCloseTo(value, 3)
      )
    }
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it.each(
  ['decimal-prose-boundary.jsonl', 'parenthesized-statistics-prose.jsonl'].flatMap((file) =>
    readPdfTranslationCases<{
      name: string
      items: Array<{ text: string; italic?: boolean }>
      expected: string[]
      translation: string
    }>(file).filter((example) => example.translation)
  )
)('keeps inline values intact through native translation: $name', async (example) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    italic = await pdf.embedFont(StandardFonts.TimesRomanItalic),
    page = pdf.addPage([612, 792]),
    caller = lease()
  let x = 40
  for (const item of example.items) {
    const face = item.italic ? italic : font
    page.drawText(item.text, { font: face, x, y: 700, size: 10 })
    x += face.widthOfTextAtSize(item.text, 10)
  }
  const data = await pdf.save(),
    original = getDocument({ data: data.slice(), useSystemFonts: true })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const { source } = await extractPdfTranslationSource({
        document: await original.promise,
        resourceRequestKey: 'inline-value-boundary',
        signal: caller.lease.signal
      }),
      units = source.units.filter((unit) => !unit.sourceOnly)
    expect(units.map((unit) => unit.source)).toEqual(example.expected)
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'inline-value-boundary',
        data,
        pages: source.pages,
        units: units.map((unit) => ({ ...unit, translation: example.translation }))
      },
      caller.lease
    )
    target = getDocument({ data: output!, useSystemFonts: true })
    const text = (await (await (await target.promise).getPage(1)).getTextContent()).items
      .map((item) => ('str' in item ? item.str : ''))
      .join('')
      .replace(/\s/gu, '')
    expect(text).toBe(example.translation.replace(/\s/gu, ''))
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; leading: number; expectedMaximumPoint: number }>(
    'anchored-fragment-collision-font-retry.jsonl'
  )
)('$name', async ({ leading, expectedMaximumPoint }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([600, 800]),
    caller = lease(),
    prefix = 'Value q',
    tail = ' stays stable.',
    second = 'Further measurements retain the original format.',
    translation =
      '数值q2保持稳定，随后继续处理全部测量结果并保留原始格式。采用一致的测量方法检查所有样本，确保结果可以重复验证。',
    x = 160 + font.widthOfTextAtSize(prefix, 10)
  page.drawText(prefix, { font, size: 10, x: 160, y: 700 })
  page.drawText('2', { font, size: 7, x, y: 698 })
  page.drawText(tail, { font, size: 10, x: x + 3.5, y: 700 })
  page.drawText(second, { font, size: 10, x: 40, y: 700 - leading })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'anchored-fragment-font-retry',
        data: await pdf.save(),
        preserveUnsupported: true,
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source: prefix + '2' + tail + ' ' + second,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 160 / 600, y: 92.5 / 800, width: 180 / 600, height: 10.5 / 800 }
              },
              {
                pageNumber: 1,
                rect: {
                  x: 40 / 600,
                  y: (92.5 + leading) / 800,
                  width: 400 / 600,
                  height: 10.5 / 800
                }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: output!, useSystemFonts: true })
    const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
      (i) => 'str' in i
    )
    expect(
      items
        .map((i) => i.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation)
    const prose = items.filter((i) => /\p{Script=Han}/u.test(i.str))
    expect(prose.length).toBeGreaterThan(1)
    expect(prose.every((i) => i.transform[3] >= 8 && i.transform[3] <= expectedMaximumPoint)).toBe(
      true
    )
    expect(items.filter((i) => i.str === '2')).toHaveLength(1)
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each([
  'flat',
  'covered-shadow',
  'transparent',
  'stripe',
  'raster-text',
  'partial',
  'partial-white',
  'partial-white-with-ink'
] as const)('preserves raster backdrop and neighbors for native label: %s', async (kind) => {
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([400, 600]),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    canvas = createCanvas(200, 60),
    context = canvas.getContext('2d')
  context.fillStyle = kind.startsWith('partial-white')
    ? '#ffffff'
    : ['transparent', 'covered-shadow'].includes(kind)
      ? 'rgba(0, 100, 200, 0.5)'
      : '#0064c8'
  context.fillRect(0, 0, 200, 60)
  if (kind === 'stripe' || kind === 'partial-white-with-ink') {
    context.fillStyle = '#ff0000'
    context.fillRect(45, 0, 5, 60)
  }
  if (kind === 'raster-text') {
    const fixtureFont = GlobalFonts.registerFromPath(
      resolve('resources/NotoSansSC-Regular.otf'),
      'RasterBackdropTest'
    )
    if (!fixtureFont) throw new Error('Raster backdrop fixture font is unavailable.')
    try {
      context.fillStyle = '#ffffff'
      context.font = '12px RasterBackdropTest'
      context.fillText('Raster content', 15, 38)
    } finally {
      GlobalFonts.remove(fixtureFont)
    }
  }
  const image = await pdf.embedPng(canvas.toBuffer('image/png'))
  page.drawImage(image, {
    x: kind.startsWith('partial') ? 130 : 90,
    y: 480,
    width: 200,
    height: 60
  })
  if (kind === 'covered-shadow')
    page.drawRectangle({
      x: 90,
      y: 480,
      width: 200,
      height: 60,
      color: rgb(0, 100 / 255, 200 / 255)
    })
  page.drawText('Measured response', { x: 100, y: 500, size: 12, font })
  page.drawText('12', { x: 340, y: 500, size: 12, font })
  const data = await pdf.save(),
    caller = lease(),
    original = getDocument({ data: data.slice(), useSystemFonts: true })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const { source } = await extractPdfTranslationSource({
      document: await original.promise,
      resourceRequestKey: 'raster-backdrop',
      signal: caller.lease.signal
    })
    const unit = source.units.find((unit) => unit.source === 'Measured response')!
    expect(unit).toBeDefined()
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'raster-backdrop',
        data,
        pages: source.pages,
        preserveUnsupported: true,
        units: [{ ...unit, translation: '测量响应' }]
      },
      caller.lease
    )
    target = getDocument({ data: output!, useSystemFonts: true })
    const before = await original.promise,
      after = await target.promise,
      text = (await (await after.getPage(1)).getTextContent()).items
        .filter((item) => 'str' in item)
        .map((item) => item.str)
        .join(''),
      translated = ['flat', 'covered-shadow', 'partial-white'].includes(kind)
    expect(text).toContain(translated ? '测量响应' : 'Measured response')
    expect(text).toContain('12')
    const render = async (document: typeof before): Promise<Buffer> => {
      const page = await document.getPage(1),
        viewport = page.getViewport({ scale: 2 }),
        canvas = createCanvas(viewport.width, viewport.height),
        context = canvas.getContext('2d')
      await page.render({
        canvas: null,
        canvasContext: context as unknown as CanvasRenderingContext2D,
        viewport
      }).promise
      if (translated) {
        const rect = unit.fragments[0].rect
        context.clearRect(
          Math.floor(rect.x * viewport.width) - 2,
          Math.floor(rect.y * viewport.height) - 2,
          Math.ceil(rect.width * viewport.width) + 4,
          Math.ceil(rect.height * viewport.height) + 4
        )
      }
      return Buffer.from(context.getImageData(0, 0, canvas.width, canvas.height).data)
    }
    expect((await render(after)).equals(await render(before))).toBe(true)
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; kind: string; translated: boolean }>(
    'nested-form-label-preservation.jsonl'
  )
)('$name', async ({ kind, translated }) => {
  const chart = await PDFDocument.create(),
    font = await chart.embedFont(StandardFonts.Helvetica),
    chartPage = chart.addPage([200, 200])
  chartPage.drawText('Measured response', { x: 25, y: 150, size: 12, font })
  chartPage.drawRectangle({ x: 25, y: 25, width: 35, height: 90, color: rgb(0, 0.4, 0.8) })
  chartPage.drawRectangle({ x: 180, y: 30, width: 60, height: 50, color: rgb(1, 0, 0) })
  const pdf = await PDFDocument.create(),
    first = pdf.addPage([600, 800]),
    offset = kind === 'offset',
    embedded = await pdf.embedPage(
      chartPage,
      offset
        ? { left: 10, bottom: 10, right: 200, top: 200 }
        : kind === 'font-margin' || kind === 'clipped-glyph'
          ? { left: 0, bottom: kind === 'font-margin' ? 145 : 154, right: 200, top: 200 }
          : undefined
    )
  first.drawPage(embedded, { x: 50, y: 450, xScale: 1.25, yScale: 1.25 })
  await pdf.flush()
  if (kind.startsWith('reversed-')) {
    const raw = pdf.context.lookup(embedded.ref) as PDFRawStream,
      x = kind !== 'reversed-y',
      y = kind !== 'reversed-x'
    raw.dict.set(
      PDFName.of('BBox'),
      pdf.context.obj([x ? 200 : 0, y ? 200 : 0, x ? 0 : 200, y ? 0 : 200])
    )
  }
  if (kind === 'unused-duplicate') {
    const duplicate = await pdf.embedPage(chartPage)
    await pdf.flush()
    const resources = first.node.Resources()!.lookup(PDFName.of('XObject')) as PDFDict
    resources.set(PDFName.of('UnusedChart'), duplicate.ref)
  }
  if (kind === 'independent-copies') {
    const duplicate = await pdf.embedPage(chartPage)
    pdf.addPage([600, 800]).drawPage(duplicate, { x: 50, y: 450, xScale: 1.25, yScale: 1.25 })
  }
  if (kind === 'group') {
    const raw = pdf.context.lookup(embedded.ref) as unknown as { dict: PDFDict }
    raw.dict.set(
      PDFName.of('Group'),
      pdf.context.obj({ S: 'Transparency', CS: 'DeviceRGB', I: true })
    )
  }
  if (kind === 'linked' || kind === 'unrelated-link') {
    first.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: kind === 'linked' ? [75, 635, 240, 660] : [75, 200, 240, 225],
            Border: [0, 0, 0],
            A: { S: 'URI', URI: PDFString.of('https://example.org/chart') }
          })
        )
      ])
    )
  }
  if (kind === 'optional-content') {
    const group = pdf.context.register(
      pdf.context.obj({ Type: 'OCG', Name: PDFString.of('Chart labels') })
    )
    pdf.catalog.set(
      PDFName.of('OCProperties'),
      pdf.context.obj({ OCGs: [group], D: { ON: [group], Order: [group] } })
    )
    const raw = pdf.context.lookup(embedded.ref) as unknown as { dict: PDFDict }
    raw.dict.set(PDFName.of('OC'), group)
  }
  if (kind === 'repeated') first.drawPage(embedded, { x: 320, y: 150, xScale: 1.25, yScale: 1.25 })
  if (kind.startsWith('shared')) {
    const second = pdf.addPage([600, 800])
    second.drawPage(embedded, { x: 50, y: 450, xScale: 1.25, yScale: 1.25 })
    if (kind === 'shared-rotated') second.setRotation(degrees(90))
  }
  let data = await pdf.save()
  if (kind === 'nested' || kind === 'shared-nested') {
    const outer = await PDFDocument.create(),
      [page] = await outer.embedPdf(data, [0])
    outer.addPage([600, 800]).drawPage(page, { x: 40, y: 50, xScale: 0.7, yScale: 0.7 })
    if (kind === 'shared-nested')
      outer.addPage([600, 800]).drawPage(page, { x: 40, y: 50, xScale: 0.7, yScale: 0.7 })
    data = await outer.save()
  }
  const caller = lease(),
    original = getDocument({ data: data.slice(), useSystemFonts: true })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const { source } = await extractPdfTranslationSource({
      document: await original.promise,
      resourceRequestKey: 'nested-chart',
      signal: caller.lease.signal
    })
    let unit = source.units.find(
      (u) => u.source === 'Measured response' && u.fragments[0].pageNumber === 1
    )!
    expect(unit).toBeDefined()
    if (kind === 'font-margin' || kind === 'clipped-glyph') {
      // Renderer fitting space can cross the Form's BBox; only blank font
      // padding may be discarded, never a glyph clipped by the publisher.
      unit = {
        ...unit,
        fragments: unit.fragments.map((fragment) => ({
          ...fragment,
          rect: { ...fragment.rect, height: fragment.rect.height + 12 / 800 }
        }))
      }
    }
    const translations = [
      { ...unit, translation: '测量响应' },
      ...(kind === 'shared-variants'
        ? [
            {
              ...source.units.find(
                (u) => u.source === 'Measured response' && u.fragments[0].pageNumber === 2
              )!,
              translation: '测量结果'
            }
          ]
        : [])
    ]
    const generated = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'nested-chart',
        data,
        pages: source.pages,
        preserveUnsupported: true,
        units: translations
      },
      caller.lease
    )
    expect(generated).not.toBeNull()
    expect(generated!.layoutFailures.map((failure) => failure.unitIndex)).toEqual(
      translated ? [] : translations.map((_, index) => index)
    )
    target = getDocument({ data: generated!.data, useSystemFonts: true })
    const before = await original.promise,
      after = await target.promise,
      text = (await (await after.getPage(1)).getTextContent()).items
        .filter((i) => 'str' in i)
        .map((i) => i.str)
        .join('')
    expect(text).toContain(translated ? '测量响应' : 'Measured response')
    if (translated) expect(text).not.toContain('Measured response')
    const render = async (document: typeof before, number: number): Promise<Buffer> => {
      const page = await document.getPage(number),
        viewport = page.getViewport({ scale: 1 }),
        canvas = createCanvas(viewport.width, viewport.height),
        context = canvas.getContext('2d')
      await page.render({
        canvas: null,
        canvasContext: context as unknown as CanvasRenderingContext2D,
        viewport
      }).promise
      const request = translations.find((u) => u.fragments[0].pageNumber === number)
      if (request && translated) {
        // Ignore only the source label rectangle; every chart pixel and its BBox clipping must survive.
        const r = request.fragments[0].rect
        context.clearRect(
          Math.floor(r.x * viewport.width) - 2,
          Math.floor(r.y * viewport.height) - 2,
          Math.ceil(r.width * viewport.width) + 4,
          Math.ceil(r.height * viewport.height) + 4
        )
      }
      return Buffer.from(context.getImageData(0, 0, canvas.width, canvas.height).data)
    }
    for (let number = 1; number <= before.numPages; number++) {
      const request = translations.find((u) => u.fragments[0].pageNumber === number),
        pageText = (await (await after.getPage(number)).getTextContent()).items
          .filter((i) => 'str' in i)
          .map((i) => i.str)
          .join('')
      expect(pageText).toContain(request && translated ? request.translation : 'Measured response')
      expect((await render(after, number)).equals(await render(before, number))).toBe(true)
      const links = async (document: typeof before): Promise<unknown[]> =>
        (await (await document.getPage(number)).getAnnotations()).map(({ subtype, rect, url }) => ({
          subtype,
          rect,
          url
        }))
      expect(await links(after)).toEqual(await links(before))
    }
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it('keeps three separately colored legend rows and still writes the neighbor', async () => {
  const chart = await PDFDocument.create(),
    font = await chart.embedFont(StandardFonts.Helvetica),
    plot = chart.addPage([200, 200]),
    labels = ['Control response', 'Increasing response', 'Decreasing response'],
    colors = [rgb(0, 0, 1), rgb(1, 0, 0), rgb(0, 0.5, 0)]
  for (const [i, label] of labels.entries())
    plot.drawText(label, { x: 30, y: 145 - i * 12.5, size: 10, font, color: colors[i] })
  plot.drawText('Frequency', { x: 25, y: 60, size: 10, font })
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([600, 800]),
    form = await pdf.embedPage(plot)
  page.drawPage(form, { x: 50, y: 450, xScale: 0.8, yScale: 0.8 })
  const caller = lease()
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const out = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'color-legend',
        data: await pdf.save(),
        pages: [{ width: 600, height: 800 }],
        preserveUnsupported: true,
        preserveUnmatched: true,
        units: [
          {
            source: labels.join(' '),
            translation: '对照响应。上升响应。下降响应。',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 73.5 / 600, y: 220 / 800, width: 90 / 600, height: 41 / 800 }
              }
            ]
          },
          {
            source: 'Frequency',
            translation: '频率',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 69.5 / 600, y: 294.5 / 800, width: 57 / 600, height: 11.5 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    expect(out).not.toBeNull()
    target = getDocument({ data: out!.data, useSystemFonts: true })
    const content = await (await (await target.promise).getPage(1)).getTextContent()
    const text = content.items.map((item) => ('str' in item ? item.str : '')).join(' ')
    expect(out!.layoutFailures).toEqual([
      expect.objectContaining({ unitIndex: 0, code: 'unsupported-layout', phase: 'planning' })
    ])
    for (const label of labels) expect(text).toContain(label)
    expect(text).toContain('频率')
    expect(text).not.toContain('对照响应')
  } finally {
    await target?.destroy()
    caller.release()
  }
})

it.each([false, true])(
  'preserves compact table headers with complete painted separators %s',
  async (missingDivider) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([600, 800]),
      resource = page.node.newFontDictionary('Table', font.ref),
      labels = ['Morning', 'Midday', 'Evening']
    const line = (x: number, y: number, endX: number, endY: number): string =>
      `q 0.7 w ${x} ${y} m ${endX} ${endY} l S Q`
    const row = (y: number, cells: string[], positions: number[]): string => {
      const text = cells
        .map(
          (label, i) =>
            font.encodeText(label).toString() +
            (i < cells.length - 1
              ? ` ${((positions[i] + font.widthOfTextAtSize(label, 9) - positions[i + 1]) * 1000) / 9} `
              : '')
        )
        .join('')
      return `BT ${resource} 9 Tf 1 0 0 1 ${positions[0]} ${y} Tm [${text}] TJ ET`
    }
    // One TJ object contains each row of separated cells.
    const content = [
      ...[630, 614.5, 599, 583.5].map((y) => line(52, y, 295, y)),
      row(620, labels, [138, 203, 255]),
      row(605, ['Booked'], [58]),
      line(116, 600, 116, 613.5),
      row(605, ['12', '22', '32'], [136, 210, 270]),
      row(589.5, ['Waiting'], [58]),
      ...(missingDivider ? [] : [line(116, 584.5, 116, 598)]),
      row(589.5, ['15', '25', '35'], [136, 210, 270]),
      row(548, ['Neighbor'], [65])
    ].join('\n')
    page.node.addContentStream(pdf.context.register(pdf.context.flateStream(content)))

    const header = {
      pageNumber: 1,
      rect: { x: 137 / 600, y: 172 / 800, width: 158 / 600, height: 11 / 800 },
      items: labels.map((text, index) => ({ text, index: index * 2 }))
    }
    const caller = lease()
    let target: ReturnType<typeof getDocument> | undefined
    try {
      const out = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'compact-table-headers',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          preserveUnsupported: true,
          preserveUnmatched: true,
          units: [
            { source: labels.join(' '), translation: '早晨 中午 晚上', fragments: [header] },
            {
              source: 'Neighbor',
              translation: '邻近标签',
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 64 / 600, y: 244 / 800, width: 58 / 600, height: 11 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(out).not.toBeNull()
      target = getDocument({ data: out!.data, useSystemFonts: true })
      const output = await (await (await target.promise).getPage(1)).getTextContent()
      const text = output.items.map((item) => ('str' in item ? item.str : '')).join(' ')
      expect(text).toContain('邻近标签')
      if (missingDivider) {
        expect(out!.layoutFailures).toEqual([])
        expect(text).toContain('早晨 中午 晚上')
      } else {
        expect(out!.layoutFailures).toEqual([
          expect.objectContaining({ unitIndex: 0, code: 'unsupported-layout', phase: 'planning' })
        ])
        for (const label of labels) expect(text).toContain(label)
        expect(text).not.toContain('早晨')
      }
    } finally {
      await target?.destroy()
      caller.release()
    }
  }
)

it('reports only the failed label after a Form partially backfills its translated units', async () => {
  const chart = await PDFDocument.create(),
    font = await chart.embedFont(StandardFonts.Helvetica),
    chartPage = chart.addPage([200, 200])
  chartPage.drawText('Measured response', { x: 25, y: 150, size: 12, font })
  chartPage.drawText('Expanded label', { x: 25, y: 100, size: 12, font })
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([600, 800]),
    form = await pdf.embedPage(chartPage)
  page.drawPage(form, { x: 50, y: 450, xScale: 1.25, yScale: 1.25 })
  const data = await pdf.save(),
    caller = lease(),
    original = getDocument({ data: data.slice(), useSystemFonts: true })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const { source } = await extractPdfTranslationSource({
      document: await original.promise,
      resourceRequestKey: 'partial-form-backfill',
      signal: caller.lease.signal
    })
    const generated = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'partial-form-backfill',
        data,
        pages: source.pages,
        preserveUnsupported: true,
        units: [
          {
            ...source.units.find((unit) => unit.source === 'Measured response')!,
            translation: '测量响应'
          },
          {
            ...source.units.find((unit) => unit.source === 'Expanded label')!,
            translation: '非常长的译文'.repeat(20)
          }
        ]
      },
      caller.lease
    )
    expect(generated).not.toBeNull()
    expect(generated!.layoutFailures).toEqual([
      expect.objectContaining({
        unitIndex: 1,
        code: 'overflow',
        phase: 'planning',
        pageNumbers: [1]
      })
    ])
    target = getDocument({ data: generated!.data, useSystemFonts: true })
    const text = (await (await (await target.promise).getPage(1)).getTextContent()).items
      .filter((item) => 'str' in item)
      .map((item) => item.str)
      .join('')
    expect(text).toContain('测量响应')
    expect(text).not.toContain('Measured response')
    expect(text).toContain('Expanded label')
    expect(text).not.toContain('非常长的译文')
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; opacity: number; translated: boolean }>(
    'merged-table-row-cell-boundaries.jsonl'
  )
)('$name', async ({ opacity, translated }) => {
  const leaf = await PDFDocument.create(),
    font = await leaf.embedFont(StandardFonts.Helvetica),
    table = leaf.addPage([400, 300])
  table.drawText('Average', { x: 30, y: 180, size: 12, font })
  table.drawText('128', { x: 210, y: 180, size: 12, font })
  table.drawRectangle({ x: 150, y: 140, width: 0.6, height: 90, color: rgb(0, 0, 0), opacity })
  table.drawText('Result', { x: 30, y: 70, size: 12, font })
  const pdf = await PDFDocument.create(),
    embedded = await pdf.embedPage(table)
  pdf.addPage([600, 800]).drawPage(embedded, { x: 40, y: 350 })
  const caller = lease(),
    data = await pdf.save()
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generate(
      {
        id: 'table-column-rule',
        data,
        pages: [{ width: 600, height: 800 }],
        preserveUnsupported: true,
        units: [
          {
            source: 'Average128',
            translation: '平均值128',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 70 / 600, y: 250 / 800, width: 220 / 600, height: 25 / 800 }
              }
            ]
          },
          {
            source: 'Result',
            translation: '结果',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 70 / 600, y: 360 / 800, width: 80 / 600, height: 25 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    target = getDocument({ data: output!, useSystemFonts: true })
    const items = (await (await (await target.promise).getPage(1)).getTextContent()).items.filter(
        (i) => 'str' in i
      ),
      text = items
        .map((i) => i.str)
        .join('')
        .replace(/\s/gu, '')
    expect(text).toContain('结果')
    expect(text).toContain(translated ? '平均值128' : 'Average128')
    if (!translated) {
      const number = items.find((i) => i.str === '128')!
      expect(number.transform[4]).toBeCloseTo(250, 2)
      expect(number.transform[5]).toBeCloseTo(530, 2)
    }
  } finally {
    await target?.destroy()
    caller.release()
  }
})

it('keeps a raised degree sign attached when the translated measurement changes rows', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([612, 792]),
    caller = lease(),
    first = 'The instrument records a baseline before',
    measurement = 'turning the dial through 90',
    suffix = ', which improves repeatability',
    last = 'in every controlled repetition.'
  const x = 40 + font.widthOfTextAtSize(measurement, 12)
  page.drawText(first, { font, x: 40, y: 700, size: 12 })
  page.drawText(measurement, { font, x: 40, y: 686, size: 12 })
  page.drawText('°', { font, x, y: 690, size: 8 })
  page.drawText(suffix, {
    font,
    x: x + font.widthOfTextAtSize('°', 8),
    y: 686,
    size: 12
  })
  page.drawText(last, { font, x: 40, y: 672, size: 12 })

  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'wrapped-angular-measurement',
        data: await pdf.save(),
        preserveUnsupported: true,
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source: first + ' ' + measurement + '°' + suffix + ' ' + last,
            translation: '仪器转动旋钮 90°，提高了重复测量的稳定性。',
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 39 / 612, y: 79 / 792, width: 354 / 612, height: 44 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    expect(output?.layoutFailures).toEqual([])
    task = getDocument({ data: output!.data.slice(), useSystemFonts: true })
    const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
      (item) => 'str' in item
    )
    const number = items.find((item) => item.str.endsWith('90'))!
    const degree = items.find((item) => item.str === '°')!
    expect(number).toBeDefined()
    expect(degree).toBeDefined()
    expect(degree.transform[4] - number.transform[4] - number.width).toBeCloseTo(0, 1)
    expect(degree.transform[5] - number.transform[5]).toBeCloseTo(4, 2)
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; rise: number; translation: string }>(
    'raised-degree-table-label.jsonl'
  )
)('$name', async ({ rise, translation }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([612, 792]),
    caller = lease(),
    x = 40 + font.widthOfTextAtSize('Flexion (', 12)
  page.drawText('Flexion (', { font, x: 40, y: 700, size: 12 })
  page.drawText('°', { font, x, y: 700 + rise, size: 8 })
  page.drawText(')', { font, x: x + font.widthOfTextAtSize('°', 8), y: 700, size: 12 })
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const request = new PdfTranslationWriter(entry).generate(
      {
        id: 'raised-degree',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source: 'Flexion (°)',
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 612, y: 72 / 792, width: 220 / 612, height: 30 / 792 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    task = getDocument({ data: (await request)!, useSystemFonts: true })
    const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
      (item) => 'str' in item
    )
    expect(
      items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation)
    for (const item of items.filter((item) => item.str.trim())) {
      expect(item.transform[4]).toBeGreaterThanOrEqual(39.999)
      expect(item.transform[4] + item.width).toBeLessThanOrEqual(260.001)
      expect(item.transform[5]).toBeGreaterThanOrEqual(690)
      expect(item.transform[5]).toBeLessThanOrEqual(720)
    }
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each(
  readPdfTranslationCases<{ name: string; translation: string; width: number; height: number }>(
    'cjk-caption-baseline-clearance.jsonl'
  )
)('$name', async ({ translation, width, height }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([612, 792]),
    caller = lease()
  page.drawText('Figure 4: Error rate for the reader', { font, size: 8.9664, x: 108, y: 605.406 })
  page.drawText('model on the evaluation set.', { font, size: 8.9664, x: 108, y: 595.443 })
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const data = await new PdfTranslationWriter(entry).generate(
      {
        id: 'caption-headroom',
        data: await pdf.save(),
        pages: [{ width: 612, height: 792 }],
        units: [
          {
            source: 'Figure 4: Error rate for the reader model on the evaluation set.',
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: {
                  x: 108 / 612,
                  y: (792 - 613.0274) / 792,
                  width: width / 612,
                  height: height / 792
                }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    target = getDocument({ data: data! })
    const items = (await (await (await target.promise).getPage(1)).getTextContent()).items.filter(
      (item) => 'str' in item
    )
    expect(
      items
        .map((item) => item.str)
        .join('')
        .replace(/\s/gu, '')
    ).toBe(translation.replace(/\s/gu, ''))
    expect(items.filter((item) => item.str.trim()).length).toBeGreaterThan(1)
  } finally {
    await target?.destroy()
    caller.release()
  }
})

it.each([
  { translation: '甲 博士¹†，乙 医学硕士²', valid: true },
  { translation: '甲 博士¹†，乙 医学硕士³', valid: false },
  { translation: '甲 博士¹†，乙 医学硕士', valid: false },
  { translation: '甲 博士¹†，乙 医学硕士²²', valid: false }
])(
  'preserves author footnotes after translated degrees: $translation',
  async ({ translation, valid }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease()
    for (const [index, body] of ['Riley PhD', ', Morgan MM'].entries()) {
      page.drawText(body, { font, size: 12, x: 40, y: 700 - index * 18 })
      page.drawText(index ? '2' : '1†', {
        font,
        size: 7,
        x: 40 + font.widthOfTextAtSize(body, 12),
        y: 705 - index * 18
      })
    }
    try {
      const request = {
        id: 'author-footnotes',
        data: await pdf.save(),
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source: 'Riley PhD1†, Morgan MM2',
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 600, y: 80 / 800, width: 350 / 600, height: 50 / 800 }
              }
            ]
          }
        ]
      }
      const writer = new PdfTranslationWriter(entry)
      if (!valid) {
        await expect(writer.generate(request, caller.lease)).rejects.toMatchObject({
          failure: { code: 'annotations' }
        })
        return
      }
      const task = getDocument({ data: (await writer.generate(request, caller.lease))! })
      try {
        const items = (
          await (await task.promise).getPage(1).then((p) => p.getTextContent())
        ).items.filter((i) => 'str' in i)
        expect(
          items
            .map((i) => i.str)
            .join('')
            .replace(/\s/gu, '')
        ).toBe(
          translation.replace(/[¹²]/gu, (digit) => digit.normalize('NFKC')).replace(/\s/gu, '')
        )
        for (const label of ['1†', '2'])
          expect(items.find((i) => i.str === label)?.transform[3]).toBe(7)
      } finally {
        await task.destroy()
      }
    } finally {
      caller.release()
    }
  }
)

it.each(['complete', 'clip', 'reflection', 'mismatched-source'] as const)(
  'uses owned native metrics for a complete translated prose link: %s',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([600, 800]),
      caller = lease(),
      source = 'Amendments to this paper are available online.',
      translation = '本文勘误现已在线提供。',
      width = font.widthOfTextAtSize(source, 10)
    if (kind === 'clip')
      page.pushOperators(pushGraphicsState(), rectangle(40, 700, 50, 10), clip(), endPath())
    if (kind === 'reflection')
      page.pushOperators(pushGraphicsState(), concatTransformationMatrix(-1, 0, 0, 1, 300, 0))
    page.drawText(source, { font, size: 10, x: 40, y: 700 })
    if (kind === 'clip' || kind === 'reflection') page.pushOperators(popGraphicsState())
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [40, 698, 40 + width, 709],
            A: { S: 'URI', URI: PDFString.of('https://example.org/amendments') }
          })
        )
      ])
    )
    let result: ReturnType<typeof getDocument> | undefined
    try {
      const request = new PdfTranslationWriter(entry).generate(
        {
          id: 'complete-linked-prose',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source: kind === 'mismatched-source' ? source.replace('paper', 'book') : source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 35 / 600, y: 85 / 800, width: 280 / 600, height: 30 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      if (kind !== 'complete') {
        await expect(request).rejects.toBeInstanceOf(PdfGenerationError)
        return
      }
      result = getDocument({ data: (await request)! })
      const translated = await (await result.promise).getPage(1),
        text = (await translated.getTextContent()).items
          .flatMap((item) => ('str' in item ? [item.str] : []))
          .join('')
          .replace(/\s/gu, ''),
        links = await translated.getAnnotations()
      expect(text).toBe(translation)
      expect(links).toHaveLength(1)
      expect(links[0].url).toBe('https://example.org/amendments')
    } finally {
      await result?.destroy()
      caller.release()
    }
  }
)

it.each(['dense-url', 'oversized-target', 'native-cell-rule'] as const)(
  'fits dense wrapped URL prose without moving native link identity into neighboring ink: %s',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease(),
      url = 'https://example.invalid/demo',
      first = 'All SciPy source code is freely available from the',
      prefix = 'GitHub repository (',
      linkX = 40 + font.widthOfTextAtSize(prefix, 9.3),
      linkWidth = font.widthOfTextAtSize(url, 9.3),
      translation = 'SciPy 库的全部源代码可在 SciPy GitHub 仓库获取：' + url + '。'
    page.drawText(first, { font, size: 9.3, x: 40, y: 700 })
    page.drawText(prefix, { font, size: 9.3, x: 40, y: 689.5 })
    page.drawText(url, { font, size: 9.3, x: linkX, y: 689.5 })
    page.drawText(').', { font, size: 9.3, x: linkX + linkWidth, y: 689.5 })
    if (kind === 'native-cell-rule')
      page.drawRectangle({ x: 150, y: 684, width: 0.6, height: 28, color: rgb(0, 0, 0) })
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [linkX, 686.5146, linkX + linkWidth, 699.0606],
            A: { S: 'URI', URI: PDFString.of(url) }
          })
        )
      ])
    )
    const data = await pdf.save(),
      original = getDocument({ data: data.slice() })
    let result: ReturnType<typeof getDocument> | undefined
    try {
      const request = new PdfTranslationWriter(entry).generate(
        {
          id: 'compact-native-url',
          data,
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source: first + ' ' + prefix + url + ').',
              translation:
                kind === 'oversized-target' ? translation + '额外内容。'.repeat(30) : translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: {
                    x: 40 / 600,
                    y: (800 - 707.57) / 800,
                    width: 273.118 / 600,
                    height: 20.73 / 800
                  }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      if (kind !== 'dense-url') {
        await expect(request).rejects.toBeInstanceOf(PdfGenerationError)
        return
      }
      result = getDocument({ data: (await request)! })
      const translated = await (await result.promise).getPage(1),
        items = (await translated.getTextContent()).items.filter((item) => 'str' in item),
        originalItems = (
          await (await (await original.promise).getPage(1)).getTextContent()
        ).items.filter((item) => 'str' in item),
        native = originalItems.find((item) => item.str === url)!,
        kept = items.find((item) => item.str === url)!,
        link = (await translated.getAnnotations())[0]
      expect(
        items
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, '')
      ).toBe(translation.replace(/\s/gu, ''))
      kept.transform
        .slice(0, 4)
        .forEach((value, index) => expect(value).toBeCloseTo(native.transform[index], 6))
      expect(kept.width).toBeCloseTo(native.width, 3)
      expect(link.url).toBe(url)
      expect(link.rect[2] - link.rect[0]).toBeCloseTo(linkWidth, 3)
      expect(link.rect[3] - link.rect[1]).toBeCloseTo(12.546, 3)
      expect(
        items.every((item) => Math.hypot(item.transform[0], item.transform[1]) >= 8 - 0.001)
      ).toBe(true)
    } finally {
      await result?.destroy()
      await original.destroy()
      caller.release()
    }
  }
)

it.each([
  { glyph: '-', unicode: '2011', valid: true },
  { glyph: '-', unicode: '2010', valid: true },
  { glyph: 'A', unicode: '2011', valid: false },
  { glyph: '-', unicode: '2212', valid: false },
  { glyph: '-', unicode: '0002', valid: false }
])(
  'proves publisher hyphens from the exact native font glyph: $glyph / $unicode',
  async ({ glyph, unicode, valid }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      symbol = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease()
    page.drawText('Opioid', { font, size: 12, x: 40, y: 700 })
    page.drawText(glyph, { font: symbol, size: 12, x: 75, y: 700 })
    page.drawText('free trial.', { font, size: 12, x: 84, y: 700 })
    await pdf.flush()
    pdf.context
      .lookup(symbol.ref, PDFDict)
      .set(
        PDFName.of('ToUnicode'),
        pdf.context.register(
          pdf.context.stream(
            '/CIDInit /ProcSet findresource begin\n12 dict begin begincmap\n' +
              '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n' +
              '/CMapName /HyphenMap def /CMapType 2 def\n' +
              '1 begincodespacerange <00> <FF> endcodespacerange\n' +
              '1 beginbfchar <' +
              glyph.charCodeAt(0).toString(16) +
              '> <' +
              unicode +
              '> endbfchar\n' +
              'endcmap CMapName currentdict /CMap defineresource pop end end'
          )
        )
      )
    let result: ReturnType<typeof getDocument> | undefined
    try {
      const request = new PdfTranslationWriter(entry).generate(
        {
          id: 'native-typographic-hyphen',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          preserveUnsupported: true,
          units: [
            {
              source: 'Opioid-free trial.',
              translation: '无阿片类药物试验。',
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 38 / 600, y: 84 / 800, width: 180 / 600, height: 24 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      if (!valid) {
        await expect(request).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
        return
      }
      result = getDocument({ data: (await request)! })
      const items = (await (await (await result.promise).getPage(1)).getTextContent()).items
      expect(
        items
          .flatMap((item) => ('str' in item ? [item.str] : []))
          .join('')
          .replace(/\s/gu, '')
      ).toBe('无阿片类药物试验。')
    } finally {
      await result?.destroy()
      caller.release()
    }
  }
)

it.each([
  { jitter: 0.03, leading: 14, accepted: true },
  { jitter: 0.08, leading: 14, accepted: true },
  { jitter: 0.2, leading: 14, accepted: false },
  { jitter: 0, leading: 9, accepted: false }
])(
  'checks the full ink envelope of subpixel native body rows: $jitter / $leading',
  async ({ jitter, leading, accepted }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease(),
      prefix = 'This method evaluates the response ',
      suffix = 'measured precisely.',
      second = 'The measurements are compared with the baseline.',
      third = 'The complete result is described in report [',
      linkX = 46 + font.widthOfTextAtSize(third, 10),
      linkY = 700 - 2 * leading
    page.drawText(prefix, { font, size: 10, x: 40, y: 700 })
    page.drawText(suffix, {
      font,
      size: 10,
      x: 40 + font.widthOfTextAtSize(prefix, 10),
      y: 700 + jitter
    })
    page.drawText(second, { font, size: 10, x: 40, y: 700 - leading })
    page.drawText(third, { font, size: 10, x: 40, y: linkY })
    page.drawText('1', { font, size: 10, x: linkX, y: linkY })
    page.drawText(']', { font, size: 10, x: linkX + font.widthOfTextAtSize('1', 10) + 6, y: linkY })
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [linkX, linkY - 2, linkX + font.widthOfTextAtSize('1', 10), linkY + 9],
            A: { S: 'URI', URI: PDFString.of('https://example.org/response/1') }
          })
        )
      ])
    )
    let result: ReturnType<typeof getDocument> | undefined
    try {
      const request = new PdfTranslationWriter(entry).generate(
        {
          id: 'subpixel-body-rows',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source: prefix + suffix + ' ' + second + ' ' + third + '1]',
              translation: '测量结果见报告[1]',
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 38 / 600, y: 84 / 800, width: 350 / 600, height: 80 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      if (!accepted) {
        await expect(request).rejects.toMatchObject({ failure: { code: 'annotations' } })
        return
      }
      result = getDocument({ data: (await request)! })
      const translated = await (await result.promise).getPage(1)
      expect(
        (await translated.getTextContent()).items
          .flatMap((item) => ('str' in item ? [item.str] : []))
          .join('')
          .replace(/\s/gu, '')
      ).toBe('测量结果见报告[1]')
      expect((await translated.getAnnotations())[0].url).toBe('https://example.org/response/1')
    } finally {
      await result?.destroy()
      caller.release()
    }
  }
)

it.each(['nonzero-character-box', 'painted-hyphen', 'unknown-control', 'merged-letter'] as const)(
  'requires complete native zero ink for a positioning soft-hyphen object: %s',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      positioning = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease()
    page.drawText('Measured value', { font, size: 12, x: 40, y: 700 })
    page.drawText('AB', { font: positioning, size: 12, x: 130, y: 700 })
    page.drawText('is available.', { font, size: 12, x: 150, y: 700 })
    await pdf.flush()
    const dict = pdf.context.lookup(positioning.ref, PDFDict)
    dict.set(
      PDFName.of('Encoding'),
      pdf.context.obj({
        Type: 'Encoding',
        BaseEncoding: 'WinAnsiEncoding',
        Differences: [
          65,
          kind === 'merged-letter' ? 'A' : 'space',
          66,
          kind === 'painted-hyphen' ? 'hyphen' : 'space'
        ]
      })
    )
    dict.set(
      PDFName.of('ToUnicode'),
      pdf.context.register(
        pdf.context.stream(
          '/CIDInit /ProcSet findresource begin\n12 dict begin begincmap\n' +
            '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n' +
            '/CMapName /PositioningMap def /CMapType 2 def\n' +
            '1 begincodespacerange <00> <FF> endcodespacerange\n' +
            '2 beginbfchar <41> <' +
            (kind === 'merged-letter' ? '0041' : '2009') +
            '> <42> <' +
            (kind === 'unknown-control' ? '0002' : '00ad') +
            '> endbfchar\n' +
            'endcmap CMapName currentdict /CMap defineresource pop end end'
        )
      )
    )
    try {
      const request = new PdfTranslationWriter(entry).generate(
        {
          id: 'zero-ink-positioning-space',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          preserveUnsupported: true,
          units: [
            {
              source: 'Measured value is available.',
              translation: '测量值已提供。',
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 38 / 600, y: 84 / 800, width: 250 / 600, height: 24 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      await expect(request).rejects.toMatchObject({ failure: { code: 'source-mismatch' } })
    } finally {
      caller.release()
    }
  }
)

it.each([
  { translation: '2020年10月完成复核，结果参见［10，11］。', accepted: true },
  { translation: '2020年10月完成复核，结果参见[10, 11]。', accepted: true },
  { translation: '2020年10月完成复核，结果参见［10，12］。', accepted: false },
  { translation: '2020年10月完成复核，结果参见［11，10］。', accepted: false },
  { translation: '2020年10月完成复核，结果参见［10，11］和［10，11］。', accepted: false },
  {
    translation: '2020年10月完成复核，结果参见［10，11］和［10，11］。',
    accepted: true,
    repeat: true
  },
  { translation: '2020年10月完成复核，结果参见［10，11］。', accepted: false, repeat: true }
])(
  'preserves native links only in their complete numeric citation block: $translation',
  async ({ translation, accepted, repeat = false }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      first = 'In October 2020 the measurements were reviewed.',
      prefix = 'The findings are cited in [',
      firstX = 46 + font.widthOfTextAtSize(prefix, 10),
      secondX = firstX + font.widthOfTextAtSize('10', 10) + 6 + font.widthOfTextAtSize(',', 10) + 6,
      caller = lease()
    page.drawText(first, { font, size: 10, x: 40, y: 700 })
    page.drawText(prefix, { font, size: 10, x: 40, y: 686 })
    page.drawText('10', { font, size: 10, x: firstX, y: 686 })
    page.drawText(',', { font, size: 10, x: firstX + font.widthOfTextAtSize('10', 10) + 6, y: 686 })
    page.drawText('11', { font, size: 10, x: secondX, y: 686 })
    page.drawText('].', {
      font,
      size: 10,
      x: secondX + font.widthOfTextAtSize('11', 10) + 6,
      y: 686
    })
    if (repeat) {
      page.drawText(prefix, { font, size: 10, x: 40, y: 672 })
      page.drawText('10', { font, size: 10, x: firstX, y: 672 })
      page.drawText(',', {
        font,
        size: 10,
        x: firstX + font.widthOfTextAtSize('10', 10) + 6,
        y: 672
      })
      page.drawText('11', { font, size: 10, x: secondX, y: 672 })
      page.drawText('].', {
        font,
        size: 10,
        x: secondX + font.widthOfTextAtSize('11', 10) + 6,
        y: 672
      })
    }
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj(
        (repeat ? [686, 672] : [686]).flatMap((y) =>
          [
            ['10', firstX],
            ['11', secondX]
          ].map(([label, x]) =>
            pdf.context.register(
              pdf.context.obj({
                Type: 'Annot',
                Subtype: 'Link',
                Rect: [x, y - 2, Number(x) + font.widthOfTextAtSize(String(label), 10), y + 9],
                A: { S: 'URI', URI: PDFString.of('https://example.org/reference/' + label) }
              })
            )
          )
        )
      )
    )
    let original: ReturnType<typeof getDocument> | undefined,
      output: ReturnType<typeof getDocument> | undefined
    try {
      const data = await pdf.save(),
        generation = new PdfTranslationWriter(entry).generate(
          {
            id: 'closed-native-citation',
            data,
            pages: [{ width: 600, height: 800 }],
            units: [
              {
                source:
                  first + ' ' + prefix + '10, 11].' + (repeat ? ' ' + prefix + '10, 11].' : ''),
                translation,
                fragments: [
                  {
                    pageNumber: 1,
                    rect: { x: 38 / 600, y: 84 / 800, width: 350 / 600, height: 55 / 800 }
                  }
                ]
              }
            ]
          },
          caller.lease
        )
      if (!accepted) {
        await expect(generation).rejects.toMatchObject({ failure: { code: 'annotations' } })
        return
      }
      original = getDocument({ data: data.slice() })
      output = getDocument({ data: (await generation)! })
      const target = await (await output.promise).getPage(1),
        items = (await target.getTextContent()).items.filter((item) => 'str' in item),
        sourceItems = (
          await (await (await original.promise).getPage(1)).getTextContent()
        ).items.filter((item) => 'str' in item)
      expect(
        items
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, '')
      ).toBe(translation.replace(/\s/gu, ''))
      const links = await target.getAnnotations()
      expect(links.map((link) => link.url)).toEqual(
        (repeat ? [1, 2] : [1]).flatMap(() => [
          'https://example.org/reference/10',
          'https://example.org/reference/11'
        ])
      )
      for (const label of ['10', '11']) {
        const native = items.find((item) => item.str === label)!,
          source = sourceItems.find((item) => item.str === label)!,
          link = links.find((link) => link.url.endsWith('/' + label))!
        expect(native.transform.slice(0, 4)).toEqual(source.transform.slice(0, 4))
        expect(native.width).toBeCloseTo(source.width, 4)
        expect(native.transform[4]).toBeGreaterThanOrEqual(link.rect[0] - 0.1)
        expect(native.transform[4] + native.width).toBeLessThanOrEqual(link.rect[2] + 0.1)
      }
    } finally {
      await output?.destroy()
      await original?.destroy()
      caller.release()
    }
  }
)

it.each([
  { jitter: 0.03, rise: 4, leading: 14, valid: true },
  { jitter: 0.08, rise: 4, leading: 14, valid: true },
  { jitter: 0.03, rise: 0.5, leading: 14, valid: false },
  { jitter: 0.2, rise: 4, leading: 14, valid: false },
  { jitter: 0.03, rise: 4, leading: 9, valid: false }
])(
  'keeps proven signed powers out of native body row clustering: $jitter / $rise / $leading',
  async ({ jitter, rise, leading, valid }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease(),
      prefix = 'The learning rate is ',
      suffix = '10',
      x = 40 + font.widthOfTextAtSize(prefix, 10),
      exponentX = x + font.widthOfTextAtSize(suffix, 10),
      firstTail = ' during training.',
      second = 'The measured result remains stable.',
      third = 'The reference is [',
      linkX = 46 + font.widthOfTextAtSize(third, 10),
      linkY = 700 - 2 * leading,
      translation = '训练期间学习率为10^(-3)，测量结果保持稳定，参见［1］。'
    page.drawText(prefix, { font, size: 10, x: 40, y: 700 })
    page.drawText(suffix, { font, size: 10, x, y: 700 + jitter })
    page.drawText('-3', { font, size: 7, x: exponentX, y: 700 + rise })
    page.drawText(firstTail, {
      font,
      size: 10,
      x: exponentX + font.widthOfTextAtSize('-3', 7),
      y: 700
    })
    page.drawText(second, { font, size: 10, x: 40, y: 700 - leading })
    page.drawText(third, { font, size: 10, x: 40, y: linkY })
    page.drawText('1', { font, size: 10, x: linkX, y: linkY })
    page.drawText(']', { font, size: 10, x: linkX + font.widthOfTextAtSize('1', 10) + 6, y: linkY })
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [linkX, linkY - 2, linkX + font.widthOfTextAtSize('1', 10), linkY + 9],
            A: { S: 'URI', URI: PDFString.of('https://example.org/power-proof/1') }
          })
        )
      ])
    )
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const request = new PdfTranslationWriter(entry).generate(
        {
          id: 'power-body-admission',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source: prefix + suffix + '⁻³' + firstTail + ' ' + second + ' ' + third + '1]',
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 38 / 600, y: 82 / 800, width: 350 / 600, height: 80 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      if (!valid) {
        await expect(request).rejects.toMatchObject({ failure: { code: 'annotations' } })
        return
      }
      task = getDocument({ data: (await request)! })
      const items = (await (await (await task.promise).getPage(1)).getTextContent()).items.filter(
        (item) => 'str' in item
      )
      expect(
        items
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, '')
      ).toBe(translation)
      expect(items.filter((item) => item.str.trim()).every((item) => item.transform[3] >= 8)).toBe(
        true
      )
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each([
  { name: 'adjacent owned rows', leading: 14, aligned: true, obstacle: false },
  { name: 'rows separated by a paragraph gap', leading: 30, aligned: true, obstacle: false },
  {
    name: 'rows with different column boundaries',
    leading: 14,
    aligned: false,
    obstacle: false
  },
  { name: 'rows separated by a native rule', leading: 14, aligned: true, obstacle: true }
])('reflows a wrapped citation only across $name', async ({ leading, aligned, obstacle }) => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([600, 800]),
    caller = lease(),
    annotations = [],
    prefix = 'Previous work (',
    labels = ['Author and', 'Colleague, 2020'],
    tail = ') reports useful results.',
    continuation = 'The observations remain stable.',
    translation = '此前研究（Author and Colleague, 2020）报告了有用的结果。观察结果保持稳定。'
  page.drawText(prefix, { font, size: 12, x: 40, y: 700 })
  for (const [index, label] of labels.entries()) {
    const x = index ? 40 : 40 + font.widthOfTextAtSize(prefix, 12),
      y = 700 - index * leading,
      width = font.widthOfTextAtSize(label, 12)
    page.drawText(label, { font, size: 12, x, y })
    annotations.push(
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: [x - 0.1, y - 2.5, x + width + 0.1, y + 8.5],
          Border: [0, 0, 0],
          A: { S: 'URI', URI: PDFString.of('https://example.org/reference/2020') }
        })
      )
    )
  }
  page.drawText(tail, {
    font,
    size: 12,
    x: 40 + font.widthOfTextAtSize(labels[1], 12),
    y: 700 - leading
  })
  page.drawText(continuation, { font, size: 12, x: 330, y: 700 })
  if (obstacle)
    page.drawLine({ start: { x: 40, y: 695.5 }, end: { x: 265, y: 695.5 }, thickness: 0.2 })
  page.node.set(PDFName.of('Annots'), pdf.context.obj(annotations))
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'wrapped-citation-owned-rows',
        data: await pdf.save(),
        preserveUnsupported: true,
        pages: [{ width: 600, height: 800 }],
        units: [
          {
            source: prefix + labels.join(' ') + tail + ' ' + continuation,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 600, y: 91 / 800, width: 225 / 600, height: 13 / 800 }
              },
              {
                pageNumber: 1,
                rect: {
                  x: 40 / 600,
                  y: (91 + leading) / 800,
                  width: (aligned ? 225 : 215) / 600,
                  height: 13 / 800
                }
              },
              {
                pageNumber: 1,
                rect: { x: 330 / 600, y: 91 / 800, width: 225 / 600, height: 13 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    expect(output!.layoutFailures).toHaveLength(0)
    task = getDocument({ data: output!.data, useSystemFonts: true })
    const outputPage = await (await task.promise).getPage(1),
      text = (await outputPage.getTextContent()).items
        .flatMap((item) => ('str' in item ? [item.str] : []))
        .join('')
        .replace(/\s/gu, '')
    expect(text).toBe(translation.replace(/\s/gu, ''))
    const links = await outputPage.getAnnotations()
    // Only continuous adjacent rows can compact the wrapped citation to one line.
    // A real paragraph gap or different column boundary keeps each link in its row.
    expect(links[0].rect[1] - links[1].rect[1]).toBeCloseTo(
      leading === 14 && aligned && !obstacle ? 0 : leading,
      2
    )
    expect(links.map((link) => link.url)).toEqual(
      labels.map(() => 'https://example.org/reference/2020')
    )
    // Reflow stays within the left-column ownership envelope; no link crosses the gutter.
    expect(links.every((link) => link.rect[0] >= 39.5 && link.rect[2] <= 265.5)).toBe(true)
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each([true, false])(
  'keeps joined labels in their ruled table rows when adjacent cells exist (%s)',
  async (adjacentCells) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([400, 500]),
      caller = lease(),
      labels = ['Initial observations 2018', 'Simulated samples', 'Independent samples'],
      translation = '2018年初始观测，模拟样本和独立样本。'
    for (const [index, label] of labels.entries()) {
      page.drawText(label, { font, size: 10, x: 70, y: 400 - index * 16 })
    }
    page.drawLine({ start: { x: 45, y: 394 }, end: { x: 325, y: 394 }, thickness: 0.5 })
    if (adjacentCells) {
      page.drawText('12', { font, size: 10, x: 245, y: 400 })
      page.drawText('48', { font, size: 10, x: 245, y: 384 })
    }
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const output = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'joined-table-row-labels',
          data: await pdf.save(),
          preserveUnsupported: true,
          pages: [{ width: 400, height: 500 }],
          units: [
            {
              source: labels.join(' '),
              translation,
              fragments: labels.map((label, index) => ({
                pageNumber: 1,
                rect: {
                  x: 70 / 400,
                  y: (92 + index * 16) / 500,
                  width: 110 / 400,
                  height: 10 / 500
                },
                items: [{ text: label }]
              }))
            }
          ]
        },
        caller.lease
      )
      expect(output?.layoutFailures).toEqual(
        adjacentCells
          ? [
              expect.objectContaining({
                code: 'unsupported-layout',
                phase: 'planning',
                unitIndex: 0
              })
            ]
          : []
      )
      task = getDocument({ data: output!.data, useSystemFonts: true })
      const outputPage = await (await task.promise).getPage(1)
      const items = (await outputPage.getTextContent()).items.filter((item) => 'str' in item)
      if (adjacentCells) {
        expect(items.filter((item) => item.str.trim()).map(({ str }) => str)).toEqual([
          ...labels,
          '12',
          '48'
        ])
        expect(
          items.filter((item) => item.str.trim()).map(({ transform }) => transform[5])
        ).toEqual([400, 384, 368, 400, 384])
      } else {
        expect(
          items
            .map(({ str }) => str)
            .join('')
            .replace(/\s/gu, '')
        ).toBe(translation)
      }
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each(['empty', 'text', 'rule', 'link'] as const)(
  'keeps a short final row within its declared boundary beside %s space',
  async (obstacle) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease(),
      labels = ['Author and', 'Colleague, 2020'],
      prefix = 'Previous work (',
      tail = ') reports useful results.',
      translation = '我们重新核实了此前研究（Author and Colleague, 2020）的结果。',
      annotations = []
    page.drawText(prefix, { font, size: 12, x: 40, y: 700 })
    for (const [index, label] of labels.entries()) {
      const x = index ? 40 : 40 + font.widthOfTextAtSize(prefix, 12),
        y = 700 - index * 14
      page.drawText(label, { font, size: 12, x, y })
      annotations.push(
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [x - 0.1, y - 2.5, x + font.widthOfTextAtSize(label, 12) + 0.1, y + 8.5],
            Border: [0, 0, 0],
            A: { S: 'URI', URI: PDFString.of('https://example.org/reference/2020') }
          })
        )
      )
    }
    page.drawText(tail, { font, size: 12, x: 40 + font.widthOfTextAtSize(labels[1], 12), y: 686 })
    if (obstacle === 'text') page.drawText('X', { font, size: 8, x: 258, y: 686 })
    if (obstacle === 'rule')
      page.drawLine({ start: { x: 258, y: 685 }, end: { x: 263, y: 690 }, thickness: 0.2 })
    if (obstacle === 'link')
      annotations.push(
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [258, 684, 263, 692],
            Border: [0, 0, 0]
          })
        )
      )
    page.node.set(PDFName.of('Annots'), pdf.context.obj(annotations))
    let target: ReturnType<typeof getDocument> | undefined
    try {
      const output = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'short-owned-tail',
          data: await pdf.save(),
          preserveUnsupported: true,
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source: prefix + labels.join(' ') + tail,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 40 / 600, y: 91 / 800, width: 300 / 600, height: 13 / 800 }
                },
                {
                  pageNumber: 1,
                  rect: { x: 40 / 600, y: 105 / 800, width: 215 / 600, height: 13 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(output!.layoutFailures).toHaveLength(0)
      target = getDocument({ data: output!.data, useSystemFonts: true })
      const outputPage = await (await target.promise).getPage(1),
        links = await outputPage.getAnnotations(),
        text = (await outputPage.getTextContent()).items
          .flatMap((item) => ('str' in item ? [item.str] : []))
          .join('')
          .replace(/\s/gu, '')
      expect(text).toBe(translation.replace(/\s/gu, '') + (obstacle === 'text' ? 'X' : ''))
      // Empty native space is not output capacity declared by the caller.
      expect(links[0].rect[1] - links[1].rect[1]).toBeCloseTo(14, 2)
      expect(links[0].rect[2]).toBeLessThanOrEqual(340.5)
      expect(links[1].rect[2]).toBeLessThanOrEqual(255.5)
      if (obstacle === 'link') expect(links[2].rect).toEqual([258, 684, 263, 692])
    } finally {
      await target?.destroy()
      caller.release()
    }
  }
)

it.each([
  { jitter: 0.055, changed: false, retained: false },
  { jitter: 0.25, changed: false, retained: true },
  { jitter: 1.5, changed: false, retained: true },
  { jitter: 0.055, changed: true, retained: true }
])(
  'keeps native citation row geometry across engine whitespace (jitter $jitter, changed $changed)',
  async ({ jitter, changed, retained }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease(),
      label = 'J´ozefowicz et al.',
      source = `See ${label}${changed ? ` and ${label}` : ''} confirms.`,
      translation = `相关研究的详细方法见 ${changed ? `Kowalski et al.，以及 ${label}` : label}，结论得到确认。`,
      annotations = []
    let x = 40
    page.drawText('See ', { font, size: 12, x, y: 700 })
    x += font.widthOfTextAtSize('See ', 12)
    for (let index = 0; index < (changed ? 2 : 1); index++) {
      const left = x
      page.drawText('J', { font, size: 12, x, y: 700 })
      x += font.widthOfTextAtSize('J', 12)
      // A publisher's independently painted accent can have a positioning
      // space and a small baseline correction, while PDF.js omits that space.
      page.drawText('´ ', { font, size: 12, x: x + 1, y: 700 + jitter })
      page.drawText('ozefowicz et al.', { font, size: 12, x, y: 700 })
      x += font.widthOfTextAtSize('ozefowicz et al.', 12)
      annotations.push(
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [left, 697, x, 711],
            Border: [0, 0, 0],
            A: { S: 'URI', URI: PDFString.of(`https://example.org/reference/${index}`) }
          })
        )
      )
      const suffix = changed && index === 0 ? ' and ' : ' confirms.'
      page.drawText(suffix, { font, size: 12, x, y: 700 })
      x += font.widthOfTextAtSize(suffix, 12)
    }
    page.node.set(PDFName.of('Annots'), pdf.context.obj(annotations))
    const data = await pdf.save(),
      original = getDocument({ data: data.slice(), useSystemFonts: true })
    let target: ReturnType<typeof getDocument> | undefined
    try {
      const result = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'native-citation-row-whitespace',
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
                  rect: { x: 40 / 600, y: 80 / 800, width: 470 / 600, height: 80 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(result!.layoutFailures).toHaveLength(retained ? 1 : 0)
      if (retained)
        expect(result!.layoutFailures[0].code).toBe(changed ? 'annotations' : 'overflow')
      target = getDocument({ data: result!.data.slice(), useSystemFonts: true })
      const before = await (await original.promise).getPage(1),
        after = await (await target.promise).getPage(1),
        beforeItems = (await before.getTextContent()).items.filter(
          (item): item is import('pdfjs-dist/types/src/display/api').TextItem => 'str' in item
        ),
        afterItems = (await after.getTextContent()).items.filter(
          (item): item is import('pdfjs-dist/types/src/display/api').TextItem => 'str' in item
        ),
        text = afterItems
          .map((item) => item.str)
          .join('')
          .replace(/\s/gu, ''),
        beforeLinks = await before.getAnnotations(),
        afterLinks = await after.getAnnotations()
      expect(text).toBe((retained ? source : translation).replace(/\s/gu, ''))
      expect(afterLinks.map((link) => link.url)).toEqual(beforeLinks.map((link) => link.url))
      for (const [index, link] of afterLinks.entries()) {
        expect(link.rect[2] - link.rect[0]).toBeCloseTo(
          beforeLinks[index].rect[2] - beforeLinks[index].rect[0],
          3
        )
        expect(link.rect[3] - link.rect[1]).toBeCloseTo(
          beforeLinks[index].rect[3] - beforeLinks[index].rect[1],
          3
        )
      }
      if (!retained) {
        // Preserve the native accent correction, rather than flattening its
        // baseline or redrawing a visually different author identity.
        const accents = (items: typeof beforeItems): typeof beforeItems =>
          items.filter((item) => item.str.includes('´'))
        const beforeAccents = accents(beforeItems),
          afterAccents = accents(afterItems)
        expect(afterAccents).toHaveLength(beforeAccents.length)
        afterAccents.forEach((accent, index) => {
          expect(accent.transform[3]).toBeCloseTo(beforeAccents[index].transform[3], 3)
          expect(accent.transform[5] - afterLinks[index].rect[1]).toBeCloseTo(
            beforeAccents[index].transform[5] - beforeLinks[index].rect[1],
            3
          )
        })
        for (const item of afterItems) {
          expect(item.transform[4]).toBeGreaterThanOrEqual(40 - 0.01)
          expect(item.transform[4] + item.width).toBeLessThanOrEqual(510 + 0.01)
          expect(item.transform[5]).toBeGreaterThanOrEqual(640 - 0.01)
          expect(item.transform[5]).toBeLessThanOrEqual(720 + 0.01)
        }
      }
    } finally {
      await target?.destroy()
      await original.destroy()
      caller.release()
    }
  }
)

it('preserves partial-object citation links when the native label uses NBSP', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.TimesRoman),
    page = pdf.addPage([600, 800]),
    caller = lease(),
    native = 'See Table\u00a01 confirms.',
    source = 'See Table 1 confirms.',
    translation = '上述结果见表1，结论得到确认。',
    left = 40 + font.widthOfTextAtSize('See ', 12)
  page.drawText(native, { font, size: 12, x: 40, y: 700 })
  page.node.set(
    PDFName.of('Annots'),
    pdf.context.obj([
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: [left, 697, left + font.widthOfTextAtSize('Table\u00a01', 12), 711],
          Border: [0, 0, 0],
          A: { S: 'URI', URI: PDFString.of('https://example.org/table/1') }
        })
      )
    ])
  )
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const result = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'partial-native-nbsp-link',
        data: await pdf.save(),
        pages: [{ width: 600, height: 800 }],
        preserveUnsupported: true,
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 40 / 600, y: 80 / 800, width: 470 / 600, height: 80 / 800 }
              }
            ]
          }
        ]
      },
      caller.lease
    )
    expect(result!.layoutFailures).toEqual([])
    target = getDocument({ data: result!.data.slice(), useSystemFonts: true })
    const written = await (await target.promise).getPage(1),
      text = (await written.getTextContent()).items
        .flatMap((item) => ('str' in item ? [item.str] : []))
        .join('')
        .replace(/\s/gu, '')
    expect(text).toBe(translation)
    expect((await written.getAnnotations()).map((link) => link.url)).toEqual([
      'https://example.org/table/1'
    ])
  } finally {
    await target?.destroy()
    caller.release()
  }
})

it.each([false, true])(
  'writes a translated sentence with separate links in one unchanged citation (%s)',
  async (changedYear) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      caller = lease(),
      citation = 'Davis & Li 2021',
      remainder = ' concluded this.',
      source = citation + remainder,
      translation = (changedYear ? 'Davis & Li 2022' : citation) + ' 得出了这一结论。',
      width = (text: string): number => font.widthOfTextAtSize(text, 12)
    page.drawText(citation, { font, size: 12, x: 40, y: 700 })
    page.drawText(remainder, { font, size: 12, x: 40 + width(citation), y: 700 })
    const labels = ['Davis & Li', '2021'],
      urls = ['https://example.org/authors', 'https://example.org/year'],
      linkRects = labels.map((label) => {
        const start = 40 + width(citation.slice(0, citation.indexOf(label)))
        return [start, 697, start + width(label), 711]
      })
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj(
        linkRects.map((rect, index) =>
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: rect,
              Border: [0, 0, 0],
              A: { S: 'URI', URI: PDFString.of(urls[index]) }
            })
          )
        )
      )
    )
    let target: ReturnType<typeof getDocument> | undefined
    try {
      const result = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'partial-native-author-year-links',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          preserveUnsupported: true,
          preserveUnmatched: true,
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 39 / 600, y: 80 / 800, width: 400 / 600, height: 80 / 800 }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(result!.layoutFailures.map(({ code }) => code)).toEqual(
        changedYear ? ['annotations'] : []
      )
      target = getDocument({ data: result!.data.slice(), useSystemFonts: true })
      const written = await (await target.promise).getPage(1),
        text = (await written.getTextContent()).items
          .flatMap((item) => ('str' in item ? [item.str] : []))
          .join('')
          .replace(/\s/gu, ''),
        links = await written.getAnnotations()
      expect(text).toBe((changedYear ? source : translation).replace(/\s/gu, ''))
      expect(links.map((link) => link.url)).toEqual(urls)
      for (const [index, { rect }] of links.entries()) {
        expect(rect[2] - rect[0]).toBeCloseTo(linkRects[index][2] - linkRects[index][0], 3)
        expect(rect[3] - rect[1]).toBeCloseTo(linkRects[index][3] - linkRects[index][1], 3)
      }
      expect(links[0].rect[2]).toBeLessThan(links[1].rect[0])
    } finally {
      await target?.destroy()
      caller.release()
    }
  }
)

it.each([
  'clause',
  'whitespace',
  'same-column',
  'narrow-tail',
  'no-script',
  'raised-script',
  'native-anchor'
] as const)(
  'balances a right-column short tail without moving a preceding script (%s)',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([612, 792]),
      caller = lease(),
      left = 'A statement discusses token',
      middle = 't',
      lowered = kind !== 'raised-script',
      point = kind === 'no-script' ? 12 : 8.4,
      x = 40 + font.widthOfTextAtSize(middle, 12),
      rightX = kind === 'same-column' ? 40 : 320,
      translation =
        '甲'.repeat(24) +
        'tk' +
        (kind === 'native-anchor' ? '[1]' : '') +
        (kind === 'whitespace' ? '， ' : '，') +
        '乙'.repeat(10) +
        '丙'
    page.drawText(left, { font, size: 12, x: 40, y: 100 })
    page.drawText(middle, { font, size: 12, x: 40, y: 86 })
    page.drawText('k', {
      font,
      size: point,
      x,
      y: 86 + (kind === 'no-script' ? 0 : lowered ? -1.8 : 1.8)
    })
    let restX = x + font.widthOfTextAtSize('k', point)
    if (kind === 'native-anchor') {
      const width = font.widthOfTextAtSize('[1]', 12)
      page.drawText('[1]', { font, size: 12, x: restX, y: 86 })
      page.node.set(
        PDFName.of('Annots'),
        pdf.context.obj([
          pdf.context.register(
            pdf.context.obj({
              Type: 'Annot',
              Subtype: 'Link',
              Rect: [restX - 0.1, 83, restX + width + 0.1, 97],
              Border: [0, 0, 0],
              A: { S: 'URI', URI: PDFString.of('https://example.org/anchor') }
            })
          )
        ])
      )
      restX += width
    }
    page.drawText(' and gives a final', { font, size: 12, x: restX, y: 86 })
    page.drawText('set.', { font, size: 12, x: rightX, y: 700 })
    page.drawText('Unrelated text.', { font, size: 12, x: 320, y: 650 })
    const input: PdfTranslationPdfRequest = {
      id: 'column-tail-script',
      data: await pdf.save(),
      pages: [{ width: 612, height: 792 }],
      units: [
        {
          source:
            left + ' tk' + (kind === 'native-anchor' ? '[1]' : '') + ' and gives a final set.',
          translation,
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 40 / 612, y: 680 / 792, width: 205 / 612, height: 33 / 792 }
            },
            {
              pageNumber: 1,
              rect: {
                x: rightX / 612,
                y: 80 / 792,
                width: (kind === 'narrow-tail' ? 100 : 205) / 612,
                height: 20 / 792
              }
            }
          ]
        }
      ]
    }
    const snapshots: unknown[] = []
    try {
      for (let attempt = 0; attempt < (kind === 'clause' ? 2 : 1); attempt++) {
        const output = await new PdfTranslationWriter(entry).generate(input, caller.lease),
          task = getDocument({ data: output!, useSystemFonts: true })
        try {
          const doc = await task.promise,
            pg = await doc.getPage(1),
            items = (await pg.getTextContent()).items.filter((i) => 'str' in i),
            head = items.filter((i) => i.transform[5] < 120),
            tail = items.filter((i) => i.transform[5] > 680),
            headText = head.map((i) => i.str).join(''),
            tailText = tail.map((i) => i.str).join('')
          expect((headText + tailText).replace(/\s/gu, '')).toBe(translation.replace(/\s/gu, ''))
          const moved = kind === 'clause' || kind === 'whitespace'
          if (moved) expect(tailText.trim()).toBe('乙'.repeat(10) + '丙')
          else expect(tailText.length).toBeLessThan(8)
          if (kind !== 'no-script') {
            const script = head.find((i) => i.str === 'k')!,
              base = head[head.indexOf(script) - 1]
            expect(script).toBeDefined()
            expect(Math.hypot(script.transform[2], script.transform[3])).toBeCloseTo(8.4, 3)
            expect(script.transform[5] - base.transform[5]).toBeCloseTo(lowered ? -1.8 : 1.8, 3)
          }
          for (const item of tail) {
            expect(item.transform[4]).toBeGreaterThanOrEqual(rightX - 0.001)
            expect(item.transform[4] + item.width).toBeLessThanOrEqual(
              rightX + (kind === 'narrow-tail' ? 100 : 205) + 0.001
            )
          }
          expect(items.map((i) => i.str).join('')).toContain('Unrelated text.')
          if (kind === 'native-anchor')
            expect(await pg.getAnnotations()).toMatchObject([{ url: 'https://example.org/anchor' }])
          snapshots.push(items.map((i) => ({ text: i.str, transform: i.transform })))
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

it.each(['single', 'merged', 'chain'])('writes native slanted relations: %s', async (layout) => {
  const mergedRows = layout === 'merged',
    chain = layout === 'chain'
  // Minimal synthetic Type1C font with two outlined slanted relation glyphs.
  const fontProgram = Buffer.from(
    'AQAEBAABAQEHTVNBTTEwAAEBAQ2L+xz5oPkQBdYP2xEAAgEBESRsZXNzb3JlcXVhbHNsYW50Z3JlYXRlcm9yZXF1YWxzbGFudAAAAAGHAYgAAwEBAixVDvmd+VuLFfyA99D4gPeli7r89/u0i1X49/vZBYsiFfz398SLV/j3+1wFDvmd3osV+ID30PyA96WLuvj3+7SLVfz3+9kFiyIV+Pf3xItX/Pf7XAUO',
    'base64'
  )
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([420, 340]),
    body = await pdf.embedFont(StandardFonts.TimesRoman),
    context = pdf.context,
    face = PDFName.of('MSAM10'),
    symbol = PDFName.of('Relation')
  const font = context.obj({
    Type: 'Font',
    Subtype: 'Type1',
    BaseFont: face,
    FirstChar: 54,
    LastChar: 62,
    Widths: [777, 0, 0, 0, 0, 0, 0, 0, 777],
    Encoding: {
      Type: 'Encoding',
      BaseEncoding: 'WinAnsiEncoding',
      Differences: [54, PDFName.of('lessorequalslant'), 62, PDFName.of('greaterorequalslant')]
    },
    FontDescriptor: context.register(
      context.obj({
        Type: 'FontDescriptor',
        FontName: face,
        Flags: 4,
        FontBBox: [0, -136, 777, 636],
        ItalicAngle: 0,
        Ascent: 636,
        Descent: -136,
        CapHeight: 636,
        StemV: 45,
        FontFile3: context.register(context.flateStream(fontProgram, { Subtype: 'Type1C' }))
      })
    ),
    ToUnicode: context.register(
      context.flateStream(
        '/CIDInit /ProcSet findresource begin 12 dict begin begincmap ' +
          '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def ' +
          '/CMapName /Relations def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange ' +
          '1 beginbfchar <20> <0020> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end'
      )
    )
  })
  page.node.setFontDictionary(symbol, context.register(font))
  const size = 12,
    baseline = 285
  const relation = (hex: string, x: number, y: number): void => {
    page.pushOperators(
      beginText(),
      setFontAndSize(symbol, size),
      setTextMatrix(1, 0, 0, 1, x, y),
      showText(PDFHexString.of(hex)),
      endText()
    )
  }
  const precedingRow = 'The estimate remains valid in both regimes.'
  const rowAdvance = 14
  if (mergedRows) page.drawText(precedingRow, { font: body, size, x: 40, y: baseline + rowAdvance })
  const chainPrefix = 'The chosen parameter lies in the closed interval 0 ',
    ordinarySource = 'We select a ⩽ 2 and b ⩾ 3 with ordinary c > 0 and 6 samples.'
  let relationStart
  if (chain) {
    const greek = await pdf.embedFont(StandardFonts.Symbol)
    page.drawText(chainPrefix, { font: body, size, x: 40, y: baseline })
    relationStart = 40 + body.widthOfTextAtSize(chainPrefix, size)
    relation('36', relationStart, baseline)
    const lambda = relationStart + size * 0.777 + 3
    page.drawText('λ', { font: greek, size, x: lambda, y: baseline })
    const second = lambda + greek.widthOfTextAtSize('λ', size) + 3
    relation('36', second, baseline)
    page.drawText(' 1.', { font: body, size, x: second + size * 0.777, y: baseline })
  } else {
    let x = 40
    for (const [text, hex] of [
      ['We select a ', '36'],
      [' 2 and b ', '3E'],
      [' 3 with ordinary c > 0 and 6 samples.', '']
    ]) {
      page.drawText(text, { font: body, size, x, y: baseline })
      x += body.widthOfTextAtSize(text, size)
      if (hex) {
        relation(hex, x, baseline)
        x += size * 0.777
      }
    }
  }
  relation('36', 180, 245)
  const data = await pdf.save(),
    original = getDocument({ data: data.slice(), fontExtraProperties: true }),
    caller = lease()
  let target: ReturnType<typeof getDocument> | undefined
  try {
    const document = await original.promise
    const { source } = await extractPdfTranslationSource({
      document,
      resourceRequestKey: 'native-slanted-relations',
      signal: caller.lease.signal
    })
    expect(source.units.map((unit) => [unit.source, unit.sourceOnly])).toEqual([
      [
        chain ? `${chainPrefix}⩽ λ ⩽ 1.` : (mergedRows ? precedingRow + ' ' : '') + ordinarySource,
        undefined
      ],
      ['⩽', true]
    ])
    const translation = chain
      ? '取 0 ⩽ λ ⩽ 1。'
      : (mergedRows ? '在这两种情况下，估计值均有效。' : '') +
        '选取 a ⩽ 2 与 b ⩾ 3，且 c > 0，共 6 个样本。'
    const unit = source.units[0]
    const [fragment] = unit.fragments
    const { rect, items } = fragment
    const advance = rowAdvance / source.pages[0].height
    const firstRow = { ...rect, height: rect.height - advance }
    // Supply the two aligned rows separately to exercise the writer's merge.
    const fragments = mergedRows
      ? [
          { ...fragment, rect: firstRow, items: items.slice(0, 1) },
          { ...fragment, rect: { ...firstRow, y: rect.y + advance }, items: items.slice(1) }
        ]
      : unit.fragments
    const result = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'native-slanted-relations',
        data,
        pages: source.pages,
        preserveUnsupported: true,
        units: [{ ...unit, fragments, translation }]
      },
      caller.lease
    )
    expect(result.layoutFailures).toEqual([])
    target = getDocument({ data: result.data.slice(), fontExtraProperties: true })
    const content = await getPdfTranslationTextContent(await (await target.promise).getPage(1))
    expect(
      content.items
        .flatMap((item) => ('str' in item ? [item.str] : []))
        .join('')
        .replace(/\s/gu, '')
    ).toBe((translation + '⩽').replace(/\s/gu, ''))
    if (chain) {
      const relations = content.items
        .filter((item) => 'str' in item)
        .filter(({ str }) => str.trim() === '⩽')
      expect(relations).toHaveLength(3)
      expect(relations[0].transform[4]).toBeLessThan(relationStart! - 20)
      expect(relations[1].transform[4] - relations[0].transform[4]).toBeLessThan(30)
      expect(relations[2].transform.slice(4)).toEqual([180, 245])
    }
  } finally {
    await target?.destroy()
    await original.destroy()
    caller.release()
  }
})

it.each([
  ['', ''],
  ['≥', '≥'],
  ['≤', '≤'],
  ['≥', '≤']
])('writes native floor delimiters (%s to %s)', async (relation, targetRelation) => {
  const pdf = await PDFDocument.create()
  const text = await pdf.embedFont(StandardFonts.TimesRoman)
  const math = await pdf.embedFont(StandardFonts.Symbol)
  const page = pdf.addPage([420, 340])
  const caller = lease()
  const source = 'The result is ⌊x/4⌋' + (relation ? ' ' + relation + ' 2.' : '.')
  const translation = '结果为⌊x/4⌋' + (relation ? ' ' + targetRelation + ' 2。' : '。')
  const exact = relation === targetRelation
  const size = 12
  let x = 40
  for (const [value, font] of [
    ['The result is ', text],
    ['\uF8F1', math],
    ['x/4', text],
    ['\uF8FC' + (relation ? ' ' + relation : ''), math],
    [relation ? ' 2.' : '.', text]
  ] as const) {
    page.drawText(value, { font, size, x, y: 285 })
    x += font.widthOfTextAtSize(value, size)
  }
  await pdf.flush()
  pdf.context
    .lookup(math.ref, PDFDict)
    .set(
      PDFName.of('ToUnicode'),
      pdf.context.register(
        pdf.context.flateStream(
          '/CIDInit /ProcSet findresource begin 12 dict begin begincmap ' +
            '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def ' +
            '/CMapName /FloorFixture def /CMapType 2 def ' +
            '1 begincodespacerange <00> <FF> endcodespacerange ' +
            '5 beginbfchar <EC> <230A> <FC> <230B> <20> <0020> <A3> <2264> <B3> <2265> endbfchar ' +
            'endcmap CMapName currentdict /CMap defineresource pop end end'
        )
      )
    )
  let task: ReturnType<typeof getDocument> | undefined
  try {
    const output = await new PdfTranslationWriter(entry).generateDetailed(
      {
        id: 'native-floor-delimiters',
        data: await pdf.save(),
        pages: [{ width: 420, height: 340 }],
        units: [
          {
            source,
            translation,
            fragments: [
              {
                pageNumber: 1,
                rect: { x: 39 / 420, y: 40 / 340, width: 175 / 420, height: 35 / 340 }
              }
            ]
          }
        ],
        preserveUnsupported: true
      },
      caller.lease
    )
    expect(output?.layoutFailures).toEqual(
      exact
        ? []
        : [{ code: 'font', phase: 'planning', pageNumbers: [1], fragmentCount: 1, unitIndex: 0 }]
    )
    task = getDocument({ data: output!.data })
    const contents = await (await (await task.promise).getPage(1)).getTextContent()
    expect(
      contents.items
        .flatMap((item) => ('str' in item ? [item.str] : []))
        .join('')
        .replace(/\s/gu, '')
    ).toBe((exact ? translation : source).replace(/\s/gu, ''))
  } finally {
    await task?.destroy()
    caller.release()
  }
})

it.each([
  ['数值约为∼ −0.25。', true],
  ['数值约为∼ −0.26。', false],
  ['数值约为∼ −0.25，复测值约为∼ −0.25。', false]
])(
  'keeps a native compound approximation only with an exact unique value (%s)',
  async (translation, exact) => {
    const pdf = await PDFDocument.create()
    const text = await pdf.embedFont(StandardFonts.TimesRoman)
    const math = await pdf.embedFont(StandardFonts.Symbol)
    const page = pdf.addPage([420, 340])
    const source = 'The estimate is ∼ −0.25.'
    const size = 12
    let x = 40
    for (const [value, font] of [
      ['The estimate is ', text],
      ['∼ −', math],
      ['0.25.', text]
    ] as const) {
      page.drawText(value, { font, size, x, y: 285 })
      x += font.widthOfTextAtSize(value, size)
    }
    const caller = lease()
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const output = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'native-compound-approximation',
          data: await pdf.save(),
          pages: [{ width: 420, height: 340 }],
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 39 / 420, y: 40 / 340, width: 175 / 420, height: 35 / 340 }
                }
              ]
            }
          ],
          preserveUnsupported: true
        },
        caller.lease
      )
      expect(output?.layoutFailures).toHaveLength(exact ? 0 : 1)
      task = getDocument({ data: output!.data })
      const contents = await (await (await task.promise).getPage(1)).getTextContent()
      expect(
        contents.items
          .flatMap((item) => ('str' in item ? [item.str] : []))
          .join('')
          .replace(/\s/gu, '')
      ).toBe((exact ? translation : source).replace(/\s/gu, ''))
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each([
  ['tiny internal displacement', true, 7.55, 0],
  ['tiny URI displacement', false, 7.55, -0.046],
  ['larger internal displacement', true, 7.4, -0.196]
] as const)(
  'keeps a tall numeric hit and its glyph aligned for %s',
  async (_, internal, top, dy) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.TimesRoman),
      page = pdf.addPage([600, 800]),
      [x, y, size] = [40, 700, 9],
      prefix = 'The final measured results are summarized in Table ',
      suffix = ' for all test samples.',
      source = prefix + '1' + suffix,
      translation = '见表1，其中汇总了所有受测样本的最终测量结果。',
      labelX = x + font.widthOfTextAtSize(prefix, size),
      labelWidth = font.widthOfTextAtSize('1', size),
      rect = [labelX - 0.5, y - 4, labelX + labelWidth + 0.5, y + 10.5]
    page.drawText(prefix, { font, size, x, y })
    page.drawText('1', { font, size, x: labelX, y })
    page.drawText(suffix, { font, size, x: labelX + labelWidth, y })
    page.node.set(
      PDFName.of('Annots'),
      pdf.context.obj([
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: rect,
            Border: [0, 0, 0],
            ...(internal
              ? { Dest: [page.ref, PDFName.of('XYZ'), x, y, 0] }
              : { A: { S: 'URI', URI: PDFString.of('https://example.org/reference') } })
          })
        )
      ])
    )
    const caller = lease()
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const saved = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'tall-numeral-hit',
          preserveUnsupported: true,
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: {
                    x: x / 600,
                    y: (800 - y - top) / 800,
                    width: (font.widthOfTextAtSize(source, size) + 1) / 600,
                    height: (top + 2.5) / 800
                  }
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(saved?.layoutFailures).toEqual([])
      task = getDocument({ data: saved!.data, useSystemFonts: true })
      const document = await task.promise,
        target = await document.getPage(1),
        items = (await target.getTextContent()).items.filter((item) => 'str' in item),
        links = await target.getAnnotations()
      expect(
        items
          .map(({ str }) => str)
          .join('')
          .replace(/\s/gu, '')
      ).toBe(translation)
      expect(links).toHaveLength(1)
      const [link] = links,
        numeral = items.find(({ str }) => str === '1')!,
        dx = numeral.transform[4] - labelX
      expect(dx).toBeLessThan(-100)
      expect(numeral.height).toBeCloseTo(size, 3)
      expect(numeral.width).toBeCloseTo(labelWidth, 3)
      expect(numeral.transform[5]).toBeCloseTo(y + dy, 3)
      for (const [index, value] of rect.entries())
        expect(link.rect[index]).toBeCloseTo(value + (index % 2 ? dy : dx), 3)
      if (internal) {
        expect(await document.getPageIndex(link.dest[0])).toBe(0)
        expect(link.dest.slice(1)).toEqual([{ name: 'XYZ' }, x, y, 0])
      } else expect(link.url).toBe('https://example.org/reference')
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it.each([true, false])(
  'keeps a proven front-matter affiliation centered (%s)',
  async (centered) => {
    const document = await PDFDocument.create(),
      font = await document.embedFont(StandardFonts.TimesRoman),
      page = document.addPage([612, 792]),
      source = 'Department of Atmospheric Physics, Ridge Institute',
      translation = '大气物理系，山岭研究所',
      size = 12,
      width = font.widthOfTextAtSize(source, size),
      left = (612 - width) / 2
    for (const [text, y, shift] of [
      ['Mira Sample', 652, centered ? 0 : 20],
      [source, 635, 0],
      ['Ravi Example', 611, 0]
    ] as const)
      page.drawText(text, {
        x: (612 - font.widthOfTextAtSize(text, size)) / 2 + shift,
        y,
        font,
        size
      })

    const caller = lease()
    try {
      const output = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'centered-affiliation',
          data: await document.save(),
          pages: [{ width: 612, height: 792 }],
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: {
                    x: (left - 0.5) / 612,
                    y: 147 / 792,
                    width: (width + 1) / 612,
                    height: 15 / 792
                  }
                }
              ]
            }
          ],
          preserveUnsupported: true
        },
        caller.lease
      )
      expect(output?.layoutFailures).toEqual([])
      const task = getDocument({ data: output!.data })
      try {
        const text = await (await (await task.promise).getPage(1)).getTextContent()
        const translated = text.items.find((item) => 'str' in item && item.str === translation)
        expect(translated).toBeDefined()
        if (translated && 'str' in translated) {
          if (centered) expect(translated.transform[4] + translated.width / 2).toBeCloseTo(306, 0)
          else expect(translated.transform[4]).toBeCloseTo(left - 0.5, 0)
        }
      } finally {
        await task.destroy()
      }
    } finally {
      caller.release()
    }
  }
)

it.each([true, false])(
  'keeps the mathematical tilde with an unchanged operand: %s',
  async (same) => {
    const pdf = await PDFDocument.create()
    const page = pdf.addPage([600, 800])
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    const math = await pdf.embedFont(StandardFonts.Symbol)
    const leading = 'The asymptotic estimate is '
    const source = leading + '∼ (λ)'
    const translation = same ? '渐近估计值 ∼ (λ)' : '渐近估计值 ∼ (μ)'
    page.drawText(leading, { font, size: 12, x: 40, y: 700 })
    page.drawText('∼ (λ)', {
      font: math,
      size: 12,
      x: 40 + font.widthOfTextAtSize(leading, 12),
      y: 700
    })
    const caller = lease()
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const output = await new PdfTranslationWriter(entry).generateDetailed(
        {
          id: 'mathematical-tilde',
          data: await pdf.save(),
          pages: [{ width: 600, height: 800 }],
          preserveUnsupported: true,
          units: [
            {
              source,
              translation,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 39 / 600, y: 85 / 800, width: 350 / 600, height: 25 / 800 },
                  items: [{ index: 0, text: source }]
                }
              ]
            }
          ]
        },
        caller.lease
      )
      expect(output?.layoutFailures).toHaveLength(same ? 0 : 1)
      task = getDocument({ data: output!.data.slice() })
      const content = await getPdfTranslationTextContent(await (await task.promise).getPage(1))
      expect(
        content.items
          .flatMap((item) => ('str' in item ? [item.str] : []))
          .join('')
          .replace(/\s/gu, '')
      ).toBe((same ? translation : source).replace(/\s/gu, ''))
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)
