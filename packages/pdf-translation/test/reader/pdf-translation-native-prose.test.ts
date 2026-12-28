import { readPdfTranslationCases } from '../fixtures/read-cases'
/* eslint-disable @typescript-eslint/explicit-function-return-type -- infer synthetic fixture helpers */
import { expect, it as test } from 'vitest'
import { groupPdfTranslationPages as extractDocument } from '../../src/reader/layout/layout.js'
import {
  type LayoutUnit,
  type PdfLayoutPage,
  type PdfLayoutTextItem
} from '../../src/reader/layout/types.js'

const document = (pages: PdfLayoutPage[]) => ({ id: 'synthetic', sha256: 'fixture', pages })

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
