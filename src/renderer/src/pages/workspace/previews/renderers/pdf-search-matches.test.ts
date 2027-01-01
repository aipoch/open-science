import { describe, expect, it } from 'vitest'

import {
  countPdfSearchOccurrences,
  findPdfSearchOccurrences,
  resolvePdfSearchMatch
} from './pdf-search-matches'
import { isPdfFigureBodySearchMatch, isPdfFigureSearchMatch } from './pdf-figure-index'

describe('PDF search match summaries', () => {
  it('represents repeated matches with one bounded page summary', () => {
    expect(countPdfSearchOccurrences('a'.repeat(100_000), 'a')).toBe(100_000)
    expect(
      resolvePdfSearchMatch(
        [
          { pageNumber: 3, count: 100_000 },
          { pageNumber: 8, count: 2 }
        ],
        100_001
      )
    ).toEqual({ pageNumber: 8, occurrence: 1 })
  })

  it('proves alias merging is necessary for mixed figure references', () => {
    const text = 'Figure 3 appears first. Fig. 3 appears second.'

    expect(countPdfSearchOccurrences(text.toLocaleLowerCase(), 'figure 3')).toBe(1)
    expect(findPdfSearchOccurrences(text.toLocaleLowerCase(), ['Figure 3', 'Fig. 3'])).toEqual([
      { query: 'Figure 3', occurrence: 0 },
      { query: 'Fig. 3', occurrence: 0 }
    ])
  })

  it('resolves merged aliases in document order for next-match navigation', () => {
    const matches = findPdfSearchOccurrences(
      'Fig. 3 first. Figure 3 second. Fig. 3 third.'.toLocaleLowerCase(),
      ['Figure 3', 'Fig. 3']
    )
    const page = { pageNumber: 1, count: matches.length, matches }

    expect(resolvePdfSearchMatch([page], 0)).toEqual({
      pageNumber: 1,
      query: 'Fig. 3',
      occurrence: 0
    })
    expect(resolvePdfSearchMatch([page], 1)).toEqual({
      pageNumber: 1,
      query: 'Figure 3',
      occurrence: 0
    })
    expect(resolvePdfSearchMatch([page], 2)).toEqual({
      pageNumber: 1,
      query: 'Fig. 3',
      occurrence: 1
    })
  })

  it('uses the figure boundary predicate to reject longer figure numbers', () => {
    const text = 'Figure 30 is different. Figure 3 is the target.'.toLocaleLowerCase()

    expect(countPdfSearchOccurrences(text, 'figure 3')).toBe(2)
    expect(findPdfSearchOccurrences(text, ['Figure 3'], isPdfFigureSearchMatch)).toEqual([
      { query: 'Figure 3', occurrence: 0 }
    ])
  })

  it('skips a caption label while keeping a body sentence on the same page', () => {
    const text =
      'Figure 3. Afternoon temperature along shaded and exposed routes.\nFigure 3 shows the temperature difference.'
    expect(
      findPdfSearchOccurrences(text.toLocaleLowerCase(), ['Figure 3'], isPdfFigureBodySearchMatch)
    ).toEqual([{ query: 'Figure 3', occurrence: 0 }])
  })

  it('matches compact and plural figure references', () => {
    const text = 'Fig.3 first. Figs. 3 and 4 second. Figures 3 and 4 third.'
    expect(
      findPdfSearchOccurrences(
        text.toLocaleLowerCase(),
        ['Figure 3', 'Fig. 3', 'Fig.3', 'Figs. 3', 'Figures 3'],
        isPdfFigureBodySearchMatch
      )
    ).toHaveLength(3)
  })

  it.each([
    'Figure 3–5 is combined. Figure 3 is the target.',
    'Figure 3, 4 are compared. Figure 3 is the target.',
    'Figure 3 to 5 are combined. Figure 3 is the target.',
    'Figure 3 through 5 are combined. Figure 3 is the target.',
    '图 3 至 5 是合并结果。图 3 是目标。'
  ])('keeps multi-figure references in %s', (value) => {
    const text = value.toLocaleLowerCase()
    const query = value.startsWith('图') ? '图 3' : 'Figure 3'

    expect(findPdfSearchOccurrences(text, [query], isPdfFigureSearchMatch)).toHaveLength(2)
  })

  it('keeps Chinese figure references inside the numbered boundary', () => {
    expect(
      findPdfSearchOccurrences(
        '图 30 显示另一组结果。'.toLocaleLowerCase(),
        ['图 3'],
        isPdfFigureSearchMatch
      )
    ).toEqual([])
  })
})
