// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { language } from '@codemirror/language'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { preloadSourceEditor } from '@/components/source-editor/source-loader'
import { noteView } from '@/components/source-editor/test-helpers'
import { ComputeCellPreview } from './ComputeCellPreview'

beforeAll(async () => {
  await preloadSourceEditor()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function observeCell(): () => void {
  let show!: () => void
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
        show = () => notify([{ isIntersecting: true }])
      }
      observe = vi.fn()
      disconnect = vi.fn()
      unobserve = vi.fn()
    }
  )
  return () => show()
}

it('keeps the visible R reader and its scroll position when the parent receives metrics', async () => {
  const show = observeCell()
  const code = 'values <- c(19, 23)'
  const ui = render(<ComputeCellPreview code={code} kind="r" truncated={false} />)
  act(show)
  const editor = await ui.findByRole('textbox', { name: 'Last cell' })
  const view = noteView(editor)
  await waitFor(() => expect(view.state.facet(language)).toBeTruthy())
  expect(view.state.doc.toString()).toBe(code)
  expect(ui.queryByRole('region')).toBeNull()
  view.scrollDOM.scrollTop = 80
  ui.rerender(<ComputeCellPreview code={code} kind="r" truncated={false} />)
  expect(ui.getByRole('textbox')).toBe(editor)
  expect(view.scrollDOM.scrollTop).toBe(80)
})

it.each(['x'.repeat(8001), 'x\n'.repeat(201)])(
  'keeps oversized cells as plain text before and after they become visible',
  async (code) => {
    const show = observeCell()
    const ui = render(<ComputeCellPreview code={code} kind="python" truncated />)
    const fallback = ui.getByRole('region').querySelector('code')!
    expect(fallback.textContent).toBe(code)
    expect(fallback.childElementCount).toBe(0)
    expect(ui.container.textContent).toContain('Preview limited to the first 32,000 characters.')
    await act(async () => show())
    const view = noteView(ui.getByRole('textbox'))
    expect(view.state.doc.toString()).toBe(code)
    expect(view.state.facet(language)).toBeNull()
  }
)
