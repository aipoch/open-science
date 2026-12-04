import { expect, it } from 'vitest'
import { numberedListings, withoutListingEcho } from '../../src/reader/numbered-listing.js'
import type { PDFPageProxy } from 'pdfjs-dist'

it.each([
  ['SQL', ['SELECT name, score', 'FROM results', 'WHERE score > 5;'], true],
  ['shell', ['$ cd example', '$ ls -l'], true],
  ['python', ['samples = load_data()', 'if samples:', '    plot(samples);'], true],
  [
    'plain text',
    ['Two equal columns describe results.', 'The next line explains variance.'],
    false
  ],
  ['equation', ['x = 1', 'y = 2'], false],
  ['column collision', ['query(items);', 'store(items);'], false]
] as const)(
  'detects unnumbered listings, preserving adjacent prose: %s',
  (label, lines, expected) => {
    const viewport = {
      width: 600,
      height: 800,
      convertToViewportPoint: (x: number, y: number) => [x, 800 - y]
    } as ReturnType<PDFPageProxy['getViewport']>
    const items = [...lines, 'The paragraph below remains translatable.'].map((s, i) => ({
      str: s.trim(),
      dir: 'ltr' as const,
      width: s.trim().length * 4,
      height: 8,
      transform: [
        8,
        0,
        0,
        8,
        label === 'column collision' && i === 1 ? 350 : 65 + (s.length - s.trimStart().length) * 4,
        500 - i * 11
      ],
      fontName: i < lines.length ? 'mono' : 'body',
      hasEOL: true
    }))
    const content = {
      items,
      styles: { mono: { fontFamily: 'monospace' }, body: { fontFamily: 'serif' } },
      lang: null
    } as unknown as Awaited<ReturnType<PDFPageProxy['getTextContent']>>
    const units = items.map((t, index) => ({
      id: String(index),
      source: t.str,
      fragments: [
        {
          pageNumber: 1,
          rect: { x: t.transform[4] / 600, y: 0, width: 0.3, height: 0.01 },
          items: [{ index, text: t.str }]
        }
      ]
    }))
    expect(numberedListings(content, viewport, units, 1).map((l) => l.ids)).toEqual(
      expected ? [lines.map((_, i) => String(i))] : []
    )
  }
)
it.each([true, false])(
  'requires a continuous numbered code column: continuous=%s',
  (continuous) => {
    const viewport = {
      width: 400,
      height: 500,
      convertToViewportPoint: (x: number, y: number) => [x, 500 - y]
    } as ReturnType<PDFPageProxy['getViewport']>
    const items = ['let item = 3;', '// description', 'item++;', 'return item;'].flatMap((t, i) =>
      [String(!continuous && i === 2 ? 8 : i + 1), t].map((str, j) => ({
        str,
        dir: 'ltr' as const,
        width: j ? 65 : 4,
        height: 8,
        transform: [8, 0, 0, 8, j ? 120 : 100, 400 - i * 10],
        fontName: j ? 'code' : 'number',
        hasEOL: !!j
      }))
    )
    const content = { items, styles: {}, lang: null } as Awaited<
      ReturnType<PDFPageProxy['getTextContent']>
    >
    const units = items.map((t, index) => ({
      id: String(index),
      source: t.str,
      fragments: [
        {
          pageNumber: 1,
          rect: { x: 0, y: 0, width: 1, height: 1 },
          items: [{ index, text: t.str }]
        }
      ]
    }))
    expect(numberedListings(content, viewport, units, 1).length).toBe(continuous ? 1 : 0)
  }
)
it('never deletes a partial or repeated listing echo from translated prose', () => {
  const echo = '4 return 7'
  expect(withoutListingEcho('前。4 return 7 后。', echo)).toBe('前。 后。')
  for (const s of ['14 return 7', '4 return 70', '4 return 7；4 return 7'])
    expect(withoutListingEcho(s, echo)).toBe(s)
})
