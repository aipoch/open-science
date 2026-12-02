import { describe, expect, it } from 'vitest'

import type { NotebookRunRecord } from '../../../../shared/notebook'
import { estimateNotebookRunHeight, type NotebookCellDisclosure } from './notebook-run-height'

const makeRun = (overrides: Partial<NotebookRunRecord> = {}): NotebookRunRecord => ({
  runId: 'r1',
  cellId: 'c1',
  source: 'agent',
  kernelKind: 'python',
  script: 'x = 1',
  status: 'completed',
  startedAt: 0,
  text: { stdout: '', stderr: '', traceback: '', plain: [] },
  outputs: [],
  artifacts: [],
  workingFiles: [],
  ...overrides
})

const lines = (count: number): string => Array.from({ length: count }, () => 'a').join('\n')
const stdout = (text: string): Partial<NotebookRunRecord> => ({
  outputs: [{ type: 'stream', name: 'stdout', text }]
})

// Assert relations, not pixels: the constants mirror Tailwind classes and change with the design.
describe('estimateNotebookRunHeight', () => {
  it('grows with script lines, text output and figures', () => {
    const bare = estimateNotebookRunHeight(makeRun())
    const forty = estimateNotebookRunHeight(makeRun({ script: lines(41) }))
    const eighty = estimateNotebookRunHeight(makeRun({ script: lines(81) }))
    const withText = estimateNotebookRunHeight(makeRun(stdout('line\n'.repeat(5))))
    const withFigure = estimateNotebookRunHeight(
      makeRun({ outputs: [{ type: 'display', data: { 'image/png': 'iVBORw0KGgo=' } }] })
    )

    expect(forty).toBeGreaterThan(bare)
    expect(eighty - forty).toBeCloseTo(forty - bare, 5)
    expect(withText).toBeGreaterThan(bare)
    expect(withFigure).toBeGreaterThan(withText)
  })

  it('caps a long text block at its scroll height and drops it when the output is collapsed', () => {
    const long = makeRun(stdout('line\n'.repeat(500)))
    const longer = makeRun(stdout('line\n'.repeat(1000)))
    const short = makeRun(stdout('line\n'.repeat(5)))
    const collapsed: NotebookCellDisclosure = new Map([['output', false]])

    expect(estimateNotebookRunHeight(longer)).toBe(estimateNotebookRunHeight(long))
    expect(estimateNotebookRunHeight(long, collapsed)).toBeLessThan(
      estimateNotebookRunHeight(short)
    )
    expect(estimateNotebookRunHeight(long, collapsed)).toBe(
      estimateNotebookRunHeight(short, collapsed)
    )
  })
})
