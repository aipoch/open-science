import { strToU8, zipSync } from 'fflate'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { describe, expect, it } from 'vitest'

import { docxToMarkdown } from './docx-import'

const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const body = (content: string): string =>
  `<w:document xmlns:w="${ns}"><w:body>${content}</w:body></w:document>`
const zip = (xml: string, extras: Record<string, Uint8Array> = {}): Uint8Array =>
  zipSync({
    '[Content_Types].xml': strToU8('<Types/>'),
    'word/document.xml': strToU8(xml),
    ...extras
  })
const p = (value: string): string => `<w:p><w:r><w:t>${value}</w:t></w:r></w:p>`

describe('DOCX to Markdown draft', () => {
  it('recognizes headings, merges styled runs, and imports table text in row order', async () => {
    const xml =
      body(`<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Result</w:t></w:r></w:p>
      <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Fi</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>rst</w:t></w:r>
      <w:r><w:t xml:space="preserve"> and </w:t></w:r><w:r><w:rPr><w:i/><w:b w:val="0"/></w:rPr><w:t>last</w:t></w:r></w:p>
      <w:tbl><w:tr><w:tc>${p('Name')}</w:tc><w:tc>${p('Value')}</w:tc></w:tr>
      <w:tr><w:tc>${p('A')}</w:tc><w:tc>${p('1')}${p('2')}</w:tc></w:tr></w:tbl>`)
    expect(await docxToMarkdown(zip(xml))).toBe(
      '## Result\n\n**First** and *last*\n\nName | Value\n\nA | 1; 2\n'
    )
  })

  it('imports rectangular Word tables as GFM, preserving alignment, marks and literal pipes/HTML', async () => {
    const xml = body(`<w:tbl><w:tr><w:tc>${p('A')}</w:tc><w:tc>${p('B')}</w:tc></w:tr>
      <w:sdt><w:sdtContent><w:tr><w:tc><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>A|B</w:t></w:r></w:p></w:tc>
      <w:tc>${p('&lt;img src=x&gt;')}</w:tc></w:tr></w:sdtContent></w:sdt></w:tbl>`)
    const [table] = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(await docxToMarkdown(zip(xml))).children
    expect(table).toMatchObject({
      type: 'table',
      align: ['right', null],
      children: [
        { children: [{ children: [{ value: 'A' }] }, { children: [{ value: 'B' }] }] },
        {
          children: [
            { children: [{ type: 'strong', children: [{ type: 'text', value: 'A|B' }] }] },
            { children: [{ type: 'text', value: '<img src=x>' }] }
          ]
        }
      ]
    })
  })

  it('keeps nested, merged, sparse and oversized tables in reading order without grid expansion', async () => {
    const row = (...cells: string[]): string =>
      `<w:tr>${cells.map((cell) => `<w:tc>${cell}</w:tc>`).join('')}</w:tr>`
    const table = (rows: string): string => `<w:tbl>${rows}</w:tbl>`
    for (const [xml, text] of [
      [
        table(row(p('before'), table(row(p('nested')))) + row(p('after'))),
        'before | nested\n\nafter'
      ],
      [table(row(`<w:tcPr><w:gridSpan w:val="9999999999"/></w:tcPr>${p('wide')}`)), 'wide'],
      [table(row(p('a'), p('b')) + row(p('only'))), 'a | b\n\nonly'],
      [table(row(p('z')).repeat(1025)), Array(1025).fill('z').join('\n\n')]
    ])
      expect(await docxToMarkdown(zip(body(xml)))).toBe(text + '\n')
  })

  it('does not pad every row to match the longest cell', async () => {
    const value = 'x'.repeat(5000)
    const row = (text: string): string => `<w:tr><w:tc>${p(text)}</w:tc></w:tr>`
    const md = await docxToMarkdown(
      zip(body(`<w:tbl>${row(value)}${row('short').repeat(100)}</w:tbl>`))
    )
    expect(md.length).toBeLessThan(value.length + 2000)
    expect(md).toContain('| short |')
  })

  it('reads only visible Word text, not HTML, relationship targets, field instructions, or deleted text', async () => {
    const xml = body(`<w:p><w:hyperlink><w:r><w:t>Link</w:t></w:r></w:hyperlink>
      <w:r><w:br/><w:t>&lt;img src=x&gt;</w:t><w:instrText>instruction</w:instrText></w:r>
      <w:del>${p('deleted')}</w:del><html xmlns="http://www.w3.org/1999/xhtml">${p('foreign')}</html></w:p>`)
    const md = await docxToMarkdown(
      zip(xml, {
        'word/_rels/document.xml.rels': strToU8(
          '<Relationship Target="https://example.test" TargetMode="External"/>'
        )
      })
    )
    expect(md).toContain('Link\\\n')
    expect(md).toContain('\\<img src=x>')
    expect(md).not.toMatch(/instruction|deleted|foreign|https:/)
  })

  it('rejects missing parts, foreign roots, and DTDs', async () => {
    for (const bytes of [
      zipSync({ other: strToU8('x') }),
      zip('<document><body/></document>'),
      zip(`<!DOCTYPE w:document>${body('')}`)
    ]) {
      await expect(docxToMarkdown(bytes)).rejects.toMatchObject({ code: 'INVALID_PACKAGE' })
    }
  })

  it('rejects oversized decompressed output even with understated directory sizes', async () => {
    const bytes = zip(body(p('x'.repeat(8 * 1024 * 1024))))
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const name = strToU8('word/document.xml')
    for (let i = 0; i < bytes.length - 46; i++) {
      if (view.getUint32(i, true) === 0x02014b50 && name.every((b, j) => bytes[i + 46 + j] === b))
        view.setUint32(i + 24, 16, true)
    }
    await expect(docxToMarkdown(bytes)).rejects.toMatchObject({ code: 'RESOURCE_LIMIT_EXCEEDED' })
  })
})
