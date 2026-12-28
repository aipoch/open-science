import Papa from 'papaparse'
import type { VideoPanel } from './timeline.js'

export type FilmTable = { n: number; cols: Record<string, unknown[]> }

export class FilmCsvError extends Error {}

export function createFilmTableReader(
  read: (name: string) => Promise<Buffer>
): (name: string) => Promise<FilmTable> {
  const cache = new Map<string, FilmTable>()
  return async (name: string): Promise<FilmTable> => {
    const cached = cache.get(name)
    if (cached) return cached
    const parsed = Papa.parse<Record<string, string>>((await read(name)).toString(), {
      header: true,
      skipEmptyLines: true
    })
    if (parsed.errors.length || !parsed.data.length || parsed.data.length > 100_000)
      throw new FilmCsvError(`Invalid CSV: ${name}`)
    const cols = Object.fromEntries(
      Object.keys(parsed.data[0]).map((col) => [
        col,
        parsed.data.map((r) =>
          r[col] === '' ? null : Number.isFinite(Number(r[col])) ? Number(r[col]) : r[col]
        )
      ])
    )
    const table = { n: parsed.data.length, cols }
    cache.set(name, table)
    return table
  }
}

export function projectFilmChart(
  panel: VideoPanel,
  { n, cols }: FilmTable
): { x: number[]; ys: number[][] } {
  const x = String(panel.x)
  const series = panel.series as Array<{ y: string; scale?: number }>
  const filters = Object.entries(panel.where ?? {})
  if (!Array.isArray(series) || !series.length) throw new FilmCsvError('Supply a chart series.')
  const columns = [x, ...series.map((s) => s.y), ...filters.map(([key]) => key)]
  const missing = columns.filter((key) => !Object.hasOwn(cols, key))
  if (missing.length) {
    // Correction goes to the model. Echo only names from its draft, never file contents.
    throw new FilmCsvError(
      `Missing chart columns in ${panel.csv}: ${JSON.stringify(missing)}. Use exact names from the source or replace the chart with a supported summary. Do not guess.`
    )
  }
  const rows = Array.from({ length: n }, (_, i) => i).filter((i) =>
    filters.every(([k, v]) => String(cols[k][i]) === String(v))
  )
  if (!rows.length) throw new FilmCsvError('Chart contains no matching rows')
  const values = (column: string, scale = 1): number[] =>
    rows.map((i) => {
      const value = cols[column][i]
      if (typeof value !== 'number' || !Number.isFinite(value * scale))
        throw new FilmCsvError(`Chart column "${column}" needs finite numeric values.`)
      return value * scale
    })
  const xs = values(x)
  if (xs.some((v, i) => i > 0 && v < xs[i - 1]))
    throw new FilmCsvError(`Chart x column "${x}" must be in ascending order.`)
  return { x: xs, ys: series.map((s) => values(s.y, s.scale)) }
}
