import { expect, it } from 'vitest'
import { captionedContentPanels } from '../../src/reader/captioned-content-panels.js'
import type {
  PdfTranslationSource,
  PdfTranslationFragment
} from '../../src/reader/extraction/source.js'
const box = (
  x: number,
  y: number,
  width: number,
  height = 0.012
): PdfTranslationFragment['rect'] => ({ x, y, width, height })
const unit = (
  id: string,
  r: PdfTranslationFragment['rect']
): PdfTranslationSource['units'][number] => ({
  id,
  source: id,
  fragments: [{ pageNumber: 1, rect: r, items: [] }]
})

it.each(['complete', 'mixed-owner', 'unclaimed', 'gap'] as const)(
  'preserves long column-major units inside a complete ruled table: %s',
  (variant) => {
    const native = [0.111, 0.15, 0.18, 0.21].flatMap((y, row) =>
      [0.12, 0.53].map((x, col) => ({
        index: row * 2 + col,
        text: `Recorded value ${row} in column ${col}`,
        r: box(x, y, 0.2)
      }))
    )
    const units = [
      unit('Table 4', box(0.1, 0.079, 0.04)),
      unit('Annual inventory', box(0.1, 0.092, 0.2))
    ]
    for (const col of [0, 1]) {
      const cells = native.filter((n) => n.index % 2 === col)
      units.push({
        id: `col${col}`,
        source: cells.map((c) => c.text).join(' '),
        fragments: [
          {
            pageNumber: 1,
            rect: box(cells[0].r.x, 0.111, 0.2, 0.111),
            items: cells.map(({ index, text }) => ({ index, text }))
          }
        ]
      })
    }
    if (variant === 'mixed-owner')
      units[2] = {
        ...units[2],
        fragments: [...units[2].fragments, { pageNumber: 2, rect: box(0.1, 0.1, 0.2), items: [] }]
      }
    if (variant === 'unclaimed')
      native.push({ index: 99, text: 'unassigned', r: box(0.8, 0.19, 0.02) })
    const rules = [
      box(0.1, 0.105, 0.75, 0.001),
      box(0.1, 0.135, 0.46, 0.001),
      box(variant === 'gap' ? 0.58 : 0.51, 0.135, variant === 'gap' ? 0.27 : 0.34, 0.001),
      box(0.1, 0.24, 0.75, 0.001)
    ]
    expect(captionedContentPanels(units, 1, rules, [], native).map((p) => p.ids)).toEqual(
      variant === 'complete' ? [['col0', 'col1']] : []
    )
  }
)
it.each(['joined', 'missing-piece', 'paragraph', 'crossing'] as const)(
  'keeps a captioned table with independently aligned rows: %s',
  (variant) => {
    const table = [
      unit('T A B L E 4  Sales by month', box(0.1, 0.08, 0.3)),
      unit('Month', box(0.11, 0.12, 0.1)),
      unit('Units', box(0.5, 0.12, 0.1)),
      unit('January', box(0.11, 0.17, 0.1)),
      unit('7', box(0.5, 0.17, 0.06)),
      unit('February', box(0.11, 0.2, 0.1)),
      unit('19', box(0.5, 0.2, 0.06)),
      unit('Definitions', box(0.1, 0.27, 0.5))
    ]
    if (variant === 'paragraph') table.splice(1, 6, unit('Regular text.', box(0.1, 0.16, 0.75)))
    if (variant === 'crossing') table.push(unit('Overflow', box(0.84, 0.19, 0.08)))
    const rules = [
      box(0.1, 0.1, 0.75, 0.001),
      box(0.1, 0.145, 0.35, 0.001),
      box(
        variant === 'missing-piece' ? 0.49 : 0.45,
        0.145,
        variant === 'missing-piece' ? 0.36 : 0.4,
        0.001
      ),
      box(0.1, 0.25, 0.75, 0.001)
    ]
    expect(captionedContentPanels(table, 1, rules, []).map((v) => v.ids)).toEqual(
      variant === 'joined' ? [table.slice(1, -1).map((u) => u.id)] : []
    )
  }
)
it.each(['aligned', 'other-column', 'no-header-divider', 'not-a-grid', 'crossing'] as const)(
  'keeps aligned cells above a caption with no outer frame: %s',
  (variant) => {
    const units = [
      unit('Cultivar', box(0.54, 0.18, 0.08)),
      unit('Count', box(0.75, 0.18, 0.06)),
      unit('Alpha', box(0.54, 0.212, 0.06)),
      unit('18', box(0.76, 0.212, 0.03)),
      unit('Beta', box(0.54, 0.23, 0.06)),
      unit('23', box(0.76, 0.23, 0.03)),
      unit('Table 12: Observations', box(0.56, 0.25, 0.28))
    ]
    const rules = [box(0.5, 0.2, 0.4, 0.001), box(0.5, 0.203, 0.4, 0.001)]
    if (variant === 'other-column') rules.splice(1, 0, box(0.08, 0.202, 0.22, 0.001))
    if (variant === 'no-header-divider') rules.pop()
    if (variant === 'not-a-grid')
      units.splice(2, 4, unit('One paragraph of prose.', box(0.52, 0.214, 0.35)))
    if (variant === 'crossing')
      units.push(unit('A sentence crossing the column boundary.', box(0.2, 0.21, 0.35)))
    expect(captionedContentPanels(units, 1, rules, []).map((t) => t.ids)).toEqual(
      variant === 'aligned' || variant === 'other-column'
        ? [units.slice(0, -1).map((u) => u.id)]
        : []
    )
  }
)

it.each(['single', 'neighbor', 'ambiguous'] as const)(
  'keeps panel lettering and wrapped labels with a raster without absorbing nearby prose: %s',
  (variant) => {
    const units = [
      unit('F I G U R E 2. Yield', box(0.1, 0.52, 0.6)),
      unit('20', box(0.2, 0.2, 0.03)),
      unit('(a)', box(0.08, 0.094, 0.025)),
      unit('A different paragraph.', box(0.75, 0.22, 0.2))
    ]
    if (variant === 'neighbor')
      units.push(unit('Neighboring prose extends beyond the panel.', box(0.08, 0.14, 0.8)))
    if (variant === 'ambiguous') units.push(unit('Figure 3. Other', box(0.12, 0.52, 0.3)))
    expect(
      captionedContentPanels(units, 1, [], [box(0.1, 0.1, 0.6, 0.4)]).map((p) => p.ids)
    ).toEqual(variant === 'single' ? [['20', '(a)']] : [])
  }
)
