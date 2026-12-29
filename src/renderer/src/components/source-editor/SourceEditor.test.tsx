// @vitest-environment jsdom
import { EditorState } from '@codemirror/state'
import { copyComparison, type ComparisonRow } from './comparison'
import { undoDepth, undo, redo } from '@codemirror/commands'
import { loadLanguage } from './languages'
import * as languageLoader from './languages'
import { language as activeLanguage } from '@codemirror/language'
import { readerLanguage, sourceLanguage, supportsDiagnostics } from './source-language'
import { noteView, changeNote } from './test-helpers'
import { act, createRef } from 'react'
import { render, cleanup, fireEvent } from '@testing-library/react'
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

it('keeps read-only code focusable and reveals an absolute error line without replacing selection', () => {
  const ref = createRef<SourceEditorHandle>()
  const ui = render(
    <SourceEditor
      ref={ref}
      documentId="reader"
      value={'alpha\nbeta'}
      firstLine={81}
      readOnly
      errorLine={82}
    />
  )
  const input = ui.getByRole('textbox')
  expect(input.tabIndex).toBe(0)
  expect(ui.container.querySelector('.cm-source-error')?.textContent).toBe('beta')
  act(() => ref.current!.revealLine(82))
  expect(ref.current!.getSelection().from).toBe(0)
  expect(document.activeElement).not.toBe(input)
  act(() => ref.current!.replaceRange(0, 1, 'x'))
  expect(noteView(input).state.doc.toString()).toBe('alpha\nbeta')
})
it('diagnoses incomplete JSON only on an editable complete draft and clears stale errors on language changes', async () => {
  const doc = (language: 'json' | 'text'): React.JSX.Element => (
    <SourceEditor
      documentId="form"
      language={language}
      diagnostics
      value='{"x":}'
      onChange={() => true}
    />
  )
  const ui = render(doc('json'))
  await vi.waitFor(
    () =>
      expect(ui.container.querySelector('.cm-lintRange-error,.cm-lintPoint-error')).toBeTruthy(),
    { timeout: 5000 }
  )
  expect(ui.container.querySelector('.cm-gutter-lint')).toBeNull()
  ui.rerender(doc('text'))
  expect(ui.container.querySelector('.cm-lintRange-error,.cm-lintPoint-error')).toBeNull()
})

it('scopes navigation and replacement to the active model, using absolute line numbers', () => {
  const ui = render(
    <SourceEditor
      documentId="page"
      value={'one\ntwo\nthree'}
      readOnly
      firstLine={2001}
      navigation="page"
    />
  )
  const view = noteView(ui.getByRole('textbox'))
  fireEvent.click(ui.getByRole('button', { name: 'Find on this page' }))
  const search = ui.getByRole('textbox', { name: 'Find on this page' })
  fireEvent.change(search, { target: { value: 'two' } })
  fireEvent.keyDown(search, { key: 'Enter' })
  expect(view.state.selection.main.from).toBe(4)
  expect(ui.container.querySelector('.cm-searchMatch-selected')?.textContent).toBe('two')
  expect(ui.container.querySelector('.cm-announced')?.textContent).toContain('Line 2002')
  expect(ui.queryByRole('button', { name: 'Replace' })).toBeNull()
  const line = ui.getByRole('spinbutton')
  fireEvent.change(line, { target: { value: '2003' } })
  fireEvent.keyDown(line, { key: 'Enter' })
  expect(view.state.selection.main.from).toBe(8)
  expect(ui.container.querySelector('.cm-searchMatch')).toBeNull()
  expect(document.activeElement).toBe(view.contentDOM)
})
it('maps all managed extensions without granting access to additional files', async () => {
  const names =
    'md markdown txt json yaml yml toml ini cfg conf xml js jsx ts tsx py r sql css sh bash zsh'.split(
      ' '
    )
  expect(names.map((n) => sourceLanguage('example.' + n.toUpperCase()))).toEqual(
    'markdown markdown text json yaml yaml toml properties text text xml javascript jsx typescript tsx python r sql css shell shell shell'.split(
      ' '
    )
  )
  for (const language of new Set([
    ...names.map(sourceLanguage),
    'skill',
    'powershell',
    'tex',
    'html'
  ] as const)) {
    expect(await loadLanguage(language)).toBeTruthy()
  }
  expect(names.filter((n) => supportsDiagnostics(sourceLanguage(n)))).toEqual([
    'json',
    'js',
    'jsx',
    'ts',
    'tsx',
    'py'
  ])
})
it('clears diagnostics after a correction and restores them after undo, without changing history on lock', async () => {
  const doc = (readOnly: boolean): React.JSX.Element => (
    <SourceEditor
      documentId="script"
      value="def ("
      language="python"
      readOnly={readOnly}
      diagnostics
      onChange={() => true}
    />
  )
  const ui = render(doc(false))
  const view = noteView(ui.getByRole('textbox'))
  const count = (): number =>
    ui.container.querySelectorAll('.cm-lintRange-error,.cm-lintPoint-error').length
  await vi.waitFor(() => expect(count()).toBeGreaterThan(0), { timeout: 4000 })
  act(() => changeNote(view.contentDOM, 'print("😀")'))
  expect(count()).toBe(0)
  ui.rerender(doc(true))
  expect(undoDepth(view.state)).toBe(1)
  ui.rerender(doc(false))
  act(() => {
    undo(view)
  })
  await vi.waitFor(() => expect(count()).toBeGreaterThan(0), { timeout: 4000 })
  act(() => {
    redo(view)
  })
  expect(count()).toBe(0)
})

it('refuses edits, paste, drop and history commands in a reader', () => {
  const importText = vi.fn()
  const ui = render(
    <SourceEditor documentId="read-only" value="original" readOnly onPasteText={importText} />
  )
  const input = ui.getByRole('textbox')
  const view = noteView(input)
  act(() => view.dispatch({ changes: { from: 0, to: 8, insert: 'external write' } }))
  fireEvent.paste(input, { clipboardData: { getData: () => 'paste' } })
  fireEvent.drop(input, { dataTransfer: { getData: () => 'drop' } })
  expect(importText).not.toHaveBeenCalled()
  expect(undo(view)).toBe(false)
  expect(redo(view)).toBe(false)
  expect(view.state.doc.toString()).toBe('original')
})

it('preserves the highlight byte budget even for multibyte input', () => {
  const boundary = '中'.repeat(87381) + 'a'
  expect(readerLanguage('notes.py', boundary)).toBe('python')
  expect(readerLanguage('notes.py', boundary + 'b')).toBe('text')
})

it('ignores a grammar load that finishes after the document switches languages', async () => {
  const grammar = await loadLanguage('json')
  let finish!: (value: typeof grammar) => void
  const pending = new Promise<typeof grammar>((resolve) => {
    finish = resolve
  })
  const spy = vi.spyOn(languageLoader, 'loadLanguage').mockReturnValueOnce(pending)
  try {
    const ui = render(
      <SourceEditor documentId="same" language="json" value="{" onChange={() => true} diagnostics />
    )
    ui.rerender(
      <SourceEditor documentId="same" language="text" value="{" onChange={() => true} diagnostics />
    )
    await act(async () => {
      finish(grammar)
      await pending
    })
    const view = noteView(ui.getByRole('textbox'))
    expect(view.state.facet(activeLanguage)).toBeNull()
    expect(view.state.doc.toString()).toBe('{')
  } finally {
    spy.mockRestore()
  }
})

it('copies only selected characters at EOF and restores original endings for complete comparisons', () => {
  const rows: ComparisonRow[] = [
    { text: 'old', ending: '\r\n', kind: 'removed', spans: [] },
    { text: '', ending: '\r', kind: 'added', spans: [] },
    { text: 'new', ending: '\r\n', kind: 'added', spans: [] }
  ]
  const copy = (anchor: number, head: number): string =>
    copyComparison(EditorState.create({ doc: 'old\n\nnew', selection: { anchor, head } }), rows)
  expect(copy(6, 8)).toBe('ew')
  expect(copy(8, 5)).toBe('new')
  expect(copy(8, 2)).toBe('d\r\n\rnew')
  expect(copy(0, 4)).toBe('old\r\n')
  expect(copy(8, 0)).toBe('old\r\n\rnew\r\n')
})
