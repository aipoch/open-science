// @vitest-environment node
import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it, vi } from 'vitest'

import { docxToMarkdown } from './docx-import'
import { DOCX_MIME_TYPE, docxCopyName, saveMarkdownAsDocx } from './docx-export'
import { markdownToDocx } from './markdown-to-docx'

const sample = `# Report

**Bold** and *italic* with [a link](https://example.test).

- First
- Second

1. One
2. Two

| Name | Value |
| --- | ---: |
| A | 42 |

\`\`\`ts
const answer = 42
\`\`\`
`

describe('Markdown to DOCX copy', () => {
  it('builds a readable Word package with the supported editor structures', async () => {
    const bytes = new Uint8Array(await markdownToDocx(sample, 'Report'))

    const parts = unzipSync(bytes)
    expect(Object.keys(parts)).toEqual(
      expect.arrayContaining([
        '[Content_Types].xml',
        'word/document.xml',
        'word/styles.xml',
        'word/numbering.xml'
      ])
    )
    const xml = strFromU8(parts['word/document.xml'])
    expect(xml).toContain('Report')
    expect(xml).toContain('Heading1')
    expect(xml).toContain('w:b')
    expect(xml).toContain('w:i')
    expect(xml).toContain('w:hyperlink')
    expect(xml).toContain('w:numPr')
    expect(xml).toContain('w:tbl')
    expect(strFromU8(parts['word/_rels/document.xml.rels'])).toContain('https://example.test')

    const markdown = await docxToMarkdown(bytes)
    expect(markdown).toContain('# Report')
    expect(markdown).toContain('Bold')
    expect(markdown).toContain('a link')
    expect(markdown).toContain('Name')
    expect(markdown).toContain('A')
  })

  it('derives a distinct copy name from either extension case', () => {
    expect(docxCopyName('report.docx')).toBe('report-edited.docx')
    expect(docxCopyName('REPORT.DOCX')).toBe('REPORT-edited.docx')
    expect(docxCopyName('report')).toBe('report-edited.docx')
  })

  it('sends a new-file Save As request without touching the source name', async () => {
    const save = vi.fn().mockResolvedValue({ saved: true })
    await expect(saveMarkdownAsDocx({ markdown: sample, name: 'report.docx', save })).resolves.toBe(
      true
    )

    const request = save.mock.calls[0]![0]
    expect(request).toMatchObject({
      mimeType: DOCX_MIME_TYPE,
      suggestedName: 'report-edited.docx'
    })
    expect(request.data).toBeInstanceOf(ArrayBuffer)
    expect(new Uint8Array(request.data).slice(0, 2)).toEqual(new Uint8Array([0x50, 0x4b]))
  })
})
