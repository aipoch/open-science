import type { NotebookOutput, NotebookRunRecord } from '../../../../shared/notebook'
import { resolveNotebookRunFigures } from './notebook-run-figures'

// Per-run open/closed state of a cell's collapsible sections, kept outside the virtualized rows.
export type NotebookCellDisclosure = Map<'output' | 'evidence', boolean>

// Pixel sizes mirror the Tailwind classes in NotebookRunCell, notebook-code and NotebookRunOutputs.
// The virtualizer only uses this before a row is first measured; a close guess keeps upward
// scrolling from correcting the scroll offset by hundreds of pixels per newly measured row.
const CELL_CHROME_PX = 78 // py-3, header row + mb-2, evidence summary + mt-2, row border
const INPUT_STRIP_PX = 38
const CODE_PADDING_PX = 32
const CODE_LINE_PX = 19.5 // text-[13px] leading-[1.5]
const OUTPUT_SUMMARY_PX = 36 // details mt-2, summary py-1, body pt-1
const OUTPUT_BLOCK_PADDING_PX = 20 // p-2 plus space-y-1
const OUTPUT_LINE_PX = 16 // text-xs
const OUTPUT_BLOCK_MAX_PX = 256 // max-h-64
const OUTPUT_WRAP_CHARS = 120
const FIGURE_PX = 266 // max-h-[16rem] image, borders, space-y-2
const NOTE_PX = 24

const lineCount = (text: string): number => {
  let count = 1
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) count++
  return count
}

const wrappedLineCount = (text: string): number => {
  if (text.length <= OUTPUT_WRAP_CHARS) return lineCount(text)
  let count = 0
  for (const line of text.split('\n'))
    count += Math.max(1, Math.ceil(line.length / OUTPUT_WRAP_CHARS))
  return count
}

const outputText = (output: NotebookOutput): string | undefined => {
  switch (output.type) {
    case 'stream':
    case 'text':
      return output.text.trim() ? output.text : undefined
    case 'error':
      return output.traceback || [output.name, output.message].filter(Boolean).join(': ')
    case 'json':
      return '{\n}'
    case 'display':
      return Object.entries(output.data).find(([mime]) => !mime.startsWith('image/'))?.[1]
  }
}

const textBlockPx = (text: string): number =>
  Math.min(OUTPUT_BLOCK_MAX_PX, OUTPUT_BLOCK_PADDING_PX + wrappedLineCount(text) * OUTPUT_LINE_PX)

const estimates = new WeakMap<NotebookRunRecord, { open: number; closed: number }>()

export const estimateNotebookRunHeight = (
  run: NotebookRunRecord,
  disclosure?: NotebookCellDisclosure
): number => {
  let cached = estimates.get(run)
  if (!cached) {
    const texts = run.outputs.length
      ? run.outputs.map(outputText).filter((text): text is string => Boolean(text))
      : [run.text.stdout, run.text.stderr, run.text.traceback].filter((text) => text.trim())
    const base =
      CELL_CHROME_PX +
      (run.inputFiles?.length ? INPUT_STRIP_PX : 0) +
      CODE_PADDING_PX +
      lineCount(run.script) * CODE_LINE_PX +
      resolveNotebookRunFigures(run).length * FIGURE_PX +
      (run.truncated ? NOTE_PX : 0) +
      (run.status === 'queued' || run.status === 'running' ? NOTE_PX : 0) +
      (texts.length ? OUTPUT_SUMMARY_PX : 0)
    const body = texts.reduce((sum, text) => sum + textBlockPx(text), 0)
    cached = { open: Math.round(base + body), closed: Math.round(base) }
    estimates.set(run, cached)
  }
  return disclosure?.get('output') === false ? cached.closed : cached.open
}
