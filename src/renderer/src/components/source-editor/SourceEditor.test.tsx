// @vitest-environment jsdom
import { act, createRef } from 'react'
import { render, cleanup } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SourceEditor, type SourceEditorHandle } from './SourceEditor'

afterEach(cleanup)

it('keeps local history on parent echoes, isolates documents and rejects edits atomically', () => {
  const ref = createRef<SourceEditorHandle>()
  const onChange = vi.fn((value: string) => value !== 'bad')
  const editor = (value: string, documentId = 'a', readOnly = false): React.JSX.Element => (
    <SourceEditor
      ref={ref}
      documentId={documentId}
      value={value}
      onChange={onChange}
      readOnly={readOnly}
      firstLine={12}
      contentAttributes={{ 'aria-label': 'Source' }}
    />
  )
  const ui = render(editor('one\ntwo'))
  const api = (): SourceEditorHandle => ref.current!
  expect(ui.getByRole('textbox', { name: 'Source' })).toBeTruthy()
  expect(ui.getByText('13')).toBeTruthy()
  act(() => api().goToLine(13))
  expect(api().getSelection().from).toBe(4)
  act(() => api().replaceRange(4, 7, 'three'))
  ui.rerender(editor('one\nthree'))
  act(() => api().undo())
  expect(onChange.mock.lastCall?.[0]).toBe('one\ntwo')
  act(() => api().redo())
  expect(onChange.mock.lastCall?.[0]).toBe('one\nthree')
  act(() => api().replaceRange(0, 9, 'bad'))
  expect(ui.getByText('three')).toBeTruthy()
  ui.rerender(editor('other', 'b', true))
  onChange.mockClear()
  act(() => api().replaceRange(0, 5, 'blocked'))
  ui.rerender(editor('other', 'b'))
  act(() => api().undo())
  expect(onChange).not.toHaveBeenCalled()
  expect(ui.getByText('other')).toBeTruthy()
})
