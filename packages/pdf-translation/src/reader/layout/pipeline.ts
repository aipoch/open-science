import type { LayoutPage, LayoutUnit, PdfLayoutPage } from './types.js'

/**
 * Document-level state shared by every unit pass after per-page grouping. Passes read it and
 * mutate `units` in place; they never replace the array.
 */
export type UnitPassContext = {
  /** Grouped pages, indexed like `rawPages`. */
  pages: LayoutPage[]
  /** Native pdf.js pages in document order. */
  rawPages: PdfLayoutPage[]
  /** Number of pages in the source PDF, including pages that were not read. */
  pageCount: number | undefined
  /** Lower-cased words witnessed intact in native prose. */
  lexicon: Set<string>
  /** Median body font size of the document. */
  bodyFont: number
}

/** One ordered unit pass. `run` mutates `units` in place. */
export type UnitPass = {
  readonly name: string
  readonly run: (units: LayoutUnit[], context: UnitPassContext) => void
}

/**
 * Apply passes strictly in array order. Order is behavior: later passes observe the joins,
 * splits and flags of earlier ones.
 */
export function runUnitPasses(
  units: LayoutUnit[],
  passes: readonly UnitPass[],
  context: UnitPassContext
): void {
  for (const pass of passes) pass.run(units, context)
}
