// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'
import { parseSpreadsheetCharts } from '../../../../../../node_modules/@file-viewer/renderer-spreadsheet/dist/spreadsheet/worker/sheetjs/chartParser.js'
import SheetJsModel from '../../../../../../node_modules/@file-viewer/renderer-spreadsheet/dist/spreadsheet/worker/sheetjs/SheetJsModel.js'
import { extremaPointIndexes } from '../../../../../../node_modules/@file-viewer/renderer-spreadsheet/dist/spreadsheet/chartSampling.js'
import { renderSpreadsheetChart } from '../../../../../../node_modules/@file-viewer/renderer-spreadsheet/dist/spreadsheet/chartRenderer.js'

const tableHarness = {
  instances: [] as Array<{
    ctx: { body: { headIndex: number; tailIndex: number }; scrollY: number }
    emit: (event: string) => void
    getRows: () => Array<Record<string, unknown>>
  }>
}

type WorkerMessage = {
  type: string
  payload?: {
    sessionId?: number
    sheet?: number
    startRow?: number
  }
}

const disposeSpreadsheet = async (
  instance: Awaited<
    ReturnType<(typeof import('@file-viewer/renderer-spreadsheet'))['renderFileViewerSpreadsheet']>
  >
): Promise<void> => {
  if ('unmount' in instance) await instance.unmount()
  else if ('$destroy' in instance) await instance.$destroy()
  else await instance.destroy()
}

class SpreadsheetWorker extends EventTarget {
  static parseStarts: number[] = []
  static parseRequests: Array<{ sheet: number; startRow: number }> = []
  static sheets = [{ id: 0, name: 'Data', hidden: false, rowCount: 10_000, colCount: 2 }]
  static responseDelayMs = 0
  static pendingRequests = 0
  static maxPendingRequests = 0

  postMessage(message: WorkerMessage): void {
    if (message.type === 'parseWorkbook') {
      window.setTimeout(() => {
        this.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'sheets',
              payload: {
                sheets: SpreadsheetWorker.sheets
              }
            }
          })
        )
      })
      return
    }

    if (message.type !== 'parseSheet' || !message.payload) return
    const { sessionId = 0, sheet = 0, startRow = 0 } = message.payload
    SpreadsheetWorker.parseStarts.push(startRow)
    SpreadsheetWorker.parseRequests.push({ sheet, startRow })
    SpreadsheetWorker.pendingRequests += 1
    SpreadsheetWorker.maxPendingRequests = Math.max(
      SpreadsheetWorker.maxPendingRequests,
      SpreadsheetWorker.pendingRequests
    )
    const endRow = Math.min(startRow + 500, 10_000)
    window.setTimeout(() => {
      SpreadsheetWorker.pendingRequests -= 1
      this.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'parseSheet',
            payload: {
              sessionId,
              sheet,
              sheetData: {
                defaults: { rowHeight: 20, colWidth: 64 },
                data: Array.from({ length: endRow - startRow }, (_, index) => [
                  `sheet-${sheet}-row-${startRow + index}`,
                  startRow + index
                ]),
                cell: {},
                merge: [],
                rowHeights: 20,
                colWidths: 64,
                columns: [
                  { key: 1, title: 'A', editor: false },
                  { key: 2, title: 'B', editor: false }
                ],
                meta: {
                  startRow,
                  endRow,
                  pageSize: 500,
                  totalRows: 10_000,
                  totalCols: 2
                },
                ...(startRow === 0
                  ? {
                      structure: {
                        merge: [],
                        colWidths: 64,
                        rowHeights: 20,
                        columns: [
                          { key: 1, title: 'A', editor: false },
                          { key: 2, title: 'B', editor: false }
                        ],
                        images: [],
                        charts: []
                      }
                    }
                  : {})
              }
            }
          }
        })
      )
    }, SpreadsheetWorker.responseDelayMs)
  }

  terminate(): void {
    // No background process is created by this deterministic test Worker.
  }
}

describe('patched spreadsheet window cache', () => {
  beforeEach(() => {
    tableHarness.instances = []
    SpreadsheetWorker.parseStarts = []
    SpreadsheetWorker.parseRequests = []
    SpreadsheetWorker.sheets = [
      { id: 0, name: 'Data', hidden: false, rowCount: 10_000, colCount: 2 }
    ]
    SpreadsheetWorker.responseDelayMs = 0
    SpreadsheetWorker.pendingRequests = 0
    SpreadsheetWorker.maxPendingRequests = 0
    vi.stubGlobal('__openScienceTestTableHarness', tableHarness)
    vi.stubGlobal('Worker', SpreadsheetWorker)
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn()
    })
    const frameTimers = new Map<number, number>()
    let nextFrame = 1
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const frame = nextFrame++
      frameTimers.set(
        frame,
        window.setTimeout(() => {
          frameTimers.delete(frame)
          callback(0)
        })
      )
      return frame
    })
    vi.stubGlobal('cancelAnimationFrame', (frame: number) => {
      const timer = frameTimers.get(frame)
      if (timer !== undefined) window.clearTimeout(timer)
      frameTimers.delete(frame)
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.replaceChildren()
  })

  it('keeps at most six 500-row windows and reloads an evicted window', async () => {
    const { renderFileViewerSpreadsheet } = await import('@file-viewer/renderer-spreadsheet')
    const target = document.createElement('div')
    document.body.appendChild(target)

    const instance = await renderFileViewerSpreadsheet(new ArrayBuffer(8), target, 'xlsx', {
      options: {
        locale: 'en-US',
        spreadsheet: { worker: true, workerUrl: 'sheet-worker.js' }
      }
    })
    await vi.waitFor(() => {
      expect(SpreadsheetWorker.parseStarts).toContain(1_500)
      expect(target.querySelector('.sheet-loading')?.classList.contains('hidden')).toBe(true)
    })

    const table = tableHarness.instances[0]
    table.ctx.body.headIndex = 4_000
    table.ctx.body.tailIndex = 4_020
    table.ctx.scrollY = 80_000
    table.emit('onScrollY')

    await vi.waitFor(() => {
      expect(SpreadsheetWorker.parseStarts).toContain(5_500)
      expect(target.querySelector('.sheet-loading-summary')?.textContent).toContain('3,000')
      expect(target.querySelector('.sheet-loading')?.classList.contains('hidden')).toBe(true)
    })
    const firstRow = table.getRows()[0]
    expect(firstRow?.__baseHeight).toBeUndefined()
    expect(firstRow?._height).toBeUndefined()

    table.ctx.body.headIndex = 0
    table.ctx.body.tailIndex = 20
    table.ctx.scrollY = 0
    table.emit('onScrollY')
    await vi.waitFor(() => {
      expect(
        [0, 500, 1_000, 1_500].some(
          (start) => SpreadsheetWorker.parseStarts.filter((value) => value === start).length > 1
        )
      ).toBe(true)
    })

    await disposeSpreadsheet(instance)
  })

  it('limits pending viewport requests while rapid scrolling coalesces around the latest range', async () => {
    const { renderFileViewerSpreadsheet } = await import('@file-viewer/renderer-spreadsheet')
    const target = document.createElement('div')
    document.body.appendChild(target)
    const instance = await renderFileViewerSpreadsheet(new ArrayBuffer(8), target, 'xlsx', {
      options: {
        locale: 'en-US',
        spreadsheet: { worker: true, workerUrl: 'sheet-worker.js' }
      }
    })
    await vi.waitFor(() => expect(SpreadsheetWorker.parseStarts).toContain(1_500))

    SpreadsheetWorker.responseDelayMs = 50
    const table = tableHarness.instances[0]
    for (const startRow of [2_000, 4_000, 6_000, 8_000]) {
      table.ctx.body.headIndex = startRow
      table.ctx.body.tailIndex = startRow + 20
      table.ctx.scrollY = startRow * 20
      table.emit('onScrollY')
      await new Promise((resolve) => window.setTimeout(resolve, 2))
    }

    expect(SpreadsheetWorker.maxPendingRequests).toBeLessThanOrEqual(6)
    await disposeSpreadsheet(instance)
  })

  it('retains only the current and most recently viewed worksheet', async () => {
    SpreadsheetWorker.sheets = ['First', 'Second', 'Third'].map((name, id) => ({
      id,
      name,
      hidden: false,
      rowCount: 10_000,
      colCount: 2
    }))
    const { renderFileViewerSpreadsheet } = await import('@file-viewer/renderer-spreadsheet')
    const target = document.createElement('div')
    document.body.appendChild(target)

    const instance = await renderFileViewerSpreadsheet(new ArrayBuffer(8), target, 'xlsx', {
      options: {
        locale: 'en-US',
        spreadsheet: { worker: true, workerUrl: 'sheet-worker.js' }
      }
    })
    await vi.waitFor(() => {
      expect(SpreadsheetWorker.parseRequests).toContainEqual({ sheet: 0, startRow: 0 })
    })

    const clickTab = (name: string): void => {
      Array.from(target.querySelectorAll<HTMLButtonElement>('.sheet-tab'))
        .find((button) => button.textContent === name)
        ?.click()
    }
    const expectSheetReady = async (name: string): Promise<void> => {
      await vi.waitFor(() => {
        const active = target.querySelector<HTMLButtonElement>('.sheet-tab[aria-pressed="true"]')
        expect(active?.textContent).toBe(name)
        expect(target.querySelector('.loading')?.classList.contains('hidden')).toBe(true)
        expect(target.querySelector('.sheet-loading')?.classList.contains('hidden')).toBe(true)
      })
    }

    clickTab('Second')
    await vi.waitFor(() => {
      expect(SpreadsheetWorker.parseRequests).toContainEqual({ sheet: 1, startRow: 0 })
    })
    await expectSheetReady('Second')
    clickTab('Third')
    await vi.waitFor(() => {
      expect(SpreadsheetWorker.parseRequests).toContainEqual({ sheet: 2, startRow: 0 })
    })
    await expectSheetReady('Third')
    clickTab('First')
    await vi.waitFor(() => {
      expect(
        SpreadsheetWorker.parseRequests.filter(
          ({ sheet, startRow }) => sheet === 0 && startRow === 0
        )
      ).toHaveLength(2)
    })

    await disposeSpreadsheet(instance)
  })

  it('bounds Worker requests globally while rapidly switching worksheets', async () => {
    SpreadsheetWorker.sheets = Array.from({ length: 10 }, (_, id) => ({
      id,
      name: `Sheet ${id + 1}`,
      hidden: false,
      rowCount: 10_000,
      colCount: 2
    }))
    SpreadsheetWorker.responseDelayMs = 40
    const { renderFileViewerSpreadsheet } = await import('@file-viewer/renderer-spreadsheet')
    const target = document.createElement('div')
    document.body.appendChild(target)
    const instance = await renderFileViewerSpreadsheet(new ArrayBuffer(8), target, 'xlsx', {
      options: {
        locale: 'en-US',
        spreadsheet: { worker: true, workerUrl: 'sheet-worker.js' }
      }
    })
    await vi.waitFor(() => expect(target.querySelectorAll('.sheet-tab')).toHaveLength(10))

    for (const button of target.querySelectorAll<HTMLButtonElement>('.sheet-tab')) button.click()

    await vi.waitFor(
      () => {
        const active = target.querySelector<HTMLButtonElement>('.sheet-tab[aria-pressed="true"]')
        expect(active?.textContent).toBe('Sheet 10')
        expect(SpreadsheetWorker.parseRequests).toContainEqual({ sheet: 9, startRow: 0 })
        expect(Object.values(tableHarness.instances[0]?.getRows()[0] ?? {})).toContain(
          'sheet-9-row-0'
        )
        expect(target.querySelector('.sheet-loading')?.classList.contains('hidden')).toBe(true)
      },
      { timeout: 2_000 }
    )
    expect(SpreadsheetWorker.maxPendingRequests).toBeLessThanOrEqual(6)

    await disposeSpreadsheet(instance)
  })
})

const chartPart = (kind: 'combo' | 'date' | 'dual'): string => {
  const categories =
    '<c:cat><c:numRef><c:f>Data!$A$2:$A$4</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="3"/><c:pt idx="0"><c:v>46000</c:v></c:pt><c:pt idx="1"><c:v>46001</c:v></c:pt><c:pt idx="2"><c:v>46002</c:v></c:pt></c:numCache></c:numRef></c:cat>'
  const values = (column: string): string =>
    `<c:val><c:numRef><c:f>Data!$${column}$2:$${column}$4</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="3"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt><c:pt idx="2"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val>`
  const plot =
    kind === 'dual'
      ? `<c:lineChart><c:ser><c:tx><c:v>Primary</c:v></c:tx>${categories}${values('B')}</c:ser><c:axId val="1"/><c:axId val="2"/></c:lineChart><c:lineChart><c:ser><c:tx><c:v>Secondary</c:v></c:tx>${categories}${values('C')}</c:ser><c:axId val="1"/><c:axId val="3"/></c:lineChart>`
      : kind === 'combo'
        ? `<c:barChart><c:barDir val="col"/><c:ser><c:tx><c:v>Bars</c:v></c:tx>${categories}${values('B')}</c:ser><c:axId val="1"/><c:axId val="2"/></c:barChart><c:lineChart><c:ser><c:tx><c:v>Line</c:v></c:tx>${categories}${values('C')}</c:ser><c:axId val="1"/><c:axId val="2"/></c:lineChart>`
        : `<c:lineChart><c:ser><c:tx><c:v>Date series</c:v></c:tx>${categories}${values('B')}</c:ser><c:axId val="1"/><c:axId val="2"/></c:lineChart>`
  const axes =
    kind === 'dual'
      ? '<c:catAx><c:axId val="1"/><c:axPos val="b"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="10"/></c:scaling><c:numFmt formatCode="0"/></c:valAx><c:valAx><c:axId val="3"/><c:scaling><c:min val="0"/><c:max val="100"/></c:scaling><c:numFmt formatCode="0"/></c:valAx>'
      : kind === 'date'
        ? '<c:dateAx><c:axId val="1"/><c:axPos val="b"/><c:numFmt formatCode="yyyy-mm-dd"/></c:dateAx><c:valAx><c:axId val="2"/><c:scaling><c:min val="36"/><c:max val="38"/></c:scaling><c:numFmt formatCode="0.0"/></c:valAx>'
        : '<c:catAx><c:axId val="1"/><c:axPos val="b"/></c:catAx><c:valAx><c:axId val="2"/></c:valAx>'
  const plotVisOnly = kind === 'dual' ? 'false' : '1'
  return `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea>${plot}${axes}</c:plotArea><c:legend><c:legendPos val="r"/></c:legend><c:plotVisOnly val="${plotVisOnly}"/></c:chart></c:chartSpace>`
}

const scatterChartPart = (): string => {
  const categories =
    '<c:xVal><c:numRef><c:f>Data!$A$2:$A$4</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="3"/><c:pt idx="0"><c:v>46000</c:v></c:pt><c:pt idx="1"><c:v>46001</c:v></c:pt><c:pt idx="2"><c:v>46002</c:v></c:pt></c:numCache></c:numRef></c:xVal>'
  const values =
    '<c:yVal><c:numRef><c:f>Data!$B$2:$B$4</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="3"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt><c:pt idx="2"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:yVal>'
  return `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea><c:scatterChart><c:scatterStyle val="lineMarker"/><c:ser><c:tx><c:v>Scatter</c:v></c:tx>${categories}${values}</c:ser><c:axId val="1"/><c:axId val="2"/></c:scatterChart><c:valAx><c:axId val="1"/><c:axPos val="b"/><c:numFmt formatCode="0.0"/></c:valAx><c:valAx><c:axId val="2"/><c:axPos val="l"/><c:scaling><c:min val="0"/><c:max val="10"/></c:scaling><c:numFmt formatCode="0.00"/></c:valAx></c:plotArea><c:legend><c:legendPos val="r"/></c:legend></c:chart></c:chartSpace>`
}

const createChartWorkbook = async (): Promise<{
  bytes: ArrayBuffer
  workbook: { SheetNames: string[]; Sheets: Record<string, unknown> }
}> => {
  const zip = new JSZip()
  zip.file(
    'xl/workbook.xml',
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" r:id="rId1"/></sheets></workbook>'
  )
  zip.file(
    'xl/_rels/workbook.xml.rels',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
  )
  zip.file(
    'xl/worksheets/_rels/sheet1.xml.rels',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>'
  )
  zip.file(
    'xl/drawings/drawing1.xml',
    '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:row>6</xdr:row></xdr:from><xdr:to><xdr:col>5</xdr:col><xdr:row>20</xdr:row></xdr:to><xdr:graphicFrame><xdr:nvGraphicFramePr><xdr:cNvPr name="Combo"/></xdr:nvGraphicFramePr><xdr:graphic><xdr:graphicData><c:chart r:id="rId1"/></xdr:graphicData></xdr:graphic></xdr:graphicFrame></xdr:twoCellAnchor><xdr:twoCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:row>22</xdr:row></xdr:from><xdr:to><xdr:col>5</xdr:col><xdr:row>36</xdr:row></xdr:to><xdr:graphicFrame><xdr:nvGraphicFramePr><xdr:cNvPr name="Date"/></xdr:nvGraphicFramePr><xdr:graphic><xdr:graphicData><c:chart r:id="rId2"/></xdr:graphicData></xdr:graphic></xdr:graphicFrame></xdr:twoCellAnchor></xdr:wsDr>'
  )
  zip.file(
    'xl/drawings/_rels/drawing1.xml.rels',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart2.xml"/></Relationships>'
  )
  zip.file('xl/charts/chart1.xml', chartPart('combo'))
  zip.file('xl/charts/chart2.xml', chartPart('date'))
  const bytes = await zip.generateAsync({ type: 'arraybuffer' })
  const workbook = {
    SheetNames: ['Data'],
    Sheets: {
      Data: {
        '!data': [
          [
            { v: 'Date', w: 'Date' },
            { v: 'Bars', w: 'Bars' },
            { v: 'Line', w: 'Line' }
          ],
          [
            { v: 46000, w: '2025-12-09' },
            { v: 1, w: '1' },
            { v: 4, w: '4' }
          ],
          [
            { v: 46001, w: '2025-12-10' },
            { v: 2, w: '2' },
            { v: 5, w: '5' }
          ],
          [
            { v: 46002, w: '2025-12-11' },
            { v: 3, w: '3' },
            { v: 6, w: '6' }
          ]
        ],
        '!rows': [undefined, undefined, { hidden: true }]
      }
    }
  }
  return { bytes, workbook }
}

describe('spreadsheet chart fidelity', () => {
  it('keeps mixed series aligned, omits hidden rows, and preserves date and value axes', async () => {
    const { bytes, workbook } = await createChartWorkbook()
    const charts = await parseSpreadsheetCharts(bytes, workbook as never)
    expect(charts.Data).toHaveLength(2)
    const [combo, date] = charts.Data!
    expect(combo.series.map((series) => [series.name, series.chartType, series.values])).toEqual([
      ['Bars', 'bar', [1, 3]],
      ['Line', 'line', [4, 6]]
    ])
    expect(combo.series[0]?.categories).toEqual(['2025-12-09', '2025-12-11'])
    expect(date.categoryAxisType).toBe('date')
    expect(date.categoryAxisFormatCode).toBe('yyyy-mm-dd')
    expect(date.valueAxisMin).toBe(36)
    expect(date.valueAxisMax).toBe(38)
    expect(date.series[0]?.categories).toEqual([46000, 46002])

    const dateCellWorkbook = {
      ...workbook,
      Sheets: {
        ...workbook.Sheets,
        Data: {
          ...(workbook.Sheets.Data as Record<string, unknown>),
          '!data': [
            [
              { v: 'Date', w: 'Date' },
              { v: 'Bars', w: 'Bars' },
              { v: 'Line', w: 'Line' }
            ],
            [
              { v: new Date(Date.UTC(2025, 11, 9)), w: '2025-12-09' },
              { v: 1, w: '1' },
              { v: 4, w: '4' }
            ],
            [
              { v: new Date(Date.UTC(2025, 11, 10)), w: '2025-12-10' },
              { v: 2, w: '2' },
              { v: 5, w: '5' }
            ],
            [
              { v: new Date(Date.UTC(2025, 11, 11)), w: '2025-12-11' },
              { v: 3, w: '3' },
              { v: 6, w: '6' }
            ]
          ]
        }
      }
    }
    const dateCellCharts = await parseSpreadsheetCharts(bytes, dateCellWorkbook as never)
    expect(dateCellCharts.Data?.[1]?.series[0]?.categories).toEqual([46000, 46002])

    const date1904Zip = await JSZip.loadAsync(bytes)
    const workbookXml = await date1904Zip.file('xl/workbook.xml')!.async('text')
    date1904Zip.file(
      'xl/workbook.xml',
      workbookXml.replace('<sheets>', '<workbookPr date1904="1"/><sheets>')
    )
    const date1904Charts = await parseSpreadsheetCharts(
      await date1904Zip.generateAsync({ type: 'arraybuffer' }),
      workbook as never
    )
    expect(date1904Charts.Data?.[1]?.date1904).toBe(true)

    const hiddenFalseZip = await JSZip.loadAsync(bytes)
    const comboXml = await hiddenFalseZip.file('xl/charts/chart1.xml')!.async('text')
    hiddenFalseZip.file(
      'xl/charts/chart1.xml',
      comboXml.replace('<c:plotVisOnly val="1"/>', '<c:plotVisOnly val="false"/>')
    )
    const hiddenFalseCharts = await parseSpreadsheetCharts(
      await hiddenFalseZip.generateAsync({ type: 'arraybuffer' }),
      workbook as never
    )
    expect(hiddenFalseCharts.Data?.[0]?.series[0]?.values).toEqual([1, 2, 3])

    const emptyWorkbookZip = await JSZip.loadAsync(bytes)
    const emptyComboXml = await emptyWorkbookZip.file('xl/charts/chart1.xml')!.async('text')
    emptyWorkbookZip.file(
      'xl/charts/chart1.xml',
      emptyComboXml.replace('<c:plotVisOnly val="1"/>', '<c:plotVisOnly val="false"/>')
    )
    const emptyWorkbookCharts = await parseSpreadsheetCharts(
      await emptyWorkbookZip.generateAsync({ type: 'arraybuffer' }),
      { SheetNames: ['Data'], Sheets: { Data: { '!data': [[], [], [], []] } } } as never
    )
    expect(emptyWorkbookCharts.Data?.[0]?.series[0]?.values).toEqual([1, 2, 3])
    expect(emptyWorkbookCharts.Data?.[0]?.series[0]?.categories).toEqual([
      '46000',
      '46001',
      '46002'
    ])

    const workbookData = workbook.Sheets.Data as Record<string, unknown>
    const hiddenAllWorkbook = {
      ...workbook,
      Sheets: {
        ...workbook.Sheets,
        Data: {
          ...workbookData,
          '!rows': Array.from({ length: 4 }, () => ({ hidden: true }))
        }
      }
    }
    const hiddenAllCharts = await parseSpreadsheetCharts(bytes, hiddenAllWorkbook as never)
    expect(hiddenAllCharts.Data?.[0]?.series[0]?.values ?? []).toEqual([])

    const visibleBlankWorkbook = {
      ...workbook,
      Sheets: {
        ...workbook.Sheets,
        Data: {
          ...workbookData,
          '!data': (workbookData['!data'] as Array<Array<Record<string, unknown>>>).map(
            (row, index) =>
              index === 1 || index === 3
                ? row.map((cell, column) => (column === 1 ? { v: '', w: '' } : cell))
                : row
          )
        }
      }
    }
    const visibleBlankCharts = await parseSpreadsheetCharts(bytes, visibleBlankWorkbook as never)
    expect(visibleBlankCharts.Data?.[0]?.series[0]?.values).toEqual([1, 3])

    const dualAxisZip = await JSZip.loadAsync(bytes)
    dualAxisZip.file('xl/charts/chart1.xml', chartPart('dual'))
    const dualCharts = await parseSpreadsheetCharts(
      await dualAxisZip.generateAsync({ type: 'arraybuffer' }),
      workbook as never
    )
    const dual = dualCharts.Data?.[0]
    expect(dual).toBeDefined()
    if (!dual) throw new Error('Expected dual-axis chart')
    expect(dual.valueAxisId).toBe('2')
    expect(dual?.valueAxes).toEqual([
      { id: '2', type: 'valAx', formatCode: '0', min: 0, max: 10 },
      { id: '3', type: 'valAx', formatCode: '0', min: 0, max: 100 }
    ])
    expect(dual?.series.map((series) => [series.name, series.valueAxisId])).toEqual([
      ['Primary', '2'],
      ['Secondary', '3']
    ])

    const mappedChart = SheetJsModel.create(workbook.Sheets.Data as never, {
      charts: [dual]
    }).structure.charts?.[0]
    expect(mappedChart?.valueAxisId).toBe('2')
    expect(mappedChart?.valueAxes).toEqual(dual.valueAxes)
    expect(mappedChart?.series.map((series) => series.valueAxisId)).toEqual(['2', '3'])

    const scatterZip = await JSZip.loadAsync(bytes)
    scatterZip.file('xl/charts/chart1.xml', scatterChartPart())
    const scatterCharts = await parseSpreadsheetCharts(
      await scatterZip.generateAsync({ type: 'arraybuffer' }),
      workbook as never
    )
    const scatter = scatterCharts.Data?.[0]
    expect(scatter?.valueAxisId).toBe('2')
    expect(scatter?.valueAxisFormatCode).toBe('0.00')
    expect(scatter?.series[0]?.valueAxisId).toBe('2')

    const themedZip = await JSZip.loadAsync(bytes)
    const workbookRelationships = await themedZip.file('xl/_rels/workbook.xml.rels')!.async('text')
    themedZip.file(
      'xl/_rels/workbook.xml.rels',
      workbookRelationships.replace(
        '</Relationships>',
        '<Relationship Id="rIdTheme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/></Relationships>'
      )
    )
    themedZip.file(
      'xl/theme/theme1.xml',
      '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="Custom"><a:accent1><a:srgbClr val="123456"/></a:accent1><a:accent2><a:srgbClr val="abcdef"/></a:accent2><a:accent3><a:srgbClr val="234567"/></a:accent3><a:accent4><a:srgbClr val="345678"/></a:accent4><a:accent5><a:srgbClr val="456789"/></a:accent5><a:accent6><a:srgbClr val="56789a"/></a:accent6></a:clrScheme></a:themeElements></a:theme>'
    )
    const scatterXml = await themedZip.file('xl/charts/chart1.xml')!.async('text')
    themedZip.file(
      'xl/charts/chart1.xml',
      scatterXml.replace('<c:chart>', '<c:chart><c:style val="10"/>')
    )
    const themedCharts = await parseSpreadsheetCharts(
      await themedZip.generateAsync({ type: 'arraybuffer' }),
      workbook as never
    )
    expect(themedCharts.Data?.[0]?.style).toBe(10)
    expect(themedCharts.Data?.[0]?.colors).toEqual([
      '#123456',
      '#abcdef',
      '#234567',
      '#345678',
      '#456789',
      '#56789a'
    ])

    const majorUnitZip = await JSZip.loadAsync(bytes)
    const majorUnitChart = await majorUnitZip.file('xl/charts/chart2.xml')!.async('text')
    majorUnitZip.file(
      'xl/charts/chart2.xml',
      majorUnitChart.replace(
        '<c:valAx><c:axId val="2"/>',
        '<c:valAx><c:axId val="2"/><c:majorUnit val="2"/>'
      )
    )
    const majorUnitCharts = await parseSpreadsheetCharts(
      await majorUnitZip.generateAsync({ type: 'arraybuffer' }),
      workbook as never
    )
    expect(majorUnitCharts.Data?.[1]?.valueAxisMajorUnit).toBe(2)
    expect(majorUnitCharts.Data?.[1]?.valueAxes?.[0]?.majorUnit).toBe(2)

    const axisPositionZip = await JSZip.loadAsync(bytes)
    const axisPositionChart = await axisPositionZip.file('xl/charts/chart2.xml')!.async('text')
    axisPositionZip.file(
      'xl/charts/chart2.xml',
      axisPositionChart.replace(
        '<c:valAx><c:axId val="2"/>',
        '<c:valAx><c:axId val="2"/><c:axPos val="r"/>'
      )
    )
    const axisPositionCharts = await parseSpreadsheetCharts(
      await axisPositionZip.generateAsync({ type: 'arraybuffer' }),
      workbook as never
    )
    expect(axisPositionCharts.Data?.[1]?.valueAxes?.[0]?.position).toBe('r')
    expect(axisPositionCharts.Data?.[1]?.valueAxisPosition).toBe('r')
  })

  it('uses real scatter x values and Excel-style automatic axes', () => {
    const scatter = renderSpreadsheetChart(document, {
      id: 'numeric-scatter',
      type: 'scatter',
      categoryAxisType: 'value',
      categoryAxisMin: 0,
      categoryAxisMax: 100,
      valueAxisMin: 0,
      valueAxisMax: 10,
      scatterStyle: 'marker',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Measured', categories: [10, 100, 20], values: [1, 5, 9] }]
    })
    const points = [...scatter.querySelectorAll<SVGCircleElement>('.excel-chart-marker')]
      .filter((point) => Number(point.getAttribute('cx')) !== 516)
      .map((point) => Number(point.getAttribute('cx')))
    expect(points).toHaveLength(3)
    expect(points).toEqual([101.4, 492, 144.8].map((value) => expect.closeTo(value, 1)))
    expect(scatter.textContent).toContain('100')

    const positive = renderSpreadsheetChart(document, {
      id: 'automatic-positive-axis',
      type: 'bar',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Pressure', categories: ['A', 'B'], values: [115, 156] }]
    })
    expect(positive.textContent).toContain('160')
    expect(positive.textContent).toContain('20')

    const mixed = renderSpreadsheetChart(document, {
      id: 'automatic-mixed-axis',
      type: 'bar',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Change', categories: ['A', 'B'], values: [-12, 4] }]
    })
    expect(mixed.textContent).toContain('-14')
    expect(mixed.textContent).toContain('6')

    const explicitUnit = renderSpreadsheetChart(document, {
      id: 'explicit-major-unit',
      type: 'line',
      valueAxisFormatCode: '0.00',
      valueAxisMin: 0.9,
      valueAxisMax: 1.25,
      valueAxisMajorUnit: 0.05,
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Ratio', categories: ['A', 'B'], values: [1, 1.2] }]
    })
    expect(explicitUnit.textContent).toContain('0.90')
    expect(explicitUnit.textContent).toContain('0.95')
    expect(explicitUnit.textContent).toContain('1.25')
  })

  it('parses and renders chart fonts, gridline styles, gap width, and legend layout', async () => {
    const { bytes, workbook } = await createChartWorkbook()
    const zip = await JSZip.loadAsync(bytes)
    const chartXml = await zip.file('xl/charts/chart1.xml')!.async('text')
    const styledChartXml = chartXml
      .replace(
        'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"',
        'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
      )
      .replace(
        '<c:chart>',
        '<c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1800" b="1"><a:latin typeface="Arial"/><a:solidFill><a:srgbClr val="112233"/></a:solidFill></a:defRPr></a:pPr><a:r><a:t>Styled title</a:t></a:r></a:p></c:rich></c:tx></c:title>'
      )
      .replace(
        '<c:barDir val="col"/>',
        '<c:barDir val="col"/><c:gapWidth val="50"/><c:overlap val="50"/>'
      )
      .replace(
        '<c:ser><c:tx>',
        '<c:ser><c:dLbls><c:showVal val="1"/><c:numFmt formatCode="0%"/></c:dLbls><c:tx>'
      )
      .replace(
        '<c:majorGridlines/>',
        '<c:majorGridlines><c:spPr><a:ln w="19050"><a:solidFill><a:srgbClr val="ff0000"/></a:solidFill><a:prstDash val="dash"/></a:ln></c:spPr></c:majorGridlines>'
      )
      .replace(
        '<c:valAx><c:axId val="2"/>',
        '<c:valAx><c:axId val="2"/><c:majorGridlines><c:spPr><a:ln w="19050"><a:solidFill><a:srgbClr val="ff0000"/></a:solidFill><a:prstDash val="dash"/></a:ln></c:spPr></c:majorGridlines>'
      )
      .replace(
        '<a:defRPr/>',
        '<a:defRPr sz="1800" b="1"><a:latin typeface="Arial"/><a:solidFill><a:srgbClr val="112233"/></a:solidFill></a:defRPr>'
      )
      .replace(
        '<c:legendPos val="r"/>',
        '<c:legendPos val="t"/><c:overlay val="1"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900" i="1"><a:latin typeface="Courier New"/></a:defRPr></a:pPr></a:p></c:txPr>'
      )
    zip.file('xl/charts/chart1.xml', styledChartXml)
    const charts = await parseSpreadsheetCharts(
      await zip.generateAsync({ type: 'arraybuffer' }),
      workbook as never
    )
    const parsed = charts.Data?.[0]
    expect(parsed?.legendPosition).toBe('top')
    expect(parsed?.legendOverlay).toBe(true)
    expect(parsed?.gapWidth).toBe(50)
    expect(parsed?.overlap).toBe(50)
    expect(parsed?.series[0]?.dataLabels).toMatchObject({ showValue: true, numberFormat: '0%' })
    expect(parsed?.valueAxisMajorGridlines).toMatchObject({
      visible: true,
      color: '#ff0000',
      width: 2,
      dash: 'dash'
    })
    expect(parsed?.fonts?.title).toMatchObject({
      fontFamily: 'Arial',
      fontSize: 18,
      bold: true,
      color: '#112233'
    })
    expect(parsed?.fonts?.legend).toMatchObject({
      fontFamily: 'Courier New',
      fontSize: 9,
      italic: true
    })

    const rendered = renderSpreadsheetChart(document, {
      ...parsed!,
      id: 'styled-chart',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0
    })
    const title = rendered.querySelector('text')
    expect(title?.getAttribute('font-family')).toBe('Arial')
    expect(title?.getAttribute('font-size')).toBe('18')
    expect(title?.getAttribute('font-weight')).toBe('700')
    expect(title?.getAttribute('fill')).toBe('#112233')
    expect(rendered.querySelector('.excel-chart-major-gridline')?.getAttribute('stroke')).toBe(
      '#ff0000'
    )
    expect(
      rendered.querySelector('.excel-chart-major-gridline')?.getAttribute('stroke-dasharray')
    ).toBe('8 4')
    expect(rendered.querySelector('.excel-chart-legend-label')?.getAttribute('font-family')).toBe(
      'Courier New'
    )

    const narrowGap = renderSpreadsheetChart(document, {
      id: 'narrow-gap',
      type: 'bar',
      gapWidth: 50,
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: 'A', categories: ['Only'], values: [4] },
        { name: 'B', categories: ['Only'], values: [5] }
      ]
    })
    const wideGap = renderSpreadsheetChart(document, {
      id: 'wide-gap',
      type: 'bar',
      gapWidth: 200,
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: 'A', categories: ['Only'], values: [4] },
        { name: 'B', categories: ['Only'], values: [5] }
      ]
    })
    const firstBarWidth = (chart: HTMLElement): number =>
      Number(chart.querySelector('rect[rx="1"]')?.getAttribute('width'))
    expect(firstBarWidth(narrowGap)).toBeGreaterThan(firstBarWidth(wideGap))
  })

  it('renders stacked columns, percentage ticks, and series data labels', () => {
    const stacked = renderSpreadsheetChart(document, {
      id: 'stacked-columns',
      type: 'bar',
      grouping: 'stacked',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: '电话', categories: ['第1周'], values: [12] },
        { name: '到院', categories: ['第1周'], values: [8] }
      ]
    })
    const stackedBars = [...stacked.querySelectorAll<SVGRectElement>('rect[rx="1"]')]
    expect(stackedBars).toHaveLength(2)
    expect(stackedBars[0]?.getAttribute('x')).toBe(stackedBars[1]?.getAttribute('x'))
    expect(Number(stackedBars[0]?.getAttribute('y'))).toBeGreaterThan(
      Number(stackedBars[1]?.getAttribute('y'))
    )
    expect(stacked.textContent).toContain('25')

    const percentage = renderSpreadsheetChart(document, {
      id: 'percentage-labels',
      type: 'line',
      valueAxisMin: 0,
      valueAxisMax: 1,
      valueAxisFormatCode: '0%',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        {
          name: '完成率',
          categories: ['第1周', '第2周', '第3周', '第4周'],
          values: [0.9, 0.7, 1, 0.5],
          dataLabels: { showValue: true, numberFormat: '0%' }
        }
      ]
    })
    expect(percentage.textContent).toContain('90%')
    expect(percentage.textContent).toContain('70%')
    expect(percentage.textContent).toContain('100%')
    expect(percentage.textContent).toContain('50%')
    expect(percentage.querySelectorAll('.excel-chart-data-label')).toHaveLength(4)
    expect(percentage.querySelectorAll('.excel-chart-major-gridline')).toHaveLength(11)

    const percentStacked = renderSpreadsheetChart(document, {
      id: 'percent-stacked-columns',
      type: 'bar',
      grouping: 'percentStacked',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        {
          name: 'A',
          categories: ['Only'],
          values: [20],
          dataLabels: { showPercent: true }
        },
        {
          name: 'B',
          categories: ['Only'],
          values: [30],
          dataLabels: { showPercent: true }
        }
      ]
    })
    expect(percentStacked.textContent).toContain('40%')
    expect(percentStacked.textContent).toContain('60%')
    expect(percentStacked.textContent).toContain('100%')
  })

  it('renders pie legends by category and breaks a line at missing points', async () => {
    const pie = renderSpreadsheetChart(document, {
      id: 'pie',
      type: 'pie',
      title: 'Distribution',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        {
          name: 'Completed',
          categories: ['North', 'South'],
          values: [35, 15],
          dataLabels: { showPercent: true, showSeriesName: true }
        }
      ]
    })
    expect(pie.textContent).toContain('North')
    expect(pie.textContent).toContain('South')
    expect(pie.textContent).toContain('70%')
    expect(pie.textContent).toContain('30%')
    expect(
      [...pie.querySelectorAll('.excel-chart-pie-label')].every((label) =>
        label.textContent?.includes('Completed')
      )
    ).toBe(true)

    const plainPie = renderSpreadsheetChart(document, {
      id: 'plain-pie',
      type: 'pie',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Plain', categories: ['North', 'South'], values: [70, 30] }]
    })
    expect(plainPie.querySelectorAll('.excel-chart-pie-label')).toHaveLength(0)

    const line = renderSpreadsheetChart(document, {
      id: 'gap',
      type: 'line',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Visits', categories: ['Mon', 'Tue', 'Wed'], values: [12, Number.NaN, 20] }]
    })
    expect(line.querySelectorAll('.excel-chart-series-line')).toHaveLength(2)
    expect(line.textContent).toContain('Tue')
  })

  it('keeps mixed charts correct when the line series is listed first', () => {
    const mixed = renderSpreadsheetChart(document, {
      id: 'mixed-line-first',
      type: 'line',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: 'Line', chartType: 'line', categories: ['A', 'B'], values: [2, 3] },
        { name: 'Bars', chartType: 'bar', categories: ['A', 'B'], values: [1, 4] }
      ]
    })
    expect(mixed.querySelectorAll('.excel-chart-series-line')).toHaveLength(1)
    expect(mixed.querySelectorAll('rect[rx="1"]')).toHaveLength(2)

    const mixedStacked = renderSpreadsheetChart(document, {
      id: 'mixed-stacked-line-first',
      type: 'line',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: 'Line', chartType: 'line', categories: ['A'], values: [2] },
        { name: 'Bottom', chartType: 'bar', grouping: 'stacked', categories: ['A'], values: [1] },
        { name: 'Top', chartType: 'bar', grouping: 'stacked', categories: ['A'], values: [4] }
      ]
    })
    const mixedStackedBars = [...mixedStacked.querySelectorAll<SVGRectElement>('rect[rx="1"]')]
    expect(mixedStackedBars).toHaveLength(2)
    expect(mixedStackedBars[0]?.getAttribute('x')).toBe(mixedStackedBars[1]?.getAttribute('x'))

    const stackedLegend = renderSpreadsheetChart(document, {
      id: 'stacked-legend-colors',
      type: 'bar',
      grouping: 'stacked',
      legendPosition: 'right',
      colors: ['#111111', '#222222'],
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: 'A', categories: ['Only'], values: [1] },
        { name: 'B', categories: ['Only'], values: [2] }
      ]
    })
    expect(
      [...stackedLegend.querySelectorAll('.excel-chart-legend-label')].map(
        (label) => label.textContent
      )
    ).toEqual(['B', 'A'])
    expect(
      [...stackedLegend.querySelectorAll<SVGRectElement>('rect[width="10"][height="10"]')].map(
        (rect) => rect.getAttribute('fill')
      )
    ).toEqual(['#222222', '#111111'])

    const dualAxisBars = renderSpreadsheetChart(document, {
      id: 'dual-axis-bar-grouping',
      type: 'bar',
      valueAxisId: '2',
      valueAxes: [
        { id: '2', type: 'valAx', min: 0, max: 10 },
        { id: '3', type: 'valAx', min: 0, max: 10 }
      ],
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        {
          name: 'Stacked A',
          valueAxisId: '2',
          grouping: 'stacked',
          categories: ['Only'],
          values: [2]
        },
        {
          name: 'Stacked B',
          valueAxisId: '2',
          grouping: 'stacked',
          categories: ['Only'],
          values: [3]
        },
        { name: 'Plain A', valueAxisId: '3', categories: ['Only'], values: [4] },
        { name: 'Plain B', valueAxisId: '3', categories: ['Only'], values: [5] }
      ]
    })
    const dualAxisBarsByX = [...dualAxisBars.querySelectorAll<SVGRectElement>('rect[rx="1"]')].map(
      (bar) => bar.getAttribute('x')
    )
    expect(dualAxisBarsByX[0]).toBe(dualAxisBarsByX[1])
    expect(dualAxisBarsByX[2]).not.toBe(dualAxisBarsByX[3])

    const sharedDomain = renderSpreadsheetChart(document, {
      id: 'mixed-shared-domain',
      type: 'bar',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: 'Bars', chartType: 'bar', categories: ['A'], values: [10] },
        { name: 'Line', chartType: 'line', categories: ['A'], values: [5] }
      ]
    })
    const linePath = sharedDomain.querySelector('.excel-chart-series-line')?.getAttribute('d') || ''
    expect(Number(linePath.match(/,([\d.]+)/)?.[1])).toBeCloseTo(175, 1)
  })

  it('stacks line and area series before projecting their values', () => {
    const stacked = renderSpreadsheetChart(document, {
      id: 'stacked-lines',
      type: 'line',
      grouping: 'stacked',
      valueAxisMin: 0,
      valueAxisMax: 10,
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: 'Bottom', categories: ['A'], values: [2] },
        { name: 'Top', categories: ['A'], values: [3] }
      ]
    })
    const stackedPaths = [...stacked.querySelectorAll('.excel-chart-series-line')]
    expect(stackedPaths[0]?.getAttribute('d')).toContain(',265.6')
    expect(stackedPaths[1]?.getAttribute('d')).toContain(',175')

    const percent = renderSpreadsheetChart(document, {
      id: 'percent-stacked-lines',
      type: 'area',
      grouping: 'percentStacked',
      valueAxisMin: 0,
      valueAxisMax: 1,
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: 'Bottom', categories: ['A'], values: [2] },
        { name: 'Top', categories: ['A'], values: [3] }
      ]
    })
    const percentPaths = [...percent.querySelectorAll('.excel-chart-series-line')]
    expect(percentPaths[0]?.getAttribute('d')).toContain(',205.2')
    expect(percentPaths[1]?.getAttribute('d')).toContain(',24')
  })

  it('keeps bars inside the plot when the value axis starts above zero', () => {
    const chart = renderSpreadsheetChart(document, {
      id: 'positive-axis',
      type: 'bar',
      valueAxisMin: 10,
      valueAxisMax: 20,
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Values', categories: ['A', 'B'], values: [12, 18] }]
    })
    for (const bar of chart.querySelectorAll<SVGRectElement>('rect[rx="1"]')) {
      const top = Number(bar.getAttribute('y'))
      const bottom = top + Number(bar.getAttribute('height'))
      expect(top).toBeGreaterThanOrEqual(24)
      expect(bottom).toBeLessThanOrEqual(326)
    }
  })

  it('clips bars to the plot when values exceed explicit axis bounds', () => {
    const vertical = renderSpreadsheetChart(document, {
      id: 'clipped-vertical-bars',
      type: 'bar',
      valueAxisMin: 0,
      valueAxisMax: 10,
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Values', categories: ['Low', 'High'], values: [-5, 20] }]
    })
    for (const bar of vertical.querySelectorAll<SVGRectElement>('rect[rx="1"]')) {
      const top = Number(bar.getAttribute('y'))
      const bottom = top + Number(bar.getAttribute('height'))
      expect(top).toBeGreaterThanOrEqual(24)
      expect(bottom).toBeLessThanOrEqual(326)
    }

    const horizontal = renderSpreadsheetChart(document, {
      id: 'clipped-horizontal-bars',
      type: 'bar',
      barDirection: 'bar',
      valueAxisMin: 0,
      valueAxisMax: 10,
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Values', categories: ['Low', 'High'], values: [-5, 20] }]
    })
    for (const bar of horizontal.querySelectorAll<SVGRectElement>('rect[rx="1"]')) {
      const left = Number(bar.getAttribute('x'))
      const right = left + Number(bar.getAttribute('width'))
      expect(left).toBeGreaterThanOrEqual(58)
      expect(right).toBeLessThanOrEqual(524)
    }
  })

  it('clips line and area primitives to the plot when values exceed explicit axis bounds', () => {
    const chart = renderSpreadsheetChart(document, {
      id: 'clipped-line-area',
      type: 'area',
      valueAxisMin: 0,
      valueAxisMax: 10,
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Values', categories: ['Low', 'High'], values: [-5, 20] }]
    })
    const primitives = [...chart.querySelectorAll('.excel-chart-plot-primitive')]
    expect(primitives.length).toBeGreaterThan(0)
    for (const primitive of primitives) {
      expect(primitive.getAttribute('clip-path')).toMatch(/^url\(#excel-chart-plot-clip-/)
    }
    const clipRect = chart.querySelector('clipPath rect')
    expect(clipRect?.getAttribute('x')).toBe('58')
    expect(clipRect?.getAttribute('y')).toBe('24')
    expect(clipRect?.getAttribute('width')).toBe('434')
    expect(clipRect?.getAttribute('height')).toBe('302')
  })

  it('renders dual-axis series against the axis referenced by each chart primitive', () => {
    const chart = renderSpreadsheetChart(document, {
      id: 'dual-axis',
      type: 'line',
      legendPosition: 'right',
      valueAxisId: '2',
      valueAxes: [
        { id: '2', type: 'valAx', min: 0, max: 10, position: 'l' },
        { id: '3', type: 'valAx', min: 0, max: 100, position: 'r' }
      ],
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: 'Primary', valueAxisId: '2', categories: ['A'], values: [1] },
        { name: 'Secondary', valueAxisId: '3', categories: ['A'], values: [90] }
      ]
    })
    const paths = [...chart.querySelectorAll('.excel-chart-series-line')].map(
      (path) => path.getAttribute('d') || ''
    )
    expect(paths).toHaveLength(2)
    expect(Number(paths[0]?.match(/,([\d.]+)/)?.[1])).toBeCloseTo(295.8, 1)
    expect(Number(paths[1]?.match(/,([\d.]+)/)?.[1])).toBeCloseTo(54.2, 1)
    const secondaryLabels = [...chart.querySelectorAll('text')]
      .filter((label) => Number(label.getAttribute('x')) > 492)
      .map((label) => label.textContent)
    expect(secondaryLabels).toContain('100')

    const reversed = renderSpreadsheetChart(document, {
      id: 'dual-axis-reversed',
      type: 'line',
      legendPosition: 'right',
      valueAxisId: '2',
      valueAxes: [
        { id: '2', type: 'valAx', min: 0, max: 10, formatCode: '0', position: 'r' },
        { id: '3', type: 'valAx', min: 0, max: 100, formatCode: '0', position: 'l' }
      ],
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: 'Secondary', valueAxisId: '3', categories: ['A'], values: [90] },
        { name: 'Primary', valueAxisId: '2', categories: ['A'], values: [1] }
      ]
    })
    const leftAxisLabels = [...reversed.querySelectorAll('text')]
      .filter((label) => Number(label.getAttribute('x')) < 58)
      .map((label) => label.textContent)
    const rightAxisLabels = [...reversed.querySelectorAll('text')]
      .filter((label) => Number(label.getAttribute('x')) > 492)
      .map((label) => label.textContent)
    expect(leftAxisLabels).toContain('100')
    expect(rightAxisLabels).toContain('10')
  })

  it('uses category rows for horizontal mixed line series and preserves area fills', () => {
    const horizontal = renderSpreadsheetChart(document, {
      id: 'horizontal-mixed',
      type: 'bar',
      barDirection: 'bar',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        {
          name: 'Bars',
          chartType: 'bar',
          barDirection: 'bar',
          categories: ['A', 'B'],
          values: [1, 4]
        },
        { name: 'Line', chartType: 'line', categories: ['A', 'B'], values: [2, 3] }
      ]
    })
    const path = horizontal.querySelector('.excel-chart-series-line')?.getAttribute('d') || ''
    const points = [...path.matchAll(/[ML]([\d.]+),([\d.]+)/g)].map((match) => [
      Number(match[1]),
      Number(match[2])
    ])
    expect(points.map(([, y]) => y)).toEqual([99.5, 250.5])
    expect(
      [...horizontal.querySelectorAll('line')].filter(
        (line) => line.getAttribute('x1') === line.getAttribute('x2')
      ).length
    ).toBeGreaterThan(0)

    const area = renderSpreadsheetChart(document, {
      id: 'mixed-area',
      type: 'bar',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: 'Bars', chartType: 'bar', categories: ['A', 'B'], values: [1, 4] },
        { name: 'Area', chartType: 'area', categories: ['A', 'B'], values: [2, 3] }
      ]
    })
    expect(area.querySelectorAll('path[opacity="0.2"]')).toHaveLength(1)

    const mixedLineArea = renderSpreadsheetChart(document, {
      id: 'mixed-line-area',
      type: 'line',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        { name: 'Line', chartType: 'line', categories: ['A', 'B'], values: [2, 3] },
        { name: 'Area', chartType: 'area', categories: ['A', 'B'], values: [1, 4] }
      ]
    })
    expect(mixedLineArea.querySelectorAll('path[opacity="0.2"]')).toHaveLength(1)
    expect(mixedLineArea.querySelectorAll('.excel-chart-series-line')).toHaveLength(2)
  })

  it('formats percentage axes with the precision requested by Excel', () => {
    const chart = renderSpreadsheetChart(document, {
      id: 'percentage-axis',
      type: 'line',
      valueAxisFormatCode: '0.00%',
      valueAxisMin: 0,
      valueAxisMax: 1,
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Rate', categories: ['A', 'B'], values: [0.25, 0.75] }]
    })
    expect(chart.textContent).toContain('20.00%')

    const scientific = renderSpreadsheetChart(document, {
      id: 'scientific-axis',
      type: 'line',
      valueAxisFormatCode: '0.00E+00',
      valueAxisMin: 0,
      valueAxisMax: 1,
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [
        {
          name: 'Scientific',
          categories: ['A', 'B'],
          values: [0.1, 1],
          dataLabels: { showValue: true, numberFormat: '0.00E+00' }
        }
      ]
    })
    expect(scientific.textContent).toContain('1.00E+00')
    expect(scientific.textContent).toContain('1.00E-01')
    expect(scientific.textContent).not.toContain('E+00E+00')
  })

  it('applies Excel value and category axis format codes', () => {
    const formatted = renderSpreadsheetChart(document, {
      id: 'formatted-axis',
      type: 'line',
      valueAxisFormatCode: '$#,##0.00',
      valueAxisMin: 0,
      valueAxisMax: 2,
      categoryAxisFormatCode: 'yyyy-mm-dd',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Amount', categories: [46000, 46001], values: [0.5, 1.5] }]
    })
    expect(formatted.textContent).toContain('$0.00')
    expect(formatted.textContent).toContain('$2.00')
    expect(
      [...formatted.querySelectorAll('.excel-chart-category-label')].map(
        (label) => label.textContent
      )
    ).toEqual(['2025-12-09', '2025-12-10'])
  })

  it('preserves text categories under General formatting and renders 24-hour times', () => {
    const general = renderSpreadsheetChart(document, {
      id: 'general-categories',
      type: 'line',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'IDs', categories: ['001', '1.2345'], values: [1, 2] }]
    })
    expect(
      [...general.querySelectorAll('.excel-chart-category-label')].map((label) => label.textContent)
    ).toEqual(['001', '1.2345'])

    const floatingGeneral = renderSpreadsheetChart(document, {
      id: 'general-floating-axis',
      type: 'line',
      valueAxisFormatCode: 'General',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Floating', categories: ['A', 'B'], values: [31.2, 31.200000000000003] }]
    })
    expect(floatingGeneral.textContent).toContain('31.2')
    expect(floatingGeneral.textContent).not.toContain('31.200000000000003')

    const formattedText = renderSpreadsheetChart(document, {
      id: 'formatted-text-categories',
      type: 'line',
      categoryAxisFormatCode: 'yyyy-mm-dd',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'IDs', categories: ['001', '1.2345'], values: [1, 2] }]
    })
    expect(
      [...formattedText.querySelectorAll('.excel-chart-category-label')].map(
        (label) => label.textContent
      )
    ).toEqual(['001', '1.2345'])

    const horizontal = renderSpreadsheetChart(document, {
      id: 'general-horizontal-categories',
      type: 'bar',
      barDirection: 'bar',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'IDs', categories: ['001', '1.2345'], values: [1, 2] }]
    })
    expect(horizontal.textContent).toContain('001')
    expect(horizontal.textContent).toContain('1.2345')

    const time = renderSpreadsheetChart(document, {
      id: 'time-categories',
      type: 'line',
      categoryAxisFormatCode: 'hh:mm',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Time', categories: [0.7708333333], values: [1] }]
    })
    expect(time.textContent).toContain('18:30')

    const date1904 = renderSpreadsheetChart(document, {
      id: 'date-1904-categories',
      type: 'line',
      date1904: true,
      categoryAxisFormatCode: 'yyyy-mm-dd',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Date', categories: [0], values: [1] }]
    })
    expect(date1904.textContent).toContain('1904-01-01')

    const date1900Early = renderSpreadsheetChart(document, {
      id: 'date-1900-early',
      type: 'line',
      categoryAxisFormatCode: 'yyyy-mm-dd',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Date', categories: [1], values: [1] }]
    })
    expect(date1900Early.textContent).toContain('1900-01-01')

    const date1900LeapBug = renderSpreadsheetChart(document, {
      id: 'date-1900-leap-bug',
      type: 'line',
      categoryAxisFormatCode: 'yyyy-mm-dd',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Date', categories: [60], values: [1] }]
    })
    expect(date1900LeapBug.textContent).toContain('1900-02-29')

    const localeDate = renderSpreadsheetChart(document, {
      id: 'locale-date-categories',
      type: 'line',
      categoryAxisFormatCode: '[$-409]m/d/yy',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Date', categories: [46000], values: [1] }]
    })
    expect(localeDate.textContent).toContain('12/9/25')

    const minuteSecond = renderSpreadsheetChart(document, {
      id: 'minute-second-categories',
      type: 'line',
      categoryAxisFormatCode: 'mm:ss',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Time', categories: [0.7708333333], values: [1] }]
    })
    expect(minuteSecond.textContent).toContain('30:00')

    const dateTime = renderSpreadsheetChart(document, {
      id: 'date-time-categories',
      type: 'line',
      categoryAxisFormatCode: 'mm/dd/yyyy hh:mm:ss',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Date', categories: [46000.7708333333], values: [1] }]
    })
    expect(dateTime.querySelector('.excel-chart-category-label')?.textContent).toBe(
      '12/09/2025 18…'
    )
  })

  it('keeps every pie legend entry within the SVG viewport', () => {
    const categories = Array.from({ length: 24 }, (_, index) => `Category ${index + 1}`)
    const chart = renderSpreadsheetChart(document, {
      id: 'large-pie-legend',
      type: 'pie',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Distribution', categories, values: categories.map(() => 1) }]
    })
    const labels = [...chart.querySelectorAll<SVGTextElement>('.excel-chart-legend-label')]
    expect(labels).toHaveLength(categories.length)
    expect(labels.map((label) => Number(label.getAttribute('y')))).toEqual(
      expect.arrayContaining([42, 340])
    )
    expect(labels.every((label) => Number(label.getAttribute('y')) <= 340)).toBe(true)
    expect(labels.every((label) => Number(label.getAttribute('y')) >= 0)).toBe(true)
  })

  it('keeps large top pie legends inside the SVG viewport', () => {
    const categories = Array.from({ length: 100 }, (_, index) => `Category ${index + 1}`)
    const chart = renderSpreadsheetChart(document, {
      id: 'large-top-pie-legend',
      type: 'pie',
      legendPosition: 'top',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Distribution', categories, values: categories.map(() => 1) }]
    })
    const labels = [...chart.querySelectorAll<SVGTextElement>('.excel-chart-legend-label')]
    expect(labels).toHaveLength(categories.length)
    expect(labels.every((label) => Number(label.getAttribute('y')) >= 0)).toBe(true)
    expect(labels.every((label) => Number(label.getAttribute('y')) <= 342)).toBe(true)
  })

  it('keeps large bottom pie legends inside the SVG viewport', () => {
    const categories = Array.from({ length: 100 }, (_, index) => `Category ${index + 1}`)
    const chart = renderSpreadsheetChart(document, {
      id: 'large-bottom-pie-legend',
      type: 'pie',
      legendPosition: 'bottom',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Distribution', categories, values: categories.map(() => 1) }]
    })
    const labels = [...chart.querySelectorAll<SVGTextElement>('.excel-chart-legend-label')]
    expect(labels).toHaveLength(categories.length)
    expect(labels.every((label) => Number(label.getAttribute('y')) >= 0)).toBe(true)
    expect(labels.every((label) => Number(label.getAttribute('y')) <= 342)).toBe(true)
  })

  it('fills vertical areas to the value-axis zero baseline', () => {
    const chart = renderSpreadsheetChart(document, {
      id: 'area-zero-baseline',
      type: 'area',
      valueAxisMin: -10,
      valueAxisMax: 10,
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Delta', categories: ['A', 'B'], values: [-5, 5] }]
    })
    const fill = chart.querySelector('path[opacity="0.2"]')?.getAttribute('d') || ''
    expect(fill).toMatch(/L\d+(?:\.\d+)?,175(?:\.\d+)? L\d+(?:\.\d+)?,175(?:\.\d+)? Z$/)
  })

  it('formats horizontal bar category labels with the category axis format', () => {
    const chart = renderSpreadsheetChart(document, {
      id: 'horizontal-date-categories',
      type: 'bar',
      barDirection: 'bar',
      categoryAxisFormatCode: 'yyyy-mm-dd',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Visits', categories: [46000, 46001], values: [1, 2] }]
    })
    expect(chart.textContent).toContain('2025-12-09')
    expect(chart.textContent).toContain('2025-12-10')
  })

  it('samples large lines while retaining a missing-point break', () => {
    const values = Array.from({ length: 10_000 }, (_, index) =>
      index === 5_000 ? Number.NaN : index
    )
    const indexes = extremaPointIndexes(values, 100)
    expect(indexes.length).toBeLessThanOrEqual(100)
    expect(indexes).toContain(5_000)

    const segmentedMissing = Array.from({ length: 200 }, (_, index) =>
      index % 10 === 0 ? Number.NaN : index
    )
    const segmentedIndexes = extremaPointIndexes(segmentedMissing, 100)
    expect(
      Array.from({ length: 20 }, (_, index) => index * 10).every((index) =>
        segmentedIndexes.includes(index)
      )
    ).toBe(true)

    const denseMissing = Array.from({ length: 10_000 }, (_, index) =>
      index % 3 === 0 ? Number.NaN : index
    )
    const denseIndexes = extremaPointIndexes(denseMissing, 100)
    expect(denseIndexes.length).toBeLessThanOrEqual(100)
    expect(denseIndexes.at(-1)).toBeGreaterThan(9_000)

    const retainedGapValues = Array.from({ length: 400 }, (_, index) =>
      index % 2 === 1 ? Number.NaN : index
    )
    const retainedGapIndexes = extremaPointIndexes(retainedGapValues, 30)
    const retainedGaps = retainedGapIndexes.filter((index) =>
      Number.isNaN(retainedGapValues[index])
    )
    expect(
      retainedGaps.every(
        (index) =>
          (index === 0 ||
            !Number.isFinite(retainedGapValues[index - 1]) ||
            retainedGapIndexes.includes(index - 1)) &&
          (index === retainedGapValues.length - 1 ||
            !Number.isFinite(retainedGapValues[index + 1]) ||
            retainedGapIndexes.includes(index + 1))
      )
    ).toBe(true)

    const denseChart = renderSpreadsheetChart(document, {
      id: 'dense-gaps',
      type: 'line',
      legendPosition: 'right',
      left: 0,
      top: 0,
      width: 640,
      height: 360,
      row: 0,
      col: 0,
      series: [{ name: 'Dense gaps', categories: [], values: denseMissing }]
    })
    expect(denseChart.querySelectorAll('.excel-chart-series-line').length).toBeGreaterThan(1)
  })
})
