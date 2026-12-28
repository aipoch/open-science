import { expect, it } from 'vitest'
import { bottomVectorFigures } from '../../src/reader/bottom-vector-figure.js'
import type {
  PdfTranslationFragment,
  PdfTranslationSource
} from '../../src/reader/extraction/source.js'
type Rect = PdfTranslationFragment['rect']
const r = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height })
const unit = (source: string, rect: Rect): PdfTranslationSource['units'][number] => ({
  id: source,
  source,
  fragments: [{ pageNumber: 1, rect, items: [] }]
})
it.each(['clip', 'axes', 'crossing', 'two-captions', 'no-paint', 'prose-reference'] as const)(
  'requires an isolated captioned vector panel: %s',
  (variant) => {
    const core = r(0.2, 0.2, 0.44, 0.22),
      clip = r(0.14, 0.15, 0.55, 0.32),
      cap = unit(
        variant === 'prose-reference' ? 'Figure 12 shows the experiment.' : 'Fig. 12: Measurements',
        r(0.31, 0.48, 0.23, 0.016)
      ),
      labels = [
        unit('Group A', r(0.24, 0.25, 0.08, 0.012)),
        unit('18', r(0.16, 0.24, 0.03, 0.013)),
        unit('Time', r(0.36, 0.44, 0.05, 0.014))
      ],
      units = [
        ...labels,
        cap,
        unit('Prose below the caption.', r(0.14, 0.52, 0.4, 0.025)),
        unit('Next column', r(0.75, 0.26, 0.2, 0.02))
      ],
      paint = [r(0.21, 0.22, 0.05, 0.04), r(0.32, 0.23, 0.06, 0.1), r(0.47, 0.3, 0.12, 0.08)]
    if (variant === 'crossing') units.push(unit('Neighbor', r(0.08, 0.2, 0.1, 0.05)))
    if (variant === 'two-captions')
      units.push(unit('Figure 13: Second', r(0.34, 0.486, 0.16, 0.015)))
    const result = bottomVectorFigures(
      units,
      1,
      variant === 'axes' ? [] : [clip],
      [core],
      variant === 'no-paint' ? [] : paint
    )
    expect(result.map((p) => p.ids)).toEqual(
      variant === 'clip' || variant === 'axes' ? [labels.map((l) => l.id)] : []
    )
  }
)
