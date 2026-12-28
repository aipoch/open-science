import type { LiteratureOverviewMindMapNode } from '../../../../../shared/literature-overview'

export type OverviewMindMapTopic = LiteratureOverviewMindMapNode & { sourceLabel: string }
export type OverviewMindMapRow = readonly [
  label: string,
  value: string,
  topics?: readonly OverviewMindMapTopic[]
]

type MindMapBox = { x: number; y: number; width: number; height: number }

/** One left-to-right level per column; each category reserves only its own topic space. */
export function overviewMindMapLayout(rows: readonly OverviewMindMapRow[]): {
  width: number
  height: number
  center: MindMapBox
  branches: MindMapBox[]
  topics: MindMapBox[][]
} {
  const branches: MindMapBox[] = []
  const topics: MindMapBox[][] = []
  let top = 16
  for (const [, , children = []] of rows) {
    const childrenHeight = Math.max(0, children.length * 52 - 8)
    const groupHeight = Math.max(56, childrenHeight)
    branches.push({ x: 208, y: top + (groupHeight - 56) / 2, width: 152, height: 56 })
    topics.push(
      children.map((_, index) => ({
        x: 392,
        y: top + (groupHeight - childrenHeight) / 2 + index * 52,
        width: 312,
        height: 44
      }))
    )
    top += groupHeight + 16
  }
  const height = Math.max(144, top)
  return {
    width: rows.some((row) => row[2]?.length) ? 720 : 376,
    height,
    center: { x: 16, y: (height - 112) / 2, width: 160, height: 112 },
    branches,
    topics
  }
}

export function overviewMindMapCurve(from: MindMapBox, to: MindMapBox): string {
  const right = to.x > from.x
  const startX = right ? from.x + from.width : from.x
  const endX = right ? to.x : to.x + to.width
  const startY = from.y + from.height / 2
  const endY = to.y + to.height / 2
  const bend = (startX + endX) / 2
  return `M ${startX} ${startY} C ${bend} ${startY}, ${bend} ${endY}, ${endX} ${endY}`
}

export type OverviewMindMapTextMeasure = (text: string, bold: boolean) => number

function wrapText(
  text: string,
  maxWidth: number,
  measure: OverviewMindMapTextMeasure,
  bold = false
): string[] {
  // Measure the same printable characters that will be serialized into the XML.
  return normalizeXmlText(text)
    .split(/\r\n?|\n/)
    .flatMap((paragraph) => {
      const lines: string[] = []
      let line = ''
      for (const character of paragraph) {
        if (line && measure(line + character, bold) > maxWidth) {
          lines.push(line)
          line = ''
        }
        line += character
      }
      lines.push(line)
      return lines
    })
}

const normalizeXmlText = (text: string): string =>
  Array.from(text, (character) => {
    const codePoint = character.codePointAt(0)!
    if (
      (codePoint < 32 && ![9, 10, 13].includes(codePoint)) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
      codePoint === 0xfffe ||
      codePoint === 0xffff
    )
      return '\ufffd'
    return character
  }).join('')

const escapeXml = (text: string): string =>
  normalizeXmlText(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')

export type OverviewMindMapPalette = {
  background: string
  foreground: string
  centerFill: string
  centerBorder: string
  fontFamily: string
  branches: readonly { fill: string; stroke: string }[]
}

/** A complete, standalone overview; screen selection and zoom never enter the export contract. */
export function buildOverviewMindMapSvg(
  title: string,
  rows: readonly OverviewMindMapRow[],
  palette: OverviewMindMapPalette,
  measure: OverviewMindMapTextMeasure,
  metadata: readonly string[]
): string {
  const metadataLines = metadata.flatMap((value) => wrapText(value, 952, measure))
  const headerHeight = metadataLines.length * 20 + 24
  const titleLines = wrapText(title, 188, measure, true)
  const fields = rows.map(([heading, value, topics = []]) => ({
    heading: wrapText(heading, 624, measure, true),
    value: wrapText(value, 624, measure),
    topics: topics.map((topic) => ({
      label: wrapText(topic.label, 624, measure, true),
      detail: wrapText(topic.detail, 624, measure),
      quote: wrapText(topic.evidence.quote, 624, measure),
      source: wrapText(topic.sourceLabel, 624, measure)
    }))
  }))
  const heights = fields.map(
    (field) =>
      (field.heading.length + field.value.length) * 20 +
      40 +
      field.topics.reduce(
        (sum, topic) =>
          sum +
          (topic.label.length + topic.detail.length + topic.quote.length + topic.source.length) *
            20 +
          24,
        0
      )
  )
  const centerHeight = Math.max(98, titleLines.length * 20 + 32)
  const contentHeight = Math.max(
    centerHeight + 48,
    heights.reduce((sum, value) => sum + value + 18, 30)
  )
  const height = headerHeight + contentHeight
  const center = {
    x: 24,
    y: headerHeight + (contentHeight - centerHeight) / 2,
    width: 220,
    height: centerHeight
  }
  const text = (lines: string[], x: number, y: number, attributes = ''): string =>
    `<text x="${x}" y="${y}" ${attributes}>${lines.map((line, index) => `<tspan x="${x}" dy="${index ? 20 : 0}">${escapeXml(line)}</tspan>`).join('')}</text>`
  let top = headerHeight + 24
  const cards = fields
    .map((field, index) => {
      const box = { x: 320, y: top, width: 656, height: heights[index]! }
      top += box.height + 18
      const color = palette.branches[index % palette.branches.length]!
      let topicY = box.y + 39 + (field.heading.length + field.value.length) * 20
      const topics = field.topics
        .map((topic, topicIndex) => {
          const parts = [topic.label, topic.detail, topic.quote, topic.source]
          const content = parts
            .map((lines, partIndex) => {
              const element = text(
                lines,
                box.x + 16,
                topicY,
                partIndex === 0 ? 'font-weight="600"' : ''
              )
              topicY += lines.length * 20
              return element
            })
            .join('')
          topicY += 24
          return `<g id="overview-topic-${index}-${topicIndex}">${content}</g>`
        })
        .join('')
      return `<g id="overview-field-${index}">
      <path d="${overviewMindMapCurve(center, box)}" fill="none" stroke="${escapeXml(color.stroke)}" stroke-width="2.5"/>
      <rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="12" fill="${escapeXml(color.fill)}" stroke="${escapeXml(color.stroke)}"/>
      ${text(field.heading, box.x + 16, box.y + 27, 'font-weight="600"')}
      <g id="overview-value-${index}">${text(field.value, box.x + 16, box.y + 39 + field.heading.length * 20)}</g>
      ${topics}
    </g>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="${height}" viewBox="0 0 1000 ${height}" font-family="${escapeXml(palette.fontFamily)}" font-size="14" fill="${escapeXml(palette.foreground)}" xml:space="preserve">
    <title>${escapeXml(title)}</title>
    <rect width="1000" height="${height}" fill="${escapeXml(palette.background)}"/>
    <g id="overview-metadata">${text(metadataLines, 24, 28)}</g>
    ${cards}
    <rect x="${center.x}" y="${center.y}" width="${center.width}" height="${center.height}" rx="14" fill="${escapeXml(palette.centerFill)}" stroke="${escapeXml(palette.centerBorder)}"/>
    ${text(titleLines, center.x + 16, center.y + 27, 'font-weight="600"')}
  </svg>`
}
