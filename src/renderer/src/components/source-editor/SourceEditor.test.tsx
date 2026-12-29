// @vitest-environment jsdom
import { EditorState } from '@codemirror/state'
import { copyComparison, type ComparisonRow } from './comparison'
import { undoDepth, undo, redo } from '@codemirror/commands'
import { loadLanguage } from './languages'
import * as languageLoader from './languages'
import { language as activeLanguage } from '@codemirror/language'
import {
  diffHighlightLanguage,
  readerLanguage,
  sourceLanguage,
  supportsDiagnostics
} from './source-language'
import { sourceDocument } from './source-document'
import { sourceTokenRanges } from './source-tokens'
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

it('keeps read-only code focusable, marks an absolute error line, and blocks edits', () => {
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

it('supports editable Replace, Previous/Next match, No matches found, Escape, and out-of-range line guards in SourceNavigation', () => {
  let value = 'foo bar foo\nbaz'
  const onChange = vi.fn((next: string) => {
    value = next
    return true
  })
  const ui = render(
    <SourceEditor
      documentId="nav-edit"
      value={value}
      navigation="document"
      firstLine={1}
      onChange={onChange}
    />
  )
  const view = noteView(ui.getByRole('textbox'))
  fireEvent.click(ui.getByRole('button', { name: 'Find in document' }))
  const search = ui.getByRole('textbox', { name: 'Find in document' })
  const replaceInput = ui.getByRole('textbox', { name: 'Replacement value' })

  // Next and Previous navigate between matches.
  fireEvent.change(search, { target: { value: 'foo' } })
  fireEvent.click(ui.getByRole('button', { name: 'Next match' }))
  expect(view.state.selection.main.from).toBe(0)
  fireEvent.click(ui.getByRole('button', { name: 'Next match' }))
  expect(view.state.selection.main.from).toBe(8)
  fireEvent.click(ui.getByRole('button', { name: 'Previous match' }))
  expect(view.state.selection.main.from).toBe(0)

  // Replace updates the selected match.
  fireEvent.change(replaceInput, { target: { value: 'qux' } })
  fireEvent.click(ui.getByRole('button', { name: 'Replace' }))
  expect(value).toBe('qux bar foo\nbaz')

  // Missing query reports "No matches found".
  fireEvent.change(search, { target: { value: 'missing-token' } })
  fireEvent.click(ui.getByRole('button', { name: 'Next match' }))
  expect(ui.getByRole('status').textContent).toBe('No matches found')

  // Out-of-range line number keeps the toolbar open instead of jumping.
  const line = ui.getByRole('spinbutton', { name: 'Go to line' }) as HTMLInputElement
  fireEvent.change(line, { target: { value: '999' } })
  fireEvent.keyDown(line, { key: 'Enter' })
  expect(ui.queryByRole('textbox', { name: 'Find in document' })).not.toBeNull()

  // Escape closes the toolbar and returns focus to the editor.
  fireEvent.keyDown(search, { key: 'Escape' })
  expect(ui.queryByRole('textbox', { name: 'Find in document' })).toBeNull()
  expect(document.activeElement).toBe(view.contentDOM)
})

it('rejects misaligned, cross-line, truncated, and non-hex injection tokens', () => {
  expect(
    sourceTokenRanges('alpha\nbeta', [[{ content: 'wrong', color: '#112233', offset: 0 }]])
  ).toEqual([])
  expect(
    sourceTokenRanges('alpha\nbeta', [[{ content: 'alpha\nbeta', color: '#112233', offset: 0 }]])
  ).toEqual([])
  expect(
    sourceTokenRanges('alpha\nbeta', [[{ content: 'alpha', color: '#112233', offset: 0 }]])
  ).toEqual([])

  const ui = render(
    <SourceEditor
      documentId="token-sanitize"
      value="safe unsafe invalid"
      readOnly
      tokens={[
        { from: 0, to: 4, color: '#112233', darkColor: '#aabbcc' },
        { from: 5, to: 11, color: 'red;background:url(evil)', darkColor: '#ffffff;position:fixed' },
        { from: 12, to: 19, color: '#1122334' }
      ]}
    />
  )
  const painted = ui.container.querySelectorAll<HTMLElement>('.cm-source-token')
  expect(painted).toHaveLength(1)
  expect(painted[0].textContent).toBe('safe')
  expect(painted[0].style.getPropertyValue('--shiki-dark')).toBe('#aabbcc')
})

it('suppresses diagnostics during IME composition, refreshes on compositionend, and jumps with F8', async () => {
  vi.useFakeTimers()
  try {
    const ui = render(
      <SourceEditor
        documentId="ime-diag"
        language="json"
        diagnostics
        value='{"a": }'
        onChange={() => true}
      />
    )
    const input = ui.getByRole('textbox')
    const view = noteView(input)
    // Wait for lazy grammar + diagnostics extensions to finish loading.
    await vi.waitFor(
      async () => {
        await act(async () => {
          vi.advanceTimersByTime(800)
          await Promise.resolve()
        })
        expect(ui.container.querySelector('.cm-lintRange-error,.cm-lintPoint-error')).toBeTruthy()
      },
      { timeout: 5000 }
    )

    // While composing, diagnostics are suppressed on edit.
    const composing = vi.spyOn(view, 'composing', 'get').mockReturnValue(true)
    act(() => changeNote(input, '{"a": , "b": }'))
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    expect(ui.container.querySelector('.cm-lintRange-error,.cm-lintPoint-error')).toBeNull()

    // Ending composition triggers a refresh and F8 jumps to the error range.
    composing.mockReturnValue(false)
    fireEvent.compositionEnd(input)
    await act(async () => {
      vi.advanceTimersByTime(800)
    })
    expect(ui.container.querySelector('.cm-lintRange-error,.cm-lintPoint-error')).toBeTruthy()

    act(() => view.dispatch({ selection: { anchor: 0 } }))
    fireEvent.keyDown(input, { key: 'F8' })
    expect(view.state.selection.main.from).toBeGreaterThan(0)
    composing.mockRestore()
  } finally {
    vi.useRealTimers()
  }
})

it('resolves visible source documents and unregisters readers that opt out', () => {
  const readers = (enabled: boolean): React.JSX.Element => (
    <>
      <div hidden>
        <SourceEditor documentId="hidden" readOnly sourceDocument value="first" />
      </div>
      <SourceEditor documentId="visible" readOnly sourceDocument={enabled} value="second" />
    </>
  )
  const ui = render(readers(true))
  expect(sourceDocument(ui.container)?.text).toBe('second')
  const editor = ui.getByRole('textbox')
  ui.rerender(readers(false))
  expect(editor.hasAttribute('data-source-document')).toBe(false)
  expect(sourceDocument(ui.container)).toBeUndefined()
  ui.rerender(readers(true))
  expect(editor.hasAttribute('data-source-document')).toBe(true)
  ui.unmount()
  expect(editor.hasAttribute('data-source-document')).toBe(false)
})

it('shares one window-find subscription across readers and resets on last unmount', () => {
  let onShow: (() => void) | undefined
  let onHide: (() => void) | undefined
  const offShow = vi.fn()
  const offHide = vi.fn()
  const onShowWindowFind = vi.fn((cb: () => void) => {
    onShow = cb
    return offShow
  })
  const onHideWindowFind = vi.fn((cb: () => void) => {
    onHide = cb
    return offHide
  })
  const originalApi = window.api
  window.api = {
    window: { onShowWindowFind, onHideWindowFind }
  } as unknown as Window['api']
  try {
    const first = render(<SourceEditor documentId="find-1" value="alpha" readOnly />)
    const second = render(<SourceEditor documentId="find-2" value="beta" readOnly />)
    expect(onShowWindowFind).toHaveBeenCalledTimes(1)
    expect(onHideWindowFind).toHaveBeenCalledTimes(1)

    act(() => onShow?.())
    expect(first.container.querySelector('pre')?.textContent).toBe('alpha')
    expect(second.container.querySelector('pre')?.textContent).toBe('beta')

    // Unmounting one reader keeps the shared subscription active.
    first.unmount()
    expect(offShow).not.toHaveBeenCalled()

    // Unmounting the last reader unsubscribes and resets finding for future mounts.
    second.unmount()
    expect(offShow).toHaveBeenCalledTimes(1)
    expect(offHide).toHaveBeenCalledTimes(1)

    const third = render(<SourceEditor documentId="find-3" value="gamma" readOnly />)
    expect(third.container.querySelector('pre')).toBeNull()
    expect(onShowWindowFind).toHaveBeenCalledTimes(2)
    act(() => onHide?.())
    third.unmount()
  } finally {
    window.api = originalApi
  }
})

it('resolves diff highlight extensions safely across dotfiles, directories, and plain text', () => {
  expect(sourceLanguage('dir.py/README')).toBe('text')
  expect(sourceLanguage('dir.v1/app.ts')).toBe('typescript')
  expect(diffHighlightLanguage('dir.py/Makefile')).toBeUndefined()
  expect(diffHighlightLanguage('notes.txt')).toBeUndefined()
  expect(diffHighlightLanguage('data.csv')).toBeUndefined()
  expect(diffHighlightLanguage('app.log')).toBeUndefined()
  expect(diffHighlightLanguage('.gitignore')).toBeUndefined()
  expect(diffHighlightLanguage('src/index.tsx')).toBe('tsx')
})
