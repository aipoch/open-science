// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  buildOverviewMindMapSvg,
  overviewMindMapCurve,
  overviewMindMapLayout,
  type OverviewMindMapPalette
} from './literature-overview-mind-map'

const measure = (text: string, bold: boolean): number =>
  Array.from(text).reduce(
    (width, character) =>
      width + (character === 'W' ? (bold ? 15 : 14) : character.codePointAt(0)! > 255 ? 14 : 7),
    0
  )

const metadata = [
  'Based on abstract',
  'Model: test-model',
  'AI-generated. Verify against the original paper.'
]

const maxSpanWidth = (span: Element): number =>
  Number(span.getAttribute('x')) === 24 ? 952 : Number(span.getAttribute('x')) === 40 ? 188 : 624

const palette: OverviewMindMapPalette = {
  background: 'rgb(255, 255, 255)',
  foreground: 'rgb(32, 32, 32)',
  centerFill: 'rgb(244, 247, 245)',
  centerBorder: 'rgb(80, 100, 90)',
  fontFamily: 'system-ui, sans-serif',
  branches: Array.from({ length: 5 }, () => ({
    fill: 'rgb(240, 245, 250)',
    stroke: 'rgb(80, 120, 160)'
  }))
}

describe('overview mind map composition', () => {
  it('keeps all five branches on a compact canvas and connects them with curves', () => {
    const layout = overviewMindMapLayout(Array.from({ length: 5 }, () => ['Category', 'Summary']))
    expect(layout.branches).toHaveLength(5)
    for (const box of [layout.center, ...layout.branches]) {
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(layout.width)
      expect(box.y + box.height).toBeLessThanOrEqual(layout.height)
    }
    expect(overviewMindMapCurve(layout.center, layout.branches[0])).toContain(' C ')
  })

  it('keeps a readable left-to-right hierarchy with ten non-overlapping article topics', () => {
    const topics = Array.from({ length: 2 }, () => ({
      label: 'Article topic',
      detail: 'Specific detail',
      evidence: { kind: 'abstract' as const, quote: 'A literal abstract quote.' },
      sourceLabel: 'Abstract'
    }))
    const layout = overviewMindMapLayout(
      Array.from({ length: 5 }, () => ['Category', 'Summary', topics])
    )
    const boxes = [layout.center, ...layout.branches, ...layout.topics.flat()]
    expect(layout.topics.flat()).toHaveLength(10)
    for (const [index, box] of boxes.entries()) {
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(layout.width)
      expect(box.y + box.height).toBeLessThanOrEqual(layout.height)
      for (const other of boxes.slice(index + 1)) {
        expect(
          box.x + box.width <= other.x ||
            other.x + other.width <= box.x ||
            box.y + box.height <= other.y ||
            other.y + other.height <= box.y
        ).toBe(true)
      }
    }
    for (const [index, category] of layout.branches.entries()) {
      expect(category.x).toBeGreaterThan(layout.center.x + layout.center.width)
      for (const child of layout.topics[index]!)
        expect(child.x).toBeGreaterThan(category.x + category.width)
    }
  })

  it('sizes categories by their own topic counts and aligns parents with their children', () => {
    const topic = {
      label: 'Topic',
      detail: 'Detail',
      evidence: { kind: 'abstract' as const, quote: 'Literal source quote.' },
      sourceLabel: 'Abstract'
    }
    const rows = [0, 1, 2, 0, 1].map(
      (count) => ['Category', 'Summary', Array.from({ length: count }, () => topic)] as const
    )
    const layout = overviewMindMapLayout(rows)
    const crowded = overviewMindMapLayout(
      rows.map(([label, value]) => [label, value, [topic, topic]])
    )
    expect(layout.height).toBeLessThan(crowded.height)
    for (const [index, children] of layout.topics.entries()) {
      expect(children).toHaveLength(rows[index]![2].length)
      if (!children.length) continue
      const first = children[0]!,
        last = children.at(-1)!,
        parent = layout.branches[index]!
      expect(parent.y + parent.height / 2).toBe((first.y + last.y + last.height) / 2)
    }
  })

  it('exports all topic details, literal quotes and source locations as safe wrapped XML', () => {
    const topics = Array.from({ length: 2 }, (_, index) => ({
      label: `Topic ${index} <script>`,
      detail: 'W'.repeat(360),
      evidence: {
        kind: 'passage' as const,
        quote: '<img src="https://invalid.test">' + '\u0000'.repeat(180),
        pageStart: 3,
        pageEnd: 4
      },
      sourceLabel: 'Pages 3–4'
    }))
    const xml = new DOMParser().parseFromString(
      buildOverviewMindMapSvg(
        'Paper',
        Array.from({ length: 5 }, () => ['Category', 'Summary', topics]),
        palette,
        measure,
        metadata
      ),
      'image/svg+xml'
    )
    expect(xml.querySelector('parsererror, script, img, image, foreignObject, a')).toBeNull()
    expect(xml.querySelectorAll('[id^="overview-topic-"]')).toHaveLength(10)
    for (const group of xml.querySelectorAll('[id^="overview-topic-"]')) {
      expect(group.textContent).toContain('W'.repeat(360))
      expect(group.textContent).toContain('<img src="https://invalid.test">' + '\ufffd'.repeat(180))
      expect(group.textContent).toContain('Pages 3–4')
    }
    for (const span of xml.querySelectorAll('tspan')) {
      const bold = span.parentElement?.getAttribute('font-weight') === '600'
      expect(measure(span.textContent ?? '', bold)).toBeLessThanOrEqual(maxSpanWidth(span))
    }
  })

  it('exports untrusted paper text as literal XML text with no executable nodes or resources', () => {
    const title = '<svg onload="alert(1)">"Paper" & title</svg>'
    const value =
      '" ] --> injected["x"]\n```\n<img src="https://invalid.test/leak"> & <script>alert(1)</script>'
    const source = buildOverviewMindMapSvg(title, [['Methods', value]], palette, measure, metadata)
    const xml = new DOMParser().parseFromString(source, 'image/svg+xml')
    expect(xml.querySelector('parsererror')).toBeNull()
    expect(xml.querySelector('script, img, image, foreignObject, a')).toBeNull()
    expect(xml.querySelector('title')?.textContent).toBe(title)
    expect(xml.querySelector('#overview-value-0')?.textContent).toBe(value.replaceAll('\n', ''))
    expect(xml.querySelectorAll('svg')).toHaveLength(1)
    expect(source).not.toContain('var(')
    expect(source).not.toContain('monospace')
  })

  it('wraps complete translated metadata above the overview without overlaps or XML injection', () => {
    const metadata = [
      '基于所选段落',
      '模型: ' + 'W'.repeat(400) + '\n<model> & 第二行',
      'AI 生成。请对照原论文核实。'.repeat(80)
    ]
    const xml = new DOMParser().parseFromString(
      buildOverviewMindMapSvg('Paper', [['Methods', 'Full summary']], palette, measure, metadata),
      'image/svg+xml'
    )
    expect(xml.querySelector('parsererror, model')).toBeNull()
    const group = xml.querySelector('#overview-metadata')!
    expect(group.textContent).toBe(metadata.join('').replaceAll('\n', ''))
    const spans = Array.from(group.querySelectorAll('tspan'))
    expect(spans.length).toBeGreaterThan(metadata.length + 1)
    expect(spans.some((span) => span.textContent === '<model> & 第二行')).toBe(true)
    for (const span of spans) {
      expect(measure(span.textContent ?? '', false)).toBeLessThanOrEqual(952)
    }
    const metadataBottom =
      Number(group.querySelector('text')!.getAttribute('y')) + (spans.length - 1) * 20
    for (const card of xml.querySelectorAll('rect[rx]')) {
      expect(Number(card.getAttribute('y'))).toBeGreaterThan(metadataBottom)
      expect(Number(card.getAttribute('y')) + Number(card.getAttribute('height'))).toBeLessThan(
        Number(xml.documentElement.getAttribute('height'))
      )
    }
  })

  it('exports every full-length field and the complete title without using screen truncation', () => {
    const title = 'W'.repeat(2400)
    const values = ['研究对象与结果🙂'.repeat(300).slice(0, 2400), 'W'.repeat(2400)]
    const rows = Array.from(
      { length: 5 },
      (_, index) => [`Field ${index}`, values[index % 2]!] as const
    )
    const xml = new DOMParser().parseFromString(
      buildOverviewMindMapSvg(title, rows, palette, measure, metadata),
      'image/svg+xml'
    )
    expect(xml.querySelector('parsererror')).toBeNull()
    expect(xml.querySelector('title')?.textContent).toBe(title)
    expect(xml.querySelectorAll('[id^="overview-field-"]')).toHaveLength(5)
    for (const [index, [, value]] of rows.entries()) {
      expect(xml.querySelector(`#overview-value-${index}`)?.textContent).toBe(value)
    }
    for (const span of Array.from(xml.querySelectorAll('tspan'))) {
      const bold = span.parentElement?.getAttribute('font-weight') === '600'
      const width = measure(span.textContent ?? '', bold)
      expect(width).toBeLessThanOrEqual(maxSpanWidth(span))
    }
    const bottom = Math.max(
      ...Array.from(
        xml.querySelectorAll('tspan'),
        (span) =>
          Number(span.parentElement?.getAttribute('y')) +
          (span.parentElement!.children.length - 1) * 20
      )
    )
    expect(Number(xml.documentElement.getAttribute('height'))).toBeGreaterThan(bottom)
  })

  it('measures XML replacement characters before wrapping invalid source text', () => {
    const source = '\u0000'.repeat(2400)
    const browserMeasure = (text: string, bold: boolean): number =>
      measure(text.replaceAll('\u0000', ''), bold)
    const xml = new DOMParser().parseFromString(
      buildOverviewMindMapSvg(source, [['Methods', source]], palette, browserMeasure, metadata),
      'image/svg+xml'
    )
    expect(xml.querySelector('parsererror')).toBeNull()
    expect(xml.querySelector('title')?.textContent).toBe('\ufffd'.repeat(2400))
    expect(xml.querySelector('#overview-value-0')?.textContent).toBe('\ufffd'.repeat(2400))
    for (const span of Array.from(xml.querySelectorAll('tspan'))) {
      const bold = span.parentElement?.getAttribute('font-weight') === '600'
      expect(browserMeasure(span.textContent ?? '', bold)).toBeLessThanOrEqual(maxSpanWidth(span))
    }
  })
})
