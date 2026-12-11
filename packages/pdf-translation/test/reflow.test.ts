import {
  PDFDocument,
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFString,
  StandardFonts,
  degrees,
  rgb
} from 'pdf-lib'
import { createCanvas } from '@napi-rs/canvas'
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { expect, it } from 'vitest'
import { PdfTranslationWriter } from '../src/writer.js'
import type {
  PdfTranslationPdfRequest,
  PdfTranslationPdfResult
} from '../src/contracts/contracts.js'
import { TestCallerRegistry } from './support/callers.js'
import { resolve } from './paths.js'
import { generateReflow } from '../resources/reflow.mjs'
import { engine } from '../resources/pdfium.mjs'
import {
  extractPdfTranslationSource,
  preservePdfFigureSources,
  applyPdfContentFirstPolicy,
  pdfReflowContentKinds
} from '../src/reader.js'

const fragment = (
  pageNumber: number,
  y: number
): PdfTranslationPdfRequest['units'][number]['fragments'][number] => ({
  pageNumber,
  rect: { x: 0.1, y, width: 0.8, height: 0.05 }
})

it('round-trips an unnumbered listing once without retaining its neighboring prose', async () => {
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([420, 520]),
    mono = await pdf.embedFont(StandardFonts.Courier),
    body = await pdf.embedFont(StandardFonts.Helvetica)
  const source = 'This paragraph explains the result in ordinary prose.',
    target = '这段正文独立翻译。'
  for (const [i, line] of ['SELECT name, score', 'FROM results', 'WHERE score > 5;'].entries())
    page.drawText(line, { font: mono, x: 50, y: 460 - i * 13, size: 10 })
  page.drawText(source, { font: body, x: 40, y: 376, size: 11 })
  const task = getDocument({ data: await pdf.save() }),
    doc = await task.promise,
    signal = new AbortController().signal
  try {
    const extraction = await extractPdfTranslationSource({
        document: doc,
        resourceRequestKey: 'integration',
        signal
      }),
      ids = new Set<string>(),
      s = applyPdfContentFirstPolicy(
        (
          await preservePdfFigureSources({
            document: doc,
            extraction,
            operators: OPS,
            signal,
            onReflowFigure: (owners) => owners.forEach((id) => ids.add(id))
          })
        ).source
      ),
      k = pdfReflowContentKinds(s)
    expect(ids.size).toBeGreaterThan(0)
    const neighbor = s.units.find((u) => u.source === source)!
    expect(neighbor).toBeDefined()
    expect(neighbor.sourceOnly).not.toBe(true)
    const out = await generate(
      pdf,
      s.units.map((u) => ({
        source: u.source,
        translation: u.id === neighbor.id ? target : u.source,
        kind: k.get(u.id),
        fragments: u.fragments
      })),
      { originalRegions: s.originalRegions }
    )
    expect(out.layoutFailures).toEqual([])
    const reopen = getDocument({ data: out.data.slice() })
    try {
      const p = await (await reopen.promise).getPage(1)
      expect(
        (await p.getOperatorList()).fnArray.filter((op) => op === OPS.paintImageXObject)
      ).toHaveLength(1)
      expect((await p.getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join('')).toBe(
        target
      )
    } finally {
      await reopen.destroy()
    }
  } finally {
    await task.destroy()
  }
})

it('moves a split table caption to the next page with its verified body', async () => {
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([500, 500])
  const units: PdfTranslationPdfRequest['units'][number][] = []
  const add = (
    source: string,
    translation: string,
    y: number,
    kind: 'text' | 'visual' = 'text'
  ): void => {
    page.drawText(source, { x: 50, y: (1 - y) * 500 - 6, size: 6 })
    units.push({
      source,
      translation,
      kind,
      fragments: [{ pageNumber: 1, rect: { x: 0.1, y, width: 0.25, height: 0.014 } }]
    })
  }
  add('Opening paragraph', Array(40).fill('line').join('\n'), 0.08)
  add('Table 7', '表 7', 0.3)
  add('Annual inventory', '年度库存', 0.32)
  add('Item', 'Item', 0.35, 'visual')
  add('Quantity', 'Quantity', 0.4, 'visual')
  const rect = { x: 0.1, y: 0.34, width: 0.75, height: 0.12 }
  const out = await generate(pdf, units, { originalRegions: [{ pageNumber: 1, rect }] })
  expect(out.layoutFailures).toEqual([])
  const locations = units.map((_, i) => out.reflow!.units.find((u) => u.unitIndex === i)!.fragments)
  expect(locations[0].every((f) => f.pageNumber === 1)).toBe(true)
  expect(
    locations
      .slice(1)
      .flat()
      .every((f) => f.pageNumber === 2)
  ).toBe(true)
  expect(locations[3]).toEqual(locations[4])
})

it.each(['ruled', 'no-separator', 'translated-cell', 'two-column-prose'] as const)(
  'recovers only the native table body when padding overlaps a translated note: %s',
  async (variant) => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([500, 500])
    const units: PdfTranslationPdfRequest['units'][number][] = []
    const add = (
      source: string,
      translation: string,
      x: number,
      y: number,
      kind: 'visual' | 'text'
    ): void => {
      page.drawText(source, { x: x * 500, y: (1 - y) * 500 - 6, size: 6 })
      units.push({
        source,
        translation,
        kind,
        fragments: [{ pageNumber: 1, rect: { x, y, width: 0.12, height: 0.016 } }]
      })
    }
    add('Panel heading', '标题', 0.1, 0.16, 'text')
    for (const y of variant === 'two-column-prose'
      ? []
      : variant === 'no-separator'
        ? [0.2, 0.4]
        : [0.2, 0.25, 0.4])
      page.drawRectangle({ x: 50, y: (1 - y) * 500, width: 200, height: 0.5 })
    const kind = variant === 'two-column-prose' ? 'text' : 'visual'
    add('Group', 'Group', 0.11, 0.22, kind)
    add('Value', 'Value', 0.33, 0.22, kind)
    add('Example', variant === 'translated-cell' ? '译文' : 'Example', 0.11, 0.29, kind)
    add('42', '42', 0.33, 0.29, kind)
    add('Note attached to table', '中文表注', 0.1, 0.402, 'text')
    const out = await generate(pdf, units, {
      originalRegions: [
        { pageNumber: 1, rect: { x: 0.098, y: 0.196, width: 0.404, height: 0.207 } }
      ]
    })
    expect(out.layoutFailures).toEqual([])
    const boxes = [1, 2, 3, 4].map(
      (i) => out.reflow!.units.find((u) => u.unitIndex === i)!.fragments
    )
    expect(new Set(boxes.map((b) => JSON.stringify(b))).size === 1).toBe(variant === 'ruled')
    const task = getDocument({ data: out.data.slice() })
    try {
      const p = await (await task.promise).getPage(1),
        text = (await p.getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join('')
      expect(text).toContain('中文表注')
      if (variant === 'translated-cell') expect(text).toContain('译文')
      if (variant === 'two-column-prose') expect(text).toContain('Example')
      if (variant === 'ruled') {
        expect(
          (await p.getOperatorList()).fnArray.filter((op) => op === OPS.paintImageXObject)
        ).toHaveLength(1)
        expect(text).not.toContain('Example')
      }
    } finally {
      await task.destroy()
    }
  }
)

it.each([
  ['FitH', 500, true],
  ['FitBH', 500, true],
  ['FitBH', 499, false]
] as const)(
  'preserves the opening %s view at %i without guessing an anchor',
  async (mode, top, edge) => {
    const pdf = await PDFDocument.create(),
      first = pdf.addPage([400, 500])
    pdf.addPage([400, 500])
    pdf.catalog.set(PDFName.of('OpenAction'), pdf.context.obj([first.ref, mode, top]))
    const units = pdf.getPages().map((p, i) => {
      const source = `Paragraph ${i + 1}.`
      p.drawText(source, { x: 42, y: 432, size: 12 })
      return { source, translation: `译文${i + 1}。`, fragments: [fragment(i + 1, 0.1)] }
    })
    const out = await generate(pdf, units),
      task = getDocument({ data: out.data.slice() })
    try {
      const doc = await task.promise,
        page = await doc.getPage(1),
        view = await doc.getOpenAction()
      expect(view?.dest).toEqual([page.ref, { name: mode }, edge ? page.view[3] : top])
      expect(out.layoutFailures.map((f) => f.code)).toEqual(edge ? [] : ['annotations'])
      expect(
        (await page.getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join('')
      ).toContain(edge ? '译文1。' : 'Paragraph 1.')
    } finally {
      await task.destroy()
    }
  }
)

it.each(['proven', 'ambiguous', 'no-link'] as const)(
  'raises only an independently linked footnote digit: %s',
  async (variant) => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([400, 500]),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      x = 40 + font.widthOfTextAtSize('Method', 12)
    page.drawText('Method', { x: 40, y: 430, size: 12, font })
    page.drawText('7', { x, y: 434, size: 8, font })
    page.drawText('7https://example.org', { x: 40, y: 60, size: 9, font })
    pdf.catalog.set(
      PDFName.of('Names'),
      pdf.context.obj({
        Dests: { Names: [PDFString.of('Hfootnote.7'), [page.ref, 'XYZ', 40, 60, null]] }
      })
    )
    if (variant !== 'no-link')
      link(pdf, 1, [x - 1, 432, x + 6, 443], { Dest: PDFString.of('Hfootnote.7') })
    const out = await generate(
      pdf,
      [
        {
          source: 'Method7',
          translation: variant === 'ambiguous' ? '方法7和对照7' : '方法7',
          kind: 'text',
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 0.095, y: 0.105, width: 0.18, height: 0.05 },
              items: [
                { index: 0, text: 'Method' },
                { index: 1, text: '7' }
              ]
            }
          ]
        },
        {
          source: '7https://example.org',
          translation: '7https://example.org',
          kind: 'text',
          fragments: [fragment(1, 0.86)]
        }
      ],
      { allowLinkOmission: true }
    )
    expect(out.layoutFailures.map((v) => v.unitIndex)).toEqual(variant === 'proven' ? [] : [0])
    if (variant === 'proven') {
      const t = getDocument({ data: out.data.slice() })
      try {
        const doc = await t.promise,
          page = await doc.getPage(1),
          c = await page.getTextContent(),
          f = c.items.find((i) => 'str' in i && i.str.trim() === '7')
        expect(f && 'height' in f && f.height).toBeCloseTo((11 * 8) / 12, 2)
        const links = await page.getAnnotations()
        expect(links).toHaveLength(1)
        const dest =
          typeof links[0].dest === 'string'
            ? await doc.getDestination(links[0].dest)
            : links[0].dest
        expect(await doc.getPageIndex(dest[0])).toBe(0)
        if (!f || !('transform' in f)) throw Error('Missing footnote marker')
        expect(links[0].rect[0]).toBeCloseTo(f.transform[4], 2)
        expect(links[0].rect[1]).toBeCloseTo(f.transform[5], 2)
      } finally {
        await t.destroy()
      }
    }
  }
)

it('round-trips fraction slashes inside mixed text without admitting other missing glyphs', async () => {
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([400, 500]),
    target = '浓度 ∼2 cfu ⁄ cc，比例 ∼16 ⁄ 31。p𝑝、α𝛼、ρ𝜌。p˂0.01，p˃0.05；a<b，a>b。'
  const units = ['First paragraph.', 'Second paragraph.'].map((source, i) => {
    page.drawText(source, { x: 42, y: 432 - i * 100, size: 12 })
    return {
      source,
      translation: i ? '缺字\u{10FFFF}' : target,
      fragments: [fragment(1, 0.1 + i * 0.2)]
    }
  })
  const out = await generate(pdf, units),
    task = getDocument({ data: out.data.slice() })
  try {
    expect(out.layoutFailures.map((f) => [f.unitIndex, f.code])).toEqual([[1, 'font']])
    const text = await (await (await task.promise).getPage(1)).getTextContent()
    expect(
      text.items
        .map((i) => ('str' in i ? i.str : ''))
        .join('')
        .replace(/\s/gu, '')
    ).toContain(target.replace(/\s/gu, ''))
  } finally {
    await task.destroy()
  }
})

it.each([
  'italic',
  'rotated',
  'reflected',
  'missing-owner',
  'mismatched-text',
  'ambiguous'
] as const)(
  'requires a horizontal baseline and matching native text for synthetic italic: %s',
  async (variant) => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([400, 500]),
      source = 'Horizontal prose.',
      target = '水平正文。'
    page.drawText(source, {
      font: await pdf.embedFont(StandardFonts.Helvetica),
      size: 12,
      x: 80,
      y: 420,
      ...(variant === 'rotated'
        ? { rotate: degrees(18) }
        : variant === 'reflected'
          ? { rotate: degrees(180), ySkew: degrees(18) }
          : { ySkew: degrees(18) })
    })
    const f = {
      pageNumber: 1,
      rect: { x: 0, y: 0, width: 0.75, height: 0.35 },
      items:
        variant === 'missing-owner'
          ? []
          : [{ index: 0, text: variant === 'mismatched-text' ? 'Other text.' : source }]
    }
    const out = await generate(pdf, [
      { source, translation: target, kind: 'text', fragments: [f] },
      ...(variant === 'ambiguous'
        ? [{ source, translation: source, kind: 'text' as const, fragments: [f] }]
        : [])
    ])
    const ready = variant === 'italic'
    expect(out.reflow!.originalPageNumbers).toEqual(ready ? [] : [1])
    expect(out.layoutFailures.map((f) => f.code)).toEqual(ready ? [] : ['unsupported-layout'])
    const task = getDocument({ data: out.data.slice() })
    try {
      const text = await (await (await task.promise).getPage(1)).getTextContent()
      expect(
        text.items
          .map((i) => ('str' in i ? i.str : ''))
          .join('')
          .includes(target)
      ).toBe(ready)
    } finally {
      await task.destroy()
    }
  }
)

it.each(['unique', 'duplicate', 'different-margin'] as const)(
  'maps a numbered table destination in the caption margin only with a unique owner: %s',
  async (variant) => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([400, 500])
    const units: PdfTranslationPdfRequest['units'][number][] = []
    const add = (source: string, translation: string, top: number): void => {
      page.drawText(source, { x: 40, y: top - 9, size: 10 })
      units.push({
        source,
        translation,
        kind: 'text',
        fragments: [
          {
            pageNumber: 1,
            rect: { x: 0.1, y: 1 - top / 500, width: 0.42, height: 0.025 },
            items: [{ index: units.length, text: source }]
          }
        ]
      })
    }
    add('Opening paragraph.', '独立正文。', 460)
    add('Table 7. Annual volumes.', '表7：年度总量。', 360)
    if (variant === 'duplicate') add('Table 7. Repeated label.', '表7：重复标签。', 250)
    const dest = [page.ref, 'XYZ', variant === 'different-margin' ? 68 : 40, 363, null]
    pdf.catalog.set(
      PDFName.of('Names'),
      pdf.context.obj({ Dests: { Names: [PDFString.of('tbl7'), dest] } })
    )
    const out = await generate(pdf, units, { allowLinkOmission: true })
    const task = getDocument({ data: out.data.slice() })
    try {
      const doc = await task.promise,
        target = await doc.getDestination('tbl7')
      expect(target).toBeTruthy()
      if (variant === 'unique') {
        expect(out.layoutFailures).toEqual([])
        const f = out.reflow!.units.find((u) => u.unitIndex === 1)!.fragments[0]
        expect(await doc.getPageIndex(target![0])).toBe(f.pageNumber - 1)
        expect(target![3]).toBeCloseTo((1 - f.rect.y) * 841.89, 2)
      } else {
        expect(out.reflow!.originalPageNumbers).toEqual([1])
        expect(target!.slice(2)).toEqual(dest.slice(2))
      }
    } finally {
      await task.destroy()
    }
  }
)

it.each(['same', 'changed panel'] as const)(
  'keeps two partial figure links distinct after reflow: %s',
  async (variant) => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([500, 500]),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    const s = 'First see Fig. 8A here, then see Fig. 8B there.',
      t = variant === 'same' ? '先见图8A，再见图8B。' : '先见图8A，再见图8C。'
    page.drawText(s, { x: 40, y: 410, font, size: 10 })
    for (const [i, m] of [...s.matchAll(/Fig\. 8/g)].entries()) {
      const x = 40 + font.widthOfTextAtSize(s.slice(0, m.index), 10)
      link(pdf, 1, [x, 409, x + font.widthOfTextAtSize(m[0], 10), 418], {
        A: { S: 'URI', URI: PDFString.of(`https://example.org/panel-${i}`) }
      })
    }
    const out = await generate(
      pdf,
      [
        {
          source: s,
          translation: t,
          kind: 'text',
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 0.076, y: 0.15, width: 0.66, height: 0.05 },
              items: [{ index: 0, text: s }]
            }
          ]
        }
      ],
      { allowLinkOmission: true }
    )
    const task = getDocument({ data: out.data.slice() })
    try {
      const doc = await task.promise,
        p = await doc.getPage(1),
        ann = await p.getAnnotations()
      expect(ann.map((a) => a.url)).toEqual([
        'https://example.org/panel-0',
        'https://example.org/panel-1'
      ])
      expect(ann[0].rect[2]).toBeLessThan(ann[1].rect[0])
      if (variant === 'same') {
        expect(out.layoutFailures).toEqual([])
        expect(
          (await p.getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join('')
        ).toBe(t)
      } else expect(out.reflow!.originalPageNumbers).toEqual([1])
    } finally {
      await task.destroy()
    }
  }
)

it.each(['unique', 'prefix', 'duplicate', 'wrong-position', 'missing-alias'] as const)(
  'maps an independently named XYZ bookmark to the native heading: %s',
  async (variant) => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([400, 500]),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      n = PDFName.of,
      ctx = pdf.context
    page.drawText('Actual heading', { x: 50, y: 435, size: 12, font })
    if (variant === 'prefix') page.drawText('Further details.', { x: 50, y: 416, size: 12, font })
    page.drawText('Plain text.', { x: 40, y: 300, size: 12, font })
    if (variant === 'duplicate') page.drawText('Actual heading', { x: 50, y: 355, size: 12, font })
    const dest = [page.ref, 'XYZ', variant === 'wrong-position' ? 160 : 50, 448, 0],
      root = ctx.obj({ Type: 'Outlines', Count: 1 }),
      ref = ctx.register(root),
      item = ctx.register(
        ctx.obj({ Title: PDFString.of('Actual heading'), Parent: ref, Dest: dest })
      )
    root.set(n('First'), item)
    root.set(n('Last'), item)
    pdf.catalog.set(n('Outlines'), ref)
    if (variant !== 'missing-alias')
      pdf.catalog.set(n('Names'), ctx.obj({ Dests: { Names: [PDFString.of('section'), dest] } }))
    const out = await generate(pdf, [
      {
        source: 'Plain text.',
        translation: '译文。',
        kind: 'text',
        fragments: [fragment(1, 0.37)]
      },
      ...(variant === 'prefix'
        ? [
            {
              source: 'Actual heading Further details.',
              translation: 'Actual heading Further details.',
              kind: 'text' as const,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 0.12, y: 0.116, width: 0.25, height: 0.06 },
                  items: [
                    { index: 0, text: 'Actual heading' },
                    { index: 1, text: 'Further details.' }
                  ]
                }
              ]
            }
          ]
        : [])
    ])
    expect(out.layoutFailures.map((f) => f.code)).toEqual(
      variant === 'unique' || variant === 'prefix' ? [] : ['annotations']
    )
    const task = getDocument({ data: out.data.slice() })
    try {
      const doc = await task.promise,
        outline = await doc.getOutline()
      expect(outline?.[0].title).toBe('Actual heading')
      if (variant === 'unique' || variant === 'prefix') {
        expect(await doc.getDestination('section')).toEqual(outline![0].dest)
        if (variant === 'unique')
          expect((await (await doc.getPage(1)).getOperatorList()).fnArray).toContain(
            OPS.paintImageXObject
          )
      }
    } finally {
      await task.destroy()
    }
  }
)

it.each(['isolated', 'translated-overlap', 'small-ink', 'verified-run'] as const)(
  'localizes adjacent sheared glyphs without a guessed paragraph: %s',
  async (variant) => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([400, 500]),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    for (const [i, ch] of (variant === 'small-ink' ? ['…'] : ['W', 'W', 'W']).entries())
      page.drawText(ch, { font, x: 60 + 10 * i, y: 430, size: 12, ySkew: degrees(18) })
    page.drawText('Plain text.', { font, x: 40, y: 350, size: 12 })
    const out = await generate(pdf, [
      {
        source: 'Plain text.',
        translation: '普通正文。',
        kind: 'text',
        fragments: [
          variant !== 'translated-overlap'
            ? fragment(1, 0.27)
            : { pageNumber: 1, rect: { x: 0.08, y: 0.1, width: 0.8, height: 0.3 } }
        ]
      },
      ...(variant === 'verified-run'
        ? [
            {
              source: 'WWW',
              translation: '字形归属已确认。',
              kind: 'text' as const,
              fragments: [
                {
                  pageNumber: 1,
                  rect: { x: 0.15, y: 0.121, width: 0.08, height: 0.02 },
                  items: [{ index: 0, text: 'WWW' }]
                }
              ]
            }
          ]
        : [])
    ])
    expect(out.layoutFailures.map((f) => f.code)).toEqual(
      variant !== 'translated-overlap' ? [] : ['unsupported-layout']
    )
    if (variant !== 'translated-overlap') {
      const task = getDocument({ data: out.data.slice() })
      try {
        expect(
          (await (await (await task.promise).getPage(1)).getOperatorList()).fnArray.filter(
            (op) => op === OPS.paintImageXObject
          )
        ).toHaveLength(variant === 'verified-run' ? 0 : 1)
        if (variant === 'verified-run')
          expect(
            (await (await (await task.promise).getPage(1)).getTextContent()).items
              .map((i) => ('str' in i ? i.str : ''))
              .join('')
          ).toContain('字形归属已确认。')
      } finally {
        await task.destroy()
      }
    }
  }
)

it.each([true, false])(
  'pairs a header emblem only with an adjacent short title: adjacent=%s',
  async (adjacent) => {
    const pdf = await PDFDocument.create(),
      p = pdf.addPage([400, 500]),
      image = await pdf.embedPng(createCanvas(30, 30).toBuffer('image/png'))
    p.drawImage(image, { x: 30, y: 445, width: 30, height: 30 })
    const x = adjacent ? 64 : 102
    p.drawText('Archive edition', { x, y: 459, size: 12 })
    const out = await generate(pdf, [
      {
        source: 'Archive edition',
        translation: '档案版本',
        kind: 'text',
        fragments: [{ pageNumber: 1, rect: { x: x / 400, y: 0.05, width: 0.28, height: 0.032 } }]
      }
    ])
    expect(out.layoutFailures).toEqual([])
    const r = out.reflow!.units[0].fragments[0].rect
    expect(r.x > 0.1).toBe(adjacent)
  }
)

it.each(['down', 'up', 'edge-border', 'linked', 'overlap', 'axis', 'destination'] as const)(
  'lays out an isolated manuscript band without dropping its raster: %s',
  async (variant) => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([400, 500]),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      label = variant === 'axis' ? 'Long axis label' : 'Author Manuscript',
      up = variant === 'up'
    page.drawRectangle({ x: 10, y: 50, width: 13, height: 390, color: rgb(0.9, 0.9, 0.9) })
    page.drawText(`${label} ${label}`, {
      font,
      size: 10,
      x: up ? 21 : 13,
      y: up ? 55 : 435,
      rotate: degrees(up ? 90 : -90)
    })
    page.drawText('An ordinary paragraph.', { font, size: 12, x: 50, y: 440 })
    if (variant === 'edge-border')
      page.drawRectangle({ x: 22, y: 421, width: 32, height: 0.6, color: rgb(0, 0, 0) })
    if (variant === 'overlap')
      page.drawRectangle({ x: 11, y: 60, width: 5, height: 5, color: rgb(0, 0, 0) })
    if (variant === 'linked')
      link(pdf, 1, [10, 55, 23, 435], { A: { S: 'URI', URI: PDFString.of('https://example.org') } })
    if (variant === 'destination')
      pdf.catalog.set(PDFName.of('OpenAction'), pdf.context.obj([page.ref, 'Fit']))
    const rect = { x: 10 / 400, y: 0.12, width: 13 / 400, height: 0.78 },
      units = [
        ...Array.from({ length: 2 }, (_, i) => ({
          source: label,
          translation: label,
          kind: 'visual' as const,
          fragments: [
            {
              pageNumber: 1,
              rect: { ...rect, y: (up ? 0.54 : 0.13) + i * 0.17, height: 0.17 },
              items: [{ index: i, text: label }]
            }
          ]
        })),
        {
          source: 'An ordinary paragraph.',
          translation: '普通正文。',
          fragments: [fragment(1, 0.08)]
        }
      ]
    const out = await generate(pdf, units, { originalRegions: [{ pageNumber: 1, rect }] }),
      task = getDocument({ data: out.data.slice() })
    try {
      expect(out.layoutFailures).toEqual([])
      const doc = await task.promise,
        op = await (await doc.getPage(1)).getOperatorList(),
        band = out.reflow!.units.find((u) => u.unitIndex === 0)!.fragments[0].rect
      expect(op.fnArray).toContain(OPS.paintImageXObject)
      expect(band.width > band.height).toBe(variant === 'down' || variant === 'edge-border' || up)
      if (variant === 'down' || variant === 'edge-border' || up)
        expect(
          op.argsArray.some(
            (a, i) =>
              op.fnArray[i] === OPS.transform &&
              Math.abs(a[0]) < 1e-6 &&
              a[1] === (up ? -1 : 1) &&
              a[2] === (up ? 1 : -1)
          )
        ).toBe(true)
    } finally {
      await task.destroy()
    }
  }
)

it.each(['repeat', 'once', 'axis', 'linked', 'stale'] as const)(
  'compacts only repeated isolated publisher notices: %s',
  async (variant) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      notice =
        variant === 'axis'
          ? 'Measurements on a vertical axis. '.repeat(5).trim()
          : 'Downloaded from https://example.org/paper for reading. See the Terms and Conditions for permitted use.',
      size = 420 / font.widthOfTextAtSize(notice, 1),
      savedNotice = variant === 'stale' ? notice.replace('paper', 'other') : notice,
      count = variant === 'once' ? 1 : 2
    for (let i = 0; i < count; i++) {
      const page = pdf.addPage([400, 500])
      page.drawText('Body paragraph.', { font, x: 40, y: 440, size: 12 })
      page.drawText(notice, { font, x: 395, y: 30, size, rotate: degrees(90) })
      if (variant === 'linked')
        link(pdf, i + 1, [388, 30, 397, 450], {
          A: { S: 'URI', URI: PDFString.of('https://example.org') }
        })
    }
    const data = await pdf.save(),
      native = await engine(),
      src = native.open(data),
      units = [],
      originalRegions = []
    try {
      for (let i = 1; i <= count; i++) {
        const p = native.p.FPDF_LoadPage(src.doc, i - 1)
        try {
          const [l, b, r, t] = native
              .objects(p)
              .find((o) => o.type === 1 && o.text.trim() === notice).bounds,
            rect = { x: l / 400, y: 1 - t / 500, width: (r - l) / 400, height: (t - b) / 500 }
          units.push(
            {
              source: 'Body paragraph.',
              translation: '保留的正文。',
              kind: 'text',
              fragments: [fragment(i, 0.08)]
            },
            {
              source: savedNotice,
              translation: savedNotice,
              kind: 'visual',
              fragments: [{ pageNumber: i, rect, items: [{ index: 1, text: savedNotice }] }]
            }
          )
          originalRegions.push({ pageNumber: i, rect })
        } finally {
          native.p.FPDF_ClosePage(p)
        }
      }
    } finally {
      src.close()
    }
    const out = await generateReflow({
        data,
        pages: pdf.getPages().map((p) => p.getSize()),
        units,
        originalRegions
      }),
      task = getDocument({ data: out.data.slice() })
    try {
      const doc = await task.promise
      let pictures = 0,
        text = ''
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i)
        pictures += (await page.getOperatorList()).fnArray.filter(
          (op) => op === OPS.paintImageXObject
        ).length
        text += (await page.getTextContent()).items.map((x) => ('str' in x ? x.str : '')).join('')
      }
      expect(out.layoutFailures).toEqual([])
      expect(text.split('保留的正文。').length - 1).toBe(count)
      expect(pictures).toBe(variant === 'repeat' ? 0 : count)
      expect(text.replace(/\s/gu, '').split(notice.replace(/\s/gu, '')).length - 1).toBe(
        variant === 'repeat' ? 1 : 0
      )
    } finally {
      await task.destroy()
    }
  }
)

async function generate(
  pdf: PDFDocument,
  units: PdfTranslationPdfRequest['units'],
  options: Partial<
    Pick<
      PdfTranslationPdfRequest,
      'originalRegions' | 'pages' | 'allowLinkOmission' | 'navigationPolicy'
    >
  > = {}
): Promise<PdfTranslationPdfResult> {
  const writer = new PdfTranslationWriter(() => resolve('resources/worker.mjs'))
  const caller = new TestCallerRegistry().acquire({ leaseId: 'reflow-safety', surface: 'electron' })
  try {
    const output = await writer.generateDetailed(
      {
        id: 'reflow-safety',
        layout: 'reflow',
        data: await pdf.save(),
        pages: pdf.getPages().map((page) => page.getSize()),
        units,
        ...options
      },
      caller.lease
    )
    expect(output).not.toBeNull()
    return output!
  } finally {
    caller.release()
  }
}

function link(
  pdf: PDFDocument,
  number: number,
  rect: number[],
  action: Record<string, unknown>
): void {
  pdf.getPage(number - 1).node.addAnnot(
    pdf.context.register(
      pdf.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: rect,
        Border: [0, 0, 0],
        ...action
      })
    )
  )
}

it('keeps native citation regions and their destinations in a single-column flow', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  const labels = ['Read the first paper.', 'Read the second paper.']
  const units: PdfTranslationPdfRequest['units'][number][] = []
  for (const [i, text] of labels.entries()) {
    const p = pdf.addPage([400, 500])
    p.drawText(text, { font, x: 40, y: 440, size: 12 })
    p.drawText('Independent prose.', { font, x: 40, y: 260, size: 12 })
    units.push(
      {
        source: text,
        translation: '只保留无法重定位的引文。',
        kind: 'text',
        fragments: [fragment(i + 1, 0.08)]
      },
      {
        source: 'Independent prose.',
        translation: i ? '第二段译文。' : '第一段译文。',
        kind: 'text',
        fragments: [fragment(i + 1, 0.45)]
      }
    )
  }
  const x = 40 + font.widthOfTextAtSize('Read the ', 12)
  for (const [i, label] of ['first', 'second'].entries())
    link(pdf, i + 1, [x, 438, x + font.widthOfTextAtSize(label, 12), 451], {
      Dest: [pdf.getPage(1 - i).ref, PDFName.of('XYZ'), 40, 450, null]
    })
  const out = await generate(pdf, units, { allowLinkOmission: true })
  expect(out.layoutFailures.map((f) => f.unitIndex).sort()).toEqual([0, 2])
  expect(out.reflow!.originalPageNumbers).toEqual([])
  const task = getDocument({ data: out.data.slice() })
  try {
    const doc = await task.promise,
      an = []
    let text = ''
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n)
      text += (await page.getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join('')
      an.push(...(await page.getAnnotations()))
    }
    expect(text).toContain('第一段译文。')
    expect(text).toContain('第二段译文。')
    expect(an).toHaveLength(2)
    for (const [i, a] of an.entries()) {
      const crop = out.reflow!.units.find((u) => u.unitIndex === 2 * (1 - i))!.fragments[0]
      expect(await doc.getPageIndex(a.dest[0])).toBe(crop.pageNumber - 1)
      expect(a.dest[3]).toBeGreaterThanOrEqual((1 - crop.rect.y - crop.rect.height) * 841.89 - 0.01)
      expect(a.dest[3]).toBeLessThanOrEqual((1 - crop.rect.y) * 841.89 + 0.01)
      const own = out.reflow!.units.find((u) => u.unitIndex === 2 * i)!.fragments[0]
      expect(a.rect[0]).toBeGreaterThan(own.rect.x * 595.28)
      expect(a.rect[2]).toBeLessThan((own.rect.x + own.rect.width) * 595.28)
    }
  } finally {
    await task.destroy()
  }
})

it.each([false, true])(
  'keeps isolated continuations native on a different page (overlap=%s)',
  async (overlap) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    const units: PdfTranslationPdfRequest['units'][number][] = []
    for (const [i, label] of ['See alpha now.', 'See gamma now.'].entries()) {
      const page = pdf.addPage([400, 500]),
        other = 'Independent paragraph.'
      page.drawText(label, { font, x: 40, y: 440, size: 12 })
      page.drawText(other, { font, x: 40, y: 280, size: 12 })
      const fragments = [fragment(i + 1, 0.08)]
      if (i === 0)
        fragments.push({ ...fragment(2, 0.69), items: [{ index: 2, text: 'Continuation.' }] })
      else page.drawText('Continuation.', { font, x: 40, y: 140, size: 12 })
      units.push(
        {
          source: i === 0 ? label + ' Continuation.' : label,
          translation: '改写了引用的文字。',
          kind: 'text',
          fragments
        },
        {
          source: other,
          translation: i ? '第二处独立译文。' : '第一处独立译文。',
          kind: 'text',
          fragments: [fragment(i + 1, 0.4)]
        }
      )
      const x = 40 + font.widthOfTextAtSize('See ', 12)
      link(pdf, i + 1, [x, 438, x + font.widthOfTextAtSize(i ? 'gamma' : 'alpha', 12), 451], {
        A: { S: 'URI', URI: PDFString.of(`https://example.org/r${i}`) }
      })
    }
    if (overlap) {
      pdf.getPage(1).drawText('Other.', { font, x: 180, y: 140, size: 12 })
      units.push({
        source: 'Other.',
        translation: 'Other.',
        kind: 'text',
        fragments: [{ pageNumber: 2, rect: { x: 0.44, y: 0.69, width: 0.13, height: 0.05 } }]
      })
    }
    const output = await generate(pdf, units, { allowLinkOmission: true })
    const task = getDocument({ data: output.data.slice() })
    try {
      const doc = await task.promise,
        urls = []
      let text = ''
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await doc.getPage(n)
        urls.push(...(await page.getAnnotations()).map((a) => a.url))
        text += (await page.getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join('')
      }
      expect(urls.sort()).toEqual(['https://example.org/r0', 'https://example.org/r1'])
      if (!overlap) {
        expect(output.reflow!.originalPageNumbers).toEqual([])
        expect(text).toContain('第一处独立译文。')
        expect(text).toContain('第二处独立译文。')
        expect(output.layoutFailures).toContainEqual(
          expect.objectContaining({ unitIndex: 0, pageNumbers: [1, 2] })
        )
      } else {
        expect(output.reflow!.originalPageNumbers?.length).toBeGreaterThan(0)
        expect(text).toContain('Other.')
      }
    } finally {
      await task.destroy()
    }
  }
)

it.each([
  [0, false],
  [1, false],
  [0, true],
  [1, true]
] as const)(
  'handles an unmappable external link (border=%i, best effort=%s)',
  async (border, bestEffort) => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([400, 500])
    if (!bestEffort) pdf.addPage([400, 500])
    page.drawText('Open site for more information.', { x: 40, y: 400, size: 12 })
    page.node.addAnnot(
      pdf.context.register(
        pdf.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: [70, 398, 94, 413],
          Border: [0, 0, border],
          A: { S: 'URI', URI: PDFString.of('https://example.org/') }
        })
      )
    )
    const out = await generate(
      pdf,
      [
        {
          source: 'Open site for more information.',
          translation: '请查阅网站了解更多信息。',
          kind: 'text',
          fragments: [{ pageNumber: 1, rect: { x: 0.09, y: 0.16, width: 0.65, height: 0.06 } }]
        }
      ],
      {
        allowLinkOmission: true,
        ...(bestEffort ? { navigationPolicy: 'content-first-best-effort' } : {})
      }
    )
    const omit = bestEffort && !border
    if (omit) {
      expect(out.layoutFailures).toEqual([])
      expect(out.omittedLinks).toEqual([{ pageNumber: 1, index: 0, rect: [70, 398, 94, 413] }])
    } else
      expect(out.layoutFailures).toContainEqual(
        expect.objectContaining({ unitIndex: 0, code: 'annotations' })
      )
    const task = getDocument({ data: out.data.slice() })
    try {
      const ann = await (await (await task.promise).getPage(1)).getAnnotations()
      expect(ann.map((a) => a.url)).toEqual(omit ? [] : ['https://example.org/'])
      if (omit)
        expect(
          (await (await (await task.promise).getPage(1)).getTextContent()).items
            .map((i) => ('str' in i ? i.str : ''))
            .join('')
        ).toContain('请查阅网站了解更多信息。')
    } finally {
      await task.destroy()
    }
  }
)

it('drops only unresolved navigation on copied pages and prunes dangling named destinations and outline leaves', async () => {
  const pdf = await PDFDocument.create()
  const page = pdf.addPage([400, 500])
  page.drawText('Independent prose.', { x: 40, y: 440, size: 12 })
  pdf.addPage([400, 500]).drawText('Reference page.', { x: 40, y: 440, size: 12 })
  const lost = [page.ref, 'XYZ', 200, 180, null],
    good = [page.ref, 'XYZ', 40, 450, null]
  const lostName = PDFString.of('unmappable-view')
  pdf.catalog.set(PDFName.of('Names'), pdf.context.obj({ Dests: { Names: [lostName, lost] } }))
  pdf.catalog.set(PDFName.of('OpenAction'), pdf.context.obj(lost))
  link(pdf, 2, [40, 435, 70, 455], { Dest: lostName })
  link(pdf, 2, [72, 435, 100, 455], { Dest: good })
  const root = pdf.context.obj({ Type: 'Outlines', Count: 5 }),
    rootRef = pdf.context.register(root)
  const parent = pdf.context.obj({
      Title: PDFString.of('Group'),
      Parent: rootRef,
      Dest: lost,
      Count: 3
    }),
    pr = pdf.context.register(parent)
  root.set(PDFName.of('First'), pr)
  const label = pdf.context.register(
    pdf.context.obj({ Title: PDFString.of('Standalone label'), Parent: rootRef, Prev: pr })
  )
  parent.set(PDFName.of('Next'), label)
  root.set(PDFName.of('Last'), label)
  const group = pdf.context.obj({ Title: PDFString.of('Becomes empty'), Parent: pr, Count: 1 }),
    groupRef = pdf.context.register(group),
    a = pdf.context.obj({ Title: PDFString.of('Old leaf'), Parent: groupRef, Dest: lost }),
    b = pdf.context.obj({ Title: PDFString.of('Good leaf'), Parent: pr, Dest: good }),
    ar = pdf.context.register(a),
    br = pdf.context.register(b)
  group.set(PDFName.of('First'), ar)
  group.set(PDFName.of('Last'), ar)
  parent.set(PDFName.of('First'), groupRef)
  parent.set(PDFName.of('Last'), br)
  group.set(PDFName.of('Next'), br)
  b.set(PDFName.of('Prev'), groupRef)
  pdf.catalog.set(PDFName.of('Outlines'), rootRef)
  const out = await generate(
    pdf,
    [{ source: 'Independent prose.', translation: '独立正文。', fragments: [fragment(1, 0.08)] }],
    { allowLinkOmission: true, navigationPolicy: 'content-first-best-effort' }
  )
  expect(out.layoutFailures).toEqual([])
  expect(out.omittedLinks?.map((l) => [l.pageNumber, l.index])).toEqual([[2, 0]])
  expect(out.omittedNavigationTargets).toBe(4)
  const task = getDocument({ data: out.data.slice() })
  try {
    const doc = await task.promise
    expect(await doc.getDestination('unmappable-view')).toBeNull()
    expect(await doc.getOpenAction()).toBeNull()
    const outline = await doc.getOutline()
    expect(outline?.map((o) => o.title)).toEqual(['Group', 'Standalone label'])
    expect(outline![0].dest).toBeNull()
    expect(outline![0].items.map((o) => o.title)).toEqual(['Good leaf'])
    const annotations = await (await doc.getPage(2)).getAnnotations()
    expect(annotations).toHaveLength(1)
    expect(await doc.getPageIndex(annotations[0].dest[0])).toBe(0)
  } finally {
    await task.destroy()
  }
})

it.each([false, true])(
  'isolates broken invisible links across a joined paragraph (omission=%s)',
  async (allowLinkOmission) => {
    const pdf = await PDFDocument.create()
    for (const line of ['First half', 'Second half'])
      pdf.addPage([400, 500]).drawText(line, { x: 40, y: 440, size: 12 })
    link(pdf, 1, [40, 438, 95, 454], { A: { S: 'URI', URI: PDFString.of('relative/path') } })
    link(pdf, 2, [40, 438, 95, 454], { Dest: PDFString.of('missing') })
    const output = await generate(
      pdf,
      [
        {
          source: 'First half Second half',
          translation: '两页合并的正文。',
          fragments: [fragment(1, 0.08), fragment(2, 0.08)]
        }
      ],
      { allowLinkOmission }
    )
    if (!allowLinkOmission) {
      expect(output.reflow?.originalPageNumbers).toEqual([1, 2])
      return
    }
    expect(output.layoutFailures).toEqual([])
    expect(output.reflow?.originalPageNumbers).toEqual([])
    const task = getDocument({ data: output.data.slice() })
    try {
      const doc = await task.promise,
        page = await doc.getPage(1)
      expect(
        (await page.getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join('')
      ).toContain('两页合并的正文。')
      expect(await page.getAnnotations()).toEqual([])
    } finally {
      await task.destroy()
    }
  }
)

it.each([false, true])(
  'retains the original PDF for a chained action (array=%s)',
  async (array) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    pdf.addPage([400, 500]).drawText('Original.', { font, x: 40, y: 440, size: 12 })
    const next = { S: 'GoTo', D: [pdf.getPage(0).ref, 'Fit'] }
    link(pdf, 1, [40, 438, 100, 454], {
      A: { S: 'URI', URI: PDFString.of('https://example.org'), Next: array ? [next] : next }
    })
    const bytes = await pdf.save()
    const output = await generate(pdf, [
      { source: 'Original.', translation: 'Translated.', fragments: [fragment(1, 0.08)] }
    ])
    expect(output.data).toEqual(bytes)
    expect(output.layoutFailures).toEqual([
      expect.objectContaining({ code: 'annotations', unitIndex: 0 })
    ])
  }
)

it('preserves Unicode URIs and resolves relative links against the original base', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([400, 500]).drawText('Read the paper.', { font, x: 40, y: 440, size: 12 })
  pdf.catalog.set(
    PDFName.of('URI'),
    pdf.context.obj({ Base: PDFString.of('https://example.org/papers/') })
  )
  link(pdf, 1, [40, 438, 125, 454], {
    A: { S: 'URI', URI: PDFString.of(Buffer.from('研究.pdf', 'utf8').toString('latin1')) }
  })
  const output = await generate(pdf, [
    { source: 'Read the paper.', translation: '阅读这篇论文。', fragments: [fragment(1, 0.08)] }
  ])
  expect(output.layoutFailures).toEqual([])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      links = await (await parsed.getPage(1)).getAnnotations()
    expect(links[0].url).toBe('https://example.org/papers/%E7%A0%94%E7%A9%B6.pdf')
  } finally {
    await task.destroy()
  }
})

it('maps separate quad regions without linking the unrelated text between them', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  const page = pdf.addPage([400, 500])
  page.drawText('[1]', { font, size: 12, x: 40, y: 440 })
  page.drawText('unlinked', { font, size: 12, x: 80, y: 440 })
  page.drawText('[2]', { font, size: 12, x: 160, y: 440 })
  link(pdf, 1, [40, 438, 180, 454], {
    A: { S: 'URI', URI: PDFString.of('https://example.org/citations') },
    QuadPoints: [40, 454, 54, 454, 40, 438, 54, 438, 160, 454, 174, 454, 160, 438, 174, 438]
  })
  const output = await generate(pdf, [
    {
      source: '[1] unlinked [2]',
      translation: '[1] 未链接的文本 [2]',
      fragments: [fragment(1, 0.08)]
    }
  ])
  expect(output.layoutFailures).toEqual([])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      links = await (await parsed.getPage(1)).getAnnotations()
    expect(links).toHaveLength(2)
    expect(links[0].rect[2]).toBeLessThan(links[1].rect[0])
    for (const item of links) expect(item.rect[2] - item.rect[0]).toBeLessThan(20)
  } finally {
    await task.destroy()
  }
})

it('retains ambiguous internal targets instead of choosing the nearest paragraph', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const label of ['Reference.', 'Destination.'])
    pdf.addPage([400, 500]).drawText(label, { font, size: 12, x: 40, y: 440 })
  link(pdf, 1, [40, 438, 100, 454], { Dest: [pdf.getPage(1).ref, 'XYZ', 40, 200, null] })
  const output = await generate(pdf, [
    { source: 'Reference.', translation: 'Translated reference.', fragments: [fragment(1, 0.08)] },
    {
      source: 'Destination.',
      translation: 'Translated destination.',
      fragments: [fragment(2, 0.08)]
    }
  ])
  expect(output.reflow!.originalPageNumbers).toEqual([2])
  expect(output.layoutFailures).toEqual([
    expect.objectContaining({ unitIndex: 1, code: 'annotations' })
  ])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      links = await (await parsed.getPage(1)).getAnnotations()
    expect(await parsed.getPageIndex(links[0].dest[0])).toBe(1)
    expect(links[0].dest[3]).toBe(200)
    expect(
      (await (await parsed.getPage(1)).getTextContent()).items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
    ).toContain('Translated reference.')
  } finally {
    await task.destroy()
  }
})

it.each([false, true])(
  'retains a complete original page for unsafe text direction (page rotation=%s)',
  async (rotatePage) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    const page = pdf.addPage([400, 500])
    page.drawText('Original body.', { font, x: 40, y: 440, size: 12 })
    if (rotatePage) page.setRotation(degrees(90))
    else page.drawText('Vertical text.', { font, x: 60, y: 400, size: 12, rotate: degrees(90) })
    const output = await generate(pdf, [
      {
        source: 'Original body.',
        translation: '不应叠加这段译文。',
        fragments: [fragment(1, 0.08)]
      }
    ])
    expect(output.reflow!.originalPageNumbers).toEqual([1])
    expect(output.layoutFailures).toEqual([
      expect.objectContaining({ unitIndex: 0, code: 'unsupported-layout', pageNumbers: [1] })
    ])
    const task = getDocument({ data: output.data.slice() })
    try {
      const document = await task.promise
      expect(document.numPages).toBe(1)
      const text = (await (await document.getPage(1)).getTextContent()).items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
      expect(text).toContain('Original body.')
      expect(text).not.toContain('不应叠加')
      if (!rotatePage) expect(text).toContain('Vertical text.')
    } finally {
      await task.destroy()
    }
  }
)

it('retains every page of a joined translated paragraph without blocking an independent page', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const label of ['First part.', 'Second part.', 'Independent.'])
    pdf.addPage([400, 500]).drawText(label, { font, x: 40, y: 440, size: 12 })
  pdf.getPage(1).setRotation(degrees(90))
  const output = await generate(pdf, [
    {
      source: 'First part. Second part.',
      translation: '跨页段落不能重复或遗漏。',
      fragments: [fragment(1, 0.08), fragment(2, 0.08)]
    },
    { source: 'Independent.', translation: '独立页面照常翻译。', fragments: [fragment(3, 0.08)] }
  ])
  expect(output.reflow!.originalPageNumbers).toEqual([1, 2])
  expect(output.reflow!.sourcePageNumbers).toEqual([1, 2, 3])
  expect(output.layoutFailures).toEqual([
    expect.objectContaining({ unitIndex: 0, pageNumbers: [1, 2] })
  ])
  const task = getDocument({ data: output.data.slice() })
  try {
    const document = await task.promise
    const text = (await (await document.getPage(3)).getTextContent()).items
      .map((item) => ('str' in item ? item.str : ''))
      .join('')
    expect(text).toContain('独立页面照常翻译。')
    expect(text).not.toContain('跨页段落')
  } finally {
    await task.destroy()
  }
})

it('recreates an external link over its literal label inside the translated paragraph', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf
    .addPage([400, 500])
    .drawText('Visit https://example.org today.', { font, x: 40, y: 440, size: 12 })
  const x = 40 + font.widthOfTextAtSize('Visit ', 12)
  link(pdf, 1, [x, 438, x + font.widthOfTextAtSize('https://example.org', 12), 453], {
    A: { S: 'URI', URI: PDFString.of('https://example.org') }
  })
  const output = await generate(pdf, [
    {
      source: 'Visit https://example.org today.',
      translation: '访问 https://example.org 了解更多。',
      fragments: [fragment(1, 0.08)]
    }
  ])
  expect(output.layoutFailures).toEqual([])
  expect(output.reflow!.originalPageNumbers).toEqual([])
  const task = getDocument({ data: output.data.slice() })
  try {
    const page = await (await task.promise).getPage(1),
      annotations = await page.getAnnotations()
    expect(annotations).toHaveLength(1)
    expect(annotations[0].url).toBe('https://example.org/')
    expect(annotations[0].rect[0]).toBeGreaterThan(44)
    expect(annotations[0].rect[2] - annotations[0].rect[0]).toBeLessThan(150)
  } finally {
    await task.destroy()
  }
})

it('remaps named and direct destinations between reflowed and original pages', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([400, 500]).drawText('Read Section 2.', { font, x: 40, y: 440, size: 12 })
  pdf.addPage([400, 500]).drawText('Reference.', { font, x: 40, y: 440, size: 12 })
  const x = 40 + font.widthOfTextAtSize('Read ', 12)
  pdf.catalog.set(
    PDFName.of('Names'),
    pdf.context.obj({
      Dests: { Names: [PDFString.of('references'), [pdf.getPage(1).ref, 'XYZ', 40, 450, null]] }
    })
  )
  link(pdf, 1, [x, 438, x + font.widthOfTextAtSize('Section 2', 12), 453], {
    Dest: PDFString.of('references')
  })
  link(pdf, 2, [40, 438, 100, 453], {
    A: { S: 'GoTo', D: [pdf.getPage(0).ref, 'XYZ', 40, 450, null] }
  })
  const output = await generate(pdf, [
    {
      source: 'Read Section 2.',
      translation: '请阅读第2节。' + '正文继续分页。'.repeat(650),
      fragments: [fragment(1, 0.08)]
    },
    {
      source: 'Reference.',
      translation: 'Reference.',
      kind: 'reference',
      fragments: [fragment(2, 0.08)]
    }
  ])
  expect(output.layoutFailures).toEqual([])
  const referencePage = output.reflow!.originalPageNumbers![0]
  expect(referencePage).toBeGreaterThan(2)
  const task = getDocument({ data: output.data.slice() })
  try {
    const document = await task.promise
    const outgoing = await (await document.getPage(1)).getAnnotations()
    expect(await document.getPageIndex(outgoing[0].dest[0])).toBe(referencePage - 1)
    const incoming = await (await document.getPage(referencePage)).getAnnotations()
    expect(incoming).toHaveLength(1)
    expect(await document.getPageIndex(incoming[0].dest[0])).toBe(0)
  } finally {
    await task.destroy()
  }
})

it('retains the original page when a translated link position is unproved', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const text of ['Original linked words.', 'Independent.'])
    pdf.addPage([400, 500]).drawText(text, { font, x: 40, y: 440, size: 12 })
  link(pdf, 1, [40, 438, 84, 453], { A: { S: 'URI', URI: PDFString.of('https://example.org') } })
  const output = await generate(pdf, [
    {
      source: 'Original linked words.',
      translation: '完全不同的中文描述。',
      fragments: [fragment(1, 0.08)]
    },
    { source: 'Independent.', translation: '另页继续翻译。', fragments: [fragment(2, 0.08)] }
  ])
  expect(output.reflow!.originalPageNumbers).toEqual([1])
  expect(output.layoutFailures).toEqual([
    expect.objectContaining({ unitIndex: 0, code: 'annotations' })
  ])
  const task = getDocument({ data: output.data.slice() })
  try {
    const document = await task.promise
    expect((await (await document.getPage(1)).getAnnotations())[0].url).toBe('https://example.org/')
    expect(
      (await (await document.getPage(2)).getTextContent()).items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
    ).toContain('另页继续翻译。')
    const text = (await (await document.getPage(1)).getTextContent()).items
      .map((item) => ('str' in item ? item.str : ''))
      .join('')
    expect(text).toBe('Original linked words.')
    expect(text).not.toContain('Original links')
  } finally {
    await task.destroy()
  }
})

it.each([false, true])(
  'copies only an unproved internal-link origin and its joined source pages (joined=%s)',
  async (joined) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    const texts = joined
      ? ['Read paper and paper.', 'Continued source.', 'Destination.']
      : ['Read paper and paper.', 'Destination.']
    for (const text of texts)
      pdf.addPage([400, 500]).drawText(text, { font, x: 40, y: 440, size: 12 })
    const target = texts.length
    link(pdf, 1, [70, 438, 102, 453], {
      Dest: [pdf.getPage(target - 1).ref, PDFName.of('XYZ'), 40, 450, null]
    })
    const output = await generate(pdf, [
      {
        source: texts.slice(0, -1).join(' '),
        translation: '无法定位重复词语的完整译文。',
        fragments: joined ? [fragment(1, 0.08), fragment(2, 0.08)] : [fragment(1, 0.08)]
      },
      {
        source: 'Destination.',
        translation: 'Translated destination remains available.',
        fragments: [fragment(target, 0.08)]
      }
    ])
    expect(output.layoutFailures).toEqual([
      expect.objectContaining({ unitIndex: 0, code: 'annotations' })
    ])
    expect(output.reflow!.originalPageNumbers).toEqual(joined ? [1, 2] : [1])
    const task = getDocument({ data: output.data.slice() })
    try {
      const document = await task.promise,
        annotations = await (await document.getPage(1)).getAnnotations(),
        destinationPage = await document.getPageIndex(annotations[0].dest[0])
      expect(destinationPage).toBe(target - 1)
      expect(
        (await (await document.getPage(destinationPage + 1)).getTextContent()).items
          .map((item) => ('str' in item ? item.str : ''))
          .join('')
      ).toContain('Translated destination remains available.')
    } finally {
      await task.destroy()
    }
  }
)

it('copies only an unproved destination while preserving its incoming translated link', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const text of ['Read paper.', 'Destination.'])
    pdf.addPage([400, 500]).drawText(text, { font, x: 40, y: 440, size: 12 })
  link(pdf, 1, [40, 438, 41 + font.widthOfTextAtSize('Read paper.', 12), 453], {
    Dest: [pdf.getPage(1).ref, PDFName.of('FitR'), 40, 420, 120, 460]
  })
  const output = await generate(pdf, [
    {
      source: 'Read paper.',
      translation: 'Translated incoming link.',
      fragments: [fragment(1, 0.08)]
    },
    {
      source: 'Destination.',
      translation: 'Destination translated.',
      fragments: [fragment(2, 0.08)]
    }
  ])
  expect(output.layoutFailures).toEqual([
    expect.objectContaining({ unitIndex: 1, code: 'annotations' })
  ])
  expect(output.reflow!.originalPageNumbers).toEqual([2])
  const task = getDocument({ data: output.data.slice() })
  try {
    const document = await task.promise,
      page = await document.getPage(1),
      annotations = await page.getAnnotations()
    expect(
      (await page.getTextContent()).items.map((item) => ('str' in item ? item.str : '')).join('')
    ).toContain('Translated incoming link.')
    expect(await document.getPageIndex(annotations[0].dest[0])).toBe(1)
    expect(annotations[0].dest.slice(1)).toEqual([{ name: 'FitR' }, 40, 420, 120, 460])
  } finally {
    await task.destroy()
  }
})

it('keeps the complete original destination graph when an internal destination cannot be resolved', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([400, 500]).drawText('Original.', { font, x: 40, y: 440, size: 12 })
  link(pdf, 1, [40, 438, 100, 453], { Dest: PDFString.of('unknown-destination') })
  const output = await generate(pdf, [
    { source: 'Original.', translation: '尚未写入的译文。', fragments: [fragment(1, 0.08)] }
  ])
  expect(output.reflow!.originalPageNumbers).toEqual([1])
  expect(output.layoutFailures[0].code).toBe('annotations')
  const task = getDocument({ data: output.data.slice() })
  try {
    const page = await (await task.promise).getPage(1)
    expect((await page.getAnnotations())[0].dest).toBe('unknown-destination')
    expect(
      (await page.getTextContent()).items.map((item) => ('str' in item ? item.str : '')).join('')
    ).toContain('Original.')
  } finally {
    await task.destroy()
  }
})

it('keeps two distinct citation links over their own translated labels', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  const source = 'See [1] and [2].'
  pdf.addPage([400, 500]).drawText(source, { font, x: 40, y: 440, size: 12 })
  for (const value of ['[1]', '[2]']) {
    const start = source.indexOf(value),
      x = 40 + font.widthOfTextAtSize(source.slice(0, start), 12)
    link(pdf, 1, [x, 438, x + font.widthOfTextAtSize(value, 12), 453], {
      A: { S: 'URI', URI: PDFString.of(`https://example.org/${value[1]}`) }
    })
  }
  const output = await generate(pdf, [
    { source, translation: '参见[1]与[2]。', fragments: [fragment(1, 0.08)] }
  ])
  expect(output.layoutFailures).toEqual([])
  const task = getDocument({ data: output.data.slice() })
  try {
    const annotations = await (await (await task.promise).getPage(1)).getAnnotations()
    expect(annotations.map((annotation) => annotation.url)).toEqual([
      'https://example.org/1',
      'https://example.org/2'
    ])
    expect(annotations[0].rect[2]).toBeLessThan(annotations[1].rect[0])
  } finally {
    await task.destroy()
  }
})

it('moves a figure link with its retained crop while keeping body text translated', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  const page = pdf.addPage([400, 500])
  page.drawText('Body.', { font, x: 40, y: 440, size: 12 })
  page.drawRectangle({ x: 40, y: 250, width: 200, height: 100, color: rgb(0.2, 0.6, 0.7) })
  page.drawText('Diagram link', { font, x: 50, y: 300, size: 12 })
  page.drawText('Axis', { font, x: 210, y: 270, size: 12, rotate: degrees(90) })
  link(pdf, 1, [50, 298, 115, 313], {
    A: { S: 'URI', URI: PDFString.of('https://example.org/figure') }
  })
  const output = await generate(
    pdf,
    [
      { source: 'Body.', translation: '正文译文。', fragments: [fragment(1, 0.08)] },
      {
        source: 'Diagram link',
        translation: 'Diagram link',
        kind: 'visual',
        fragments: [{ pageNumber: 1, rect: { x: 0.125, y: 0.37, width: 0.18, height: 0.04 } }]
      }
    ],
    { originalRegions: [{ pageNumber: 1, rect: { x: 0.1, y: 0.3, width: 0.5, height: 0.2 } }] }
  )
  expect(output.layoutFailures).toEqual([])
  expect(output.reflow!.originalPageNumbers).toEqual([])
  const task = getDocument({ data: output.data.slice() })
  try {
    const page = await (await task.promise).getPage(1),
      annotations = await page.getAnnotations()
    expect(annotations).toHaveLength(1)
    expect(annotations[0].url).toBe('https://example.org/figure')
    expect(
      (await page.getTextContent()).items.map((item) => ('str' in item ? item.str : '')).join('')
    ).toContain('正文译文。')
    expect(
      (await page.getOperatorList()).fnArray.filter((op) => op === OPS.paintImageXObject)
    ).toHaveLength(1)
  } finally {
    await task.destroy()
  }
})

it.each([false, true])(
  'paginates translated text and preserves Form graphics (explicit figure=%s)',
  async (explicit) => {
    const original = await PDFDocument.create()
    const font = await original.embedFont(StandardFonts.Helvetica)
    const page = original.addPage([400, 500])
    page.drawText('Original body.', { font, size: 12, x: 40, y: 440 })
    page.drawRectangle({ x: 40, y: 260, width: 120, height: 90, color: rgb(0.1, 0.5, 0.8) })
    page.drawRectangle({ x: 180, y: 260, width: 160, height: 90, color: rgb(0.2, 0.7, 0.4) })
    page.drawText('Figure label', { font, size: 12, x: 50, y: 290 })
    page.drawText('Failed original paragraph.', { font, size: 12, x: 40, y: 160 })
    const wrapped = await PDFDocument.create()
    const embedded = await wrapped.embedPage(page)
    wrapped.addPage([400, 500]).drawPage(embedded)
    const translation =
      '完整的学术译文应当换行并在空间不足时继续分页，不能被原来的文本框截断。'.repeat(130) +
      '• · End.'
    const writer = new PdfTranslationWriter(() => resolve('resources/worker.mjs'))
    const caller = new TestCallerRegistry().acquire({ leaseId: 'reflow', surface: 'electron' })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const output = await writer.generateDetailed(
        {
          id: 'reflow',
          layout: 'reflow',
          data: await wrapped.save(),
          pages: [{ width: 400, height: 500 }],
          ...(explicit
            ? {
                originalRegions: [
                  { pageNumber: 1, rect: { x: 0.1, y: 0.3, width: 0.75, height: 0.18 } }
                ]
              }
            : {}),
          units: [
            { source: 'Original body.', translation, fragments: [fragment(1, 0.08)] },
            // Labels remain in the figure crop; translating them separately would duplicate them.
            {
              source: 'Figure label',
              translation: 'Figure label',
              fragments: [{ pageNumber: 1, rect: { x: 0.125, y: 0.39, width: 0.2, height: 0.04 } }]
            },
            {
              source: 'Failed original paragraph.',
              translation: 'Failed original paragraph.',
              fragments: [fragment(1, 0.65)]
            }
          ]
        },
        caller.lease
      )
      expect(output?.layoutFailures).toEqual([])
      expect(output!.reflow!.sourcePageNumbers.length).toBeGreaterThan(1)
      expect(new Set(output!.reflow!.sourcePageNumbers)).toEqual(new Set([1]))
      const placements = output!.reflow!.units.find((u) => u.unitIndex === 0)!
      expect(placements.fragments.length).toBeGreaterThan(1)
      expect(
        placements.fragments
          .map((f) => f.text)
          .join('')
          .replace(/\s/gu, '')
      ).toBe(translation.replace(/\s/gu, ''))
      expect(output!.reflow!.units.some((u) => u.unitIndex === 2)).toBe(true)
      task = getDocument({ data: output!.data.slice() })
      const pdf = await task.promise
      let text = '',
        figures = 0
      for (let n = 1; n <= pdf.numPages; n++) {
        const page = await pdf.getPage(n)
        const content = await page.getTextContent()
        text += content.items.map((i) => ('str' in i ? i.str : '')).join('')
        const operators = await page.getOperatorList()
        figures += operators.fnArray.filter((fn) => fn === OPS.paintImageXObject).length
        page.cleanup()
      }
      expect(text.replace(/\s/gu, '')).toContain(translation.replace(/\s/gu, ''))
      expect(text).not.toContain('Original body.')
      // Only an explicit region establishes that the disconnected panels form one figure.
      // Both paths retain the failed paragraph as an additional original crop.
      expect(figures).toBe(explicit ? 2 : 3)
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it('retains every source fragment when an unsupported glyph spans two source pages', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const label of ['First original.', 'Second original.'])
    pdf.addPage([400, 500]).drawText(label, { font, size: 12, x: 40, y: 440 })
  const writer = new PdfTranslationWriter(() => resolve('resources/worker.mjs'))
  const caller = new TestCallerRegistry().acquire({ leaseId: 'glyphs', surface: 'electron' })
  try {
    const output = await writer.generateDetailed(
      {
        id: 'glyphs',
        layout: 'reflow',
        data: await pdf.save(),
        pages: [
          { width: 400, height: 500 },
          { width: 400, height: 500 }
        ],
        units: [
          {
            source: 'First original. Second original.',
            translation: '译文\u{1FAE0}',
            fragments: [fragment(1, 0.08), fragment(2, 0.08)]
          }
        ]
      },
      caller.lease
    )
    expect(output!.layoutFailures).toEqual([
      expect.objectContaining({ unitIndex: 0, code: 'font' })
    ])
    expect(output!.reflow!.units[0].fragments).toHaveLength(2)
    expect(output!.reflow!.sourcePageNumbers).toEqual([1])
    expect(output!.reflow!.sourcePages).toEqual([[1, 2]])
    expect(output!.reflow!.units[0].fragments.map((fragment) => fragment.pageNumber)).toEqual([
      1, 1
    ])
  } finally {
    caller.release()
  }
})

it.each([90, 180, 270])(
  'retains rotated pages and whole cross-page paragraphs (%s degrees)',
  async (rotation) => {
    const original = await PDFDocument.create()
    const font = await original.embedFont(StandardFonts.Helvetica)
    for (let number = 1; number <= 4; number++) {
      const page = original.addPage([400, 500])
      page.drawText(`Original ${number}.`, { font, size: 12, x: 40, y: 440 })
      if (number === 1) page.setRotation(degrees(rotation))
    }
    const units = [
      {
        source: 'Original 2. Original 3.',
        translation: 'Translated second joint paragraph.',
        fragments: [fragment(2, 0.08), fragment(3, 0.08)]
      },
      {
        source: 'Original 1. Original 2.',
        translation: 'Translated first joint paragraph.',
        fragments: [fragment(1, 0.08), fragment(2, 0.08)]
      },
      {
        source: 'Original 4.',
        translation: 'Translated unaffected page.',
        fragments: [fragment(4, 0.08)]
      }
    ]
    const writer = new PdfTranslationWriter(() => resolve('resources/worker.mjs'))
    const caller = new TestCallerRegistry().acquire({
      leaseId: 'rotated-reflow',
      surface: 'electron'
    })
    let task: ReturnType<typeof getDocument> | undefined
    try {
      const output = await writer.generateDetailed(
        {
          id: 'rotated-reflow',
          layout: 'reflow',
          data: await original.save(),
          pages: Array.from({ length: 4 }, (_, index) =>
            index === 0 && rotation !== 180
              ? { width: 500, height: 400 }
              : { width: 400, height: 500 }
          ),
          units
        },
        caller.lease
      )
      expect(output!.reflow!.originalPageNumbers).toEqual([1, 2, 3])
      expect(output!.layoutFailures).toEqual(
        [0, 1].map((unitIndex) => ({
          unitIndex,
          code: 'unsupported-layout',
          phase: 'planning',
          pageNumbers: units[unitIndex].fragments.map((f) => f.pageNumber),
          fragmentCount: 2
        }))
      )
      task = getDocument({ data: output!.data.slice() })
      const pdf = await task.promise
      expect(pdf.numPages).toBe(4)
      for (let number = 1; number <= 4; number++) {
        const page = await pdf.getPage(number)
        const text = (await page.getTextContent()).items
          .map((i) => ('str' in i ? i.str : ''))
          .join('')
        expect(text).toBe(number <= 3 ? `Original ${number}.` : 'Translated unaffected page.')
        if (number === 1) expect(page.rotate).toBe(rotation)
        page.cleanup()
      }
    } finally {
      await task?.destroy()
      caller.release()
    }
  }
)

it('keeps one external link clickable across translated lines and output pages', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([400, 500]).drawText('Read the paper.', { font, size: 12, x: 40, y: 440 })
  link(pdf, 1, [40, 438, 125, 454], {
    A: { S: 'URI', URI: PDFString.of('https://example.org/paper') }
  })
  const translation = 'This translated paragraph describes the linked paper in detail. '.repeat(100)
  const output = await generate(pdf, [
    { source: 'Read the paper.', translation, fragments: [fragment(1, 0.08)] }
  ])
  expect(output.layoutFailures).toEqual([])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise
    expect(parsed.numPages).toBeGreaterThan(1)
    for (let n = 1; n <= parsed.numPages; n++) {
      const page = await parsed.getPage(n),
        annotations = await page.getAnnotations()
      const text = (await page.getTextContent()).items.filter((i) => 'str' in i && i.str.trim())
      expect(annotations.length).toBe(text.length)
      for (const annotation of annotations) {
        expect(annotation.url).toBe('https://example.org/paper')
        const [left, low, right, high] = annotation.rect
        expect(high - low).toBeCloseTo(18, 3)
        expect(
          text.some(
            (item) =>
              'str' in item &&
              Math.abs(item.transform[4] - left) < 1 &&
              item.transform[5] > low &&
              item.transform[5] < high &&
              right > left
          )
        ).toBe(true)
      }
    }
  } finally {
    await task.destroy()
  }
})

it.each(['direct', 'action', 'name-tree', 'named-dictionary'])(
  'rewrites %s destinations to actual output page references',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    for (const label of ['Introduction.', 'Target paragraph.'])
      pdf.addPage([400, 500]).drawText(label, { font, size: 12, x: 40, y: 440 })
    const dest = pdf.context.obj([pdf.getPage(1).ref, PDFName.of('XYZ'), 40, 450, null])
    if (kind === 'name-tree')
      pdf.catalog.set(
        PDFName.of('Names'),
        pdf.context.obj({ Dests: { Names: [PDFString.of('target'), dest] } })
      )
    if (kind === 'named-dictionary')
      pdf.catalog.set(PDFName.of('Dests'), pdf.context.obj({ target: dest }))
    link(
      pdf,
      1,
      [40, 438, 110, 454],
      kind === 'action'
        ? { A: { S: 'GoTo', D: dest } }
        : {
            Dest:
              kind === 'name-tree'
                ? PDFString.of('target')
                : kind === 'named-dictionary'
                  ? PDFName.of('target')
                  : dest
          }
    )
    // Force the target onto a later output page, rather than source page two.
    const output = await generate(pdf, [
      {
        source: 'Introduction.',
        translation: 'Long translated introduction. '.repeat(350),
        fragments: [fragment(1, 0.08)]
      },
      {
        source: 'Target paragraph.',
        translation: 'Translated target paragraph.',
        fragments: [fragment(2, 0.08)]
      }
    ])
    expect(output.layoutFailures).toEqual([])
    const task = getDocument({ data: output.data.slice() })
    try {
      const parsed = await task.promise,
        target = output.reflow!.units.find((u) => u.unitIndex === 1)!.fragments[0]
      expect(target.pageNumber).toBeGreaterThan(2)
      const links = await (await parsed.getPage(1)).getAnnotations()
      expect(links.length).toBeGreaterThan(0)
      for (const link of links) {
        expect(await parsed.getPageIndex(link.dest[0])).toBe(target.pageNumber - 1)
        expect(link.dest[3]).toBeCloseTo((1 - target.rect.y) * 841.89, 2)
      }
    } finally {
      await task.destroy()
    }
  }
)

it('remaps mail links in retained figures with the crop scale', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([400, 500])
  page.drawText('Body.', { font, size: 12, x: 40, y: 440 })
  page.drawRectangle({ x: 40, y: 200, width: 200, height: 100, color: rgb(0.2, 0.5, 0.7) })
  link(pdf, 1, [60, 220, 100, 240], {
    A: { S: 'URI', URI: PDFString.of('mailto:science@example.org') }
  })
  const output = await generate(pdf, [
    { source: 'Body.', translation: 'Translated body.', fragments: [fragment(1, 0.08)] }
  ])
  expect(output.layoutFailures).toEqual([])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      annotations = await (await parsed.getPage(1)).getAnnotations()
    expect(annotations).toHaveLength(1)
    expect(annotations[0].url).toBe('mailto:science@example.org')
    expect(annotations[0].rect[0]).toBeCloseTo(64, 1)
    expect(annotations[0].rect[2] - annotations[0].rect[0]).toBeCloseTo(40, 1)
    expect(annotations[0].rect[3] - annotations[0].rect[1]).toBeCloseTo(20, 1)
  } finally {
    await task.destroy()
  }
})

it('retains ambiguous labels and rewrites links on copied pages after preceding pagination', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const label of ['Introduction.', 'Read paper and paper.', 'Destination.'])
    pdf.addPage([400, 500]).drawText(label, { font, size: 12, x: 40, y: 440 })
  const x = 40 + font.widthOfTextAtSize('Read ', 12)
  link(pdf, 2, [x, 438, x + font.widthOfTextAtSize('paper', 12), 454], {
    Dest: [pdf.getPage(2).ref, PDFName.of('XYZ'), 40, 450, null]
  })
  const output = await generate(pdf, [
    {
      source: 'Introduction.',
      translation: 'Expanded introduction. '.repeat(400),
      fragments: [fragment(1, 0.08)]
    },
    {
      source: 'Read paper and paper.',
      translation: 'Read translated paper and paper.',
      fragments: [fragment(2, 0.08)]
    },
    {
      source: 'Destination.',
      translation: 'Translated destination.',
      fragments: [fragment(3, 0.08)]
    }
  ])
  expect(output.layoutFailures.map((f) => [f.unitIndex, f.code])).toEqual([[1, 'annotations']])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      originals = output.reflow!.originalPageNumbers!
    expect(originals).toHaveLength(1)
    expect(originals[0]).toBeGreaterThan(2)
    const links = await (await parsed.getPage(originals[0])).getAnnotations()
    expect(links).toHaveLength(1)
    const target = output.reflow!.units.find((unit) => unit.unitIndex === 2)!.fragments[0]
    expect(await parsed.getPageIndex(links[0].dest[0])).toBe(target.pageNumber - 1)
    expect(links[0].dest[2]).toBeCloseTo(target.rect.x * 595.28, 3)
    expect(links[0].dest[3]).toBeCloseTo((1 - target.rect.y) * 841.89, 3)
    expect(
      (await (await parsed.getPage(target.pageNumber)).getTextContent()).items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
    ).toContain('Translated destination.')
  } finally {
    await task.destroy()
  }
})

it('keeps two distinct URI identities when translated references change order', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  const source = 'See Figure 1 and Figure 2.'
  pdf.addPage([400, 500]).drawText(source, { font, size: 12, x: 40, y: 440 })
  for (const number of [1, 2]) {
    const label = `Figure ${number}`,
      start = source.indexOf(label)
    const x = 40 + font.widthOfTextAtSize(source.slice(0, start), 12)
    link(pdf, 1, [x, 438, x + font.widthOfTextAtSize(label, 12), 454], {
      A: { S: 'URI', URI: PDFString.of(`https://example.org/figure-${number}`) }
    })
  }
  const output = await generate(pdf, [
    { source, translation: '请先看图2，再看图1。', fragments: [fragment(1, 0.08)] }
  ])
  expect(output.layoutFailures).toEqual([])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      links = await (await parsed.getPage(1)).getAnnotations()
    expect(links.map((l) => l.url).sort()).toEqual([
      'https://example.org/figure-1',
      'https://example.org/figure-2'
    ])
    expect(links.find((l) => l.url.endsWith('figure-2')).rect[0]).toBeLessThan(
      links.find((l) => l.url.endsWith('figure-1')).rect[0]
    )
  } finally {
    await task.destroy()
  }
})

it('retains source coordinates when supplied viewport dimensions mismatch the CropBox', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const label of ['Original reference.', 'Target.'])
    pdf.addPage([400, 500]).drawText(label, { font, size: 12, x: 40, y: 440 })
  pdf.getPage(0).setCropBox(20, 30, 360, 440)
  link(pdf, 1, [40, 438, 150, 454], { Dest: [pdf.getPage(1).ref, PDFName.of('Fit')] })
  const output = await generate(pdf, [
    {
      source: 'Original reference.',
      translation: 'Translated reference.',
      fragments: [fragment(1, 0.08)]
    },
    { source: 'Target.', translation: 'Translated target.', fragments: [fragment(2, 0.08)] }
  ])
  // Only the mismatched source page is retained; its target can still reflow.
  expect(output.layoutFailures).toEqual([
    expect.objectContaining({ code: 'unsupported-layout', unitIndex: 0 })
  ])
  expect(output.reflow!.originalPageNumbers).toEqual([1])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      first = await parsed.getPage(1),
      links = await first.getAnnotations()
    expect(first.view).toEqual([20, 30, 380, 470])
    expect(links[0].rect).toEqual([40, 438, 150, 454])
    expect(await parsed.getPageIndex(links[0].dest[0])).toBe(1)
  } finally {
    await task.destroy()
  }
})

it('rewrites the primary destination even when additional actions require an original-page fallback', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const label of ['Reference.', 'Destination.'])
    pdf.addPage([400, 500]).drawText(label, { font, size: 12, x: 40, y: 440 })
  link(pdf, 1, [40, 438, 110, 454], {
    A: { S: 'GoTo', D: [pdf.getPage(1).ref, PDFName.of('FitH'), null] },
    AA: { E: { S: 'URI', URI: PDFString.of('https://example.org/hover') } }
  })
  const output = await generate(pdf, [
    { source: 'Reference.', translation: 'Translated reference.', fragments: [fragment(1, 0.08)] },
    {
      source: 'Destination.',
      translation: 'Translated destination.',
      fragments: [fragment(2, 0.08)]
    }
  ])
  expect(output.reflow!.originalPageNumbers).toEqual([1, 2])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      links = await (await parsed.getPage(1)).getAnnotations()
    expect(await parsed.getPageIndex(links[0].dest[0])).toBe(1)
    expect(links[0].dest[2]).toBeNull()
    const raw = await PDFDocument.load(output.data)
    expect(raw.getPage(0).node.Annots()!.lookup(0).toString()).toContain('/AA')
  } finally {
    await task.destroy()
  }
})

it('maps a link on an unchanged page to a translated cross-page paragraph', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const label of ['Reference.', 'First part.', 'Second part.'])
    pdf.addPage([400, 500]).drawText(label, { font, size: 12, x: 40, y: 440 })
  link(pdf, 1, [40, 438, 110, 454], {
    Dest: [pdf.getPage(2).ref, PDFName.of('XYZ'), 40, 450, null]
  })
  const output = await generate(pdf, [
    { source: 'Reference.', translation: 'Reference.', fragments: [fragment(1, 0.08)] },
    {
      source: 'First part. Second part.',
      translation: 'Translated joined paragraph.',
      fragments: [fragment(2, 0.08), fragment(3, 0.08)]
    }
  ])
  expect(output.layoutFailures).toEqual([])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      links = await (await parsed.getPage(1)).getAnnotations()
    const target = output.reflow!.units.find((u) => u.unitIndex === 1)!.fragments[0]
    expect(await parsed.getPageIndex(links[0].dest[0])).toBe(target.pageNumber - 1)
    expect(target.pageNumber).toBe(2)
  } finally {
    await task.destroy()
  }
})

it.each(['direct', 'action', 'named'])(
  'preserves Unicode outline hierarchy and maps %s targets after pagination',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    for (const label of ['Introduction.', 'Target paragraph.'])
      pdf.addPage([400, 500]).drawText(label, { font, size: 12, x: 40, y: 440 })
    const dest = pdf.context.obj([pdf.getPage(1).ref, 'XYZ', 40, 450, null])
    pdf.catalog.set(
      PDFName.of('Names'),
      pdf.context.obj({ Dests: { Names: [PDFString.of('target'), dest] } })
    )
    const root = pdf.context.obj({ Type: 'Outlines', Count: 3 }),
      rootRef = pdf.context.register(root)
    const group = pdf.context.obj({
      Title: PDFHexString.fromText('章节'),
      Count: 1,
      Parent: rootRef
    })
    const groupRef = pdf.context.register(group)
    const child = pdf.context.obj({
      Title: PDFHexString.fromText('重复标题'),
      Parent: groupRef,
      Count: -1,
      C: [1, 0, 0],
      F: 3,
      ...(kind === 'action'
        ? { A: { S: 'GoTo', D: dest } }
        : { Dest: kind === 'named' ? PDFString.of('target') : dest })
    })
    const childRef = pdf.context.register(child)
    const grandchild = pdf.context.obj({
      Title: PDFHexString.fromText('重复标题'),
      Parent: childRef,
      Dest: dest
    })
    const grandchildRef = pdf.context.register(grandchild)
    child.set(PDFName.of('First'), grandchildRef)
    child.set(PDFName.of('Last'), grandchildRef)
    group.set(PDFName.of('First'), childRef)
    group.set(PDFName.of('Last'), childRef)
    const sibling = pdf.context.obj({
      Title: PDFString.of('Appendix'),
      Parent: rootRef,
      Prev: groupRef,
      Dest: [pdf.getPage(0).ref, 'Fit']
    })
    const siblingRef = pdf.context.register(sibling)
    group.set(PDFName.of('Next'), siblingRef)
    root.set(PDFName.of('First'), groupRef)
    root.set(PDFName.of('Last'), siblingRef)
    pdf.catalog.set(PDFName.of('Outlines'), rootRef)
    pdf.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'))
    const output = await generate(pdf, [
      {
        source: 'Introduction.',
        translation: 'Expanded introduction. '.repeat(400),
        fragments: [fragment(1, 0.08)]
      },
      {
        source: 'Target paragraph.',
        translation: 'Translated target.',
        fragments: [fragment(2, 0.08)]
      }
    ])
    expect(output.layoutFailures).toEqual([])
    const task = getDocument({ data: output.data.slice() })
    try {
      const parsed = await task.promise,
        outline = (await parsed.getOutline())!
      expect(outline.map((node) => node.title)).toEqual(['章节', 'Appendix'])
      expect(outline[0].dest).toBeNull()
      expect(outline[0].count).toBe(1)
      const child = outline[0].items[0]
      expect(child).toMatchObject({ title: '重复标题', count: -1, bold: true, italic: true })
      expect([...child.color]).toEqual([255, 0, 0])
      expect(child.items[0].title).toBe('重复标题')
      const target = output.reflow!.units.find((unit) => unit.unitIndex === 1)!.fragments[0]
      expect(target.pageNumber).toBeGreaterThan(2)
      for (const item of [child, child.items[0]]) {
        expect(Array.isArray(item.dest)).toBe(true)
        const destination = item.dest as unknown[]
        expect(await parsed.getPageIndex(destination[0] as { num: number; gen: number })).toBe(
          target.pageNumber - 1
        )
        expect(destination[3]).toBeCloseTo((1 - target.rect.y) * 841.89, 2)
      }
      expect(await parsed.getPageMode()).toBe('UseOutlines')
      const saved = await PDFDocument.load(output.data)
      const tree = saved.catalog.lookup(PDFName.of('Outlines'), PDFDict)
      expect(tree.lookup(PDFName.of('Count'))!.toString()).toBe('3')
      const first = tree.lookup(PDFName.of('First'), PDFDict)
      const last = tree.lookup(PDFName.of('Last'), PDFDict)
      expect(first.lookup(PDFName.of('Next'))).toBe(last)
      expect(last.lookup(PDFName.of('Prev'))).toBe(first)
      expect(first.lookup(PDFName.of('Parent'))).toBe(tree)
    } finally {
      await task.destroy()
    }
  }
)

it('retains an ambiguous bookmark target page without guessing the nearest paragraph', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const label of ['Introduction.', 'Target paragraph.'])
    pdf.addPage([400, 500]).drawText(label, { font, size: 12, x: 40, y: 440 })
  const root = pdf.context.obj({ Type: 'Outlines', Count: 1 }),
    rootRef = pdf.context.register(root)
  const item = pdf.context.register(
    pdf.context.obj({
      Title: PDFString.of('Target'),
      Parent: rootRef,
      Dest: [pdf.getPage(1).ref, 'XYZ', 40, 200, null]
    })
  )
  root.set(PDFName.of('First'), item)
  root.set(PDFName.of('Last'), item)
  pdf.catalog.set(PDFName.of('Outlines'), rootRef)
  const output = await generate(pdf, [
    {
      source: 'Introduction.',
      translation: 'Expanded introduction. '.repeat(400),
      fragments: [fragment(1, 0.08)]
    },
    {
      source: 'Target paragraph.',
      translation: 'Translated target.',
      fragments: [fragment(2, 0.08)]
    }
  ])
  expect(output.layoutFailures).toEqual([
    expect.objectContaining({ code: 'annotations', unitIndex: 1 })
  ])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      outline = (await parsed.getOutline())!
    expect(parsed.numPages).toBeGreaterThan(2)
    const dest = outline[0].dest as unknown[]
    expect(await parsed.getPageIndex(dest[0] as { num: number; gen: number })).toBe(
      parsed.numPages - 1
    )
    expect(dest.slice(2)).toEqual([40, 200, null])
    const text = await (await parsed.getPage(parsed.numPages)).getTextContent()
    expect(text.items.map((item) => ('str' in item ? item.str : '')).join(' ')).toContain(
      'Target paragraph.'
    )
  } finally {
    await task.destroy()
  }
})

it.each(['external-action', 'chained-action', 'unresolved', 'cycle', 'null-fit'])(
  'preserves the complete original PDF for an unsupported outline (%s)',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    pdf.addPage([400, 500]).drawText('Original.', { font, size: 12, x: 40, y: 440 })
    const root = pdf.context.obj({ Type: 'Outlines', Count: 1 }),
      rootRef = pdf.context.register(root)
    const node = pdf.context.obj({
      Title: PDFString.of('Bookmark'),
      Parent: rootRef,
      ...(kind === 'external-action'
        ? { A: { S: 'URI', URI: PDFString.of('https://example.org') } }
        : kind === 'chained-action'
          ? {
              A: {
                S: 'GoTo',
                D: [pdf.getPage(0).ref, 'Fit'],
                Next: { S: 'GoTo', D: [pdf.getPage(0).ref, 'Fit'] }
              }
            }
          : {
              Dest:
                kind === 'unresolved'
                  ? PDFString.of('missing')
                  : kind === 'null-fit'
                    ? [pdf.getPage(0).ref, 'FitH', null]
                    : [pdf.getPage(0).ref, 'Fit']
            })
    })
    const ref = pdf.context.register(node)
    if (kind === 'cycle') node.set(PDFName.of('Next'), ref)
    root.set(PDFName.of('First'), ref)
    root.set(PDFName.of('Last'), ref)
    pdf.catalog.set(PDFName.of('Outlines'), rootRef)
    const bytes = await pdf.save()
    const output = await generate(pdf, [
      { source: 'Original.', translation: 'Translated.', fragments: [fragment(1, 0.08)] }
    ])
    expect(output.data).toEqual(bytes)
    expect(output.layoutFailures).toEqual([
      expect.objectContaining({ code: 'annotations', unitIndex: 0 })
    ])
  }
)

it.each([false, true])(
  'rejects populated signature fields before rewriting (reflow=%s)',
  async (reflow) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    const page = pdf.addPage([400, 500])
    page.drawText('Original.', { font, size: 12, x: 40, y: 440 })
    // This is a populated signature dictionary, not a cryptographically validated signature.
    // Both paths must enforce the existing native signature-count policy before rewriting.
    const signature = pdf.context.register(
      pdf.context.obj({
        Type: 'Sig',
        Filter: 'Adobe.PPKLite',
        SubFilter: 'adbe.pkcs7.detached',
        ByteRange: [0, 1, 2, 3],
        Contents: PDFHexString.of('00')
      })
    )
    const field = pdf.context.register(
      pdf.context.obj({
        Type: 'Annot',
        Subtype: 'Widget',
        FT: 'Sig',
        T: PDFString.of('Signature1'),
        V: signature,
        Rect: [0, 0, 0, 0],
        P: page.ref
      })
    )
    page.node.addAnnot(field)
    pdf.catalog.set(PDFName.of('AcroForm'), pdf.context.obj({ Fields: [field], SigFlags: 3 }))
    const caller = new TestCallerRegistry().acquire({ leaseId: 'signed-pdf', surface: 'electron' })
    try {
      await expect(
        new PdfTranslationWriter(() => resolve('resources/worker.mjs')).generateDetailed(
          {
            id: 'signed-pdf',
            ...(reflow ? { layout: 'reflow' as const } : {}),
            data: await pdf.save(),
            pages: [{ width: 400, height: 500 }],
            units: [
              { source: 'Original.', translation: 'Translated.', fragments: [fragment(1, 0.08)] }
            ]
          },
          caller.lease
        )
      ).rejects.toMatchObject({ failure: { code: 'unsupported-layout' } })
    } finally {
      caller.release()
    }
  }
)

it.each(['Text', 'Highlight', 'Widget', 'visible-form', 'hidden-form', 'xfa'])(
  'retains only affected pages for unsupported annotations and forms (%s)',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    for (const label of ['Introduction.', 'Original.'])
      pdf.addPage([400, 500]).drawText(label, { font, size: 12, x: 40, y: 440 })
    const page = pdf.getPage(1)
    if (kind.endsWith('-form')) {
      const field = pdf.getForm().createTextField('review-field')
      field.setText('User-entered value')
      if (kind === 'visible-form')
        field.addToPage(page, { x: 40, y: 350, width: 200, height: 30, font })
    } else if (kind === 'xfa') {
      const packet = pdf.context.register(
        pdf.context.stream('<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"></xdp:xdp>')
      )
      pdf.catalog.set(PDFName.of('AcroForm'), pdf.context.obj({ Fields: [], XFA: packet }))
    } else {
      page.node.addAnnot(
        pdf.context.register(
          pdf.context.obj({
            Type: 'Annot',
            Subtype: kind,
            Rect: [40, 438, 100, 454],
            Contents: PDFString.of('Keep this review comment'),
            ...(kind === 'Highlight' ? { QuadPoints: [40, 454, 100, 454, 40, 438, 100, 438] } : {}),
            ...(kind === 'Widget'
              ? { FT: 'Tx', T: PDFString.of('orphan-field'), V: PDFString.of('Keep this value') }
              : {})
          })
        )
      )
    }
    const bytes = await pdf.save()
    const output = await generate(pdf, [
      {
        source: 'Introduction.',
        translation: 'Translated introduction.',
        fragments: [fragment(1, 0.08)]
      },
      { source: 'Original.', translation: 'Translated.', fragments: [fragment(2, 0.08)] }
    ])
    if (kind === 'Highlight') {
      expect(output.layoutFailures).toEqual([])
      expect(output.reflow!.originalPageNumbers).toEqual([])
      return
    }
    const pageLocal = kind === 'Text' || kind === 'Widget'
    if (!pageLocal) expect(output.data).toEqual(bytes)
    expect(output.reflow!.originalPageNumbers).toEqual(pageLocal ? [2] : [1, 2])
    expect(output.layoutFailures).toEqual([
      ...(pageLocal
        ? [expect.objectContaining({ code: 'annotations', unitIndex: 1 })]
        : [
            expect.objectContaining({ code: 'annotations', unitIndex: 0 }),
            expect.objectContaining({ code: 'annotations', unitIndex: 1 })
          ])
    ])
    if (pageLocal) {
      const task = getDocument({ data: output.data.slice() })
      try {
        const document = await task.promise
        expect(
          (await (await document.getPage(1)).getTextContent()).items
            .map((item) => ('str' in item ? item.str : ''))
            .join('')
        ).toContain('Translated introduction.')
        expect(
          (await (await document.getPage(2)).getTextContent()).items
            .map((item) => ('str' in item ? item.str : ''))
            .join('')
        ).toContain('Original.')
      } finally {
        await task.destroy()
      }
    }
  }
)

it.each([
  { kind: 'crop', offset: 36.8504 },
  { kind: 'media', offset: 36.8504 },
  { kind: 'crop', offset: -36.8504 },
  { kind: 'media', offset: -36.8504 }
])(
  'reflows translated text, a complete figure and links with $kind origin $offset',
  async ({ kind, offset }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    const page = pdf.addPage([500, 600])
    if (kind === 'crop') {
      page.setMediaBox(offset - 20, offset - 20, 440, 540)
      page.setCropBox(offset, offset, 400, 500)
    } else page.setMediaBox(offset, offset, 400, 500)
    page.drawText('Original.', { font, size: 12, x: offset + 40, y: offset + 440 })
    page.drawRectangle({
      x: offset + 60,
      y: offset + 100,
      width: 120,
      height: 80,
      color: rgb(1, 0, 0)
    })
    link(pdf, 1, [offset + 40, offset + 438, offset + 85, offset + 454], {
      A: { S: 'URI', URI: PDFString.of('https://example.org/body') }
    })
    link(pdf, 1, [offset + 80, offset + 120, offset + 100, offset + 140], {
      A: { S: 'URI', URI: PDFString.of('https://example.org/figure') }
    })
    const output = await generate(
      pdf,
      [{ source: 'Original.', translation: 'Translated.', fragments: [fragment(1, 0.08)] }],
      { pages: [{ width: 400, height: 500 }] }
    )
    expect(output.reflow!.originalPageNumbers).toEqual([])
    expect(output.layoutFailures).toEqual([])
    const task = getDocument({ data: output.data.slice() })
    try {
      const parsed = await task.promise,
        first = await parsed.getPage(1),
        content = await first.getTextContent()
      expect(parsed.numPages).toBe(1)
      expect(content.items.map((item) => ('str' in item ? item.str : '')).join(' ')).toContain(
        'Translated.'
      )
      expect((await first.getAnnotations()).map((annotation) => annotation.url).sort()).toEqual([
        'https://example.org/body',
        'https://example.org/figure'
      ])
      const viewport = first.getViewport({ scale: 1 }),
        canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height)),
        context = canvas.getContext('2d')
      await first.render({
        canvasContext: context as unknown as CanvasRenderingContext2D,
        viewport
      }).promise
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
      let redPixels = 0
      for (let i = 0; i < pixels.length; i += 4)
        if (pixels[i] > 240 && pixels[i + 1] < 15 && pixels[i + 2] < 15) redPixels++
      // A wrong crop origin clips the figure or copies the wrong source region.
      // Allow a two-pixel antialiasing edge on the 120 x 80 point rectangle.
      expect(redPixels).toBeGreaterThan(9200)
      expect(redPixels).toBeLessThan(9900)
    } finally {
      await task.destroy()
    }
  }
)

it.each(
  ['link', 'bookmark', 'opening view', 'named target'].flatMap((kind) =>
    [false, true].map((allowLinkOmission) => ({ kind, allowLinkOmission }))
  )
)(
  'preserves the complete FitR rectangle for a $kind destination (omission=$allowLinkOmission)',
  async ({ kind, allowLinkOmission }) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    for (const text of ['See target.', 'Target paragraph.'])
      pdf.addPage([400, 500]).drawText(text, { font, size: 12, x: 40, y: 440 })
    const dest = [pdf.getPage(1).ref, 'FitR', 40, 430, 100, 450]
    if (kind === 'link') link(pdf, 1, [40, 438, 120, 454], { Dest: dest })
    else if (kind === 'opening view')
      pdf.catalog.set(PDFName.of('OpenAction'), pdf.context.obj(dest))
    else if (kind === 'named target')
      pdf.catalog.set(
        PDFName.of('Names'),
        pdf.context.obj({ Dests: { Names: [PDFString.of('section'), dest] } })
      )
    else {
      const root = pdf.context.obj({ Type: 'Outlines', Count: 1 }),
        rootRef = pdf.context.register(root)
      const item = pdf.context.register(
        pdf.context.obj({ Title: PDFString.of('Rectangle'), Parent: rootRef, Dest: dest })
      )
      root.set(PDFName.of('First'), item)
      root.set(PDFName.of('Last'), item)
      pdf.catalog.set(PDFName.of('Outlines'), rootRef)
    }
    const output = await generate(
      pdf,
      [
        {
          source: 'See target.',
          translation: 'Expanded introduction. '.repeat(400),
          fragments: [fragment(1, 0.08)]
        },
        {
          source: 'Target paragraph.',
          translation: 'Translated target.',
          fragments: [fragment(2, 0.08)]
        }
      ],
      { allowLinkOmission }
    )
    expect(output.layoutFailures).toContainEqual(
      expect.objectContaining({ code: 'annotations', unitIndex: 1 })
    )
    const task = getDocument({ data: output.data.slice() })
    try {
      const parsed = await task.promise
      const destination =
        kind === 'link'
          ? (await (await parsed.getPage(1)).getAnnotations())[0].dest
          : kind === 'opening view'
            ? (await parsed.getOpenAction())!.dest
            : kind === 'named target'
              ? await parsed.getDestination('section')
              : (await parsed.getOutline())![0].dest
      expect(destination.slice(1)).toEqual([{ name: 'FitR' }, 40, 430, 100, 450])
      const targetIndex = await parsed.getPageIndex(destination[0])
      expect(output.reflow!.originalPageNumbers).toContain(targetIndex + 1)
      if (kind === 'bookmark') expect(targetIndex).toBeGreaterThan(1)
    } finally {
      await task.destroy()
    }
  }
)

it.each([false, true])(
  'reflows ordinary fractional A4 bounds despite native float rounding (linked=%s)',
  async (linked) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    pdf.addPage([595.28, 841.89]).drawText('Original.', { font, size: 12, x: 60, y: 760 })
    if (linked)
      link(pdf, 1, [60, 758, 110, 774], {
        A: { S: 'URI', URI: PDFString.of('https://example.org') }
      })
    const output = await generate(pdf, [
      { source: 'Original.', translation: 'Translated.', fragments: [fragment(1, 0.08)] }
    ])
    expect(output.layoutFailures).toEqual([])
    expect(output.reflow!.originalPageNumbers).toEqual([])
    const task = getDocument({ data: output.data.slice() })
    try {
      const parsed = await task.promise,
        page = await parsed.getPage(1),
        text = await page.getTextContent()
      expect(text.items.map((item) => ('str' in item ? item.str : '')).join(' ')).toContain(
        'Translated.'
      )
      if (linked) expect((await page.getAnnotations())[0].url).toBe('https://example.org/')
    } finally {
      await task.destroy()
    }
  }
)

it('preserves ordinary document metadata and attachments while translating the paper', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.setTitle('Ordinary academic paper')
  pdf.setAuthor('Paper author')
  pdf.setSubject('Reflow preservation')
  const info = pdf.context.lookup(pdf.context.trailerInfo.Info, PDFDict)
  info.set(PDFName.of('CustomResearchId'), PDFHexString.fromText('研究-123'))
  const xmp =
    '<?xpacket begin=""?><x:xmpmeta xmlns:x="adobe:ns:meta/"><description>Research metadata</description></x:xmpmeta><?xpacket end="w"?>'
  pdf.catalog.set(
    PDFName.of('Metadata'),
    pdf.context.register(pdf.context.stream(xmp, { Type: 'Metadata', Subtype: 'XML' }))
  )
  pdf.catalog.set(PDFName.of('Lang'), PDFString.of('en-US'))
  pdf.catalog.set(PDFName.of('MarkInfo'), pdf.context.obj({ Marked: false }))
  pdf.catalog.getOrCreateViewerPreferences().setDisplayDocTitle(true)
  const attachment = new TextEncoder().encode('Supplementary results: 123')
  await pdf.attach(attachment, '补充材料.txt', { mimeType: 'text/plain' })
  pdf.addPage([400, 500]).drawText('Original paper body.', { font, x: 40, y: 440, size: 12 })
  // Exercise nested name trees and the shared Names/EmbeddedFiles + AF file specification.
  await pdf.save()
  const names = pdf.catalog.lookup(PDFName.of('Names'), PDFDict)
  const files = names.lookup(PDFName.of('EmbeddedFiles'), PDFDict)
  names.set(PDFName.of('EmbeddedFiles'), pdf.context.obj({ Kids: [pdf.context.register(files)] }))
  const output = await generate(pdf, [
    {
      source: 'Original paper body.',
      translation: 'Translated paper body.',
      fragments: [fragment(1, 0.08)]
    }
  ])
  expect(output.layoutFailures).toEqual([])
  expect(output.reflow?.originalPageNumbers).toEqual([])
  const saved = await PDFDocument.load(output.data, { updateMetadata: false })
  expect(saved.getTitle()).toBe('Ordinary academic paper')
  expect(saved.getAuthor()).toBe('Paper author')
  expect(saved.getSubject()).toBe('Reflow preservation')
  expect(
    saved.context
      .lookup(saved.context.trailerInfo.Info, PDFDict)
      .lookup(PDFName.of('CustomResearchId'), PDFHexString)
      .decodeText()
  ).toBe('研究-123')
  const savedNames = saved.catalog.lookup(PDFName.of('Names'), PDFDict)
  const savedFiles = savedNames
    .lookup(PDFName.of('EmbeddedFiles'), PDFDict)
    .lookup(PDFName.of('Kids'), PDFArray)
    .lookup(0, PDFDict)
  const fileRef = savedFiles.lookup(PDFName.of('Names'), PDFArray).get(1)
  expect(saved.catalog.lookup(PDFName.of('AF'), PDFArray).get(0)).toEqual(fileRef)
  const task = getDocument({ data: output.data.slice() })
  try {
    const doc = await task.promise
    expect((await doc.getMetadata()).metadata?.getRaw()).toContain('Research metadata')
    const attachments = Object.values((await doc.getAttachments())!)
    expect(attachments).toHaveLength(1)
    expect(attachments[0].filename).toBe('补充材料.txt')
    expect(attachments[0].content).toEqual(attachment)
    expect((await doc.getViewerPreferences())?.DisplayDocTitle).toBe(true)
    expect(
      (await (await doc.getPage(1)).getTextContent()).items
        .flatMap((item) => ('str' in item ? [item.str] : []))
        .join(' ')
    ).toContain('Translated paper body.')
  } finally {
    await task.destroy()
  }
})

it('remaps page labels, print ranges, unreferenced named destinations and opening targets after expansion', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const source of ['First paragraph.', 'Second paragraph.'])
    pdf.addPage([400, 500]).drawText(source, { font, x: 40, y: 440, size: 12 })
  pdf.catalog.set(
    PDFName.of('PageLabels'),
    pdf.context.obj({
      Kids: [
        pdf.context.obj({ Nums: [0, { S: 'r' }, 1, { S: 'D', P: PDFString.of('Paper-'), St: 7 }] })
      ]
    })
  )
  pdf.catalog.set(PDFName.of('ViewerPreferences'), pdf.context.obj({ PrintPageRange: [1, 1] }))
  const target = [pdf.getPage(1).ref, 'XYZ', 40, 450, null]
  pdf.catalog.set(
    PDFName.of('Names'),
    pdf.context.obj({ Dests: { Names: [PDFHexString.fromText('目标'), { D: target }] } })
  )
  pdf.catalog.set(PDFName.of('Dests'), pdf.context.obj({ legacy: [pdf.getPage(0).ref, 'Fit'] }))
  pdf.catalog.set(
    PDFName.of('OpenAction'),
    pdf.context.obj({ S: 'GoTo', D: PDFHexString.fromText('目标') })
  )
  const output = await generate(pdf, [
    {
      source: 'First paragraph.',
      translation: 'Expanded translated paragraph. '.repeat(500),
      fragments: [fragment(1, 0.08)]
    },
    {
      source: 'Second paragraph.',
      translation: 'Translated second paragraph.',
      fragments: [fragment(2, 0.08)]
    }
  ])
  expect(output.layoutFailures).toEqual([])
  expect(output.reflow?.originalPageNumbers).toEqual([])
  const primary = output.reflow!.sourcePageNumbers
  expect(primary.filter((number) => number === 1).length).toBeGreaterThan(1)
  const task = getDocument({ data: output.data.slice() })
  try {
    const doc = await task.promise
    expect(await doc.getPageLabels()).toEqual(
      primary.map((number) => (number === 1 ? 'i' : 'Paper-7'))
    )
    expect((await doc.getViewerPreferences())?.PrintPageRange).toEqual([
      1,
      primary.lastIndexOf(1) + 1
    ])
    const named = await doc.getDestination('目标')
    expect(await doc.getPageIndex(named![0])).toBe(
      output.reflow!.sourcePages!.findIndex((pages) => pages.includes(2))
    )
    const legacy = await doc.getDestination('legacy')
    expect(await doc.getPageIndex(legacy![0])).toBe(0)
    const open = await doc.getOpenAction()
    expect(await doc.getPageIndex(open!.dest![0])).toBe(
      output.reflow!.sourcePages!.findIndex((pages) => pages.includes(2))
    )
  } finally {
    await task.destroy()
  }
})

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true]
])(
  'retains a whole native script owner before graphics without mutating its target (raised=%s, long=%s)',
  async (raised, long) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([400, 500]),
      prefix = 'Explain x',
      suffix = ' without changing scripts.',
      continuation = 'The same formula occurs within this longer paragraph.',
      source = prefix + '2' + suffix + (long ? ' ' + continuation : ''),
      smallX = 40 + font.widthOfTextAtSize(prefix, 12)
    page.drawText(prefix, { font, x: 40, y: 440, size: 12 })
    page.drawText('2', { font, x: smallX, y: raised ? 444 : 440, size: 8 })
    page.drawText(suffix, {
      font,
      x: smallX + font.widthOfTextAtSize('2', 8),
      y: 440,
      size: 12
    })
    if (long) page.drawText(continuation, { font, x: 40, y: 423, size: 11 })
    page.drawText('Another ordinary paragraph.', { font, x: 40, y: 330, size: 12 })
    const data = await pdf.save(),
      original = getDocument({ data: data.slice() })
    let items: { index: number; text: string; y: number }[]
    try {
      const text = await (await (await original.promise).getPage(1)).getTextContent()
      items = text.items.flatMap((i, index) =>
        'str' in i && i.str.trim() ? [{ index, text: i.str, y: i.transform[5] }] : []
      )
    } finally {
      await original.destroy()
    }
    const units = [
        {
          source,
          translation: '解释 x2，并保持上标。',
          kind: 'text',
          fragments: [
            {
              pageNumber: 1,
              rect: { x: 0.1, y: 0.075, width: 0.8, height: long ? 0.14 : 0.08 },
              items: items!.filter((i) => i.y > 420).map(({ index, text }) => ({ index, text }))
            }
          ]
        },
        {
          source: 'Another ordinary paragraph.',
          translation: '另一普通段落。',
          kind: 'text',
          fragments: [
            {
              ...fragment(1, 0.3),
              items: items!.filter((i) => i.y < 400).map(({ index, text }) => ({ index, text }))
            }
          ]
        }
      ],
      snapshot = JSON.stringify(units)
    Object.freeze(units[0])
    const output = await generateReflow({ data, pages: [{ width: 400, height: 500 }], units })
    expect(JSON.stringify(units)).toBe(snapshot)
    expect(output.reflow.originalPageNumbers).toEqual([])
    expect(output.layoutFailures).toEqual(
      raised
        ? [
            expect.objectContaining({
              unitIndex: 0,
              code: 'unsupported-layout',
              phase: 'planning'
            })
          ]
        : []
    )
    const translated = getDocument({ data: output.data.slice() })
    try {
      const current = await translated.promise,
        content = await (await current.getPage(1)).getTextContent(),
        text = content.items.map((i) => ('str' in i ? i.str : '')).join(''),
        operators = await (await current.getPage(1)).getOperatorList()
      expect(text).toContain('另一普通段落。')
      expect(text.includes('解释')).toBe(!raised)
      expect(operators.fnArray.filter((op) => op === OPS.paintImageXObject)).toHaveLength(
        raised ? 1 : 0
      )
    } finally {
      await translated.destroy()
    }
  }
)

it.each([false, true])(
  'preserves native punctuation-bearing citation actions (changed vector=%s)',
  async (changedVector) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      source = 'First [7, 9]. Next [7, 12].',
      translation = changedVector ? '首先 [7, 9]，随后 [7, 13]。' : '首先 [7, 9]，随后 [7, 12]。'
    pdf.addPage([400, 500]).drawText(source, { font, x: 40, y: 440, size: 12 })
    const starts = [source.indexOf('[7,'), source.lastIndexOf('[7,')]
    starts.forEach((start, index) => {
      const x = 40 + font.widthOfTextAtSize(source.slice(0, start), 12),
        right = x + font.widthOfTextAtSize('[7,', 12)
      link(pdf, 1, [x - 0.1, 437, right + 0.1, 452], {
        A: { S: 'URI', URI: PDFString.of(`https://example.org/reference/${index}`) }
      })
    })
    const output = await generate(pdf, [
      {
        source,
        translation,
        kind: 'text',
        fragments: [{ ...fragment(1, 0.08), items: [{ index: 0, text: source }] }]
      }
    ])
    expect(output.reflow?.originalPageNumbers).toEqual(changedVector ? [1] : [])
    if (changedVector)
      expect(output.layoutFailures).toContainEqual(
        expect.objectContaining({ unitIndex: 0, code: 'annotations' })
      )
    else expect(output.layoutFailures).toEqual([])
    const task = getDocument({ data: output.data.slice() })
    try {
      const parsed = await task.promise,
        page = await parsed.getPage(1),
        annotations = await page.getAnnotations(),
        text = (await page.getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join('')
      expect(annotations.map((a) => a.url)).toEqual([
        'https://example.org/reference/0',
        'https://example.org/reference/1'
      ])
      expect(text.replace(/\s/gu, '')).toContain(
        (changedVector ? source : translation).replace(/\s/gu, '')
      )
      if (!changedVector) expect(annotations[0].rect).not.toEqual(annotations[1].rect)
    } finally {
      await task.destroy()
    }
  }
)

async function blankPageAnchorFixture(): Promise<{
  pdf: PDFDocument
  units: PdfTranslationPdfRequest['units']
}> {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const source of ['First original paragraph.', 'Second original paragraph.'])
    pdf.addPage([400, 500]).drawText(source, { font, x: 40, y: 440, size: 12 })
  pdf.catalog.set(
    PDFName.of('Names'),
    pdf.context.obj({
      Dests: {
        Names: pdf
          .getPages()
          .flatMap((page, index) => [
            PDFString.of(`page.${index + 1}`),
            [page.ref, 'XYZ', 40, 490, null]
          ])
      }
    })
  )
  return {
    pdf,
    units: [
      {
        source: 'First original paragraph.',
        translation: 'A translated first paragraph.',
        fragments: [fragment(1, 0.08)]
      },
      {
        source: 'Second original paragraph.',
        translation: 'Second original paragraph.',
        fragments: [fragment(2, 0.08)]
      }
    ]
  }
}

it('maps a complete native page anchor from a blank top strip to its emitted first paragraph', async () => {
  const { pdf, units } = await blankPageAnchorFixture(),
    output = await generate(pdf, units)
  expect(output.layoutFailures).toEqual([])
  expect(output.reflow?.originalPageNumbers).toEqual([2])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      first = await parsed.getDestination('page.1'),
      second = await parsed.getDestination('page.2')
    expect(first?.slice(1)).toEqual([{ name: 'XYZ' }, 44, 797.89, null])
    expect(await parsed.getPageIndex(first![0])).toBe(0)
    expect(second?.slice(1)).toEqual([{ name: 'XYZ' }, 40, 490, null])
    expect(await parsed.getPageIndex(second![0])).toBe(1)
    const text = await (await parsed.getPage(1)).getTextContent()
    expect(text.items.map((item) => ('str' in item ? item.str : '')).join('')).toContain(
      'A translated first paragraph.'
    )
  } finally {
    await task.destroy()
  }
})

it.each([0, 0.02])(
  'maps incoming native page aliases only at the certified source point (offset=%s)',
  async (offset) => {
    const { pdf, units } = await blankPageAnchorFixture()
    link(pdf, 2, [40, 437, 100, 452], {
      A: { S: 'GoTo', D: [pdf.getPage(0).ref, 'XYZ', 40, 490 - offset, null] }
    })
    const output = await generate(pdf, units)
    expect(output.reflow?.originalPageNumbers).toEqual(offset ? [1, 2] : [2])
    if (offset)
      expect(output.layoutFailures).toContainEqual(
        expect.objectContaining({ unitIndex: 0, code: 'annotations' })
      )
    else expect(output.layoutFailures).toEqual([])
    const task = getDocument({ data: output.data.slice() })
    try {
      const parsed = await task.promise,
        annotations = await (await parsed.getPage(2)).getAnnotations(),
        destination = annotations[0].dest
      expect(annotations).toHaveLength(1)
      expect(await parsed.getPageIndex(destination[0])).toBe(0)
      if (!offset) expect(destination.slice(1)).toEqual([{ name: 'XYZ' }, 44, 797.89, null])
    } finally {
      await task.destroy()
    }
  }
)

it.each([
  'missing family member',
  'wrong source page',
  'duplicate name',
  'relative coordinate',
  'non-null zoom',
  'named alias',
  'generic XYZ',
  'top path',
  'top image',
  'top annotation',
  'unsupported form',
  'incomplete first owner',
  'foreign first-owner paint',
  'first owner not emitted as text',
  'multiple output pages',
  'joined first owner'
])('retains the source page when the blank page anchor lacks %s evidence', async (variant) => {
  const { pdf, units: originalUnits } = await blankPageAnchorFixture(),
    names = pdf.catalog.lookup(PDFName.of('Names'), PDFDict).lookup(PDFName.of('Dests'), PDFDict),
    entries = names.lookup(PDFName.of('Names'), PDFArray),
    first = entries.lookup(1, PDFArray)
  let units = originalUnits
  switch (variant) {
    case 'missing family member':
      entries.remove(3)
      entries.remove(2)
      break
    case 'wrong source page':
      entries.lookup(3, PDFArray).set(0, pdf.getPage(0).ref)
      break
    case 'duplicate name':
      entries.set(2, PDFString.of('page.1'))
      break
    case 'relative coordinate':
      first.set(2, pdf.context.obj(null))
      break
    case 'non-null zoom':
      first.set(4, pdf.context.obj(1))
      break
    case 'named alias':
      entries.set(3, PDFString.of('page.1'))
      break
    case 'generic XYZ':
      entries.push(PDFString.of('section.1'))
      entries.push(first)
      break
    case 'top path':
      pdf.getPage(0).drawRectangle({ x: 200, y: 480, width: 10, height: 10 })
      break
    case 'top image': {
      const canvas = createCanvas(2, 2)
      canvas.getContext('2d').fillRect(0, 0, 2, 2)
      const image = await pdf.embedPng(canvas.toBuffer('image/png'))
      pdf.getPage(0).drawImage(image, { x: 200, y: 480, width: 10, height: 10 })
      break
    }
    case 'top annotation':
      link(pdf, 1, [40, 485, 100, 495], {
        A: { S: 'URI', URI: PDFString.of('https://example.org') }
      })
      break
    case 'unsupported form': {
      const form = await pdf.embedPage(pdf.getPage(1))
      pdf.getPage(0).drawPage(form, { x: 200, y: 100, width: 100, height: 125 })
      break
    }
    case 'incomplete first owner':
      units = [
        {
          ...units[0],
          fragments: [{ pageNumber: 1, rect: { x: 0.1, y: 0.08, width: 0.02, height: 0.05 } }]
        },
        units[1]
      ]
      break
    case 'foreign first-owner paint':
      pdf.getPage(0).drawRectangle({ x: 45, y: 441, width: 2, height: 2 })
      break
    case 'first owner not emitted as text':
      pdf.getPage(0).drawText('Another original paragraph.', {
        font: await pdf.embedFont(StandardFonts.Helvetica),
        x: 40,
        y: 380,
        size: 12
      })
      units = [
        { ...units[0], translation: units[0].source },
        units[1],
        {
          source: 'Another original paragraph.',
          translation: 'Another translated paragraph.',
          fragments: [fragment(1, 0.2)]
        }
      ]
      break
    case 'multiple output pages':
      units = [
        { ...units[0], translation: 'An expanded translated paragraph. '.repeat(1000) },
        units[1]
      ]
      break
    case 'joined first owner':
      units = [{ ...units[0], fragments: [...units[0].fragments, fragment(2, 0.08)] }, units[1]]
      break
  }
  const output = await generate(pdf, units)
  if (variant === 'duplicate name') {
    expect(output.data).toEqual(await pdf.save())
    expect(output.layoutFailures).toEqual([expect.objectContaining({ code: 'document-structure' })])
    return
  }
  expect(output.layoutFailures).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: 'annotations' })])
  )
  expect(output.reflow?.originalPageNumbers).toContain(1)
})

it('preserves a named FitR target on its original page with a valid output page reference', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const source of ['First paragraph.', 'Second paragraph.'])
    pdf.addPage([400, 500]).drawText(source, { font, x: 40, y: 440, size: 12 })
  pdf.catalog.set(
    PDFName.of('Names'),
    pdf.context.obj({
      Dests: { Names: [PDFString.of('target'), [pdf.getPage(1).ref, 'FitR', 10, 20, 300, 450]] }
    })
  )
  const output = await generate(pdf, [
    {
      source: 'First paragraph.',
      translation: 'Expanded translated paragraph. '.repeat(500),
      fragments: [fragment(1, 0.08)]
    },
    {
      source: 'Second paragraph.',
      translation: 'Translated second paragraph.',
      fragments: [fragment(2, 0.08)]
    }
  ])
  const task = getDocument({ data: output.data.slice() })
  try {
    const doc = await task.promise,
      dest = (await doc.getDestination('target'))!
    expect(dest.slice(1)).toEqual([{ name: 'FitR' }, 10, 20, 300, 450])
    const number = (await doc.getPageIndex(dest[0])) + 1
    expect(number).toBeGreaterThan(2)
    expect(output.reflow!.originalPageNumbers).toContain(number)
  } finally {
    await task.destroy()
  }
})

it.each(['OCProperties', 'UnknownCatalogFeature', 'OpenAction', 'Names', 'PageLabels'])(
  'keeps the exact original document with a structural diagnostic for unsupported %s',
  async (key) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica)
    pdf.addPage([400, 500]).drawText('Original.', { font, x: 40, y: 440, size: 12 })
    const value =
      key === 'OpenAction'
        ? { S: 'JavaScript', JS: PDFString.of('void 0') }
        : key === 'Names'
          ? { JavaScript: { Names: [] } }
          : key === 'MarkInfo'
            ? { Marked: true }
            : key === 'PageLabels'
              ? { Nums: [0, { S: 'InvalidStyle' }] }
              : { Source: pdf.getPage(0).ref }
    pdf.catalog.set(PDFName.of(key), pdf.context.obj(value))
    const original = await pdf.save()
    const output = await generate(pdf, [
      { source: 'Original.', translation: 'Translated.', fragments: [fragment(1, 0.08)] }
    ])
    expect(output.data).toEqual(original)
    expect(output.layoutFailures).toEqual([
      expect.objectContaining({ code: 'document-structure', unitIndex: 0 })
    ])
  }
)

it('reflows tagged PDFs without copying a stale source structure tree', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([400, 500]).drawText('Original.', { font, x: 40, y: 440, size: 12 })
  pdf.catalog.set(PDFName.of('StructTreeRoot'), pdf.context.obj({ Source: pdf.getPage(0).ref }))
  pdf.catalog.set(PDFName.of('MarkInfo'), pdf.context.obj({ Marked: true }))

  const output = await generate(pdf, [
    { source: 'Original.', translation: 'Translated body.', fragments: [fragment(1, 0.08)] }
  ])
  expect(output.data).not.toEqual(await pdf.save())
  expect(output.layoutFailures).toEqual([])

  const task = getDocument({ data: output.data.slice() })
  try {
    const document = await task.promise,
      text = (await (await document.getPage(1)).getTextContent()).items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
    expect(text).toContain('Translated body.')
  } finally {
    await task.destroy()
  }

  const saved = await PDFDocument.load(output.data, { updateMetadata: false })
  expect(saved.catalog.lookup(PDFName.of('StructTreeRoot'))).toBeUndefined()
  expect(saved.catalog.lookup(PDFName.of('MarkInfo'))).toBeUndefined()
})

it('retains only the page with an unsupported annotation while reflowing other pages', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([400, 500]).drawText('Annotated original.', { font, x: 40, y: 440, size: 12 })
  pdf.addPage([400, 500]).drawText('Second original.', { font, x: 40, y: 440, size: 12 })
  pdf.getPage(0).node.addAnnot(
    pdf.context.register(
      pdf.context.obj({
        Type: 'Annot',
        Subtype: 'Text',
        Rect: [40, 438, 120, 460],
        Contents: PDFString.of('Keep this annotation')
      })
    )
  )

  const output = await generate(pdf, [
    {
      source: 'Annotated original.',
      translation: '带批注的页面保留原文。',
      fragments: [fragment(1, 0.08)]
    },
    {
      source: 'Second original.',
      translation: '第二页正常回填。',
      fragments: [fragment(2, 0.08)]
    }
  ])
  expect(output.reflow?.originalPageNumbers).toEqual([1])
  expect(output.layoutFailures).toEqual([
    expect.objectContaining({ code: 'annotations', unitIndex: 0 })
  ])

  const task = getDocument({ data: output.data.slice() })
  try {
    const document = await task.promise
    expect(
      (await (await document.getPage(1)).getTextContent()).items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
    ).toContain('Annotated original.')
    expect(
      (await (await document.getPage(2)).getTextContent()).items
        .map((item) => ('str' in item ? item.str : ''))
        .join('')
    ).toContain('第二页正常回填。')
  } finally {
    await task.destroy()
  }
})

it.each([
  'owned',
  'Underline',
  'StrikeOut',
  'unknown-private-data',
  'no-appearance',
  'incomplete-source'
] as const)('omits text markup only for a verified replacement: %s', async (variant) => {
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([400, 500]),
    second = pdf.addPage([400, 500]),
    s = PDFString.of
  page.drawText('Marked words.', { x: 50, y: 430, size: 12 })
  second.drawText('Other words.', { x: 50, y: 430, size: 12 })
  const piece = pdf.context.obj({
    WPS_ICV: {
      LastModified: s('D:20261120120000Z'),
      DocICV: { TYPE: s('TEXT'), REPID: s('a'.repeat(32)), ICV: s('b'.repeat(32) + '_42') }
    }
  })
  if (variant === 'unknown-private-data') piece.set(PDFName.of('Other'), s('keep me'))
  pdf.catalog.set(PDFName.of('PieceInfo'), piece)
  const appearance = pdf.context.register(pdf.context.formXObject([], { BBox: [0, 0, 30, 8] }))
  page.node.addAnnot(
    pdf.context.register(
      pdf.context.obj({
        Subtype: variant === 'Underline' || variant === 'StrikeOut' ? variant : 'Squiggly',
        Rect: [52, 430, 82, 438],
        QuadPoints: [52, 438, 82, 438, 52, 430, 82, 430],
        Contents: s('my note'),
        ...(variant === 'no-appearance' ? {} : { AP: { N: appearance } })
      })
    )
  )
  const units = [
    {
      source: variant === 'incomplete-source' ? 'Marked' : 'Marked words.',
      translation: '有标记的段落。',
      fragments: [fragment(1, 0.1)]
    },
    { source: 'Other words.', translation: '其他正文。', fragments: [fragment(2, 0.1)] }
  ]
  const out = await generate(pdf, units, { allowLinkOmission: true })
  if (variant === 'unknown-private-data') {
    expect(out.layoutFailures.every((f) => f.code === 'document-structure')).toBe(true)
    return
  }
  const retained = variant === 'incomplete-source'
  expect(out.layoutFailures.map((f) => f.unitIndex)).toEqual(retained ? [0] : [])
  const parsed = await PDFDocument.load(out.data)
  expect(parsed.catalog.has(PDFName.of('PieceInfo'))).toBe(false)
  const marks = parsed.getPages().flatMap(
    (p) =>
      p.node
        .Annots()
        ?.asArray()
        .map((a) => parsed.context.lookup(a, PDFDict)) ?? []
  )
  expect(marks).toHaveLength(retained ? 1 : 0)
  if (retained)
    expect(marks[0].lookup(PDFName.of('Contents'), PDFString).decodeText()).toBe('my note')
  else {
    const task = getDocument({ data: out.data.slice() })
    try {
      const text = await (await (await task.promise).getPage(1)).getTextContent()
      expect(text.items.map((i) => ('str' in i ? i.str : '')).join('')).toContain(
        units[0].translation
      )
    } finally {
      await task.destroy()
    }
  }
  expect(out.reflow!.originalPageNumbers).toEqual([])
})

it.each([
  'normal',
  'broken-ring',
  'wrong-page-index',
  'article-action',
  'foreign-catalog'
] as const)('omits only validated source article paths in a reflowed copy: %s', async (variant) => {
  const pdf = await PDFDocument.create(),
    p = pdf.addPage([400, 500]),
    q = pdf.addPage([400, 500]),
    ctx = pdf.context,
    n = PDFName.of
  p.drawText('Translate me.', { x: 40, y: 432, size: 12 })
  q.drawText('Keep me.', { x: 40, y: 432, size: 12 })
  const t = ctx.nextRef(),
    a = ctx.nextRef(),
    b = ctx.nextRef()
  ctx.assign(t, ctx.obj({ Type: 'Thread', F: a }))
  ctx.assign(a, ctx.obj({ T: t, N: b, V: b, P: p.ref, R: [40, 430, 100, 450] }))
  ctx.assign(
    b,
    ctx.obj({ N: variant === 'broken-ring' ? b : a, V: a, P: q.ref, R: [40, 430, 100, 450] })
  )
  pdf.catalog.set(n('Threads'), ctx.obj([t]))
  p.node.set(n('B'), ctx.obj([a]))
  q.node.set(n('B'), ctx.obj([variant === 'wrong-page-index' ? a : b]))
  if (variant === 'article-action')
    q.node.addAnnot(
      ctx.register(ctx.obj({ Subtype: 'Link', Rect: [20, 20, 40, 40], A: { S: 'Thread', D: 0 } }))
    )
  if (variant === 'foreign-catalog') pdf.catalog.set(n('CustomEntry'), ctx.obj({}))
  const out = await generate(pdf, [
    { source: 'Translate me.', translation: '译文。', fragments: [fragment(1, 0.09)] },
    { source: 'Keep me.', translation: 'Keep me.', fragments: [fragment(2, 0.09)] }
  ])
  if (variant !== 'normal') {
    expect(out.layoutFailures.map((f) => f.code)).toEqual(['document-structure'])
    expect(out.data).toEqual(await pdf.save())
    return
  }
  expect(out.layoutFailures).toEqual([])
  const copy = await PDFDocument.load(out.data)
  expect(copy.catalog.has(n('Threads'))).toBe(false)
  expect(copy.getPages().every((page) => !page.node.has(n('B')))).toBe(true)
  expect(q.node.has(n('B'))).toBe(true)
  expect(out.reflow!.originalPageNumbers).toContain(2)
})

it.each([
  'minimal',
  'with-repository-id',
  'invalid-repository-id',
  'extra-data',
  'missing-identity'
] as const)('reflows only recognized WPS identity records: %s', async (variant) => {
  const pdf = await PDFDocument.create(),
    page = pdf.addPage([400, 500]),
    n = PDFName.of,
    s = PDFString.of
  page.drawText('Original paragraph.', { x: 40, y: 432, size: 12 })
  const record = pdf.context.obj({ TYPE: s('TEXT'), ICV: s('a'.repeat(32) + '_71') })
  if (variant === 'with-repository-id' || variant === 'invalid-repository-id')
    record.set(n('REPID'), s(variant === 'with-repository-id' ? 'b'.repeat(32) : 'unrecognized'))
  if (variant === 'extra-data') record.set(n('Custom'), page.ref)
  if (variant === 'missing-identity') record.delete(n('ICV'))
  pdf.catalog.set(
    n('PieceInfo'),
    pdf.context.obj({
      WPS_ICV: { DocICV: pdf.context.register(record), LastModified: s("D:20251209091010+08'00'") }
    })
  )
  const out = await generate(pdf, [
    { source: 'Original paragraph.', translation: '这是一段译文。', fragments: [fragment(1, 0.09)] }
  ])
  if (variant !== 'minimal' && variant !== 'with-repository-id') {
    expect(out.layoutFailures.map((f) => f.code)).toEqual(['document-structure'])
    expect(out.data).toEqual(await pdf.save())
    return
  }
  expect(out.layoutFailures).toEqual([])
  const copy = await PDFDocument.load(out.data)
  expect(copy.catalog.has(n('PieceInfo'))).toBe(false)
  expect(pdf.catalog.has(n('PieceInfo'))).toBe(true)
  const task = getDocument({ data: out.data.slice() })
  try {
    const content = await (await (await task.promise).getPage(1)).getTextContent()
    expect(content.items.map((i) => ('str' in i ? i.str : '')).join('')).toContain('这是一段译文。')
  } finally {
    await task.destroy()
  }
})

it.each([
  'passive',
  'empty-form',
  'dead-destination',
  'stale-label',
  'plain-wps',
  'private-stream',
  'widget',
  'extra-form-key'
] as const)(
  'separates optional document data from translated page content: %s',
  async (variant) => {
    const pdf = await PDFDocument.create(),
      page = pdf.addPage([400, 500]),
      n = PDFName.of,
      s = PDFString.of,
      ctx = pdf.context
    page.drawText('A paragraph.', { x: 40, y: 432, size: 12 })
    if (variant === 'passive' || variant === 'private-stream') {
      pdf.catalog.set(
        n('PieceInfo'),
        ctx.obj({
          SampleEditor: {
            LastModified: s('D:20200101120000Z'),
            Private:
              variant === 'passive'
                ? { Build: 15, Note: s('editor metadata') }
                : ctx.register(ctx.stream('opaque'))
          }
        })
      )
    } else if (variant === 'plain-wps')
      pdf.catalog.set(
        n('PieceInfo'),
        ctx.obj({
          WPS_ICV: {
            LastModified: s('D:20200101120000Z'),
            DocICV: { TYPE: s('TEXT'), ICV: s('a'.repeat(32)) }
          }
        })
      )
    else if (variant === 'dead-destination') {
      const missing = ctx.nextRef()
      pdf.catalog.set(
        n('Names'),
        ctx.obj({ Dests: { Names: [s('gone'), [missing, 'Fit'], s('kept'), [page.ref, 'Fit']] } })
      )
      pdf.catalog.set(n('OpenAction'), s('gone'))
    } else if (variant === 'stale-label')
      pdf.catalog.set(
        n('PageLabels'),
        ctx.obj({ Nums: [0, { S: 'D', St: 3 }, 12, { S: 'D', St: 22 }] })
      )
    else {
      pdf.catalog.set(
        n('AcroForm'),
        ctx.obj({
          Fields: [],
          DA: s('/F1 12 Tf'),
          DR: {},
          ...(variant === 'extra-form-key' ? { SigFlags: 3 } : {})
        })
      )
      pdf.catalog.set(n('Names'), ctx.obj({ EmbeddedFiles: {} }))
      if (variant === 'widget')
        page.node.addAnnot(
          ctx.register(
            ctx.obj({ Subtype: 'Widget', Rect: [12, 12, 30, 30], FT: 'Tx', V: s('keep') })
          )
        )
    }
    const original = await pdf.save(),
      out = await generate(pdf, [
        {
          source: 'A paragraph.',
          translation: '这段文字应当正常显示。',
          fragments: [fragment(1, 0.09)]
        }
      ])
    if (['private-stream', 'widget', 'extra-form-key'].includes(variant)) {
      expect(out.data).toEqual(original)
      expect(out.layoutFailures).toHaveLength(1)
      return
    }
    expect(out.layoutFailures).toEqual([])
    const t = getDocument({ data: out.data.slice() })
    try {
      const d = await t.promise,
        txt = await (await d.getPage(1)).getTextContent()
      expect(txt.items.map((i) => ('str' in i ? i.str : '')).join('')).toContain(
        '这段文字应当正常显示。'
      )
      if (variant === 'dead-destination') {
        expect(await d.getDestination('gone')).toBeNull()
        expect(await d.getDestination('kept')).not.toBeNull()
        expect(await d.getOpenAction()).toBeNull()
      }
      if (variant === 'stale-label') expect(await d.getPageLabels()).toEqual(['3'])
    } finally {
      await t.destroy()
    }
    expect(await pdf.save()).toEqual(original)
  }
)

it.each(['invalid-uri', 'orphan-bookmark'] as const)(
  'isolates unusable navigation without losing unrelated translated prose: %s',
  async (variant) => {
    const pdf = await PDFDocument.create(),
      p = pdf.addPage([400, 500]),
      n = PDFName.of,
      ctx = pdf.context
    p.drawText('Chapter.', { x: 40, y: 432, size: 12 })
    if (variant === 'invalid-uri')
      link(pdf, 1, [40, 430, 75, 445], {
        A: { S: 'URI', URI: PDFHexString.of('68747470733a2f2f6578616d706c652e6f72672fff') }
      })
    else {
      const root = ctx.obj({ Type: 'Outlines', Count: 1 }),
        rr = ctx.register(root),
        item = ctx.register(
          ctx.obj({
            Title: PDFString.of('Old chapter'),
            Parent: rr,
            Dest: [null, 'XYZ', 42, 450, 0]
          })
        )
      root.set(n('First'), item)
      root.set(n('Last'), item)
      pdf.catalog.set(n('Outlines'), rr)
    }
    const out = await generate(
      pdf,
      [{ source: 'Chapter.', translation: '章节。', fragments: [fragment(1, 0.09)] }],
      { allowLinkOmission: true }
    )
    expect(out.layoutFailures).toEqual([])
    const task = getDocument({ data: out.data.slice() })
    try {
      const d = await task.promise,
        pg = await d.getPage(1)
      expect(
        (await pg.getTextContent()).items.map((i) => ('str' in i ? i.str : '')).join('')
      ).toContain('章节。')
      if (variant === 'invalid-uri') expect(await pg.getAnnotations()).toHaveLength(0)
      else
        expect(await d.getOutline()).toEqual([
          expect.objectContaining({ title: 'Old chapter', dest: null })
        ])
    } finally {
      await task.destroy()
    }
  }
)

it('rejects page references hidden inside nominally independent metadata without copying the source page tree', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([400, 500]).drawText('Original.', { font, x: 40, y: 440, size: 12 })
  pdf.context
    .lookup(pdf.context.trailerInfo.Info, PDFDict)
    .set(PDFName.of('CustomPage'), pdf.getPage(0).ref)
  const output = await generate(pdf, [
    { source: 'Original.', translation: 'Translated.', fragments: [fragment(1, 0.08)] }
  ])
  expect(output.data).toEqual(await pdf.save())
  expect(output.layoutFailures[0].code).toBe('document-structure')
})

it('bounds cyclic catalog name trees and preserves their original bytes', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([400, 500]).drawText('Original.', { font, x: 40, y: 440, size: 12 })
  const tree = pdf.context.obj({}),
    ref = pdf.context.register(tree)
  tree.set(PDFName.of('Kids'), pdf.context.obj([ref]))
  pdf.catalog.set(PDFName.of('Names'), pdf.context.obj({ EmbeddedFiles: ref }))
  const output = await generate(pdf, [
    { source: 'Original.', translation: 'Translated.', fragments: [fragment(1, 0.08)] }
  ])
  expect(output.data).toEqual(await pdf.save())
  expect(output.layoutFailures[0].code).toBe('document-structure')
})

it('uses the primary source label and includes a shared output page when a print range selects its other source', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  for (const source of ['First paragraph.', 'Second paragraph.'])
    pdf.addPage([400, 500]).drawText(source, { font, x: 40, y: 440, size: 12 })
  pdf.catalog.set(
    PDFName.of('PageLabels'),
    pdf.context.obj({ Nums: [0, { S: 'r' }, 1, { S: 'D', St: 7 }] })
  )
  pdf.catalog.set(PDFName.of('ViewerPreferences'), pdf.context.obj({ PrintPageRange: [2, 2] }))
  const output = await generate(pdf, [
    {
      source: 'First paragraph.',
      translation: 'Translated first paragraph.',
      fragments: [fragment(1, 0.08)]
    },
    {
      source: 'Second paragraph.',
      translation: 'Translated second paragraph.',
      fragments: [fragment(2, 0.08)]
    }
  ])
  expect(output.layoutFailures).toEqual([])
  expect(output.reflow!.sourcePages).toEqual([[1, 2]])
  const task = getDocument({ data: output.data.slice() })
  try {
    const doc = await task.promise
    expect(await doc.getPageLabels()).toEqual(['i'])
    expect((await doc.getViewerPreferences())?.PrintPageRange).toEqual([1, 1])
  } finally {
    await task.destroy()
  }
})

it('retains nonstandard zero-based print ranges instead of guessing their intended pages', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([400, 500]).drawText('Original.', { font, x: 40, y: 440, size: 12 })
  pdf.catalog.set(PDFName.of('ViewerPreferences'), pdf.context.obj({ PrintPageRange: [0, 0] }))
  const output = await generate(pdf, [
    { source: 'Original.', translation: 'Translated.', fragments: [fragment(1, 0.08)] }
  ])
  expect(output.data).toEqual(await pdf.save())
  expect(output.layoutFailures[0].code).toBe('document-structure')
})

it.each(['plain', 'explicit-region', 'nested-form', 'joined'] as const)(
  'retains scanned content without duplicating its OCR translation (%s)',
  async (mode) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      canvas = createCanvas(400, 500),
      context = canvas.getContext('2d')
    context.fillStyle = 'white'
    context.fillRect(0, 0, 400, 500)
    context.fillStyle = 'black'
    context.font = '12px sans-serif'
    context.fillText('Scanned original body.', 40, 60)
    // A visual figure absent from the OCR proves that silently dropping the scan is unsafe.
    context.fillStyle = '#3380cc'
    context.fillRect(40, 200, 150, 100)
    const image = await pdf.embedPng(canvas.toBuffer('image/png')),
      page = pdf.addPage([400, 500])
    if (mode === 'nested-form') {
      const inner = await PDFDocument.create(),
        innerPage = inner.addPage([200, 250]),
        innerImage = await inner.embedPng(canvas.toBuffer('image/png'))
      innerPage.drawImage(innerImage, { x: 0, y: 0, width: 200, height: 250 })
      await inner.flush()
      const form = await pdf.embedPage(innerPage)
      page.drawPage(form, { x: 0, y: 0, xScale: 2, yScale: 2 })
    } else page.drawImage(image, { x: 0, y: 0, width: 400, height: 500 })
    page.drawText('Scanned original body.', { font, x: 40, y: 440, size: 12, opacity: 0 })
    if (mode === 'joined')
      pdf.addPage([400, 500]).drawText('Continued source.', { font, x: 40, y: 440, size: 12 })
    pdf.addPage([400, 500]).drawText('Independent source.', { font, x: 40, y: 440, size: 12 })
    const joined = mode === 'joined',
      independentPage = joined ? 3 : 2,
      output = await generate(
        pdf,
        [
          {
            source: joined ? 'Scanned original body. Continued source.' : 'Scanned original body.',
            translation: 'Translated scanned body.',
            fragments: [fragment(1, 0.08), ...(joined ? [fragment(2, 0.08)] : [])]
          },
          {
            source: 'Independent source.',
            translation: 'Independent translation.',
            fragments: [fragment(independentPage, 0.08)]
          }
        ],
        mode === 'explicit-region'
          ? { originalRegions: [{ pageNumber: 1, rect: { x: 0, y: 0, width: 1, height: 1 } }] }
          : {}
      )
    expect(output.layoutFailures).toEqual([
      expect.objectContaining({
        unitIndex: 0,
        code: 'unsupported-layout',
        pageNumbers: joined ? [1, 2] : [1]
      })
    ])
    expect(output.reflow!.originalPageNumbers).toEqual(joined ? [1, 2] : [1])
    const task = getDocument({ data: output.data.slice() })
    try {
      const parsed = await task.promise,
        first = await parsed.getPage(1),
        operators = await first.getOperatorList(),
        texts = []
      expect(parsed.numPages).toBe(independentPage)
      expect(operators.fnArray.filter((op) => op === OPS.paintImageXObject)).toHaveLength(1)
      for (let number = 1; number <= parsed.numPages; number++) {
        const content = await (await parsed.getPage(number)).getTextContent()
        texts.push(
          content.items
            .filter((item) => 'str' in item)
            .map((item) => item.str)
            .join(' ')
        )
      }
      expect(texts[0]).toContain('Scanned original body.')
      expect(texts.join(' ')).not.toContain('Translated scanned body.')
      expect(texts.at(-1)).toContain('Independent translation.')
      if (joined) expect(texts[1]).toContain('Continued source.')
    } finally {
      await task.destroy()
    }
  }
)

it('keeps an explicitly identified large figure separate from its translated caption', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    canvas = createCanvas(400, 440),
    context = canvas.getContext('2d')
  context.fillStyle = '#3380cc'
  context.fillRect(0, 0, 400, 440)
  const image = await pdf.embedPng(canvas.toBuffer('image/png')),
    page = pdf.addPage([400, 500])
  page.drawImage(image, { x: 0, y: 60, width: 400, height: 440 })
  page.drawText('Figure 1. Original caption.', { font, x: 40, y: 25, size: 12 })
  const output = await generate(
    pdf,
    [
      {
        source: 'Figure 1. Original caption.',
        translation: 'Figure 1. Translated caption.',
        fragments: [fragment(1, 0.92)]
      }
    ],
    { originalRegions: [{ pageNumber: 1, rect: { x: 0, y: 0, width: 1, height: 0.88 } }] }
  )
  expect(output.layoutFailures).toEqual([])
  expect(output.reflow!.originalPageNumbers).toEqual([])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      first = await parsed.getPage(1),
      operators = await first.getOperatorList(),
      content = await first.getTextContent()
    expect(parsed.numPages).toBe(1)
    expect(operators.fnArray.filter((op) => op === OPS.paintImageXObject)).toHaveLength(1)
    expect(
      content.items
        .filter((item) => 'str' in item)
        .map((item) => item.str)
        .join(' ')
    ).toContain('Figure 1. Translated caption.')
  } finally {
    await task.destroy()
  }
})

it('keeps the visible part of an off-page raster alongside translated text', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    canvas = createCanvas(400, 500),
    context = canvas.getContext('2d')
  context.fillStyle = '#3380cc'
  context.fillRect(0, 0, 400, 500)
  const image = await pdf.embedPng(canvas.toBuffer('image/png')),
    page = pdf.addPage([400, 500])
  page.drawImage(image, { x: -200, y: 0, width: 400, height: 500 })
  page.drawText('Source.', { font, x: 240, y: 440, size: 12 })
  const output = await generate(pdf, [
    {
      source: 'Source.',
      translation: 'Translated.',
      fragments: [{ pageNumber: 1, rect: { x: 0.6, y: 0.08, width: 0.2, height: 0.05 } }]
    }
  ])
  expect(output.layoutFailures).toEqual([])
  expect(output.reflow!.originalPageNumbers).toEqual([])
  const task = getDocument({ data: output.data.slice() })
  try {
    const parsed = await task.promise,
      first = await parsed.getPage(1),
      operators = await first.getOperatorList(),
      content = await first.getTextContent()
    expect(parsed.numPages).toBe(1)
    expect(operators.fnArray.filter((op) => op === OPS.paintImageXObject)).toHaveLength(1)
    expect(
      content.items
        .filter((item) => 'str' in item)
        .map((item) => item.str)
        .join(' ')
    ).toContain('Translated.')
  } finally {
    await task.destroy()
  }
})

it.each([false, true])(
  'keeps unequal-height table columns separate from translated prose (explicit regions=%s)',
  async (explicit) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([400, 500])
    // The right table overlaps the left table vertically, but their bounding
    // rectangle would also capture the unrelated red body text above the left table.
    page.drawRectangle({ x: 30, y: 60, width: 150, height: 100, color: rgb(0, 0, 1) })
    page.drawRectangle({ x: 220, y: 60, width: 150, height: 300, color: rgb(0, 1, 0) })
    page.drawText('Original body.', { font, x: 30, y: 300, size: 12, color: rgb(1, 0, 0) })
    const translation = '正文应全部排入译本，不因相邻图表而丢失。'.repeat(100)
    const output = await generate(
      pdf,
      [
        {
          source: 'Original body.',
          translation,
          fragments: [{ pageNumber: 1, rect: { x: 0.075, y: 0.37, width: 0.35, height: 0.04 } }]
        }
      ],
      explicit
        ? {
            originalRegions: [
              { pageNumber: 1, rect: { x: 0.075, y: 0.68, width: 0.375, height: 0.2 } },
              { pageNumber: 1, rect: { x: 0.55, y: 0.28, width: 0.375, height: 0.6 } }
            ]
          }
        : {}
    )
    expect(output.layoutFailures).toEqual([])
    expect(output.reflow!.originalPageNumbers).toEqual([])
    const task = getDocument({ data: output.data.slice() })
    try {
      const parsed = await task.promise,
        texts: string[] = []
      let images = 0,
        red = 0,
        blue = 0,
        green = 0
      for (let number = 1; number <= parsed.numPages; number++) {
        const current = await parsed.getPage(number),
          content = await current.getTextContent()
        texts.push(content.items.map((item) => ('str' in item ? item.str : '')).join(''))
        images += (await current.getOperatorList()).fnArray.filter(
          (op) => op === OPS.paintImageXObject
        ).length
        const viewport = current.getViewport({ scale: 1 }),
          canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height)),
          context = canvas.getContext('2d')
        await current.render({ canvasContext: context, viewport }).promise
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
        for (let at = 0; at < pixels.length; at += 4) {
          if (pixels[at] > 180 && pixels[at + 1] < 100 && pixels[at + 2] < 100) red++
          if (pixels[at] < 100 && pixels[at + 1] < 100 && pixels[at + 2] > 180) blue++
          if (pixels[at] < 100 && pixels[at + 1] > 180 && pixels[at + 2] < 100) green++
        }
      }
      expect(texts.join('').replace(/\s/gu, '')).toContain(translation)
      expect(blue).toBeGreaterThan(1000)
      expect(green).toBeGreaterThan(1000)
      expect(images).toBe(2)
      expect(red).toBe(0)
    } finally {
      await task.destroy()
    }
  }
)

it.each([
  'shading',
  'border',
  'decorative-path',
  'connected',
  'explicit-region',
  'nested-form',
  'merged',
  'label',
  'pixel-edge',
  'joined'
] as const)(
  'does not screenshot source prose with a vector background while retaining its translation (%s)',
  async (mode) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([400, 500])
    if (mode === 'merged') {
      // Disconnected same-row paths must stay separate from the body between them.
      for (const x of [10, 350])
        page.drawRectangle({ x, y: 400, width: 30, height: 70, color: rgb(0.8, 0.8, 0.8) })
    } else if (mode === 'connected') {
      // Each arm is safe; their bounding union would capture the body between them.
      page.drawRectangle({ x: 10, y: 350, width: 30, height: 120, color: rgb(0.8, 0.8, 0.8) })
      page.drawRectangle({ x: 10, y: 350, width: 350, height: 30, color: rgb(0.8, 0.8, 0.8) })
    } else if (mode === 'decorative-path') {
      page.drawSvgPath('M 30 0 C 120 15 260 15 370 0 L 340 70 L 60 70 Z', {
        y: 470,
        color: rgb(0.8, 0.8, 0.8)
      })
    } else if (mode === 'pixel-edge') {
      // The mathematical bounds stop short of the prose; raster rounding reaches it.
      page.drawRectangle({ x: 49.8, y: 400, width: 30, height: 70, color: rgb(0.8, 0.8, 0.8) })
    } else if (mode === 'label') {
      page.drawRectangle({ x: 10, y: 400, width: 65, height: 70, color: rgb(0.8, 0.8, 0.8) })
      page.drawText('Label', { font, x: 35, y: 405, size: 12 })
    } else if (mode === 'nested-form') {
      const inner = await PDFDocument.create(),
        innerPage = inner.addPage([200, 250])
      innerPage.drawRectangle({
        x: 15,
        y: 200,
        width: 170,
        height: 35,
        color: rgb(0.8, 0.8, 0.8)
      })
      await inner.flush()
      page.drawPage(await pdf.embedPage(innerPage), { x: 0, y: 0, xScale: 2, yScale: 2 })
    } else if (mode !== 'explicit-region') {
      page.drawRectangle({
        x: 30,
        y: 400,
        width: 340,
        height: 70,
        ...(mode === 'border'
          ? { borderColor: rgb(0, 0, 0), borderWidth: 1 }
          : { color: rgb(0.8, 0.8, 0.8) })
      })
    }
    const sourceBody = mode === 'pixel-edge' ? 'jOriginal callout body.' : 'Original callout body.'
    page.drawText(sourceBody, { font, x: 80, y: 440, size: 12, color: rgb(1, 0, 0) })
    const joined = mode === 'joined',
      independentPage = joined ? 3 : 2
    if (joined)
      pdf.addPage([400, 500]).drawText('Continued source.', { font, x: 40, y: 440, size: 12 })
    pdf.addPage([400, 500]).drawText('Independent source.', { font, x: 40, y: 440, size: 12 })
    const output = await generate(
      pdf,
      [
        {
          source: joined ? `${sourceBody} Continued source.` : sourceBody,
          translation: 'Translated callout body.',
          fragments: [
            { pageNumber: 1, rect: { x: 0.2, y: 0.08, width: 0.6, height: 0.05 } },
            ...(joined ? [fragment(2, 0.08)] : [])
          ]
        },
        ...(mode === 'label'
          ? [
              {
                source: 'Label',
                translation: 'Label',
                // Protruding label expands the crop into the body column.
                fragments: [
                  { pageNumber: 1, rect: { x: 0.0875, y: 0.17, width: 0.175, height: 0.03 } }
                ]
              }
            ]
          : []),
        {
          source: 'Independent source.',
          translation: 'Independent translation.',
          fragments: [fragment(independentPage, 0.08)]
        }
      ],
      mode === 'explicit-region'
        ? {
            originalRegions: [
              { pageNumber: 1, rect: { x: 0.075, y: 0.06, width: 0.85, height: 0.14 } }
            ]
          }
        : {}
    )
    expect(output.layoutFailures).toEqual([])
    expect(output.reflow!.originalPageNumbers).toEqual([])
    expect(
      output
        .reflow!.units.find((unit) => unit.unitIndex === 0)
        ?.fragments.map((f) => f.text)
        .join('')
    ).toBe('Translated callout body.')
    const task = getDocument({ data: output.data.slice() })
    try {
      const parsed = await task.promise,
        texts: string[] = []
      let red = 0
      for (let number = 1; number <= parsed.numPages; number++) {
        const current = await parsed.getPage(number),
          content = await current.getTextContent()
        const viewport = current.getViewport({ scale: 2 }),
          canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height)),
          context = canvas.getContext('2d')
        await current.render({ canvasContext: context, viewport }).promise
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
        for (let at = 0; at < pixels.length; at += 4)
          if (pixels[at] > 180 && pixels[at + 1] < 100 && pixels[at + 2] < 100) red++
        texts.push(
          content.items
            .filter((item) => 'str' in item)
            .map((item) => item.str)
            .join(' ')
        )
      }
      const text = texts.join(' ')
      expect(text.match(/Translated callout body\./gu)).toHaveLength(1)
      expect(text).toContain('Independent translation.')
      // Text extraction cannot see old prose embedded in a screenshot; inspect actual pixels.
      expect(red).toBe(0)
      expect(
        (await (await parsed.getPage(1)).getOperatorList()).fnArray.filter(
          (op) => op === OPS.paintImageXObject
        )
      ).toHaveLength(['merged', 'connected', 'label'].includes(mode) ? 2 : 0)
    } finally {
      await task.destroy()
    }
  }
)

it.each([false, true])(
  'reflows a separate vector figure and caption with full-page decoration=%s',
  async (background) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([400, 500])
    if (background)
      page.drawRectangle({ x: 0, y: 0, width: 400, height: 500, color: rgb(0.95, 0.95, 0.95) })
    page.drawRectangle({ x: 40, y: 200, width: 200, height: 150, color: rgb(0.2, 0.4, 0.6) })
    page.drawText('Figure 1. Original caption.', { font, x: 40, y: 150, size: 12 })
    const output = await generate(pdf, [
      {
        source: 'Figure 1. Original caption.',
        translation: 'Figure 1. Translated caption.',
        fragments: [fragment(1, 0.68)]
      }
    ])
    expect(output.layoutFailures).toEqual([])
    expect(output.reflow!.originalPageNumbers).toEqual([])
    const task = getDocument({ data: output.data.slice() })
    try {
      const parsed = await task.promise,
        first = await parsed.getPage(1),
        content = await first.getTextContent()
      expect(parsed.numPages).toBe(1)
      expect(
        (await first.getOperatorList()).fnArray.filter((op) => op === OPS.paintImageXObject)
      ).toHaveLength(1)
      expect(
        content.items
          .filter((item) => 'str' in item)
          .map((item) => item.str)
          .join(' ')
      ).toContain('Figure 1. Translated caption.')
    } finally {
      await task.destroy()
    }
  }
)

it.each(['table', 'figure'] as const)(
  'preserves a verified %s and its original labels when a decorative background also covers prose',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([400, 500])
    page.drawRectangle({ x: 20, y: 60, width: 360, height: 410, color: rgb(0.8, 0.8, 0.8) })
    page.drawRectangle({ x: 40, y: 100, width: 140, height: 100, color: rgb(0, 0, 1) })
    page.drawText('Internal label', { font, x: 50, y: 140, size: 12, color: rgb(0, 1, 0) })
    page.drawText('Original body.', { font, x: 40, y: 440, size: 12, color: rgb(1, 0, 0) })
    const caption = `${kind === 'table' ? 'Table' : 'Figure'} 1. Original caption.`
    page.drawText(caption, { font, x: 40, y: 70, size: 12, color: rgb(1, 0, 0) })
    const output = await generate(
      pdf,
      [
        {
          source: 'Original body.',
          translation: 'Translated body.',
          kind: 'text',
          fragments: [fragment(1, 0.08)]
        },
        {
          source: 'Internal label',
          translation: 'Internal label',
          kind: 'visual',
          fragments: [{ pageNumber: 1, rect: { x: 0.125, y: 0.69, width: 0.2, height: 0.04 } }]
        },
        {
          source: caption,
          translation: 'Translated caption.',
          kind: 'text',
          fragments: [fragment(1, 0.83)]
        }
      ],
      { originalRegions: [{ pageNumber: 1, rect: { x: 0.1, y: 0.6, width: 0.35, height: 0.2 } }] }
    )
    expect(output.layoutFailures).toEqual([])
    expect(output.reflow!.originalPageNumbers).toEqual([])
    const task = getDocument({ data: output.data.slice() })
    try {
      const parsed = await task.promise
      let red = 0,
        blue = 0,
        green = 0,
        images = 0,
        text = ''
      for (let number = 1; number <= parsed.numPages; number++) {
        const current = await parsed.getPage(number),
          content = await current.getTextContent(),
          viewport = current.getViewport({ scale: 2 }),
          canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height)),
          context = canvas.getContext('2d')
        text += content.items.map((item) => ('str' in item ? item.str : '')).join(' ')
        images += (await current.getOperatorList()).fnArray.filter(
          (op) => op === OPS.paintImageXObject
        ).length
        await current.render({ canvasContext: context, viewport }).promise
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
        for (let at = 0; at < pixels.length; at += 4) {
          if (pixels[at] > 180 && pixels[at + 1] < 100 && pixels[at + 2] < 100) red++
          if (pixels[at] < 100 && pixels[at + 1] < 100 && pixels[at + 2] > 180) blue++
          if (pixels[at] < 100 && pixels[at + 1] > 180 && pixels[at + 2] < 100) green++
        }
      }
      expect(text.match(/Translated body\./gu)).toHaveLength(1)
      expect(text.match(/Translated caption\./gu)).toHaveLength(1)
      expect(images).toBe(1)
      expect(red).toBe(0)
      expect(blue).toBeGreaterThan(1000)
      expect(green).toBeGreaterThan(20)
    } finally {
      await task.destroy()
    }
  }
)

it.each(['margin', 'axis', 'nested-axis'])(
  'keeps a complete original rotated %s label while independently reflowing body text',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([400, 500])
    page.drawText('Independent body paragraph.', { font, size: 12, x: 60, y: 440 })
    if (kind === 'nested-axis') {
      const graphic = await PDFDocument.create(),
        labelFont = await graphic.embedFont(StandardFonts.Helvetica),
        chart = graphic.addPage([160, 220])
      chart.drawRectangle({ x: 20, y: 20, width: 100, height: 150, borderWidth: 1 })
      chart.drawText('Measured response', {
        font: labelFont,
        size: 10,
        x: 14,
        y: 30,
        rotate: degrees(90),
        color: rgb(0, 1, 0)
      })
      const embedded = await pdf.embedPage(chart)
      page.drawPage(embedded, { x: 90, y: 100 })
    } else {
      page.drawText('Measured response', {
        font,
        size: 10,
        x: kind === 'margin' ? 15 : 100,
        y: 100,
        rotate: degrees(90),
        color: rgb(0, 1, 0)
      })
      if (kind === 'axis')
        page.drawRectangle({ x: 110, y: 90, width: 130, height: 180, borderWidth: 1 })
    }
    const output = await generate(pdf, [
      {
        source: 'Independent body paragraph.',
        translation: '独立的正文段落。',
        fragments: [
          { pageNumber: 1, rect: { x: 58 / 400, y: 44 / 500, width: 260 / 400, height: 28 / 500 } }
        ]
      }
    ])
    expect(output.layoutFailures).toEqual([])
    expect(output.reflow?.originalPageNumbers ?? []).toEqual([])
    const task = getDocument({ data: output.data.slice() })
    try {
      const document = await task.promise
      let text = '',
        pictures = 0,
        green = 0
      for (let number = 1; number <= document.numPages; number++) {
        const result = await document.getPage(number)
        text += (await result.getTextContent()).items
          .map((item) => ('str' in item ? item.str : ''))
          .join('')
        pictures += (await result.getOperatorList()).fnArray.filter(
          (op) => op === OPS.paintImageXObject
        ).length
        const viewport = result.getViewport({ scale: 2 }),
          canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height)),
          context = canvas.getContext('2d')
        await result.render({ canvasContext: context, viewport }).promise
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
        for (let at = 0; at < pixels.length; at += 4)
          if (pixels[at] < 100 && pixels[at + 1] > 180 && pixels[at + 2] < 100) green++
      }
      expect(text).toContain('独立的正文段落。')
      // The unsupported glyphs stay in an original crop, rather than vanish
      // when unrelated translated prose makes the page eligible for reflow.
      expect(pictures).toBeGreaterThan(0)
      expect(green).toBeGreaterThan(20)
    } finally {
      await task.destroy()
    }
  }
)

it('retains a page when a rotated native object intersects a translated source fragment', async () => {
  const pdf = await PDFDocument.create(),
    font = await pdf.embedFont(StandardFonts.Helvetica),
    page = pdf.addPage([400, 500])
  page.drawText('Original body.', { font, size: 12, x: 50, y: 430 })
  page.drawText('Rotated content', { font, size: 10, x: 60, y: 330, rotate: degrees(90) })
  const output = await generate(pdf, [
    {
      source: 'Original body.',
      translation: '译文正文。',
      fragments: [
        { pageNumber: 1, rect: { x: 45 / 400, y: 45 / 500, width: 200 / 400, height: 130 / 500 } }
      ]
    }
  ])
  expect(output.layoutFailures).toContainEqual(
    expect.objectContaining({ unitIndex: 0, code: 'unsupported-layout' })
  )
  expect(output.reflow?.originalPageNumbers).toEqual([1])
})

it.each(['intersecting-native-text', 'too-small-crop', 'borderline-crop'])(
  'retains unsupported directions when the original crop cannot be proved complete: %s',
  async (kind) => {
    const pdf = await PDFDocument.create(),
      font = await pdf.embedFont(StandardFonts.Helvetica),
      page = pdf.addPage([400, 500])
    page.drawText('Independent body.', { font, size: 12, x: 50, y: 440 })
    page.drawText('Rotated label', {
      font,
      size: kind === 'too-small-crop' ? 1 : kind === 'borderline-crop' ? 2.5 : 10,
      x: 100,
      y: 180,
      rotate: degrees(90)
    })
    if (kind === 'intersecting-native-text')
      page.drawText('Independent horizontal label.', { font, size: 10, x: 50, y: 210 })
    const output = await generate(pdf, [
      {
        source: 'Independent body.',
        translation: '独立正文。',
        fragments: [
          { pageNumber: 1, rect: { x: 48 / 400, y: 45 / 500, width: 240 / 400, height: 25 / 500 } }
        ]
      }
    ])
    expect(output.layoutFailures).toContainEqual(
      expect.objectContaining({ unitIndex: 0, code: 'unsupported-layout' })
    )
    expect(output.reflow?.originalPageNumbers).toEqual([1])
  }
)
