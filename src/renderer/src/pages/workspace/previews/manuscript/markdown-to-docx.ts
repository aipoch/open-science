import {
  AlignmentType,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  LevelFormat,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type ILevelsOptions,
  type ParagraphChild
} from 'docx'
import type {
  Code,
  Heading,
  List,
  ListItem,
  Paragraph as MarkdownParagraph,
  Root,
  RootContent,
  Table as MarkdownTable
} from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

const documentParser = unified().use(remarkParse).use(remarkGfm).use(remarkMath)
const headings = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6
] as const

// Word's built-in list levels continue and restart through one numbering definition. The
// Markdown editor is deliberately narrower than Word, so this writer only rebuilds the
// structures the editor can actually represent.
const orderedLevels: ILevelsOptions[] = Array.from({ length: 4 }, (_, level) => ({
  level,
  format: LevelFormat.DECIMAL,
  text: `${Array.from({ length: level + 1 }, (_, index) => `%${index + 1}`).join('.')}.`,
  alignment: AlignmentType.START,
  style: {
    paragraph: {
      indent: { left: 720 * (level + 1), hanging: 360 }
    }
  }
}))

type RunStyle = {
  bold?: boolean
  italics?: boolean
  strike?: boolean
  code?: boolean
}

const run = (text: string, style: RunStyle = {}): TextRun =>
  new TextRun({
    text,
    ...(style.bold ? { bold: true } : {}),
    ...(style.italics ? { italics: true } : {}),
    ...(style.strike ? { strike: true } : {}),
    ...(style.code
      ? {
          font: 'Consolas',
          size: 18,
          shading: { fill: 'F2F2F2' }
        }
      : {})
  })

const inline = (nodes: readonly RootContent[], style: RunStyle = {}): ParagraphChild[] => {
  const children: ParagraphChild[] = []
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
        children.push(run(node.value, style))
        break
      case 'strong':
        children.push(...inline(node.children, { ...style, bold: true }))
        break
      case 'emphasis':
        children.push(...inline(node.children, { ...style, italics: true }))
        break
      case 'delete':
        children.push(...inline(node.children, { ...style, strike: true }))
        break
      case 'inlineCode':
        children.push(run(node.value, { ...style, code: true }))
        break
      case 'link':
        children.push(
          new ExternalHyperlink({
            link: node.url,
            children: node.children.length ? inline(node.children, style) : [run(node.url, style)]
          })
        )
        break
      case 'break':
        children.push(new TextRun({ break: 1 }))
        break
      case 'image':
        children.push(run(node.alt ? `[${node.alt}]` : '[Image]', { ...style, italics: true }))
        break
      case 'html':
        children.push(run(node.value.replace(/<[^>]*>/gu, ''), style))
        break
      case 'footnoteReference':
        children.push(run(`[${node.label}]`, style))
        break
      case 'inlineMath':
      case 'math':
        children.push(run(node.value, { ...style, italics: true }))
        break
      default:
        if ('value' in node && typeof node.value === 'string') children.push(run(node.value, style))
        else if ('children' in node) children.push(...inline(node.children, style))
    }
  }
  return children
}

type BlockContext = {
  indent: number
}

const paragraph = (node: MarkdownParagraph | Heading, context: BlockContext): Paragraph => {
  const options = {
    children: inline(node.children),
    ...(context.indent ? { indent: { left: context.indent } } : {}),
    ...(node.type === 'heading' ? { heading: headings[Math.min(node.depth, 6) - 1] } : {})
  }
  return new Paragraph(options)
}

const listParagraphs = (
  list: List,
  context: BlockContext,
  depth: number,
  restart: boolean
): Paragraph[] => {
  const paragraphs: Paragraph[] = []
  let first = true
  for (const item of list.children) {
    const marker = first && restart
    paragraphs.push(...itemParagraphs(item, list, context, depth, marker))
    first = false
  }
  return paragraphs
}

const itemParagraphs = (
  item: ListItem,
  list: List,
  context: BlockContext,
  depth: number,
  restart: boolean
): Paragraph[] => {
  const paragraphs: Paragraph[] = []
  let firstBlock = true
  for (const child of item.children) {
    if (child.type === 'paragraph') {
      const marker = firstBlock
      paragraphs.push(
        new Paragraph({
          children: inline(child.children),
          ...(marker
            ? list.ordered
              ? {
                  numbering: {
                    reference: 'ordered-list',
                    level: depth,
                    ...(restart ? { restart: true } : {})
                  }
                }
              : { bullet: { level: depth } }
            : {
                indent: { left: 360 * (depth + 1) }
              })
        })
      )
      firstBlock = false
      continue
    }
    if (child.type === 'list') {
      paragraphs.push(...listParagraphs(child, context, depth + 1, false))
      firstBlock = false
      continue
    }
    paragraphs.push(...blockParagraphs(child, { ...context, indent: 360 * (depth + 1) }))
    firstBlock = false
  }
  if (!paragraphs.length) {
    paragraphs.push(
      new Paragraph({
        children: [],
        ...(list.ordered
          ? {
              numbering: {
                reference: 'ordered-list',
                level: depth,
                ...(restart ? { restart: true } : {})
              }
            }
          : { bullet: { level: depth } })
      })
    )
  }
  return paragraphs
}

const codeParagraphs = (node: Code, context: BlockContext): Paragraph[] =>
  node.value.split(/\r?\n/u).map(
    (line) =>
      new Paragraph({
        children: [run(line || ' ', { code: true })],
        ...(context.indent ? { indent: { left: context.indent + 360 } } : {}),
        spacing: { after: 0 }
      })
  )

const table = (node: MarkdownTable, context: BlockContext): Table => {
  const widths = node.align?.length ?? node.children[0]?.children.length ?? 0
  const rows = node.children.map((row, rowIndex) => {
    const cells: TableCell[] = []
    for (let column = 0; column < widths; column += 1) {
      const cell = row.children[column]
      const alignment =
        node.align?.[column] === 'center'
          ? AlignmentType.CENTER
          : node.align?.[column] === 'right'
            ? AlignmentType.RIGHT
            : AlignmentType.LEFT
      cells.push(
        new TableCell({
          children: [
            new Paragraph({
              children: cell ? inline(cell.children, { bold: rowIndex === 0 }) : [],
              alignment
            })
          ]
        })
      )
    }
    return new TableRow({ children: cells, tableHeader: rowIndex === 0 })
  })
  return new Table({
    rows,
    width: { size: 100, type: WidthType.PERCENTAGE },
    ...(context.indent ? { indent: { size: context.indent, type: WidthType.DXA } } : {})
  })
}

const blockParagraphs = (
  node: RootContent | ListItem['children'][number],
  context: BlockContext
): Paragraph[] => {
  switch (node.type) {
    case 'paragraph':
      return [paragraph(node, context)]
    case 'heading':
      return [paragraph(node, context)]
    case 'list':
      return listParagraphs(node, context, 0, true)
    case 'blockquote':
      return node.children.flatMap((child) =>
        blockParagraphs(child, { ...context, indent: context.indent + 720 })
      )
    case 'code':
      return codeParagraphs(node, context)
    case 'thematicBreak':
      return [new Paragraph({ thematicBreak: true })]
    case 'table':
      return []
    case 'html': {
      const text = node.value.replace(/<[^>]*>/gu, '').trim()
      return text ? [new Paragraph({ children: [run(text)] })] : []
    }
    case 'math':
      return node.value ? [new Paragraph({ children: [run(node.value, { italics: true })] })] : []
    default:
      return []
  }
}

const blocks = (children: readonly RootContent[], context: BlockContext): (Paragraph | Table)[] => {
  const result: (Paragraph | Table)[] = []
  for (const child of children) {
    if (child.type === 'table') {
      result.push(table(child, context))
      continue
    }
    result.push(...blockParagraphs(child, context))
  }
  return result
}

/**
 * Rebuilds a DOCX from the editor's Markdown source. This is intentionally a new-file export:
 * the source Word package is never modified, and formatting outside the Markdown subset is not
 * reconstructed.
 */
export async function markdownToDocx(markdown: string, title?: string): Promise<ArrayBuffer> {
  const root = documentParser.parse(markdown) as Root
  const children = blocks(root.children, { indent: 0 })
  const document = new Document({
    title,
    creator: 'Open-Science',
    description: 'Created from an edited Markdown copy in Open-Science.',
    numbering: {
      config: [{ reference: 'ordered-list', levels: orderedLevels }]
    },
    styles: {
      default: {
        document: {
          run: { font: 'Aptos', size: 22 }
        }
      }
    },
    sections: [
      {
        properties: {
          page: {
            size: { width: 11906, height: 16838 },
            margin: { top: 1134, right: 1134, bottom: 1134, left: 1134 }
          }
        },
        children: children.length ? children : [new Paragraph('')]
      }
    ]
  })
  return Packer.toArrayBuffer(document)
}
