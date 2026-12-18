/* eslint-disable @typescript-eslint/explicit-function-return-type */
import Papa from 'papaparse'
import XLSX from 'styled-exceljs'

export function delimited(text, delimiter = ',') {
  const { data, errors } = Papa.parse(text.replace(/^\uFEFF/, ''), {
    delimiter,
    skipEmptyLines: false
  })
  if (errors.length) throw new Error(errors[0].message)
  if (/[\r\n]$/.test(text)) data.pop()
  return data
}

// Import only named, visible sheets and the requested range. Do not evaluate formulas.
export function worksheets(bytes, selections) {
  const book = XLSX.read(bytes, { type: 'buffer', cellHTML: false, cellFormula: false })
  return selections.map(({ name, range }) => {
    const sheet = book.Sheets[name]
    if (
      !sheet ||
      !book.SheetNames.includes(name) ||
      book.Workbook?.Sheets?.[book.SheetNames.indexOf(name)]?.Hidden
    )
      throw new Error('Missing or hidden sheet: ' + name)
    if (!/^[A-Z]+[1-9]\d*:[A-Z]+[1-9]\d*$/.test(range))
      throw new Error('Select an explicit cell range')
    const { s, e } = XLSX.utils.decode_range(range)
    if (
      e.r < s.r ||
      e.c < s.c ||
      e.r >= 1048576 ||
      e.c >= 16384 ||
      (1 + e.r - s.r) * (1 + e.c - s.c) > 100000
    )
      throw new Error('Select a smaller valid range')
    return {
      title: name + ' · ' + range,
      table: XLSX.utils.sheet_to_json(sheet, {
        header: 1,
        range,
        raw: false,
        defval: null,
        blankrows: true
      })
    }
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
