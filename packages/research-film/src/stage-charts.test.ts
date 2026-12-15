import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { researchFilmResources } from './resources.js'

const stage = researchFilmResources().stageDirectory
const tokens = readFileSync(join(stage, 'tokens.json'), 'utf8')
const scripts = ['anim.js', 'kit.js', 'panels.js'].map((name) =>
  readFileSync(join(stage, 'js', name), 'utf8')
)
const chartBox = { x: 20, y: 20, w: 120, h: 64 }

function checkCoordinates(...values: number[]): void {
  if (!values.every(Number.isFinite)) throw new Error('Non-finite canvas coordinates')
}

const ignorePaint = (): void => undefined

class RecordingCanvas {
  font = '22px sans-serif'
  letterSpacing = '0px'
  textAlign = 'left'
  textBaseline = 'middle'
  globalAlpha = 1
  fillColor = '#000000'
  strokeColor = '#000000'
  shadow = '#000000'
  texts: {
    value: string
    size: number
    left: number
    right: number
    top: number
    bottom: number
    color: string
  }[] = []
  rectangles: number[][] = []
  saved: { font: string; letterSpacing: string }[] = []

  get fillStyle(): string {
    return this.fillColor
  }

  set fillStyle(color: string) {
    this.fillColor = color
  }

  get strokeStyle(): string {
    return this.strokeColor
  }

  set strokeStyle(color: string) {
    this.strokeColor = color
  }

  get shadowColor(): string {
    return this.shadow
  }

  set shadowColor(color: string) {
    this.shadow = color
  }

  setTransform = checkCoordinates
  clearRect = checkCoordinates
  moveTo = checkCoordinates
  lineTo = checkCoordinates
  arc = checkCoordinates
  beginPath = ignorePaint
  setLineDash = ignorePaint
  fill = vi.fn(ignorePaint)
  stroke = vi.fn(ignorePaint)
  translate = vi.fn(checkCoordinates)
  scale = vi.fn(checkCoordinates)
  rect = vi.fn(checkCoordinates)
  clip = vi.fn(ignorePaint)

  getTransform(): Pick<DOMMatrix, 'a' | 'b' | 'c' | 'd' | 'e' | 'f'> & {
    transformPoint: (point: DOMPointInit) => DOMPointInit
  } {
    return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, transformPoint: (point) => point }
  }

  save(): void {
    this.saved.push({ font: this.font, letterSpacing: this.letterSpacing })
  }

  restore(): void {
    Object.assign(this, this.saved.pop())
  }

  measureText(value: string): { width: number } {
    const size = Number.parseFloat(this.font.match(/[\d.]+(?=px)/u)![0])
    return { width: [...String(value)].length * (size * 0.56 + parseFloat(this.letterSpacing)) }
  }

  fillText(value: string, x: number, y: number, maxWidth = Infinity): void {
    checkCoordinates(x, y)
    const size = Number.parseFloat(this.font.match(/[\d.]+(?=px)/u)![0])
    const width = Math.min(maxWidth, this.measureText(value).width)
    const left =
      x - (this.textAlign === 'right' ? width : this.textAlign === 'center' ? width / 2 : 0)
    const top =
      y - (this.textBaseline === 'bottom' ? size : this.textBaseline === 'middle' ? size / 2 : 0)
    this.texts.push({
      value,
      size,
      left,
      right: left + width,
      top,
      bottom: top + size,
      color: this.fillColor
    })
  }

  roundRect(x: number, y: number, w: number, h: number): void {
    checkCoordinates(x, y, w, h)
    this.rectangles.push([x, y, w, h])
  }
}

let dom: JSDOM
let contexts: WeakMap<HTMLCanvasElement, RecordingCanvas>

beforeEach(() => {
  contexts = new WeakMap()
  dom = new JSDOM('<body></body>', { runScripts: 'outside-only' })
  const { window } = dom
  Object.assign(window, {
    TOKENS: JSON.parse(tokens),
    DATA: {},
    CanvasRenderingContext2D: RecordingCanvas
  })
  Object.defineProperty(window.HTMLCanvasElement.prototype, 'getContext', {
    value(this: HTMLCanvasElement): RecordingCanvas {
      let canvas = contexts.get(this)
      if (!canvas) {
        canvas = new RecordingCanvas()
        contexts.set(this, canvas)
      }
      return canvas
    }
  })
  scripts.forEach((script) => window.eval(script))
})

afterEach(() => dom.window.close())

function animation(
  script: string,
  box = chartBox
): {
  canvas: RecordingCanvas
  errors: string[]
  small: string[]
  freeText: string[]
  offPalette: string[]
} {
  const { window } = dom
  const panel = window.document.createElement('div')
  window.VIDEO_ANIMATIONS = {
    chart: window.eval(`(k) => { const box = ${JSON.stringify(box)}; ${script} }`)
  }
  const runtime = window.Kit.create(
    panel,
    { code: 'chart', t_in: 0, size: 'slim' },
    { tall: true, scene: { id: 'chart', dur: 5, lines: [] } }
  )
  runtime.draw(4)
  return { canvas: contexts.get(panel.querySelector('canvas')!)!, ...runtime.diag }
}

function panel(type: string, props: object): HTMLDivElement {
  const { window } = dom
  const box = window.document.createElement('div')
  const update = window.Panels.make(
    type,
    box,
    { ...props, t_in: 0 },
    { tall: false, layout: 'row', n: 1 }
  )
  update(5)
  return box
}

function expectTextInside(canvas: Pick<RecordingCanvas, 'texts'>, box = chartBox): void {
  for (const { left, right, top, bottom } of canvas.texts) {
    expect(left).toBeGreaterThanOrEqual(box.x - 0.01)
    expect(top).toBeGreaterThanOrEqual(box.y - 0.01)
    expect(right).toBeLessThanOrEqual(box.x + box.w + 0.01)
    expect(bottom).toBeLessThanOrEqual(box.y + box.h + 0.01)
  }
}

describe('animation layout and paint', () => {
  it('keeps palette opacity and skips every hollow fill or stroke', () => {
    const { canvas, errors, offPalette } = animation(`
      for (const fill of [null, false, '', ' none ', ' TRANSPARENT ']) {
        k.rect(0, 0, 20, 20, { fill, stroke: fill })
      }
      k.rect(0, 0, 20, 20, { fill: k.alpha('blue', 0.15) })
    `)
    expect(errors).toEqual([])
    expect(offPalette).toEqual([])
    expect(canvas.fill).toHaveBeenCalledTimes(1)
    expect(canvas.stroke).not.toHaveBeenCalled()
    expect(canvas.fillStyle).toBe('rgba(31, 95, 191, 0.15)')
  })

  it('partitions row, column and automatic layouts, including oversized fixed slots', () => {
    const { errors } = animation(`
      const equal = (actual, expected) => {
        if (JSON.stringify(actual) !== JSON.stringify(expected))
          throw new Error(JSON.stringify(actual))
      };
      const row = { x: 0, y: 0, w: 140, h: 80 };
      const tall = { x: 0, y: 0, w: 80, h: 140 };
      const specs = [20, { min: 10, weight: 1 }, '2fr'];
      const opts = { pad: 5, gap: 5 };
      const h = k.flow(row, specs, { ...opts, dir: 'row' });
      equal(h.map(x => [x.x, x.w]), [[5,20],[30,40],[75,60]]);
      equal(k.flow(row, specs, { ...opts, dir: 'auto' }), h);
      const v = k.flow(tall, specs, opts);
      equal(v.map(x => [x.y, x.h]), h.map(x => [x.x, x.w]));
      equal(k.flow(tall, specs, { ...opts, dir: 'auto' }), v);
      equal(k.flow(row, [140, 140], {dir:'row',gap:0}).map(x => [x.x,x.w]),
        [[0,70],[70,70]]);
    `)
    expect(errors).toEqual([])
  })

  it.each([
    [
      [1, 1],
      [100, 100]
    ],
    [
      [1.05, 1.2],
      [(200 * 1.05) / 2.25, (200 * 1.2) / 2.25]
    ],
    [
      [48, '1fr'],
      [48, 152]
    ],
    [
      ['40%', '1fr'],
      [80, 120]
    ],
    [
      [{ fixed: 1 }, 0, '1fr'],
      [1, 0, 199]
    ]
  ])('sizes layout slots for %j', (specs, widths) => {
    const { errors } = animation(`
      const slots = k.flow({x:10,y:20,w:210,h:50}, ${JSON.stringify(specs)},
        {dir:'row',gap:10/Math.max(1,${specs.length}-1)});
      const widths = ${JSON.stringify(widths)};
      if(slots.some((slot,i)=>Math.abs(slot.w-widths[i])>0.0001))
        throw Error(JSON.stringify(slots));
    `)
    expect(errors).toEqual([])
  })

  it.each(['col', 'auto'])('stacks metrics in %s layout without overlap', (dir) => {
    const box = { x: 20, y: 20, w: 145, h: 250 }
    const { canvas, errors, freeText } = animation(
      `
      k.metricRow(box, [
        {value:'25.0%', label:'Prevalence'},
        {value:'56.1%', label:'Lower threshold'},
        {value:'76.5%', label:'Higher threshold'}
      ], {dir:${JSON.stringify(dir)}})
    `,
      box
    )
    expect(errors).toEqual([])
    expect(freeText).toEqual([])
    expect(canvas.texts).toHaveLength(6)
    expectTextInside(canvas, box)
    expect(canvas.texts.every((text, i, all) => i === 0 || text.top >= all[i - 1].bottom)).toBe(
      true
    )
  })

  it('positions a fitted drawing and clips it to its local content bounds', () => {
    const { canvas, errors } = animation(`
      k.fitIn(box, 50, 50, child => child.rect(0, 0, 50, 50), {align:'right'})
    `)
    expect(errors).toEqual([])
    expect(canvas.translate).toHaveBeenCalledWith(84, 28)
    expect(canvas.scale).toHaveBeenCalledWith(0.96, 0.96)
    expect(canvas.rect).toHaveBeenCalledWith(0, 0, 50, 50)
    expect(canvas.clip).toHaveBeenCalledOnce()
    expect(canvas.rectangles).toEqual([[0, 0, 50, 50]])
  })

  it('fits three full metric labels and a wrapped heading without overlap or cropping', () => {
    const box = { x: 20, y: 100, w: 460, h: 90 }
    const { canvas, errors, freeText } = animation(
      `
      k.metricRow(box, [
        {value:'78.0%', label:'Sensitivity'},
        {value:'92.0%', label:'Specificity'},
        {value:'76.5%', label:'Positive predictive value'}
      ])
      k.textBox({x:20,y:20,w:220,h:65}, 'A full title on multiple lines', {
        style:'heading', align:'center', valign:'bottom'
      })
    `,
      box
    )
    expect(errors).toEqual([])
    expect(freeText).toEqual([])
    const metrics = canvas.texts.slice(0, 6)
    const heading = canvas.texts.slice(6)
    expect(metrics.map((text) => text.value)).toEqual([
      '78.0%',
      'Sensitivity',
      '92.0%',
      'Specificity',
      '76.5%',
      'Positive predictive value'
    ])
    expect(heading.map((text) => text.value).join(' ')).toBe('A full title on multiple lines')
    expect(heading.length).toBeGreaterThan(1)
    expectTextInside({ texts: metrics }, box)
    expectTextInside({ texts: heading }, { x: 20, y: 20, w: 220, h: 65 })
    for (const [i, a] of canvas.texts.entries())
      for (const b of canvas.texts.slice(i + 1))
        expect(
          a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top
        ).toBe(true)
  })
})

describe('animation chart primitives', () => {
  it('lays out category axes, uncertainty bars and a legend in a compact chart', () => {
    const box = { ...chartBox, w: 165, h: 84 }
    const { canvas, errors, small, freeText } = animation(
      `k.seriesPlot(box, {
        x: ['Low threshold', 'High threshold'], series: [
          { label: 'Sensitivity', y: [0.85, 0.61], lo: [0.7, 0.51], hi: [0.94, 0.7] },
          { label: 'Specificity', y: [0.72, 0.9] }
        ],
        marks: [{series: 0, index: 1, label: 'High threshold sensitivity'}]
      }, { xLabel: 'Operating point', yLabel: 'Rate' })`,
      box
    )
    expect(errors).toEqual([])
    expect(freeText).toEqual([])
    expect(small.length).toBeGreaterThan(0)
    expect(canvas.texts.map(({ value }) => value).join(' ')).toContain('Sensitivity')
    expect(canvas.texts.map(({ value }) => value).join(' ')).toMatch(
      /Low\s+threshold.*High\s+threshold/u
    )
    expectTextInside(canvas, box)
  })

  it('draws a 40-pixel plot at finite numeric extremes and centers a single category', () => {
    const box = { ...chartBox, w: 40, h: 40 }
    const { canvas, errors } = animation(
      `const max = Number.MAX_VALUE
      k.seriesPlot(box, {x: [-max, max], series: [{label: 'Range', y: [-max, max]}]})
      k.seriesPlot({...box, x: box.x + 50}, {x: ['One'], series: [{label: 'Singleton', y: [0]}]})`,
      box
    )
    expect(errors).toEqual([])
    expect(canvas.texts.map(({ value }) => value)).toContain('One')
  })

  it('keeps each matrix readout intact at one font size in a tight grid', () => {
    const readouts = ['123,456,789 cases', '0 cases', '81 cases', '12 cases']
    const { canvas, errors, freeText } = animation(`k.matrix(box, {
      rows: ['Confirmed response', 'Internal validation'],
      cols: ['Predicted positive', 'Predicted negative'],
      values: [[123456789, 0], [81, 12]],
      display: ${JSON.stringify([readouts.slice(0, 2), readouts.slice(2)])},
      focus: [[0, 0]]
    })`)
    expect(errors).toEqual([])
    expect(freeText).toEqual([])
    expect(canvas.rectangles).toHaveLength(4)
    const values = canvas.texts.filter(({ value }) => readouts.includes(value))
    expect(values.map(({ value }) => value)).toEqual(readouts)
    expect(new Set(values.map(({ size }) => size)).size).toBe(1)
    expectTextInside(canvas)
  })

  it('fits forest plot rows and reference labels without losing their values', () => {
    const { canvas, errors, freeText } = animation(`k.intervals(box, [
      {label: 'Development population', mean: 0.14, lo: 0.08, hi: 0.2},
      {label: 'External validation population', mean: 0.42, lo: 0.24, hi: 0.6},
      {label: 'Comparator population', mean: 0, lo: 0, hi: 0}
    ], {ref: {value: 0, label: 'No difference'}, unit: 'Confidence interval'})`)
    expect(errors).toEqual([])
    expect(freeText).toEqual([])
    expect(
      canvas.texts
        .map(({ value }) => value)
        .join('')
        .replace(/\s/gu, '')
    ).toContain('0.42[0.24,0.6]')
    expectTextInside(canvas)
  })

  it('draws zero and negative readouts with empty bar tracks', () => {
    const { canvas, errors } = animation(`k.bars(10, 10, 250, [
      {label: 'Zero', value: 0}, {label: 'Below baseline', value: -1}
    ], {max: 0})`)
    expect(errors).toEqual([])
    expect(canvas.rectangles.map(([, , width]) => width)).toEqual([250, 250])
    expect(canvas.texts.map(({ value }) => value)).toEqual(['Zero', '0', 'Below baseline', '-1'])
  })

  it.each([
    ['empty x', "k.seriesPlot(box, {x: [], series: [{label: 'A', y: []}]})", 'matching series'],
    [
      'mixed x',
      "k.seriesPlot(box, {x: [0, 'B'], series: [{label: 'A', y: [0, 1]}]})",
      'ordered finite x'
    ],
    [
      'blank category',
      "k.seriesPlot(box, {x: [' '], series: [{label: 'A', y: [0]}]})",
      'nonempty categories'
    ],
    [
      'unsorted x',
      "k.seriesPlot(box, {x: [2, 1], series: [{label: 'A', y: [0, 1]}]})",
      'ordered finite x'
    ],
    [
      'missing y',
      "k.seriesPlot(box, {x: [1, 2], series: [{label: 'A', y: [1]}]})",
      'matching series'
    ],
    [
      'nonfinite series',
      "k.seriesPlot(box, {x: [0], series: [{label: 'A', y: [NaN]}]})",
      'matching series'
    ],
    [
      'reversed bounds',
      "k.seriesPlot(box, {x: [0], series: [{label: 'A', y: [1], lo: [2], hi: [0]}]})",
      'uncertainty bounds'
    ],
    [
      'estimate outside bounds',
      "k.seriesPlot(box, {x: [0], series: [{label: 'A', y: [1], lo: [2], hi: [3]}]})",
      'contain each estimate'
    ],
    [
      'out-of-range mark',
      "k.seriesPlot(box, {x: [0], series: [{label: 'A', y: [0]}], marks: [{series: 0, index: 1}]})",
      'existing series and point'
    ],
    [
      'wrong matrix dimensions',
      "k.matrix(box, {rows: ['A'], cols: ['B'], values: [[0, 1]]})",
      'every matrix cell'
    ],
    [
      'wrong matrix display dimensions',
      "k.matrix(box, {rows: ['A'], cols: ['B'], values: [[0]], display: [[]]})",
      'matching display strings'
    ],
    [
      'nonfinite matrix values',
      "k.matrix(box, {rows: ['A'], cols: ['B'], values: [[Infinity]]})",
      'finite value'
    ],
    ['empty intervals', 'k.intervals(box, [])', 'ordered finite interval'],
    [
      'estimate outside its interval',
      "k.intervals(box, [{label: 'A', mean: 4, lo: 1, hi: 3}])",
      'ordered finite interval'
    ],
    [
      'nonfinite reference',
      "k.intervals(box, [{label: 'A', mean: 2, lo: 1, hi: 3}], {ref: {value: Infinity}})",
      'ordered finite interval'
    ],
    [
      'nonfinite bar values',
      "k.bars(10, 10, 250, [{label: 'A', value: Infinity}])",
      'finite bar values'
    ]
  ])('rejects %s', (_case, script, reason) => {
    expect(animation(script).errors).toEqual([expect.stringContaining(reason)])
  })
})

describe('built-in chart panels', () => {
  it('renders zero-width bars while keeping their readouts', () => {
    const chart = panel('bars', {
      max: -1,
      items: [
        { label: 'Zero', value: 0, t_in: 0.5 },
        { label: 'Negative', value: -2, t_in: 0.6 }
      ]
    })
    expect(
      [...chart.querySelectorAll<HTMLElement>('.bar-fill')].map(({ style }) => style.width)
    ).toEqual(['0%', '0%'])
    expect(chart.querySelectorAll('.bar-head + .bar-track > .bar-fill')).toHaveLength(2)
    expect(chart.querySelectorAll('.bar-track b, .bar-track .bar-txt')).toHaveLength(0)
    expect(
      [...chart.querySelectorAll('.bar-head b')].map(({ textContent }) => textContent)
    ).toEqual(['0', '-2'])
  })

  it('uses finite progress geometry when the target is zero or negative', () => {
    for (const target of [0, -1]) {
      const chart = panel('progress', { value: 0, target, ticks: 0.5 })
      expect(chart.querySelector<HTMLElement>('.pg-fill')?.style.width).toBe('0%')
      expect(chart.querySelectorAll('.pg-ticks span')).toHaveLength(3)
    }
  })

  it('bounds dense progress ticks and aligns the two edge labels', () => {
    const chart = panel('progress', { value: 500, target: 1000, ticks: 0.0001 })
    const ticks = [...chart.querySelectorAll<HTMLElement>('.pg-ticks span')]
    expect(ticks.map(({ textContent }) => textContent)).toEqual(
      Array.from({ length: 11 }, (_, i) => (i * 100).toLocaleString('en-US'))
    )
    expect(ticks[0].style.transform).toBe('translateX(0%)')
    expect(ticks[1].style.transform).toBe('translateX(-50%)')
    expect(ticks.at(-1)?.style.transform).toBe('translateX(-100%)')
  })

  it('keeps ticks bounded at the smallest representable step', () => {
    const chart = panel('progress', {
      target: Number.MIN_VALUE * 64,
      value: Number.MIN_VALUE,
      ticks: Number.MIN_VALUE
    })
    const ticks = [...chart.querySelectorAll<HTMLElement>('.pg-ticks span')]
    expect(ticks.length).toBeGreaterThan(1)
    expect(ticks.length).toBeLessThanOrEqual(13)
    expect(ticks.every(({ style }) => Number.isFinite(parseFloat(style.left)))).toBe(true)
  })

  it('renders a single tick on each constant axis and tolerates absent display data', () => {
    const constant = panel('line_chart', {
      data: { x: [5], ys: [[5]] },
      x_range: [5, 5],
      y_range: [5, 5]
    })
    expect(
      contexts.get(constant.querySelector('canvas')!)?.texts.map(({ value }) => value)
    ).toEqual(['5', '5'])
    const empty = panel('line_chart', { data: { x: [], ys: [] }, marks: [{ x: 0, t_in: 0.3 }] })
    expect(empty.querySelector('canvas')).not.toBeNull()
  })

  it('keeps line-end labels apart and inside the canvas even with a long name', () => {
    const names = [
      'Cohort with the longer externally reconciled population label',
      'Validation',
      'Baseline',
      'Development'
    ]
    const chart = panel('line_chart', {
      data: {
        x: [0, 1],
        ys: [
          [0.004, 0.005],
          [0.004, 0.006],
          [0.004, 0.007],
          [0.004, 0.008]
        ]
      },
      y_range: [0, 1],
      series: names.map((label) => ({ label })),
      marks: [{ x: 0.3, series: 7, label: 'Missing series', t_in: 0.5 }]
    })
    const element = chart.querySelector('canvas')!
    const canvas = contexts.get(element)!
    const labels = canvas.texts
      .filter(({ value }) => names.includes(value))
      .sort((a, b) => a.top - b.top)
    expect(labels).toHaveLength(4)
    expect(
      labels.every(({ left, right }) => left > element.width / 2 && right <= element.width)
    ).toBe(true)
    expect(labels.every(({ top }, i) => i === 0 || top >= labels[i - 1].bottom)).toBe(true)
    expect(labels.find(({ value }) => value === 'Development')?.color).toBe(
      labels.find(({ value }) => value === names[0])?.color
    )
    expect(canvas.texts.some(({ value }) => value === 'Missing series')).toBe(false)
  })
})
