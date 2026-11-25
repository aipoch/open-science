import type { AlignType, Heading, Paragraph, PhrasingContent, Table, TableRow } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkStringify from 'remark-stringify'
import { SaxesParser } from 'saxes'
import { unified } from 'unified'

import { OfficePackageValidationError, readDocxDocumentXml } from '../office-package'

import { fitsEditorTable } from './markdown-codec'

const markdown = unified()
  .use(remarkGfm, { tablePipeAlign: false })
  .use(remarkMath)
  .use(remarkStringify)
const wordNamespaces = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main'
])

// A small, inert tree of only the WordprocessingML elements used below. Do not parse arbitrary
// namespaced XML into a browser document: even valid packages may contain XHTML, SVG, or images.
type WordNode = { name: string; value?: string; children: WordNode[] }
const allowedChildren: Record<string, string[]> = {
  root: ['document'],
  document: ['body'],
  body: ['p', 'tbl', 'sdt'],
  sdt: ['sdtContent'],
  sdtContent: ['p', 'tbl', 'tr', 'tc', 'r', 'hyperlink', 'sdt'],
  tbl: ['tr', 'sdt'],
  tr: ['trPr', 'tc', 'sdt'],
  trPr: ['gridBefore', 'gridAfter'],
  tc: ['tcPr', 'p', 'tbl', 'sdt'],
  tcPr: ['gridSpan', 'vMerge', 'hMerge'],
  p: ['pPr', 'r', 'hyperlink', 'ins', 'sdt', 'fldSimple'],
  pPr: ['pStyle', 'outlineLvl', 'jc'],
  hyperlink: ['r'],
  ins: ['r', 'hyperlink'],
  fldSimple: ['r'],
  r: ['rPr', 't', 'br', 'cr', 'tab'],
  rPr: ['b', 'i']
}

function readWordBody(xml: Uint8Array): WordNode {
  const root: WordNode = { name: 'root', children: [] }
  const stack: (WordNode | undefined)[] = [root]
  const parser = new SaxesParser({ xmlns: true })
  parser.on('opentag', (tag) => {
    const parent = stack.at(-1)
    if (
      !parent ||
      !wordNamespaces.has(tag.uri) ||
      !allowedChildren[parent.name]?.includes(tag.local)
    ) {
      stack.push(undefined)
      return
    }
    const node: WordNode = { name: tag.local, children: [] }
    node.value = Object.values(tag.attributes).find(
      (attr) => attr.local === 'val' && wordNamespaces.has(attr.uri)
    )?.value
    parent.children.push(node)
    stack.push(node)
  })
  const text = (value: string): void => {
    const node = stack.at(-1)
    if (node?.name === 't') node.value = (node.value ?? '') + value
  }
  parser.on('text', text)
  parser.on('cdata', text)
  parser.on('closetag', () => {
    stack.pop()
  })
  parser.write(new TextDecoder().decode(xml)).close()
  const body = root.children[0]?.children.find((node) => node.name === 'body')
  if (!body) throw new OfficePackageValidationError('INVALID_PACKAGE', 'Missing Word document body')
  return body
}

// Content controls can wrap rows, cells, or whole blocks without changing their structure.
function* visibleChildren(node: WordNode): Generator<WordNode> {
  for (const child of node.children) {
    if (child.name === 'sdt' || child.name === 'sdtContent') yield* visibleChildren(child)
    else yield child
  }
}
const prop = (node: WordNode | undefined, name: string): WordNode | undefined =>
  node?.children.find((child) => child.name === name)
const enabled = (node: WordNode | undefined): boolean =>
  !!node && !['false', '0', 'off'].includes(node.value ?? '')

function paragraph(node: WordNode): Paragraph | Heading {
  const properties = prop(node, 'pPr')
  const style = prop(properties, 'pStyle')?.value ?? ''
  const outline = prop(properties, 'outlineLvl')?.value
  const level =
    Number(/^heading\s*([1-6])$/i.exec(style)?.[1]) ||
    (outline && /^[0-5]$/.test(outline) ? Number(outline) + 1 : 0)
  const children: PhrasingContent[] = []
  // Word splits runs for reasons unrelated to formatting (spellcheck, edits, etc.). Merge adjacent
  // runs with the same marks rather than serializing ambiguous adjacent emphasis delimiters.
  let pending = ''
  let bold = false
  let italic = false
  const flush = (): void => {
    if (!pending) return
    let content: PhrasingContent = { type: 'text', value: pending }
    if (italic) content = { type: 'emphasis', children: [content] }
    if (bold) content = { type: 'strong', children: [content] }
    children.push(content)
    pending = ''
  }
  function visit(child: WordNode): void {
    if (child.name !== 'r') {
      child.children.forEach(visit)
      return
    }
    const properties = prop(child, 'rPr')
    const b = enabled(prop(properties, 'b'))
    const i = enabled(prop(properties, 'i'))
    if (bold !== b || italic !== i) flush()
    bold = b
    italic = i
    for (const item of child.children) {
      if (item.name === 't') pending += item.value ?? ''
      else if (item.name === 'tab') pending += ' '
      else if (item.name === 'br' || item.name === 'cr') {
        flush()
        children.push({ type: 'break' })
      }
    }
  }
  node.children.forEach(visit)
  flush()
  return level
    ? { type: 'heading', depth: level as Heading['depth'], children }
    : { type: 'paragraph', children }
}

const cellsOf = (row: WordNode): WordNode[] =>
  Array.from(visibleChildren(row)).filter((child) => child.name === 'tc')

// GFM requires a header: use the first physical row. Keep only simple rectangular tables as
// grids; never allocate cells from untrusted span counts, grid offsets, or a large sparse shape.
function asTable(rows: WordNode[]): Table | null {
  const width = rows[0] ? cellsOf(rows[0]).length : 0
  if (!fitsEditorTable(rows.length, width)) return null
  const children: TableRow[] = []
  const align: AlignType[] = Array(width).fill(null)
  for (const row of rows) {
    const cells = cellsOf(row)
    if (width !== cells.length || prop(row, 'trPr')?.children.some((p) => p.value !== '0'))
      return null
    const current: TableRow = { type: 'tableRow', children: [] }
    for (const [col, cell] of cells.entries()) {
      if (prop(cell, 'tcPr')?.children.some((p) => p.name !== 'gridSpan' || p.value !== '1'))
        return null
      const content = Array.from(visibleChildren(cell)).filter((item) => item.name !== 'tcPr')
      if (content.length > 1 || (content[0] && content[0].name !== 'p')) return null
      const p = content[0] && paragraph(content[0])
      if (p && (p.type !== 'paragraph' || p.children.some((item) => item.type === 'break')))
        return null
      const jc = prop(prop(content[0], 'pPr'), 'jc')?.value
      if (jc === 'left' || jc === 'center' || jc === 'right') {
        // Column alignment can't represent conflicting explicit paragraph alignments.
        if (align[col] && align[col] !== jc) return null
        align[col] = jc
      }
      current.children.push({ type: 'tableCell', children: p?.children ?? [] })
    }
    children.push(current)
  }
  return { type: 'table', align, children }
}

type ImportedBlock = Paragraph | Heading | Table
function collect(parent: WordNode, allowTables = true): ImportedBlock[] {
  const result: ImportedBlock[] = []
  for (const child of visibleChildren(parent)) {
    if (child.name === 'p') result.push(paragraph(child))
    else if (child.name === 'tbl') {
      const rows = Array.from(visibleChildren(child)).filter((node) => node.name === 'tr')
      const table = allowTables && asTable(rows)
      if (table) {
        result.push(table)
        continue
      }
      for (const row of rows) {
        const children: PhrasingContent[] = []
        cellsOf(row).forEach((cell, index) => {
          if (index) children.push({ type: 'text', value: ' | ' })
          collect(cell, false).forEach((p, i) => {
            if (i) children.push({ type: 'text', value: '; ' })
            // Nested tables also flatten; push individually to avoid a large spread argument list.
            if (p.type !== 'table') for (const item of p.children) children.push(item)
          })
        })
        result.push({ type: 'paragraph', children })
      }
    }
  }
  return result
}

export async function docxToMarkdown(bytes: Uint8Array): Promise<string> {
  const body = readWordBody(await readDocxDocumentXml(bytes))
  return markdown.stringify({ type: 'root', children: collect(body) })
}
