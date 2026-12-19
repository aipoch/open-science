// @vitest-environment jsdom
import { undoDepth, undo, redo } from '@codemirror/commands'
import { noteView } from './test-helpers'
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
  const view = (): ReturnType<typeof noteView> => noteView(ui.getByRole('textbox'))
  const api = (): SourceEditorHandle => ref.current!
  expect(ui.getByRole('textbox', { name: 'Source' })).toBeTruthy()
  expect(ui.getByText('13')).toBeTruthy()
  act(() => api().selectRange({ from: 4, to: 7 }))
  expect(api().getSelection().from).toBe(4)
  act(() => api().replaceRange(4, 7, 'three'))
  ui.rerender(editor('one\nthree'))
  act(() => {
    undo(view())
  })
  expect(onChange.mock.lastCall?.[0]).toBe('one\ntwo')
  act(() => {
    redo(view())
  })
  expect(onChange.mock.lastCall?.[0]).toBe('one\nthree')
  act(() => api().replaceRange(0, 9, 'bad'))
  expect(ui.getByText('three')).toBeTruthy()
  ui.rerender(editor('other', 'b', true))
  onChange.mockClear()
  act(() => api().replaceRange(0, 5, 'blocked'))
  ui.rerender(editor('other', 'b'))
  act(() => {
    undo(view())
  })
  expect(onChange).not.toHaveBeenCalled()
  expect(ui.getByText('other')).toBeTruthy()
})

it('does not serialize an accepted transaction again on echo and resets on external replacement', () => {
  const ref = createRef<SourceEditorHandle>()
  const editor = (value: string): React.JSX.Element => (
    <SourceEditor documentId="one" ref={ref} value={value} onChange={() => true} />
  )
  const ui = render(editor('a\r\nb'))
  const view = noteView(ui.getByRole('textbox'))
  act(() => ref.current!.replaceRange(2, 3, 'c'))
  const stringify = vi.spyOn(view.state.doc, 'toString')
  ui.rerender(editor('a\nc'))
  expect(stringify).not.toHaveBeenCalled()
  stringify.mockRestore()
  expect(undoDepth(view.state)).toBe(1)
  ui.rerender(editor('other'))
  expect(undoDepth(view.state)).toBe(0)
})
