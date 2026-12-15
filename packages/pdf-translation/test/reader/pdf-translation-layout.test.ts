import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from '../paths.js'
import { readPdfTranslationCases } from '../fixtures/read-cases'
/* eslint-disable @typescript-eslint/explicit-function-return-type -- infer synthetic fixture helpers */
import { expect, it as test } from 'vitest'
import assert from 'node:assert/strict'
import { groupPdfTranslationPages as extractDocument } from '../../src/reader/layout/layout.js'
import {
  type LayoutUnit,
  type PdfLayoutPage,
  type PdfLayoutTextItem
} from '../../src/reader/layout/types.js'

function interveningBulletPage(scale = 1): PdfLayoutPage {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width: width * scale,
    height: 10 * scale,
    transform: [10 * scale, 0, 0, 10 * scale, x * scale, y * scale],
    fontName,
    fontAscent: 0,
    fontDescent: 0,
    fontVertical: false,
    hasEOL
  })
  const items = [
    item('−', 50, 300, 8, 'Marker', false),
    item(
      'Please keep the preceding instruction with its final word on the following printed line before reading the next instruction',
      61.5,
      300,
      500
    ),
    item('ending.', 53.5, 291.2, 39, 'Body', false),
    item('−', 50, 281.6, 8, 'Marker', false),
    item(
      'This independent instruction must stay after the preceding instruction and its terminal word.',
      61.5,
      281.6,
      435
    )
  ]
  return { page: 1, width: 700 * scale, height: 800 * scale, rotation: 0, items }
}

test.each([false, true])('separates an aligned native title and byline (%s)', (shifted) => {
  const title = 'Measurements of seasonal changes in the eastern basin',
    byline = 'Lina Sample, Coastal Institute, East Harbor and OCL (LS)'
  const item = (
    str: string,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = !str
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: str ? 10 : 0,
    transform: [10, 0, 0, 10, 65, y],
    fontName,
    fontAscent: 0.82,
    fontDescent: -0.22,
    fontVertical: false,
    hasEOL
  })
  const abstractY = shifted ? 672 : 678,
    paragraph = 'We compare several measurements from independent sensors in the same coastal area.'
  const { units } = extractDocument({
    pages: [
      {
        page: 1,
        width: 600,
        height: 800,
        rotation: 0,
        items: [
          item(title, 720, 342, 'Heading'),
          item('', 706, 0),
          item(byline, 706, 376),
          item('', abstractY, 0, 'Heading'),
          item('Abstract', abstractY, 40, 'Heading'),
          item('', abstractY - 14, 0),
          item(paragraph, abstractY - 14, 465, 'Body', true),
          item(
            'Repeated readings corroborate the variation over the entire observation window.',
            abstractY - 28,
            460,
            'Body',
            true
          )
        ]
      }
    ],
    pageCount: 1
  })
  const owner = units.find((unit) => unit.items.includes('1:0'))
  expect(owner?.source).toBe(shifted ? title + ' ' + byline : title)
  expect(units.find((unit) => unit.items.includes('1:2'))?.source).toBe(
    shifted ? title + ' ' + byline : byline
  )
  if (!shifted) {
    expect(owner?.sourceOnly).toBeUndefined()
    expect(units.find((unit) => unit.items.includes('1:2'))?.sourceOnly).toBeUndefined()
    expect(units.find((unit) => unit.items.includes('1:2'))?.fragments[0].rect.y).toBeGreaterThan(
      owner!.fragments[0].rect.bottom
    )
  }
})

test.each(['complete', 'missing abstract evidence', 'shifted byline'] as const)(
  'keeps a centered of-phrase with its title and leaves the numbered authors separate (%s)',
  (shape) => {
    const head = 'ESTIMATING CHANGE WITH ADAPTIVE FILTERS'
    const tail = 'OF RECORDED SIGNALS UNDER VARYING CONDITIONS'
    const abstract =
      shape === 'missing abstract evidence'
        ? 'ABSTRACT. Independent measurements are sampled across each fixed observation period.'
        : 'ABSTRACT. A recorded signal is compared with an adaptive filter across several trials.'
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      size = 10,
      fontName = 'Body',
      hasEOL = !str
    ): PdfLayoutTextItem => ({
      str,
      width,
      height: str ? size : 0,
      transform: [size, 0, 0, size, x, y],
      fontName,
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false,
      dir: 'ltr',
      hasEOL
    })
    const shifted = shape === 'shifted byline' ? 12 : 0
    const items = [
      row(head, 151, 710, 298, 11, 'Title', true),
      row(tail, 189, 696, 222, 11, 'Title'),
      row('', 148, 666, 0, 9),
      row('MAYA SAMPLE', 148, 666, 75, 9),
      row('1', 223, 669.4, 4, 6.5, 'Index'),
      row(', ROBIN EXAMPLE', 227, 666, 106, 9),
      row('2', 333, 669.4, 4, 6.5, 'Index'),
      row(', ANDY SAMPLE', 337, 666, 108, 9),
      row('3', 445, 669.4, 4, 6.5, 'Index'),
      row(',', 449, 666, 3, 9, 'Body', true),
      row('AND LINA SAMPLE', 239 + shifted, 655, 113, 9),
      row('2', 352 + shifted, 658.4, 4, 6.5, 'Index'),
      row(',', 356 + shifted, 658.4, 1, 6.5, 'Index'),
      row('3', 357 + shifted, 658.4, 4, 6.5, 'Index'),
      row('', 110, 625, 0, 9),
      row(abstract, 110, 625, 395, 9, 'Body', true),
      row(
        'Additional trials compare changes in the baseline over the entire observation window.',
        101,
        614,
        397,
        9,
        'Body',
        true
      ),
      row('1. INTRODUCTION', 242, 578, 116, 11, 'Title', true),
      row(
        'Independent body prose remains eligible for translation.',
        100,
        550,
        350,
        11,
        'Body',
        true
      )
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }],
      pageCount: 1
    })
    const title = units.find((unit) => unit.items.includes('1:0'))
    const joined = shape === 'complete'
    expect(title).toMatchObject({
      source: joined ? head + ' ' + tail : head,
      items: joined ? ['1:0', '1:1'] : ['1:0']
    })
    expect(title?.fragments).toHaveLength(joined ? 2 : 1)
    expect(units.find((unit) => unit.items.includes('1:3'))?.source).toMatch(/^MAYA SAMPLE/)
    expect(units.find((unit) => unit.items.includes('1:10'))?.source).toMatch(/^AND LINA SAMPLE/)
    expect(units.find((unit) => unit.items.includes('1:15'))?.source).toMatch(/^ABSTRACT\./)
  }
)

test.each([true, false])(
  'joins a short title tail on a shifted text axis (with abstract witness=%s)',
  (witness) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName: string,
      height = 12,
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      hasEOL,
      fontName,
      transform: [height, 0, 0, height, x, y],
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false
    })
    const title = 'Recording seasonal changes in the eastern shore by repeated surface',
      tail = 'sampling'
    const { units } = extractDocument({
      pages: [
        {
          page: 1,
          width: 600,
          height: 800,
          rotation: 0,
          items: [
            row('.', 55, 752, 3, 'Body', 10),
            row(title, 54, 700, 512, 'Title', 12, true),
            row(tail, 281, 686, 58, 'Title'),
            row('', 225, 662, 0, 'Body', 0, true),
            row('A. Reader', 225, 662, 55, 'Body', 10),
            row('1', 280, 665.6, 4, 'Script', 7),
            row('and B. Writer', 287, 662, 104, 'Body', 10),
            row('2', 391, 665.6, 4, 'Script', 7),
            row('Coastal Field Station', 262, 651, 96, 'Italic', 9, true),
            row(
              witness
                ? 'Our archive includes several seasons (repeated surface sampling).'
                : 'Our archive includes several seasons (daily aerial observations).',
              110,
              550,
              400,
              'Abstract',
              9,
              true
            )
          ]
        }
      ]
    })
    expect(units.find((unit) => unit.items.includes('1:1'))?.source).toBe(
      witness ? title + ' ' + tail : title
    )
    expect(units.find((unit) => unit.items.includes('1:2'))?.source).toBe(
      witness ? title + ' ' + tail : tail
    )
  }
)

test('preserves a caption whose PDF contains duplicate figure label streams', () => {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName: string,
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    transform: [10, 0, 0, 10, x, y],
    fontName,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  const page: PdfLayoutPage = {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      item('Figure 1.', 90, 400, 30, 'HiddenCaption'),
      item('Figure 1.', 60, 400.5, 36, 'Caption'),
      item('Hidden caption text.', 90, 388, 120, 'HiddenCaption', true),
      item('Visible caption text.', 60, 388.5, 140, 'Caption', true),
      item(
        'This ordinary paragraph remains independently available for translation.',
        60,
        300,
        360,
        'Body',
        true
      ),
      item(
        'This adjacent column paragraph remains independently available for translation.',
        300,
        388,
        240,
        'Body',
        true
      )
    ]
  }

  const result = extractDocument({ pages: [page] }),
    caption = result.units.find((unit) => unit.source.includes('Figure 1.'))
  expect(caption?.sourceOnly).toBe(true)
  expect(
    result.units.find((unit) => unit.source.startsWith('This ordinary paragraph'))?.sourceOnly
  ).not.toBe(true)
  expect(
    result.units.find((unit) => unit.source.startsWith('This adjacent column paragraph'))
      ?.sourceOnly
  ).not.toBe(true)

  const sameFontPage = structuredClone(page)
  sameFontPage.items = [
    sameFontPage.items[2],
    sameFontPage.items[0],
    sameFontPage.items[1],
    sameFontPage.items[3],
    ...sameFontPage.items.slice(4),
    item('Nearby same-column prose one.', 60, 376, 150, 'Body'),
    item('Nearby same-column prose two.', 220, 376, 150, 'Body', true)
  ]
  for (const entry of sameFontPage.items.slice(0, 4)) entry.fontName = 'Caption'
  const sameFontResult = extractDocument({ pages: [sameFontPage] })
  expect(sameFontResult.units.find((unit) => unit.source.includes('Figure 1.'))?.sourceOnly).toBe(
    true
  )
  expect(
    sameFontResult.units.find((unit) => unit.source.startsWith('Nearby same-column prose'))
      ?.sourceOnly
  ).not.toBe(true)

  const referencePage = structuredClone(page)
  referencePage.items[0].str = 'Figure 2.'
  referencePage.items[1].str = 'Figure 2.'
  referencePage.items[2].str = 'shows the measured result.'
  referencePage.items[3].str = 'shows the measured result.'
  const referenceResult = extractDocument({ pages: [referencePage] })
  expect(
    referenceResult.units.find((unit) => unit.source.includes('Figure 2.'))?.sourceOnly
  ).not.toBe(true)
})

test.each([0.5, 1, 2])(
  'a complete native terminal row remains in its ordinary bullet sentence: %s',
  (scale) => {
    const page = interveningBulletPage(scale),
      before = structuredClone(page),
      result = extractDocument({ pages: [page] })
    expect(result.units.map((unit) => unit.items)).toEqual([
      ['1:0', '1:1', '1:2'],
      ['1:3', '1:4']
    ])
    expect(result.units.every((unit) => !unit.sourceOnly && !unit.preserve)).toBe(true)
    expect(result.units[0].risks).not.toContain('possible-continuation')
    expect(result.units.flatMap((unit) => unit.originalStrings)).toEqual(
      page.items.map((item) => item.str)
    )
    expect(page).toEqual(before)
  }
)

test.each([
  'missing peer',
  'different peer marker',
  'foreign tail font',
  'foreign native row',
  'unequal pitch'
])('requires a complete repeated native bullet packet: %s', (fault) => {
  const page = interveningBulletPage()
  if (fault === 'missing peer') page.items.splice(3)
  if (fault === 'different peer marker') page.items[3].str = '•'
  if (fault === 'foreign tail font') page.items[2].fontName = 'Foreign'
  if (fault === 'foreign native row')
    page.items.splice(3, 0, {
      ...page.items[2],
      str: 'Independent row.',
      transform: [10, 0, 0, 10, 600, 286],
      width: 80
    })
  if (fault === 'unequal pitch') for (const n of [3, 4]) page.items[n].transform[5] -= 4
  const result = extractDocument({ pages: [page] }),
    owner = result.units.find((u) => u.items.includes('1:0'))!
  expect(owner.items).not.toContain('1:2')
  const keys = result.units.flatMap((u) => u.items)
  expect(new Set(keys).size).toBe(keys.length)
  expect(keys.toSorted()).toEqual(page.items.map((_, n) => `1:${n}`).toSorted())
})

function protectedHangingPage(scale = 1): PdfLayoutPage {
  const part = (str: string, x: number, y: number, width: number, font = 10) => ({
    str,
    dir: 'ltr',
    width: width * scale,
    height: font * scale,
    transform: [font * scale, 0, 0, font * scale, x * scale, y * scale],
    fontName: font === 10 ? 'Body' : 'Heading',
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL: true
  })
  return {
    page: 1,
    width: 700 * scale,
    height: 800 * scale,
    rotation: 0,
    items: [
      part('References', 50, 340, 70, 14),
      part(
        'Alpha, A. The first complete study describes several useful measurements.',
        50,
        300,
        400
      ),
      part('Journal of Independent Results, pages one through seven.', 86, 288, 280),
      part(
        'Beta, B. The second complete study explains a different set of measurements.',
        50,
        276,
        400
      ),
      part('Proceedings of Example Research, volume two.', 86, 264, 260),
      part(
        'Gamma, C. A third complete record has independent text and measurement descriptions.',
        50,
        252,
        400
      ),
      part('Independent published results with complete concluding metadata.', 86, 240, 280)
    ]
  }
}

test.each([0.5, 1, 2])(
  'already protected native references retain complete hanging record order: %s',
  (scale) => {
    const page = protectedHangingPage(scale),
      before = structuredClone(page),
      result = extractDocument({ pages: [page] })
    expect(result.units.every((unit) => unit.sourceOnly && unit.preserve === 'reference')).toBe(
      true
    )
    expect(result.units.flatMap((unit) => unit.items)).toEqual(page.items.map((_, i) => `1:${i}`))
    for (const n of [1, 3, 5])
      expect(result.units.find((unit) => unit.items.includes(`1:${n}`))?.items).toEqual([
        `1:${n}`,
        `1:${n + 1}`
      ])
    expect(page).toEqual(before)
  }
)

function continuedHangingPages(): PdfLayoutPage[] {
  const first = protectedHangingPage(),
    second = protectedHangingPage()
  second.page = 2
  second.items.shift()
  const prefix = {
    ...second.items[1],
    str: 'remaining-resource (accessed 1.1.26).',
    width: 180,
    transform: [10, 0, 0, 10, 86, 312]
  }
  second.items.unshift(
    {
      ...prefix,
      str: 'https://example.org/complete-native-reference/',
      width: 440,
      transform: [10, 0, 0, 10, 86, 324]
    },
    prefix
  )
  return [first, second]
}

test('extends a complete protected reference packet while preserving its leading owner', () => {
  const pages = continuedHangingPages(),
    saved = structuredClone(pages),
    result = extractDocument({ pages })
  expect(result.units.find((u) => u.items.includes('2:0'))?.items).toEqual(['2:0', '2:1'])
  for (const n of [2, 4, 6])
    expect(result.units.find((u) => u.items.includes('2:' + n))?.items).toEqual([
      '2:' + n,
      '2:' + (n + 1)
    ])
  expect(result.units.every((u) => u.sourceOnly && u.preserve === 'reference')).toBe(true)
  expect(result.units.flatMap((u) => u.items)).toEqual(
    pages.flatMap((p) => p.items.map((_, i) => p.page + ':' + i))
  )
  expect(pages).toEqual(saved)
})

test('a previously ordered reference page still certifies its adjacent continuation', () => {
  const pages = continuedHangingPages(),
    first = pages[0],
    added: PdfLayoutTextItem[] = [first.items[0]]
  for (let n = 0; n < 3; n++) {
    const head = structuredClone(first.items[1 + n * 2]),
      tail = structuredClone(first.items[2 + n * 2])
    head.transform[5] = 300 - n * 36
    tail.transform[5] = 288 - n * 36
    added.push(head, tail, {
      ...tail,
      str: 'Complete independent terminal metadata.',
      transform: [10, 0, 0, 10, 86, 276 - n * 36],
      width: 160
    })
  }
  first.items = added
  const result = extractDocument({ pages })
  expect(
    result.units
      .filter((u) => u.items.some((k) => k.startsWith('1:')))
      .every((u) => !u.id.includes('-native-'))
  ).toBe(true)
  for (const n of [2, 4, 6])
    expect(result.units.find((u) => u.items.includes('2:' + n))?.items).toEqual([
      '2:' + n,
      '2:' + (n + 1)
    ])
})

test.each([
  'previous missing proof',
  'changed font',
  'changed anchor',
  'mixed prefix owner',
  'nonreference tail'
])('rejects an incomplete continued reference packet: %s', (fault) => {
  const pages = continuedHangingPages()
  if (fault === 'previous missing proof') pages[0].items[4].transform[4] = 92
  if (fault === 'changed font') for (const item of pages[1].items) item.fontName = 'Other'
  if (fault === 'changed anchor') for (const item of pages[1].items) item.transform[4] += 1
  if (fault === 'mixed prefix owner') {
    pages[1].items[0].width = 280
    pages[1].items[1].width = 280
  }
  if (fault === 'nonreference tail')
    pages[1].items.push({
      ...pages[1].items[2],
      str: 'Appendix',
      height: 14,
      fontName: 'Heading',
      transform: [14, 0, 0, 14, 50, 200],
      width: 70
    })
  const saved = structuredClone(pages),
    result = extractDocument({ pages })
  expect(result.units.find((u) => u.items.includes('2:2'))?.items).not.toContain('2:3')
  expect(
    result.units
      .filter((u) => u.items.some((k) => k.startsWith('2:')))
      .every((u) => !u.id.includes('-native-'))
  ).toBe(true)
  expect(pages).toEqual(saved)
  const keys = result.units.flatMap((u) => u.items)
  expect(new Set(keys).size).toBe(keys.length)
})

function continuedPagesWithOutsideOwner(): PdfLayoutPage[] {
  const pages = continuedHangingPages()
  for (const page of pages)
    page.items.unshift({
      ...page.items[1],
      str: 'Unchanged outer note',
      width: 100,
      transform: [10, 0, 0, 10, 280, 40]
    })
  return pages
}

test('retains an exact earlier-painted outside owner across the reference continuation', () => {
  const pages = continuedPagesWithOutsideOwner(),
    saved = structuredClone(pages),
    result = extractDocument({ pages })
  for (const n of [3, 5, 7])
    expect(result.units.find((u) => u.items.includes('2:' + n))?.items).toEqual([
      '2:' + n,
      '2:' + (n + 1)
    ])
  expect(result.units.find((u) => u.items.includes('2:0'))?.items).toEqual(['2:0'])
  expect(result.units.find((u) => u.items.includes('2:1'))?.items).toEqual(['2:1', '2:2'])
  expect(result.units.every((u) => u.sourceOnly && u.preserve === 'reference')).toBe(true)
  expect(pages).toEqual(saved)
})

test.each(['font', 'overlap', 'mixed owner', 'late paint'])(
  'requires complete disjoint inherited outside-owner evidence: %s',
  (fault) => {
    const pages = continuedPagesWithOutsideOwner(),
      item = pages[1].items[0]
    if (fault === 'font') item.fontName = 'Other'
    if (fault === 'overlap')
      for (const page of pages) page.items[0].transform = [10, 0, 0, 10, 86, 288]
    if (fault === 'mixed owner')
      pages[1].items.push({
        ...item,
        str: 'Further outside text',
        transform: [10, 0, 0, 10, 280, 28]
      })
    if (fault === 'late paint') pages[1].items.push(pages[1].items.shift()!)
    const result = extractDocument({ pages })
    expect(
      result.units
        .filter((u) => u.items.some((k) => k.startsWith('2:')))
        .every((u) => !u.id.includes('-native-'))
    ).toBe(true)
    const keys = result.units.flatMap((u) => u.items)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys.toSorted()).toEqual(
      pages.flatMap((p) => p.items.map((_, n) => p.page + ':' + n)).toSorted()
    )
  }
)

test.each([
  'https://example.org/reference?language=en&part=2',
  'Published title | independent complete reference metadata.'
])('keeps literal URL parameters and textual separators in protected records: %s', (text) => {
  const pages = continuedPagesWithOutsideOwner()
  pages[1].items[4].str = text
  const result = extractDocument({ pages })
  expect(result.units.find((u) => u.items.includes('2:3'))?.items).toEqual(['2:3', '2:4'])
  expect(result.units.find((u) => u.items.includes('2:4'))?.originalStrings).toContain(text)
  expect(result.units.every((u) => u.sourceOnly && u.preserve === 'reference')).toBe(true)
})
test.each(['https://?language=en', 'https://example.org/x?language=en x = y', 'x|y'])(
  'rejects unresolved symbolic reference rows even beside URLs: %s',
  (text) => {
    const pages = continuedPagesWithOutsideOwner()
    pages[1].items[4].str = text
    const result = extractDocument({ pages })
    expect(
      result.units
        .filter((u) => u.items.some((k) => k.startsWith('2:')))
        .every((u) => !u.id.includes('-native-'))
    ).toBe(true)
  }
)

test('protected hanging references retain complete numeric terminal metadata', () => {
  const page = protectedHangingPage()
  page.items[2].str = '46(6/7), 550–559.'
  const result = extractDocument({ pages: [page] })
  expect(result.units.find((u) => u.items.includes('1:1'))?.items).toEqual(['1:1', '1:2'])
  expect(result.units.every((u) => u.sourceOnly && u.preserve === 'reference')).toBe(true)
})

test.each([
  'unprotected prose',
  'third indent',
  'unknown font',
  'rotated row',
  'duplicate ink',
  'native row inversion',
  'foreign before heading',
  'no repeated packet'
])('keeps an unproved reference packet unchanged: %s', (fault) => {
  const page = protectedHangingPage()
  if (fault === 'unprotected prose') page.items[0].str = 'Sources'
  if (fault === 'third indent') page.items[4].transform[4] = 92
  if (fault === 'unknown font') delete page.items[2].fontName
  if (fault === 'rotated row') page.items[2].transform[1] = 1
  if (fault === 'duplicate ink') page.items.splice(3, 0, structuredClone(page.items[2]))
  if (fault === 'native row inversion')
    [page.items[2], page.items[3]] = [page.items[3], page.items[2]]
  if (fault === 'foreign before heading')
    page.items.unshift({
      ...page.items[2],
      str: 'Independent native note.',
      transform: [10, 0, 0, 10, 60, 270],
      width: 130
    })
  if (fault === 'no repeated packet') page.items.splice(5)
  const first = page.items.findIndex((i) => i.str.startsWith('Alpha,')),
    tail = page.items.findIndex((i) => i.str.startsWith('Journal of')),
    before = structuredClone(page),
    result = extractDocument({ pages: [page] })
  expect(result.units.find((u) => u.items.includes(`1:${first}`))?.items).not.toContain(`1:${tail}`)
  expect(page).toEqual(before)
  const keys = result.units.flatMap((u) => u.items)
  expect(new Set(keys).size).toBe(keys.length)
})

test.each(['foreign font', 'unknown font', 'other column', 'native interruption'])(
  'does not infer a prose boundary from an unproved intervening row: %s',
  (fault) => {
    const page = interveningBulletPage()
    if (fault === 'foreign font') page.items[2].fontName = 'Independent'
    if (fault === 'unknown font') delete page.items[2].fontName
    if (fault === 'other column') {
      page.items[2].transform[4] = 600
      page.items[2].width = 50
    }
    if (fault === 'native interruption')
      page.items.splice(3, 0, {
        ...page.items[2],
        str: 'An independent native record outside the local row.',
        transform: [10, 0, 0, 10, 50, 600]
      })
    const before = structuredClone(page),
      result = extractDocument({ pages: [page] }),
      owner = result.units.find((unit) => unit.items.includes('1:0'))
    expect(owner?.items).toContain(fault === 'native interruption' ? '1:4' : '1:3')
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      page.items.map((_, index) => `1:${index}`).sort()
    )
    expect(page).toEqual(before)
  }
)

function pairedHeadingPage(): PdfLayoutPage {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName: string,
    size = 10,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: size,
    transform: [size, 0, 0, size, x, y],
    fontName,
    fontAscent: 0.7,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      item('Procedure One: Initial Survey', 50, 600, 180, 'Heading', 10, false),
      item('ALPHA', 500, 600, 30, 'Label'),
      item(
        'The first procedure contains ordinary explanatory prose across the complete text area.',
        50,
        580,
        420,
        'Body',
        9.5
      ),
      item('Procedure Two: Final Survey', 50, 480, 180, 'Heading', 10, false),
      item('BETA', 505, 480, 25, 'Label'),
      item(
        'The second procedure also contains independent explanatory prose in the same text area.',
        50,
        460,
        420,
        'Body',
        9.5
      )
    ]
  }
}

test.each([0.5, 1, 2])(
  'keeps complete native paired heading labels ahead of their body: %s',
  (scale) => {
    const page = pairedHeadingPage()
    page.width *= scale
    page.height *= scale
    for (const item of page.items) {
      item.width *= scale
      item.height *= scale
      item.transform = item.transform.map((value) => value * scale)
    }
    const before = structuredClone(page),
      result = extractDocument({ pages: [page] })
    expect(result.units.flatMap((unit) => unit.items)).toEqual(
      page.items.map((_, index) => `1:${index}`)
    )
    expect(result.units.every((unit) => !unit.sourceOnly)).toBe(true)
    expect(result.units).toHaveLength(6)
    expect(page).toEqual(before)
  }
)

test.each(['baseline drift', 'foreign font', 'small label', 'extra native item', 'right body'])(
  'keeps independent column order without complete paired heading evidence: %s',
  (fault) => {
    const page = pairedHeadingPage()
    if (fault === 'baseline drift') page.items[1].transform[5] += 2
    if (fault === 'foreign font') page.items[4].fontName = 'Independent'
    if (fault === 'small label') {
      page.items[1].height = 7
      page.items[1].transform[0] = page.items[1].transform[3] = 7
    }
    if (fault === 'extra native item')
      page.items.splice(1, 0, {
        ...page.items[0],
        str: 'Unowned',
        width: 40,
        transform: [10, 0, 0, 10, 300, 600]
      })
    if (fault === 'right body')
      page.items.splice(2, 0, {
        ...page.items[2],
        str: 'Independent right column body.',
        width: 70,
        transform: [9.5, 0, 0, 9.5, 500, 580]
      })
    const before = structuredClone(page),
      result = extractDocument({ pages: [page] }),
      ordered = result.units.flatMap((unit) => unit.originalStrings)
    expect(ordered.indexOf('ALPHA')).toBeGreaterThan(
      ordered.indexOf(
        'The first procedure contains ordinary explanatory prose across the complete text area.'
      )
    )
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      page.items.map((_, index) => `1:${index}`).sort()
    )
    expect(page).toEqual(before)
  }
)

function extensibleFunctionPage(fault: string): PdfLayoutPage {
  const native = (
    str: string,
    x: number,
    y: number,
    width: number,
    font = 'Body',
    size = 10
  ): PdfLayoutTextItem => ({
    str,
    width,
    height: size,
    dir: 'ltr',
    fontName: font,
    fontAscent: font === 'Extension' ? 0.04 : 0.7,
    fontDescent: font === 'Extension' ? -0.6 : -0.2,
    fontVertical: false,
    transform: [size, 0, 0, size, x, y],
    hasEOL: false
  })
  const items = [
    native('', 100, 180, 7, 'Extension'),
    native('', 100, 162, 7, 'Extension'),
    native('exp', 107, 160, 15),
    native('', 122, 180, 9, 'Extension'),
    native(' ', 122, 162, 14, 'Extension'),
    native('X', 136, 170, 14, 'Extension'),
    native('τ', 139, 147, 5, 'Body', 7),
    native('∈', 144, 147, 7, 'Body', 7),
    native('A', 151, 147, 5, 'Body', 7),
    native('∥∆z∥', 160, 160, 30),
    native('', 195, 180, 9, 'Extension'),
    native('', 195, 162, 9, 'Extension'),
    native('−1', 210, 160, 18),
    native('', 232, 180, 7, 'Extension'),
    native('', 232, 162, 7, 'Extension'),
    native('This independent explanatory sentence remains translatable.', 60, 100, 280)
  ]
  if (fault === 'missing pair') items[14].str = ''
  if (fault === 'different delimiter font') items[10].fontName = 'Other'
  if (fault === 'foreign prose') items[9].str = 'ordinary explanation'
  if (fault === 'missing font extent') delete items[6].fontAscent
  if (fault === 'ordinary word') items[2].str = 'experience'
  if (fault === 'detached function') items[2].transform[4] -= 12
  return { page: 1, width: 600, height: 800, rotation: 0, items }
}

test.each([
  'complete',
  'missing pair',
  'different delimiter font',
  'foreign prose',
  'missing font extent',
  'ordinary word',
  'detached function'
])(
  'protects a whole named function only inside a complete native extensible display frame: %s',
  (fault) => {
    const page = extensibleFunctionPage(fault),
      saved = structuredClone(page),
      result = extractDocument({ pages: [page] }),
      owner = result.units.find((u) => u.items.includes('1:2'))
    expect(owner?.sourceOnly).toBe(fault === 'complete' ? true : undefined)
    expect(result.units.find((u) => u.items.includes('1:15'))?.sourceOnly).toBeUndefined()
    expect(result.units.flatMap((u) => u.items).sort()).toEqual(
      page.items.flatMap((i, n) => (i.str.trim() ? ['1:' + n] : [])).sort()
    )
    expect(result.units.flatMap((u) => u.originalStrings).sort()).toEqual(
      page.items
        .filter((i) => i.str.trim())
        .map((i) => i.str)
        .sort()
    )
    expect(page).toEqual(saved)
  }
)

function nativeSupremumPage(shape: string): PdfLayoutPage {
  const native = (
    str: string,
    x: number,
    y: number,
    width: number,
    height = 11
  ): PdfLayoutTextItem => ({
    str,
    width,
    height,
    dir: 'ltr',
    fontName: height === 11 ? 'Math' : 'Limit',
    fontAscent: 0.7,
    fontDescent: -0.2,
    transform: [height, 0, 0, height, x, y],
    hasEOL: false
  })
  const limit =
    shape === 'whole limit'
      ? [native('τ∈A', 265, 589.6, 26, 8)]
      : [
          native('τ', 265, 589.6, 6, 8),
          native('∈', 271, 589.6, 8, 8),
          native('A', 279, 589.6, 12, 8)
        ]
  const items = [
    native('=', 242, 600, 8),
    native('sup', 270, 600, 16),
    ...limit,
    native('|x|', 305, 600, 16),
    native('This independent explanation remains translatable.', 70, 550, 270)
  ]
  if (shape === 'ordinary prose') items[0].str = 'Note'
  if (shape === 'figure label') items.at(-2)!.str = 'Panel'
  if (shape === 'no limit') for (const item of limit) item.str = ''
  if (shape === 'same baseline') for (const item of limit) item.transform[5] = 600
  if (shape === 'off center') for (const item of limit) item.transform[4] += 8
  if (shape === 'full size limit')
    for (const item of limit) {
      item.height = 11
      item.transform[0] = item.transform[3] = 11
    }
  if (shape === 'operator font absent') delete items[1].fontName
  if (shape === 'operator metrics absent') delete items[1].fontAscent
  if (shape === 'limit metrics absent') delete limit[0].fontDescent
  if (shape === 'operand metrics absent') delete items.at(-2)!.fontDescent
  if (shape === 'prose limit') limit[0].str = 'ordinary words'
  if (shape === 'missing relation') items[0].str = ''
  if (shape === 'foreign text') items.push(native('note', 265, 592, 20, 8))
  if (shape === 'intervening source') items.splice(2, 0, native('Other', 440, 600, 40))
  if (shape.startsWith('outside '))
    for (const part of items.slice(0, -1)) {
      if (shape === 'outside top') part.transform[5] += 300
      if (shape === 'outside bottom') part.transform[5] -= 700
      if (shape === 'outside left') part.transform[4] -= 400
      if (shape === 'outside right') part.transform[4] += 400
    }
  if (shape.startsWith('closed ')) {
    items[0] = native(') =', 230, 600, 20)
    items.unshift(native('A(τ', 210, 600, 20))
    if (shape === 'closed unbalanced') items[0].str = 'A((τ'
    if (shape === 'closed mismatched') items[0].str = 'A[τ'
    if (shape === 'closed no prefix') items[0].str = ''
    if (shape === 'closed prose prefix') items[0].str = 'This ordinary explanation ('
    if (shape === 'closed nonterminal') items[1].str = ') = x'
    if (shape === 'closed line break') items[1].hasEOL = true
    if (shape === 'closed unknown font') delete items[0].fontAscent
    if (shape === 'closed prefix outside') items[0].transform[4] = -10
    if (shape === 'closed foreign source') items.splice(1, 0, native('Note', 450, 600, 30))
    if (shape === 'closed cross-line prefix') items[0].hasEOL = true
    if (shape === 'closed empty call') items[0].str = '('
    if (shape === 'closed duplicate prefix') items.splice(1, 0, structuredClone(items[0]))
    if (shape === 'closed gap whitespace' || shape === 'closed gap line break') {
      const gap = native('', 260, 600, 0)
      gap.hasEOL = shape === 'closed gap line break'
      items.splice(2, 0, gap)
    }
    if (shape === 'closed whitespace' || shape === 'closed whitespace break') {
      const gap = native('', 230, 600, 0)
      gap.hasEOL = shape === 'closed whitespace break'
      items.splice(1, 0, gap)
    }
  }
  return { page: 1, width: 600, height: 800, rotation: 0, items }
}

test.each([
  'split limit',
  'whole limit',
  'ordinary prose',
  'figure label',
  'no limit',
  'same baseline',
  'off center',
  'full size limit',
  'operator font absent',
  'operator metrics absent',
  'limit metrics absent',
  'operand metrics absent',
  'prose limit',
  'missing relation',
  'foreign text',
  'intervening source',
  'outside top',
  'outside bottom',
  'outside left',
  'outside right',
  'closed relation',
  'closed unbalanced',
  'closed mismatched',
  'closed no prefix',
  'closed prose prefix',
  'closed nonterminal',
  'closed line break',
  'closed unknown font',
  'closed prefix outside',
  'closed foreign source',
  'closed cross-line prefix',
  'closed whitespace',
  'closed whitespace break',
  'closed empty call',
  'closed duplicate prefix',
  'closed gap whitespace',
  'closed gap line break'
])(
  'protects an independent native supremum only with complete lower-limit evidence: %s',
  (shape) => {
    const input = nativeSupremumPage(shape),
      before = structuredClone(input),
      result = extractDocument({ pages: [input] }),
      owner = result.units.find((u) =>
        u.items.includes('1:' + input.items.findIndex((i) => i.str === 'sup'))
      )!
    expect(owner).toBeDefined()
    expect(!!owner.sourceOnly).toBe(
      [
        'split limit',
        'whole limit',
        'closed relation',
        'closed whitespace',
        'closed gap whitespace'
      ].includes(shape)
    )
    expect(result.units.find((u) => u.source.startsWith('This independent'))?.sourceOnly).not.toBe(
      true
    )
    expect(result.units.flatMap((u) => u.items).sort()).toEqual(
      input.items.flatMap((item, i) => (item.str.trim() ? ['1:' + i] : [])).sort()
    )
    expect(result.units.flatMap((u) => u.originalStrings).sort()).toEqual(
      input.items
        .filter((item) => item.str.trim())
        .map((item) => item.str)
        .sort()
    )
    expect(input).toEqual(before)
  }
)

function nativeInfimumDefinitionPage(shape: string): PdfLayoutPage {
  const page = nativeSupremumPage('closed relation'),
    template = page.items[0]
  const native = (
    str: string,
    x: number,
    width: number,
    height = 11,
    y = 600
  ): PdfLayoutTextItem => ({
    ...template,
    str,
    width,
    height,
    transform: [height, 0, 0, height, x, y]
  })
  page.items.splice(
    0,
    2,
    native('Q', 210, 6),
    native('aux', 216, 10, 8, 598.2),
    native('(', 227, 4),
    native('τ', 231, 6),
    native(') :=', 237, 20)
  )
  const items = page.items
  items[5].str = 'inf'
  items[9].str = 'F(τ).'
  if (shape === 'ordinary operator') items[5].str = 'Note'
  if (shape === 'ordinary prefix') items[0].str = 'Ordinary'
  if (shape === 'full size label') {
    items[1].height = 11
    items[1].transform[0] = items[1].transform[3] = 11
  }
  if (shape === 'baseline label') items[1].transform[5] = 600
  if (shape === 'detached label') items[1].transform[4] += 3
  if (shape === 'long label') items[1].str = 'ordinary'
  if (shape === 'nonterminal definition') items[4].str = ') := z'
  if (shape === 'ordinary equality') items[4].str = ') ='
  if (shape === 'unbalanced prefix') items[2].str = '['
  if (shape === 'prefix break') items[3].hasEOL = true
  if (shape === 'unknown prefix metrics') delete items[1].fontAscent
  if (shape === 'unknown lower metrics') delete items[7].fontDescent
  if (shape === 'unknown operand metrics') delete items[9].fontAscent
  if (shape === 'operator shear') items[5].transform[1] = 0.1
  if (shape === 'operand prose') items[9].str = 'Caption'
  if (shape === 'unbalanced operand') items[9].str = 'F[τ).'
  if (shape === 'lower prose') items[7].str = 'ordinary'
  if (shape === 'closed lower call') items[8].str = 'A(σ)'
  if (shape === 'unbalanced lower open') items[8].str = 'A[σ)'
  if (shape === 'unbalanced lower close') items[8].str = 'A(σ;'
  if (shape === 'off center lower') for (const item of items.slice(6, 9)) item.transform[4] += 5
  if (shape === 'same baseline lower') for (const item of items.slice(6, 9)) item.transform[5] = 600
  if (shape === 'foreign prefix') items.push(native('note', 225, 20))
  if (shape === 'foreign operand') items.push(native('note', 310, 20))
  if (shape === 'foreign lower') items.push(native('note', 270, 20, 8, 592))
  if (shape === 'intervening source') items.splice(6, 0, native('Other', 450, 40))
  if (shape === 'duplicate prefix') items.splice(1, 0, structuredClone(items[0]))
  if (shape === 'outside page') items[0].transform[4] = -1
  if (shape === 'native lower break')
    items.splice(6, 0, { ...native('', 0, 0, 0, 0), transform: [0, 0, 0, 0, 0, 0], hasEOL: true })
  if (shape === 'internal operand break') items[9].hasEOL = true
  return page
}

test.each([
  'complete definition',
  'native lower break',
  'ordinary operator',
  'ordinary prefix',
  'full size label',
  'baseline label',
  'detached label',
  'long label',
  'nonterminal definition',
  'ordinary equality',
  'unbalanced prefix',
  'prefix break',
  'unknown prefix metrics',
  'unknown lower metrics',
  'unknown operand metrics',
  'operator shear',
  'operand prose',
  'unbalanced operand',
  'lower prose',
  'closed lower call',
  'unbalanced lower open',
  'unbalanced lower close',
  'off center lower',
  'same baseline lower',
  'foreign prefix',
  'foreign operand',
  'foreign lower',
  'intervening source',
  'duplicate prefix',
  'outside page',
  'internal operand break'
])('protects a native infimum definition only with a closed subscripted function: %s', (shape) => {
  const page = nativeInfimumDefinitionPage(shape),
    before = structuredClone(page),
    result = extractDocument({ pages: [page] }),
    key = '1:' + page.items.findIndex((i) => i.str === 'inf' || i.str === 'Note'),
    target = result.units.find((u) => u.items.includes(key))!
  expect(target).toBeDefined()
  expect(!!target.sourceOnly).toBe(
    ['complete definition', 'native lower break', 'closed lower call'].includes(shape)
  )
  const explanation = result.units.find(
    (u) => u.source === 'This independent explanation remains translatable.'
  )
  expect(explanation).toBeDefined()
  expect(explanation?.sourceOnly).toBeUndefined()
  expect(result.units.flatMap((u) => u.items).sort()).toEqual(
    page.items.flatMap((i, at) => (i.str.trim() ? ['1:' + at] : [])).sort()
  )
  expect(result.units.flatMap((u) => u.originalStrings).sort()).toEqual(
    page.items
      .filter((i) => i.str.trim())
      .map((i) => i.str)
      .sort()
  )
  expect(page).toEqual(before)
})

function nativeCompoundLimitPage(shape: string): PdfLayoutPage {
  const native = (
    str: string,
    x: number,
    y: number,
    width: number,
    height = 11
  ): PdfLayoutTextItem => ({
    str,
    width,
    height,
    dir: 'ltr',
    fontName: height === 11 ? 'Math' : 'Limit',
    fontAscent: 0.7,
    fontDescent: -0.2,
    transform: [height, 0, 0, height, x, y],
    hasEOL: false
  })
  const items = [
    native('lim', 200, 600, 15.15),
    native('ε', 199.27, 593.05, 3.91, 8),
    native('→', 203.18, 593.05, 8.47, 8),
    native('0', 211.65, 593.05, 4.23, 8),
    native('sup', 228.02, 600, 16.42),
    native('0', 217.7, 590.61, 4.23, 8),
    native('≤', 221.93, 590.61, 6.59, 8),
    native('τ', 228.52, 590.61, 3.06, 8),
    native('≤', 231.58, 590.61, 6.59, 8),
    native('A', 238.17, 590.61, 4.93, 8),
    native('−', 244.27, 590.61, 6.59, 8),
    native('ε', 250.86, 590.61, 3.91, 8),
    native('|f(τ)| = 0.', 254.77, 600, 60),
    native('This independent explanation remains translatable.', 70, 550, 270)
  ]
  for (const indexes of [
    [1, 2, 3],
    [5, 6, 7, 8, 9],
    [10, 11]
  ])
    for (let at = 1; at < indexes.length; at++) {
      const previous = items[indexes[at - 1]],
        current = items[indexes[at]]
      current.transform[4] = previous.transform[4] + previous.width
    }
  if (shape === 'ordinary first word') items[0].str = 'Note'
  if (shape === 'ordinary second word') items[4].str = 'and'
  if (shape === 'prose operand') items[12].str = 'Some normal explanation'
  if (shape === 'unclosed operand') items[12].str = '|f(τ = 0.'
  if (shape === 'missing operand relation') items[12].str = '|f(τ)|'
  if (shape === 'missing lower arrow') items[2].str = '+'
  if (shape === 'missing lower relation') items[6].str = items[8].str = '+'
  if (shape === 'ordinary lower') items[7].str = 'ordinary'
  if (shape === 'off center') items[1].transform[4] -= 10
  if (shape === 'reversed lower sources')
    [items[1].transform[4], items[3].transform[4]] = [211, 199]
  if (shape === 'same baseline') for (const i of [1, 2, 3]) items[i].transform[5] = 600
  if (shape === 'operator font mismatch') items[4].fontName = 'Other'
  if (shape === 'operator metrics absent') delete items[0].fontAscent
  if (shape === 'lower metrics absent') delete items[7].fontDescent
  if (shape === 'operand metrics absent') delete items[12].fontDescent
  if (shape === 'cross-line packet') items[2].hasEOL = true
  if (shape === 'foreign source') items.push(native('note', 220, 596, 20, 8))
  if (shape === 'far unknown source') {
    const note = native('note', 450, 400, 20)
    delete note.fontAscent
    items.push(note)
  }
  if (shape === 'duplicate source') items.splice(3, 0, structuredClone(items[2]))
  if (shape === 'unowned interleaved source') items.splice(3, 0, native('Other', 450, 400, 30))
  if (shape === 'gap whitespace' || shape === 'gap empty break' || shape === 'gap space break') {
    const gap = native(shape === 'gap space break' ? ' ' : '', 218, 593, 0)
    gap.hasEOL = shape !== 'gap whitespace'
    items.splice(2, 0, gap)
  }
  if (shape.startsWith('native baseline breaks') || shape.startsWith('invalid transition ')) {
    for (const index of [12, 5, 1]) {
      const gap: PdfLayoutTextItem = {
        str: '',
        width: 0,
        height: 0,
        dir: 'ltr',
        transform: [0, 0, 0, 0, 0, 0],
        hasEOL: true
      }
      if (shape === 'invalid transition width') gap.width = 1
      if (shape === 'invalid transition height') gap.height = 1
      if (shape === 'invalid transition transform') gap.transform[4] = 1
      if (shape === 'invalid transition space') gap.str = ' '
      items.splice(index, 0, gap)
    }
  }
  if (shape.startsWith('outside '))
    for (const part of items.slice(0, -1)) {
      if (shape === 'outside top') part.transform[5] += 300
      if (shape === 'outside bottom') part.transform[5] -= 700
      if (shape === 'outside left') part.transform[4] -= 400
      if (shape === 'outside right') part.transform[4] += 400
    }
  return { page: 1, width: 600, height: 800, rotation: 0, items }
}

test.each([
  'complete compound',
  'gap whitespace',
  'native baseline breaks',
  'ordinary first word',
  'ordinary second word',
  'prose operand',
  'unclosed operand',
  'missing operand relation',
  'missing lower arrow',
  'missing lower relation',
  'ordinary lower',
  'off center',
  'reversed lower sources',
  'same baseline',
  'operator font mismatch',
  'operator metrics absent',
  'lower metrics absent',
  'operand metrics absent',
  'cross-line packet',
  'foreign source',
  'far unknown source',
  'duplicate source',
  'unowned interleaved source',
  'gap empty break',
  'gap space break',
  'invalid transition width',
  'invalid transition height',
  'invalid transition transform',
  'invalid transition space',
  'outside top',
  'outside bottom',
  'outside left',
  'outside right'
])(
  'protects a whole native compound limit without splitting the shared lower owner: %s',
  (shape) => {
    const input = nativeCompoundLimitPage(shape),
      before = structuredClone(input),
      result = extractDocument({ pages: [input] }),
      positive = ['complete compound', 'gap whitespace', 'native baseline breaks'].includes(shape)
    for (const word of ['lim', 'sup']) {
      const index = input.items.findIndex((item) => item.str === word)
      if (index >= 0) {
        const owner = result.units.find((u) => u.items.includes('1:' + index))!
        if (owner.source === word) expect(!!owner.sourceOnly).toBe(positive)
        else expect(positive).toBe(false)
      }
    }
    expect(result.units.find((u) => u.source.startsWith('This independent'))?.sourceOnly).not.toBe(
      true
    )
    expect(result.units.flatMap((u) => u.items).sort()).toEqual(
      input.items.flatMap((item, i) => (item.str.trim() ? ['1:' + i] : [])).sort()
    )
    expect(result.units.flatMap((u) => u.originalStrings).sort()).toEqual(
      input.items
        .filter((item) => item.str.trim())
        .map((item) => item.str)
        .sort()
    )
    expect(input).toEqual(before)
  }
)

test.each([2, 3])(
  'keeps body after %i native contents entries translatable until the actual bibliography',
  (entryCount) => {
    const pages = [
      page([
        item('Contents', 240, 80, 80, 12),
        item('1. Introduction', 60, 120, 140),
        item('2', 500, 120, 10),
        item('2. Methods', 60, 140, 100),
        item('4', 500, 140, 10),
        item('References', 60, 160, 100),
        item('8', 500, 160, 10)
      ]),
      page(
        [
          item('1. Introduction', 60, 90, 160, 12),
          item(
            'This ordinary introductory paragraph explains the method and remains available for translation.',
            60,
            125,
            450
          )
        ],
        2
      ),
      page(
        [
          item('References', 60, 90, 120, 12),
          item('[1] A. Author. A synthetic study in a scientific journal.', 60, 125, 450),
          item('Appendix A', 60, 200, 120, 12),
          item(
            'This appendix supplies additional ordinary explanatory text for translation.',
            60,
            235,
            450
          )
        ],
        3
      )
    ]
    if (entryCount === 2) {
      pages[0].items.splice(3, 2)
      pages[0].items[3].transform[5] = 660
      pages[0].items[4].transform[5] = 660
    }
    const result = extractDocument(document(pages))
    expect(
      result.units.find((unit) => unit.source.startsWith('This ordinary'))?.sourceOnly
    ).not.toBe(true)
    expect(result.units.find((unit) => unit.source.startsWith('[1]'))?.sourceOnly).toBe(true)
    expect(
      result.units.find((unit) => unit.source.startsWith('This appendix'))?.sourceOnly
    ).not.toBe(true)
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      pages.flatMap((p) => p.items.map((_, i) => `${p.page}:${i}`)).sort()
    )
    expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
      pages.flatMap((p) => p.items.map((entry) => entry.str)).sort()
    )
  }
)
const extractPage = (page: PdfLayoutPage) => extractDocument({ pages: [page] }).pages[0]

const nativeProseItem = (...args: Parameters<typeof item>) => ({
  ...item(...args),
  fontAscent: 1,
  fontDescent: 0
})

test.each([
  'complete',
  'missing heading',
  'unknown row metrics',
  'unpaired source',
  'wrong counter',
  'counter near body',
  'missing adjacent counter'
])('requires a complete native contents continuation before releasing body: %s', (fault) => {
  const native = (...args: Parameters<typeof item>) => ({
      ...nativeProseItem(...args),
      fontName: 'Contents',
      fontVertical: false
    }),
    counter = (number: number) => ({
      ...native(String(number), 550, 35, 10, 11),
      fontName: 'Counter',
      fontAscent: 0,
      fontDescent: 0
    }),
    previous = [
      native('CONTENTS', 220, 530, 100),
      ...Array.from({ length: 8 }, (_, n) => [
        native('Section Alpha', 60, 550 + 25 * n, 180),
        native('3', 540, 550 + 25 * n, 20)
      ]).flat()
    ],
    continued = [
      counter(2),
      ...Array.from({ length: 28 }, (_, n) => [
        native(n === 27 ? 'References' : 'Section Beta', 60, 60 + 24.5 * n, 180),
        native(n === 27 ? '4' : '3', 540, 60 + 24.5 * n, 20)
      ]).flat()
    ],
    body = [
      counter(3),
      native('Introduction', 60, 90, 160, 12),
      native(
        'This independent explanatory paragraph remains available for translation after the complete contents list.',
        60,
        125,
        450
      ),
      native('x = y + z', 100, 180, 80)
    ],
    pages = [
      page(previous, 1),
      page(continued, 2),
      page(body, 3),
      page(
        [
          native('References', 60, 90, 120, 12),
          native('[1] A. Author. A complete synthetic journal study.', 60, 125, 400)
        ],
        4
      )
    ]
  if (fault === 'missing heading') previous[0].str = 'Overview'
  if (fault === 'unknown row metrics') delete continued[1].fontAscent
  if (fault === 'unpaired source') continued.push(native('Independent source', 300, 400, 90))
  if (fault === 'wrong counter') continued[0].str = '3'
  if (fault === 'counter near body') continued[0].transform[5] = 750
  if (fault === 'missing adjacent counter') body[0].str = ''
  const before = structuredClone(pages),
    result = extractDocument({ pages })
  expect(
    !!result.units.find((unit) => unit.source.startsWith('This independent explanatory'))
      ?.sourceOnly
  ).toBe(fault !== 'complete')
  expect(result.units.find((unit) => unit.source.startsWith('[1]'))?.sourceOnly).toBe(true)
  expect(result.units.find((unit) => unit.source === 'x = y + z')?.sourceOnly).toBe(true)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    pages
      .flatMap((p) => p.items.flatMap((entry, n) => (entry.str.trim() ? [`${p.page}:${n}`] : [])))
      .sort()
  )
  expect(pages).toEqual(before)
})

test.each([
  ['figure', 'complete'],
  ['table', 'complete'],
  ...['missing footer', 'unknown metrics', 'foreign ink', 'mathematical text', 'unclosed text'].map(
    (fault) => ['figure', fault]
  ),
  ['table', 'caption continuation'],
  ['table', 'missing second row']
])('restores only a closed native plain supplementary caption: %s / %s', (kind, fault) => {
  const native = (text: string, x: number, y: number, width: number, font = 'Caption') => ({
      ...nativeProseItem(text, x, y, width, 10, false),
      fontName: font
    }),
    footer = (n: number) => native(String(n), 297, 760, 6, 'Footer'),
    table = kind === 'table',
    parts = [
      native(`Extended Data ${table ? 'Table' : 'Fig.'} 1`, 60, 620, 110, 'Bold'),
      native('Independent views across groups.', table ? 176 : 184, 620, 200, 'Bold'),
      native('These panels show', table ? 384 : 392, 620, table ? 136 : 128),
      ...(!table
        ? [
            native('independent ordinary observations in separate panels.', 60, 632, 460),
            native('All participants remain included.', 60, 644, 220)
          ]
        : [
            ...['Number', 'Category', 'Measure', 'Count'].map((text, n) =>
              native(text, 60 + n * 130, 645, 55, 'Header')
            ),
            ...[1, 2].flatMap((n) =>
              [String(n), 'Group', 'Signal', '20'].map((text, column) =>
                native(text, 60 + column * 130, 645 + n * 14, 40, 'Header')
              )
            )
          ]),
      footer(4)
    ],
    pages = [
      page(
        [
          native('References', 60, 100, 120),
          native('[1] A. Author. An independent synthetic study.', 60, 125, 350),
          footer(1)
        ],
        1
      ),
      page([footer(2)], 2),
      page([footer(3)], 3),
      page(parts, 4)
    ]
  if (table) parts[2].str = 'These panels show ordinary results.'
  if (fault === 'missing footer') parts.at(-1)!.str = ''
  if (fault === 'unknown metrics') delete parts[0].fontAscent
  if (fault === 'foreign ink') parts.splice(0, 0, native('Foreign', 80, 625, 30))
  if (fault === 'mathematical text') parts[4].str += ' α'
  if (fault === 'unclosed text') parts[4].str = parts[4].str.replace('.', '')
  if (fault === 'caption continuation') parts[3].str = 'The caption continues with ordinary prose.'
  if (fault === 'missing second row') parts[11].str = '3'
  const result = extractDocument(document(pages)),
    label = result.units.find((unit) => unit.source.startsWith('Extended Data '))
  expect(label).toBeDefined()
  expect(!!label!.sourceOnly).toBe(fault !== 'complete')
  if (fault === 'complete') expect(label!.preserve).toBeUndefined()
  if (fault === 'complete' && !table) {
    expect(label!.source).toContain('Extended Data Fig. 1 Independent views across groups.')
    expect(label!.source).toContain('These panels show independent ordinary observations')
    expect(label!.items).toHaveLength(5)
  }
  expect(result.units.find((unit) => unit.source.startsWith('[1]'))?.sourceOnly).toBe(true)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    pages.flatMap((p) => p.items.flatMap((i, n) => (i.str.trim() ? [`${p.page}:${n}`] : []))).sort()
  )
})

test.each([
  'complete',
  'unknown vertical style',
  'unknown foreign metrics',
  'foreign shear',
  'foreign overlap',
  'broken final word',
  'unclosed caption'
])('restores only an independent whole caption prefix with protected mathematics: %s', (fault) => {
  const native = (
      text: string,
      x: number,
      y: number,
      width: number,
      font = 'Caption',
      size = 10
    ) => ({
      ...nativeProseItem(text, x, y, width, size, false),
      fontName: font,
      fontVertical: false
    }),
    footer = (number: number) => native(String(number), 297, 760, 6, 'Footer'),
    foreign = {
      ...native('Independent axis', 20, 100, 80, 'Axis'),
      transform: [0, 10, -10, 0, 20, 700]
    },
    parts = [
      foreign,
      native('Extended Data Fig. 1', 60, 620, 110, 'Bold'),
      native('Independent views. a', 184, 620, 120, 'Bold'),
      native('Ordinary observations and', 312, 620, 190),
      native('The protected relation', 60, 632, 140),
      native('α = β + γ', 210, 634, 80, 'Math', 8),
      native('All participants remain included.', 60, 644, 220),
      footer(4)
    ],
    pages = [
      page(
        [
          native('References', 60, 100, 120),
          native('[1] A. Author. A synthetic journal study.', 60, 125, 350),
          footer(1)
        ],
        1
      ),
      page([footer(2)], 2),
      page([footer(3)], 3),
      page(parts, 4)
    ]
  if (fault === 'unknown vertical style') delete parts[2].fontVertical
  if (fault === 'unknown foreign metrics') delete foreign.fontAscent
  if (fault === 'foreign shear') foreign.transform[3] = 0.1
  if (fault === 'foreign overlap') {
    foreign.transform[4] = 100
    foreign.transform[5] = 170
  }
  if (fault === 'broken final word') parts[3].str += '-'
  if (fault === 'unclosed caption') parts[6].str = parts[6].str.replace('.', '')
  const before = structuredClone(pages),
    result = extractDocument({ pages }),
    prefix = result.units.find((unit) => unit.originalStrings.includes(parts[2].str))!
  expect(prefix).toBeDefined()
  expect(!!prefix.sourceOnly).toBe(fault !== 'complete')
  expect(prefix.items).toEqual(['4:2', '4:3'])
  expect(result.units.find((unit) => unit.items.includes('4:5'))?.sourceOnly).toBe(true)
  expect(result.units.find((unit) => unit.source.startsWith('[1]'))?.sourceOnly).toBe(true)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    pages.flatMap((p) => p.items.map((_, i) => `${p.page}:${i}`)).sort()
  )
  expect(pages).toEqual(before)
})

test.each([
  'complete',
  'no native row ending',
  'unclosed continuation',
  'continuation font differs',
  'comma baseline differs',
  'unknown foreign metrics'
])('restores only a whole title row with a closed native continuation: %s', (fault) => {
  const native = (
      text: string,
      x: number,
      y: number,
      width: number,
      font = 'Caption',
      size = 10
    ) => ({
      ...nativeProseItem(text, x, y, width, size, false),
      fontName: font,
      fontVertical: false
    }),
    footer = (number: number) => native(String(number), 297, 760, 6, 'Footer'),
    foreign = {
      ...native('Independent axis', 20, 100, 80, 'Axis'),
      transform: [0, 10, -10, 0, 20, 700]
    }
  let x = 184
  const words = ['Independent', 'geometry', 'across', 'several', 'new', 'groups'].map((word, i) => {
      const width = [58, 45, 35, 40, 20, 30][i],
        item = { ...native(word, x, 620, width, 'Bold'), hasEOL: i === 5 }
      x += width + 3
      return item
    }),
    parts = [
      foreign,
      native('Extended Data Fig. 1', 60, 620, 110, 'Bold'),
      ...words,
      native('shows common patterns. a', 60, 632, 150, 'Bold'),
      native(',', 211, 632, 4),
      native('These panels compare independent observations and', 220, 632, 290),
      native('A protected relation', 60, 644, 140),
      native('α = β + γ', 210, 646, 80, 'Math', 8),
      native('Every source remains independently included.', 60, 656, 260),
      footer(4)
    ],
    pages = [
      page(
        [
          native('References', 60, 100, 120),
          native('[1] A. Author. A synthetic journal study.', 60, 125, 350),
          footer(1)
        ],
        1
      ),
      page([footer(2)], 2),
      page([footer(3)], 3),
      page(parts, 4)
    ]
  if (fault === 'no native row ending') words[5].hasEOL = false
  if (fault === 'unclosed continuation') parts[8].str = 'shows common patterns a'
  if (fault === 'continuation font differs') parts[8].fontName = 'Caption'
  if (fault === 'comma baseline differs') parts[9].transform[5] -= 1
  if (fault === 'unknown foreign metrics') delete foreign.fontAscent
  const saved = structuredClone(pages),
    result = extractDocument({ pages }),
    title = result.units.find((unit) => unit.items.includes('4:2'))!
  expect(title.items).toEqual(['4:2', '4:3', '4:4', '4:5', '4:6', '4:7'])
  expect(!!title.sourceOnly).toBe(fault !== 'complete')
  for (const key of ['4:8', '4:12'])
    expect(result.units.find((unit) => unit.items.includes(key))?.sourceOnly).toBe(true)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    pages.flatMap((p) => p.items.map((_, i) => `${p.page}:${i}`)).sort()
  )
  expect(pages).toEqual(saved)
})

test.each([
  'complete',
  'false page-number source',
  'page-number outside margin',
  'previous native metrics missing',
  'previous entry unfinished',
  'previous record number gap',
  'previous native order reversed',
  'duplicate previous native record',
  'body metrics missing'
])('closes a native Methods boundary only after complete publication records: %s', (fault) => {
  const native = (text: string, x: number, y: number, width: number, font = 'Body', size = 12) => ({
      ...nativeProseItem(text, x, y, width, size),
      fontName: font,
      fontVertical: false
    }),
    folio = (number: number) => native(String(number), 540, 20, 12, 'Heading'),
    record = (number: number, y: number) => [
      native(`${number}. A. Author, An independent complete study,`, 60, y, 240),
      native('Journal of Science 2020.', 304, y, 200)
    ],
    previous = [
      folio(2),
      ...Array.from({ length: 4 }, (_, i) => record(i + 2, 100 + i * 50)).flat()
    ],
    body = [
      folio(3),
      native('Methods', 60, 72, 100, 'Title', 20),
      native('Independent observations', 60, 98, 180, 'Heading', 14),
      native(
        'This complete independently verified section explains how the recorded observations were collected and checked across several distinct settings while preserving every source item. The ordinary descriptions identify the available materials and describe a repeatable procedure for evaluating',
        60,
        132,
        470
      ),
      native('the observations under consistent conditions.', 60, 146, 260),
      native(
        'The following ordinary paragraph describes the independent controls used during collection and explains how each result can be examined by another reader. These complete sentences retain their original native source order and provide enough context to distinguish explanatory text from bibliographic publication records.',
        60,
        180,
        470
      ),
      native('α = β + γ', 60, 240, 80, 'Math')
    ],
    pages = [
      page([folio(1), native('References', 60, 60, 100, 'Heading', 14), ...record(1, 110)], 1),
      page(previous, 2),
      page(body, 3)
    ]
  if (fault === 'false page-number source') previous.push(native('2', 100, 400, 12, 'Heading'))
  if (fault === 'page-number outside margin') previous[0].transform[4] = 100
  if (fault === 'previous native metrics missing') delete previous[1].fontAscent
  if (fault === 'previous entry unfinished') previous.at(-1)!.str = 'Journal of Science 2020'
  if (fault === 'previous record number gap') previous[3].str = previous[3].str.replace('3.', '9.')
  if (fault === 'previous native order reversed')
    [previous[1], previous[2]] = [previous[2], previous[1]]
  if (fault === 'duplicate previous native record')
    previous.push(...structuredClone(previous.slice(1, 3)))
  if (fault === 'body metrics missing') delete body[3].fontAscent
  const saved = structuredClone(pages),
    result = extractDocument({ pages })
  for (const key of ['3:1', '3:2', '3:3', '3:5'])
    expect(!!result.units.find((unit) => unit.items.includes(key))?.sourceOnly).toBe(
      fault !== 'complete'
    )
  expect(result.units.find((unit) => unit.items.includes('3:6'))?.sourceOnly).toBe(true)
  expect(result.units.find((unit) => unit.source.startsWith('2. A. Author'))?.sourceOnly).toBe(true)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    pages.flatMap((p) => p.items.map((_, i) => `${p.page}:${i}`)).sort()
  )
  expect(pages).toEqual(saved)
})

test.each([
  'supporting boundary',
  'document EOF',
  'missing ordinal',
  'overlapping foreign column',
  'unclosed boundary',
  'missing title metrics',
  'missing EOF page count',
  'truncated EOF prefix'
])('protects an explicit singular bibliography only with complete native records: %s', (fault) => {
  const template = nativeSupremumPage('closed relation').items[0],
    native = (str: string, x: number, y: number, width: number, font = 'Body', height = 10) => ({
      ...template,
      str,
      width,
      height,
      fontName: font,
      fontVertical: false,
      transform: [height, 0, 0, height, x, y],
      hasEOL: false
    }),
    eol = () => ({ ...native('', 0, 0, 0), hasEOL: true }),
    items = [native('Reference', 60, 700, 52, 'Title', 12), eol()]
  for (let n = 1; n <= 3; n++) {
    const y = 680 - (n - 1) * 50
    items.push(
      native(`(${n})`, 60, y, 12),
      native(`Example, A.; Sample, B. Complete study ${n}.`, 95, y, 300),
      eol(),
      native('Journal of Tests', 60, y - 12, 90, 'Publication'),
      native('2021', 154, y - 12, 22, 'Title'),
      native(`4, 11–19. https://doi.org/10.0000/example${n}`, 180, y - 12, 260),
      eol()
    )
  }
  const next = [
      native('Supporting information', 220, 700, 160, 'Body', 16),
      eol(),
      native('S1. Independent experimental information', 60, 670, 300, 'Title'),
      eol()
    ],
    pages: PdfLayoutPage[] = [{ page: 1, width: 600, height: 800, rotation: 0, items }]
  if (!['document EOF', 'missing EOF page count', 'truncated EOF prefix'].includes(fault))
    pages.push({ page: 2, width: 600, height: 800, rotation: 0, items: next })
  if (fault === 'missing ordinal') items[9].str = '(9)'
  if (fault === 'overlapping foreign column')
    items.push(native('Dataset', 250, 700, 80, 'Title', 12))
  if (fault === 'unclosed boundary') next[0].str = 'Ordinary continuation'
  if (fault === 'missing title metrics') delete items[0].fontAscent
  const saved = structuredClone(pages),
    result = extractDocument({
      pages,
      pageCount:
        fault === 'missing EOF page count'
          ? undefined
          : pages.length + (fault === 'truncated EOF prefix' ? 1 : 0)
    }),
    closed = ['supporting boundary', 'document EOF'].includes(fault)
  for (const key of ['1:2', '1:9', '1:16'])
    expect(!!result.units.find((unit) => unit.items.includes(key))?.sourceOnly).toBe(closed)
  expect(
    result.units.find((unit) => unit.source === 'Supporting information')?.sourceOnly
  ).not.toBe(true)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    pages.flatMap((p) => p.items.flatMap((r, i) => (r.str.trim() ? [`${p.page}:${i}`] : []))).sort()
  )
  expect(pages).toEqual(saved)
})

test.each([
  'complete',
  'wrong record number',
  'unknown metrics',
  'missing publication style',
  'unclosed record',
  'hanging row displaced',
  'ordinary trailing source',
  'preceding paragraph unclosed'
])('protects only a completely bounded native headingless bibliography: %s', (fault) => {
  const native = (text: string, x: number, y: number, width: number, font = 'Body', size = 12) => ({
      ...nativeProseItem(text, x, y, width, size, false),
      fontName: font,
      fontVertical: false,
      hasEOL: true
    }),
    parts = [
      native(
        'This complete ordinary paragraph introduces the document context and explains the independent observations.',
        50,
        100,
        500
      ),
      native(
        'The individual measurements remain distinct and every source item retains its original native order.',
        50,
        114,
        500
      ),
      native(
        'These sentences describe the work clearly before the final publication records below.',
        50,
        128,
        500
      ),
      ...Array.from({ length: 8 }, (_, n) => {
        const x = n < 4 ? 50 : 330,
          y = 180 + (n % 4) * 24
        return [
          native(`[${n + 1}] A. Author, A complete independent study,`, x, y, 230, 'Reference', 10),
          {
            ...native('Journal of Testing', x + 20, y + 12, 140, 'Reference', 10),
            hasEOL: false
          },
          { ...native('9', x + 166, y + 12, 10, 'Publication', 10), hasEOL: false },
          native(', 10 (2020).', x + 180, y + 12, 50, 'Reference', 10)
        ]
      }).flat()
    ],
    input = {
      pages: [
        page(
          Array.from({ length: 20 }, (_, n) =>
            native(
              'Independent ordinary descriptions explain the measurements and retain all original source items for translation.',
              50,
              60 + n * 20,
              500
            )
          ),
          1
        ),
        page(parts, 2)
      ]
    }
  if (fault === 'wrong record number') parts[7].str = parts[7].str.replace('[2]', '[3]')
  if (fault === 'unknown metrics') delete parts[3].fontAscent
  if (fault === 'missing publication style') parts[5].fontName = 'Reference'
  if (fault === 'unclosed record') parts.at(-1)!.str = parts.at(-1)!.str.slice(0, -1)
  if (fault === 'hanging row displaced') parts[4].transform[4] += 8
  if (fault === 'ordinary trailing source')
    parts.push(native('An independent ordinary appendix follows these records.', 50, 400, 400))
  if (fault === 'preceding paragraph unclosed') parts[2].str = parts[2].str.slice(0, -1)
  const before = structuredClone(input),
    result = extractDocument(input),
    record = result.units.find((unit) => unit.originalStrings.includes(parts[7].str))!
  expect(record).toBeDefined()
  expect(!!record.sourceOnly).toBe(fault === 'complete')
  expect(
    result.units.find((unit) => unit.source.startsWith('This complete ordinary paragraph'))
      ?.sourceOnly
  ).not.toBe(true)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    input.pages.flatMap((p) => p.items.map((_, i) => `${p.page}:${i}`)).sort()
  )
  expect(input).toEqual(before)
})

test.each([
  ['separate acronym', 'complete'],
  ['split ampersand acronym', 'complete'],
  ...[
    'wrong expansion',
    'missing previous row',
    'missing following prose',
    'unknown metrics',
    'ascent differs',
    'descent differs',
    'different font',
    'foreign ink'
  ].map((fault) => ['separate acronym', fault])
])('restores only a complete native wrapped acronym expansion: %s / %s', (shape, fault) => {
  const ampersand = shape === 'split ampersand acronym',
    parts: PdfLayoutTextItem[] = [
      nativeProseItem(
        `This independent ordinary discussion describes a practical method for collecting observations with ${ampersand ? 'Research &' : 'Portable'}`,
        60,
        120,
        460
      ),
      ...(!ampersand
        ? [
            nativeProseItem('Adapters', 60, 132, 45, 10, false),
            nativeProseItem('(PA)', 112, 132, 22, 10, false),
            nativeProseItem('and', 142, 132, 16, 10, false)
          ]
        : [
            nativeProseItem('Design (R&', 60, 132, 57, 10, false),
            nativeProseItem('D', 117.1, 132, 7, 10, false),
            nativeProseItem(')', 124.1, 132, 4, 10, false)
          ]),
      nativeProseItem(
        'independent practical observations that improve the final measured result.',
        ampersand ? 131 : 165,
        132,
        ampersand ? 389 : 355
      ),
      nativeProseItem(
        'The following ordinary explanation supplies more context for this result.',
        60,
        144,
        460
      )
    ].map((part) => ({ ...part, fontName: 'Body' }))
  if (fault === 'wrong expansion') parts[0].str = parts[0].str.replace('Portable', 'Independent')
  if (fault === 'missing previous row') parts[0].str = ''
  if (fault === 'missing following prose') parts[4].str = 'x'
  if (fault === 'unknown metrics') delete parts[1].fontAscent
  if (fault === 'ascent differs') parts[1].fontAscent = 0.8
  if (fault === 'descent differs') parts[1].fontDescent = -0.1
  if (fault === 'different font') parts[1].fontName = 'Other'
  if (fault === 'foreign ink')
    parts.push({ ...parts[1], str: 'other', transform: [...parts[1].transform] })
  const saved = structuredClone(parts),
    result = extractDocument({ pages: [page(parts)] }),
    owner = result.units.find((unit) => unit.items.includes('1:1'))
  expect(owner).toBeDefined()
  expect(!!owner!.sourceOnly).toBe(fault !== 'complete')
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    parts.flatMap((part, index) => (part.str.trim() ? ['1:' + index] : [])).sort()
  )
  expect(parts).toEqual(saved)
})

test.each(['complete', 'missing table title', 'broken numeric lane'])(
  'keeps a wide numeric References column out of bibliography mode (%s)',
  (shape) => {
    const grid = (text: string, x: number, y: number, width: number, end = false) => ({
      ...nativeProseItem(text, x, y, width, 9, end),
      fontAscent: 1.12,
      fontDescent: -0.25,
      fontVertical: false,
      fontName: 'Grid'
    })
    const start = (column: number) => 55 + column * 68
    const parts: PdfLayoutTextItem[] = [
      {
        ...grid(
          shape === 'missing table title'
            ? 'Independent comparisons.'
            : 'Table 2: Trial measurements.',
          160,
          88,
          200,
          true
        ),
        fontName: 'Caption'
      },
      ...['Group', 'Mean', 'Spread', 'Count', 'Drift', 'Noise', 'Error', 'References'].map(
        (label, column) => grid(label, start(column), 120, 38, column === 7)
      ),
      ...['Control (8)', 'Station (5)', 'Branch (7)'].flatMap((label, row) => [
        grid(label, start(0), 135 + row * 14, 41),
        ...Array.from({ length: 7 }, (_, column) =>
          grid(
            `${column + 1}.${row + 1}`,
            start(column + 1) +
              24 +
              (shape === 'broken numeric lane' && row === 1 && column === 6 ? 8 : 0),
            135 + row * 14,
            10,
            column === 6
          )
        )
      ]),
      {
        ...nativeProseItem(
          'An ordinary explanation follows the table and describes the measurement procedure.',
          60,
          240,
          451
        ),
        fontName: 'Body'
      },
      { ...nativeProseItem('References', 60, 320, 100, 14), fontName: 'Heading' },
      {
        ...nativeProseItem('[1] A. Author. An independent research article.', 60, 350, 350),
        fontName: 'Body'
      }
    ]
    const body = parts.splice(-3)
    const result = extractDocument({ pages: [page(parts), page(body, 2)] })
    expect(result.units.find((unit) => unit.source.startsWith('An ordinary'))?.preserve).toBe(
      shape === 'complete' ? undefined : 'reference'
    )
    expect(result.units.find((unit) => unit.source.startsWith('[1] A. Author'))?.preserve).toBe(
      'reference'
    )
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      [...parts.map((_, index) => `1:${index}`), ...body.map((_, index) => `2:${index}`)].sort()
    )
  }
)

test.each([
  'complete',
  'missing caption',
  'distant caption',
  'missing column',
  'missing row',
  'missing font',
  'missing ascent',
  'ascent mismatch',
  'descent mismatch',
  'shear',
  'outside page',
  'foreign source'
])('recognizes a References table column only with complete native context: %s', (fault) => {
  const grid = (text: string, x: number, y: number, width: number, end = false) => ({
    ...nativeProseItem(text, x, y, width, 8, end),
    fontName: 'Grid'
  })
  const parts: PdfLayoutTextItem[] = [
    grid('Setting', 110, 140, 40),
    grid('Outcome', 260, 140, 42),
    grid('References', 430, 140, 38, true),
    ...['Small', 'Medium', 'Large'].flatMap((label, row) => [
      grid(label, 115, 160 + row * 20, 35),
      grid('Result ' + String.fromCharCode(65 + row), 255, 160 + row * 20, 50),
      grid('[A0' + (row + 1) + ']', 440, 160 + row * 20, 28, true)
    ]),
    { ...nativeProseItem('Table 1: Independent results.', 110, 225, 230), fontName: 'Body' },
    {
      ...nativeProseItem(
        'This ordinary explanation after the table remains available for translation.',
        60,
        260,
        450
      ),
      fontName: 'Body'
    },
    { ...nativeProseItem('References', 60, 320, 100, 14), fontName: 'Heading' },
    {
      ...nativeProseItem('[1] A. Author. An independent research article.', 60, 350, 350),
      fontName: 'Body'
    }
  ]
  if (fault === 'missing caption') parts[12].str = 'Independent results'
  if (fault === 'distant caption') parts[12].transform[5] -= 80
  if (fault === 'missing column') parts[1].str = ''
  if (fault === 'missing row') for (const part of parts.slice(6, 9)) part.str = ''
  if (fault === 'missing font') delete parts[1].fontName
  if (fault === 'missing ascent') delete parts[1].fontAscent
  if (fault === 'ascent mismatch') parts[1].fontAscent = 0.8
  if (fault === 'descent mismatch') parts[1].fontDescent = -0.2
  if (fault === 'shear') parts[2].transform[2] = 1
  if (fault === 'outside page') parts[2].transform[4] = -1
  if (fault === 'foreign source') parts.splice(12, 0, grid('Foreign', 500, 205, 30, true))
  const before = structuredClone(parts),
    result = extractDocument(document([page(parts)]))
  const explanation = result.units.find((unit) => unit.source.startsWith('This ordinary'))!
  expect(!!explanation.sourceOnly).toBe(fault !== 'complete')
  expect(result.units.find((unit) => unit.source.startsWith('[1] A. Author'))?.sourceOnly).toBe(
    true
  )
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    parts.flatMap((part, index) => (part.str.trim() ? ['1:' + index] : [])).sort()
  )
  expect(parts).toEqual(before)
})

const closedReferenceItem = (...args: Parameters<typeof item>): PdfLayoutTextItem => ({
  ...nativeProseItem(...args),
  fontName: 'Body'
})

test.each([
  'complete',
  'no-witness',
  'heading-font',
  'boundary',
  'foreign',
  'metrics',
  'unicode',
  'citation',
  'gap'
])(
  'restores only a closed ordinary preamble with an independent native section witness: %s',
  (variation) => {
    const prose = [
      'The writers used ordinary editing tools to revise the wording',
      'of this report while retaining responsibility for every claim.',
      'All observations and experimental decisions were made by the',
      'authors before the final language review was performed.',
      'The tools did not design the study or collect any observations.',
      'They were used only to improve grammar and sentence structure.'
    ]
    const part = (
      str: string,
      x: number,
      y: number,
      width: number,
      size = 11,
      fontName = 'Body'
    ) => ({ ...nativeProseItem(str, x, y, width, size), fontName })
    const paragraph = () =>
      prose.map((s, i) => part(s, 60, 105 + i * 14, i === prose.length - 1 ? 215 : 220))
    const before = [
      part('1 Findings', 60, 80, 80, 12, 'Heading'),
      ...paragraph(),
      part('References', 60, 300, 80, 12, 'Heading'),
      part('[1] A. Writer. A cited journal article. 2025.', 60, 325, 220)
    ]
    const target = [
      part('Editorial Assistance', 60, 80, 120, 12, 'Heading'),
      ...paragraph(),
      part('Appendix Materials', 60, 220, 120, 12, 'Heading'),
      part('A. Writer. Another cited journal article. 2025.', 330, 100, 220)
    ]
    if (variation === 'no-witness') before[0].fontName = 'Other'
    if (variation === 'heading-font') target[0].fontName = 'Other'
    if (variation === 'boundary') target[7].str = 'Unrelated Notes'
    if (variation === 'foreign') target.push(part('foreign', 90, 130, 40))
    if (variation === 'metrics') target[2].fontAscent = Number.NaN
    if (variation === 'unicode') target[2].str += '\uFFFD'
    if (variation === 'citation') target[1].str = '[2] ' + target[1].str
    if (variation === 'gap') target[3].transform[5] -= 20
    const pages = [page(before), page(target, 2)],
      result = extractDocument(document(pages))
    expect(!!result.units.find((u) => u.items.includes('2:0'))?.sourceOnly).toBe(
      variation !== 'complete'
    )
    expect(!!result.units.find((u) => u.items.includes('2:1'))?.sourceOnly).toBe(
      variation !== 'complete'
    )
    if (variation === 'complete') {
      expect(result.units.find((u) => u.items.includes('2:0'))?.preserve).toBeUndefined()
      expect(result.units.find((u) => u.items.includes('2:1'))?.preserve).toBeUndefined()
    }
    expect(result.units.find((u) => u.items.includes('1:8'))?.sourceOnly).toBe(true)
    const keys = result.units.flatMap((u) => u.items)
    expect(keys.length).toBe(new Set(keys).size)
    expect(keys.length).toBe(before.length + target.length)
  }
)

test.each([
  'complete',
  'missing-font',
  'missing-metrics',
  'wrong-number',
  'vertical-scale',
  'previous-vertical-scale',
  'foreign-ink',
  'different-column'
])('requires complete native context for short closed proof references: %s', (fault) => {
  const previous = closedReferenceItem(
    '(2) By the preceding lemma the asserted bound follows immediately.',
    60,
    180,
    400
  )
  const current = closedReferenceItem('(3) Follows from (2).', 60, 192, 100)
  const parts = [previous, current]
  if (fault === 'missing-font') delete current.fontName
  if (fault === 'missing-metrics') delete (current as PdfLayoutTextItem).fontAscent
  if (fault === 'wrong-number')
    previous.str = '(1) By the preceding lemma the asserted bound follows immediately.'
  if (fault === 'different-column') previous.transform[4] = 300
  if (fault === 'vertical-scale') current.transform[3] = 20
  if (fault === 'previous-vertical-scale') previous.transform[3] = 20
  if (fault === 'foreign-ink') parts.push(closedReferenceItem('x', 80, 192, 8))
  const result = extractDocument(document([page(parts)]))
  expect(result.units.find((unit) => unit.items.includes('1:1'))?.sourceOnly === true).toBe(
    fault !== 'complete'
  )
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(parts.map((_, i) => '1:' + i))
})

test.each([
  'complete',
  'missing-font',
  'missing-metrics',
  'unclosed-citation',
  'different-baseline',
  'foreign-ink',
  'no-hyphen',
  'vertical-scale',
  'previous-vertical-scale'
])('requires a full native paragraph before a split citation tail: %s', (fault) => {
  const parts = [
    closedReferenceItem(
      'The complete argument now recalls the relevant assumptions and observa-',
      60,
      180,
      450
    ),
    closedReferenceItem('tions from [', 60, 192, 55, 10, false),
    { ...closedReferenceItem('12', 115, 192, 10, 10, false), fontName: 'Citation' },
    closedReferenceItem('].', 125, 192, 8)
  ]
  if (fault === 'missing-font') delete parts[2].fontName
  if (fault === 'missing-metrics') delete (parts[2] as PdfLayoutTextItem).fontDescent
  if (fault === 'unclosed-citation') parts[3].str = '.'
  if (fault === 'different-baseline') parts[2].transform[5] -= 5
  if (fault === 'vertical-scale') parts[2].transform[3] = 20
  if (fault === 'previous-vertical-scale') parts[0].transform[3] = 20
  if (fault === 'foreign-ink') parts.push(closedReferenceItem('x', 75, 192, 8))
  if (fault === 'no-hyphen')
    parts[0].str = 'The complete argument now recalls the relevant assumptions and observations.'
  const result = extractDocument(document([page(parts)]))
  expect(result.units.find((unit) => unit.items.includes('1:1'))?.sourceOnly === true).toBe(
    fault !== 'complete'
  )
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(parts.map((_, i) => '1:' + i))
})

test.each([
  'complete',
  'bibliography-entry',
  'missing-font',
  'same-font',
  'unfinished',
  'mixed-page'
])('requires a complete native caption-only page after references: %s', (fault) => {
  const caption = [
    { ...nativeProseItem('Figure 1.', 60, 400, 50, 10, false), fontName: 'Label' },
    {
      ...nativeProseItem(
        'The measured response remains stable across all independently sampled groups.',
        112,
        400,
        420
      ),
      fontName: 'Body'
    }
  ]
  if (fault === 'bibliography-entry') caption[0].str = '[1] Figure'
  if (fault === 'missing-font') caption[1].fontName = ''
  if (fault === 'same-font') caption[0].fontName = 'Body'
  if (fault === 'unfinished') caption[1].str = caption[1].str.slice(0, -1)
  if (fault === 'mixed-page')
    caption.push({
      ...nativeProseItem(
        '[2] Another author and an independent bibliographic entry.',
        60,
        500,
        420
      ),
      fontName: 'Body'
    })
  const result = extractDocument({
    pages: [
      page([
        item('References', 60, 80, 100, 12),
        item('[1] A. Writer. A complete synthetic citation.', 60, 120, 420)
      ]),
      page(caption, 2)
    ]
  })
  expect(result.units.find((u) => u.items.includes('2:0'))?.sourceOnly === true).toBe(
    fault !== 'complete'
  )
  expect(result.units.find((u) => u.source.startsWith('[1] A.'))?.sourceOnly).toBe(true)
  expect(result.units.find((u) => u.source.startsWith('[1] A.'))?.preserve).toBe('reference')
  if (fault === 'complete')
    expect(result.units.find((u) => u.items.includes('2:0'))?.preserve).toBeUndefined()
})

test.each(['complete', 'no-caption', 'missing-font', 'unclosed', 'math'])(
  'restores an ordinary wrapped caption noun only with repeated native panel labels: %s',
  (fault) => {
    const parts = [
      {
        ...nativeProseItem(
          'Figure 1. The complete comparison is summarized in the following panels.',
          60,
          88,
          480
        ),
        fontName: 'Body'
      },
      {
        ...nativeProseItem(
          'The measured signal is shown with the corresponding recorded',
          60,
          100,
          480
        ),
        fontName: 'Body'
      },
      { ...nativeProseItem('responses (', 60, 112, 58, 10, false), fontName: 'Body' },
      { ...nativeProseItem('A', 118, 112, 7, 10, false), fontName: 'Label' },
      {
        ...nativeProseItem(
          '). The independent groups were measured using the same procedure and',
          125,
          112,
          415
        ),
        fontName: 'Body'
      },
      { ...nativeProseItem('the comparison groups (', 60, 124, 110, 10, false), fontName: 'Body' },
      { ...nativeProseItem('B', 170, 124, 7, 10, false), fontName: 'Label' },
      {
        ...nativeProseItem(
          ') demonstrate the stability of these complete observations.',
          177,
          124,
          363
        ),
        fontName: 'Body'
      }
    ]
    if (fault === 'no-caption')
      parts[0].str = 'The measured signal is shown with the corresponding recorded'
    if (fault === 'missing-font') parts[3].fontName = ''
    if (fault === 'unclosed')
      parts[4].str = 'The independent groups were measured using the same procedure.'
    if (fault === 'math') parts[3].str = 'x+y'
    const result = extractDocument({ pages: [page(parts)] })
    const owner = result.units.find((u) => u.items.includes('1:2'))!
    if (fault === 'complete')
      expect(
        owner.sourceOnly,
        JSON.stringify(result.units.map((u) => ({ s: u.source, so: u.sourceOnly, items: u.items })))
      ).not.toBe(true)
    else expect(result.units.some((u) => u.sourceOnly && u.items.includes('1:3'))).toBe(true)
    expect(result.units.flatMap((u) => u.items).sort()).toEqual(
      parts.map((_, i) => '1:' + i).sort()
    )
  }
)

test('keeps an ordinary native noun before a parenthesized document path translatable', () => {
  const parts = [
    {
      ...nativeProseItem(
        'The complete experimental procedure is described in our published guidance',
        60,
        166,
        480
      ),
      fontName: 'Body'
    },
    { ...nativeProseItem('document (', 60, 180, 52, 10, false), fontName: 'Body' },
    { ...nativeProseItem('docs/security.md', 112, 180, 85, 10, false), fontName: 'Code' },
    {
      ...nativeProseItem(
        ') identifies the complete procedure for handling reported concerns.',
        197,
        180,
        343
      ),
      fontName: 'Body'
    }
  ]
  const result = extractDocument({ pages: [page(parts)] })
  const owner = result.units.find((unit) => unit.items.includes('1:1'))!
  expect(owner).toBeDefined()
  expect(owner.sourceOnly).not.toBe(true)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(parts.map((_, i) => `1:${i}`))
  expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
    parts.map((part) => part.str).sort()
  )
})

test.each([
  'missing-font',
  'body-font-mismatch',
  'missing-metric',
  'unknown-metric',
  'foreign-missing-metric',
  'descent-overlap',
  'crossing-extent',
  'rotated-foreign',
  'unclosed-path',
  'math',
  'foreign-ink',
  'separate-paragraph',
  'wide-gap',
  'zero-width',
  'unknown-position'
])('keeps a parenthesized noun source-only without full prose proof: %s', (variation) => {
  const parts = [
    {
      ...nativeProseItem(
        'The complete experimental procedure is described in our published guidance',
        60,
        166,
        480
      ),
      fontName: 'Body'
    },
    { ...nativeProseItem('document (', 60, 180, 52, 10, false), fontName: 'Body' },
    { ...nativeProseItem('docs/security.md', 112, 180, 85, 10, false), fontName: 'Code' },
    {
      ...nativeProseItem(
        ') identifies the complete procedure for handling reported concerns.',
        197,
        180,
        343
      ),
      fontName: 'Body'
    }
  ]
  if (variation === 'descent-overlap') {
    for (const part of parts) Object.assign(part, { fontAscent: 1, fontDescent: -0.2 })
    parts.push({ ...nativeProseItem('foreign', 300, 185, 40, 4), fontName: 'Other' })
  }
  if (variation === 'missing-metric') Object.assign(parts[1], { fontDescent: undefined })
  if (variation === 'unknown-metric') parts[1].fontDescent = Number.NaN
  if (variation === 'foreign-missing-metric')
    parts.push(
      Object.assign(
        { ...nativeProseItem('foreign', 200, 200, 20), fontName: 'Other' },
        { fontDescent: undefined }
      )
    )
  if (variation === 'missing-font') parts[1].fontName = ''
  if (variation === 'body-font-mismatch') parts[0].fontName = 'Other'
  if (variation === 'crossing-extent' || variation === 'rotated-foreign') {
    const foreign = { ...nativeProseItem('foreign', 300, 200, 40, 30), fontName: 'Other' }
    if (variation === 'rotated-foreign')
      foreign.transform = [0, 30, -30, 0, 300, foreign.transform[5]]
    parts.push(foreign)
  }
  if (variation === 'unclosed-path')
    parts[3].str = 'identifies the complete procedure for handling reported concerns.'
  if (variation === 'math') parts[2].str = 'x/y + z'
  if (variation === 'foreign-ink')
    parts.push({ ...nativeProseItem('independent', 300, 176, 40), fontName: 'Other' })
  if (variation === 'separate-paragraph') parts[0].str += '.'
  if (variation === 'wide-gap') parts[2].transform[4] += 8
  if (variation === 'zero-width')
    parts.push({ ...nativeProseItem('foreign', 200, 174, 0), fontName: 'Other' })
  if (variation === 'unknown-position')
    parts.push({ ...nativeProseItem('foreign', Number.NaN, 174, 20), fontName: 'Other' })
  const result = extractDocument({ pages: [page(parts)] })
  expect(result.units.find((unit) => unit.items.includes('1:1'))?.sourceOnly).toBe(true)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(parts.map((_, i) => '1:' + i))
})

test.each(['complete', 'missing-metric', 'shear', 'far-index', 'word-base', 'foreign-ink'])(
  'protects a separately owned word subscript only with complete native attachment: %s',
  (variation) => {
    const parts = [
      { ...nativeProseItem('μ', 150, 170, 6, 10, false), fontName: 'Math' },
      { ...nativeProseItem('max', 156.005, 171.5, 15, 7, false), fontName: 'Script' },
      { ...nativeProseItem('largest allowed rate', 231, 170, 90, 10), fontName: 'Body' }
    ]
    if (variation === 'missing-metric') parts[1].fontDescent = Number.NaN
    if (variation === 'shear') parts[1].transform[2] = 2
    if (variation === 'far-index') parts[1].transform[4] += 10
    if (variation === 'word-base') parts[0].str = 'word'
    if (variation === 'foreign-ink')
      parts.push({ ...nativeProseItem('note', 160, 170, 20, 4), fontName: 'Other' })
    const result = extractDocument(document([page(parts)]))
    const script = result.units.find((unit) => unit.items.includes('1:1'))!
    expect(script.sourceOnly === true).toBe(variation === 'complete')
    expect(result.units.find((unit) => unit.items.includes('1:2'))?.sourceOnly).not.toBe(true)
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      parts.map((_, index) => `1:${index}`).sort()
    )
  }
)

test.each([
  'complete',
  'panel-caption',
  'wrapped-caption',
  'missing-metric',
  'font',
  'ordinary-prose',
  'foreign-ink',
  'no-witness'
])(
  'keeps a complete supplementary caption eligible after references with independent native proof: %s',
  (variation) => {
    const caption = (number: number) => [
      { ...nativeProseItem(`Fig. S${number}.`, 60, 650, 30, 8, false), fontName: 'Caption' },
      {
        ...nativeProseItem(
          'A complete drawing shows the dimensions of both independently measured components.',
          95,
          650,
          400,
          8,
          false
        ),
        fontName: 'Caption'
      }
    ]
    const target = [
      { ...nativeProseItem('Bolt A', 150, 200, 40, 10), fontName: 'Diagram' },
      ...caption(2)
    ]
    if (variation === 'panel-caption') target[2].str = '(a) ' + target[2].str
    if (variation === 'wrapped-caption') {
      target[2].str = 'A complete drawing shows the dimensions of both independently'
      target[2].hasEOL = true
      target.push({
        ...nativeProseItem('measured components.', 60, 659, 110, 8, false),
        fontName: 'Caption'
      })
    }
    if (variation === 'missing-metric') target[1].fontDescent = Number.NaN
    if (variation === 'font') target[2].fontName = 'Other'
    if (variation === 'ordinary-prose')
      target[0].str = 'This is an independent complete explanatory paragraph with ordinary prose.'
    if (variation === 'foreign-ink')
      target.push({ ...nativeProseItem('foreign', 200, 648, 30, 4), fontName: 'Other' })
    const pages = [
      page(caption(1)),
      page(
        [
          { ...nativeProseItem('References', 60, 100, 100, 14), fontName: 'Heading' },
          {
            ...nativeProseItem('[1] A. Author. A complete journal entry.', 60, 130, 350),
            fontName: 'Citation'
          }
        ],
        2
      ),
      page(target, 3)
    ]
    if (variation === 'no-witness') pages[0].items[0].str = 'Unrelated label'
    const result = extractDocument(document(pages))
    const owner = result.units.find((unit) => unit.items.includes('3:1'))!
    expect(owner.sourceOnly === true).toBe(
      !['complete', 'panel-caption', 'wrapped-caption'].includes(variation)
    )
    expect(result.units.find((unit) => unit.items.includes('2:1'))?.sourceOnly).toBe(true)
    expect(result.units.find((unit) => unit.items.includes('3:0'))?.sourceOnly).toBe(true)
    const keys = result.units.flatMap((unit) => unit.items)
    expect(keys.length).toBe(new Set(keys).size)
    expect(keys.length).toBe(pages.reduce((count, p) => count + p.items.length, 0))
  }
)

test.each([
  'complete',
  'different-heading-font',
  'descent-overlap',
  'missing-section',
  'foreign-ink',
  'crossing-extent',
  'rotated-foreign'
])('uses complete native post-reference section proof: %s', (variation) => {
  const fontItem = (str: string, y: number, width: number, fontName = 'Body') => ({
    ...nativeProseItem(str, 60, y, width, 11.04, false),
    fontName,
    fontAscent: 0.77,
    fontDescent: -0.23
  })
  const pages = [
    page([
      { ...nativeProseItem('References', 60, 100, 120, 14), fontName: 'Heading' },
      fontItem(
        '[1] A. Author. A synthetic journal article with a complete bibliography citation.',
        130,
        480,
        'Citation'
      ),
      ...Array.from({ length: 6 }, (_, i) =>
        fontItem(
          '[2] A further synthetic bibliography entry in a research journal.',
          143 + i * 13,
          480,
          'Citation'
        )
      ),
      fontItem('Acknowledgements', 275, 105, 'Bold'),
      fontItem(
        'This work received support from the institutional research programme and the',
        292,
        480
      ),
      fontItem('associated funding programme.', 305, 160),
      fontItem('Author contributions', 330, 110, 'Bold'),
      fontItem('The authors designed the experiment and reviewed the complete analysis.', 347, 480),
      fontItem(
        'All authors discussed the results and revised the complete final manuscript.',
        360,
        480
      ),
      fontItem('Competing interests', 385, 108, 'Bold'),
      fontItem('The authors report no competing interests.', 402, 270)
    ])
  ]
  if (variation === 'crossing-extent' || variation === 'rotated-foreign') {
    const foreign = { ...nativeProseItem('foreign', 300, 420, 40, 30), fontName: 'Other' }
    if (variation === 'rotated-foreign')
      foreign.transform = [0, 30, -30, 0, 300, foreign.transform[5]]
    pages[0].items.push(foreign)
  }
  if (variation === 'descent-overlap')
    pages[0].items.push({ ...nativeProseItem('foreign', 200, 407, 40, 4), fontName: 'Other' })
  if (variation === 'different-heading-font') pages[0].items[11].fontName = 'Other'
  if (variation === 'missing-section') pages[0].items[14].str = 'Ordinary journal title'
  if (variation === 'foreign-ink')
    pages[0].items.push({ ...nativeProseItem('unrelated', 500, 303, 45), fontName: 'Other' })
  const result = extractDocument(document(pages))
  expect(result.units.find((unit) => unit.items.includes('1:8'))?.sourceOnly === true).toBe(
    variation !== 'complete'
  )
  expect(result.units.find((unit) => unit.items.includes('1:1'))?.sourceOnly).toBe(true)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    pages[0].items.map((_, i) => '1:' + i).sort()
  )
})

test.each(['ToolName [37', 'Hence Eq. (2.4)', 'From Eq. (B.2),', 'Equations (B.1) and (B.3)'])(
  'keeps a complete native prose reference translatable: %s',
  (source) => {
    const citation = source.includes('[')
    const parts = [
      {
        ...nativeProseItem(
          'The complete reasoning follows from the preceding argument and the',
          60,
          166,
          480
        ),
        fontName: 'Body'
      },
      { ...nativeProseItem(source, 60, 180, 140, 10, false), fontName: 'Body' },
      {
        ...nativeProseItem(
          citation
            ? '] provides a complete account of the fully documented experimental procedure.'
            : 'provides a complete account of the fully documented experimental procedure.',
          200,
          180,
          340
        ),
        fontName: 'Body'
      }
    ]
    const result = extractDocument({ pages: [page(parts)] })
    expect(result.units.find((unit) => unit.items.includes('1:1'))?.sourceOnly).not.toBe(true)
  }
)

test.each(['complete', 'missing-font', 'unclosed-row', 'missing-peer', 'unknown-position'])(
  'separates only a complete native prose connector: %s',
  (variation) => {
    const parts = [
      {
        ...nativeProseItem(
          'This complete explanatory paragraph establishes the body font and ordinary prose context.',
          60,
          150,
          480
        ),
        fontName: 'Body'
      },
      {
        ...nativeProseItem(
          'The preceding argument gives the required estimate for every admissible parameter.',
          60,
          164,
          480
        ),
        fontName: 'Body'
      },
      { ...nativeProseItem('and therefore', 60, 190, 75, 10, false), fontName: 'Body' },
      { ...nativeProseItem('x', 138, 190, 8, 10, false), fontName: 'Math' },
      { ...nativeProseItem('≤', 150, 190, 8, 10, false), fontName: 'Symbols' },
      { ...nativeProseItem('y', 162, 190, 8), fontName: 'Math' }
    ]
    if (variation === 'missing-font') parts[2].fontName = ''
    if (variation === 'unclosed-row') parts[5].hasEOL = false
    if (variation === 'missing-peer') parts[0].fontName = 'Other'
    if (variation === 'unknown-position')
      parts.push({ ...nativeProseItem('foreign', Number.NaN, 188, 25), fontName: 'Other' })
    const result = extractDocument(document([page(parts)]))
    const prose = result.units.find((unit) => unit.items.includes('1:2'))!
    if (variation === 'complete') {
      expect(prose.source).toBe('and therefore')
      expect(prose.sourceOnly).not.toBe(true)
    } else expect(prose.sourceOnly).toBe(true)
    expect(
      result.units
        .filter((unit) => unit.items.some((key) => ['1:3', '1:4', '1:5'].includes(key)))
        .every((unit) => unit.sourceOnly)
    ).toBe(true)
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(parts.map((_, i) => '1:' + i))
  }
)

test.each([
  'complete',
  'different-font',
  'incomplete-parenthesis',
  'math-continuation',
  'mathematical-function',
  'unspecified-quantity',
  'unknown-position'
])('requires complete native prose date context: %s', (variation) => {
  const parts = [
    {
      ...nativeProseItem(
        'The complete measurement was calculated for a representative winter',
        60,
        150,
        480
      ),
      fontName: 'Body'
    },
    { ...nativeProseItem('day (1/1) and', 60, 168, 75, 10, false), fontName: 'Body' },
    {
      ...nativeProseItem(
        'the representative summer day (8/1) in the complete calendar record.',
        138,
        168,
        400
      ),
      fontName: 'Body'
    }
  ]
  if (variation === 'mathematical-function') parts[1].str = 'log (1/1) and'
  if (variation === 'unspecified-quantity') parts[1].str = 'value (1/1) and'
  if (variation === 'different-font') parts[2].fontName = 'Math'
  if (variation === 'incomplete-parenthesis')
    parts[2].str = 'the representative summer day (8/1 in the complete calendar record.'
  if (variation === 'math-continuation')
    parts[2].str = 'x = y + z + the complete mathematical expression follows.'
  if (variation === 'unknown-position')
    parts.push({ ...nativeProseItem('foreign', Number.NaN, 168, 30), fontName: 'Other' })
  const result = extractDocument(document([page(parts)]))
  expect(result.units.find((unit) => unit.items.includes('1:1'))?.sourceOnly === true).toBe(
    variation !== 'complete'
  )
})

test.each([
  'different-font',
  'unknown-position',
  'zero-width',
  'competing-ink',
  'insufficient-prose',
  'descent-overlap',
  'crossing-extent',
  'rotated-foreign',
  'negative-advance'
])('does not release a named equation reference without native context: %s', (variation) => {
  const parts = [
    {
      ...nativeProseItem(
        'The complete reasoning follows from the preceding argument and the',
        60,
        166,
        480
      ),
      fontName: 'Body'
    },
    { ...nativeProseItem('Hence Eq. (2.4)', 60, 180, 140, 10, false), fontName: 'Body' },
    {
      ...nativeProseItem(
        'provides a complete account of the fully documented experimental procedure.',
        200,
        180,
        340
      ),
      fontName: 'Body'
    }
  ]
  if (variation === 'negative-advance')
    parts.push({ ...nativeProseItem('foreign', 300, 220, -240, 50), fontName: 'Other' })
  if (variation === 'different-font') parts[1].fontName = 'Math'
  if (variation === 'insufficient-prose') parts[0].str = 'A brief heading'
  if (variation === 'descent-overlap') {
    for (const part of parts) Object.assign(part, { fontAscent: 1, fontDescent: -0.2 })
    parts.push({ ...nativeProseItem('foreign', 100, 185, 20, 4), fontName: 'Other' })
  }
  if (variation === 'crossing-extent' || variation === 'rotated-foreign') {
    const foreign = { ...nativeProseItem('foreign', 100, 200, 20, 30), fontName: 'Other' }
    if (variation === 'rotated-foreign')
      foreign.transform = [0, 30, -30, 0, 100, foreign.transform[5]]
    parts.push(foreign)
  }
  if (variation === 'unknown-position')
    parts.push({ ...nativeProseItem('foreign', Number.NaN, 180, 30), fontName: 'Other' })
  if (variation === 'zero-width')
    parts.push({ ...nativeProseItem('foreign', 100, 180, 0), fontName: 'Other' })
  if (variation === 'competing-ink')
    parts.push({ ...nativeProseItem('x', 100, 180, 10), fontName: 'Math' })
  const result = extractDocument(document([page(parts)]))
  expect(result.units.find((unit) => unit.items.includes('1:1'))?.sourceOnly).toBe(true)
})

test('reads each symbolic prefix before its complete native prose suffix and the next row', () => {
  const parts = [
    { ...item('U − 1 | g(U)', 60, 180, 80, 10, false), fontName: 'Math' },
    {
      ...item(
        '. This first complete argument continues directly after the expression.',
        140,
        180,
        360
      ),
      fontName: 'Body'
    },
    { ...item('and β3 = 1', 60, 197.4, 60, 10, false), fontName: 'Math' },
    {
      ...item(
        '. This second complete argument follows its own expression in order.',
        120,
        197.4,
        380
      ),
      fontName: 'Body'
    },
    { ...item('U3 − 1 = (U + 1)(U2 + U + 1),', 60, 214.8, 190, 10, false), fontName: 'Math' },
    { ...item(', the final consequence now follows.', 250, 214.8, 250), fontName: 'Body' }
  ]
  const result = extractDocument({ pages: [page(parts)] })
  expect(result.units.map((unit) => unit.items)).toEqual(parts.map((_, i) => [`1:${i}`]))
  expect(result.units.flatMap((unit) => unit.originalStrings)).toEqual(
    parts.map((part) => part.str)
  )
  expect(
    result.units
      .filter((unit) => [0, 2, 4].some((i) => unit.items.includes(`1:${i}`)))
      .every((unit) => unit.sourceOnly)
  ).toBe(true)
})

test('retains symbolic source policy when a native prose suffix separates a leading formula condition', () => {
  const parts = [
    item('of [−2/7, 2/7] × Vm(2/7)', 60, 180, 108, 10, false),
    item(
      '. This complete argument follows the expression and gives the next conclusion.',
      168,
      180,
      360
    ),
    item('For (β, γ) ∈ H0 × (0, γ0]', 60, 192, 106, 10, false)
  ].map((part) => ({ ...part, fontName: 'Body' }))
  const result = extractDocument({ pages: [page(parts)] })
  expect(result.units.map((unit) => unit.items)).toEqual(parts.map((_, i) => [`1:${i}`]))
  expect(result.units.find((unit) => unit.items.includes('1:2'))?.sourceOnly).toBe(true)
  expect(result.units.flatMap((unit) => unit.originalStrings)).toEqual(
    parts.map((part) => part.str)
  )
})

test('keeps alternating native introductions and centered equations in a complete single-column frame', () => {
  const parts = [
    item(
      'A full width paragraph provides an independent single column frame for the following displayed equations.',
      60,
      120,
      480
    ),
    item('The first result is defined as', 60, 180, 150),
    item('x = a + b', 280, 210, 80),
    item('or equivalently as', 60, 240, 85),
    item('y = c + d', 280, 270, 80),
    item(
      'A closing full width paragraph returns to the same complete column and explains the two displayed expressions.',
      60,
      310,
      480
    )
  ].map((part) => ({ ...part, fontName: 'Body' }))
  const result = extractDocument({ pages: [page(parts)] })
  expect(result.units.map((unit) => unit.items)).toEqual(parts.map((_, i) => [`1:${i}`]))
})

test('finishes both complete native author bands before entering two-column body text', () => {
  const parts = [
    item('A generic title across the complete two column page', 80, 70, 440, 16),
    item('First Author', 130, 110, 100, 12),
    item('First Institute', 120, 124, 120),
    item('North City', 135, 138, 90),
    item('first@example.test', 115, 152, 130),
    item('Second Author', 370, 110, 100, 12),
    item('Second Institute', 360, 124, 120),
    item('South City', 375, 138, 90),
    item('second@example.test', 355, 152, 130),
    item('Abstract', 60, 180, 80, 12),
    item(
      'This left column begins a complete ordinary paragraph with enough words to establish the native body frame',
      60,
      210,
      220
    ),
    item(
      'and then continues down the left column before it reaches the next column in the document.',
      60,
      224,
      220
    ),
    item(
      'A second independent left paragraph provides the rest of the explanation for the reader.',
      60,
      270,
      220
    ),
    item(
      'The right column begins with the continuation of the ordinary body paragraph printed on the other side',
      320,
      180,
      220
    ),
    item(
      'and completes the explanation using the remaining source words in this native column.',
      320,
      194,
      220
    ),
    item(
      'A second right paragraph demonstrates that the column is independent below the complete author band.',
      320,
      240,
      220
    )
  ].map((part) => ({ ...part, fontName: 'Body' }))
  const result = extractDocument({ pages: [page(parts)] })
  expect(result.units.flatMap((unit) => unit.items).slice(0, 9)).toEqual(
    parts.slice(0, 9).map((_, i) => `1:${i}`)
  )
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    parts.map((_, i) => `1:${i}`).sort()
  )
})

const supplementaryBoundaryPages = () => {
  const named = (part: ReturnType<typeof item>, fontName: string) => ({ ...part, fontName })
  const pages = [
    page([
      named(item('References', 60, 100, 100, 14), 'Heading'),
      named(
        item(
          '[1] A. Example. A complete bibliographic record with a sufficiently long ordinary title and the full details of its publication.',
          60,
          130,
          480
        ),
        'Body'
      )
    ]),
    page(
      [
        named(item('Supplementary Information for:', 130, 90, 340, 16), 'Title'),
        named(
          item('A generic explanatory study of measured signals and their', 110, 110, 380, 16),
          'Title'
        ),
        named(
          item(
            'independently repeated experimental observations across several controlled conditions',
            110,
            130,
            380,
            16
          ),
          'Title'
        ),
        named(item('First Author and Second Author', 170, 170, 260), 'Body'),
        named(item('Institute of Experimental Measurements', 150, 190, 300), 'Body'),
        named(item('Supplementary Note 1: additional results', 60, 250, 280, 14), 'Heading'),
        named(item('Forward results', 60, 290, 120, 12), 'Heading'),
        named(
          item(
            'These additional experiments describe complete new results and provide sufficient explanatory text for the reader to interpret all measured values in the following comparison table.',
            60,
            320,
            480
          ),
          'Body'
        )
      ],
      2
    )
  ]
  return pages
}
test('a complete multiline supplementary title and numbered note end bibliography before ordinary body', () => {
  const pages = supplementaryBoundaryPages()
  const result = extractDocument({ pages })
  expect(
    result.units.find((unit) => unit.source.startsWith('These additional'))?.sourceOnly
  ).not.toBe(true)
  expect(result.units.find((unit) => unit.source.startsWith('[1]'))?.sourceOnly).toBe(true)
})

test.each([
  'body font title',
  'not first content',
  'missing note',
  'small note',
  'narrow body without peer',
  'citation body',
  'unfinished body',
  'foreign title font'
])(
  'does not infer a supplementary boundary from incomplete native section evidence: %s',
  (fault) => {
    const pages = supplementaryBoundaryPages(),
      parts = pages[1].items
    if (fault === 'body font title')
      for (const part of parts.slice(0, 3)) {
        part.height = 10
        part.transform[0] = part.transform[3] = 10
      }
    if (fault === 'not first content')
      parts.unshift({
        ...item(
          'Earlier independent native text remains part of this reference page.',
          60,
          60,
          480
        ),
        fontName: 'Body'
      })
    if (fault === 'missing note') parts[5].str = 'Additional measured results'
    if (fault === 'small note') {
      parts[5].height = 10
      parts[5].transform[0] = parts[5].transform[3] = 10
    }
    if (fault === 'narrow body without peer') parts[7].width = 200
    if (fault === 'citation body') parts[7].str = '[2] Example Author. ' + parts[7].str
    if (fault === 'unfinished body') parts[7].str = parts[7].str.slice(0, -1)
    if (fault === 'foreign title font') parts[2].fontName = 'Other'
    const result = extractDocument({ pages })
    const body = result.units.find((unit) =>
      unit.originalStrings.some((s) => s.includes('These additional experiments'))
    )!
    expect(body.sourceOnly).toBe(true)
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      pages.flatMap((p) => p.items.map((_, i) => `${p.page}:${i}`)).sort()
    )
  }
)

test.each([
  'native column streams',
  'no independent frame',
  'right prose instead of equations',
  'foreign source inside interval'
])('does not replace a column cut without a complete alternating equation packet: %s', (fault) => {
  const parts = [
    item(
      'A full width paragraph provides an independent single column frame for the following displayed equations.',
      60,
      120,
      480
    ),
    item('The first result is defined as', 60, 180, 150),
    item('x = a + b', 280, 210, 80),
    item('or equivalently as', 60, 240, 85),
    item('y = c + d', 280, 270, 80),
    item(
      'A closing full width paragraph returns to the same complete column and explains the two displayed expressions.',
      60,
      310,
      480
    )
  ].map((part) => ({ ...part, fontName: 'Body' }))
  if (fault === 'native column streams') [parts[2], parts[3]] = [parts[3], parts[2]]
  if (fault === 'no independent frame') {
    parts[0].width = 150
    parts[5].width = 150
  }
  if (fault === 'right prose instead of equations') {
    parts[2].str = 'A separate description'
    parts[4].str = 'Another separate description'
  }
  if (fault === 'foreign source inside interval')
    parts.splice(3, 0, { ...item('note', 550, 230, 30), fontName: 'Body' })
  const result = extractDocument({ pages: [page(parts)] })
  expect(result.units.findIndex((unit) => unit.source === 'or equivalently as')).toBeLessThan(
    result.units.findIndex((unit) =>
      unit.originalStrings.includes(parts.find((part) => part.transform[4] === 280)!.str)
    )
  )
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    parts.map((_, i) => `1:${i}`).sort()
  )
})

test('keeps independent column metadata with its own later native body stream', () => {
  const parts = [
    item('Left column heading', 120, 110, 120, 12),
    item('Local institution', 120, 124, 120),
    item('Northern city', 135, 138, 90),
    item('left@example.test', 115, 152, 130),
    item(
      'This left column begins an ordinary independent paragraph with enough words to establish its native body frame',
      60,
      210,
      220
    ),
    item(
      'and then continues down the same column to finish its complete separate discussion.',
      60,
      224,
      220
    ),
    item('Right column heading', 360, 110, 120, 12),
    item('Local institution', 360, 124, 120),
    item('Southern city', 375, 138, 90),
    item('right@example.test', 355, 152, 130),
    item(
      'This right column begins another ordinary independent paragraph with enough words to establish its native body frame',
      320,
      210,
      220
    ),
    item(
      'and then continues down the same column to finish its complete separate discussion.',
      320,
      224,
      220
    )
  ].map((part) => ({ ...part, fontName: 'Body' }))
  const result = extractDocument({ pages: [page(parts)] })
  const order = result.units.flatMap((unit) => unit.items)
  expect(order.indexOf('1:5')).toBeLessThan(order.indexOf('1:6'))
  expect(order.sort()).toEqual(parts.map((_, i) => `1:${i}`).sort())
})
const item = (str: string, x: number, y: number, width = 240, size = 10, hasEOL = true) => ({
  str,
  width,
  height: size,
  dir: 'ltr',
  hasEOL,
  transform: [size, 0, 0, size, x, 800 - y]
})
const page = (items: PdfLayoutPage['items'], n = 1) => ({
  page: n,
  width: 600,
  height: 800,
  rotation: 0,
  items
})
const document = (pages: PdfLayoutPage[]) => ({ id: 'synthetic', sha256: 'fixture', pages })

test('keeps a native ragged cited noun tail in its unfinished body paragraph', () => {
  const items = [
    item(
      'A continuing discussion explains how repeated investment can support useful outcomes',
      60,
      150,
      466,
      12
    ),
    item(
      'The common framework gives every participant a reliable way to build a',
      60,
      164,
      444,
      12
    ),
    item('market [2].', 60, 178, 60, 12)
  ].map((part) => ({ ...part, fontName: 'Body' }))
  const result = extractDocument(document([page(items)]))
  expect(result.units).toHaveLength(1)
  expect(result.units[0].source).toBe(items.map((part) => part.str).join(' '))
  expect(result.units[0].sourceOnly).not.toBe(true)
  expect(result.units[0].items).toEqual(['1:0', '1:1', '1:2'])
})

test.each([
  'different font',
  'distant row',
  'indented label',
  'intervening native item',
  'closed sentence',
  'mathematical function'
])('does not infer a cited noun tail from %s', (variant) => {
  const items = [
    item(
      'A continuing discussion explains how repeated investment can support useful outcomes',
      60,
      150,
      466,
      12
    ),
    item(
      'The common framework gives every participant a reliable way to build a',
      60,
      164,
      444,
      12
    ),
    item('market [2].', 60, 178, 60, 12)
  ].map((part) => ({ ...part, fontName: 'Body' }))
  if (variant === 'different font') items[2].fontName = 'Label'
  if (variant === 'distant row') items[2].transform[5] -= 30
  if (variant === 'indented label') items[2].transform[4] += 80
  if (variant === 'intervening native item')
    items.splice(2, 0, { ...item('annotation', 550, 164, 40, 12), fontName: 'Label' })
  if (variant === 'closed sentence') items[1].str += '.'
  if (variant === 'mathematical function') items[2].str = 'sin [2].'
  const result = extractDocument(document([page(items)]))
  const tailIndex = items.length - 1
  expect(result.units.find((unit) => unit.items.includes(`1:${tailIndex}`))?.items).not.toContain(
    '1:1'
  )
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    items.map((_, index) => `1:${index}`).sort()
  )
})

test('preserves a complete inline formula and its prose in native order', () => {
  const items = [
    item('The estimator uses a more precise calculation for every result only', 60, 150, 245, 12),
    item('when', 60, 164, 28, 12, false),
    item('x', 96, 164, 8, 12, false),
    item('>', 108, 164, 8, 12, false),
    item('y', 120, 164, 8, 12, false),
    item('. Fast evalu-', 138, 164, 167, 12),
    item('ation gives a useful improvement for every result in the collection.', 60, 178, 245, 12)
  ].map((part, index) => ({
    ...part,
    fontName: index >= 2 && index <= 4 ? 'Math' : 'Body',
    fontAscent: 0.8,
    fontDescent: -0.2
  }))
  const result = extractDocument(document([page(items)]))
  expect(result.units).toHaveLength(1)
  expect(result.units[0].items).toEqual(items.map((_, index) => `1:${index}`))
  expect(result.units[0].sourceOnly).not.toBe(true)
})

test('keeps a native body wrap beside an independently owned neighboring column', () => {
  const items = [
    item('The evaluation explains a complete native body row with a continuing', 60, 150, 240),
    item('Independent neighboring column.', 340, 150, 220),
    item('sentence that continues directly on the following row.', 60, 162, 240)
  ].map((part) => ({ ...part, fontName: 'Body' }))
  const result = extractDocument(document([page(items)]))
  expect(result.units.find((unit) => unit.items.includes('1:0'))?.items).toEqual(['1:0', '1:2'])
  expect(result.units.find((unit) => unit.items.includes('1:1'))?.items).toEqual(['1:1'])
})

test('does not skip an owned inline formula suffix when joining the next native body row', () => {
  const items = [
    {
      ...item(
        'The estimator calculates every entry with additional accuracy for the final calcula-',
        50.01400000000007,
        153.16899999999964,
        245.0799600000001,
        9.9626,
        true
      ),
      fontName: 'Body'
    },
    {
      ...item('tion if', 50.01400000000007, 164.62599999999964, 25.74335839999999, 9.9626, false),
      fontName: 'Body'
    },
    {
      ...item('ε', 78.80591399999992, 164.62599999999964, 4.3735814, 9.9626, false),
      fontName: 'Math'
    },
    {
      ...item('E', 84.00200000000007, 161.00899999999962, 4.5044753, 7.3723, false),
      fontName: 'Math'
    },
    {
      ...item('νλ', 83.17500000000007, 167.67899999999963, 10.34493492, 6.9738, false),
      fontName: 'Math'
    },
    {
      ...item('b', 93.51993492000008, 167.67899999999963, 3.68615, 7.3723, false),
      fontName: 'Math'
    },
    {
      ...item('>', 100.22400000000005, 164.62599999999964, 7.74891028, 9.9626, false),
      fontName: 'Math'
    },
    {
      ...item('θ', 110.48348548000007, 164.62599999999964, 5.1905146, 9.9626, false),
      fontName: 'Math'
    },
    {
      ...item('E', 116.82400000000007, 161.00899999999962, 4.5044753, 7.3723, false),
      fontName: 'Math'
    },
    {
      ...item('q12', 115.67800000000005, 167.6009999999996, 13.5134259, 7.3723, false),
      fontName: 'Body'
    },
    {
      ...item('or', 132.73700000000008, 164.62599999999958, 8.2988458, 9.9626, false),
      fontName: 'Body'
    },
    {
      ...item('ε', 144.08440140000005, 164.62599999999958, 4.3735814, 9.9626, false),
      fontName: 'Math'
    },
    {
      ...item('K', 149.2820000000001, 161.00899999999956, 4.9173241, 7.3723, false),
      fontName: 'Math'
    },
    {
      ...item('νλ', 148.45600000000007, 167.67899999999958, 10.337961119999974, 6.9738, false),
      fontName: 'Math'
    },
    {
      ...item('b', 158.79396112000006, 167.67899999999958, 3.68615, 7.3723, false),
      fontName: 'Math'
    },
    {
      ...item('>', 165.50400000000008, 164.62599999999958, 7.74891028, 9.9626, false),
      fontName: 'Math'
    },
    {
      ...item('θ', 175.7634854800001, 164.62599999999958, 5.1905146, 9.9626, false),
      fontName: 'Math'
    },
    {
      ...item('K', 182.1040000000001, 161.00899999999956, 4.9173241, 7.3723, false),
      fontName: 'Math'
    },
    {
      ...item('q12', 180.95900000000012, 167.60099999999954, 13.5134259, 7.3723, false),
      fontName: 'Body'
    },
    {
      ...item(
        '. The next evalu-',
        194.97000000000014,
        164.62599999999952,
        100.12413000000008,
        9.9626,
        true
      ),
      fontName: 'Body'
    },
    {
      ...item(
        'ation offers a useful improvement for every entry in this collection.',
        50.014000000000124,
        176.08299999999952,
        245.0799600000003,
        9.9626,
        true
      ),
      fontName: 'Body'
    },
    {
      ...item(
        'The resulting entries are retained for subsequent comparison.',
        50.014000000000124,
        187.5399999999995,
        245.07996000000026,
        9.9626,
        true
      ),
      fontName: 'Body'
    }
  ].map((part) => ({ ...part, fontAscent: 0.8, fontDescent: -0.2 }))
  const result = extractDocument(document([page(items)]))
  const following = result.units.find((unit) => unit.items.includes('1:20'))!
  expect(following.items).toContain('1:19')
  expect(following.source).toMatch(/evalu-?ation offers/)
  expect(result.units.flatMap((unit) => unit.items)).toEqual(items.map((_, index) => `1:${index}`))
  expect(result.units.flatMap((unit) => unit.originalStrings)).toEqual(
    items.map((part) => part.str)
  )
})

test.each([
  'missing contents',
  'missing peer',
  'different lane',
  'duplicate peer',
  'different baseline'
])('preserves reference mode when contents evidence has %s', (variant) => {
  const entries = [
    item('Contents', 240, 80, 80, 12),
    item('Introduction', 60, 120, 140),
    item('2', 500, 120, 10),
    item('Methods', 60, 140, 100),
    item('4', 500, 140, 10),
    item('References', 60, 160, 100),
    item('8', 500, 160, 10)
  ]
  if (variant === 'missing contents') entries[0].str = 'Overview'
  if (variant === 'missing peer') entries[6].str = 'annotation'
  if (variant === 'different lane') entries[6].transform[4] = 400
  if (variant === 'duplicate peer') entries.push(item('9', 530, 160, 10))
  if (variant === 'different baseline') entries[6].transform[5] -= 8
  const pages = [
    page(entries),
    page([item('[1] A. Author. A complete synthetic bibliographic entry.', 60, 120, 450)], 2)
  ]
  const result = extractDocument(document(pages))
  expect(result.units.find((unit) => unit.source.startsWith('[1]'))?.sourceOnly).toBe(true)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    pages.flatMap((p) => p.items.map((_, i) => `${p.page}:${i}`)).sort()
  )
})

test.each(
  [
    'inline-sequence-numbered-tail.jsonl',
    'wrapped-chained-parameter.jsonl',
    'baseline-comma-definition.jsonl'
  ].flatMap((file) =>
    readPdfTranslationCases<{
      name: string
      page: PdfLayoutPage
      leftItem: number
      rightItem: number
      neighborItem: number
      join: boolean
      wholeSource?: string
    }>(file)
  )
)('$name keeps complete prose and separate neighboring owners', (fixture) => {
  const result = extractDocument(document([fixture.page])),
    owner = (index: number) => result.units.find((unit) => unit.items.includes(`1:${index}`)),
    paragraph = owner(fixture.leftItem)
  assert.equal(paragraph === owner(fixture.rightItem), fixture.join)
  assert.notEqual(paragraph, owner(fixture.neighborItem))
  if (fixture.wholeSource) {
    assert.equal(paragraph?.source, fixture.wholeSource)
    assert.equal(paragraph?.sourceOnly, undefined)
  }
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, fixture.page.items.filter((part) => part.str.trim()).length)
  for (const unit of result.units)
    assert.deepEqual(
      unit.originalStrings,
      unit.items.map((key) => fixture.page.items[Number(key.split(':')[1])].str)
    )
})

test('retains a long non-contact native row with repeated domain punctuation', () => {
  const text = '!@!.' + '!.'.repeat(50_000) + '@'
  const inputs = [item(text, 40, 100, 250)]
  const input = document([page(inputs)])
  const before = structuredClone(input)
  const result = extractDocument(input)
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings),
    [text]
  )
  assert.deepEqual(
    result.units.flatMap((unit) => unit.items),
    ['1:0']
  )
  assert.deepEqual(input, before)
})

test.each(
  readPdfTranslationCases<{
    name: string
    page: PdfLayoutPage
    citationJoined: boolean
    columnJoined: boolean
    titleSeparate: boolean | null
    headItem: number
    firstItem: number
    citationItem: number
    lastItem: number
    captionItem: number
    neighborItem: number
  }>('wrapped-citation-float-column.jsonl')
)('$name preserves whole prose and independent native owners', (fixture) => {
  const result = extractDocument(document([fixture.page])),
    owner = (index: number) => result.units.find((unit) => unit.items.includes(`1:${index}`)),
    first = owner(fixture.firstItem)
  assert.equal(first === owner(fixture.citationItem), fixture.citationJoined)
  assert.equal(first === owner(fixture.lastItem), fixture.columnJoined)
  assert.notEqual(first, owner(fixture.captionItem))
  assert.notEqual(first, owner(fixture.neighborItem))
  if (fixture.titleSeparate) {
    assert.equal(owner(fixture.headItem)?.source, '2 Background')
    assert.notEqual(first, owner(fixture.headItem))
    assert.equal(first?.sourceOnly, undefined)
    assert.equal(
      first?.source,
      'The complete study considers nearby models (NLMs) and System [12, 27] and Method [8] have enabled new tools for ordinary applications while consistently reducing the cost of model serving for all requests with consistent results.'
    )
  }
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, fixture.page.items.filter((item) => item.str.trim()).length)
  for (const unit of result.units)
    assert.deepEqual(
      unit.originalStrings,
      unit.items.map((key) => fixture.page.items[Number(key.split(':')[1])].str)
    )
})

test.each(
  readPdfTranslationCases<{
    name: string
    page: PdfLayoutPage
    join: boolean
    leftItem: number
    rightItem: number
    neighborItem: number
  }>('wrapped-inline-identifier.jsonl')
)('$name verifies the full paragraph and native boundary ownership', (fixture) => {
  const result = extractDocument(document([fixture.page])),
    owner = (index: number) =>
      result.units.find((unit) => unit.items.includes(`${fixture.page.page}:${index}`))
  assert.equal(owner(fixture.leftItem) === owner(fixture.rightItem), fixture.join)
  assert.notEqual(owner(fixture.leftItem), owner(fixture.neighborItem))
  if (fixture.join) {
    assert.equal(owner(fixture.leftItem)?.sourceOnly, undefined)
    assert.match(
      owner(fixture.leftItem)!.source,
      /training\s*\(mesh_train\), encoding \(mesh_encode\), and decoding \(mesh_decode\)/u
    )
    assert.ok(
      owner(fixture.leftItem)!.source.endsWith('input through mesh_encode and mesh_decode.')
    )
  }
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, fixture.page.items.filter((item) => item.str.trim()).length)
  for (const unit of result.units)
    assert.deepEqual(
      unit.originalStrings,
      unit.items.map((key) => fixture.page.items[Number(key.split(':')[1])].str)
    )
})

test.each(
  readPdfTranslationCases<{
    name: string
    page: PdfLayoutPage
    separate: boolean
    heading: string
    leftItem: number
    rightItem: number
  }>('wide-numbered-heading.jsonl')
)('$name keeps the standalone title, body and neighbor boundaries intact', (fixture) => {
  const result = extractDocument(document([fixture.page])),
    owner = (index: number) =>
      result.units.find((unit) => unit.items.includes(`${fixture.page.page}:${index}`))
  if (fixture.separate) {
    assert.notEqual(owner(fixture.leftItem), owner(fixture.rightItem))
    assert.equal(owner(fixture.leftItem)?.source, fixture.heading)
    assert.equal(
      owner(fixture.rightItem)?.source,
      'The complete body explains the independent conversion steps while preserving every neighboring source item.'
    )
  } else assert.equal(owner(fixture.leftItem), owner(fixture.rightItem))
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, fixture.page.items.filter((item) => item.str.trim()).length)
})

const latexitItems = (size = 0.00000033) => [
  { ...item('<latexit', 120, 100, size * 4.8, size, false), fontName: 'metadata' },
  {
    ...item(
      'sha1_base64="YWJjZA==">YWJjZGVmZ2g=</latexit>',
      120 + size * 5.4,
      100,
      size * 100,
      size
    ),
    fontName: 'metadata'
  }
]

test('zero-size closed LaTeXiT payloads retain independent source-only native owners', () => {
  const inputs = [item('Visible formula label', 100, 100, 120), ...latexitItems()],
    before = structuredClone(inputs),
    result = extractDocument(document([page(inputs)]))
  assert.ok(
    result.units.some((unit) => unit.source === 'Visible formula label' && !unit.sourceOnly)
  )
  for (const key of ['1:1', '1:2']) {
    const owners = result.units.filter((unit) => unit.items.includes(key))
    assert.equal(owners.length, 1)
    assert.equal(owners[0].items.length, 1)
    assert.ok(owners[0].sourceOnly)
  }
  assert.deepEqual(inputs, before)
})

test.each(['visible', 'open-xml', 'font-mismatch', 'wide-payload'])(
  'LaTeXiT metadata isolation requires a closed zero-size pair: %s',
  (fault) => {
    const inputs = latexitItems(fault === 'visible' ? 9 : undefined)
    if (fault === 'open-xml') inputs[1].str = inputs[1].str.replace('</latexit>', '')
    if (fault === 'font-mismatch') inputs[1].fontName = 'other'
    if (fault === 'wide-payload') inputs[1].width = 10
    const result = extractDocument(document([page(inputs)]))
    assert.ok(!result.units.some((unit) => unit.risks.includes('metadata-extraction')))
  }
)

test('a closed numeric citation can also close its introducing parenthetical prose', () => {
  const inputs = [
    item('These models are related to denoising score', 40, 100, 300),
    item('matching [', 40, 112, 50, 10, false),
    item('11', 90, 112, 10, 10, false),
    item(',', 100, 112, 3, 10, false),
    item('55', 103, 112, 10, 10, false),
    item(']). We find high quality samples in the experiment.', 113, 112, 340)
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.ok(
    result.units.some(
      (unit) => !unit.sourceOnly && /score matching \[11,\s*55\]\)\. We find/u.test(unit.source)
    ),
    JSON.stringify(result.units)
  )
})

test('mixed-size table labels and the final descriptive row stay in their own cells', () => {
  const inputs = [
    item('Task', 78, 85, 17, 9, false),
    item('Tool', 126, 85, 17, 9, false),
    item('Language A', 214, 85, 31, 9, false),
    item('Language B', 257, 85, 28, 9),
    ...[98, 110, 122].flatMap((y, index) => [
      item(index ? 'NimbusNet' : 'Train', 78, y, 24, 9, false),
      item('Tokenizer', 126, y, 42, 9, false),
      item('56.9', 226, y, 19, 11, false),
      item('54.1', 266, y, 19, 11)
    ]),
    item('Pre-tokenization', 78, 134, 56, 9, false),
    item('Tool A / Tool B', 138, 134, 59, 7, false),
    item('24.6', 226, 134, 19, 11, false),
    item('15.8', 266, 134, 19, 11)
  ]
  const result = extractDocument(document([page(inputs)]))
  for (const label of [
    'Task',
    'Tool',
    'Language A',
    'Language B',
    'Pre-tokenization Tool A / Tool B'
  ])
    assert.ok(
      result.units.some((unit) => unit.source === label),
      label
    )
  assert.ok(!result.units.some((unit) => unit.source.includes('24.6') && !unit.sourceOnly))
})

test.each([false, true])(
  'tensor columns keep final operation cells independent (drift %s)',
  (drift) => {
    const inputs = [
      ...[100, 112, 124].flatMap((y, index) => [
        item('Convolution', 314, y, 48, 9, false),
        item(
          index % 2 ? '1 × 1 × 1024 × 1024' : '3 × 3 × 3 × 32',
          388,
          y,
          index % 2 ? 80 : 56,
          9,
          false
        ),
        item(
          index % 2 ? '7 × 7 × 1024' : '224 × 224 × 3',
          drift ? 490 + index * 20 : 478,
          y,
          index % 2 ? 50 : 55,
          9
        )
      ]),
      item('Softmax / s1', 314, 136, 46, 9, false),
      item('Classifier', 388, 136, 35, 9, false),
      item('1 × 1 × 1000', 478, 136, 50, 9)
    ]
    const result = extractDocument(document([page(inputs)]))
    assert.equal(
      result.units.some((unit) => unit.source === 'Softmax / s1'),
      !drift
    )
    if (!drift) assert.ok(result.units.some((unit) => unit.source === 'Classifier'))
  }
)

test.each([false, true])(
  'a neighboring prose column supplies independent table evidence (%s)',
  (prose) => {
    const inputs = [
      item('Task', 78, 85, 17, 9, false),
      item('Tool', 126, 85, 17, 9, false),
      item('Language A', 214, 85, 31, 9, false),
      item('Language B', 257, 85, 28, 9),
      ...[98, 110, 122, 134, 146, 158].flatMap((y, index) => [
        ...(index === 0 ? [item('Train', 78, y, 20, 9, false)] : []),
        item('NimbusNet', 109, y, 52, 9, false),
        item('yes', 181, y, 12, 9, false),
        item('10.1', 226, y, 19, 11, false),
        item('16.8', 266, y, 19, 11),
        ...([0, 1, 2, 4].includes(index)
          ? [
              item(
                prose
                  ? 'This independent native prose line stays in its own column.'
                  : 'Unclassified note',
                310,
                y,
                219,
                10
              )
            ]
          : [])
      ])
    ]
    const result = extractDocument(document([page(inputs)]))
    assert.equal(
      result.units.some((unit) => unit.source === 'Task'),
      prose
    )
    if (prose)
      assert.ok(result.units.some((unit) => unit.source.includes('independent native prose')))
  }
)

test('a results paragraph stays intact beside a table whose final row shares its baseline', () => {
  const inputs = [
    item('well as their two approaches based on recurrent', 72, 455, 226, 10.9),
    item('networks with combined evaluation.', 72, 468, 196, 10.9),
    ...[450, 455, 468, 483].flatMap((y, index) => [
      item(`Model ${index}`, 316, y, 58, 10, false),
      item('63.7', 383, y, 18, 10, false),
      item('65.5', 427, y, 18, 10, false),
      item('66.0', 471, y, 18, 10, false),
      item('42.5', 511, y, 18, 10)
    ]),
    item('Results.', 72, 490, 37, 10.9, false),
    item('We present the results in Figure 1.', 120, 490, 157, 10.9, false),
    item('We', 285, 490, 14, 10.9),
    item('use 10 hidden units and run', 72, 503, 138, 10.9, false),
    item('NimbusNet', 216, 503, 53, 10.9, false),
    item('for 5', 275, 503, 24, 10.9),
    item('NimbusNet', 316, 503, 48, 10, false),
    item('64.2', 383, 503, 18, 10, false),
    item('66.2', 427, 503, 18, 10, false),
    item('66.6', 471, 503, 18, 10, false),
    item('45.2', 511, 503, 18, 10),
    item('epochs with a learning rate selected on a validation set.', 72, 516, 227, 10.9)
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.ok(
    result.units.some(
      (unit) =>
        unit.source ===
        'Results. We present the results in Figure 1. We use 10 hidden units and run NimbusNet for 5 epochs with a learning rate selected on a validation set.'
    )
  )
  assert.ok(result.units.some((unit) => unit.source === 'NimbusNet'))
  assert.ok(result.units.some((unit) => unit.source === '64.2' && unit.sourceOnly))
})

test.each([
  { value: '95 (99%)', drift: 0, separate: true },
  { value: '95(99.5%)a', drift: 0, separate: true },
  { value: '95 (99%) patients', drift: 0, separate: false },
  { value: '95 (99%)', drift: 28, separate: false }
])(
  'count-percentage table values require complete literals and aligned columns: $value / $drift',
  ({ value, drift, separate }) => {
    const inputs = [100, 112, 124].flatMap((y, index) => [
      item(`Category ${index}`, 40, y, 100, 9, false),
      item(value, 310 + drift * index, y, 46, 9, false),
      item(value, 465 + drift * index, y, 46, 9)
    ])
    const result = extractDocument(document([page(inputs)]))
    assert.equal(
      result.units.some((unit) => unit.source === 'Category 0'),
      separate
    )
    if (separate) {
      assert.equal(
        result.units.filter((unit) => unit.source === value && unit.sourceOnly).length,
        6
      )
      for (const index of [0, 1, 2])
        assert.ok(result.units.some((unit) => unit.source === `Category ${index}`))
    }
  }
)

test('a count with a percentage in ordinary prose remains translatable', () => {
  const result = extractDocument(
    document([
      page([
        item('The study included 95 (99%) participants in the active group.', 40, 100, 290),
        item('Each participant completed the planned assessment.', 40, 112, 290)
      ])
    ])
  )
  assert.equal(result.units.length, 1)
  assert.equal(result.units[0].sourceOnly, undefined)
  assert.ok(result.units[0].source.includes('95 (99%) participants'))
})

test.each([
  { start: 'Figure 3 shows', join: true },
  { start: 'Table 2 reports', join: true },
  { start: 'Fig. 1(a) illustrates', join: true },
  { start: 'Figure 3: shows', join: false },
  { start: 'Table 2. reports', join: false },
  { start: 'Figure 3 Model architecture', join: false }
])('figure/table prose references are not captions: $start', ({ start, join }) => {
  const left = `${start} the detailed measurements and their dependence on all of the included input variables through`
  const right =
    'the shared representation which retains all useful information from the original sample.'
  const result = extractDocument(
    document([page([item(left, 40, 600, 220), item(right, 340, 100, 220)])])
  )
  assert.equal(
    result.units.some((unit) => unit.source === `${left} ${right}`),
    join
  )
})

test.each([
  { size: 14.3, shift: 0, interrupted: false, join: true },
  { size: 12, shift: 0, interrupted: false, join: false },
  { size: 14.3, shift: 22, interrupted: false, join: false },
  { size: 14.3, shift: 0, interrupted: true, join: false }
])(
  'a centered front-page title uses matching native font and adjacency: $size / $shift / $interrupted',
  ({ size, shift, interrupted, join }) => {
    const inputs = [
      {
        ...item('NimbusNet: Learning Deep Contextual Representations for', 118, 32, 364, size),
        fontName: 'title'
      },
      ...(interrupted ? [{ ...item('Independent note', 40, 100, 120), fontName: 'body' }] : []),
      { ...item('Language Understanding', 222 + shift, 48, 156, size), fontName: 'title' },
      { ...item('Alex Example and Jordan Sample', 160, 92, 280, 12), fontName: 'author' },
      ...[200, 214, 228, 242, 256].map((y) => ({
        ...item(
          'The main body of this document provides independent scientific context.',
          40,
          y,
          240,
          11
        ),
        fontName: 'body'
      }))
    ]
    const result = extractDocument(document([page(inputs)]))
    assert.equal(
      result.units.some(
        (unit) =>
          unit.source ===
          'NimbusNet: Learning Deep Contextual Representations for Language Understanding'
      ),
      join
    )
    assert.ok(result.units.some((unit) => unit.source === 'Alex Example and Jordan Sample'))
  }
)

test.each([
  { offset: 9, interrupted: false, join: true },
  { offset: 26, interrupted: false, join: false },
  { offset: 9, interrupted: true, join: false }
])(
  'inline bullet text retains its aligned native continuation: $offset / $interrupted',
  ({ offset, interrupted, join }) => {
    const inputs = [
      item('• We demonstrate the importance of contextual information', 74, 150, 216, 11),
      ...(interrupted ? [item('Independent material', 400, 180, 110, 11)] : []),
      item(
        'for learning representations that retain the full semantic context',
        74 + offset,
        164,
        216 - offset,
        11
      ),
      item('in every relevant input.', 74 + offset, 178, 124, 11),
      item('• The next bullet remains a separate list entry.', 74, 202, 216, 11)
    ]
    const result = extractDocument(document([page(inputs)]))
    assert.equal(
      result.units.some((unit) =>
        unit.source.includes('contextual information for learning representations')
      ),
      join
    )
    if (join)
      assert.ok(result.units.some((unit) => unit.source.endsWith('in every relevant input.')))
    assert.ok(result.units.some((unit) => unit.source.startsWith('• The next bullet')))
  }
)

test('staggered neighboring table subheaders do not merge independent column labels', () => {
  const inputs = [
    item('Method', 122, 255, 26, 10, false),
    item('Dataset A', 198, 255, 24, 10, false),
    item('Dataset B', 237, 255, 32),
    item('Method', 340, 249, 26, 10, false),
    item('Parameters', 402, 249, 35, 10, false),
    item('Time', 453, 249, 35),
    item('(Millions)', 399, 260, 40, 10, false),
    item('(seconds)', 451, 260, 38),
    ...[282, 293].flatMap((y, index) => [
      item(`Method ${index ? 'B' : 'A'}`, 122, y, 45, 10, false),
      item(index ? '92.82' : '93.46', 199, y, 22, 10, false),
      item(index ? '77.7/85.8' : '81.2/88.5', 234, y, 38),
      item(`Method ${index ? 'D' : 'C'}`, 340, y, 45, 10, false),
      item(index ? '110' : '180', 412, y, 15, 10, false),
      item(index ? '668' : '895', 463, y, 15)
    ])
  ]
  const result = extractDocument(document([page(inputs)]))
  for (const label of ['Dataset A', 'Dataset B', 'Parameters', 'Time', '(Millions)', '(seconds)'])
    assert.ok(
      result.units.some((unit) => unit.source === label),
      label
    )
  for (const value of ['93.46', '92.82', '81.2/88.5', '77.7/85.8', '180', '110', '895', '668'])
    assert.ok(
      result.units.some((unit) => unit.source === value && unit.sourceOnly),
      value
    )
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings).sort(),
    inputs.map((input) => input.str).sort()
  )
})

test.each([9.2, 10])(
  'separates adjacent table frames sharing body/header baselines at font %s',
  (rightFont) => {
    const inputs = [
      item('Method', 85, 150, 50, 10, false),
      item('462', 191, 150, 15, 10, false),
      item('2.36', 247, 150, 18),
      item('Expanded method label', 56, 162, 110, 10, false),
      item('52.3', 190, 162, 18, 10, false),
      item('0.27', 247, 162, 18),
      item('Method B', 90, 174, 40, 10, false),
      item('29.6', 190, 174, 18, 10, false),
      item('0.15', 247, 174, 18),
      item('Method C', 90, 187, 40, 10, false),
      item('15.1', 190, 187, 18, 10, false),
      item('0.15', 247, 187, 18),
      item('Table 5. Comparison of the models', 356, 155, 141, 9),
      item('Model', 338, 163, 24, rightFont, false),
      item('Accuracy', 397, 163, 36, rightFont, false),
      item('Cost', 451, 163, 28, rightFont, false),
      item('Parameters', 503, 163, 28, rightFont),
      item('Model A', 321, 187, 58, rightFont, false),
      item('68.4%', 404, 187, 24, rightFont, false),
      item('325', 458, 187, 14, rightFont, false),
      item('2.6', 511, 187, 12, rightFont),
      item('Model B', 314, 202, 72, rightFont, false),
      item('65.3%', 404, 202, 24, rightFont, false),
      item('307', 458, 202, 14, rightFont, false),
      item('2.9', 511, 202, 12, rightFont)
    ]
    const result = extractDocument(document([page(inputs)]))
    for (const label of [
      'Table 5. Comparison of the models',
      'Expanded method label',
      'Model',
      'Accuracy',
      'Cost',
      'Parameters',
      'Model A',
      'Model B'
    ])
      assert.ok(
        result.units.some((unit) => unit.source === label),
        label
      )
    for (const number of ['52.3', '0.27', '68.4%', '325', '2.6', '65.3%', '307', '2.9'])
      assert.ok(
        result.units.some((unit) => unit.source === number && unit.sourceOnly),
        number
      )
    assert.deepEqual(
      result.units.flatMap((unit) => unit.originalStrings).sort(),
      inputs.map((input) => input.str).sort()
    )
  }
)

test.each(
  readPdfTranslationCases<{ name: string; values: string[]; drift: number; table: boolean }>(
    'numeric-table-with-trailing-description.jsonl'
  )
)('$name', ({ values, drift, table }) => {
  const items = [100, 114, 128].flatMap((y, row) => [
    item('stride 2', 40, y, 40, 10, false),
    ...values.map((value, column) =>
      item(value, 110 + column * 90 + row * drift, y, 60, 10, false)
    ),
    item('max + pass through', 440, y, 100)
  ])
  const result = extractDocument(document([page(items)]))
  const numeric = result.units.filter((unit) => values.includes(unit.source) && unit.sourceOnly)
  assert.equal(numeric.length, table ? values.length * 3 : 0)
  if (table) {
    assert.equal(result.units.filter((unit) => unit.source === 'stride 2').length, 3)
    assert.equal(result.units.filter((unit) => unit.source === 'max + pass through').length, 3)
  }
  assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
})

test.each(
  readPdfTranslationCases<{ name: string; intervening: boolean; joined: boolean }>(
    'raised-formula-prose-continuation.jsonl'
  )
)('$name', ({ intervening, joined }) => {
  const first = item('The objective uses the full probability', 40, 100, 380)
  const tail = item('distribution. We compute p =', 40, 116, 240)
  const numerator = item('exp(z/T)', 340, 108, 60, 7)
  const denominator = item('exp(q/T)', 340, 124, 60, 7)
  const items = intervening
    ? [first, numerator, tail, denominator]
    : [first, tail, numerator, denominator]
  const result = extractDocument(document([page(items)]))
  assert.equal(
    result.units.some((unit) => unit.source.includes('probability distribution.')),
    joined
  )
  assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
})

test.each(
  readPdfTranslationCases<{ name: string; tail: string; translated: boolean; lead?: string }>(
    'formula-where-explanation-boundary.jsonl'
  )
)('$name', ({ tail, translated, lead = 'where' }) => {
  const items = [
    item('x = log(y)', 40, 100, 60, 10, false),
    item(lead, 105, 100, 28, 10, false),
    item('q', 138, 100, 5, 10, false),
    item(tail, 148, 100, 180)
  ]
  const result = extractDocument(document([page(items)]))
  const explanation = result.units.find((unit) => unit.source.includes('where'))!
  assert.equal(!explanation.sourceOnly, translated)
  if (translated) {
    assert.ok(explanation.source.startsWith(lead + ' q'))
    assert.ok(result.units.some((unit) => unit.source === 'x = log(y)' && unit.sourceOnly))
  }
  assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
})

test.each(
  readPdfTranslationCases<{
    name: string
    gap: number
    raised: number
    joined: boolean
    segmented?: boolean
  }>('leading-alphabetic-footnotes.jsonl')
)('$name', ({ gap, raised, joined, segmented }) => {
  const items = [
    item('b', 40, 100 - raised, 3, 6),
    ...(segmented
      ? [
          item('Values', 43 + gap, 100, 30),
          item('are means unless otherwise stated.', 76 + gap, 100, 207)
        ]
      : [item('Values are means unless otherwise stated.', 43 + gap, 100, 240)])
  ]
  const result = extractPage(page(items))
  assert.equal(
    result.blocks.some((block) => /^b\s*Values/u.test(block.source)),
    joined
  )
  assert.deepEqual(
    result.blocks.flatMap((block) => block.originalStrings).sort(),
    items.map((i) => i.str).sort()
  )
})

test.each(
  readPdfTranslationCases<{ name: string; source: string; sourceOnly: boolean; parts?: string[] }>(
    'named-extremum-attached-index.jsonl'
  )
)('$name', ({ source, sourceOnly, parts }) => {
  const result = extractDocument(
    document([
      page(
        parts
          ? parts.map((text, index) =>
              item(text, 40 + index * 100, 100, 100, 10, index === parts.length - 1)
            )
          : [item(source, 40, 100, 350)]
      )
    ])
  )
  assert.equal(result.units.length, 1)
  assert.equal(result.units[0].source, source)
  assert.equal(Boolean(result.units[0].sourceOnly), sourceOnly)
})

test.each(
  readPdfTranslationCases<{
    name: string
    equationX: number | null
    intervening: boolean
    joined: boolean
  }>('short-equation-lead-continuation.jsonl')
)('$name', ({ equationX, intervening, joined }) => {
  const prefix = 'Applying the same bound to all remaining terms, we',
    items = [
      item(prefix, 40, 100, 280),
      ...(intervening ? [item('x = y', 325, 100, 35)] : []),
      item('get', 40, 112, 12),
      ...(equationX === null ? [] : [item('z = x + y', equationX, 136, 100)])
    ],
    result = extractDocument(document([page(items)]))
  assert.equal(
    result.units.some((unit) => unit.source === `${prefix} get`),
    joined
  )
  assert.ok(
    result.units.filter((unit) => unit.source.includes('get')).every((unit) => !unit.sourceOnly)
  )
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings).sort(),
    items.map((entry) => entry.str).sort()
  )
})

test.each(
  readPdfTranslationCases<{
    name: string
    items: Array<{
      text: string
      x: number
      y: number
      width: number
      size: number
      fontName?: string
    }>
    before?: string
    after?: string
    symbol?: string
    formula?: string
    proseOnly?: boolean
  }>('stacked-inline-math-prose-boundaries.jsonl')
)('$name', ({ items, before, after, symbol = 'β', formula, proseOnly }) => {
  const result = extractDocument(
    document([
      page(
        items.map((i) => ({
          ...item(i.text, i.x, i.y, i.width, i.size, false),
          fontName: i.fontName
        }))
      )
    ])
  )
  if (proseOnly) assert.ok(result.units.every((u) => !u.sourceOnly))
  else {
    assert.ok(result.units.some((u) => u.source === before && !u.sourceOnly))
    assert.ok(result.units.some((u) => u.source === after && !u.sourceOnly))
    assert.ok(result.units.some((u) => u.sourceOnly && u.originalStrings.includes(symbol)))
  }
  if (formula)
    assert.ok(
      result.units.some((u) => u.sourceOnly && u.source === formula),
      JSON.stringify(result.units.map((u) => u.source))
    )
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    items.map((i) => i.text).sort()
  )
})

test.each(
  readPdfTranslationCases<{
    name: string
    numeratorX: number
    scripts: boolean
    expected?: string
  }>('inline-radical-fraction-boundaries.jsonl')
)('$name', ({ numeratorX, scripts, expected }) => {
  const items = [
    item('The rate is', 40, 100, 52, 10, false),
    item(scripts ? 'β' : 'α', numeratorX, 96, 4.5, 7, false),
    { ...item('√', 100, 98.6, 6.4, 7, false), fontAscent: 0.775, fontDescent: -0.96 },
    item(scripts ? 'β' : 't', 106.4, 104, 4.5, 7, false),
    ...(scripts
      ? [
          item('1', numeratorX + 4.5, 97.5, 3, 5, false),
          item('2', numeratorX + 4.5, 93.5, 3, 5, false),
          item('2', 110.9, 105, 3, 5, false)
        ]
      : []),
    item('and remains stable.', 120, 100, 90, 10, false)
  ]
  const result = extractDocument(document([page(items)]))
  const formulas = result.units.filter((u) => u.source.includes('/(√'))
  if (expected) {
    assert.equal(formulas.length, 1)
    assert.equal(formulas[0].source, expected)
    assert.equal(formulas[0].sourceOnly, true)
    assert.ok(result.units.some((u) => u.source.includes('The rate') && !u.sourceOnly))
    assert.ok(result.units.some((u) => u.source.includes('remains stable') && !u.sourceOnly))
  } else assert.equal(formulas.length, 0)
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    items.map((i) => i.str).sort()
  )
})

test.each(
  readPdfTranslationCases<{
    name: string
    rootY: number
    fontDescent?: number
    root?: string
    preservedBase?: boolean
    baseX: number
    base: string
    joined: boolean
  }>('inline-radical-source-ownership.jsonl')
)('$name', ({ rootY, baseX, base, joined, root = '√', preservedBase, fontDescent = -0.96 }) => {
  const items = [
    ...(!preservedBase ? [item('The update uses', 40, 100, 75, 10, false)] : []),
    { ...item(root, 118, rootY, 8, 10, false), fontAscent: 0.775, fontDescent },
    item(base, baseX, 100, 5, 10, false),
    ...(!preservedBase ? [item('as the denominator.', 134, 100, 95, 10, false)] : [])
  ]
  const result = extractDocument(document([page(items)]))
  const prose = result.units.find((unit) => unit.source.includes('The update'))!
  if (!preservedBase) assert.equal(prose.source.includes('√'), joined)
  if (preservedBase) assert.equal(result.units.find((u) => u.source === base)?.sourceOnly, true)
  if (joined) assert.ok(prose.source.includes('√' + base))
  else assert.equal(result.units.find((unit) => unit.source === root)?.sourceOnly, true)
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings).sort(),
    items.map((i) => i.str).sort()
  )
})

test.each(
  [
    'adjacent-scripts-and-wrapped-list-boundaries.jsonl',
    'decimal-prose-boundary.jsonl',
    'wrapped-prose-operator-prefix.jsonl',
    'short-terminal-prose-wrap.jsonl',
    'parenthesized-statistics-prose.jsonl',
    'closed-citation-and-count-prose.jsonl',
    'hanging-caption-prose-boundaries.jsonl',
    'wrapped-numeric-citation-prose.jsonl'
  ].flatMap((file) =>
    readPdfTranslationCases<{
      name: string
      items: Array<{ text: string; x: number; y: number; width: number; size: number }>
      expected: string[]
    }>(file)
  )
)('$name', ({ items, expected }) => {
  const result = extractDocument(
    document([page(items.map((i) => item(i.text, i.x, i.y, i.width, i.size, false)))])
  )
  assert.deepEqual(
    result.units.map((unit) => unit.source),
    expected
  )
  assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
})

test.each(
  readPdfTranslationCases<{
    name: string
    items: Array<{ text: string; x: number; y: number; width: number; size: number }>
    left: string
    right: string
    operand: string
  }>('prose-does-not-bridge-equation-operands.jsonl')
)('$name', ({ items, left, right, operand }) => {
  const result = extractDocument(
    document([page(items.map((i) => item(i.text, i.x, i.y, i.width, i.size, false)))])
  )
  const before = result.units.find((unit) => unit.source.includes(left))!
  const after = result.units.find((unit) => unit.source.includes(right))!
  assert.ok(before && after)
  assert.notEqual(before.id, after.id)
  assert.equal(result.units.find((unit) => unit.source === operand)?.sourceOnly, true)
  assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
})

test.each(
  readPdfTranslationCases<{ name: string; source: string; preserved: boolean }>(
    'standalone-symbolic-expressions-and-prose.jsonl'
  ).concat(readPdfTranslationCases('indexed-named-function-expressions.jsonl'))
)('$name', ({ source, preserved }) => {
  const result = extractDocument(document([page([item(source, 40, 100)])]))
  assert.equal(Boolean(result.units[0].sourceOnly), preserved)
})

test.each(
  readPdfTranslationCases<{
    name: string
    operator: string
    fontDescent: number
    fontAscent?: number
    width?: number
    preserved?: boolean
    limit?: { x: number; y: number; size: number; preserved: boolean }
  }>('descending-math-operator-body-boundaries.jsonl')
)('$name', ({ operator, fontDescent, fontAscent, width = 10, preserved = true, limit }) => {
  const result = extractDocument(
    document([
      page([
        item('The measurement remains stable.', 40, 100, 170, 10, false),
        {
          ...item(operator, limit ? 240 : 40, limit ? 150 : 104.4, width, 10, false),
          fontDescent,
          fontAscent
        },
        ...(limit ? [item('T', limit.x, limit.y, 4, limit.size, false)] : [])
      ])
    ])
  )
  const prose = result.units.find((unit) => unit.source.includes('measurement'))!
  if (preserved) {
    assert.equal(prose.source, 'The measurement remains stable.')
    assert.equal(result.units.find((unit) => unit.source === operator)?.sourceOnly, true)
  } else {
    assert.ok(prose.source.includes(operator))
    assert.equal(prose.sourceOnly, undefined)
  }
  if (limit)
    assert.equal(
      Boolean(result.units.find((unit) => unit.source === 'T')?.sourceOnly),
      limit.preserved
    )
  assert.equal(result.units.flatMap((unit) => unit.items).length, limit ? 3 : 2)
})

test.each(
  readPdfTranslationCases<{
    name: string
    items: Array<{ text: string; x: number; y: number; width: number; size: number }>
    expected: string
  }>('inline-fraction-source-order.jsonl').concat(
    readPdfTranslationCases<{
      name: string
      items: Array<{ text: string; x: number; y: number; width: number; size: number }>
      expected: string
    }>('inline-floor-fraction-prose-order.jsonl')
  )
)('$name', ({ items, expected }) => {
  const result = extractDocument(
    document([page(items.map((i) => item(i.text, i.x, i.y, i.width, i.size, false)))])
  )
  assert.equal(result.units[0].source, expected)
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings).sort(),
    items.map((i) => i.text).sort()
  )
})

test.each(
  readPdfTranslationCases<{
    name: string
    items: Array<{ text: string; x: number; y: number; width: number; size: number }>
    preserved: boolean
  }>('stacked-fraction-source-boundaries.jsonl')
)('$name', ({ items, preserved }) => {
  const result = extractDocument(
    document([page(items.map((i) => item(i.text, i.x, i.y, i.width, i.size)))])
  )
  const formula = result.units.find((unit) => unit.source.includes('r ate'))!
  assert.ok(formula)
  assert.equal(Boolean(formula.sourceOnly), preserved)
  assert.equal(
    result.units.find((unit) => unit.source.includes('Nearby prose'))?.sourceOnly,
    undefined
  )
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings).sort(),
    items.map((i) => i.text).sort()
  )
})

test.each(
  readPdfTranslationCases<{
    name: string
    items: Array<{ text: string; x: number; y: number; width: number; size: number }>
    expected: string
  }>('raised-power-of-ten-source.jsonl')
)('$name', ({ items, expected }) => {
  const result = extractDocument(
    document([page(items.map((i) => item(i.text, i.x, i.y, i.width, i.size, false)))])
  )
  assert.equal(result.units[0].source, expected)
  assert.deepEqual(
    result.units[0].originalStrings,
    items.map((i) => i.text)
  )
})

test.each(
  readPdfTranslationCases<{
    name: string
    pages: Array<{
      number: number
      lines: Array<{ text: string; x: number; y: number; width: number; size: number }>
    }>
    groups: number[][]
    preserved: number[]
  }>('cross-page-continuations-and-preserved-boundaries.jsonl')
)('$name', ({ pages, groups, preserved }) => {
  const result = extractDocument(
    document(
      pages.map(({ number, lines }) =>
        page(
          lines.map((line) => item(line.text, line.x, line.y, line.width, line.size)),
          number
        )
      )
    )
  )
  assert.deepEqual(
    result.units.map((unit) => unit.fragments.map((fragment) => fragment.page)),
    groups
  )
  assert.deepEqual(
    result.units.flatMap((unit, index) => (unit.sourceOnly ? [index] : [])),
    preserved
  )
  assert.equal(
    result.joins.length,
    groups.reduce((count, group) => count + group.length - 1, 0)
  )
  // Every source item must survive exactly once, including running page numbers.
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings).sort(),
    pages.flatMap(({ lines }) => lines.map(({ text }) => text)).sort()
  )
})

test.each(
  readPdfTranslationCases<{
    name: string
    pages: Array<Array<{ text: string; x: number; y: number; width?: number; size?: number }>>
    preservedFrom?: string
    resumeFrom?: string
  }>('bibliography-boundaries-and-numbered-body.jsonl')
)('$name', ({ pages, preservedFrom, resumeFrom }) => {
  const d = extractDocument(
    document(
      pages.map((lines, index) =>
        page(
          lines.map((line) => item(line.text, line.x, line.y, line.width, line.size)),
          index + 1
        )
      )
    )
  )
  if (!preservedFrom) {
    assert.ok(d.units.every((u) => !u.sourceOnly))
    return
  }
  const start = d.units.findIndex((u) => u.source === preservedFrom)
  const end = d.units.findIndex((u) => u.source === resumeFrom)
  assert.ok(start > 0 && end > start)
  assert.ok(d.units.slice(0, start).every((u) => !u.sourceOnly))
  assert.ok(d.units.slice(start, end).every((u) => u.sourceOnly))
  assert.ok(d.units.slice(end).every((u) => !u.sourceOnly))
})

test.each(
  readPdfTranslationCases<{
    name: string
    pages: Array<Array<{ text: string; x: number; y: number; width: number; size: number }>>
    preserved: string[]
    translated: string[]
  }>('narrow-column-bibliography-reading-order.jsonl')
)('$name', ({ pages, preserved, translated }) => {
  const result = extractDocument(
    document(
      pages.map((lines, index) =>
        page(
          lines.map((line) => item(line.text, line.x, line.y, line.width, line.size)),
          index + 1
        )
      )
    )
  )
  for (const source of preserved)
    assert.equal(result.units.find((unit) => unit.source === source)?.sourceOnly, true, source)
  for (const source of translated) {
    const unit = result.units.find((unit) => unit.source === source)
    assert.ok(unit, source)
    assert.equal(Boolean(unit.sourceOnly), false, source)
  }
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings).sort(),
    pages.flatMap((lines) => lines.map((line) => line.text)).sort()
  )
})

test('keeps a two-column body continuation translatable after a reference heading', () => {
  const result = extractDocument(
    document([
      page([
        item('Discussion', 40, 80, 120, 12),
        item('References', 330, 80, 120, 12),
        item(
          'Bengio, Yoshua and Glorot, Xavier. Understanding the difficulty of training deep feedforward neural networks.',
          330,
          120,
          230
        ),
        item(
          'Interestingly, our method bears similarity to the standardization layer, though the methods stem from different goals and perform different tasks.',
          40,
          180,
          230
        ),
        item(
          'Dean, Jeffrey, Corrado, Greg S., and Ng, Andrew Y. Large scale distributed deep networks.',
          330,
          220,
          230
        )
      ])
    ])
  )
  assert.equal(
    result.units.find((unit) => unit.source.startsWith('Interestingly, our method'))?.sourceOnly,
    undefined
  )
  assert.equal(
    result.units.find((unit) => unit.source.startsWith('Bengio, Yoshua'))?.sourceOnly,
    true
  )
  assert.equal(
    result.units.find((unit) => unit.source.startsWith('Dean, Jeffrey'))?.sourceOnly,
    true
  )
})

test('explicit native line completion preserves justified words across wide gaps', () => {
  const p = page([
    item('Ethical', 40, 100, 30, 10, false),
    item('clearance', 90, 100, 40, 10, false),
    item('number', 165, 100, 30)
  ])
  assert.equal(extractPage(p).blocks[0].source, 'Ethical clearance number')
})

test('an unfinished native line is not evidence for joining separate columns', () => {
  const p = page([
    item('Left column', 40, 100, 240, 10, false),
    item('Right column', 330, 100, 240, 10, false)
  ])
  assert.equal(extractPage(p).blocks.length, 2)
  p.items[1].hasEOL = true
  assert.equal(extractPage(p).blocks.length, 2)
})

test('adaptive leading retains every double-spaced line and recognizes a new indent', () => {
  const lines = [
    'The first paragraph contains enough printed text to establish line spacing',
    'and this second line continues without skipping any of the original words',
    'until this final line reaches its end.',
    'The next paragraph begins with a clearly visible first-line indentation',
    'and its second line returns to the common left edge of the body text.'
  ]
  const p = page(
    lines.map((text, i) =>
      item(text, [0, 3].includes(i) ? 58 : 40, 100 + i * 24, i === 2 ? 180 : 360)
    )
  )
  const blocks = extractPage(p).blocks
  assert.equal(blocks.length, 2)
  assert.deepEqual(
    blocks.map((b) => b.items.length),
    [3, 2]
  )
})

const before = 'The patients in this study described a number of difficulties with their daily'
const after = 'activities and this continuation belongs to the same sentence on the next page.'
test('cross-page continuation retains distinct physical anchors', () => {
  const d = extractDocument(
    document([page([item(before, 330, 700)]), page([item(after, 40, 100)], 2)])
  )
  assert.equal(d.joins.length, 1)
  assert.equal(d.units.length, 1)
  assert.deepEqual(
    d.units[0].fragments.map((f) => f.page),
    [1, 2]
  )
  assert.ok(d.units[0].source.includes('daily activities'))
})

test('headings, skipped pages and short intervening body lines prevent unsafe joins', () => {
  const first = page([item(before, 330, 700)])
  for (const second of [
    page([item('Results', 40, 65, 80, 11), item(after, 40, 100)], 2),
    page([item(after, 40, 100)], 3),
    page([item('Unclassified short body line.', 40, 65, 180), item(after, 40, 100)], 2)
  ]) {
    assert.equal(extractDocument(document([first, second])).joins.length, 0)
  }
})

test.each(['table', 'heading', 'body', 'complete'] as const)(
  'joins a broken-word page tail past only a proven floating table: %s',
  (kind) => {
    const prefix = 'The measured response changes with the input scale of each sample and we ap-'
    const tail =
      'ply the same setting to all measured samples and report the final response separately.'
    const rows = [100, 112, 124].flatMap((y, index) => [
      item(
        index === 0 ? 'apply' : `Method ${String.fromCharCode(65 + index)}`,
        40,
        y,
        50,
        10,
        false
      ),
      item(String(462 - index), 160, y, 20, 10, false),
      item(String(32 - index), 230, y, 20)
    ])
    const inputs = [
      item('Table 2. Measured responses', 40, 85, 190, 9),
      ...rows,
      ...(kind === 'heading' ? [item('Results', 40, 145, 80, 11)] : []),
      ...(kind === 'body' ? [item('An independent body note.', 40, 145, 180)] : []),
      item(tail, 40, 170, 240)
    ]
    const result = extractDocument(
      document([
        page([item(kind === 'complete' ? prefix.replace('ap-', 'apply.') : prefix, 330, 700)]),
        page(inputs, 2)
      ])
    )
    assert.equal(result.joins.length, kind === 'table' ? 1 : 0)
    if (kind === 'table') {
      const paragraph = result.units.find((unit) => unit.source.startsWith('The measured'))!
      assert.deepEqual(
        paragraph.fragments.map((fragment) => fragment.page),
        [1, 2]
      )
      assert.ok(paragraph.source.includes('apply the same'))
      assert.ok(!paragraph.source.includes('Measured responses'))
    }
    assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length + 1)
  }
)

test('ambiguous visible hyphens survive; independent source spelling permits dehyphenation', () => {
  const d = extractDocument(
    document([
      page([
        item('The outcome was recorded through a participant-', 40, 100),
        item('completed questionnaire.', 40, 112),
        item('Independent measurement was validated.', 40, 160),
        item('A different measure-', 40, 200),
        item('ment was retained.', 40, 212)
      ])
    ])
  )
  assert.ok(
    d.units.some(
      (u) => u.source.includes('participant-completed') && u.risks.includes('ambiguous-line-hyphen')
    )
  )
  assert.ok(d.units.some((u) => u.source.includes('measurement was retained')))
})

test('keeps formula text with damaged PDF ligature extraction in the original', () => {
  const p = page([
    item(
      'The method uses pffiffiffiffiffi in a formula and continues with enough prose to remain a paragraph.',
      40,
      100,
      500
    )
  ])
  const result = extractDocument(document([p]))
  assert.equal(result.units.length, 1)
  assert.equal(result.units[0].sourceOnly, true)
  assert.ok(result.units[0].risks.includes('formula-extraction'))
})

test.each(
  readPdfTranslationCases<{
    name: string
    top: number
    pageNumber: number
    markerSize: number
    rise: number
    separate: boolean
  }>('numbered-affiliation-row-boundaries.jsonl')
)('$name', ({ top, pageNumber, markerSize, rise, separate }) => {
  const inputs = [
    item('Ada Example', 260, top, 100),
    item('1', 240, top + 12 - rise, 4, markerSize, false),
    item('School of Computing, Example University', 244, top + 12, 140),
    item('2', 220, top + 24 - rise, 4, markerSize, false),
    item('Institute of Science, Another University', 224, top + 24, 180)
  ]
  const result = extractDocument(document([page(inputs, pageNumber)]))
  assert.equal(result.units.length, separate ? 3 : 1)
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  if (separate) {
    assert.equal(result.units[0].source, 'Ada Example')
    assert.ok(result.units[1].source.startsWith('1School'))
    assert.ok(result.units[2].source.startsWith('2Institute'))
  }
})

test.each([false, true])(
  'keeps a numbered affiliation with its terminal place row (shifted=%s)',
  (shifted) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName: string,
      height = 12,
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName,
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL
    })
    const items = [
      row('An experimental note on image geometry', 60, 700, 290, 'Title', 12, true),
      row('A. N. Vale', 95, 670, 55, 'Byline'),
      row('1,', 150, 674.32, 6, 'Number', 8),
      row('a)', 158, 674.32, 7, 'Marker', 8),
      row('and B. Mora', 169, 670, 65, 'Byline'),
      row('2', 234, 674.32, 4, 'Number', 8, true),
      row('1)', 95, 653.32, 7, 'Marker', 8),
      row('Research Fellow, Example University,', 103, 649, 240, 'Address', 12, true),
      row('Canada.', shifted ? 101 : 95, 628, 31, 'Address', 12, true),
      row('2)', 95, 611.32, 7, 'Marker', 8),
      row('Senior Researcher, Northshore Institute', 103, 607, 241, 'Address', 12, true)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 790, rotation: 0, items }]
    })
    const byline = units.find((unit) => unit.items.includes('1:1'))
    const affiliation = units.find((unit) => unit.items.includes('1:7'))
    expect(affiliation?.items.includes('1:8')).toBe(!shifted)
    expect(byline?.sourceOnly ?? false).toBe(!shifted)
    if (!shifted) {
      expect(byline?.items).toEqual(['1:1', '1:2', '1:3', '1:4', '1:5'])
      expect(affiliation?.source).toBe('1)Research Fellow, Example University, Canada.')
      expect(affiliation?.items).toEqual(['1:6', '1:7', '1:8'])
    }
  }
)

test('keeps author metadata with superscript markers in the original', () => {
  const p = page([
    item('Sara Stoudt 1,2☯, Valeri N. Vasquez 1,3☯, Ciera C. Martinez 1,4*', 40, 100, 500)
  ])
  const result = extractDocument(document([p]))
  assert.equal(result.units[0].sourceOnly, true)
  assert.ok(result.units[0].risks.includes('metadata-extraction'))
})

test('three-em first-line rounding joins the return line but preserves a new indent', () => {
  const p = page([
    item('Context. This first sentence contains enough words to continue', 70.01, 100, 340),
    item('on the following line and retain its paragraph identity.', 40, 124, 360),
    item('Objectives. A different paragraph begins at the same indented position', 70.01, 148, 340),
    item('and continues here until its final sentence.', 40, 172, 280)
  ])
  assert.deepEqual(
    extractPage(p).blocks.map((b) => b.items.length),
    [2, 2]
  )
  const references = page([
    item('A complete reference entry ends here. Journal 2020;3:42.', 70.01, 100, 340),
    item('4. A different reference begins on the following printed line', 40, 124, 360)
  ])
  assert.equal(extractPage(references).blocks.length, 2)
})

test('short lower-case prose tails join, while numeric rows and headings remain separate', () => {
  const first = item('No significant differences were seen for cosmetic outcomes and', 58, 100, 230)
  for (const [text, count] of [
    ['pain scores.', 1],
    ['12.34', 2],
    ['Results.', 2]
  ] as const) {
    const p = page([first, item(text, 40, 112, 50)])
    assert.equal(extractPage(p).blocks.length, count, text)
  }
})

test.each([true, false])(
  'joins a terminal word at the witnessed return margin (aligned=%s)',
  (aligned) => {
    const lead = 'The revised procedure applies across the intervals identified by the'
    const native = (str: string, x: number, y: number, width: number): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 10,
      transform: [10, 0, 0, 10, x, y],
      fontName: 'Body',
      fontAscent: 0.75,
      fontDescent: -0.25,
      fontVertical: false,
      hasEOL: true
    })
    const items = [
      native(
        'The earlier group fills the same printed width across every selected interval.',
        60,
        530,
        400
      ),
      native(lead, 75, 480, 385),
      native('survey.', aligned ? 60 : 56, 467.5, 29)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
    const owner = units.find((unit) => unit.items.includes('1:1'))
    expect(owner?.source).toBe(aligned ? lead + ' survey.' : lead)
    expect(owner?.items).toEqual(aligned ? ['1:1', '1:2'] : ['1:1'])
    expect(units.filter((unit) => unit.items.includes('1:2'))).toHaveLength(1)
  }
)

test.each([true, false])(
  'retains an intact mixed header over witnessed integer columns (aligned=%s)',
  (aligned) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      height = 10,
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName,
      fontAscent: 0.75,
      fontDescent: -0.25,
      fontVertical: false,
      hasEOL
    })
    const items = [
      row('Table 1: Measurements for the selected observations.', 182, 515.2, 236, 'Body'),
      row('', 207, 500, 0, 'Math', 0, true),
      row('k', 207, 500, 6, 'Math'),
      row('Size of', 224, 500, 41),
      row('R', 268, 500, 6, 'Math'),
      row('k', 274, 498.5, 4, 'Script', 7),
      row('G', 290, 500, 6, 'Math'),
      row('(', 297, 500, 4, 'Symbol'),
      row('R', 301, 500, 6, 'Math'),
      row('k', 307, 498.5, 4, 'Script', 7),
      row(') =', 312, 500, 14, 'Symbol'),
      row('H', 329, 500, 6, 'Math'),
      row('(', 336, 500, 4, 'Symbol'),
      row('R', 340, 500, 6, 'Math'),
      row('k', 346, 498.5, 4, 'Script', 7),
      row(')', 351, 500, 4, 'Symbol'),
      row('', 208, 482.5, 0, 'Body', 0, true),
      ...['4', '15', '106'].flatMap((first, index) => {
        const y = 482.5 - index * 12.4
        return [
          row(first, 213 - first.length * 5, y, first.length * 5),
          row('8', 248.5, y, 5),
          row('15', !aligned && index === 1 ? 321 : 317.5, y, 10, 'Body', 10, true)
        ]
      })
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
    const owner = units.find((unit) => unit.items.includes('1:3'))
    expect(owner?.source).toContain('Size of')
    expect(owner?.sourceOnly ?? false).toBe(aligned)
    expect(units.find((unit) => unit.items.includes('1:0'))?.sourceOnly).toBeUndefined()
  }
)

test('explicit keyword metadata stays separate after a full-width paragraph ending', () => {
  const p = page([
    item('The conclusion contains sufficiently long text to span the full column.', 40, 100, 340),
    item('Keywords: yoga, meditation, cancer pain, metastatic breast cancer', 40, 112, 350)
  ])
  assert.equal(extractPage(p).blocks.length, 2)
})

test('standalone same-size styled headings separate without splitting inline emphasis', () => {
  const styled = (text: string, x: number, y: number, width: number, fontName: string) => ({
    ...item(text, x, y, width),
    fontName
  })
  const p = page([
    styled(
      'The preceding paragraph ends with sufficiently long text in this line.',
      40,
      100,
      400,
      'body'
    ),
    styled('Treatment effects on daily pain', 40, 112, 170, 'emphasis'),
    styled(
      'This following paragraph contains a label and continues in the same text block',
      55,
      124,
      400,
      'body'
    ),
    styled('The statistical ', 40, 136, 66, 'body'),
    styled('F', 106, 136, 5, 'emphasis'),
    styled(' value remains part of the surrounding sentence.', 111, 136, 230, 'body')
  ])
  const blocks = extractPage(p).blocks
  assert.equal(blocks.length, 3)
  assert.equal(blocks[1].source, 'Treatment effects on daily pain')
  assert.equal(blocks[2].items.length, 4)
})

test('line-initial styled labels separate abstract sections without splitting their continuations', () => {
  const styled = (text: string, x: number, y: number, width: number, fontName = 'body') => ({
    ...item(text, x, y, width),
    fontName
  })
  for (const labelFont of ['label', 'body']) {
    const p = page([
      styled('Design:', 40, 100, 35, labelFont),
      styled('The study examined participants over several visits.', 80, 100, 310),
      styled('All follow-up assessments were conducted as scheduled.', 40, 112, 350),
      styled('Findings:', 40, 124, 40, labelFont),
      styled('The groups did not differ in the primary outcome.', 85, 124, 305),
      styled('The difference was small at all subsequent visits.', 40, 136, 340),
      styled('The ', 40, 148, 20),
      styled('secondary', 60, 148, 45, 'label'),
      styled(' outcome also remained unchanged.', 105, 148, 220)
    ])
    const blocks = extractPage(p).blocks
    assert.deepEqual(
      blocks.map((block) => block.items.length),
      labelFont === 'label' ? [3, 6] : [9]
    )
  }
})

test('larger styled headings separate from flush-left body without promoting smaller styled lines', () => {
  for (const headingSize of [11, 10, 9]) {
    const p = page([
      {
        ...item('Study design and eligibility criteria', 40, 100, 200, headingSize),
        fontName: 'heading'
      },
      {
        ...item(
          'The randomized study enrolled eligible participants from the clinic',
          40,
          116,
          300
        ),
        fontName: 'body'
      },
      {
        ...item('and followed their outcomes over the entire observation period.', 40, 128, 300),
        fontName: 'body'
      }
    ])
    assert.deepEqual(
      extractPage(p).blocks.map((block) => block.items.length),
      headingSize === 11 ? [1, 2] : [3]
    )
  }
})

test('a styled label wrapping inside a numbered sentence remains in its paragraph', () => {
  const p = page([
    {
      ...item('We assessed (1) Retention: the completed visits and (2)', 40, 100, 350),
      fontName: 'body'
    },
    { ...item('Adherence:', 40, 112, 50), fontName: 'label' },
    {
      ...item('the number of days with completed self-monitoring.', 95, 112, 295),
      fontName: 'body'
    }
  ])
  assert.deepEqual(
    extractPage(p).blocks.map((block) => block.items.length),
    [3]
  )
})

test('numbered entries retain hanging lines and short numeric year tails', () => {
  const p = page([
    item('1.', 40, 100, 10, 10, false),
    item('Author A. A reference entry with a long title', 70, 100, 260),
    item('The continuation belongs to the first entry.', 70, 112, 220),
    item('2020;4:8.', 70, 124, 40),
    item('2.', 40, 136, 10, 10, false),
    item('Author B. A different reference entry', 70, 136, 230),
    item('More source text for the second reference.', 70, 148, 230),
    item('5.2', 400, 148, 20)
  ])
  const blocks = extractPage(p).blocks
  const first = blocks.find((b) => b.items.includes('1:0')),
    second = blocks.find((b) => b.items.includes('1:4'))
  assert.ok(first && second)
  assert.deepEqual(first.items, ['1:0', '1:1', '1:2', '1:3'])
  assert.deepEqual(second.items, ['1:4', '1:5', '1:6'])
  assert.ok(!first.items.includes('1:7') && !second.items.includes('1:7'))
})

test('a short hyphenated ending remains with its preceding scientific phrase', () => {
  const p = page([
    item('The rates were strongly correlated with attendance (Pearson two-', 40, 100, 360, 12),
    item('tailed).', 40.0006, 115, 30, 12)
  ])
  const d = extractDocument(document([p]))
  assert.equal(d.units.length, 1)
  assert.ok(d.units[0].source.endsWith('two-tailed).'))
})

test('square-bracket numbered entries do not become cross-column prose continuations', () => {
  const d = extractDocument(
    document([
      page([
        item(
          '[11] Author A. This reference contains enough printed words for the prose length gate',
          40,
          700,
          240
        ),
        item(
          'continued source words on the right column should not be presumed to be body prose',
          330,
          100,
          240
        )
      ])
    ])
  )
  assert.equal(d.joins.length, 0)
})

test('a narrow terminal word joins a multiline paragraph, not an isolated label', () => {
  const lines = [
    item('The library offers several ways of displaying observations and supports', 40, 100, 240),
    item('a consistent mapping between visual properties and each semantic variable', 40, 112, 240)
  ]
  for (const [tail, x, count] of [
    ['type.', 40, 1],
    ['of 2.75%.', 40, 1],
    ['2.75%.', 40, 2],
    ['of 2.75%.', 330, 2],
    ['Type.', 40, 2],
    ['3.14', 40, 2],
    ['type.', 330, 2]
  ] as const)
    assert.equal(extractPage(page([...lines, item(tail, x, 124, 20)])).blocks.length, count, tail)
  assert.equal(extractPage(page([lines[1], item('type.', 40, 124, 20)])).blocks.length, 2)
})

test('keeps superscripts with their native line across staggered columns', () => {
  const p = page([
    item('Left paragraph ends here.', 40, 200, 200, 9.25, false),
    item('24', 240, 196.64, 8, 7.03, false),
    item(' and continues.', 250, 200, 30),
    // Its baseline is closer to the left superscript than the left body baseline.
    item('Right column begins here.', 330, 194.87, 230, 9.25),
    item('Next line in the left paragraph.', 40, 211, 240, 9.25)
  ])
  const blocks = extractPage(p).blocks
  assert.ok(blocks.some((block) => block.source.includes('here.24 and continues.')))
  assert.ok(!blocks.some((block) => block.source === '24'))
  assert.equal(blocks.flatMap((block) => block.items).length, p.items.length)
})

test.each(
  readPdfTranslationCases<{
    name: string
    items: Array<{ text: string; x: number; y: number; width: number; size: number }>
    fraction: string
    prefix: string
    continuation: string
  }>('inline-fraction-body-boundaries.jsonl')
)('$name', ({ items, fraction, prefix, continuation }) => {
  const result = extractDocument(
    document([page(items.map((i) => item(i.text, i.x, i.y, i.width, i.size, false)))])
  )
  assert.equal(result.units.find((unit) => unit.source === fraction)?.sourceOnly, true)
  assert.ok(result.units.some((unit) => unit.source === prefix && !unit.sourceOnly))
  assert.ok(result.units.some((unit) => unit.source === continuation && !unit.sourceOnly))
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings).sort(),
    items.map((i) => i.text).sort()
  )
})

test.each(
  readPdfTranslationCases<{
    name: string
    first: string
    tail: string
    change: string
    combined?: boolean
    joined?: string
  }>('hanging-hyphenated-heading-boundaries.jsonl')
)('$name', ({ first, tail, change, combined, joined }) => {
  const items = [
    ...(combined
      ? [{ ...item(`3.2 ${first}`, 40, 100, 206, 12), fontName: 'heading' }]
      : [
          { ...item('3.2', 40, 100, 18, 12, false), fontName: 'heading' },
          { ...item(first, 66, 100, 180, 12), fontName: 'heading' }
        ]),
    ...(!combined || change === 'intervening'
      ? [{ ...item('A separate column remains independent.', 330, 108, 210, 10), fontName: 'body' }]
      : []),
    {
      ...item(tail, change === 'column' ? 330 : 66, change === 'gap' ? 150 : 114, 140, 12),
      fontName: change === 'style' ? 'different' : 'heading'
    },
    {
      ...item(
        'These networks provide sufficiently detailed body text to identify the ordinary document style.',
        40,
        180,
        260,
        10
      ),
      fontName: 'body'
    }
  ]
  const result = extractDocument(document([page(items)])),
    sources = result.units.map((u) => u.source)
  if (joined) assert.ok(sources.includes(joined), JSON.stringify(sources))
  else {
    assert.ok(sources.includes(`3.2 ${first}`), JSON.stringify(sources))
    assert.ok(sources.includes(tail), JSON.stringify(sources))
  }
  assert.equal(result.units.flatMap((u) => u.items).length, items.length)
})

test.each(
  readPdfTranslationCases<{ name: string; first: string; second: string; separate: boolean }>(
    'algorithm-comment-row-ownership.jsonl'
  )
)('$name', ({ first, second, separate }) => {
  const result = extractDocument(
    document([
      page([
        item('m ← 0', 40, 100, 30, 10, false),
        item(first, 75, 100, 200),
        ...(separate ? [item('v ← 0', 40, 112, 30, 10, false)] : []),
        item(second, 75, 112, 200)
      ])
    ])
  )
  const comments = result.units.filter((u) => !u.sourceOnly)
  assert.equal(comments.length, separate ? 2 : 1)
  assert.equal(comments.map((u) => u.source).join(' '), `${first} ${second}`)
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    ['m ← 0', first, ...(separate ? ['v ← 0'] : []), second].sort()
  )
})

test.each(
  readPdfTranslationCases<{ name: string; source: string; sourceOnly: boolean }>(
    'named-math-operators-preserve-source.jsonl'
  )
)('$name', ({ source, sourceOnly }) => {
  const result = extractDocument(document([page([item(source, 40, 100)])]))
  assert.equal(result.units.length, 1)
  assert.equal(Boolean(result.units[0].sourceOnly), sourceOnly)
  assert.equal(result.units[0].source, source)
})

test.each(
  readPdfTranslationCases<{
    name: string
    top: number
    secondFont: string
    expectedJoined: boolean
    horizontalOffset?: number
    leftAligned?: boolean
    intervening?: boolean
    gap?: number
  }>('centered-wrapped-paper-title.jsonl')
)(
  '$name',
  ({
    top,
    secondFont,
    expectedJoined,
    horizontalOffset = 0,
    leftAligned,
    intervening,
    gap = 23
  }) => {
    const first = 'Efficient Computing with Only One',
      second = leftAligned ? 'cache' : 'Shared Cache'
    const result = extractDocument(
      document([
        page([
          { ...item(first, 120 + horizontalOffset, top, 360, 18), fontName: 'title' },
          ...(intervening ? [{ ...item('Note', 500, top, 40, 10), fontName: 'body' }] : []),
          {
            ...item(
              second,
              (leftAligned ? 120 : 250) + horizontalOffset,
              top + gap,
              leftAligned ? 45 : 100,
              18
            ),
            fontName: secondFont
          },
          { ...item('A. Researcher', 260, top + 65, 80, 12), fontName: 'author' },
          {
            ...item(
              'Ordinary body text provides an independent font size for the page.',
              40,
              top + 150,
              400,
              10
            ),
            fontName: 'body'
          },
          {
            ...item('Additional ordinary body text continues here.', 40, top + 162, 300, 10),
            fontName: 'body'
          }
        ])
      ])
    )
    assert.equal(
      result.units.some((unit) => unit.source === first + ' ' + second),
      expectedJoined
    )
    assert.equal(result.units.flatMap((unit) => unit.items).length, intervening ? 6 : 5)
  }
)

test.each(
  readPdfTranslationCases<{ name: string; header: string; body: string[]; preserved: boolean }>(
    'indented-python-listing-preserves-source.jsonl'
  )
)('$name', ({ header, body, preserved }) => {
  const texts = [header, ...body]
  const prose = 'The surrounding explanation must still be translated.'
  const items = [
    item(header, 60, 80, 240),
    ...body.map((text, index) => item(text, 75, 92 + index * 12, 260)),
    item(prose, 60, 92 + body.length * 12, 340)
  ]
  const result = extractDocument(document([page(items)]))
  if (preserved) {
    for (const text of texts)
      assert.equal(
        result.units.find((unit) => unit.originalStrings.includes(text))?.sourceOnly,
        true
      )
  } else assert.ok(result.units.some((unit) => !unit.sourceOnly && unit.source.includes(body[0])))
  assert.ok(result.units.some((unit) => !unit.sourceOnly && unit.source.includes(prose)))
  assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
})

test.each(
  readPdfTranslationCases<{ name: string; prefix: string; preserved: boolean }>(
    'numeric-citation-before-prose.jsonl'
  )
)('$name', ({ prefix, preserved }) => {
  const result = extractDocument(
    document([
      page([
        item(prefix, 40, 100, 100, 10, false),
        item(']. These results remain consistent.', 140, 100, 200, 10, true)
      ])
    ])
  )
  assert.equal(
    result.units.find((unit) => unit.originalStrings.includes(prefix))?.sourceOnly === true,
    preserved
  )
  if (!preserved) {
    assert.equal(result.units.length, 1)
    assert.ok(result.units[0].source.includes('These results remain consistent.'))
  }
  assert.equal(result.units.flatMap((unit) => unit.items).length, 2)
})

test.each(
  readPdfTranslationCases<{ name: string; prefix: string }>('citation-lead-in-is-not-formula.jsonl')
)('$name', ({ prefix }) => {
  const texts = [prefix, 'Example et al., 2020', '], we compare the two methods.']
  const result = extractDocument(
    document([
      page([
        item(texts[0], 40, 100, 60, 10, false),
        item(texts[1], 100, 100, 100, 10, false),
        item(texts[2], 200, 100, 180, 10, true)
      ])
    ])
  )
  assert.equal(result.units.length, 1)
  assert.ok(!result.units[0].sourceOnly)
  assert.ok(result.units[0].source.startsWith(prefix))
  assert.deepEqual(result.units[0].originalStrings, texts)
})

test.each(
  readPdfTranslationCases<{
    name: string
    first: string
    next: string
    gap: number
    joined: boolean
    nextWidth?: number
    nextX?: number
  }>('wrapped-caption-numeric-parameter.jsonl')
)('$name', ({ first, next, gap, joined, nextWidth = 360, nextX = 40 }) => {
  const result = extractDocument(
    document([page([item(first, 40, 100, 480), item(next, nextX, 100 + gap, nextWidth)])])
  )
  assert.equal(
    result.units.some((unit) => unit.source === first + ' ' + next),
    joined
  )
  assert.equal(result.units.flatMap((unit) => unit.items).length, 2)
})

test.each(
  readPdfTranslationCases<{
    name: string
    tail: string
    joined: boolean
    tailFirst?: boolean
    continued?: boolean
  }>('formula-prose-short-wrap.jsonl')
)('$name', ({ tail, joined, tailFirst, continued }) => {
  const first = 'we can use a larger batch when memory'
  const tailItem = item(tail, 40, continued ? 124 : 112, 100)
  const inputs = [
    item('1', 150, 96, 4, 7, false),
    item('N', 149, 103.5, 6, 7, false),
    item(first, 180, 100, 350),
    ...(continued ? [item('is allocated according to the estimated workload', 180, 112, 350)] : [])
  ]
  if (tailFirst) inputs.unshift(tailItem)
  else inputs.push(tailItem)
  const result = extractDocument(document([page(inputs)]))
  assert.equal(
    result.units.some((u) => u.source.includes(first) && u.source.endsWith(tail)),
    joined
  )
  assert.equal(result.units.flatMap((u) => u.items).length, inputs.length)
})

test.each(
  readPdfTranslationCases<{ name: string; first: string; next: string; expected: string }>(
    'hyphenated-prose-before-formula.jsonl'
  )
)('$name', ({ first, next, expected }) => {
  const result = extractDocument(
    document([
      page([
        item(first, 60, 100, 420),
        item(next, 40, 112, 50),
        item('1', 110, 108, 4, 7, false),
        item('N', 109, 115.5, 6, 7, false),
        item(').', 125, 112, 10),
        item('These operations are counted.', 40, 180, 240)
      ])
    ])
  )
  assert.ok(result.units.some((u) => u.source === expected))
  assert.ok(result.units.some((u) => u.sourceOnly && u.source === '1/N'))
  assert.equal(result.units.flatMap((u) => u.items).length, 6)
})

test.each(
  readPdfTranslationCases<{
    name: string
    rows: number
    columnDrift: number
    table: boolean
    boldLastValue: boolean
  }>('aligned-numeric-table-cells.jsonl')
)('$name', ({ rows, columnDrift, table, boldLastValue }) => {
  const inputs = [
    item('Method', 50, 100, 35, 10, false),
    item('Training', 110, 100, 35, 10, false),
    item('Inference', 170, 100, 40, 10, false),
    item('Search', 240, 100, 35, 10, true),
    ...Array.from({ length: rows }, (_, row) => {
      const y = 124 + row * 12
      const drift = columnDrift * row
      return [
        item(`variant-${String.fromCharCode(97 + row)}`, 50, y, 40, 10, false),
        item(`${11 + row}.2`, 115 + drift, y, 20, 10, false),
        item(`${21 + row}.3`, 175 + drift, y, 20, 10, false),
        ...(boldLastValue
          ? [
              item('2.4 /', 245 + drift, y, 20, 10, false),
              { ...item('3.5', 268 + drift, y, 15, 10, true), fontName: 'bold' }
            ]
          : [item('31.4', 245 + drift, y, 20, 10, true)])
      ]
    }).flat()
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    inputs.map((i) => i.str).sort()
  )
  if (!table) {
    assert.ok(result.units.some((u) => u.source.includes('variant-a') && u.source.includes('11.2')))
    return
  }
  for (const label of ['Method', 'Training', 'Inference', 'Search'])
    assert.ok(result.units.some((u) => u.source === label && !u.sourceOnly))
  for (let row = 0; row < rows; row++) {
    assert.ok(
      result.units.some(
        (u) => u.source === `variant-${String.fromCharCode(97 + row)}` && !u.sourceOnly
      )
    )
    for (const value of [`${11 + row}.2`, `${21 + row}.3`, boldLastValue ? '2.4 / 3.5' : '31.4']) {
      const cell = result.units.find(
        (u) => u.source === value && u.fragments[0].rect.y > 110 + row * 12
      )
      assert.ok(cell?.sourceOnly, value)
      assert.equal(cell.fragments.length, 1)
      assert.ok(cell.fragments[0].rect.bottom - cell.fragments[0].rect.y < 12)
    }
  }
})

test.each(
  readPdfTranslationCases<{
    name: string
    sign: string
    rows: number
    drift: number
    gap: number
    table: boolean
  }>('signed-two-column-table.jsonl')
)('$name', ({ sign, rows, drift, gap, table }) => {
  const inputs = Array.from({ length: rows }, (_, row) => {
    const y = 120 + row * 12
    return [
      ...(row < rows - 1
        ? [
            item('L', 50, y, 7, 10, false),
            item('ab', 57, y + 1.5, 8, 7, false),
            item('- ∅', 68, y, 18, 10, false)
          ]
        : [item('Random initialization', 50, y, 100, 10, false)]),
      item(`${sign}${row + 1}.25`, 150 + gap + row * drift, y, 25)
    ]
  }).flat()
  const result = extractDocument(document([page(inputs)]))
  assert.equal(result.units.flatMap((u) => u.items).length, inputs.length)
  const label = result.units.find((u) => u.source === 'Random initialization')
  const formula = result.units.find((u) => u.source === 'Lab - ∅')
  if (!table) {
    assert.ok(!label || !formula?.sourceOnly)
    return
  }
  assert.ok(label && !label.sourceOnly)
  assert.equal(result.units.filter((u) => u.source === 'Lab - ∅' && u.sourceOnly).length, rows - 1)
  for (let row = 0; row < rows; row++)
    assert.ok(result.units.some((u) => u.source === `${sign}${row + 1}.25` && u.sourceOnly))
  assert.ok(result.units.every((u) => u.fragments[0].rect.bottom - u.fragments[0].rect.y < 14))
})

test.each(
  readPdfTranslationCases<{ name: string; value: string; drift: number; table: boolean }>(
    'scientific-notation-table-columns.jsonl'
  )
)('$name', ({ value, drift, table }) => {
  const inputs = [0, 1, 2].flatMap((row) => [
    item(`Variant ${String.fromCharCode(65 + row)}`, 50, 120 + row * 12, 50, 10, false),
    item(value, 160 + row * drift, 120 + row * 12, 50, 10, false),
    item(`${70 + row}.2%`, 260 + row * drift, 120 + row * 12, 30)
  ])
  const result = extractDocument(document([page(inputs)]))
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  assert.equal(
    result.units.filter((unit) => unit.source === value && unit.sourceOnly).length,
    table ? 3 : 0
  )
  if (table)
    assert.equal(result.units.filter((unit) => /^Variant [A-C]$/u.test(unit.source)).length, 3)
})

test.each(
  readPdfTranslationCases<{ name: string; drift: number; rowGap: number; table: boolean }>(
    'sparse-score-table-columns.jsonl'
  )
)('$name', ({ drift, rowGap, table }) => {
  const inputs = Array.from({ length: 4 }, (_, row) => {
    const y = 120 + row * rowGap + (row === 3 ? 4 : 0)
    return [
      item(`Variant ${String.fromCharCode(65 + row)}`, 50, y, 50, 10, false),
      ...(row % 2 ? [item('1', 280, y, 5, 10, false)] : []),
      item(`${row + 1}.25`, 380 + row * drift, y, 25)
    ]
  }).flat()
  const result = extractDocument(document([page(inputs)]))
  assert.equal(result.units.flatMap((u) => u.items).length, inputs.length)
  for (let row = 0; row < 4; row++) {
    const label = result.units.find((u) => u.source === `Variant ${String.fromCharCode(65 + row)}`)
    assert.equal(
      result.pages[0].blocks.some(
        (block) => block.tableCell && block.source === `Variant ${String.fromCharCode(65 + row)}`
      ),
      table
    )
    if (table) assert.equal(label!.fragments[0].rect.x, 50)
    if (table) {
      assert.ok(!label!.sourceOnly)
      const value = result.units.find((u) => u.source === `${row + 1}.25`)
      assert.ok(value?.sourceOnly)
      assert.ok(value.fragments[0].rect.bottom - value.fragments[0].rect.y < 12)
    }
  }
})

test.each(
  readPdfTranslationCases<{ name: string; rotation: number }>(
    'rotated-margin-stamp-column-order.jsonl'
  )
)('$name', ({ rotation }) => {
  const left = ['First left paragraph ends here.', 'Second left paragraph ends here.']
  const right = ['First right paragraph ends here.', 'Second right paragraph ends here.']
  const stamp = item('Example publication margin stamp', 20, 310, 340, 20)
  stamp.transform = [0, rotation * 20, -rotation * 20, 0, 20, 490]
  const result = extractDocument(
    document([
      page([
        item('A spanning paper title', 70, 90, 460, 18),
        item(left[0], 45, 260, 235),
        item(left[1], 45, 300, 235),
        item(right[0], 320, 240, 235),
        item(right[1], 320, 280, 235),
        stamp
      ])
    ])
  )
  assert.deepEqual(
    result.units.filter((u) => [...left, ...right].includes(u.source)).map((u) => u.source),
    [...left, ...right]
  )
  assert.equal(
    result.units.flatMap((u) => u.originalStrings).filter((text) => text === stamp.str).length,
    1
  )
})

test.each(
  readPdfTranslationCases<{ name: string; prefix: string; preserved: boolean }>(
    'cited-model-conjunction-prose.jsonl'
  )
)('$name', ({ prefix, preserved }) => {
  const result = extractDocument(
    document([
      page([
        item(prefix, 40, 100, 100, 10, false),
        item('OtherNet remains efficient in small networks.', 145, 100, 290, 10, true)
      ])
    ])
  )
  assert.equal(
    Boolean(result.units.find((u) => u.originalStrings.includes(prefix))?.sourceOnly),
    preserved
  )
  if (!preserved) assert.equal(result.units.length, 1)
  assert.equal(result.units.flatMap((u) => u.originalStrings).length, 2)
})

test.each(
  readPdfTranslationCases<{
    name: string
    rows: Array<{ label?: string; values: string[] }>
  }>('dimension-table-blank-label-rows.jsonl')
)('$name', ({ rows }) => {
  const headers = ['Layer', 'Output size', 'Stride', 'Repeat', 'Channels'].slice(
    0,
    rows[0].values.length + 1
  )
  const inputs = headers.map((text, i) =>
    item(text, 40 + i * 95, 100, 70, 10, i === headers.length - 1)
  )
  for (const [r, row] of rows.entries()) {
    if (row.label) inputs.push(item(row.label, 40, 127 + r * 12, 65, 10, false))
    row.values.forEach((text, c) =>
      inputs.push(item(text, 135 + c * 95, 127 + r * 12, 50, 10, c === row.values.length - 1))
    )
  }
  const result = extractDocument(document([page(inputs)]))
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    inputs.map((i) => i.str).sort()
  )
  for (const label of [...headers, ...rows.flatMap((row) => (row.label ? [row.label] : []))])
    assert.ok(
      result.units.some((u) => u.source === label && !u.sourceOnly),
      label
    )
  for (const value of rows.flatMap((row) => row.values))
    assert.ok(
      result.units.some((u) => u.source === value && u.sourceOnly),
      value
    )
})

test.each(
  readPdfTranslationCases<{
    name: string
    kind: 'authors' | 'roman' | 'formula'
    authors?: string[]
    affiliations?: string[]
    contacts?: string[]
    markers?: string[]
  }>('author-rows-and-roman-list-boundaries.jsonl')
)('$name', ({ kind, authors, affiliations, contacts, markers }) => {
  const items =
    kind === 'authors'
      ? authors!.flatMap((author, index) => [
          item(author, 40 + index * 180, 100, 100),
          item(affiliations![index], 40 + index * 180, 112, 110),
          item(contacts![index], 40 + index * 180, 124, 120)
        ])
      : markers!.flatMap((marker, index) => [
          item(marker, 40, 100 + index * 24, 12, 10, false),
          item('the method converges under this', 60, 100 + index * 24, 220),
          item('condition.', 60, 112 + index * 24, 48)
        ])
  const result = extractDocument(document([page(items)]))
  if (kind === 'authors') {
    for (const text of [...authors!, ...affiliations!, ...contacts!])
      assert.ok(
        result.units.some((u) => u.source === text),
        text
      )
  } else if (kind === 'roman') {
    for (const marker of markers!)
      assert.ok(
        result.units.some(
          (u) =>
            !u.sourceOnly && u.source === marker + ' the method converges under this condition.'
        ),
        marker
      )
  } else {
    assert.ok(result.units.some((u) => u.source === '(x)' && u.sourceOnly))
    assert.ok(result.units.some((u) => !u.sourceOnly && u.source.includes('the method')))
  }
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    items.map((i) => i.str).sort()
  )
})

test.each(
  readPdfTranslationCases<{ name: string; styled: boolean }>(
    'numbered-definition-paragraph-boundaries.jsonl'
  )
)('$name', ({ styled }) => {
  const texts = [
    { ...item('We introduce the following definitions.', 40, 100, 300), fontName: 'body' },
    { ...item('Definition 1 ', 40, 112, 55, 10, false), fontName: styled ? 'bold' : 'body' },
    { ...item('A function has the following property.', 95, 112, 245), fontName: 'body' },
    { ...item('Definition 2 ', 40, 124, 55, 10, false), fontName: styled ? 'bold' : 'body' },
    { ...item('A set satisfies the stated condition.', 95, 124, 245), fontName: 'body' }
  ]
  const result = extractDocument(document([page(texts)]))
  assert.equal(result.units.length, styled ? 3 : 1)
  if (styled) assert.ok(result.units.some((u) => u.source.startsWith('Definition 2')))
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    texts.map((i) => i.str).sort()
  )
})

test.each(
  readPdfTranslationCases<{ name: string; symbol: string; extension: boolean }>(
    'legacy-extension-bracket-source-ownership.jsonl'
  )
)('$name', ({ symbol, extension }) => {
  const items = [
    item('1', 40, 100, 5, 10, false),
    {
      ...item(symbol, 48, extension ? 95.7 : 100, 4.7, 10),
      fontAscent: extension ? 0.04 : 0.75,
      fontDescent: extension ? -0.6 : -0.25
    },
    item('The following sentence remains translatable.', 40, 140, 260)
  ]
  const result = extractDocument(document([page(items)]))
  const owner = result.units.find((unit) => unit.originalStrings.includes(symbol))!
  assert.equal(Boolean(owner.sourceOnly), extension)
  assert.equal(owner.source, extension ? symbol : `1 ${symbol}`)
  assert.ok(!result.units.find((unit) => unit.source.includes('following sentence'))?.sourceOnly)
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings).sort(),
    items.map((i) => i.str).sort()
  )
})

test.each(
  readPdfTranslationCases<{ name: string; detached: boolean }>(
    'tall-inline-delimiter-prose-ownership.jsonl'
  )
)('$name', ({ detached }) => {
  const items = [
    item('exp(x)', 40, 100, 35, 10, false),
    {
      ...item(')', 77, detached ? 88.8 : 100, 6, 10, false),
      fontAscent: detached ? 0.04 : 0.75,
      fontDescent: detached ? -0.6 : -0.25
    },
    item('. The following sentence is ordinary prose.', 86, 100, 250, 10, false)
  ]
  const result = extractDocument(document([page(items)]))
  const prose = result.units.find((u) => u.source.includes('ordinary prose'))!
  assert.ok(!prose.sourceOnly)
  assert.ok(!prose.source.includes('exp(x)'))
  assert.equal(
    result.units.some((u) => u.source === ')' && u.sourceOnly),
    detached
  )
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    items.map((i) => i.str).sort()
  )
})

test.each(
  readPdfTranslationCases<{
    name: string
    operator: string
    offset: number
    size: number
    attached: boolean
  }>('named-operator-lower-limit-ownership.jsonl')
)('$name', ({ operator, offset, size, attached }) => {
  const items = [
    item(', where q ∈', 40, 100, 50, 10, false),
    item(operator, 92, 100, 32, 10, false),
    item('k', 114, 100 + offset, 4.2, size, false),
    item('ak', 126, 100, 10, 10, true)
  ]
  const result = extractDocument(document([page(items)]))
  const prose = result.units.find((u) => u.source.includes('where'))!
  assert.equal(prose.originalStrings.includes('k'), attached)
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    items.map((i) => i.str).sort()
  )
})

test.each(
  readPdfTranslationCases<{ name: string; symbol: string }>(
    'unmapped-control-glyph-prose-boundaries.jsonl'
  )
)('$name', ({ symbol }) => {
  const items = [
    item('The parameter approaches', 40, 100, 120, 10, false),
    item(symbol, 163, 100, 5, 10, false),
    item('under this condition.', 171, 100, 100, 10, true)
  ]
  const result = extractDocument(document([page(items)]))
  assert.ok(result.units.some((u) => u.source === symbol && u.sourceOnly))
  assert.ok(result.units.some((u) => u.source === 'The parameter approaches' && !u.sourceOnly))
  assert.ok(result.units.some((u) => u.source === 'under this condition.' && !u.sourceOnly))
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    items.map((i) => i.str).sort()
  )
})

test.each(
  readPdfTranslationCases<{
    name: string
    indexSize: number
    indexY: number
    prose?: string
    sourceOnly: boolean
  }>('standalone-letter-index-not-unit-name.jsonl')
)('$name', ({ indexSize, indexY, prose, sourceOnly }) => {
  const items = [
    item('m', 40, 100, 8, 10, false),
    item('l', 48, indexY, 3, indexSize, !prose),
    ...(prose ? [item(prose, 54, 100, 220)] : [])
  ]
  const result = extractDocument(document([page(items)]))
  assert.equal(result.units.length, 1)
  assert.equal(Boolean(result.units[0].sourceOnly), sourceOnly)
  assert.deepEqual(
    result.units[0].originalStrings,
    items.map((value) => value.str)
  )
})

test.each(
  readPdfTranslationCases<{ name: string; marker: string; start: string; nextMarker: string }>(
    'lowercase-list-hanging-continuation.jsonl'
  )
)('$name', ({ marker, start, nextMarker }) => {
  const first = `${start} is a composition of several blocks,`,
    tail = 'each containing a simple activation function.',
    next = `${start} also obeys a separate condition.`,
    items = [
      item(marker, 40, 100, 8, 10, false),
      item(first, 54, 100, 240),
      item(tail, 54, 112, 220),
      item(nextMarker, 40, 130, 8, 10, false),
      item(next, 54, 130, 240)
    ],
    result = extractDocument(document([page(items)]))
  assert.deepEqual(
    result.units.map((u) => u.source),
    [`${marker} ${first} ${tail}`, `${nextMarker} ${next}`]
  )
  assert.ok(result.units.every((u) => !u.sourceOnly))
  assert.deepEqual(
    result.units.flatMap((u) => u.items).sort(),
    items.map((_, i) => `1:${i}`).sort()
  )
})

test.each(
  readPdfTranslationCases<{ name: string; operator: string; operatorX: number; blocked: boolean }>(
    'raised-operator-reading-order-barrier.jsonl'
  )
)('$name', ({ operator, operatorX, blocked }) => {
  const prefix = 'The total is',
    continuation = 'the combined contribution of every component.',
    items = [
      item(prefix, 40, 100, 75, 10, false),
      {
        ...item(operator, operatorX, 92.5, 10, 10, false),
        fontAscent: 0.04,
        fontDescent: -0.6
      },
      ...(blocked ? [item('which grows in proportion to', 160, 100, 170)] : []),
      item(continuation, 40, 112, 290)
    ],
    result = extractDocument(document([page(items)])),
    before = result.units.find((unit) => unit.source.startsWith(prefix))!
  assert.ok(before)
  assert.equal(before.source.includes(continuation), !blocked)
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings).sort(),
    items.map((entry) => entry.str).sort()
  )
})

test.each(
  readPdfTranslationCases<{
    name: string
    items: Array<{ text: string; x: number; y: number; width: number; size: number; eol: boolean }>
    expected: string[]
    sourceOnly: boolean[]
  }>('inline-formula-wrapped-reading-order.jsonl')
)('$name', ({ items, expected, sourceOnly }) => {
  const result = extractDocument(
    document([page(items.map((i) => item(i.text, i.x, i.y, i.width, i.size, i.eol)))])
  )
  assert.deepEqual(
    result.units.map((unit) => unit.source),
    expected
  )
  assert.deepEqual(
    result.units.map((unit) => Boolean(unit.sourceOnly)),
    sourceOnly
  )
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings).sort(),
    items.map((i) => i.text).sort()
  )
})

test.each(
  readPdfTranslationCases<{
    name: string
    scores: number
    drift: number
    longLabel: boolean
    table: boolean
    rowGap?: number
    header?: boolean
  }>('multiple-label-table-columns.jsonl')
)('$name', ({ scores, drift, longLabel, table, rowGap = 12, header }) => {
  const inputs = Array.from({ length: 3 }, (_, row) => {
    const y = 120 + row * rowGap
    return [
      item(`Network ${String.fromCharCode(65 + row)}`, 40, y, 60, 10, false),
      item(
        longLabel
          ? 'This is ordinary prose with more than eight words in the description.'
          : 'Pruning method',
        120,
        y,
        110,
        10,
        false
      ),
      item('8 bit', 250, y, 25, 10, false),
      item('24MB', 295, y, 30, 10, false),
      ...Array.from({ length: scores }, (_, column) =>
        item(
          `${70 + row + column}.5%`,
          350 + column * 75 + row * drift,
          y,
          30,
          10,
          column === scores - 1
        )
      )
    ]
  }).flat()
  if (header) inputs.unshift(item('Model', 40, 86, 60, 10, false), item('Method', 120, 86, 110, 10))
  const result = extractDocument(document([page(inputs)]))
  if (header)
    assert.ok(result.pages[0].blocks.some((block) => block.source === 'Model' && block.tableCell))
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  for (let row = 0; row < 3; row++) {
    const label = result.units.find(
      (unit) => unit.source === `Network ${String.fromCharCode(65 + row)}`
    )
    assert.equal(
      result.pages[0].blocks.some(
        (block) => block.tableCell && block.source === `Network ${String.fromCharCode(65 + row)}`
      ),
      table
    )
    if (table) assert.equal(label!.fragments[0].rect.x, 40)
    if (table) {
      assert.equal(result.units.filter((unit) => unit.source === 'Pruning method').length, 3)
      assert.ok(result.units.some((unit) => unit.source === `${70 + row}.5%` && unit.sourceOnly))
      assert.ok(label!.fragments[0].rect.bottom - label!.fragments[0].rect.y < 12)
    }
  }
})

test.each(
  readPdfTranslationCases<{ name: string; value: string; preserved: boolean; proof?: boolean }>(
    'technical-numeric-table-cells.jsonl'
  )
)('$name', ({ value, preserved, proof = true }) => {
  const inputs = Array.from({ length: 3 }, (_, row) => [
    item(`Variant ${String.fromCharCode(65 + row)}`, 40, 120 + row * 12, 70, 10, false),
    item(value, 160, 120 + row * 12, 90, 10, false),
    item(`${75 + row}.5%`, 300, 120 + row * 12, 30, 10, false),
    ...(proof ? [item(`${85 + row}.5%`, 380, 120 + row * 12, 30)] : [])
  ]).flat()
  const result = extractDocument(document([page(inputs)]))
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  const values = result.units.filter((unit) => unit.source === value && unit.sourceOnly)
  assert.equal(values.length, preserved ? 3 : 0)
  if (preserved) {
    for (const unit of values) {
      assert.equal(unit.fragments.length, 1)
      assert.ok(unit.fragments[0].rect.bottom - unit.fragments[0].rect.y < 12)
    }
    assert.ok(result.units.some((unit) => unit.source === 'Variant A' && !unit.sourceOnly))
  }
})

test.each(
  [
    'kernel-size-parameter-preservation.jsonl',
    'standalone-numeric-symbol-preservation.jsonl'
  ].flatMap((file) =>
    readPdfTranslationCases<{ name: string; source: string; sourceOnly: boolean }>(file)
  )
)('$name', ({ source, sourceOnly }) => {
  const result = extractDocument(document([page([item(source, 40, 100, 260)])]))
  assert.equal(result.units.length, 1)
  assert.equal(result.units[0].source, source)
  assert.equal(Boolean(result.units[0].sourceOnly), sourceOnly)
  assert.deepEqual(result.units[0].originalStrings, [source])
})

test.each(
  readPdfTranslationCases<{ name: string; value: string; table: boolean }>(
    'statistical-table-row-boundaries.jsonl'
  )
)('$name', ({ value, table }) => {
  const inputs = Array.from({ length: 3 }, (_, row) => [
    item(`Measure ${String.fromCharCode(65 + row)}`, 40, 120 + row * 12, 70),
    item(value, 180, 120 + row * 12, 85),
    item(value, 320, 120 + row * 12, 85)
  ]).flat()
  const result = extractDocument(document([page(inputs)]))
  assert.deepEqual(
    result.units.flatMap((unit) => unit.originalStrings).sort(),
    inputs.map((i) => i.str).sort()
  )
  assert.equal(
    result.units.filter((unit) => unit.source === value && unit.sourceOnly).length,
    table ? 6 : 0
  )
  if (table)
    for (let row = 0; row < 3; row++) {
      const unit = result.units.find(
        (unit) => unit.source === `Measure ${String.fromCharCode(65 + row)}`
      )
      assert.ok(unit && !unit.sourceOnly)
      assert.ok(unit.fragments[0].rect.bottom - unit.fragments[0].rect.y < 12)
    }
})

test.each(
  readPdfTranslationCases<{
    name: string
    nextX: number
    label: string
    labelWidth: number
    right: number
    singleLabel?: string
  }>('first-column-label-whitespace.jsonl')
)('$name', ({ nextX, label, labelWidth, right, singleLabel }) => {
  const inputs = Array.from({ length: 3 }, (_, row) => [
    item(label, 40, 120 + row * 12, labelWidth, 8, false),
    item('21.3', nextX, 120 + row * 12, 18, 8, false),
    item('32.4', 250, 120 + row * 12, 18, 8, true)
  ]).flat()
  if (singleLabel) inputs.unshift(item(singleLabel, 40, 108, 90, 8, true))
  const result = extractDocument(document([page(inputs)]))
  if (singleLabel) {
    const heading = result.units.find((unit) => unit.source === singleLabel)!
    assert.ok(!heading.sourceOnly)
    assert.equal(heading.fragments[0].rect.right, nextX - 8)
  }
  const labels = result.units.filter((u) => u.source === label)
  assert.equal(labels.length, 3)
  for (const [row, cell] of labels.entries()) {
    const rect = cell.fragments[0].rect
    assert.equal(rect.x, /\p{L}/u.test(label) ? 40 : 32)
    assert.equal(rect.right, right)
    assert.ok(rect.bottom - rect.y < 12)
    assert.ok(rect.y < 120 + row * 12 && rect.bottom >= 120 + row * 12)
  }
  for (const value of result.units.filter((u) => u.source === '21.3')) {
    assert.ok(value.sourceOnly)
    assert.equal(value.fragments[0].rect.right, nextX + 26)
    assert.ok(value.fragments[0].rect.x >= right)
  }
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    inputs.map((i) => i.str).sort()
  )
})

test.each(
  readPdfTranslationCases<{ name: string; markers: string[]; joinedMarkers: boolean }>(
    'parenthesized-numbered-prose.jsonl'
  )
)('$name', ({ markers, joinedMarkers }) => {
  const inputs = markers.flatMap((marker, index) => [
    item(marker, 40, 100 + index * 36, 12, 10, false),
    item('The recorded result is evaluated for each', 56, 100 + index * 36, 250, 10),
    item('participant in the study.', 56, 112 + index * 36, 130, 10)
  ])
  const result = extractDocument(document([page(inputs)]))
  for (const marker of markers) {
    const unit = result.units.find((u) => u.source.startsWith(marker))
    assert.ok(unit)
    assert.equal(unit.source.includes('The recorded result'), joinedMarkers)
    if (joinedMarkers) {
      assert.ok(unit.source.endsWith('participant in the study.'))
      assert.equal(markers.filter((value) => unit.source.includes(value)).length, 1)
    }
  }
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    inputs.map((i) => i.str).sort()
  )
})

test.each(
  readPdfTranslationCases<{ name: string; shift: number }>('staggered-adjacent-captions.jsonl')
)('$name', ({ shift }) => {
  const result = extractDocument(
    document([
      page([
        item('axis', 40, 70, 20, 10, false),
        item('Figure 2:', 40, 100, 38, 10, false),
        item('Measurements across groups.', 94, 100, 126, 10, true),
        item('The left caption continues.', 40, 112, 180),
        item('Table 3: Independent observations.', 224, 100 + shift, 250),
        item('The right caption continues.', 224, 112 + shift, 250)
      ])
    ])
  )
  assert.ok(
    result.units.some(
      (u) => u.source === 'Figure 2: Measurements across groups. The left caption continues.'
    )
  )
  assert.ok(
    result.units.some(
      (u) => u.source === 'Table 3: Independent observations. The right caption continues.'
    )
  )
  assert.equal(result.units.flatMap((u) => u.items).length, 6)
})

test.each(
  readPdfTranslationCases<{
    name: string
    size: number
    lower: number
    sourceOnly: boolean
    base?: string
    tail?: string
  }>('isolated-letter-subscript-variable.jsonl')
)('$name', ({ size, lower, sourceOnly, base = 'g', tail = ',' }) => {
  const baseWidth = base.length === 1 ? 5 : 20
  const result = extractDocument(
    document([
      page([
        item(base, 40, 100, baseWidth, 10, false),
        item('i', 40 + baseWidth, 100 + lower, 2, size, false),
        item(tail, 42 + baseWidth, 100, 2, 10, true)
      ])
    ])
  )
  assert.equal(result.units.length, 1)
  assert.equal(Boolean(result.units[0].sourceOnly), sourceOnly)
})

test.each(
  readPdfTranslationCases<{ name: string; drift: number; rows: number; table: boolean }>(
    'decimal-aligned-duration-table.jsonl'
  )
)('$name', ({ drift, rows, table }) => {
  const inputs = Array.from({ length: rows }, (_, row) => [
    item(`Variant ${String.fromCharCode(65 + row)}`, 40, 120 + row * 12, 52, 10, false),
    item(row % 2 ? '12.50' : '2.50', 112 + row * drift, 120 + row * 12, 20, 10, false),
    item('±', 132 + row * drift, 120 + row * 12, 7, 10, false),
    item(
      row > 1 ? '0.125s (35.2%)' : '0.125s',
      139 + row * drift,
      120 + row * 12,
      row > 1 ? 62 : 27
    )
  ]).flat()
  const result = extractDocument(document([page(inputs)]))
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  assert.equal(
    result.units.filter((unit) => /^Variant [A-D]$/.test(unit.source)).length,
    table ? rows : 0
  )
  if (table)
    assert.equal(
      result.units.filter((unit) => unit.sourceOnly && unit.source.includes('±')).length,
      rows
    )
})

test('a proven timing table keeps its first row separate beside a prose column', () => {
  const inputs = [item('A nearby paragraph continues across this left column.', 40, 116, 230, 10)]
  for (let row = 0; row < 4; row++)
    inputs.push(
      item(`Variant ${String.fromCharCode(65 + row)}`, 320, 120 + row * 10, 42, 9, false),
      item('2.50', 380, 120 + row * 10, 16, 9, false),
      item('±', 396, 120 + row * 10, 7, 9, false),
      item('0.125s', 403, 120 + row * 10, 26, 9)
    )
  const result = extractDocument(document([page(inputs)]))
  assert.ok(result.units.some((unit) => unit.source === 'Variant A' && !unit.sourceOnly))
  assert.equal(
    result.units.filter((unit) => unit.source === '2.50±0.125s' && unit.sourceOnly).length,
    4
  )
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
})

test('preserves detached symbolic operands and overprinted copyright metadata', () => {
  const result = extractDocument(
    document([
      page([
        item("['New', '_York']", 320, 280, 180, 10),
        item('Brussels, 2018. ©c 2018 Association for Computational Linguistics', 40, 765, 480, 9),
        item('The model uses D channels and M filters.', 40, 180, 300),
        item('© 2018 Association for Computational Linguistics', 40, 680, 400, 9)
      ])
    ])
  )
  assert.ok(result.units.some((unit) => unit.source.includes('_York') && unit.sourceOnly))
  assert.equal(result.units.find((unit) => unit.source.includes('©c'))?.sourceOnly, true)
  assert.equal(
    result.units.find((unit) => unit.source.startsWith('The model'))?.sourceOnly,
    undefined
  )
  assert.equal(result.units.find((unit) => unit.source.startsWith('© 2018'))?.sourceOnly, undefined)
  assert.equal(result.units.flatMap((unit) => unit.items).length, 4)
})

test('preserves separate diagram indices without treating letter-spaced headings as formulas', () => {
  const items = [
    item('D', 320, 100, 7, 10, false),
    item('K', 327, 103, 5, 7, false),
    item('1', 333, 111, 5, 8),
    ...['T', 'I', 'M', 'E'].map((letter, i) => item(letter, 40 + i * 7, 200, 7, 10, i === 3)),
    item('The layer is efficient.', 40, 240, 200)
  ]
  const result = extractDocument(document([page(items)]))
  assert.ok(
    result.units
      .filter((unit) => unit.items.some((key) => ['1:0', '1:1', '1:2'].includes(key)))
      .every((unit) => unit.sourceOnly)
  )
  assert.ok(result.units.some((unit) => unit.source === 'TIME' && !unit.sourceOnly))
  assert.ok(result.units.some((unit) => unit.source.startsWith('The layer') && !unit.sourceOnly))
  assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
})

test.each([true, false])('preserves repeated shell commands and their output: %s', (repeated) => {
  const items = [
    item('% tool_train --input=sample.txt', 82, 100, 180),
    item('--model_prefix=demo', 87, 112, 140),
    item(
      repeated ? '% echo "Hello world." | tool_encode' : 'The model processes natural language.',
      82,
      136,
      215
    ),
    item('--model=demo.model', 102, 148, 150),
    item('Hello world.', 82, 160, 90),
    item('Figure 1: Command line usage', 76, 180, 220),
    item('The program comprises four components.', 72, 210, 240),
    item('A nearby column explains the model.', 320, 112, 240)
  ]
  const result = extractDocument(document([page(items)]))
  assert.equal(
    Boolean(
      result.units.find(
        (unit) => unit.source.includes('Hello world.') && !unit.source.includes('echo')
      )?.sourceOnly
    ),
    repeated
  )
  assert.ok(result.units.some((unit) => unit.source.startsWith('Figure 1') && !unit.sourceOnly))
  assert.ok(result.units.some((unit) => unit.source.startsWith('The program') && !unit.sourceOnly))
  assert.ok(result.units.some((unit) => unit.source.startsWith('A nearby') && !unit.sourceOnly))
  assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
})

test.each([false, true])(
  'keeps paired counts in table columns beside separate code: %s',
  (nearbyCode) => {
    const items = [
      'Word model (baseline)',
      'Tokenizer',
      'Tokenizer w/ preprocessing',
      'Word/Tokenizer',
      'Tokenizer/Word'
    ].flatMap((label, i) => {
      const y = 100 + i * 13
      return [
        item(label, 320, y, i === 2 ? 93 : 70, 9, false),
        item(i === 1 || i === 2 ? '8k' : '64k/8k', 422, y, i === 1 || i === 2 ? 11 : 36, 11, false),
        ...(i === 1 || i === 2 ? [item('(shared)', 436, y, 23, 7, false)] : []),
        item('27.34', 472, y, 25, 11)
      ]
    })
    if (nearbyCode) items.push(item('text = [sample]; output = session.run(text)', 40, 126, 250, 9))
    const result = extractDocument(document([page(items)]))
    assert.equal(
      result.units.filter((unit) => unit.source === '27.34' && unit.sourceOnly).length,
      5
    )
    assert.equal(
      result.units.filter((unit) => unit.source === '64k/8k' && unit.sourceOnly).length,
      3
    )
    assert.equal(
      result.units.filter((unit) => unit.source === '8k (shared)' && !unit.sourceOnly).length,
      2
    )
    assert.ok(
      result.units.some((unit) => unit.source === 'Tokenizer w/ preprocessing' && !unit.sourceOnly)
    )
    assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
  }
)

test.each([true, false])(
  'preserves a fixed-pitch Python listing through its page header: %s',
  (fixedPitch) => {
    const row = (
      str: string,
      y: number,
      x = 93,
      width = str.length * 5.23,
      height = 10,
      fontName = 'Code'
    ): PdfLayoutTextItem => ({
      str,
      width,
      height,
      fontName,
      dir: 'ltr',
      hasEOL: true,
      transform: [height, 0, 0, height, x, y],
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false
    })
    const description = 'This example compares independent readings.'
    const pages = [
      [
        row('example.py', 114, 93, 54, 10, 'Caption'),
        row("'''", 102),
        row(description, 90, 93, fixedPitch ? undefined : 240),
        row('The procedure is reproduced below.', 78)
      ],
      [
        row('2', 727, 79, 4.6, 8.9, 'Header'),
        row('MEASUREMENT RESULTS', 727, 230, 149, 8.9, 'Header'),
        row("'''", 703),
        row('from statistics import mean', 691),
        row('def summarize():', 667),
        row('print(mean([2, 4]))', 655, 112),
        row('if __name__ == "__main__":', 631),
        row('summarize()', 619, 112),
        row('References', 587, 271, 69, 12, 'Heading')
      ]
    ].map((items, i) => ({ page: i + 1, width: 612, height: 792, rotation: 0, items }))
    const { units } = extractDocument({ pages, pageCount: pages.length })
    const code = units.filter((unit) => unit.sourceOnly && unit.preserve === 'code')
    expect(code.flatMap((unit) => unit.items).sort()).toEqual(
      fixedPitch ? ['1:1', '1:2', '1:3', '2:2', '2:3', '2:4', '2:5', '2:6', '2:7'] : []
    )
    expect(units.find((unit) => unit.items.includes('2:8'))?.source).toBe('References')
  }
)

test.each([true, false])(
  'preserves an imported Python listing only with assignment evidence: %s',
  (code) => {
    const items = [
      item('import tensor_module as tm', 82, 100, 180),
      item(code ? 'model = tm.load("model.bin")' : 'The model processes input text.', 82, 124, 220),
      item(
        code ? 'output = model.encode(text)' : 'Output can be inspected in a notebook.',
        82,
        136,
        220
      ),
      item('with tm.Session() as sess:', 82, 160, 180),
      item("text = ['sample', '_tokens']", 90, 172, 200),
      item('Figure 2: API example', 76, 195, 200),
      item('The program comprises four components.', 72, 226, 250)
    ]
    const result = extractDocument(document([page(items)]))
    assert.equal(
      Boolean(result.units.find((unit) => unit.source.includes('with tm.Session()'))?.sourceOnly),
      code
    )
    assert.ok(result.units.some((unit) => unit.source.startsWith('Figure 2') && !unit.sourceOnly))
    assert.ok(
      result.units.some((unit) => unit.source.startsWith('The program') && !unit.sourceOnly)
    )
    assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
  }
)

test.each([false, true])(
  'keeps a justified prose column outside a neighboring numeric table: %s',
  (splitTail) => {
    const prose = [
      'The smaller network processes all the samples efficiently.',
      'These samples were gathered under the same conditions.',
      'The resulting measurements support the proposed comparison.',
      'All the remaining networks follow the same procedure.',
      'This procedure preserves the original evaluation protocol.'
    ]
    const items = [
      item('Network', 320, 100, 55, 10, false),
      item('Score', 414, 100, 25, 10, false),
      item('Cost', 465, 100, 20, 10),
      ...prose.flatMap((text, i) => [
        ...(splitTail && i === 2
          ? [
              item(text.slice(0, -11), 50, 113 + i * 13, 210, 10, false),
              item(text.slice(-11), 270, 113 + i * 13, 15, 10)
            ]
          : [item(text, 50, 113 + i * 13, 235, 10)]),
        item('SmallNet-' + i, 320, 113 + i * 13, 75, 10, false),
        item('88.1%', 414, 113 + i * 13, 25, 10, false),
        item('3.2', 465, 113 + i * 13, 15, 10)
      ])
    ]
    const result = extractDocument(document([page(items)]))
    assert.ok(result.units.some((unit) => unit.source === prose.join(' ')))
    for (const text of ['Network', 'Score', 'Cost'])
      assert.ok(result.units.some((unit) => unit.source === text && !unit.sourceOnly))
    assert.equal(
      result.units.filter((unit) => unit.source === '88.1%' && unit.sourceOnly).length,
      5
    )
    assert.equal(result.units.filter((unit) => unit.source === '3.2' && unit.sourceOnly).length, 5)
    assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
  }
)

test('preserves indented quoted continuations in a Python API listing', () => {
  const items = [
    item('import tokenizer as tk', 320, 100, 140),
    item("params = ('--input=input.txt '", 320, 120, 180),
    item("'--model_prefix=demo '", 385, 132, 145),
    item("'--vocab_size=1000')", 385, 144, 120),
    item('tk.Trainer.Train(params)', 320, 164, 150),
    item('processor = tk.Processor()', 320, 184, 170),
    item("print(processor.Encode('Hello world.'))", 320, 204, 240),
    item('Figure 2: API usage', 320, 226, 150),
    item('The library can be used from several languages.', 320, 254, 240)
  ]
  const result = extractDocument(document([page(items)]))
  assert.ok(result.units.some((unit) => unit.source.includes('--model_prefix') && unit.sourceOnly))
  assert.ok(result.units.some((unit) => unit.source.includes('Hello world.') && unit.sourceOnly))
  assert.ok(result.units.some((unit) => unit.source.startsWith('Figure 2') && !unit.sourceOnly))
  assert.ok(result.units.some((unit) => unit.source.startsWith('The library') && !unit.sourceOnly))
  assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
})

test.each(['code', 'ordinary-list', 'broken-gutter', 'unknown-font'])(
  'requires native gutter and syntax evidence for numbered listings: %s',
  (fault) => {
    const caption = [
      item('Listing 1: Example configuration chosen after inspection', 50, 100, 430),
      item('with parameters supplied using independent knowledge', 50, 112, 280)
    ].map((part) => ({ ...part, fontName: 'caption' }))
    const body = [
      'result = execute_workflow(',
      'input_data = values,',
      'output_path = "results",',
      'maximum_lag = 5,',
      ')'
    ].flatMap((text, i) => [
      {
        ...item(
          String(i + 1 + (fault === 'broken-gutter' && i > 1 ? 1 : 0)),
          38,
          127 + i * 11,
          3,
          5
        ),
        fontName: 'caption'
      },
      {
        ...item(
          fault === 'ordinary-list' ? 'This sentence explains the next experimental step.' : text,
          50,
          127 + i * 11,
          300,
          9
        ),
        fontName: fault === 'unknown-font' ? undefined : 'code'
      }
    ])
    const items = [...caption, ...body]
    const result = extractDocument(document([page(items)]))
    const ownsBody = (unit: (typeof result.units)[number]) =>
      unit.items.some((key) => Number(key.split(':')[1]) >= caption.length)
    if (fault === 'code') {
      assert.ok(result.units.filter(ownsBody).every((unit) => unit.sourceOnly))
      assert.ok(result.units.every((unit) => !unit.items.includes('1:1') || !ownsBody(unit)))
    } else {
      assert.ok(result.units.some((unit) => ownsBody(unit) && !unit.sourceOnly))
    }
    assert.ok(result.units.some((unit) => unit.source.startsWith('Listing 1') && !unit.sourceOnly))
    assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
  }
)

test('keeps an algorithm title separate from its independently printed requirements', () => {
  const items = [
    { ...item('Algorithm 1', 320, 100, 55, 10, false), fontName: 'label' },
    { ...item('Example routing procedure', 378, 100, 160), fontName: 'body' },
    { ...item('Require:', 320, 115.4, 40, 10, false), fontName: 'label' },
    { ...item('input values and a finite budget', 363, 115.4, 180), fontName: 'body' }
  ]
  const result = extractDocument(document([page(items)]))
  assert.ok(
    result.units.every((unit) => !(unit.items.includes('1:0') && unit.items.includes('1:2')))
  )
  assert.ok(result.units.some((unit) => unit.source.startsWith('Algorithm 1') && !unit.sourceOnly))
  assert.ok(result.units.some((unit) => unit.source.startsWith('Require:') && !unit.sourceOnly))
  assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
})

test('keeps disjoint numbered listing frames from creating nested empty owners', () => {
  const items = [{ ...item('Listing 1: Example program.', 50, 100), fontName: 'caption' }]
  for (const [i, text] of [
    'x = compute(values)',
    'y = 2',
    'z = 3',
    'a = compute(values)',
    'b = 4',
    'c = 5'
  ].entries()) {
    const y = i < 3 ? 120 + i * 10 : 168 + (i - 3) * 10
    items.push(
      { ...item(String(i + 1), 38, y, 3, 5), fontName: 'gutter' },
      { ...item(text, 50, y, 150), fontName: 'code' }
    )
  }
  const result = extractDocument(document([page(items)]))
  assert.ok(result.units.every((unit) => unit.source.trim()))
  assert.ok(
    result.units.filter((unit) => !unit.items.includes('1:0')).every((unit) => unit.sourceOnly)
  )
  assert.ok(result.units.some((unit) => unit.source.startsWith('Listing 1') && !unit.sourceOnly))
  assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, items.length)
})

test('does not absorb a separate same-font prose column into numbered code', () => {
  const items = ['x = calculate(values)', 'y = 2', 'z = 3'].flatMap((text, i) => [
    { ...item(String(i + 1), 38, 120 + i * 12, 3, 5), fontName: 'gutter' },
    { ...item(text, 50, 120 + i * 12, 160), fontName: 'body' },
    {
      ...item('This separate sentence explains an experimental step.', 350, 120 + i * 12, 240),
      fontName: 'body'
    }
  ])
  const result = extractDocument(document([page(items)]))
  for (const key of ['1:2', '1:5', '1:8'])
    assert.ok(result.units.some((unit) => unit.items.includes(key) && !unit.sourceOnly))
  assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, items.length)
})

test.each([
  ['control condition', 'def compute(values'],
  ['extra closing parenthesis', `def compute(values)${'\t'.repeat(20_000)})->A:`]
])(
  'does not borrow a later closing token for an incomplete function declaration: %s',
  (_label, definition) => {
    const items = [
      { ...item('Listing 1: Example function.', 180, 100, 260, 11), fontName: 'caption' },
      ...[definition, 'x = values.copy()', 'y = norm(x)', 'if ready(x):', 'return x, y'].map(
        (text, i) => ({
          ...item(text, i ? 92 : 72, 116 + [0, 12, 36, 48, 60][i], 300),
          fontName: 'code'
        })
      )
    ]
    const result = extractDocument(document([page(items)]))
    assert.ok(result.units.some((unit) => unit.items.includes('1:1') && !unit.sourceOnly))
    assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, items.length)
  }
)

test.each(
  ['Listing 1: A numerical routine.', 'Algorithm 1 A numerical routine.'].flatMap((caption) =>
    ['complete', 'missing-return', 'separate-native-row', 'comment-font', 'intervening-prose'].map(
      (fault) => ({ caption, fault })
    )
  )
)(
  'preserves a closed captioned function with split native side comments: %j',
  ({ caption, fault }) => {
    const code = (text: string, x: number, y: number, width: number, end = true) => ({
      ...item(text, x, y, width, 10, end),
      fontName: 'code',
      fontFamily: 'monospace'
    })
    const items: PdfLayoutPage['items'] = [
      { ...item(caption, 72, 100, 340, 11), fontName: 'caption' },
      code('def compute(values):', 72, 116, 210),
      code('x = values.copy()', 92, 128, 160, false),
      code('# Preserve the input.', 360, 128, 130),
      code('y = norm(x)', 92, 152, 130),
      code('return x, y', 92, 164, 110, false),
      code('# Return both arrays.', 360, 164, 130),
      {
        ...item('The surrounding paragraph remains available for translation.', 72, 200, 440, 11),
        fontName: 'caption'
      }
    ]
    if (fault === 'missing-return') items[5].str = 'Unfinished example'
    if (fault === 'separate-native-row') items[2].hasEOL = true
    if (fault === 'comment-font') items[3].fontName = 'other-code'
    if (fault === 'intervening-prose') items[4].str = 'This ordinary sentence explains the input.'
    const result = extractDocument(document([page(items)]))
    const body = result.units.filter((unit) =>
      unit.items.some((key) => Number(key.split(':')[1]) > 0 && Number(key.split(':')[1]) < 7)
    )
    assert.equal(
      body.every((unit) => unit.sourceOnly && unit.preserve === 'code'),
      fault === 'complete'
    )
    assert.ok(result.units.some((unit) => unit.source.startsWith(caption) && !unit.sourceOnly))
    assert.ok(
      result.units.some((unit) => unit.source.startsWith('The surrounding') && !unit.sourceOnly)
    )
    assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, items.length)
    assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
  }
)

test.each(
  ['python', 'matlab'].flatMap((language) =>
    ['complete', 'missing-close', 'unknown-font', 'intervening-prose', 'irregular-gap'].map(
      (fault) => ({ language, fault })
    )
  )
)(
  'requires complete native evidence for a captioned function across blank lines: %j',
  ({ language, fault }) => {
    const rows =
      language === 'python'
        ? ([
            [0, 0, 'import numeric as np'],
            [0, 36, 'def compute(values):'],
            [20, 48, 'x = values.copy()'],
            [20, 72, 'y = np.norm(x)'],
            [20, 84, 'return x, y']
          ] as const)
        : ([
            [0, 0, 'function [x, y] = compute(values)'],
            [0, 12, '% Preserve the input values.'],
            [20, 36, 'x = values;'],
            [20, 48, 'if isempty(x)'],
            [40, 60, 'y = 0;'],
            [20, 72, 'end'],
            [20, 96, 'y = norm(x);'],
            [0, 108, 'end']
          ] as const)
    const items: PdfLayoutPage['items'] = [
      { ...item('Listing 1: A numerical example.', 180, 100, 260, 11), fontName: 'caption' },
      ...rows.map(([indent, y, text]) => ({
        ...item(text, 72 + indent, 116 + y, 300),
        fontName: text.startsWith('%') ? 'comment' : 'code'
      })),
      {
        ...item('The surrounding explanation remains available for translation.', 72, 250, 450, 11),
        fontName: 'caption'
      }
    ]
    if (fault === 'missing-close') items[rows.length].str = 'Unfinished example'
    if (fault === 'unknown-font') items[2].fontName = undefined
    if (fault === 'intervening-prose') items[3].str = 'This ordinary sentence explains the method.'
    if (fault === 'irregular-gap') items[3].transform[5] -= 3
    const result = extractDocument(document([page(items)]))
    assert.ok(
      result.units
        .filter((unit) =>
          unit.items.some((key) => {
            const n = Number(key.split(':')[1])
            return n > 0 && n <= rows.length
          })
        )
        .every((unit) => unit.sourceOnly) ===
        (fault === 'complete')
    )
    if (fault === 'complete') assert.ok(result.units[0].source.startsWith('Listing 1'))
    assert.ok(
      result.units.some((unit) => unit.source.startsWith('The surrounding') && !unit.sourceOnly)
    )
    assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
  }
)

test.each([true, false])(
  'preserves C++ listings with repeated include and statement evidence: %s',
  (code) => {
    const items = [
      item('#include <tokenizer.h>', 320, 100, 145),
      item(
        code ? '#include <trainer.h>' : 'The library includes several interfaces.',
        320,
        112,
        200
      ),
      item('Trainer::Train(', 320, 136, 100),
      item('"--model_prefix=demo");', 340, 148, 160),
      item('Processor processor;', 320, 172, 130),
      item('processor.Encode("Hello world.");', 320, 196, 200),
      item('Figure 3: API usage', 320, 220, 150)
    ]
    const result = extractDocument(document([page(items)]))
    assert.equal(
      Boolean(result.units.find((unit) => unit.source.includes('Hello world.'))?.sourceOnly),
      code
    )
    assert.ok(result.units.some((unit) => unit.source.startsWith('Figure 3') && !unit.sourceOnly))
    assert.equal(result.units.flatMap((unit) => unit.items).length, items.length)
  }
)

test.each(['closed', 'mismatched', 'foreign-font'])(
  'preserves a closed native XML listing while keeping surrounding prose eligible (%s)',
  (kind) => {
    const xml = [
      '<?xml version="1.0"?>',
      '<records xmlns:ex="urn:example">',
      '<ex:record title="Synthetic entry"',
      'status="active"/>',
      kind === 'mismatched' ? '</ex:records>' : '</records>'
    ]
    const listing = xml.map((text, index) => ({
      ...item(text, 54 + [0, 0, 9, 27, 0][index], 120 + index * 11.5, text.length * 5.1),
      fontFamily: 'monospace',
      fontAscent: 0.7,
      fontDescent: -0.23,
      fontVertical: false,
      fontName: kind === 'foreign-font' && index === 3 ? 'Foreign' : 'Code'
    }))
    const result = extractDocument(
      document([
        page([
          item('The following example shows the structure of a record.', 54, 95, 240),
          ...listing,
          item('Clients read the status before retrieving each entry.', 54, 195, 240)
        ])
      ])
    )
    const owned = result.units
      .filter((unit) => unit.preserve === 'code' && unit.sourceOnly)
      .flatMap((unit) => unit.items)
      .sort()
    expect(owned).toEqual(kind === 'closed' ? listing.map((_, i) => '1:' + (i + 1)) : [])
    expect(result.units.find((unit) => unit.items.includes('1:0'))?.sourceOnly).toBeUndefined()
    expect(result.units.find((unit) => unit.items.includes('1:6'))?.sourceOnly).toBeUndefined()
  }
)

test.each(['aligned', 'skipped step', 'mixed faces'])(
  'preserves a continuous uncaptioned monospace algorithm (%s)',
  (shape) => {
    const mono = (str: string, x: number, y: number, end = true, face = 'Algorithm') => ({
      ...item(str, x, y, str.length * 5),
      fontFamily: 'monospace',
      fontAscent: 0.7,
      fontDescent: -0.23,
      fontVertical: false,
      fontName: face,
      hasEOL: end
    })
    const listing = [
      mono('Input: a sequence of readings', 50, 140),
      mono('Output: a pair of flags', 50, 152),
      mono('1', 55, 176, false),
      mono('a <- min(readings)', 70, 176),
      mono('2', 55, 188, false),
      mono('b <- max(readings)', 70, 188, true, shape === 'mixed faces' ? 'Other' : 'Algorithm'),
      mono(shape === 'skipped step' ? '4' : '3', 55, 200, false),
      mono('set flags if a != b', 70, 200),
      mono('4', 55, 212, false),
      mono('return the flags', 70, 212)
    ]
    const result = extractDocument(
      document([
        page([
          { ...item('An ordinary paragraph introduces the example.', 50, 113), fontName: 'Body' },
          ...listing,
          { ...item('The follow-up paragraph stays eligible.', 50, 249), fontName: 'Body' }
        ])
      ])
    )
    const owned = result.units
      .filter((unit) => unit.preserve === 'code' && unit.sourceOnly)
      .flatMap((unit) => unit.items)
      .sort()
    expect(owned).toEqual(shape === 'aligned' ? listing.map((_, i) => '1:' + (i + 1)).sort() : [])
    expect(result.units.find((unit) => unit.items.includes('1:0'))?.sourceOnly).toBeUndefined()
    expect(result.units.find((unit) => unit.items.includes('1:11'))?.sourceOnly).toBeUndefined()
  }
)

test.each([
  { x: 0.00001, rise: 0.4, font: 'label', size: 6, preserve: true },
  { x: 20, rise: 0, font: 'label', size: 6, preserve: false },
  { x: 0, rise: 0.4, font: 'other', size: 6, preserve: false },
  { x: 0, rise: 0.4, font: 'label', size: 4, preserve: false },
  { x: 0, rise: 2, font: 'label', size: 6, preserve: false }
])('retains only proven overprinted native labels: %j', ({ x, rise, font, size, preserve }) => {
  const inputs = [
    { ...item('Token 1', 100, 150, 20, 6, false), fontName: 'label' },
    { ...item('Token 1', 100 + x, 150 + rise, 20, size, false), fontName: font },
    { ...item('Token 2', 145, 150, 20, 6), fontName: 'label' }
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.equal(
    result.units.some((unit) => unit.source.includes('Token 1') && unit.sourceOnly),
    preserve
  )
  assert.deepEqual(result.units.flatMap((unit) => unit.items).sort(), ['1:0', '1:1', '1:2'])
})

test('long body prose with repeated native words is not classified as a diagram label', () => {
  const long =
    'This ordinary scientific paragraph contains enough words to distinguish its body prose from independently positioned diagram labels and continues with data analysis'
  const inputs = [
    { ...item(long, 40, 150, 500, 10, false), fontName: 'body' },
    { ...item(long, 40, 150.4, 500, 10), fontName: 'body' }
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.ok(result.units.every((unit) => !unit.sourceOnly))
  assert.deepEqual(result.units.flatMap((unit) => unit.items).sort(), ['1:0', '1:1'])
})

test('dense native benchmark columns preserve values, placeholders and aligned headers beside larger prose', () => {
  const xs = [160, 185, 210, 235]
  const inputs = [
    item('Model', 40, 84, 32, 10, false),
    ...xs.map((x, index) => item(`Set ${index + 1}`, x - 4, 84, 26, 10, index === 3)),
    ...[100, 112, 124].flatMap((y, row) => [
      item(`Model ${String.fromCharCode(65 + row)}`, 40, y, 46, 10, false),
      ...xs.map((x, col) =>
        item(
          row >= 1 && col < row ? '-' : `${81 + row}.${col}`,
          row >= 1 && col < row ? x + 6 : x,
          y,
          row >= 1 && col < row ? 6 : 18,
          10,
          col === 3
        )
      ),
      item(
        'The neighboring scientific paragraph remains independent of all measured values in the table.',
        320,
        y,
        240,
        12
      )
    ])
  ]
  const result = extractDocument(document([page(inputs)]))
  for (const label of ['Model A', 'Model B', 'Model C', 'Set 1', 'Set 2', 'Set 3', 'Set 4'])
    assert.ok(
      result.units.some((unit) => unit.source === label && !unit.sourceOnly),
      label
    )
  for (const value of ['81.0', '81.1', '81.2', '81.3', '82.1', '82.2', '82.3', '83.2', '83.3', '-'])
    assert.ok(
      result.units.some((unit) => unit.source === value && unit.sourceOnly),
      value
    )
  assert.ok(
    result.units
      .filter((unit) => unit.source.includes('neighboring scientific'))
      .every((unit) => !unit.sourceOnly && !/81\.\d/u.test(unit.source))
  )
})

test.each([
  { rows: 2, cols: 4, drift: 0, mixedFont: false },
  { rows: 2, cols: 2, drift: 0, mixedFont: false },
  { rows: 3, cols: 4, drift: 8, mixedFont: false },
  { rows: 3, cols: 4, drift: 0, mixedFont: true }
])(
  'dense-column evidence rejects sparse, drifting or different-font values: %j',
  ({ rows, cols, drift, mixedFont }) => {
    const inputs = Array.from({ length: rows }, (_, row) => [
      item(`Model ${String.fromCharCode(65 + row)}`, 40, 100 + row * 12, 46, 10, false),
      ...Array.from({ length: cols }, (_, col) =>
        item(
          `${81 + row}.${col}`,
          160 + col * 25 + row * drift,
          100 + row * 12,
          18,
          mixedFont && row === 1 ? 13 : 10,
          col === cols - 1
        )
      )
    ]).flat()
    const result = extractDocument(document([page(inputs)]))
    assert.ok(!result.units.some((unit) => unit.source === '81.1' && unit.sourceOnly))
  }
)

test.each([0, 3])(
  'uses complete right-aligned table rows to keep header cells separate (%s)',
  (drift) => {
    const native = (
      text: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      end = false
    ) => ({
      ...item(text, x, y, width, 10, end),
      fontName,
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false
    })
    const header = [
      native('Group', 75, 400, 18),
      native('Initial', 123, 400, 49),
      native('Final', 184, 400, 55),
      native('Combined', 250, 400, 29),
      native('Change', 301, 400, 14),
      native('95% range', 357, 400, 32, 'Body', true)
    ]
    const rows = [417.5, 430, 442.5, 455].flatMap((y, index) => [
      native(
        ['Initial', 'Control', 'Trial A', 'Trial B'][index],
        75,
        y,
        [21, 11, 37, 37][index],
        'Labels'
      ),
      native('48.3', 154, y, 18),
      native('52.9', 221, y, 18),
      native('61.0', 261, y, 18, 'Body', index === 1),
      ...(index === 1
        ? []
        : [
            native('−', 294.5, y, 8, 'Symbol'),
            native('3.1', 302.5, y, 12.5),
            native('[−4.2, +1.7]', 329 + (index === 3 ? drift : 0), y, 60, 'Values', true)
          ])
    ])
    const { units } = extractDocument(document([page([...header, ...rows])]))
    const change = units.find((unit) => unit.items.includes('1:4'))
    const range = units.find((unit) => unit.items.includes('1:5'))
    if (drift) {
      expect(change).toBe(range)
      expect(change?.source).toBe('Change 95% range')
    } else {
      expect(change?.source).toBe('Change')
      expect(range?.source).toBe('95% range')
      expect(range?.fragments[0].rect.x).toBeCloseTo(329)
      expect(change!.fragments[0].rect.right).toBeLessThan(range!.fragments[0].rect.x)
    }
  }
)

test.each([0, 2])(
  'separates a native text header from the indexed variable above stacked measurements (%s)',
  (drift) => {
    const text = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 7,
      fontName = 'Body',
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      hasEOL,
      fontName,
      fontVertical: false,
      fontAscent: 0.8,
      fontDescent: -0.2
    })
    const items = [
      text('Table 1.', 55, 731, 35, 9),
      text('', 100, 697, 0, 0, 'Body', true),
      text('Region', 100, 697, 25),
      text('θ', 135, 697, 4, 7, 'Symbol'),
      text('80', 139, 696, 8, 5, 'Script'),
      text('', 151, 703, 0, 0, 'Body', true),
      text('kg', 178, 697, 12),
      text('−', 190, 700, 5, 5, 'Script'),
      text('3', 195, 700, 3, 5, 'Script'),
      text('2', 389, 700, 3, 5, 'Script'),
      ...[681, 665, 649].flatMap((y, row) => {
        const errors = 168 + (row === 2 ? drift : 0)
        return [
          text(['North', 'South', 'West'][row], 100, y, 25),
          text(['0.34', '1.02', '2.56'][row], errors - 17, y, 17),
          text('+0.02', errors, y + 3, 20, 5, 'Script'),
          text('−0.03', errors, y - 2.2, 20, 5, 'Script'),
          text('', 100, y - 16, 0, 0, 'Body', true)
        ]
      })
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    const label = units.find((unit) => unit.items.includes('1:2'))
    const parameter = units.find((unit) => unit.items.includes('1:3'))
    if (drift) {
      expect(label).toBe(parameter)
      expect(label?.source).toBe('Region θ80')
    } else {
      expect(label?.source).toBe('Region')
      expect(label?.sourceOnly).toBeUndefined()
      expect(parameter?.items).toEqual(['1:3', '1:4'])
      expect(parameter?.preserve).toBe('formula')
      expect(parameter?.sourceOnly).toBe(true)
      expect(label!.fragments[0].rect.right).toBeLessThan(parameter!.fragments[0].rect.x)
    }
  }
)

test.each([0, 3])('joins a split compound inside consecutive hanging list items (%s)', (drift) => {
  const native = (text: string, x: number, y: number, width: number) => ({
    ...item(text, x, y, width),
    fontName: 'Body',
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false
  })
  const { units } = extractDocument(
    document([
      page([
        native('The opening describes a fine-grained calibration experiment.', 48, 241, 252),
        native('1) We include repeated estimates of the complete', 58, 332, 242),
        native('distribution to produce a credible estimate from fine-', 73, 344, 227),
        native('grained comparisons.', 73 + drift, 356, 99),
        native('2) We publish all the measurements and resulting', 58, 368, 242),
        native('scores using a common calibration.', 73, 380, 166)
      ])
    ])
  )
  const head = units.find((unit) => unit.items.includes('1:1'))
  const tail = units.find((unit) => unit.items.includes('1:3'))
  if (drift) {
    expect(head?.source).toMatch(/fine-$/u)
    expect(tail?.source).toBe('grained comparisons.')
  } else {
    expect(tail).toBe(head)
    expect(head?.source).toMatch(/fine-grained comparisons\.$/u)
  }
  expect(units.find((unit) => unit.items.includes('1:4'))?.source).toMatch(/^2\) /u)
})

test('ordinary prose numbers and dash lists do not establish dense native score columns', () => {
  const inputs = [
    ...[100, 112, 124].map((y, index) =>
      item(
        `We report ${81 + index}.0 and ${82 + index}.1 with ${83 + index}.2 percent confidence in the ordinary scientific prose.`,
        40,
        y,
        250,
        10
      )
    ),
    ...[180, 192, 204].flatMap((y, index) => [
      item('-', 40, y, 4, 10, false),
      item(`The ordinary list item ${index + 1} describes the study results.`, 55, y, 220, 10)
    ])
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.ok(result.units.every((unit) => !unit.source.includes('We report') || !unit.sourceOnly))
  assert.ok(
    result.units
      .filter((unit) => unit.source.includes('ordinary list'))
      .every((unit) => !unit.sourceOnly)
  )
})

test('dash markers before two ordinary quantities cannot supply a third numeric column', () => {
  const inputs = [100, 112, 124].flatMap((y, row) => [
    item(`Observation ${row + 1}`, 40, y, 64, 10, false),
    item('-', 140, y, 4, 10, false),
    item(`${81 + row}.0`, 160, y, 18, 10, false),
    item(`${82 + row}.1`, 185, y, 18, 10)
  ])
  const result = extractDocument(document([page(inputs)]))
  assert.ok(!result.units.some((unit) => unit.source === '81.0' && unit.sourceOnly))
})

test.each(['×', 'x', '*', '·', '+', '=', '<', '≤'])(
  'native %s keeps repeated tensor operands in one source cell',
  (operator) => {
    const inputs = [100, 112, 124].flatMap((y) => [
      item('Convolution', 40, y, 48, 10, false),
      item('3', 100, y, 5, 10, false),
      item(operator, 107, y, 6, 10, false),
      item('3', 117, y, 5, 10, false),
      item(operator, 125, y, 6, 10, false),
      item('32', 135, y, 10, 10, false),
      item('dw', 148, y, 8, 10)
    ])
    const result = extractDocument(document([page(inputs)]))
    assert.equal(
      result.units.filter((unit) => unit.source.includes(`3 ${operator} 3 ${operator} 32 dw`))
        .length,
      1
    )
    assert.ok(!result.units.some((unit) => unit.source === '32 dw'))
    assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  }
)

test('three native score pairs establish two columns before accepting dash and raised-footnote rows', () => {
  const inputs = [
    ...[100, 112, 136].flatMap((y, row) => [
      { ...item(`Scoring model ${row + 1}`, 40, y, 74, 10, false), fontName: 'label' },
      { ...item(`${81 + row}.0`, 144, y, 18, 10, false), fontName: row === 2 ? 'bold' : 'label' },
      { ...item(`${82 + row}.1`, 169, y, 18, 10), fontName: row === 2 ? 'bold' : 'label' }
    ]),
    ...[154, 166].flatMap((y, row) => [
      {
        ...item(
          row ? 'Human (five annotations)' : 'Human (expert)',
          40,
          y,
          row ? 87 : 64,
          10,
          false
        ),
        fontName: 'label'
      },
      { ...item('†', row ? 127 : 104, y - 4.2, 4, 6, false), fontName: 'symbol' },
      { ...item('-', 150, y, 6, 10, false), fontName: 'label' },
      { ...item(`${85 + row}.0`, 169, y, 18, 10), fontName: 'label' }
    ])
  ]
  const result = extractDocument(document([page(inputs)]))
  for (const value of ['81.0', '82.1', '82.0', '83.1', '83.0', '84.1', '85.0', '86.0', '-'])
    assert.ok(
      result.units.some((unit) => unit.source === value && unit.sourceOnly),
      value
    )
  for (const label of ['Human (expert)†', 'Human (five annotations)†'])
    assert.ok(
      result.units.some((unit) => unit.source === label && !unit.sourceOnly),
      label
    )
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
})

test.each(['then', 'or', 'kg', '+', '=', '×'])(
  'two aligned values joined by native %s remain ordinary prose or an expression',
  (connector) => {
    const inputs = [100, 112, 124].flatMap((y, row) => [
      item('We observed', 40, y, 64, 10, false),
      item(`${12 + row}`, 144, y, 10, 10, false),
      item(connector, 156, y, 12, 10, false),
      item(`${7 + row}`, 170, y, 10, 10)
    ])
    const result = extractDocument(document([page(inputs)]))
    assert.ok(!result.units.some((unit) => unit.source === '12' && unit.sourceOnly))
    assert.ok(result.units.some((unit) => unit.source.includes(`12 ${connector} 7`)))
    assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  }
)

test.each(['different descriptor size', 'multiple descriptor columns'])(
  'two-column detection rejects %s without discarding native label ink',
  (shape) => {
    const inputs = [100, 112, 124].flatMap((y, row) => [
      item('Observation', 40, y, 46, shape === 'different descriptor size' ? 8 : 10, false),
      ...(shape === 'multiple descriptor columns' ? [item('Method', 105, y, 28, 10, false)] : []),
      item(`${81 + row}.0`, 160, y, 18, 10, false),
      item(`${82 + row}.1`, 185, y, 18, 10)
    ])
    const result = extractDocument(document([page(inputs)]))
    assert.ok(!result.units.some((unit) => unit.source === '81.0' && unit.sourceOnly))
    assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  }
)

test('sparse two-score rows do not override the four-column frame containing them', () => {
  const inputs = [
    ...[100, 112, 124, 146].flatMap((y, row) => [
      item('Benchmark model', 40, y, 96, 10, false),
      ...[0, 1, 2, 3].map((col) => item(`${81 + row}.${col}`, 160 + col * 25, y, 18, 10, col === 3))
    ]),
    ...[128, 134, 140].flatMap((y, row) => [
      item('Benchmark model', 40, y, 96, 10, false),
      item(`${71 + row}.2`, 210, y, 18, 10, false),
      item(`${71 + row}.3`, 235, y, 18, 10)
    ])
  ]
  const result = extractDocument(document([page(inputs)]))
  for (const value of ['84.0', '84.1', '84.2', '84.3'])
    assert.ok(
      result.units.some((unit) => unit.source === value && unit.sourceOnly),
      value
    )
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
})

test('a sparse wider-table row cannot lend a partial frame to the final complete row', () => {
  const inputs = [
    ...[100, 112, 124, 156].flatMap((y, row) => [
      item('Benchmark model', 40, y, 96, 10, false),
      ...[0, 1, 2, 3].map((col) => item(`${81 + row}.${col}`, 160 + col * 25, y, 18, 10, col === 3))
    ]),
    item('Sparse model', 40, 140, 96, 10, false),
    item('-', 166, 140, 6, 10, false),
    item('71.4', 210, 140, 18, 10, false),
    item('74.4', 235, 140, 18, 10)
  ]
  const result = extractDocument(document([page(inputs)]))
  for (const value of ['84.0', '84.1', '84.2', '84.3'])
    assert.ok(
      result.units.some((unit) => unit.source === value && unit.sourceOnly),
      value
    )
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
})

test('wide narrative table records own complete native cell wraps and separate adjacent rows', () => {
  const anchors = [40, 100, 160, 220, 280, 340, 440]
  const inputs = [
    ...['Study', 'Count', 'Age', 'Rate', 'Condition', 'Exercise', 'Frequency'].map((s, c) =>
      item(s, anchors[c], 60, 38, 10)
    ),
    item('design', 40, 72, 38, 10),
    item('A continued cell', 340, 94, 80, 10),
    item('from the previous page', 340, 106, 90, 10),
    ...[118, 178, 238].flatMap((y, row) => [
      item(`Study ${row + 1}`, 40, y, 38, 10),
      item(`${101 + row}`, 100, y, 18, 10, false),
      item(`${51 + row}`, 160, y, 18, 10, false),
      item(`${81 + row}`, 220, y, 18, 10),
      item('Survivors', 280, y, 48, 10),
      item('Supervised', 340, y, 58, 10),
      item('aerobic exercise', 340, y + 12, 84, 10),
      item('dose – 8–12 reps', 340, y + 24, 78, 10),
      item('for three sets', 340, y + 36, 58, 10),
      item('3/week for', 440, y, 48, 10, false),
      item('six weeks', 440, y + 12, 48, 10)
    ]),
    item('Footer kept outside the completed table.', 40, 310, 270, 10)
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.equal(
    result.units.filter(
      (u) => u.source === 'Supervised aerobic exercise dose – 8–12 reps for three sets'
    ).length,
    3
  )
  assert.equal(result.units.filter((u) => u.source === '3/week for six weeks').length, 3)
  assert.ok(result.units.some((u) => u.source === 'A continued cell from the previous page'))
  assert.ok(!result.units.some((u) => u.source.includes('three sets 3/week')))
  for (const value of ['101', '51', '81'])
    assert.ok(
      result.units.some((u) => u.source === value && u.sourceOnly),
      value
    )
  assert.equal(result.units.flatMap((u) => u.items).length, inputs.length)
})

test.each(['two records', 'drifting columns', 'native prose crosses a seam'])(
  'wide narrative frame rejects %s instead of assigning uncertain cell ownership',
  (shape) => {
    const anchors = [40, 100, 160, 220, 280, 340]
    const inputs = [
      ...['Study', 'Count', 'Age', 'Rate', 'Condition', 'Exercise'].map((s, c) =>
        item(s, anchors[c], 60, 38, 10)
      ),
      ...[120, 180, ...(shape === 'two records' ? [] : [240])].flatMap((y, row) => [
        item(`Study ${row + 1}`, 40, y, 38, 10),
        item(`${101 + row}`, 100 + (shape === 'drifting columns' ? row * 8 : 0), y, 18, 10),
        item(`${51 + row}`, 160 + (shape === 'drifting columns' ? row * 8 : 0), y, 18, 10),
        item(`${81 + row}`, 220 + (shape === 'drifting columns' ? row * 8 : 0), y, 18, 10),
        item('Survivors', 280, y, 48, 10),
        item('Supervised', 340, y, 58, 10),
        item(
          shape === 'native prose crosses a seam'
            ? 'This native body sentence spans multiple presumed column boundaries.'
            : 'Short exercise',
          280,
          y + 12,
          shape === 'native prose crosses a seam' ? 220 : 48,
          10
        )
      ])
    ]
    const result = extractDocument(document([page(inputs)]))
    if (shape === 'native prose crosses a seam')
      assert.ok(
        result.units.some(
          (u) =>
            u.source.includes(
              'This native body sentence spans multiple presumed column boundaries.'
            ) && !u.sourceOnly
        )
      )
    else assert.ok(!result.pages[0].blocks.some((b) => b.source === 'Exercise' && b.tableCell))
    assert.equal(result.units.flatMap((u) => u.items).length, inputs.length)
  }
)

test.each([
  'valid',
  'two records',
  'drifting values',
  'mixed header fonts',
  'crossing header',
  'late header'
])('complete native table records prove a bold local header beside another table: %s', (shape) => {
  const make = (
    text: string,
    x: number,
    y: number,
    width: number,
    eol = false,
    fontName = 'body'
  ) => ({ ...item(text, x, y, width, 10, eol), fontName })
  const header = (x: number) => [
    make('Model', x, 84, 30, false, 'bold'),
    make(
      shape === 'crossing header' ? '#Param PPL' : '#Param',
      x + 155,
      84,
      shape === 'crossing header' ? 63 : 30,
      false,
      'bold'
    ),
    ...(shape === 'crossing header'
      ? []
      : [make('PPL', x + 200, 84, 20, false, shape === 'mixed header fonts' ? 'other' : 'bold')])
  ]
  const records = (x: number) =>
    Array.from({ length: shape === 'two records' ? 2 : 3 }, (_, row) => [
      make(`Method ${String.fromCharCode(65 + row)} with cache`, x, 100 + row * 12, 110),
      make(
        row < 2 ? '-' : '151M',
        x + (row < 2 ? 174 : 166) + (shape === 'drifting values' ? row * 8 : 0),
        100 + row * 12,
        row < 2 ? 4 : 20
      ),
      make(`${44 - row}.9`, x + 200, 100 + row * 12, 18, true)
    ]).flat()
  const headings = [...header(40), ...header(280), make('', 280, 84, 0, true, 'bold')]
  const inputs = [
    make('Page footer', 40, 760, 50),
    ...(shape === 'late header' ? [] : headings),
    ...records(40),
    ...records(280),
    ...(shape === 'late header' ? headings : [])
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.equal(
    result.units.some((unit) => unit.source === 'Method A with cache' && !unit.sourceOnly),
    shape === 'valid'
  )
  if (shape === 'valid') {
    for (const value of ['-', '151M', '44.9', '43.9', '42.9'])
      assert.ok(
        result.units.some((unit) => unit.source === value && unit.sourceOnly),
        value
      )
    for (const label of ['Model', '#Param', 'PPL'])
      assert.ok(
        result.units.some((unit) => unit.source === label && !unit.sourceOnly),
        label
      )
  }
  assert.equal(
    result.units.flatMap((unit) => unit.items).length,
    inputs.filter((input) => input.str.trim()).length
  )
  assert.equal(
    new Set(result.units.flatMap((unit) => unit.items)).size,
    inputs.filter((input) => input.str.trim()).length
  )
})

test('compact descriptive table labels keep their original native left edge', () => {
  const inputs = [100, 112, 124].flatMap((y, row) => [
    item(`GP visit T${row + 1}`, 40, y, 52, 10, false),
    item(`${11 + row}.2`, 160, y, 18, 10, false),
    item(`${12 + row}.4`, 200, y, 18, 10)
  ])
  const result = extractDocument(document([page(inputs)]))
  const unit = result.units.find((unit) => unit.source === 'GP visit T1')
  assert.ok(unit)
  assert.equal(unit.fragments[0].rect.x, 40)
})

test.each([
  'closed citation',
  'open citation',
  'math function',
  'different font',
  'native break',
  'distant author'
])('closed author-year citation requires native prose adjacency: %s', (shape) => {
  const inputs = [
    {
      ...item(
        shape === 'math function' ? 'log (' : 'training (',
        40,
        112,
        46,
        10,
        shape === 'native break'
      ),
      fontName: 'body'
    },
    {
      ...item('Smith et al.', shape === 'distant author' ? 106 : 86, 112, 52, 10, false),
      fontName: shape === 'different font' ? 'math' : 'body'
    },
    { ...item(', 2020', 138, 112, 28, 10, false), fontName: 'body' },
    {
      ...item(
        shape === 'open citation'
          ? ' improves the resulting scientific model.'
          : ') improves the resulting scientific model.',
        166,
        112,
        200,
        10
      ),
      fontName: 'body'
    }
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.equal(
    result.units.some((unit) => unit.sourceOnly && /^(?:training|log) \($/u.test(unit.source)),
    shape !== 'closed citation'
  )
  if (shape === 'closed citation') {
    assert.ok(
      result.units.some(
        (unit) => unit.source.includes('training (Smith et al., 2020) improves') && !unit.sourceOnly
      )
    )
  }
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
})

test.each(['closed locator', 'open locator', 'interposed native object', 'distant locator'])(
  'a section reference keeps its complete native locator: %s',
  (shape) => {
    const inputs = [
      { ...item('implementation (', 40, 100, 70, 10, false), fontName: 'body' },
      { ...item('§', 110, 100, 5, 10, false), fontName: 'symbol' },
      ...(shape === 'interposed native object' ? [item('Independent column', 400, 200, 80)] : []),
      {
        ...item(
          shape === 'open locator'
            ? '3 also contains a custom implementation.'
            : '3) also contains a custom implementation.',
          shape === 'distant locator' ? 140 : 115,
          100,
          170
        ),
        fontName: 'body'
      }
    ]
    const result = extractDocument(document([page(inputs)]))
    assert.equal(
      result.units.some((unit) => unit.sourceOnly && unit.source === 'implementation (§'),
      shape !== 'closed locator',
      JSON.stringify(result.units)
    )
    assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  }
)

test.each([
  'caption continuation',
  'body paragraph',
  'math function',
  'open abbreviation',
  'different column'
])('a styled abbreviation requires serial caption continuation: %s', (shape) => {
  const x = shape === 'different column' ? 340 : 40
  const inputs = [
    {
      ...item(
        shape === 'body paragraph'
          ? 'The models were trained using varying batch'
          : 'Table 3: Models were trained using varying batch',
        40,
        100,
        225
      ),
      fontName: 'body'
    },
    {
      ...item(shape === 'math function' ? 'log (' : 'sizes (', x, 112, 26, 10, false),
      fontName: 'body'
    },
    { ...item('bsz', x + 26, 112, 13, 10, false), fontName: 'italic' },
    {
      ...item(
        shape === 'open abbreviation'
          ? ' improves the resulting scientific model.'
          : '). We tune the learning rate for each setting.',
        x + 39,
        112,
        210
      ),
      fontName: 'body'
    }
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.equal(
    result.units.some((unit) => unit.sourceOnly && /^(?:sizes|log) \($/u.test(unit.source)),
    shape !== 'caption continuation',
    JSON.stringify(result.units)
  )
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
})

test.each(['larger appendix heading', 'body-sized citation title', 'lowercase citation entry'])(
  'title-case lettered appendices release bibliography mode only with heading proof: %s',
  (shape) => {
    const result = extractDocument(
      document([
        page(
          [
            item('References', 40, 100, 70, 12),
            item('Smith, A. 2020. A bibliographic entry.', 40, 120, 180)
          ],
          1
        ),
        page(
          [
            item(
              shape === 'lowercase citation entry'
                ? 'A implementation details'
                : 'A Implementation Details',
              40,
              100,
              180,
              shape === 'larger appendix heading' ? 12 : 10
            ),
            item(
              'The implementation uses a custom kernel to calculate local attention efficiently.',
              40,
              124,
              280
            ),
            item(
              'The parameters were configured using the same training data and evaluation protocol.',
              40,
              138,
              280
            )
          ],
          2
        )
      ])
    )
    assert.equal(
      result.units.find((unit) => unit.source.startsWith('The implementation'))?.sourceOnly ===
        true,
      shape !== 'larger appendix heading',
      JSON.stringify(result.units)
    )
  }
)

test.each(['independent panels', 'missing serial marker', 'narrow inline list'])(
  'lettered figure titles require a broad serial panel row: %s',
  (shape) => {
    const inputs = [
      '(a) Full attention',
      '(b) Sliding window attention',
      '(c) Dilated window attention'
    ].map((text, index) => ({
      ...item(
        shape === 'missing serial marker' && index === 1 ? 'Sliding window attention' : text,
        40 + index * (shape === 'narrow inline list' ? 65 : 180),
        100,
        95,
        10,
        false
      ),
      fontName: 'body'
    }))
    const result = extractDocument(document([page(inputs)]))
    assert.equal(
      result.units.some((unit) => unit.source === '(b) Sliding window attention'),
      shape === 'independent panels',
      JSON.stringify(result.units)
    )
    assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  }
)

test.each(['none', 'column', 'font', 'gap', 'intervening', 'body'])(
  'a complete numbered uppercase heading wrap respects %s evidence',
  (change) => {
    const first =
      change === 'body'
        ? 'A body paragraph is followed by an independent uppercase label'
        : 'DISENTANGLED ATTENTION: A TWO-VECTOR APPROACH TO POSITION'
    const items = [
      { ...item('3.1', 40, 100, 18, 10, false), fontName: 'native' },
      { ...item(first, 66, 100, 410, 10), fontName: 'native' },
      ...(change === 'intervening'
        ? [{ ...item('Independent column text.', 490, 105, 90, 10), fontName: 'native' }]
        : []),
      {
        ...item('EMBEDDING', change === 'column' ? 330 : 66, change === 'gap' ? 150 : 111, 54, 10),
        fontName: change === 'font' ? 'foreign' : 'native'
      },
      {
        ...item(
          'The following prose describes an ordinary body section in detail.',
          40,
          134,
          420,
          10
        ),
        fontName: 'native'
      }
    ]
    const result = extractDocument(document([page(items)])),
      sources = result.units.map((u) => u.source)
    assert.equal(
      sources.some((s) => s === `3.1 ${first} EMBEDDING`),
      change === 'none',
      JSON.stringify(sources)
    )
    assert.ok(
      sources.some((s) => s.startsWith('The following prose')),
      JSON.stringify(sources)
    )
    assert.equal(result.units.flatMap((u) => u.items).length, items.length)
  }
)

test.each([
  'A systematic review found a consistent effect.',
  'Another study found a consistent effect.'
])('a closed numeric citation retains a complete prose article: %s', (suffix) => {
  const inputs = [
    item('Perineural administration produces longer-lasting effects.', 40, 100, 310),
    item('[', 40, 112, 3, 10, false),
    item('5', 43, 112, 5, 10, false),
    item('–', 48, 112, 5, 10, false),
    item('7', 53, 112, 5, 10, false),
    item(']. ' + suffix, 58, 112, 340)
  ]
  const result = extractDocument(
    document([page(inputs.map((part) => ({ ...part, fontName: 'body' })))])
  )
  assert.ok(
    result.units.some((u) => !u.sourceOnly && u.source.includes('[5–7]. ' + suffix)),
    JSON.stringify(result.units)
  )
})
test.each([
  '. A = symbolic',
  '. x follows an indexed operand',
  '. A',
  ', A systematic review continued without closing the index'
])('an article cannot close an indexed or incomplete expression: %s', (suffix) => {
  const inputs = [
    item('[', 40, 112, 3, 10, false),
    item('5', 43, 112, 5, 10, false),
    item('–', 48, 112, 5, 10, false),
    item('7', 53, 112, 5, 10, false),
    item(suffix, 58, 112, 340)
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.ok(
    !result.units.some((u) => !u.sourceOnly && u.source.includes('[5–7' + suffix)),
    JSON.stringify(result.units)
  )
})

const oversizedTrademark = (fault = ''): PdfLayoutTextItem[] => [
  { ...item('The supplement was associated with', 40, 100, 310, 9), fontName: 'body' },
  { ...item('Magnesium', 40, 112, 45, 9, false), fontName: 'body' },
  {
    ...item(
      fault === 'operand' ? '+' : '®',
      fault === 'column' ? 300 : 85,
      fault === 'baseline' ? 119 : 115,
      fault === 'wide' ? 20 : 4.8,
      15,
      false
    ),
    fontName: 'symbol'
  },
  {
    ...item(
      'was well-tolerated and safe.',
      fault === 'column' ? 305 : 94,
      fault === 'baseline' ? 119 : 112,
      240,
      9
    ),
    fontName: fault === 'font' ? 'foreign' : 'body'
  },
  { ...item('The adverse reactions were mild and transient.', 40, 124, 310, 9), fontName: 'body' },
  {
    ...item('A separate later paragraph reports other effects.', 40, 170, 310, 9),
    fontName: 'body'
  }
]
test('an oversized narrow inline trademark does not determine body row order', () => {
  const result = extractDocument(document([page(oversizedTrademark())]))
  assert.ok(
    result.units.some(
      (u) =>
        !u.sourceOnly &&
        /supplement.*Magnesium® was well-tolerated and safe\. The adverse reactions/u.test(u.source)
    ),
    JSON.stringify(result.units)
  )
  assert.ok(!result.units.some((u) => /Magnesium.*separate later/u.test(u.source)))
  for (let i = 0; i < 6; i++)
    assert.equal(result.units.filter((u) => u.items.includes('1:' + i)).length, 1)
})
test.each(['operand', 'column', 'baseline', 'wide', 'font'])(
  'a %s symbol cannot borrow the trademark body anchor',
  (fault) => {
    const result = extractDocument(document([page(oversizedTrademark(fault))]))
    assert.ok(
      !result.units.some((u) =>
        /supplement.*Magnesium® was well-tolerated and safe\. The adverse reactions/u.test(u.source)
      ),
      JSON.stringify(result.units)
    )
  }
)

test.each(['shifted', 'foreign', 'column', 'function'])(
  'a prose article citation requires native closure and alignment: %s',
  (fault) => {
    const inputs = [
      { ...item(fault === 'function' ? 'sin[' : '[', 40, 112, 10, 10, false), fontName: 'body' },
      { ...item('5–7', 50, 112, 15, 10, false), fontName: 'body' },
      {
        ...item(
          ']. A systematic review found an effect.',
          fault === 'column' ? 400 : 65,
          fault === 'shifted' ? 113 : 112,
          300
        ),
        fontName: fault === 'foreign' ? 'foreign' : 'body'
      }
    ]
    const result = extractDocument(document([page(inputs)]))
    assert.ok(
      !result.units.some((u) => !u.sourceOnly && /\[5–7\]\. A systematic/u.test(u.source)),
      JSON.stringify(result.units)
    )
  }
)

const detachedDiaereses = (fault = ''): PdfLayoutTextItem[] => [
  { ...item('The measurements followed (Kynk', 40, 112, 150, 9, false), fontName: 'body' },
  {
    ...item(
      '¨',
      fault === 'column' ? 340 : 190.5,
      fault === 'baseline' ? 114 : 111.95,
      fault === 'wide' ? 9 : 3,
      9,
      false
    ),
    fontName: fault === 'font' ? 'foreign' : 'body'
  },
  ...(fault === 'interposed'
    ? [{ ...item('An independent native object.', 450, 180, 100, 9), fontName: 'body' }]
    : []),
  { ...item('a', 190, 112, 4, 9, false), fontName: 'body' },
  { ...item('¨', 194.5, 111.95, 3, 9, false), fontName: 'body' },
  { ...item('anniemi et al., 2019), using the same protocol.', 194, 112, 180, 9), fontName: 'body' }
]
test('detached native Latin diaereses compose only with their following overlapping letters', () => {
  const result = extractDocument(document([page(detachedDiaereses())]))
  assert.ok(
    result.units.some(
      (u) => u.source.includes('Kynkäänniemi et al., 2019)') && !u.source.includes('¨')
    ),
    JSON.stringify(result.units)
  )
  for (let i = 0; i < 5; i++)
    assert.equal(result.units.filter((u) => u.items.includes('1:' + i)).length, 1)
})
test.each(['column', 'baseline', 'wide', 'font', 'interposed'])(
  'a %s diaeresis does not compose with an unproven first letter',
  (fault) => {
    const result = extractDocument(document([page(detachedDiaereses(fault))]))
    assert.ok(
      !result.units.some((u) => u.source.includes('Kynkäänniemi')),
      JSON.stringify(result.units)
    )
  }
)

test.each(['x', 'ξ'])(
  'a native spacing diaeresis over %s keeps its mathematical/unknown meaning',
  (letter) => {
    const inputs = detachedDiaereses()
    inputs[2].str = letter
    inputs[4].str = letter + 'nnemi follows in the same native font.'
    const result = extractDocument(document([page(inputs)]))
    assert.ok(
      result.units.some((u) => u.source.includes('¨')),
      JSON.stringify(result.units)
    )
    assert.ok(
      !result.units.some((u) => u.source.includes(letter + '\u0308')),
      JSON.stringify(result.units)
    )
  }
)

const runningHeaderFixture = (fault = 'none') =>
  [1, 2, 3].slice(0, fault === 'two pages' ? 2 : 3).map((n) =>
    page(
      [
        {
          ...item(
            fault === 'unique titles'
              ? `Unique running title number ${n}`
              : 'Repeated centered running document title',
            fault === 'off center' ? 50 : 200,
            fault === 'body location' ? 95 : 60,
            200,
            fault === 'font size' && n === 3 ? 11 : 9,
            false
          ),
          fontName: fault === 'font identity' && n === 3 ? 'foreign' : 'header'
        },
        item(
          'Left opening paragraph contains enough readable words to establish the independent first body column.',
          50,
          120,
          240
        ),
        item(
          'Left final paragraph contains enough readable words and must precede the right opening paragraph.',
          50,
          560,
          240
        ),
        item(
          'Right opening paragraph contains enough readable words to establish the independent second body column.',
          310,
          100,
          240
        ),
        item(
          'Right final paragraph contains enough readable words and must follow the right opening paragraph.',
          310,
          350,
          240
        )
      ],
      n
    )
  )

test('repeated native running headers cannot interleave independent column bodies', () => {
  const inputs = runningHeaderFixture(),
    before = structuredClone(inputs)
  const result = extractDocument(document(inputs))
  for (const current of result.pages) {
    assert.deepEqual(
      current.blocks.map((block) => block.source.split(' ').slice(0, 2).join(' ')),
      ['Repeated centered', 'Left opening', 'Left final', 'Right opening', 'Right final']
    )
    const header = result.units.find((unit) => unit.items.includes(`${current.page}:0`))!
    assert.ok(header.sourceOnly)
  }
  const owners = result.units.flatMap((unit) => unit.items)
  assert.equal(owners.length, 15)
  assert.equal(new Set(owners).size, 15)
  assert.deepEqual(inputs, before)
})

test.each([
  'two pages',
  'unique titles',
  'off center',
  'body location',
  'font size',
  'font identity'
])('running header isolation requires repeated margin font and geometry: %s', (fault) => {
  const result = extractDocument(document(runningHeaderFixture(fault)))
  assert.ok(
    result.units.filter((unit) => unit.items.includes('1:0')).every((unit) => !unit.sourceOnly)
  )
})

test.each([
  'none',
  'unknown word',
  'early page tail',
  'different width',
  'different font',
  'interposed heading',
  'interposed math'
])(
  'short page word continuations need an independent complete word and native column proof: %s',
  (fault) => {
    const first = page([
      item(
        fault === 'unknown word' ? 'We evaluate sampling.' : 'We evaluate striding.',
        50,
        100,
        240
      ),
      item(
        'This sufficiently long native paragraph describes the sampling procedure and finally uses constant strid-',
        310,
        fault === 'early page tail' ? 400 : 710,
        240
      )
    ])
    const continuation = page(
      [
        ...(fault === 'interposed heading'
          ? [item('New independent section', 50, 90, 200, 12)]
          : []),
        ...(fault === 'interposed math' ? [item('x = y + z', 50, 90, 100)] : []),
        item(
          'ing from another algorithm, wherein the final timestep is defined',
          50,
          130,
          fault === 'different width' ? 150 : 240,
          fault === 'different font' ? 12 : 10
        )
      ],
      2
    )
    const result = extractDocument(document([first, continuation]))
    assert.equal(
      result.joins.some((join) => join.kind === 'page'),
      fault === 'none',
      JSON.stringify(result.joins)
    )
    assert.equal(
      new Set(result.units.flatMap((unit) => unit.items)).size,
      first.items.length + continuation.items.length
    )
  }
)

test.each([
  'none',
  'body-sized title',
  'foreign font',
  'different alignment',
  'not first content',
  'lower page title',
  'citation continuation',
  'unfinished prose',
  'unknown math'
])(
  'an unnumbered section releases bibliography only with a native section heading and complete new-page body: %s',
  (fault) => {
    const withFont = (value: ReturnType<typeof item>, fontName = 'section') => ({
      ...value,
      fontName
    })
    const referencePage = page([
      withFont(item('References', 50, 100, 75, 12)),
      withFont(
        item(
          '[1] Native reference author and publication details remain in their original bibliography layout, including a very long complete title and the full journal name.',
          50,
          140,
          400
        ),
        'body'
      ),
      withFont(
        item(
          '[2] A second native bibliographic entry also preserves its complete author list and publication information instead of masquerading as a new section of body text.',
          50,
          200,
          400
        ),
        'body'
      )
    ])
    let prose =
      'These additional experiments describe complete new results and provide sufficient explanatory text for the reader to interpret all measured values in the following comparison table.'
    if (fault === 'citation continuation') prose = '[3] Native Author. ' + prose
    if (fault === 'unfinished prose') prose = prose.slice(0, -1)
    if (fault === 'unknown math') prose = 'x = y + z'
    const appendixPage = page(
      [
        ...(fault === 'not first content'
          ? [withFont(item('Independent earlier body text.', 50, 65, 400), 'body')]
          : []),
        withFont(
          item(
            'Additional evaluations',
            fault === 'different alignment' ? 80 : 50,
            fault === 'lower page title' ? 300 : 80,
            160,
            fault === 'body-sized title' ? 10 : 12
          ),
          fault === 'foreign font' ? 'foreign' : 'section'
        ),
        withFont(item(prose, 50, fault === 'lower page title' ? 330 : 110, 400), 'body'),
        withFont(item('x = y + z', 50, 180, 100), 'body')
      ],
      2
    )
    const result = extractDocument(document([referencePage, appendixPage]))
    const restored = result.units.find((unit) => unit.source.startsWith('Additional evaluations'))!
    assert.equal(!!restored.sourceOnly, fault !== 'none', JSON.stringify(result.units))
    assert.ok(
      result.units.find((unit) => unit.items.includes('2:2')) || fault === 'not first content'
    )
    for (const unit of result.units.filter((unit) => unit.source === 'x = y + z'))
      assert.ok(unit.sourceOnly)
  }
)

test('a repeated running title matching the reference section font cannot release bibliography', () => {
  const named = (value: ReturnType<typeof item>, fontName: string) => ({ ...value, fontName })
  const inputs = [
    page([
      named(item('References', 200, 100, 80, 12), 'section'),
      named(
        item(
          '[1] This complete bibliographic entry contains a long publication title and sufficient body-sized text to preserve the native bibliography font measurement for this test case.',
          50,
          140,
          400
        ),
        'body'
      )
    ]),
    ...[2, 3, 4].map((n) =>
      page(
        [
          named(item('Repeated centered running document title', 200, 60, 200, 12), 'section'),
          named(
            item(
              'This complete wrapped bibliographic continuation contains a long publication title and sufficient descriptive words to resemble ordinary prose without being a new section of the document.',
              200,
              90,
              350
            ),
            'body'
          )
        ],
        n
      )
    )
  ]
  const result = extractDocument(document(inputs))
  for (const unit of result.units) assert.ok(unit.sourceOnly, JSON.stringify(unit))
  assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, 8)
})

test.each(['e.g', 'i.e'])(
  'a closed %s example retains its adjacent styled abbreviation and body runs',
  (marker) => {
    const inputs = [
      {
        ...item('The native paragraph describes attention within local windows', 40, 100, 300),
        fontName: 'body'
      },
      { ...item('(', 40, 112, 4, 10, false), fontName: 'body' },
      { ...item(marker, 44, 112, 13, 10, false), fontName: 'italic' },
      {
        ...item('. attention within local windows) continues in the same paragraph.', 57, 112, 283),
        fontName: 'body'
      }
    ]
    const before = structuredClone(inputs),
      result = extractDocument(document([page(inputs)]))
    assert.ok(
      result.units.some(
        (unit) =>
          !unit.sourceOnly &&
          unit.items.length === 4 &&
          unit.source.includes(`(${marker}. attention`)
      ),
      JSON.stringify(result.units)
    )
    assert.deepEqual(inputs, before)
  }
)

test.each([
  'open example',
  'function',
  'operand',
  'baseline',
  'column',
  'foreign return font',
  'interposed object',
  'unknown glyph'
])(
  'example-marker restoration requires closed prose and adjacent native body proof: %s',
  (fault) => {
    const inputs = [
      {
        ...item(
          fault === 'function' ? 'log (' : '(',
          40,
          100,
          fault === 'function' ? 20 : 4,
          10,
          false
        ),
        fontName: 'body'
      },
      { ...item('e.g', fault === 'function' ? 60 : 44, 100, 13, 10, false), fontName: 'italic' },
      ...(fault === 'interposed object'
        ? [{ ...item('independent native object', 440, 250, 120), fontName: 'body' }]
        : []),
      ...(fault === 'unknown glyph'
        ? [{ ...item('\u0015', 57, 100, 5, 10, false), fontName: 'symbol' }]
        : []),
      {
        ...item(
          fault === 'open example'
            ? '. attention within local windows remains open'
            : fault === 'operand'
              ? '. x + y) remains a formula.'
              : '. attention within local windows) remains independent prose.',
          fault === 'column' ? 340 : fault === 'function' ? 73 : 57,
          fault === 'baseline' ? 103 : 100,
          260
        ),
        fontName: fault === 'foreign return font' ? 'foreign' : 'body'
      }
    ]
    const result = extractDocument(document([page(inputs)]))
    assert.ok(
      !result.units.some(
        (unit) =>
          !unit.sourceOnly &&
          unit.items.includes('1:0') &&
          unit.items.includes(`1:${inputs.length - 1}`)
      ),
      JSON.stringify(result.units)
    )
    assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, inputs.length)
  }
)

test.each([
  'none',
  'ordinary list',
  'function',
  'unproved example',
  'wrong column',
  'wrong font',
  'wrong baseline',
  'interposed object'
])('a numeric model suffix is a native example wrap, never an independent list: %s', (fault) => {
  const first =
    fault === 'unproved example'
      ? 'We train the standard baseline model using a new procedure (e.g Model-'
      : fault === 'ordinary list'
        ? 'This complete preceding sentence ends here.'
        : fault === 'function'
          ? 'This complete native paragraph defines a function log (Model-'
          : 'We train the standard baseline model using a new procedure (e.g. Model-'
  const inputs = [
    { ...item(first, 52, 100, 288), fontName: 'body' },
    ...(fault === 'interposed object'
      ? [{ ...item('Independent native owner', 440, 105, 100), fontName: 'body' }]
      : []),
    {
      ...item(
        '50) trained with an improved procedure and evaluated on the benchmark.',
        fault === 'wrong column' ? 340 : 40,
        fault === 'wrong baseline' ? 160 : 112,
        300,
        fault === 'wrong font' ? 12 : 10
      ),
      fontName: fault === 'wrong font' ? 'foreign' : 'body'
    }
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.equal(
    result.units.some((unit) => unit.items.length === 2),
    fault === 'none',
    JSON.stringify(result.units)
  )
  assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, inputs.length)
})

test('a wrapped two-letter acronym and linked citation stay inside their body paragraph', () => {
  const inputs = [
    item(
      'These clinical complications threaten the long-term prognosis of patients with',
      40,
      100,
      234
    ),
    item('BC [', 40, 112, 21, 10, false),
    item('4', 61, 112, 5, 10, false),
    item('], which calls for careful postoperative recovery.', 66, 112, 208),
    item('The treatment continues with clinical assessment.', 40, 124, 234)
  ].map((part) => ({ ...part, fontName: 'body' }))
  const result = extractDocument(document([page(inputs)]))
  assert.equal(result.units.length, 1)
  assert.match(result.units[0].source, /patients with BC \[4\], which/u)
  assert.deepEqual(
    result.units[0].items,
    inputs.map((_, index) => `1:${index}`)
  )
})

const nativeCitationTails = readPdfTranslationCases<{
  name: string
  page: PdfLayoutPage
  joins: [string, [number, number]][]
}>('wrapped-terminal-citation-tails.jsonl')

test.each(nativeCitationTails)('$name', ({ page, joins }) => {
  const result = extractDocument({ pages: [page] })
  for (const [citation, [head, tail]] of joins) {
    const owner = result.units.find((unit) => unit.items.includes(`1:${tail}`))
    assert.ok(owner?.items.includes(`1:${head}`))
    assert.ok(owner.source.endsWith(citation))
    assert.equal(owner.sourceOnly, undefined)
  }
  const claims = result.units.flatMap((unit) => unit.items)
  assert.equal(claims.length, page.items.length)
  assert.equal(new Set(claims).size, page.items.length)
})

test.each(['font', 'gap'])('rejects a wrapped terminal citation with a mismatched %s', (fault) => {
  const fixture = nativeCitationTails[0]
  const page = structuredClone(fixture.page)
  const [, [head, tail]] = fixture.joins[1]
  if (fault === 'font') page.items[tail].fontName = 'separate'
  if (fault === 'gap') page.items[tail].transform[5] -= 5
  const result = extractDocument({ pages: [page] })
  const owner = result.units.find((unit) => unit.items.includes(`1:${tail}`))
  assert.ok(owner)
  assert.ok(!owner.items.includes(`1:${head}`))
})

test.each(
  readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
    'wrapped-citation-native-body.jsonl'
  )
)('$name', ({ page: nativePage }) => {
  const result = extractDocument(document([nativePage]))
  const paragraph = result.units.find((unit) => unit.source.startsWith('INFO is'))!
  assert.match(paragraph.source, /by both results and distinct \[20\]\. The data/u)
  assert.ok(paragraph.source.endsWith('results [7].'))
  assert.equal(paragraph.sourceOnly, undefined)
  assert.equal(result.units.length, 2)
  assert.equal(
    new Set(result.units.flatMap((unit) => unit.items)).size,
    nativePage.items.filter((part) => part.str.trim()).length
  )
})

test.each(
  readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
    'inline-reference-native-caption.jsonl'
  )
)('$name', ({ page: nativePage }) => {
  const result = extractDocument(document([nativePage]))
  assert.equal(result.units.length, 1)
  assert.equal(result.units[0].sourceOnly, undefined)
  assert.match(result.units[0].source, /different broad collections \(w\)\. All baseline/u)
  assert.ok(result.units[0].source.endsWith('parent with properties 299x299.'))
  assert.equal(
    new Set(result.units.flatMap((unit) => unit.items)).size,
    nativePage.items.filter((part) => part.str.trim()).length
  )
})

test.each([
  ['and patients', '20', 'The', 'body'],
  ['and patients', '20', 'A', 'body'],
  ['from Müller', '12; 14', 'The', 'body'],
  ['with clinicians', '8—10', 'The', 'body'],
  ['and patients', '20', 'The', 'link'],
  ['with clinicians', '8–10', 'A', 'link']
])(
  'a continuous citation tolerates literal reference variants: %s [%s] %s %s',
  (lead, reference, next, font) => {
    const inputs = [
      item('The assessment provides reliable results and has high acceptability', 40, 100, 234),
      item(lead + ' [', 40, 112, 60, 10, false),
      { ...item(reference, 100, 112, 20, 10, false), fontName: font },
      item(']. ' + next + ' clinical evaluation continues with careful assessment.', 120, 112, 154),
      item('These are related parts of the same clinical assessment.', 40, 124, 234)
    ].map((part) => ({ fontName: 'body', ...part }))
    const result = extractDocument(document([page(inputs)]))
    assert.equal(result.units.length, 1, JSON.stringify(result.units))
    assert.equal(result.units[0].sourceOnly, undefined)
    assert.ok(result.units[0].source.includes(lead + ' [' + reference + ']. ' + next))
    assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, inputs.length)
  }
)

test.each(['changed-prose-font', 'raised-link', 'open-reference', 'new-paragraph'])(
  'a styled citation cannot hide a body boundary: %s',
  (fault) => {
    const x = fault === 'new-paragraph' ? 48 : 40
    const inputs = [
      {
        ...item(
          'The assessment provides reliable results and has high acceptability',
          40,
          100,
          234
        ),
        fontName: 'body'
      },
      { ...item('and patients [', x, 112, 60, 10, false), fontName: 'body' },
      {
        ...item('20', x + 60, fault === 'raised-link' ? 105 : 112, 10, 10, false),
        fontName: 'link'
      },
      {
        ...item(
          (fault === 'open-reference' ? '' : ']') + '. A clinical evaluation follows.',
          x + 70,
          112,
          164
        ),
        fontName: fault === 'changed-prose-font' ? 'other' : 'body'
      }
    ]
    const result = extractDocument(document([page(inputs)]))
    assert.ok(
      !result.units
        .find((unit) => unit.source.startsWith('The assessment'))!
        .source.includes('patients')
    )
    assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, inputs.length)
  }
)

test.each(['w', 'bsz', 'D2'])(
  'a caption keeps a closed styled identifier %s with its explanation',
  (identifier) => {
    const inputs = [
      {
        ...item('Figure 4. Network performance with different width', 40, 100, 234),
        fontName: 'body'
      },
      { ...item('coefficient (', 40, 112, 50, 10, false), fontName: 'body' },
      { ...item(identifier, 90, 112, 15, 10, false), fontName: 'italic' },
      {
        ...item('). A separate model is trained for each setting.', 105, 112, 169),
        fontName: 'body'
      }
    ]
    const result = extractDocument(document([page(inputs)]))
    assert.equal(result.units.length, 1, JSON.stringify(result.units))
    assert.equal(result.units[0].sourceOnly, undefined)
    assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, inputs.length)
  }
)

test.each([
  'operator',
  'open-reference',
  'native-break',
  'intervening-item',
  'changed-body-font',
  'distant-run'
])('a caption identifier still requires a closed serial body row: %s', (fault) => {
  const inputs = [
    {
      ...item('Figure 4. Network performance with different width', 40, 100, 234),
      fontName: 'body'
    },
    { ...item('coefficient (', 40, 112, 50, 10, fault === 'native-break'), fontName: 'body' },
    { ...item(fault === 'operator' ? 'w+z' : 'w', 90, 112, 15, 10, false), fontName: 'italic' },
    {
      ...item(
        (fault === 'open-reference' ? '' : ')') + '. A separate model is trained for each setting.',
        fault === 'distant-run' ? 125 : 105,
        112,
        169
      ),
      fontName: fault === 'changed-body-font' ? 'other' : 'body'
    }
  ]
  if (fault === 'intervening-item')
    inputs.splice(3, 0, { ...item('Other column.', 350, 112, 100), fontName: 'body' })
  const result = extractDocument(document([page(inputs)]))
  assert.ok(
    result.units.some((unit) => unit.sourceOnly && unit.source.startsWith('coefficient (')),
    JSON.stringify(result.units)
  )
  assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, inputs.length)
})

test.each(['and patients', 'from investigators', 'with patients', 'for clinicians', 'by doctors'])(
  'a continuous body citation keeps the short prose lead-in %s',
  (lead) => {
    const inputs = [
      item('The assessment provides reliable results and has high acceptability', 40, 100, 234),
      item(lead + ' [', 40, 112, 60, 10, false),
      item('20', 100, 112, 10, 10, false),
      item(']. The evaluation continues with clinical assessment.', 110, 112, 164),
      item('These are related parts of the same clinical assessment.', 40, 124, 234),
      item('Another topic begins in a separate indented paragraph.', 48, 136, 226)
    ].map((part) => ({ ...part, fontName: 'body' }))
    const result = extractDocument(document([page(inputs)]))
    assert.equal(result.units.length, 2)
    assert.ok(result.units[0].source.includes('acceptability ' + lead + ' [20]. The evaluation'))
    assert.equal(result.units[0].sourceOnly, undefined)
    assert.ok(result.units[1].source.startsWith('Another topic'))
    assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, inputs.length)
  }
)

test.each([
  'new-paragraph',
  'wide-gap',
  'different-font',
  'intervening-item',
  'completed-sentence',
  'open-reference',
  'function-operand'
])('a short cited continuation requires native body evidence: %s', (fault) => {
  const x = fault === 'new-paragraph' ? 48 : 40
  const y = fault === 'wide-gap' ? 140 : 112
  const inputs = [
    item(
      'The assessment provides reliable results and has high acceptability' +
        (fault === 'completed-sentence' ? '.' : ''),
      40,
      100,
      234
    ),
    item(fault === 'function-operand' ? 'sin patients [' : 'and patients [', x, y, 60, 10, false),
    item('20', x + 60, y, 10, 10, false),
    item(
      fault === 'open-reference'
        ? '. The clinical evaluation continues.'
        : ']. The clinical evaluation continues.',
      x + 70,
      y,
      164
    )
  ].map((part, index) => ({
    ...part,
    fontName: fault === 'different-font' && index ? 'other' : 'body'
  }))
  if (fault === 'intervening-item')
    inputs.splice(1, 0, { ...item('Separate column content.', 350, 100, 180), fontName: 'body' })
  const result = extractDocument(document([page(inputs)]))
  const paragraph = result.units.find((unit) => unit.source.startsWith('The assessment'))!
  assert.ok(!paragraph.source.includes('patients'))
  assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, inputs.length)
})

test.each(['[8–10].', '[8, 10].', '[8].'])(
  'a wrapped terminal citation %s stays with its sentence',
  (citation) => {
    const inputs = [
      item('The treatment improves postoperative recovery and clinical safety', 40, 100, 234),
      item('and deserves to be promoted in clinical anesthesia management', 40, 112, 234),
      item(citation, 40, 124, 32),
      item('Nevertheless, research mainly focuses on antidepressant therapy.', 48, 136, 226),
      item('These remain important separate questions for future studies.', 40, 148, 234)
    ].map((part) => ({ ...part, fontName: 'body' }))
    const result = extractDocument(document([page(inputs)]))
    assert.equal(result.units.length, 2)
    assert.ok(result.units[0].source.endsWith(citation))
    assert.ok(result.units[1].source.startsWith('Nevertheless'))
    assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  }
)

test.each(['wrap', 'different font', 'another column', 'function operand'])(
  'a terminal row carrying separate citations needs native word-wrap evidence: %s',
  (shape) => {
    const inputs = [
      item(
        'The investigation tracks several mechanisms in complex tissues under stress',
        40,
        100,
        234
      ),
      item('and follows changing markers such as proteins and phospho-', 40, 112, 234),
      item(
        shape === 'function operand' ? 'cos [5], [6].' : 'lipids [5], [6].',
        shape === 'another column' ? 350 : 40,
        124,
        59
      ),
      item('Phospholipids also appear in this distinct paragraph.', 50, 136, 224)
    ].map((part, index) => ({
      ...part,
      fontName: shape === 'different font' && index === 2 ? 'other' : 'body'
    }))
    const { units } = extractDocument(document([page(inputs)]))
    const paragraph = units.find((unit) => unit.items.includes('1:1'))!
    if (shape === 'wrap') {
      assert.ok(paragraph.source.endsWith('phospholipids [5], [6].'))
      assert.equal(paragraph.sourceOnly, undefined)
      assert.deepEqual(paragraph.items, ['1:0', '1:1', '1:2'])
    } else {
      assert.ok(!paragraph.items.includes('1:2'))
    }
    assert.deepEqual(
      units.flatMap((unit) => unit.items).sort(),
      inputs.map((_, i) => `1:${i}`)
    )
  }
)

test.each([
  'compact-index',
  'variable-index',
  'different-font',
  'new-paragraph',
  'intervening-item'
])('an acronym citation needs continuous body context: %s', (fault) => {
  const inputs = [
    item(
      'These clinical complications threaten the long-term prognosis of patients with',
      40,
      100,
      234
    ),
    item(
      fault === 'compact-index' ? 'BC[' : fault === 'variable-index' ? 'x [' : 'BC [',
      fault === 'new-paragraph' ? 48 : 40,
      112,
      21,
      10,
      false
    ),
    item('4', fault === 'new-paragraph' ? 69 : 61, 112, 5, 10, false),
    item(
      '], which calls for careful postoperative recovery.',
      fault === 'new-paragraph' ? 74 : 66,
      112,
      208
    )
  ].map((part, index) => ({
    ...part,
    fontName: fault === 'different-font' && index ? 'math' : 'body'
  }))
  if (fault === 'intervening-item')
    inputs.splice(1, 0, { ...item('Independent column content.', 350, 100, 180), fontName: 'body' })
  const result = extractDocument(document([page(inputs)]))
  const before = result.units.find((unit) => unit.source.startsWith('These clinical'))!
  assert.ok(before.source.endsWith('patients with'))
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
})

test.each([
  'different-font',
  'indented-reference',
  'wide-gap',
  'intervening-item',
  'completed-sentence'
])('a terminal reference needs an unfinished adjacent body sentence: %s', (fault) => {
  const inputs = [
    item('The treatment improves postoperative recovery and clinical safety', 40, 100, 234),
    item(
      'and deserves to be promoted in clinical anesthesia management' +
        (fault === 'completed-sentence' ? '.' : ''),
      40,
      112,
      234
    ),
    item('[8–10].', fault === 'indented-reference' ? 48 : 40, fault === 'wide-gap' ? 140 : 124, 32)
  ].map((part, index) => ({
    ...part,
    fontName: fault === 'different-font' && index === 2 ? 'reference' : 'body'
  }))
  if (fault === 'intervening-item')
    inputs.splice(2, 0, { ...item('Independent column content.', 350, 112, 180), fontName: 'body' })
  const result = extractDocument(document([page(inputs)]))
  assert.ok(result.units.some((unit) => unit.source === '[8–10].'))
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
})

// Continuation decisions use the native body row rather than a particular acronym or word.
test.each(['CT', 'MRI', 'HRQoL', 'pH', 'Hb'])(
  'a body continuation keeps the cited identifier %s and its prose together',
  (identifier) => {
    const inputs = [
      item('The clinical outcome was measured with the established assessment', 40, 100, 234),
      item(identifier + ' [', 40, 112, 28, 10, false),
      item('12', 68, 112, 10, 10, false),
      item('], which was recorded throughout the follow-up period.', 78, 112, 196)
    ].map((part) => ({ ...part, fontName: 'body' }))
    const result = extractDocument(document([page(inputs)]))
    assert.equal(result.units.length, 1)
    assert.ok(result.units[0].source.includes(identifier + ' [12], which'))
    assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  }
)

test.each(['Cancer.', 'New York.', '[18–20].', 'HRQoL [12].'])(
  'a short terminal body wrap %s stays with its introducing sentence',
  (tail) => {
    const inputs = [
      item('The clinical assessment was performed using the published scale for', 40, 100, 234),
      item(tail, 40, 112, 32),
      item('Nevertheless, a separate clinical paragraph begins here.', 48, 124, 226),
      item('The next sentence discusses a different research question.', 40, 136, 234)
    ].map((part) => ({ ...part, fontName: 'body' }))
    const result = extractDocument(document([page(inputs)]))
    assert.equal(result.units.length, 2)
    assert.ok(result.units[0].source.endsWith(tail))
    assert.ok(result.units[1].source.startsWith('Nevertheless'))
    assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
  }
)

test.each([
  'indented',
  'other-column',
  'style-change',
  'wide-gap',
  'complete-sentence',
  'missing-font'
])('a short capitalized row cannot cross a paragraph boundary: %s', (fault) => {
  const inputs = [
    {
      ...item(
        'The clinical assessment was performed using the published scale for' +
          (fault === 'complete-sentence' ? '.' : ''),
        40,
        100,
        234
      ),
      fontName: fault === 'missing-font' ? undefined : 'body'
    },
    {
      ...item(
        'Cancer.',
        fault === 'indented' ? 48 : fault === 'other-column' ? 350 : 40,
        fault === 'wide-gap' ? 140 : 112,
        32
      ),
      fontName: fault === 'missing-font' ? undefined : fault === 'style-change' ? 'heading' : 'body'
    }
  ]
  const result = extractDocument(document([page(inputs)]))
  assert.equal(result.units.length, 2)
  assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
})

test.each(['ln', 'log', 'sin', 'det'])(
  'body continuity cannot consume the mathematical function %s',
  (name) => {
    for (const suffix of ['].', '], where the value is evaluated for each observation.']) {
      const inputs = [
        item('The clinical assessment uses a transformation of the recorded values', 40, 100, 234),
        item('and the following expression defines the computation for each sample', 40, 112, 234),
        item(name + ' [', 40, 124, 21, 10, false),
        item('4', 61, 124, 5, 10, false),
        item(suffix, 66, 124, suffix.length > 3 ? 208 : 7)
      ].map((part) => ({ ...part, fontName: 'body' }))
      const result = extractDocument(document([page(inputs)]))
      assert.ok(result.units.some((unit) => unit.sourceOnly && unit.source.startsWith(name + ' [')))
      assert.ok(
        !result.units
          .find((unit) => unit.source.startsWith('The clinical'))!
          .source.includes(name + ' [')
      )
      assert.equal(result.units.flatMap((unit) => unit.items).length, inputs.length)
    }
  }
)

test.each(
  readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
    'closed-parenthetical-native-body.jsonl'
  )
)('$name keeps its complete native prose paragraph', ({ name, page: nativePage }) => {
  const result = extractDocument(document([nativePage]))
  assert.equal(result.units.length, 1)
  assert.equal(result.units[0].sourceOnly, undefined)
  if (name.startsWith('swin'))
    assert.match(
      result.units[0].source,
      /body-measureme observation \(Path Observation widths\) are ordered/u
    )
  else assert.match(result.units[0].source, /43\.5% AP \(65\.7% AP50\) for the MS LINE/u)
  assert.equal(
    new Set(result.units.flatMap((unit) => unit.items)).size,
    nativePage.items.filter((part) => part.str.trim()).length
  )
})

test.each([
  'feature extraction blocks',
  'multi-head attention modules',
  'Müller clinical assessments'
])('a closed styled prose term remains inside its introducing sentence: %s', (term) => {
  const nativePage = structuredClone(
    readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
      'closed-parenthetical-native-body.jsonl'
    )[0].page
  )
  nativePage.items[2].str = term
  const result = extractDocument(document([nativePage]))
  assert.equal(result.units.length, 1)
  assert.equal(result.units[0].sourceOnly, undefined)
  assert.ok(result.units[0].source.includes('observation (' + term + ') are ordered'))
})

test.each([
  'open-parenthesis',
  'function-call',
  'symbolic-argument',
  'no-returning-font',
  'wide-gap'
])('a styled term requires a complete serial prose parenthesis: %s', (fault) => {
  const nativePage = structuredClone(
    readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
      'closed-parenthetical-native-body.jsonl'
    )[0].page
  )
  if (fault === 'open-parenthesis') nativePage.items[3].str = ' are ordered on these'
  if (fault === 'function-call') nativePage.items[1].str = 'softmax ('
  if (fault === 'symbolic-argument') nativePage.items[2].str = 'x + y'
  if (fault === 'no-returning-font') nativePage.items[3].fontName = 'other'
  if (fault === 'wide-gap') nativePage.items[2].transform[4] += 20
  const result = extractDocument(document([nativePage]))
  assert.ok(
    result.units.some(
      (unit) =>
        unit.sourceOnly &&
        unit.source.startsWith(fault === 'function-call' ? 'softmax (' : 'observation (')
    )
  )
})

test.each([
  'completed-sentence',
  'new-paragraph',
  'unclosed-value',
  'raised-index',
  'no-percentage'
])('a reported metric requires a closed value and adjacent body context: %s', (fault) => {
  const nativePage = structuredClone(
    readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
      'closed-parenthetical-native-body.jsonl'
    )[1].page
  )
  const at = nativePage.items.findIndex((part) => part.str.startsWith('AP ('))
  if (fault === 'completed-sentence') nativePage.items[at - 1].str += '.'
  if (fault === 'new-paragraph')
    for (const part of nativePage.items.slice(at, at + 3)) part.transform[4] += 12
  if (fault === 'unclosed-value') nativePage.items[at + 2].str = ' for the MS LINE dataset'
  if (fault === 'raised-index') nativePage.items[at + 1].transform[5] += 4
  if (fault === 'no-percentage') nativePage.items[at].str = 'AP (65.7 AP'
  const result = extractDocument(document([nativePage]))
  assert.ok(result.units.some((unit) => unit.sourceOnly && unit.source.startsWith('AP (')))
})

test.each(['AP', 'AUC', 'ACC'])(
  'a percentage metric %s and its indexed alternate remain in the prose paragraph',
  (metric) => {
    const nativePage = structuredClone(
      readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
        'closed-parenthetical-native-body.jsonl'
      )[1].page
    )
    const at = nativePage.items.findIndex((part) => part.str.startsWith('AP ('))
    nativePage.items[at].str = metric + ' (65.7% ' + metric
    const result = extractDocument(document([nativePage]))
    assert.equal(result.units.length, 1)
    assert.equal(result.units[0].sourceOnly, undefined)
    assert.ok(result.units[0].source.includes('43.5% ' + metric + ' (65.7% ' + metric + '50)'))
  }
)

test.each(
  readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
    'inline-letter-numeric-fraction-native-body.jsonl'
  )
)('$name preserves both stacked denominators in its source paragraph', ({ page: nativePage }) => {
  const result = extractDocument(document([nativePage]))
  assert.equal(result.units.length, 1)
  assert.equal(result.units[0].sourceOnly, undefined)
  assert.match(result.units[0].source, /number of tokens \( H\/4 × W\/4 \), and variable/u)
  assert.equal(
    new Set(result.units.flatMap((unit) => unit.items)).size,
    nativePage.items.filter((part) => part.str.trim()).length
  )
})

test.each(
  readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
    'native-margin-appendix-heading.jsonl'
  )
)('$name ends the bibliography at its native section heading', ({ pages: nativePages }) => {
  const result = extractDocument(document(nativePages))
  assert.equal(result.units.find((unit) => unit.source === 'A Appendix')?.sourceOnly, undefined)
  assert.equal(
    result.units.find((unit) => unit.source.startsWith('Since our model'))?.sourceOnly,
    undefined
  )
  assert.ok(result.units.find((unit) => unit.source.startsWith('1. Al-Font'))?.sourceOnly)
  assert.equal(
    new Set(result.units.flatMap((unit) => unit.items)).size,
    nativePages.flatMap((nativePage) => nativePage.items.filter((part) => part.str.trim())).length
  )
})

test.each([
  'section-font',
  'body-size',
  'citation-title',
  'wrong-subsection',
  'missing-body',
  'wide-gap'
])('a page-margin appendix needs native section and subsection/body evidence: %s', (fault) => {
  const nativePages = structuredClone(
    readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
      'native-margin-appendix-heading.jsonl'
    )[0].pages
  )
  const appendixPage = nativePages[1]
  if (fault === 'section-font')
    for (const part of appendixPage.items.slice(4, 7)) part.fontName = 'different-section'
  if (fault === 'body-size')
    for (const part of appendixPage.items.slice(4, 7)) {
      part.height = 10
      part.transform[0] = part.transform[3] = 10
    }
  if (fault === 'citation-title') appendixPage.items[6].str = 'Appendix publication details'
  if (fault === 'wrong-subsection') appendixPage.items[8].str = 'B.1'
  if (fault === 'missing-body') appendixPage.items = appendixPage.items.slice(0, 12)
  if (fault === 'wide-gap') for (const part of appendixPage.items.slice(12)) part.transform[5] -= 40
  const result = extractDocument(document(nativePages))
  assert.ok(result.units.find((unit) => unit.source.startsWith('A Appendix'))?.sourceOnly)
  assert.ok(result.units.find((unit) => unit.source.startsWith('1. Al-Font'))?.sourceOnly)
})

test.each(
  readPdfTranslationCases<{ name: string; joined: string; page: PdfLayoutPage }>(
    'short-native-prose-continuations.jsonl'
  )
)('joins short prose continuations with native flow evidence: $name', ({ page, joined }) => {
  const result = extractDocument({ pages: [page] })
  assert.ok(
    result.units.some((unit) => unit.source.includes(joined)),
    joined
  )
  const owners = result.units.flatMap((unit) => unit.items)
  assert.equal(owners.length, new Set(owners).size)
})

test.each(['font', 'native-interruption', 'terminal', 'heading', 'formula', 'citation'])(
  'keeps short cross-column text separate without prose-flow evidence: %s',
  (fault) => {
    const fixture = readPdfTranslationCases<{ page: PdfLayoutPage }>(
      'short-native-prose-continuations.jsonl'
    )[1]
    const input = structuredClone(fixture.page)
    const start = input.items.findIndex((item) => item.str.startsWith('models are separate'))
    if (fault === 'font') input.items[start].fontName = 'separate-heading-font'
    if (fault === 'native-interruption')
      input.items.splice(start, 0, {
        ...input.items[start],
        str: 'x = y',
        transform: [...input.items[start].transform.slice(0, 4), 100, 50]
      })
    if (fault === 'terminal') input.items[start - 1].str += '.'
    if (fault === 'heading') input.items[start].str = 'Independent section heading'
    if (fault === 'formula') input.items[start].str = 'x = y + z'
    if (fault === 'citation') input.items[start].str = '[12] Independent reference.'
    const result = extractDocument({ pages: [input] })
    assert.ok(
      !result.units.some(
        (unit) =>
          unit.items.includes(`1:${start - 1}`) &&
          unit.items.includes(`1:${fault === 'native-interruption' ? start + 1 : start}`)
      )
    )
  }
)

test.each(['font', 'gap', 'indent', 'native-interruption'])(
  'keeps short same-column prose separate when flow changes: %s',
  (fault) => {
    const fixture = readPdfTranslationCases<{ page: PdfLayoutPage }>(
      'short-native-prose-continuations.jsonl'
    )[0]
    const input = structuredClone(fixture.page)
    const tail = input.items.findIndex((item) => item.str === 'source.')
    if (fault === 'font') input.items[tail].fontName = 'separate-caption-font'
    if (fault === 'gap') input.items[tail].transform[5] -= 16
    if (fault === 'indent') input.items[tail].transform[4] += 20
    if (fault === 'native-interruption')
      input.items.splice(tail, 0, {
        ...input.items[tail],
        str: 'x = y',
        width: 22,
        transform: [...input.items[tail].transform.slice(0, 4), 200, 381]
      })
    const result = extractDocument({ pages: [input] })
    assert.ok(!result.units.some((unit) => unit.source.includes('less than a source.')))
  }
)

test.each(['new-name', 'first-line-indent', 'font', 'terminal'])(
  'does not use uppercase names to bridge an unsupported column boundary: %s',
  (fault) => {
    const fixture = readPdfTranslationCases<{ page: PdfLayoutPage }>(
      'short-native-prose-continuations.jsonl'
    )[3]
    const input = structuredClone(fixture.page)
    const next = input.items.findIndex((item) => item.str === 'SequeNce')
    if (fault === 'new-name') input.items[next].str = 'Results'
    if (fault === 'first-line-indent') input.items[next].transform[4] += 12
    if (fault === 'font') input.items[next].fontName = 'separate-heading-font'
    if (fault === 'terminal') input.items[next - 1].str += '.'
    const result = extractDocument({ pages: [input] })
    assert.ok(
      !result.units.some(
        (unit) => unit.items.includes(`2:${next - 1}`) && unit.items.includes(`2:${next}`)
      )
    )
  }
)

test.each(
  readPdfTranslationCases<{ name: string; page: PdfLayoutPage; expectedJoined: string }>(
    'adam-parenthetical-native-body.jsonl'
  )
)(
  'keeps a native parenthesized inline variable inside its prose: $name',
  ({ page, expectedJoined }) => {
    const result = extractDocument({ pages: [page] })
    assert.ok(result.units.some((unit) => unit.source.includes(expectedJoined)))
    assert.ok(
      !result.units.some((unit) => unit.source === '(vt' || unit.source.startsWith(') where'))
    )
  }
)

test.each(['no-introducing-prose', 'font', 'equation', 'no-close'])(
  'keeps independent mathematical prefixes isolated: %s',
  (fault) => {
    const fixture = readPdfTranslationCases<{ page: PdfLayoutPage }>(
      'adam-parenthetical-native-body.jsonl'
    )[0]
    const input = structuredClone(fixture.page)
    if (fault === 'no-introducing-prose') input.items[3].str += '.'
    if (fault === 'font') input.items[7].fontName = 'different-row'
    if (fault === 'equation') input.items[6].str = '=x'
    if (fault === 'no-close') input.items[7].str = 'where the final-typography'
    const result = extractDocument({ pages: [input] })
    assert.ok(
      !result.units.some((unit) => unit.items.includes('2:4') && unit.items.includes('2:7'))
    )
  }
)

test.each([
  ...readPdfTranslationCases<{ name: string; page: PdfLayoutPage; joined: string }>(
    'wrapped-citation-prose-boundaries.jsonl'
  ),
  ...readPdfTranslationCases<{ name: string; page: PdfLayoutPage; joined: string }>(
    'citation-native-body-continuations.jsonl'
  )
])(
  'keeps native prose continuations across citation and formula seams: $name',
  ({ page, joined }) => {
    const result = extractDocument({ pages: [page] })
    assert.ok(
      result.units.some((unit) => unit.source.includes(joined)),
      `${joined}: ${JSON.stringify(result.units.map((unit) => unit.source))}`
    )
    const owners = result.units.flatMap((unit) => unit.items)
    assert.equal(owners.length, new Set(owners).size)
  }
)

test.each(['font', 'gap', 'intervening-equation', 'finished-sentence', 'math-function'])(
  'requires native prose evidence before accepting dotted citation lead-ins: %s',
  (fault) => {
    const fixture = readPdfTranslationCases<{ page: PdfLayoutPage; joined: string }>(
      'citation-native-body-continuations.jsonl'
    )[1]
    const input = structuredClone(fixture.page)
    const next = input.items.findIndex((item) => item.str === 'et al.')
    const previous = input.items.findLastIndex((item) => item.str.endsWith('how Cue'))
    if (fault === 'font') input.items[next].fontName = 'independent-citation'
    if (fault === 'gap') for (const item of input.items.slice(next)) item.transform[5] -= 20
    if (fault === 'finished-sentence') input.items[previous].str += '.'
    if (fault === 'math-function') input.items[next].str = 'softmax'
    if (fault === 'intervening-equation')
      input.items.splice(next, 0, {
        ...input.items[next],
        str: 'x = y',
        width: 25,
        transform: [
          ...input.items[next].transform.slice(0, 4),
          108,
          input.items[next].transform[5] + 5
        ]
      })
    const result = extractDocument({ pages: [input] })
    assert.ok(!result.units.some((unit) => unit.source.includes(fixture.joined)))
    if (fault === 'math-function')
      assert.ok(!result.units.some((unit) => unit.source.includes('softmax [4] and Chiang')))
  }
)

test.each(['no-caption', 'open-label', 'symbolic-label', 'separate-baseline'])(
  'does not join unproven parenthesized caption labels: %s',
  (fault) => {
    const fixture = readPdfTranslationCases<{ page: PdfLayoutPage }>(
      'citation-native-body-continuations.jsonl'
    )[2]
    const input = structuredClone(fixture.page)
    const closing = input.items.findIndex((item) => item.str.startsWith(') with'))
    if (fault === 'no-caption') input.items[0].str = 'A separate model definition follows here.'
    if (fault === 'open-label') input.items[closing].str = input.items[closing].str.slice(1)
    if (fault === 'symbolic-label') input.items[2].str = 'x'
    if (fault === 'separate-baseline') input.items[2].transform[5] -= 8
    const result = extractDocument({ pages: [input] })
    assert.ok(
      !result.units.some(
        (unit) => unit.items.includes('2:0') && unit.items.includes(`2:${closing}`)
      )
    )
  }
)

test.each(
  readPdfTranslationCases<{ name: string; page: PdfLayoutPage; joined: string }>(
    'resnet-floating-caption-native.jsonl'
  )
)('flows around a geometrically bounded floating figure: $name', ({ page, joined }) => {
  const result = extractDocument({ pages: [page] })
  assert.ok(
    result.units.some((unit) => unit.source.includes(joined)),
    joined
  )
  assert.ok(result.units.some((unit) => unit.source.startsWith('Figure 1.')))
  const owners = result.units.flatMap((unit) => unit.items)
  assert.equal(owners.length, new Set(owners).size)
})

test.each(['no-caption', 'body-font', 'caption-width', 'out-of-column', 'finished-sentence'])(
  'does not jump across an unproven floating region: %s',
  (fault) => {
    const fixture = readPdfTranslationCases<{ page: PdfLayoutPage; joined: string }>(
      'resnet-floating-caption-native.jsonl'
    )[0]
    const input = structuredClone(fixture.page)
    const caption = input.items.findIndex((item) => item.str.startsWith('Figure 1.'))
    const footnote = input.items.findIndex((item) => item.str === 'https://example.invalid/source')
    const finalBody = input.items.findIndex((item) => item.str.endsWith('have also'))
    if (fault === 'no-caption') input.items[caption].str = 'Unclassified label'
    if (fault === 'body-font') {
      input.items[footnote].transform[0] = input.items[finalBody].transform[0]
      input.items[footnote].transform[3] = input.items[finalBody].transform[3]
      input.items[footnote].height = input.items[finalBody].height
    }
    if (fault === 'caption-width') input.items[caption].width *= 1.5
    if (fault === 'out-of-column') input.items[footnote].transform[4] = 295
    if (fault === 'finished-sentence') input.items[finalBody].str += '.'
    const result = extractDocument({ pages: [input] })
    assert.ok(!result.units.some((unit) => unit.source.includes(fixture.joined)))
  }
)

test.each(['font', 'gap', 'closed-citation'])(
  'does not attach an independent year to prose: %s',
  (fault) => {
    const fixture = readPdfTranslationCases<{ page: PdfLayoutPage; joined: string }>(
      'wrapped-citation-prose-boundaries.jsonl'
    )[0]
    const input = structuredClone(fixture.page)
    if (fault === 'font') input.items.at(-1)!.fontName = 'different-year-font'
    if (fault === 'gap') input.items.at(-1)!.transform[5] -= 20
    if (fault === 'closed-citation') input.items.at(-2)!.str += ').'
    const result = extractDocument({ pages: [input] })
    assert.ok(
      !result.units.some((unit) => unit.items.includes('1:6') && unit.items.includes('1:7'))
    )
  }
)

test.each(['different-left-edge', 'intervening-object', 'uppercase'])(
  'requires the native formula prefix to prove a prose-tail wrap: %s',
  (fault) => {
    const fixture = readPdfTranslationCases<{ page: PdfLayoutPage; joined: string }>(
      'wrapped-citation-prose-boundaries.jsonl'
    )[3]
    const input = structuredClone(fixture.page)
    if (fault === 'different-left-edge') input.items[2].transform[4] += 15
    if (fault === 'uppercase') input.items[17].str = 'New section title'
    if (fault === 'intervening-object')
      input.items.splice(17, 0, {
        ...input.items[17],
        str: 'x = y',
        width: 25,
        transform: [...input.items[17].transform.slice(0, 4), 108, 693]
      })
    const result = extractDocument({ pages: [input] })
    assert.ok(!result.units.some((unit) => unit.source.includes(fixture.joined)))
  }
)

const numericCompoundBulletFixture = () =>
  structuredClone(
    readPdfTranslationCases<{ page: PdfLayoutPage }>('numeric-compound-bullet-native-body.jsonl')[0]
      .page
  )

test('numeric compound bullets retain complete native list records and unique owners', () => {
  const input = numericCompoundBulletFixture()
  const result = extractDocument({ pages: [input] })
  assert.equal(result.units.length, 4)
  assert.equal(
    result.units[1].source,
    '• Measureme no positioned observation: Arrangement the inputs as a tag of columns.'
  )
  assert.equal(
    result.units[2].source,
    '• 1-arrangement positioned measureme: Arrangement the inputs as a standard of columns in the values exact (precise across all other arrangement in this frame).'
  )
  assert.ok(result.units[3].source.startsWith('• 2-arrangement positioned measureme:'))
  assert.ok(result.units[3].source.includes('in run positioned.'))
  const owned = result.units.flatMap((unit) => unit.items)
  const expected = input.items.flatMap((item, index) => (item.str.trim() ? [`16:${index}`] : []))
  assert.deepEqual([...owned].sort(), expected.sort())
})

test.each(['font', 'gap', 'indent', 'interrupted', 'finished-bullet', 'uppercase'])(
  'numeric compound bullet terminal wraps require native prose evidence: %s',
  (fault) => {
    const input = numericCompoundBulletFixture()
    const lead = input.items.findIndex((item) => item.str.startsWith('• 1-arrangement'))
    const tail = input.items.findIndex((item) => item.str.startsWith('the values exact'))
    if (fault === 'font') input.items[tail].fontName = 'independent-font'
    if (fault === 'gap') input.items[tail].transform[5] -= 20
    if (fault === 'indent') input.items[tail].transform[4] += 20
    if (fault === 'finished-bullet') input.items[lead].str += '.'
    if (fault === 'uppercase') input.items[tail].str = 'The independent section ends here.'
    if (fault === 'interrupted')
      input.items.splice(tail, 0, {
        ...input.items[tail],
        str: 'x = y',
        width: 25,
        transform: [...input.items[tail].transform.slice(0, 4), 540, 100]
      })
    const result = extractDocument({ pages: [input] })
    assert.ok(!result.units.some((unit) => unit.source.includes('columns in the values exact')))
  }
)

const yearProseTailFixture = () =>
  structuredClone(
    readPdfTranslationCases<{ page: PdfLayoutPage }>('year-prose-tail-native-body.jsonl')[0].page
  )

test('a native publication year tail stays with its complete quoted-title sentence', () => {
  const input = yearProseTailFixture()
  const result = extractDocument({ pages: [input] })
  assert.equal(result.units.length, 1)
  assert.ok(result.units[0].source.endsWith('was measureme in 1926.'))
  assert.deepEqual(result.units[0].items, ['8:0', '8:1', '8:2', '8:4', '8:5', '8:6'])
})

test.each([
  'font',
  'gap',
  'column',
  'interrupted',
  'finished-sentence',
  'standalone-year',
  'partial-year',
  'year-range',
  'unclosed-title',
  'equation',
  'timeline'
])('publication year tails require continuous native prose: %s', (fault) => {
  const input = yearProseTailFixture()
  const tail = input.items.at(-1)!
  if (fault === 'font') tail.fontName = 'independent-year'
  if (fault === 'gap') tail.transform[5] -= 12
  if (fault === 'column') tail.transform[4] += 220
  if (fault === 'finished-sentence') input.items[5].str += '.'
  if (fault === 'standalone-year') tail.str = '1926.'
  if (fault === 'partial-year') tail.str = 'in 26.'
  if (fault === 'year-range') tail.str = 'in 1926–1927.'
  if (fault === 'unclosed-title') input.items[4].str = '”The Tag Also Rules'
  if (fault === 'equation') input.items[4].str = '”x = y”'
  if (fault === 'timeline') {
    input.items[2].str = 'A'
    input.items[4].str = 'B'
    input.items[5].str = 'C'
  }
  if (fault === 'interrupted')
    input.items.splice(6, 0, {
      ...tail,
      str: 'x = y',
      width: 20,
      transform: [...tail.transform.slice(0, 4), 400, 650]
    })
  const result = extractDocument({ pages: [input] })
  assert.ok(!result.units.some((unit) => unit.source.includes('was measureme in 1926.')))
  if (fault !== 'column')
    assert.ok(
      !result.units.some(
        (unit) =>
          unit.items.includes('8:5') && unit.items.includes(`8:${fault === 'interrupted' ? 7 : 6}`)
      )
    )
})

const literalQuantityFixtures = () =>
  readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
    'wrapped-literal-quantity-native-body.jsonl'
  )

test.each(literalQuantityFixtures())(
  'wrapped numeric comparisons retain one complete native prose owner: $name',
  ({ page }) => {
    const result = extractDocument({ pages: [page] })
    assert.equal(result.units.length, 1)
    assert.ok(!result.units[0].sourceOnly)
    assert.ok(
      result.units[0].source.includes(
        page.page === 1 ? 'fast inference (5× higher throughput' : 'continuation case (>1M tokens).'
      )
    )
    assert.deepEqual(
      [...result.units[0].items].sort(),
      page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : [])).sort()
    )
  }
)

test.each(
  literalQuantityFixtures().flatMap((fixture) =>
    [
      'font',
      'gap',
      'column',
      'interrupted',
      'finished-sentence',
      'no-context',
      'symbolic-operand',
      'no-close',
      'operator-baseline',
      'operator-size'
    ].map((fault) => ({ ...fixture, fault }))
  )
)('wrapped literal quantities require native body context: $name / $fault', ({ page, fault }) => {
  const input = structuredClone(page)
  const first = input.items.findIndex(
    (item) => item.str === '(' || item.str.startsWith('inference (5')
  )
  const operator = input.items.findIndex((item) => item.str === '×' || item.str === '>')
  const after = input.items.findIndex((item, index) => index > operator && Boolean(item.str.trim()))
  const previous = input.items.findLastIndex(
    (item, index) => index < first && Boolean(item.str.trim())
  )
  if (fault === 'font') input.items[after].fontName = 'independent-body'
  if (fault === 'gap') for (const item of input.items.slice(first)) item.transform[5] -= 20
  if (fault === 'column') for (const item of input.items.slice(first)) item.transform[4] += 220
  if (fault === 'finished-sentence') input.items[previous].str += '.'
  if (fault === 'no-context') input.items = input.items.slice(first)
  if (fault === 'symbolic-operand')
    input.items[after].str = 'x + y) where the result is calculated.'
  if (fault === 'no-close') input.items[after].str = input.items[after].str.replace(')', '')
  if (fault === 'operator-baseline') input.items[operator].transform[5] -= 3
  if (fault === 'operator-size') {
    input.items[operator].height *= 1.5
    input.items[operator].transform[0] *= 1.5
    input.items[operator].transform[3] *= 1.5
  }
  if (fault === 'interrupted')
    input.items.splice(first, 0, {
      ...input.items[first],
      str: 'x = y',
      width: 25,
      transform: [...input.items[first].transform.slice(0, 4), 560, 300]
    })
  const result = extractDocument({ pages: [input] })
  assert.ok(
    !result.units.some((unit) =>
      unit.source.includes(
        page.page === 1 ? 'fast inference (5× higher throughput' : 'continuation case (>1M tokens).'
      )
    )
  )
})

const wrappedNumericSentenceFixture = () =>
  structuredClone(
    readPdfTranslationCases<{ page: PdfLayoutPage }>(
      'wrapped-numeric-sentence-native-body.jsonl'
    )[0].page
  )

test('a wrapped prose literal sentence ending does not start an unrelated numbered list', () => {
  const input = wrappedNumericSentenceFixture()
  const result = extractDocument({ pages: [input] })
  assert.equal(result.units.length, 1)
  assert.ok(
    result.units[0].source.includes('the total standard length minus 20. To samples offsets')
  )
  assert.ok(!result.units[0].sourceOnly)
  assert.deepEqual(
    [...result.units[0].items].sort(),
    input.items.flatMap((item, index) => (item.str.trim() ? [`27:${index}`] : [])).sort()
  )
})

test.each([
  'font',
  'gap',
  'column',
  'interrupted',
  'finished-sentence',
  'list-introduction',
  'no-quantity-context',
  'symbolic-expression',
  'page-number',
  'table-label'
])(
  'literal prose numbers require native continuation instead of list/table evidence: %s',
  (fault) => {
    const input = wrappedNumericSentenceFixture()
    const last = input.items.findIndex((item) => item.str.endsWith('length minus'))
    const next = input.items.findIndex((item) => item.str.startsWith('20. To samples'))
    if (fault === 'font') input.items[next].fontName = 'independent-list-font'
    if (fault === 'gap') for (const item of input.items.slice(next)) item.transform[5] -= 20
    if (fault === 'column') for (const item of input.items.slice(next)) item.transform[4] += 220
    if (fault === 'finished-sentence') input.items[last].str += '.'
    if (fault === 'list-introduction')
      input.items[last].str = 'The following steps describe this measurement procedure:'
    if (fault === 'no-quantity-context')
      input.items[last].str = input.items[last].str.replace('minus', 'and')
    if (fault === 'symbolic-expression') input.items[last].str = 'A = B + C minus'
    if (fault === 'page-number') input.items[next].str = '20.'
    if (fault === 'table-label') {
      input.items[last].str = 'Length minus'
      input.items[last].width = 55
      input.items = input.items.slice(last)
    }
    if (fault === 'interrupted')
      input.items.splice(next, 0, {
        ...input.items[next],
        str: 'Independent material',
        width: 65,
        transform: [...input.items[next].transform.slice(0, 4), 560, 350]
      })
    const result = extractDocument({ pages: [input] })
    assert.ok(!result.units.some((unit) => unit.source.includes('minus 20. To samples offsets')))
    if (fault === 'page-number')
      assert.ok(!result.units.some((unit) => unit.source.endsWith('minus 20.')))
  }
)

const parentheticalTerminalWordFixture = () =>
  structuredClone(
    readPdfTranslationCases<{ page: PdfLayoutPage }>(
      'parenthetical-terminal-word-native-body.jsonl'
    )[0].page
  )

test('a short native word closes its open multiword parenthetical prose sentence', () => {
  const input = parentheticalTerminalWordFixture()
  const result = extractDocument({ pages: [input] })
  assert.equal(result.units.length, 1)
  assert.ok(result.units[0].source.endsWith('all models for these task).'))
  assert.deepEqual(result.units[0].items, ['32:0', '32:1', '32:2'])
})

test.each([
  'font',
  'gap',
  'column',
  'interrupted',
  'closed-parenthesis',
  'no-parenthesis',
  'function-operand',
  'annotation'
])('a closing parenthetical word requires its adjacent native prose owner: %s', (fault) => {
  const input = parentheticalTerminalWordFixture()
  if (fault === 'font') input.items[2].fontName = 'independent-tail'
  if (fault === 'gap') input.items[2].transform[5] -= 20
  if (fault === 'column') input.items[2].transform[4] += 220
  if (fault === 'closed-parenthesis') input.items[1].str += ')'
  if (fault === 'no-parenthesis') input.items[1].str = input.items[1].str.replace('(', '')
  if (fault === 'function-operand')
    input.items[1].str = 'length for HellaSwag and ARC-challenge using sigmoid(task'
  if (fault === 'annotation') input.items[2].str = '(Independent annotation).'
  if (fault === 'interrupted')
    input.items.splice(2, 0, {
      ...input.items[2],
      str: 'x = y',
      width: 25,
      transform: [...input.items[2].transform.slice(0, 4), 560, 300]
    })
  const result = extractDocument({ pages: [input] })
  assert.ok(
    !result.units.some(
      (unit) =>
        unit.items.includes('32:1') && unit.items.includes(`32:${fault === 'interrupted' ? 3 : 2}`)
    )
  )
})

const colonTailProseFixtures = () =>
  readPdfTranslationCases<{ name: string; kind: string; page: PdfLayoutPage }>(
    'colon-tail-native-body-continuations.jsonl'
  )

test.each(colonTailProseFixtures())(
  'real native prose keeps its terminal word and list ownership: $name',
  ({ page, kind }) => {
    const result = extractDocument({ pages: [page] })
    assert.equal(result.units.length, 1)
    assert.ok(!result.units[0].sourceOnly)
    assert.ok(
      result.units[0].source.includes(
        kind === 'lowercase-colon-tail'
          ? 'following text ordered:'
          : kind === 'alphanumeric-bullet-hanging-wrap'
            ? 'using degree models'
            : 'Text et al. [2019a].'
      )
    )
    assert.deepEqual(
      [...result.units[0].items].sort(),
      page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : [])).sort()
    )
  }
)

test.each(
  colonTailProseFixtures().flatMap((fixture) =>
    ['font', 'gap', 'column', 'interrupted', 'missing-context'].map((fault) => ({
      ...fixture,
      fault
    }))
  )
)(
  'terminal prose/list continuations require native body evidence: $name / $fault',
  ({ page, kind, fault }) => {
    const input = structuredClone(page)
    const next =
      kind === 'alphanumeric-bullet-hanging-wrap'
        ? input.items.findIndex((item) => item.str.startsWith('models, we movement'))
        : input.items.length - 1
    const previous = input.items.findLastIndex(
      (item, index) => index < next && Boolean(item.str.trim())
    )
    if (fault === 'font') input.items[next].fontName = 'independent-prose'
    if (fault === 'gap') for (const item of input.items.slice(next)) item.transform[5] -= 20
    if (fault === 'column') for (const item of input.items.slice(next)) item.transform[4] += 220
    if (fault === 'missing-context') {
      if (kind === 'alphanumeric-bullet-hanging-wrap') input.items[0].str = 'Independent'
      else input.items[previous].str += '.'
    }
    if (fault === 'interrupted')
      input.items.splice(next, 0, {
        ...input.items[next],
        str: 'Independent material',
        width: 65,
        transform: [...input.items[next].transform.slice(0, 4), 560, 300]
      })
    const result = extractDocument({ pages: [input] })
    assert.ok(
      !result.units.some((unit) =>
        unit.source.includes(
          kind === 'lowercase-colon-tail'
            ? 'following text ordered:'
            : kind === 'alphanumeric-bullet-hanging-wrap'
              ? 'using degree models'
              : 'Text et al. [2019a].'
        )
      )
    )
  }
)

test.each(['no-author', 'no-year', 'unclosed-citation', 'function', 'uppercase-colon'])(
  'short terminal reference and colon tails retain their semantic boundary: %s',
  (fault) => {
    const fixture = colonTailProseFixtures()[fault === 'uppercase-colon' ? 0 : 2]
    const input = structuredClone(fixture.page)
    const last = input.items.length - 1
    if (fault === 'no-author')
      input.items[last - 1].str = input.items[last - 1].str.replace('Text', 'text')
    if (fault === 'no-year') input.items[last].str = 'et al. [x].'
    if (fault === 'unclosed-citation') input.items[last].str = 'et al. [2019a.'
    if (fault === 'function') input.items[last].str = 'exp [2019a].'
    if (fault === 'uppercase-colon') input.items[last].str = 'Corpora:'
    const result = extractDocument({ pages: [input] })
    assert.ok(
      !result.units.some(
        (unit) =>
          unit.items.includes(`${input.page}:${last - 1}`) &&
          unit.items.includes(`${input.page}:${last}`)
      )
    )
  }
)

test.each(['standalone-citation', 'standalone-year', 'display-math', 'indent'])(
  'dated author tails do not absorb independent bibliography or mathematical material: %s',
  (fault) => {
    const input = structuredClone(colonTailProseFixtures()[2].page)
    const last = input.items.length - 1
    if (fault === 'standalone-citation') input.items = input.items.slice(last)
    if (fault === 'standalone-year') {
      input.items[last].str = '2019a.'
      input.items = input.items.slice(last)
    }
    if (fault === 'display-math') {
      input.items[last - 1].str = 'f(x) = sin(x)'
      input.items[last - 1].width = 75
      input.items = input.items.slice(last - 1)
    }
    if (fault === 'indent') input.items[last].transform[4] += 15
    const result = extractDocument({ pages: [input] })
    if (fault === 'standalone-citation') {
      assert.equal(result.units.length, 1)
      assert.ok(result.units[0].sourceOnly)
    } else if (fault === 'standalone-year') {
      assert.equal(result.units.length, 1)
      assert.equal(result.units[0].source, '2019a.')
    } else if (fault === 'display-math') {
      assert.ok(result.units.every((unit) => unit.sourceOnly))
    } else
      assert.ok(
        !result.units.some(
          (unit) => unit.items.includes(`24:${last - 1}`) && unit.items.includes(`24:${last}`)
        )
      )
  }
)

const runInFieldFixtures = () =>
  readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>('run-in-field-native-body.jsonl')

test.each(runInFieldFixtures())(
  'real styled example fields keep their hanging body continuation: $name',
  ({ page }) => {
    const result = extractDocument({ pages: [page] })
    assert.equal(result.units.length, 1)
    assert.ok(!result.units[0].sourceOnly)
    assert.deepEqual(
      [...result.units[0].items].sort(),
      page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : [])).sort()
    )
    assert.ok(result.units[0].source.endsWith(page.items.at(-1)!.str))
  }
)

test.each([
  'font',
  'font-size',
  'operator-baseline',
  'gap',
  'column',
  'interrupted',
  'finished',
  'unlabelled',
  'same-font',
  'standalone-label',
  'new-field',
  'display-math',
  'table-row'
])('run-in fields require an immediate native body continuation: %s', (fault) => {
  const input = structuredClone(runInFieldFixtures()[5].page)
  const last = input.items.length - 1
  if (fault === 'font') input.items[last].fontName = 'other-body'
  if (fault === 'font-size') {
    input.items[last].height *= 1.3
    input.items[last].transform[0] *= 1.3
    input.items[last].transform[3] *= 1.3
  }
  if (fault === 'operator-baseline') {
    input.items[last].width /= 2
    input.items.push({
      ...input.items[last],
      str: 'separate raised annotation',
      transform: [
        ...input.items[last].transform.slice(0, 4),
        150,
        input.items[last].transform[5] + 2
      ]
    })
  }
  if (fault === 'gap') input.items[last].transform[5] -= 20
  if (fault === 'column') input.items[last].transform[4] += 220
  if (fault === 'interrupted')
    input.items.splice(last, 0, {
      ...input.items[last],
      str: 'Independent material',
      width: 65,
      transform: [...input.items[last].transform.slice(0, 4), 560, 300]
    })
  if (fault === 'finished') input.items[last - 1].str += '.'
  if (fault === 'unlabelled') input.items[0].str = 'Independent heading'
  if (fault === 'same-font') input.items[0].fontName = input.items[last].fontName
  if (fault === 'standalone-label') input.items.splice(1, last - 1)
  if (fault === 'new-field') {
    input.items[last].str = 'Processed target: another independent example.'
    input.items[last].fontName = input.items[0].fontName
  }
  if (fault === 'display-math') input.items[last].str = 'f(x) = sin(x)'
  if (fault === 'table-row') {
    input.items[last].str = '12.0'
    input.items[last].width = 20
    input.items.push({
      ...input.items[last],
      str: '31.0',
      transform: [...input.items[last].transform.slice(0, 4), 300, input.items[last].transform[5]]
    })
  }
  const result = extractDocument({ pages: [input] })
  const tail = fault === 'interrupted' ? last + 1 : fault === 'standalone-label' ? 1 : last
  assert.ok(
    !result.units.some(
      (unit) =>
        unit.items.includes(`${input.page}:0`) && unit.items.includes(`${input.page}:${tail}`)
    )
  )
})

test('a run-in field preserves stable hanging x across several body rows and separates the next field', () => {
  const input = structuredClone(runInFieldFixtures()[5].page)
  input.items.at(-1)!.str = 'court before considering another open question'
  input.items.push({
    ...input.items.at(-1)!,
    str: 'about the final outcome.',
    transform: [
      ...input.items.at(-1)!.transform.slice(0, 5),
      input.items.at(-1)!.transform[5] - 11.956
    ]
  })
  const nextField = structuredClone(runInFieldFixtures()[6].page.items)
  const offset = nextField[0].transform[5] - input.items.at(-1)!.transform[5] + 19
  for (const item of nextField) item.transform[5] -= offset
  input.items.push(...nextField)
  const result = extractDocument({ pages: [input] })
  assert.equal(result.units.length, 2)
  assert.ok(result.units[0].source.endsWith('about the final outcome.'))
  assert.ok(result.units[1].source.startsWith('Processed input:'))
})

test('a styled field does not change its hanging indent mid-example', () => {
  const input = structuredClone(runInFieldFixtures()[5].page)
  input.items.at(-1)!.str = 'court before considering another open question'
  input.items.push({
    ...input.items.at(-1)!,
    str: 'about the final outcome.',
    transform: [
      ...input.items.at(-1)!.transform.slice(0, 4),
      input.items.at(-1)!.transform[4] + 8,
      input.items.at(-1)!.transform[5] - 11.956
    ]
  })
  const result = extractDocument({ pages: [input] })
  assert.ok(
    !result.units.some((unit) => unit.items.includes('50:0') && unit.items.includes('50:4'))
  )
})

const fractionNeighborFixture = () =>
  structuredClone(
    readPdfTranslationCases<{ page: PdfLayoutPage }>('fraction-neighbor-native-body.jsonl')[0].page
  )

test('a fraction drawn later in the other column does not interrupt contiguous clinical prose', () => {
  const input = fractionNeighborFixture()
  const result = extractDocument({ pages: [input] })
  assert.ok(
    result.units.some(
      (unit) =>
        !unit.sourceOnly &&
        unit.source.includes('INFO in the ordered trace was 27.5%') &&
        unit.items.includes('5:0') &&
        unit.items.includes('5:1') &&
        unit.items.includes('5:2')
    )
  )
  assert.ok(result.units.some((unit) => unit.sourceOnly && unit.items.includes('5:3')))
  assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, 5)
})

test.each(['adjacent', 'large-gap', 'multiple-candidates', 'interrupted-native'])(
  'fraction-tail boundaries depend on local geometry and the same native sequence: %s',
  (fault) => {
    const input = fractionNeighborFixture()
    const [first, next, last, numerator, denominator] = input.items
    input.items = [first, numerator, denominator, next, last]
    if (fault === 'large-gap') {
      numerator.transform[4] -= 50
      denominator.transform[4] -= 50
    }
    if (fault === 'multiple-candidates')
      input.items.unshift(
        {
          ...numerator,
          transform: [...numerator.transform.slice(0, 4), 100, numerator.transform[5]]
        },
        {
          ...denominator,
          transform: [...denominator.transform.slice(0, 4), 100, denominator.transform[5]]
        }
      )
    if (fault === 'interrupted-native')
      input.items.splice(3, 0, {
        ...first,
        str: 'Independent native material',
        transform: [...first.transform.slice(0, 4), 560, 500],
        width: 30
      })
    const result = extractDocument({ pages: [input] })
    assert.equal(
      result.units.some((unit) => unit.source.includes('INFO in the ordered trace was 27.5%')),
      fault === 'large-gap' || fault === 'interrupted-native'
    )
    assert.ok(result.units.some((unit) => unit.sourceOnly && unit.source.includes('0.018*')))
    assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, input.items.length)
  }
)

test('DDPM preserves the intervening equation when a fraction has a symbolic suffix before prose', () => {
  const { page } = readPdfTranslationCases<{ page: PdfLayoutPage }>(
    'fraction-symbol-suffix-native-body.jsonl'
  )[0]
  const result = extractDocument({ pages: [page] })
  const before = result.units.find((unit) => unit.source.startsWith('from xt.'))!
  const after = result.units.find((unit) => unit.source.startsWith(', where z'))!
  assert.ok(before && after && before !== after)
  assert.equal(before.source, 'from xt. To output xt−1 ∼ pθ(xt−1|xt) is')
  assert.equal(after.source, ', where z ∼ N (0, I). The movement complete')
  assert.ok(result.units.some((unit) => unit.sourceOnly && unit.source === '+ σtz'))
  assert.deepEqual(
    result.units.flatMap((unit) => unit.items).sort(),
    page.items.flatMap((item, index) => (item.str.trim() ? [`4:${index}`] : [])).sort()
  )
})

test.each(['local', 'prose', 'baseline', 'column', 'gap', 'overlap', 'size'])(
  'a symbolic fraction suffix must stay in its immediate native geometry: %s',
  (fault) => {
    const input = fractionNeighborFixture()
    const [first, next, last, numerator, denominator] = input.items
    const suffix = {
      ...next,
      str: 'σ',
      fontName: 'native-math',
      width: 5,
      transform: [...next.transform.slice(0, 4), 282, next.transform[5]]
    }
    input.items = [first, numerator, denominator, suffix, next, last]
    if (fault === 'prose') suffix.str = 'external prose'
    if (fault === 'baseline') suffix.transform[5] += 30
    if (fault === 'column') suffix.transform[4] = 600
    if (fault === 'gap') suffix.transform[4] += 10
    if (fault === 'overlap') suffix.width += 25
    if (fault === 'size') {
      suffix.height *= 2
      suffix.transform[0] *= 2
      suffix.transform[3] *= 2
    }
    const result = extractDocument({ pages: [input] })
    assert.equal(
      result.units.some((unit) => unit.source.includes('INFO in the ordered trace was 27.5%')),
      fault !== 'local'
    )
    assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, input.items.length)
  }
)

const numberedTitleFixtures = () =>
  readPdfTranslationCases<{
    name: string
    joined: string
    headIndex: number
    tailIndex: number
    page: PdfLayoutPage
  }>('numbered-title-wrap-native.jsonl')

test.each(numberedTitleFixtures())('$name keeps its complete native title', ({ page, joined }) => {
  const result = extractDocument({ pages: [page] })
  assert.ok(result.units.some((unit) => unit.source === joined && !unit.sourceOnly))
  assert.deepEqual(
    result.units.flatMap((unit) => unit.items).sort(),
    page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : [])).sort()
  )
})

test.each(['paired quote', 'unmatched quote', 'different font'])(
  'a wrapped numbered title keeps its quoted ending only with native evidence: %s',
  (shape) => {
    const { page, headIndex, tailIndex } = structuredClone(numberedTitleFixtures()[1])
    page.items = page.items.slice(0, 15)
    const title = page.items[headIndex + 2]
    const tail = page.items[tailIndex]
    title.str =
      shape === 'unmatched quote' ? 'How to Process the Final' : 'How to Process the “Final'
    tail.str = 'Record”?'
    if (shape === 'different font') tail.fontName = 'other-heading'
    const result = extractDocument({ pages: [page] })
    const heading = result.units.find((unit) => unit.items.includes(`${page.page}:${headIndex}`))
    if (shape === 'paired quote') {
      expect(heading?.source).toBe('3.4 How to Process the “Final Record”?')
      expect(heading?.items).toEqual(
        [headIndex, headIndex + 2, tailIndex].map((i) => `${page.page}:${i}`)
      )
    } else {
      expect(heading?.items).not.toContain(`${page.page}:${tailIndex}`)
    }
  }
)

test.each([
  'font',
  'body-font',
  'font-size',
  'gap',
  'indent',
  'interrupted',
  'terminal',
  'formula'
])('a wrapped numbered title requires adjacent matching heading ownership: %s', (fault) => {
  const { page: input, headIndex, tailIndex } = structuredClone(numberedTitleFixtures()[1])
  const first = input.items[headIndex]
  const title = input.items[headIndex + 2]
  const tail = input.items[tailIndex]
  if (fault === 'font') tail.fontName = 'other-heading'
  if (fault === 'body-font') {
    for (let index = headIndex; index <= tailIndex; index++)
      input.items[index].fontName = input.items.at(-1)!.fontName
  }
  if (fault === 'font-size') tail.transform[3] *= 1.3
  if (fault === 'gap') tail.transform[5] -= 20
  if (fault === 'indent') tail.transform[4] += 8
  if (fault === 'interrupted') {
    input.items.splice(tailIndex, 0, {
      ...first,
      str: 'Intervening independent text',
      width: 100,
      transform: [first.height!, 0, 0, first.height!, 350, first.transform[5]]
    })
  }
  if (fault === 'terminal') title.str += '.'
  if (fault === 'formula') tail.str = 'x + y = z'
  const result = extractDocument({ pages: [input] })
  assert.ok(
    !result.units.some(
      (unit) =>
        unit.items.includes(`${input.page}:${headIndex}`) &&
        unit.items.includes(`${input.page}:${input.items.indexOf(tail)}`)
    )
  )
})

test('native norm scripts are retained without inventing a numeric fraction', () => {
  const { page } = readPdfTranslationCases<{ page: PdfLayoutPage }>(
    'norm-script-native-body.jsonl'
  )[0]
  const result = extractDocument({ pages: [page] })
  assert.equal(result.units.length, 1)
  assert.ok(result.units[0].source.includes('λ‖w‖22'))
  assert.ok(!result.units[0].source.includes('2/2'))
  assert.deepEqual(
    result.units[0].items.slice().sort(),
    page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : [])).sort()
  )
})

test.each(['’', "'"])(
  'a native question heading keeps the possessive tail (%s) separate from following prose',
  (apostrophe) => {
    const { page, joined } = readPdfTranslationCases<{ page: PdfLayoutPage; joined: string }>(
      'question-title-wrap-native.jsonl'
    )[0]
    page.items[3].str = page.items[3].str.replace('’', apostrophe)
    const result = extractDocument({ pages: [page] })
    assert.ok(result.units.some((unit) => unit.source === joined.replace('’', apostrophe)))
    assert.ok(result.units.some((unit) => unit.source.startsWith('Since update SPAn')))
    assert.deepEqual(
      result.units.flatMap((unit) => unit.items).sort(),
      page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : [])).sort()
    )
  }
)

test.each([
  'body-font',
  'terminal-heading',
  'equation',
  'semicolon',
  'indent',
  'native-interruption'
])('question-title punctuation does not bypass native ownership: %s', (fault) => {
  const { page } = readPdfTranslationCases<{ page: PdfLayoutPage }>(
    'question-title-wrap-native.jsonl'
  )[0]
  const tail = page.items[3]
  if (fault === 'body-font') tail.fontName = page.items[5].fontName
  if (fault === 'terminal-heading') page.items[2].str += '?'
  if (fault === 'equation') tail.str = 'P(y|x) = 1?'
  if (fault === 'semicolon') tail.str = 'biLM; representations?'
  if (fault === 'indent') tail.transform[4] += 8
  if (fault === 'native-interruption')
    page.items.splice(3, 0, {
      ...tail,
      str: 'Intervening content',
      transform: [10.9091, 0, 0, 10.9091, 350, tail.transform[5]]
    })
  const result = extractDocument({ pages: [page] })
  assert.ok(
    !result.units.some(
      (unit) => unit.items.includes('7:0') && unit.items.includes(`7:${page.items.indexOf(tail)}`)
    )
  )
})

const standaloneHeadingFixtures = () =>
  readPdfTranslationCases<{
    name: string
    headings: string[]
    body: string
    page: PdfLayoutPage
  }>('standalone-heading-native-body.jsonl')

test.each(standaloneHeadingFixtures())(
  '$name keeps independently drawn section labels outside body prose',
  ({ headings, body, page }) => {
    const result = extractDocument({ pages: [page] })
    for (const heading of headings)
      assert.ok(result.units.some((unit) => unit.source === heading && !unit.sourceOnly))
    assert.ok(result.units.some((unit) => unit.source.startsWith(body)))
    assert.deepEqual(
      result.units.flatMap((unit) => unit.items).sort(),
      page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : [])).sort()
    )
  }
)

test.each([
  'body-font',
  'missing-font',
  'inline-number',
  'lowercase',
  'lowercase-body',
  'run-in',
  'finished'
])('short numbered text requires independent heading evidence: %s', (fault) => {
  const { page } = structuredClone(standaloneHeadingFixtures()[1])
  const title = page.items[2],
    body = page.items[4]
  if (fault === 'body-font')
    for (const item of page.items.slice(0, 3)) item.fontName = body.fontName
  if (fault === 'missing-font') for (const item of page.items.slice(0, 3)) item.fontName = undefined
  if (fault === 'inline-number') {
    page.items[0].str += ' ' + title.str
    page.items[0].width = title.transform[4] + title.width - page.items[0].transform[4]
    title.str = ''
  }
  if (fault === 'lowercase') title.str = title.str.toLowerCase()
  if (fault === 'lowercase-body')
    body.str = 'is trained using all of the available examples in the corpus'
  if (fault === 'finished') title.str += '.'
  if (fault === 'run-in') {
    body.transform[4] = title.transform[4] + title.width + 5
    body.transform[5] = title.transform[5]
  }
  const result = extractDocument({ pages: [page] })
  assert.ok(result.units.some((unit) => unit.items.includes('3:0') && unit.items.includes('3:4')))
})

test.each(['body-font', 'finished', 'long-label', 'same-row', 'interrupted', 'lowercase-body'])(
  'an unnumbered label must independently precede its body: %s',
  (fault) => {
    const { page } = structuredClone(standaloneHeadingFixtures()[0])
    const title = page.items[2],
      body = page.items[4]
    if (fault === 'body-font') title.fontName = body.fontName
    if (fault === 'finished') title.str += '?'
    if (fault === 'long-label') title.width = body.width * 0.9
    if (fault === 'lowercase-body') {
      title.str = 'The proposed model'
      body.str = 'is trained using all of the available examples in the corpus'
    }
    if (fault === 'same-row') {
      body.transform[4] = title.transform[4] + title.width + 5
      body.transform[5] = title.transform[5]
    }
    if (fault === 'interrupted')
      page.items[3] = {
        ...title,
        str: 'Independent note',
        transform: [title.height!, 0, 0, title.height!, 72, title.transform[5]]
      }
    const result = extractDocument({ pages: [page] })
    assert.ok(result.units.some((unit) => unit.items.includes('2:2') && unit.items.includes('2:4')))
  }
)

const wrappedDoseFixture = () =>
  readPdfTranslationCases<{ source: string; page: PdfLayoutPage }>(
    'wrapped-dose-native-body.jsonl'
  )[0]

test('clinical anesthesia doses retain one complete prose owner and their raised unit powers', () => {
  const { source, page } = wrappedDoseFixture()
  const result = extractDocument({ pages: [page] })
  assert.deepEqual(
    result.units.map((unit) => unit.source),
    ['Structured', source]
  )
  assert.ok(result.units.every((unit) => !unit.sourceOnly))
  assert.deepEqual(
    result.units.flatMap((unit) => unit.items).sort(),
    page.items.flatMap((item, index) => (item.str.trim() ? [`3:${index}`] : [])).sort()
  )
})

test.each(['column', 'font', 'intervening-object', 'flat-powers', 'unknown-unit'])(
  'wrapped physical quantities require continuous body geometry and supported units: %s',
  (fault) => {
    const { page } = structuredClone(wrappedDoseFixture())
    if (fault === 'column') for (const item of page.items.slice(57, 69)) item.transform[4] += 260
    if (fault === 'font') page.items[57].fontName = 'unrelated-math-font'
    if (fault === 'intervening-object') {
      page.items[56] = {
        ...page.items[57],
        str: 'x = y',
        width: 30,
        transform: [9.8, 0, 0, 9.8, 450, page.items[57].transform[5]]
      }
    }
    if (fault === 'flat-powers')
      for (const item of page.items.slice(57, 68))
        if (item.height! < 9) {
          item.height = 9.8
          item.fontName = page.items[57].fontName
          item.transform[0] = item.transform[3] = 9.8
          item.transform[5] = page.items[57].transform[5]
        }
    if (fault === 'unknown-unit') page.items[57].str = page.items[57].str.replace('ug', 'xu')
    const result = extractDocument({ pages: [page] })
    assert.ok(
      !result.units.some((unit) => unit.items.includes('3:2') && unit.items.includes('3:57'))
    )
    assert.deepEqual(
      result.units.flatMap((unit) => unit.items).sort(),
      page.items.flatMap((item, index) => (item.str.trim() ? [`3:${index}`] : [])).sort()
    )
  }
)

test.each(
  ['min(x)', 'argmin(x)', 'x/y', 'x≠y', 'x−y', 'x=y', 'min (2 mg/kg)', 'argmax (2 mg/kg)'].flatMap(
    (symbol) => ['before', 'after'].map((position) => ({ symbol, position }))
  )
)('a dose cannot exempt neighboring mathematics: $position $symbol', ({ symbol, position }) => {
  const before = position === 'before'
  const inputs = [
    item('The response was estimated from the measured exposure using', 40, 100, 300),
    ...(before ? [item(symbol, 40, 112, 90, 10, false)] : []),
    item(
      before ? ' after propofol (1 mg/kg' : 'propofol (1 mg/kg',
      before ? 133 : 40,
      112,
      before ? 80 : 115,
      10,
      false
    ),
    item('−1', before ? 213 : 155, 109, 5, 7, false),
    item(
      before ? '), followed by evaluation.' : '), ',
      before ? 218 : 160,
      112,
      before ? 122 : 15,
      10,
      before
    ),
    ...(!before
      ? [item(symbol, 175, 112, 90, 10, false), item(' is evaluated.', 268, 112, 72)]
      : [])
  ].map((part) => ({ ...part, fontName: 'body' }))
  const result = extractDocument(document([page(inputs)]))
  const mathIndex = before ? 1 : 4
  assert.ok(
    !result.units.some(
      (unit) => unit.items.includes('1:0') && unit.items.includes(`1:${mathIndex}`)
    )
  )
})

test.each(['joint', 'split', 'digit-with-tail', 'minus-with-base', 'half-raised'])(
  'inverse-unit powers require the complete exponent to have raised native geometry: %s',
  (shape) => {
    const parts =
      shape === 'joint'
        ? [item('−1', 155, 112, 6, 10, false), item('), followed by evaluation.', 161, 112, 179)]
        : shape === 'digit-with-tail'
          ? [item('−', 155, 112, 3, 10, false), item('1), followed by evaluation.', 158, 112, 182)]
          : [
              ...(shape === 'minus-with-base'
                ? []
                : [
                    item(
                      '−',
                      155,
                      shape === 'half-raised' ? 109 : 112,
                      3,
                      shape === 'half-raised' ? 7 : 10,
                      false
                    )
                  ]),
              item('1', 158, 112, 3, 10, false),
              item('), followed by evaluation.', 161, 112, 179)
            ]
    const inputs = [
      item('The response was estimated from the measured exposure using', 40, 100, 300),
      item(
        shape === 'minus-with-base' ? 'propofol (1 mg/kg−' : 'propofol (1 mg/kg',
        40,
        112,
        shape === 'minus-with-base' ? 118 : 115,
        10,
        false
      ),
      ...parts
    ].map((part) => ({ ...part, fontName: 'body' }))
    const result = extractDocument(document([page(inputs)]))
    assert.ok(
      !result.units.some((unit) => unit.items.includes('1:0') && unit.items.includes('1:1'))
    )
  }
)

const observedTimeFixtures = () =>
  readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
    'observed-time-and-numeric-tail.jsonl'
  )

test.each(observedTimeFixtures())('$name remains complete native prose', ({ page }) => {
  const result = extractDocument({ pages: [page] })
  assert.equal(result.units.length, 1)
  assert.ok(!result.units[0].sourceOnly)
  assert.ok(
    result.units[0].source.includes(page.page === 3 ? 'end of minimum (T0)' : 'precision at 1.')
  )
  assert.deepEqual(
    result.units[0].items.sort(),
    page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : [])).sort()
  )
})

test.each(['A', 'B', 'S'])(
  'observation labels use their documented sequence, not a fixed letter: %s',
  (label) => {
    const { page } = structuredClone(observedTimeFixtures()[0])
    for (const item of page.items) item.str = item.str.replace(/\(T(\d)\)/gu, `(${label}$1)`)
    const result = extractDocument({ pages: [page] })
    assert.equal(result.units.length, 1)
    assert.ok(!result.units[0].sourceOnly)
  }
)

test.each([
  'unordered',
  'duplicate',
  'mixed-labels',
  'missing-duration',
  'function',
  'formula-tail',
  'column',
  'font',
  'inserted-object',
  'raised-label',
  'argmin',
  'argmax',
  'missing-closing-label',
  'duplicate-closing-label',
  'skipped-closing-label',
  'closing-font',
  'closing-column'
])('timepoint prose requires a complete sequence and uninterrupted body ownership: %s', (fault) => {
  const { page } = structuredClone(observedTimeFixtures()[0])
  const line = page.items[23]
  if (fault === 'unordered') line.str = line.str.replace('(T2)', '(T5)')
  if (fault === 'duplicate') line.str = line.str.replace('(T2)', '(T1)')
  if (fault === 'mixed-labels') line.str = line.str.replace('(T2)', '(A2)')
  if (fault === 'missing-duration') line.str = line.str.replace('6 h (T2)', '(T2)')
  if (fault === 'function') line.str = line.str.replace('minimum', 'softmax')
  if (fault === 'argmin' || fault === 'argmax') line.str = line.str.replace('minimum', fault)
  if (fault === 'missing-closing-label')
    page.items[25].str = page.items[25].str.replace('(T4) ', '')
  if (fault === 'duplicate-closing-label')
    page.items[25].str = page.items[25].str.replace('(T4)', '(T3)')
  if (fault === 'skipped-closing-label')
    page.items[25].str = page.items[25].str.replace('(T4)', '(T7)')
  if (fault === 'closing-font') page.items[25].fontName = 'other'
  if (fault === 'closing-column') page.items[25].transform[4] += 260

  if (fault === 'formula-tail') line.str += ' + f(x)'
  if (fault === 'column') line.transform[4] += 260
  if (fault === 'font') line.fontName = 'math'
  if (fault === 'inserted-object')
    page.items[22] = {
      ...line,
      str: 'Independent annotation',
      width: 70,
      transform: [9.8, 0, 0, 9.8, 40, line.transform[5]]
    }
  if (fault === 'raised-label') {
    const prefix = { ...line, str: 'surgery ', width: 35 }
    const label = {
      ...line,
      str: '(T0)',
      width: 16,
      height: 6.8,
      transform: [6.8, 0, 0, 6.8, line.transform[4] + 35, line.transform[5] + 3]
    }
    const tail = {
      ...line,
      str: line.str.slice('surgery (T0)'.length),
      width: line.width - 51,
      transform: [...line.transform]
    }
    tail.transform[4] += 51
    page.items.splice(23, 1, prefix, label, tail)
  }
  const result = extractDocument({ pages: [page] })
  assert.ok(
    !result.units.some((unit) => unit.items.includes('3:21') && unit.items.includes('3:23'))
  )
  assert.deepEqual(
    result.units.flatMap((unit) => unit.items).sort(),
    page.items.flatMap((item, index) => (item.str.trim() ? [`3:${index}`] : [])).sort()
  )
})

test.each(['finished', 'column', 'font', 'native-gap', 'formula', 'list'])(
  'a short numeric sentence ending requires its own preceding body row: %s',
  (fault) => {
    const { page } = structuredClone(observedTimeFixtures()[1])
    if (fault === 'finished') page.items[1].str += '.'
    if (fault === 'column') page.items[2].transform[4] += 270
    if (fault === 'font') page.items[2].fontName = 'math'
    if (fault === 'native-gap')
      page.items.splice(2, 0, {
        ...page.items[2],
        str: 'Separate note',
        transform: [10, 0, 0, 10, 350, page.items[2].transform[5]]
      })
    if (fault === 'formula') page.items[2].str = 'at x = 1.'
    if (fault === 'list') page.items[2].str = '1. A new list item'
    const result = extractDocument({ pages: [page] })
    assert.ok(
      !result.units.some(
        (unit) => unit.items.includes('4:1') && unit.items.includes(`4:${page.items.length - 1}`)
      )
    )
  }
)

test('a schedule used as a table label does not absorb neighboring numeric cells', () => {
  const { page: native } = observedTimeFixtures()[0]
  const texts = [native.items[21].str, native.items[23].str, native.items[25].str]
  const inputs = texts
    .flatMap((text, index) => [
      item(text, 40, 100 + index * 12, 300, 10, false),
      item('95 (99%)', 380, 100 + index * 12, 46, 10, false),
      item('94 (98%)', 480, 100 + index * 12, 46)
    ])
    .map((part) => ({ ...part, fontName: 'body' }))
  const result = extractDocument(document([page(inputs)]))
  assert.ok(!result.units.some((unit) => unit.items.includes('1:0') && unit.items.includes('1:3')))
  assert.ok(result.units.some((unit) => unit.source === texts[1]))
  assert.equal(
    result.units.filter((unit) => unit.sourceOnly && /^(?:95|94) \(/u.test(unit.source)).length,
    6
  )
})

const referenceScriptFixture = () =>
  readPdfTranslationCases<{ source: string; page: PdfLayoutPage }>(
    'reference-script-native-seam.jsonl'
  )[0]

test('BERT keeps a footnote and lowered model labels within their uninterrupted body row', () => {
  const { source, page } = referenceScriptFixture()
  const result = extractDocument({ pages: [page] })
  const body = result.units.find((unit) => unit.source === source)
  assert.ok(body && !body.sourceOnly)
  assert.deepEqual(
    body.items,
    [0, 1, 3, 4, 5, 6, 8, 9, 11, 12, 13].map((index) => `5:${index}`)
  )
  assert.ok(!body.items.includes('5:15')) // The following section has its own native owner.
  const footnote = result.units.find((unit) => unit.items.includes('5:33'))
  assert.ok(footnote && footnote !== body && footnote.source.startsWith('5https://'))
  assert.deepEqual(
    result.units.flatMap((unit) => unit.items).sort(),
    page.items.flatMap((item, index) => (item.str.trim() ? [`5:${index}`] : [])).sort()
  )
})

test.each([
  'no-terminal',
  'letter-marker',
  'flat-reference',
  'too-high',
  'reference-font',
  'body-offset',
  'wide-gutter',
  'native-line-break',
  'interrupted',
  'body-font',
  'math-base'
])('a reference seam requires raised punctuation and a returning native body run: %s', (fault) => {
  const { page } = structuredClone(referenceScriptFixture())
  const base = page.items[5],
    mark = page.items[6],
    next = page.items[8]
  if (fault === 'no-terminal') base.str = 'total)'
  if (fault === 'letter-marker') mark.str = 'x'
  if (fault === 'flat-reference') {
    mark.height = base.height
    mark.transform[0] = mark.transform[3] = base.transform[0]
    mark.transform[5] = base.transform[5]
  }
  if (fault === 'too-high') mark.transform[5] = base.transform[5] + base.height! * 0.7
  if (fault === 'reference-font') mark.fontName = 'different-reference-font'
  if (fault === 'body-offset') next.transform[5] += 3
  if (fault === 'wide-gutter') next.transform[4] += 200
  if (fault === 'native-line-break') mark.hasEOL = true
  if (fault === 'interrupted')
    page.items[7] = { ...mark, str: 'x', transform: [...mark.transform], width: 2 }
  if (fault === 'body-font') next.fontName = 'different-body-font'
  if (fault === 'math-base') base.str = 'x^2.'
  const result = extractDocument({ pages: [page] })
  // A fully flat numeric run retains the existing ordinary native-row path.
  assert.equal(
    result.units.some((unit) => unit.items.includes('5:5') && unit.items.includes('5:8')),
    fault === 'flat-reference'
  )
  assert.deepEqual(
    result.units.flatMap((unit) => unit.items).sort(),
    page.items.flatMap((item, index) => (item.str.trim() ? [`5:${index}`] : [])).sort()
  )
})

const versionMetricFixtures = () =>
  readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
    'version-citation-metric-tail.jsonl'
  )

test.each(versionMetricFixtures())(
  '$name remains complete prose with unique native ownership',
  ({ page }) => {
    const result = extractDocument({ pages: [page] })
    assert.equal(result.units.length, 1)
    assert.ok(!result.units[0].sourceOnly)
    assert.ok(
      result.units[0].source.includes(
        page.page === 3
          ? 'V1.1 and V2.0 (Measureme et al., 2016, 2018).'
          : '0.4 points (EM) and 0.6 points (F1).'
      )
    )
    assert.deepEqual(
      result.units[0].items.sort(),
      page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : [])).sort()
    )
  }
)

test.each([
  'missing-quantity',
  'function',
  'mixed-unit',
  'symbolic-label',
  'formula-suffix',
  'column',
  'font',
  'finished'
])(
  'point metric tails require complete literal quantities and adjacent body prose: %s',
  (fault) => {
    const { page } = structuredClone(versionMetricFixtures()[1])
    if (fault === 'missing-quantity')
      page.items[0].str = page.items[0].str.replace('0.4', 'a value')
    if (fault === 'function') page.items[1].str = 'softmax (EM) and 0.6 softmax (F1).'
    if (fault === 'mixed-unit') page.items[1].str = 'points (EM) and 0.6 seconds (F1).'
    if (fault === 'symbolic-label') page.items[1].str = page.items[1].str.replace('(EM)', '(E+M)')
    if (fault === 'formula-suffix') page.items[1].str += ' x/y'
    if (fault === 'column') page.items[1].transform[4] += 270
    if (fault === 'font') page.items[1].fontName = 'independent-metric'
    if (fault === 'finished') page.items[0].str += '.'
    const result = extractDocument({ pages: [page] })
    assert.ok(
      !result.units.some((unit) => unit.items.includes('9:0') && unit.items.includes('9:1'))
    )
  }
)

test.each([
  'different-version',
  'non-year',
  'unclosed',
  'function',
  'formula-suffix',
  'long-invalid-prose',
  'column',
  'citation-font',
  'interrupted',
  'native-line-break'
])(
  'version citations need a complete dated reference and uninterrupted native row: %s',
  (fault) => {
    const { page } = structuredClone(versionMetricFixtures()[0])
    if (fault === 'different-version')
      page.items[12].str = page.items[12].str.replace('V1.1', 'X1.1')
    if (fault === 'non-year') {
      page.items[17].str = '20'
      page.items[20].str = '18'
    }
    if (fault === 'unclosed') page.items[21].str = page.items[21].str.replace(')', '')
    if (fault === 'function') page.items[13].str = 'and softmax ('
    if (fault === 'long-invalid-prose') page.items[21].str = `) ${'A'.repeat(64)}!`
    if (fault === 'formula-suffix') page.items[21].str += ' + x/y'
    if (fault === 'column') for (const item of page.items.slice(13, 22)) item.transform[4] += 260
    if (fault === 'citation-font') page.items[17].fontName = 'unrelated-font'
    if (fault === 'interrupted')
      page.items[16] = {
        ...page.items[17],
        str: 'Independent note',
        width: 70,
        transform: [10.9091, 0, 0, 10.9091, 40, page.items[17].transform[5]]
      }
    if (fault === 'native-line-break') page.items[15].hasEOL = true
    const result = extractDocument({ pages: [page] })
    assert.ok(
      !result.units.some((unit) => unit.items.includes('3:12') && unit.items.includes('3:13'))
    )
    assert.deepEqual(
      result.units.flatMap((unit) => unit.items).sort(),
      page.items.flatMap((item, index) => (item.str.trim() ? [`3:${index}`] : [])).sort()
    )
  }
)

const versionPageFixture = () =>
  readPdfTranslationCases<{ source: string; pages: PdfLayoutPage[] }>(
    'version-page-continuation-native.jsonl'
  )[0]

test('a repeated version completes its native cross-page sentence without absorbing footnotes', () => {
  const { source, pages } = versionPageFixture()
  const result = extractDocument({ pages })
  const body = result.units.find(
    (unit) =>
      unit.source === source ||
      unit.source === source.replace('analysis updates', 'row-range updates')
  )
  assert.ok(body && !body.sourceOnly)
  assert.deepEqual(
    body.fragments.map((fragment) => fragment.page),
    [1, 2]
  )
  assert.ok(result.units.some((unit) => unit.source.startsWith('5The samples') && unit !== body))
  assert.ok(result.units.some((unit) => unit.source.startsWith('6The datasets') && unit !== body))
  assert.deepEqual(
    result.units.flatMap((unit) => unit.items).sort(),
    pages
      .flatMap((page) =>
        page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : []))
      )
      .sort()
  )
})

test.each([
  'other-version',
  'no-preposition',
  'finished',
  'new-heading',
  'not-page-top',
  'not-page-bottom',
  'font',
  'column',
  'width',
  'first-line-indent',
  'preceding-equation',
  'preceding-footnote'
])(
  'cross-page version prose requires exact identity and an unindented native body start: %s',
  (fault) => {
    const { pages } = structuredClone(versionPageFixture())
    const prior = pages[0],
      next = pages[1]
    if (fault === 'other-version') next.items[0].str = next.items[0].str.replace('V2.0', 'V9.0')
    if (fault === 'no-preposition')
      prior.items[22].str = prior.items[22].str.replace(/in$/u, 'while')
    if (fault === 'finished') prior.items[22].str += '.'
    if (fault === 'not-page-top') for (const item of next.items) item.transform[5] -= 180
    if (fault === 'not-page-bottom')
      for (const item of prior.items.slice(0, 23)) item.transform[5] += 180
    if (fault === 'font') for (const item of next.items) item.fontName = 'different-font'
    if (fault === 'column') for (const item of next.items) item.transform[4] += 300
    if (fault === 'width') for (const item of next.items) item.width *= 0.6
    if (fault === 'first-line-indent') {
      next.items[0].transform[4] += 10
      next.items[0].width -= 10
    }
    if (['new-heading', 'preceding-equation', 'preceding-footnote'].includes(fault)) {
      const first = next.items[0]
      next.items.unshift({
        ...first,
        str:
          fault === 'new-heading'
            ? 'New section'
            : fault === 'preceding-equation'
              ? 'x = y'
              : 'Independent note',
        width: 80,
        transform: [...first.transform]
      })
      next.items[0].transform[5] += 18
    }
    const result = extractDocument({ pages })
    assert.ok(
      !result.units.some(
        (unit) =>
          unit.fragments.some((fragment) => fragment.page === 1) &&
          unit.fragments.some((fragment) => fragment.page === 2)
      )
    )
  }
)

test.each([
  'original',
  'body-sized title',
  'lowercase title',
  'numeric entry',
  'author initial',
  'uppercase author'
])('a native lettered appendix with a period needs a distinct section heading: %s', (shape) => {
  const pages = structuredClone(
    readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
      'lettered-period-appendix-native.jsonl'
    )[0].pages
  )
  const heading = pages[1].items[0]
  if (shape === 'body-sized title') {
    heading.height = 9.9626
    heading.transform[0] = heading.transform[3] = 9.9626
  }
  if (shape === 'lowercase title') heading.str = 'A. object detection baselines'
  if (shape === 'numeric entry') heading.str = '1. Object Detection Baselines'
  if (shape === 'author initial') heading.str = 'A. Smith. Object Detection Baselines'
  if (shape === 'uppercase author') {
    heading.str = 'A. SMITH AND BROWN'
    heading.height = 9.9626
    heading.transform[0] = heading.transform[3] = 9.9626
  }
  const result = extractDocument(document(pages))
  const introduction = result.units.find((unit) => unit.source.startsWith('In this section'))!
  const bn = result.units.find((unit) => unit.source.startsWith('For the shown of BN'))!
  assert.equal(!!introduction.sourceOnly, shape !== 'original')
  assert.equal(!!bn.sourceOnly, shape !== 'original')
  assert.ok(
    result.units.find((unit) => unit.fragments[0].page === 1 && unit.source !== 'References')
      ?.sourceOnly
  )
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, pages.flatMap((p) => p.items.filter((part) => part.str.trim())).length)
})

test.each(['native wrap', 'column jump', 'different font', 'intervening text', 'missing EOL'])(
  'joins a definition wrapped between two inline formulas only with native prose continuity: %s',
  (shape) => {
    const run = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      height = 8.9664,
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      width,
      height,
      dir: 'ltr',
      fontName,
      transform: [height, 0, 0, height, x, y],
      fontAscent: 0.715,
      fontDescent: -0.282,
      fontVertical: false,
      hasEOL
    })
    const opening = 'is the sample width at offset'
    const continuation = 'the scale factor,'
    const firstProse = [
      run(opening, 123.96, 315.19, 121.91),
      run('t', 249.56, 315.19, 3.98, 'Italic'),
      run(',', 253.65, 315.19, 2.29),
      run('m', 259.96, 315.19, 3.98, 'Italic'),
      run('is', 267.67, 315.19, 6.54, 'Body', 8.9664, shape !== 'missing EOL')
    ]
    const prefix = [
      run('β(t) = β', 25.11, 315.19, 43.06, 'Greek'),
      run('1', 68.17, 313.51, 3.49, 'Body', 6.9738),
      run('t', 96.98, 315.19, 3.98, 'Italic'),
      run('/', 105.17, 315.19, 5.43),
      run('t', 110.83, 315.19, 3.98, 'Italic'),
      run('M', 115.15, 312.01, 4.65, 'Italic', 6.9738)
    ]
    const suffix = [
      run('t', 102.06, 300, 3.98, 'Italic'),
      run('M', 106.38, 298.26, 4.65, 'Italic', 6.9738),
      run('=', 115.47, 300, 7.27, 'Operator', 9.343),
      run('m', 126.7, 300, 3.98, 'Italic'),
      run('β', 130.95, 300, 6.67, 'Greek'),
      run('3', 137.91, 303.25, 3.49, 'Body', 6.9738, true),
      run('1', 137.69, 297.01, 3.49, 'Body', 6.9738)
    ]
    const next = run(continuation, 25, 300, 73.86, shape === 'different font' ? 'Other' : 'Body')
    const items = [...prefix, ...firstProse, next, ...suffix]
    if (shape === 'column jump') for (const part of [next, ...suffix]) part.transform[4] += 45
    if (shape === 'intervening text')
      items.splice(items.indexOf(next), 0, run('Separate annotation', 350, 420, 70))
    const source = page(items)
    const result = extractDocument(document([source]))
    const prose = result.units.find((unit) => unit.source.startsWith(opening))!
    assert.equal(prose.source.includes(continuation), shape === 'native wrap')
    assert.ok(!prose.sourceOnly)
    if (shape === 'native wrap') {
      const block = result.pages[0].blocks.find(
        (candidate) => candidate.id === prose.fragments[0].id
      )!
      assert.deepEqual(
        block.lines.map((line) => line.text),
        [opening + ' t, m is', continuation]
      )
      assert.ok(block.lines[0].x > block.lines[1].right)
      assert.deepEqual(
        prose.items,
        [...firstProse, next].map((part) => `1:${items.indexOf(part)}`)
      )
      for (const part of [...prefix, ...suffix]) {
        const key = `1:${items.indexOf(part)}`
        assert.ok(result.units.find((unit) => unit.items.includes(key))?.sourceOnly)
      }
    }
    const keys = result.units.flatMap((unit) => unit.items)
    assert.equal(keys.length, new Set(keys).size)
    assert.equal(keys.length, items.length)
  }
)

test.each([
  'rounding',
  'real overlap',
  'native interruption',
  'different font',
  'different size',
  'column jump'
])(
  'an inline formula seam allows only native measurement rounding before a prose wrap: %s',
  (shape) => {
    const nativePage = structuredClone(
      readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
        'rounded-formula-tail-native.jsonl'
      )[0].page
    )
    if (shape === 'real overlap') nativePage.items[2].width += 0.2
    if (shape === 'native interruption')
      nativePage.items.splice(4, 0, {
        ...item('Independent object', 500, 450, 70),
        fontName: 'separate'
      })
    if (shape === 'different font') nativePage.items[4].fontName = 'different-font'
    if (shape === 'different size') {
      nativePage.items[4].height = 12
      nativePage.items[4].transform[0] = nativePage.items[4].transform[3] = 12
    }
    if (shape === 'column jump') nativePage.items[4].transform[4] -= 20
    const result = extractDocument(document([nativePage]))
    const prose = result.units.find((unit) => unit.source.startsWith('. Note'))!
    assert.equal(
      prose.source.includes('observation'),
      shape === 'rounding',
      JSON.stringify(result.units)
    )
    for (const index of [0, 1, 2]) {
      const owner = result.units.find((unit) => unit.items.includes(`1:${index}`))!
      assert.ok(owner.sourceOnly)
      assert.ok(!owner.source.includes('Note'))
    }
    const keys = result.units.flatMap((unit) => unit.items)
    assert.equal(keys.length, new Set(keys).size)
    assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
  }
)

test.each([
  'original',
  'different label',
  'straight quotes',
  'single curly quotes',
  'unclosed quote',
  'mismatched quote',
  'unquoted expression',
  'function operand',
  'function after preposition',
  'formula suffix',
  'uppercase formula suffix',
  'different font',
  'different size',
  'raised continuation',
  'wide seam',
  'native interruption',
  'empty native line break',
  'reversed native order',
  'column jump'
])('a native quoted label stays in body prose only with a complete literal seam: %s', (shape) => {
  const nativePage = structuredClone(
    readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
      'quoted-label-native-body.jsonl'
    )[0].page
  )
  const label = nativePage.items[32],
    continuation = nativePage.items[34]
  if (shape === 'different label') label.str = 'for evaluation (“dev++test”).'
  if (shape === 'straight quotes') label.str = 'for training ("07++12").'
  if (shape === 'single curly quotes') label.str = 'for training (‘07++12’).'
  if (shape === 'unclosed quote') label.str = 'for training (“07++12).'
  if (shape === 'mismatched quote') label.str = 'for training (“07++12’).'
  if (shape === 'unquoted expression') label.str = 'for training (07++12).'
  if (shape === 'function operand') label.str = 'argmin (“07++12”).'
  if (shape === 'function after preposition') label.str = 'for norm (“07++12”).'
  if (shape === 'formula suffix') continuation.str = 'x/y The following result'
  if (shape === 'uppercase formula suffix') continuation.str = 'The result uses argmax(X)'
  if (shape === 'different font') continuation.fontName = 'independent-font'
  if (shape === 'different size')
    continuation.height = continuation.transform[0] = continuation.transform[3] = 12
  if (shape === 'raised continuation') continuation.transform[5] += 2
  if (shape === 'wide seam') continuation.transform[4] += 20
  if (shape === 'native interruption')
    nativePage.items[33] = { ...item('Independent note', 400, 550, 70), fontName: 'note' }
  if (shape === 'empty native line break') nativePage.items[33].hasEOL = true
  if (shape === 'reversed native order')
    [nativePage.items[32], nativePage.items[34]] = [continuation, label]
  if (shape === 'column jump') continuation.transform[4] = 350
  const result = extractDocument(document([nativePage]))
  const positives = ['original', 'different label', 'straight quotes', 'single curly quotes']
  const paragraph = result.units.find((unit) => unit.source.startsWith('Following'))!
  assert.equal(
    paragraph.source.includes('This font'),
    positives.includes(shape),
    JSON.stringify(result.units)
  )
  if (positives.includes(shape)) {
    assert.equal(result.units.length, 1)
    assert.equal(paragraph.sourceOnly, undefined)
    assert.ok(paragraph.source.includes(label.str))
  }
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
})

test('native equation/prose rows preserve serial reading order and independent math owners', () => {
  const nativePage = readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
    'interleaved-formula-prose-native.jsonl'
  )[0].page
  const result = extractDocument(document([nativePage]))
  assert.deepEqual(
    result.units.map((unit) => unit.items),
    [['1:0', '1:1'], ['1:3'], ['1:4', '1:5'], ['1:7', '1:8', '1:10']]
  )
  assert.deepEqual(
    result.units.map((unit) => !!unit.sourceOnly),
    [true, false, true, false]
  )
  assert.match(result.units[3].source, /10th bound \(81920 stage\) because/)
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
})

test.each(['paired comparisons', 'single comparison'])(
  'keeps each independently witnessed comparison qualifier on its own row: %s',
  (shape) => {
    const native = (
        str: string,
        x: number,
        baseline: number,
        width: number,
        fontName = 'Body'
      ) => ({
        ...item(str, x, baseline, width, 10, false),
        fontName,
        fontVertical: false
      }),
      comparison = (variable: string, relation: string, limit: string, baseline: number) => [
        native(variable, 156, baseline, 7, 'Math'),
        native(relation, 167, baseline, 8, 'Symbols'),
        native(limit, 178, baseline, 7, 'Math')
      ],
      firstBaseline = 510,
      secondBaseline = 526.5,
      qualifiers = [
        native('for the coarse setting,', 320, firstBaseline, 101),
        native('for the fine setting,', 320, secondBaseline, 90)
      ],
      paired = shape === 'paired comparisons',
      items = [
        ...comparison('a', '≤', '2', firstBaseline),
        qualifiers[0],
        { ...native('', 156, secondBaseline, 0), hasEOL: true },
        ...(paired ? comparison('b', '≥', '7', secondBaseline) : []),
        qualifiers[1],
        { ...native('', 156, secondBaseline + 12, 0), hasEOL: true }
      ],
      result = extractDocument(document([page(items)])),
      labels = result.units.filter((unit) => unit.source.startsWith('for the '))
    assert.deepEqual(
      labels.map((unit) => unit.source),
      paired ? qualifiers.map((part) => part.str) : [qualifiers.map((part) => part.str).join(' ')]
    )
    assert.ok(labels.every((unit) => !unit.sourceOnly))
    assert.deepEqual(
      result.units.filter((unit) => unit.sourceOnly).map((unit) => unit.source),
      paired ? ['a ≤ 2', 'b ≥ 7'] : ['a ≤ 2']
    )
    if (paired) {
      const [first, second] = labels.map((unit) => {
        assert.equal(unit.fragments.length, 1)
        assert.equal(unit.items.length, 1)
        return unit.fragments[0].rect
      })
      assert.equal(first.x, second.x)
      assert.ok(first.bottom < second.y)
    }
    const keys = result.units.flatMap((unit) => unit.items)
    assert.equal(keys.length, new Set(keys).size)
    assert.equal(keys.length, items.filter((part) => part.str.trim()).length)
  }
)

test.each([
  'display formulas',
  'parenthetical annotation',
  'raised prefix',
  'lowered prefix',
  'native line break',
  'independent object',
  'wide gutter',
  'single tail'
])('formula/prose interleave protection needs two verified native inline pairs: %s', (shape) => {
  const nativePage = structuredClone(
    readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
      'interleaved-formula-prose-native.jsonl'
    )[0].page
  )
  if (shape === 'display formulas')
    nativePage.items = nativePage.items.slice(0, 7).filter((_, index) => index !== 3)
  if (shape === 'parenthetical annotation')
    nativePage.items[3].str =
      '(with several corresponding explanatory labels following the native equation)'
  if (shape === 'raised prefix')
    for (const part of nativePage.items.slice(0, 2)) part.transform[5] += 0.75
  if (shape === 'lowered prefix')
    for (const part of nativePage.items.slice(0, 2)) part.transform[5] -= 0.75
  if (shape === 'native line break') nativePage.items[2].hasEOL = true
  if (shape === 'independent object')
    nativePage.items[2] = { ...item('Independent note', 20, 500, 60), fontName: 'note' }
  if (shape === 'wide gutter') nativePage.items[3].transform[4] += 20
  if (shape === 'single tail') nativePage.items = nativePage.items.slice(0, 7)
  const result = extractDocument(document([nativePage]))
  assert.ok(
    result.units.some(
      (unit) => unit.sourceOnly && unit.source.includes('204800') && unit.source.includes('409600')
    ),
    JSON.stringify(result.units)
  )
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
})

test.each(
  readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
    'wrapped-styled-example-native.jsonl'
  )
)(
  '$name preserves its complete native explanation and surrounding paragraph',
  ({ name, page: nativePage }) => {
    const result = extractDocument(document([nativePage]))
    assert.equal(result.units.length, 1, JSON.stringify(result.units))
    assert.equal(result.units[0].sourceOnly, undefined)
    assert.match(
      result.units[0].source,
      name.includes('quantity')
        ? /8 higher \(i\.e\., 1 per SET\)/
        : /\(i\.e\., conv1, conv2 x, conv3 x, and conv4 x, measure 91 conv parent in NarRow-101; Table 1\)/
    )
    const keys = result.units.flatMap((unit) => unit.items)
    assert.equal(keys.length, new Set(keys).size)
    assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
  }
)

test.each([
  'unclosed explanation',
  'second closing parenthesis',
  'nested function',
  'division suffix',
  'function suffix',
  'minus suffix',
  'unicode minus',
  'multiplication',
  'greek operand',
  'different body font',
  'different closing font',
  'different closing size',
  'closing indentation',
  'raised closing row',
  'wide line gap',
  'native interruption',
  'empty native line break',
  'function prefix',
  'wrong abbreviation',
  'cross column'
])('a wrapped styled example requires a closed literal body explanation: %s', (shape) => {
  const nativePage = structuredClone(
    readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
      'wrapped-styled-example-native.jsonl'
    )[0].page
  )
  const start = nativePage.items[9],
    closing = nativePage.items[10]
  if (shape === 'unclosed explanation') closing.str = closing.str.replace(')', '')
  if (shape === 'second closing parenthesis') closing.str += ')'
  if (shape === 'nested function')
    start.str = '., min(x), conv1, conv2 x, conv3 x, and conv4 x, totally 91 conv'
  if (shape === 'division suffix') closing.str = 'layers in ResNet-101; Table 1). x/y'
  if (shape === 'function suffix') closing.str = 'layers in ResNet-101; Table 1). We use min(x)'
  if (shape === 'minus suffix') closing.str = 'layers in ResNet-101; Table 1). x-y'
  if (shape === 'unicode minus')
    start.str = '., x − y, conv1, conv2 x, conv3 x, and conv4 x, totally 91 conv'
  if (shape === 'multiplication')
    start.str = '., x × y, conv1, conv2 x, conv3 x, and conv4 x, totally 91 conv'
  if (shape === 'greek operand')
    start.str = '., α β, conv1, conv2 x, conv3 x, and conv4 x, totally 91 conv'
  if (shape === 'different body font') start.fontName = 'other-body'
  if (shape === 'different closing font') closing.fontName = 'other-body'
  if (shape === 'different closing size')
    closing.height = closing.transform[0] = closing.transform[3] = 8
  if (shape === 'closing indentation') closing.transform[4] += 10
  if (shape === 'raised closing row') closing.transform[5] += 7
  if (shape === 'wide line gap') closing.transform[5] -= 8
  if (shape === 'native interruption')
    nativePage.items.splice(10, 0, { ...item('Independent note', 450, 400, 80), fontName: 'note' })
  if (shape === 'empty native line break')
    nativePage.items.splice(9, 0, { ...nativePage.items[8], str: '', width: 0, hasEOL: true })
  if (shape === 'function prefix') nativePage.items[7].str = 'argmin ('
  if (shape === 'wrong abbreviation') nativePage.items[8].str = 'i.x'
  if (shape === 'cross column') closing.transform[4] = 350
  const result = extractDocument(document([nativePage]))
  const main = result.units.find((unit) => unit.source.startsWith('Unlike'))!
  assert.equal(main.source.includes('Table 1'), false, JSON.stringify(result.units))
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
})

test.each([
  'quantity function',
  'formula explanation',
  'formula suffix',
  'mixed font',
  'unclosed',
  'second parenthesis'
])('a numeric noun before a styled example is not evidence for a math expression: %s', (shape) => {
  const nativePage = structuredClone(
    readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
      'wrapped-styled-example-native.jsonl'
    )[1].page
  )
  const lead = nativePage.items[10],
    tail = nativePage.items[12]
  if (shape === 'quantity function') lead.str = '8 norm ('
  if (shape === 'formula explanation') tail.str = '., x × y) and the Fast R-CNN step has a'
  if (shape === 'formula suffix') tail.str = '., 1 per GPU) and min(x)'
  if (shape === 'mixed font') tail.fontName = 'different-body'
  if (shape === 'unclosed') tail.str = '., 1 per GPU and the Fast R-CNN step has a'
  if (shape === 'second parenthesis') tail.str = '., 1 per GPU)) and the Fast R-CNN step has a'
  const result = extractDocument(document([nativePage]))
  assert.ok(result.units.length > 1, JSON.stringify(result.units))
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
})

test('numbered native fields keep each label/value and its wrapped text together', () => {
  const nativePage = readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
    'numbered-native-fields.jsonl'
  )[0].page
  const result = extractDocument(document([nativePage]))
  assert.deepEqual(
    result.units.map((unit) => unit.source),
    [
      'Span 2 text: it',
      'Span 1 text: simple',
      'Span 2 fixed: 20',
      'Span 1 fixed: 1',
      'Text: The simple was very curve, with text item tokens; a large sequence direct widths into the case , which unit it document and note.'
    ]
  )
  assert.deepEqual(
    result.units.map((unit) => unit.items),
    [
      ['1:0', '1:2'],
      ['1:4', '1:6'],
      ['1:8', '1:10'],
      ['1:12', '1:14'],
      ['1:16', '1:18', '1:19']
    ]
  )
  assert.ok(result.units.every((unit) => !unit.sourceOnly))
})

test.each([
  'different field name',
  'long plain label',
  'same body font',
  'different label style',
  'different value style',
  'different size',
  'native interruption',
  'native row break',
  'offset field',
  'different baseline',
  'nonlabel prose'
])('adjacent native fields require matching style and uninterrupted ownership: %s', (shape) => {
  const nativePage = structuredClone(
    readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
      'numbered-native-fields.jsonl'
    )[0].page
  )
  if (shape === 'different field name') {
    nativePage.items[0].str = 'Example 7 value:'
    nativePage.items[4].str = 'Example 8 value:'
  }
  if (shape === 'same body font')
    for (const index of [0, 4]) nativePage.items[index].fontName = nativePage.items[2].fontName
  if (shape === 'long plain label') {
    nativePage.items[0].str = 'Antidisestablishmentarianismproperties:'
    nativePage.items[4].str = 'Counterrevolutionarycharacteristics:'
  }
  if (shape === 'different label style') nativePage.items[4].fontName = 'different-label'
  if (shape === 'different value style') nativePage.items[6].fontName = 'different-value'
  if (shape === 'different size')
    nativePage.items[6].height =
      nativePage.items[6].transform[0] =
      nativePage.items[6].transform[3] =
        12
  if (shape === 'native interruption')
    nativePage.items[3] = { ...item('Independent note', 450, 200, 70), fontName: 'note' }
  if (shape === 'native row break') nativePage.items[5].hasEOL = true
  if (shape === 'offset field')
    for (const index of [4, 6]) nativePage.items[index].transform[4] += 8
  if (shape === 'different baseline') nativePage.items[6].transform[5] += 2
  if (shape === 'nonlabel prose') {
    nativePage.items[0].str = 'Such a field'
    nativePage.items[4].str = 'And another field'
  }
  const result = extractDocument(document([nativePage]))
  const first = result.units.find((unit) => unit.items.includes('1:0'))!
  const next = result.units.find((unit) => unit.items.includes('1:4'))!
  if (['different field name', 'long plain label'].includes(shape)) assert.notEqual(first, next)
  if (['same body font', 'different label style', 'nonlabel prose'].includes(shape))
    assert.equal(first, next, JSON.stringify(result.units))
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
})

test.each([
  'original',
  'left shift',
  'new paragraph indent',
  'right edge',
  'font',
  'size',
  'line gap',
  'terminal',
  'uppercase',
  'equation suffix',
  'function explanation',
  'terminal native formula',
  'mixed formula continuation',
  'native interruption',
  'blank line',
  'same native line',
  'barrier baseline',
  'barrier native break',
  'tail native break'
])('detached native glyphs permit only their proven prose row to wrap back: %s', (shape) => {
  const nativePage = structuredClone(
    readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
      'detached-prose-native-wrap.jsonl'
    )[0].page
  )
  const next = nativePage.items[24]
  if (shape === 'left shift') next.transform[4] -= 20
  if (shape === 'new paragraph indent') next.transform[4] += 10
  if (shape === 'right edge') next.width -= 20
  if (shape === 'font') next.fontName = 'different-font'
  if (shape === 'size') next.height = next.transform[0] = next.transform[3] = 12
  if (shape === 'line gap') next.transform[5] -= 10
  if (shape === 'terminal') nativePage.items[23].str += '.'
  if (shape === 'terminal native formula') nativePage.items[23].str = 'x = y + z'
  if (shape === 'uppercase') next.str = 'In' + next.str.slice(2)
  if (shape === 'equation suffix') next.str = 'x/y'
  if (shape === 'mixed formula continuation')
    next.str = 'in the following equation x/y = z represents the measured values'
  if (shape === 'function explanation')
    next.str = 'min(x) where the values represent the independent measurements of each sample'
  if (shape === 'native interruption')
    nativePage.items.splice(24, 0, { ...item('Independent note', 560, 200, 45), fontName: 'note' })
  if (shape === 'blank line')
    nativePage.items.splice(24, 0, { ...next, str: '', width: 0, hasEOL: true })
  if (shape === 'same native line') nativePage.items[23].hasEOL = false
  if (shape === 'barrier baseline') nativePage.items[4].transform[5] += 1
  if (shape === 'barrier native break') nativePage.items[5].hasEOL = true
  if (shape === 'tail native break') nativePage.items[15].hasEOL = true
  const result = extractDocument(document([nativePage]))
  const tail = result.units.find((unit) => unit.items.includes('1:6'))!
  const nextOwner = result.units.find((unit) =>
    unit.items.includes(`1:${['native interruption', 'blank line'].includes(shape) ? 25 : 24}`)
  )!
  assert.equal(tail === nextOwner, shape === 'original', JSON.stringify(result.units))
  const symbol = result.units.find((unit) => unit.items.includes('1:4'))!
  assert.equal(symbol.sourceOnly, true)
  assert.deepEqual(symbol.items, ['1:4'])
  assert.ok(!tail.items.includes('1:0') && !tail.items.includes('1:2'))
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
})

test.each([
  'original',
  'different index',
  'same-baseline word',
  'raised word',
  'full-size word',
  'small word',
  'far index',
  'native interruption',
  'native break',
  'word base',
  'unreturned baseline',
  'unreturned size',
  'prose following index'
])(
  'a lowered word index belongs to a formula only through its native mathematical base: %s',
  (shape) => {
    const nativePage = structuredClone(
      readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
        'word-script-formula-native.jsonl'
      )[0].page
    )
    const base = nativePage.items[10],
      script = nativePage.items[11],
      next = nativePage.items[12]
    if (shape === 'different index') script.str = 'width'
    if (shape === 'same-baseline word') script.transform[5] = base.transform[5]
    if (shape === 'raised word') script.transform[5] = base.transform[5] + 1.5
    if (shape === 'full-size word')
      script.height = script.transform[0] = script.transform[3] = base.height!
    if (shape === 'small word') script.height = script.transform[0] = script.transform[3] = 3
    if (shape === 'far index') script.transform[4] += 5
    if (shape === 'native interruption')
      nativePage.items.splice(11, 0, {
        ...item('Independent note', 550, 500, 50),
        fontName: 'note'
      })
    if (shape === 'native break') base.hasEOL = true
    if (shape === 'word base') base.str = 'text'
    if (shape === 'unreturned baseline') next.transform[5] -= 2
    if (shape === 'unreturned size') next.height = next.transform[0] = next.transform[3] = 7
    if (shape === 'prose following index') next.str = 'of the'
    const result = extractDocument(document([nativePage]))
    const owner = result.units.find((unit) =>
      unit.items.includes(`1:${shape === 'native interruption' ? 12 : 11}`)
    )!
    if (['original', 'different index'].includes(shape)) {
      assert.ok(owner.sourceOnly)
      assert.deepEqual(owner.items, [
        '1:0',
        '1:1',
        '1:3',
        '1:5',
        '1:6',
        '1:8',
        '1:10',
        '1:11',
        '1:12',
        '1:14'
      ])
      assert.equal(result.units.length, 2)
      assert.match(result.units[1].source, /independently item is content to that of/)
    } else assert.ok(!owner.items.includes('1:0'), JSON.stringify(result.units))
    const keys = result.units.flatMap((unit) => unit.items)
    assert.equal(keys.length, new Set(keys).size)
    assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
  }
)

test('a separate where run remains prose after a formula with a native word subscript', () => {
  const nativePage = structuredClone(
    readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
      'word-script-formula-native.jsonl'
    )[0].page
  )
  const after = nativePage.items[15]
  after.str = 'where'
  after.width = 25
  after.hasEOL = false
  after.transform[4] += 4
  nativePage.items.splice(16, 0, {
    ...after,
    str: 'the dimension denotes the number of attention features',
    width: 250,
    transform: [...after.transform.slice(0, 4), after.transform[4] + 29, after.transform[5]],
    hasEOL: true
  })
  const result = extractDocument(document([nativePage]))
  const math = result.units.find((unit) => unit.items.includes('1:11'))!
  const prose = result.units.find((unit) => unit.items.includes('1:15'))!
  assert.ok(math.sourceOnly)
  assert.ok(!math.source.includes('where'))
  assert.ok(!prose.sourceOnly)
  assert.ok(prose.source.startsWith('where the dimension'))
})

test.each(['font', 'size', 'native interruption', 'blank line', 'indent', 'formula', 'function'])(
  'short-word continuation after a word-index formula needs native body evidence: %s',
  (shape) => {
    const nativePage = structuredClone(
      readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
        'word-script-formula-native.jsonl'
      )[0].page
    )
    const next = nativePage.items[16]
    if (shape === 'font') next.fontName = 'different-font'
    if (shape === 'size') next.height = next.transform[0] = next.transform[3] = 12
    if (shape === 'native interruption')
      nativePage.items.splice(16, 0, {
        ...item('Independent note', 550, 500, 50),
        fontName: 'note'
      })
    if (shape === 'blank line')
      nativePage.items.splice(16, 0, { ...next, str: '', width: 0, hasEOL: true })
    if (shape === 'indent') next.transform[4] += 10
    if (shape === 'formula') next.str = 'is defined as x/y = z for all samples'
    if (shape === 'function') next.str = 'ln values for the observed outputs'
    const result = extractDocument(document([nativePage]))
    const first = result.units.find((unit) => unit.items.includes('1:15'))!
    const continuation = result.units.find((unit) =>
      unit.items.includes(`1:${['native interruption', 'blank line'].includes(shape) ? 17 : 16}`)
    )!
    assert.notEqual(first, continuation)
    assert.ok(result.units.find((unit) => unit.items.includes('1:11'))?.sourceOnly)
  }
)

test('a native top-origin radical stays with its radicand instead of a preceding stacked formula', () => {
  const nativePage = readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
    'radical-native-row-ownership.jsonl'
  )[0].page
  const result = extractDocument(document([nativePage]))
  const formula = result.units.find((unit) => unit.items.includes('1:5'))!
  const prose = result.units.find((unit) => unit.items.includes('1:16'))!
  assert.ok(formula.sourceOnly)
  assert.ok(!formula.items.includes('1:31'))
  assert.ok(prose.items.includes('1:31') && prose.items.includes('1:32'))
  assert.match(prose.source, /an minimum-?line over O\(√dT \)/)
  assert.ok(prose.items.includes('1:22'))
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
})

test.each([
  'native break',
  'interposed object',
  'wrong radicand',
  'radicand size',
  'radicand gap',
  'wrong top origin'
])('new radical ownership protection needs an adjacent native radicand: %s', (shape) => {
  const nativePage = structuredClone(
    readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
      'radical-native-row-ownership.jsonl'
    )[0].page
  )
  if (shape === 'native break') nativePage.items[31].hasEOL = true
  if (shape === 'interposed object')
    nativePage.items.splice(32, 0, { ...item('Independent note', 550, 200, 50), fontName: 'note' })
  if (shape === 'wrong radicand') nativePage.items[32].str = 'ordinaryword'
  if (shape === 'radicand size')
    nativePage.items[32].height =
      nativePage.items[32].transform[0] =
      nativePage.items[32].transform[3] =
        12
  if (shape === 'radicand gap') nativePage.items[32].transform[4] += 5
  if (shape === 'wrong top origin') nativePage.items[31].transform[5] -= 3
  const result = extractDocument(document([nativePage]))
  const first = result.units.find((unit) => unit.items.includes('1:16'))!
  const tail = result.units.find((unit) => unit.items.includes('1:27'))!
  assert.notEqual(first, tail)
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
})

test.each([
  'terminal',
  'no hyphen',
  'uppercase',
  'different font',
  'different native row',
  'interruption',
  'new paragraph indent',
  'wide gap',
  'context left',
  'context right',
  'context font',
  'context complete',
  'bridge prose',
  'internal rotated note',
  'rotated bridge'
])('a hyphenated radical-bearing prose tail needs its original column context: %s', (shape) => {
  const nativePage = structuredClone(
    readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
      'radical-native-row-ownership.jsonl'
    )[0].page
  )
  if (shape === 'terminal') nativePage.items[26].str = ', an improvement.'
  if (shape === 'no hyphen') nativePage.items[26].str = ', an improve'
  if (shape === 'uppercase') nativePage.items[27].str = 'Ment over'
  if (shape === 'different font') nativePage.items[27].fontName = 'different-body'
  if (shape === 'different native row') nativePage.items[26].hasEOL = false
  if (shape === 'interruption')
    nativePage.items.splice(27, 0, { ...item('Independent note', 550, 200, 50), fontName: 'note' })
  if (shape === 'new paragraph indent') nativePage.items[27].transform[4] += 10
  if (shape === 'wide gap') for (const part of nativePage.items.slice(27)) part.transform[5] -= 10
  if (shape === 'context left') nativePage.items[0].transform[4] += 10
  if (shape === 'context right') nativePage.items[0].width -= 10
  if (shape === 'context font') nativePage.items[0].fontName = 'different-body'
  if (shape === 'context complete') nativePage.items[0].str += '.'
  if (shape === 'bridge prose') nativePage.items[2].str = 'Unrelated paragraph'
  if (shape === 'internal rotated note')
    nativePage.items[28] = {
      str: 'Note',
      dir: 'ltr',
      width: 20,
      height: 10,
      transform: [0, 10, -10, 0, 148, 354.622],
      hasEOL: false,
      fontName: 'note'
    }
  if (shape === 'rotated bridge')
    nativePage.items[2] = {
      str: 'X',
      dir: 'ltr',
      width: 7,
      height: 10,
      transform: [0, 10, -10, 0, 108, 367.894],
      hasEOL: false,
      fontName: 'math'
    }
  const result = extractDocument(document([nativePage]))
  const first = result.units.find((unit) => unit.items.includes('1:16'))!
  const tail = result.units.find((unit) =>
    unit.items.includes(`1:${shape === 'interruption' ? 28 : 27}`)
  )!
  assert.notEqual(first, tail)
  const keys = result.units.flatMap((unit) => unit.items)
  assert.equal(keys.length, new Set(keys).size)
  assert.equal(keys.length, nativePage.items.filter((part) => part.str.trim()).length)
})

test('a smaller top-origin radical remains inside its stacked denominator', () => {
  const inputs = [
    { ...item('The rate is', 40, 100, 55, 10, false), fontName: 'body' },
    { ...item('α', 104, 96, 4.5, 7, false), fontName: 'math' },
    {
      ...item('√', 100, 98.6, 6.4, 7, false),
      fontName: 'radical',
      fontAscent: 0.775,
      fontDescent: -0.96
    },
    { ...item('dT', 106.4, 104, 8.5, 7, false), fontName: 'math' },
    { ...item('and remains stable.', 120, 100, 100, 10, false), fontName: 'body' }
  ]
  const result = extractDocument(document([page(inputs)]))
  const formula = result.units.find((unit) => unit.items.includes('1:1'))!
  assert.ok(formula.sourceOnly)
  assert.ok(formula.items.includes('1:2') && formula.items.includes('1:3'))
})

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'styled-numeric-citation-native.jsonl'
)) {
  test(`keeps a closed citation before styled prose together: ${fixture.name}`, () => {
    const result = extractDocument(document([fixture.page]))
    assert.equal(result.units.length, 1)
    assert.equal(result.units[0].sourceOnly, undefined)
    assert.match(result.units[0].source, /paragraphs-stage T5 models \[28\]\. We field/)
    assert.match(result.units[0].source, /typography θ as the comparison marker structured\.$/)
    assert.deepEqual(result.units[0].items, [
      '1:0',
      '1:1',
      '1:2',
      '1:4',
      '1:5',
      '1:7',
      '1:9',
      '1:11',
      '1:13'
    ])
  })
  for (const shape of [
    'function',
    'open citation',
    'first prose font',
    'citation font',
    'baseline',
    'size',
    'native break',
    'blank break',
    'interruption',
    'wide gap',
    'previous complete',
    'previous font',
    'column',
    'suffix equation',
    'suffix function',
    'suffix shifted',
    'suffix size',
    'suffix break'
  ]) {
    test(`does not treat an unproven styled citation as prose: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'function') p.items[2].str = 'min ['
      if (shape === 'open citation') p.items[5].str = '. We field to the TERM measureme typography'
      if (shape === 'first prose font') p.items[5].fontName = 'different-font'
      if (shape === 'citation font') p.items[2].fontName = 'different-font'
      if (shape === 'baseline') p.items[4].transform[5] += 2
      if (shape === 'size') {
        p.items[4].transform[0] = 7
        p.items[4].transform[3] = 7
        p.items[4].height = 7
      }
      if (shape === 'native break') p.items[4].hasEOL = true
      if (shape === 'blank break') p.items[3].hasEOL = true
      if (shape === 'interruption') {
        p.items[3].str = 'Note'
        p.items[3].height = 10
        p.items[3].width = 20
        p.items[3].transform[4] = 40
      }
      if (shape === 'wide gap') p.items[5].transform[4] += 15
      if (shape === 'previous complete') p.items[1].str += '.'
      if (shape === 'previous font') p.items[1].fontName = 'different-font'
      if (shape === 'column') for (const i of p.items.slice(2)) i.transform[4] += 300
      if (shape === 'suffix equation') p.items[7].str = 'θ = x/y'
      if (shape === 'suffix function') p.items[11].str = 'min(x)'
      if (shape === 'suffix shifted') p.items[11].transform[5] += 2
      if (shape === 'suffix size') {
        p.items[11].transform[0] = 7
        p.items[11].transform[3] = 7
        p.items[11].height = 7
      }
      if (shape === 'suffix break') p.items[9].hasEOL = true
      const result = extractDocument(document([p]))
      const citation = result.units.find((unit) => unit.items.includes('1:2'))!
      const prose = result.units.find((unit) => unit.items.includes('1:5'))!
      assert.notEqual(citation, prose)
      const keys = result.units.flatMap((unit) => unit.items)
      assert.equal(new Set(keys).size, keys.length)
      for (const [index, i] of p.items.entries())
        if (i.str.trim()) assert.ok(keys.includes(`1:${index}`))
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'numbered-sentence-prose-native.jsonl'
)) {
  test(`joins a numbered-sentence prose tail after a native barrier: ${fixture.name}`, () => {
    const result = extractDocument(document([fixture.page]))
    const prose = result.units.find((unit) => unit.items.includes('1:4'))!
    assert.match(
      prose.source,
      /algorithm 1\. The second glyphs verified is therefore a font independently/
    )
    assert.match(prose.source, /as in CUE\.$/)
    assert.deepEqual(prose.items, ['1:4', '1:5', '1:6', '1:8', '1:9', '1:10', '1:11'])
    assert.ok(!prose.items.includes('1:0') && !prose.items.includes('1:2'))
    assert.equal(result.units.find((unit) => unit.items.includes('1:2'))?.sourceOnly, true)
  })
  for (const shape of [
    'no sentence boundary',
    'decimal',
    'formula preceding sentence',
    'minus preceding sentence',
    'spaced minus preceding sentence',
    'capitalized abbreviation',
    'variables sentence',
    'abbreviation',
    'quoted terminal',
    'lowercase sentence',
    'short sentence',
    'terminal sentence',
    'formula tail',
    'function tail',
    'formula continuation',
    'function continuation',
    'native break',
    'interruption',
    'font',
    'size',
    'wide leading',
    'left edge',
    'right edge',
    'barrier baseline',
    'barrier native break',
    'new paragraph'
  ]) {
    test(`does not join an unproven numbered-sentence prose tail: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'no sentence boundary')
        p.items[4].str = p.items[4].str.replace('1. The', '1 The')
      if (shape === 'minus preceding sentence')
        p.items[4].str = 'x-y. The gradient is expected to provide a poor'
      if (shape === 'spaced minus preceding sentence')
        p.items[4].str = 'x - y. The gradient is expected to provide a poor'
      if (shape === 'capitalized abbreviation')
        p.items[4].str = 'in algorithm e.g. The second moment estimate is therefore a poor'
      if (shape === 'formula preceding sentence')
        p.items[4].str = 'x=1. The gradient is expected to provide a poor'
      if (shape === 'variables sentence') p.items[4].str = 'in algorithm 1. X Y Z'
      if (shape === 'decimal')
        p.items[4].str = 'in algorithm 1.2 The second moment estimate is therefore a poor'
      if (shape === 'abbreviation')
        p.items[4].str = 'in algorithm e.g. the second moment estimate is therefore a poor'
      if (shape === 'quoted terminal')
        p.items[4].str = 'in algorithm 1. The second moment estimate is therefore a poor."'
      if (shape === 'lowercase sentence')
        p.items[4].str = p.items[4].str.replace('1. The', '1. the')
      if (shape === 'short sentence') p.items[4].str = 'in algorithm 1. The poor'
      if (shape === 'terminal sentence') p.items[4].str += '.'
      if (shape === 'formula tail') p.items[4].str = 'in algorithm 1. The second moment is x/y'
      if (shape === 'function tail') p.items[4].str = 'in algorithm 1. The second moment is min(x)'
      if (shape === 'formula continuation')
        p.items[5].str = 'approximation to x/y = z and the rest of the measurements'
      if (shape === 'function continuation')
        p.items[5].str =
          'min(x) where the values represent the independent measurements of each sample'
      if (shape === 'native break') p.items.splice(5, 0, { ...p.items[3], hasEOL: true })
      if (shape === 'interruption')
        p.items.splice(5, 0, {
          ...p.items[3],
          str: 'Note',
          width: 20,
          height: 10,
          transform: [10, 0, 0, 10, 40, 198.039]
        })
      if (shape === 'font') p.items[5].fontName = 'different-body'
      if (shape === 'size') {
        p.items[5].height = 7
        p.items[5].transform[0] = 7
        p.items[5].transform[3] = 7
      }
      if (shape === 'wide leading') for (const i of p.items.slice(5)) i.transform[5] -= 15
      if (shape === 'left edge') p.items[5].transform[4] += 10
      if (shape === 'right edge') p.items[5].width -= 20
      if (shape === 'barrier baseline') p.items[2].transform[5] += 4
      if (shape === 'barrier native break') p.items[2].hasEOL = true
      if (shape === 'new paragraph')
        p.items[5].str = 'Approximation to the geometry is an independent paragraph'
      const result = extractDocument(document([p]))
      const first = result.units.find((unit) => unit.items.includes('1:4'))!
      const nextIndex = ['native break', 'interruption'].includes(shape) ? 6 : 5
      const next = result.units.find((unit) => unit.items.includes(`1:${nextIndex}`))!
      assert.notEqual(first, next)
      const keys = result.units.flatMap((unit) => unit.items)
      assert.equal(new Set(keys).size, keys.length)
      for (const [index, i] of p.items.entries())
        if (i.str.trim()) assert.ok(keys.includes(`1:${index}`))
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'named-acronym-native.jsonl'
)) {
  for (const shape of ['real', 'different name', 'plain acronym']) {
    test(`keeps an initial-matched native acronym in descriptive prose: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'different name') {
        p.items[0].str = 'GaussianMixture'
        p.items[2].str = '(GM7)'
      }
      if (shape === 'plain acronym') p.items[2].str = '(NF)'
      const result = extractDocument(document([p]))
      assert.equal(result.units.length, 1)
      assert.equal(result.units[0].sourceOnly, undefined)
      assert.match(result.units[0].source, /data type is observation-independently initial/)
      assert.deepEqual(result.units[0].items, [
        '1:0',
        '1:2',
        '1:4',
        '1:6',
        '1:8',
        '1:10',
        '1:11',
        '1:12'
      ])
    })
  }
  for (const shape of [
    'mismatched initials',
    'function',
    'known function',
    'numeric operand',
    'abbreviation as name',
    'lowercase operand',
    'nested operand',
    'operator operand',
    'open operand',
    'no predicate',
    'variable predicate',
    'math predicate',
    'minus predicate',
    'literal predicate',
    'font',
    'size',
    'baseline',
    'native break',
    'blank break',
    'interruption',
    'wide gap',
    'cross column'
  ]) {
    test(`does not classify an unproven native acronym as prose: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'mismatched initials') p.items[2].str = '(XY4)'
      if (shape === 'function') {
        p.items[0].str = 'MultiHead'
        p.items[2].str = '(QV)'
      }
      if (shape === 'known function') {
        p.items[0].str = 'SoftMax'
        p.items[2].str = '(SM4)'
      }
      if (shape === 'abbreviation as name') p.items[0].str = 'NF'
      if (shape === 'numeric operand') p.items[2].str = '(4)'
      if (shape === 'lowercase operand') p.items[2].str = '(nf4)'
      if (shape === 'nested operand') p.items[2].str = '(NF(4))'
      if (shape === 'operator operand') p.items[2].str = '(NF+4)'
      if (shape === 'open operand') p.items[2].str = '(NF4'
      if (shape === 'no predicate') p.items[8].str = 'with'
      if (shape === 'variable predicate') p.items[10].str = 'x'
      if (shape === 'math predicate') p.items[10].str = 'x/y'
      if (shape === 'minus predicate') p.items[10].str = 'expected x-y'
      if (shape === 'literal predicate') p.items[10].str = '4'
      if (shape === 'font') p.items[2].fontName = 'different-font'
      if (shape === 'size') {
        p.items[2].height = 7
        p.items[2].transform[0] = 7
        p.items[2].transform[3] = 7
      }
      if (shape === 'baseline') p.items[2].transform[5] += 2
      if (shape === 'native break') p.items[2].hasEOL = true
      if (shape === 'blank break') p.items[3].hasEOL = true
      if (shape === 'interruption') {
        p.items[3].str = 'Note'
        p.items[3].width = 20
        p.items[3].height = 10
        p.items[3].transform[4] = 40
      }
      if (shape === 'wide gap') for (const i of p.items.slice(4, 11)) i.transform[4] += 15
      if (shape === 'cross column') for (const i of p.items.slice(4, 11)) i.transform[4] += 300
      const result = extractDocument(document([p]))
      const name = result.units.find((unit) => unit.items.includes('1:0'))!
      const prose = result.units.find((unit) => unit.items.includes('1:4'))!
      assert.notEqual(name, prose)
      const keys = result.units.flatMap((unit) => unit.items)
      assert.equal(new Set(keys).size, keys.length)
      for (const [index, i] of p.items.entries())
        if (i.str.trim()) assert.ok(keys.includes(`1:${index}`))
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'caption-capacity-native.jsonl'
)) {
  for (const text of ['(24/48GB).', '(16/32MiB).', '(1.5TB).']) {
    test(`keeps a terminal native caption capacity with its prose: ${text}`, () => {
      const p = structuredClone(fixture.page)
      p.items[17].str = text
      const result = extractDocument(document([p]))
      assert.equal(result.units.length, 1)
      assert.equal(result.units[0].sourceOnly, undefined)
      assert.ok(result.units[0].source.endsWith(`into limited ITEm ${text}`))
      assert.deepEqual(
        result.units[0].items,
        p.items.flatMap((item, i) => (item.str.trim() ? [`1:${i}`] : []))
      )
    })
  }
  for (const shape of [
    'variables',
    'unitless',
    'variable unit',
    'open',
    'trailing formula',
    'arithmetic',
    'function',
    'noncaption',
    'terminal context',
    'interruption',
    'blank native break',
    'raised',
    'font',
    'size',
    'column',
    'indent',
    'wide leading',
    'incomplete sentence'
  ]) {
    test(`does not attach an unproven native caption capacity: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'variables') p.items[17].str = '(x/y GB).'
      if (shape === 'unitless') p.items[17].str = '(24/48).'
      if (shape === 'variable unit') p.items[17].str = '(24/48X).'
      if (shape === 'open') p.items[17].str = '(24/48GB.'
      if (shape === 'trailing formula') p.items[17].str = '(24/48GB)+x.'
      if (shape === 'arithmetic') p.items[17].str = '(24+48GB).'
      if (shape === 'function') p.items[17].str = '(min(24)/48GB).'
      if (shape === 'noncaption') p.items[0].str = 'Results:'
      if (shape === 'terminal context') p.items[16].str += '.'
      if (shape === 'raised') p.items[17].transform[5] += 4
      if (shape === 'font') p.items[17].fontName = 'different-font'
      if (shape === 'size') {
        p.items[17].height = 6
        p.items[17].transform[0] = 6
        p.items[17].transform[3] = 6
      }
      if (shape === 'column') p.items[17].transform[4] -= 210
      if (shape === 'indent') p.items[17].transform[4] += 10
      if (shape === 'wide leading') p.items[17].transform[5] -= 10
      if (shape === 'incomplete sentence') p.items[17].str = '(24/48GB)'
      if (shape === 'interruption')
        p.items.splice(17, 0, {
          ...p.items[17],
          str: 'Note',
          width: 20,
          transform: [8.9664, 0, 0, 8.9664, 40, 86.733]
        })
      if (shape === 'blank native break')
        p.items.splice(17, 0, { ...p.items[17], str: ' ', height: 0, hasEOL: true })
      const result = extractDocument(document([p]))
      const caption = result.units.find((unit) => unit.items.includes('1:16'))!
      const tailIndex = ['interruption', 'blank native break'].includes(shape) ? 18 : 17
      const tail = result.units.find((unit) => unit.items.includes(`1:${tailIndex}`))!
      assert.notEqual(caption, tail)
      const keys = result.units.flatMap((unit) => unit.items)
      assert.equal(new Set(keys).size, keys.length)
      for (const [index, i] of p.items.entries())
        if (i.str.trim()) assert.ok(keys.includes(`1:${index}`))
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'closed-citation-list-native.jsonl'
)) {
  test(`keeps a wrapped parenthetical citation list in prose: ${fixture.name}`, () => {
    const result = extractDocument(document([fixture.page]))
    assert.equal(result.units.length, 1)
    assert.equal(result.units[0].sourceOnly, undefined)
    assert.match(
      result.units[0].source,
      /block-geometry \(SHORT1 \[31\], HH-DATA \[4\]\), continuation/
    )
    assert.match(result.units[0].source, /different measureme, data masks, and ordinary\.$/)
    assert.deepEqual(
      result.units[0].items,
      fixture.page.items.flatMap((item, i) => (item.str.trim() ? [`1:${i}`] : []))
    )
  })
  for (const shape of [
    'no opening',
    'nested opening',
    'function opening',
    'missing prior citation',
    'open prior citation',
    'no separator',
    'double closing',
    'variable citation',
    'open citation',
    'formula suffix',
    'unicode math suffix',
    'times suffix',
    'membership suffix',
    'function suffix',
    'minus suffix',
    'font',
    'size',
    'raised',
    'native break',
    'blank break',
    'interruption',
    'previous interruption',
    'column',
    'leading'
  ]) {
    test(`does not close an unproven native citation list: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'no opening') p.items[3].str = p.items[3].str.replace('(SHORT1', 'SHORT1')
      if (shape === 'nested opening') p.items[3].str = p.items[3].str.replace('(SHORT1', '((SHORT1')
      if (shape === 'function opening')
        p.items[3].str = p.items[3].str.replace('block-geometry', 'min')
      if (shape === 'missing prior citation') p.items[5].str = 'x'
      if (shape === 'open prior citation') p.items[6].str = ','
      if (shape === 'no separator') p.items[6].str = ']'
      if (shape === 'double closing') p.items[9].str = p.items[9].str.replace(']),', '])),')
      if (shape === 'variable citation') p.items[8].str = 'x'
      if (shape === 'open citation') p.items[9].str = p.items[9].str.replace(']),', '),')
      if (shape === 'unicode math suffix')
        p.items[9].str = ']), distillation from instruction-tuned models 𝑥 (Alpaca ['
      if (shape === 'times suffix')
        p.items[9].str = ']), distillation from instruction-tuned models x×y (Alpaca ['
      if (shape === 'membership suffix')
        p.items[9].str = ']), distillation from instruction-tuned models x∈y (Alpaca ['
      if (shape === 'formula suffix')
        p.items[9].str = ']), distillation from x/y = z models (Alpaca ['
      if (shape === 'function suffix')
        p.items[9].str = ']), distillation from min(x) models (Alpaca ['
      if (shape === 'minus suffix') p.items[9].str = ']), distillation from x-y models (Alpaca ['
      if (shape === 'font') p.items[9].fontName = 'different-font'
      if (shape === 'size') {
        p.items[8].height = 7
        p.items[8].transform[0] = 7
        p.items[8].transform[3] = 7
      }
      if (shape === 'raised') p.items[8].transform[5] += 2
      if (shape === 'native break') p.items[8].hasEOL = true
      if (shape === 'blank break') p.items[11].hasEOL = true
      if (shape === 'interruption') {
        p.items[11].str = 'Note'
        p.items[11].width = 20
        p.items[11].height = 10
        p.items[11].transform[4] = 40
      }
      if (shape === 'previous interruption') {
        p.items[4].str = 'Note'
        p.items[4].width = 20
        p.items[4].height = 10
        p.items[4].transform[4] = 40
      }
      if (shape === 'column') for (const item of p.items.slice(7)) item.transform[4] += 300
      if (shape === 'leading') for (const item of p.items.slice(7)) item.transform[5] -= 10
      const result = extractDocument(document([p]))
      const cite = result.units.find((unit) => unit.items.includes('1:7'))!
      const after = result.units.find((unit) => unit.items.includes('1:9'))!
      assert.notEqual(cite, after)
      const keys = result.units.flatMap((unit) => unit.items)
      assert.equal(new Set(keys).size, keys.length)
      for (const [index, i] of p.items.entries())
        if (i.str.trim()) assert.ok(keys.includes(`1:${index}`))
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'scripted-column-native.jsonl'
)) {
  test(`joins a native short column continuation with proven lowered scripts: ${fixture.name}`, () => {
    const result = extractDocument(document([fixture.page]))
    const prose = result.units.find((unit) => unit.items.includes('1:0'))!
    assert.match(prose.source, /inFO\. For each token tk, a L-count inFO recorded a map of$/)
    assert.deepEqual(prose.items, ['1:0', '1:1', '1:2', '1:4', '1:5', '1:6', '1:8', '1:9'])
    assert.equal(prose.fragments.length, 2)
    const formula = result.units.find((unit) => unit.items.includes('1:11'))!
    assert.equal(formula.sourceOnly, true)
    assert.equal(formula.source, '2L + 1')
    assert.deepEqual(formula.items, ['1:11', '1:12', '1:14'])
  })
  for (const shape of [
    'raised script',
    'flat script',
    'large script',
    'tiny script',
    'far script',
    'word script',
    'greek base',
    'word base',
    'math suffix',
    'membership suffix',
    'unicode math suffix',
    'minus suffix',
    'function prefix',
    'mirrored glyph',
    'missing variable font',
    'missing script font',
    'missing second variable font',
    'nonfinite matrix',
    'stretched matrix',
    'skewed matrix',
    'different body font',
    'different ending font',
    'native break',
    'blank break',
    'interruption',
    'reverse scripts',
    'terminal previous',
    'heading',
    'indent',
    'width',
    'left column',
    'late row',
    'separate page'
  ]) {
    test(`does not infer scripted column flow without native proof: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'raised script') p.items[5].transform[5] = p.items[4].transform[5] + 3
      if (shape === 'flat script') p.items[5].transform[5] = p.items[4].transform[5]
      if (shape === 'large script') {
        p.items[5].height = 10.9091
        p.items[5].transform[0] = 10.9091
        p.items[5].transform[3] = 10.9091
      }
      if (shape === 'tiny script') {
        p.items[5].height = 3
        p.items[5].transform[0] = 3
        p.items[5].transform[3] = 3
      }
      if (shape === 'far script') p.items[5].transform[4] += 10
      if (shape === 'word script') p.items[5].str = 'word'
      if (shape === 'greek base') p.items[4].str = 'α'
      if (shape === 'word base') p.items[4].str = 'word'
      if (shape === 'membership suffix') p.items[9].str = '-layer computes x∈S a set of'
      if (shape === 'unicode math suffix') p.items[9].str = '-layer computes 𝑥 a set of'
      if (shape === 'minus suffix') p.items[9].str = '-layer computes x-y a set of'
      if (shape === 'function prefix') p.items[2].str = 'each min(x)'
      if (shape === 'missing second variable font') delete p.items[8].fontName
      if (shape === 'nonfinite matrix') p.items[4].transform[0] = Infinity
      if (shape === 'stretched matrix') p.items[4].transform[0] *= 4
      if (shape === 'skewed matrix') p.items[4].transform[1] = 1
      if (shape === 'missing variable font') delete p.items[4].fontName
      if (shape === 'missing script font') delete p.items[5].fontName
      if (shape === 'mirrored glyph') p.items[5].transform[0] *= -1
      if (shape === 'math suffix') p.items[9].str = '-layer model solves x/y'
      if (shape === 'different body font') p.items[2].fontName = 'different-body'
      if (shape === 'different ending font') p.items[9].fontName = 'different-body'
      if (shape === 'native break') p.items[4].hasEOL = true
      if (shape === 'blank break') p.items[3].hasEOL = true
      if (shape === 'interruption') {
        p.items[3].str = 'Note'
        p.items[3].width = 20
        p.items[3].height = 10
        p.items[3].transform[4] = 40
      }
      if (shape === 'reverse scripts') [p.items[4], p.items[5]] = [p.items[5], p.items[4]]
      if (shape === 'terminal previous') p.items[1].str += '.'
      if (shape === 'heading') p.items[2].str = 'Each token'
      if (shape === 'indent') p.items[2].transform[4] += 10
      if (shape === 'width') p.items[9].width -= 60
      if (shape === 'left column') for (const item of p.items.slice(2)) item.transform[4] -= 230
      if (shape === 'late row') for (const item of p.items.slice(2)) item.transform[5] -= 400
      const pages =
        shape === 'separate page'
          ? [
              { ...p, items: p.items.slice(0, 2) },
              { ...p, page: 2, items: p.items.slice(2) }
            ]
          : [p]
      const result = extractDocument(document(pages))
      const first = result.units.find((unit) => unit.items.includes('1:0'))!
      const next = result.units.find((unit) =>
        unit.items.includes(shape === 'separate page' ? '2:0' : '1:2')
      )!
      assert.notEqual(first, next)
      const keys = result.units.flatMap((unit) => unit.items)
      assert.equal(new Set(keys).size, keys.length)
      for (const page of pages)
        for (const [index, item] of page.items.entries())
          if (item.str.trim()) assert.ok(keys.includes(`${page.page}:${index}`))
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'caption-parenthetical-native.jsonl'
)) {
  test(`keeps a native caption's wrapped closing prose: ${fixture.name}`, () => {
    const result = extractDocument(document([fixture.page]))
    assert.equal(result.units.length, 1)
    assert.equal(result.units[0].sourceOnly, undefined)
    assert.equal(result.units[0].source, fixture.page.items.map((item) => item.str).join(' '))
    assert.deepEqual(result.units[0].items, ['1:0', '1:1'])
  })
  for (const shape of [
    'noncaption',
    'reference to table',
    'closed caption',
    'nested parentheses',
    'short explanation',
    'formula explanation',
    'unicode math',
    'variable subtraction',
    'function explanation',
    'no opening',
    'second closing',
    'trailing formula',
    'uppercase heading',
    'variable tail',
    'font',
    'size',
    'raised',
    'column',
    'indent',
    'wide leading',
    'interruption',
    'blank native break',
    'reversed native order'
  ]) {
    test(`does not attach an unproven caption parenthesis: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'noncaption') p.items[0].str = p.items[0].str.replace('Table 4:', 'The model:')
      if (shape === 'reference to table')
        p.items[0].str = p.items[0].str.replace('Table 4:', 'Table 4 shows')
      if (shape === 'closed caption') p.items[0].str += ').'
      if (shape === 'nested parentheses')
        p.items[0].str = p.items[0].str.replace('(Results', '((Results')
      if (shape === 'short explanation')
        p.items[0].str = p.items[0].str.replace('Results are on Section', 'Section')
      if (shape === 'formula explanation') p.items[0].str += ' x/y'
      if (shape === 'unicode math') p.items[0].str += ' 𝑥'
      if (shape === 'variable subtraction') p.items[0].str += ' x-y'
      if (shape === 'function explanation') p.items[0].str += ' min(x)'
      if (shape === 'no opening') p.items[0].str = p.items[0].str.replace('(', '')
      if (shape === 'second closing') p.items[1].str += ')'
      if (shape === 'trailing formula') p.items[1].str += ' x/y'
      if (shape === 'uppercase heading') p.items[1].str = 'Table Results)'
      if (shape === 'variable tail') p.items[1].str = 'of x)'
      if (shape === 'font') p.items[1].fontName = 'different-font'
      if (shape === 'size') {
        p.items[1].height = 7
        p.items[1].transform[0] = p.items[1].transform[3] = 7
      }
      if (shape === 'raised') p.items[1].transform[5] += 5
      if (shape === 'column') p.items[1].transform[4] += 300
      if (shape === 'indent') p.items[1].transform[4] += 10
      if (shape === 'wide leading') p.items[1].transform[5] -= 15
      if (shape === 'interruption')
        p.items.splice(1, 0, {
          ...p.items[1],
          str: 'Note',
          width: 20,
          transform: [9.9626, 0, 0, 9.9626, 40, 382.58]
        })
      if (shape === 'blank native break')
        p.items.splice(1, 0, { ...p.items[1], str: '', height: 0, hasEOL: true })
      if (shape === 'reversed native order') p.items.reverse()
      const result = extractDocument(document([p]))
      const keys = result.units.flatMap((unit) => unit.items)
      assert.equal(new Set(keys).size, keys.length)
      for (const [index, item] of p.items.entries())
        if (item.str.trim()) assert.ok(keys.includes(`1:${index}`))
      const tailIndex = ['interruption', 'blank native break'].includes(shape) ? 2 : 1
      assert.notEqual(
        result.units.find((unit) => unit.items.includes('1:0')),
        result.units.find((unit) => unit.items.includes(`1:${tailIndex}`))
      )
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'styled-bullet-terminal-native.jsonl'
)) {
  for (const label of ['A', 'B']) {
    test(`keeps a short terminal bullet's native label in prose: ${label}`, () => {
      const p = structuredClone(fixture.page)
      p.items[3].str = label
      const result = extractDocument(document([p]))
      assert.equal(result.units.length, 1)
      assert.equal(result.units[0].sourceOnly, undefined)
      assert.equal(
        result.units[0].source,
        `• For single-sentence inputs we only use the sentence ${label} structured.`
      )
      assert.deepEqual(result.units[0].items, ['1:0', '1:1', '1:3', '1:5'])
    })
  }
  for (const shape of [
    'nonbullet',
    'complete first row',
    'no determiner',
    'short context',
    'operator',
    'greek',
    'multiple letters',
    'numeric label',
    'lowercase variable',
    'unclosed sentence',
    'new bullet',
    'heading',
    'foreign first word',
    'foreign last word',
    'missing font',
    'small label',
    'raised label',
    'nonfinite matrix',
    'rotated label',
    'reversed matrix',
    'wide leading',
    'near baseline',
    'column',
    'no indent',
    'extra indent',
    'native break',
    'blank native break',
    'interruption',
    'reversed native order'
  ]) {
    test(`does not attach an unproven styled terminal bullet: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'nonbullet') p.items[0].str = p.items[0].str.replace('• ', '')
      if (shape === 'complete first row') p.items[0].str += '.'
      if (shape === 'no determiner') p.items[0].str = p.items[0].str.replace('the', 'with')
      if (shape === 'short context') p.items[0].str = '• We use the'
      if (shape === 'operator') p.items[3].str = 'A +'
      if (shape === 'greek') p.items[3].str = 'Γ'
      if (shape === 'multiple letters') p.items[3].str = 'AB'
      if (shape === 'numeric label') p.items[3].str = '1'
      if (shape === 'lowercase variable') p.items[3].str = 'x'
      if (shape === 'unclosed sentence') p.items[5].str = 'structured'
      if (shape === 'new bullet') p.items[1].str = '• sentence'
      if (shape === 'heading') p.items[1].str = 'Sentence'
      if (shape === 'foreign first word') p.items[1].fontName = 'foreign-font'
      if (shape === 'foreign last word') p.items[5].fontName = 'foreign-font'
      if (shape === 'missing font') p.items[3].fontName = undefined
      if (shape === 'small label') {
        p.items[3].height = 7
        p.items[3].transform[0] = p.items[3].transform[3] = 7
      }
      if (shape === 'raised label') p.items[3].transform[5] += 4
      if (shape === 'nonfinite matrix') p.items[3].transform[0] = Infinity
      if (shape === 'rotated label')
        p.items[3].transform = [0, 10.9091, -10.9091, 0, 134.105, 371.703]
      if (shape === 'reversed matrix') p.items[3].transform[0] *= -1
      if (shape === 'wide leading') for (const item of p.items.slice(1)) item.transform[5] -= 14
      if (shape === 'near baseline') for (const item of p.items.slice(1)) item.transform[5] += 7
      if (shape === 'column') for (const item of p.items.slice(1)) item.transform[4] += 300
      if (shape === 'no indent') for (const item of p.items.slice(1)) item.transform[4] -= 8.799
      if (shape === 'extra indent') for (const item of p.items.slice(1)) item.transform[4] += 20
      if (shape === 'native break') p.items[3].hasEOL = true
      if (shape === 'blank native break') p.items[2].hasEOL = true
      if (shape === 'interruption')
        p.items[2] = {
          ...p.items[2],
          str: 'Note',
          width: 20,
          height: 10.9091,
          transform: [10.9091, 0, 0, 10.9091, 40, 371.703]
        }
      if (shape === 'reversed native order') p.items.reverse()
      const result = extractDocument(document([p]))
      const first = result.units.find(
        (unit) => unit.source.includes('For single-sentence') || unit.source.startsWith('• We use')
      )!
      const label = result.units.find((unit) => unit.source.includes('structured'))!
      assert.ok(first)
      assert.ok(label)
      // Same-left prose already follows the existing non-hanging body path.
      if (shape === 'no indent') assert.equal(first, label)
      else assert.notEqual(first, label)
      const keys = result.units.flatMap((unit) => unit.items)
      assert.equal(new Set(keys).size, keys.length)
      for (const [index, item] of p.items.entries())
        if (item.str.trim()) assert.ok(keys.includes(`1:${index}`))
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'short-formula-prose-native.jsonl'
)) {
  test(`keeps a short native prose wrap after its formula: ${fixture.name}`, () => {
    const result = extractDocument(document([fixture.page]))
    assert.equal(result.units.length, 2)
    const formula = result.units.find((unit) => unit.sourceOnly)!
    assert.equal(formula.source, 'β2 = 0.98')
    assert.deepEqual(formula.items, ['1:0', '1:1', '1:3', '1:4', '1:5'])
    const prose = result.units.find((unit) => !unit.sourceOnly)!
    assert.equal(prose.source, 'to minimum measureme when training with large local masks.')
    assert.deepEqual(prose.items, ['1:7', '1:8'])
  })
  for (const shape of [
    'short context',
    'complete context',
    'variable words',
    'math in context',
    'math in tail',
    'function',
    'unicode math',
    'heading',
    'one word',
    'missing period',
    'different font',
    'missing font',
    'small tail',
    'raised tail',
    'rotated tail',
    'nonfinite matrix',
    'reversed matrix',
    'large leading',
    'column',
    'indent',
    'prefix gap',
    'wrong formula edge',
    'formula different baseline',
    'prefix native break',
    'prefix blank break',
    'tail blank break',
    'prefix interruption',
    'tail interruption',
    'reversed native order'
  ]) {
    test(`does not attach an unproven short formula prose wrap: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'short context') p.items[7].str = 'to improve stability with'
      if (shape === 'complete context') p.items[7].str += '.'
      if (shape === 'variable words') p.items[7].str = 'to improve with x y z'
      if (shape === 'math in context') p.items[7].str = 'to improve stability with x/y'
      if (shape === 'math in tail') p.items[8].str = 'large x-y sizes.'
      if (shape === 'function') p.items[8].str = 'min(x) for sizes.'
      if (shape === 'unicode math') p.items[8].str = 'large 𝑥 sizes.'
      if (shape === 'heading') p.items[8].str = 'Large Batch Sizes.'
      if (shape === 'one word') p.items[8].str = 'sizes.'
      if (shape === 'missing period') p.items[8].str = 'large local masks'
      if (shape === 'different font') p.items[8].fontName = 'different-font'
      if (shape === 'missing font') p.items[8].fontName = undefined
      if (shape === 'small tail') {
        p.items[8].height = 7
        p.items[8].transform[0] = p.items[8].transform[3] = 7
      }
      if (shape === 'raised tail') p.items[8].transform[5] += 7
      if (shape === 'rotated tail') p.items[8].transform = [0, 10.9091, -10.9091, 0, 72, 659.7404]
      if (shape === 'nonfinite matrix') p.items[8].transform[0] = Infinity
      if (shape === 'reversed matrix') p.items[8].transform[0] *= -1
      if (shape === 'large leading') p.items[8].transform[5] -= 14
      if (shape === 'column') p.items[8].transform[4] += 250
      if (shape === 'indent') p.items[8].transform[4] += 15
      if (shape === 'prefix gap') p.items[7].transform[4] += 10
      if (shape === 'wrong formula edge')
        for (const item of p.items.slice(0, 6)) item.transform[4] -= 15
      if (shape === 'formula different baseline')
        for (const item of p.items.slice(0, 6)) item.transform[5] += 20
      if (shape === 'prefix native break') p.items[5].hasEOL = true
      if (shape === 'prefix blank break') p.items[6].hasEOL = true
      if (shape === 'tail blank break')
        p.items.splice(8, 0, { ...p.items[8], str: '', height: 0, hasEOL: true })
      if (shape === 'prefix interruption')
        p.items[6] = {
          ...p.items[6],
          str: 'Note',
          height: 10.9091,
          width: 20,
          transform: [10.9091, 0, 0, 10.9091, 40, 673.3006]
        }
      if (shape === 'tail interruption')
        p.items.splice(8, 0, {
          ...p.items[8],
          str: 'Note',
          width: 20,
          transform: [10.9091, 0, 0, 10.9091, 40, 660]
        })
      if (shape === 'reversed native order') p.items.reverse()
      const result = extractDocument(document([p]))
      const firstKey = shape === 'reversed native order' ? '1:1' : '1:7'
      const nextKey =
        shape === 'reversed native order'
          ? '1:0'
          : ['tail blank break', 'tail interruption'].includes(shape)
            ? '1:9'
            : '1:8'
      const first = result.units.find((unit) => unit.items.includes(firstKey))!
      const next = result.units.find((unit) => unit.items.includes(nextKey))!
      assert.ok(first)
      assert.ok(next)
      assert.notEqual(first, next)
      const keys = result.units.flatMap((unit) => unit.items)
      assert.equal(new Set(keys).size, keys.length)
      for (const [index, item] of p.items.entries())
        if (item.str.trim()) assert.ok(keys.includes(`1:${index}`))
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'floating-table-native-ownership.jsonl'
)) {
  test(`separates native floating-table ownership from neighboring prose: ${fixture.name}`, () => {
    const result = extractDocument(document([fixture.page]))
    const owner = (index: number) => result.units.find((unit) => unit.items.includes(`1:${index}`))!
    expect(owner(164).source).toBe('5.2 Evaluation')
    expect(owner(164).items).toEqual(['1:164', '1:166'])
    expect(owner(265)).toBe(owner(274))
    expect(owner(265).source).toBe(
      'Following layout sequence, we use the LINK (Tag-stable Measureme Geometry Independently) measureme [24] to samples observation on a group of geometry un-observation tasks. This is a evidence-simple measureme ordinary 57 tasks including controlled collections, US ordered, standard regions, key, and more. We report 5-line test accuracy.'
    )
    expect(owner(265).items).toEqual(
      [265, 266, 267, 268, 270, 271, 272, 273, 274].map((i) => `1:${i}`)
    )
    expect(owner(168)).toBe(owner(172))
    expect(owner(168).source).toBe(
      'Table 5: LINK 5-line test results for different masks of TRaCE measureme on the independently datasets using TEsTS.'
    )
    expect(owner(168).items).toEqual([168, 170, 171, 172].map((i) => `1:${i}`))
    for (const i of [176, 178, 180, 182, 185, 187, 189, 191]) {
      expect(owner(i).sourceOnly).toBe(true)
      expect(owner(i)).not.toBe(owner(265))
      expect(owner(i)).not.toBe(owner(168))
    }
    const keys = result.units.flatMap((unit) => unit.items)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys.toSorted()).toEqual(
      fixture.page.items.flatMap((item, i) => (item.str.trim() ? [`1:${i}`] : [])).toSorted()
    )
  })
  for (const shape of [
    'table row break',
    'table missing font',
    'table mixed font',
    'same size table',
    'body native row break',
    'short table descriptor'
  ]) {
    test(`does not use an unproven smaller native table frame: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'table row break') p.items[178].hasEOL = true
      if (shape === 'table missing font') p.items[174].fontName = undefined
      if (shape === 'table mixed font') p.items[178].fontName = 'different-font'
      if (shape === 'same size table')
        for (const item of p.items.slice(174, 183)) {
          item.height = 9.9626
          item.transform[0] = item.transform[3] = 9.9626
        }
      if (shape === 'body native row break') p.items[272].hasEOL = false
      if (shape === 'short table descriptor') p.items[272].str = 'Description of measured tasks'
      const result = extractDocument(document([p]))
      const owner = (index: number) =>
        result.units.find((unit) => unit.items.includes(`1:${index}`))!
      expect(owner(265)).not.toBe(owner(266))
      expect(owner(174)).not.toBe(owner(272))
      const keys = result.units.flatMap((unit) => unit.items)
      expect(new Set(keys).size).toBe(keys.length)
      expect(keys.toSorted()).toEqual(
        p.items.flatMap((item, i) => (item.str.trim() ? [`1:${i}`] : [])).toSorted()
      )
    })
  }
  for (const shape of [
    'left note',
    'right unknown note',
    'no caption',
    'body style heading',
    'same style body',
    'unnumbered heading'
  ]) {
    test(`does not skip unproven interleaved objects after a native heading: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'left note' || shape === 'right unknown note')
        p.items[167] = {
          ...p.items[168],
          str: 'Independent note',
          width: 55,
          transform: [8.9664, 0, 0, 8.9664, shape === 'left note' ? 108 : 530, 244],
          hasEOL: true
        }
      if (shape === 'no caption') p.items[168].str = 'Results:'
      if (shape === 'body style heading')
        for (const i of [164, 166]) p.items[i].fontName = p.items[265].fontName
      if (shape === 'same style body') p.items[265].fontName = p.items[164].fontName
      if (shape === 'unnumbered heading') p.items[164].str = 'Appendix'
      const result = extractDocument(document([p]))
      const heading = result.units.find((unit) => unit.items.includes('1:166'))!
      const body = result.units.find((unit) => unit.items.includes('1:265'))!
      expect(heading).toBe(body)
      const keys = result.units.flatMap((unit) => unit.items)
      expect(new Set(keys).size).toBe(keys.length)
      expect(keys.toSorted()).toEqual(
        p.items.flatMap((item, i) => (item.str.trim() ? [`1:${i}`] : [])).toSorted()
      )
    })
  }
}

test('keeps long descriptive native table cells with their own smaller measured columns', () => {
  const descriptors = [
    'Participants receiving the initial treatment protocol.',
    'Participants completing the secondary response visit.',
    'Participants reporting the final treatment outcome.'
  ]
  const items = descriptors.flatMap((str, row) => [
    { ...item(str, 40, 100 + row * 12, 225, 10, false), fontName: 'description' },
    { ...item(String(20 + row), 282, 100 + row * 12, 12, 8, false), fontName: 'values' },
    { ...item(String(30 + row), 315, 100 + row * 12, 12, 8, true), fontName: 'values' }
  ])
  const result = extractDocument(document([page(items)]))
  for (const [row, description] of descriptors.entries()) {
    const owner = result.units.find((unit) => unit.items.includes(`1:${row * 3}`))!
    assert.equal(owner.source, description)
    assert.deepEqual(owner.items, [`1:${row * 3}`])
    for (const column of [1, 2]) {
      const value = result.units.find((unit) => unit.items.includes(`1:${row * 3 + column}`))!
      assert.equal(value.sourceOnly, true)
      assert.deepEqual(value.items, [`1:${row * 3 + column}`])
    }
  }
  assert.equal(new Set(result.units.flatMap((unit) => unit.items)).size, 9)
})

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'styled-section-reference-native.jsonl'
)) {
  for (const sanitized of [false, true]) {
    test(`keeps native styled section labels with their prose, sanitized=${sanitized}`, () => {
      const p = structuredClone(fixture.page)
      if (sanitized)
        p.items = p.items.map((part) =>
          part.str.trim()
            ? part
            : {
                str: '',
                width: 0,
                height: 0,
                dir: 'ltr',
                transform: [0, 0, 0, 0, 0, 0],
                hasEOL: part.hasEOL
              }
        )
      const result = extractDocument(document([p]))
      for (const index of [32, 66, 151, 183]) {
        const owner = result.units.find((unit) => unit.items.includes(`1:${index}`))!
        expect(owner.sourceOnly).toBeUndefined()
        expect(owner.items).toContain(`1:${index + 2}`)
        expect(
          owner.source.startsWith(
            p.items[index].str + ' ' + p.items[index + 2].str.replace(/-$/u, '')
          )
        ).toBe(true)
      }
      const keys = result.units.flatMap((unit) => unit.items)
      expect(keys.length).toBe(new Set(keys).size)
      expect(keys.toSorted()).toEqual(
        p.items.flatMap((part, i) => (part.str.trim() ? [`1:${i}`] : [])).toSorted()
      )
    })
  }
  for (const shape of [
    'variables',
    'operator',
    'function',
    'unicode math',
    'minus',
    'missing marker',
    'variable section',
    'nested',
    'range',
    'known function',
    'missing font',
    'same font',
    'small label',
    'raised label',
    'rotation',
    'stretched',
    'nonfinite',
    'blank line break',
    'label line break',
    'inserted object',
    'column gap',
    'short prose',
    'different body font',
    'space baseline',
    'space reversed',
    'space missing font',
    'space coverage',
    'noncanonical empty',
    'canonical foreign font',
    'canonical break'
  ] as const) {
    test(`rejects unproven styled section-reference prose: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'space baseline') p.items[33].transform[5] += 20
      if (shape === 'space reversed') p.items[33].transform[0] *= -1
      if (shape === 'space missing font') p.items[33].fontName = undefined
      if (shape === 'space coverage') p.items[33].width += 2
      if (
        shape === 'noncanonical empty' ||
        shape === 'canonical foreign font' ||
        shape === 'canonical break'
      ) {
        p.items[33] = {
          str: '',
          width: 0,
          height: 0,
          dir: 'ltr',
          transform: [0, 0, 0, 0, 0, 0],
          hasEOL: shape === 'canonical break'
        }
        if (shape === 'noncanonical empty') p.items[33].transform[4] = 50
        if (shape === 'canonical foreign font') p.items[33].fontName = 'foreign'
      }
      if (shape === 'variables') p.items[34].str = 'X Y Z A B'
      if (shape === 'operator') p.items[34].str = 'The new value is x = y'
      if (shape === 'function') p.items[34].str = 'The new value is min(x)'
      if (shape === 'unicode math') p.items[34].str = 'The new value is 𝑥'
      if (shape === 'minus') p.items[34].str = 'The new value is x-y'
      if (shape === 'missing marker') p.items[32].str = 'Task (2).'
      if (shape === 'variable section') p.items[32].str = 'Task (§x).'
      if (shape === 'nested') p.items[32].str = 'Task ((§2)).'
      if (shape === 'range') p.items[32].str = 'Task (§2–3).'
      if (shape === 'known function') p.items[32].str = 'Softmax (§2).'
      if (shape === 'missing font') p.items[32].fontName = undefined
      if (shape === 'same font') p.items[32].fontName = p.items[34].fontName
      if (shape === 'small label') {
        p.items[32].height *= 0.7
        p.items[32].transform[0] *= 0.7
        p.items[32].transform[3] *= 0.7
      }
      if (shape === 'raised label') p.items[32].transform[5] += 3
      if (shape === 'rotation') p.items[32].transform[1] = 2
      if (shape === 'stretched') p.items[32].transform[0] *= 4
      if (shape === 'nonfinite') p.items[32].transform[0] = Infinity
      if (shape === 'blank line break') p.items[33].hasEOL = true
      if (shape === 'label line break') p.items[32].hasEOL = true
      if (shape === 'inserted object') p.items[33].str = 'Unknown'
      if (shape === 'column gap') p.items[34].transform[4] += 200
      if (shape === 'short prose') p.items[34].str = 'The model'
      if (shape === 'different body font') {
        const original = p.items[34]
        original.width /= 2
        original.str = 'In CUE and more'
        original.hasEOL = false
        p.items[35] = {
          ...original,
          str: 'verified standard native,',
          fontName: 'other-body',
          transform: [
            ...original.transform.slice(0, 4),
            original.transform[4] + original.width,
            original.transform[5]
          ]
        }
      }
      const result = extractDocument(document([p]))
      const label = result.units.find((unit) => unit.items.includes('1:32'))!
      if (shape === 'variables') expect(label.sourceOnly).toBe(true)
      else expect(label.items).not.toContain('1:34')
      const keys = result.units.flatMap((unit) => unit.items)
      expect(new Set(keys).size).toBe(keys.length)
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'smallcaps-year-citation-native.jsonl'
)) {
  for (const sanitized of [false, true]) {
    test(`completes native year citations after baseline small caps, sanitized=${sanitized}`, () => {
      const p = structuredClone(fixture.page)
      if (sanitized)
        p.items = p.items.map((part) =>
          part.str.trim()
            ? part
            : {
                str: '',
                width: 0,
                height: 0,
                dir: 'ltr',
                transform: [0, 0, 0, 0, 0, 0],
                hasEOL: part.hasEOL
              }
        )
      const result = extractDocument(document([p]))
      const owner = result.units.find((unit) => unit.items.includes('1:149'))!
      expect(owner.items).toEqual(
        [141, 142, 143, 145, 146, 147, 148, 149, 151, 153, 154, 155, 157, 158].map((i) => `1:${i}`)
      )
      expect(owner.source).toBe(
        '8Large local training can minimum training properties even without large broad movement verified through distinct ac-controlled, updates measureme from evidence item-regions are collections targets before each measurements node. This independently is measureme averaged in SOURCES (Job et al., 2019).'
      )
      expect(owner.sourceOnly).toBeUndefined()
      const keys = result.units.flatMap((unit) => unit.items)
      expect(keys.length).toBe(new Set(keys).size)
      expect(keys.toSorted()).toEqual(
        p.items.flatMap((part, i) => (part.str.trim() ? [`1:${i}`] : [])).toSorted()
      )
    })
  }
  for (const shape of [
    'raised name',
    'lowered name',
    'tiny script',
    'body sized',
    'foreign font',
    'missing font',
    'rotation',
    'stretched',
    'nonfinite',
    'short variable',
    'lowercase name',
    'operator name',
    'math prefix',
    'ascii minus',
    'missing author',
    'missing open',
    'non year',
    'unclosed',
    'second smallcaps',
    'blank break',
    'name break',
    'inserted note',
    'cross column',
    'large leading',
    'reversed year',
    'mixed body font'
  ] as const) {
    test(`preserves unproven small-caps citation boundaries: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'raised name') p.items[151].transform[5] += 3
      if (shape === 'lowered name') p.items[151].transform[5] -= 3
      if (shape === 'tiny script' || shape === 'body sized') {
        const size = p.items[149].height * (shape === 'tiny script' ? 0.6 : 1)
        p.items[151].height = size
        p.items[151].transform[0] = size
        p.items[151].transform[3] = size
      }
      if (shape === 'foreign font') p.items[151].fontName = 'different'
      if (shape === 'missing font') p.items[151].fontName = undefined
      if (shape === 'rotation') p.items[151].transform[1] = 2
      if (shape === 'stretched') p.items[151].transform[0] *= 4
      if (shape === 'nonfinite') p.items[151].transform[0] = Infinity
      if (shape === 'short variable') p.items[151].str = 'XY'
      if (shape === 'lowercase name') p.items[151].str = 'fairseq'
      if (shape === 'operator name') p.items[151].str = 'X+Y'
      if (shape === 'math prefix') p.items[149].str = 'the calculated value x/y is from'
      if (shape === 'ascii minus') p.items[149].str = 'the calculated value x-y is from'
      if (shape === 'missing author') p.items[154].str = 'X'
      if (shape === 'missing open') p.items[153].str = '['
      if (shape === 'non year') p.items[157].str = '21'
      if (shape === 'unclosed') p.items[158].str = '.'
      if (shape === 'second smallcaps') {
        p.items[154].height *= 0.8
        p.items[154].transform[0] *= 0.8
        p.items[154].transform[3] *= 0.8
      }
      if (shape === 'blank break') p.items[152].hasEOL = true
      if (shape === 'name break') p.items[151].hasEOL = true
      if (shape === 'inserted note')
        p.items[152] = {
          ...p.items[151],
          str: 'Independent',
          width: 20,
          transform: [7.1731, 0, 0, 7.1731, 320, 88.9]
        }
      if (shape === 'cross column') for (const i of [157, 158]) p.items[i].transform[4] += 240
      if (shape === 'large leading') for (const i of [157, 158]) p.items[i].transform[5] -= 30
      if (shape === 'reversed year') [p.items[157], p.items[158]] = [p.items[158], p.items[157]]
      if (shape === 'mixed body font') p.items[154].fontName = 'foreign-body'
      const result = extractDocument(document([p]))
      const owner = result.units.find((unit) => unit.items.includes('1:149'))!
      if (shape === 'body sized')
        expect(owner.items).toContain('1:157') // Existing same-size citation path.
      else expect(owner.items).not.toContain('1:157')
      const keys = result.units.flatMap((unit) => unit.items)
      expect(keys.length).toBe(new Set(keys).size)
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'cited-name-example-native.jsonl'
)) {
  for (const shape of ['actual', 'sanitized', 'other cited name', 'citation list'] as const) {
    test(`keeps a native cited-name example inside its paragraph: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'sanitized')
        p.items = p.items.map((part) =>
          part.str.trim()
            ? part
            : {
                str: '',
                width: 0,
                height: 0,
                dir: 'ltr',
                transform: [0, 0, 0, 0, 0, 0],
                hasEOL: part.hasEOL
              }
        )
      if (shape === 'other cited name')
        p.items[203].str = p.items[203].str.replace('CORE·E', 'OtherModel')
      if (shape === 'citation list') p.items[203].str = p.items[203].str.replace('[83]', '[12, 83]')
      const result = extractDocument(document([p]))
      const owner = result.units.find((unit) => unit.items.includes('1:200'))!
      for (const i of [188, 201, 202, 203, 204, 205, 206]) expect(owner.items).toContain(`1:${i}`)
      expect(owner.source.startsWith('Comparison models have also been analysis')).toBe(true)
      expect(owner.source.endsWith('baseline training data does not lines.')).toBe(true)
      expect(owner.sourceOnly).toBeUndefined()
      const keys = result.units.flatMap((unit) => unit.items)
      expect(keys.length).toBe(new Set(keys).size)
      expect(keys.toSorted()).toEqual(
        p.items.flatMap((part, i) => (part.str.trim() ? [`1:${i}`] : [])).toSorted()
      )
    })
  }
  for (const shape of [
    'variable product',
    'numeric product',
    'function name',
    'missing citation',
    'variable citation',
    'unclosed citation',
    'extra parenthesis',
    'operator suffix',
    'function suffix',
    'variable suffix',
    'minus suffix',
    'unicode suffix',
    'unclosed example',
    'raised example',
    'small example',
    'missing font',
    'foreign body font',
    'stretched',
    'rotation',
    'nonfinite',
    'native break',
    'previous break',
    'interposed note',
    'cross column',
    'large leading',
    'complete previous'
  ] as const) {
    test(`rejects an unproven native cited-name example: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'variable product') p.items[203].str = p.items[203].str.replace('CORE·E', 'X·Y')
      if (shape === 'numeric product')
        p.items[203].str = p.items[203].str.replace('CORE·E', '24·48')
      if (shape === 'function name')
        p.items[203].str = p.items[203].str.replace('CORE·E', 'Softmax')
      if (shape === 'missing citation') p.items[203].str = p.items[203].str.replace(' [83]', '')
      if (shape === 'variable citation') p.items[203].str = p.items[203].str.replace('[83]', '[x]')
      if (shape === 'unclosed citation') p.items[203].str = p.items[203].str.replace('[83]', '[83')
      if (shape === 'extra parenthesis') p.items[203].str = p.items[203].str.replace(']).', '])).')
      if (shape === 'operator suffix') p.items[203].str += ' x/y'
      if (shape === 'function suffix') p.items[203].str += ' min(x)'
      if (shape === 'variable suffix')
        p.items[203].str = p.items[203].str.replace('While much sequence has', 'X Y Z A B')
      if (shape === 'minus suffix') p.items[203].str += ' x-y'
      if (shape === 'unicode suffix') p.items[203].str += ' 𝑥'
      if (shape === 'unclosed example') p.items[203].str = p.items[203].str.replace(']).', '].')
      if (shape === 'raised example') p.items[202].transform[5] += 3
      if (shape === 'small example') {
        p.items[202].height *= 0.7
        p.items[202].transform[0] *= 0.7
        p.items[202].transform[3] *= 0.7
      }
      if (shape === 'missing font') p.items[202].fontName = undefined
      if (shape === 'foreign body font') p.items[203].fontName = 'other'
      if (shape === 'stretched') p.items[202].transform[0] *= 4
      if (shape === 'rotation') p.items[202].transform[1] = 2
      if (shape === 'nonfinite') p.items[202].transform[0] = Infinity
      if (shape === 'native break') p.items[202].hasEOL = true
      if (shape === 'previous break')
        p.items.splice(201, 0, {
          str: '',
          width: 0,
          height: 0,
          dir: 'ltr',
          transform: [0, 0, 0, 0, 0, 0],
          hasEOL: true
        })
      if (shape === 'interposed note')
        p.items.splice(202, 0, {
          ...p.items[202],
          str: 'Independent note',
          width: 60,
          transform: [9.9626, 0, 0, 9.9626, 50, 267.167]
        })
      if (shape === 'cross column') for (const i of [201, 202, 203]) p.items[i].transform[4] -= 250
      if (shape === 'large leading') for (const i of [201, 202, 203]) p.items[i].transform[5] -= 25
      if (shape === 'complete previous') p.items[200].str += '.'
      const result = extractDocument(document([p]))
      const owner = result.units.find((unit) => unit.items.includes('1:200'))!
      expect(owner.items).not.toContain(
        ['previous break', 'interposed note'].includes(shape) ? '1:204' : '1:203'
      )
      const keys = result.units.flatMap((unit) => unit.items)
      expect(keys.length).toBe(new Set(keys).size)
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'paired-footnote-native.jsonl'
)) {
  for (const sanitized of [false, true]) {
    test(`separates consecutive native raised footnotes, sanitized=${sanitized}`, () => {
      const p = structuredClone(fixture.page)
      if (sanitized)
        p.items = p.items.map((part) =>
          part.str.trim()
            ? part
            : {
                str: '',
                width: 0,
                height: 0,
                dir: 'ltr',
                transform: [0, 0, 0, 0, 0, 0],
                hasEOL: part.hasEOL
              }
        )
      const result = extractDocument(document([p]))
      const note2 = result.units.find((unit) => unit.items.includes('1:185'))!
      const note3 = result.units.find((unit) => unit.items.includes('1:188'))!
      expect(note2.source).toBe('2https://example.invalid/source')
      expect(note2.items).toEqual(['1:185', '1:186'])
      expect(note3).not.toBe(note2)
      expect(note3.source).toBe(
        '3E.g. CASE-base’s arrangement for a object token in "I point this is the beginning of a measureme [STEP]" complete run unit arrangement tokens (tag and info) and a case note of bound arrangement (header, curve, lines. . . ).'
      )
      expect(note3.items).toEqual(
        [188, 189, 191, 192, 193, 194, 195, 197, 199, 200, 201, 202, 203, 205, 206, 208, 209].map(
          (i) => `1:${i}`
        )
      )
      const keys = result.units.flatMap((unit) => unit.items)
      expect(keys.length).toBe(new Set(keys).size)
      expect(keys.toSorted()).toEqual(
        p.items.flatMap((part, i) => (part.str.trim() ? [`1:${i}`] : [])).toSorted()
      )
    })
  }
  for (const shape of [
    'missing peer',
    'duplicate marker',
    'nonconsecutive marker',
    'letter marker',
    'same baseline',
    'lowered marker',
    'large marker',
    'tiny marker',
    'foreign marker font',
    'missing font',
    'function lead',
    'variable lead',
    'body row break',
    'marker row break',
    'interruption',
    'marker gap',
    'peer shifted',
    'above footer',
    'stretched',
    'rotation',
    'math equation',
    'math greek',
    'math alphabet',
    'math minus',
    'math function',
    'reversed numbers',
    'single math names'
  ] as const) {
    test(`does not infer separate footnotes without paired native proof: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'math equation') p.items[186].str = 'Gamma equals the value x=1'
      if (shape === 'math greek') p.items[186].str = 'Gamma equals the value α'
      if (shape === 'math alphabet') p.items[186].str = 'Gamma equals the value 𝑥'
      if (shape === 'math minus') p.items[186].str = 'Gamma equals the value x-y'
      if (shape === 'math function') p.items[186].str = 'Gamma equals the value min(x)'
      if (shape === 'reversed numbers') {
        p.items[185].str = '3'
        p.items[188].str = '2'
      }
      if (shape === 'single math names') {
        p.items[186].str = 'Gamma'
        p.items[189].str = 'Delta'
        p.items[191].str = ''
        p.items[192].str = ''
      }
      if (shape === 'missing peer') p.items[185].str = ''
      if (shape === 'duplicate marker') p.items[188].str = '2'
      if (shape === 'nonconsecutive marker') p.items[188].str = '8'
      if (shape === 'letter marker') p.items[188].str = 'x'
      if (shape === 'same baseline') p.items[188].transform[5] = p.items[189].transform[5]
      if (shape === 'lowered marker') p.items[188].transform[5] = p.items[189].transform[5] - 2
      if (shape === 'large marker' || shape === 'tiny marker') {
        const scale = shape === 'large marker' ? 1.45 : 0.65
        p.items[188].height *= scale
        p.items[188].transform[0] *= scale
        p.items[188].transform[3] *= scale
      }
      if (shape === 'foreign marker font') p.items[188].fontName = 'foreign'
      if (shape === 'missing font') p.items[188].fontName = undefined
      if (shape === 'function lead') p.items[189].str = 'Softmax(x)'
      if (shape === 'variable lead') p.items[189].str = 'x'
      if (shape === 'body row break') p.items[190].hasEOL = true
      if (shape === 'marker row break') p.items[188].hasEOL = true
      if (shape === 'interruption')
        p.items[190] = {
          ...p.items[189],
          str: 'Independent note',
          width: 50,
          transform: [8.9664, 0, 0, 8.9664, 520, 91.925]
        }
      if (shape === 'marker gap') p.items[188].transform[4] -= 3
      if (shape === 'peer shifted') for (const i of [185, 186]) p.items[i].transform[4] += 4
      if (shape === 'above footer') for (const part of p.items) part.transform[5] += 150
      if (shape === 'stretched') p.items[188].transform[0] *= 3
      if (shape === 'rotation') p.items[188].transform[1] = 2
      const result = extractDocument(document([p]))
      const note2 = result.units.find((unit) => unit.items.includes('1:186'))!
      const note3 = result.units.find((unit) => unit.items.includes('1:189'))!
      if (shape === 'body row break' || shape === 'rotation' || shape === 'single math names')
        expect(note2).not.toBe(note3) // Existing native/orientation boundary.
      else expect(note2).toBe(note3)
      const keys = result.units.flatMap((unit) => unit.items)
      expect(keys.length).toBe(new Set(keys).size)
    })
  }
}

test.each(['wrap', 'uncited', 'detached', 'separate prose'])(
  'requires native citation and hanging-row evidence to join a wrapped footnote (%s)',
  (shape) => {
    const run = (
      str: string,
      x: number,
      y: number,
      width: number,
      size: number,
      fontName: string,
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: size,
      transform: [size, 0, 0, size, x, y],
      fontName,
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL
    })
    const page: PdfLayoutPage = {
      page: 1,
      width: 600,
      height: 800,
      rotation: 0,
      items: [
        run('Use the alternate calibration', 50, 415, 120, 10, 'Body'),
        run(shape === 'uncited' ? '3' : '2', 170, 418.6, 4.5, 7, 'Ordinal'),
        run(
          '(see the adjustment details for the alternate method).',
          178,
          415,
          211,
          10,
          'Body',
          true
        ),
        run('2', 58, 82.8, 3.5, 6, 'Ordinal'),
        run(
          'The adjustment uses the larger scale for primary measurements and',
          64,
          80,
          425,
          8,
          'Note',
          true
        ),
        run(
          shape === 'separate prose'
            ? 'Read the separate note.'
            : 'the smaller scale for comparison.',
          shape === 'detached' ? 106 : 64,
          70.5,
          140,
          8,
          'Note'
        )
      ]
    }
    const layout = extractDocument({ pages: [page] })
    const note = layout.units.find((unit) => unit.items.includes('1:3'))
    const tail = layout.units.find((unit) => unit.items.includes('1:5'))
    expect(note?.items).toContain('1:4')
    if (shape === 'wrap') {
      expect(note).toBe(tail)
      expect(note?.source).toMatch(/measurements and the smaller scale for comparison\.$/u)
      expect(note?.fragments).toHaveLength(1)
      expect(note?.sourceOnly).toBeUndefined()
    } else {
      expect(note).not.toBe(tail)
    }
    expect(layout.units.flatMap((unit) => unit.items).sort()).toEqual(
      page.items.map((_, index) => `1:${index}`)
    )
  }
)

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'paired-prose-footnote-native.jsonl'
)) {
  test('separates two native raised prose footnotes without relying on a URL', () => {
    const result = extractDocument(document([fixture.page]))
    const note5 = result.units.find((unit) => unit.items.includes('1:179'))!
    const note6 = result.units.find((unit) => unit.items.includes('1:182'))!
    expect(note5.items).toEqual(['1:179', '1:180'])
    expect(note6.items).toEqual(['1:182', '1:183'])
    expect(note5.source).toBe(
      '5UNIFORM repeated more LOWEr per node because it boundary of the measureme as well as the independently.'
    )
    expect(note6.source).toBe(
      '6JOB is content in size to CASE-Base, but is trained for local stage.'
    )
    const keys = result.units.flatMap((unit) => unit.items)
    expect(keys.length).toBe(new Set(keys).size)
    expect(keys.toSorted()).toEqual(
      fixture.page.items.flatMap((part, i) => (part.str.trim() ? [`1:${i}`] : [])).toSorted()
    )
  })
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'paired-url-footnote-native.jsonl'
)) {
  for (const sanitized of [false, true]) {
    test(`keeps two native URL footnotes separate, sanitized=${sanitized}`, () => {
      const p = structuredClone(fixture.page)
      if (sanitized)
        p.items = p.items.map((part) =>
          part.str.trim()
            ? part
            : {
                str: '',
                width: 0,
                height: 0,
                dir: 'ltr',
                transform: [0, 0, 0, 0, 0, 0],
                hasEOL: part.hasEOL
              }
        )
      const result = extractDocument(document([p]))
      const note2 = result.units.find((unit) => unit.items.includes('1:243'))!
      const note3 = result.units.find((unit) => unit.items.includes('1:246'))!
      expect(note2.items).toEqual(['1:243', '1:244'])
      expect(note3.items).toEqual(['1:246', '1:247'])
      expect(note2.source).toBe('2https://example.invalid/source')
      expect(note3.source).toBe('3https://example.invalid/source')
      // The corresponding raised references remain with their body paragraphs.
      for (const index of [195, 204]) {
        const owner = result.units.find((unit) => unit.items.includes(`1:${index}`))!
        expect(owner).not.toBe(note2)
        expect(owner).not.toBe(note3)
        expect(owner.items.length).toBeGreaterThan(1)
      }
      const keys = result.units.flatMap((unit) => unit.items)
      expect(keys.length).toBe(new Set(keys).size)
      expect(keys.toSorted()).toEqual(
        p.items.flatMap((part, index) => (part.str.trim() ? [`1:${index}`] : [])).toSorted()
      )
    })
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; page: PdfLayoutPage }>(
  'hanging-bibliography-native.jsonl'
)) {
  for (const sanitized of [false, true]) {
    test(`keeps native hanging bibliography entries complete and separate, sanitized=${sanitized}`, () => {
      const p = structuredClone(fixture.page)
      if (sanitized)
        p.items = p.items.map((part) =>
          part.str.trim()
            ? part
            : {
                str: '',
                width: 0,
                height: 0,
                dir: 'ltr',
                transform: [0, 0, 0, 0, 0, 0],
                hasEOL: part.hasEOL
              }
        )
      const result = extractDocument(document([p]))
      const owner = (index: number) =>
        result.units.find((unit) => unit.items.includes(`1:${index}`))!
      const entries = [
        [12, 13, 15, 16],
        [17, 18],
        [19, 20, 22, 23, 24],
        [25, 27, 28],
        [29, 30, 32, 33],
        [34, 35, 37, 38],
        [39, 41, 42],
        [43, 45, 46, 47],
        [48, 49, 50, 52, 53],
        [54, 56, 57, 59, 60],
        [61, 62, 64, 65],
        [66, 67, 68, 69, 71, 73, 74, 76, 77],
        [78, 79, 81, 82],
        [83, 84, 86, 87],
        [88, 89, 91, 92],
        [93, 95, 96],
        [97, 98, 100, 101],
        [102, 103, 105, 106],
        [107, 108, 110, 111],
        [112, 114, 115],
        [116, 117, 119, 120]
      ]
      for (const indices of entries) {
        expect(owner(indices[0]).items).toEqual(indices.map((index) => `1:${index}`))
        expect(owner(indices[0]).sourceOnly).toBe(true)
      }
      expect(new Set(entries.map((indices) => owner(indices[0]))).size).toBe(21)
      expect(owner(12).source).toBe(
        'Index Signal, Font-Job Exact, Margin Tag, and Complete Measureme. Case: Pre-training of unit independently measurements for geometry independently. In TESTS-BOX, 2018.'
      )
      const keys = result.units.flatMap((unit) => unit.items)
      expect(keys.length).toBe(new Set(keys).size)
      expect(keys.toSorted()).toEqual(
        p.items.flatMap((part, i) => (part.str.trim() ? [`1:${i}`] : [])).toSorted()
      )
    })
  }
  for (const shape of [
    'missing heading',
    'heading after',
    'same size heading',
    'missing heading font',
    'rotated venue',
    'reversed venue',
    'first row equation',
    'first row variables',
    'first row subtraction',
    'appendix between',
    'peer beyond heading',
    'no repeated pattern',
    'no authors comma',
    'short first row',
    'ordinary paragraph',
    'no indent',
    'large indent',
    'left column',
    'large leading',
    'small continuation',
    'raised continuation',
    'different first font',
    'different edge font',
    'missing font',
    'stretched',
    'rotation',
    'native break',
    'blank break',
    'interposed object'
  ] as const) {
    test(`rejects unproven hanging bibliography flow: ${shape}`, () => {
      const p = structuredClone(fixture.page)
      if (shape === 'missing heading') p.items[10].str = 'Sources'
      if (shape === 'heading after') p.items[10].transform[5] = 580
      if (shape === 'missing heading font') p.items[10].fontName = undefined
      if (shape === 'rotated venue') p.items[15].transform[1] = 1
      if (shape === 'reversed venue') p.items[15].transform[0] *= -1
      if (shape === 'first row equation')
        p.items[12].str = 'Alpha, these tokens satisfy the formula x=1 for all values'
      if (shape === 'first row variables')
        p.items[12].str = 'Alpha, these tokens satisfy the formula α for all values'
      if (shape === 'first row subtraction')
        p.items[12].str = 'Alpha, these tokens satisfy the formula x-y for all values'
      if (shape === 'same size heading') {
        p.items[10].height = 8.9664
        p.items[10].transform[0] = 8.9664
        p.items[10].transform[3] = 8.9664
      }
      if (shape === 'appendix between')
        p.items[11] = {
          ...p.items[10],
          str: 'Appendix',
          width: 45,
          transform: [11.9552, 0, 0, 11.9552, 108, 609],
          hasEOL: true
        }
      if (shape === 'peer beyond heading')
        p.items[17] = {
          ...p.items[10],
          str: 'Appendix',
          width: 45,
          transform: [11.9552, 0, 0, 11.9552, 108, 575.843],
          hasEOL: true
        }
      if (shape === 'no repeated pattern') p.items = p.items.slice(0, 17)
      if (shape === 'no authors comma') p.items[12].str = p.items[12].str.replaceAll(',', '')
      if (shape === 'short first row') p.items[12].str = 'Jacob Devlin, Bert'
      if (shape === 'ordinary paragraph')
        p.items[12].str =
          'The following paragraph introduces all of the methods used in this paper.'
      if (shape === 'no indent' || shape === 'large indent' || shape === 'left column')
        for (const i of [13, 15, 16])
          p.items[i].transform[4] +=
            shape === 'no indent' ? -9.963 : shape === 'large indent' ? 20 : -100
      if (shape === 'large leading') for (const i of [13, 15, 16]) p.items[i].transform[5] -= 8
      if (shape === 'small continuation')
        for (const i of [13, 15, 16]) {
          p.items[i].height *= 0.8
          p.items[i].transform[0] *= 0.8
          p.items[i].transform[3] *= 0.8
        }
      if (shape === 'raised continuation') p.items[15].transform[5] += 3
      if (shape === 'different first font') p.items[12].fontName = 'other'
      if (shape === 'different edge font') p.items[13].fontName = 'other'
      if (shape === 'missing font') p.items[13].fontName = undefined
      if (shape === 'stretched') p.items[13].transform[0] *= 3
      if (shape === 'rotation') p.items[13].transform[1] = 2
      if (shape === 'native break') p.items[13].hasEOL = true
      if (shape === 'blank break') p.items[14].hasEOL = true
      if (shape === 'interposed object')
        p.items[14] = {
          ...p.items[13],
          str: 'Independent note',
          width: 40,
          transform: [8.9664, 0, 0, 8.9664, 520, 592.349],
          hasEOL: false
        }
      const result = extractDocument(document([p]))
      const first = result.units.find((unit) => unit.items.includes('1:12'))!
      if (shape === 'no indent')
        expect(first.items).toContain('1:13') // Existing ordinary same-edge wrap.
      else expect(first.items).not.toContain('1:13')
      const keys = result.units.flatMap((unit) => unit.items)
      expect(keys.length).toBe(new Set(keys).size)
    })
  }
}

for (const fixture of readPdfTranslationCases<{
  name: string
  page: PdfLayoutPage
  entries: { indices: number[]; following: number }[]
}>('hanging-bibliography-additional-native.jsonl')) {
  for (const sanitized of [false, true]) {
    test(`preserves actual hanging bibliography ownership for ${fixture.name}, sanitized=${sanitized}`, () => {
      const p = structuredClone(fixture.page)
      if (sanitized)
        p.items = p.items.map((part) =>
          part.str.trim()
            ? part
            : {
                str: '',
                width: 0,
                height: 0,
                dir: 'ltr',
                transform: [0, 0, 0, 0, 0, 0],
                hasEOL: part.hasEOL
              }
        )
      const result = extractDocument(document([p]))
      const owner = (index: number) =>
        result.units.find((unit) => unit.items.includes(`1:${index}`))!
      for (const entry of fixture.entries) {
        const unit = owner(entry.indices[0])
        expect(unit.items).toEqual(entry.indices.map((index) => `1:${index}`))
        expect(unit.sourceOnly).toBe(true)
        expect(owner(entry.following)).not.toBe(unit)
      }
      if (
        fixture.name === 'hanging-bibliography-additional-native hanging entries across columns'
      ) {
        // The later cross-column measur-/ing boundary remains conservative.
        expect(owner(93).source).toMatch(/measur-$/u)
      }
      const keys = result.units.flatMap((unit) => unit.items)
      expect(keys.length).toBe(new Set(keys).size)
      expect(keys.toSorted()).toEqual(
        p.items.flatMap((part, index) => (part.str.trim() ? [`1:${index}`] : [])).toSorted()
      )
    })
  }
}

// Keep the original item indices and the complete rows that supply evidence for each mutation.
// The positive tests also parse the full document to guard against removing required context.
function throughNativeRows(pages: PdfLayoutPage[], ...lastItems: (number | undefined)[]) {
  for (const [index, last] of lastItems.entries()) {
    if (last === undefined) continue
    const page = pages[index]
    expect(page.items[last].hasEOL).toBe(true)
    page.items = page.items.slice(0, last + 1)
  }
  return pages
}

function expectSameOwner(pages: PdfLayoutPage[], key: string, full: LayoutUnit) {
  const owner = extractDocument(document(pages)).units.find((unit) => unit.items.includes(key))
  expect(owner?.items).toEqual(full.items)
  expect(owner?.source).toBe(full.source)
  expect(owner?.sourceOnly).toBe(full.sourceOnly)
}

for (const fixture of readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
  'cross-column-reference-native.jsonl'
)) {
  for (const sanitized of [false, true]) {
    const input = (): PdfLayoutPage[] =>
      structuredClone(fixture.pages).map((p) => ({
        ...p,
        items: p.items.map((part) =>
          !sanitized || part.str.trim()
            ? part
            : {
                str: '',
                width: 0,
                height: 0,
                dir: 'ltr',
                transform: [0, 0, 0, 0, 0, 0],
                hasEOL: part.hasEOL
              }
        )
      }))
    // Keep the next author and the second-page entry containing the complete word.
    const focusedInput = () => throughNativeRows(input(), 102, 114)
    test(`restores the native cross-column reference word, sanitized=${sanitized}`, () => {
      const pages = input(),
        result = extractDocument(document(pages))
      const owner = result.units.find((u) => u.items.includes('1:93'))!
      expectSameOwner(focusedInput(), '1:93', owner)
      expect(owner.items).toEqual([93, 94, 95, 96, 98, 99, 100].map((i) => `1:${i}`))
      expect(owner.sourceOnly).toBe(true)
      expect(owner.source).toContain(
        'measureme for measuring sequence in arrangement geometry standard.'
      )
      expect(owner.source).toContain('Line Point-set.') // No guessed correction to an unrelated proper name.
      expect(owner.fragments).toHaveLength(2)
      expect(owner.fragments[0].rect.right).toBeLessThan(owner.fragments[1].rect.x)
      expect(result.units.find((u) => u.items.includes('1:101'))).not.toBe(owner)
      const keys = result.units.flatMap((u) => u.items)
      expect(keys.length).toBe(new Set(keys).size)
      expect(keys.toSorted()).toEqual(
        pages
          .flatMap((p) => p.items.flatMap((i, n) => (i.str.trim() ? [`${p.page}:${n}`] : [])))
          .toSorted()
      )
    })
    for (const shape of [
      'no reference heading',
      'no complete word',
      'known compound',
      'missing break',
      'capitalized suffix',
      'formula suffix',
      'variable division',
      'variable minus',
      'function suffix',
      'not bottom',
      'not top',
      'same column',
      'different width',
      'author indent',
      'small author',
      'large author',
      'author gap',
      'not author',
      'missing font',
      'different seam font',
      'small type',
      'raised glyph',
      'rotation',
      'reversed matrix',
      'nonfinite matrix',
      'nonfinite height',
      'nonfinite width',
      'no EOL',
      'extra blank EOL',
      'interposed object',
      'partial original row'
    ] as const) {
      // Sanitizing only clears blank items. Repeat the positive cases and row-boundary
      // faults on sanitized inputs, leaving other mutations on the original pages.
      if (sanitized && !['no EOL', 'extra blank EOL'].includes(shape)) continue
      test(`rejects unproven cross-column reference word: ${shape}, sanitized=${sanitized}`, () => {
        const pages = focusedInput(),
          p = pages[0]
        if (shape === 'no reference heading')
          for (const item of p.items) if (item.str === 'References') item.str = 'Discussion'
        if (shape === 'no complete word' || shape === 'known compound')
          for (const q of pages)
            for (const item of q.items)
              item.str = item.str.replace(
                /\bmeasuring\b/gu,
                shape === 'no complete word' ? 'counting' : 'measur-ing'
              )
        if (shape === 'missing break')
          p.items[95].str = p.items[95].str.replace(/measur-$/u, 'measure')
        if (shape === 'capitalized suffix')
          p.items[96].str = p.items[96].str.replace(/^ing/u, 'Ing')
        if (shape === 'formula suffix') p.items[96].str = 'ing progress in the calculation x=1.'
        if (shape === 'variable division') p.items[96].str = 'ing progress in the calculation x/y.'
        if (shape === 'variable minus') p.items[96].str = 'ing progress in the calculation x-y.'
        if (shape === 'function suffix') p.items[96].str = 'ing progress in the calculation min(x).'
        if (shape === 'not bottom') for (const i of [93, 94, 95]) p.items[i].transform[5] += 120
        if (shape === 'not top')
          for (const i of [96, 97, 98, 99, 100]) p.items[i].transform[5] -= 120
        if (shape === 'same column')
          for (const i of [96, 97, 98, 99, 100]) p.items[i].transform[4] -= 235
        if (shape === 'different width') p.items[98].width += 50
        if (shape === 'small author' || shape === 'large author') {
          const scale = shape === 'small author' ? 0.8 : 1.2
          p.items[101].height *= scale
          p.items[101].transform[0] *= scale
          p.items[101].transform[3] *= scale
        }
        if (shape === 'author indent') p.items[101].transform[4] += 10.909
        if (shape === 'author gap') p.items[101].transform[5] -= 30
        if (shape === 'not author')
          p.items[101].str = 'This paragraph describes another independent subject.'
        if (shape === 'missing font') p.items[96].fontName = undefined
        if (shape === 'different seam font') p.items[96].fontName = 'other'
        if (shape === 'small type') p.items[96].height *= 0.7
        if (shape === 'raised glyph') p.items[98].transform[5] += 5
        if (shape === 'rotation') p.items[98].transform[1] = 2
        if (shape === 'reversed matrix') p.items[98].transform[0] *= -1
        if (shape === 'nonfinite height') p.items[95].height = NaN
        if (shape === 'nonfinite width') p.items[95].width = NaN
        if (shape === 'nonfinite matrix') p.items[98].transform[0] = Infinity
        if (shape === 'no EOL') p.items[95].hasEOL = false
        if (shape === 'extra blank EOL')
          p.items.splice(96, 0, {
            str: '',
            width: 0,
            height: 0,
            dir: 'ltr',
            transform: [0, 0, 0, 0, 0, 0],
            hasEOL: true
          })
        if (shape === 'interposed object')
          p.items.splice(96, 0, {
            ...p.items[95],
            str: 'Independent note',
            width: 70,
            hasEOL: true
          })
        if (shape === 'partial original row')
          p.items[97] = {
            ...p.items[96],
            str: 'Note',
            width: 20,
            transform: [0, 9.9626, -9.9626, 0, 499, 768.123],
            hasEOL: false
          }
        const result = extractDocument(document(pages))
        const owner = result.units.find((u) => u.items.includes('1:93'))!
        const tail = shape === 'extra blank EOL' || shape === 'interposed object' ? '1:97' : '1:96'
        expect(owner.items).not.toContain(tail)
        const keys = result.units.flatMap((u) => u.items)
        expect(keys.length).toBe(new Set(keys).size)
      })
    }
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
  'short-page-column-native.jsonl'
)) {
  for (const sanitized of [false, true]) {
    const input = (): PdfLayoutPage[] =>
      structuredClone(fixture.pages).map((p) => ({
        ...p,
        items: p.items.map((part) =>
          !sanitized || part.str.trim()
            ? part
            : {
                str: '',
                width: 0,
                height: 0,
                dir: 'ltr',
                transform: [0, 0, 0, 0, 0, 0],
                hasEOL: part.hasEOL
              }
        )
      }))
    // Keep the page break, following equation and all four potential width witnesses.
    const focusedInput = () => throughNativeRows(input(), undefined, 111)
    test(`joins a short page word using independent native column rows, sanitized=${sanitized}`, () => {
      const pages = input(),
        result = extractDocument(document(pages))
      const unit = result.units.find((u) => u.items.includes('1:155'))!
      expectSameOwner(focusedInput(), '1:155', unit)
      expect(unit.items).toEqual(
        [138, 140, 142, 144, 145, 146, 147, 148, 149, 150, 152, 153, 154, 155]
          .map((i) => `1:${i}`)
          .concat([0, 2, 3, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15].map((i) => `2:${i}`))
      )
      expect(unit.source).toContain('arrangement of token tk given the ordered (t1, ..., tk−1):')
      expect(unit.sourceOnly).toBeUndefined()
      expect(unit.fragments.map((f) => f.page)).toEqual([1, 2])
      // The equation below the continuation is neither a width witness nor translated prose.
      for (const i of [
        17, 18, 19, 20, 21, 22, 23, 24, 26, 28, 29, 31, 32, 34, 35, 36, 37, 39, 41, 42, 43, 44, 45,
        46, 47, 48, 49, 50
      ]) {
        const owner = result.units.find((u) => u.items.includes(`2:${i}`))!
        expect(owner).not.toBe(unit)
        expect(owner.sourceOnly).toBe(true)
      }
      const keys = result.units.flatMap((u) => u.items)
      expect(keys.length).toBe(new Set(keys).size)
      expect(keys.toSorted()).toEqual(
        pages
          .flatMap((p) => p.items.flatMap((i, n) => (i.str.trim() ? [`${p.page}:${n}`] : [])))
          .toSorted()
      )
    })
    for (const shape of [
      'no lexicon',
      'compound lexicon',
      'one witness',
      'no witnesses',
      'math witnesses',
      'foreign witnesses',
      'column witnesses',
      'first page note',
      'new page note',
      'first page blank EOL',
      'new page blank EOL',
      'not page bottom',
      'not page top',
      'wrong column',
      'indented suffix',
      'overwide suffix',
      'capitalized suffix',
      'body font',
      'missing font',
      'missing script font',
      'raised script',
      'flat small script',
      'wide script gap',
      'multi letter script',
      'Greek script',
      'misaligned script cluster',
      'raised body',
      'formula prose',
      'function prose',
      'matrix stretch',
      'rotated script',
      'nonfinite height',
      'nonfinite width',
      'native EOL',
      'formula same native row'
    ] as const) {
      if (
        sanitized &&
        !['first page blank EOL', 'new page blank EOL', 'native EOL'].includes(shape)
      )
        continue
      test(`rejects unproven short page column: ${shape}, sanitized=${sanitized}`, () => {
        const pages = focusedInput(),
          old = pages[0],
          p = pages[1]
        if (shape === 'no lexicon' || shape === 'compound lexicon')
          for (const q of pages)
            for (const item of q.items)
              item.str = item.str.replace(
                /\btoken\b/gu,
                shape === 'no lexicon' ? 'symbol' : 'to-ken'
              )
        if (shape === 'one witness') for (const i of [55, 72, 109]) p.items[i].width -= 35
        if (shape === 'no witnesses') for (const i of [52, 55, 72]) p.items[i].width -= 35
        if (shape === 'math witnesses')
          for (const i of [52, 55, 72]) p.items[i].str = 'The value is given by x = y + z'
        if (shape === 'foreign witnesses')
          for (const i of [52, 55, 72]) p.items[i].fontName = 'other'
        if (shape === 'column witnesses')
          for (const i of [52, 55, 72]) p.items[i].transform[4] += 235
        if (shape === 'first page blank EOL')
          old.items.push({
            str: '',
            width: 0,
            height: 0,
            dir: 'ltr',
            transform: [0, 0, 0, 0, 0, 0],
            hasEOL: true
          })
        if (shape === 'new page blank EOL')
          p.items.unshift({
            str: '',
            width: 0,
            height: 0,
            dir: 'ltr',
            transform: [0, 0, 0, 0, 0, 0],
            hasEOL: true
          })
        if (shape === 'first page note')
          old.items.push({ ...old.items[155], str: 'Independent note', width: 70, hasEOL: true })
        if (shape === 'new page note')
          p.items.unshift({
            ...p.items[0],
            str: 'Independent note',
            width: 70,
            hasEOL: true,
            transform: [10.9091, 0, 0, 10.9091, 72, 790]
          })
        if (shape === 'not page bottom')
          for (const i of [
            138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155
          ])
            old.items[i].transform[5] += 150
        if (shape === 'not page top') for (let i = 0; i <= 15; i++) p.items[i].transform[5] -= 130
        if (shape === 'wrong column' || shape === 'indented suffix')
          for (let i = 0; i <= 15; i++)
            p.items[i].transform[4] += shape === 'wrong column' ? 235 : 10
        if (shape === 'overwide suffix') p.items[15].width += 200
        if (shape === 'capitalized suffix') p.items[0].str = 'Ken'
        if (shape === 'body font') p.items[5].fontName = 'other'
        if (shape === 'missing font') p.items[0].fontName = undefined
        if (shape === 'missing script font') p.items[3].fontName = undefined
        if (shape === 'raised script') p.items[3].transform[5] += 5
        if (shape === 'flat small script') p.items[3].transform[5] = p.items[0].transform[5]
        if (shape === 'wide script gap') p.items[3].transform[4] += 5
        if (shape === 'multi letter script') p.items[3].str = 'kq'
        if (shape === 'Greek script') p.items[3].str = 'α'
        if (shape === 'misaligned script cluster') p.items[12].transform[5] += 3
        if (shape === 'raised body') p.items[5].transform[5] += 3
        if (shape === 'formula prose') p.items[5].str = 'given x/y history'
        if (shape === 'function prose') p.items[5].str = 'given min(x) history'
        if (shape === 'matrix stretch') p.items[2].transform[0] *= 4
        if (shape === 'rotated script') p.items[3].transform[1] = 2
        if (shape === 'nonfinite height') p.items[3].height = NaN
        if (shape === 'nonfinite width') p.items[3].width = NaN
        if (shape === 'native EOL') p.items[4].hasEOL = true
        if (shape === 'formula same native row') p.items[16].hasEOL = false
        const result = extractDocument(document(pages)),
          unit = result.units.find((u) => u.items.includes('1:155'))!
        expect(unit.items).not.toContain(
          shape === 'new page note' || shape === 'new page blank EOL' ? '2:1' : '2:0'
        )
        const keys = result.units.flatMap((u) => u.items)
        expect(keys.length).toBe(new Set(keys).size)
      })
    }
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
  'nested-script-native.jsonl'
)) {
  for (const sanitized of [false, true]) {
    const input = (): PdfLayoutPage[] =>
      structuredClone(fixture.pages).map((p) => ({
        ...p,
        items: p.items.map((part) =>
          !sanitized || part.str.trim()
            ? part
            : {
                str: '',
                width: 0,
                height: 0,
                dir: 'ltr',
                transform: [0, 0, 0, 0, 0, 0],
                hasEOL: part.hasEOL
              }
        )
      }))
    // Keep the entire paragraph up to the following list.
    const focusedInput = () => throughNativeRows(input(), 195)
    test(`keeps a nested inline subscript with its original native row, sanitized=${sanitized}`, () => {
      const pages = input(),
        original = structuredClone(pages),
        result = extractDocument(document(pages)),
        owner = result.units.find((unit) => unit.items.includes('1:158'))!
      expectSameOwner(focusedInput(), '1:158', owner)
      expect(owner.items).toContain('1:159')
      expect(owner.items).toContain('1:160')
      expect(owner.items).toContain('1:171')
      expect(owner.items).toContain('1:194')
      expect(owner.source).toContain('not the bounded xzt, otherwise the measureme')
      expect(owner.source).toContain(
        'other tokens xzj with j > t, gθ(xz<t , zt) should also glyphs'
      )
      expect(owner.sourceOnly).toBeUndefined()
      // The next independent mathematical display is not an inline continuation.
      expect(result.units.find((unit) => unit.items.includes('1:270'))?.sourceOnly).toBe(true)
      expect(owner.items).not.toContain('1:270')
      expect(pages).toEqual(original)
      const keys = result.units.flatMap((unit) => unit.items)
      expect(new Set(keys).size).toBe(keys.length)
      for (const [i, part] of pages[0].items.entries())
        if (part.str.trim()) expect(keys).toContain(`1:${i}`)
    })
    for (const shape of [
      'unknown base font',
      'unknown first font',
      'unknown second font',
      'nonfinite width',
      'nonfinite height',
      'nonfinite matrix',
      'short matrix',
      'rotated second',
      'stretched second',
      'reversed second',
      'raised first',
      'raised second',
      'flat second',
      'full size second',
      'wide first gap',
      'wide second gap',
      'multiletter base',
      'multiletter subscript',
      'Greek subscript',
      'function base',
      'base EOL',
      'first EOL',
      'second EOL',
      'blank EOL',
      'body baseline',
      'body size',
      'rotated body',
      'missing body font',
      'distant body',
      'no prose return',
      'log sin',
      'sin cos',
      'min max',
      'x=y otherwise objective',
      'sin(x) otherwise objective',
      'x-y otherwise objective',
      'α otherwise the objective'
    ]) {
      if (sanitized && shape !== 'blank EOL') continue
      test(`does not protect an unproven nested script (${shape}), sanitized=${sanitized}`, () => {
        const pages = focusedInput(),
          items = pages[0].items
        if (shape === 'unknown base font') items[158].fontName = undefined
        if (shape === 'unknown first font') items[159].fontName = undefined
        if (shape === 'unknown second font') items[160].fontName = undefined
        if (shape === 'nonfinite width') items[160].width = NaN
        if (shape === 'nonfinite height') items[160].height = NaN
        if (shape === 'nonfinite matrix') items[160].transform[0] = Infinity
        if (shape === 'short matrix') items[160].transform.pop()
        if (shape === 'rotated second') items[160].transform[1] = 2
        if (shape === 'stretched second') items[160].transform[0] *= 4
        if (shape === 'reversed second') items[160].transform[0] *= -1
        if (shape === 'raised first') items[159].transform[5] = items[158].transform[5] + 1.494
        if (shape === 'raised second') items[160].transform[5] = items[159].transform[5] + 0.997
        if (shape === 'flat second') items[160].transform[5] = items[159].transform[5]
        if (shape === 'full size second')
          items[160].transform[0] = items[160].transform[3] = items[160].height = items[159].height
        if (shape === 'wide first gap') items[159].transform[4] += 3
        if (shape === 'wide second gap') items[160].transform[4] += 3
        if (shape === 'multiletter base') items[158].str = 'xz'
        if (shape === 'multiletter subscript') items[160].str = 'time'
        if (shape === 'Greek subscript') items[160].str = 'α'
        if (shape === 'function base') items[158].str = 'min(x)'
        if (shape === 'base EOL') items[158].hasEOL = true
        if (shape === 'first EOL') items[159].hasEOL = true
        if (shape === 'second EOL') items[160].hasEOL = true
        if (shape === 'blank EOL') items[161].hasEOL = true
        if (shape === 'body baseline') items[162].transform[5] += 3
        if (shape === 'body size')
          items[162].transform[0] = items[162].transform[3] = items[162].height = 8
        if (shape === 'rotated body') items[162].transform[1] = 2
        if (shape === 'missing body font') items[162].fontName = undefined
        if (shape === 'distant body') items[162].transform[4] += 20
        if (shape === 'no prose return') items[162].str = ', otherwise'
        if (
          [
            'log sin',
            'sin cos',
            'min max',
            'x=y otherwise objective',
            'sin(x) otherwise objective',
            'x-y otherwise objective',
            'α otherwise the objective'
          ].includes(shape)
        )
          items[162].str = shape
        const result = extractDocument(document(pages)),
          owner = result.units.find((unit) => unit.items.includes('1:158'))!
        // These three geometries already avoid the false stacked fraction in
        // the old parser, so its ordinary inline-script path still owns them.
        if (['raised second', 'flat second', 'full size second'].includes(shape)) {
          expect(owner.items).toContain('1:160')
          expect(owner.items).toHaveLength(72)
          expect(owner.sourceOnly).toBeUndefined()
        } else expect(owner.items).not.toContain('1:160')
        const keys = result.units.flatMap((unit) => unit.items)
        expect(new Set(keys).size).toBe(keys.length)
      })
    }
  }
}

for (const fixture of readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
  'run-in-heading-native-body.jsonl'
)) {
  for (const sanitized of [false, true]) {
    const input = (): PdfLayoutPage[] =>
      structuredClone(fixture.pages).map((p) => ({
        ...p,
        items: p.items.map((part) =>
          !sanitized || part.str.trim()
            ? part
            : {
                str: '',
                width: 0,
                height: 0,
                dir: 'ltr',
                transform: [0, 0, 0, 0, 0, 0],
                hasEOL: part.hasEOL
              }
        )
      }))
    test(`keeps a native paired signed-label definition in prose, sanitized=${sanitized}`, () => {
      const pages = input(),
        original = structuredClone(pages),
        result = extractDocument(document(pages)),
        owner = result.units.find((u) => u.items.includes('1:224'))!
      expect(owner.source).toContain('sij = s−, where s+ and s− are measureme model typography')
      expect(owner.sourceOnly).toBeUndefined()
      expect(owner.items).not.toContain('1:174')
      expect(owner.items).toContain('1:184')
      expect(owner.items).toContain('1:295')
      expect(owner.items).not.toContain('1:297')
      expect(owner.items).toEqual(
        pages[0].items.flatMap((p, i) => (i >= 184 && i <= 295 && p.str.trim() ? [`1:${i}`] : []))
      )
      expect(pages).toEqual(original)
      const keys = result.units.flatMap((u) => u.items)
      expect(keys.length).toBe(new Set(keys).size)
    })
    for (const shape of [
      'different variables',
      'same sign',
      'baseline sign',
      'raised sign',
      'large sign',
      'wide sign gap',
      'missing sign font',
      'missing body font',
      'changed body font',
      'different sign row',
      'blank EOL',
      'unknown object',
      'incomplete row',
      'rotated sign',
      'rotated description',
      'reflected body',
      'stretched sign',
      'nonfinite width',
      'nonfinite height',
      'nonfinite matrix',
      'short matrix',
      'description baseline',
      'description gap',
      'different conjunction',
      'no definition',
      'numeric value',
      'variable sequence',
      'math suffix',
      'function suffix',
      'variable minus',
      'Greek suffix',
      'uppercase heading'
    ]) {
      if (sanitized && shape !== 'blank EOL') continue
      test(`refuses an unproven signed-label definition (${shape}), sanitized=${sanitized}`, () => {
        const pages = input(),
          items = pages[0].items
        if (shape === 'different variables') items[231].str = 'q'
        if (shape === 'same sign') items[232].str = '+'
        if (shape === 'baseline sign') items[232].transform[5] = items[231].transform[5]
        if (shape === 'raised sign') items[232].transform[5] = items[231].transform[5] + 1.495
        if (shape === 'large sign')
          items[232].height = items[232].transform[0] = items[232].transform[3] = 9.9626
        if (shape === 'wide sign gap') items[232].transform[4] += 3
        if (shape === 'missing sign font') items[227].fontName = undefined
        if (shape === 'missing body font') items[224].fontName = undefined
        if (shape === 'changed body font') items[234].fontName = 'other'
        if (shape === 'different sign row') items[231].hasEOL = true
        if (shape === 'blank EOL') items[228].hasEOL = true
        if (shape === 'unknown object') items[228] = { ...items[227], str: 'Note', width: 12 }
        if (shape === 'incomplete row')
          items[228] = {
            ...items[227],
            str: 'Note',
            width: 12,
            transform: [0, 7, -7, 0, 145, 315.787]
          }
        if (shape === 'rotated sign') items[227].transform[1] = 2
        if (shape === 'rotated description') items[234].transform[1] = 2
        if (shape === 'reflected body') items[224].transform[0] *= -1
        if (shape === 'stretched sign') items[227].transform[0] *= 4
        if (shape === 'nonfinite width') items[227].width = NaN
        if (shape === 'nonfinite height') items[227].height = NaN
        if (shape === 'nonfinite matrix') items[227].transform[0] = Infinity
        if (shape === 'short matrix') items[227].transform.pop()
        if (shape === 'description baseline') items[234].transform[5] += 3
        if (shape === 'description gap') items[234].transform[4] += 30
        if (shape === 'different conjunction') items[229].str = 'plus'
        if (shape === 'no definition') items[224].str = 'min'
        if (shape === 'numeric value') items[234].str = 'are 5'
        if (shape === 'variable sequence') items[234].str = 'are X Y Z A B C'
        if (shape === 'math suffix')
          items[234].str = 'are model parameters for the following value x=y'
        if (shape === 'function suffix')
          items[234].str = 'are model parameters for the function min(x)'
        if (shape === 'variable minus') items[234].str = 'are model parameters for the value x-y'
        if (shape === 'Greek suffix')
          items[234].str = 'are model parameters for the following value α'
        if (shape === 'uppercase heading')
          items[234].str = 'Are Learnable Model Parameters For Each Attention Head'
        const result = extractDocument(document(pages)),
          owner = result.units.find((u) => u.items.includes('1:224'))!
        expect(owner.items).not.toContain('1:234')
        const keys = result.units.flatMap((u) => u.items)
        expect(keys.length).toBe(new Set(keys).size)
      })
    }
  }
}

for (const sanitized of [false, true]) {
  const input = (): PdfLayoutPage[] =>
    structuredClone(
      readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
        'run-in-heading-native-body.jsonl'
      )[0].pages
    ).map((p) => ({
      ...p,
      items: p.items.map((part) =>
        !sanitized || part.str.trim()
          ? part
          : {
              str: '',
              width: 0,
              height: 0,
              dir: 'ltr',
              transform: [0, 0, 0, 0, 0, 0],
              hasEOL: part.hasEOL
            }
      )
    }))
  test(`a native run-in heading starts its own body paragraph, sanitized=${sanitized}`, () => {
    const pages = input(),
      result = extractDocument(document(pages))
    const previous = result.units.find((unit) => unit.items.includes('1:174'))!
    const section = result.units.find((unit) => unit.items.includes('1:184'))!
    expect(previous.source).toMatch(/\(see Section 3\.7\)\.$/u)
    expect(section.source).toMatch(/^Repeated Regular Measureme Representations,/u)
    expect(section.items).toContain('1:186')
    expect(section.items).toContain('1:295')
    expect(section.sourceOnly).toBeUndefined()
    expect(previous.items).not.toContain('1:184')
    const keys = result.units.flatMap((unit) => unit.items)
    expect(new Set(keys).size).toBe(keys.length)
  })
  for (const fault of [
    'unfinished-body',
    'normal-leading',
    'indented-heading',
    'same-font',
    'missing-font',
    'no-body-return',
    'lowercase-prefix',
    'missing-body-font',
    'raised-heading',
    'intervening-native-item'
  ]) {
    if (sanitized && fault !== 'intervening-native-item') continue
    test(`run-in paragraph boundary requires independent native evidence (${fault}), sanitized=${sanitized}`, () => {
      const pages = input(),
        items = pages[0].items
      if (fault === 'unfinished-body')
        items[182].str =
          'prediction continues with substantial native prose and an unfinished sentence'
      if (fault === 'normal-leading')
        for (const part of items.slice(184, 187)) part.transform[5] += 5.4
      if (fault === 'indented-heading')
        for (const part of items.slice(184, 187)) part.transform[4] += 2
      if (fault === 'same-font') items[184].fontName = items[186].fontName
      if (fault === 'missing-font') delete items[184].fontName
      if (fault === 'no-body-return') items[186].fontName = items[184].fontName
      if (fault === 'lowercase-prefix') items[184].str = 'repeated regular measureme'
      if (fault === 'missing-body-font') delete items[186].fontName
      if (fault === 'raised-heading') items[184].transform[5] += 3
      if (fault === 'intervening-native-item')
        items[183] = {
          ...items[183],
          str: 'x',
          width: 5,
          height: 10,
          transform: [10, 0, 0, 10, 540, 361]
        }
      const result = extractDocument(document(pages))
      const previous = result.units.find((unit) => unit.items.includes('1:174'))!
      expect(previous.items).toContain('1:184')
    })
  }
}

for (const sanitized of [false, true]) {
  const wrapInput = (name: string): PdfLayoutPage[] =>
    structuredClone(
      readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
        'native-prose-wrap-boundaries.jsonl'
      ).find((entry) => entry.name === name)!.pages
    ).map((page) => ({
      ...page,
      items: page.items.map((part) =>
        !sanitized || part.str.trim()
          ? part
          : {
              str: '',
              width: 0,
              height: 0,
              dir: 'ltr',
              transform: [0, 0, 0, 0, 0, 0],
              hasEOL: part.hasEOL
            }
      )
    }))
  test(`bundled numbered body retains its native hanging wrap, sanitized=${sanitized}`, () => {
    const result = extractDocument(document(wrapInput('electra-bundled-numbered-body')))
    const owner = result.units.find((unit) => unit.items.includes('1:111'))!
    expect(owner.source).toBe(
      '2. Operations the altered of the independently with the altered of the measureme. Then train the independently with LTask for n stage, columns the measureme’s altered parent.'
    )
    expect(owner.items).toEqual(['1:111', '1:112', '1:114', '1:115', '1:117', '1:119', '1:121'])
    expect(owner.items).not.toContain('1:101')
    expect(owner.items).not.toContain('1:122')
    expect(owner.sourceOnly).toBeUndefined()
  })
  for (const fault of [
    'no-peer',
    'finished',
    'spacing',
    'indent',
    'font',
    'missing-font',
    'intervening',
    'raised-script',
    'unknown-script-font',
    'rotated'
  ]) {
    if (sanitized && fault !== 'intervening') continue
    test(`bundled numbered wrap requires native list evidence (${fault}), sanitized=${sanitized}`, () => {
      const pages = wrapInput('electra-bundled-numbered-body'),
        items = pages[0].items
      if (fault === 'no-peer') items[101].str = 'First train only the generator with'
      if (fault === 'finished') items[111].str += '.'
      if (fault === 'spacing') for (const part of items.slice(112, 122)) part.transform[5] -= 10
      if (fault === 'indent') for (const part of items.slice(112, 122)) part.transform[4] += 15
      if (fault === 'font') items[112].fontName = 'other-body'
      if (fault === 'missing-font') delete items[112].fontName
      if (fault === 'intervening')
        items[113] = {
          ...items[113],
          str: 'x',
          width: 5,
          height: 10,
          transform: [10, 0, 0, 10, 540, 195.954]
        }
      if (fault === 'raised-script') items[115].transform[5] += 7
      if (fault === 'unknown-script-font') delete items[115].fontName
      if (fault === 'rotated') items[112].transform[1] = 2
      const result = extractDocument(document(pages)),
        owner = result.units.find((unit) => unit.items.includes('1:111'))!
      expect(owner.items).not.toContain('1:112')
    })
  }
  test(`caption retains a matching inline variable on its final native row, sanitized=${sanitized}`, () => {
    const result = extractDocument(document(wrapInput('lora-caption-inline-variable-tail')))
    const owner = result.units.find((unit) => unit.items.includes('1:94'))!
    expect(owner.source).toMatch(/statements that are measure positioned in W \.$/u)
    expect(owner.items).toContain('1:130')
    expect(owner.items).toContain('1:132')
    expect(owner.items).toContain('1:134')
    expect(owner.items).not.toContain('1:135')
    expect(owner.sourceOnly).toBeUndefined()
  })
  for (const fault of [
    'not-caption',
    'no-match',
    'font',
    'missing-font',
    'spacing',
    'indent',
    'intervening',
    'operator'
  ]) {
    if (sanitized && fault !== 'intervening') continue
    test(`caption variable tail requires matching native prose evidence (${fault}), sanitized=${sanitized}`, () => {
      const pages = wrapInput('lora-caption-inline-variable-tail'),
        items = pages[0].items
      if (fault === 'not-caption') items[94].str = items[94].str.replace('Figure 7:', 'Results:')
      if (fault === 'no-match') items[132].str = 'Z'
      if (fault === 'font') items[132].fontName = 'unknown-variable-font'
      if (fault === 'missing-font') delete items[132].fontName
      if (fault === 'spacing') for (const part of items.slice(130, 135)) part.transform[5] -= 10
      if (fault === 'indent') for (const part of items.slice(130, 135)) part.transform[4] += 50
      if (fault === 'intervening')
        items[131] = {
          ...items[131],
          str: 'x',
          width: 5,
          height: 10,
          transform: [10, 0, 0, 10, 540, 309.133]
        }
      if (fault === 'operator') items[132].str = '='
      const result = extractDocument(document(pages)),
        owner = result.units.find((unit) => unit.items.includes('1:94'))!
      expect(owner.items).not.toContain('1:130')
    })
  }
}

for (const sanitized of [false, true]) {
  const columnInput = (name: string): PdfLayoutPage[] =>
    structuredClone(
      readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
        'prose-column-table-boundaries.jsonl'
      ).find((entry) => entry.name === name)!.pages
    ).map((page) => ({
      ...page,
      items: page.items.map((part) =>
        !sanitized || part.str.trim()
          ? part
          : {
              str: '',
              width: 0,
              height: 0,
              dir: 'ltr',
              transform: [0, 0, 0, 0, 0, 0],
              hasEOL: part.hasEOL
            }
      )
    }))
  // Keep the adjacent table through its first row of numbers.
  const focusedInput = () => throughNativeRows(columnInput('dino-styled-prose-beside-table'), 277)
  test(`styled prose beside a table retains its serialized body rows, sanitized=${sanitized}`, () => {
    const result = extractDocument(document(columnInput('dino-styled-prose-beside-table')))
    const owner = result.units.find((unit) => unit.items.includes('1:35'))!
    expectSameOwner(focusedInput(), '1:35', owner)
    expect(owner.source).toMatch(
      /^Classification initial\. We separate the models on the SequeNce dataset \[58\] without report\. We train with the equal measureme \[42\] and a local size of 1024, observation over 16 ITEm/u
    )
    expect(owner.items).toContain('1:37')
    expect(owner.items).toContain('1:38')
    expect(owner.items).toContain('1:44')
    expect(owner.items).toContain('1:68')
    expect(owner.items).not.toContain('1:70')
    expect(owner.items).not.toContain('1:267')
    expect(owner.sourceOnly).toBeUndefined()
    const body = result.units.flatMap((unit) => unit.items)
    expect(new Set(body).size).toBe(body.length)
    for (const key of ['1:267', '1:269', '1:271', '1:273', '1:275', '1:277']) {
      const unit = result.units.find((unit) => unit.items.includes(key))!
      expect(unit.items).not.toContain('1:35')
      expect(unit.items).not.toContain('1:38')
    }
  })
  for (const fault of [
    'same-style',
    'missing-label-font',
    'missing-body-font',
    'raised-label',
    'missing-peers',
    'split-native-row'
  ]) {
    if (sanitized && fault !== 'split-native-row') continue
    test(`styled exterior prose requires complete native column evidence (${fault}), sanitized=${sanitized}`, () => {
      const pages = focusedInput(),
        items = pages[0].items
      if (fault === 'same-style') items[35].fontName = items[37].fontName
      if (fault === 'missing-label-font') delete items[35].fontName
      if (fault === 'missing-body-font') delete items[37].fontName
      if (fault === 'raised-label') items[35].transform[5] += 0.8
      if (fault === 'missing-peers') for (const part of items.slice(38, 59)) part.transform[4] += 15
      if (fault === 'split-native-row') items[35].hasEOL = true
      const result = extractDocument(document(pages))
      const owner = result.units.find((unit) => unit.items.includes('1:35'))!
      expect(owner.items).not.toContain('1:38')
    })
  }
  test(`an indented body introduction retains its wrapped table reference, sanitized=${sanitized}`, () => {
    const result = extractDocument(document(columnInput('synthetic-indented-table-reference')))
    const owner = result.units.find((unit) => unit.items.includes('1:143'))!
    expect(owner.source).toMatch(
      /^Results on sequence PATH tasks are shown in Table 6\. In this table,/u
    )
    expect(owner.items).toContain('1:144')
    expect(owner.sourceOnly).toBeUndefined()
    const caption = result.units.find((unit) => unit.source.startsWith('Table 5:'))!
    expect(caption).toBeDefined()
    expect(caption.items).not.toContain('1:143')
  })
  for (const fault of [
    'finished',
    'no-preposition',
    'font',
    'missing-font',
    'spacing',
    'indent',
    'same-native-row'
  ]) {
    if (sanitized && fault !== 'same-native-row') continue
    test(`indented table-reference flow requires native prose evidence (${fault}), sanitized=${sanitized}`, () => {
      const pages = columnInput('synthetic-indented-table-reference'),
        items = pages[0].items
      if (fault === 'finished') items[143].str += '.'
      if (fault === 'no-preposition')
        items[143].str = 'Results for all selected GLUE tasks are compared here'
      if (fault === 'font') items[144].fontName = 'caption-font'
      if (fault === 'missing-font') delete items[143].fontName
      if (fault === 'spacing') items[144].transform[5] -= 12
      if (fault === 'indent') items[144].transform[4] -= 40
      if (fault === 'same-native-row') items[143].hasEOL = false
      const result = extractDocument(document(pages))
      const owner = result.units.find((unit) => unit.items.includes('1:143'))!
      expect(owner.items).not.toContain('1:144')
    })
  }
}

for (const sanitized of [false, true]) {
  const referenceInput = (name: string): PdfLayoutPage[] =>
    structuredClone(
      readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
        'caption-example-reference-boundaries.jsonl'
      ).find((entry) => entry.name === name)!.pages
    ).map((page) => ({
      ...page,
      items: page.items.map((part) =>
        !sanitized || part.str.trim()
          ? part
          : {
              str: '',
              width: 0,
              height: 0,
              dir: 'ltr',
              transform: [0, 0, 0, 0, 0, 0],
              hasEOL: part.hasEOL
            }
      )
    }))
  test(`caption retains a wrapped reference to another table, sanitized=${sanitized}`, () => {
    const result = extractDocument(document(referenceInput('mae-caption-table-reference')))
    const owner = result.units.find((unit) => unit.items.includes('1:232'))!
    expect(owner.source).toContain('under the precise boundary from Table 1. Narrow 0 widths')
    expect(owner.items).toContain('1:240')
    expect(owner.items).not.toContain('1:242')
    expect(owner.sourceOnly).toBeUndefined()
  })
  for (const fault of [
    'finished',
    'no-preposition',
    'colon',
    'font',
    'missing-font',
    'spacing',
    'indent',
    'same-native-row'
  ]) {
    if (sanitized && fault !== 'same-native-row') continue
    test(`caption table reference requires continuous native prose (${fault}), sanitized=${sanitized}`, () => {
      const pages = referenceInput('mae-caption-table-reference'),
        items = pages[0].items
      if (fault === 'finished') items[237].str += '.'
      if (fault === 'no-preposition') items[237].str = items[237].str.replace(/from$/u, 'here')
      if (fault === 'colon') items[238].str = items[238].str.replace('Table 1.', 'Table 1:')
      if (fault === 'font') items[238].fontName = 'different-caption-font'
      if (fault === 'missing-font') delete items[238].fontName
      if (fault === 'spacing') for (const part of items.slice(238, 241)) part.transform[5] -= 10
      if (fault === 'indent') for (const part of items.slice(238, 241)) part.transform[4] += 40
      if (fault === 'same-native-row') items[237].hasEOL = false
      const result = extractDocument(document(pages)),
        owner = result.units.find((unit) => unit.items.includes('1:232'))!
      expect(owner.items).not.toContain('1:238')
    })
  }
  test(`styled abbreviation retains its closed numeric example in the body paragraph, sanitized=${sanitized}`, () => {
    const result = extractDocument(document(referenceInput('mae-styled-example-numeric-citation')))
    const owner = result.units.find((unit) => unit.items.includes('1:333'))!
    expect(owner.source).toContain(
      'methods (e.g., [40, 14, 41, 4]) column recorded from independently offsets models.'
    )
    expect(owner.items).toContain('1:335')
    expect(owner.items).toContain('1:337')
    expect(owner.items).toContain('1:349')
    expect(owner.items).not.toContain('1:350')
    expect(owner.sourceOnly).toBeUndefined()
    const keys = result.units.flatMap((unit) => unit.items)
    expect(new Set(keys).size).toBe(keys.length)
  })
  for (const fault of [
    'finished',
    'open-citation',
    'operator',
    'font',
    'missing-font',
    'raised',
    'spacing',
    'indent',
    'same-native-row',
    'short-prose'
  ]) {
    if (sanitized && fault !== 'same-native-row') continue
    test(`numeric example needs closed references and an unfinished native body row (${fault}), sanitized=${sanitized}`, () => {
      const pages = referenceInput('mae-styled-example-numeric-citation'),
        items = pages[0].items
      if (fault === 'finished') items[334].str += '.'
      if (fault === 'open-citation') items[337].str = items[337].str.replace('])', ']')
      if (fault === 'operator') items[337].str = '., [x + y]) enable benefits from exponentially'
      if (fault === 'font') items[337].fontName = 'different-body-font'
      if (fault === 'missing-font') delete items[335].fontName
      if (fault === 'raised') items[336].transform[5] += 1
      if (fault === 'spacing') for (const part of items.slice(335, 350)) part.transform[5] -= 12
      if (fault === 'indent') for (const part of items.slice(335, 338)) part.transform[4] += 40
      if (fault === 'same-native-row') items[334].hasEOL = false
      if (fault === 'short-prose') items[337].str = '., [40, 14, 41, 4]) column recorded'
      const result = extractDocument(document(pages)),
        owner = result.units.find((unit) => unit.items.includes('1:335'))!
      expect(owner.items).not.toContain('1:337')
    })
  }
}

for (const sanitized of [false, true]) {
  const gutterInput = (name: string): PdfLayoutPage[] =>
    structuredClone(
      readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
        'narrow-gutter-prose-ownership.jsonl'
      ).find((entry) => entry.name === name)!.pages
    ).map((page) => ({
      ...page,
      items: page.items.map((part) =>
        !sanitized || part.str.trim()
          ? part
          : {
              str: '',
              width: 0,
              height: 0,
              dir: 'ltr',
              transform: [0, 0, 0, 0, 0, 0],
              hasEOL: part.hasEOL
            }
      )
    }))
  test(`narrow gutter does not give a numeric table ownership of the adjoining body paragraph, sanitized=${sanitized}`, () => {
    const result = extractDocument(document(gutterInput('synthetic-prose-beside-numeric-table')))
    const owner = result.units.find((unit) => unit.items.includes('1:126'))!
    expect(owner.source).toContain(
      'measureme to the updates of the sentence. The node is to header if sequence single'
    )
    expect(owner.source).toContain(
      'independently the count and the ordered to per-term co-reference properties'
    )
    expect(owner.source).toMatch(/collections movement of the updates\.$/u)
    expect(owner.items).toContain('1:149')
    expect(owner.items).not.toContain('1:150')
    expect(owner.sourceOnly).toBeUndefined()
    for (const key of ['1:5', '1:7', '1:9', '1:11', '1:12', '1:14', '1:16', '1:18']) {
      const cell = result.units.find((unit) => unit.items.includes(key))!
      expect(cell.items).toEqual([key])
      expect(cell.items).not.toContain('1:126')
    }
    const keys = result.units.flatMap((unit) => unit.items)
    expect(new Set(keys).size).toBe(keys.length)
  })
  test(`independent carbon-emission prose retains inline subscripts beside the table, sanitized=${sanitized}`, () => {
    const result = extractDocument(
      document(gutterInput('synthetic-carbon-prose-beside-numeric-table'))
    )
    const owner = result.units.find((unit) => unit.items.includes('1:164'))!
    expect(owner.source).toContain(
      'altered on the repeated of the data simple used to train the set-work.'
    )
    expect(owner.source).toContain('0.057 kg CO2eq/ROw control to 27 jOB2eq and CUE')
    expect(owner.source).toMatch(/maximum for the task of update measureme:$/u)
    expect(owner.items).toContain('1:192')
    expect(owner.items).not.toContain('1:193')
    expect(owner.sourceOnly).toBeUndefined()
    expect(result.units.find((unit) => unit.items.includes('1:0'))!.source).toBe('7B 13B 33B 65B')
    expect(result.units.find((unit) => unit.items.includes('1:16'))!.source).toBe('her/her/she')
    expect(result.units.find((unit) => unit.items.includes('1:25'))!.source).toBe('his/map/he')
  })
  for (const fault of [
    'missing-font',
    'unknown-peer-fonts',
    'finished-peers',
    'short-peers',
    'no-native-eols',
    'rotated-peer',
    'raised-run',
    'overlap',
    'numeric-row'
  ]) {
    if (sanitized && fault !== 'no-native-eols') continue
    test(`exterior prose requires measured native body wraps (${fault}), sanitized=${sanitized}`, () => {
      const pages = gutterInput('synthetic-prose-beside-numeric-table'),
        items = pages[0].items
      if (fault === 'missing-font') for (const part of items.slice(126, 150)) delete part.fontName
      if (fault === 'unknown-peer-fonts')
        for (const [i, part] of items.slice(126, 150).entries()) part.fontName = `isolated-${i}`
      if (fault === 'finished-peers') for (const part of items.slice(126, 150)) part.str += '.'
      if (fault === 'short-peers')
        for (const part of items.slice(126, 150)) part.str = 'Short label'
      if (fault === 'no-native-eols') for (const part of items.slice(126, 150)) part.hasEOL = false
      if (fault === 'rotated-peer') for (const part of items.slice(126, 150)) part.transform[1] = 2
      if (fault === 'raised-run') items[135].transform[5] += 4
      if (fault === 'overlap') for (const part of items.slice(126, 150)) part.transform[4] -= 15
      if (fault === 'numeric-row')
        for (const part of items.slice(126, 150)) part.str = '1 2 3 4 5 6'
      const result = extractDocument(document(pages)),
        owner = result.units.find((unit) => unit.items.includes('1:126'))!
      expect(owner.items).not.toContain('1:149')
    })
  }
}

for (const sanitized of [false, true]) {
  const terminalReferenceInput = (name: string): PdfLayoutPage[] =>
    structuredClone(
      readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
        'terminal-numbered-references.jsonl'
      ).find((entry) => entry.name === name)!.pages
    ).map((page) => ({
      ...page,
      items: page.items.map((part) =>
        !sanitized || part.str.trim()
          ? part
          : {
              str: '',
              width: 0,
              height: 0,
              dir: 'ltr',
              transform: [0, 0, 0, 0, 0, 0],
              hasEOL: part.hasEOL
            }
      )
    }))
  test.each(['continuous', 'finished sentence', 'different font'])(
    `terminal figure locator may carry its preposition, sanitized=${sanitized}: %s`,
    (shape) => {
      const pages = terminalReferenceInput('synthetic-terminal-figure-reference')
      const before = pages[0].items[178]
      const tail = pages[0].items[179]
      before.str = 'The result of the normalized measurement is displayed'
      tail.str = 'in Figure 1.'
      if (shape === 'finished sentence') before.str += '.'
      if (shape === 'different font') tail.fontName = 'independent-caption-font'

      const result = extractDocument(document(pages))
      const owner = result.units.find((unit) => unit.items.includes('1:178'))!
      expect(owner.items.includes('1:179')).toBe(shape === 'continuous')
      if (shape === 'continuous') expect(owner.source).toContain('displayed in Figure 1.')
    }
  )

  for (const [name, before, tail, following, sentence] of [
    [
      'synthetic-terminal-figure-reference',
      178,
      179,
      181,
      'This measureme is measures in Figure 1.'
    ],
    ['synthetic-terminal-table-reference', 259, 260, 262, 'Results are shown in Table 6.']
  ] as const) {
    test(`short terminal numbered reference stays in its unfinished native paragraph (${name}), sanitized=${sanitized}`, () => {
      const result = extractDocument(document(terminalReferenceInput(name)))
      const owner = result.units.find((unit) => unit.items.includes(`1:${before}`))!
      expect(owner.source).toContain(sentence)
      expect(owner.items).toContain(`1:${tail}`)
      expect(owner.items).not.toContain(`1:${following}`)
      expect(owner.sourceOnly).toBeUndefined()
      const caption = result.units.find((unit) =>
        unit.source.startsWith(name.includes('figure') ? 'Figure 1:' : 'Table 6:')
      )!
      expect(caption).toBeDefined()
      expect(caption.items).not.toContain(`1:${tail}`)
      const keys = result.units.flatMap((unit) => unit.items)
      expect(new Set(keys).size).toBe(keys.length)
    })
    for (const fault of [
      'finished',
      'no-preposition',
      'colon-caption',
      'no-dot',
      'standalone-number',
      'font',
      'missing-font',
      'spacing',
      'indent',
      'same-native-row'
    ]) {
      if (sanitized && fault !== 'same-native-row') continue
      test(`terminal reference requires a closed locator and continuous native prose (${name}, ${fault}), sanitized=${sanitized}`, () => {
        const pages = terminalReferenceInput(name),
          items = pages[0].items
        if (fault === 'finished') items[before].str += '.'
        if (fault === 'no-preposition')
          items[before].str = items[before].str.replace(/in$/u, 'here')
        if (fault === 'colon-caption') items[tail].str = items[tail].str.replace(/\.$/u, ':')
        if (fault === 'no-dot') items[tail].str = items[tail].str.replace(/\.$/u, '')
        if (fault === 'standalone-number') items[tail].str = '1.'
        if (fault === 'font') items[tail].fontName = 'independent-caption-font'
        if (fault === 'missing-font') delete items[tail].fontName
        if (fault === 'spacing') items[tail].transform[5] -= 12
        if (fault === 'indent') items[tail].transform[4] += 40
        if (fault === 'same-native-row') items[before].hasEOL = false
        const result = extractDocument(document(pages)),
          owner = result.units.find((unit) => unit.items.includes(`1:${before}`))!
        expect(owner.items).not.toContain(`1:${tail}`)
      })
    }
  }
}

for (const sanitized of [false, true]) {
  const hangingInput = (): PdfLayoutPage[] =>
    structuredClone(
      readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
        'hanging-numbered-continuations.jsonl'
      )[0].pages
    ).map((page) => ({
      ...page,
      items: page.items.map((part) =>
        !sanitized || part.str.trim()
          ? part
          : {
              str: '',
              width: 0,
              height: 0,
              dir: 'ltr',
              transform: [0, 0, 0, 0, 0, 0],
              hasEOL: part.hasEOL
            }
      )
    }))
  test(`numbered hanging prose retains two-letter starts and completed-sentence tails, sanitized=${sanitized}`, () => {
    const result = extractDocument(document(hangingInput()))
    const second = result.units.find((unit) => unit.items.includes('1:38'))!
    const third = result.units.find((unit) => unit.items.includes('1:42'))!
    expect(second.items).toEqual(['1:38', '1:39', '1:40', '1:41'])
    expect(second.source).toContain('control the use of within clear document.')
    expect(second.source).toMatch(/link are more chapter used\.$/u)
    expect(third.items).toEqual(['1:42', '1:43', '1:44'])
    expect(third.source).toContain('cue trace in the node fit')
    expect(third.source).toMatch(
      /This may regions that equal parent columns more classification document\.$/u
    )
    expect(third.sourceOnly).toBeUndefined()
    expect(result.units.find((unit) => unit.items.includes('1:36'))!.items).toEqual([
      '1:36',
      '1:37'
    ])
    expect(third.items).not.toContain('1:45')
    expect(new Set(result.units.flatMap((unit) => unit.items)).size).toBe(
      result.units.flatMap((unit) => unit.items).length
    )
  })
  for (const fault of [
    'no-peer',
    'finished',
    'one-letter',
    'short-first-wrap',
    'spacing',
    'indent',
    'font',
    'missing-font',
    'raised',
    'rotated'
  ]) {
    test(`two-letter numbered continuation requires native list proof (${fault}), sanitized=${sanitized}`, () => {
      const pages = hangingInput(),
        items = pages[0].items
      if (fault === 'no-peer') {
        items[36].str = items[36].str.replace('1.', 'Observation:')
        items[38].str = items[38].str.replace('2.', 'Observation:')
      }
      if (fault === 'finished') items[42].str += '.'
      if (fault === 'one-letter') items[43].str = items[43].str.replace(/^in /u, 'i ')
      if (fault === 'short-first-wrap') items[43].str = 'in the heat map.'
      if (fault === 'spacing') for (const part of items.slice(43, 45)) part.transform[5] -= 10
      if (fault === 'indent') for (const part of items.slice(43, 45)) part.transform[4] += 15
      if (fault === 'font') items[43].fontName = 'other-body'
      if (fault === 'missing-font') delete items[43].fontName
      if (fault === 'raised') items[43].transform[5] += 6
      if (fault === 'rotated') items[43].transform[1] = 2
      const result = extractDocument(document(pages))
      expect(result.units.find((unit) => unit.items.includes('1:42'))!.items).not.toContain('1:43')
    })
  }
  for (const fault of [
    'next-number',
    'paragraph-gap',
    'font',
    'missing-font',
    'indent',
    'raised',
    'rotated'
  ]) {
    test(`established numbered wrap preserves following structural boundaries (${fault}), sanitized=${sanitized}`, () => {
      const pages = hangingInput(),
        items = pages[0].items
      if (fault === 'next-number')
        items[44].str =
          '4. This may suggest that later layers extract more discriminative features.'
      if (fault === 'paragraph-gap') items[44].transform[5] -= 10
      if (fault === 'font') items[44].fontName = 'independent-body'
      if (fault === 'missing-font') delete items[44].fontName
      if (fault === 'indent') items[44].transform[4] += 15
      if (fault === 'raised') items[44].transform[5] += 6
      if (fault === 'rotated') items[44].transform[1] = 2
      const result = extractDocument(document(pages)),
        owner = result.units.find((unit) => unit.items.includes('1:42'))!
      expect(owner.items).toContain('1:43')
      expect(owner.items).not.toContain('1:44')
    })
  }
}

for (const sanitized of [false, true]) {
  const statementInput = (pageNumber: number): PdfLayoutPage[] =>
    structuredClone(
      readPdfTranslationCases<{ name: string; pages: PdfLayoutPage[] }>(
        'hanging-statement-body.jsonl'
      ).find((entry) => entry.name === `synthetic-hanging-statement-page${pageNumber}`)!.pages
    ).map((page) => ({
      ...page,
      items: page.items.map((part) =>
        !sanitized || part.str.trim()
          ? part
          : {
              str: '',
              width: 0,
              height: 0,
              dir: 'ltr',
              transform: [0, 0, 0, 0, 0, 0],
              hasEOL: part.hasEOL
            }
      )
    }))
  test(`hanging styled statement keeps a scripted title and same-row body, sanitized=${sanitized}`, () => {
    const result = extractDocument(document(statementInput(1)))
    const owner = result.units.find((unit) => unit.items.includes('1:92'))!
    expect(owner.items).toEqual(['1:92', '1:93', '1:95', '1:97', '1:98', '1:99'])
    expect(owner.source).toContain(
      'Distinct to layout common, the run controlled are not equivalent.'
    )
    expect(owner.sourceOnly).toBeUndefined()
    expect(owner.items).not.toContain('1:90')
    expect(owner.items).not.toContain('1:100')
  })
  test(`hanging styled statement retains each section-linked record and its final short row, sanitized=${sanitized}`, () => {
    const result = extractDocument(document(statementInput(2)))
    const records = [
      [18, 20, 21, 22, 23],
      [25, 27, 28, 29, 30],
      [32, 34, 35, 36]
    ]
    for (const items of records) {
      const owner = result.units.find((unit) => unit.items.includes(`1:${items[0]}`))!
      expect(owner.items).toEqual(items.map((item) => `1:${item}`))
      expect(owner.sourceOnly).toBeUndefined()
    }
    expect(result.units.find((unit) => unit.items.includes('1:18'))!.source).toMatch(
      /observation independently narrow than Path\.$/u
    )
    expect(result.units.find((unit) => unit.items.includes('1:25'))!.source).toContain(
      'continuation the record de-map stable'
    )
    expect(result.units.find((unit) => unit.items.includes('1:32'))!.source).toMatch(
      /controlled node analysis\.$/u
    )
    expect(new Set(result.units.flatMap((unit) => unit.items)).size).toBe(
      result.units.flatMap((unit) => unit.items).length
    )
  })
  test(`hanging styled statement retains its existing cross-page continuation, sanitized=${sanitized}`, () => {
    const pages = [...statementInput(1), ...statementInput(2).map((page) => ({ ...page, page: 2 }))]
    const owner = extractDocument(document(pages)).units.find((unit) =>
      unit.items.includes('1:92')
    )!
    expect(owner.items).toEqual([
      '1:92',
      '1:93',
      '1:95',
      '1:97',
      '1:98',
      '1:99',
      '2:1',
      '2:2',
      '2:4',
      '2:5'
    ])
    expect(owner.source).toMatch(/collections less than they would be when using record index\.$/u)
    expect(owner.items).not.toContain('2:7')
  })
  for (const fault of [
    'no-style-return',
    'missing-label-font',
    'missing-body-font',
    'missing-script-font',
    'label-not-statement',
    'finished-body',
    'script-letter',
    'raised-script',
    'spacing',
    'indent',
    'right-edge',
    'continuation-font',
    'raised-body',
    'rotated',
    'intervening'
  ]) {
    test(`hanging styled statement requires native body continuity (${fault}), sanitized=${sanitized}`, () => {
      const pages = statementInput(1),
        items = pages[0].items
      if (fault === 'no-style-return') items[97].fontName = items[92].fontName
      if (fault === 'missing-label-font') delete items[92].fontName
      if (fault === 'missing-body-font') delete items[97].fontName
      if (fault === 'missing-script-font') delete items[93].fontName
      if (fault === 'label-not-statement') items[95].str = items[95].str.replace(/\.$/u, ':')
      if (fault === 'finished-body') items[97].str += '.'
      if (fault === 'script-letter') items[93].str = 'x'
      if (fault === 'raised-script') items[93].transform[5] += 7
      if (fault === 'spacing') for (const part of items.slice(98, 100)) part.transform[5] -= 10
      if (fault === 'indent') for (const part of items.slice(98, 100)) part.transform[4] += 15
      if (fault === 'right-edge') items[98].width -= 35
      if (fault === 'continuation-font') items[98].fontName = 'independent-body'
      if (fault === 'raised-body') items[98].transform[5] += 6
      if (fault === 'rotated') items[98].transform[1] = 2
      if (fault === 'intervening')
        items[96] = {
          ...items[96],
          str: 'x',
          width: 5,
          height: 10,
          transform: [10, 0, 0, 10, 530, 84.056]
        }
      const result = extractDocument(document(pages))
      expect(result.units.find((unit) => unit.items.includes('1:92'))!.items).not.toContain('1:98')
    })
  }
}

type ParagraphFlowCase = {
  name: string
  pages: PdfLayoutPage[]
  separate: [string, string][]
  together: [string, string][]
  sourceOnlyTogether?: boolean
  orderedStarts?: string[]
}
const paragraphFlowCases = [
  'paragraph-spacing-and-reference-flow.jsonl',
  'wrapped-inline-definition-and-modifier.jsonl',
  'parenthetical-styled-variables-native.jsonl',
  'leading-greek-prose-wrap.jsonl',
  'top-floating-figures-native.jsonl',
  'numbered-bibliography-native-wraps.jsonl',
  'page-start-numbered-prose-wrap.jsonl',
  'serial-multiline-subfigure-captions.jsonl',
  'wrapped-styled-paragraph-start.jsonl',
  'wrapped-abbreviation-styled-body.jsonl',
  'spacing-grave-native-prose.jsonl'
].flatMap((file) => readPdfTranslationCases<ParagraphFlowCase>(file))
for (const fault of [
  'finished',
  'unrelated-tail',
  'paragraph-gap',
  'raised',
  'small',
  'operator',
  'missing-font',
  'rotation',
  'native-gap',
  'distant'
] as const) {
  test(`a leading Greek quantity needs complete body-wrap proof (${fault})`, () => {
    const pages = structuredClone(
        readPdfTranslationCases<ParagraphFlowCase>('leading-greek-prose-wrap.jsonl')[0].pages
      ),
      items = pages[0].items
    if (fault === 'finished') items[0].str += '.'
    if (fault === 'unrelated-tail') items[0].str = items[0].str.replace('further', 'stable')
    if (fault === 'paragraph-gap') items[0].transform[5] += 15
    if (fault === 'raised') items[1].transform[5] += 4
    if (fault === 'small') {
      items[1].height = 7
      items[1].transform[0] = 7
      items[1].transform[3] = 7
    }
    if (fault === 'operator') items[1].str = 'σ ='
    if (fault === 'missing-font') delete items[1].fontName
    if (fault === 'rotation') items[1].transform = [0, 10, -10, 0, 40, 488]
    if (fault === 'native-gap') items[2].str = 'unexplained'
    if (fault === 'distant') items[1].transform[4] -= 20
    const result = extractDocument({ pages }),
      symbol = result.units.find((unit) => unit.items.includes('1:1')),
      body = result.units.find((unit) => unit.items.includes('1:3'))
    expect(symbol).toBeDefined()
    expect(body).toBeDefined()
    expect(symbol).not.toBe(body)
    expect(result.units.flatMap((unit) => unit.items).toSorted()).toEqual(
      pages
        .flatMap((page) =>
          page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : []))
        )
        .toSorted()
    )
  })
}
for (const fixture of paragraphFlowCases) {
  for (const sanitized of [false, true]) {
    test(`synthetic paragraph spacing and reference flow: ${fixture.name}, sanitized=${sanitized}`, () => {
      const pages = structuredClone(fixture.pages).map((page) => ({
        ...page,
        items: page.items.map((part) =>
          !sanitized || part.str.trim()
            ? part
            : {
                str: '',
                width: 0,
                height: 0,
                dir: 'ltr',
                transform: [0, 0, 0, 0, 0, 0],
                hasEOL: part.hasEOL
              }
        )
      }))
      const result = extractDocument({ pages })
      const owner = (key: string) => result.units.find((unit) => unit.items.includes(key))!
      for (const [left, right] of fixture.separate) {
        expect(owner(left), left).toBeDefined()
        expect(owner(right), right).toBeDefined()
        expect(owner(left), `${left} must not consume the neighboring paragraph`).not.toBe(
          owner(right)
        )
      }
      for (const [left, right] of fixture.together) {
        expect(owner(left), left).toBeDefined()
        expect(owner(left), `${left} must keep its native continuation`).toBe(owner(right))
        expect(owner(left).sourceOnly).toBe(fixture.sourceOnlyTogether ? true : undefined)
      }
      if (fixture.orderedStarts) {
        const indices = fixture.orderedStarts.map((key) => result.units.indexOf(owner(key)))
        expect(indices).toEqual([...indices].sort((a, b) => a - b))
        expect(new Set(indices).size).toBe(indices.length)
      }
      const owned = result.units.flatMap((unit) => unit.items)
      const expected = pages.flatMap((page) =>
        page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : []))
      )
      expect(owned.slice().sort()).toEqual(expected.sort())
      expect(new Set(owned).size).toBe(owned.length)
      for (const unit of result.units) {
        expect(unit.originalStrings).toEqual(
          unit.items.map((key) => {
            const [p, index] = key.split(':').map(Number)
            return pages[p - 1].items[index].str
          })
        )
      }
    })
  }
}

for (const fault of [
  'finished-body',
  'paragraph-gap',
  'missing-variable-font',
  'raised-variable',
  'variable-gap',
  'operator',
  'minus-expression',
  'rotation',
  'unclosed-name',
  'native-order'
] as const) {
  test(`a styled parenthetical name needs native body-variable proof (${fault})`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find(
        (entry) => entry.name === 'parenthetical-styled-name-with-body-variables'
      )!.pages
    )
    const items = pages[0].items
    if (fault === 'finished-body') items[2].str += '.'
    if (fault === 'paragraph-gap') items[2].transform[5] += 10
    if (fault === 'missing-variable-font') delete items[7].fontName
    if (fault === 'raised-variable') items[7].transform[5] += 3
    if (fault === 'variable-gap') items[7].transform[4] += 4
    if (fault === 'operator') items[8].str = '='
    if (fault === 'minus-expression') items[11].str += ' x - y'
    if (fault === 'rotation') items[7].transform[2] = 1
    if (fault === 'unclosed-name') items[5].str = items[5].str.replace(')', '')
    if (fault === 'native-order') [items[7], items[8]] = [items[8], items[7]]
    const result = extractDocument({ pages })
    const owner = (key: string) => result.units.find((unit) => unit.items.includes(key))!
    expect(owner('1:0')).not.toBe(owner('1:3'))
  })
}

for (const fault of [
  'finished-tail',
  'no-connector',
  'old-native-tail',
  'unlabelled-float',
  'incomplete-caption',
  'body-sized-plot-text',
  'missing-plot-font',
  'vertical-symbol',
  'caption-font',
  'rotated-plot-text',
  'outside-column',
  'extra-body-line',
  'extra-equation',
  'different-body-font',
  'different-column',
  'caption-body-gap'
] as const) {
  test(`floating page figures need complete native ownership (${fault})`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find(
        (entry) => entry.name === 'two-floating-figures-before-page-continuation'
      )!.pages
    )
    const items = pages[1].items
    if (fault === 'finished-tail') pages[0].items[2].str += '.'
    if (fault === 'no-connector') pages[0].items[2].str += ' evidence'
    if (fault === 'old-native-tail')
      pages[0].items.push({
        ...pages[0].items[2],
        str: 'Unknown native tail.',
        transform: [10.9589, 0, 0, 10.9589, 108, 60]
      })
    if (fault === 'unlabelled-float') items[79].str = items[79].str.replace(/^Figure/u, 'Diagram')
    if (fault === 'incomplete-caption') items[220].str = items[220].str.replace(/[.]$/u, '')
    if (fault === 'body-sized-plot-text') {
      items[12].height = pages[0].items[0].height
      items[12].transform[0] = items[12].transform[3] = pages[0].items[0].height
    }
    if (fault === 'missing-plot-font') delete items[12].fontName
    if (fault === 'vertical-symbol') items[26].str = 'x = y'
    if (fault === 'caption-font') items[79].fontName = 'unrelated-caption'
    if (fault === 'rotated-plot-text') items[12].transform[2] = 1
    if (fault === 'outside-column') items[12].transform[4] = 20
    if (fault === 'extra-body-line' || fault === 'extra-equation') {
      items[218] = {
        ...items[220],
        str: fault === 'extra-body-line' ? 'Unrelated paragraph stays independent.' : 'x = y + z',
        transform: [10.9589, 0, 0, 10.9589, 108, 260]
      }
    }
    if (fault === 'different-body-font') items[221].fontName = 'unrelated-body'
    if (fault === 'different-column') items[221].transform[4] += 20
    if (fault === 'caption-body-gap') {
      for (const item of items.slice(221, 261)) item.transform[5] -= 10
    }
    const result = extractDocument({ pages })
    const owner = (key: string) => result.units.find((unit) => unit.items.includes(key))!
    expect(owner('1:0')).not.toBe(owner('2:221'))
  })
}

for (const fault of [
  'none',
  'missing-font',
  'different-font',
  'font-size',
  'horizontal-gap',
  'baseline',
  'wide-mark',
  'rotation',
  'not-a-vowel',
  'native-order'
] as const) {
  test(`a spacing grave needs adjacent native word proof (${fault})`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find((entry) => entry.name === 'spacing-grave-native-prose')!.pages
    )
    const items = pages[0].items
    if (fault === 'missing-font') delete items[2].fontName
    if (fault === 'different-font') items[2].fontName = 'unrelated-body'
    if (fault === 'font-size') {
      items[2].height *= 1.1
      items[2].transform[0] *= 1.1
      items[2].transform[3] *= 1.1
    }
    if (fault === 'horizontal-gap') items[2].transform[4] += 3
    if (fault === 'baseline') items[2].transform[5] += 2
    if (fault === 'wide-mark') items[2].width = 6
    if (fault === 'rotation') items[2].transform[2] = 1
    if (fault === 'not-a-vowel') items[3].str = items[3].str.replace(/^a/u, 'q')
    if (fault === 'native-order') [items[2], items[3]] = [items[3], items[2]]
    const result = extractPage(pages[0])
    const source = result.blocks
      .flatMap((block) => block.lines)
      .map((line) => line.text)
      .join('\n')
    expect(source.includes('Cova`ava')).toBe(fault === 'none')
  })
}

for (const fault of [
  'finished-body',
  'paragraph-gap',
  'different-column',
  'body-font',
  'missing-font',
  'open-acronym',
  'symbolic-acronym',
  'styled-symbol',
  'raised-style',
  'unfinished-native-row',
  'overlap'
] as const) {
  test(`a wrapped acronym needs complete native body continuity (${fault})`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find((entry) => entry.name === 'wrapped-abbreviation-styled-body')!.pages
    )
    const items = pages[0].items
    if (fault === 'finished-body') items[61].str += '.'
    if (fault === 'paragraph-gap') items[61].transform[5] += 10
    if (fault === 'different-column') items[61].transform[4] += 25
    if (fault === 'body-font') items[61].fontName = 'unrelated-body'
    if (fault === 'missing-font') delete items[64].fontName
    if (fault === 'open-acronym') items[62].str = items[62].str.replace(')', '')
    if (fault === 'symbolic-acronym') items[62].str = 'normalization (x)'
    if (fault === 'styled-symbol') items[64].str = 'x'
    if (fault === 'raised-style') items[64].transform[5] += 3
    if (fault === 'unfinished-native-row') items[62].hasEOL = true
    if (fault === 'overlap') items[64].transform[4] -= 5
    const result = extractDocument({ pages })
    const owner = (key: string) => result.units.find((unit) => unit.items.includes(key))!
    expect(owner('1:61')).not.toBe(owner('1:62'))
  })
}

for (const fault of [
  'none',
  'missing-font',
  'font-size',
  'horizontal-gap',
  'baseline',
  'wide-mark',
  'rotation',
  'not-a-base',
  'native-order'
] as const) {
  test(`spacing circumflex order requires adjacent native accent proof (${fault})`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find((entry) => entry.name === 'serial-multiline-subfigure-captions')!
        .pages
    )
    const items = pages[0].items
    if (fault === 'missing-font') delete items[13].fontName
    if (fault === 'font-size') {
      items[13].height *= 1.1
      items[13].transform[0] *= 1.1
      items[13].transform[3] *= 1.1
    }
    if (fault === 'horizontal-gap') items[13].transform[4] += 3
    if (fault === 'baseline') items[13].transform[5] = items[14].transform[5]
    if (fault === 'wide-mark') items[13].width = items[14].width * 2
    if (fault === 'rotation') items[13].transform[2] = 1
    if (fault === 'not-a-base') items[14].str = 'pq'
    if (fault === 'native-order') [items[13], items[14]] = [items[14], items[13]]
    const result = extractPage(pages[0])
    const rows = result.blocks.flatMap((block) => block.lines)
    const source = rows.map((row) => row.text).join('\n')
    expect(source.includes('(x.ˆ4)ˆ4')).toBe(fault === 'none')
  })
}

for (const fault of [
  'finished-context',
  'ordinary-leading',
  'closing-font',
  'open-lead',
  'body-font',
  'rotation',
  'displaced-close'
] as const) {
  test(`a wrapped styled paragraph start needs spacing and a closed return to body (${fault})`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find((entry) => entry.name === 'wrapped-styled-paragraph-start')!.pages
    )
    const items = pages[0].items
    if (fault === 'finished-context') items[16].str = items[16].str.replace(/\.$/u, ',')
    if (fault === 'ordinary-leading') for (const part of items.slice(18)) part.transform[5] += 5.48
    if (fault === 'closing-font') items[19].fontName = 'unrelated-style'
    if (fault === 'open-lead') items[19].str = items[19].str.replace(/\.$/u, ',')
    if (fault === 'body-font') items[21].fontName = 'unrelated-body'
    if (fault === 'rotation') items[19].transform[1] = 1
    if (fault === 'displaced-close') items[19].transform[4] += 5
    const result = extractDocument({ pages })
    const owner = (key: string) => result.units.find((unit) => unit.items.includes(key))!
    expect(owner('1:16')).toBe(owner('1:18'))
  })
}

for (const fault of [
  'parent-caption',
  'serial-marker',
  'font',
  'missing-font',
  'rotation',
  'column',
  'unfinished',
  'body-gap',
  'overlapping-object',
  'unresolved-radical'
] as const) {
  test(`multiline subfigure captions require a complete native grid (${fault})`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find((entry) => entry.name === 'serial-multiline-subfigure-captions')!
        .pages
    )
    const items = pages[0].items
    if (fault === 'parent-caption')
      items[67].str = 'Independent body paragraph without a figure label.'
    if (fault === 'serial-marker') items[6].str = items[6].str.replace('(b)', '(h)')
    if (fault === 'font') items[6].fontName = 'other-caption'
    if (fault === 'missing-font') delete items[4].fontName
    if (fault === 'rotation') items[4].transform[2] = 1
    if (fault === 'column') items[4].width += 50
    if (fault === 'unfinished') items[4].str = items[4].str.replace(/\.$/u, '')
    if (fault === 'body-gap') items[3].transform[5] -= 12
    if (fault === 'unresolved-radical') items[53].transform[4] += 5
    if (fault === 'overlapping-object')
      items.splice(5, 0, {
        ...items[4],
        str: 'Independent native object',
        transform: [9, 0, 0, 9, 240, 590],
        width: 100
      })
    const result = extractDocument({ pages })
    expect(result.units.find((unit) => unit.items.includes('1:2'))!.items).not.toEqual([
      '1:2',
      '1:3',
      '1:4'
    ])
  })
}

for (const fault of [
  'transition',
  'first-number',
  'finished',
  'font',
  'missing-font',
  'spacing',
  'indent',
  'intervening',
  'rotated',
  'not-page-start'
] as const) {
  test(`page-start numbered prose requires native continuation proof (${fault})`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find((entry) => entry.name === 'page-start-numbered-prose-wrap')!.pages
    )
    const items = pages[0].items
    if (fault === 'transition')
      items[1].str = items[1].str.replace('Finally, we', 'Ordinary section title')
    if (fault === 'first-number') items[1].str = items[1].str.replace(/^7\./u, '1.')
    if (fault === 'finished') items[1].str += '.'
    if (fault === 'font') items[2].fontName = 'other-body'
    if (fault === 'missing-font') delete items[2].fontName
    if (fault === 'spacing') for (const part of items.slice(2, 5)) part.transform[5] -= 10
    if (fault === 'indent') for (const part of items.slice(2, 5)) part.transform[4] += 15
    if (fault === 'rotated') items[2].transform[1] = 2
    if (fault === 'not-page-start') for (const part of items) part.transform[5] -= 140
    if (fault === 'intervening')
      items.splice(2, 0, {
        ...items[2],
        str: 'Independent object',
        width: 40,
        transform: [10, 0, 0, 10, 540, 695]
      })
    const result = extractDocument({ pages })
    expect(result.units.find((unit) => unit.items.includes('1:1'))!.items).not.toContain(
      `1:${fault === 'intervening' ? 3 : 2}`
    )
  })
}

for (const kind of ['figure-number', 'author-citation'] as const) {
  for (const fault of ['paragraph-gap', 'font', 'intervening-native-item'] as const) {
    test(`wrapped ${kind} requires native continuation proof (${fault})`, () => {
      const pages = structuredClone(
        paragraphFlowCases.find(
          (entry) =>
            entry.name === (kind === 'figure-number' ? 'body-boundaries-1' : 'body-boundaries-2')
        )!.pages
      )
      const items = pages[0].items
      const previous = kind === 'figure-number' ? 90 : 155
      const next = previous + 1
      if (fault === 'paragraph-gap') for (const part of items.slice(next)) part.transform[5] -= 8
      if (fault === 'font') items[next].fontName = 'independent-numbered-record'
      if (fault === 'intervening-native-item')
        items.splice(next, 0, {
          ...items[next],
          str: 'Independent native object',
          width: 90,
          transform: [10, 0, 0, 10, 480, items[next].transform[5] + 4]
        })
      const right = next + (fault === 'intervening-native-item' ? 1 : 0)
      const result = extractDocument({ pages })
      const owner = result.units.find((unit) => unit.items.includes(`1:${previous}`))!
      expect(owner.items).not.toContain(`1:${right}`)
    })
  }
}

for (const fault of ['raised', 'missing-font', 'function-argument'] as const) {
  test(`small capitals require baseline and closed prose proof (${fault})`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find((entry) => entry.name === 'small-capital-parenthesized-body-name')!
        .pages
    )
    const items = pages[0].items
    if (fault === 'raised') for (const part of items.slice(47, 50)) part.transform[5] += 3
    if (fault === 'missing-font') delete items[47].fontName
    if (fault === 'function-argument') items[50].str = '+ x) for further calculations'
    const result = extractDocument({ pages })
    const owner = result.units.find((unit) => unit.items.includes('1:46'))!
    expect(owner.items).not.toContain('1:50')
  })
}

for (const fault of ['none', 'same-baseline', 'body-size', 'variable-power'] as const) {
  test(`sentence footnote token boundary requires native script proof (${fault})`, () => {
    const body =
      fault === 'variable-power'
        ? 'The equation variable x.'
        : 'Inspect the measured results in Table 6.'
    const parts = [
      { ...item(body, 40, 150, 200), fontName: 'body' },
      {
        ...item(
          '3',
          240,
          fault === 'same-baseline' ? 150 : 146.3,
          3.5,
          fault === 'body-size' ? 10 : 7
        ),
        fontName: 'body'
      }
    ]
    const result = extractDocument({ pages: [page(parts)] })
    const text = result.units.map((unit) => unit.source).join(' ')
    expect(text).toBe(body + (fault === 'none' ? ' ' : '') + '3')
  })
}

for (const kind of ['variable', 'operator'] as const) {
  for (const fault of ['baseline', 'font'] as const) {
    test(`inline ${kind} definition requires same-row prose proof (${fault})`, () => {
      const pages = structuredClone(
        paragraphFlowCases.find(
          (entry) =>
            entry.name === (kind === 'variable' ? 'inline-copular-definition' : 'body-boundaries-5')
        )!.pages
      )
      const items = pages[0].items
      const first = kind === 'variable' ? 179 : 216
      const subject = kind === 'variable' ? 181 : 217
      const body = kind === 'variable' ? 183 : 221
      if (fault === 'baseline') items[subject].transform[5] += 3
      if (fault === 'font') items[body].fontName = 'independent-body-font'
      const result = extractDocument({ pages })
      const owner = result.units.find((unit) => unit.items.includes(`1:${first}`))!
      expect(owner.items).not.toContain(`1:${body}`)
    })
  }
  test(`symbolic ${kind} definition retains its formula and separate prose ownership`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find(
        (entry) =>
          entry.name === (kind === 'variable' ? 'inline-copular-definition' : 'body-boundaries-5')
      )!.pages
    )
    const first = kind === 'variable' ? 181 : 216
    const body = kind === 'variable' ? 183 : 221
    // Replace the entire native row, not just its first prose run: leaving the
    // original explanations and operands would not create a standalone formula.
    pages[0].items = pages[0].items.slice(first, body + 1)
    const rhs = pages[0].items.at(-1)!
    Object.assign(rhs, { str: '= z + q', width: 35, hasEOL: true })
    pages[0].items.push({
      ...rhs,
      str: 'Independent prose follows the displayed definition.',
      width: 210,
      transform: [...rhs.transform.slice(0, 4), 108, rhs.transform[5] - 22]
    })
    const result = extractDocument({ pages })
    expect(result.units).toHaveLength(2)
    expect(result.units[0].sourceOnly).toBe(true)
    expect(result.units[0].source).toContain('= z + q')
    expect(result.units[1].source).toBe('Independent prose follows the displayed definition.')
    expect(result.units[0].items).not.toContain(`1:${pages[0].items.length - 1}`)
  })
}

test('all PDF translation fixtures exclude source identities and use reserved contact domains', () => {
  const directory = resolve('test/fixtures')
  const leaks: string[] = []
  const check = (value: unknown, location: string): void => {
    if (typeof value === 'string') {
      // This guards explicit identifiers; synthetic wording still requires review.
      if (
        /\/Users\/|\/home\/|[A-Z]:\\Users\\|-----BEGIN .*PRIVATE KEY|\b(?:19|20|21|22|23|24|25|26)\d{2}\.\d{4,5}(?:v\d+)?\b/u.test(
          value
        )
      )
        leaks.push(location)
      for (const match of value.matchAll(
        /https?:\/\/([^\s/\])<>]+)|[\w.+%-]+@([\w.-]+\.[a-z]+)/giu
      )) {
        const host = match[1] ?? match[2]
        if (!/^(?:[a-z0-9-]+\.)*example\.(?:invalid|org|com|net)$/iu.test(host))
          leaks.push(location)
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => check(item, `${location}[${index}]`))
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        if (/^(?:provenance|arxiv|pdfSha256)$/iu.test(key)) leaks.push(`${location}.${key}`)
        check(item, `${location}.${key}`)
      }
    }
  }
  const files = readdirSync(directory).filter((file) => /\.jsonl?$/u.test(file))
  expect(files.length).toBeGreaterThan(0)
  for (const file of files) {
    const text = readFileSync(resolve(directory, file), 'utf8')
    const records: unknown = file.endsWith('.jsonl')
      ? text
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : JSON.parse(text)
    check(records, file)
  }
  expect(leaks).toEqual([])
})

for (const fault of [
  'finished-context',
  'paragraph-gap',
  'raised-function',
  'body-font',
  'symbolic-value'
] as const) {
  test(`wrapped function definition needs native prose context (${fault})`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find((entry) => entry.name === 'wrapped-function-definition')!.pages
    )
    const items = pages[0].items
    if (fault === 'finished-context') items[95].str += '.'
    if (fault === 'paragraph-gap') for (const part of items.slice(96)) part.transform[5] -= 8
    if (fault === 'raised-function') items[98].transform[5] += 3
    if (fault === 'body-font') items[104].fontName = 'independent-body-font'
    if (fault === 'symbolic-value') items[96].str = '= z + q and'
    const result = extractDocument({ pages })
    const owner = (key: string) => result.units.find((unit) => unit.items.includes(key))!
    if (fault === 'finished-context' || fault === 'paragraph-gap')
      expect(owner('1:82')).not.toBe(owner('1:96'))
    else expect(owner('1:96')).not.toBe(owner('1:104'))
  })
}

for (const fault of [
  'finished-context',
  'paragraph-gap',
  'unresolved-root',
  'displaced-radicand',
  'body-font',
  'formula-rhs'
] as const) {
  test(`radical adjective needs resolved geometry and body wrap (${fault})`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find((entry) => entry.name === 'inline-copular-definition')!.pages
    )
    const items = pages[0].items
    if (fault === 'finished-context') items[102].str += '.'
    if (fault === 'paragraph-gap') for (const part of items.slice(103)) part.transform[5] -= 8
    if (fault === 'unresolved-root') items[103].str = '∑'
    if (fault === 'displaced-radicand') items[104].transform[4] += 5
    if (fault === 'body-font') items[105].fontName = 'independent-body-font'
    if (fault === 'formula-rhs') items[105].str = '= z + q'
    const result = extractDocument({ pages })
    const owner = (key: string) => result.units.find((unit) => unit.items.includes(key))!
    if (fault === 'finished-context' || fault === 'paragraph-gap')
      expect(owner('1:102')).not.toBe(owner('1:103'))
    else if (fault === 'formula-rhs') {
      expect(owner('1:103').sourceOnly).toBe(true)
      expect(owner('1:103')).not.toBe(owner('1:106'))
    } else expect(owner('1:103')).not.toBe(owner('1:105'))
  })
}

for (const fault of [
  'finished-context',
  'paragraph-gap',
  'raised-modifier',
  'body-font',
  'unclosed-name',
  'function-name'
] as const) {
  test(`parenthetical styled name needs closed body continuation (${fault})`, () => {
    const pages = structuredClone(
      paragraphFlowCases.find((entry) => entry.name === 'body-boundaries-13')!.pages
    )
    const items = pages[0].items
    if (fault === 'finished-context') items[124].str += '.'
    if (fault === 'paragraph-gap') for (const part of items.slice(125)) part.transform[5] -= 8
    if (fault === 'raised-modifier') items[126].transform[5] += 3
    if (fault === 'body-font') items[127].fontName = 'independent-body-font'
    if (fault === 'unclosed-name') items[127].str = items[127].str.replace(/^\)/u, '+')
    if (fault === 'function-name') items[125].str = 'Softmax ('
    const result = extractDocument({ pages })
    const owner = (key: string) => result.units.find((unit) => unit.items.includes(key))!
    if (fault === 'finished-context' || fault === 'paragraph-gap')
      expect(owner('1:110')).not.toBe(owner('1:125'))
    else expect(owner('1:125')).not.toBe(owner('1:127'))
  })
}

for (const kind of ['marker', 'hanging-wrap'] as const) {
  for (const fault of [
    'no-reference-heading',
    'font',
    'baseline',
    'column',
    'intervening',
    'independent-entry'
  ] as const) {
    test(`numbered bibliography ${kind} requires native ownership proof (${fault})`, () => {
      const pages = structuredClone(
        paragraphFlowCases.find((entry) => entry.name === 'numbered-bibliography-native-wraps')!
          .pages
      )
      const items = pages[0].items
      const left = kind === 'marker' ? 128 : 13
      let right = kind === 'marker' ? 130 : 14
      if (fault === 'no-reference-heading') items[0].str = 'Methods'
      if (fault === 'font') items[right].fontName = 'independent-entry-font'
      if (fault === 'baseline') items[right].transform[5] -= 8
      if (fault === 'column') items[right].transform[4] += 210
      if (fault === 'independent-entry')
        items[right].str = '[72] An independent bibliographic record.'
      if (fault === 'intervening') {
        items.splice(right, 0, {
          ...items[right],
          str: 'Independent native text',
          width: 80,
          transform: [10, 0, 0, 10, 510, items[right].transform[5] + 3]
        })
        right++
      }
      const result = extractDocument({ pages })
      const owner = (key: string) => result.units.find((unit) => unit.items.includes(key))!
      expect(owner(`1:${left}`)).not.toBe(owner(`1:${right}`))
    })
  }
}

test('a finished numbered bibliography record does not consume the following native record', () => {
  const pages = structuredClone(
    paragraphFlowCases.find((entry) => entry.name === 'numbered-bibliography-native-wraps')!.pages
  )
  pages[1].items[22].str += '.'
  const result = extractDocument({ pages })
  const owner = (key: string) => result.units.find((unit) => unit.items.includes(key))!
  expect(owner('2:22')).not.toBe(owner('2:23'))
})

// Synthetic words retain the native geometry of two small-font rows beside a larger row.
test('keeps two small-font rows apart beside one larger column baseline', () => {
  const left = [
    item(
      'Xxxxxxxx Xxxxxxx Xxxxxxxxxx, Xxxxxxxxx, 510900,',
      35.9935,
      645.3975,
      159.2325,
      7.5,
      false
    ),
    item('x', 197.101, 645.3975, 4.35, 7.5, false),
    item('xxxx.', 201.526, 645.3975, 15.5475, 7.5, false),
    item('4', 218.9716, 642.0475, 2.7298, 5.3212, false),
    item('x', 221.7545, 645.4, 4.995, 7.5, false),
    item('xxxxxxxxx xx Xxxxx-', 226.8545, 645.4, 64.1475, 7.5, true),
    item('xx,', 36.002, 653.8975, 8.805, 7.5, false),
    item('x', 45.9545, 653.8975, 3.54, 7.5, false),
    item('xxxxxx', 49.2995, 653.8975, 23.9325, 7.5, false),
    item('x', 74.3795, 653.8975, 4.89, 7.5, false),
    item('xxxxxxx, Xxxxxxxx Xxxxxxxxxx xx', 79.1795, 653.8975, 90.7275, 7.5, false),
    item('x', 170.732, 653.8975, 3.7275, 7.5, false),
    item('xxxxxxxxxx', 174.032, 653.8975, 29.1075, 7.5, false),
    item('x', 204.287, 653.8975, 4.35, 7.5, false),
    item('xxxxxx Xxxxxxxx, Xxxxxxxx,', 208.547, 653.8975, 82.47, 7.5, true)
  ]
  const right = item(
    'xxxxxx (XXXX), XXXx xxx XXXx xxxxxxxx xxx xxxxxx, xxxxxxxx x',
    302.9968,
    649.659,
    254.9705,
    9.5,
    true
  )
  const result = extractPage(page([right, ...left]))
  const lines = result.blocks.flatMap((block) => block.lines)
  expect(lines.some((line) => line.items.includes('1:1') && line.items.includes('1:7'))).toBe(false)
  expect(lines.find((line) => line.items.includes('1:1'))?.items).toContain('1:6')
  expect(lines.find((line) => line.items.includes('1:7'))?.items).toContain('1:15')
})

test('keeps small panel legends above their larger caption beside a panel letter', () => {
  const result = extractPage(
    page(
      [
        item('D', 40, 233.38, 6, 9),
        item('MARK A B C D E F', 60, 229.56, 72.45, 3.3924, false),
        item('MARK A B C D E F', 138.06, 229.51, 72.45, 3.3924),
        item('Synthetic panel caption', 105.58, 237.04, 63.99, 6.7847)
      ],
      8
    )
  )
  const lines = result.blocks.flatMap((block) => block.lines)
  expect(lines.find((line) => line.items.includes('8:3'))?.items).not.toContain('8:1')
  expect(lines.find((line) => line.items.includes('8:3'))?.items).not.toContain('8:2')
})

function detachedTerminalBulletFixture(): PdfLayoutTextItem[] {
  const native = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    size = 10,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    width,
    height: size,
    dir: 'ltr',
    transform: [size, 0, 0, size, x, y],
    fontName,
    fontAscent: 0.8,
    fontDescent: -0.2,
    hasEOL
  })
  return [
    native('•', 60, 650, 4, 'Bullet', 7, false),
    native('The sample encoding of all points is denoted', 70, 650, 230),
    native('as', 70, 638, 9, 'Body', 10, false),
    native('q', 84, 638, 5, 'Math', 10, false),
    native('12', 89, 636.5, 9, 'Math', 7, false),
    native('(', 100, 638, 4, 'Math', 10, false),
    native('b', 104, 638, 4, 'Math', 10, false),
    native(')', 112, 638, 4, 'Math', 10, false),
    native('=', 122, 638, 8, 'Math', 10, false),
    native('t', 137, 638, 4, 'Math', 10, false),
    native('i', 142, 636.5, 4, 'Math', 7, false),
    native('∈', 156, 638, 7, 'Math', 10, false),
    native('R', 169, 638, 7, 'Math', 10, false),
    native('d', 177, 641.5, 4, 'Math', 7, false),
    native('node', 181, 640.5, 14, 'Math', 5, false),
    native(', is represented using a', 196, 638, 104),
    native('bounded encoding rule given in [7].', 70, 626, 176),
    native('Consequently, the combined features describe the sample', 60, 612.6, 240),
    native('with all values in the same vector space.', 50, 600.6, 230)
  ]
}

function wrappedAcronymBulletPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 9,
    transform: [9, 0, 0, 9, x, y],
    hasEOL,
    fontName: 'body',
    fontFamily: 'serif',
    fontAscent: 0.7,
    fontDescent: -0.2
  })

  function marker(y: number): PdfLayoutTextItem {
    return { ...row('•', 70, y, 4.6, false), fontName: 'marker', fontFamily: 'sans-serif' }
  }
  return {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      row(
        'Two simple ways of reducing the size of the input are listed below:',
        55,
        119,
        244,
        false
      ),
      marker(105),
      row('Begin each independent measurement with a standard method called paired', 80, 105, 220),
      row('sampling (PS)', 80, 94.6, 52, false),
      marker(81),
      row('Apply the independent measurement method after sufficient pre-', 80, 81, 220),
      row('processing of the recorded samples', 80, 70.6, 122)
    ]
  }
}

function expectWrappedAcronymItemsOwned(page: PdfLayoutPage): void {
  expect(
    extractDocument(document([page]))
      .units.flatMap(({ items }) => items)
      .sort()
  ).toEqual(page.items.flatMap((item, i) => (item.str.trim() ? [`1:${i}`] : [])).sort())
}

function fusedMarkerBulletPage(): PdfLayoutPage {
  const row = (str: string, x: number, y: number, width: number): PdfLayoutTextItem => ({
    str,
    width,
    height: 10,
    dir: 'ltr',
    transform: [10, 0, 0, 10, x, y],
    fontName: 'body',
    fontFamily: 'serif',
    fontAscent: 0.7,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL: true
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row('the ending of the preceding complete list item.', 49, 750, 200),
      row('• Each trial follows a shared procedure for recording stable', 40, 732, 220),
      row('measurements on all selected samples.', 49, 720, 160),
      row('• The next trial collects enough observations to estimate', 40, 702, 220),
      row('the ordinary variation within each collection of independent', 49, 690, 211),
      row('evaluation examples.', 49, 678, 90),
      row(
        'The following ordinary paragraph establishes the complete independent column frame.',
        20,
        660,
        240
      ),
      row(
        'Every measured source keeps its native ownership and all neighboring ink unchanged.',
        20,
        648,
        240
      ),
      row('The final sentence closes the body paragraph.', 20, 636, 180)
    ]
  }
}

test('joins a fused bullet marker and its wrapped prose within the witnessed hanging indent', () => {
  const page = fusedMarkerBulletPage()
  const { units } = extractDocument({ pages: [page] })
  const originalStrings = page.items.slice(1, 3).map(({ str }) => str)
  expect(units.find((unit) => unit.items.includes('1:1'))).toMatchObject({
    source: originalStrings.join(' '),
    items: ['1:1', '1:2'],
    originalStrings
  })
  expect(units.find((unit) => unit.items.includes('1:1'))?.fragments).toHaveLength(2)
  expect(units.find((unit) => unit.items.includes('1:3'))?.items).toEqual(['1:3', '1:4', '1:5'])
})

test.each(['next bullet', 'literal hyphen', 'missing peer', 'different rail', 'different font'])(
  'keeps a short hyphenated bullet continuation with a matching next item: %s',
  (shape) => {
    const row = (str: string, x: number, y: number, width: number): PdfLayoutTextItem => ({
      str,
      width,
      height: 9,
      dir: 'ltr',
      transform: [9, 0, 0, 9, x, y],
      fontName: 'body',
      fontFamily: 'serif',
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL: true
    })
    const tail = shape === 'literal hyphen' ? 'calibration' : 'surements'
    const items = [
      row(
        'The report describes independent measurements from the complete experiment.',
        60,
        730,
        480
      ),
      row('• Independent observations establish the reference for each trial', 310, 674, 230),
      row(
        `• The procedure requires independent ${shape === 'literal hyphen' ? 're-' : 'mea-'}`,
        310,
        660,
        230
      ),
      row(tail, 318, 650, 40),
      row('• Separate observations provide another reference.', 310, 638, 200)
    ]
    if (shape === 'missing peer') items.pop()
    if (shape === 'different rail') items[4].transform[4] -= 10
    if (shape === 'different font') items[3].fontName = 'other'
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
    const owner = units.find((unit) => unit.items.includes('1:2'))
    if (shape === 'next bullet' || shape === 'literal hyphen') {
      expect(owner?.source).toBe(
        `• The procedure requires independent ${shape === 'literal hyphen' ? 're-calibration' : 'measurements'}`
      )
      expect(owner?.items).toEqual(['1:2', '1:3'])
    } else {
      expect(owner?.items).not.toContain('1:3')
    }
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(
      items.map((_, index) => `1:${index}`)
    )
  }
)

test.each(['tail font', 'peer indent', 'peer pitch', 'overlapping glyph'])(
  'keeps a potentially detached bullet tail independent without matching %s',
  (fault) => {
    const page = fusedMarkerBulletPage()
    if (fault === 'tail font') page.items[2].fontName = 'other'
    if (fault === 'peer indent') page.items[4].transform[4] += 4
    if (fault === 'peer pitch') page.items[5].transform[5] -= 3
    if (fault === 'overlapping glyph')
      page.items.push({ ...page.items[2], str: 'x', width: 4, transform: [10, 0, 0, 10, 52, 720] })
    const { units } = extractDocument({ pages: [page] })
    expect(units.find((unit) => unit.items.includes('1:1'))?.items).not.toContain('1:2')
  }
)

test('keeps a short acronym definition in its native hanging bullet', () => {
  const page = wrappedAcronymBulletPage()
  const result = extractDocument(document([page]))
  const head = result.units.find((u) => u.items.includes('1:1'))
  expect(head?.source).toBe(`• ${page.items[2].str} ${page.items[3].str}`)
  expect(head?.items).toEqual(['1:1', '1:2', '1:3'])
  expect(head?.originalStrings).toEqual(page.items.slice(1, 4).map(({ str }) => str))
  expect(head?.fragments).toHaveLength(2)
  expect(head?.sourceOnly).toBeUndefined()
  expectWrappedAcronymItemsOwned(page)
})

const wrappedAcronymControls: [string, (page: PdfLayoutPage) => void][] = [
  [
    'mismatched initials',
    ({ items }) => {
      items[3].str = 'sampling (SS)'
    }
  ],
  [
    'mathematical identifier',
    ({ items }) => {
      items[3].str = 'function (f)'
    }
  ],
  [
    'different tail font',
    ({ items }) => {
      items[3].fontName = 'formula'
    }
  ],
  [
    'misaligned hanging rail',
    ({ items }) => {
      items[3].transform[4] += 2
    }
  ],
  [
    'missing wrapped peer',
    ({ items }) => {
      items.pop()
    }
  ],
  [
    'different peer pitch',
    ({ items }) => {
      items[6].transform[5] -= 2
    }
  ],
  [
    'intervening native glyph',
    ({ items }) => {
      items.push({ ...items[3], str: 'x', width: 6, transform: [9, 0, 0, 9, 183, 94.6] })
    }
  ]
]

test.each(wrappedAcronymControls)('keeps a hanging acronym separate with %s', (_reason, mutate) => {
  const page = wrappedAcronymBulletPage()
  mutate(page)
  const units = extractDocument(document([page])).units
  expect(units.find((unit) => unit.items.includes('1:1'))?.items).not.toContain('1:3')
  expectWrappedAcronymItemsOwned(page)
})

test('keeps a detached terminal bullet tail separate from the following paragraph', () => {
  const items = detachedTerminalBulletFixture()
  const result = extractDocument({
    pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
  })
  const owner = (index: number) => result.units.find((unit) => unit.items.includes(`1:${index}`))!
  expect(owner(16)).not.toBe(owner(17))
  expect(owner(16).source).toBe('bounded encoding rule given in [7].')
  expect(owner(17).source).toBe(
    'Consequently, the combined features describe the sample with all values in the same vector space.'
  )
  // The paragraph fix must not restore the original jump over the inline math row.
  expect(owner(16)).not.toBe(owner(2))
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    items.map((_, index) => `1:${index}`).sort()
  )
  expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
    items.map((part) => part.str).sort()
  )
})

test.each(['unfinished-tail', 'same-indent', 'no-bullet', 'different-start'] as const)(
  'does not borrow a detached bullet width without the paragraph boundary proof (%s)',
  (fault) => {
    const items = detachedTerminalBulletFixture()
    if (fault === 'unfinished-tail') items[16].str = 'bounded encoding rule given by the'
    if (fault === 'same-indent') for (const part of items.slice(17)) part.transform[4] = 70
    if (fault === 'no-bullet') items[0].str = 'A'
    if (fault === 'different-start') items[17].transform[4] = 55
    const result = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    const owner = (index: number) => result.units.find((unit) => unit.items.includes(`1:${index}`))!
    expect(owner(16)).toBe(owner(17))
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      items.map((_, index) => `1:${index}`).sort()
    )
  }
)

test('does not inherit a detached bullet width across an intervening native owner without EOL', () => {
  const items = detachedTerminalBulletFixture()
  items.splice(16, 0, {
    ...items[16],
    str: 'Independent side note',
    width: 100,
    transform: [10, 0, 0, 10, 400, 631],
    hasEOL: false
  })
  const result = extractDocument({
    pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
  })
  const owner = (index: number) => result.units.find((unit) => unit.items.includes(`1:${index}`))!
  expect(owner(17)).toBe(owner(18))
  expect(owner(16)).not.toBe(owner(17))
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    items.map((_, index) => `1:${index}`).sort()
  )
})

function dualLaneFormulaItems(): PdfLayoutTextItem[] {
  const rows: [string, number, number, number, number, string, boolean, number][] = [
    [
      'REF',
      211.61759912000002,
      369.22999999999996,
      13.489421339999998,
      6.9738,
      'Font0',
      true,
      6.9738
    ],
    ['α', 214.28641612, 361.438, 3.79444458, 6.9738, 'Font1', false, 6.9738],
    ['123', 247.30518916, 364.443, 14.9439, 9.9626, 'Font2', false, 9.9626],
    ['and', 283.03000000000003, 364.443, 16.05174112, 9.9626, 'Font2', true, 9.9626],
    ['∆', 54.00000000000003, 349.981, 8.30183458, 9.9626, 'Font2', false, 9.9626],
    ['Q', 62.301834580000026, 349.981, 7.35439132, 9.9626, 'Font3', false, 9.9626],
    ['rel', 70.23100000000002, 354.768, 11.528388779999998, 6.9738, 'Font0', false, 6.9738],
    [',', 81.75938878000002, 354.768, 2.36621034, 6.9738, 'Font1', false, 6.9738],
    ['REF', 84.12559912000002, 354.768, 13.489421339999998, 6.9738, 'Font0', true, 6.9738],
    [
      'Model+',
      69.65700000000002,
      346.97499999999997,
      31.177767659999997,
      6.9738,
      'Font0',
      false,
      6.9738
    ],
    ['α', 100.83476766000003, 346.97499999999997, 3.79444458, 6.9738, 'Font1', false, 6.9738],
    [' ', 104.62921224000003, 346.97499999999997, 3.4767877599999935, 6.9738, 'Font1', false, 0],
    ['=', 108.10600000000002, 349.98099999999994, 7.74891028, 9.9626, 'Font2', false, 9.9626],
    [' ', 115.85491028000003, 349.98099999999994, 2.7696028000000013, 9.9626, 'Font2', false, 0],
    ['−', 118.62451308000003, 349.98099999999994, 7.74891028, 9.9626, 'Font4', false, 9.9626],
    ['0', 126.37342336000003, 349.98099999999994, 4.9813, 9.9626, 'Font2', false, 9.9626],
    ['.', 131.35472336000004, 349.98099999999994, 2.76761028, 9.9626, 'Font3', false, 9.9626],
    ['456', 134.12233364000005, 349.98099999999994, 14.9439, 9.9626, 'Font2', false, 9.9626],
    [' ', 149.06623364000006, 349.98099999999994, 3.20795720000001, 9.9626, 'Font2', false, 0],
    ['U', 152.27419084000007, 349.98099999999994, 7.35439132, 9.9626, 'Font3', false, 9.9626],
    [
      's',
      159.63300000000004,
      348.48599999999993,
      5.881005539999999,
      6.9738,
      'Font0',
      false,
      6.9738
    ],
    [' ', 165.51400554000003, 348.48599999999993, 3.7129944600000044, 6.9738, 'Font0', false, 0],
    [
      'for Model+',
      169.22700000000003,
      349.98099999999994,
      54.575122799999995,
      9.9626,
      'Font2',
      false,
      9.9626
    ],
    ['α', 223.80212280000006, 349.98099999999994, 4.67644444, 9.9626, 'Font3', false, 9.9626],
    [
      '). This shows the',
      228.7575200400001,
      349.98099999999994,
      70.31901958,
      9.9626,
      'Font2',
      true,
      9.9626
    ],
    [
      'value measured for Model+',
      54.00000000000003,
      338.52399999999994,
      124.5474439,
      9.9626,
      'Font2',
      false,
      9.9626
    ]
  ]
  return rows.map(([str, x, y, width, size, fontName, hasEOL, height]) => ({
    str,
    width,
    height,
    dir: 'ltr',
    transform: [size, 0, 0, size, x, y],
    fontName,
    hasEOL,
    fontAscent: 0.694,
    fontDescent: -0.194
  }))
}

function nativeTwoColumnPage(sectioned = false): PdfLayoutPage {
  const text = (str: string, x: number, y: number, width = 250) => ({
    ...item(str, x, y, width),
    fontName: 'Body',
    fontAscent: 0.8,
    fontDescent: -0.2
  })
  const paragraph = (name: string, x: number, y: number) => [
    text(`${name} explains the complete procedure with enough ordinary words for`, x, y),
    text('a second native line that ends the independent paragraph.', x, y + 12)
  ]
  if (sectioned)
    return page(
      [
        ...paragraph('First left section', 50, 80),
        ...paragraph('First right section', 320, 80),
        ...paragraph('Second left section', 50, 170),
        ...paragraph('Second right section', 320, 170)
      ],
      2
    )
  return page(
    [
      ...paragraph('Upper left paragraph', 50, 80),
      text('x + y = z', 250, 135, 68),
      ...paragraph('Lower left paragraph', 50, 180),
      ...paragraph('Upper right paragraph', 312, 80),
      ...paragraph('Lower right paragraph', 312, 180)
    ],
    2
  )
}

test('keeps proved native columns together when a formula tail crosses the gutter', () => {
  const input = nativeTwoColumnPage()
  const blocks = extractPage(input).blocks
  const at = (index: number) => blocks.findIndex((block) => block.items.includes(`2:${index}`))
  expect(at(3)).toBeLessThan(at(5))
  expect(at(2)).toBeLessThan(at(3))
  expect(blocks.flatMap((block) => block.originalStrings).sort()).toEqual(
    input.items.map((item) => item.str).sort()
  )
})

test.each(['interleaved stream', 'large overhang', 'prose overhang'])(
  'requires complete native column proof for a gutter obscured by %s',
  (shape) => {
    const input = nativeTwoColumnPage()
    if (shape === 'interleaved stream')
      input.items = [
        ...input.items.slice(0, 2),
        ...input.items.slice(5, 7),
        ...input.items.slice(2, 5),
        ...input.items.slice(7)
      ]
    if (shape === 'large overhang') input.items[2].width = 180
    if (shape === 'prose overhang') input.items[2].str = 'Separate annotation'
    const blocks = extractPage(input).blocks
    const left = blocks.findIndex((block) => block.source.startsWith('Lower left paragraph'))
    const right = blocks.findIndex((block) => block.source.startsWith('Upper right paragraph'))
    expect(right).toBeLessThan(left)
  }
)

test('reads both columns of a proved horizontal section before the next section', () => {
  const blocks = extractPage(nativeTwoColumnPage(true)).blocks
  expect(blocks.map((block) => block.source.split(' explains')[0])).toEqual([
    'First left section',
    'First right section',
    'Second left section',
    'Second right section'
  ])
})

test('keeps column-major flow when native streams do not establish horizontal sections', () => {
  const input = nativeTwoColumnPage(true)
  input.items = [
    ...input.items.slice(0, 2),
    ...input.items.slice(4, 6),
    ...input.items.slice(2, 4),
    ...input.items.slice(6)
  ]
  expect(extractPage(input).blocks.map((block) => block.source.split(' explains')[0])).toEqual([
    'First left section',
    'Second left section',
    'First right section',
    'Second right section'
  ])
})

function nativeHierarchyPages(): PdfLayoutPage[] {
  const rows: [string, number, number, number, number, number, string, boolean][] = [
    ['Appendix', 89.798, 708.189, 72.6235512, 15.9402, 15.9402, 'Font3', false],
    ['', 89.798, 680.449, 0, 0, 13.9477, 'Font3', true],
    ['A.1', 89.798, 680.449, 21.702621200000003, 13.9477, 13.9477, 'Font3', false],
    [' ', 111.50062120000001, 680.449, 13.947699999999998, 0, 13.9477, 'Font3', false],
    [
      'Aaaaaaaaaaaaa Aaaaaa aaa aaa Aaaaaaaaa Aaaaaaaaaaa',
      125.44832120000001,
      680.449,
      353.6020904000001,
      13.9477,
      13.9477,
      'Font3',
      false
    ],
    ['', 89.798, 656.467, 0, 0, 13.9477, 'Font6', true],
    ['A.1.1', 89.798, 656.467, 32.5678795, 13.9477, 13.9477, 'Font6', false],
    [' ', 122.3658795, 656.467, 13.947699999999998, 0, 13.9477, 'Font6', false],
    [
      'Aaaaaaa of aaaaa aaaaaa',
      136.3135795,
      656.467,
      158.54350590000007,
      13.9477,
      13.9477,
      'Font6',
      false
    ],
    ['', 89.798, 635.872, 0, 0, 10.9091, 'Font0', true],
    [
      'Aaaaaaaaaaaaaaaa of aaa Aaaaaaa Aaaaaaaa Aaaaa',
      125.44832120000001,
      262.488,
      310.3781681000001,
      13.9477,
      13.9477,
      'Font3',
      false
    ],
    ['', 89.798, 238.506, 0, 0, 13.9477, 'Font6', true],
    ['A.2.1', 89.798, 238.506, 32.5678795, 13.9477, 13.9477, 'Font6', false],
    [
      'Aaaaaa aaaaa aaaaaaaaaa aaaaaaaaaaaaa',
      136.3135795,
      238.506,
      217.68175390000013,
      13.9477,
      13.9477,
      'Font6',
      false
    ],
    ['', 89.79800000000006, 217.911, 0, 0, 10.9091, 'Font0', true]
  ]
  const items = rows.map(([str, x, y, width, height, size, fontName, hasEOL]) => ({
    str,
    width,
    height,
    dir: 'ltr',
    fontName,
    hasEOL,
    transform: [size, 0, 0, size, x, y],
    fontAscent: 0.722,
    fontDescent: -0.217
  }))
  return [
    {
      page: 2,
      width: 612,
      height: 792,
      rotation: 0,
      items: [
        {
          str: 'References',
          dir: 'ltr',
          width: 85.77421620000001,
          height: 15.9402,
          transform: [15.9402, 0, 0, 15.9402, 89.798, 449.9280000000003],
          fontName: 'Font3',
          hasEOL: false,
          fontAscent: 0.722,
          fontDescent: -0.217
        }
      ]
    },
    { page: 3, width: 612, height: 792, rotation: 0, items }
  ]
}

test('keeps native parent and child headings separate when repeated heading spacing dominates', () => {
  const pages = nativeHierarchyPages()
  const result = extractDocument({ pages })
  expect(result.units.find((unit) => unit.source === 'Appendix')?.sourceOnly).not.toBe(true)
  expect(result.units.map((unit) => unit.source)).toEqual(
    expect.arrayContaining([
      'Appendix',
      'A.1 Aaaaaaaaaaaaa Aaaaaa aaa aaa Aaaaaaaaa Aaaaaaaaaaa',
      'A.1.1 Aaaaaaa of aaaaa aaaaaa'
    ])
  )
  expect(result.units.find((unit) => unit.source === 'References')?.sourceOnly).toBe(true)
  expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
    pages
      .flatMap((page) => page.items.filter((item) => item.str.trim()).map((item) => item.str))
      .sort()
  )
})

test.each(['unrelated label', 'different column', 'mixed row style', 'intervening native text'])(
  'does not infer a native heading hierarchy from %s',
  (shape) => {
    const pages = nativeHierarchyPages(),
      items = pages[1].items
    if (shape === 'unrelated label') items[6].str = 'B.1.1'
    if (shape === 'different column') for (const index of [6, 8]) items[index].transform[4] += 240
    if (shape === 'mixed row style') items[8].fontName = 'Body'
    if (shape === 'intervening native text')
      items.splice(5, 0, {
        ...items[3],
        str: 'Separate content',
        transform: [14, 0, 0, 14, 450, 670],
        width: 90
      })
    const result = extractDocument({ pages })
    expect(
      result.units.some(
        (unit) => unit.source === 'A.1 Aaaaaaaaaaaaa Aaaaaa aaa aaa Aaaaaaaaa Aaaaaaaaaaa'
      )
    ).toBe(false)
    expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
      pages
        .flatMap((page) => page.items.filter((item) => item.str.trim()).map((item) => item.str))
        .sort()
    )
  }
)

function centeredSectionPair(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'body',
    size = 10,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: size,
    transform: [size, 0, 0, size, x, y],
    fontName,
    hasEOL,
    fontAscent: 0.7,
    fontDescent: -0.2,
    fontVertical: false
  })
  return {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      row(
        'The total remains stable across every complete sample used in this report',
        52,
        550,
        240
      ),
      row(
        'and every trace has an independent measurement with comparable precision.',
        52,
        537.5,
        240
      ),
      row('The preceding analysis is complete.', 52, 525, 166),
      row('2.', 142, 505, 7, 'small-number', 9, false),
      row('FINDINGS', 155.5, 505, 46.5),
      row('2.1.', 138, 488.5, 15.5, 'body', 10, false),
      row('Overview', 160, 488.5, 46, 'subheading'),
      row('The following measurements describe the complete set of observations', 61, 472, 231),
      row(
        'and show that the reported values remain within the expected tolerance.',
        52,
        459.5,
        240
      ),
      row('A final example confirms the independent pattern of the measured data.', 52, 447, 240),
      row(
        'The data from the supporting runs form another completely separate paragraph',
        329,
        620,
        241
      ),
      row(
        'that independently checks every sample used in the estimation and report.',
        329,
        607.5,
        241
      )
    ]
  }
}

test('separates centered section and subsection rows in their native body column', () => {
  const page = centeredSectionPair()
  const { units } = extractDocument({ pages: [page] })
  expect(units.find((unit) => unit.items.includes('1:3'))).toMatchObject({
    source: '2. FINDINGS',
    items: ['1:3', '1:4']
  })
  expect(units.find((unit) => unit.items.includes('1:5'))).toMatchObject({
    source: '2.1. Overview',
    items: ['1:5', '1:6']
  })
  expect(units.flatMap(({ items }) => items).sort()).toEqual(
    page.items.map((_, i) => '1:' + i).sort()
  )
})

test.each(['unrelated number', 'different center', 'different body right edge'])(
  'keeps the existing heading grouping without a matching %s',
  (fault) => {
    const page = centeredSectionPair()
    if (fault === 'unrelated number') page.items[5].str = '3.1.'
    if (fault === 'different center') {
      page.items[5].transform[4] += 2
      page.items[6].transform[4] += 2
    }
    if (fault === 'different body right edge') page.items[8].width -= 8
    const { units } = extractDocument({ pages: [page] })
    expect(units.find((unit) => unit.items.includes('1:3'))?.items).toEqual([
      '1:3',
      '1:4',
      '1:5',
      '1:6'
    ])
  }
)

function distinctSectionPair(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Text',
    size = 9.25
  ): PdfLayoutTextItem => ({
    str,
    width,
    height: size,
    dir: 'ltr',
    fontName,
    hasEOL: true,
    transform: [size, 0, 0, size, x, y],
    fontAscent: 0.72,
    fontDescent: -0.22,
    fontVertical: false
  })

  const items = [
    row('The samples were folded and dried using the same procedure before', 50, 548, 240),
    row('the inspectors measured their recovery independently at each site.', 50, 537, 221),
    row('Complete signals were compared with the recorded template to check', 50, 522, 240),
    row('for small shifts between the inspection dates in this example.', 50, 511, 215),
    row('The preceding results were verified in a separate trial and closely', 310, 510, 240),
    row('agreed with the known calibration values.', 310, 499, 157),
    row('2 Measurement procedure', 310, 464, 124, 'Main Heading', 11),
    row('2.1 Sample preparation', 310, 449, 95, 'Subheading', 10),
    row('Following the last calibration, inspectors examined the separate samples', 310, 436, 241),
    row('before recording the materials used for this trial.', 310, 425, 160)
  ]
  return { page: 1, width: 600, height: 800, rotation: 0, items }
}

test('keeps a section and its first subsection in their original type hierarchy', () => {
  const page = distinctSectionPair()
  const { units } = extractDocument({ pages: [page] })
  expect(units.find((unit) => unit.items.includes('1:6'))).toMatchObject({
    source: '2 Measurement procedure',
    items: ['1:6']
  })
  expect(units.find((unit) => unit.items.includes('1:7'))).toMatchObject({
    source: '2.1 Sample preparation',
    items: ['1:7']
  })
  expect(units.flatMap(({ items }) => items).sort()).toEqual(
    page.items.map((_, i) => '1:' + i).sort()
  )
})

test.each(['unrelated number', 'absent row boundary', 'unproved body style'])(
  'keeps the existing grouping for differently styled headings without %s',
  (fault) => {
    const page = distinctSectionPair()
    if (fault === 'unrelated number') page.items[7].str = '3.1 Sample preparation'
    if (fault === 'absent row boundary') page.items[6].hasEOL = false
    if (fault === 'unproved body style') page.items[8].fontName = 'Main Heading'
    const { units } = extractDocument({ pages: [page] })
    expect(units.find((unit) => unit.items.includes('1:6'))?.items).toEqual(['1:6', '1:7'])
  }
)

function nativeKeyCitationPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    transform: [10, 0, 0, 10, x, y],
    fontName: 'body',
    fontFamily: 'serif',
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row(
        'The ordinary design keeps measured examples within the common frame using tools such as',
        40,
        700,
        230,
        true
      ),
      row('PaletteTool [', 40, 688, 56),
      row('AB12', 96, 688, 24),
      row('] or other tools encode comparable categories', 120, 688, 150, true),
      row(
        'and preserve every ordinary value in the complete independent frame.',
        40,
        676,
        230,
        true
      )
    ]
  }
}

test('keeps a closed reference key inside a witnessed native prose paragraph', () => {
  const page = nativeKeyCitationPage()
  const result = extractDocument({ pages: [page] })
  const owner = result.units.find((unit) => unit.items.includes('1:1'))
  expect(owner?.source).toContain('PaletteTool [AB12] or other tools encode comparable categories')
  expect(owner?.sourceOnly).toBeUndefined()
  expect(owner?.items).toEqual(['1:0', '1:1', '1:2', '1:3', '1:4'])
  expect(owner?.originalStrings).toEqual(page.items.map((item) => item.str))
})

test.each([
  'open bracket',
  'math name',
  'different font',
  'raised glyph',
  'closed preceding sentence',
  'different column'
])('keeps a potentially symbolic reference prefix separate with %s', (fault) => {
  const page = nativeKeyCitationPage()
  if (fault === 'open bracket') page.items[3].str = 'or other tools encode comparable categories'
  if (fault === 'math name') page.items[1].str = 'sin ['
  if (fault === 'different font') page.items[2].fontName = 'math'
  if (fault === 'raised glyph') page.items[2].transform[5] += 3
  if (fault === 'closed preceding sentence') page.items[0].str = 'The prior sentence is complete.'
  if (fault === 'different column') page.items[0].transform[4] += 20
  const { units } = extractDocument({ pages: [page] })
  expect(units.find((unit) => unit.items.includes('1:1'))?.items).not.toContain('1:0')
})

function nativeDefinitionSeamPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'body',
    hasEOL = false,
    height = 11,
    horizontalScale = height
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height,
    fontName,
    hasEOL,
    transform: [horizontalScale, 0, 0, height, x, y],
    fontAscent: 0.71,
    fontDescent: -0.21,
    fontVertical: false
  })
  return {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      row(
        'The preceding statement specifies the independent values used throughout this proof.',
        85,
        446,
        440,
        'body',
        true
      ),
      row(
        'Write the transformed quantities using the following identity.',
        102,
        432,
        420,
        'body',
        true
      ),
      row('Q=', 270, 404, 19, 'math'),
      row('R', 297, 404, 13, 'math', true),
      row('where', 85, 366, 27.3, 'body', false, 11, 10.8),
      row('M', 116, 366, 8.3, 'math'),
      row('=', 128, 366, 8.3, 'body'),
      row('F', 139, 366, 8.2, 'math'),
      row('(', 147.2, 366, 4.1),
      row('K', 151.3, 366, 8.6, 'math'),
      row('−', 162, 366, 8.4, 'symbol'),
      row('w', 172.7, 366, 5.3, 'math'),
      row(') and', 178.3, 366, 24.8),
      row('t', 206.6, 366, 5.7, 'variable'),
      row('is the row vector indicating the weights of', 216, 366, 242.5, 'body', false, 11, 10.8),
      row('w', 461.9, 366, 5.3, 'math'),
      row('in', 470.5, 366, 8.9),
      row('K', 482.6, 366, 8.5, 'math'),
      row('−', 493.1, 366, 8.4, 'symbol'),
      row('w', 504, 366, 5.3, 'math'),
      row('. In', 509.7, 366, 17.6, 'body', true, 11, 10.8),
      row('particular,', 85.4, 352.5, 50),
      row('t', 139, 352.5, 5.7, 'variable'),
      row('P', 144.8, 356.4, 6.1, 'raised', false, 8),
      row('t', 151.1, 352.5, 5.7, 'variable'),
      row('=', 159.3, 352.5, 8.5),
      row('j', 171.1, 352.5, 5.7, 'math'),
      row('(', 176.8, 352.5, 4.2),
      row('w', 181, 352.5, 5.3, 'math'),
      row(').', 186.6, 352.5, 7.3, 'body', true),
      row(
        'Since all measured values are strictly positive, the next independent calculation is straightforward.',
        103,
        339,
        424.5,
        'body',
        true
      )
    ]
  }
}

test('keeps an inline assignment and its predicate on their proved body row', () => {
  const page = nativeDefinitionSeamPage()
  const { units } = extractDocument({ pages: [page] })
  const owner = units.find((unit) => unit.items.includes('1:4'))
  expect(owner?.source).toContain('where M = F(K − w) and t is the row vector')
  expect(owner?.items).toEqual(Array.from({ length: 26 }, (_, index) => '1:' + (index + 4)))
  expect(owner?.originalStrings).toEqual(page.items.slice(4, 30).map((item) => item.str))
  expect(owner?.sourceOnly).toBeUndefined()
  expect(units.find((unit) => unit.items.includes('1:30'))?.items).toEqual(['1:30'])
})

test.each(['broken seam', 'foreign glyph', 'different witness rail'])(
  'keeps an inline definition boundary without a proved body row with %s',
  (fault) => {
    const page = nativeDefinitionSeamPage()
    if (fault === 'broken seam') page.items[14].transform[4] += 6
    if (fault === 'foreign glyph')
      page.items.push({
        ...page.items[5],
        str: 'Q',
        width: 7,
        transform: [11, 0, 0, 11, 160, 366]
      })
    if (fault === 'different witness rail') page.items[30].width -= 25
    const { units } = extractDocument({ pages: [page] })
    expect(units.find((unit) => unit.items.includes('1:4'))?.items).not.toContain('1:14')
  }
)

test.each(['native period', 'different font', 'raised period', 'distant period', 'baseline index'])(
  'protects an isolated indexed variable only with its native period: %s',
  (shape) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'body',
      height = 9,
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      width,
      height,
      dir: 'ltr',
      transform: [height, 0, 0, height, x, y],
      fontName,
      fontFamily: 'serif',
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL
    })
    const items = [
      row('The ordinary paragraph describes the independently measured response.', 60, 730, 480),
      row('g', 100, 700, 5, 'math', 9, false),
      row(
        'r',
        105.08,
        shape === 'baseline index' ? 700 : 698.6,
        3.2,
        'index',
        shape === 'baseline index' ? 9 : 6.5,
        false
      ),
      row(
        '.',
        shape === 'distant period' ? 114 : 109,
        shape === 'raised period' ? 703 : 700,
        2.3,
        shape === 'different font' ? 'other' : 'math'
      ),
      row('The subsequent paragraph remains separately translatable.', 60, 660, 480)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
    const owner = units.find((unit) => unit.items.includes('1:1'))
    expect(owner?.sourceOnly === true).toBe(shape === 'native period')
    if (shape === 'native period') {
      expect(owner?.source).toBe('gr.')
      expect(owner?.items).toEqual(['1:1', '1:2', '1:3'])
    }
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(
      items.map((_, index) => `1:${index}`)
    )
  }
)

test('keeps a prose log label eligible outside a native stacked display', () => {
  const page = centeredSectionPair()
  page.items = [
    {
      ...page.items[4],
      str: 'log',
      width: 18,
      transform: [10, 0, 0, 10, 60, 640]
    },
    ...page.items.slice(0, 2)
  ]
  const unit = extractDocument({ pages: [page] }).units.find((owner) => owner.source === 'log')
  expect(unit?.items).toEqual(['1:0'])
  expect(unit?.sourceOnly).toBeUndefined()
})

function displayedDualScriptItems(): PdfLayoutTextItem[] {
  return [
    ['u', 54, 478, 4.8, 10, 'Base', false],
    ['top', 59.2, 482.1, 14.7, 7, 'Script', true],
    ['low', 58.8, 475.5, 11, 7, 'Script', false],
    ['=', 77.2, 478, 7.7, 10, 'Relation', false]
  ].map(([str, x, y, width, size, fontName, hasEOL]) => ({
    str: str as string,
    width: width as number,
    height: size as number,
    dir: 'ltr',
    transform: [size as number, 0, 0, size as number, x as number, y as number],
    fontName: fontName as string,
    hasEOL: hasEOL as boolean,
    fontAscent: 0.694,
    fontDescent: -0.194
  }))
}

test.each([0, 70])(
  'keeps an entire displayed dual-script relation source-only at offset %i',
  (offset) => {
    const items = displayedDualScriptItems()
    for (const item of items) item.transform[4] += offset
    const result = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    expect(result.units).toHaveLength(1)
    expect(result.units[0].sourceOnly).toBe(true)
    expect(result.units[0].originalStrings).toEqual(['u', 'top', 'low', '='])
    expect(result.units[0].items).toEqual(['1:0', '1:1', '1:2', '1:3'])
  }
)

test('keeps returning prose eligible after a dual-script relation', () => {
  const items = displayedDualScriptItems()
  items.push({ ...items[3], str: 'ordinary words', width: 70, transform: [10, 0, 0, 10, 88, 478] })
  const result = extractDocument({
    pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
  })
  expect(
    result.units.find((unit) => unit.originalStrings.includes('ordinary words'))?.sourceOnly
  ).not.toBe(true)
  expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
    items.map((item) => item.str).sort()
  )
})

test('keeps dual native script lanes with their common mathematical base before the value', () => {
  const items = dualLaneFormulaItems()
  const result = extractDocument({
    pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
  })
  const order = result.units.flatMap((u) => u.items)
  expect(order.indexOf('1:4')).toBeLessThan(order.indexOf('1:17'))
  const owner = result.units.find((u) => u.items.includes('1:5'))!
  expect(owner.items).toEqual(expect.arrayContaining(['1:6', '1:7', '1:8', '1:9', '1:10', '1:12']))
  expect(result.units.flatMap((u) => u.originalStrings).sort()).toEqual(
    items
      .filter((i) => i.str.trim())
      .map((i) => i.str)
      .sort()
  )
  expect(new Set(order).size).toBe(order.length)
})

test.each([
  'no relation',
  'raised relation',
  'different bases',
  'competing script',
  'interrupted native interval',
  'prose inside script',
  'different lane font',
  'ambiguous base'
])('dual native script lanes require a complete unique mathematical owner: %s', (shape) => {
  const items = dualLaneFormulaItems()
  if (shape === 'no relation') items[12].str = '+'
  if (shape === 'raised relation') items[12].transform[5] += 2
  if (shape === 'different bases')
    items.splice(9, 0, {
      ...items[5],
      str: 'R',
      hasEOL: false,
      transform: [...items[5].transform.slice(0, 4), 68, items[5].transform[5]]
    })
  if (shape === 'competing script')
    items.push({
      ...items[6],
      str: 'ink',
      hasEOL: true,
      transform: [...items[6].transform.slice(0, 4), 75, items[6].transform[5]]
    })
  if (shape === 'interrupted native interval')
    items.splice(9, 0, {
      ...items[5],
      str: 'Side',
      hasEOL: false,
      transform: [...items[5].transform.slice(0, 4), 450, items[5].transform[5]]
    })
  if (shape === 'prose inside script') items[6].str = 'one two'
  if (shape === 'different lane font')
    for (const at of [9, 10]) {
      items[at].height = items[at].transform[0] = items[at].transform[3] = 6
    }
  if (shape === 'ambiguous base') items.push({ ...items[5], str: 'R', hasEOL: true })
  const result = extractDocument({
    pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
  })
  const base = result.units.find((u) => u.originalStrings.includes('Q'))!
  expect(base.originalStrings).not.toContain(shape === 'prose inside script' ? 'one two' : 'rel')
  const keys = result.units.flatMap((u) => u.items)
  expect(new Set(keys).size).toBe(keys.length)
  expect(result.units.flatMap((u) => u.originalStrings).sort()).toEqual(
    items
      .filter((i) => i.str.trim())
      .map((i) => i.str)
      .sort()
  )
})

test.each(['same lane', 'distant lower lane', 'full-size words'])(
  'dual native script proof leaves existing nonmatching lanes unchanged: %s',
  (shape) => {
    const items = dualLaneFormulaItems()
    if (shape === 'same lane')
      for (const at of [9, 10]) items[at].transform[5] = items[6].transform[5]
    if (shape === 'distant lower lane') for (const at of [9, 10]) items[at].transform[4] += 6
    if (shape === 'full-size words')
      for (const at of [6, 7, 8, 9, 10]) {
        items[at].height = items[at].transform[0] = items[at].transform[3] = items[5].height
      }
    const result = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    const base = result.units.find((u) => u.originalStrings.includes('Q'))!
    if (shape === 'same lane')
      expect(base.source).toBe(
        '123 and ∆QModel+rel,REF = −0.456 Us for Model+α). This shows the value measured for Model+'
      )
    else expect(base.source).toBe(shape === 'distant lower lane' ? '∆Qrel' : '∆Qrel,REF')
    expect(result.units.flatMap((u) => u.originalStrings).sort()).toEqual(
      items
        .filter((i) => i.str.trim())
        .map((i) => i.str)
        .sort()
    )
  }
)

function nativeSectionTailFixture(): { pages: PdfLayoutPage[] } {
  const text = (str: string, x: number, y: number, width: number): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    transform: [10, 0, 0, 10, x, y],
    fontName: 'Body',
    hasEOL: true
  })
  return {
    pages: [
      {
        page: 1,
        width: 600,
        height: 800,
        rotation: 0,
        items: [
          text('This complete paragraph supplies an independent body record', 60, 650, 260),
          text('these ordinary records establish the complete con-', 60, 637, 260),
          text('tinuation (§2.4).', 60, 624, 75)
        ]
      }
    ]
  }
}

test('keeps a native hyphenated body tail with a closed section locator translatable', () => {
  const input = nativeSectionTailFixture(),
    saved = structuredClone(input)
  const result = extractDocument(input)
  const tail = result.units.find((unit) => unit.items.includes('1:2'))!
  expect(tail.source).toBe('tinuation (§2.4).')
  expect(tail.sourceOnly).not.toBe(true)
  expect(tail.items).toEqual(['1:2'])
  expect(result.units.flatMap((unit) => unit.items)).toEqual(['1:0', '1:1', '1:2'])
  expect(result.units.flatMap((unit) => unit.originalStrings)).toEqual(
    input.pages[0].items.map((item) => item.str)
  )
  expect(input).toEqual(saved)
})

test.each([
  'foreign font',
  'other column',
  'no hyphen',
  'custom function',
  'no body peer',
  'open locator',
  'foreign intervening item',
  'late competing ink',
  'no native EOL',
  'distant row'
])('keeps an unproved native section tail protected: %s', (shape) => {
  const input = nativeSectionTailFixture(),
    items = input.pages[0].items
  if (shape === 'foreign font') items[2].fontName = 'Other'
  if (shape === 'other column') items[2].transform[4] = 370
  if (shape === 'no hyphen') items[1].str = 'these ordinary records establish the complete pattern'
  if (shape === 'custom function') items[2].str = 'custom(x)'
  if (shape === 'no body peer') items.shift()
  if (shape === 'open locator') items[2].str = 'tinuation (§2.4'
  if (shape === 'foreign intervening item')
    items.splice(2, 0, {
      ...items[1],
      str: 'other',
      width: 20,
      transform: [10, 0, 0, 10, 400, 637]
    })
  if (shape === 'late competing ink')
    items.push({
      ...items[1],
      str: 'other',
      width: 20,
      transform: [10, 0, 0, 10, 80, 630]
    })
  if (shape === 'no native EOL') items[1].hasEOL = false
  if (shape === 'distant row') items[2].transform[5] -= 25
  const result = extractDocument(input)
  expect(
    result.units.find((unit) =>
      unit.source.includes(shape === 'custom function' ? 'custom(x)' : 'tinuation')
    )?.sourceOnly
  ).toBe(true)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    items.map((_, index) => `1:${index}`).sort()
  )
  expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
    items.map((item) => item.str).sort()
  )
})

test('keeps column flow when paired titles do not prove independent horizontal prose sections', () => {
  const input = nativeTwoColumnPage(true)
  input.items.splice(
    0,
    4,
    { ...input.items[0], str: 'Left discussion', width: 100 },
    { ...input.items[2], str: 'Right references', width: 100 }
  )
  const blocks = extractPage(input).blocks
  expect(blocks.map((block) => block.source.split(' explains')[0])).toEqual([
    'Left discussion',
    'Second left section',
    'Right references',
    'Second right section'
  ])
})

function nativeInlineBridgePage(): PdfLayoutPage {
  const rows: [
    string,
    number,
    number,
    number,
    number,
    number,
    number,
    string,
    boolean,
    number,
    number
  ][] = [
    [
      'A previous body record provides the entire column width for independent confirmation of the neighboring line.',
      59.19,
      482.166,
      476.5576736000003,
      10.9091,
      10.9091,
      10.9091,
      'Font0',
      true,
      0.686,
      -0.218
    ],
    [
      'Under this mapping',
      59.528,
      448.293,
      106.42132504799996,
      11.127282000000001,
      10.9091,
      10.9091,
      'Font0',
      false,
      0.686,
      -0.218
    ],
    [
      ' ',
      165.94932504800002,
      448.293,
      3.248700933333319,
      11.127282000000001,
      10.9091,
      0,
      'Font0',
      false,
      0.686,
      -0.218
    ],
    [
      'Θ',
      169.263,
      448.293,
      7.876370200000001,
      10.9091,
      10.9091,
      10.9091,
      'Font1',
      false,
      0.692,
      -0.177
    ],
    [
      'Γ',
      177.299,
      452.253,
      4.678448700000001,
      7.9701,
      7.9701,
      7.9701,
      'Font1',
      false,
      0.692,
      -0.177
    ],
    [' ', 181.9774487, 452.253, 4.82355130000002, 7.9701, 7.9701, 0, 'Font1', false, 0.692, -0.177],
    [
      '\u001b',
      186.80100000000002,
      448.293,
      6.938187600000001,
      10.9091,
      10.9091,
      10.9091,
      'Font2',
      false,
      0.464,
      0
    ],
    [' ', 193.7391876, 448.293, 4.7127312000000074, 10.9091, 10.9091, 0, 'Font2', false, 0.464, 0],
    [
      '(',
      198.45191880000002,
      448.293,
      3.6327303000000004,
      10.9091,
      10.9091,
      10.9091,
      'Font3',
      false,
      0.707,
      -0.152
    ],
    [
      'Θ',
      202.5210131,
      448.293,
      7.876370200000001,
      10.9091,
      10.9091,
      10.9091,
      'Font1',
      false,
      0.692,
      -0.177
    ],
    [
      '𝑌',
      209.95800000000003,
      452.253,
      5.0610135000000005,
      7.9701,
      7.9701,
      7.9701,
      'Font4',
      false,
      0.438,
      -0.009
    ],
    [
      ' ',
      215.01901350000003,
      452.253,
      1.3669864999999959,
      7.9701,
      7.9701,
      0,
      'Font4',
      false,
      0.438,
      -0.009
    ],
    [
      ')',
      216.38600000000002,
      448.293,
      3.6327303000000004,
      10.9091,
      10.9091,
      10.9091,
      'Font3',
      false,
      0.707,
      -0.152
    ],
    [
      '𝐻',
      220.92300000000003,
      452.253,
      6.4239006000000005,
      7.9701,
      7.9701,
      7.9701,
      'Font4',
      false,
      0.438,
      -0.009
    ],
    [
      ' ',
      227.34690060000003,
      452.253,
      1.0710994000000085,
      7.9701,
      7.9701,
      0,
      'Font4',
      false,
      0.438,
      -0.009
    ],
    [
      ',',
      228.41800000000003,
      448.293,
      2.7272750000000006,
      10.9091,
      10.9091,
      10.9091,
      'Font5',
      false,
      0.438,
      -0.009
    ],
    [
      ' ',
      231.14527500000003,
      448.293,
      3.429724999999962,
      10.9091,
      10.9091,
      0,
      'Font5',
      false,
      0.438,
      -0.009
    ],
    [
      'the complete native bridge should connect to',
      234.575,
      448.293,
      171.33788823599994,
      11.127282000000001,
      10.9091,
      10.9091,
      'Font0',
      false,
      0.686,
      -0.218
    ],
    [
      ' ',
      405.9128882360001,
      448.293,
      3.52756055294113,
      11.127282000000001,
      10.9091,
      0,
      'Font0',
      false,
      0.686,
      -0.218
    ],
    [
      '𝐻',
      409.511,
      448.293,
      7.876370200000001,
      10.9091,
      10.9091,
      10.9091,
      'Font5',
      false,
      0.438,
      -0.009
    ],
    [
      ' ',
      417.3873702,
      448.293,
      3.9196297999999956,
      10.9091,
      10.9091,
      0,
      'Font5',
      false,
      0.438,
      -0.009
    ],
    [
      'is a complete native row and',
      421.307,
      448.293,
      114.44409537000001,
      11.127282000000001,
      10.9091,
      10.9091,
      'Font0',
      true,
      0.686,
      -0.218
    ],
    [
      'therefore holds. With (12),',
      59.528,
      434.744,
      117.24009770000002,
      10.9091,
      10.9091,
      10.9091,
      'Font0',
      false,
      0.686,
      -0.218
    ]
  ]
  return {
    page: 1,
    width: 595.276,
    height: 841.89,
    rotation: 0,
    items: rows.map(
      ([str, x, y, width, a, d, height, fontName, hasEOL, fontAscent, fontDescent]) => ({
        str,
        dir: 'ltr',
        width,
        height,
        transform: [a, 0, 0, d, x, y],
        fontName,
        hasEOL,
        fontAscent,
        fontDescent
      })
    )
  }
}

test('reads a complete native formula bridge before its next body row', () => {
  const input = nativeInlineBridgePage(),
    saved = structuredClone(input),
    result = extractDocument({ pages: [input] })
  const order = result.units.flatMap((unit) => unit.items)
  expect(order.indexOf('1:21')).toBeLessThan(order.indexOf('1:22'))
  expect(order).toEqual(
    input.items.flatMap((item, index) => (item.str.trim() ? ['1:' + index] : []))
  )
  expect(result.units.flatMap((unit) => unit.originalStrings)).toEqual(
    input.items.filter((item) => item.str.trim()).map((item) => item.str)
  )
  expect(result.units.find((unit) => unit.originalStrings.includes('\u001b'))?.sourceOnly).toBe(
    true
  )
  expect(input).toEqual(saved)
})

// Rejected bridge proofs still preserve every native source. Their fallback
// must not jump over nearby right-hand ink to consume the following row.
const rejectedNativeBridges: [string, string[][]][] = [
  [
    'no peer',
    [
      ['1:0', '1:2', '1:3'],
      ['1:5'],
      ['1:7', '1:8', '1:9', '1:11', '1:12', '1:14'],
      ['1:16', '1:18', '1:20'],
      ['1:21']
    ]
  ],
  [
    'missing bridge',
    [
      ['1:0'],
      [
        '1:1',
        '1:3',
        '1:4',
        '1:7',
        '1:8',
        '1:9',
        '1:11',
        '1:12',
        '1:14',
        '1:16',
        '1:18',
        '1:20',
        '1:21'
      ]
    ]
  ],
  ['bare three prose', [['1:0', '1:2'], ['1:1']]],
  [
    'native row break',
    [
      ['1:0'],
      ['1:1', '1:3', '1:4'],
      ['1:6'],
      ['1:8', '1:9', '1:10', '1:12', '1:13', '1:15'],
      ['1:17', '1:19', '1:21'],
      ['1:22']
    ]
  ],
  [
    'unclosed row',
    [
      ['1:0'],
      ['1:1', '1:3', '1:4'],
      ['1:6'],
      ['1:8', '1:9', '1:10', '1:12', '1:13', '1:15'],
      ['1:17', '1:19', '1:21'],
      ['1:22']
    ]
  ],
  [
    'competing owner',
    [
      ['1:0'],
      ['1:1', '1:3', '1:4'],
      ['1:6'],
      ['1:8', '1:9', '1:10', '1:12', '1:13', '1:15'],
      ['1:17', '1:23', '1:19', '1:21'],
      ['1:22']
    ]
  ],
  [
    'competing peer owner',
    [
      ['1:0', '1:23'],
      ['1:1', '1:3', '1:4'],
      ['1:6'],
      ['1:8', '1:9', '1:10', '1:12', '1:13', '1:15'],
      ['1:17', '1:19', '1:21'],
      ['1:22']
    ]
  ],
  [
    'foreign ending font',
    [
      ['1:0'],
      ['1:1', '1:3', '1:4'],
      ['1:6'],
      ['1:8', '1:9', '1:10', '1:12', '1:13', '1:15'],
      ['1:17', '1:19', '1:21'],
      ['1:22']
    ]
  ],
  [
    'wide bridge gap',
    [
      ['1:0'],
      ['1:1', '1:3', '1:4', '1:8', '1:9'],
      ['1:6'],
      ['1:10', '1:12', '1:13', '1:15', '1:17', '1:19', '1:21'],
      ['1:22']
    ]
  ],
  ['two independent columns', [['1:0'], ['1:1', '1:3'], ['1:2']]],
  [
    'distant peer',
    [
      ['1:0'],
      ['1:1', '1:3', '1:4'],
      ['1:6'],
      ['1:8', '1:9', '1:10', '1:12', '1:13', '1:15'],
      ['1:17', '1:19', '1:21'],
      ['1:22']
    ]
  ]
]
test.each(rejectedNativeBridges)(
  'does not infer a native formula bridge with %s',
  (shape, expectedOwners) => {
    const input = nativeInlineBridgePage(),
      items = input.items
    if (shape === 'no peer') items.shift()
    if (shape === 'missing bridge') items.splice(6, 1)
    if (shape === 'bare three prose') input.items = items.filter((_, i) => [1, 21, 22].includes(i))
    if (shape === 'native row break') items[4].hasEOL = true
    if (shape === 'unclosed row') items[21].hasEOL = false
    if (shape === 'competing owner')
      items.push({ ...items[17], str: 'Other', width: 20, hasEOL: true })
    if (shape === 'competing peer owner')
      items.push({ ...items[0], str: 'Other', width: 20, hasEOL: true })
    if (shape === 'foreign ending font') items[21].fontName = 'Foreign'
    if (shape === 'wide bridge gap') items[6].transform[4] += 12
    if (shape === 'two independent columns') {
      input.items = items.filter((_, i) => [0, 1, 21, 22].includes(i))
      input.items[0].width = 120
      input.items[1].hasEOL = true
    }
    if (shape === 'distant peer') items[0].transform[5] += 60
    const saved = structuredClone(input),
      result = extractDocument({ pages: [input] })
    expect(result.units.map((unit) => unit.items)).toEqual(expectedOwners)
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      input.items.flatMap((part, i) => (part.str.trim() ? ['1:' + i] : [])).sort()
    )
    if (!['missing bridge', 'bare three prose', 'two independent columns'].includes(shape)) {
      const prefix = result.units.find((unit) =>
        unit.originalStrings.includes('Under this mapping')
      )!
      expect(prefix.originalStrings).not.toContain('therefore holds. With (12),')
      expect(prefix.originalStrings).not.toContain('is a complete native row and')
    }

    expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
      input.items
        .filter((item) => item.str.trim())
        .map((item) => item.str)
        .sort()
    )
    expect(input).toEqual(saved)
  }
)

const wrappedExpansionItems = (): PdfLayoutTextItem[] =>
  [
    item('We study the response using adaptive control', 60, 180, 220),
    item('method (', 60, 194, 40, 10, false),
    item('ACM', 100, 194, 18, 10, false),
    item(')', 118, 194, 4, 10, false),
    item(' explains the result.', 126, 194, 100)
  ].map((part) => ({ ...part, fontName: 'F', fontAscent: 0.7, fontDescent: -0.2 }))

test('keeps a wrapped expansion with its matching acronym and returning prose', () => {
  const parts = wrappedExpansionItems()
  const result = extractDocument(document([page(parts)]))
  expect(result.units).toHaveLength(1)
  expect(result.units[0].source).toBe(
    'We study the response using adaptive control method (ACM) explains the result.'
  )
  expect(result.units[0].sourceOnly).not.toBe(true)
  expect(result.units[0].items).toEqual(parts.map((_, i) => `1:${i}`))
  expect(result.units[0].originalStrings).toEqual(parts.map((part) => part.str))
})

test.each([
  'different initials',
  'missing expansion',
  'independent gap',
  'overlapping acronym',
  'different font',
  'raised acronym',
  'symbolic return',
  'completed sentence',
  'native row break'
])('does not exempt an unexplained or discontinuous acronym: %s', (fault) => {
  const parts = wrappedExpansionItems()
  if (fault === 'different initials') parts[2].str = 'XYZ'
  if (fault === 'missing expansion') parts.shift()
  if (fault === 'independent gap') parts[2].transform[4] += 20
  if (fault === 'overlapping acronym') parts[2].transform[4] -= 10
  if (fault === 'different font') parts[2].fontName = 'Other'
  if (fault === 'raised acronym') parts[2].transform[5] += 4
  if (fault === 'symbolic return') parts[4].str = ' = x + y'
  if (fault === 'completed sentence') parts[0].str += '.'
  if (fault === 'native row break') parts[1].hasEOL = true
  const result = extractDocument(document([page(parts)]))
  expect(result.units.find((unit) => unit.originalStrings.includes('method ('))?.sourceOnly).toBe(
    true
  )
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    parts.map((_, i) => `1:${i}`).sort()
  )
  expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
    parts.map((part) => part.str).sort()
  )
})

test.each(['custom(x)', 'sin(x)'])('keeps the symbolic function %s source-only', (formula) => {
  const width = formula.startsWith('custom') ? 40 : 20
  const parts = [
    item(formula.slice(0, -2), 60, 194, width, 10, false),
    item('x', 60 + width, 194, 6, 10, false),
    item(')', 66 + width, 194, 4)
  ].map((part) => ({ ...part, fontName: 'F', fontAscent: 0.7, fontDescent: -0.2 }))
  const result = extractDocument(document([page(parts)]))
  expect(result.units).toHaveLength(1)
  expect(result.units[0].source).toBe(formula)
  expect(result.units[0].sourceOnly).toBe(true)
  expect(result.units[0].originalStrings).toEqual(parts.map((part) => part.str))
})
// A short native prefix must not jump over the adjacent equation's right half.
const interruptedNativePrefix = (): PdfLayoutTextItem[] =>
  (
    [
      ['By Lemma 1.1(a) and', 60, 180, 98.92, 9.96, 10.16, 'F0', 0.694, -0.194, false],
      ['∇U', 190.16, 180, 13.73, 9.96, 9.96, 'F1', 0.75, -0.194, false],
      ['1', 235.48, 176.38, 3.97, 6.97, 6.97, 'F2', 0.694, -0.194, false],
      [') = (', 259.04, 180, 23.27, 9.96, 10.16, 'F0', 0.694, -0.194, false],
      ['V', 303.24, 180, 8.28, 9.96, 9.96, 'F3', 0.694, -0.194, false],
      ['−', 319.13, 175.21000000000004, 6.23, 6.97, 6.97, 'F4', 0.75, -0.194, false],
      ['1', 325.36, 175.21000000000004, 3.97, 6.97, 6.97, 'F2', 0.694, -0.194, true],
      ['∇', 329.83, 180, 8.3, 9.96, 9.96, 'F1', 0.75, -0.194, false],
      ['V', 338.13, 180, 8.28, 9.96, 9.96, 'F3', 0.694, -0.194, false],
      ['0', 346.41, 181.49, 3.97, 6.97, 6.97, 'F2', 0.694, -0.194, false],
      ['=', 354.61, 180, 7.9, 9.96, 10.16, 'F0', 0.694, -0.194, false],
      ['∇', 366.24, 180, 8.3, 9.96, 9.96, 'F1', 0.75, -0.194, false],
      ['WV', 378.5, 180, 17.46, 9.96, 9.96, 'F3', 0.694, -0.194, false],
      ['q', 396.76, 175.21000000000004, 4.11, 6.97, 6.97, 'F5', 0.694, -0.194, false],
      ['0', 395.95, 182.65999999999997, 3.97, 6.97, 6.97, 'F2', 0.694, -0.194, false],
      ['claim follows.', 60, 191.95000000000005, 58.73, 9.96, 9.96, 'F0', 0.694, -0.194, false]
    ] as const
  ).map(([str, x, y, width, height, scale, fontName, fontAscent, fontDescent, hasEOL]) => ({
    str,
    width,
    height,
    dir: 'ltr',
    hasEOL,
    fontName,
    fontAscent,
    fontDescent,
    transform: [scale, 0, 0, height, x, 800 - y]
  }))

test('does not skip same-row body text after a styled run-in heading', () => {
  const parts = [
    { ...item('Additional independent measurements.', 60, 180, 200, 10, false), fontName: 'Bold' },
    {
      ...item('For an input value, consider the complete', 270, 180, 230, 10, false),
      fontName: 'Body'
    },
    {
      ...item('result and its surrounding experimental context.', 60, 192, 400, 10, false),
      fontName: 'Body'
    }
  ]
  const result = extractDocument(document([page(parts)]))
  expect(result.units.some((u) => u.items.includes('1:0') && u.items.includes('1:2'))).toBe(false)
  expect(result.units.flatMap((u) => u.items)).toEqual(['1:0', '1:1', '1:2'])
  expect(result.units.flatMap((u) => u.originalStrings)).toEqual(parts.map((p) => p.str))
})

test('does not attach a following prose line before intervening right-hand native ink', () => {
  const parts = interruptedNativePrefix()
  const result = extractDocument(document([page(parts)]))
  const lead = result.units.find((u) => u.items.includes('1:0'))!
  const tail = result.units.find((u) => u.items.includes('1:15'))!
  expect(lead).not.toBe(tail)
  expect(tail.source).toBe('claim follows.')
  const sourceOrder = result.units.flatMap((u) => u.items)
  expect(sourceOrder.indexOf('1:14')).toBeLessThan(sourceOrder.indexOf('1:15'))
  expect(sourceOrder.slice().sort()).toEqual(parts.map((_, i) => '1:' + i).sort())
  expect(result.units.flatMap((u) => u.originalStrings).sort()).toEqual(
    parts.map((i) => i.str).sort()
  )
})

test.each([
  'present',
  'absent',
  'remote',
  'different row',
  'later native order',
  'aligned column',
  'raised glyph'
])('does not join right-hand prose across incoming native ink: %s', (condition) => {
  const mark = (str: string, x: number, y: number, width: number, fontName = 'Body') => ({
    ...item(str, x, y, width, 12, false),
    fontName,
    fontAscent: 0.694,
    fontDescent: -0.194
  })
  const parts = [
    mark('θ', 367, 354, 5, 'Math'),
    mark('The interior values are', 389, 354, 134),
    item('', 0, 800, 0, 0, true),
    mark('= 2', 259, 372, 18),
    mark(', . . . , K', 277, 372, 33, 'Math'),
    { ...mark(', and the outer value is fixed', 311, 372, 212), hasEOL: true }
  ]
  if (condition === 'absent') parts.splice(3, 2)
  if (condition === 'remote') parts[4].width -= 20
  if (condition === 'different row') parts[4].transform[5] += 12
  if (condition === 'later native order') parts.push(parts.splice(4, 1)[0])
  if (condition === 'aligned column') {
    parts[0].transform[4] = 289
    parts[1].transform[4] = 311
  }
  if (condition === 'raised glyph') parts[4].transform[5] += 4
  const saved = structuredClone(parts),
    result = extractDocument(document([page(parts)]))
  expect(
    result.units.some(
      (unit) =>
        unit.originalStrings.includes('The interior values are') &&
        unit.originalStrings.includes(', and the outer value is fixed')
    )
  ).toBe(!['present', 'raised glyph'].includes(condition))
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    parts.flatMap((part, i) => (part.str ? ['1:' + i] : [])).sort()
  )
  expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
    parts
      .filter((part) => part.str)
      .map((part) => part.str)
      .sort()
  )
  expect(parts).toEqual(saved)
})

test.each(['.', ','])(
  'retains the paragraph edge after splitting incoming math before a %s tail',
  (punctuation) => {
    const mark = (str: string, x: number, y: number, width: number, fontName = 'Body') => ({
      ...item(str, x, y, width, 11, false),
      fontName,
      fontAscent: 0.69,
      fontDescent: -0.194
    })
    const parts = [
      mark(', the nominal value of', 404, 335, 136),
      mark('ρ', 72, 349, 6, 'Math'),
      mark('has a fixed normalization and the measured response depends on', 85, 349, 350),
      mark('k', 442, 349, 6, 'Math'),
      { ...mark(punctuation, 457, 349, 3), hasEOL: true },
      mark('An independent paragraph introduces the next model.', 89, 362, 270)
    ]
    const saved = structuredClone(parts),
      result = extractDocument(document([page(parts)]))
    expect(
      result.units.some((unit) => unit.items.includes('1:2') && unit.items.includes('1:5'))
    ).toBe(punctuation === ',')
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      parts.map((_, i) => '1:' + i).sort()
    )
    expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
      parts.map((part) => part.str).sort()
    )
    expect(parts).toEqual(saved)
  }
)

test('keeps an uninterrupted prose wrap after the adjacent equation is absent', () => {
  const parts = interruptedNativePrefix().filter((_, i) => i === 0 || i === 15)
  const result = extractDocument(document([page(parts)]))
  expect(result.units).toHaveLength(1)
  expect(result.units[0].items).toEqual(['1:0', '1:1'])
  expect(result.units[0].source).toBe('By Lemma 1.1(a) and claim follows.')
})

test.each(['none', 'different appendix', 'body-sized heading', 'no section', 'body reference'])(
  'keeps a floating appendix caption outside bibliography only with its later section: %s',
  (fault) => {
    const caption =
      fault === 'body reference'
        ? 'Table A.1 contains the independent measurements discussed in the study.'
        : 'Table A.1. Independent measurements for the following appendix.'
    const floats = [
      item(caption, 60, 100, 440, 9),
      item('Fig. A.2. A separate explanatory drawing for the appendix.', 60, 300, 440, 9),
      item(
        fault === 'different appendix'
          ? 'Appendix B: Additional results'
          : 'Appendix A: Additional results',
        60,
        500,
        280,
        fault === 'body-sized heading' ? 9 : 12
      ),
      item(
        'This appendix describes the independent experiment and its additional results.',
        60,
        530,
        440
      )
    ]
    if (fault === 'no section') floats.splice(2, 1)
    const pages = [
      page([
        item('References', 60, 100, 120, 12),
        item('[1] A. Writer. A study in a journal.', 60, 140, 400)
      ]),
      page(floats, 2)
    ]
    const result = extractDocument(document(pages))
    const target = result.units.find((u) => u.originalStrings.includes(caption))!
    expect(!!target.sourceOnly).toBe(fault !== 'none')
    expect(result.units.find((u) => u.source.startsWith('[1]'))?.sourceOnly).toBe(true)
    expect(result.units.flatMap((u) => u.items).sort()).toEqual(
      pages.flatMap((p) => p.items.map((_, i) => `${p.page}:${i}`)).sort()
    )
  }
)

test('recognizes a repeated centered running title with a parenthesized version', () => {
  const pages = runningHeaderFixture()
  for (const p of pages) p.items[0].str = 'Repeated centered document title (revision 2)'
  const result = extractDocument(document(pages))
  for (const p of pages)
    expect(result.units.find((u) => u.items.includes(`${p.page}:0`))?.sourceOnly).toBe(true)
  expect(result.units.flatMap((u) => u.items).sort()).toEqual(
    pages.flatMap((p) => p.items.map((_, i) => `${p.page}:${i}`)).sort()
  )
})

test.each([
  'none',
  'body position',
  'nearby text',
  'two pages',
  'varying font',
  'varying position'
])('isolates a short repeated publication label only in an empty upper margin: %s', (fault) => {
  const pages = [1, 2, 3].slice(0, fault === 'two pages' ? 2 : 3).map((n) =>
    page(
      [
        {
          ...item(
            'Draft.',
            fault === 'varying position' && n === 3 ? 120 : 100,
            fault === 'body position' ? 95 : 35,
            28,
            10
          ),
          fontName: fault === 'varying font' && n === 3 ? 'other' : 'body'
        },
        {
          ...item(
            'The complete body paragraph explains the measurements and retains its original source.',
            100,
            fault === 'nearby text' ? 55 : 100,
            400
          ),
          fontName: 'body'
        }
      ],
      n
    )
  )
  const result = extractDocument(document(pages))
  for (const p of pages)
    expect(!!result.units.find((u) => u.items.includes(`${p.page}:0`))?.sourceOnly).toBe(
      fault === 'none'
    )
  expect(
    result.units.filter((u) => u.source.includes('complete body')).every((u) => !u.sourceOnly)
  ).toBe(true)
  expect(result.units.flatMap((u) => u.items).sort()).toEqual(
    pages.flatMap((p) => p.items.map((_, i) => `${p.page}:${i}`)).sort()
  )
})

function nativeCitationItem(
  str: string,
  x: number,
  y: number,
  width: number,
  hasEOL = false
): PdfLayoutTextItem {
  return {
    str,
    transform: [10, 0, 0, 10, x, y],
    width,
    height: 10,
    dir: 'ltr',
    fontName: 'F',
    fontAscent: 0.7,
    fontDescent: -0.2,
    hasEOL
  }
}

test.each(['shared source', 'mixed native owner', 'independent fraction'])(
  'conflicting fractions retain each native source once: %s',
  (shape) => {
    const native = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 12,
      fontName = 'Text',
      hasEOL = false
    ): PdfLayoutTextItem => ({
      ...nativeCitationItem(str, x, y, width, hasEOL),
      height,
      transform: [height, 0, 0, height, x, y],
      fontName,
      fontVertical: false
    })
    const items = [
      native('value =', 43, 495.4, 30),
      native('t', 186.1, 508.8, 5.9, 8.4, 'Math', true),
      native('t', 180, 500, 5.9, 8.4, 'Math'),
      native('−', 185.9, 500, 7.5, 8.4, 'Symbol'),
      native('1', 193.4, 500, 4.8, 8.4, 'Digit'),
      native('independent note', 257, 504.1, 40),
      native('t', 192.2, 491.6, 5.9, 8.4, 'Math')
    ]
    if (shape === 'mixed native owner') items.push(native('we use it.', 200, 491.6, 50, 10))
    if (shape === 'independent fraction') items[6].str = ''
    const saved = structuredClone(items),
      result = extractDocument({
        pages: [{ page: 1, width: 560, height: 800, rotation: 0, items }]
      })
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      items.flatMap((item, index) => (item.str.trim() ? ['1:' + index] : [])).sort()
    )
    expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
      items
        .filter((item) => item.str.trim())
        .map((item) => item.str)
        .sort()
    )
    for (const index of [0, 5])
      expect(
        result.units.find((unit) => unit.items.includes('1:' + index))?.sourceOnly
      ).toBeUndefined()
    if (shape === 'independent fraction') {
      const fraction = result.units.find((unit) => unit.source === 't/(t−1)')
      expect(fraction?.sourceOnly).toBe(true)
      expect(fraction?.risks).toEqual([])
    } else {
      for (const index of [1, 2, 3, 4, 6]) {
        const owner = result.units.find((unit) => unit.items.includes('1:' + index))
        expect(owner?.sourceOnly).toBe(true)
        expect(owner?.risks).toContain('formula-extraction')
      }
      if (shape === 'mixed native owner')
        expect(result.units.find((unit) => unit.items.includes('1:6'))?.items).toEqual([
          '1:6',
          '1:7'
        ])
    }
    expect(items).toEqual(saved)
  }
)
test.each([
  'positive',
  'missing target',
  'target not equation',
  'missing numbered peers',
  'no prose',
  'variable argument',
  'prefix row break',
  'far context',
  'foreign context font',
  'competing ink',
  'intervening owner'
])('requires native equation-reference and prose evidence before restoring a word: %s', (fault) => {
  const input: PdfLayoutPage = {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      nativeCitationItem('x = y + z', 120, 700, 100),
      nativeCitationItem('(2.3)', 500, 700, 25, true),
      nativeCitationItem('a = b + c', 120, 650, 100),
      nativeCitationItem('(2.4)', 500, 650, 25, true),
      nativeCitationItem('d = e + f', 120, 600, 100),
      nativeCitationItem('(2.5)', 500, 600, 25, true),
      nativeCitationItem('Inspect', 60, 500, 35),
      nativeCitationItem('(2.3)', 98, 500, 25),
      nativeCitationItem(' before continuing our argument.', 126, 500, 170, true)
    ]
  }
  const parts = input.items
  if (fault === 'missing target') parts[1].str = '(9.9)'
  if (fault === 'target not equation') parts[0].str = 'ordinary explanatory prose'
  if (fault === 'missing numbered peers') parts.splice(2, 4)
  if (fault === 'no prose') parts.at(-1)!.str = ' + x = y'
  if (fault === 'variable argument') parts[7].str = '(x)'
  if (fault === 'prefix row break') parts[6].hasEOL = true
  if (fault === 'far context') parts.at(-1)!.transform[4] += 35
  if (fault === 'foreign context font') parts.at(-1)!.fontName = 'Other'
  if (fault === 'competing ink') parts.push(nativeCitationItem('Other', 110, 500, 30, true))
  if (fault === 'intervening owner')
    parts.splice(7, 0, nativeCitationItem('side note', 450, 350, 50, true))
  const saved = structuredClone(input),
    result = extractDocument({ pages: [input] })
  const target = result.units.find((u) => u.originalStrings.includes('Inspect'))!
  expect(target).toBeDefined()
  expect(!!target.sourceOnly).toBe(fault !== 'positive')
  expect(
    result.units.filter((u) => /^\(\d+\.\d+\)$/.test(u.source)).every((u) => u.sourceOnly)
  ).toBe(true)
  expect(result.units.flatMap((u) => u.items).sort()).toEqual(parts.map((_, i) => '1:' + i).sort())
  expect(result.units.flatMap((u) => u.originalStrings).sort()).toEqual(
    parts.map((p) => p.str).sort()
  )
  expect(input).toEqual(saved)
})
test.each([
  'tail',
  'list',
  'missing peer',
  'terminal previous',
  'formula previous',
  'variable index',
  'math operator',
  'foreign font',
  'shifted column',
  'different rhythm',
  'unclosed native line',
  'competing ink',
  'intervening owner'
])('requires a native square-citation body continuation before restoring a line: %s', (fault) => {
  const input: PdfLayoutPage = {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      nativeCitationItem(
        'Several independent methods provide useful evidence for this analysis',
        60,
        700,
        300,
        true
      ),
      nativeCitationItem(
        'The complete experimental description allows us to evaluate performance',
        60,
        682.5,
        300,
        true
      ),
      nativeCitationItem('quantitatively [23].', 60, 665, 95, true)
    ]
  }
  const parts = input.items,
    target = parts[2]
  if (fault === 'list') target.str = 'MethodAlpha [21], MethodBeta [22], MethodGamma [23], and'
  if (fault === 'missing peer') parts.shift()
  if (fault === 'terminal previous') parts[1].str += '.'
  if (fault === 'formula previous') parts[1].str = 'function [x] = formula [y]'
  if (fault === 'variable index') target.str = 'function [x].'
  if (fault === 'math operator') target.str = 'function [23] = value'
  if (fault === 'foreign font') target.fontName = 'Math'
  if (fault === 'shifted column') target.transform[4] += 100
  if (fault === 'different rhythm') target.transform[5] -= 8
  if (fault === 'unclosed native line') target.hasEOL = false
  if (fault === 'competing ink') parts.push(nativeCitationItem('other', 80, 665, 20, true))
  if (fault === 'intervening owner')
    parts.splice(2, 0, nativeCitationItem('Side caption', 450, 300, 40, true))
  const saved = structuredClone(input),
    result = extractDocument({ pages: [input] }),
    owner = result.units.find((u) => u.originalStrings.includes(target.str))!
  expect(owner).toBeDefined()
  expect(!!owner.sourceOnly).toBe(!['tail', 'list', 'math operator'].includes(fault))
  // The operator control is already part of ordinary prose; the exception
  // must not split it or turn it into a standalone translatable expression.
  if (fault === 'math operator') expect(owner.items).toEqual(['1:0', '1:1', '1:2'])
  expect(result.units.flatMap((u) => u.items).sort()).toEqual(parts.map((_, i) => '1:' + i).sort())
  expect(result.units.flatMap((u) => u.originalStrings).sort()).toEqual(
    parts.map((p) => p.str).sort()
  )
  expect(input).toEqual(saved)
})

test.each([
  ...['bullets', 'algorithm'].flatMap((shape) =>
    [
      'positive',
      'missing previous marker',
      'missing next marker',
      'different column',
      'different font',
      'missing arrow'
    ].map((fault) => [shape, fault])
  ),
  ['algorithm', 'nonsequential number'],
  ['algorithm', 'same number'],
  ['algorithm', 'no marker fonts']
])(
  'keeps separately marked native record descriptions apart only with full evidence: %s / %s',
  (shape, fault) => {
    const mark = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      height = 10
    ): PdfLayoutTextItem => ({
      str,
      width,
      height,
      fontName,
      fontAscent: 0.7,
      fontDescent: -0.2,
      dir: 'ltr',
      transform: [height, 0, 0, height, x, 800 - y],
      hasEOL: false
    })
    const parts =
      shape === 'bullets'
        ? [
            mark('•', 60, 180, 5, 'Symbol'),
            mark('→', 152, 180, 10, 'Symbol'),
            mark('first response 0.0', 165, 180, 70),
            mark('•', 60, 191, 5, 'Symbol'),
            mark('→', 148, 191, 10, 'Symbol'),
            mark('next response 0.0', 161, 191, 74)
          ]
        : [
            mark('6:', 60, 180, 7, 'Body', 9),
            mark('←', 126, 180, 10, 'Symbol'),
            mark('the current input prefix', 139, 180, 96),
            mark('7:', 60, 191, 7, 'Body', 9),
            mark('y ←', 117, 191, 21, 'Math'),
            mark('the available next result', 141, 191, 90)
          ]
    if (fault === 'missing previous marker') parts[0].str = ''
    if (fault === 'missing next marker') parts[3].str = ''
    if (fault === 'different column') parts[3].transform[4] -= 20
    if (fault === 'different font') parts[3].fontName = 'Other'
    if (fault === 'missing arrow') parts[4].str = 'z'
    if (fault === 'nonsequential number') parts[3].str = '9:'
    if (fault === 'same number') parts[3].str = '6:'
    if (fault === 'no marker fonts') {
      delete parts[0].fontName
      delete parts[3].fontName
    }
    const saved = structuredClone(parts),
      result = extractDocument({
        pages: [{ page: 1, width: 600, height: 800, rotation: 0, items: parts }]
      })
    expect(
      result.units.some((unit) => unit.items.includes('1:2') && unit.items.includes('1:5'))
    ).toBe(fault !== 'positive')
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      parts.flatMap((part, i) => (part.str.trim() ? ['1:' + i] : [])).sort()
    )
    expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
      parts
        .filter((part) => part.str.trim())
        .map((part) => part.str)
        .sort()
    )
    expect(parts).toEqual(saved)
  }
)

test('bounds repeated sorting work for a dense uniform native row', async () => {
  const { vi } = await import('vitest')
  const count = 192
  const items: PdfLayoutTextItem[] = Array.from({ length: count }, (_, index) => ({
    str: 'x',
    width: 0.01,
    height: 0.01,
    dir: 'ltr',
    fontName: 'Anonymous',
    fontAscent: 0.7,
    fontDescent: -0.2,
    fontVertical: false,
    transform: [0.01, 0, 0, 0.01, 60 + index * 0.001, 500],
    hasEOL: false
  }))
  const saved = structuredClone(items)
  const nativeSort = Array.prototype.sort
  let sortedItems = 0
  const spy = vi.spyOn(Array.prototype, 'sort').mockImplementation(function (compare) {
    if (this.length >= count / 2) sortedItems += this.length
    return nativeSort.call(this, compare)
  })
  let result: ReturnType<typeof extractDocument>
  try {
    result = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
  } finally {
    spy.mockRestore()
  }
  // Count actual sorted input rather than imposing a machine-dependent timeout.
  expect(sortedItems).toBeLessThan(count * 60)
  expect(result.units.flatMap((unit) => unit.items)).toEqual(items.map((_, index) => '1:' + index))
  expect(result.units.flatMap((unit) => unit.originalStrings)).toEqual(
    items.map((item) => item.str)
  )
  expect(items).toEqual(saved)
})

test.each(['mixed script sizes', 'spacing accent', 'split caption'])(
  'preserves native ordering when the pending-row shortcut is unsafe: %s',
  (shape) => {
    const part = (str: string, x: number, y = 200, width = 5, height = 10): PdfLayoutTextItem => ({
      str,
      width,
      height,
      dir: 'ltr',
      fontName: 'Anonymous',
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false,
      transform: [height, 0, 0, height, x, 800 - y],
      hasEOL: false
    })
    const items =
      shape === 'mixed script sizes'
        ? [
            part('a', 60),
            part('1', 68, 197, 4, 7),
            part('2', 68, 203, 4, 7),
            part('+', 76),
            part('x', 84)
          ]
        : shape === 'spacing accent'
          ? [part('ˆ', 60.1, 198, 4), part('a', 60), part('+', 70), part('x', 80)]
          : [
              part('Ta', 60, 200, 10),
              part('ble 2. A complete caption.', 70, 200, 130),
              part('A separate complete sentence continues.', 60, 230, 220)
            ]
    const saved = structuredClone(items)
    const result = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
    expect(result.units.flatMap((unit) => unit.items)).toEqual(
      items.map((_, index) => '1:' + index)
    )
    expect(result.units.flatMap((unit) => unit.originalStrings)).toEqual(
      items.map((item) => item.str)
    )
    if (shape === 'split caption') {
      expect(result.units.map((unit) => unit.source)).toEqual([
        'Table 2. A complete caption.',
        'A separate complete sentence continues.'
      ])
    } else {
      expect(result.units).toHaveLength(1)
      expect(result.units[0].sourceOnly).toBe(true)
      expect(result.units[0].source).toBe(shape === 'spacing accent' ? 'ˆa + x' : 'a 12 + x')
    }
    expect(items).toEqual(saved)
  }
)

test.each([
  'complete',
  'missing font',
  'unraised letters',
  'unexplained ordinary word',
  'missing serial witness',
  'reversed native order'
])(
  'protects a numbered mathematical chain only when native scripts explain every flattened word: %s',
  (fault) => {
    const part = (
      str: string,
      x: number,
      y = 200,
      width = 5,
      height = 10,
      fontName = 'Math'
    ): PdfLayoutTextItem => ({
      str,
      width,
      height,
      dir: 'ltr',
      fontName,
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false,
      transform: [height, 0, 0, height, x, 800 - y],
      hasEOL: false
    })
    const items = [
      { ...part('(1)', 160, 150, 15), hasEOL: true },
      part('F', 60),
      part('ab', 65, 202, 6, 7, 'Index'),
      part('= d', 80),
      part('G', 93),
      part('ab', 98, 202, 6, 7, 'Index'),
      part('=', 112),
      part('H', 125),
      part('ab', 130, 202, 6, 7, 'Index'),
      { ...part('(2)', 160, 200, 15), hasEOL: true }
    ]
    if (fault === 'missing font') delete items[1].fontName
    if (fault === 'unraised letters') {
      for (const index of [2, 5, 8]) {
        items[index].height = 10
        items[index].transform = [10, 0, 0, 10, items[index].transform[4], 600]
      }
    }
    if (fault === 'unexplained ordinary word') items[4].str = 'word'
    if (fault === 'missing serial witness') items[0].str = '(4)'
    if (fault === 'reversed native order') [items[1], items[2]] = [items[2], items[1]]
    const saved = structuredClone(items)
    const result = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
    const owner = result.units.find((unit) => unit.items.includes('1:4'))!
    expect(owner.sourceOnly === true).toBe(fault === 'complete')
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      items.map((_, i) => '1:' + i).sort()
    )
    expect(result.units.flatMap((unit) => unit.originalStrings).sort()).toEqual(
      items.map((item) => item.str).sort()
    )
    expect(items).toEqual(saved)
  }
)

test.each(['complete', 'nonconsecutive captions', 'missing native metrics'])(
  'restores independent legend prose after references without changing mathematical owners: %s',
  (fault) => {
    const text = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body'
    ): PdfLayoutTextItem => ({
      str,
      width,
      height: 10,
      dir: 'ltr',
      fontName,
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false,
      transform: [10, 0, 0, 10, x, 800 - y],
      hasEOL: true
    })
    const references = [
      text('References', 40, 70, 55, 'Section-Bold'),
      text('[1] A. Writer. A complete published study. Journal 3, 15 (2001).', 40, 110, 400),
      text('[2] B. Author. Another complete published study. Journal 4, 20 (2002).', 40, 140, 400)
    ]
    const legends = [
      text('Figure legends', 40, 70, 75, 'Section-Bold'),
      { ...text('Figure 1.', 40, 110, 45, 'Section-Bold'), hasEOL: false },
      text(
        'A measured comparison of two groups with their complete explanatory caption and independent native sources.',
        90,
        110,
        430
      ),
      text(
        '(A) The upper panel shows the first measurement and describes its complete original experimental context.',
        40,
        150,
        480
      ),
      text('x = y', 40, 180, 30, 'Math'),
      { ...text('Figure 2.', 40, 220, 45, 'Section-Bold'), hasEOL: false },
      text(
        'A second measured comparison with a complete explanatory sentence and independently ordered native sources.',
        90,
        220,
        430
      ),
      text(
        '(B) The lower panel describes a separate measurement while preserving the original mathematical content.',
        40,
        260,
        480
      )
    ]
    if (fault === 'nonconsecutive captions') legends[5].str = 'Figure 4.'
    if (fault === 'missing native metrics') delete legends[2].fontAscent
    const table = [
      { ...text('Table 1', 40, 70, 35, 'Section-Bold'), hasEOL: false },
      text(
        '. An independent later comparison with complete measured values and explanatory text.',
        75,
        70,
        445,
        'Section-Bold'
      )
    ]
    const pages = [references, legends, table].map((items, index) => ({
      page: index + 1,
      width: 600,
      height: 800,
      rotation: 0,
      items
    }))
    const saved = structuredClone(pages),
      result = extractDocument({ pages })
    const caption = result.units.find((unit) => unit.items.includes('2:1'))!
    expect(caption.sourceOnly === true).toBe(fault !== 'complete')
    expect(result.units.find((unit) => unit.items.includes('2:4'))?.sourceOnly).toBe(true)
    expect(result.units.find((unit) => unit.items.includes('1:1'))?.sourceOnly).toBe(true)
    expect(result.units.find((unit) => unit.items.includes('3:0'))?.sourceOnly).toBe(true)
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
      pages.flatMap((page) => page.items.map((_, index) => page.page + ':' + index)).sort()
    )
    expect(pages).toEqual(saved)
  }
)

function terminalColumnOrderPage(mode = 'ordinary'): PdfLayoutPage {
  const page: PdfLayoutPage = {
    page: 5,
    width: 520,
    height: 800,
    rotation: 0,
    nativeFolioFontEvidence: {
      complete: true,
      fonts: {
        Body: { ascent: 0.7, descent: -0.2, vertical: false, nativeMetrics: true },
        Other: { ascent: 0.7, descent: -0.2, vertical: false, nativeMetrics: true }
      }
    },
    items: []
  }
  const line = (
    str: string,
    x: number,
    y: number,
    width = 227,
    font = 'Body',
    size = 10
  ): PdfLayoutTextItem => ({
    str,
    width,
    height: size,
    dir: 'ltr',
    fontName: font,
    fontAscent: 0.7,
    fontDescent: -0.2,
    fontVertical: false,
    transform: [size, 0, 0, size, x, 800 - y - size * 0.85],
    hasEOL: true
  })
  const para = (name: string, x: number, y: number): PdfLayoutTextItem[] => [
    line(name + ' ordinary narrative gives a complete explanation of the', x, y),
    line('independent evidence and preserves every original native word.', x, y + 12)
  ]
  const prefix = [line('Independent native header prefix.', 20, 60, 220)],
    leftA = para('Amber', 20, 150),
    leftB = para('Blue', 20, 620),
    rightA = para('Cedar', 267, 150),
    rightB = para('Dune', 267, 620),
    marker = line('5', 250, 660, 12, 'Body', 8)
  page.items = [...prefix, ...leftA, ...leftB, ...rightA, ...rightB, marker]
  if (mode === 'bad-font') delete page.nativeFolioFontEvidence
  if (mode === 'native-interleave')
    page.items = [...prefix, ...leftA, ...rightA, ...leftB, ...rightB, marker]
  if (mode === 'overlap') for (const i of leftB) i.width = 270
  if (mode === 'nonterminal') page.items.push(line('An independent final note.', 20, 690, 200))
  if (mode === 'multiple-numbers')
    page.items.splice(page.items.length - 1, 0, line('5', 250, 646, 12, 'Body', 8))
  if (mode === 'not-page') marker.str = '73'
  if (mode === 'missing-frame') page.items = [...prefix, ...leftA, ...rightA, ...rightB, marker]
  if (mode === 'body-other-face') for (const i of leftB) i.fontName = 'Other'
  if (mode === 'unsupported-prefix') prefix[0].dir = 'rtl'
  if (mode === 'missing-prefix') page.items = page.items.filter((i) => !prefix.includes(i))
  if (mode === 'foreign-prefix-order')
    page.items = [...leftA, ...prefix, ...leftB, ...rightA, ...rightB, marker]
  if (mode === 'marker-not-below') marker.transform[5] = 800 - 630 - 8 * 0.85
  return page
}

const terminalColumnExpectedHeads: Record<string, string[]> = {
  ordinary: ['Independent', 'Amber', 'Blue', 'Cedar', 'Dune', '5'],
  'bad-font': ['Independent', 'Amber', 'Cedar', 'Blue', 'Dune', '5'],
  'native-interleave': ['Independent', 'Amber', 'Cedar', 'Blue', 'Dune', '5'],
  overlap: ['Independent', 'Amber', 'Cedar', 'Blue', '5'],
  nonterminal: ['Independent', 'Amber', 'Cedar', 'Blue', 'Dune', '5', 'An'],
  'multiple-numbers': ['Independent', 'Amber', 'Cedar', 'Blue', 'Dune', '5', '5'],
  'not-page': ['Independent', 'Amber', 'Cedar', 'Blue', 'Dune', '73'],
  'missing-frame': ['Independent', 'Amber', 'Cedar', 'Dune', '5'],
  'body-other-face': ['Independent', 'Amber', 'Cedar', 'Blue', 'Dune', '5'],
  'unsupported-prefix': ['Amber', 'Cedar', 'Blue', 'Dune', '5', 'Independent'],
  'missing-prefix': ['Amber', 'Cedar', 'Blue', 'Dune', '5'],
  'foreign-prefix-order': ['Independent', 'Amber', 'Cedar', 'Blue', 'Dune', '5'],
  'marker-not-below': ['Independent', 'Amber', 'Cedar', 'Blue', 'Dune']
}

test.each([
  'ordinary',
  'bad-font',
  'native-interleave',
  'overlap',
  'nonterminal',
  'multiple-numbers',
  'not-page',
  'missing-frame',
  'body-other-face',
  'unsupported-prefix',
  'missing-prefix',
  'foreign-prefix-order',
  'marker-not-below'
])('keeps a native terminal scalar out of proved narrative column cuts: %s', (mode) => {
  const page = terminalColumnOrderPage(mode),
    before = JSON.stringify(page),
    layout = extractDocument({ pages: [page] })
  expect(layout.pages[0].blocks.map((b) => b.source.split(' ')[0])).toEqual(
    terminalColumnExpectedHeads[mode]
  )
  expect(JSON.stringify(page)).toBe(before)
  const expectedKeys = page.items
    .flatMap((item, index) => (item.str.trim() ? [page.page + ':' + index] : []))
    .sort()
  expect(layout.pages[0].blocks.flatMap((b) => b.items).sort()).toEqual(expectedKeys)
  if (mode === 'ordinary') {
    const scalar = layout.units.find((u) => u.source === '5')
    expect(scalar).toMatchObject({
      kind: 'other',
      sourceOnly: true,
      preserve: 'literal',
      items: ['5:9'],
      originalStrings: ['5']
    })
    expect(layout.pages).toHaveLength(1)
  }
})

// A raised radical with a multi-glyph operand needs its complete native bar.
// Keep both ordinary prose and the already protected mathematical prefix.
function ruledNativeRadicalPage(equation = false) {
  const fonts: Record<
    string,
    { ascent: number; descent: number; vertical: boolean; nativeMetrics: boolean }
  > = {
    body: { ascent: 0.7, descent: -0.2, vertical: false, nativeMetrics: true },
    math: { ascent: 0.7, descent: -0.2, vertical: false, nativeMetrics: true },
    radical: { ascent: 0.75, descent: -0.194, vertical: false, nativeMetrics: true }
  }
  const items: PdfLayoutTextItem[] = []
  const add = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'math',
    size = 10,
    hasEOL = false
  ) =>
    items.push({
      str,
      width,
      height: size,
      dir: 'ltr',
      transform: [size, 0, 0, size, x, y],
      fontName,
      fontAscent: fonts[fontName].ascent,
      fontDescent: fonts[fontName].descent,
      fontVertical: false,
      hasEOL
    }) - 1
  add('The preceding paragraph stays ordinary.', 40, 700, 400, 'body', 10, true)
  let roots: number[],
    bases: number[],
    rules: NonNullable<PdfLayoutPage['nativeReferenceEvidence']>['rules']
  if (equation) {
    add('p', 40, 688, 6)
    add(', rs', 46, 688, 15)
    add('p/', 63, 688, 10)
    add('2', 73, 688, 5)
    add('− ', 81, 688, 10)
    const first = add('√', 91, 696.3, 8.3, 'radical'),
      firstBase = add('fun', 99.3, 688, 14)
    add('q', 115, 688, 5)
    add('=', 123, 688, 7)
    add('|', 133, 688, 3)
    add('q', 136, 688, 6)
    add('uv', 142, 691.6, 6, 'math', 7)
    add('|', 149, 688, 3)
    add('2', 152.01, 691.6, 3.5, 'math', 7)
    add('/', 156, 688, 5)
    add('(rs', 161, 688, 12)
    add('q', 175, 688, 6)
    add('+ 2', 183, 688, 14)
    const second = add('√', 197.3, 696.3, 8.3, 'radical'),
      secondBase = add('fun', 205.6, 688, 14)
    add('q', 221, 688, 5)
    roots = [first, second]
    bases = [firstBase, secondBase]
    rules = [
      { left: 99.3, right: 120, baseline: 696.5, halfHeight: 0.2, operators: [12] },
      { left: 205.6, right: 226, baseline: 696.5, halfHeight: 0.2, operators: [13] }
    ]
  } else {
    add('The expression is', 40, 688, 70, 'body')
    roots = [add('√', 112, 696.3, 8.3, 'radical')]
    bases = [add('a β', 120.3, 688, 12)]
    rules = [{ left: 120.3, right: 132.3, baseline: 696.5, halfHeight: 0.2, operators: [12] }]
  }
  const tail = add(
    '), so ordinary explanatory words remain translatable.',
    equation ? 226 : 136,
    688,
    290,
    'body',
    10,
    true
  )
  const page: PdfLayoutPage = {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    nativeReferenceEvidence: { complete: true, fonts, rules },
    items
  }
  return { page, roots, bases, tail }
}

for (const equation of [false, true])
  test(`a native ruled multi-glyph radical retains its row and ordinary prose (${equation ? 'expression' : 'paragraph'})`, () => {
    const f = ruledNativeRadicalPage(equation),
      before = structuredClone(f.page),
      layout = extractDocument({ pages: [f.page], pageCount: 1 })
    const line = (index: number) =>
      layout.pages[0].blocks
        .flatMap((block) => block.lines)
        .find((row) => row.items.includes(`1:${index}`))
    const unit = (index: number) =>
      layout.units.find((value) => value.items.includes(`1:${index}`))!
    f.roots.forEach((root, i) => assert.equal(line(root), line(f.bases[i])))
    assert.notEqual(unit(0).sourceOnly, true)
    assert.notEqual(unit(f.tail).sourceOnly, true)
    if (equation) {
      assert.equal(unit(f.roots[0]), unit(f.roots[1]))
      assert.equal(unit(f.roots[0]).preserve, 'formula')
      for (const index of [1, 2, 3, 4, 5]) assert.equal(unit(index).sourceOnly, true)
    }
    const keys = layout.units.flatMap((value) => value.items)
    assert.equal(new Set(keys).size, f.page.items.length)
    assert.equal(keys.length, f.page.items.length)
    assert.deepEqual(f.page, before)
  })

for (const fault of [
  'no-rule',
  'ordinaryword-without-rule',
  'displaced-bar',
  'bar-covers-only-prefix',
  'native-break',
  'interposed-owner',
  'wrong-font-witness',
  'foreign-bar-text',
  'ambiguous-rule',
  'wrong-origin'
])
  test(`a multi-glyph radical refuses incomplete native ownership: ${fault}`, () => {
    const f = ruledNativeRadicalPage(),
      p = f.page,
      root = f.roots[0],
      base = f.bases[0],
      evidence = p.nativeReferenceEvidence!,
      rule = evidence.rules[0]
    if (fault === 'no-rule') evidence.rules = []
    if (fault === 'ordinaryword-without-rule') {
      p.items[base].str = 'ordinaryword'
      evidence.rules = []
    }
    if (fault === 'displaced-bar') rule.left += 5
    if (fault === 'bar-covers-only-prefix') rule.right = rule.left + 3
    if (fault === 'native-break') p.items[root].hasEOL = true
    if (fault === 'interposed-owner')
      p.items.splice(base, 0, {
        ...p.items[base],
        str: 'Independent word',
        transform: [10, 0, 0, 10, 500, 500]
      })
    if (fault === 'wrong-font-witness') evidence.fonts.math.descent = -0.25
    if (fault === 'foreign-bar-text')
      p.items.push({
        ...p.items[0],
        str: 'Foreign paragraph',
        width: 50,
        transform: [10, 0, 0, 10, 120, 697]
      })
    if (fault === 'ambiguous-rule') evidence.rules.push(structuredClone(rule))
    if (fault === 'wrong-origin') p.items[root].transform[5] -= 3
    const before = structuredClone(p),
      layout = extractDocument({ pages: [p], pageCount: 1 })
    const line = (index: number) =>
      layout.pages[0].blocks
        .flatMap((block) => block.lines)
        .find((row) => row.items.includes(`1:${index}`))
    assert.notEqual(line(root), line(fault === 'interposed-owner' ? base + 1 : base))
    assert.deepEqual(p, before)
  })

// An independent fraction already has a protected expectation owner. A new
// multi-glyph radical row must not make that isolated mathematical E prose.
test.each(['R θ', 'R T'])(
  'an independent expectation fraction retains its mathematical protection with %s',
  (radicand) => {
    const f = ruledNativeRadicalPage(),
      p = f.page,
      native = (
        str: string,
        x: number,
        y: number,
        width: number,
        fontName = 'math',
        hasEOL = false
      ): PdfLayoutTextItem => ({
        ...p.items[fontName === 'body' ? 0 : fontName === 'radical' ? f.roots[0] : f.bases[0]],
        str,
        width,
        transform: [10, 0, 0, 10, x, y],
        fontName,
        hasEOL
      })
    p.items = [
      native(
        'The complete preceding explanation describes this independent estimate.',
        40,
        550,
        400,
        'body',
        true
      ),
      native('E', 200, 518, 7.4),
      native('1', 224, 524.7, 5, 'math', true),
      native('√', 216.3, 518.3, 8.3, 'radical'),
      native(radicand, 224.6, 509.8, 12, 'math', true)
    ]
    const evidence = p.nativeReferenceEvidence
    assert.ok(evidence?.complete)
    evidence.rules = [
      { left: 216.3, right: 236.6, baseline: 520.5, halfHeight: 0.2, operators: [8] },
      { left: 224.6, right: 236.6, baseline: 518.5, halfHeight: 0.2, operators: [9] }
    ]
    const before = structuredClone(p),
      result = extractDocument({ pages: [p], pageCount: 1 }),
      expectation = result.units.find((u) => u.items.includes('1:1'))!
    assert.equal(expectation.sourceOnly, true)
    assert.equal(expectation.preserve, 'formula')
    assert.deepEqual(p, before)
  }
)

for (const fault of [
  'mathematical predecessor',
  'no explanatory tail',
  'unfinished tail',
  'no preceding row',
  'remote prose',
  'disjoint prose',
  'unsupported tail',
  'unsupported interior',
  'unknown interior width',
  'unknown interior metrics'
])
  test('a ruled radical needs the complete prose-row collision context: ' + fault, () => {
    const f = ruledNativeRadicalPage(true),
      p = f.page
    if (fault === 'mathematical predecessor') p.items[0].str = 'E'
    if (fault === 'no explanatory tail') p.items[f.tail].str = 'q'
    if (fault === 'unfinished tail') p.items[f.tail].hasEOL = false
    if (fault === 'no preceding row') p.items[0].hasEOL = false
    if (fault === 'remote prose') p.items[0].transform[5] += 10
    if (fault === 'disjoint prose') p.items[0].transform[4] = 500
    if (fault === 'unsupported tail') p.items[f.tail].transform[1] = 1
    if (fault === 'unsupported interior') p.items[3].transform[1] = 1
    if (fault === 'unknown interior width') p.items[3].width = Number.NaN
    if (fault === 'unknown interior metrics') delete p.items[3].fontDescent
    const before = structuredClone(p),
      layout = extractDocument({ pages: [p], pageCount: 1 }),
      line = (index: number) =>
        layout.pages[0].blocks
          .flatMap((block) => block.lines)
          .find((row) => row.items.includes('1:' + index))
    f.roots.forEach((root, index) => assert.notEqual(line(root), line(f.bases[index])))
    assert.deepEqual(p, before)
  })

test('a complete preceding prose row need not end in sentence punctuation', () => {
  const f = ruledNativeRadicalPage(true),
    p = f.page
  p.items[0].str = 'The preceding paragraph stays ordinary'
  const before = structuredClone(p),
    result = extractDocument({ pages: [p], pageCount: 1 }),
    line = (index: number) =>
      result.pages[0].blocks
        .flatMap((block) => block.lines)
        .find((row) => row.items.includes('1:' + index))
  f.roots.forEach((root, index) => assert.equal(line(root), line(f.bases[index])))
  assert.notEqual(result.units.find((u) => u.items.includes('1:0'))!.sourceOnly, true)
  assert.notEqual(result.units.find((u) => u.items.includes('1:' + f.tail))!.sourceOnly, true)
  assert.deepEqual(p, before)
})

function terminalWebReferenceFixture(fault = 'complete') {
  const native = (
    str: string,
    x: number,
    y: number,
    width: number,
    hasEOL = true,
    fontName = 'Reference',
    height = 7.9701
  ): PdfLayoutTextItem => ({
    str,
    width,
    height,
    dir: 'ltr',
    transform: [height, 0, 0, height, x, y],
    fontName,
    fontAscent: 0.678,
    fontDescent: -0.216,
    fontVertical: false,
    hasEOL
  })
  const items = [
    native('References', 52, 700, 70, true, 'Heading', 12),
    native('[1]', 52, 650, 13.28, false),
    native('Example Group, “First independent reference,” 2022.', 70.26, 650, 230),
    native('[2]', 52, 641, 13.28, false),
    native('Other Group, “Another reference,” https://example.invalid/', 70.26, 641, 230),
    native('catalogue/research-record', 70.26, 632, 81),
    native('[3]', 52, 623, 13.28, false),
    native('A. Author, “A complete article about independently verified systems', 70.26, 623, 230),
    native('and their reliable boundaries,” Example Journal, 2026. https:', 70.26, 614, 230),
    native('//example.invalid/complete-reference', 70.26, 605, 172)
  ]
  const fonts = Object.fromEntries(
    ['Reference', 'Heading', 'Other'].map((name) => [
      name,
      { ascent: 0.678, descent: -0.216, vertical: false as const, nativeMetrics: true as const }
    ])
  )
  const page: PdfLayoutPage = {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items,
    nativeReferenceEvidence: { complete: true, rules: [], fonts }
  }
  if (fault === 'incomplete proof')
    page.nativeReferenceEvidence = { complete: false, reason: 'unproved' }
  if (fault === 'split heading literal') items[0].str = 'Re ferences'
  if (fault === 'different author font') items[7].fontName = 'Other'
  if (fault === 'missing peer') items[1].str = '[8]'
  if (fault === 'wrong hanging rail') items[8].transform[4] += 8
  if (fault === 'unknown outside font')
    items.unshift(native('Outside', 420, 730, 40, true, 'Unknown'))
  if (fault === 'foreign ink domain') items.splice(6, 0, native('Foreign label', 80, 614, 60))
  if (fault === 'following record')
    items.push(
      native('[4]', 52, 596, 13.28, false),
      native('Independent Group, “A following record,” 2026.', 70.26, 596, 230)
    )
  if (fault === 'open URL') items.at(-1)!.str = 'unfinished'
  if (fault === 'formula author') items[7].str = 'A. Value = B + C, “A complete symbolic expression'
  if (fault === 'accessor metadata')
    Object.defineProperty(items[7], 'fontName', { get: () => 'Reference' })
  if (fault === 'native rule' || fault === 'disjoint native rule')
    page.nativeReferenceEvidence = {
      complete: true,
      fonts,
      rules: [
        {
          left: 20,
          right: 200,
          baseline: fault === 'native rule' ? 614 : 300,
          halfHeight: 0.5,
          operators: [1]
        }
      ]
    }
  return {
    page,
    raw: { pages: [page], pageCount: fault === 'unknown document end' ? 2 : 1 },
    marker: items.findIndex((item) => item.str === '[3]'),
    author: items.findIndex((item) => item.str.startsWith('A. ')),
    tail: items.findIndex((item) => item.str === '//example.invalid/complete-reference')
  }
}

test.each([
  'complete',
  'incomplete proof',
  'split heading literal',
  'different author font',
  'missing peer',
  'wrong hanging rail',
  'unknown outside font',
  'foreign ink domain',
  'following record',
  'open URL',
  'formula author',
  'accessor metadata',
  'native rule',
  'disjoint native rule',
  'unknown document end'
])('keeps only a closed terminal native web-reference author with its own marker: %s', (fault) => {
  const { raw, page, marker, author, tail } = terminalWebReferenceFixture(fault),
    before = JSON.stringify(page),
    result = extractDocument(raw),
    owner = (n: number) => result.units.find((unit) => unit.items.includes('1:' + n))
  const admitted = fault === 'complete' || fault === 'disjoint native rule'
  expect(owner(marker) === owner(author)).toBe(admitted)
  if (admitted) expect(owner(tail)).toBe(owner(marker))
  expect(JSON.stringify(page)).toBe(before)
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    page.items.flatMap((item, n) => (item.str.trim() ? ['1:' + n] : [])).sort()
  )
})

function supplementaryFrontmatterFixture(fault = 'complete'): {
  pages: PdfLayoutPage[]
  pageCount: number
} {
  const part = (
    str: string,
    x: number,
    y: number,
    width: number,
    height = 10,
    fontName = 'Body',
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    width,
    height,
    dir: 'ltr',
    transform: [height, 0, 0, height, x, y],
    fontName,
    fontAscent: 0.7,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  const fonts = {
    Body: { ascent: 0.7, descent: -0.2, vertical: false as const, nativeMetrics: true as const },
    Heading: { ascent: 0.7, descent: -0.2, vertical: false as const, nativeMetrics: true as const }
  }
  const first: PdfLayoutPage = {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      part('References', 54, 700, 100, 14, 'Heading'),
      part('[1] A complete independent reference with publication data, 2024.', 54, 660, 380),
      part('[2] Another complete bibliographic entry with its own title, 2025.', 54, 646, 380)
    ]
  }
  const items = [
    part('Supplementary Material for “An independent experiment', 88, 690, 436, 14.4, 'Heading'),
    part(
      'with controlled models and conservative source ownership”',
      115,
      674,
      382,
      14.4,
      'Heading'
    ),
    part('Anonymous submission', 245.5, 640, 121, 12, 'Heading'),
    part('A', 76, 570, 8.6, 12, 'Heading', false),
    part('Additional Experimental Controls', 97, 570, 170, 12, 'Heading'),
    part(
      'The complete independent experiment uses separate models and controls to verify every source boundary',
      54,
      556,
      234
    ),
    part(
      'while retaining all mathematical and literal regions in their original form.',
      54,
      544,
      234
    ),
    part('x = y + 1', 90, 500, 100),
    part('An ordinary paragraph retains every original source and statement.', 54, 470, 234),
    part('Independent controls keep the complete narrative in its own frame.', 54, 456, 234),
    part('The final sentence closes the ordinary body without a role change.', 54, 442, 234)
  ]
  const second: PdfLayoutPage = {
    page: 2,
    width: 612,
    height: 792,
    rotation: 0,
    items,
    nativeSectionFontEvidence: { complete: true, fonts }
  }
  if (fault === 'incomplete census') second.nativeSectionFontEvidence = { complete: false }
  if (fault === 'missing close') items[1].str = items[1].str.slice(0, -1)
  if (fault === 'different section') items[3].str = 'B'
  if (fault === 'body heading font') items[5].fontName = 'Heading'
  if (fault === 'open body') items[6].str = items[6].str.slice(0, -1)
  if (fault === 'foreign frontmatter')
    items.splice(3, 0, part('Foreign entry', 245, 610, 120, 12, 'Heading'))
  return { pages: [first, second], pageCount: 2 }
}

test.each([
  'complete',
  'incomplete census',
  'missing close',
  'different section',
  'body heading font',
  'open body',
  'foreign frontmatter'
])('moves only a fully closed native supplementary frontmatter reference boundary: %s', (fault) => {
  const raw = supplementaryFrontmatterFixture(fault),
    before = structuredClone(raw),
    result = extractDocument(raw),
    title = result.units.find((unit) => unit.items.includes('2:0')),
    author = result.units.find((unit) => unit.source === 'Anonymous submission')
  expect(!!title?.sourceOnly).toBe(fault !== 'complete')
  expect(!!author?.sourceOnly).toBe(fault !== 'complete')
  expect(result.units.find((unit) => unit.source === 'x = y + 1')?.sourceOnly).toBe(true)
  expect(raw).toEqual(before)
})

function parallelFigureCaptionFixture(fault = 'complete'): PdfLayoutPage {
  const items: PdfLayoutTextItem[] = [],
    font = 10,
    add = (
      str: string,
      x: number,
      y: number,
      width: number,
      name = 'Body',
      hasEOL = true
    ): void => {
      items.push({
        str,
        width,
        height: font,
        dir: 'ltr',
        transform: [font, 0, 0, font, x, y],
        fontName: name,
        fontAscent: 0.7,
        fontDescent: -0.2,
        fontVertical: false,
        hasEOL
      })
    }
  for (let n = 0; n < 3; n++) {
    const x = 80 + n * 135
    add('Figure ' + (n + 1) + ':', x, 434, 38, 'Body', false)
    add('Independent title', x + 45, 434, 83, fault === 'same font' ? 'Body' : 'Strong')
    add('A complete local panel description.', x, 423, 128)
  }
  const page: PdfLayoutPage = {
    page: 1,
    width: 700,
    height: 792,
    rotation: 0,
    items,
    nativeSectionFontEvidence: {
      complete: true,
      fonts: Object.fromEntries(
        ['Body', 'Strong'].map((name) => [
          name,
          { ascent: 0.7, descent: -0.2, vertical: false as const, nativeMetrics: true as const }
        ])
      )
    }
  }
  if (fault === 'incomplete font') page.nativeSectionFontEvidence = { complete: false }
  if (fault === 'unknown foreign font') add('Independent remote source', 80, 700, 120, 'Unknown')
  if (fault === 'ordinary prose') for (const n of [0, 3, 6]) items[n].str = 'An independent note:'
  if (fault === 'nonserial labels') items[3].str = 'Figure 4:'
  if (fault === 'open terminal') items[2].str = items[2].str.slice(0, -1)
  if (fault === 'overhanging source') items[2].width = 140
  if (fault === 'foreign crossing') add('Foreign source', 120, 429, 50)
  if (fault === 'unclosed continuation') add('An unrelated continuation', 80, 380, 350)
  if (fault === 'closed next section') add('4.6 Independent controls', 80, 380, 350)
  if (fault === 'rotated caption') items[1].transform[1] = 1
  if (fault === 'clipped foreign') add('Foreign source', 690, 700, 30)
  if (fault === 'single caption') items.splice(3)
  if (fault === 'narrow external sentence' || fault === 'two external sentences') {
    add('An external sentence.', 350, 412, 105)
    if (fault === 'two external sentences') add('Another external statement.', 350, 401, 110)
    add('4.6 Independent controls', 80, 370, 350)
  }
  return page
}

test.each([
  'complete',
  'same font',
  'closed next section',
  'incomplete font',
  'unknown foreign font',
  'ordinary prose',
  'nonserial labels',
  'open terminal',
  'overhanging source',
  'foreign crossing',
  'unclosed continuation',
  'rotated caption',
  'clipped foreign',
  'single caption',
  'narrow external sentence',
  'two external sentences'
])('keeps only complete parallel native figure captions independent: %s', (fault) => {
  const page = parallelFigureCaptionFixture(fault),
    before = structuredClone(page),
    result = extractDocument({ pages: [page], pageCount: 1 }),
    owners = [0, 3, 6].map((index) =>
      result.units.find((unit) => unit.items.includes('1:' + index))
    ),
    independent =
      owners.every(Boolean) &&
      new Set(owners).size === 3 &&
      owners.every(
        (owner, n) =>
          owner!.items.length === 3 &&
          owner!.items.every(
            (key) => Number(key.split(':')[1]) >= n * 3 && Number(key.split(':')[1]) < (n + 1) * 3
          )
      )
  expect(independent).toBe(['complete', 'same font', 'closed next section'].includes(fault))
  if (independent)
    expect(owners.every((owner) => !owner!.sourceOnly && !owner!.preserve)).toBe(true)
  if (fault === 'narrow external sentence' || fault === 'two external sentences') {
    const external = result.units.find((unit) => unit.items.includes('1:9'))
    expect(external).toBeDefined()
    expect(external).not.toBe(owners[2])
    if (fault === 'two external sentences')
      expect(result.units.find((unit) => unit.items.includes('1:10'))).not.toBe(owners[2])
  }
  expect(page).toEqual(before)
  const included = result.units.flatMap((unit) => unit.items)
  expect(new Set(included).size).toBe(included.length)
  for (let index = 0; index < page.items.length; index++) expect(included).toContain('1:' + index)
})

// The citation stays in its existing owners; only its ordinary lead-in regains
// eligibility after the complete original body row proves its purpose.
function alphabeticCitationBody(shape: string): { page: PdfLayoutPage; prefix: number } {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    size = 10
  ): PdfLayoutTextItem => ({
    str,
    width,
    height: size,
    dir: 'ltr',
    fontName: size === 10 ? 'Body' : 'Script',
    fontAscent: 0.7,
    fontDescent: -0.2,
    fontVertical: false,
    transform: [size * 0.98, 0, 0, size, x, y],
    hasEOL: false
  })
  const items = [
    {
      ...item('Our complete ordinary paragraph explains the independently chosen', 60, 200, 460),
      hasEOL: true
    },
    item('approach [', 60, 186, 46),
    item('ABC12', 106, 186, 26),
    item(',', 132, 186, 3),
    item('CDEF34', 139, 186, 27),
    {
      ...item(']. This ordinary explanation continues with the existing source.', 166, 186, 370),
      hasEOL: true
    },
    {
      ...item('Another complete body sentence remains separate and translatable.', 60, 172, 460),
      hasEOL: true
    }
  ]
  if (shape === 'raised-plus')
    items.splice(
      2,
      1,
      item('ABC', 106, 186, 14),
      item('+', 120, 189.5, 6, 7),
      item('12', 126, 186, 6)
    )
  if (shape === 'math-function') items[1].str = 'log ['
  if (shape === 'not-bibliography-keys') items[2].str = 'ABC'
  if (shape === 'no-close') items[5].str = 'This ordinary explanation has no reference closure.'
  if (shape === 'unfinished-row') items[5].hasEOL = false
  if (shape === 'finished-body') items[0].str += '.'
  if (shape === 'different-body-font') items[0].fontName = 'Other'
  if (shape === 'foreign-prefix') items.push({ ...item('x = y', 63, 186, 32), hasEOL: true })
  const page: PdfLayoutPage = {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items,
    nativeSectionFontEvidence: {
      complete: true,
      fonts: Object.fromEntries(
        ['Body', 'Script', 'Other'].map((name) => [
          name,
          { ascent: 0.7, descent: -0.2, vertical: false as const, nativeMetrics: true as const }
        ])
      )
    }
  }
  if (shape === 'missing-native-font') page.nativeSectionFontEvidence = { complete: false }
  return { page, prefix: 1 }
}

test.each([
  'complete',
  'raised-plus',
  'math-function',
  'not-bibliography-keys',
  'no-close',
  'unfinished-row',
  'finished-body',
  'different-body-font',
  'foreign-prefix',
  'missing-native-font'
])(
  'restores only an original alphabetic citation lead-in proved by a complete native body wrap: %s',
  (shape) => {
    const { page, prefix } = alphabeticCitationBody(shape),
      saved = structuredClone(page),
      result = extractDocument({ pages: [page] }),
      owner = result.units.find((u) => u.items.includes('1:' + prefix))
    assert.ok(owner)
    assert.equal(
      owner.sourceOnly,
      shape === 'complete' || shape === 'raised-plus' ? undefined : true
    )
    if (shape !== 'foreign-prefix') assert.equal(owner.source, page.items[prefix].str)
    const actual = result.units.flatMap((u) => u.items),
      expected = page.items.flatMap((i, n) => (i.str.trim() ? ['1:' + n] : []))
    assert.deepEqual([...actual].sort(), expected.sort())
    assert.equal(actual.length, new Set(actual).size)
    assert.deepEqual(
      result.units.flatMap((u) => u.originalStrings).sort(),
      page.items
        .filter((i) => i.str.trim())
        .map((i) => i.str)
        .sort()
    )
    assert.deepEqual(page, saved)
  }
)

test.each([
  'mixed-case-key',
  'mixed-key-short-year',
  'closed-previous-reference',
  'closed-reference-without-year',
  'author-possessive',
  'nonprose-possessive',
  'far-zero-mark',
  'overlapping-zero-mark',
  'article-prose',
  'article-variable'
])('requires the complete original native alphabetic citation context: %s', (shape) => {
  const { page } = alphabeticCitationBody('complete')
  if (shape.startsWith('mixed-')) {
    page.items[2].str = shape === 'mixed-key-short-year' ? 'Abc1' : 'Abc12'
    page.items[4].str = 'Cdef34'
  }
  if (shape.startsWith('closed-')) {
    const native = page.items[0]
    page.items.splice(
      0,
      1,
      {
        ...native,
        str: 'Our complete ordinary paragraph explains the work of these authors [',
        width: 400,
        hasEOL: false
      },
      {
        ...native,
        str: shape === 'closed-reference-without-year' ? 'Def' : 'DEF34',
        width: 24,
        transform: [...native.transform.slice(0, 4), 460, 200],
        hasEOL: false
      },
      {
        ...native,
        str: ']',
        width: 4,
        transform: [...native.transform.slice(0, 4), 484, 200],
        hasEOL: true
      }
    )
  }
  if (shape.endsWith('possessive'))
    page.items[0].str =
      'The ordinary representation supports this complete conclusion x = 0. ' +
      (shape === 'author-possessive' ? 'By' : 'via') +
      ' Writer’s'
  if (shape.endsWith('zero-mark')) {
    const native = page.items[0],
      y = shape === 'far-zero-mark' ? 130 : 186
    page.items.push(
      {
        ...native,
        str: 'x',
        width: 6,
        hasEOL: false,
        transform: [...native.transform.slice(0, 4), 110, y]
      },
      {
        ...native,
        str: '\u0338',
        width: 0,
        hasEOL: false,
        transform: [...native.transform.slice(0, 4), 110, y]
      },
      {
        ...native,
        str: '= 0',
        width: 15,
        hasEOL: true,
        transform: [...native.transform.slice(0, 4), 116, y]
      }
    )
  }
  if (shape.startsWith('article-'))
    page.items[5].str =
      shape === 'article-prose'
        ? '], a complete ordinary explanation remains in the body.'
        : '], a + x = y'
  const prefix = page.items.findIndex((i) => i.str === 'approach ['),
    before = structuredClone(page),
    result = extractDocument({ pages: [page] }),
    owner = result.units.find((u) => u.items.includes('1:' + prefix))
  assert.ok(owner)
  assert.equal(
    owner.sourceOnly,
    [
      'mixed-case-key',
      'closed-previous-reference',
      'author-possessive',
      'far-zero-mark',
      'article-prose'
    ].includes(shape)
      ? undefined
      : true
  )
  if (shape !== 'overlapping-zero-mark') assert.equal(owner.source, page.items[prefix].str)
  const actual = result.units.flatMap((u) => u.items),
    expected = page.items.flatMap((i, n) => (i.str.trim() ? ['1:' + n] : []))
  assert.deepEqual([...actual].sort(), expected.sort())
  assert.equal(actual.length, new Set(actual).size)
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    page.items
      .filter((i) => i.str.trim())
      .map((i) => i.str)
      .sort()
  )
  assert.deepEqual(page, before)
})

test.each([
  'complete',
  'mathematical-function',
  'missing-target',
  'missing-native-font',
  'finished-prior-row',
  'clipped-equation-label',
  'unknown-equation-font',
  'single-source-held',
  'malformed-prior-context'
])('closes only a native wrapped numeric equation sentence tail: %s', (fault) => {
  const native = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    width,
    height: 10,
    dir: 'ltr',
    fontName,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    transform: [10, 0, 0, 10, x, y],
    hasEOL
  })
  const page: PdfLayoutPage = {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    nativeSectionFontEvidence: {
      complete: true,
      fonts: {
        Body: { ascent: 0.8, descent: -0.2, vertical: false, nativeMetrics: true },
        Reference: { ascent: 0.8, descent: -0.2, vertical: false, nativeMetrics: true }
      }
    },
    items: [
      native('u = v + w', 120, 700, 100, 'Reference'),
      native('(7)', 500, 700, 16, 'Reference', true),
      native('a = b + c', 120, 650, 100, 'Reference'),
      native('(8)', 500, 650, 16, 'Reference', true),
      native('d = e + f', 120, 600, 100, 'Reference'),
      native('(9)', 500, 600, 16, 'Reference', true),
      native(
        'This complete ordinary explanation establishes the following useful',
        40,
        500,
        470,
        'Body',
        true
      ),
      native('conclusion', 40, 486, 50),
      native('(7)', 94, 486, 16, 'Reference'),
      native('.', 110, 486, 3, 'Body', true)
    ]
  }
  if (fault === 'mathematical-function') page.items[7].str = 'min'
  if (fault === 'missing-target') page.items[1].str = '(70)'
  if (fault === 'missing-native-font') page.nativeSectionFontEvidence = { complete: false }
  if (fault === 'finished-prior-row') page.items[6].str += '.'
  if (fault === 'clipped-equation-label') page.items[1].transform[4] = 595
  if (fault === 'unknown-equation-font') page.items[0].fontName = 'Unproved'
  if (fault === 'single-source-held')
    page.items.splice(7, 3, native('conclusion (7).', 40, 486, 73, 'Body', true))
  if (fault === 'malformed-prior-context') {
    page.items.splice(
      6,
      1,
      native('This complete ordinary explanation establishes the', 200, 500, 230),
      native('following useful', 40, 500, 80, 'Body', true)
    )
    page.items[6].transform[1] = 0.0005
  }
  const saved = structuredClone(page),
    result = extractDocument({ pages: [page] }),
    targetIndex = page.items.findIndex((i) => /^(?:conclusion|min)(?: \(7\)\.)?$/u.test(i.str)),
    owner = result.units.find((u) => u.items.includes('1:' + targetIndex))
  assert.ok(owner)
  assert.equal(owner.sourceOnly, fault === 'complete' ? undefined : true)
  assert.equal(owner.source, fault === 'mathematical-function' ? 'min (7).' : 'conclusion (7).')
  const indices = result.units.flatMap((u) => u.items)
  assert.deepEqual([...indices].sort(), page.items.map((_, n) => '1:' + n).sort())
  assert.equal(new Set(indices).size, indices.length)
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    page.items.map((i) => i.str).sort()
  )
  assert.ok(result.units.filter((u) => /^\([789]\)$/u.test(u.source)).every((u) => u.sourceOnly))
  assert.deepEqual(page, saved)
})

test.each([
  'capitalized-function',
  'author-wrap',
  'new-sentence',
  'math-context',
  'unclosed-locator',
  'missing-year',
  'no-body-prose',
  'clipped-prior',
  'unknown-context-font',
  'foreign-zero-mark'
])('proves a closed located citation lead-in without changing its native source: %s', (shape) => {
  const { page } = alphabeticCitationBody('complete')
  page.items[1].str =
    shape === 'capitalized-function' ? 'Sin [' : shape === 'new-sentence' ? 'By [' : 'Writer ['
  if (shape === 'new-sentence') page.items[0].str += '.'
  const key = { ...page.items[2], str: 'Exa24' },
    close = {
      ...page.items[5],
      str: ', Theorem 2.1], this complete ordinary argument establishes the desired result.',
      transform: [...page.items[5].transform.slice(0, 4), 132, 186],
      width: 400
    }
  page.items.splice(2, 4, key, close)
  if (shape === 'math-context') {
    close.str = ', Lemma 2],'
    close.width = 60
    close.hasEOL = false
    page.items.splice(
      4,
      0,
      { ...key, str: 'Q', fontName: 'Other', width: 8, transform: [9.8, 0, 0, 10, 196, 186] },
      {
        ...key,
        str: '′',
        fontName: 'Script',
        width: 3,
        height: 7,
        transform: [6.86, 0, 0, 7, 204, 189.5]
      },
      {
        ...close,
        str: 'satisfies the complete independent result in this ordinary argument.',
        width: 330,
        transform: [9.8, 0, 0, 10, 210, 186],
        hasEOL: true
      }
    )
  }
  if (shape === 'unclosed-locator')
    close.str = ', Theorem 2.1, this ordinary argument has no closure.'
  if (shape === 'missing-year') key.str = 'Example'
  if (shape === 'no-body-prose') close.str = ', Theorem 2.1], x = a + y'
  if (shape === 'clipped-prior') page.items[0].transform[4] = -4
  if (shape === 'unknown-context-font') page.items[0].fontName = 'Unproved'
  if (shape === 'foreign-zero-mark')
    page.items.push({
      ...key,
      str: '\u0338',
      width: 0,
      transform: [9.8, 0, 0, 10, 65, 186],
      hasEOL: true
    })
  const saved = structuredClone(page),
    result = extractDocument({ pages: [page] }),
    owner = result.units.find((u) => u.items.includes('1:1'))
  assert.ok(owner)
  assert.equal(
    owner.sourceOnly,
    ['author-wrap', 'new-sentence', 'math-context'].includes(shape) ? undefined : true
  )
  if (shape !== 'foreign-zero-mark') assert.equal(owner.source, page.items[1].str)
  const included = result.units.flatMap((u) => u.items),
    expected = page.items.flatMap((i, n) => (i.str.trim() ? ['1:' + n] : []))
  assert.deepEqual([...included].sort(), expected.sort())
  assert.equal(included.length, new Set(included).size)
  assert.deepEqual(
    result.units.flatMap((u) => u.originalStrings).sort(),
    page.items
      .filter((i) => i.str.trim())
      .map((i) => i.str)
      .sort()
  )
  assert.deepEqual(page, saved)
})

test.each([
  'tail',
  'introduction',
  'unknown-font',
  'missing-target',
  'duplicate-target',
  'clipped-target',
  'foreign-mark',
  'unproved-context',
  'mathematical-prefix'
])('preserves a whole native equation-reference sentence without splitting Source: %s', (fault) => {
  const native = (
    str: string,
    x: number,
    y: number,
    width: number,
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    width,
    height: 10,
    dir: 'ltr',
    fontName: 'Body',
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    transform: [10, 0, 0, 10, x, y],
    hasEOL
  })
  const makePage = (page: number, items: PdfLayoutTextItem[]): PdfLayoutPage => ({
    page,
    width: 600,
    height: 800,
    rotation: 0,
    nativeSectionFontEvidence: {
      complete: true,
      fonts: {
        Body: { ascent: 0.8, descent: -0.2, vertical: false, nativeMetrics: true }
      }
    },
    items
  })
  const target = makePage(1, [
    native('u = v + w', 120, 700, 100),
    native('(7)', 500, 700, 16, true),
    native('a = b + c', 120, 650, 100),
    native('(8)', 500, 650, 16, true),
    native('d = e + f', 120, 600, 100),
    native('(9)', 500, 600, 16, true)
  ])
  const introduction = fault === 'introduction'
  const text =
    fault === 'mathematical-prefix'
      ? 'sin from (7).'
      : introduction
        ? 'Replacing (7):'
        : 'results from (7).'
  const page = makePage(2, [
    native(
      'This complete ordinary explanation establishes the following useful conclusion.',
      40,
      500,
      470,
      true
    ),
    native(text, 40, 480, 100),
    native('', 140, 480, 0, true),
    native(
      'The next complete ordinary paragraph explains this valid consequence.',
      40,
      460,
      470,
      true
    )
  ])
  if (fault === 'unknown-font') page.items[1].fontName = 'Unknown'
  if (fault === 'missing-target') target.items[1].str = '(70)'
  if (fault === 'duplicate-target') target.items.push(native('(7)', 500, 550, 16, true))
  if (fault === 'clipped-target') target.items[1].transform[4] = 595
  if (fault === 'foreign-mark') page.items.push(native('x', 50, 480, 0, true))
  if (fault === 'unproved-context') {
    page.items[0].fontName = 'Unknown'
    page.items[3].fontName = 'Unknown'
  }
  const saved = structuredClone([target, page]),
    result = extractDocument({ pages: [target, page] }),
    owner = result.units.find((u) => u.items.includes('2:1'))
  assert.ok(owner)
  assert.equal(owner.sourceOnly, fault === 'tail' || introduction ? undefined : true)
  if (fault !== 'foreign-mark') {
    assert.equal(owner.source, text)
    assert.deepEqual(owner.items, ['2:1'])
    assert.deepEqual(owner.originalStrings, [text])
  }
  const keys = result.units.flatMap((u) => u.items),
    expected = [target, page].flatMap((p) =>
      p.items.flatMap((i, n) => (i.str.trim() ? [p.page + ':' + n] : []))
    )
  assert.deepEqual([...keys].sort(), expected.sort())
  assert.equal(new Set(keys).size, keys.length)
  assert.ok(result.units.filter((u) => /^\([789]\)$/u.test(u.source)).every((u) => u.sourceOnly))
  assert.deepEqual([target, page], saved)
})

test.each([
  'recall',
  'proof-part',
  'operator',
  'missing-label',
  'duplicate-label',
  'missing-proof',
  'wrong-proof-font',
  'missing-parts',
  'unknown-font',
  'unproved-proof-context'
])('proves only a native reference clause or locally closed proof-part opener: %s', (shape) => {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    width,
    height: 10,
    dir: 'ltr',
    fontName,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    transform: [10, 0, 0, 10, x, y],
    hasEOL
  })
  const page = (page: number, items: PdfLayoutTextItem[]): PdfLayoutPage => ({
    page,
    width: 600,
    height: 800,
    rotation: 0,
    nativeSectionFontEvidence: {
      complete: true,
      fonts: {
        Body: { ascent: 0.8, descent: -0.2, vertical: false, nativeMetrics: true },
        Math: { ascent: 0.8, descent: -0.2, vertical: false, nativeMetrics: true },
        Proof: { ascent: 0.8, descent: -0.2, vertical: false, nativeMetrics: true }
      }
    },
    items
  })
  const target = page(1, [
    item('u = v + w', 120, 700, 100),
    item('(7)', 500, 700, 16, 'Body', true),
    item('a = b + c', 120, 650, 100),
    item('(8)', 500, 650, 16, 'Body', true),
    item('d = e + f', 120, 600, 100),
    item('(9)', 500, 600, 16, 'Body', true),
    item('This complete ordinary discussion cites the earlier result in', 40, 350, 380),
    item('(7)', 430, 350, 16),
    item('and continues independently.', 450, 350, 130, 'Body', true)
  ])
  const part = [
    'proof-part',
    'missing-proof',
    'wrong-proof-font',
    'missing-parts',
    'unproved-proof-context'
  ].includes(shape)
  const body = page(
    2,
    part
      ? [
          item('Proof of Lemma 7.', 40, 540, 100, 'Proof', true),
          item(
            'This complete ordinary explanation establishes the desired conclusion.',
            40,
            510,
            470,
            'Body',
            true
          ),
          item('Part (i).', 40, 490, 40, 'Proof'),
          item('For every', 84, 490, 44),
          item('x ≤ y', 132, 490, 40, 'Math', true),
          item(
            'This complete ordinary argument now proves the required independent assertion.',
            40,
            476,
            470,
            'Body',
            true
          ),
          item('Parts (ii) and (iii).', 40, 400, 100, 'Proof'),
          item(
            'Let the remaining ordinary argument establish the final complete conclusion.',
            144,
            400,
            400,
            'Body',
            true
          )
        ]
      : [
          item(
            'This complete ordinary explanation establishes the following useful conclusion.',
            40,
            510,
            470,
            'Body',
            true
          ),
          item(shape === 'operator' ? 'Norm from' : 'Observe from', 40, 490, 60),
          item('(7)', 104, 490, 16),
          item('that (', 124, 490, 30),
          item('u,v,w', 158, 490, 28, 'Math'),
          item(
            ') yields the complete ordinary assertion in this independent argument.',
            190,
            490,
            350,
            'Body',
            true
          ),
          item(
            'The following ordinary explanation preserves the full original context.',
            40,
            476,
            470,
            'Body',
            true
          )
        ]
  )
  if (shape === 'missing-label') target.items[1].str = '(70)'
  if (shape === 'duplicate-label')
    target.items.push(item('q = r + s', 120, 550, 100), item('(7)', 500, 550, 16, 'Body', true))
  if (shape === 'missing-proof') body.items[0].str = 'An independent ordinary statement.'
  if (shape === 'wrong-proof-font') body.items[0].fontName = 'Body'
  if (shape === 'missing-parts') body.items[6].str = 'An independent ordinary statement.'
  const index = body.items.findIndex(
    (i) => i.str === (part ? 'Part (i).' : shape === 'operator' ? 'Norm from' : 'Observe from')
  )
  if (shape === 'unknown-font') body.items[index].fontName = 'Unproved'
  if (shape === 'unproved-proof-context') body.items[1].fontName = 'Unproved'
  const saved = structuredClone([target, body]),
    result = extractDocument({ pages: [target, body] }),
    owner = result.units.find((u) => u.items.includes('2:' + index))
  assert.ok(owner)
  assert.equal(owner.sourceOnly, shape === 'recall' || shape === 'proof-part' ? undefined : true)
  assert.equal(
    owner.source,
    part ? 'Part (i).' : shape === 'operator' ? 'Norm from (7)' : 'Observe from (7)'
  )
  const keys = result.units.flatMap((u) => u.items),
    expected = [target, body].flatMap((p) =>
      p.items.flatMap((i, n) => (i.str.trim() ? [p.page + ':' + n] : []))
    )
  assert.deepEqual([...keys].sort(), expected.sort())
  assert.equal(new Set(keys).size, keys.length)
  assert.deepEqual([target, body], saved)
  assert.ok(
    result.units
      .filter((u) => u.items.includes('1:0') || u.items.includes('1:1'))
      .every((u) => u.sourceOnly)
  )
})

function interruptedCaptionBodyPage(): PdfLayoutPage {
  const text = (
    str: string,
    x: number,
    y: number,
    width: number,
    size = 10,
    font = 'Body',
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: size,
    transform: [size, 0, 0, size, x, y],
    fontName: font,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      text(
        'The preceding ordinary explanation establishes the surrounding discussion.',
        60,
        400,
        480
      ),
      text('Across these independent conditions the discussion continues with', 60, 388, 480),
      text('Figure 1:', 60, 220, 45, 10, 'Body', false),
      text(
        'Observed values from the complete independent comparison.',
        110,
        220,
        430,
        8,
        'Caption'
      ),
      text(
        'an ordinary continuation that remains separate from the completed caption.',
        60,
        212,
        480
      ),
      text('The following ordinary sentence preserves the remaining body context.', 60, 200, 480)
    ]
  }
}

test.each(['same row', 'wrong acronym', 'new column'])(
  'completes a cited hyphenated expansion before the next sentence: %s',
  (shape) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 12,
      transform: [12, 0, 0, 12, x, y],
      fontName: 'Body',
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL
    })
    const inputs: PdfLayoutTextItem[] = [
      row(
        'The resulting data show that filter stability improves as pressure rises.',
        60,
        680,
        460
      ),
      row('We calculated that operation could be improved using Adaptive Fil-', 60, 665.6, 460),
      row(
        shape === 'wrong acronym' ? 'tering (NF) results [4].' : 'tering (AF) results [4].',
        shape === 'new column' ? 82 : 60,
        651.2,
        150,
        false
      ),
      row(
        'However, the incident pressure still reduces the efficiency of the process',
        217,
        651.2,
        303
      ),
      row('under conditions where filtering accuracy cannot be improved further.', 60, 636.8, 450)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items: inputs }]
    })
    const owner = units.find((u) => u.items.includes('1:1'))!
    expect(owner.items.includes('1:2')).toBe(shape === 'same row')
    if (shape === 'same row') {
      expect(owner.source).toContain('Adaptive Filtering (AF) results [4].')
      expect(owner.sourceOnly).toBeUndefined()
      expect(owner.items).not.toContain('1:3')
      expect(units.find((u) => u.items.includes('1:3'))!.items).toContain('1:4')
    }
    expect(units.flatMap((u) => u.items).toSorted()).toEqual(inputs.map((_, i) => `1:${i}`))
  }
)

test('separates a complete smaller-description caption from resumed ordinary body prose', () => {
  const page = interruptedCaptionBodyPage(),
    before = structuredClone(page),
    result = extractDocument({ pages: [page] })
  const caption = result.units.find((u) => u.items.includes('1:2'))!,
    body = result.units.find((u) => u.items.includes('1:4'))!
  assert.deepEqual(caption.items, ['1:2', '1:3'])
  assert.deepEqual(body.items, ['1:4', '1:5'])
  assert.equal(caption.sourceOnly, undefined)
  assert.equal(body.sourceOnly, undefined)
  assert.deepEqual(
    result.units.flatMap((u) => u.items),
    ['1:0', '1:1', '1:2', '1:3', '1:4', '1:5']
  )
  assert.deepEqual(page, before)
})

test.each(['closed', 'missing-space', 'cross-column', 'label'])(
  'requires native whitespace closure for justified caption context: %s',
  (variant) => {
    const page = interruptedCaptionBodyPage(),
      original = page.items[1]
    const left = {
      ...original,
      str: 'Across these independent conditions',
      width: 200,
      hasEOL: false
    }
    const space = {
      ...original,
      str: ' ',
      width: 12,
      hasEOL: false,
      transform: [...original.transform]
    }
    space.transform[4] = 260
    const right = {
      ...original,
      str: 'the discussion continues with',
      width: 268,
      transform: [...original.transform]
    }
    right.transform[4] = 272
    if (variant === 'missing-space') space.str = ''
    if (variant === 'cross-column') {
      space.width = 180
      right.transform[4] = 440
      right.width = 100
    }
    if (variant === 'label') {
      left.hasEOL = true
      right.str = 'Independent label'
    }
    page.items.splice(1, 1, left, space, right)
    const before = structuredClone(page),
      result = extractDocument({ pages: [page] })
    const caption = result.units.find((u) => u.items.includes('1:4'))!
    assert.equal(caption.items.includes('1:6'), variant !== 'closed')
    assert.ok(result.units.every((u) => !u.sourceOnly))
    const keys = result.units.flatMap((u) => u.items)
    assert.deepEqual(
      keys,
      page.items.flatMap((item, i) => (item.str.trim() ? ['1:' + i] : []))
    )
    assert.equal(new Set(keys).size, keys.length)
    assert.deepEqual(page, before)
  }
)

test.each([
  'closed-prior-paragraph',
  'unfinished-caption',
  'description-font-continuation',
  'ordinary-caption-leading',
  'nearby-ordinary-context',
  'different-prior-column'
])(
  'retains a potentially legitimate mixed-font caption without independent resumed-body evidence: %s',
  (variant) => {
    const page = interruptedCaptionBodyPage()
    if (variant === 'closed-prior-paragraph') page.items[1].str += '.'
    if (variant === 'unfinished-caption')
      page.items[3].str = 'Observed values across the following conditions including'
    if (variant === 'description-font-continuation')
      for (const item of page.items.slice(4)) item.fontName = 'Caption'
    if (variant === 'ordinary-caption-leading')
      for (const item of page.items.slice(4)) item.transform[5] -= 4
    if (variant === 'nearby-ordinary-context') {
      page.items[0].transform[5] = 244
      page.items[1].transform[5] = 232
    }
    if (variant === 'different-prior-column')
      for (const item of page.items.slice(0, 2)) item.transform[4] += 20
    const before = structuredClone(page),
      result = extractDocument({ pages: [page] })
    const caption = result.units.find((u) => u.items.includes('1:2'))!
    assert.ok(caption.items.includes('1:4'))
    assert.ok(caption.items.includes('1:5'))
    assert.equal(caption.sourceOnly, undefined)
    const keys = result.units.flatMap((u) => u.items)
    assert.deepEqual(
      keys,
      page.items.flatMap((item, index) => (item.str.trim() ? ['1:' + index] : []))
    )
    assert.equal(new Set(keys).size, keys.length)
    assert.deepEqual(page, before)
  }
)

function bracketedRecordPage(fault = ''): PdfLayoutPage {
  const item = (str: string, x: number, y: number, width: number): PdfLayoutTextItem => ({
    str,
    width,
    height: 10,
    dir: 'ltr',
    transform: [10, 0, 0, 10, x, y],
    hasEOL: true,
    fontName: 'Body',
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false
  })
  const items = [
    item(
      '[Ab21] Alpha Author, The first independent publication has a long introductory title',
      72,
      700,
      460
    ),
    item('with its final words and journal information, 2021.', 120, 686, 310),
    item(
      '[Cd22] Another Author, The second independent publication has its own complete title, 2022.',
      72,
      672,
      460
    )
  ]
  if (fault === 'headings')
    items.forEach((i) => {
      i.str = i.str.replace(/, 202[12]\./u, '.')
    })
  if (fault === 'columns') {
    items[1].transform[4] = 350
    items[1].width = 180
  }
  if (fault === 'native order') [items[1], items[2]] = [items[2], items[1]]
  if (fault === 'overlap') items[1].transform[5] = 699
  if (fault === 'rotation') items[1].transform[1] = 1
  if (fault === 'foreign')
    items.splice(2, 0, item('Independent material outside this record.', 310, 680, 220))
  return { page: 1, width: 600, height: 800, rotation: 0, items }
}

test('keeps a complete native record continuation before the next bracketed record', () => {
  const page = bracketedRecordPage(),
    layout = extractDocument({ pages: [page] })
  expect(layout.units.map((u) => u.items)).toEqual([['1:0', '1:1'], ['1:2']])
  expect(layout.units.map((u) => u.source)).toEqual([
    page.items[0].str + ' ' + page.items[1].str,
    page.items[2].str
  ])
  expect(layout.units.every((u) => !u.sourceOnly && !u.preserve)).toBe(true)
  expect(layout.units.flatMap((u) => u.originalStrings)).toEqual(page.items.map((i) => i.str))
})

test.each(['headings', 'columns', 'native order', 'overlap', 'rotation', 'foreign'])(
  'retains bracketed rows without complete independent record proof: %s',
  (fault) => {
    const page = bracketedRecordPage(fault),
      saved = structuredClone(page),
      layout = extractDocument({ pages: [page] })
    expect(layout.units.every((u) => !u.id.includes('-native-record-'))).toBe(true)
    expect(layout.units.flatMap((u) => u.items).sort()).toEqual(
      page.items.map((_, n) => `1:${n}`).sort()
    )
    expect(page).toEqual(saved)
  }
)

test('keeps ordinary two-column prose independent of bracket-record repair', () => {
  const page = bracketedRecordPage()
  page.items = [
    {
      ...page.items[0],
      str: 'The first ordinary column explains the independent experiment and its measurements.',
      width: 210
    },
    {
      ...page.items[1],
      str: 'The ordinary explanation continues on its next physical row.',
      width: 210,
      transform: [10, 0, 0, 10, 72, 686]
    },
    {
      ...page.items[2],
      str: 'The second ordinary column describes separate controls and their complete results.',
      width: 210,
      transform: [10, 0, 0, 10, 320, 700]
    }
  ]
  const layout = extractDocument({ pages: [page] })
  expect(layout.units.every((u) => !u.id.includes('-native-record-'))).toBe(true)
  expect(layout.units.flatMap((u) => u.items)).toEqual(['1:0', '1:1', '1:2'])
})

function bracketedRecordSequence(count: number): PdfLayoutPage {
  const page = bracketedRecordPage(),
    first = page.items[0],
    tail = page.items[1]
  page.items = Array.from({ length: count }, (_, n) => {
    const year = 2020 + n,
      y = 700 - n * 28,
      head = {
        ...first,
        str: `[Ab${year}] Author Name, The independently published study describes complete native records${n === count - 1 ? `, ${year}.` : ''}`,
        transform: [10, 0, 0, 10, 72, y]
      }
    return n === count - 1
      ? [head]
      : [
          head,
          {
            ...tail,
            str: `with a complete journal continuation and publication year, ${year}.`,
            transform: [10, 0, 0, 10, 120, y - 14]
          }
        ]
  }).flat()
  return page
}

test('partitions a complete native sequence of four bracketed records', () => {
  const count = 4,
    page = bracketedRecordSequence(count),
    before = structuredClone(page),
    layout = extractDocument({ pages: [page] })
  expect(layout.units.map((u) => u.items)).toEqual(
    Array.from({ length: count }, (_, n) =>
      n === count - 1 ? [`1:${n * 2}`] : [`1:${n * 2}`, `1:${n * 2 + 1}`]
    )
  )
  expect(layout.units.every((u) => !u.sourceOnly && !u.preserve && u.risks.length === 0)).toBe(true)
  expect(layout.units.flatMap((u) => u.originalStrings)).toEqual(page.items.map((i) => i.str))
  expect(page).toEqual(before)
})

test.each([
  'unfinished middle record',
  'undated middle record',
  'shifted middle marker',
  'foreign same row'
])('keeps the entire bracketed sequence unchanged without every record proof: %s', (fault) => {
  const page = bracketedRecordSequence(4)
  if (fault === 'unfinished middle record') page.items[3].str = page.items[3].str.slice(0, -1)
  if (fault === 'undated middle record')
    page.items[3].str = page.items[3].str.replace('2021', 'recent')
  if (fault === 'shifted middle marker') page.items[4].transform[4] += 10
  if (fault === 'foreign same row')
    page.items.push({
      ...page.items[3],
      str: 'Independent other column.',
      width: 80,
      transform: [10, 0, 0, 10, 500, page.items[3].transform[5]]
    })
  const layout = extractDocument({ pages: [page] })
  expect(layout.units.every((u) => !u.id.includes('-native-record-'))).toBe(true)
  expect(layout.units.flatMap((u) => u.items).sort()).toEqual(
    page.items.map((_, n) => `1:${n}`).sort()
  )
})

test.each(['native wrap', 'no EOL', 'intervening owner'])(
  'joins a split modal clause after a separately owned native formula: %s',
  (shape) => {
    const run = (
      text: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      size = 10,
      eol = false
    ): PdfLayoutTextItem => ({ ...item(text, x, y, width, size, eol), fontName })
    const formula = [
      run('q', 54, 260, 4.6, 'Math'),
      run('+', 58.6, 256.4, 6.1, 'Script', 7),
      run('q', 65.3, 260, 4.6, 'Math'),
      run('−', 69.9, 256.4, 6.2, 'Script', 7),
      run('→', 81.1, 260, 10, 'Symbol'),
      run('ββ', 95.5, 260, 10.9, 'Math')
    ]
    const first = run(
      'cases in which one of the signals would',
      111.3,
      260,
      187.7,
      'Body',
      10,
      shape !== 'no EOL'
    )
    const next = run('have missed the control region of the ABC.', 54, 272, 189.5, 'Body', 10, true)
    const items = [
      ...formula,
      first,
      ...(shape === 'intervening owner' ? [run('Standalone note', 425, 267, 75, 'Other')] : []),
      next,
      run(
        'The separate region contains more data to review after processing.',
        64,
        285,
        235,
        'Body',
        10,
        true
      )
    ]
    const result = extractDocument(document([page(items)]))
    const owner = result.units.find((unit) => unit.items.includes('1:6'))!
    expect(owner.items.includes(`1:${items.indexOf(next)}`)).toBe(shape === 'native wrap')
    for (const [i] of formula.entries())
      expect(result.units.find((unit) => unit.items.includes(`1:${i}`))?.sourceOnly).toBe(true)
  }
)

test.each(['native wrap', 'missing EOL', 'different font', 'wide gap', 'next column'])(
  'joins a wrapped body word after an unpunctuated numbered run-in heading: %s',
  (shape) => {
    const items = [
      { ...item('2.1.2', 54, 270, 19.9, 10, false), fontName: 'Heading' },
      { ...item('Sampling Procedure', 88, 270, 89, 10, false), fontName: 'Heading' },
      {
        ...item(
          'The station records each mea-',
          shape === 'wide gap' ? 192 : 187,
          270,
          110,
          10,
          shape !== 'missing EOL'
        ),
        fontName: 'Body'
      },
      {
        ...item(
          'surement alongside the related observations collected in the same session.',
          shape === 'next column' ? 315 : 54,
          281,
          243
        ),
        fontName: shape === 'different font' ? 'Other' : 'Body'
      },
      {
        ...item(
          'Each measurement includes the original settings and the reference values.',
          54,
          292,
          243
        ),
        fontName: 'Body'
      },
      {
        ...item('More records in this group can be examined with the same tools.', 54, 303, 243),
        fontName: 'Body'
      }
    ]
    const result = extractDocument(document([page(items)]))
    const owner = result.units.find((unit) => unit.items.includes('1:2'))!
    expect(owner.items.includes('1:3')).toBe(shape === 'native wrap')
    if (shape === 'native wrap') {
      expect(owner.source).toContain('records each measurement alongside')
      expect(owner.sourceOnly).toBeUndefined()
    }
    const keys = result.units.flatMap((unit) => unit.items)
    expect(keys.toSorted()).toEqual(items.map((_, index) => `1:${index}`))
  }
)

test.each(['wrap', 'open citation', 'next column'])(
  'keeps a wrapped word in a numbered run-in paragraph with a named citation: %s',
  (shape) => {
    const run = (
      text: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      eol = true,
      font = 9
    ) => ({ ...item(text, x, y, width, font, eol), fontName })
    const inputs = [
      run('3.2 Data', 54, 100, 95, 'Heading', true, 11),
      run('3.2.1', 54, 117, 16, 'Label', false),
      run('Source Files.', 79, 117, 65, 'Label', false),
      run('Field Log', 147, 117, 64, 'Name', false),
      run('[', 214, 117, 3, 'Body', false),
      run('8', 217, 117, 8, 'Body', false),
      run(
        shape === 'open citation' ? ' was created to mea-' : '] was created to mea-',
        225,
        117,
        70
      ),
      run(
        'sure performance in remote environments with stable conditions.',
        shape === 'next column' ? 320 : 54,
        128,
        240
      ),
      run('To measure performance precisely we use the supporting file.', 54, 139, 240)
    ]
    const units = extractDocument(document([page(inputs)])).units
    const owner = units.find((unit) => unit.items.includes('1:6'))!
    expect(owner.items.includes('1:7')).toBe(shape === 'wrap')
    if (shape === 'wrap') {
      expect(owner.source).toContain('Field Log [8] was created to measure performance')
      expect(owner.sourceOnly).toBeUndefined()
    }
    expect(units.flatMap((unit) => unit.items).toSorted()).toEqual(
      inputs.map((_, index) => `1:${index}`)
    )
  }
)

test('keeps an independently serialized abstract together beside a decimal plot axis', () => {
  const run = (
    text: string,
    x: number,
    y: number,
    width: number,
    fontName: string,
    height: number,
    hasEOL = false
  ) => ({
    ...item(text, x, y, width, height, hasEOL),
    fontName,
    fontAscent: 0.68,
    fontDescent: -0.22,
    fontVertical: false
  })
  const body = [
    run('The input records are complete.', 75, 238, 175, 'Body', 10),
    run('Next', 256, 238, 13, 'Body', 10, true),
    run(
      'we check selected measurements in the group, independently',
      75,
      250,
      194,
      'Body',
      10,
      true
    ),
    run(
      'and compare experimental results accurately, under matched conditions.',
      75,
      262,
      194,
      'Body',
      10,
      true
    ),
    run(
      'Those independent observations, collected under distinct conditions',
      75,
      274,
      194,
      'Body',
      10,
      true
    ),
    run('across all test conditions, controlling For Signal-', 75, 286, 194, 'Body', 10, true)
  ]
  const tick = (y: number, digit: string) => [
    run('0', 321, y, 4.4, 'Tick', 8.73),
    run('.', 325.4, y, 2.4, 'Point', 8.73),
    run(digit, 327.8, y, 4.4, 'Tick', 8.73)
  ]
  const parts = [
    run('Abstract', 150, 182.5, 44, 'Title', 12),
    ...body,
    run('1. Results', 55, 340, 77, 'Title', 12),
    ...tick(288, '0'),
    run('', 321, 269.6, 0, 'Tick', 0, true),
    ...tick(269.6, '2'),
    run('', 321, 251.1, 0, 'Tick', 0, true),
    run('0', 321, 251.1, 4.4, 'Tick', 8.73)
  ]
  const result = extractDocument(document([{ ...page(parts), width: 612, height: 800 }]))
  const prose = result.units.find((unit) => unit.items.includes('1:1'))!
  expect(prose.items).toEqual(body.map((_, n) => `1:${n + 1}`))
  expect(prose.sourceOnly).toBeUndefined()
  expect(result.units.find((unit) => unit.source === '0.2')?.sourceOnly).toBe(true)
  expect(result.units.find((unit) => unit.source === '0.0')?.sourceOnly).toBe(true)
  const owned = result.units.flatMap((unit) => unit.items)
  expect(owned).toHaveLength(parts.filter((part) => part.str).length)
  expect(new Set(owned).size).toBe(owned.length)
})

test.each(['wrapped definition', 'displaced text', 'different bullet'])(
  'requires a repeated bullet indent before restoring a wrap after a native interval: %s',
  (shape) => {
    const run = (
      text: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      size = 9.9626,
      eol = false
    ) => ({
      ...item(text, x, y, width, size, eol),
      fontName,
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false
    })
    const formula = [
      run('•', 48, 300, 4.08, 'Bullet', 6.974),
      run('α', 58, 300, 5.81, 'Math'),
      run('∈', 69.7, 300, 6.64, 'Math'),
      run('[0', 82.24, 300, 7.75, 'Operator'),
      run(',', 89.99, 300, 2.77),
      run('1]', 94.4, 300, 7.75, 'Operator')
    ]
    const items = [
      ...formula,
      run(' ', 102.15, 300, 5.18, 'Operator', 0),
      run(
        'is a user-defined coefficient controlling response',
        107.33,
        300,
        181.7,
        'Body',
        9.9626,
        true
      ),
      run('range and amplitude variation.', shape === 'displaced text' ? 72 : 58, 312, 142.75),
      run('', 48, 324, 0, 'Bullet', 0, true),
      run(shape === 'different bullet' ? '▪' : '•', 48, 324, 4.08, 'Bullet', 6.974),
      run('Conditions keep each measurement within the selected range.', 58, 324, 230),
      run('The response is recorded at the same settings for all samples.', 58, 336, 231)
    ]
    const result = extractDocument(document([page(items)]))
    const owner = result.units.find((unit) => unit.items.includes('1:7'))!
    expect(owner.items).toEqual(shape === 'wrapped definition' ? ['1:7', '1:8'] : ['1:7'])
    const interval = result.units.find((unit) => unit.items.includes('1:0'))!
    expect(interval.items).toEqual(formula.map((_, index) => `1:${index}`))
    expect(interval.preserve).toBe('formula')
    expect(interval.sourceOnly).toBe(true)
    expect(new Set(result.units.flatMap((unit) => unit.items)).size).toBe(11)
  }
)

test.each([
  'complete row',
  'empty script line ending',
  'wrapped word',
  'foreign glyph',
  'separate unit',
  'foreign wrap',
  'unrelated line ending'
])('retains only complete native rows around a stacked speed uncertainty: %s', (shape) => {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    size = 12,
    fontName = 'Body',
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    width,
    height: size,
    dir: 'ltr',
    transform: [size, 0, 0, size, x, y],
    fontName,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  const wraps = shape === 'wrapped word' || shape === 'foreign wrap'
  const items = [
    item('An earlier row reports an independent measurement.', 90, 360, 432, 12, 'Body', true),
    item(
      wraps
        ? 'This analysis reports a more precise spec-'
        : 'This earlier sentence uses a different measurement.',
      shape === 'foreign wrap' ? 320 : 90,
      336,
      432,
      12,
      'Body',
      true
    ),
    item(wraps ? 'tral speed (408' : 'The estimated speed is 408', 90, 320, 145),
    item('+27', 235, 325, 15, 8, 'Script'),
    item('−', 235, 317, 6, 8, 'Sign'),
    item('21', 241, 317, 9, 8, 'Script'),
    item(
      'km/s), measured in a separate set of observations.',
      shape === 'separate unit' ? 280 : 255,
      320,
      267,
      12,
      'Body',
      true
    ),
    item('The next paragraph discusses the results.', 90, 304, 432, 12, 'Body', true)
  ]
  const retainedItems = wraps ? items.slice(1, 7) : items.slice(2, 7)
  const neighboringItems = [items[0], items[7]]
  if (shape === 'foreign glyph') items.push(item('x', 225, 322, 4, 8, 'Another', true))
  if (
    ['empty script line ending', 'wrapped word', 'foreign wrap', 'unrelated line ending'].includes(
      shape
    )
  )
    items.splice(shape === 'unrelated line ending' ? 3 : 4, 0, {
      str: '',
      width: 0,
      height: 0,
      dir: 'ltr',
      transform: [0, 0, 0, 0, 0, 0],
      hasEOL: true
    })
  const page = { page: 1, width: 800, height: 900, rotation: 0, items }
  const { units } = extractDocument({ pages: [page] })
  const key = (entry: PdfLayoutTextItem): string => `1:${items.indexOf(entry)}`
  const retained = units.find((unit) => unit.preserve === 'literal')
  expect(units.flatMap((unit) => unit.items).sort()).toEqual(
    items
      .filter((entry) => entry.str)
      .map(key)
      .sort()
  )
  if (['complete row', 'empty script line ending', 'wrapped word'].includes(shape)) {
    expect(retained?.sourceOnly).toBe(true)
    expect(retained?.items).toEqual(retainedItems.map(key))
    expect(retained?.originalStrings).toEqual(retainedItems.map((entry) => entry.str))
    for (const entry of neighboringItems)
      expect(units.find((unit) => unit.items.includes(key(entry)))?.sourceOnly).not.toBe(true)
  } else {
    expect(retained).toBeUndefined()
  }
})

test.each([true, false])(
  'a protected inline formula leaves both sides of a wrapped word together only within one column: %s',
  (sameColumn) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      size = 10,
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      width,
      height: size,
      dir: 'ltr',
      transform: [size, 0, 0, size, x, y],
      fontName,
      fontAscent: 0.85,
      fontDescent: -0.22,
      fontVertical: false,
      hasEOL
    })
    const items = [
      item(
        'The initial experiment measured values at several widely spaced points.',
        50,
        520,
        242,
        'Body',
        10,
        true
      ),
      item(
        'We compared the first observation with a new reference series.',
        50,
        507.5,
        242,
        'Body',
        10,
        true
      ),
      item('The reference values were measured with a spatial resolution of', 50, 495, 242),
      item('10', 50, 482.5, 10, 'Roman'),
      item('2', 60, 486.1, 4, 'Script', 7),
      item('M', 68, 482.5, 9, 'Roman'),
      item('−', 86, 482.5, 8, 'Operator'),
      item('10', 97, 482.5, 10, 'Roman'),
      item('3', 107, 486.1, 4, 'Script', 7),
      item('M', 114, 482.5, 9, 'Roman'),
      item(', which helped the sensors to (partly) re-', 130, 482.5, 162, 'Body', 10, true),
      item('cover the selected reading of', 50, 470, 91),
      item('M', 145, 470, 10, 'Italic'),
      item('∗', 155, 468.5, 4, 'Index', 7),
      item('= 10', 164, 470, 22, 'Roman'),
      item('4', 186, 473.6, 4, 'Script', 7),
      item('M', 193, 470, 9, 'Roman'),
      item('−', 212, 470, 8, 'Operator'),
      item('10', 223, 470, 10, 'Roman'),
      item('5', 233, 473.6, 4, 'Script', 7),
      item('M', 240, 470, 9, 'Roman'),
      item('samples', 259, 470, 33, 'Body', 10, true),
      item(
        'and evaluate the underlying source of uncertainty over time.',
        50,
        457.5,
        242,
        'Body',
        10,
        true
      )
    ]
    if (!sameColumn) for (const entry of items.slice(11)) entry.transform[4] += 295
    const page = { page: 1, width: 600, height: 800, rotation: 0, items }
    const { units } = extractDocument({ pages: [page] })
    const head = units.find((unit) => unit.items.includes('1:10'))
    const suffix = units.find((unit) => unit.items.includes('1:11'))
    const formula = units.find((unit) => unit.items.includes('1:18'))
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(
      items.map((_, index) => `1:${index}`).sort()
    )
    expect(formula?.sourceOnly).toBe(true)
    expect(formula?.items.includes('1:11')).toBe(false)
    if (sameColumn) {
      expect(head).toBe(suffix)
      expect(head?.source).toContain('re-cover the selected reading')
    } else {
      expect(head).not.toBe(suffix)
    }
  }
)

test.each(['same wrap', 'different font', 'unequal leading', 'literal syntax'] as const)(
  'includes an indented middle row in its native monospace sentence only with complete evidence (%s)',
  (condition) => {
    const text = (str: string, x: number, y: number): PdfLayoutTextItem => ({
      str,
      width: str.length * 4.5,
      height: 9,
      dir: 'ltr',
      transform: [9, 0, 0, 9, x, y],
      fontName: 'Body',
      fontFamily: 'monospace',
      fontAscent: 0.65,
      fontDescent: -0.17,
      fontVertical: false,
      hasEOL: true
    })
    const items = [
      text('Read the full method description from', 50, 469),
      text('all examples that use the same', 61, 459),
      text('settings.', 50, 449),
      text('Further reading appears below.', 50, 429),
      ...Array.from({ length: 7 }, (_, index) =>
        text('Another independent instruction appears here.', 348, 649 - index * 20)
      )
    ]
    if (condition === 'different font') items[1].fontName = 'OtherFont'
    if (condition === 'unequal leading') items[1].transform[5] -= 2
    if (condition === 'literal syntax') items[1].str = 'all examples that use this {key}'
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
    const paragraph = units.find((unit) => unit.items.includes('1:0'))
    if (condition === 'same wrap') {
      expect(paragraph?.items).toEqual(['1:0', '1:1', '1:2'])
      expect(paragraph?.source).toBe(
        items
          .slice(0, 3)
          .map((item) => item.str)
          .join(' ')
      )
      expect(paragraph?.sourceOnly).not.toBe(true)
    } else {
      expect(paragraph?.items).not.toContain('1:1')
    }
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(
      items.map((_, index) => `1:${index}`).sort()
    )
  }
)

test.each(['attached unit', 'detached symbol', 'closed preceding sentence'] as const)(
  'keeps a wavelength together with its indivisible native prose run (%s)',
  (condition) => {
    const text = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      width,
      height: 10,
      dir: 'ltr',
      transform: [10, 0, 0, 10, x, y],
      fontName,
      fontFamily: 'serif',
      fontAscent: 0.65,
      fontDescent: -0.17,
      fontVertical: false,
      hasEOL
    })
    const items = [
      text('A recent optical experiment found the absorption feature at', 55, 660, 245),
      text('∼', 40, 649, 6, 'Symbol', false),
      text('3.2', 46, 649, 13, 'Body', false),
      text('μ', 63, 649, 5, 'Greek', false),
      text('m in Sample A, where the material remained stable.', 68, 649, 232),
      text('Subsequent work considered a wider wavelength interval.', 40, 638, 260),
      text('This enabled a comparison between the two experiments.', 40, 627, 260)
    ]
    if (condition === 'detached symbol') items[4].transform[4] += 3
    if (condition === 'closed preceding sentence')
      items[0].str = 'A recent optical experiment confirmed the absorption.'
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
    const measurement = units.find((unit) => unit.items.includes('1:2'))
    expect(measurement?.sourceOnly).toBe(true)
    expect(units.find((unit) => unit.items.includes('1:5'))?.sourceOnly).not.toBe(true)
    if (condition === 'attached unit') {
      expect(measurement?.source).toMatch(/^∼3\.2 μm in Sample A,/u)
      expect(measurement?.items).toEqual(['1:1', '1:2', '1:3', '1:4'])
    } else {
      expect(measurement?.source).toBe('∼3.2 μ')
      expect(measurement?.items).not.toContain('1:4')
    }
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(
      items.map((_, index) => `1:${index}`).sort()
    )
  }
)

test.each(['witnessed compound', 'unwitnessed compound', 'nearby margin'] as const)(
  'keeps a source-witnessed broken compound across body columns (%s)',
  (variant) => {
    const item = (str: string, x: number, y: number, width: number): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 10,
      transform: [10, 0, 0, 10, x, y],
      fontName: 'Body',
      fontAscent: 0.68,
      fontDescent: -0.215,
      fontVertical: false,
      hasEOL: true
    })
    const margin: PdfLayoutTextItem = {
      ...item('Publisher margin', 30, 200, 280),
      height: 20,
      transform: [0, 20, -20, 0, variant === 'nearby margin' ? 60 : 29, 200],
      fontName: 'Margin',
      fontAscent: undefined,
      fontDescent: undefined
    }
    const items = [
      margin,
      item(
        variant === 'unwitnessed compound'
          ? 'The material was measured in a separate set of trials.'
          : 'The cross-linked material was measured in a separate set of trials.',
        50,
        115,
        240
      ),
      item('These data establish the baseline for the subsequent response.', 50, 77, 200),
      item('Figure 2 shows the elements in our densely cross-', 60, 60, 230),
      item('linked material after exposing the components to an external', 310, 500, 240),
      item('electrical field in the reference experiment.', 310, 488, 158),
      item(
        'The second paragraph observes the distribution we measured in each condition.',
        310,
        440,
        235
      )
    ]
    const result = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
    const owner = result.units.find((unit) => unit.items.includes('1:3'))
    expect(owner).toBeDefined()
    if (variant === 'witnessed compound') {
      expect(owner).toMatchObject({ items: ['1:3', '1:4', '1:5'], kind: 'prose-candidate' })
      expect(owner?.fragments).toHaveLength(2)
      expect(owner?.source).toContain('densely cross-linked material')
    } else {
      expect(owner?.items).toEqual(['1:3'])
    }
    expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(items.map((_, i) => `1:${i}`))
  }
)

test.each([
  'witnessed wrap',
  'uncertain spelling',
  'foreign print',
  'missing axis',
  'terminal wrap',
  'terminal without witness'
] as const)('joins a native word across columns below an intervening plot (%s)', (condition) => {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    height = 10,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height,
    transform: [height, 0, 0, height, x, y],
    fontName,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  const atBottom = condition.startsWith('terminal')
  const items = [
    item(
      condition === 'uncertain spelling'
        ? 'The beams were measured across the patterned film.'
        : 'The beams were distributed across the patterned film.',
      50,
      165,
      240
    ),
    item('All samples were initially held at a common temperature', 50, atBottom ? 31 : 100, 240),
    item('before the voltage was lowered over a series of steps.', 50, atBottom ? 19 : 88, 240),
    item(
      'We verified that the external apparatus evenly distrib-',
      50,
      atBottom ? 7 : 76,
      240,
      'Body',
      10,
      false
    ),
    item('30', 340, 722, 8, 'Plot', 7.5),
    item('20', 340, 682, 8, 'Plot', 7.5),
    item('10', condition === 'missing axis' ? 355 : 340, 642, 8, 'Plot', 7.5),
    item('Series A', condition === 'foreign print' ? 275 : 450, 608, 32, 'Plot', 12.5),
    item('Fig. 2. Response of the prepared samples recorded during', 310, 540, 240, 'Caption', 9),
    item(
      condition === 'terminal wrap'
        ? 'the final interval after the energy was distributed.'
        : 'the final interval after stabilizing the reference measurement.',
      310,
      529,
      195,
      'Caption',
      9
    ),
    item(
      atBottom
        ? 'uted the energy in order to prepare the next trace'
        : 'uted the stored energy across the chamber. The next trace',
      310,
      495,
      240
    ),
    item('was collected at a fixed delay to allow independent checks', 310, 483, 240),
    item('of both readings from the calibration procedure.', 310, 471, 160),
    item('The following observation was independent of the prior run.', 310, 415, 240)
  ]
  const { units } = extractDocument({
    pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
  })
  const owner = units.find((unit) => unit.items.includes('1:3'))
  expect(owner).toBeDefined()
  if (
    condition === 'witnessed wrap' ||
    condition === 'uncertain spelling' ||
    condition === 'terminal wrap'
  ) {
    expect(owner?.items).toEqual(['1:1', '1:2', '1:3', '1:10', '1:11', '1:12'])
    expect(owner?.fragments).toHaveLength(2)
    const uncertain = condition === 'uncertain spelling'
    expect(owner?.source).toContain(
      uncertain
        ? 'distrib-uted the stored'
        : atBottom
          ? 'distributed the energy'
          : 'distributed the stored'
    )
    expect(owner?.risks.includes('ambiguous-line-hyphen')).toBe(uncertain)
  } else {
    expect(owner?.items).toEqual(['1:1', '1:2', '1:3'])
  }
  expect(units.find((unit) => unit.items.includes('1:8'))?.items).toEqual(['1:8', '1:9'])
  expect(units.flatMap((unit) => unit.items).sort()).toEqual(items.map((_, i) => `1:${i}`).sort())
})

test.each(['closed', 'broken-gutter', 'unclosed-docstring', 'adjacent-column'])(
  'checks a numbered Python docstring: %s',
  (shape) => {
    const caption = [
      'Listing 1: Example measurement routine with a docstring.',
      'The following rows illustrate the closed function.'
    ].map((text, index) => ({
      ...item(text, 49, 100 + index * 11, index ? 190 : 225, 9, false),
      fontName: 'body'
    }))
    const rows = [
      ['def', ' measure(value):'],
      ['"""'],
      ['Return the reviewed scale.'],
      [shape === 'unclosed-docstring' ? 'More notes.' : '"""'],
      ['# Keep the original scale.'],
      ['mean = value'],
      ['scale = 2'],
      ['return', ' mean']
    ]
    const body = rows.flatMap((row, ordinal) => {
      const y = 125 + ordinal * 8.8,
        gutter = ordinal + 1 + (shape === 'broken-gutter' && ordinal >= 4 ? 1 : 0)
      let x = ordinal ? 84 : 64
      return [
        { ...item(String(gutter), 46.5, y, 2.5, 5, false), fontName: 'body' },
        ...row.map((text, n) => {
          const run = item(text, x, y, text.length * 4.65, 8, false)
          x += (text.length + 1) * 4.65
          return {
            ...run,
            fontFamily: 'monospace',
            fontName:
              n === 0 && (ordinal === 0 || ordinal === 7)
                ? 'keyword'
                : ordinal < 5
                  ? 'comment'
                  : 'code'
          }
        })
      ]
    })
    const prose = {
      ...item(
        'This separate paragraph stays available for ordinary translation here.',
        49,
        215,
        238,
        9,
        false
      ),
      fontName: 'body'
    }
    const primaryColumn = [...caption, ...body, prose]
    const adjacentColumn = [
      {
        ...item('The left column introduces an independent experiment.', 49, 116, 225, 9, false),
        fontName: 'front',
        fontFamily: 'sans-serif'
      },
      {
        ...item('The left column documents a separate result.', 49, 236, 222, 9, false),
        fontName: 'front',
        fontFamily: 'sans-serif'
      }
    ]
    const items = primaryColumn.map((run) => ({ ...run, fontVertical: false }))
    if (shape === 'adjacent-column') {
      for (const run of items) run.transform[4] += 302
      items.splice(caption.length, 0, { ...adjacentColumn[0], fontVertical: false })
      items.push({ ...adjacentColumn[1], fontVertical: false })
    }
    const { units } = extractDocument(document([page(items)]))
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(items.map((_, n) => `1:${n}`).sort())
    if (shape === 'adjacent-column') {
      const captionOwner = units.findIndex((unit) => unit.items.includes('1:0'))
      expect(captionOwner).toBeGreaterThan(0)
      for (const index of [caption.length, items.length - 1]) {
        const owner = units.findIndex((unit) => unit.items.includes(`1:${index}`))
        expect(owner).toBeGreaterThanOrEqual(0)
        expect(owner).toBeLessThan(captionOwner)
        expect(units[owner].sourceOnly).toBeFalsy()
      }
      return
    }
    const codeUnits = units.filter((unit) =>
      unit.items.some((key) => {
        const n = Number(key.split(':')[1])
        return n >= caption.length && n < items.length - 1
      })
    )
    expect(codeUnits.length).toBeGreaterThan(0)
    expect(codeUnits.every((unit) => unit.sourceOnly)).toBe(shape === 'closed')
    for (const index of [0, items.length - 1])
      expect(units.some((unit) => unit.items.includes(`1:${index}`) && !unit.sourceOnly)).toBe(true)
  }
)
function letteredNativeSectionPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'body',
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    width,
    height: 10,
    dir: 'ltr',
    fontName,
    fontFamily: 'serif',
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL,
    transform: [10, 0, 0, 10, x, y]
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row('This paragraph establishes an independent column of ordinary text.', 55, 744, 240),
      row(
        'The installed instrument measures every recorded value throughout the trial.',
        312,
        745,
        240
      ),
      row(
        'This final observation completes the preceding body paragraph.',
        312,
        733,
        240,
        'body',
        false
      ),
      row('', 312, 713, 0, 'title'),
      row('F. Comparing the first instrument and the', 312, 713, 240, 'title'),
      row('Reference system records', 312, 701, 80, 'title', false),
      row('', 322, 686, 0),
      row('The analysis uses independent measurements taken during each trial.', 322, 686, 230),
      row('Further records describe the setup in the same frame.', 312, 674, 240),
      row('A. Follow-up measurements provide independent data', 312, 640, 220, 'title'),
      row('The next paragraph reports the measurement sequence in full.', 322, 622, 230),
      row('Every variable is observed with the same instrument.', 312, 610, 225)
    ]
  }
}

test.each([
  'same heading',
  'missing peer',
  'different face',
  'different margin',
  'intervening text'
])('keeps a short lettered heading continuation with native section evidence: %s', (shape) => {
  const page = letteredNativeSectionPage()
  if (shape === 'missing peer') page.items[9].str = 'Ordinary indexed record follows'
  if (shape === 'different face') page.items[5].fontName = 'other-title'
  if (shape === 'different margin') page.items[5].transform[4] += 3
  if (shape === 'intervening text') page.items[6].str = 'A foreign text item'
  const { units } = extractDocument({ pages: [page] })
  const title = units.find((unit) => unit.items.includes('1:4'))
  if (shape === 'same heading') {
    expect(title?.source).toBe('F. Comparing the first instrument and the Reference system records')
    expect(title?.items).toEqual(['1:4', '1:5'])
    expect(title?.originalStrings).toEqual(page.items.slice(4, 6).map(({ str }) => str))
  } else {
    expect(title?.items).not.toContain('1:5')
  }
})

test.each([false, true])(
  'keeps a hyphenated word in its lettered heading at the hanging margin (shifted=%s)',
  (shifted) => {
    const page = letteredNativeSectionPage()
    const head = page.items[4]
    const tail = page.items[5]
    const body = page.items[7]
    head.str = 'F.'
    head.width = 8
    head.hasEOL = false
    tail.str = 'tion'
    tail.width = 20
    tail.transform[4] = shifted ? 329 : 326
    body.str = 'The analysis verifies the calibration parameters during each trial.'
    body.transform[4] = 312
    body.width = 240
    page.items.splice(5, 0, {
      ...head,
      str: 'Comparing detector responses during calibra-',
      width: 226,
      hasEOL: true,
      transform: [10, 0, 0, 10, 326, 713]
    })
    const { units } = extractDocument({ pages: [page] })
    const heading = units.find((unit) => unit.items.includes('1:4'))
    expect(heading?.items.includes('1:6')).toBe(!shifted)
    expect(units.filter((unit) => unit.items.includes('1:6'))).toHaveLength(1)
    if (!shifted) expect(heading?.source).toBe('F. Comparing detector responses during calibration')
  }
)

function wrappedNumericCitationPage(scale: number): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    hasEOL = false,
    fontName = 'body'
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width: width * scale,
    height: 10 * scale,
    transform: [10 * scale, 0, 0, 10 * scale, x * scale, y * scale],
    fontName,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 600 * scale,
    height: 800 * scale,
    rotation: 0,
    items: [
      row(
        'These ordinary reports describe several practical systems and autonomous',
        60,
        500,
        400,
        true
      ),
      row('platforms (', 60, 488, 48),
      row('7', 108, 488, 5),
      row('), where the surrounding discussion compares several independent', 113, 488, 305),
      row('methods', 420, 488, 35, true, 'emphasis'),
      row('and returns to ordinary prose on the following printed row.', 60, 476, 300, true)
    ]
  }
}

test.each([1, 2])(
  'keeps a closed numeric citation inside the native prose wrap at scale %s',
  (scale) => {
    const page = wrappedNumericCitationPage(scale)
    const { units } = extractDocument({ pages: [page] })
    const owner = units.find((unit) => unit.items.includes('1:1'))
    expect(owner?.sourceOnly).toBeUndefined()
    expect(owner?.source).toContain('autonomous platforms (7), where')
    expect(owner?.items).toEqual(page.items.map((_, index) => `1:${index}`))
  }
)

test.each([
  'open reference',
  'function name',
  'raised numeral',
  'completed paragraph',
  'different font'
])('requires complete native evidence to admit a numeric citation: %s', (shape) => {
  const page = wrappedNumericCitationPage(1)
  if (shape === 'open reference')
    page.items[3].str = ', where the surrounding discussion compares several independent'
  if (shape === 'function name') page.items[1].str = 'softmax ('
  if (shape === 'raised numeral') page.items[2].transform[5] += 2
  if (shape === 'completed paragraph') page.items[0].str += '.'
  if (shape === 'different font') page.items[2].fontName = 'math'
  const { units } = extractDocument({ pages: [page] })
  expect(units.some((unit) => unit.items.includes('1:0') && unit.items.includes('1:2'))).toBe(false)
})

function logarithmFractionPage(argument: 'fraction' | 'summation' = 'fraction'): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'body',
    height = 10,
    fontDescent = -0.25,
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    width,
    height,
    fontName,
    dir: 'ltr',
    fontFamily: 'serif',
    fontAscent: 0.75,
    fontDescent,
    fontVertical: false,
    hasEOL,
    transform: [height, 0, 0, height, x, y]
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row(
        'This independent passage states the relationship between the measured quantities.',
        72,
        530,
        420,
        'body',
        10,
        -0.25,
        true
      ),
      row('∑', 216, 509, 15, 'sign'),
      row('j', 202, 485, 4, 'index', 7.5),
      row('∈', 207, 486, 6, 'symbol', 7.5),
      row('M', 214, 486, 6, 'variable', 7.5),
      row('log', 250, 500, 13.5),
      row('(', 265.4, argument === 'summation' ? 517 : 514, 7.5, 'delimiter', 10, -2.25),
      ...(argument === 'summation'
        ? [
            row('m', 278.2, 512.5, 4.3, 'index', 6.7),
            row('∑', 273, 509.4, 14.6, 'delimiter', 10, -2.25),
            row('r', 274.3, 488.4, 3.4, 'index', 6.7),
            row('=1', 278.2, 488.4, 9, 'subscript', 6.7),
            row('r', 289.2, 500, 4.2, 'variable'),
            row('−', 293.8, 504.1, 5.4, 'symbol', 6.7),
            row('q', 299.2, 504.1, 3.8, 'index', 6.7),
            row(')', 304, 517, 7.5, 'delimiter', 10, -2.25),
            row('.', 311.5, 500, 3, 'body', 10, -0.25, true)
          ]
        : [
            row('1', 272.9, 500, 5.3),
            row('−', 280.6, 500, 8.2, 'symbol'),
            row('2', 306, 507, 5.3),
            row('σ', 311.3, 507, 6, 'variable'),
            row('j', 317.3, 505.5, 3.4, 'index', 7.5),
            row('||', 292.6, 493, 5.9, 'symbol'),
            row('z', 298.5, 493, 4.4, 'variable'),
            row('|| + ||', 302.9, 493, 24, 'symbol'),
            row('w', 326.9, 493, 5.6, 'variable'),
            row('||', 332.5, 493, 5.9, 'symbol'),
            row(')', 340, 514, 7.5, 'delimiter', 10, -2.25),
            row('.', 347.5, 500, 3, 'body', 10, -0.25, true)
          ]),
      row(
        'The next statement describes another measured quantity in its own paragraph.',
        72,
        465,
        360,
        'body',
        10,
        -0.25,
        true
      )
    ]
  }
}

test.each([
  'closed fraction',
  'ordinary delimiters',
  'different closing face',
  'missing lower band',
  'separate operator'
])('preserves a separately painted logarithm only with a closed stacked argument: %s', (shape) => {
  const page = logarithmFractionPage()
  if (shape === 'ordinary delimiters') for (const i of [6, 17]) page.items[i].fontDescent = -0.25
  if (shape === 'different closing face') page.items[17].fontName = 'other-delimiter'
  if (shape === 'missing lower band')
    for (const item of page.items.slice(12, 17)) item.transform[5] = 500
  if (shape === 'separate operator') page.items[5].transform[4] -= 10
  const { units } = extractDocument({ pages: [page] })
  const operator = units.find((unit) => unit.items.includes('1:5'))
  expect(operator?.items).toEqual(['1:5'])
  expect(operator?.sourceOnly === true).toBe(shape === 'closed fraction')
})

test.each([false, true])(
  'requires a centered upper limit to protect a standalone logarithm of a native sum (%s)',
  (misaligned) => {
    const page = logarithmFractionPage('summation')
    if (misaligned) page.items[7].transform[4] += 3
    const { units } = extractDocument({ pages: [page] })
    const operator = units.find((unit) => unit.items.includes('1:5'))
    expect(operator?.source).toBe('log')
    expect(operator?.items).toEqual(['1:5'])
    expect(operator?.preserve).toBe(misaligned ? undefined : 'formula')
    expect(operator?.sourceOnly).toBe(misaligned ? undefined : true)
  }
)

function closedBarRailPage(scale: number): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    hasEOL = false,
    extension = false
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width: width * scale,
    height: 10 * scale,
    transform: [10 * scale, 0, 0, 10 * scale, x * scale, y * scale],
    fontName: extension ? 'Extension' : 'Body',
    fontAscent: extension ? 0.04 : 0.8,
    fontDescent: extension ? -2.36 : -0.2,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 600 * scale,
    height: 800 * scale,
    rotation: 0,
    items: [
      row('The claim considers an ordinary finite dimensional vector space over', 60, 500, 350),
      row('R', 450, 500, 7, true),
      row('such that', 60, 482, 45),
      row('a > b', 120, 482, 25, true),
      ...[0, 1, 2, 3].map((tier) => row('∣', 350, 496.5 - tier * 6, 3.33, tier < 3, true)),
      row('max', 353.4, 482.1, 18),
      row('(', 373, 496.2, 7.3, false, true),
      row('x', 381, 482.1, 5),
      row(')', 388, 482.1, 3.9),
      row(')∣', 391.9, 496.2, 10.63, true, true),
      ...[0, 1, 2].map((tier) => row('∣', 399.2, 490.5 - tier * 6, 3.33, tier < 2, true)),
      row('The following ordinary paragraph remains translatable.', 60, 440, 350, true)
    ]
  }
}

test.each([1, 2])('keeps the top bar with its closed native enclosure at scale %s', (scale) => {
  const page = closedBarRailPage(scale)
  const { units } = extractDocument({ pages: [page] })
  expect(units.find((unit) => unit.items.includes('1:4'))).toMatchObject({
    source: '∣',
    sourceOnly: true
  })
  expect(units.find((unit) => unit.items.includes('1:0'))?.source).not.toContain('∣')
  expect(units.flatMap((unit) => unit.items).sort()).toEqual(
    page.items.map((_, index) => `1:${index}`).sort()
  )
})

test.each(['unclosed inner frame', 'unclosed outer frame', 'shifted rail', 'missing tier'])(
  'requires paired native rails to detach the top bar: %s',
  (shape) => {
    const page = closedBarRailPage(1)
    if (shape === 'unclosed inner frame') page.items[9].str = 'x'
    if (shape === 'unclosed outer frame') page.items[12].str = ')'
    if (shape === 'shifted rail') page.items[15].transform[4] += 2
    if (shape === 'missing tier') page.items.splice(6, 1)
    const { units } = extractDocument({ pages: [page] })
    expect(units.find((unit) => unit.items.includes('1:4'))?.sourceOnly).not.toBe(true)
  }
)

function outputTemplatePage(): PdfLayoutPage {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontFamily = 'monospace',
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    transform: [10, 0, 0, 10, x, y],
    fontName: fontFamily === 'monospace' ? 'Mono' : 'Body',
    fontFamily,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      item('Choose the best response and return the following output format.', 60, 520, 350),
      item('{', 60, 480, 6),
      item('"active":', 72, 468, 54, 'monospace', false),
      item('true / false,', 128, 468, 78),
      item('"help": "https://docs.example/help?a=1"', 72, 456, 245),
      item('}', 60, 444, 6),
      item(
        'The following ordinary paragraph describes the limitations and future work.',
        60,
        400,
        390,
        'serif'
      )
    ]
  }
}
test('keeps closed literal output templates native', () => {
  const page = outputTemplatePage(),
    after = extractDocument({ pages: [structuredClone(page)] })
  expect(
    after.units
      .filter((u) => u.items.includes('1:2') || u.items.includes('1:4'))
      .every((u) => u.sourceOnly && u.preserve === 'code')
  ).toBe(true)
  expect(after.units.some((u) => !u.sourceOnly && u.source.startsWith('Choose the best'))).toBe(
    true
  )
  expect(
    after.units.some((u) => !u.sourceOnly && u.source.startsWith('The following ordinary'))
  ).toBe(true)
  expect(after.units.flatMap((u) => u.items).sort()).toEqual(
    page.items.map((_item, index) => `1:${index}`).sort()
  )
})
test.each([
  [
    'strict JSON',
    (p: PdfLayoutPage) => {
      p.items[3].str = 'true,'
    }
  ],
  [
    'quoted boolean choice',
    (p: PdfLayoutPage) => {
      p.items[3].str = '"true / false",'
    }
  ],
  [
    'unclosed object',
    (p: PdfLayoutPage) => {
      p.items[5].str = ']'
    }
  ],
  [
    'ordinary quoted prose',
    (p: PdfLayoutPage) => {
      p.items[2].str = '"The active flag"'
      p.items[3].str = 'means true / false.'
    }
  ],
  [
    'proportional font',
    (p: PdfLayoutPage) => {
      p.items[4].fontFamily = 'serif'
      p.items[4].fontName = 'Body'
    }
  ],
  [
    'closing margin',
    (p: PdfLayoutPage) => {
      p.items[5].transform[4] += 3
    }
  ],
  [
    'extra native row content',
    (p: PdfLayoutPage) => {
      p.items[5].hasEOL = false
      p.items[6].transform[5] = 444
    }
  ]
] as const)('preserves existing behavior for %s', (_label, mutate) => {
  const p = outputTemplatePage()
  mutate(p)
  expect(extractDocument({ pages: [p] }).units.some((u) => u.preserve === 'code')).toBe(false)
})

function datedCitationPage(): PdfLayoutPage {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    transform: [10, 0, 0, 10, x, y],
    fontName: 'Body',
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      item('The preceding ordinary discussion introduces the relevant', 60, 500, 230),
      item('development for ordinary models.', 60, 488, 190, false),
      item('Smith', 255, 488, 35),
      item('et', 60, 476, 8, false),
      item('al.', 72, 476, 11, false),
      item('(2021b)', 87, 476, 36, false),
      item('established useful methods', 128, 476, 162),
      item('and the following ordinary discussion continues with the results.', 60, 464, 230)
    ]
  }
}
test('keeps a wrapped author citation within its body paragraph', () => {
  const p = datedCitationPage(),
    result = extractDocument({ pages: [structuredClone(p)] })
  expect(
    result.units.some(
      (u) => !u.sourceOnly && u.source.includes('Smith et al. (2021b) established useful methods')
    )
  ).toBe(true)
  expect(result.units.flatMap((u) => u.items).sort()).toEqual(
    p.items.map((_item, index) => `1:${index}`).sort()
  )
})
test.each([
  [
    'unclosed date',
    (p: PdfLayoutPage) => {
      p.items[5].str = '(2021b'
    }
  ],
  [
    'completed preceding sentence',
    (p: PdfLayoutPage) => {
      p.items[2].str = 'Smith.'
    }
  ],
  [
    'changed body font',
    (p: PdfLayoutPage) => {
      p.items[5].fontName = 'Other'
    }
  ],
  [
    'raised year',
    (p: PdfLayoutPage) => {
      p.items[5].transform[5] += 2
    }
  ],
  [
    'operator suffix',
    (p: PdfLayoutPage) => {
      p.items[6].str = '= x + y'
    }
  ],
  [
    'separate native source',
    (p: PdfLayoutPage) => {
      p.items.splice(3, 0, { ...p.items[2], str: 'x', transform: [10, 0, 0, 10, 500, 482] })
    }
  ]
] as const)('requires closed native author continuation for %s', (_label, mutate) => {
  const p = datedCitationPage()
  mutate(p)
  expect(
    extractDocument({ pages: [p] }).units.some(
      (unit) =>
        !unit.sourceOnly && unit.source.includes('Smith et al. (2021b) established useful methods')
    )
  ).toBe(false)
})

function splitMarginFloatPages(scale: number): PdfLayoutPage[] {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    height = 10,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width: width * scale,
    height: height * scale,
    transform: [height * scale, 0, 0, height * scale, x * scale, y * scale],
    fontName: 'Body',
    fontFamily: 'serif',
    fontAscent: 0.85,
    fontDescent: -0.25,
    fontVertical: false,
    hasEOL
  })
  const header = () => [
    row('D', 496, 756, 6, 10, false),
    row('RAFT', 502.2, 756, 25, 8, false),
    row('', 0, 0, 0)
  ]
  const body = [
    row(
      'The completed example describes how separate groups compare estimated outcomes and',
      72,
      124,
      468
    ),
    row(
      'how the independent reviewers choose a stable representation for the outcomes or',
      72,
      112,
      468
    )
  ]
  const caption = [
    row(
      'Figure 2: The small illustration describes the arrangement of the source notes and the',
      72,
      353,
      468
    ),
    row('independent records in the printed results.', 72, 341, 215)
  ]
  const tail = [
    row(
      'until their separate observations provide the context for the next estimate which is',
      72,
      317,
      468
    ),
    row('reported with the other measurements in the summary.', 72, 305, 250)
  ]
  return [
    {
      page: 1,
      width: 612 * scale,
      height: 800 * scale,
      rotation: 0,
      items: [...header(), ...body, row('1', 303, 42, 5)]
    },
    {
      page: 2,
      width: 612 * scale,
      height: 800 * scale,
      rotation: 0,
      items: [...header(), ...caption, ...tail, row('2', 303, 42, 5)]
    }
  ]
}

test.each([1, 2])(
  'continues body prose below a float across a repeated native header at scale %s',
  (scale) => {
    const pages = splitMarginFloatPages(scale)
    const { units } = extractDocument({ pages })
    const body = units.find((unit) => unit.items.includes('1:4'))
    expect(body?.items).toEqual(['1:3', '1:4', '2:5', '2:6'])
    expect(units.some((unit) => unit.source.startsWith('Figure 2:'))).toBe(true)
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(
      pages
        .flatMap((page) =>
          page.items.flatMap((item, index) => (item.str.trim() ? [`${page.page}:${index}`] : []))
        )
        .sort()
    )
  }
)

test.each(['different header', 'body in the margin', 'completed sentence'])(
  'requires an exact margin witness before a cross-page float: %s',
  (shape) => {
    const pages = splitMarginFloatPages(1)
    if (shape === 'different header') pages[1].items[1].str = 'RAWN'
    if (shape === 'body in the margin') pages[1].items[0].transform[5] = 730
    if (shape === 'completed sentence') pages[0].items[4].str += '.'
    const { units } = extractDocument({ pages })
    expect(units.some((unit) => unit.items.includes('1:4') && unit.items.includes('2:5'))).toBe(
      false
    )
  }
)

function fusedDashContinuationPage(): PdfLayoutPage {
  const row = (str: string, x: number, y: number, width: number): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    transform: [10, 0, 0, 10, x, y],
    fontName: 'Body',
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL: true
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row('These instructions govern the next stage of the process.', 62, 528, 248),
      row('- Keep the source labels inside the CSV', 60, 500, 196),
      row('header.', 62, 488, 29),
      row('- record_name must use the following safe value', 60, 476, 195),
      row('before writing the final report.', 62, 464, 137),
      row('- Include all independently verified entries in the output.', 60, 452, 196)
    ]
  }
}

test('keeps the short terminal word in its fused dash bullet', () => {
  const { units } = extractDocument({ pages: [fusedDashContinuationPage()] })
  const bullet = units.find((unit) => unit.items.includes('1:1'))
  expect(bullet?.sourceOnly).toBeUndefined()
  expect(bullet?.source).toBe('- Keep the source labels inside the CSV header.')
  expect(bullet?.items).toEqual(['1:1', '1:2'])
})

test.each(['no peer', 'different text face', 'separate row'])(
  'requires the matching dash peer and native wrap placement: %s',
  (shape) => {
    const page = fusedDashContinuationPage()
    if (shape === 'no peer')
      page.items[3].str = 'An independent paragraph describes the next action.'
    if (shape === 'different text face') page.items[2].fontName = 'Other'
    if (shape === 'separate row') page.items[2].transform[5] -= 2
    const { units } = extractDocument({ pages: [page] })
    expect(units.some((unit) => unit.items.includes('1:1') && unit.items.includes('1:2'))).toBe(
      false
    )
  }
)

function permutationTablePage(scale = 1): PdfLayoutPage {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width: width * scale,
    height: 10 * scale,
    transform: [10 * scale, 0, 0, 10 * scale, x * scale, y * scale],
    fontName,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  const rows = [
    [
      'Middle',
      '[PIX] + prompt + context',
      'The prompt appears between the pixel token and context.'
    ],
    ['First', 'prompt + [PIX] + context', 'The prompt appears before the pixel token and context.'],
    ['Last', '[PIX] + context + prompt', 'The prompt appears after the pixel token and context.']
  ]
  return {
    page: 1,
    width: 600 * scale,
    height: 800 * scale,
    rotation: 0,
    items: [
      item('Table 1: Arrangements of the same three input components.', 60, 550, 450, 'Body', true),
      ...['Mode', 'Tokens', 'Explanation'].map((str, col) =>
        item(str, [60, 140, 270][col], 525, [50, 70, 100][col], 'Header', col === 2)
      ),
      ...rows.flatMap((row, n) =>
        row.map((str, col) =>
          item(str, [60, 140, 270][col], 510 - n * 12, [50, 110, 250][col], 'Body', col === 2)
        )
      ),
      item(
        'The following paragraph discusses a separate ordinary subject.',
        60,
        460,
        400,
        'Body',
        true
      )
    ]
  }
}
test.each([1, 2])(
  'keeps each captioned permutation table cell independent at scale %s',
  (scale) => {
    const p = permutationTablePage(scale),
      after = extractDocument({ pages: [structuredClone(p)] })
    for (let n = 1; n <= 12; n++)
      expect(after.units.find((u) => u.items.includes(`1:${n}`))?.items).toEqual([`1:${n}`])
    expect(after.units.flatMap((u) => u.items).sort()).toEqual(
      p.items.map((_item, index) => `1:${index}`).sort()
    )
  }
)
test.each([
  [
    'missing caption',
    (p: PdfLayoutPage) => {
      p.items[0].str = 'Arrangements of the input components.'
    }
  ],
  [
    'unrelated header',
    (p: PdfLayoutPage) => {
      p.items[2].fontName = 'Body'
    }
  ],
  [
    'incomplete row',
    (p: PdfLayoutPage) => {
      p.items.splice(8, 1)
    }
  ],
  [
    'changed tokens',
    (p: PdfLayoutPage) => {
      p.items[8].str = 'prompt + [PIX] + image'
    }
  ],
  [
    'repeated permutation',
    (p: PdfLayoutPage) => {
      p.items[8].str = p.items[5].str
    }
  ],
  [
    'shifted description',
    (p: PdfLayoutPage) => {
      p.items[9].transform[4] += 4
    }
  ],
  [
    'open frame',
    (p: PdfLayoutPage) => {
      p.items[13].transform[5] = 480
    }
  ]
] as const)('requires the complete native table proof for %s', (_label, mutate) => {
  const p = permutationTablePage()
  mutate(p)
  expect(
    extractDocument({ pages: [p] }).units.find((unit) => unit.items.includes('1:1'))?.items.length
  ).toBeGreaterThan(1)
})

function unionPage(scale = 1): PdfLayoutPage {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    font = 10,
    hasEOL = false,
    extension = false
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width: width * scale,
    height: font * scale,
    transform: [font * scale, 0, 0, font * scale, x * scale, y * scale],
    fontName: extension ? 'Extension' : font === 7 ? 'Index' : 'Body',
    fontAscent: extension ? 0.04 : 0.7,
    fontDescent: extension ? -0.6 : -0.2,
    fontVertical: false,
    hasEOL
  })
  const frame = (top: number) => [
    item(
      'The ordinary paragraph describes the induced subgraph on the surface.',
      60,
      top + 4.4,
      400,
      10,
      true
    ),
    item('The following expression equals', 60, top - 7.5, 150),
    item('S', 300, top, 8.33, 10, false, true),
    { ...item('', 0, 0, 0), height: 0, transform: [0, 0, 0, 0, 0, 0], hasEOL: true },
    item('i', 308.33, top - 10.5, 4, 7),
    item('∈', 312.33, top - 10.5, 5, 7),
    item('[', 317.33, top - 10.5, 2, 7),
    item('k', 319.33, top - 10.5, 4, 7),
    item(']', 323.33, top - 10.5, 2, 7),
    item('x', 328.33, top - 7.5, 5, 10, true)
  ]
  return {
    page: 1,
    width: 600 * scale,
    height: 800 * scale,
    rotation: 0,
    items: [...frame(495.6), ...frame(435.6)]
  }
}
test.each([1, 2])('keeps indexed extension unions out of preceding prose at scale %s', (scale) => {
  const p = unionPage(scale),
    after = extractDocument({ pages: [structuredClone(p)] })
  for (const key of ['1:2', '1:12'])
    expect(after.units.find((u) => u.items.includes(key))?.sourceOnly).toBe(true)
  expect(after.units.flatMap((u) => u.items).sort()).toEqual(
    p.items.flatMap((item, index) => (item.str.trim() ? [`1:${index}`] : [])).sort()
  )
})
test.each([
  [
    'ordinary capital metrics',
    (p: PdfLayoutPage) => {
      p.items[2].fontAscent = 0.7
      p.items[2].fontDescent = -0.2
    }
  ],
  [
    'missing matching operator',
    (p: PdfLayoutPage) => {
      p.items.splice(10)
    }
  ],
  [
    'different peer font',
    (p: PdfLayoutPage) => {
      p.items[12].fontName = 'OtherExtension'
    }
  ],
  [
    'open index',
    (p: PdfLayoutPage) => {
      p.items[8].str = '('
    }
  ],
  [
    'detached index',
    (p: PdfLayoutPage) => {
      for (const n of [4, 5, 6, 7, 8]) p.items[n].transform[4] += 3
    }
  ],
  [
    'ordinary following word',
    (p: PdfLayoutPage) => {
      p.items[9].str = 'ordinary'
    }
  ]
] as const)('requires independent native math evidence for %s', (_label, mutate) => {
  const p = unionPage()
  mutate(p)
  expect(
    extractDocument({ pages: [p] }).units.find((unit) => unit.items.includes('1:2'))?.sourceOnly
  ).not.toBe(true)
})

function completedBulletBeforeHeadingPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    transform: [10, 0, 0, 10, x, y],
    fontName,
    fontFamily: 'serif',
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row('An independent paragraph introduces considerations for the collection.', 60, 535, 290),
      row('•', 60, 510, 3.5, 'Body', false),
      row('Source notes', 70.5, 510, 56, 'Field', false),
      row(': references and editing details.', 126.5, 510, 147),
      row('Interactive Records Explorer.', 71, 498, 141, 'Title', false),
      row('An independent tool shows', 215, 498, 121),
      row('which entries satisfy the ordinary criteria described by the reviewers.', 60, 486, 278),
      row('This paragraph ends before another section.', 60, 474, 201)
    ]
  }
}

test('starts a run-in paragraph after a completed bullet', () => {
  const { units } = extractDocument({ pages: [completedBulletBeforeHeadingPage()] })
  const bullet = units.find((unit) => unit.items.includes('1:1'))
  const paragraph = units.find((unit) => unit.items.includes('1:4'))
  expect(bullet?.items).toEqual(['1:1', '1:2', '1:3'])
  expect(paragraph?.items).toEqual(['1:4', '1:5', '1:6', '1:7'])
})

test.each(['unfinished bullet', 'same type as label', 'no return to margin'])(
  'does not infer a run-in boundary from a styled phrase alone: %s',
  (shape) => {
    const page = completedBulletBeforeHeadingPage()
    if (shape === 'unfinished bullet') page.items[3].str = ': references and editing details'
    if (shape === 'same type as label') page.items[4].fontName = 'Field'
    if (shape === 'no return to margin') page.items[6].transform[4] += 8
    const { units } = extractDocument({ pages: [page] })
    expect(units.some((unit) => unit.items.includes('1:1') && unit.items.includes('1:4'))).toBe(
      true
    )
  }
)

function centeredCoverTitlePage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName: string,
    height = 10
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height,
    fontName,
    fontFamily: 'serif',
    fontAscent: 0.75,
    fontDescent: -0.25,
    fontVertical: false,
    hasEOL: true,
    transform: [height, 0, 0, height, x, y]
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row('ON THE DISTRIBUTION OF CLOUDS WITH UNUSUAL', 140, 643, 320, 'Title'),
      row('PATTERNS OF MOTION', 225, 629, 150, 'Title'),
      row('J. MORGAN AND P. RIVERA', 230, 599, 140, 'Byline', 8),
      row('Abstract.', 132, 571, 44, 'Abstract', 8),
      row('Ordinary body text starts here and describes the observation.', 126, 532, 350, 'Body'),
      row('This line continues the same body paragraph in its regular font.', 126, 520, 350, 'Body')
    ]
  }
}

test('joins a centered cover title before its smaller byline without taking the byline', () => {
  const { units } = extractDocument({ pages: [centeredCoverTitlePage()] })
  const owner = units.find((unit) => unit.items.includes('1:0'))
  expect(owner?.items).toEqual(['1:0', '1:1'])
  expect(owner?.source).toBe('ON THE DISTRIBUTION OF CLOUDS WITH UNUSUAL PATTERNS OF MOTION')
  expect(owner?.sourceOnly).toBeUndefined()
})

test.each([false, true])(
  'joins a short cover lead with a verified byline (shifted=%s)',
  (shifted) => {
    const page = centeredCoverTitlePage()
    const [lead, tail, author] = page.items
    lead.str = 'QUANTITATIVE ESTIMATES FOR'
    lead.width = 190
    lead.transform[4] = 205
    tail.str = 'STABLE SYSTEMS IN VARIED CONDITIONS'
    tail.width = 250
    tail.transform[4] = 175
    author.str = 'LUCAS ELIAS MORGAN'
    if (shifted) author.transform[4] += 8
    const { units } = extractDocument({ pages: [page] })
    const owner = units.find((unit) => unit.items.includes('1:0'))
    expect(owner?.source).toBe(shifted ? lead.str : `${lead.str} ${tail.str}`)
    expect(owner?.items).toEqual(shifted ? ['1:0'] : ['1:0', '1:1'])
  }
)

test.each([false, true])(
  'joins a coordinated cover title before a centered initials byline (%s)',
  (shifted) => {
    const page = centeredCoverTitlePage()
    const [lead, tail, author, , opening, continuation] = page.items
    Object.assign(lead, { str: 'NEW ESTIMATES FOR SEASONAL RIVER LEVELS AND', width: 420 })
    lead.transform[4] = 90
    Object.assign(tail, { str: 'COASTAL LEVELS', width: 132 })
    tail.transform[4] = 234
    Object.assign(author, { str: 'A. M. REED', width: 62 })
    author.transform[4] = shifted ? 278 : 269
    opening.transform[5] = 560
    continuation.transform[5] = 546
    page.items = [
      {
        ...lead,
        str: 'Draft archive stamp',
        width: 164,
        height: 20,
        fontName: 'Margin',
        transform: [0, 20, -20, 0, 25, 220]
      },
      lead,
      tail,
      author,
      opening,
      continuation
    ]
    const { units } = extractDocument({ pages: [page] })
    const owner = units.find((unit) => unit.items.includes('1:1'))
    expect(owner?.source).toBe(shifted ? lead.str : `${lead.str} ${tail.str}`)
    expect(owner?.items).toEqual(shifted ? ['1:1'] : ['1:1', '1:2'])
    expect(units.find((unit) => unit.items.includes('1:3'))?.items).toEqual(['1:3'])
  }
)

test.each(['uncentered title', 'no abstract label', 'same title and byline font'])(
  'requires a distinct, verified cover before joining this title: %s',
  (shape) => {
    const page = centeredCoverTitlePage()
    if (shape === 'uncentered title') page.items[1].transform[4] += 8
    if (shape === 'no abstract label') page.items[3].str = 'Overview.'
    if (shape === 'same title and byline font') page.items[2].fontName = 'Title'
    const { units } = extractDocument({ pages: [page] })
    expect(units.some((unit) => unit.items.includes('1:0') && unit.items.includes('1:1'))).toBe(
      false
    )
  }
)

test.each([true, false])(
  'joins a long cover title only above its native accented byline (%s)',
  (matchedAccent) => {
    const page = centeredCoverTitlePage()
    const [first, tail, byline] = page.items
    tail.str = 'MODELS OF HETEROGENEOUS MOTION'
    tail.width = 304
    tail.transform[4] = 148
    const authorRun = (str: string, x: number, y: number, width: number): PdfLayoutTextItem => ({
      ...byline,
      str,
      width,
      transform: [8, 0, 0, 8, x, y],
      hasEOL: false
    })
    page.items.splice(
      2,
      1,
      authorRun('MARTA ALV', 246, 599, 59),
      authorRun('´', matchedAccent ? 305 : 310, 601, 4),
      { ...authorRun('AREZ', 306, 599, 48), hasEOL: true }
    )
    const { units } = extractDocument({ pages: [page] })
    const owner = units.find((unit) => unit.items.includes('1:0'))
    expect(owner?.source).toBe(matchedAccent ? [first.str, tail.str].join(' ') : first.str)
    expect(owner?.items).toEqual(matchedAccent ? ['1:0', '1:1'] : ['1:0'])
  }
)

function wrappedCitedNamePage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    fontName,
    fontFamily: 'serif',
    fontAscent: 0.75,
    fontDescent: -0.25,
    fontVertical: false,
    hasEOL,
    transform: [10, 0, 0, 10, x, y]
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row(
        'Institutions can publish optional awards after thorough independent review',
        54,
        565,
        270
      ),
      row('only after the approval (', 54, 553, 100, 'Body', false),
      row('e.g.', 154.5, 553, 14, 'Emphasis', false),
      row(', for the “Verified Process”', 168.7, 553, 154),
      row('labels [7]).', 54, 541, 48),
      row('An independent paragraph follows after a noticeable gap.', 54, 510, 270)
    ]
  }
}

test('keeps the final cited noun with its open parenthetical prose', () => {
  const { units } = extractDocument({ pages: [wrappedCitedNamePage()] })
  const owner = units.find((unit) => unit.items.includes('1:4'))
  expect(owner?.items).toEqual(['1:0', '1:1', '1:2', '1:3', '1:4'])
  expect(owner?.source).toContain('“Verified Process” labels [7]).')
  expect(owner?.sourceOnly).toBeUndefined()
})

test.each(['no open example', 'detached final line', 'different font'])(
  'keeps an unsupported cited fragment out of the previous paragraph: %s',
  (shape) => {
    const page = wrappedCitedNamePage()
    if (shape === 'no open example') page.items[1].str = 'only after the approval,'
    if (shape === 'detached final line') page.items[4].transform[4] += 20
    if (shape === 'different font') page.items[4].fontName = 'Other'
    const { units } = extractDocument({ pages: [page] })
    expect(units.some((unit) => unit.items.includes('1:3') && unit.items.includes('1:4'))).toBe(
      false
    )
  }
)

function frontColumnTailPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    transform: [10, 0, 0, 10, x, y],
    fontName,
    fontFamily: 'serif',
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  const blank = { ...row('', 0, 0, 0), height: 0, transform: [0, 0, 0, 0, 0, 0] }
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row('Illustrations for the Annual Survey of Open Parks', 110, 740, 380, 'Title'),
      row('An earlier discussion introduces ways to assess park attendance.', 54, 630, 235),
      row('A survey describes the outcomes of this project in greater detail.', 54, 616, 235),
      row('The approach compares reports from each individual group in the trial.', 54, 280, 235),
      row('All earlier results are recorded in the survey.', 54, 267, 210),
      row('The following approach was adopted by the entire working group', 64, 128, 225),
      row('and is used to compare the records across many different locations.', 54, 115, 235),
      row('Figure 1 shows how we use a survey to gather diverse', 54, 102, 235),
      row('types of records, and includes several examples from the archive.', 317, 634, 235),
      row('We collected the recordings from different regions of the country.', 317, 621, 235),
      row('The process ended with a review of the annual report.', 317, 608, 201, 'Body', false),
      blank,
      row(
        'Figure 1: The survey design showing the main groups and stages.',
        317,
        370,
        235,
        'Caption',
        false
      ),
      blank,
      row('A second approach compares another set of detailed records', 317, 335, 235),
      row('and summarizes results for several independent locations.', 317, 322, 235),
      row('There are multiple examples with interesting patterns in this report.', 317, 100, 235)
    ]
  }
}

test.each(['complete source', 'different caption', 'separate text face', 'lower right opening'])(
  'validates the native wrap above a first-page figure for %s',
  (shape) => {
    const page = frontColumnTailPage()
    if (shape === 'different caption')
      page.items[12].str = page.items[12].str.replace('Figure 1', 'Figure 2')
    if (shape === 'separate text face') page.items[8].fontName = 'Other'
    if (shape === 'lower right opening')
      for (const item of page.items.slice(8, 11)) item.transform[5] -= 90
    const { units } = extractDocument({ pages: [page] })
    expect(units.some((unit) => unit.items.includes('1:7') && unit.items.includes('1:8'))).toBe(
      shape === 'complete source'
    )
    expect(units.some((unit) => unit.items.includes('1:7') && unit.items.includes('1:12'))).toBe(
      false
    )
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(
      page.items.flatMap((item, index) => (item.str.trim() ? [`1:${index}`] : [])).sort()
    )
  }
)

function wrappedVariableTerminalPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    fontName,
    fontAscent: 0.75,
    fontDescent: -0.25,
    fontVertical: false,
    hasEOL,
    transform: [10, 0, 0, 10, x, y]
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row('The sample defines a region', 80, 500, 130, 'Body', false),
      row('Q', 213, 500, 7, 'Math', false),
      row('with exactly four independent components', 223, 500, 297),
      row('The inequality is strict so the assumed bound cannot hold for', 80, 488, 440),
      row('Q', 80, 476, 7, 'Math', false),
      row('.', 87.5, 476, 2.5),
      row('The remaining components can now be compared.', 95, 461, 290)
    ]
  }
}

test('keeps a variable and its period in the preceding native prose paragraph', () => {
  const { units } = extractDocument({ pages: [wrappedVariableTerminalPage()] })
  const owner = units.find((unit) => unit.items.includes('1:4'))
  expect(owner?.items).toEqual(['1:0', '1:1', '1:2', '1:3', '1:4', '1:5'])
  expect(owner?.source).toContain('the assumed bound cannot hold for Q.')
  expect(owner?.sourceOnly).toBeUndefined()
})

test.each(['unknown variable', 'separate display', 'foreign period'])(
  'leaves a terminal variable out of the preceding paragraph when evidence is missing: %s',
  (shape) => {
    const page = wrappedVariableTerminalPage()
    if (shape === 'unknown variable') page.items[1].str = 'R'
    if (shape === 'separate display')
      for (const item of page.items.slice(4, 6)) item.transform[4] += 50
    if (shape === 'foreign period') page.items[5].fontName = 'Other'
    const { units } = extractDocument({ pages: [page] })
    expect(units.some((unit) => unit.items.includes('1:3') && unit.items.includes('1:4'))).toBe(
      false
    )
  }
)

function citedColumnContinuationPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    hasEOL = true,
    font = 9
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: font,
    fontName: font === 9 ? 'Body' : 'Header',
    fontAscent: 0.75,
    fontDescent: -0.25,
    fontVertical: false,
    hasEOL,
    transform: [font, 0, 0, font, x, y]
  })
  return {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      row('Working Paper', 54, 724, 65, true, 7),
      row('Jordan Reed, Casey Quinn, and Morgan Blake', 440, 724, 118, true, 7),
      row('The review considered several ways of recording observations', 54, 120, 240),
      row('across sites with different methods of organizing their tables', 54, 109, 240),
      row('and identified patterns involving distance [2], size [4] and timing', 54, 98, 240),
      row('[', 318, 698, 3, false),
      row('8', 321, 698, 4, false),
      row(']. These patterns are common across the surveyed regions', 325, 698, 233),
      row('even when observers use different tools to register changes', 318, 687, 240),
      row('and report the observed outcomes at different intervals.', 318, 676, 228)
    ]
  }
}

test('joins a citation at the start of the next column to the preceding sentence', () => {
  const { units } = extractDocument({ pages: [citedColumnContinuationPage()] })
  const owner = units.find((unit) => unit.items.includes('1:4'))
  expect(owner?.source).toContain('distance [2], size [4] and timing [8]. These patterns')
  expect(owner?.fragments).toHaveLength(2)
  expect(owner?.items).not.toContain('1:1')
})

test.each(['unrelated lead', 'intervening ink', 'detached citation'])(
  'keeps a right-column citation separate when the continuation is unproven: %s',
  (shape) => {
    const page = citedColumnContinuationPage()
    if (shape === 'unrelated lead') page.items[7].str = ']. A note about another section follows.'
    if (shape === 'intervening ink')
      page.items.splice(5, 0, {
        ...page.items[4],
        str: 'Independent note.',
        width: 65,
        transform: [9, 0, 0, 9, 54, 50]
      })
    if (shape === 'detached citation')
      for (const item of page.items.slice(5)) item.transform[5] -= 65
    const { units } = extractDocument({ pages: [page] })
    expect(units.find((unit) => unit.items.includes('1:4'))?.source).toMatch(/and timing$/u)
  }
)

function wrappedTheoremTuplePage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    transform: [10, 0, 0, 10, x, y],
    fontName,
    fontFamily: 'serif',
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row(
        'Assume an ordinary witness for the construction exists in the collection.',
        120,
        545,
        340,
        'Body',
        true
      ),
      row('Lemma 2.', 120, 525, 48, 'Lemma'),
      row('Given', 173, 525, 24, 'Statement'),
      row('r', 201, 525, 5, 'Variable'),
      row(
        '-labelings of every independent part of a structured object',
        206.2,
        525,
        230,
        'Statement'
      ),
      row('X', 441, 525, 8, 'Variable'),
      row('=', 452, 525, 8, 'Body', true),
      row('(', 120, 513, 4),
      row('U, W', 124, 513, 20, 'Variable'),
      row(')', 144, 513, 4),
      row(', a', 148, 513, 13, 'Statement'),
      row('r', 165, 513, 5, 'Variable'),
      row('-labeling of', 170.2, 513, 57, 'Statement'),
      row('X', 232, 513, 8, 'Variable'),
      row('can be built in linear time.', 245, 513, 116, 'Statement', true),
      row(
        'The next discussion is independent and presents another possible method.',
        126,
        493,
        326,
        'Body',
        true
      )
    ]
  }
}

test.each(['matching premise', 'different parameter', 'open pair', 'separate native row'])(
  'keeps a wrapped theorem equation with its repeated term for %s',
  (shape) => {
    const page = wrappedTheoremTuplePage()
    if (shape === 'different parameter') page.items[11].str = 's'
    if (shape === 'open pair') page.items[9].str = ']'
    if (shape === 'separate native row') page.items[6].hasEOL = false
    const { units } = extractDocument({ pages: [page] })
    expect(units.some((unit) => unit.items.includes('1:1') && unit.items.includes('1:14'))).toBe(
      shape === 'matching premise'
    )
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(
      page.items.map((_, index) => `1:${index}`).sort()
    )
  }
)

function compactDecimalBibliographyPages(printedVariants = false): PdfLayoutPage[] {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Reference',
    height = 8,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height,
    transform: [height, 0, 0, height, x, y],
    fontName,
    fontAscent: 0.82,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  const citation = (n: number, x: number, y: number, wrapped = false) => [
    item(`${n}.`, x, y, 8, 'Reference', 8, false),
    item(
      `J. Vale, Journal of Sample Forms, ${n + 10}${wrapped ? ',' : `, ${n + 70} (2007).`}`,
      x + 18,
      y,
      wrapped ? 145 : 211
    ),
    ...(wrapped ? [item(`${n + 70} (2007).`, x + 18, y - 10, 60)] : [])
  ]
  const left = printedVariants
    ? [
        item('1.', 40, 80, 8, 'Reference', 8, false),
        item('A. Shore,', 58, 80, 45, 'Reference', 8, false),
        item('Notes on Small-Scale Observa-', 106, 80, 148, 'Title'),
        item('tions', 58, 70, 23, 'Title', 8, false),
        item('(Academy Press, 2009).', 85, 70, 98),
        ...citation(2, 40, 60)
      ]
    : [...citation(1, 40, 80), ...citation(2, 40, 70, true)]
  const right = [...citation(3, 316, 737, true), ...citation(4, 316, 717), ...citation(5, 316, 707)]
  if (printedVariants) {
    right.splice(
      2,
      1,
      item('73-75', 334, 727, 26, 'PageNumber', 8, false),
      item('(2007).', 363, 727, 32)
    )
    right[5].str = right[5].str.replace(/^J\./u, 'J,')
  }
  return [
    {
      page: 1,
      width: 612,
      height: 792,
      rotation: 0,
      items: [
        item(
          'The independent discussion before this section belongs to the article.',
          40,
          133,
          239,
          'Body',
          10
        ),
        item(
          'This final sentence describes the previously adopted collection methods.',
          40,
          121,
          239,
          'Body',
          10
        ),
        item('REFERENCES', 40, 96, 78, 'Heading', 10),
        ...left,
        ...right
      ]
    },
    {
      page: 2,
      width: 612,
      height: 792,
      rotation: 0,
      items: [
        item('References with full titles', 47, 737, 118, 'Heading', 10),
        item('1. J. Vale, Two sample forms, Journal of Sample Forms, 11, 71 (2007).', 47, 716, 251),
        item('2. J. Vale, Field notes, Journal of Sample Forms, 12, 72 (2007).', 47, 706, 233),
        item('3. J. Vale, Sample inference, Journal of Sample Forms, 13, 73 (2007).', 47, 696, 242)
      ]
    }
  ]
}

test.each(['complete records', 'printed variants', 'skipped number', 'unfinished citation'])(
  'protects compact bibliography continuation only with closed sequential records: %s',
  (shape) => {
    const pages = compactDecimalBibliographyPages(shape === 'printed variants')
    if (shape === 'skipped number') pages[0].items.find((item) => item.str === '4.')!.str = '9.'
    if (shape === 'unfinished citation')
      pages[0].items.at(-1)!.str = 'J. Vale, Journal of Sample Forms.'
    const { units } = extractDocument({ pages, pageCount: 2 })
    const firstRight = pages[0].items.findIndex((item) => item.str === '3.')
    const owner = units.find((unit) => unit.items.includes(`1:${firstRight}`))
    expect(owner?.sourceOnly === true).toBe(
      shape === 'complete records' || shape === 'printed variants'
    )
    expect(units.find((unit) => unit.items.includes('1:0'))?.sourceOnly).toBeUndefined()
  }
)

function citedNounWrapPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 9,
    fontName: 'Body',
    fontAscent: 0.75,
    fontDescent: -0.25,
    fontVertical: false,
    hasEOL,
    transform: [9, 0, 0, 9, x, y]
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row('The teams kept separate records of all observations made in the field', 54, 370, 240),
      row('and documented each step of the full procedure on', 54, 359, 240),
      row('a tablet [', 54, 348, 44, false),
      row('7', 98, 348, 4.5, false),
      row(']. In contrast, earlier studies collected responses using', 102.5, 348, 191.5),
      row('manual checks and summarized only the final results.', 54, 337, 230)
    ]
  }
}

test('keeps a cited noun in its wrapped body paragraph', () => {
  const { units } = extractDocument({ pages: [citedNounWrapPage()] })
  const owner = units.find((unit) => unit.items.includes('1:3'))
  expect(owner?.source).toContain('procedure on a tablet [7]. In contrast')
  expect(owner?.items).toEqual(['1:0', '1:1', '1:2', '1:3', '1:4', '1:5'])
  expect(owner?.sourceOnly).toBeUndefined()
})

test('keeps a displaced bracketed row independent', () => {
  const page = citedNounWrapPage()
  for (const item of page.items.slice(2)) item.transform[4] += 25
  const { units } = extractDocument({ pages: [page] })
  expect(units.some((unit) => unit.items.includes('1:1') && unit.items.includes('1:3'))).toBe(false)
})

function stackedInverseFunctionPage(): PdfLayoutPage {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Math',
    height = 9,
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height,
    transform: [height, 0, 0, height, x, y],
    fontName,
    fontAscent: 0.75,
    fontDescent: -0.23,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 600,
    height: 792,
    rotation: 0,
    items: [
      item(
        'The following expression defines the shape used to compare the samples.',
        70,
        380,
        320,
        'Body',
        9,
        true
      ),
      item('⟨', 111, 350, 4),
      item('q', 115, 350, 4),
      item('m', 119, 346.8, 5, 'Math', 7),
      item('⟩', 126, 350, 4),
      item('=', 142, 350, 7),
      item('|', 153, 356, 2.5),
      item('r', 156, 356, 4),
      item('|', 160.4, 356, 2.5),
      item('η', 156, 344, 4),
      item('arcsin', 166, 350, 23, 'Body'),
      item('Q', 199, 359, 7),
      item('t', 205.7, 362.5, 3, 'Math', 7),
      item('−', 218, 359, 7),
      item('P', 230, 359, 7),
      item('t', 236.7, 362.5, 3, 'Math', 7),
      item('Q', 199, 344, 7),
      item('+', 208, 344, 7),
      item('P', 230, 344, 7),
      item('t', 236.7, 347, 3, 'Math', 7),
      item('.', 247, 350, 2, 'Body'),
      item('(6)', 289, 350, 11, 'Label'),
      item(
        'The following paragraph reports an independent comparison in prose.',
        70,
        319,
        308,
        'Body',
        9,
        true
      )
    ]
  }
}

test.each(['closed display', 'no equation marker', 'detached argument'])(
  'protects a standalone inverse function only within a closed native display: %s',
  (shape) => {
    const page = stackedInverseFunctionPage()
    if (shape === 'no equation marker') page.items.find((item) => item.str === '(6)')!.str = 'Note'
    if (shape === 'detached argument') page.items[16].transform[4] += 14
    const { units } = extractDocument({ pages: [page] })
    const operator = units.find((owner) => owner.source === 'arcsin')
    expect(operator?.sourceOnly === true).toBe(shape === 'closed display')
    expect(units.find((owner) => owner.items.includes('1:0'))?.sourceOnly).toBeUndefined()
  }
)

function wrappedPublisherNoticePage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    size: number,
    fontName: string,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: size,
    fontName,
    fontAscent: 0.75,
    fontDescent: -0.25,
    fontVertical: false,
    hasEOL,
    transform: [size, 0, 0, size, x, y]
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row(
        'We analyzed a series of independent measurements in a controlled setting',
        54,
        560,
        240,
        10,
        'Abstract'
      ),
      row(
        'and found that the result could be reproduced with only minor',
        54,
        548,
        240,
        10,
        'Abstract'
      ),
      row('adjustments.', 54, 536, 57, 10, 'Abstract', false),
      row('©', 122, 536, 6, 7.5, 'Notice', false),
      row('2024 Example Research Society under the terms', 133, 536, 160, 7.5, 'Notice'),
      row(
        'of the Scholarly Use Agreement. Use is permitted with attribution.',
        54,
        524,
        239,
        7.5,
        'Notice'
      ),
      row('All other rights are reserved.', 54, 512, 120, 7.5, 'Notice', false),
      row('https://doi.org/10.0000/example', 54, 493, 130, 8.5, 'Notice')
    ]
  }
}

test('keeps a separately printed license out of the abstract', () => {
  const { units } = extractDocument({ pages: [wrappedPublisherNoticePage()] })
  const abstract = units.find((unit) => unit.items.includes('1:2'))
  expect(abstract?.source).toMatch(/with only minor adjustments\.$/u)
  expect(abstract?.sourceOnly).toBeUndefined()
  const notice = units.filter((unit) =>
    unit.items.some((key) => ['1:3', '1:4', '1:5', '1:6'].includes(key))
  )
  expect(notice.flatMap((unit) => unit.items).sort()).toEqual(['1:3', '1:4', '1:5', '1:6'])
  expect(notice.every((unit) => unit.sourceOnly)).toBe(true)
})

test('rejects the publisher notice proof when its closing row is absent', () => {
  const page = wrappedPublisherNoticePage()
  page.items.splice(6, 1)
  const { units } = extractDocument({ pages: [page] })
  expect(units.find((unit) => unit.items.includes('1:4'))?.sourceOnly).toBeUndefined()
})

function wrappedKeywordListPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    transform: [10, 0, 0, 10, x, y],
    fontName,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  return {
    width: 600,
    height: 800,
    page: 1,
    rotation: 0,
    items: [
      row('Abstract', 70, 555, 42, 'Title'),
      row('We recorded an agreement score for every pair of observations.', 70, 537, 318),
      row('The final comparison used the mean of the recorded values.', 70, 525, 314),
      row('Keywords:', 70, 500, 46, 'Label', false),
      row('field sampling, paired observations, agreement', 124, 500, 270),
      row('score', 70, 488, 25, 'Body', false),
      row('1. Background', 70, 453, 78, 'Title')
    ]
  }
}

test.each(['complete keyword', 'unwitnessed phrase', 'distant heading'])(
  'keeps a lone word in the keyword list only with native continuation evidence: %s',
  (shape) => {
    const page = wrappedKeywordListPage()
    if (shape === 'unwitnessed phrase')
      page.items[1].str = 'We recorded a separate value for every pair of observations.'
    if (shape === 'distant heading') page.items[6].transform[5] -= 60
    const { units } = extractDocument({ pages: [page] })
    const owner = units.find((unit) => unit.items.includes('1:5'))
    expect(owner?.items.includes('1:3')).toBe(shape === 'complete keyword')
    expect(owner?.items.includes('1:6')).toBe(false)
  }
)

test.each(['matching adjective', 'unwitnessed term', 'different rail', 'printed compound'])(
  'joins an interrupted keyword term only with its native rail and spelling witness: %s',
  (shape) => {
    const page = wrappedKeywordListPage()
    const [, witness, , label, body, tail, heading] = page.items
    label.transform[4] = 84
    body.transform[4] = 134
    body.width = 386
    body.str = 'Water: quality — Air: aerosols — Measurement techniques: Spec-'
    tail.str = 'trometry'
    tail.width = 37
    tail.hasEOL = true
    tail.transform[4] = shape === 'different rail' ? 120 : 133.3
    heading.str = 'INTRODUCTION'
    heading.fontName = 'Body'
    heading.transform[4] = 130
    witness.str =
      shape === 'unwitnessed term'
        ? 'We recorded a reference value for every pair of observations.'
        : 'We recorded a spectrometric reading for every pair of observations.'
    if (shape === 'printed compound')
      page.items[2].str = 'The final comparison used spec-trometry across the samples.'

    const { units } = extractDocument({ pages: [page] })
    const owner = units.find((unit) => unit.items.includes('1:3'))
    if (shape === 'matching adjective') {
      expect(owner?.source).toBe(
        'Keywords: Water: quality — Air: aerosols — Measurement techniques: Spectrometry'
      )
      expect(owner?.items).toEqual(['1:3', '1:4', '1:5'])
      expect(owner?.originalStrings).toEqual([label.str, body.str, tail.str])
      expect(owner?.risks).not.toContain('ambiguous-line-hyphen')
    } else {
      expect(owner?.source).toBe('Keywords: ' + body.str)
      expect(owner?.items).toEqual(['1:3', '1:4'])
      expect(units.find((unit) => unit.items.includes('1:5'))?.source).toBe(tail.str)
    }
  }
)

function subscriptedLogarithmPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    size = 10,
    fontName = 'Math',
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: size,
    transform: [size, 0, 0, size, x, y],
    fontName,
    fontFamily: 'sans-serif',
    fontAscent: 0.75,
    fontDescent: -0.25,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 600,
    height: 792,
    rotation: 0,
    items: [
      row(
        'The following estimate bounds the total count in this example.',
        80,
        376,
        320,
        10,
        'Body',
        true
      ),
      row('8', 100, 350, 5, 10, 'Body'),
      row('/', 105, 350, 5),
      row('log', 112, 350, 13, 10, 'Body'),
      row('3', 124.9, 347.6, 4, 7, 'Digits'),
      row('1', 141, 354, 4, 7, 'Digits'),
      row('1', 131, 346.6, 4, 7, 'Digits'),
      row('−', 135, 346.6, 6, 7),
      row('t', 141, 346.6, 4, 7),
      row('2', 145, 348.5, 3, 5, 'Digits'),
      row('≈', 153, 350, 7),
      row('5', 163, 350, 5, 10, 'Body', true),
      row(
        'The next paragraph treats a separate case using averaged data.',
        80,
        321,
        311,
        10,
        'Body',
        true
      )
    ]
  }
}

test.each(['stacked fraction', 'ordinary baseline', 'no quotient'])(
  'protects an indexed logarithm only with a native quotient and fraction: %s',
  (shape) => {
    const page = subscriptedLogarithmPage()
    if (shape === 'ordinary baseline') page.items[5].transform[5] = 350
    if (shape === 'no quotient') page.items[2].str = ':'
    const { units } = extractDocument({ pages: [page] })
    const operator = units.find((owner) => owner.items.includes('1:3'))
    expect(operator?.sourceOnly === true).toBe(shape === 'stacked fraction')
    expect(units.find((owner) => owner.items.includes('1:0'))?.sourceOnly).toBeUndefined()
  }
)

function proseAfterInlineCallPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    font = 12,
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: font,
    transform: [font, 0, 0, font, x, y],
    fontName,
    fontFamily: 'serif',
    fontAscent: 0.78,
    fontDescent: -0.22,
    fontVertical: false,
    hasEOL
  })
  const call = (x: number, y: number) => [
    row('MarkPath', x, y, 64, 'Code'),
    row('(', x + 64, y, 4, 'Operator'),
    row('r', x + 68, y, 6, 'Variable'),
    row('2', x + 74, y - 2, 4, 'Script', 8),
    row(', r', x + 78, y, 11, 'Variable'),
    row('3', x + 89, y - 2, 4, 'Script', 8),
    row(', . . . , r', x + 93, y, 31, 'Variable'),
    row('n', x + 124, y - 2, 4, 'Script', 8),
    row(';', x + 128.5, y, 3, 'Operator'),
    row('r', x + 133, y, 6, 'Variable'),
    row('1', x + 139, y - 2, 4, 'Script', 8),
    row(')', x + 144, y, 4, 'Operator')
  ]
  return {
    width: 612,
    height: 792,
    page: 1,
    rotation: 0,
    items: [
      row(
        'Consider the remaining pieces of the path in order. Then apply the two procedures',
        70,
        300,
        320
      ),
      ...call(392, 300),
      row('and', 70, 286, 18),
      ...call(91, 286),
      row('. Finally, mark the endpoint', 239, 286, 131),
      row('v', 374, 286, 6, 'Variable'),
      row('2', 380, 284, 4, 'Script', 8),
      row(', which can be done because', 384, 286, 156, 'Body', 12, true),
      row('it has a stable label on both sides. The entire path is now marked.', 70, 272, 363)
    ]
  }
}

test.each(['native wrap', 'different margin', 'no causal link'])(
  'joins prose after a protected inline call only when the native wrap is proven: %s',
  (shape) => {
    const page = proseAfterInlineCallPage()
    if (shape === 'different margin') page.items.at(-1)!.transform[4] += 20
    if (shape === 'no causal link') page.items.at(-2)!.str = ', which can be done today'
    const { units } = extractDocument({ pages: [page] })
    const terminalKey = `1:${page.items.length - 1}`
    const owner = units.find((unit) => unit.items.includes(terminalKey))
    expect(owner?.source.includes('because it has')).toBe(shape === 'native wrap')
    expect(units.find((unit) => unit.source.startsWith('and MarkPath'))?.preserve).toBe('formula')
  }
)

function wordBelowFigureCaptionPage(withCaption: boolean): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 9,
    fontName: 'Body',
    fontAscent: 0.75,
    fontDescent: -0.25,
    fontVertical: false,
    hasEOL,
    transform: [9, 0, 0, 9, x, y]
  })
  return {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      row(
        'The stored reconstruction procedure produced consistent independent results.',
        46,
        130,
        250
      ),
      row(
        'The revised protocol indicated that all measurements require reconstruc-',
        58,
        60,
        238,
        false
      ),
      row(
        withCaption
          ? 'Fig. 3. The measured series was normalized.'
          : 'An independently printed observation.',
        320,
        580,
        178
      ),
      row(
        'tion before the independent checks can be compared against other records',
        320,
        547,
        250
      ),
      row(
        'from clinics using the same procedure, while the report accounts for all',
        320,
        536,
        249
      ),
      row('missing values that occurred during the review.', 320, 525, 180)
    ]
  }
}

test.each([true, false])(
  'joins a split word across columns only below its native figure caption (%s)',
  (withCaption) => {
    const { units } = extractDocument({ pages: [wordBelowFigureCaptionPage(withCaption)] })
    const owner = units.find((unit) => unit.items.includes('1:1'))
    expect(owner?.source.includes('require reconstruction before')).toBe(withCaption)
    expect(owner?.fragments).toHaveLength(withCaption ? 2 : 1)
    expect(units.find((unit) => unit.items.includes('1:2'))?.items).toEqual(['1:2'])
  }
)

function enclosedFractionPage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    height = 10,
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height,
    transform: [height, 0, 0, height, x, y],
    fontName,
    fontFamily: 'serif',
    fontAscent: fontName === 'Delimiters' ? 0.04 : 0.72,
    fontDescent: fontName === 'Delimiters' ? -1.16 : -0.23,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      row(
        'Our next estimate concerns a sequence of observed counts.',
        60,
        600,
        280,
        'Body',
        10,
        true
      ),
      row('In particular the measured quantity obeys', 60, 585, 188),
      row('m', 251, 585, 5, 'Variable'),
      row('≥', 259, 585, 7, 'Signs'),
      row('⌈', 269, 593, 4.5, 'Delimiters'),
      row('4', 275, 589, 4, 'Digits', 7),
      row('r', 279, 589, 4, 'SmallVariable', 7),
      row('7', 277, 581.5, 4, 'Digits', 7),
      row('⌉', 285, 593, 4.5, 'Delimiters'),
      row('. The result holds for every sample.', 289.5, 585, 180, 'Body', 10, true)
    ]
  }
}

test.each(['matching pair', 'mismatched delimiter', 'unaligned denominator'])(
  'preserves an isolated fraction only when its native delimiters and tiers agree: %s',
  (shape) => {
    const page = enclosedFractionPage()
    if (shape === 'mismatched delimiter') page.items[8].str = '⌋'
    if (shape === 'unaligned denominator') page.items[7].transform[4] += 1.5
    const { units } = extractDocument({ pages: [page] })
    const fraction = units.find((unit) => unit.items.includes('1:4'))
    expect(fraction?.sourceOnly === true).toBe(shape === 'matching pair')
    expect(units.find((unit) => unit.items.includes('1:9'))?.sourceOnly).toBeUndefined()
  }
)

function prepositionBelowWideFigurePages(isFigure: boolean): PdfLayoutPage[] {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 9,
    fontName: 'Body',
    fontAscent: 0.75,
    fontDescent: -0.25,
    fontVertical: false,
    hasEOL,
    transform: [9, 0, 0, 9, x, y]
  })
  const size = { width: 612, height: 792, rotation: 0 }
  const axisLabel = row('Normalized response', 100, 660, 90)
  const printedAxis = {
    ...axisLabel,
    fontName: 'Figure',
    fontAscent: undefined,
    fontDescent: undefined,
    fontVertical: undefined
  }
  return [
    {
      ...size,
      page: 1,
      items: [
        row('The previous procedure recombined the samples at a steady rate', 320, 82, 250),
        row('and used a separate calibrated device, whose signal is fed', 320, 71, 249, false)
      ]
    },
    {
      ...size,
      page: 2,
      items: [
        printedAxis,
        row(
          isFigure
            ? 'Fig. 2. Comparison across all three records.'
            : 'A note printed above the next section.',
          48,
          535,
          503
        ),
        row('into a calibrated reference instrument that records all channels', 48, 503, 249),
        row('independently before comparing them with the reference signal.', 48, 492, 235)
      ]
    }
  ]
}

test.each([true, false])(
  'keeps a preposition after a page break with its preceding verb below a figure (%s)',
  (isFigure) => {
    const { units } = extractDocument({ pages: prepositionBelowWideFigurePages(isFigure) })
    const owner = units.find((unit) => unit.items.includes('1:1'))
    expect(owner?.source.includes('whose signal is fed into')).toBe(isFigure)
    expect(owner?.fragments).toHaveLength(isFigure ? 2 : 1)
    expect(units.find((unit) => unit.items.includes('2:1'))?.items).toEqual(['2:1'])
  }
)

test.each([false, true])(
  'keeps a missing object after a page break when a same-column caption precedes it (detached=%s)',
  (detached) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 9,
      fontName: 'Body',
      fontAscent: 0.75,
      fontDescent: -0.25,
      fontVertical: false,
      hasEOL,
      transform: [9, 0, 0, 9, x, y]
    })
    const size = { width: 612, height: 792, rotation: 0 }
    const { units } = extractDocument({
      pages: [
        {
          ...size,
          page: 1,
          items: [
            row('The second signal was measured twice during calibration.', 320, 71, 250),
            row(
              'The sample showed enough contrast for us to measure the signal from the',
              332,
              60,
              238,
              false
            )
          ]
        },
        {
          ...size,
          page: 2,
          items: [
            row('Fig. 3. Detected signal for the comparison.', detached ? 51 : 42, 520, 250),
            row('reference sensor on the first side of the chamber.', 42, 487, 250),
            row('Independent readings established the reference.', 42, 476, 250)
          ]
        }
      ]
    })
    const owner = units.find((unit) => unit.items.includes('1:1'))
    expect(owner?.fragments.map((fragment) => fragment.page)).toEqual(detached ? [1] : [1, 2])
    expect(owner?.source.includes('from the reference sensor')).toBe(!detached)
    expect(units.find((unit) => unit.items.includes('2:0'))?.items).toEqual(['2:0'])
  }
)

function centeredReferencePage(letterSpaced: boolean, centered: boolean): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    size = 9,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: size,
    transform: [size, 0, 0, size, x, y],
    fontName,
    fontAscent: 0.72,
    fontDescent: -0.23,
    fontVertical: false,
    hasEOL
  })
  const entries = letterSpaced
    ? [
        row('[Ad19]', 50, 680, 36, 'Body', 9, false),
        row('A. Adams. Notes on regular graphs, 2019.', 95, 680, 170),
        row('[Be20]', 50, 667, 37, 'Body', 9, false),
        row('B. Bell. An introduction to finite sets, 2020.', 95, 667, 177),
        row('[Ca21]', 50, 654, 37, 'Body', 9, false),
        row('C. Campbell. Tables of partitions, 2021.', 95, 654, 169)
      ]
    : [
        row('Adams, A., & Bell, B. 2019,', 50, 680, 199),
        row('Graph Studies, 27, 16', 59, 667, 100),
        row('Campbell, C., & Dunn, D. 2021, Series B, 95', 50, 654, 222),
        row('Edwards, E. F., & Foster, F. 2017,', 322, 680, 210),
        row('Journal of Mathematics, 38, 105', 331, 667, 130),
        row('Gray, G., & Hall, H. 2018, Computing, 92', 322, 654, 220)
      ]
  return {
    page: 1,
    width: 600,
    height: 800,
    rotation: 0,
    items: [
      letterSpaced
        ? row(
            'The preceding discussion establishes the result for these observations.',
            50,
            723,
            330
          )
        : row('4', 54, 723, 5, 'Heading', 10),
      row(
        letterSpaced ? 'R e f e r e n c e s' : 'REFERENCES',
        centered ? 270.35 : 367,
        698,
        60,
        'Heading',
        10
      ),
      ...entries
    ]
  }
}

test.each([true, false])(
  'preserves the left bibliography under a centered heading (%s)',
  (letterSpaced) => {
    const read = (centered: boolean) =>
      extractDocument({ pages: [centeredReferencePage(letterSpaced, centered)] })
    const { units } = read(true)
    const owner = units.find((u) => u.items.includes(letterSpaced ? '1:3' : '1:2'))
    expect(owner).toMatchObject({ sourceOnly: true, preserve: 'reference' })
    if (letterSpaced) expect(units.find((u) => u.items.includes('1:0'))?.sourceOnly).toBeUndefined()
    const offCenter = read(false).units.find((u) => u.items.includes(letterSpaced ? '1:3' : '1:2'))
    expect(offCenter?.sourceOnly).toBeUndefined()
  }
)

function dependentNounBelowFigurePage(completeCaption: boolean): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width = 250,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 9,
    fontName: 'Body',
    fontAscent: 0.75,
    fontDescent: -0.25,
    fontVertical: false,
    hasEOL,
    transform: [9, 0, 0, 9, x, y]
  })
  return {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      row('The model was evaluated against measurements on all three surfaces.', 42, 88),
      row(
        'After accounting for the instrument response, there is a clear spatial',
        42,
        77,
        250,
        false
      ),
      row(
        completeCaption
          ? 'Fig. 2. Reference pattern for all test conditions.'
          : 'Section 2. Reference pattern for all test conditions.',
        315,
        660,
        248
      ),
      row('dependence of the measured response that appears in all three runs.', 315, 636),
      row('The result is strongest near the edge and weak near the center.', 315, 625),
      row('Changing the sampling rate produces the same effect.', 315, 614, 197)
    ]
  }
}

test.each([true, false])(
  'continues a noun phrase across columns below an independent figure caption (%s)',
  (completeCaption) => {
    const { units } = extractDocument({ pages: [dependentNounBelowFigurePage(completeCaption)] })
    const owner = units.find((unit) => unit.items.includes('1:1'))
    expect(owner?.source.includes('clear spatial dependence of the measured response')).toBe(
      completeCaption
    )
    expect(owner?.fragments).toHaveLength(completeCaption ? 2 : 1)
    expect(units.find((unit) => unit.items.includes('1:2'))?.items).toEqual(['1:2'])
    expect(!!owner?.items.includes('1:3')).toBe(completeCaption)
  }
)

function constrainedInnerProductPage(aligned: boolean): PdfLayoutPage {
  const glyph = (
    str: string,
    x: number,
    width: number,
    fontName = 'Variable',
    height = 9,
    y = 200
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height,
    transform: [height, 0, 0, height, x, y],
    fontName,
    fontAscent: 0.74,
    fontDescent: -0.23,
    fontVertical: false,
    hasEOL: false
  })
  const end: PdfLayoutTextItem = { ...glyph('', 0, 0, '', 0, 0), hasEOL: true }
  return {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      glyph('(6)', aligned ? 225 : 228, 15, 'Number', 9, 350),
      glyph('⟨', 103, 3.6, 'Symbol', 9.3),
      glyph('b', 107, 4),
      glyph('∗', 111, 3.6, 'Symbol', 7.3, 203.7),
      end,
      glyph('j', 111, 3.9, 'Variable', 7, 197.8),
      glyph('d', 115.6, 3.65),
      glyph('k', 119.45, 5.45, 'Variable', 7, 198.65),
      glyph('⟩', 125.6, 3.6, 'Symbol', 9.3),
      glyph('=', 132, 7.3, 'Operator', 9.3),
      glyph('1', 142, 4.5, 'Body'),
      glyph('(', 154, 3.6, 'Operator', 9.3),
      glyph('|', 157.8, 2.6, 'Symbol', 9.3),
      glyph('j', 160.6, 5),
      glyph('|', 165.8, 2.6, 'Symbol', 9.3),
      glyph(',', 168.5, 2.2, 'Body'),
      glyph('|', 172.4, 2.6, 'Symbol', 9.3),
      glyph('k', 175.2, 7),
      glyph('| ≤', 182.4, 12.6, 'Symbol', 9.3),
      glyph('M', 198, 7),
      glyph(')', 205.5, 3.6, 'Operator', 9.3),
      glyph(',', 211.7, 2.2, 'Body'),
      glyph('(7)', 225, 15, 'Number'),
      end
    ]
  }
}

test.each([true, false])(
  'preserves a numbered inner product with a bounded index interval (%s)',
  (alignedNumber) => {
    const { units } = extractDocument({ pages: [constrainedInnerProductPage(alignedNumber)] })
    const equation = units.find((unit) => unit.source.startsWith('⟨'))
    expect(equation?.source).toBe('⟨b∗jdk⟩ = 1 (|j|, |k| ≤ M) , (7)')
    expect(equation?.sourceOnly === true).toBe(alignedNumber)
    expect(equation?.preserve).toBe(alignedNumber ? 'formula' : undefined)
  }
)

function numberedQuotationPage(shape: string): PdfLayoutPage {
  const row = (str: string, x: number, y: number, width: number): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 12,
    transform: [12, 0, 0, 12, x, y],
    fontName: 'Body',
    fontAscent: 0.72,
    fontDescent: -0.23,
    fontVertical: false,
    hasEOL: true
  })
  const closed = shape === 'closed'
  const next = shape === 'nonconsecutive' ? 3 : 2
  return {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      row(
        closed
          ? '1. “Research groups reported their findings in the next session.”'
          : '1. “Research groups reported their findings at the end of the first',
        86,
        670,
        454
      ),
      row(
        closed
          ? 'new reports followed after the participants returned to their work.'
          : 'session and repeated the measurements the following day.” (Example 2021)',
        101,
        654,
        378
      ),
      row(
        `${next}. “A separate team examined the differences within the full sample.”`,
        86,
        628,
        454
      )
    ]
  }
}

test.each(['continued', 'closed', 'nonconsecutive'])(
  'joins a native hanging quotation only inside a consecutive quoted list (%s)',
  (shape) => {
    const { units } = extractDocument({ pages: [numberedQuotationPage(shape)] })
    const first = units.find((unit) => unit.items.includes('1:0'))
    expect(first?.items).toEqual(shape === 'continued' ? ['1:0', '1:1'] : ['1:0'])
    expect(units.find((unit) => unit.items.includes('1:2'))?.items).toEqual(['1:2'])
  }
)
function fullRowWordBelowFigurePage(witness: boolean): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width = 250,
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 9,
    fontName: 'Body',
    hasEOL,
    fontAscent: 0.75,
    fontDescent: -0.25,
    fontVertical: false,
    transform: [9, 0, 0, 9, x, y]
  })
  return {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      row(
        witness
          ? 'The calibration finished before the independent measurements began.'
          : 'The adjustment finished before the independent measurements began.',
        42,
        200
      ),
      row('Geometry was measured at every location across three separate runs.', 42, 95),
      row('Averaging could obscure the small changes that were found in the data', 42, 84),
      row(
        'and the following experiment checked both the baseline and the calibra-',
        42,
        73,
        250,
        false
      ),
      row('Fig. 2. Distribution of the measured response across all conditions.', 315, 638, 249),
      row('tion reading for reference. The first run showed a substantial change.', 315, 614),
      row('The second run was stable and the third run followed the same trend.', 315, 603),
      row('Repeated measurements ruled out the sampling interval.', 315, 592, 210)
    ]
  }
}

test.each([true, false])(
  'continues a broken body word across columns below a figure only when the full word is witnessed (%s)',
  (witness) => {
    const { units } = extractDocument({ pages: [fullRowWordBelowFigurePage(witness)] })
    const owner = units.find((u) => u.items.includes('1:3'))
    expect(owner?.source.includes('baseline and the calibration reading')).toBe(witness)
    expect(owner?.fragments).toHaveLength(witness ? 2 : 1)
    expect(units.find((unit) => unit.items.includes('1:4'))?.items).toEqual(['1:4'])
  }
)

function terminalBulletWordPage(witness: boolean): PdfLayoutPage {
  const row = (str: string, x: number, y: number, width: number): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 12,
    transform: [12, 0, 0, 12, x, y],
    fontName: 'Body',
    fontAscent: 0.72,
    fontDescent: -0.24,
    fontVertical: false,
    hasEOL: true
  })
  return {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      row(
        witness
          ? 'The calibration curve was measured independently.'
          : 'The reference curve was measured independently.',
        49,
        649,
        245
      ),
      row('• Record the detector output and check the calibra-', 66, 626, 229),
      row('tion curve.', 74, 611, 47),
      row('• Report the detector output before the reference was set.', 66, 595, 229),
      row('Review the notes before publishing the final values.', 49, 558, 245)
    ]
  }
}

test.each([true, false])(
  'joins a short bullet ending at a witnessed line-breaking hyphen (%s)',
  (witness) => {
    const { units } = extractDocument({ pages: [terminalBulletWordPage(witness)] })
    const bullet = units.find((unit) => unit.items.includes('1:1'))
    expect(bullet?.source.includes('the calibration curve.')).toBe(witness)
    expect(bullet?.items).toEqual(witness ? ['1:1', '1:2'] : ['1:1'])
    expect(units.find((unit) => unit.items.includes('1:3'))?.items).toEqual(['1:3'])
  }
)
test.each([true, false])(
  'protects the bibliography below a caption when the full references corroborate the records (%s)',
  (matching) => {
    const pages = compactDecimalBibliographyPages()
    const [compact, detailed] = pages
    const firstRight = compact.items.findIndex((item) => item.str === '3.')
    for (const glyph of compact.items.slice(firstRight)) glyph.transform[5] -= 170
    const caption = {
      ...compact.items[0],
      str: 'Fig. 1. Summary of all observed results.',
      width: 230,
      transform: [10, 0, 0, 10, 316, 580] as PdfLayoutTextItem['transform']
    }
    compact.items.splice(firstRight, 0, caption)
    const [title, example] = detailed.items
    title.str = 'FULL REFERENCES'
    detailed.items = [
      title,
      ...Array.from({ length: 5 }, (_, n) => {
        const y = 716 - n * 10
        return [
          {
            ...example,
            str: String(n + 1) + '.',
            width: 8,
            hasEOL: false,
            transform: [8, 0, 0, 8, 47, y] as PdfLayoutTextItem['transform']
          },
          {
            ...example,
            str: `J. Vale, “Expanded method,” Journal of Sample Forms, ${n + 11}, ${n + 71} (${!matching && n === 2 ? 2008 : 2007}).`,
            width: 230,
            transform: [8, 0, 0, 8, 65, y] as PdfLayoutTextItem['transform']
          }
        ]
      }).flat()
    ]
    const { units } = extractDocument({ pages, pageCount: 2 })
    const owner = units.find((unit) => unit.items.includes(`1:${firstRight + 1}`))
    expect(owner?.sourceOnly === true).toBe(matching)
    expect(units.find((unit) => unit.items.includes(`1:${firstRight}`))?.sourceOnly).toBeUndefined()
  }
)

function repeatedPanelVariablePage(): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body'
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 9,
    transform: [9, 0, 0, 9, x, y],
    fontName,
    fontAscent: 0.7,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL: true
  })
  return {
    page: 1,
    width: 500,
    height: 600,
    rotation: 0,
    items: [
      row('An independent preceding paragraph.', 50, 400, 230),
      row('m', 70, 300, 5, 'Diagram'),
      row('n', 80, 270, 5, 'Diagram'),
      row('m', 200, 300, 5, 'Diagram'),
      row('n', 210, 270, 5, 'Diagram'),
      row('m', 330, 300, 5, 'Diagram'),
      row('n', 340, 270, 5, 'Diagram'),
      { ...row('Figure 1:', 50, 200, 39, 'Caption'), hasEOL: false },
      { ...row('From left to right:', 95, 200, 78, 'Caption'), hasEOL: false },
      { ...row('the marked vertex', 179, 200, 80, 'Caption'), hasEOL: false },
      { ...row('m', 264, 200, 5, 'Diagram'), hasEOL: false },
      row('in three drawings.', 275, 200, 100, 'Caption'),
      row('This is an independent following paragraph.', 50, 140, 300)
    ]
  }
}

test.each(['matching panels', 'irregular spacing', 'different caption font'])(
  'preserves repeated figure variables only with native spacing and a caption witness (%s)',
  (shape) => {
    const page = repeatedPanelVariablePage()
    if (shape === 'irregular spacing') page.items[6].transform[4] += 8
    if (shape === 'different caption font') page.items[10].fontName = 'Other'
    const { units } = extractDocument({ pages: [page] })
    const variables = units.filter((u) => u.preserve === 'formula')
    expect(variables).toHaveLength(shape === 'matching panels' ? 6 : 0)
    expect(variables.every((u) => u.sourceOnly && /^[mn]$/u.test(u.source))).toBe(true)
    expect(units.find((u) => u.source.startsWith('Figure 1:'))?.sourceOnly).toBeUndefined()
  }
)

test.each([
  ['alternate heading', true],
  ['alternate heading', false],
  ['full-title heading', true],
  ['full-title heading', false]
] as const)(
  'protects the missing compact bibliography records when the expanded list agrees (%s, %s)',
  (heading, matching) => {
    const pages = compactDecimalBibliographyPages()
    const [compact, detailed] = pages
    const firstRight = compact.items.findIndex((item) => item.str === '3.')
    if (heading === 'full-title heading') {
      detailed.items[0].str = 'FULL REFERENCES'
      compact.items[firstRight + 2].str = 'A73 (2007).'
    }
    const firstAuthor = compact.items[firstRight + 1]
    firstAuthor.str = firstAuthor.str.replace('J. Vale', 'Jo Vale')
    const copyAt = (glyph: PdfLayoutTextItem, str: string, y: number): PdfLayoutTextItem => ({
      ...glyph,
      str,
      transform: [...glyph.transform.slice(0, 5), y] as PdfLayoutTextItem['transform']
    })
    compact.items.push(copyAt(compact.items[firstRight], '6.', 80))
    compact.items.push(copyAt(firstAuthor, 'J. Vale, Journal of Sample Forms, 16, 76 (2007).', 80))
    const marker = detailed.items[3]
    marker.str = marker.str.replace('J. Vale', matching ? 'Jo Vale' : 'Mo Vale')
    detailed.items.push(
      copyAt(marker, '4. J. Vale, Additional cases, Journal of Sample Forms, 14, 74 (2007).', 686)
    )
    detailed.items.push(
      copyAt(marker, '5. J. Vale, Notes and comments, Journal of Sample Forms, 15, 75 (2007).', 676)
    )
    const { units } = extractDocument({ pages, pageCount: 2 })
    const owner = units.find((unit) => unit.items.includes(`1:${firstRight}`))
    expect(owner?.sourceOnly === true).toBe(matching)
    expect(
      units.find((unit) => unit.items.includes(`1:${compact.items.length - 2}`))?.preserve
    ).toBe('reference')
  }
)

function numberedVocabularyKeywordPage(onRail: boolean): PdfLayoutPage {
  const row = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 12,
    fontName,
    fontAscent: 0.72,
    fontDescent: -0.22,
    fontVertical: false,
    hasEOL,
    transform: [12, 0, 0, 12, x, y]
  })
  return {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      row('Keywords:', 85, 488, 52, 'Label', false),
      row('Soil data (1001), Field survey (1002), Open', 140, 488, 374),
      row(
        'source software (1003), Data standards (1004)',
        onRail ? 140 : 152,
        473,
        258,
        'Body',
        false
      ),
      row('A separate paragraph describes how the observations were collected.', 85, 440, 416)
    ]
  }
}

test.each([true, false])(
  'keeps a controlled vocabulary keyword on its native continuation rail (%s)',
  (onRail) => {
    const { units } = extractDocument({ pages: [numberedVocabularyKeywordPage(onRail)] })
    const keywords = units.find((unit) => unit.items.includes('1:0'))
    expect(keywords?.items).toEqual(onRail ? ['1:0', '1:1', '1:2'] : ['1:0', '1:1'])
    expect(keywords?.source.includes('Open source software (1003)')).toBe(onRail)
    expect(units.find((unit) => unit.items.includes('1:3'))?.items).toEqual(['1:3'])
  }
)

function measuredWordAcrossColumnsPage(aligned: boolean): PdfLayoutPage {
  const line = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = true
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 12,
    transform: [12, 0, 0, 12, x, y],
    fontName,
    fontAscent: 0.72,
    fontDescent: -0.22,
    fontVertical: false,
    hasEOL
  })
  return {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      line('The first radial profile was recorded using the same reference image.', 51, 211, 241),
      line('The measurement was based on the dimensions of the input image', 51, 120, 241),
      line('and the edges of its two marked circles. The inner circle has a', 51, 105, 241),
      line(
        'radius of 32, while the outer circle represents a radius of',
        51,
        90,
        241,
        'Body',
        false
      ),
      line('', 0, 0, 0, 'Body', false),
      line('96', 51, 75, 15, 'Measurement', false),
      line('. These values were extracted from the radial pro-', 66, 75, 226),
      line('file, and form the reference limits for the chosen comparison', 320, 715, 241),
      line('of the two images.', 320, aligned ? 700 : 689, 76),
      line('A separate paragraph describes the accuracy of these instruments.', 329, 668, 232)
    ]
  }
}

test.each([true, false])(
  'joins a witnessed measurement word across aligned body columns (%s)',
  (aligned) => {
    const { units } = extractDocument({ pages: [measuredWordAcrossColumnsPage(aligned)] })
    const measurement = units.find((unit) => unit.items.includes('1:5'))
    expect(measurement?.source.includes('radial profile,')).toBe(aligned)
    expect(measurement?.fragments).toHaveLength(aligned ? 2 : 1)
    expect(measurement?.items).not.toContain('1:3')
  }
)

test.each([true, false])(
  'joins a wrapped DOI when its intact native copy agrees (%s)',
  (matching) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 8,
      fontName = 'Body'
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName,
      fontAscent: 0.76,
      fontDescent: -0.22,
      fontVertical: false,
      hasEOL: true
    })
    const page: PdfLayoutPage = {
      page: 1,
      width: 612,
      height: 792,
      rotation: 0,
      items: [
        row('The imprint is shown separately.', 53, 300, 182),
        row(
          matching
            ? 'https://doi.org/10.0000/example.note'
            : 'https://doi.org/10.0000/example.other',
          53,
          290,
          130
        ),
        row('Suggested Citation:', 318, 449, 91, 8, 'Bold'),
        row('A research note on carefully observed geometric patterns.', 318, 439, 239),
        row('The work describes the full sampling method and its range.', 318, 429, 239),
        row('Published in the annual proceedings, 2 pages. https://doi.', 318, 419, 240),
        row('org/10.0000/example.note', 318, 409, 95),
        row('This independent body paragraph follows the reference.', 318, 375, 240, 11)
      ]
    }
    const { units } = extractDocument({ pages: [page] })
    const citation = units.find((unit) => unit.items.includes('1:2'))
    expect(citation?.items).toEqual(['1:2', '1:3', '1:4', '1:5', '1:6'])
    expect(
      citation?.source.endsWith(
        matching ? 'https://doi.org/10.0000/example.note' : 'https://doi. org/10.0000/example.note'
      )
    ).toBe(true)
  }
)

test.each([true, false])(
  'joins a cited comparison object on its native text rail (%s)',
  (aligned) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      hasEOL = false,
      fontName = 'Body'
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 10,
      transform: [10, 0, 0, 10, x, y],
      fontName,
      fontVertical: false,
      fontAscent: 0.75,
      fontDescent: -0.25,
      hasEOL
    })
    const rail = aligned ? 51 : 60
    const page: PdfLayoutPage = {
      page: 1,
      width: 612,
      height: 792,
      rotation: 0,
      items: [
        row(
          'An earlier paragraph explains how the field measurements were collected and compared',
          51,
          207.5,
          511,
          true
        ),
        row(
          'and what the observers looked for during the initial series of test measurements',
          51,
          195,
          511,
          true
        ),
        row('(e.g.', 51, 182.5, 19),
        row('Ames et al.,', 77, 182.5, 55),
        row('in prep.', 136, 182.5, 34, false, 'Italic'),
        row(').', 170, 182.5, 7),
        row(
          'The nearest station offers a convenient reference for the new series of',
          184,
          182.5,
          378,
          true
        ),
        row(
          'measurements, with the second observatory being at essentially the same distance as',
          51,
          170,
          511,
          true
        ),
        row('Riverton (', rail, 157.5, 43),
        row('Corin et al. 2007', rail + 43, 157.5, 79),
        row(').', rail + 122, 157.5, 7),
        { ...row('', 0, 0, 0, true), height: 0, transform: [0, 0, 0, 0, 0, 0] },
        row(
          'A separate paragraph describes the remaining limitations and observations.',
          60,
          145,
          502,
          true
        )
      ]
    }
    const { units } = extractDocument({ pages: [page], pageCount: 1 })
    const clause = units.find((unit) => unit.items.includes('1:7'))
    const name = units.find((unit) => unit.items.includes('1:8'))
    expect(clause?.source.endsWith('as Riverton (Corin et al. 2007).')).toBe(aligned)
    expect(name?.preserve).toBe(aligned ? undefined : 'formula')
    if (aligned) {
      expect(name).toBe(clause)
      expect(clause?.items.slice(-3)).toEqual(['1:8', '1:9', '1:10'])
      expect(clause?.fragments).toHaveLength(2)
    }
    expect(units.find((unit) => unit.items.includes('1:2'))?.preserve).toBe('formula')
    expect(units.find((unit) => unit.items.includes('1:12'))?.items).toEqual(['1:12'])
  }
)

const articleTypeMarginVariants = [
  'empty marker',
  'inset figure run',
  'edge figure run',
  'paired panel tags',
  'isolated panel tag',
  'shifted folio'
]
test.each(articleTypeMarginVariants)(
  'preserves a repeated article-type label with its verified folio rail (%s)',
  (variant) => {
    const matching = ['empty marker', 'inset figure run', 'paired panel tags'].includes(variant)
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 7,
      fontName = 'Header',
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName,
      fontAscent: 0.71,
      fontDescent: -0.21,
      fontVertical: false,
      hasEOL
    })
    const pages: PdfLayoutPage[] = [1, 2, 3, 4].map((page) => {
      const left = page % 2 ? 54 : 48
      const folio = left + 504 + (variant === 'shifted folio' && page % 2 === 0 ? 2 : 0)
      return {
        page,
        width: 612,
        height: 792,
        rotation: 0,
        items: [
          row('Letter', left, 761, 19),
          { ...row(' ', left + 19, 761, folio - left - 19), height: 0 },
          row(String(page), folio, 761, 4),
          ...(page === 2 && variant.endsWith('figure run')
            ? [row('Probe', variant === 'inset figure run' ? 225 : left + 4, 661, 20, 6, 'Diagram')]
            : page === 2 && variant.includes('panel tag')
              ? [
                  row('(b)', left + 10, 731, 10, 9, 'Diagram'),
                  ...(variant === 'paired panel tags'
                    ? [row('(c)', left + 110, 731, 10, 9, 'Diagram')]
                    : [])
                ]
              : [{ ...row('', 0, 0, 0, 0), hasEOL: true }]),
          row(
            'This paragraph contains measurements collected in several different regions.',
            left,
            734,
            240,
            10,
            'Body',
            true
          ),
          row(
            'The analysis helps to explain variation among the recorded patterns.',
            left,
            722,
            240,
            10,
            'Body',
            true
          ),
          row(
            'The samples were collected independently and inspected for defects.',
            left,
            710,
            240,
            10,
            'Body',
            true
          )
        ]
      }
    })
    const { units } = extractDocument({ pages })
    const labels = units.filter((unit) => unit.source === 'Letter')
    expect(labels.map((unit) => unit.items)).toEqual(
      ['1:0', '2:0', '3:0', '4:0'].map((key) => [key])
    )
    expect(labels.map((unit) => Boolean(unit.sourceOnly))).toEqual(Array(4).fill(matching))
    expect(
      units
        .filter((unit) => unit.source.startsWith('This paragraph'))
        .every((unit) => !unit.sourceOnly)
    ).toBe(true)
  }
)

test.each([false, true])(
  'keeps determinant fragments with matching native rails (shifted=%s)',
  (shifted) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 10,
      fontName = 'Body',
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      fontName,
      fontVertical: false,
      hasEOL,
      transform: [height, 0, 0, height, x, y],
      fontAscent: fontName === 'Rail' ? 0.04 : 0.7,
      fontDescent: fontName === 'Rail' ? -2.9 : -0.2
    })
    const rail = (x: number, y: number) =>
      Array.from({ length: 9 }, (_, n) => item('∣', x, y - n * 6, 3.3, 10, 'Rail', n < 8))
    const row = (y: number, n: number) => [
      item('2', 216, y, 5),
      item('α', 233, y, 6, 10, 'Math'),
      item(String(n), 239, y - 1.5, 3, 7, 'Index'),
      item('· · ·', 259, y, 11),
      item('β', 289, y, 6, 10, 'Math'),
      item(String(n), 295, y - 1.5, 3, 7, 'Index', true)
    ]
    const items = [
      item('The expansion uses this array.', 145, 610, 200, 10, 'Body', true),
      ...rail(212, 588),
      ...row(580, 1),
      ...row(565, 2),
      ...row(540, 3),
      ...rail(330, shifted ? 586 : 588),
      item('The terms have independent coefficients.', 145, 510, 200, 10, 'Body', true)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    for (const source of ['∣2', '· · ·']) {
      const owner = units.find((unit) => unit.source === source)
      expect(owner).toBeDefined()
      expect(owner?.preserve).toBe(shifted ? undefined : 'formula')
      expect(owner?.sourceOnly).toBe(shifted ? undefined : true)
    }
    expect(
      units.filter((unit) => unit.source.startsWith('The ')).map((unit) => unit.sourceOnly)
    ).toEqual([undefined, undefined])
  }
)

test.each(['aligned', 'open citation', 'offset citation'] as const)(
  'joins a wrapped word and two native author-date citations only with complete evidence (%s)',
  (shape) => {
    const row = (
      str: string,
      y: number,
      width: number,
      x = 54,
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 9,
      transform: [9, 0, 0, 9, x, y],
      fontName: 'Body',
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL
    })
    const items = [
      row('The survey collected samples throughout the winter.', 470, 225),
      row('We compare readings from stations near the northern coast.', 440, 231, 64),
      row('The central station recorded less noise, so we used the sam-', 429, 241),
      row('ples [Jo et al', 418, 46, 54, false),
      row(' ', 418, 0.002, 100, false),
      row('.', 418, 2, 100.002, false),
      row(' ', 418, 2, 102.002, false),
      row('2030] from the last survey and the western station [Reed et al', 418, 188, 104, false),
      row('.', 418, 2, 292),
      row(
        shape === 'open citation'
          ? '2031 following the northern field instrument review.'
          : '2031] following the northern field instrument review.',
        407,
        240,
        shape === 'offset citation' ? 59 : 54
      ),
      row('Both sources used the same calibration throughout the study.', 396, 237),
      row('The later checks were carried out on separate equipment.', 385, 181)
    ]
    for (const index of [4, 6]) items[index].height = 0
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    const lead = units.find((unit) => unit.items.includes('1:2'))
    const suffix = units.find((unit) => unit.items.includes('1:3'))
    if (shape === 'aligned') {
      expect(suffix).toBe(lead)
      expect(lead?.sourceOnly).toBeUndefined()
      expect(lead?.source).toContain(
        'samples [Jo et al. 2030] from the last survey and the western station [Reed et al. 2031]'
      )
      expect(lead?.items).toContain('1:9')
    } else {
      expect(suffix).not.toBe(lead)
      expect(lead?.source).toMatch(/\bsam-$/u)
    }
    const claims = units.flatMap((unit) => unit.items)
    expect(new Set(claims).size).toBe(claims.length)
  }
)

test.each([true, false])(
  'joins a split word before native author-date citations (%s)',
  (aligned) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 10,
      transform: [10, 0, 0, 10, x, y],
      fontName: 'Body',
      fontVertical: false,
      fontAscent: 0.75,
      fontDescent: -0.25,
      hasEOL
    })
    const offset = aligned ? 0 : 2
    const page: PdfLayoutPage = {
      page: 1,
      width: 612,
      height: 792,
      rotation: 0,
      items: [
        row('Several time series reveal persistent oscillations.', 320, 450, 241),
        row('Distinct sampling intervals introduce mild changes', 320, 437.5, 241),
        row('in the measured signals across the observation window.', 320, 425, 241),
        row('Some of these patterns could give rise to symmetric multi-', 320, 412.5, 241),
        row('plets (', 320 + offset, 400, 25, false),
        row('Naylor et al. 2008', 345 + offset, 400, 76, false),
        row(') or structured peaks (', 421 + offset, 400, 93, false),
        row('Baker et al.', 514 + offset, 400, 47),
        row('2011', 320, 387.5, 20, false),
        row(') in the spectrum.', 340, 387.5, 76),
        row('Additional Notes', 381, 337.5, 110)
      ]
    }
    const { units } = extractDocument({ pages: [page], pageCount: 1 })
    const lead = units.find((unit) => unit.items.includes('1:3'))
    const suffix = units.find((unit) => unit.items.includes('1:4'))
    expect(lead?.source.includes('multiplets (Naylor et al. 2008)')).toBe(aligned)
    expect(suffix?.preserve).toBe(aligned ? undefined : 'formula')
    if (aligned) {
      expect(suffix).toBe(lead)
      expect(lead?.items.slice(-6)).toEqual(['1:4', '1:5', '1:6', '1:7', '1:8', '1:9'])
      expect(lead?.fragments).toHaveLength(2)
    }
    expect(units.find((unit) => unit.items.includes('1:10'))?.items).toEqual(['1:10'])
  }
)

test.each([true, false])(
  'preserves the other column of a closed numbered bibliography (%s)',
  (continuous) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 8,
      fontName = 'References',
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      fontName,
      hasEOL,
      fontVertical: false,
      fontAscent: 0.7,
      fontDescent: -0.2,
      transform: [height, 0, 0, height, x, y]
    })
    const entry = (number: number, x: number, y: number): PdfLayoutTextItem[] => {
      const label = number === 7 && !continuous ? 8 : number
      const authorX = x + (number < 10 ? 7.4 : 11)
      return [
        item(label + '.', x, y, number < 10 ? 5.7 : 9.4),
        item('J.', authorX, y, 5),
        item('Vale, “Notes on the sampled field,”', authorX + 6, y, 113),
        item('Journal of Geometry 12, 193 (2012).', x + 11, y - 10, 130)
      ]
    }
    const page: PdfLayoutPage = {
      page: 1,
      width: 450,
      height: 198,
      rotation: 0,
      items: [
        item(
          'This article discusses measurements of the sampled field.',
          48,
          172,
          166,
          11,
          'Body',
          true
        ),
        item('References', 48, 100, 45, 11, 'Label', true),
        ...[1, 2, 3, 4].flatMap((number) => entry(number, 55, 88 - (number - 1) * 20)),
        ...[5, 6, 7, 8, 9, 10, 11].flatMap((number) => entry(number, 249, 184 - (number - 5) * 20))
      ]
    }
    const { units } = extractDocument({ pages: [page], pageCount: 1 })
    const first = units.find((unit) => unit.source.startsWith('5. '))
    expect(first?.items).toEqual(['1:18', '1:19', '1:20'])
    expect(first?.preserve).toBe(continuous ? 'reference' : undefined)
    expect(units.find((unit) => unit.source.startsWith('11. '))?.preserve).toBe('reference')
    expect(
      units.find((unit) => unit.source.startsWith('This article '))?.sourceOnly
    ).toBeUndefined()
  }
)

function namedEquationSeamPage(repeatName: boolean): PdfLayoutPage {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    height = 10,
    font = 'Body',
    hasEOL = false
  ): PdfLayoutPage['items'][number] => ({
    str,
    width,
    height,
    dir: 'ltr',
    fontName: font,
    fontAscent: 0.68,
    fontDescent: -0.21,
    fontVertical: false,
    hasEOL,
    transform: [height, 0, 0, height, x, y]
  })
  const items = [
    item(
      repeatName
        ? 'This local relation gives the Bernal equation:'
        : 'This local relation gives a boundary equation:',
      120,
      331.2,
      176
    ),
    item('Next consider a discrete difference', 120, 319.2, 152),
    item('and write the result as a function where', 120, 307.3, 122.3),
    item('q', 247.3, 307.3, 4.8, 10, 'Italic'),
    item('is differentiated with respect to each of', 256.9, 307.3, 202.7),
    item('H', 464.3, 307.3, 6.4, 10, 'Italic'),
    item(':', 472.1, 307.3, 2.8),
    item(')', 215.9, 298.6, 3.1, 7, 'Bracket'),
    item('′', 190.3, 292.3, 2.2, 5, 'Prime'),
    item('−', 196.1, 290.3, 6.2, 7, 'Minus'),
    item('H', 202.3, 290.3, 5.1, 7, 'Small'),
    item('q', 211.6, 290.3, 4.5, 7, 'Small'),
    item(')', 216.1, 290.3, 3.1, 7, 'Bracket'),
    item('.', 220.4, 293.8, 2.8, 10, 'Italic'),
    item('These relations can also be expressed as a Ber-', 226.7, 293.8, 248.2, 10, 'Body', true),
    item('nal equation', 120, 279.6, 55.6),
    item('∮', 180.7, 287.5, 4.7, 10, 'Integral')
  ]
  return { page: 1, width: 612, height: 792, rotation: 0, items }
}

test.each([true, false])(
  'rejoins a named equation only with its complete native witness (%s)',
  (repeatName) => {
    const { units } = extractDocument({ pages: [namedEquationSeamPage(repeatName)] })
    const head = units.find((unit) => unit.source.startsWith('These relations'))
    expect(head?.source).toBe(
      repeatName
        ? 'These relations can also be expressed as a Bernal equation'
        : 'These relations can also be expressed as a Ber-'
    )
    expect(head?.fragments).toHaveLength(repeatName ? 2 : 1)
    const formula = units.find((unit) => unit.source.includes('∮'))
    expect(formula?.preserve).toBe('formula')
    expect(formula?.sourceOnly).toBe(true)
  }
)

test.each([true, false])(
  'keeps a terminal centered bibliography with split author-year rows (%s)',
  (aligned) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 9,
      fontName = 'References',
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName,
      hasEOL,
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false
    })
    const items = [
      item(
        'The final paragraph describes independent measurements in each test site.',
        50,
        670,
        420,
        10,
        'Body'
      ),
      item('REFERENCES', 272, 608, 68, 10, 'Heading'),
      item('Arden, R., Burke, T., &', 50, 589, 110),
      item('Voss, D. 2020, Journal of Examples, 4, 24,', 59, 576, 170),
      item('doi: 10.0000/sample-a', 59, 563, 114),
      item('Baker, C. D., & Vale, G. ', 50, 550, 120, 9, 'References', false),
      item('A. 2016, Example Review, 12, 45,', 170, aligned ? 550 : 548, 119),
      item('doi: 10.0000/sample-b', 59, 537, 114),
      item('Mora, I. E., Ellis, A., P´', 50, 524, 139, 9, 'References', false),
      item('al, I., et al. 2020,', 185, 524, 73),
      item('Example Notes, 4, 22, doi: 10.0000/sample-c', 59, 511, 190),
      item('Stone, J., Vale, G., et al. 2021, Journal of Examples, 5,', 320, 589, 238),
      item('32, doi: 10.0000/sample-d', 329, 572, 142),
      item('Zale, S., Burke, H., & Cora, D. 2006, Review Series, 3,', 320, 551, 228),
      item('40, doi: 10.0000/sample-e', 329, 534, 136)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    for (const key of ['1:2', '1:7', '1:10']) {
      const owner = units.find((unit) => unit.items.includes(key))
      expect(owner).toBeDefined()
      expect(owner?.sourceOnly).toBe(aligned ? true : undefined)
      expect(owner?.preserve).toBe(aligned ? 'reference' : undefined)
    }
    expect(units.find((unit) => unit.items.includes('1:0'))?.sourceOnly).toBeUndefined()
  }
)

test.each([true, false])(
  'preserves the first lane of a centered bibliography in native column order (%s)',
  (closed) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 9,
      fontName = 'References',
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName,
      hasEOL,
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false
    })
    const items = [
      item(
        'The method compares each site to a nearby control selected in advance.',
        60,
        527,
        501,
        10,
        'Body'
      ),
      item(
        'Every measurement was collected during the same period and checked for drift.',
        50,
        514.5,
        511,
        10,
        'Body'
      ),
      item(
        'These results support the final estimate over the full observation period.',
        50,
        502,
        503,
        10,
        'Body'
      ),
      item(
        'All data were independently reviewed in the same final assessment.',
        50,
        489.5,
        457,
        10,
        'Body'
      ),
      item('REFERENCES', 272, 457, 68, 10, 'Body', false),
      item('Arden, R., Burke, T., &', 50, 438, 200),
      item('Voss, D. 2020, Example Review, 4, 24,', 59, 422, 153),
      item('doi: 10.0000/example-a', 59, 406, 127),
      item('Baker, C. D., & Vale, G. 2016, Examples, 12, 45,', 50, 386, 180),
      item('doi: 10.0000/example-b', 59, 370, 125),
      item('Mora, I. E., Ellis, A., V., et al. 2020,', 50, 350, 206),
      item(
        closed
          ? 'Example Notes, 4, 22, doi: 10.0000/example-c'
          : 'Measurements considered independently.',
        59,
        334,
        190
      ),
      ...['Stone', 'Taren', 'Vale', 'Zale'].flatMap((name, index) => [
        item(`${name}, J., Hale, S., et al. 2021, Example Review, 5,`, 320, 438 - index * 26, 238),
        item(`32, doi: 10.0000/example-${index + 1}`, 329, 425 - index * 26, 142)
      ])
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    for (const key of ['1:5', '1:8', '1:11']) {
      const owner = units.find((unit) => unit.items.includes(key))
      expect(owner).toBeDefined()
      expect(owner?.sourceOnly).toBe(closed ? true : undefined)
      expect(owner?.preserve).toBe(closed ? 'reference' : undefined)
    }
    expect(units.find((unit) => unit.items.includes('1:0'))?.sourceOnly).toBeUndefined()
  }
)

test.each([true, false])(
  'preserves an entire merged terminal bibliography with a matching folio (%s)',
  (alignedFolio) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'body',
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 11,
      transform: [11, 0, 0, 11, x, y],
      fontName,
      hasEOL,
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false
    })
    const items = [
      item('References', 72, 360, 59, 'heading', false),
      item('N. Green,', 72, 345, 65, 'body', false),
      item(
        'A survey of the instrumental range in the extended field.',
        141,
        345,
        390,
        'title',
        false
      ),
      item('Example Methods, 12, 5 (2019)', 72, 330, 227),
      item('B. Hall, Guide to signal maps (2017)', 72, 315, 330),
      item('A. Page, System calibration (2021)', 72, 300, 330),
      item('R. Stone, Measurements in bursts (2024)', 72, 285, 362),
      item('https://example.org/observations', 72, 270, 176),
      item('https://example.org/records', 72, 255, 145),
      item('1', alignedFolio ? 72 : 106, 28, 6)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 596, height: 843, rotation: 0, items }],
      pageCount: 1
    })
    expect(units[0].items).toEqual(items.slice(0, -1).map((_, index) => `1:${index}`))
    expect(units[0].sourceOnly).toBe(alignedFolio ? true : undefined)
    expect(units[0].preserve).toBe(alignedFolio ? 'reference' : undefined)
    expect(units[1].items).toEqual(['1:9'])
    expect(units[1].preserve).toBe('literal')
  }
)

test.each([true, false])(
  'preserves surname-initial citations only with aligned native wraps (%s)',
  (aligned) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 9,
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName: height === 10 ? 'Title' : 'References',
      hasEOL,
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false
    })
    const items = [
      item('3', 557, 740, 5, 10),
      item('REFERENCES', 272, 717, 68, 10, false),
      item('Alder C. D., Green L. R., Gale M., 2012,', 51, 699, 210),
      item('Example Review, 18, 62', aligned ? 60 : 67, 686, 78),
      item('Soler A., 2021a, The origin of recurring', 51, 673, 210),
      item('measurements in the simulated field,', 60, 660, 202),
      item('Example Reports, 4, 10', 60, 647, 118),
      item('Soler A., 2021b, Example Review, 32, 90', 51, 634, 153),
      item('Stone A. C., Mora D. E., 2018, Example Review, 5,', 320, 699, 212),
      item('32', 329, 684, 44),
      item('Thorne D., Arden C. M., 2018, Example Review, 7,', 320, 668, 222),
      item('54', 329, 653, 36),
      item('Vale B., Hale R. T., Alder C., 2017,', 320, 636, 198),
      item('Example Letters, 56, 11', 329, 622, 134, 9, false)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    for (const key of ['1:2', '1:4', '1:7']) {
      const owner = units.find((unit) => unit.items.includes(key))
      expect(owner).toBeDefined()
      expect(owner?.sourceOnly).toBe(aligned ? true : undefined)
      expect(owner?.preserve).toBe(aligned ? 'reference' : undefined)
    }
    expect(units.find((unit) => unit.items.includes('1:8'))?.preserve).toBe('reference')
  }
)

test.each([true, false])(
  'rejoins a wrapped body word across matching centered page numbers (%s)',
  (aligned) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 9,
      fontName = 'Body',
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      fontName,
      hasEOL,
      fontVertical: false,
      fontAscent: 0.74,
      fontDescent: -0.22,
      transform: [height, 0, 0, height, x, y]
    })
    const pages: PdfLayoutPage[] = [
      {
        page: 1,
        width: 600,
        height: 800,
        rotation: 0,
        items: [
          item(
            'An independent first column describes the experimental arrangements.',
            42,
            700,
            248
          ),
          item('The observations on this page were gathered at equal intervals.', 42, 688, 248),
          item('If a cycle is unusually long in duration under these settings,', 321, 96, 240),
          item('changes in the control conditions tend to affect the recorded', 312, 85, 249),
          item('readings, which reach nearly the same minimum dura-', 312, 74, 249),
          item('1', 297.5, 36, 5, 9, 'Body', false)
        ]
      },
      {
        page: 2,
        width: 600,
        height: 800,
        rotation: 0,
        items: [
          item('tion (the measured duration is ', 39, 756, 237, 9, 'Body', false),
          item('t', 276, 756, 5, 9, 'Math', false),
          item(').', 282, 756, 6),
          item(
            'A separate paragraph describes which signals the instrument records.',
            48,
            680,
            234
          ),
          item('2', aligned ? 297.5 : 303.5, 36, 5, 9, 'Body', false)
        ]
      }
    ]
    const { units } = extractDocument({ pages })
    const body = units.find((unit) => unit.items.includes('1:2'))
    expect(body?.source.includes('minimum duration (the measured duration')).toBe(aligned)
    expect(body?.fragments.map((fragment) => fragment.page)).toEqual(aligned ? [1, 2] : [1])
    expect(units.find((unit) => unit.items.includes('1:5'))?.preserve).toBe('literal')
  }
)

test.each([true, false])(
  'keeps a wrapped theorem argument with the statement when the proof shares its margin (%s)',
  (aligned) => {
    const line = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      hasEOL = false,
      height = 11
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName,
      fontVertical: false,
      fontAscent: 0.72,
      fontDescent: -0.22,
      hasEOL
    })
    const page: PdfLayoutPage = {
      page: 1,
      width: 612,
      height: 792,
      rotation: 0,
      items: [
        line(
          'Now the regions can be assembled in sequence (using the method from [1, 2]) to obtain a covering as follows.',
          66,
          471.5,
          487
        ),
        line('', 0, 0, 0, 'Body', true, 0),
        line('Lemma 2.1.', 54, 452, 64, 'Bold'),
        line('Let', 124, 452, 15, 'Statement'),
        line('x > y', 144, 452, 26, 'Math'),
        line('be variables. If', 173, 452, 75, 'Statement'),
        line('D', 256, 452, 7, 'Math'),
        line('is a region, then there exists an independent', 271, 452, 228, 'Statement'),
        line('H', 507, 452, 10, 'Math'),
        line('t', 517.3, 455.8, 3.5, 'Small', true, 8),
        line('n', 516, 449.4, 4, 'Small', false, 8),
        line('-cover', 522, 452, 36, 'Statement', true),
        line('for', 54, 439, 13.5, 'Statement'),
        line('D', 71.4, 439, 6.7, 'Math'),
        line('.', 78.7, 439, 3.3, 'Statement', true),
        line('Proof.', aligned ? 54 : 57, 419.5, 28, 'Statement'),
        line('Let', 88, 419.5, 15),
        line('P', 107, 419.5, 8, 'Math'),
        line('be a cover for', 120, 419.5, 63),
        line('D', 188, 419.5, 7, 'Math'),
        line('such that each row meets an independent condition.', 200, 419.5, 358, 'Body', true),
        line(
          'The remaining values satisfy the same relation by applying the earlier construction to each distinct region.',
          54,
          406.5,
          504,
          'Body',
          true
        ),
        line(
          'Coverage is maximal, and this proves the claimed statement.',
          54,
          393.5,
          350,
          'Body',
          true
        )
      ]
    }
    const { units } = extractDocument({ pages: [page], pageCount: 1 })
    const statement = units.find((unit) => unit.source.startsWith('Lemma '))
    expect(statement?.source.endsWith('for D.')).toBe(aligned)
    expect(statement?.fragments).toHaveLength(aligned ? 2 : 1)
    expect(units.some((unit) => unit.source === 'for D.')).toBe(!aligned)
    expect(units.find((unit) => unit.source.startsWith('Proof.'))?.items[0]).toBe('1:15')
  }
)

test.each([true, false])(
  'releases paired plot captions from the bibliography when both tick bands agree (%s)',
  (paired) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      height: number,
      fontName: string,
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      width,
      height,
      dir: 'ltr',
      fontName,
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL,
      transform: [height, 0, 0, height, x, y]
    })
    const ticks = (y: number, includeRight = true): PdfLayoutTextItem[] =>
      Array.from({ length: 6 }, (_, n) => String(n + 1)).flatMap((value, n) => [
        item(value, 155, y - n * 16, 11, 8, 'Ticks'),
        ...(includeRight ? [item(value, 355, y - n * 16, 11, 8, 'Ticks')] : [])
      ])
    const entries = [
      [
        item(
          'Fig. 1 shows the first result. Fig. 2 shows the measurements after a second observation.',
          50,
          165,
          486,
          10,
          'Body'
        ),
        item('REFERENCES', 272, 71, 68, 10, 'Heading'),
        item('North, A. 2011, Example Studies, 1, 22.', 50, 47, 210, 9, 'Body'),
        item('West, B. 2012, Test Notes, 2, 34.', 319, 47, 220, 9, 'Body')
      ],
      [
        item('2', 555, 737, 5, 10, 'Body'),
        ...ticks(655),
        item('Figure 1.', 50, 448, 40, 9, 'Heading', false),
        item(
          'First measurements from the independent panels show the distributions of the recorded feature values.',
          95,
          448,
          466,
          9,
          'Body'
        ),
        item(
          'Blue markers indicate the final set of samples from the repeated measurement.',
          50,
          437,
          360,
          9,
          'Body'
        ),
        ...ticks(380, paired),
        item('Figure 2.', 50, 151, 40, 9, 'Heading', false),
        item(
          'Histograms from the reconstructed data show the spread of the different values used in the comparison.',
          95,
          151,
          466,
          9,
          'Body'
        ),
        item(
          'The final panels show the spread of the observed quantities during the following measurement period.',
          50,
          140,
          467,
          9,
          'Body'
        ),
        item('Young, C. 2013, Matched Records, 3, 46.', 50, 112, 211, 9, 'Body'),
        item('Heath, D. 2014, Analysis Notes, 4, 58.', 319, 112, 218, 9, 'Body')
      ]
    ]
    const pages: PdfLayoutPage[] = entries.map((items, n) => ({
      page: n + 1,
      width: 612,
      height: 792,
      rotation: 0,
      items
    }))
    const { units } = extractDocument({ pages, pageCount: pages.length })
    const captions = units.filter((unit) => /^Figure [12]\./u.test(unit.source))
    expect(captions).toHaveLength(2)
    for (const caption of captions) {
      expect(caption.sourceOnly).toBe(paired ? undefined : true)
      expect(caption.preserve).toBe(paired ? undefined : 'reference')
      expect(caption.items).toHaveLength(3)
    }
    expect(units.find((unit) => unit.source.startsWith('Young, C.'))?.preserve).toBe('reference')
    const original = pages.flatMap((page) =>
      page.items.map((run, n) => [`${page.page}:${n}`, run.str])
    )
    const owned = units.flatMap((unit) =>
      unit.items.map((key, n) => [key, unit.originalStrings[n]])
    )
    expect(owned.toSorted()).toEqual(original.toSorted())
  }
)
test.each([false, true])(
  'keeps the first digit with its native owner (tall enclosure: %s)',
  (enclosed) => {
    const body = 'the number of pending items is at most'
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      height = 10,
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName,
      fontAscent: fontName === 'Tall' ? 0.04 : 0.75,
      fontDescent: fontName === 'Tall' ? -2.96 : -0.25,
      fontVertical: false,
      hasEOL
    })
    const items = [
      item(body, 60, 300, 180),
      item(' ', 240, 300, 2.8, 'Body', 0),
      ...(enclosed ? [item('(', 242.8, 308.1, 4.6, 'Tall')] : []),
      item('1', enclosed ? 247.3 : 242.8, 300, 5, 'Body', 10, !enclosed),
      ...(enclosed
        ? [
            item(' ', 252.3, 300, 2.3, 'Body', 0),
            item('−', 254.6, 300, 7.8, 'Math'),
            item('(1', 264.6, 300, 8.85),
            item('−', 275.7, 300, 7.8, 'Math'),
            item('a', 285.7, 300, 5.03, 'Variable'),
            item(')', 290.74, 300, 3.88),
            item('b', 294.59, 303.65, 3.99, 'Script', 7.3),
            item(')', 299, 308.1, 4.6, 'Tall'),
            item('c/', 303.63, 305.83, 8.6, 'Script', 7.3),
            item('2', 312.2, 305.83, 3.88, 'ScriptNumeric', 7.3)
          ]
        : [])
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 540, height: 700, rotation: 0, items }]
    })
    const prose = units.find((u) => u.items.includes('1:0'))!
    expect(prose.source).toBe(enclosed ? body : body + ' 1')
    if (enclosed) {
      expect(prose.fragments[0].rect.right).toBe(240)
      expect(units.find((u) => u.items.includes('1:3'))).toMatchObject({
        sourceOnly: true,
        preserve: 'formula'
      })
      const ownership = units.flatMap((u) => u.items)
      expect(ownership.toSorted()).toEqual(
        items.flatMap((i, n) => (i.str.trim() ? ['1:' + n] : [])).toSorted()
      )
    }
  }
)

test.each([true, false])(
  'joins a short compound continuation only below an aligned full-width figure (%s)',
  (wideFigure) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 10,
      transform: [10, 0, 0, 10, x, y],
      fontName,
      fontAscent: 0.68,
      fontDescent: -0.21,
      fontVertical: false,
      hasEOL
    })
    const page: PdfLayoutPage = {
      page: 1,
      width: 600,
      height: 800,
      rotation: 0,
      items: [
        item(
          'Figure 1: Alignment of the data collection steps.',
          55,
          619,
          wideFigure ? 490 : 230,
          'Caption',
          false
        ),
        item('The following notes establish where both columns begin.', 55, 589, 230),
        item('This paragraph records the original observation.', 55, 577, 185, 'Body', false),
        item('Protocol adjustments', 55, 154, 143, 'Heading', false),
        item('The available inputs were initially stored locally.', 55, 136, 230),
        item('We reviewed the short collection before delivery.', 55, 124, 230),
        item('The dashboard was transferred along with the files.', 55, 112, 230),
        item('We continued by creating a task-', 55, 100, 230),
        item('specific folder for review.', 315, 589, 90, 'Body', false),
        item('Findings:', 315, 577, 45, 'Heading', false),
        item('Each recipient verified the archive.', 365, 577, 180),
        item('This procedure remains available for future deliveries.', 315, 565, 230)
      ]
    }
    const { units } = extractDocument({ pages: [page] })
    const head = units.find((unit) => unit.source.includes('creating a task-'))
    expect(head?.source.endsWith(wideFigure ? 'task-specific folder for review.' : 'task-')).toBe(
      true
    )
    expect(head?.fragments).toHaveLength(wideFigure ? 2 : 1)
    expect(units.some((unit) => unit.source === 'specific folder for review.')).toBe(!wideFigure)
    expect(units.some((unit) => unit.source.startsWith('Figure 1:'))).toBe(true)
  }
)

test.each([true, false])(
  'joins a contract identifier only after an aligned same-font institutional word wrap (%s)',
  (sameFont) => {
    const items = [
      'The research team assembled an independent collection of observations for analysis.',
      'The resulting catalogue is available to other teams interested in comparing observations.',
      'The data processing was performed under a contract with the Northern Climate and Data Adminis-',
      'tration (1AB2345CD6789).'
    ].map((str, index): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width: index < 3 ? 500 : 110,
      height: 10,
      transform: [10, 0, 0, 10, index ? 50 : 59, 140 - index * 12.5],
      fontName: sameFont || index < 3 ? 'Body' : 'Different',
      fontAscent: 0.73,
      fontDescent: -0.22,
      fontVertical: false,
      hasEOL: index < 3
    }))
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
    const body = units.find((unit) => unit.items.includes('1:2'))
    expect(body?.source.endsWith(sameFont ? 'Administration (1AB2345CD6789).' : 'Adminis-')).toBe(
      true
    )
    expect(body?.items.includes('1:3')).toBe(sameFont)
    expect(units.flatMap((unit) => unit.items).toSorted()).toEqual(['1:0', '1:1', '1:2', '1:3'])
  }
)

test.each([true, false])(
  'joins an inline heading wrap only at the shared body rail (%s)',
  (aligned) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 11,
      fontName,
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL,
      transform: [11, 0, 0, 11, x, y]
    })
    const rail = aligned ? 60 : 65
    const items = [
      item('Earlier we connected the marked sections in the recorded order.', 60, 448, 460),
      item('This independent sentence terminates the previous part.', 60, 375, 320),
      item('3.2.', 60, 350, 18, 'Body', false),
      item('Color groups.', 83, 350, 72, 'Strong', false),
      item('Suppose the panel', 160, 350, 90, 'Body', false),
      item('X', 255, 350, 9, 'Math', false),
      item('has two outlined blocks that are con-', 269, 350, 251),
      item(
        'nected by a short line. Record the length of each marked line and',
        rail,
        337,
        520 - rail
      ),
      item('check the color of each block in the next step.', rail, 324, 270)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 580, height: 760, rotation: 0, items }],
      pageCount: 1
    })
    const owners = units.filter((unit) => unit.items.includes('1:6') || unit.items.includes('1:7'))
    expect(owners.map((unit) => unit.items.length)).toEqual(aligned ? [7] : [5, 2])
    expect(owners[0].source).toContain(aligned ? 'connected by a short line.' : 'that are con-')
    if (!aligned) expect(owners[1].source).toMatch(/^nected by a short line\./u)
  }
)

test.each([true, false])(
  'keeps a measured numeric table header in its own columns (%s)',
  (aligned) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 9,
      transform: [9, 0, 0, 9, x, y],
      fontName: 'Body',
      fontAscent: 0.76,
      fontDescent: -0.24,
      fontVertical: false,
      hasEOL
    })
    const titles = [
      'Sequence',
      'Previous label',
      'Current label',
      'Elevation change',
      'Average pressure'
    ]
    const items = [
      item('Table 2.', 95, 718, 37),
      item('Records that met the verification threshold.', 137, 718, 267, true),
      item('Measurements are shown in their original units.', 95, 707, 230, true),
      item(titles[0], 100, 681, 30),
      item(titles[1], 157, 681, 54),
      item(titles[2], 255, 681, 54),
      item(titles[3], 335, 681, 70),
      item(titles[4], 416, 681, 96, true),
      item('(cm)', 360, 663, 20),
      item('(bar)', aligned ? 452 : 435, 663, 24, true)
    ]
    for (let row = 0; row < 3; row++) {
      const y = 647 - row * 13
      items.push(
        item(String(row + 1), 126, y, 4),
        item(String(1234567801 + row), 140, y, 88),
        item(String(9876543201 + row), 238, y, 87),
        item('0.081234', 353, y, 35),
        item('-0.067890', 445, y, 38, true)
      )
    }
    items.push(item('Note—Units are consistent with the measurement records.', 90, 584, 200, true))
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    expect(titles.every((title) => units.some((unit) => unit.source === title))).toBe(aligned)
    if (aligned)
      expect(
        titles.map((title) => units.find((unit) => unit.source === title)?.items.length)
      ).toEqual([1, 1, 1, 1, 1])
  }
)

test.each([true, false])(
  'separates a raised footnote from a year before a new sentence (%s)',
  (raised) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 10,
      fontName = 'Body',
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName,
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL
    })
    const items = [
      item(
        'The group checked each of the original records before publishing the result.',
        60,
        500,
        480
      ),
      item(
        'The updated archive is expected to open in June 2028.',
        50,
        487.5,
        310,
        10,
        'Body',
        false
      ),
      item('7', 360, raised ? 491.1 : 487.5, 4, raised ? 7 : 10, 'Marker', false),
      item('Another release will follow.', 368.6, 487.5, 171.4),
      item('Local readers can follow the instructions accompanying that release.', 50, 475, 420)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }],
      pageCount: 1
    })
    const owner = units.find((unit) => unit.items.includes('1:2'))
    expect(owner?.source).toContain(raised ? 'June 2028. 7 Another' : 'June 2028.7 Another')
    expect(owner?.items).toEqual(['1:0', '1:1', '1:2', '1:3', '1:4'])
  }
)

test('keeps adjacent styled rule labels on their native rows', () => {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName: string,
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 11,
    transform: [11, 0, 0, 11, x, y],
    fontName,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  const first = 'Keep the scale fixed while observing the trace.'
  const second = 'Repeat the measurement with the reference sample'
  const page: PdfLayoutPage = {
    page: 1,
    width: 612,
    height: 792,
    rotation: 0,
    items: [
      item('Q3', 70, 680, 16, 'marker'),
      item(': ' + first, 86, 680, 217, 'body', true),
      item('Q4', 70, 665, 16, 'marker'),
      item(': ' + second, 86, 665, 222, 'body', true)
    ]
  }
  const extract = () => extractDocument({ pages: [page], pageCount: 1 }).units
  expect(extract().map((unit) => [unit.source, unit.fragments.length])).toEqual([
    ['Q3: ' + first, 1],
    ['Q4: ' + second, 1]
  ])

  page.items[2].fontName = 'body'
  expect(extract().map((unit) => unit.source)).toEqual(['Q3: ' + first + ' Q4: ' + second])
})

test.each([true, false])(
  'joins a hyphenated paragraph at the next column with a complete word witness: %s',
  (witness) => {
    const row = (str: string, x: number, y: number, width: number): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 10,
      transform: [10, 0, 0, 10, x, y],
      fontName: 'Body',
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL: true
    })
    const page: PdfLayoutPage = {
      page: 1,
      width: 612,
      height: 792,
      rotation: 0,
      items: [
        row('The experiment used an enclosure as a calibration reference.', 54, 102, 243),
        row('It remained stable through all three trials.', 54, 90, 167),
        row('We compared both measurements after repeating the', 64, 78, 233),
        row('initial procedure and checked the effect of noise on', 54, 66, 243),
        row('the output. Neither change affected the measured sensi-', 54, 54, 243),
        { ...row('tivity of the sensor at 24', 315, 738, 167), hasEOL: false },
        { ...row('μ', 482, 738, 6), fontName: 'Symbol', hasEOL: false },
        row('m, recorded under', 488, 738, 70),
        row('controlled conditions.', 315, 726, 92),
        row(
          witness
            ? 'The sensitivity remains stable under different operating'
            : 'The output remains stable under different operating',
          325,
          714,
          233
        ),
        row('conditions, including changes to the applied voltage and', 315, 702, 243),
        row('the ambient temperature of the test enclosure.', 315, 690, 177)
      ]
    }
    const { units } = extractDocument({ pages: [page] })
    const left = units.find((unit) => unit.items.includes('1:4'))!
    const right = units.find((unit) => unit.items.includes('1:5'))!
    expect(left === right).toBe(witness)
    expect(left.fragments).toHaveLength(witness ? 2 : 1)
    expect(left.source.endsWith(witness ? 'controlled conditions.' : 'sensi-')).toBe(true)
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(
      page.items.map((_, n) => `1:${n}`).sort()
    )
  }
)

test.each([false, true])(
  'keeps a condition with its native predicate (separate row: %s)',
  (separate) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 10,
      transform: [10, 0, 0, 10, x, y],
      fontName,
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL
    })
    const page: PdfLayoutPage = {
      page: 1,
      width: 600,
      height: 800,
      rotation: 0,
      items: [
        item('where', 100, 620, 28),
        item('t', 131, 620, 5, 'Italic'),
        item('≥', 139, 620, 8, 'Symbol'),
        item('2 and', 150, 620, 24),
        item('q', 177, 620, 5, 'Italic', separate),
        item('is odd.', separate ? 100 : 185, separate ? 608 : 620, 28),
        item(
          'We retain the complete values observed in the test.',
          separate ? 134 : 219,
          separate ? 608 : 620,
          202,
          'Body',
          true
        )
      ]
    }
    const { units } = extractDocument({ pages: [page] })
    const condition = units.find((unit) => unit.source.startsWith('where t'))
    if (separate) {
      expect(condition?.source).toBe('where t ≥ 2 and q')
      expect(units.some((unit) => unit.source.startsWith('is odd. We retain'))).toBe(true)
    } else {
      expect(condition?.source).toBe(
        'where t ≥ 2 and q is odd. We retain the complete values observed in the test.'
      )
      expect(condition?.items).toEqual(page.items.map((_, index) => `1:${index}`))
      expect(condition?.fragments).toHaveLength(1)
    }
  }
)

test.each([true, false])(
  'preserves a repeated modulo label when its native subscript touches (%s)',
  (attached) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      scale: number
    ): PdfLayoutTextItem => ({
      str,
      width,
      height: scale,
      transform: [scale, 0, 0, scale, x, y],
      dir: 'ltr',
      hasEOL: false,
      fontName: 'Plot',
      fontAscent: 0.75,
      fontDescent: -0.2
    })
    const items = [500, 330].flatMap((y) => [
      item('g', 360, y, 3, 1.2),
      item(' ', 363, y, 3, 1.2),
      item('modulo', 366, y, 36, 1.2),
      item(' ', 402, y, 3, 1.2),
      item('g', 405, y, 4, 1.2),
      { ...item('', 409, y, 0, 0), hasEOL: true },
      {
        ...item('2', attached ? 409 : 418, y - 4.4, 4, 0.7),
        height: 9.4,
        transform: [0.7, 0, 0, 9.4, attached ? 409 : 418, y - 4.4]
      }
    ])
    const page: PdfLayoutPage = { page: 1, width: 612, height: 792, rotation: 0, items }
    const { units } = extractDocument({ pages: [page] })
    const labels = units.filter((unit) => unit.source === 'g modulo g')
    expect(labels).toHaveLength(2)
    expect(labels.every((unit) => unit.sourceOnly && unit.preserve === 'formula')).toBe(attached)
  }
)

test.each([true, false])(
  'preserves a raised modulo numerator with a matching native equation rail (%s)',
  (aligned) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 11,
      fontName = 'Body',
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      width,
      height,
      dir: 'ltr',
      transform: [height, 0, 0, height, x, y],
      fontName,
      fontAscent: 0.75,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL
    })
    const items = [
      row('R =', aligned ? 254 : 250, 390, 28),
      row('3', 282, 397.5, 5),
      row('k', 288.5, 401.5, 5, 8, 'Script'),
      row('mod 5', 295.5, 401.5, 23, 8, 'ScriptText'),
      row('β', 319, 397.5, 5, 11, 'Math'),
      row('⌊k/3⌋', 325, 401.5, 21, 8, 'Script', true),
      row('k!!', 307, 382.5, 13, 11, 'Math', true),
      row('.', 348, 390, 3, 11, 'Math'),
      row('(7)', 526, 390, 14, 11, 'Body', true)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    const numerator = units.find((unit) => unit.source.includes('mod 5'))
    expect(numerator?.source).toBe('3 k mod 5β⌊k/3⌋')
    expect(Boolean(numerator?.sourceOnly)).toBe(aligned)
    expect(numerator?.preserve).toBe(aligned ? 'formula' : undefined)
  }
)

test.each(['wrapped', 'closed', 'separate font'])(
  'uses the caption description font across native rows after a larger label: %s',
  (shape) => {
    const row = (text: string, x: number, y: number, width: number, end = true) => ({
      ...item(text, x, y, width, 7, end),
      fontName: 'Caption',
      fontVertical: false
    })
    const paragraph = [
      { ...item('Fig. 1.', 48, 170, 26, 8.5, false), fontName: 'Label', fontVertical: false },
      row(
        'The reinforced enclosure in the test assembly is' + (shape === 'closed' ? ' closed.' : ''),
        77,
        170,
        219
      ),
      {
        ...row('supported by four horizontal beams in the test', 48, 178, 231),
        ...(shape === 'separate font' ? { fontName: 'Other' } : {})
      },
      row('configuration shown in the diagram.', 48, 186, 152),
      {
        ...item('This independent paragraph describes the test procedure.', 48, 210),
        fontName: 'Body'
      }
    ]
    const { units } = extractDocument(document([page(paragraph)]))
    const caption = units.find((unit) => unit.items.includes('1:0'))
    expect(caption?.items).toEqual(
      shape === 'wrapped' ? ['1:0', '1:1', '1:2', '1:3'] : ['1:0', '1:1']
    )
    expect(caption?.fragments).toHaveLength(1)
    expect(units.find((unit) => unit.items.includes('1:4'))?.items).toEqual(['1:4'])
  }
)

test('reassembles a wrapped word after separately preserved inline math', () => {
  const row = (text: string, x: number, y: number, width: number, end = false) => ({
    ...item(text, x, y, width, 10, end),
    fontName: 'Body',
    fontVertical: false
  })
  const math = (text: string, x: number, y: number, width: number) => ({
    ...row(text, x, y, width),
    fontName: 'Math'
  })
  const { units } = extractDocument(
    document([
      page([
        row('In the trial where', 54, 300, 86),
        math('n', 146, 300, 6),
        row('= 42 the value of', 157, 300, 76),
        math('\u000f', 238, 300, 4),
        row('is of the or-', 246, 300, 53, true),
        row('der 1', 54, 312, 22),
        math('/', 76, 312, 5),
        row('12 of its scale. The order remains stable in each observation.', 81, 312, 218, true),
        row('The independent measurement confirms this result.', 54, 324, 224, true)
      ])
    ])
  )
  const word = units.find((unit) => unit.items.includes('1:4'))
  expect(word?.source).toContain('is of the order 1/12 ')
  expect(word?.items).toContain('1:5')
  expect(word?.items).not.toContain('1:3')
  expect(units.find((unit) => unit.items.includes('1:3'))).toMatchObject({
    sourceOnly: true,
    preserve: 'formula'
  })
})

test.each([true, false])(
  'keeps a native word ending before its display after a page turn (%s)',
  (centered) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      hasEOL = false
    ): PdfLayoutTextItem => {
      const height = fontName === 'Script' ? 6.97385 : 9.96264
      return {
        str,
        width,
        height,
        transform: [height, 0, 0, height, x, y],
        dir: 'ltr',
        fontName,
        fontVertical: false,
        fontAscent: fontName === 'Script' ? 0.694 : fontName === 'Emphasis' ? 0.716 : 0.75,
        fontDescent: fontName === 'Script' ? -0.204 : fontName === 'Emphasis' ? -0.205 : -0.25,
        hasEOL
      }
    }
    const pages = [
      [
        row('θ', 392, 82.44, 6, 'Math'),
        row(', stays close to the reference condi-', 411, 82, 151, 'Body', true),
        row('The estimated value of', 347, 70, 73),
        row('σ', 424, 70, 6, 'Math'),
        row('θ', 429, 69, 5, 'Script'),
        row('with', 439, 70, 19),
        row('θ', 463, 70, 6, 'Math'),
        row('can be described by', 473, 70, 89)
      ],
      [
        row('a model at', 54, 304, 64),
        row('= 0.42 (Fig. 3(a)).', 140, 304, 89),
        row('The estimate', 236, 304, 63, 'Body', true),
        row('maximum', 128, 292, 43, 'Emphasis'),
        row('in the number of relevant', 174, 292, 125, 'Body', true),
        row('independent sample regions', 53.99995, 280, 119),
        row('at the point of classifi-', 189, 280, 110, 'Body', true),
        row('cation,', 54, 268, 29),
        row('σ', centered ? 152 : 54, 249, 6, 'Math')
      ]
    ].map((items, i) => ({ page: i + 1, width: 612, height: 792, rotation: 0, items }))
    const { units } = extractDocument({ pages })
    const paragraph = units.find((unit) => unit.source.includes('can be described by'))
    expect(paragraph?.source.endsWith('classification,')).toBe(centered)
    expect(paragraph?.fragments).toHaveLength(centered ? 3 : 2)
    expect(units.find((unit) => unit.items.includes('2:8'))).toMatchObject({
      sourceOnly: true,
      preserve: 'formula'
    })
  }
)

test.each([0, 3])(
  'separates a fraction denominator from an independent summation index (shift=%s)',
  (shift) => {
    const fontMetrics: Record<string, [number, number]> = {
      LargeMath: [0.04, -1.4],
      Index: [0.703, -0.204],
      IndexRelation: [0.577, -0.076],
      Variable: [0.705, -0.205]
    }
    const run = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      size = 10,
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      width,
      height: size,
      fontName,
      dir: 'ltr',
      hasEOL,
      fontVertical: false,
      transform: [size, 0, 0, size, x, y],
      fontAscent: fontMetrics[fontName]?.[0] ?? 0.75,
      fontDescent: fontMetrics[fontName]?.[1] ?? -0.25
    })
    const endLine = (x: number, y: number) => run('', x, y, 0, 'Body', 0, true)
    const items = [
      run(
        'These measurements are taken independently before averaging,',
        70,
        326,
        323,
        'Body',
        10,
        true
      ),
      run('1', 210.001, 307.12, 4.981),
      endLine(195, 293.56),
      run('# states', 195, 293.56, 35.005),
      endLine(234.12, 309.88),
      run('∑', 234.12 + shift, 309.88, 14.386, 'LargeMath'),
      endLine(232.8, 288.52),
      run('u', 232.8, 288.52, 4.512, 'Index', 7),
      run('∈', 237.36, 288.52, 5.363, 'IndexRelation', 7),
      run('S', 242.76, 288.52, 6.528, 'Index', 7),
      endLine(251.4, 300.4),
      run('Pr', 251.4, 300.4, 10.735),
      run('[', 262.08, 308.44, 4.144, 'LargeMath'),
      run('au', 267.96, 300.4, 10.849, 'Variable'),
      run('=', 281.52, 300.4, 7.741),
      run('u', 292.081, 300.4, 5.689, 'Variable'),
      run(']', 299.4, 308.44, 4.144, 'LargeMath'),
      run('= 1', 306.36, 300.4, 15.421),
      run('.', 321.84, 300.4, 2.76, 'Variable'),
      endLine(70, 269),
      run('This equality gives the desired value.', 70, 269, 216)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    const denominator = units.find((unit) => unit.originalStrings.includes('# states'))
    if (shift) {
      expect(denominator?.source).toBe('# states u∈S')
      return
    }
    const limit = units.find((unit) => unit.originalStrings.includes('∈'))
    expect(denominator).toMatchObject({
      source: '# states',
      sourceOnly: true,
      preserve: 'formula',
      originalStrings: ['# states']
    })
    expect(limit).toMatchObject({
      source: 'u∈S',
      sourceOnly: true,
      preserve: 'formula',
      originalStrings: ['u', '∈', 'S']
    })
    expect(denominator?.fragments[0].rect.right).toBeLessThan(limit?.fragments[0].rect.x ?? 0)
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(
      items.flatMap((item, index) => (item.str ? [`1:${index}`] : [])).sort()
    )
  }
)

test.each([true, false])(
  'preserves adjoining headings when a two-tier numeric table proves separate columns (%s)',
  (aligned) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 10,
      transform: [10, 0, 0, 10, x, y],
      fontName: 'Body',
      fontAscent: 0.76,
      fontDescent: -0.24,
      fontVertical: false,
      hasEOL
    })
    const items = [
      item('Table 2.', 56, 728, 37),
      item('Observed measurements sorted by collection.', 102, 728, 212, true),
      item('Sample', 68, 668, 34),
      item('Session', 122, 668, 28),
      item('Reading', 212, 668, 24),
      item('q', 278, 668, 7),
      item('e', 326, 668, 7),
      item('Observer', 503, 668, 37, true),
      item('/ count', 492, 656, 47, true)
    ]
    for (let row = 0; row < 2; row++) {
      const y = 620 - row * 24
      items.push(
        item('k' + (row + 1), 81, y, 10),
        item(String(10240081 + row), 116, y, 40),
        item(String(49000 + row) + '.12', 169, y, 68),
        item('2.04122', 252, y, 33),
        item('3.17867', 300, y, 33),
        item('0.57/1024', aligned || row === 0 ? 497 : 507, y, 43, true)
      )
    }
    items.push(item('The adjoining material is a separate paragraph.', 56, 547, 223, true))
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    const header = units.find((unit) => unit.source === 'Sample Session')
    expect(header?.items).toEqual(['1:2', '1:3'])
    expect(header?.sourceOnly).toBe(aligned ? true : undefined)
    expect(units.find((unit) => unit.items.includes('1:21'))?.sourceOnly).toBeUndefined()
  }
)

test.each([false, true])(
  'keeps a residue list with the preceding congruence at the body margin (shifted=%s)',
  (shifted) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      height = 12,
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      width,
      height,
      dir: 'ltr',
      transform: [height, 0, 0, height, x, y],
      fontName,
      fontVertical: false,
      fontAscent: 0.75,
      fontDescent: -0.25,
      hasEOL
    })
    const left = shifted ? 84 : 72
    const items = [
      item('The result follows from the previous calculation.', 72, 700, 330, 'Body', 12, true),
      item('where', 72, 670, 29),
      item('H', 105, 670, 8, 'Math'),
      item('q', 113, 668, 4, 'Script', 8),
      item('(', 117, 670, 4, 'Roman'),
      item('t', 121, 670, 6, 'Math'),
      item(')', 127, 670, 4, 'Roman'),
      item(
        'denotes the number of selected terms which are congruent',
        135,
        670,
        390,
        'Body',
        12,
        true
      ),
      item('to', left, 655.5, 10),
      item('2, 4, 6, · · · ,', left + 14, 655.5, 61, 'Roman'),
      item('q − 4, q − 2', left + 79, 655.5, 59, 'Math'),
      item('modulo', left + 142, 655.5, 37),
      item('q', left + 183, 655.5, 6, 'Math'),
      item('.', left + 189, 655.5, 3),
      item('', 72, 630, 0, 'Heading', 0, true),
      item('Theorem 2.3', 72, 630, 75, 'Heading'),
      item(
        'Assume that the next parameter is a positive integer.',
        151,
        630,
        220,
        'Body',
        12,
        true
      ),
      item('The next calculation illustrates the final comparison.', 72, 610, 330, 'Body', 12, true)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
    const statement = units.find((unit) => unit.items.includes('1:7'))
    expect(statement?.items.includes('1:8')).toBe(!shifted)
    expect(units.filter((unit) => unit.items.includes('1:8'))).toHaveLength(1)
    if (!shifted) expect(statement?.source).toContain('congruent to 2, 4, 6')
  }
)

test.each([true, false])(
  'preserves both hanging citation columns under a larger same-face heading (%s)',
  (aligned) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 10
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName: 'Serif',
      hasEOL: true,
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false
    })
    const body =
      'The measurements were collected under identical conditions and independently assessed.'
    const items = [
      row(body, 50, 660, 461, 11),
      row('REFERENCES', 273, 600, 66, 11),
      ...[50, 320].flatMap((x, column) =>
        ['Vale', 'Mora', 'Stone'].flatMap((name, index) => {
          const y = 581 - index * 26 - (column && !aligned ? 3 : 0)
          return [
            row(`${name}, J. K. 2018, Sample Review,`, x, y, index === 2 ? 164 : 237),
            row('Studies in Measurement, 9, 90', x + 10, y - 13, index === 2 ? 143 : 215)
          ]
        })
      )
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    const leftTail = units.find((unit) => unit.items.includes('1:7'))
    expect(leftTail).toBeDefined()
    expect(leftTail?.sourceOnly).toBe(aligned ? true : undefined)
    expect(leftTail?.preserve).toBe(aligned ? 'reference' : undefined)
    expect(units.find((unit) => unit.source === body)?.sourceOnly).toBeUndefined()
  }
)

test.each(['monospace', 'serif'])(
  'preserves a complete indexed command in its listing font (%s)',
  (family) => {
    const item = (
      str: string,
      y: number,
      width: number,
      fontFamily = 'serif'
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: 10,
      transform: [10, 0, 0, 10, 72, y],
      fontName: fontFamily === 'monospace' ? 'Mono' : 'Body',
      fontFamily,
      hasEOL: true,
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false
    })
    const command = 'Tools[Series][Expand](factor(q+1)*q, q, r);'
    const items = [
      item('The next example evaluates the entire expression in one step.', 720, 330),
      item(command, 692, 220, family),
      item('The resulting coefficients can be compared with the previous example.', 660, 360)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 600, height: 792, rotation: 0, items }]
    })
    const example = units.find((unit) => unit.items.includes('1:1'))
    expect(example?.source).toContain(command)
    expect(example?.preserve).toBe(family === 'monospace' ? 'code' : undefined)
    expect(units.find((unit) => unit.items.includes('1:0'))?.sourceOnly).toBeUndefined()
    expect(units.find((unit) => unit.items.includes('1:2'))?.sourceOnly).toBeUndefined()
  }
)

test.each([
  ['joins the justified column turn', 73, 'is assigned to the', true],
  ['keeps the same phrase above the column foot separate', 95, 'is assigned to the', false],
  ['keeps a complete preceding sentence separate', 73, 'is already assigned.', false]
] as const)('%s', (_, headY, headEnd, joined) => {
  const native = (
    str: string,
    x: number,
    y: number,
    width: number,
    hasEOL = true,
    fontName = 'Body'
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 11,
    transform: [11, 0, 0, 11, x, y],
    fontName,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  const rail = (text: string, x: number, top: number) =>
    Array.from({ length: 20 }, (_, row) => native(text, x, top - row * 12.8, 240))
  const left = 'In this procedure each entry'
  const right = 'candidate group before it can be processed.'
  const items = [
    native('Independent layout observations', 50, 725, 500),
    ...rail('Different groups use separate processing steps.', 50, 560),
    native(left, 50, headY, 150, false),
    native('q', 203, headY, 5, false, 'Variable'),
    native(headEnd, 211, headY, 79),
    native(right, 310, 560, 240),
    native('A new statement starts here and continues onto', 310, 547, 240),
    native('another line that marks the end of this passage.', 310, 534, 185),
    ...rail('Additional processing stages are listed in order.', 310, 480)
  ]
  const result = extractDocument(
    document([{ page: 1, width: 600, height: 840, rotation: 0, items }])
  )
  const head = result.units.find((unit) => unit.originalStrings.includes(left))
  const tail = result.units.find((unit) => unit.originalStrings.includes(right))
  expect(head).toBeDefined()
  expect(tail).toBeDefined()
  expect(head === tail).toBe(joined)
  if (joined) {
    expect(head!.source).toContain(`${left} q ${headEnd} ${right}`)
    expect(head!.fragments.map(({ rect }) => rect.x)).toEqual([50, 310])
  }
  expect(result.units.flatMap((unit) => unit.items).sort()).toEqual(
    items.map((_, index) => `1:${index}`).sort()
  )
})

test.each([false, true])(
  'keeps a theorem conclusion together after inline math (%s)',
  (shifted) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Statement',
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height: str ? 12 : 0,
      transform: [12, 0, 0, 12, x, y],
      fontName,
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL
    })
    const lead =
      '. Let H be the order relation for the indexed family. Then there is a finite ordering'
    const tail = 'of W respecting H .'
    const tailShift = shifted ? 15 : 0
    const items = [
      item('Theorem 3.', 70, 606, 68, 'Bold'),
      item(
        'Let the indexed family contain all partitions of the finite set under the stated rule.',
        145,
        606,
        395,
        'Statement',
        true
      ),
      item(
        'Suppose that its signature is a permitted assignment for every index, with',
        70,
        592,
        470
      ),
      item('', 70, 578, 0, 'Symbol', true),
      item('|', 70, 578, 4, 'Symbol'),
      item('S', 74, 578, 8, 'Variable'),
      item('(', 82, 578, 5, 'Math'),
      item('t', 87, 578, 5, 'Variable'),
      item(')', 92, 578, 5, 'Math'),
      item('|', 97, 578, 3, 'Symbol'),
      item('=', 104, 578, 9, 'Math'),
      item('q', 117, 578, 7, 'Variable'),
      item('. Let', 124, 578, 26),
      item('H', 154, 578, 8, 'Variable'),
      item('be the order relation for the indexed family', 168, 578, 219),
      item('. Then there is a finite ordering', 387, 578, 153, 'Statement', true),
      item('of', 70 + tailShift, 564, 10),
      item('W', 84 + tailShift, 564, 9, 'Variable'),
      item('respecting', 98 + tailShift, 564, 49),
      item('H', 151 + tailShift, 564, 8, 'Variable'),
      item('.', 161 + tailShift, 564, 4),
      item('', 82, 543, 0, 'Body', true),
      item(
        'The assumption also implies several independent facts about the indexing rule.',
        82,
        543,
        458,
        'Body',
        true
      )
    ]
    const { units } = extractDocument({
      pageCount: 3,
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    const formula = units.find((unit) => unit.source === '|S(t)| = q')
    const conclusion = units.find((unit) => unit.source.startsWith('. Let H'))
    expect(formula).toMatchObject({ sourceOnly: true, preserve: 'formula' })
    expect(conclusion?.source).toBe(shifted ? lead : lead + ' ' + tail)
    expect(conclusion?.fragments).toHaveLength(shifted ? 1 : 2)
    expect(units.some((unit) => unit.source === tail)).toBe(shifted)
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(
      items.flatMap((run, index) => (run.str.trim() ? ['1:' + index] : [])).sort()
    )
  }
)

test.each([false, true])(
  'joins a short source phrase below a centered cover title (%s)',
  (shifted) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      height: number,
      fontName: string,
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      width,
      height,
      dir: 'ltr',
      transform: [height, 0, 0, height, x, y],
      fontName,
      hasEOL,
      fontAscent: 0.82,
      fontDescent: -0.18,
      fontVertical: false
    })
    const lead = 'Spectral Variation of Nearby Sources: Contributions from'
    const tail = 'Rare Sources'
    const items = [
      item(lead, 79, 718, 454, 12, 'Title', true),
      item(tail, shifted ? 250 : 242, 704, 128, 12, 'Title'),
      item('Anna M. Reed,', 144, 669, 63, 9, 'Names'),
      item('1', 207, 673, 4, 6, 'Marks'),
      item('Lee Baker,', 214, 669, 67, 9, 'Names'),
      item('1', 281, 673, 4, 6, 'Marks'),
      item('Mira O. Field,', 289, 669, 74, 9, 'Names'),
      item('2', 363, 673, 4, 6, 'Marks'),
      item('and Ellis Holt', 371, 669, 89, 9, 'Names'),
      item('3', 460, 673, 4, 6, 'Marks', true),
      item('1', 246, 632, 4, 6, 'Marks'),
      item('Northfield University', 250, 629, 116, 8, 'Office'),
      item('2', 249, 620, 4, 6, 'Marks'),
      item('Westbridge College', 253, 617, 111, 8, 'Office'),
      item('3', 268, 608, 4, 6, 'Marks'),
      item('Regional Observatory', 272, 605, 72, 8, 'Office'),
      item('Keywords:', 87, 567, 47, 10, 'Body'),
      item('sources: ordinary measurements — methods: surveys', 140, 567, 350, 10, 'Body', true),
      item(
        'We measured several independent sources under unchanged conditions.',
        50,
        467,
        475,
        10,
        'Body',
        true
      )
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    const owner = units.find((unit) => unit.items.includes('1:0'))
    expect(owner?.source).toBe(shifted ? lead : `${lead} ${tail}`)
    expect(owner?.items).toEqual(shifted ? ['1:0'] : ['1:0', '1:1'])
    expect(units.find((unit) => unit.items.includes('1:2'))?.source).toContain('Anna M. Reed')
  }
)

test.each([0, 12])(
  'retains a centered native parity row below a summation bound (%s)',
  (offset) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 10,
      fontName = 'Body',
      hasEOL = false
    ): PdfLayoutTextItem => ({
      str,
      width,
      height,
      dir: 'ltr',
      fontName,
      fontAscent: 0.78,
      fontDescent: -0.23,
      fontVertical: false,
      hasEOL,
      transform: [height, 0, 0, height, x, y]
    })
    const lead = 'The next display has a native lower condition.',
      prose = 'The prose below the expression remains eligible.',
      items = [
        item(lead, 95, 339, 284, 10, 'Body', true),
        item('P =', 132, 308.7, 23, 10, 'Symbol'),
        item('∞', 179.5, 314.2, 6.2, 7.33, 'Symbol'),
        item('∑︁', 176, 312.2, 0, 10, 'Large'),
        item('ℓ', 176.5, 290.2, 3.4, 7.33, 'Variable'),
        item('=', 180.4, 290.2, 4.7, 7.33, 'Symbol'),
        item('3', 185.1, 290.2, 3.7, 7.33),
        item('ℓ', 174.2 + offset, 283.95, 3.4, 7.33, 'Variable'),
        item('odd', 179.7 + offset, 283.95, 11.4, 7.33),
        item('𝑃ℓ (𝑥) 𝑑𝑥.', 203, 308.73, 54, 10, 'Variable', true),
        item(prose, 95, 257, 292, 10, 'Body', true)
      ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    const condition = units.find((unit) => unit.source === 'ℓ odd')
    expect(condition?.items).toEqual(['1:7', '1:8'])
    expect(condition?.sourceOnly).toBe(offset ? undefined : true)
    expect(condition?.preserve).toBe(offset ? undefined : 'formula')
    expect(units.find((unit) => unit.source === prose)?.sourceOnly).toBeUndefined()
  }
)

test.each([false, true])(
  'keeps paired opening captions within their native columns (%s)',
  (inset) => {
    const run = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 9
    ): PdfLayoutTextItem => ({
      str,
      height,
      width,
      dir: 'ltr',
      transform: [height, 0, 0, height, x, y],
      fontName: 'Body',
      fontAscent: 0.85,
      fontDescent: -0.25,
      fontVertical: false,
      hasEOL: true
    })
    const a = [
      '(a) Summary of the first baseline.',
      'The first diagram shows the underlying samples',
      'along with the mean of their repeated measurements',
      'for each condition.'
    ]
    const b = [
      '(b) Results from the independent comparison.',
      'The comparison uses matching observations from',
      'the second period. Each point shows the count',
      'of confirmed readings assigned to the category',
      'and the error bars summarize the resulting variance.',
      'The middle region contains the larger group.',
      'The last row shows its median.'
    ]
    const items = [
      ...a.map((s, n) => run(s, 108, 560 - n * 10, n === a.length - 1 ? 92 : 194)),
      ...b.map((s, n) => run(s, 307, 590 - n * 10, n === b.length - 1 ? 106 : 194)),
      run(
        'The full body paragraph then compares observations from both diagrams in the experiment.',
        inset ? 120 : 108,
        497,
        397,
        10
      )
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }],
      pageCount: 1
    })
    const left = units.find((unit) => unit.items.includes('1:0'))
    const right = units.find((unit) => unit.items.includes('1:4'))
    if (inset) {
      expect(left?.source).not.toBe(a.join(' '))
      return
    }
    expect(left?.source).toBe(a.join(' '))
    expect(right?.source).toBe(b.join(' '))
    expect(left?.fragments.length).toBe(1)
    expect(right?.fragments.length).toBe(1)
    expect(units.flatMap((unit) => unit.items).toSorted()).toEqual(
      items.map((_, index) => '1:' + index).toSorted()
    )
  }
)

test.each([true, false])(
  'closes a native proper name across columns while keeping the intervening footnote (%s)',
  (witness) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 12,
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName: 'Body',
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL
    })
    const previous: PdfLayoutPage = {
      page: 1,
      width: 600,
      height: 800,
      rotation: 0,
      items: [
        row('We describe the measurements from the independent phase of the survey.', 50, 708, 500),
        row(
          'The instruments were calibrated by the ' +
            (witness ? 'Birch' : 'Willow') +
            ' Laboratory.',
          50,
          693,
          500
        ),
        row('The report summarizes the results in three panels.', 50, 678, 310)
      ]
    }
    const page: PdfLayoutPage = {
      page: 2,
      width: 600,
      height: 800,
      rotation: 0,
      items: [
        row('The first column starts at the top of the page', 59, 720, 231),
        row('and continues independently of the attached notes.', 50, 705, 240),
        row('Readings from the second survey provide a check', 59, 142, 231),
        row('on the reported baseline and show the intervals.', 50, 127, 240),
        row('For the full record we refer to the Birch Labora-', 50, 112, 240, 12, false),
        row('', 59, 84, 0, 0),
        row('3', 59, 84, 4, 7, false),
        row('https://example.org/record', 66, 80, 105, 10, false),
        row('', 310, 720, 0, 0),
        row('tory site', 310, 720, 52, 12, false),
        row('4', 362, 724, 4, 8, false),
        row('for the same sets of experimental', 369, 720, 181),
        row('data.', 310, 705, 24),
        row('These measurements set limits on the expected', 319, 690, 231),
        row('change in output across the first set of trials.', 310, 675, 240),
        row('Results agree within uncertainty.', 310, 660, 170)
      ]
    }
    const { units } = extractDocument({ pages: [previous, page], pageCount: 2 })
    const owner = (index: number) => units.find((unit) => unit.items.includes(`2:${index}`))
    const left = owner(4)
    expect(left === owner(9)).toBe(witness)
    expect(left === owner(12)).toBe(witness)
    expect(left).not.toBe(owner(6))
    expect(owner(6)?.source).toBe('3 https://example.org/record')
    expect(
      left?.source.endsWith(
        witness ? 'Laboratory site4 for the same sets of experimental data.' : 'Labora-'
      )
    ).toBe(true)
    expect(
      units.flatMap((unit) => unit.items.filter((key) => key.startsWith('2:'))).toSorted()
    ).toEqual(page.items.flatMap((part, index) => (part.str ? [`2:${index}`] : [])).toSorted())
  }
)

test.each([false, true])(
  'joins a centered preposition title with a verified contact line (%s)',
  (shifted) => {
    const page = centeredCoverTitlePage()
    const [head, tail, author, heading, body] = page.items
    const row = (
      template: PdfLayoutTextItem,
      str: string,
      y: number,
      width: number,
      height: number
    ): PdfLayoutTextItem => ({
      ...template,
      str,
      width,
      height,
      transform: [height, 0, 0, height, (page.width - width) / 2, y]
    })
    const title = row(head, 'A comparative model of the exchange', 710, 250, 17)
    const ending = row(tail, 'for the common Alpine meadow', 688, 192, 17)
    const byline = row(author, 'Anna Morgan', 658, 76, 12)
    const contact = row(body, 'author@example.test', 644, 122, 12)
    if (shifted) contact.transform[4] += 8
    const abstract = row(heading, 'Abstract', 610, 45, 10)
    const blank = (native: PdfLayoutTextItem): PdfLayoutTextItem => ({
      ...native,
      str: '',
      width: 0,
      height: 0
    })
    page.items = [
      title,
      ending,
      blank(byline),
      byline,
      blank(contact),
      contact,
      blank(abstract),
      abstract,
      body
    ]
    const { units } = extractDocument({ pages: [page] })
    const owner = units.find((unit) => unit.items.includes('1:0'))
    expect(owner?.source).toBe(shifted ? title.str : title.str + ' ' + ending.str)
    expect(owner?.items).toEqual(shifted ? ['1:0'] : ['1:0', '1:1'])
    expect(units.find((unit) => unit.items.includes('1:3'))?.items).toEqual(['1:3'])
  }
)

test.each([true, false])(
  'preserves a compact centered bibliography only when its first lane has closed journal records (%s)',
  (closed) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 9,
      fontName = 'References',
      hasEOL = true
    ): PdfLayoutTextItem => ({
      str,
      width,
      height,
      dir: 'ltr',
      transform: [height, 0, 0, height, x, y],
      fontName,
      hasEOL,
      fontAscent: 0.7,
      fontDescent: -0.2,
      fontVertical: false
    })
    const items = [
      row(
        'The inspection combined observations from multiple test sites.',
        60,
        629,
        500,
        10,
        'Body'
      ),
      row(
        'The final control measurements were repeated at each test site.',
        51,
        616,
        510,
        10,
        'Body'
      ),
      row(
        'These results describe the overall outcome of the calibration.',
        51,
        603,
        443,
        10,
        'Body'
      ),
      row('REFERENCES', 272, 550, 68, 10, 'Body', false),
      row('Arden, F., et al. 2016, Research Notes, 17, 243', 51, 531, 170),
      row('Baird, L., et al. 2012, Review Letters, 24, B27', 51, 515, 185),
      row('De´', 51, 499, 20, 9, 'References', false),
      row('lan, D., et al. 2019, Field Notes, 12, D11', 67, 499, 158),
      row('Evans, M., et al. 2020, Field Reports, 4, 12', 51, 483, 177),
      row('Finch, B., et al. 1995, Journal Letters, 25, 67', 51, 467, 178),
      row(
        closed
          ? 'Grady, E., et al. 1998, Review Notes, 34, 23'
          : 'These values were checked after sampling.',
        51,
        451,
        176
      ),
      ...['Hale', 'Stone', 'Vale', 'Zane'].map((name, index) =>
        row(name + ', F., et al. 2021, Research Letters, 13, 25', 321, 531 - index * 13, 178)
      )
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    expect(units.find((unit) => unit.items.includes('1:4'))?.preserve).toBe(
      closed ? 'reference' : undefined
    )
    expect(units.find((unit) => unit.items.includes('1:0'))?.sourceOnly).toBeUndefined()
  }
)

test.each([false, true])(
  'retains an aligned cases brace and its fraction (shifted=%s)',
  (shifted) => {
    const row = (
      str: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      hasEOL = false,
      height = 12
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName,
      fontAscent: fontName === 'Rail' ? 0.03 : 0.72,
      fontDescent: fontName === 'Rail' ? -1.14 : -0.22,
      fontVertical: false,
      hasEOL
    })
    const items = [
      row('The calibration uses the following function.', 90, 690, 199, 'Body', true),
      row('g(t) =', 169, 650, 31, 'Math', true),
      ...[...'⎧⎪⎪⎨⎪⎪⎩'].map((str, index) =>
        row(
          str,
          shifted && index === 3 ? 201.3 : 200,
          [677, 668, 665, 662, 644, 641, 638][index],
          8.9,
          'Rail',
          index === 0 || index === 3,
          10
        )
      ),
      row('min', 208.9, 658, 19),
      row('1', 241, 666, 6),
      row('−', 250, 666, 9, 'Operator'),
      row('𝑢', 262, 666, 6, 'Variable', true),
      row('𝑣', 252, 650, 6, 'Variable'),
      row(',', 273, 658, 4),
      row('𝑡', 351, 658, 5, 'Variable'),
      row('>', 359, 658, 8, 'Operator'),
      row('0,', 370, 658, 8, 'Body', true),
      row('2,', 208.9, 634, 10),
      row('𝑡', 351, 634, 5, 'Variable'),
      row('≤', 359, 634, 8, 'Operator'),
      row('0.', 370, 634, 8, 'Body', true),
      row('The threshold stays below the common upper bound.', 90, 610, 205, 'Body', true)
    ]
    const { units } = extractDocument({
      pages: [{ page: 1, width: 612, height: 792, rotation: 0, items }]
    })
    for (const source of ['⎧', '⎪⎪⎨', 'min', '𝑣', '⎪⎪', '⎩2,']) {
      const unit = units.find((unit) => unit.source === source)
      expect(unit).toBeDefined()
      expect(unit?.sourceOnly).toBe(shifted ? undefined : true)
      expect(unit?.preserve).toBe(shifted ? undefined : 'formula')
    }
    expect(
      units.filter((unit) => unit.source.startsWith('The ')).map((unit) => unit.sourceOnly)
    ).toEqual([undefined, undefined])
  }
)

test.each(['aligned', 'shifted continuation', 'unclosed comprehension', 'adjacent column'])(
  'preserves an uncaptioned monospaced computation between prose paragraphs (%s)',
  (shape) => {
    const mono = (str: string, x: number, y: number, end = true, face = 'Code') => ({
      ...item(str, x, y, str.length * 5),
      fontFamily: 'monospace',
      fontAscent: 0.7,
      fontDescent: -0.23,
      fontVertical: false,
      fontName: face,
      hasEOL: end
    })
    const listing = [
      mono('label = str(raw).strip()', 54, 132),
      mono('items = fetch(label)', 54, 144),
      mono('chosen = [x for x in items', 54, 156, false),
      mono('if', shape === 'shifted continuation' ? 58 : 99, 168, false, 'Keyword'),
      mono('x[0] == True', shape === 'adjacent column' ? 390 : 114, 168, false),
      mono('and x[1] == True' + (shape === 'unclosed comprehension' ? '' : ']'), 99, 180),
      mono('total = count(chosen)', 54, 192, false),
      mono('return', 54, 204, false, 'Keyword'),
      mono('float(total)', 89, 204)
    ]
    const result = extractDocument(
      document([
        page([
          {
            ...item('An ordinary paragraph introduces the computation.', 50, 112),
            fontName: 'Body'
          },
          ...listing,
          {
            ...item('The follow-up paragraph stays eligible for translation.', 50, 233),
            fontName: 'Body'
          }
        ])
      ])
    )
    const owned = result.units
      .filter((unit) => unit.preserve === 'code' && unit.sourceOnly)
      .flatMap((unit) => unit.items)
      .sort()
    expect(owned).toEqual(shape === 'aligned' ? listing.map((_, i) => '1:' + (i + 1)).sort() : [])
    expect(result.units.find((unit) => unit.items.includes('1:0'))?.sourceOnly).toBeUndefined()
    expect(result.units.find((unit) => unit.items.includes('1:10'))?.sourceOnly).toBeUndefined()
  }
)

test.each(['monospace', 'serif'])(
  'retains a complete computer algebra call between its prose lead and result (%s)',
  (fontFamily) => {
    const command = 'sum(1/(j+4)^2,j=2..infinity);'
    const body = (str: string, y: number, width: number) => ({
      ...item(str, 68, y, width, 10),
      fontName: 'Body',
      fontFamily: 'serif',
      fontVertical: false
    })
    const code = {
      ...item(command, 68, 476, 175, 10),
      fontName: 'Code',
      fontFamily,
      fontVertical: false
    }
    const { units } = extractDocument(
      document([
        page([
          body('We can evaluate the series in Sage:', 452, 210),
          code,
          body('Outputs a numerical estimate after a few seconds.', 500, 240)
        ])
      ])
    )
    const original = units.find((unit) => unit.items.includes('1:1'))
    expect(original?.source).toBe(command)
    expect(original?.preserve).toBe(fontFamily === 'monospace' ? 'code' : undefined)
    expect(original?.sourceOnly).toBe(fontFamily === 'monospace' ? true : undefined)
  }
)

test.each([true, false])(
  'keeps wrapped comparison cells on their own row only with a native caption (%s)',
  (captioned) => {
    const item = (
      str: string,
      x: number,
      y: number,
      width: number,
      height = 10
    ): PdfLayoutTextItem => ({
      str,
      dir: 'ltr',
      width,
      height,
      transform: [height, 0, 0, height, x, y],
      fontName: 'Body',
      fontAscent: 0.8,
      fontDescent: -0.2,
      fontVertical: false,
      hasEOL: true
    })
    const items = [
      item(
        captioned ? 'Table 1: Comparison of instruments' : 'Comparison of instruments',
        90,
        710,
        200
      ),
      item('Instrument', 70, 684, 65),
      item('Measurement scope', 175, 684, 110),
      item('Operational limits', 360, 684, 96)
    ]
    const scopes = [
      ['Tracks changes in surface temperature', 'with a calibrated sensor'],
      ['Captures wider changes in water level', 'during the rainy season'],
      ['Reports average wind direction', 'during the observation window']
    ]
    for (const [n, scope] of scopes.entries()) {
      const y = 666 - n * 36
      items.push(
        item(['Probe Alpha', 'Gauge Beta', 'Vane Gamma'][n], 70, y, 65),
        item(scope[0], 175, y, 165),
        item(scope[1], 175.3, y - 12, 130),
        item('Requires a dry location', 360, y, 124),
        item('for successful deployment', 360, y - 12, 135)
      )
    }
    items.push(item('Measurement Results', 65, 540, 155, 14))
    const { pages } = extractDocument({
      pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
    })
    const cells = pages[0].blocks.filter((block) => block.tableCell)
    expect(cells.filter((cell) => cell.source.startsWith('Requires')).length).toBe(
      captioned ? 3 : 0
    )
    if (captioned) {
      for (const scope of scopes) {
        expect(cells.some((cell) => cell.source === scope.join(' '))).toBe(true)
      }
    }
  }
)

test('preserves separate quantity columns when printed numbers use several fonts', () => {
  const item = (
    str: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    hasEOL = false
  ): PdfLayoutTextItem => ({
    str,
    dir: 'ltr',
    width,
    height: 10,
    transform: [10, 0, 0, 10, x, y],
    fontName,
    fontAscent: 0.8,
    fontDescent: -0.2,
    fontVertical: false,
    hasEOL
  })
  const items = [
    item('Table 1: Archived measurement bundles.', 154, 708, 240, 'Body', true),
    item('Bundle', 150, 685, 32),
    item('Description', 270, 685, 54),
    item('Records', 360, 685, 45),
    item('Size', 446, 685, 18, 'Body', true)
  ]
  const descriptions = ['Coastal temperatures', 'Daily rainfall', 'River water levels']
  for (const [n, description] of descriptions.entries()) {
    const y = 669 - n * 11
    items.push(
      item(['Collection A', 'Collection B', 'Collection C'][n], 150, y, 61),
      item(description, 270, y, 72),
      item(String(12 + n), 375, y, 10, 'Digits'),
      item(',', 385.1, y, 3, 'Punctuation'),
      item('000', 390, y, 15, 'Digits'),
      item(n === 1 ? '200' : '20', n === 1 ? 427 : 421, y, n === 1 ? 15 : 10, 'Digits'),
      item(n === 1 ? 'Bytes' : 'MBytes', n === 1 ? 444 : 433, y, n === 1 ? 20 : 31, 'Body', true)
    )
  }
  const { pages } = extractDocument({
    pages: [{ page: 1, width: 600, height: 800, rotation: 0, items }]
  })
  const cells = pages[0].blocks.filter((block) => block.tableCell)
  for (const description of descriptions) {
    expect(cells.find((cell) => cell.source === description)).toMatchObject({ source: description })
    expect(cells.find((cell) => cell.source === description)?.sourceOnly).toBeUndefined()
  }
  expect(cells.filter((cell) => cell.sourceOnly && /Bytes$/.test(cell.source))).toHaveLength(3)
  expect(cells.filter((cell) => cell.sourceOnly && /000$/.test(cell.source))).toHaveLength(3)
})

test.each([true, false])(
  'releases a native connective that introduces a protected equality (prose follows: %s)',
  (proseFollows) => {
    const run = (
      text: string,
      x: number,
      y: number,
      width: number,
      fontName = 'Body',
      size = 9
    ): PdfLayoutTextItem => ({
      ...item(text, 50 + x, 660 + y, width, size, false),
      transform: [size * 0.981, 0, 0, size, 50 + x, 660 + y],
      fontName,
      fontFamily: 'sans-serif',
      fontAscent: fontName === 'Greek' ? 0.482 : 0.715,
      fontDescent: -0.282,
      fontVertical: false
    })
    const items = [
      run('where', 0, 0, 24.2),
      run(' ', 24.2, 0, 2.95),
      run('K', 27.09, 0, 2.99, 'Italic'),
      run('ref', 30.01, -1.88, 9.05, 'Italic', 7),
      run(' ', 39.06, -1.88, 3.2, 'Italic', 7),
      run('=', 42.26, 0, 7.27, 'Symbol', 9.34),
      run(' ', 49.53, 0, 2.61, 'Symbol', 9.34),
      run('2', 52.13, 0, 4.4),
      run('K', 57.18, 0, 2.99, 'Italic'),
      run('2', 60.59, 3.25, 3.49, 'Body', 7),
      run('/', 64.69, 0, 5.43),
      run('σ', 70.35, 0, 5.48, 'Greek'),
      run(' ', 75.83, 0, 2.36, 'Greek'),
      { ...run('is the nominal scale factor of the sensor', 78.19, 0, 171.4), hasEOL: true }
    ]
    if (!proseFollows) items[0].hasEOL = true
    const { units } = extractDocument(document([page(items)]))
    const connective = units.find((unit) => unit.items.includes('1:0'))
    const relation = units.find((unit) => unit.items.includes('1:5'))
    if (proseFollows) {
      expect(connective).toMatchObject({ source: 'where', items: ['1:0'] })
      expect(connective?.sourceOnly).toBeUndefined()
      expect(relation).toMatchObject({ preserve: 'formula', sourceOnly: true })
      expect(relation?.items).toEqual(['1:2', '1:3', '1:5', '1:7', '1:8', '1:9', '1:10', '1:11'])
    }
    expect(units.flatMap((unit) => unit.items).sort()).toEqual(
      items.flatMap((run, index) => (run.str.trim() ? ['1:' + index] : [])).sort()
    )
  }
)

test('keeps wrapped frequency and angle ranges in their prose paragraph', () => {
  const run = (
    text: string,
    x: number,
    y: number,
    width: number,
    fontName = 'Body',
    size = 12,
    eol = false
  ): PdfLayoutTextItem => ({ ...item(text, x, y, width, size, eol), fontName })
  const items = [
    run(
      'Measurements were recorded at each position across a broad',
      60,
      380,
      468,
      'Body',
      12,
      true
    ),
    run('band (8-', 60, 400, 49),
    run('15', 109, 400, 14),
    run('Hz, a full period), and captured with a wide', 126, 400, 402, 'Body', 12, true),
    run('coverage (', 60, 420, 52),
    run('5', 112, 420, 6, 'Symbols'),
    run('°', 118, 416, 3, 'Symbols', 8.5),
    run('-', 124, 420, 4),
    run('70', 131, 420, 12, 'Symbols'),
    run('°', 143, 416, 3, 'Symbols', 8.5),
    run(') over the entire observation window at each point', 146.5, 420, 381.5, 'Body', 12, true),
    run('while the sensor position remained fixed.', 60, 440, 225, 'Body', 12, true)
  ]
  const { units } = extractDocument(document([page(items)]))
  expect(units).toHaveLength(1)
  expect(units[0].source).toMatch(/band \(8-15 Hz, a full period\), and captured with a wide/u)
  expect(units[0].source).toMatch(/wide coverage \(5°\s*-\s*70°\s*\) over/u)
  expect(units[0].sourceOnly).toBeUndefined()
  expect(units[0].items).toEqual(items.map((_, i) => `1:${i}`))
})
