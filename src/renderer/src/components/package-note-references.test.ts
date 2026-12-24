import { expect, it } from 'vitest'
import { parseReferences } from './package-note-references'
import { matchReferences, pageDocument } from './package-note-check'

const images = (...names: string[]): { detail: string; image: boolean }[] =>
  names.map((detail) => ({ detail, image: true }))

it('groups only used local destinations, preserving exact UTF-16 ranges and definition positions', () => {
  const source = [
    '😀 [a](./a%20b.csv "a") [b](attachment/a%20b.csv) [c](cafe%CC%81.csv)',
    '![plot][ID] [ok](https://x) [anchor](#a) [s](./.resources/skill/name)',
    '`[hidden](./code)` <!-- [hidden](./comment) -->',
    '',
    '[id]: <a b.csv>',
    '[unused]: x.csv',
    '',
    '~~~',
    '[hidden](./fence)',
    '~~~'
  ].join('\n')
  const refs = parseReferences('md', source)
  const issues = matchReferences(refs, images('café.csv'))
  expect(issues).toHaveLength(1)
  expect(issues[0].locations.map(({ from, to, line }) => [line, source.slice(from, to)])).toEqual([
    [1, './a%20b.csv'],
    [1, 'attachment/a%20b.csv'],
    [5, 'a b.csv']
  ])
  expect(issues[0].locations[2].useLine).toBe(2)
  expect(matchReferences(refs, images('café.csv', 'a b.csv'))).toEqual([])
})

it('separates unsupported paths from missing files, skipping remote and managed links', () => {
  const paths = [
    '/x/a.png',
    'file:///x',
    'C:\\x\\a.png',
    '\\\\host\\x',
    '../a.png',
    'a.png?v=1',
    '%xx',
    'A.png',
    'a.png',
    './attachment/a.png',
    '//cdn/x',
    '#here',
    'data:image/png,a',
    'blob:x',
    'mailto:x',
    'x:custom',
    './.resources/connector/name'
  ]
  const refs = parseReferences('html', paths.map((x) => '<img src="' + x + '">').join('\n'))
  expect(matchReferences(refs, images('a.png')).map((x) => x.reason)).toEqual([
    'absolute',
    'absolute',
    'absolute',
    'absolute',
    'invalid',
    'invalid',
    'invalid',
    'case'
  ])
})

it('uses HTML attribute locations, ignores comments and script bodies and flags unsupported local loads', () => {
  const text =
    '<!-- <img src="bad"> --><script>let x=\'<img src="bad">\'</script>\n<a HREF = "a&amp;b.csv">x</a><video poster="a.png"></video><style>p{background:url(./x.png)}</style>'
  const issues = matchReferences(parseReferences('html', text), images('a.png'))
  expect(issues.map((x) => x.reason)).toEqual(['missing', 'unsupported', 'missing'])
  const loc = issues[0].locations[0]
  expect(text.slice(loc.from, loc.to)).toBe('a&amp;b.csv')
  expect(matchReferences(parseReferences('html', text), images('a&b.csv'))[0].path).toBe('a.png')
})

it('maps stored byte pages and unsaved edits to logical lines including split links', () => {
  const doc = pageDocument(
    [
      { offset: 0, end: 8, text: '😀\r\nx\n' },
      { offset: 8, end: 15, text: '[x](./a' },
      { offset: 15, end: 19, text: '.md)' }
    ],
    [{ offset: 0, end: 8, text: '改\r\n' }]
  )
  expect(doc.pages.map((p) => [p.page.offset, p.from, p.line])).toEqual([
    [0, 0, 1],
    [8, 2, 2],
    [15, 9, 2]
  ])
  expect(parseReferences('md', doc.text)[0]).toMatchObject({ line: 2, from: 6, to: 12 })
})

it('ignores data candidates and strips only the fallback that a package image replaces', () => {
  const text =
    '<source srcset="data:image/png;base64,AA 1x, b.png 2x"><img src="./a.png" srcset="./ignored.png"><img src="../bad.png" srcset="local.png 2x">'
  expect(matchReferences(parseReferences('html', text), []).map((ref) => ref.path)).toEqual([
    'b.png',
    './a.png',
    '../bad.png',
    'local.png'
  ])
})

it('keeps CRLF pairs across byte page boundaries on one logical line break', () => {
  const source = pageDocument([
    { offset: 0, end: 2, text: 'a\r' },
    { offset: 2, end: 11, text: '\n[x](x.y)' }
  ])
  expect(source.text).toBe('a\n[x](x.y)')
  expect(parseReferences('md', source.text)[0].line).toBe(2)
})

it('requires a previewable image only where the destination is used as an image', () => {
  const files = [
    { detail: 'data.csv', image: false },
    { detail: 'huge.png', image: false },
    { detail: 'ok.png', image: true }
  ]
  const refs = parseReferences(
    'md',
    [
      '[download](data.csv) ![bad](data.csv) ![ok](ok.png)',
      '[download][id] ![bad][id]',
      '',
      '[id]: huge.png'
    ].join('\n')
  )
  const issues = matchReferences(refs, files)
  expect(issues.map((i) => [i.reason, i.locations.length])).toEqual([
    ['unsupported', 1],
    ['unsupported', 1]
  ])
  expect(issues[1].locations[0]).toMatchObject({ image: true, useLine: 2, line: 4 })
  expect(
    matchReferences(
      parseReferences(
        'html',
        '<a href="data.csv">csv</a><img src="data.csv"><img src=huge.png><img src="ok.png">'
      ),
      files
    ).map((i) => i.path)
  ).toEqual(['data.csv', 'huge.png'])
})

it('scans static style attributes and srcset without splitting remote URL commas or entities', () => {
  const source = [
    '<img srcset="https://a.test/a,b.png 1x, https://a.test/c.png 2x">',
    '<source srcset="https&#58;//a.test/a,b 1x, a&amp;b.png 2x">',
    '<div style="color:red;background:url(&quot;./a&amp;b.png&quot;)"></div>',
    '<div style="background:url(./missing.png)"></div>',
    '<div style="background:url(https://example.org/a,b.png)"></div>',
    '<img src="  ./x.png  " srcset="ignored.png">',
    '<div style="background:url(&quot; https://a.test/a,b.png &quot;)"></div>',
    '<a href="&#32;file:///tmp/test.csv&#32;">file</a>'
  ].join('\n')
  expect(
    matchReferences(parseReferences('html', source), []).flatMap(({ path, locations }) =>
      locations.map(({ from, to }) => [path, source.slice(from, to)])
    )
  ).toEqual([
    ['a&b.png', 'a&amp;b.png'],
    ['a&b.png', './a&amp;b.png'],
    ['./missing.png', './missing.png'],
    ['./x.png', './x.png'],
    ['file:///tmp/test.csv', 'file:///tmp/test.csv']
  ])
})

it('transfers a long definition once and preserves every use and its definition target', () => {
  const source = '[see][ref]\n'.repeat(2000) + '\n[ref]: ./' + 'a'.repeat(8192) + '.csv'
  const refs = parseReferences('md', source)
  expect(refs).toHaveLength(1)
  const [issue] = matchReferences(refs, [])
  expect(issue.locations).toHaveLength(2000)
  expect(issue.locations.at(-1)).toMatchObject({ useLine: 2000, line: 2002 })
  expect(JSON.stringify(refs).length).toBeLessThan(source.length)
})

it('checks presentation paths separately from ordinary package files', () => {
  const files = images('logo.png')
  const paths = ['assets/logo.png', 'styles/a.css', 'scripts/app.js']
  expect(matchReferences(parseReferences('md', '![fig](./assets/logo.png)'), files, paths)).toEqual(
    []
  )
  const refs = parseReferences(
    'html',
    '<link rel="stylesheet" href="styles/a.css"><script src="scripts/app.js"></script><img src="assets/logo.png"><img src="wrong/logo.png"><iframe src="scripts/app.js"></iframe>'
  )
  expect(matchReferences(refs, files, paths).map(({ path, reason }) => [path, reason])).toEqual([
    ['wrong/logo.png', 'missing'],
    ['scripts/app.js', 'unsupported']
  ])
})

it.each(['module', ' importmap ', 'SpeculationRules'])(
  'locates unsupported %s scripts without flagging classic scripts',
  (type) => {
    const source =
      '<script src="scripts/app.js"></script>\n<img src=" ./img/logo.png ">\n<script type="' +
      type +
      '" src="  ./scripts/app.js  "></script>'
    const issues = matchReferences(
      parseReferences('html', source),
      [],
      ['scripts/app.js', 'img/logo.png']
    )
    expect(issues).toMatchObject([{ reason: 'unsupported', locations: [{ line: 3 }] }])
    const { from, to } = issues[0].locations[0]
    expect(source.slice(from, to)).toBe('./scripts/app.js')
  }
)
