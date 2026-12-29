// @vitest-environment jsdom
import { noteText } from '@/components/source-editor/test-helpers'
import { act, cleanup, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { NotebookRunRecord } from '../../../../shared/notebook'
import { isSkippedMutation } from '@/lib/global-observer-skip'
import { NotebookCodeBlock } from './notebook-code'
import {
  NOTEBOOK_VIRTUALIZE_AFTER_RUNS,
  NotebookRunList,
  type NotebookRunListHandle
} from './NotebookRunList'

const ROW_PX = 220

const makeRuns = (count: number): NotebookRunRecord[] =>
  Array.from({ length: count }, (_, i) => ({
    runId: `run-${i}`,
    cellId: `cell-${i}`,
    source: 'agent',
    kernelKind: 'python',
    script: 'x = 1',
    status: 'completed',
    startedAt: i + 1,
    text: { stdout: '', stderr: '', traceback: '', plain: [] },
    outputs: [],
    artifacts: [],
    workingFiles: []
  }))

const Harness = ({ runs }: { runs: NotebookRunRecord[] }): React.JSX.Element => {
  const viewportRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<NotebookRunListHandle>(null)
  return (
    <div data-notebook-viewport="" data-testid="viewport" ref={viewportRef}>
      <NotebookRunList
        runs={runs}
        viewportRef={viewportRef}
        active
        ref={listRef}
        renderRun={(run) => <button type="button">{run.runId}</button>}
      />
    </div>
  )
}

const row = (id: string): HTMLElement | null => document.querySelector(`[data-run-id="${id}"]`)

beforeEach(() => {
  // jsdom has no layout: give the viewport and every measured row a fixed height.
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(ROW_PX)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(ROW_PX)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('NotebookRunList', () => {
  it('renders every row of a short history', () => {
    render(<Harness runs={makeRuns(NOTEBOOK_VIRTUALIZE_AFTER_RUNS)} />)

    expect(document.querySelectorAll('[data-run-id]')).toHaveLength(NOTEBOOK_VIRTUALIZE_AFTER_RUNS)
  })

  it('keeps run rows out of the app-wide DOM observers', () => {
    render(<Harness runs={makeRuns(100)} />)
    const rowChurn = { type: 'childList', target: row('run-0')!.parentElement! }

    expect(isSkippedMutation(rowChurn as unknown as MutationRecord)).toBe(true)
  })

  it('keeps the focused row mounted after it scrolls out of the window', async () => {
    const { getByTestId } = render(<Harness runs={makeRuns(100)} />)
    const viewport = getByTestId('viewport')
    const focused = row('run-0')!.querySelector('button')!
    act(() => focused.focus())

    await act(async () => {
      viewport.scrollTop = ROW_PX * 60
      viewport.dispatchEvent(new Event('scroll'))
    })

    // The window moved on: its old neighbours unmounted, the focused row stayed.
    expect(row('run-1')).toBeNull()
    expect(row('run-0')).not.toBeNull()
    expect(document.activeElement).toBe(focused)
  })
})

describe('NotebookCodeBlock and VisibleSource', () => {
  it('preserves notebook line numbering and the highlighted error line in static fallback', () => {
    const { container } = render(<NotebookCodeBlock code={'first\nsecond'} highlightLine={2} />)
    const numbers = [...container.querySelectorAll('[data-testid="source-line-number"]')]
    expect(numbers.map((number) => number.textContent)).toEqual(['1', '2'])
    expect(numbers[0].parentElement?.className).not.toContain('bg-danger-900')
    expect(numbers[1].parentElement?.className).toContain('bg-danger-900')
  })

  it('mounts a notebook reader only while visible, pins while selected, and keeps the final blank line', async () => {
    let notify: ((visible: boolean) => void) | undefined
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: (entries: unknown[]) => void) {
          notify ??= (visible) => cb([{ isIntersecting: visible }])
        }
        observe = vi.fn()
        disconnect = vi.fn()
        unobserve = vi.fn()
      }
    )
    try {
      const ui = render(<NotebookCodeBlock code={'x\n\n'} highlightLine={1} />)
      expect(ui.queryByRole('textbox')).toBeNull()
      act(() => notify?.(true))
      const source = await ui.findByRole('textbox')
      expect(noteText(source)).toBe('x\n\n')
      expect(source.tabIndex).toBe(-1)
      expect(source.querySelector('.cm-source-error')?.textContent).toBe('x')

      // Pin while a native selection spans the code block even after leaving the viewport.
      const textNode = source.querySelector('.cm-line')?.firstChild
      expect(textNode).toBeTruthy()
      const range = document.createRange()
      range.setStart(textNode!, 0)
      range.setEnd(textNode!, 1)
      const selection = document.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      act(() => notify?.(false))
      expect(ui.queryByRole('textbox')).not.toBeNull()

      // Clearing the selection unmounts the offscreen reader.
      selection.removeAllRanges()
      act(() => {
        document.dispatchEvent(new Event('selectionchange'))
      })
      expect(ui.queryByRole('textbox')).toBeNull()
    } finally {
      document.getSelection()?.removeAllRanges()
      vi.unstubAllGlobals()
    }
  })
})
