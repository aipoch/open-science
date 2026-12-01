import { describe, expect, it } from 'vitest'
import type { NotebookRunRecord } from '../../shared/notebook'
import type { ReplayRunIndex } from '../../shared/replay'
import { listNotebookRuns, projectNotebookRunDetail } from './notebook-history'

const index = (overrides: Partial<ReplayRunIndex> = {}): ReplayRunIndex => ({
  runId: 'run-1',
  cellId: 'cell-1',
  source: 'agent',
  kernelKind: 'python',
  status: 'completed',
  startedAt: 1,
  ...overrides
})

const run = (overrides: Partial<NotebookRunRecord> = {}): NotebookRunRecord => ({
  ...index(),
  script: 'print(1)',
  text: { stdout: 'ok', stderr: '', traceback: '', plain: [] },
  outputs: [{ type: 'display', data: { 'image/png': 'large', 'text/plain': 'plot' } }],
  workingFiles: [],
  ...overrides
})

describe('agent Notebook history projections', () => {
  it('lists only the requested branch as bounded metadata and pages newest first', () => {
    const first = listNotebookRuns(
      'project',
      'session',
      'branch',
      [
        index({ runId: 'old', startedAt: 1, messageBranchId: 'branch' }),
        index({ runId: 'new', startedAt: 2, messageBranchId: 'branch', scriptCharacters: 100 }),
        index({ runId: 'other', startedAt: 3, messageBranchId: 'other' })
      ],
      { limit: 1 }
    )
    expect(first.items.map((item) => item.runId)).toEqual(['new'])
    expect(first.items[0]).not.toHaveProperty('script')
    expect(first.nextCursor).toBeDefined()
    expect(
      listNotebookRuns(
        'project',
        'session',
        'branch',
        [
          index({ runId: 'old', startedAt: 1, messageBranchId: 'branch' }),
          index({ runId: 'new', startedAt: 2, messageBranchId: 'branch' }),
          index({ runId: 'other', startedAt: 3, messageBranchId: 'other' })
        ],
        { limit: 1, cursor: first.nextCursor }
      ).items.map((item) => item.runId)
    ).toEqual(['old'])
  })

  it('bounds code and text while returning image references instead of image payloads', () => {
    const detail = projectNotebookRunDetail(
      'project',
      'session',
      'branch',
      run({
        messageBranchId: 'branch',
        script: 'x'.repeat(20 * 1024),
        text: {
          stdout: 'o'.repeat(40 * 1024),
          stderr: 'e'.repeat(40 * 1024),
          traceback: 't'.repeat(40 * 1024),
          plain: []
        }
      })
    )
    expect(detail?.script.length).toBe(16 * 1024)
    expect(detail?.scriptTruncated).toBe(true)
    expect(detail?.stdout.length).toBe(32 * 1024)
    expect(detail?.textTruncated).toBe(true)
    expect(detail?.outputReferences).toEqual([
      { index: 0, type: 'display', mimeTypes: ['text/plain'], deferredImageTypes: ['image/png'] }
    ])
  })

  it('rejects a detail read from another branch', () => {
    expect(
      projectNotebookRunDetail('project', 'session', 'branch', run({ messageBranchId: 'other' }))
    ).toBeUndefined()
  })
})
