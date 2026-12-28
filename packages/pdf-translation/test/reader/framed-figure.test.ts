import { expect, it } from 'vitest'
import { framedFigures } from '../../src/reader/framed-figure.js'
import type { PdfTranslationFragment } from '../../src/reader/extraction/source.js'

it.each([
  'left',
  'right',
  'no-frame',
  'no-plot',
  'misaligned',
  'words-only',
  'crossing',
  'prose',
  'verified-overhang'
] as const)('preserves a bounded figure without relying on numeric lanes: %s', (variant) => {
  const x = variant === 'right' ? 0.55 : 0.05
  const box = (
    offset: number,
    y: number,
    width: number,
    height: number
  ): PdfTranslationFragment['rect'] => ({ x: x + offset, y, width, height })
  const frag = (rect: PdfTranslationFragment['rect']): PdfTranslationFragment => ({
    pageNumber: 1,
    rect,
    items: []
  })
  const item = (
    id: string,
    source: string,
    rect: PdfTranslationFragment['rect']
  ): { id: string; source: string; fragments: PdfTranslationFragment[] } => ({
    id,
    source,
    fragments: [frag(rect)]
  })
  const title = item('title', 'Figure 4. Output by cycle', box(0, 0.12, 0.25, 0.02)),
    note = item('note', 'Description of the experiment.', box(0, 0.53, 0.35, 0.02)),
    neighbor = item('side', 'Neighboring text', box(0.41, 0.35, 0.1, 0.02))
  const cells = Array.from({ length: 9 }, (_, i) =>
    item(
      String(i),
      variant === 'words-only' ? `Stage ${String.fromCharCode(65 + i)}` : String(i),
      box(
        0.05 + (i % 3) * 0.14 + (variant === 'misaligned' && i === 8 ? 0.03 : 0),
        [0.39, 0.45, 0.48][Math.floor(i / 3)],
        0.025,
        0.01
      )
    )
  )
  const units = [title, ...cells, note, neighbor]
  if (variant === 'crossing') units.push(item('cross', 'Text', box(0.35, 0.3, 0.1, 0.02)))
  if (variant === 'verified-overhang') cells[0].fragments[0] = frag(box(0.05, 0.39, 0.45, 0.01))
  if (variant === 'prose')
    units.push(
      item(
        'paragraph',
        'A passage of regular text that should remain in the flow of the translated document.',
        box(0.02, 0.3, 0.3, 0.03)
      )
    )
  const regions = framedFigures(
    units,
    1,
    title.fragments,
    variant === 'no-frame' ? [] : [box(0, 0.145, 0.4, 0), box(0, 0.52, 0.4, 0)],
    variant === 'no-plot' ? [] : [box(0.04, 0.17, 0.32, 0.21)],
    variant === 'verified-overhang' ? () => box(0.05, 0.39, 0.025, 0.01) : undefined
  )
  expect(regions.map((r) => r.ids)).toEqual(
    ['left', 'right', 'misaligned', 'words-only', 'verified-overhang'].includes(variant)
      ? [cells.map((c) => c.id)]
      : []
  )
})
