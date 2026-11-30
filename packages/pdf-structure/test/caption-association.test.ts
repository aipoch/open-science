import { expect, it } from 'vitest'
import { pathToFileURL } from 'node:url'
import { resolve } from './paths'
import { readPdfFixture } from './read-fixture'

const { findCaptionCandidates, groupPageLines } = await import(
  pathToFileURL(resolve('resources/caption/group.mjs')).href
)
const { captionKind } = await import(
  pathToFileURL(resolve('resources/shared/caption-kind.mjs')).href
)
const { associateTableNotes } = await import(
  pathToFileURL(resolve('resources/table/notes/associate.mjs')).href
)
const { associateFigures, associateTableCaptions } = await import(
  pathToFileURL(resolve('resources/figure/association.mjs')).href
)
it('keeps a native line continuing an open external figure reference in its paragraph', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    rotation: 0,
    invalidGraphicsBounds: 0,
    graphicsBounds: [],
    lines: [
      'The preceding measurements are given in the cited experiment (see',
      'Figure 6 therein and the accompanying correction [9]). In that example, each',
      'curve includes several independently measured components.'
    ].map((text, n) => ({ text, x: 50, y: 100 + n * 16, width: 450, height: 12, fontSize: 12 }))
  }
  expect(findCaptionCandidates([page])).toEqual([])
  for (const change of ['closed sentence', 'detached title', 'separator', 'different font']) {
    const other = structuredClone(page)
    if (change === 'closed sentence')
      other.lines[0].text = 'The preceding measurements are described in the cited experiment.'
    if (change === 'detached title') other.lines[0].y = 70
    if (change === 'different font') other.lines[0].fontSize = 10
    const rules = change === 'separator' ? new Map([[1, [[40, 114, 520, 114]]]]) : new Map()
    expect(findCaptionCandidates([other], rules).some((c) => c.page === 1)).toBe(true)
  }
})

const multilineFigureCaption = (title: string): ReturnType<typeof JSON.parse> => ({
  pageNumber: 1,
  width: 600,
  height: 800,
  invalidGraphicsBounds: 0,
  lines: [title, 'demonstrate the response across the measured conditions.'].map((text, n) => ({
    text,
    x: 50,
    y: 250 + n * 14,
    width: 300,
    height: 10,
    fontSize: 10
  })),
  graphicsBounds: [{ kind: 'image', normalizedRect: [50 / 600, 50 / 800, 350 / 600, 235 / 800] }]
})

function leftCaptionStack(prefix = ''): ReturnType<typeof JSON.parse> {
  const captions = [80, 190, 300].map((y, n) => ({
    page: 1,
    lines: [`Table ${prefix}${n + 1}. Independent measurements.`],
    rect: [50, y, 200, y + 10]
  }))
  const tables = [100, 210, 320].map((y) => ({ rect: [50, y + 13, 450, y + 79] }))
  const rules = [100, 210, 320].flatMap((y) =>
    [y, y + 20, y + 80].map((edge) => [50, edge, 450, edge])
  )
  const lines = [100, 210, 320].flatMap((y) =>
    ['Method Score', 'A 12 14', 'B 23 25', 'C 34 36'].map((text, n) => ({
      text,
      x: 60,
      y: y + 5 + n * 20,
      width: 250,
      height: 10,
      fontSize: 10
    }))
  )
  lines.push(
    ...captions.map((c) => ({
      text: c.lines[0],
      x: 50,
      y: c.rect[1],
      width: 150,
      height: 10,
      fontSize: 10
    }))
  )
  return {
    page: {
      pageNumber: 1,
      width: 600,
      height: 800,
      invalidGraphicsBounds: 0,
      graphicsBounds: [],
      lines
    },
    tables,
    captions,
    rules
  }
}

it('reserves short flush-left titles for complete consecutive native table frames', () => {
  const f = leftCaptionStack(),
    before = structuredClone(f)
  expect(
    associateTableCaptions(f.page, f.tables, f.captions, f.rules).map((c) => c.caption)
  ).toEqual(f.captions)
  expect(f).toEqual(before)
})

it.each(['A', 'S', 'B', 'Z'])(
  'preserves independent %s-series captions on complete consecutive native frames',
  (prefix) => {
    const f = leftCaptionStack(prefix),
      before = structuredClone(f)
    expect(
      associateTableCaptions(f.page, f.tables, f.captions, f.rules).map((c) => c.caption)
    ).toEqual(f.captions)
    expect(f).toEqual(before)
  }
)

it.each(['mixed-series', 'nonconsecutive', 'missing-opening', 'foreign-corridor'])(
  'requires the same independent native proof for appendix captions: %s',
  (change) => {
    const f = leftCaptionStack('A')
    if (change === 'mixed-series') f.captions[1].lines[0] = 'Table S2. Independent measurements.'
    if (change === 'nonconsecutive') f.captions[1].lines[0] = 'Table A9. Independent measurements.'
    if (change === 'missing-opening')
      f.rules = f.rules.filter((_: unknown, i: number) => i % 3 !== 0)
    if (change === 'foreign-corridor')
      f.page.lines.push({
        text: 'Independent prose',
        x: 60,
        y: 92,
        width: 100,
        height: 5,
        fontSize: 5
      })
    expect(
      associateTableCaptions(f.page, f.tables, f.captions, f.rules).map((c) => c.caption)
    ).not.toEqual(f.captions)
  }
)

it.each(['B', 'Z'])('keeps distinct %s-series caption stacks separate', (prefix) => {
  const f = leftCaptionStack(prefix)
  f.captions[1].lines[0] = 'Table A2. Independent measurements.'
  expect(
    associateTableCaptions(f.page, f.tables, f.captions, f.rules).map((c) => c.caption)
  ).not.toEqual(f.captions)
})

it.each([
  'nonconsecutive',
  'missing-opening',
  'missing-separator',
  'foreign-corridor',
  'duplicate-title',
  'offset-left'
])('requires independent complete left-caption stack evidence: %s', (change) => {
  const f = leftCaptionStack()
  if (change === 'nonconsecutive') f.captions[1].lines[0] = 'Table 9. Independent measurements.'
  if (change === 'missing-opening') f.rules = f.rules.filter((_: unknown, i: number) => i % 3 !== 0)
  if (change === 'missing-separator')
    f.rules = f.rules.filter((_: unknown, i: number) => i % 3 !== 1)
  if (change === 'foreign-corridor')
    f.page.lines.push({
      text: 'Independent prose',
      x: 60,
      y: 92,
      width: 100,
      height: 5,
      fontSize: 5
    })
  if (change === 'duplicate-title') f.captions.push(structuredClone(f.captions[0]))
  if (change === 'offset-left') {
    f.captions[0].rect[0] += 20
    f.captions[0].rect[2] += 20
  }
  expect(
    associateTableCaptions(f.page, f.tables, f.captions, f.rules).map((c) => c.caption)
  ).not.toEqual(f.captions.slice(0, 3))
})

it('reserves the footer of an independently closed missed plate before matching two native numeric tables', () => {
  const line = (
    text: string,
    y: number,
    x = 60,
    width = 140
  ): { text: string; x: number; y: number; width: number; height: number; fontSize: number } => ({
    text,
    x,
    y,
    width,
    height: 10,
    fontSize: 10
  })
  const captions = [170, 310, 450].map((y, n) => ({
    page: 1,
    lines: [`Table ${n + 1}. Anonymous comparison.`],
    rect: [50, y, 250, y + 10]
  }))
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    graphicsBounds: [],
    lines: [
      line('Literal header', 19),
      ...[45, 60, 75, 90, 105, 120, 135].map((y) => line('Quoted content', y)),
      ...[210, 350].flatMap((y) => [
        line('Method Score', y + 3),
        ...[30, 45, 60].map((d) => line('A 12 14', y + d))
      ]),
      ...captions.map((c) => line(c.lines[0], c.rect[1], c.rect[0], 200))
    ]
  }
  const rules = [
    [50, 20, 250, 20],
    [50, 40, 250, 40],
    [50, 160, 250, 160],
    ...[210, 350].flatMap((y) => [y, y + 20, y + 90].map((b) => [50, b, 250, b]))
  ]
  const tables = [{ rect: [50, 210, 250, 300] }, { rect: [50, 350, 250, 440] }]
  const before = structuredClone({ page, captions, rules, tables })
  expect(
    associateTableCaptions(page, tables, captions, rules).map((c) => c.caption?.lines)
  ).toEqual(captions.slice(1).map((c) => c.lines))
  expect({ page, captions, rules, tables }).toEqual(before)
})

it.each(['Figure 1b. Results', 'Fig. 1b. Results'])(
  'associates the complete native multiline caption after its first line is accepted: %s',
  (title) => {
    const page = multilineFigureCaption(title),
      before = structuredClone(page),
      captions = findCaptionCandidates([page])
    expect(captions).toHaveLength(1)
    expect(captions[0].lines).toEqual(page.lines.map((line: { text: string }) => line.text))
    const figures = associateFigures(page, captions)
    expect(figures).toHaveLength(1)
    expect(figures[0].caption).toEqual(captions[0])
    expect(figures[0].rect).toEqual([50, 50, 350, 235])
    expect(page).toEqual(before)
  }
)

it('rejects a page-sized figure label that has no same-page graphic witness', () => {
  const page = {
    pageNumber: 2,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    graphicsBounds: [],
    lines: Array.from({ length: 16 }, (_, n) => ({
      text: n === 0 ? 'Figure 2. Prior-page illustration.' : 'Body continuation text.',
      x: 60,
      y: 90 + n * 42,
      width: 250,
      height: 10,
      fontSize: 10
    }))
  }
  const captions = [
    {
      page: 2,
      lines: page.lines.map((line) => line.text),
      rect: [60, 90, 310, 760]
    }
  ]
  expect(associateFigures(page, captions)).toEqual([])
})

it.each(['Figure 1b. Results demonstrate a measured effect.', 'Fig. 1b. Results show the effect.'])(
  'retains first-line prose rejection during figure association: %s',
  (title) => {
    const page = multilineFigureCaption(title)
    expect(findCaptionCandidates([page])).toEqual([])
    expect(
      associateFigures(page, [
        { page: 1, lines: [title, page.lines[1].text], rect: [50, 250, 350, 274] }
      ])
    ).toEqual([])
  }
)

it('retains the complete multiline facing-page exclusion after accepting the figure title', () => {
  const page = multilineFigureCaption('Figure 1b. Results'),
    caption = {
      page: 1,
      lines: [page.lines[0].text, `${page.lines[1].text} (facing page)`],
      rect: [50, 250, 350, 274]
    }
  expect(associateFigures(page, [caption])).toEqual([])
})

const splitFigureHeading = (): ReturnType<typeof JSON.parse> =>
  readPdfFixture('test/fixtures/branching-flowchart.jsonl')

it('associates an independently grouped native figure label with its immediate title', () => {
  const f = splitFigureHeading(),
    before = structuredClone(f),
    captions = findCaptionCandidates([f.page])
  expect(captions).toEqual(f.captions)
  expect(captions[0].lines).toEqual(['Figure 1.', 'CONSORT diagram.'])
  const figures = associateFigures(f.page, captions, f.tables)
  expect(figures).toHaveLength(1)
  expect(figures[0].caption).toEqual(captions[0])
  expect(figures[0].rect).toEqual([80.192125, 95.10697265625001, 441.0566875, 475.53486328125])
  expect(figures[0].graphicsCount).toBe(17)
  expect(f).toEqual(before)
})

it.each(['Figure 1.', 'Fig. 1.', 'Fig 1:', 'Figure S1.', 'Figure SM1.'])(
  'classifies only the immediate title of a split numbered figure label: %s',
  (label) => {
    const f = splitFigureHeading()
    f.captions[0].lines = [label, 'CONSORT diagram.', 'Results demonstrate the measured response.']
    expect(captionKind(label)).toBeUndefined()
    const figures = associateFigures(f.page, f.captions, f.tables)
    expect(figures).toHaveLength(1)
    expect(figures[0].caption).toEqual(f.captions[0])
    expect(figures[0].rect).toBeDefined()
  }
)

it.each([
  ['Figure 1.'],
  ['Figure 1.', ''],
  ['Figure 1.', '   '],
  ['Figure 1.', '', 'CONSORT diagram.'],
  ['Figure 1.', 'As shown in the figure, the response is stable.'],
  ['Figure 1.', 'In our study, the baseline is unchanged.'],
  ['Fig. 1.', 'Thus, the result is larger.'],
  ['Figure 1.', 'CONSORT diagram. (facing page)'],
  ['Figure.', 'CONSORT diagram.'],
  ['Figure Title.', 'CONSORT diagram.'],
  ['Figure 1 shows a measured response.', 'CONSORT diagram.'],
  ['Figure IV.', 'CONSORT diagram.'],
  ['Fig. IV.', 'CONSORT diagram.']
])('refuses unsupported or prose split-heading evidence: %s', (...lines) => {
  const f = splitFigureHeading()
  f.captions[0].lines = lines
  expect(associateFigures(f.page, f.captions, f.tables)).toEqual([])
})

const repeatedTableNumber = (): ReturnType<typeof JSON.parse> =>
  readPdfFixture('test/fixtures/source-grids/repeated-number-above-described-table.jsonl')

const spacedDefinitionCaption = (): ReturnType<typeof JSON.parse> =>
  readPdfFixture('test/fixtures/source-grids/double-spaced-caption-definition-tail.jsonl')

it('retains the closed double-spaced definition tail of an accepted unfinished table caption', () => {
  const f = spacedDefinitionCaption()
  const caption = associateTableCaptions(f.page, f.tables, f.candidates)[0].caption
  expect(caption.lines).toEqual(f.page.lines.map((l: { text: string }) => l.text))
  expect(caption.rect[3]).toBeCloseTo(365.74)
})

it.each([
  'completed-title',
  'single-definition',
  'closed-definition',
  'capitalized-tail',
  'open-tail',
  'different-font',
  'shifted-tail',
  'uneven-leading',
  'intervening-text'
])('keeps the original caption without closed native definition evidence: %s', (change) => {
  const f = spacedDefinitionCaption()
  if (change === 'completed-title') {
    f.candidates[0].lines[0] += '.'
    f.page.lines[0].text += '.'
  }
  if (change === 'single-definition') f.page.lines[1].text = 'treatment. CC ='
  if (change === 'closed-definition') f.page.lines[1].text += ' last outcome.'
  if (change === 'capitalized-tail') f.page.lines[2].text = 'Another paragraph.'
  if (change === 'open-tail') f.page.lines[2].text = 'third outcome'
  if (change === 'different-font') f.page.lines[2].fontSize = 13
  if (change === 'shifted-tail') f.page.lines[2].x += 10
  if (change === 'uneven-leading') f.page.lines[2].y += 6
  if (change === 'intervening-text')
    f.page.lines.push({ ...f.page.lines[2], text: 'Unrelated text.', y: 345 })
  expect(associateTableCaptions(f.page, f.tables, f.candidates)[0].caption).toEqual(f.candidates[0])
})

it.each([0.7, 1.8])('retains native definition leading at scale %s', (scale) => {
  const f = spacedDefinitionCaption()
  for (const l of f.page.lines)
    for (const k of ['x', 'y', 'width', 'height', 'fontSize']) l[k] *= scale
  f.page.width *= scale
  f.page.height *= scale
  for (const t of f.tables) t.rect = t.rect.map((v: number) => v * scale)
  for (const c of f.candidates) c.rect = c.rect.map((v: number) => v * scale)
  expect(associateTableCaptions(f.page, f.tables, f.candidates)[0].caption.lines).toHaveLength(3)
})

it('uses the complete description when a nearby number is repeated above the same table', () => {
  const f = repeatedTableNumber()
  expect(associateTableCaptions(f.page, f.tables, f.candidates)[0].caption).toEqual(f.candidates[1])
})

it.each(['different-number', 'short-description', 'third-caption', 'misaligned-label'])(
  'keeps repeated-number caption ambiguity without %s evidence',
  (change) => {
    const f = repeatedTableNumber()
    if (change === 'different-number')
      f.candidates[1].lines[0] = 'Table 4. Overview of study records and follow-up results.'
    if (change === 'short-description') f.candidates[1].lines[0] = 'Table 3. Records'
    if (change === 'third-caption')
      f.candidates.push({
        ...f.candidates[1],
        lines: ['Table 4. Other records and follow-up results.']
      })
    if (change === 'misaligned-label') f.candidates[0].rect = [90, 70.26, 130, 81.24]
    expect(associateTableCaptions(f.page, f.tables, f.candidates)[0].caption).toBeUndefined()
  }
)

it('does not move a repeated description to a table that only owns the short label', () => {
  const f = repeatedTableNumber()
  f.tables.push({ rect: [68.6667, 282, 755.3333, 290] })
  expect(associateTableCaptions(f.page, f.tables, f.candidates)[0].caption).toBeUndefined()
})

it('keeps consecutive above-table captions with their own compact tables', () => {
  const page = { pageNumber: 6, height: 783, lines: [] }
  const tables = [{ rect: [38, 74, 225, 109] }, { rect: [35, 144, 245, 193] }]
  const captions = [
    { page: 6, lines: ['Table 2. Functional recovery'], rect: [45, 50, 224, 62] },
    { page: 6, lines: ['Table 3. Recovery scores'], rect: [45, 120, 169, 130] }
  ]
  expect(
    associateTableCaptions(page, tables, captions).map((m: { caption: unknown }) => m.caption)
  ).toEqual(captions)
  // A single title between two tables does not establish an above-table convention.
  expect(associateTableCaptions(page, tables, [captions[1]])[1].caption).toBeUndefined()
})

it('keeps an aligned German translation with its numbered English table title', () => {
  const line = (text: string, y: number): object => ({
    text,
    x: 40,
    y,
    width: 260,
    height: 8,
    fontSize: 8
  })
  const page = {
    pageNumber: 1,
    lines: [
      line('Table 3. Events after treatment.', 20),
      line('Tabelle 3. Ereignisse nach der Be-', 34),
      line('handlung.', 44),
      line('Treatment Count Percent', 64)
    ]
  }
  const rules = new Map([[1, [[40, 58, 320, 58]]]])
  expect(findCaptionCandidates([page], rules)[0].lines).toEqual([
    'Table 3. Events after treatment.',
    'Tabelle 3. Ereignisse nach der Be-',
    'handlung.'
  ])
  expect(findCaptionCandidates([page])[0].lines).toEqual(['Table 3. Events after treatment.'])
  const different = { ...page, lines: [page.lines[0], line('Tabelle 4. Other results.', 34)] }
  expect(findCaptionCandidates([different], rules)[0].lines).toEqual([
    'Table 3. Events after treatment.'
  ])
  const prose = { ...page, lines: [...page.lines, line('Unrelated paragraph.', 54)] }
  expect(findCaptionCandidates([prose], new Map([[1, [[40, 69, 320, 69]]]]))[0].lines).toEqual([
    'Table 3. Events after treatment.'
  ])
})

it('uses matching inset rules and keeps footnotes clear of a neighboring prose column', () => {
  const line = (text: string, x: number, y: number, width: number): object => ({
    text,
    x,
    y,
    width,
    height: 7,
    fontSize: 7
  })
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [
      line('*Results include screened patients', 350, 680, 200),
      line('The neighboring paragraph continues here.', 150, 686, 180),
      line('with earlier diagnoses and subsequent examinations.', 350, 690, 200),
      line('Further prose at the same vertical position.', 150, 696, 180),
      line('All cases were independently reviewed.', 350, 700, 200)
    ]
  }
  const tables = [{ rect: [328, 562, 555, 671] }]
  const caption = { page: 1, rect: [350, 739, 520, 746], lines: ['Table 1: Reasons for referral'] }
  const rules = [
    [350, 582, 552, 582],
    [350, 737, 552, 737]
  ]
  expect(associateTableCaptions(page, tables, [caption], rules)[0].caption).toBe(caption)
  expect(associateTableNotes(page, tables)[0][0].text).toBe(
    '*Results include screened patients with earlier diagnoses and subsequent examinations. All cases were independently reviewed.'
  )
})

it('includes a descriptive title in its own ruled strip below a bare table number', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [
      { text: 'Table 3', x: 40, y: 45, width: 25, height: 8, fontSize: 8 },
      {
        text: 'Recordings during anaesthesia. Values are mean±SD.',
        x: 40,
        y: 65,
        width: 300,
        height: 8,
        fontSize: 8
      },
      { text: 'Treatment Control', x: 300, y: 82, width: 120, height: 8, fontSize: 8 }
    ]
  }
  const rules = [
    [40, 60, 550, 60],
    [40, 77, 550, 77],
    [40, 94, 550, 94]
  ]
  expect(findCaptionCandidates([page], new Map([[1, rules]]))[0].lines).toEqual([
    'Table 3',
    'Recordings during anaesthesia. Values are mean±SD.'
  ])
  expect(findCaptionCandidates([page])[0].lines).toEqual(['Table 3'])
  expect(findCaptionCandidates([page], new Map([[1, rules.slice(1)]]))[0].lines).toEqual([
    'Table 3'
  ])
})

it('includes wrapped prose inside a ruled title strip without absorbing column headings', () => {
  const line = (text: string, x: number, y: number, width: number): object => ({
    text,
    x,
    y,
    width,
    height: 8,
    fontSize: 8
  })
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [
      line('Table 2', 40, 45, 25),
      line('Recordings during surgery. Values are mean±SD.', 40, 65, 300),
      line('No significant differences between groups.', 40, 77, 260),
      line('Treatment Control', 300, 96, 120)
    ]
  }
  const rules = [
    [40, 60, 550, 60],
    [40, 90, 550, 90],
    [40, 108, 550, 108]
  ]
  expect(findCaptionCandidates([page], new Map([[1, rules]]))[0].lines).toEqual([
    'Table 2',
    'Recordings during surgery. Values are mean±SD.',
    'No significant differences between groups.'
  ])
  const columns = {
    ...page,
    lines: [page.lines[0], page.lines[1], line('A separate column.', 380, 77, 150), page.lines[3]]
  }
  expect(findCaptionCandidates([columns], new Map([[1, rules]]))[0].lines).toEqual(['Table 2'])
})

it('keeps a bottom caption with its matching header and footer rules above a nearby table', () => {
  const page = { pageNumber: 1, width: 600, height: 800, lines: [] }
  const tables = [{ rect: [270, 130, 550, 220] }, { rect: [270, 280, 470, 580] }]
  const captions = [
    { page: 1, rect: [268, 256, 450, 263], lines: ['Table 2: Sensitivity'] },
    { page: 1, rect: [268, 603, 466, 619], lines: ['Table 3: Demographic profiles'] }
  ]
  const rules = [
    [268, 145, 560, 145],
    [268, 254, 560, 254],
    [268, 320, 470, 320],
    [268, 601, 470, 601]
  ]
  expect(
    associateTableCaptions(page, tables, captions, rules).map(
      (m: { caption: unknown }) => m.caption
    )
  ).toEqual(captions)
  const unrelated = rules.map((r) => [r[0], r[1], r[2] + 100, r[3]])
  expect(associateTableCaptions(page, tables, captions, unrelated)[0].caption).toBeUndefined()
})

it('keeps a centered table-caption continuation above the header rule', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [
      { text: 'Table 4. Toxicity by dosing', x: 100, y: 20, width: 300, height: 10, fontSize: 10 },
      { text: 'Schedule (n = 572)', x: 200, y: 32, width: 100, height: 10, fontSize: 10 },
      { text: 'Toxicity Grade', x: 200, y: 55, width: 100, height: 10, fontSize: 10 }
    ]
  }
  const rules = new Map([
    [
      1,
      [
        [90, 46, 410, 46],
        [90, 68, 410, 68]
      ]
    ]
  ])
  expect(findCaptionCandidates([page], rules)[0].lines).toEqual([
    'Table 4. Toxicity by dosing',
    'Schedule (n = 572)'
  ])
  expect(findCaptionCandidates([page])[0].lines).toEqual(['Table 4. Toxicity by dosing'])
  const offset = {
    ...page,
    lines: page.lines.map((line, i) => (i === 1 ? { ...line, x: 230 } : line))
  }
  expect(findCaptionCandidates([offset], rules)[0].lines).toEqual(['Table 4. Toxicity by dosing'])
  const wider = {
    ...page,
    lines: page.lines.map((line, i) => (i === 1 ? { ...line, x: 95, width: 310 } : line))
  }
  expect(findCaptionCandidates([wider], rules)[0].lines).toEqual([
    'Table 4. Toxicity by dosing',
    'Schedule (n = 572)'
  ])
})

it('stops a table caption at a full-width rule before identically styled column headers', () => {
  const lines = ['Table 1', 'Baseline characteristics.', 'Characteristic Treatment Control'].map(
    (text, i) => ({
      text,
      x: 50,
      y: 20 + i * 14,
      width: 280,
      height: 10,
      fontSize: 10
    })
  )
  const page = { pageNumber: 1, width: 600, height: 800, lines }
  const rules = new Map([[1, [[50, 46, 330, 46]]]])
  expect(findCaptionCandidates([page], rules)[0].lines).toEqual([
    'Table 1',
    'Baseline characteristics.'
  ])
  expect(findCaptionCandidates([page], new Map([[1, [[50, 46, 80, 46]]]]))[0].lines).toHaveLength(3)
})

it('associates a bottom table caption across its marked footnote, but not ordinary prose', () => {
  const caption = { page: 1, lines: ['Table 4. Biological profiles'], rect: [50, 250, 330, 262] }
  const text =
    'Determined by scoring size, nuclear grade, presence of necroses, and margin width in the study.'
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [{ text: '*' + text, x: 50, y: 220, width: 280, height: 8, fontSize: 8 }]
  }
  const tables = [{ rect: [45, 50, 340, 210] }]
  expect(associateTableCaptions(page, tables, [caption])[0].caption).toBe(caption)
  expect(
    associateTableCaptions({ ...page, lines: [{ ...page.lines[0], text }] }, tables, [caption])[0]
      .caption
  ).toBeUndefined()
})

it('recognizes wrapped abbreviation definitions and indented raised footnotes', () => {
  const textLine = (
    text: string,
    x: number,
    y: number,
    width = 280,
    fontSize = 8
  ): { text: string; x: number; y: number; width: number; height: number; fontSize: number } => ({
    text,
    x,
    y,
    width,
    height: fontSize,
    fontSize
  })
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [
      textLine('ABC, first definition; DEF, second defini-', 50, 220),
      textLine('tion; GHI, third definition.', 50, 230),
      textLine('a', 56, 241, 3, 5),
      textLine('Includes missing values in both groups', 63, 242, 265),
      textLine('where noted.', 50, 252, 80)
    ]
  }
  const notes = associateTableNotes(page, [{ rect: [45, 50, 340, 210] }])[0]
  expect(notes).toHaveLength(2)
  expect(notes[0].text).toContain('GHI, third definition.')
  expect(notes[1].text).toContain('where noted.')
  const prose = { ...page, lines: [textLine('ABC, one acronym in ordinary prose.', 50, 220)] }
  expect(associateTableNotes(prose, [{ rect: [45, 50, 340, 210] }])[0]).toEqual([])
})

it('uses the same ruled note evidence when associating a caption below the note', () => {
  const line = (text: string, y: number): object => ({
    text,
    x: 50,
    y,
    width: 280,
    height: 8,
    fontSize: 8
  })
  const text =
    'Treatment events recorded in the first study group (n = 1) and the second study group (n = 2).'
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [
      line('Response 12 (40) 15 (50)', 180),
      line('Survival 20 (65) 21 (70)', 200),
      line(text, 216)
    ]
  }
  const tables = [{ rect: [50, 50, 330, 208] }]
  const rules = [[50, 212, 330, 212]]
  const caption = { page: 1, lines: ['Table 4. Biological profiles'], rect: [50, 250, 330, 262] }
  expect(associateTableNotes(page, tables, rules)[0][0].text).toBe(text)
  expect(associateTableCaptions(page, tables, [caption], rules)[0].caption).toBe(caption)
  expect(associateTableCaptions(page, tables, [caption])[0].caption).toBeUndefined()
  expect(
    associateTableCaptions(page, tables, [caption], [[50, 212, 130, 212]])[0].caption
  ).toBeUndefined()
  const prose = {
    ...page,
    lines: [
      ...page.lines.slice(0, 2),
      line(
        'The authors discuss the implications of the findings for future clinical studies and treatment recommendations.',
        216
      )
    ]
  }
  expect(associateTableCaptions(prose, tables, [caption], rules)[0].caption).toBeUndefined()
})

it('recognizes same-size counted explanations only below a ruled numeric table', () => {
  const line = (
    text: string,
    y: number
  ): { text: string; x: number; y: number; width: number; height: number; fontSize: number } => ({
    text,
    x: 50,
    y,
    width: 280,
    height: 8,
    fontSize: 8
  })
  const body = [line('Response 12 (40) 15 (50)', 180), line('Survival 20 (65) 21 (70)', 200)]
  const tables = [{ rect: [50, 50, 330, 208] }]
  const rules = [[50, 212, 330, 212]]
  const note = line('Treatment events in the first group (n = 1) and second group (n = 2).', 216)
  expect(associateTableNotes({ lines: [...body, note] }, tables, rules)[0][0].text).toBe(note.text)
  expect(associateTableNotes({ lines: [...body, note] }, tables, [])[0]).toEqual([])
  expect(
    associateTableNotes(
      { lines: [...body, line('Ordinary discussion with a single count (n = 1).', 216)] },
      tables,
      rules
    )[0]
  ).toEqual([])
})

it('keeps a No. abbreviation definition below a table as a note', () => {
  const line = {
    text: 'No. = number of patients.',
    x: 50,
    y: 220,
    width: 150,
    height: 8,
    fontSize: 8
  }
  const page = { pageNumber: 1, width: 600, height: 800, lines: [line] }
  expect(associateTableNotes(page, [{ rect: [45, 50, 340, 210] }])[0][0].text).toBe(line.text)
  expect(associateTableNotes(page, [{ rect: [45, 50, 340, 230] }])[0]).toEqual([])
})

it.each([
  ['spaced figure heading', 'F I G U R E 3 Results'],
  ['spaced figure abbreviation', 'F I G. 2 Results'],
  ['supplement figure number', 'Figure S1. Supplement'],
  ['supplementary figure heading', 'Supplementary Fig. 2: Details'],
  ['Simplified Chinese figure', '\u56fe 1\uff1a\u7ed3\u679c'],
  ['Traditional Chinese figure', '\u57162. \u7d50\u679c']
])('recognizes figure caption format: %s', (_, text) => expect(captionKind(text)).toBe('figure'))
it.each([
  ['partially spaced table heading', 'TA B L E 1 Results'],
  ['spaced table heading', 'T A B L E 2 Results'],
  ['supplement table number', 'Table S2. Results'],
  ['supplemental table heading', 'Supplemental Table 3: Results'],
  ['uppercase Roman numeral', 'TABLE I'],
  ['Roman numeral with title', 'Table IV. Results'],
  ['lowercase Roman numeral from small capitals', 'table ii. Results'],
  ['Chinese table', '\u8868 2\uff1a\u7ed3\u679c']
])('recognizes table caption format: %s', (_, text) => expect(captionKind(text)).toBe('table'))
it.each([
  'Figure 5 summarizes the coefficient of variation across cases.',
  'Table 2 describes the cohort.'
])('does not classify an inline result sentence as a caption: %s', (text) =>
  expect(captionKind(text)).toBeUndefined()
)
it('does not truncate a continuous long legend or absorb the next caption', () => {
  const lines = Array.from({ length: 25 }, (_, i) => ({
    text: i ? `Legend line ${i}` : 'Figure S1. Results',
    x: 10,
    y: i * 14,
    width: 180,
    height: 10,
    fontSize: 10
  }))
  lines.push({ ...lines[0], text: 'Table S2. Results', y: 350 })
  const result = findCaptionCandidates([{ pageNumber: 1, rotation: 0, lines }])
  expect(result[0].lines).toHaveLength(25)
  expect(result[0].lines.at(-1)).toBe('Legend line 24')
  expect(result).toHaveLength(2)
})

const page = {
  pageNumber: 1,
  width: 600,
  height: 800,
  invalidGraphicsBounds: 0,
  lines: [],
  graphicsBounds: [{ normalizedRect: [0.1, 0.25, 0.8, 0.5] }]
}
it('keeps a stroked border whose quantized bounds slightly overlap the caption edge', () => {
  const sample = {
    ...page,
    graphicsBounds: [
      { kind: 'path', normalizedRect: [0.1, 0.2, 0.8, 0.6045] },
      { kind: 'path', normalizedRect: [0.15, 0.25, 0.75, 0.58] }
    ]
  }
  const [result] = associateFigures(sample, [
    { page: 1, lines: ['Fig. 1. Workflow'], rect: [60, 480, 480, 490] }
  ])
  expect(result.rect).toEqual([60, 160, 480, 478])
})
it('keeps a figure above its caption when a recognized table lies below it', () => {
  const sample = {
    ...page,
    graphicsBounds: [...page.graphicsBounds, { normalizedRect: [0.15, 0.56, 0.4, 0.59] }]
  }
  const [result] = associateFigures(
    sample,
    [{ page: 1, lines: ['Figure 4. Training curves'], rect: [50, 402, 540, 425] }],
    [[85, 440, 250, 480]]
  )
  expect(result.rect).toEqual([60, 200, 480, 400])
})
it('joins segmented vector boxes for a flowchart caption', () => {
  const flowchart = {
    pageNumber: 4,
    width: 612,
    height: 792,
    rotation: 0,
    invalidGraphicsBounds: 0,
    lines: [
      { text: 'Start', x: 385, y: 560, width: 30, height: 8 },
      { text: 'Continue', x: 385, y: 610, width: 50, height: 8 }
    ],
    graphicsBounds: Array.from({ length: 12 }, (_, index) => ({
      kind: 'path',
      normalizedRect: [0.62, 0.7 + index * 0.01, 0.8, 0.705 + index * 0.01]
    }))
  }
  const [result] = associateFigures(flowchart, [
    { page: 4, lines: ['Figure 1. Flowchart.'], rect: [315, 726, 391, 736] }
  ])
  expect(result.rect).toEqual([379.44, 554.4, 489.6, expect.closeTo(645.48, 0.001)])
})
it.each([
  [
    [0.1, 0.3, 0.28, 0.4],
    [0.42, 0.3, 0.6, 0.4]
  ],
  [
    [0.1, 0.3, 0.28, 0.4],
    [0.3, 0.1, 0.4, 0.28]
  ]
])('rejects mixed side directions without producing an inverted crop', (left, other) => {
  const mixed = {
    ...page,
    width: 1000,
    height: 1000,
    graphicsBounds: [left, other].map((normalizedRect) => ({ normalizedRect }))
  }
  const [result] = associateFigures(mixed, [
    { page: 1, lines: ['Figure 1. Results'], rect: [300, 300, 400, 400] }
  ])
  expect(result.rect).toBeUndefined()
  expect(result.reason).toBe('ambiguous-graphic-direction')
})
it('does not cross another caption to match a side legend', () => {
  const sample = {
    ...page,
    width: 1000,
    height: 1000,
    graphicsBounds: [{ normalizedRect: [0.05, 0.1, 0.2, 0.25] }]
  }
  const [result] = associateFigures(sample, [
    { page: 1, lines: ['Figure 1. Results'], rect: [250, 100, 400, 250] },
    { page: 1, lines: ['Table 1. Other'], rect: [210, 100, 240, 250] }
  ])
  expect(result.rect).toBeUndefined()
})

it('keeps a right-column chart when a full-width captioned figure is above it', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    rotation: 0,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [
      { kind: 'image', normalizedRect: [60 / 600, 50 / 800, 280 / 600, 220 / 800] },
      { kind: 'path', normalizedRect: [320 / 600, 270 / 800, 520 / 600, 430 / 800] }
    ]
  }
  const results = associateFigures(page, [
    { page: 1, lines: ['Figure 1: Left panel.'], rect: [50, 20, 550, 40] },
    { page: 1, lines: ['Figure 2: Right chart.'], rect: [320, 240, 520, 260] }
  ])
  expect(results[1].rect).toEqual([320, 270, 520, 430])
})

it('includes compact chart axis labels in the recovered right-column crop', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    rotation: 0,
    invalidGraphicsBounds: 0,
    lines: [
      { text: 'Score (%)', x: 285, y: 300, width: 55, height: 10, fontSize: 10 },
      { text: 'K', x: 395, y: 445, width: 8, height: 10, fontSize: 10 },
      { text: '20', x: 300, y: 400, width: 15, height: 10, fontSize: 10 }
    ],
    graphicsBounds: [
      { kind: 'path', normalizedRect: [70 / 600, 98 / 800, 285 / 600, 161 / 800] },
      { kind: 'path', normalizedRect: [296 / 600, 98 / 800, 522 / 600, 161 / 800] },
      { kind: 'path', normalizedRect: [320 / 600, 190 / 800, 520 / 600, 430 / 800] }
    ]
  }
  const results = associateFigures(page, [
    { page: 1, lines: ['Figure 1: Two panels.'], rect: [70, 69, 524, 91] },
    { page: 1, lines: ['Figure 2: Right chart.'], rect: [306, 161, 526, 183] }
  ])
  expect(results[1].rect).toEqual([285, 190, 520, 455])
})

it('keeps a full-width two-panel figure together before the next column caption', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    rotation: 0,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [
      { kind: 'path', normalizedRect: [70 / 600, 98 / 800, 285 / 600, 161 / 800] },
      { kind: 'path', normalizedRect: [296 / 600, 98 / 800, 522 / 600, 161 / 800] },
      { kind: 'path', normalizedRect: [306 / 600, 190 / 800, 526 / 600, 330 / 800] }
    ]
  }
  const results = associateFigures(page, [
    { page: 1, lines: ['Figure 1: Two panels.'], rect: [70, 69, 524, 91] },
    { page: 1, lines: ['Figure 2: Right chart.'], rect: [306, 161, 526, 183] }
  ])
  expect(results[0].rect).toEqual([70, 98, 522, 161])
  expect(results[1].rect).toEqual([306, 190, 526, 330])
})

it('does not use panel-row recovery across a recognized table', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    rotation: 0,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [
      { kind: 'path', normalizedRect: [70 / 600, 98 / 800, 285 / 600, 161 / 800] },
      { kind: 'path', normalizedRect: [296 / 600, 98 / 800, 522 / 600, 161 / 800] },
      { kind: 'path', normalizedRect: [306 / 600, 190 / 800, 526 / 600, 330 / 800] }
    ]
  }
  const results = associateFigures(
    page,
    [
      { page: 1, lines: ['Figure 1: Two panels.'], rect: [70, 69, 524, 91] },
      { page: 1, lines: ['Figure 2: Right chart.'], rect: [306, 161, 526, 183] }
    ],
    [[300, 185, 530, 335]]
  )
  expect(results.some((result) => result.panelRowRecovery)).toBe(false)
})

it('keeps a side map in a mixed raster composite plate', () => {
  const images = [0, 1, 2, 3].flatMap((column) =>
    [0, 1].map((row) => ({
      kind: 'image',
      normalizedRect: [
        (210 + column * 60) / 600,
        (130 + row * 80) / 800,
        (260 + column * 60) / 600,
        (195 + row * 80) / 800
      ]
    }))
  )
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    rotation: 0,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [
      ...images,
      { kind: 'path', normalizedRect: [100 / 600, 155 / 800, 195 / 600, 250 / 800] },
      { kind: 'path', normalizedRect: [205 / 600, 130 / 800, 500 / 600, 295 / 800] }
    ]
  }
  const [result] = associateFigures(page, [
    { page: 1, lines: ['Figure 1: Composite map plate.'], rect: [100, 320, 500, 345] }
  ])
  expect(result.rect).toEqual([100, 130, 500, 295])
})
it('matches side captions without crossing the neighboring figure or including the caption', () => {
  const sidePage = {
    ...page,
    graphicsBounds: [
      { normalizedRect: [0.08, 0.08, 0.62, 0.4] },
      { normalizedRect: [0.08, 0.46, 0.62, 0.77] }
    ]
  }
  const figures = associateFigures(sidePage, [
    { page: 1, lines: ['Figure 6. Upper'], rect: [400, 60, 550, 275] },
    { page: 1, lines: ['Figure 7. Lower'], rect: [400, 360, 550, 520] }
  ])
  expect(figures.map((f: { rect: number[] }) => f.rect)).toEqual([
    [48, 64, 372, 320],
    [48, 368, 372, 616]
  ])
})
it('does not publish a divider rule as the figure belonging to a detached caption', () => {
  const divider = { ...page, graphicsBounds: [{ normalizedRect: [0.08, 0.75, 0.92, 0.758] }] }
  expect(
    associateFigures(divider, [
      { page: 1, lines: ['Figure 2. Next page'], rect: [48, 610, 552, 740] }
    ])[0].rect
  ).toBeUndefined()
})
it.each(['image', 'labelled-path', 'small-path'])('retains narrow real graphics: %s', (kind) => {
  const sample = {
    ...page,
    lines:
      kind === 'labelled-path' ? [{ text: 'A → B', x: 100, y: 190, width: 50, height: 8 }] : [],
    graphicsBounds: [
      {
        kind: kind === 'image' ? 'image' : 'path',
        normalizedRect: [0.055, 0.23, kind === 'small-path' ? 0.09 : 0.93, 0.246]
      }
    ]
  }
  expect(
    associateFigures(sample, [
      { page: 1, lines: ['Figure 1. Results'], rect: [36, 56, 558, 180] }
    ])[0].rect
  ).toBeDefined()
})
it('keeps a real figure above the caption when only a border rule lies below it', () => {
  const bordered = {
    ...page,
    graphicsBounds: [
      { normalizedRect: [0.1, 0.2, 0.8, 0.5] },
      { normalizedRect: [0.1, 0.62, 0.8, 0.627] }
    ]
  }
  const [result] = associateFigures(bordered, [
    { page: 1, lines: ['Figure 1. Results'], rect: [60, 410, 480, 480] }
  ])
  expect(result.rect).toEqual([60, 160, 480, 400])
})
it.each([
  [60, 150, 480, 180],
  [60, 420, 480, 450]
])('associates a caption above or below the graphic', (...rect) => {
  const result = associateFigures(page, [{ page: 1, lines: ['Figure S1. Results'], rect }])
  expect(result[0].rect).toEqual([60, 200, 480, 400])
})
it('leaves equidistant captions unresolved and refuses to cross intervening prose', () => {
  const candidates = [
    { page: 1, lines: ['Figure 1. Above'], rect: [60, 150, 480, 180] },
    { page: 1, lines: ['Figure 2. Below'], rect: [60, 420, 480, 450] }
  ]
  expect(associateFigures(page, candidates).every((c: { rect?: number[] }) => !c.rect)).toBe(true)
  const blocked = {
    ...page,
    lines: [{ text: 'Body prose '.repeat(10), x: 60, y: 185, width: 420, height: 10 }]
  }
  expect(associateFigures(blocked, [candidates[0]])[0].rect).toBeUndefined()
})

const noteLine = (
  text: string,
  x: number,
  y: number,
  width = 170,
  fontSize = 9
): { text: string; x: number; y: number; width: number; height: number; fontSize: number } => ({
  text,
  x,
  y,
  width,
  height: fontSize,
  fontSize
})
it('keeps table notes with their source rectangle without taking neighboring column prose', () => {
  const notes = associateTableNotes(
    {
      ...page,
      lines: [
        noteLine('* Reported', 60, 510, 80),
        noteLine('23', 141, 508, 8, 7),
        noteLine('results.', 151, 510, 60),
        noteLine('Main text in the other column.', 340, 514, 200, 10),
        noteLine('Continuation of the note.', 60, 523),
        noteLine('New body paragraph.', 60, 550, 200, 11)
      ]
    },
    [{ rect: [60, 100, 300, 500] }]
  )
  expect(notes[0]).toEqual([
    { text: '* Reported²³ results. Continuation of the note.', rect: [60, 508, 230, 532] }
  ])
})
it('associates an unnumbered abbreviation key and its continuation below a table', () => {
  const glossary = 'CLDN18.2, claudin 18.2; CPS, combined positive score; EBV, Epstein–Barr virus;'
  const result = associateTableNotes(
    {
      ...page,
      lines: [
        noteLine(glossary, 60, 510, 240),
        noteLine('MSI, microsatellite instability.', 60, 523, 240),
        noteLine('New body paragraph.', 60, 550, 240, 11)
      ]
    },
    [{ rect: [60, 100, 300, 500] }]
  )
  expect(result[0]).toEqual([
    { text: `${glossary} MSI, microsatellite instability.`, rect: [60, 510, 300, 532] }
  ])
  for (const text of ['CPS, a score used in this study; results follow.', glossary]) {
    expect(
      associateTableNotes({ ...page, lines: [noteLine(text, 60, 600, 240)] }, [
        { rect: [60, 100, 300, 500] }
      ])[0]
    ).toEqual([])
  }
  expect(
    associateTableNotes(
      {
        ...page,
        lines: [noteLine('CPS, a score used in this study; results follow.', 60, 510, 240)]
      },
      [{ rect: [60, 100, 300, 500] }]
    )[0]
  ).toEqual([])
})

it('preserves separate footnotes even when the last note is farther from the table', () => {
  const result = associateTableNotes(
    {
      ...page,
      lines: [
        noteLine('* First note.', 60, 510),
        noteLine('First continuation.', 60, 523),
        noteLine('† Second note.', 60, 536),
        noteLine('Second continuation.', 60, 549),
        noteLine('‡ Third note.', 60, 562)
      ]
    },
    [{ rect: [60, 100, 300, 500] }]
  )
  expect(result[0].map((note: { text: string }) => note.text)).toEqual([
    '* First note. First continuation.',
    '† Second note. Second continuation.',
    '‡ Third note.'
  ])
  expect(result[0][2].rect).toEqual([60, 562, 230, 571])
})
it('does not assign a note to tied tables or cross the next table', () => {
  const lines = [noteLine('* A note.', 60, 510), noteLine('Another table row.', 60, 523)]
  expect(
    associateTableNotes({ ...page, lines }, [
      { rect: [60, 100, 300, 500] },
      { rect: [60, 100, 300, 500] }
    ])
  ).toEqual([[], []])
  expect(
    associateTableNotes({ ...page, lines }, [
      { rect: [60, 100, 300, 500] },
      { rect: [60, 520, 300, 600] }
    ])[0][0].text
  ).toBe('* A note.')
})

it('does not union graphics on opposite sides of one caption and silently crop one side', () => {
  const bothSides = {
    ...page,
    width: 200,
    height: 200,
    graphicsBounds: [
      { normalizedRect: [0.2, 0.2, 0.8, 0.4] },
      { normalizedRect: [0.2, 0.65, 0.8, 0.85] }
    ]
  }
  expect(
    associateFigures(bothSides, [
      { page: 1, lines: ['Figure 1. Results'], rect: [40, 100, 160, 110] }
    ])[0]
  ).toMatchObject({ reason: 'ambiguous-graphic-direction' })
})
it('never treats a marked cell of the next table as a preceding table note', () => {
  const result = associateTableNotes(
    { ...page, lines: [noteLine('* Second table cell', 60, 515)] },
    [{ rect: [60, 100, 300, 500] }, { rect: [60, 510, 300, 600] }]
  )
  expect(result).toEqual([[], []])
})

it('prefers a nearby aligned caption over an equally close caption in the other column', () => {
  const sample = {
    ...page,
    graphicsBounds: [{ kind: 'image', normalizedRect: [48 / 600, 139 / 800, 304 / 600, 198 / 800] }]
  }
  const matches = associateFigures(sample, [
    { page: 1, lines: ['Fig. 5. Lower left'], rect: [49, 205, 300, 231] },
    { page: 1, lines: ['Fig. 6. Upper right'], rect: [312, 163, 563, 189] }
  ])
  expect(matches[0].rect).toEqual([48, 139, 304, 198])
  expect(matches[1].rect).toBeUndefined()
})

it('recovers a conservative crop when paired graphics leave caption direction ambiguous', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [
      { kind: 'image', normalizedRect: [0.1, 0.1, 0.3, 0.3] },
      { kind: 'image', normalizedRect: [0.7, 0.1, 0.9, 0.3] },
      { kind: 'image', normalizedRect: [0.1, 0.7, 0.3, 0.9] },
      { kind: 'image', normalizedRect: [0.7, 0.7, 0.9, 0.9] }
    ]
  }
  const [figure] = associateFigures(page, [
    {
      page: 1,
      lines: ['Figure 1. A paired multi-panel result with an intentionally ambiguous layout.'],
      rect: [90, 370, 510, 390]
    }
  ])
  expect(figure.rect).toBeDefined()
  expect(figure.rect).toEqual([58, 78, 542, 242])
})

it('keeps a vertically adjacent figure crop inside the caption lane', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [
      { kind: 'image', normalizedRect: [0.1, 0.1, 0.19, 0.3] },
      { kind: 'image', normalizedRect: [0.21, 0.1, 0.3, 0.3] },
      { kind: 'image', normalizedRect: [0.7, 0.1, 0.9, 0.3] },
      { kind: 'image', normalizedRect: [0.1, 0.7, 0.19, 0.9] },
      { kind: 'image', normalizedRect: [0.21, 0.7, 0.3, 0.9] },
      { kind: 'image', normalizedRect: [0.7, 0.7, 0.9, 0.9] }
    ]
  }
  const [figure] = associateFigures(page, [
    {
      page: 1,
      lines: ['Figure 2. A caption belonging to the left column.'],
      rect: [60, 370, 250, 390]
    }
  ])
  expect(figure.rect).toEqual([58, 78, 182, 242])
})

it('does not merge a neighboring side-column graphic during conservative recovery', () => {
  const sideColumns = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [
      { kind: 'path', normalizedRect: [0.05, 0.32, 0.2, 0.47] },
      { kind: 'image', normalizedRect: [0.38, 0.32, 0.52, 0.47] },
      { kind: 'image', normalizedRect: [0.48, 0.32, 0.58, 0.47] },
      { kind: 'path', normalizedRect: [0.7, 0.05, 0.75, 0.2] },
      { kind: 'path', normalizedRect: [0.76, 0.05, 0.81, 0.2] },
      { kind: 'path', normalizedRect: [0.82, 0.05, 0.87, 0.2] }
    ]
  }
  const [figure] = associateFigures(sideColumns, [
    { page: 1, lines: ['Figure 3. Side-column result.'], rect: [400, 330, 550, 430] }
  ])
  expect(figure.rect).toEqual([226, 254, 350, 378])
})

it('rejects a graphics-count-only listing block as a figure', () => {
  const lines = Array.from({ length: 60 }, (_, index) => ({
    text: `Listing instruction line ${index} with enough words to resemble prose rather than a plot label.`,
    x: 60,
    y: 80 + index * 10,
    width: 480,
    height: 8,
    fontSize: 8
  }))
  const graphicsBounds = [
    ...Array.from({ length: 24 }, (_, index) => ({
      kind: 'path',
      normalizedRect: [0.1 + index * 0.03, 0.1, 0.105 + index * 0.03, 0.24]
    })),
    ...Array.from({ length: 24 }, (_, index) => ({
      kind: 'path',
      normalizedRect: [0.1, 0.1 + index * 0.025, 0.88, 0.105 + index * 0.025]
    })),
    ...Array.from({ length: 72 }, (_, index) => ({
      kind: 'path',
      normalizedRect: [
        0.1 + (index % 24) * 0.03,
        0.12 + Math.floor(index / 24) * 0.04,
        0.12 + (index % 24) * 0.03,
        0.14 + Math.floor(index / 24) * 0.04
      ]
    }))
  ]
  const [figure] = associateFigures(
    {
      pageNumber: 1,
      width: 600,
      height: 800,
      invalidGraphicsBounds: 0,
      lines,
      graphicsBounds
    },
    [{ page: 1, lines: ['Figure 2. Listing block.'], rect: [60, 700, 540, 715] }]
  )
  expect(figure.rect).toBeUndefined()
  expect(figure.issue).toBe('text-dominant-graphics')
})

it('keeps a dense vector plot when labels are not listing-shaped prose', () => {
  const graphicsBounds = Array.from({ length: 2_000 }, (_, index) => ({
    kind: 'path',
    normalizedRect: [
      0.1 + (index % 40) * 0.02,
      0.1 + Math.floor(index / 40) * 0.01,
      0.125 + (index % 40) * 0.02,
      0.112 + Math.floor(index / 40) * 0.01
    ]
  }))
  graphicsBounds.unshift({ kind: 'path', normalizedRect: [0.1, 0.1, 0.2, 0.25] })
  const lines = Array.from({ length: 45 }, (_, index) => ({
    text: `label ${index} value`,
    x: 70 + (index % 9) * 55,
    y: 100 + Math.floor(index / 9) * 35,
    width: 35,
    height: 8,
    fontSize: 8
  }))
  const [figure] = associateFigures(
    {
      pageNumber: 1,
      width: 600,
      height: 800,
      invalidGraphicsBounds: 0,
      lines,
      graphicsBounds
    },
    [{ page: 1, lines: ['Figure 3. Dense vector plot.'], rect: [60, 500, 540, 520] }]
  )
  expect(figure.rect).toBeDefined()
  expect(figure.issue).toBeUndefined()
})

it('does not extend a figure into nearby column prose but retains its axis labels', () => {
  const sample = {
    ...page,
    graphicsBounds: [{ kind: 'image', normalizedRect: [48 / 600, 56 / 800, 304 / 600, 149 / 800] }],
    lines: [
      { text: 'Neighboring column prose', x: 312, y: 60, width: 250, height: 10 },
      { text: 'Axis', x: 35, y: 90, width: 10, height: 20 }
    ]
  }
  expect(
    associateFigures(sample, [
      { page: 1, lines: ['Fig. 16. Results'], rect: [49, 154, 300, 171] }
    ])[0].rect.map(Math.round)
  ).toEqual([35, 56, 304, 149])
})

it.each(['above', 'below'])('excludes the tail of an external paragraph %s a figure', (side) => {
  const above = side === 'above'
  const sample = {
    ...page,
    lines: [
      ...[0, 1, 2].map((i) => ({
        text: 'A continuous body paragraph with enough words to span the text column.',
        x: 70,
        y: above ? 149 + i * 14 : 410 + i * 14,
        width: 190,
        height: 10
      })),
      { text: 'A', x: 65, y: 202, width: 8, height: 10 },
      { text: 'Axis', x: 48, y: 280, width: 10, height: 20 }
    ]
  }
  const caption = {
    page: 1,
    lines: ['Fig. 2. Results'],
    rect: above ? [60, 410, 480, 425] : [60, 170, 480, 190]
  }
  expect(associateFigures(sample, [caption])[0].rect).toEqual([48, 200, 480, 400])
})

it('retains a two-line external chart title and text inside the graphic', () => {
  const sample = {
    ...page,
    lines: [
      ...[0, 1].map((i) => ({
        text: 'A long chart title that wraps into a second line of descriptive text',
        x: 80,
        y: 176 + i * 12,
        width: 350,
        height: 10
      })),
      ...[0, 1, 2].map((i) => ({
        text: 'A long explanatory label inside the image must remain visible.',
        x: 70,
        y: 220 + i * 12,
        width: 190,
        height: 10
      }))
    ]
  }
  expect(
    associateFigures(sample, [
      { page: 1, lines: ['Fig. 2. Results'], rect: [60, 410, 480, 425] }
    ])[0].rect
  ).toEqual([60, 176, 480, 400])
})

it('associates a short edge-aligned caption with a wider raster figure', () => {
  const sample = {
    ...page,
    graphicsBounds: [{ kind: 'image', normalizedRect: [0.25, 0.5, 0.95, 0.8] }]
  }
  const caption = { page: 1, lines: ['Fig. 1. Study flowchart.'], rect: [160, 646, 325, 655] }
  expect(associateFigures(sample, [caption])[0].rect).toEqual([150, 400, 570, 640])
  // A distant short caption or one in a different column cannot claim the image.
  expect(
    associateFigures(sample, [{ ...caption, rect: [160, 700, 325, 710] }])[0].rect
  ).toBeUndefined()
  expect(
    associateFigures(sample, [{ ...caption, rect: [10, 646, 80, 655] }])[0].rect
  ).toBeUndefined()
})

it.each(['Extended Data Fig. 1 | Results', 'Extended Data Figure 9. Results'])(
  'recognizes %s',
  (text) => {
    expect(captionKind(text)).toBe('figure')
  }
)

it('retains a two-column caption in reading order without absorbing an independent caption', () => {
  const line = (text: string, x: number, y: number, fontSize = 7): Record<string, unknown> => ({
    text,
    x,
    y,
    width: 250,
    height: fontSize,
    fontSize
  })
  const left = [
    line('Fig. 1 | Summary of results in the study.', 40, 500),
    line('The second line describes the first panel.', 40, 510)
  ]
  const right = [
    line('The right column continues the same detailed caption.', 305, 500),
    line('This final line describes the remaining panels.', 305, 510)
  ]
  const result = findCaptionCandidates([{ rotation: 0, pageNumber: 1, lines: [...left, ...right] }])
  expect(result[0].lines).toEqual([...left, ...right].map((l) => l.text))
  expect(result[0].rect).toEqual([40, 500, 555, 517])
  const independent = [
    { ...right[0], text: 'Fig. 2 | A separate caption for the next figure.' },
    right[1]
  ]
  expect(
    findCaptionCandidates([{ rotation: 0, pageNumber: 1, lines: [...left, ...independent] }])
  ).toHaveLength(2)
  const body = right.map((l) => ({ ...l, fontSize: 9, height: 9 }))
  expect(
    findCaptionCandidates([{ rotation: 0, pageNumber: 1, lines: [...left, ...body] }])[0].lines
  ).toHaveLength(2)
})

it('uses publisher separators to keep the next figure legend and body glyphs out of a captioned figure', () => {
  const sample = {
    ...page,
    graphicsBounds: [
      { kind: 'path', normalizedRect: [0.06, 0.045, 0.95, 0.05] },
      { kind: 'path', normalizedRect: [0.2, 0.07, 0.8, 0.75] },
      { kind: 'path', normalizedRect: [0.06, 0.82, 0.95, 0.83] },
      { kind: 'path', normalizedRect: [0.2, 0.85, 0.25, 0.88] },
      { kind: 'path', normalizedRect: [0.6, 0.85, 0.65, 0.88] },
      { kind: 'path', normalizedRect: [0.06, 0.95, 0.95, 0.96] }
    ]
  }
  const caption = { page: 1, lines: ['Fig. 1 | A tall figure.'], rect: [40, 610, 555, 645] }
  expect(associateFigures(sample, [caption])[0].rect).toEqual([120, 56.00000000000001, 480, 600])
})

it('retains a panel letter just above the graphic without crossing a publisher rule', () => {
  const sample = {
    ...page,
    lines: [{ text: 'a', x: 120, y: 54, width: 6, height: 10, fontSize: 10 }],
    graphicsBounds: [
      { kind: 'path', normalizedRect: [0.06, 0.045, 0.95, 0.05] },
      { kind: 'image', normalizedRect: [0.2, 0.1, 0.8, 0.5] }
    ]
  }
  const caption = { page: 1, lines: ['Fig. 1 | Results.'], rect: [40, 410, 555, 430] }
  expect(associateFigures(sample, [caption])[0].rect).toEqual([120, 54, 480, 400])
  sample.lines[0].y = 24
  expect(associateFigures(sample, [caption])[0].rect).toEqual([120, 80, 480, 400])
})

it('recognizes an adjacent-page arrow without losing the aligned legend continuation', () => {
  const source = {
    pageNumber: 2,
    rotation: 0,
    lines: [
      { text: '◂', x: 45, y: 55, width: 5, height: 8, fontSize: 8 },
      { text: 'Fig. 1 Results', x: 51, y: 55, width: 200, height: 8, fontSize: 8 },
      { text: 'The complete explanation.', x: 51, y: 65, width: 200, height: 8, fontSize: 8 }
    ]
  }
  expect(findCaptionCandidates([source])[0]?.lines).toEqual([
    'Fig. 1 Results',
    'The complete explanation.'
  ])
})

it('keeps both vector flowchart branches under a short figure number', () => {
  const sample = {
    ...page,
    graphicsBounds: [
      { kind: 'path', normalizedRect: [0.1, 0.3, 0.35, 0.5] },
      { kind: 'path', normalizedRect: [0.6, 0.3, 0.9, 0.5] }
    ]
  }
  const result = associateFigures(sample, [
    { page: 1, lines: ['Fig. 1'], rect: [60, 200, 90, 210] }
  ])[0]
  expect(result.rect).toEqual([60, 240, 540, 400])
})

it('recognizes pathology Image captions but not decorated inline references', () => {
  for (const text of [
    '❚Image 1❚ A, Core biopsy specimen.',
    '❚Image 2❚ Medium-power view.',
    'Image 3. Immunostain.'
  ])
    expect(captionKind(text)).toBe('figure')
  for (const text of [
    '❚Image 3❚. The tumor cells close to the probe application',
    'smudging ❚Image 1❚. In some cases'
  ])
    expect(captionKind(text)).toBeUndefined()
})

it('keeps a smaller continuation font in a side legend beside a substantial plot', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    graphicsBounds: [{ kind: 'path', normalizedRect: [0.1, 0.1, 0.6, 0.4] }],
    lines: [
      {
        text: 'Figure 1. The prevalence of signifi-',
        x: 380,
        y: 130,
        width: 150,
        height: 10,
        fontSize: 10
      },
      { text: 'cant postoperative pain.', x: 380, y: 141, width: 150, height: 9, fontSize: 9 },
      {
        text: 'Patients were followed for a year.',
        x: 380,
        y: 151,
        width: 150,
        height: 9,
        fontSize: 9
      }
    ]
  }
  expect(findCaptionCandidates([page])[0].lines).toHaveLength(3)
  expect(findCaptionCandidates([{ ...page, graphicsBounds: [] }])[0].lines).toHaveLength(1)
})

it('includes outlined axis glyphs close to a side-captioned plot', () => {
  const graphic = (r: number[]): { kind: string; normalizedRect: number[] } => ({
    kind: 'path',
    normalizedRect: r.map((v, i) => v / (i % 2 ? 800 : 600))
  })
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [
      graphic([100, 100, 350, 300]),
      ...Array.from({ length: 6 }, (_, i) => graphic([73, 125 + i * 20, 79, 133 + i * 20]))
    ]
  }
  const result = associateFigures(page, [
    { page: 1, lines: ['Figure 1. Side legend'], rect: [380, 130, 540, 220] }
  ])[0]
  expect(result.rect[0]).toBeLessThanOrEqual(73)
  expect(result.rect[2]).toBeLessThan(380)
})

it('associates a short raster caption across modest typesetting whitespace', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [{ kind: 'image', normalizedRect: [0.09, 0.09, 0.5, 0.54] }]
  }
  const caption = { page: 1, lines: ['Fig. 1. Study procedure.'], rect: [61, 459, 145, 466] }
  expect(associateFigures(page, [caption])[0].rect).toEqual([54, 72, 300, 432])
  const distant = { ...caption, rect: [61, 490, 145, 497] }
  expect(associateFigures(page, [distant])[0].rect).toBeUndefined()
})

it('joins centered manuscript table numbers to a separate ruled title without absorbing headers', () => {
  const line = (text: string, x: number, y: number, width: number, fontSize = 10): object => ({
    text,
    x,
    y,
    width,
    fontSize,
    height: fontSize
  })
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [
      line('TABLE 3.', 280, 79, 40, 9),
      line('Patient-reported responses by intervention arm', 78, 96, 350),
      line('From medical record review', 78, 110, 150),
      line('Author Manuscript', 22, 108, 12, 12),
      line('Response', 78, 140, 50, 8),
      line('Treatment', 200, 140, 50, 8)
    ]
  }
  const rules = new Map([
    [
      1,
      [
        [78, 134, 190, 134],
        [190, 134, 300, 134]
      ]
    ]
  ])
  expect(findCaptionCandidates([page], rules)[0].lines).toEqual([
    'TABLE 3.',
    'Patient-reported responses by intervention arm',
    'From medical record review'
  ])
  expect(findCaptionCandidates([page])[0].lines).toEqual(['TABLE 3.'])
})

it('includes repeated right-aligned category labels but excludes justified body text', () => {
  const lines = Array.from({ length: 10 }, (_, i) => ({
    text: 'CATEGORY_' + 'X'.repeat(i * 4),
    x: 100 - i * 4,
    y: 100 + i * 10,
    width: 100 + i * 4,
    height: 6,
    fontSize: 6
  }))
  const caption = { page: 1, lines: ['Figure 2. Category estimates.'], rect: [50, 230, 300, 240] }
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    graphicsBounds: [{ kind: 'path', normalizedRect: [210 / 600, 95 / 800, 290 / 600, 210 / 800] }],
    lines
  }
  expect(associateFigures(page, [caption])[0].rect[0]).toBe(64)
  const prose = {
    ...page,
    lines: lines.map((l) => ({
      ...l,
      text: 'An ordinary sentence describing the findings in the article.',
      x: 20,
      width: 180,
      fontSize: 9,
      height: 9
    }))
  }
  expect(associateFigures(prose, [caption])[0].rect[0]).toBe(210)
})

it('keeps the raised digit with an explicit statistical table note', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [
      { text: '1', x: 78, y: 448, width: 6, height: 7.5, fontSize: 7.9 },
      {
        text: 'Values are number (%) unless otherwise indicated',
        x: 82,
        y: 453,
        width: 180,
        height: 7.5,
        fontSize: 7.5
      }
    ]
  }
  const notes = associateTableNotes(page, [{ rect: [78, 120, 360, 440] }])
  expect(notes[0][0].text).toBe('¹ Values are number (%) unless otherwise indicated')
  expect(notes[0][0].rect).toEqual([78, 448, 262, 460.5])
})

it('recognizes spaced NS definitions and two-group sample-size notes below a table', () => {
  const line = (text: string, y: number): object => ({
    text,
    x: 40,
    y,
    width: 240,
    height: 8,
    fontSize: 8
  })
  const page = {
    pageNumber: 1,
    lines: [
      line('NS: not significant.', 105),
      line('GROUP: n = 27; counseling: n = 28; NS: not significant.', 116)
    ]
  }
  expect(
    associateTableNotes(page, [{ rect: [40, 20, 300, 100] }])[0]
      .map((n: { text: string }) => n.text)
      .join(' ')
  ).toContain('GROUP: n = 27; counseling: n = 28; NS: not significant.')
  expect(associateTableNotes(page, [{ rect: [40, 20, 300, 120] }])[0]).toEqual([])
})

it('keeps a hanging decorated title through its sample-size line above the table rule', () => {
  const page = {
    pageNumber: 8,
    width: 600,
    height: 800,
    lines: [
      {
        text: 'Table 4 & Return-to-Work Conditions After',
        x: 65,
        y: 34,
        width: 180,
        height: 14,
        fontSize: 14
      },
      {
        text: 'Tailored Rehabilitation Education',
        x: 109,
        y: 50,
        width: 139,
        height: 10,
        fontSize: 10
      },
      { text: 'Programs (N= 99)', x: 109, y: 62, width: 76, height: 10, fontSize: 10 },
      {
        text: 'Reference text from the neighboring column.',
        x: 305,
        y: 50,
        width: 225,
        height: 10,
        fontSize: 10
      },
      { text: 'Intervention Group (n=49)', x: 109, y: 80, width: 140, height: 10, fontSize: 10 }
    ]
  }
  const rules = new Map([[8, [[26, 78, 280, 78]]]])
  expect(findCaptionCandidates([page], rules)[0].lines).toEqual(
    page.lines.slice(0, 3).map((l) => l.text)
  )
  expect(findCaptionCandidates([page])[0].lines).toEqual([page.lines[0].text])
  const withoutSample = {
    ...page,
    lines: page.lines.map((l, i) => (i === 2 ? { ...l, text: 'Treatment groups' } : l))
  }
  expect(findCaptionCandidates([withoutSample], rules)[0].lines).toEqual([page.lines[0].text])
})

it('associates short captions offset from a wide inset raster without crossing a column', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [{ kind: 'image', normalizedRect: [0.16, 0.13, 0.85, 0.63] }]
  }
  const caption = { page: 1, lines: ['Figure 1. Flow diagram.'], rect: [60, 68, 155, 77] }
  expect(associateFigures(page, [caption])[0].rect).toBeDefined()
  const otherColumn = { ...caption, rect: [10, 68, 80, 77] }
  const ownCaption = { page: 1, lines: ['Figure 2. Own column.'], rect: [100, 85, 400, 94] }
  expect(associateFigures(page, [otherColumn, ownCaption])[0].rect).toBeUndefined()
})

it('retains hanging figure legends before an image and stops at body paragraphs', () => {
  const line = (text: string, x: number, y: number, width: number): object => ({
    text,
    x,
    y,
    width,
    height: 9,
    fontSize: 9
  })
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    graphicsBounds: [],
    lines: [
      line('Figure 2 Regression analysis and model selection. The horizontal axis', 60, 50, 450),
      line('represents the regularization parameter and the vertical axis', 100, 60, 420),
      line('represents the mean square error.', 100, 70, 210),
      line('The following paragraph describes independent results.', 60, 100, 400)
    ]
  }
  expect(findCaptionCandidates([page])[0].lines).toEqual([
    'Figure 2 Regression analysis and model selection. The horizontal axis',
    'represents the regularization parameter and the vertical axis',
    'represents the mean square error.'
  ])
  const prose = {
    ...page,
    lines: [page.lines[0], line('An unrelated short heading', 100, 90, 210)]
  }
  expect(findCaptionCandidates([prose])[0].lines).toHaveLength(1)
})

it('resolves equally close legends above stacked images using the lower image', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [
      { kind: 'image', normalizedRect: [0.3, 0.15, 0.7, 0.36] },
      { kind: 'image', normalizedRect: [0.13, 0.48, 0.87, 0.67] }
    ]
  }
  const captions = [
    { page: 1, lines: ['Figure 1. First plot.'], rect: [55, 50, 535, 90] },
    { page: 1, lines: ['Figure 2. Second plot.'], rect: [55, 318, 535, 355] }
  ]
  const result = associateFigures(page, captions)
  expect(result[0].rect).toEqual([180, 120, 420, 288])
  expect(result[1].rect).toEqual([78, 384, 522, 536])
})

const dividedCaptionPanels = (): ReturnType<typeof JSON.parse> => ({
  page: {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [
      [100, 80, 250, 114],
      [300, 80, 450, 114],
      [270, 200, 330, 230],
      [190, 280, 250, 310],
      [350, 280, 410, 310],
      [190, 360, 250, 390],
      [350, 360, 410, 390],
      [270, 440, 330, 470],
      [220, 240, 380, 420]
    ].map((rect) => ({
      kind: 'path',
      normalizedRect: rect.map((v, i) => v / (i % 2 ? 800 : 600))
    }))
  },
  captions: [
    { page: 1, lines: ['Figure 1. Two related panels.'], rect: [60, 135, 530, 155] },
    { page: 1, lines: ['Figure 2. Relationships.'], rect: [200, 510, 400, 530] }
  ]
})

it.each([false, true])(
  'keeps a complete later diagram after an exclusively owned panel bundle (reverse=%s)',
  (reverse) => {
    const { page, captions } = dividedCaptionPanels()
    if (reverse) page.graphicsBounds.reverse()
    const before = structuredClone({ page, captions })
    const figures = associateFigures(page, captions)
    expect(figures[0].rect).toEqual([100, 80, 450, (114 / 800) * 800])
    expect(figures[1].rect).toEqual([190, 200, 410, 470])
    expect(figures.map((figure: { caption: unknown }) => figure.caption)).toEqual(captions)
    expect(figures.every((figure: { sourceItems?: unknown }) => !figure.sourceItems)).toBe(true)
    expect({ page, captions }).toEqual(before)
  }
)

it.each([
  'insufficient-area',
  'nested-area-inflation',
  'overlapping',
  'unaligned',
  'foreign-prose',
  'independent-caption'
])('does not infer prior panel ownership from %s', (reason) => {
  const { page, captions } = dividedCaptionPanels()
  if (reason === 'insufficient-area' || reason === 'nested-area-inflation') {
    for (const graphic of page.graphicsBounds.slice(0, 2)) graphic.normalizedRect[3] = 110 / 800
    if (reason === 'nested-area-inflation') {
      page.graphicsBounds.push({
        kind: 'path',
        normalizedRect: [110 / 600, 80 / 800, 240 / 600, 110 / 800]
      })
    }
  }
  if (reason === 'overlapping')
    page.graphicsBounds[1].normalizedRect = [110 / 600, 80 / 800, 260 / 600, 114 / 800]
  if (reason === 'unaligned')
    page.graphicsBounds[1].normalizedRect = [300 / 600, 85 / 800, 450 / 600, 119 / 800]
  if (reason === 'foreign-prose')
    page.lines.push({
      text: 'Independent prose crosses the space between the panels.',
      x: 255,
      y: 90,
      width: 40,
      height: 10,
      fontSize: 10
    })
  if (reason === 'independent-caption')
    captions.push({ page: 1, lines: ['Figure 3. Independent.'], rect: [300, 118, 450, 130] })
  expect(associateFigures(page, captions)[1].rect).toEqual([190, 360, 410, 470])
})

it.each(['Independent', '7'])('rejects an unowned native inter-panel run: %s', (text) => {
  const { page, captions } = dividedCaptionPanels()
  const tokens = [{ text, rect: [260, 90, 290, 100], height: 10, baseline: 100, horizontal: true }]
  expect(associateFigures(page, captions, [], [], [], tokens)[1].rect).toEqual([190, 360, 410, 470])
})

it('keeps a captioned neighboring panel from making a raster legend ambiguous', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    lines: [],
    graphicsBounds: [
      { kind: 'path', normalizedRect: [0.07, 0.4, 0.48, 0.61] },
      { kind: 'path', normalizedRect: [0.16, 0.41, 0.46, 0.5] },
      { kind: 'image', normalizedRect: [0.55, 0.09, 0.9, 0.35] }
    ]
  }
  const result = associateFigures(page, [
    { page: 1, lines: ['Figure 1. Left plot.'], rect: [42, 490, 285, 512] },
    { page: 1, lines: ['Figure 2. Right image.'], rect: [312, 290, 553, 400] }
  ])
  expect(result.every((figure: { rect?: number[] }) => figure.rect)).toBe(true)
  expect(result[1].rect[0]).toBeGreaterThan(300)
})

it('excludes an isolated quantized footer frame without losing the plot above its legend', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    lines: [{ text: 'Journal 309', x: 40, y: 747, width: 520, height: 9, fontSize: 9 }],
    graphicsBounds: [
      { kind: 'path', normalizedRect: [0.52, 0.66, 0.93, 0.86] },
      { kind: 'path', normalizedRect: [0.066, 0.925, 0.936, 0.941] }
    ]
  }
  expect(
    associateFigures(page, [
      { page: 1, lines: ['Figure 1. Results.'], rect: [312, 695, 553, 730] }
    ])[0].rect
  ).toEqual([312, 528, 558, 688])
})

it('keeps close statistical adjustment notes inside a captioned survival plot', () => {
  const caption = {
    page: 1,
    lines: ['Figure 2. Kaplan–Meier survival curves.'],
    rect: [50, 420, 550, 440]
  }
  const notes = [
    {
      text: 'HR adjusted for age, center, tumor size, histology, chemotherapy and baseline components.',
      x: 52,
      y: 392,
      width: 490,
      height: 8,
      fontSize: 8
    },
    {
      text: 'The adjustment also includes hormonal therapy and the number of metabolic syndrome components.',
      x: 52,
      y: 402,
      width: 490,
      height: 8,
      fontSize: 8
    }
  ]
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    lines: notes,
    graphicsBounds: [{ kind: 'image', normalizedRect: [50 / 600, 100 / 800, 550 / 600, 390 / 800] }]
  }
  const found = associateFigures(page, [caption])[0]
  expect(found.rect).toEqual([50, 100, 550, 410])
  expect(
    associateFigures({ ...page, lines: notes.map((l) => ({ ...l, fontSize: 11 })) }, [caption])[0]
      .rect
  ).toBeUndefined()
  expect(
    associateFigures(
      {
        ...page,
        lines: [
          {
            ...notes[0],
            text: 'The overall findings suggest a treatment benefit that requires further investigation in future studies.'
          },
          notes[1]
        ]
      },
      [caption]
    )[0].rect
  ).toBeUndefined()
})

it('excludes a following section heading supported by a continuing body paragraph', () => {
  const line = (text: string, y: number, height = 9): object => ({
    text,
    x: 60,
    y,
    width: 230,
    height,
    fontSize: height
  })
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    graphicsBounds: [{ kind: 'image', normalizedRect: [0.1, 0.125, 0.9, 0.4] }],
    lines: [
      line('Conclusions', 330, 11),
      line('This paragraph discusses the implications of the analysis.', 345),
      line('The findings require interpretation in light of the design.', 357),
      line('Further study is needed to evaluate the clinical relevance.', 369)
    ]
  }
  const caption = { page: 1, lines: ['Figure 1. Diagnostic images.'], rect: [60, 70, 540, 90] }
  expect(associateFigures(page, [caption])[0].rect[3]).toBeLessThan(330)
  const label = { ...page, lines: [line('Conclusions', 330, 11)] }
  expect(associateFigures(label, [caption])[0].rect[3]).toBeGreaterThan(330)
})

it('finishes a dangling table title with one bounded hanging line', () => {
  const line = (text: string, x: number, y: number, width: number): object => ({
    text,
    x,
    y,
    width,
    height: 9,
    fontSize: 9
  })
  const start = line('Table 1 Clinical Characteristics and Imaging Features of', 60, 50, 240)
  const tail = line('Patients (n = 493)', 100, 60, 110)
  const header = line('Characteristics Treatment Control', 60, 82, 230)
  expect(findCaptionCandidates([{ pageNumber: 1, lines: [start, tail, header] }])[0].lines).toEqual(
    ['Table 1 Clinical Characteristics and Imaging Features of', 'Patients (n = 493)']
  )
  expect(
    findCaptionCandidates([
      { pageNumber: 1, lines: [line('Table 1. Characteristics.', 60, 50, 240), tail, header] }
    ])[0].lines
  ).toHaveLength(1)
})

it('bounds a double-spaced marked title continuation by the complete native table border', () => {
  const line = (text: string, y: number, width: number): object => ({
    text,
    x: 85,
    y,
    width,
    height: 12,
    fontSize: 12
  })
  const page = {
    pageNumber: 1,
    lines: [
      line('Table1. Patient', 106, 130),
      line('characteristics*', 133, 75),
      line('Control group', 161, 140)
    ]
  }
  const rules = [
    [80, 154, 114, 154],
    [114.4, 154, 220, 154]
  ]
  expect(findCaptionCandidates([page], new Map([[1, rules]]))[0].lines).toEqual([
    'Table1. Patient',
    'characteristics*'
  ])
  expect(findCaptionCandidates([page])[0].lines).toEqual(['Table1. Patient'])
  expect(findCaptionCandidates([page], new Map([[1, [rules[0]]]]))[0].lines).toEqual([
    'Table1. Patient'
  ])
  const complete = { ...page, lines: [line('Table1. Patient.', 106, 130), ...page.lines.slice(1)] }
  expect(findCaptionCandidates([complete], new Map([[1, rules]]))[0].lines).toEqual([
    'Table1. Patient.'
  ])
})

it('rejects running-text references while retaining numbered caption titles', () => {
  for (const text of [
    'Table 1 shows the outcomes.',
    'Fig. 2 presents the study flow.',
    'Figure 3 illustrates the changes.',
    'Fig. 4 visualizes the measured trends.',
    'Figure 5 plots the response curves.',
    'Figure 6 gives the ablation results.',
    'Figure 7 follows the calibration path.'
  ])
    expect(captionKind(text)).toBeUndefined()
  expect(captionKind('Table 1. Shows and recordings')).toBe('table')
  expect(captionKind('Fig. 2 Study flow')).toBe('figure')
})

it('rejects finite-verb table references that were split onto their own lines', () => {
  const page = readPdfFixture(resolve('test/fixtures/prose-table-reference.jsonl'))
  expect(
    findCaptionCandidates([page]).map((candidate: { lines: string[] }) => candidate.lines)
  ).toEqual([['Table 1. Baseline characteristics of participants.']])
  for (const text of [
    'Table 3 reports results the logistic regression results.',
    'Table 2. It should be mentioned that no patients had ascites.'
  ])
    expect(captionKind(text)).toBeUndefined()
})

it('rejects a bare table number emitted after a paragraph reference', () => {
  const line = (text: string, y: number, width: number): object => ({
    text,
    x: 150,
    y,
    width,
    height: 10,
    fontSize: 10
  })
  const page = {
    pageNumber: 6,
    lines: [line('Test statistics are shown in', 540, 145), line('Table 3.', 554, 32)]
  }
  expect(findCaptionCandidates([page])).toEqual([])
})

it('rejects supplementary and table labels split after a reference preposition', () => {
  const line = (text: string, y: number, x = 108): object => ({
    text,
    x,
    y,
    width: text.length * 5,
    height: 10,
    fontSize: 10
  })
  expect(
    findCaptionCandidates([
      {
        pageNumber: 1,
        lines: [line('the decoding framework is illustrated in', 680, 215), line('Figure S2.', 691)]
      }
    ])
  ).toEqual([])
  expect(
    findCaptionCandidates([
      {
        pageNumber: 1,
        lines: [line('the rates are summarized in', 680, 72), line('Table 4.', 691, 72)]
      }
    ])
  ).toEqual([])
})

it('retains double-spaced manuscript legends only below a legends heading', () => {
  const line = (text: string, y: number): object => ({
    text,
    x: 40,
    y,
    width: 440,
    height: 10,
    fontSize: 10
  })
  const lines = [
    line('LEGENDS', 200),
    line('FIGURE 1: Concentrations after treatment in', 230),
    line('participants and controls; top panel shows', 253),
    line('the mean and bottom panel shows the distribution.', 276)
  ]
  expect(findCaptionCandidates([{ pageNumber: 1, lines }])[0].lines).toHaveLength(3)
  expect(findCaptionCandidates([{ pageNumber: 1, lines: lines.slice(1) }])[0].lines).toHaveLength(1)
})

it('matches a title clipped only by crop padding when a complete source rule separates the data', () => {
  const caption = { page: 1, lines: ['Table 2. Baseline characteristics'], rect: [50, 48, 290, 58] }
  const page = { pageNumber: 1, width: 600, height: 800, lines: [] }
  const table = { rect: [48, 56, 550, 500] }
  expect(associateTableCaptions(page, [table], [caption], [[50, 61, 546, 61]])[0]?.caption).toEqual(
    caption
  )
  expect(associateTableCaptions(page, [table], [caption], [])[0]?.caption).toBeUndefined()
  expect(
    associateTableCaptions(page, [{ rect: [48, 51, 550, 500] }], [caption], [[50, 61, 546, 61]])[0]
      ?.caption
  ).toBeUndefined()
})

it('retains a raised unit exponent whose ascent differs by less than two points', () => {
  const left = { text: '500 mg/m', x: 50, y: 100, width: 45, height: 8, fontSize: 8 }
  const power = { text: '2', x: 95, y: 99, width: 3, height: 5.3, fontSize: 5.3 }
  const right = { text: 'of treatment', x: 99, y: 100, width: 50, height: 8, fontSize: 8 }
  expect(groupPageLines({ lines: [left, power, right] })[0].text).toBe('500 mg/m² of treatment')
  const detached = groupPageLines({ lines: [left, { ...power, x: 200 }, right] })
  expect(detached.some((l: { text: string }) => l.text.includes('²'))).toBe(false)
})

it('associates an explicitly labeled unnumbered table title without inventing a number', () => {
  // A single-table document may use the unnumbered title "Table.".
  const text = 'Table. Clinicopathologic Characteristics of Patients in SOFT'
  const page = {
    pageNumber: 3,
    width: 612,
    height: 792,
    lines: [
      { text, x: 311.7826, y: 68.0598, width: 183.7641, height: 7.4835, fontSize: 7.4835 },
      { text: 'No. (%)', x: 397, y: 84, width: 25, height: 7, fontSize: 7 }
    ]
  }
  const candidates = findCaptionCandidates([page])
  expect(candidates).toHaveLength(1)
  expect(candidates[0].lines).toEqual([text])
  const result = associateTableCaptions(page, [{ rect: [308, 77.33, 520.67, 479.11] }], candidates)
  expect(result[0].caption?.lines).toEqual([text])
})

it('requires punctuation and title text for an unnumbered table label', () => {
  expect(captionKind('Table: Baseline characteristics')).toBe('table')
  for (const text of [
    'Table',
    'Table.',
    'Table shows the patient characteristics.',
    'Table. shows the patient characteristics.'
  ]) {
    expect(captionKind(text)).toBeUndefined()
  }
})

it.each([
  ['TABLE', 'table'],
  ['table', 'table'],
  ['tAbLe', 'table'],
  ['FIGURE', 'figure'],
  ['figure', 'figure'],
  ['fIgUrE', 'figure']
])('recognizes an explicit unnumbered %s label without loosening title evidence', (label, kind) => {
  const text = `${label}: Baseline characteristics`,
    page = {
      pageNumber: 1,
      width: 600,
      height: 800,
      lines: [{ text, x: 50, y: 50, width: 180, height: 10, fontSize: 10 }]
    }
  expect(captionKind(text)).toBe(kind)
  expect(findCaptionCandidates([page])[0]?.lines).toEqual([text])
  expect(captionKind(`${label}. shows the patient characteristics.`)).toBeUndefined()
})

it('keeps stacked titles with their tables when a header rule precedes the predicted rows', () => {
  const page = { pageNumber: 173, height: 841.89, lines: [] }
  const tables = [
    { rect: [54, 177.3466, 516, 249.3671] },
    { rect: [56.6667, 311.5507, 516.6667, 754.8172] }
  ]
  const captions = [
    {
      page: 173,
      rect: [60.0015, 154.5002, 427.83135, 163.0002],
      lines: ['TABLE 33 Dose prescriptions']
    },
    {
      page: 173,
      rect: [60.0095, 271.5011, 224.57715, 280.0011],
      lines: ['TABLE 34 Amendments to eligibility criteria']
    }
  ]
  const rule = [63.0015, 307.8927, 512.9995, 307.8927]
  expect(
    associateTableCaptions(page, tables, captions, [rule]).map(
      (m: { caption: unknown }) => m.caption
    )
  ).toEqual(captions)
  expect(associateTableCaptions(page, tables, captions)[1].caption).toBeUndefined()
  expect(
    associateTableCaptions(page, tables, captions, [[230, 307.8927, 300, 307.8927]])[1].caption
  ).toBeUndefined()
})

it.each([
  ['FIG A1. Progression-free survival.', 'figure'],
  ['TABLE A4. Adverse events.', 'table'],
  ['FIG A1 shows the survival results.', undefined],
  ['Table A1 presents the analysis.', undefined]
])(
  'recognizes numbered appendix captions without accepting inline references: %s',
  (text, kind) => {
    expect(captionKind(text)).toBe(kind)
  }
)

it('associates a top-aligned marginal title on either side of a table', () => {
  const page = { pageNumber: 1, height: 800, lines: [] }
  const tables = [{ rect: [200, 100, 450, 300] }]
  for (const rect of [
    [40, 100, 180, 125],
    [475, 100, 590, 125]
  ]) {
    const caption = { page: 1, lines: ['Table 1. Baseline characteristics'], rect }
    expect(associateTableCaptions(page, tables, [caption])[0].caption).toEqual(caption)
    expect(
      associateTableCaptions(page, tables, [{ ...caption, rect: [475, 180, 590, 205] }])[0].caption
    ).toBeUndefined()
  }
})

it('keeps a caption in the neighboring column away from a side-by-side table', () => {
  const page = { pageNumber: 3, height: 810, lines: [] }
  const tables = [{ rect: [43, 232, 304, 310] }, { rect: [307, 282, 511, 360] }]
  const captions = [
    { page: 3, lines: ['Table 2. Surgical procedures'], rect: [51, 209, 161, 219] },
    {
      page: 3,
      lines: ['Table 5. VAS pain scores on coughing'],
      rect: [312, 249, 561, 269]
    }
  ]
  expect(
    associateTableCaptions(page, tables, captions).map((m: { caption: unknown }) => m.caption)
  ).toEqual(captions)
})

it('stops a caption at a segmented native border overlapping the next glyph box slightly', () => {
  const line = (text: string, y: number, width: number): object => ({
    text,
    x: 72,
    y,
    width,
    height: 11,
    fontSize: 11
  })
  const page = {
    pageNumber: 1,
    lines: [
      line('Table 1. Definitions of key terms', 71, 245),
      line('Term Definition', 87.26, 213),
      line('Average price Actual price paid for medication', 103.2, 412)
    ]
  }
  const rules = [
    [66, 87.74, 234, 87.74],
    [234.5, 87.74, 545, 87.74]
  ]
  expect(findCaptionCandidates([page], new Map([[1, rules]]))[0].lines).toEqual([
    'Table 1. Definitions of key terms'
  ])
  expect(findCaptionCandidates([page], new Map([[1, [rules[0]]]]))[0].lines.length).toBeGreaterThan(
    1
  )
})

it('keeps an unpunctuated table number with its indented title above a native rule', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [
      { text: 'Table 1', x: 54, y: 272.935, width: 33.032, height: 8, fontSize: 8 },
      {
        text: 'Clinicopathological factors.',
        x: 51,
        y: 284.935,
        width: 104.832,
        height: 8,
        fontSize: 8
      },
      { text: 'Factors', x: 160, y: 299.647, width: 29, height: 8, fontSize: 8 },
      { text: 'Control (n = 19)', x: 400, y: 299.647, width: 65, height: 8, fontSize: 8 }
    ]
  }
  const rules = new Map([[1, [[51, 297.185, 558, 297.185]]]])
  expect(findCaptionCandidates([page], rules)[0].lines).toEqual([
    'Table 1',
    'Clinicopathological factors.'
  ])
  expect(findCaptionCandidates([page])[0].lines).toEqual(['Table 1'])
})

it('keeps stacked raster and vector panels under one caption beside a separated-letter reference', () => {
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    invalidGraphicsBounds: 0,
    lines: [
      {
        text: 'Fig. 1 D illustrates the measured response.',
        x: 310,
        y: 55,
        width: 235,
        height: 10,
        fontSize: 10
      },
      { text: 'FIGURE 1 Response panels (A–D).', x: 50, y: 610, width: 240, height: 8, fontSize: 8 }
    ],
    graphicsBounds: [
      { kind: 'image', normalizedRect: [80 / 600, 60 / 800, 260 / 600, 450 / 800] },
      { kind: 'path', normalizedRect: [80 / 600, 440 / 800, 260 / 600, 590 / 800] }
    ]
  }
  const captions = findCaptionCandidates([page])
  const figures = associateFigures(page, captions)
  expect(captions).toHaveLength(1)
  expect(figures).toHaveLength(1)
  expect(figures[0].rect).toEqual([80, 60, 260, 590])
})

it.each([
  'intact',
  'missing-raster',
  'distant-raster',
  'tail-alignment',
  'tail-font',
  'intervening-text'
])('closes a raster caption before a neighboring independent caption: %s', (kind) => {
  const line = (text: string, x: number, y: number, width: number): unknown => ({
    text,
    x,
    y,
    width,
    height: 9,
    fontSize: 9
  })
  const page = {
    pageNumber: 1,
    width: 600,
    height: 800,
    rotation: 0,
    invalidGraphicsBounds: 0,
    lines: [
      line('Figure 2: Distribution of repeated measurements in', 53.8, 152.6, 240.2),
      line('Groups', 53.5, 163.5, 26.2),
      line('The highest response values were found in groups such as sets of', 53.5, 242, 240.5),
      line('Figure 3: Distribution of positive and negative responses', 318, 255.3, 240.2)
    ],
    graphicsBounds: [{ kind: 'image', normalizedRect: [55 / 600, 83 / 800, 296 / 600, 155 / 800] }]
  }
  if (kind === 'missing-raster') page.graphicsBounds = []
  if (kind === 'distant-raster') page.graphicsBounds[0].normalizedRect[3] = 100 / 800
  if (kind === 'tail-alignment') (page.lines[1] as { x: number }).x += 30
  if (kind === 'tail-font') (page.lines[1] as { fontSize: number }).fontSize = 12
  if (kind === 'intervening-text') page.lines.push(line('Independent text.', 50, 178, 180))
  const captions = findCaptionCandidates([page])
  expect(
    captions.some(
      (c: { lines: string[] }) =>
        c.lines.join(' ') === 'Figure 2: Distribution of repeated measurements in Groups'
    )
  ).toBe(kind === 'intact')
})

it.each([
  'Figure 7 or in the following discussion for clarity.',
  'Fig. 7 (a)-(d), whereas the alternative estimate differs.'
])(
  'keeps a conjunction or panel-range continuation with its complete native paragraph: %s',
  (pointer) => {
    const lines = [
      'The comparison gives a complete account of the measured',
      'results for the independently observed groups shown in',
      pointer,
      'The following sentence continues the same discussion.'
    ].map((text, i) => ({ text, x: 50, y: 100 + i * 12, width: 250, height: 10, fontSize: 10 }))
    const page = {
      pageNumber: 1,
      width: 600,
      height: 800,
      rotation: 0,
      invalidGraphicsBounds: 0,
      lines,
      graphicsBounds: [] as { kind: string; normalizedRect: number[] }[]
    }
    // A disjoint equation rule above the complete source rows grants no figure ownership.
    page.graphicsBounds.push({
      kind: 'path',
      normalizedRect: [200 / 600, 92 / 800, 220 / 600, 99 / 800]
    })
    expect(findCaptionCandidates([page])).toEqual([])
    for (const change of ['preposition', 'leading', 'font', 'crossing-graphic']) {
      const other = structuredClone(page)
      if (change === 'preposition')
        other.lines[1].text = 'The measurements have an independent descriptive title.'
      if (change === 'leading') other.lines[1].y -= 4
      if (change === 'font') other.lines[1].fontSize = 9
      if (change === 'crossing-graphic')
        other.graphicsBounds[0].normalizedRect = [200 / 600, 103 / 800, 220 / 600, 114 / 800]
      expect(findCaptionCandidates([other]).some((c) => c.lines[0] === pointer)).toBe(true)
    }
  }
)

const followingPlateCaption = (): ReturnType<typeof JSON.parse> => {
  const prior = {
    pageNumber: 1,
    width: 600,
    height: 800,
    rotation: 0,
    invalidGraphicsBounds: 0,
    lines: [
      {
        text: 'Figure 7 shows a separate experimental illustration',
        x: 72,
        y: 72,
        width: 440,
        height: 12,
        fontSize: 12
      }
    ],
    graphicsBounds: [
      { kind: 'image', imageHash: 'a'.repeat(64), normalizedRect: [0.15, 0.5, 0.85, 0.9] }
    ]
  }
  const page = {
    pageNumber: 2,
    width: 600,
    height: 800,
    rotation: 0,
    invalidGraphicsBounds: 0,
    graphicsBounds: [] as typeof prior.graphicsBounds,
    lines: [
      'Figure 7. Measured observations collected for the independent groups were',
      'recorded for each experimental condition and each repeated measurement',
      'each shade denotes a separate experimental group.',
      '3.4. Subsequent analysis',
      'A separate paragraph begins after the section heading.'
    ].map((text, i) => ({
      text,
      x: 72,
      y: [72, 100, 128, 168, 208][i],
      width: i === 2 ? 330 : 440,
      height: 12,
      fontSize: 12
    }))
  }
  return { prior, page }
}

it('retains a double-spaced next-page caption through its separate section boundary', () => {
  const f = followingPlateCaption(),
    before = structuredClone(f)
  const found = findCaptionCandidates([f.prior, f.page])
  expect(found).toHaveLength(1)
  expect(found[0].lines).toEqual(f.page.lines.slice(0, 3).map((l) => l.text))
  expect(found[0].rect[3]).toBe(140)
  expect(f).toEqual(before)
})

it.each([
  'number',
  'competing-image',
  'leading',
  'font',
  'heading',
  'unclosed',
  'intervening-line'
])(
  'does not extend a following-page caption with incomplete native boundary evidence: %s',
  (change) => {
    const f = followingPlateCaption()
    if (change === 'number')
      f.prior.lines[0].text = 'Figure 8 shows a separate experimental illustration'
    if (change === 'competing-image')
      f.prior.graphicsBounds.push(structuredClone(f.prior.graphicsBounds[0]))
    if (change === 'leading') f.page.lines[1].y += 5
    if (change === 'font') f.page.lines[1].fontSize = 11
    if (change === 'heading') f.page.lines[3].text = 'An independent body paragraph begins here.'
    if (change === 'unclosed')
      f.page.lines[2].text = 'each shade denotes a separate experimental group'
    if (change === 'intervening-line')
      f.page.lines.push({
        text: 'A separate native source line',
        x: 72,
        y: 90,
        width: 440,
        height: 12,
        fontSize: 12
      })
    const found = findCaptionCandidates([f.prior, f.page]).find((c) => c.page === 2)
    expect(found?.lines).not.toEqual(f.page.lines.slice(0, 3).map((l) => l.text))
  }
)

it.each([
  'Figure 2 (Appendix) shows an example.',
  'Fig. 3 (Supplementary material) depicts the response.',
  'Figure 4 (Supplement) presents the result.'
])('does not treat an appendix reference as a caption: %s', (text) =>
  expect(captionKind(text)).toBeUndefined()
)
it.each(['Figure 2. Example responses.', 'Figure 3: Supplementary measurements.'])(
  'retains punctuation-delimited captions beside appendix prose: %s',
  (text) => expect(captionKind(text)).toBe('figure')
)
