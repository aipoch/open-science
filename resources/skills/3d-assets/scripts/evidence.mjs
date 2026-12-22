/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { Unzip, UnzipInflate } from 'fflate'
import Papa from 'papaparse'
import XLSX from 'styled-exceljs'

const maxBytes = 8 * 1024 ** 2
const maxCells = 100_000

function tableBudget() {
  let cells = 0
  let bytes = 0
  return (row) => {
    cells += row.length
    if (cells > maxCells) throw new Error('Select at most 100,000 cells')
    for (const value of row) {
      if (value == null) continue
      bytes += Buffer.byteLength(value)
      if (value.length > 32767 || bytes > maxBytes)
        throw new Error('Table text exceeds the display limit')
    }
  }
}

export function delimited(text, delimiter = ',') {
  if (Buffer.byteLength(text) > maxBytes) throw new Error('Select a smaller delimited file')
  const rows = []
  const check = tableBudget()
  Papa.parse(text.replace(/^\uFEFF/, '').replace(/(?:\r\n|\r|\n)$/, ''), {
    delimiter,
    skipEmptyLines: false,
    fastMode: false,
    step({ data, errors }) {
      if (errors.length) throw new Error(errors[0].message)
      check(data)
      rows.push(data)
    }
  })
  return rows
}

// Bound actual output, including parts with unknown sizes. Hand only these decoded
// XML parts to the workbook parser so it cannot inflate the original archive again.
function workbookParts(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > maxBytes)
    throw new Error('Expected XLSX bytes up to 8 MiB')
  const parts = XLSX.CFB.utils.cfb_new()
  const names = new Set()
  let remaining = 32 * 1024 ** 2
  let rows = 0,
    cells = 0,
    strings = 0
  const unzip = new Unzip((file) => {
    const name = file.name
    if (names.size >= 512 || name.length > 512 || names.has(name) || file.originalSize > remaining)
      throw new Error('Invalid or oversized workbook part')
    names.add(name)
    const chunks = []
    file.ondata = (error, chunk, final) => {
      if (error) throw error
      remaining -= chunk.length
      if (remaining < 0) throw new Error('Workbook exceeds 32 MiB expanded')
      if (!/\.(xml|rels)$/i.test(name)) return
      chunks.push(chunk)
      if (!final) return
      const xml = Buffer.concat(chunks)
      for (const [, tag] of xml.toString('utf8').matchAll(/<(?:\w+:)?(row|c|si)(?=[\s/>])/g)) {
        if (tag === 'row') rows++
        if (tag === 'c') cells++
        if (tag === 'si') strings++
        if (Math.max(rows, cells, strings) > maxCells) throw new Error('Select a smaller workbook')
      }
      XLSX.CFB.utils.cfb_add(parts, name, xml)
    }
    file.start()
  })
  unzip.register(UnzipInflate)
  for (let offset = 0; offset < bytes.length; offset += 4096)
    unzip.push(bytes.subarray(offset, offset + 4096), offset + 4096 >= bytes.length)
  if (!names.has('[Content_Types].xml') || !names.has('xl/workbook.xml'))
    throw new Error('Expected an XLSX workbook')
  return parts
}

// Import only named, visible sheets and the requested range. Do not evaluate formulas.
export function worksheets(bytes, selections) {
  if (!selections.length || selections.length > 512) throw new Error('Select 1–512 sheet ranges')
  let requested = 0
  const ranges = selections.map(({ name, range }) => {
    if (typeof name !== 'string' || !name.trim() || name.length > 31)
      throw new Error('Select a valid worksheet name')
    if (!/^[A-Z]{1,3}[1-9]\d{0,6}:[A-Z]{1,3}[1-9]\d{0,6}$/.test(range))
      throw new Error('Select an explicit cell range')
    const { s, e } = XLSX.utils.decode_range(range)
    requested += (1 + e.r - s.r) * (1 + e.c - s.c)
    if (e.r < s.r || e.c < s.c || e.r >= 1048576 || e.c >= 16384 || requested > maxCells)
      throw new Error('Select a smaller valid range')
    return { name, range, s, e }
  })
  const book = XLSX.parse_zip(workbookParts(bytes), {
    sheets: ranges.map((item) => item.name),
    sheetRows: Math.max(...ranges.map((item) => item.e.r + 1)),
    cellHTML: false,
    cellFormula: false
  })
  const check = tableBudget()
  return ranges.map(({ name, range, s, e }) => {
    const sheet = book.Sheets[name]
    const index = book.SheetNames.indexOf(name)
    if (!sheet || index < 0 || book.Workbook?.Sheets?.[index]?.Hidden)
      throw new Error('Missing or hidden sheet: ' + name)
    const table = []
    for (let r = s.r; r <= e.r; r++) {
      const row = []
      for (let c = s.c; c <= e.c; c++) {
        const cell = sheet[XLSX.utils.encode_cell({ r, c })]
        row.push(cell?.v == null || cell.t === 'e' ? null : XLSX.utils.format_cell(cell))
      }
      check(row)
      table.push(row)
    }
    return { title: name + ' · ' + range, table }
  })
}

const plain = (value) => (Array.isArray(value) ? value.join('') : value)
export function notebookPages(notebook, indices) {
  return indices.flatMap((index) => {
    const cell = notebook.cells[index]
    if (!cell) throw new Error('Unknown cell: ' + index)
    const title = 'Cell ' + (index + 1)
    const source = plain(cell.source)
    const pages = [{ title, ...(cell.cell_type === 'code' ? { code: source } : { text: source }) }]
    for (const [i, output] of (cell.outputs ?? []).entries()) {
      const page = { title: title + ' · ' + (i + 1) }
      const png = plain(output.data?.['image/png'])
      if (png) page.media = 'data:image/png;base64,' + png.replace(/\s/g, '')
      const message =
        output.output_type === 'error'
          ? [output.ename, output.evalue].join(': ')
          : plain(output.text ?? output.data?.['text/plain'])
      if (message) page.code = message
      if (!message && !png) throw new Error('Review unsupported saved output in ' + title)
      pages.push(page)
    }
    return pages
  })
}
