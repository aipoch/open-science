// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MarkdownDraft } from './MarkdownDraft'
import { SourceSurface } from './SourceSurface'

const loaderState = vi.hoisted(() => ({
  preload: vi.fn()
}))

vi.mock('./source-loader', () => ({
  get loaded() {
    return undefined
  },
  preloadSourceEditor: (...args: unknown[]) => loaderState.preload(...args)
}))

beforeEach(() => {
  loaderState.preload.mockReset()
  loaderState.preload.mockRejectedValue(new Error('chunk unavailable'))
})

afterEach(cleanup)

it('restores the last accepted value and selection when a fallback edit is rejected', async () => {
  const onChange = vi.fn(() => false)
  const ui = render(
    <SourceSurface
      documentId="fallback"
      value="alpha"
      onChange={onChange}
      contentAttributes={{ 'aria-label': 'Source' }}
    />
  )
  const input = (await ui.findByRole('textbox', { name: 'Source' })) as HTMLTextAreaElement
  input.setSelectionRange(1, 3)
  fireEvent.select(input)
  fireEvent.change(input, { target: { value: 'aXpha', selectionStart: 2, selectionEnd: 2 } })

  expect(onChange).toHaveBeenCalledWith('aXpha', { from: 2, to: 2 }, { from: 1, to: 3 })
  expect(input.value).toBe('alpha')
  expect(input.selectionStart).toBe(1)
  expect(input.selectionEnd).toBe(3)
})

it('recovers and mounts SourceEditor when Retry succeeds after an initial chunk failure', async () => {
  const { SourceEditor } = await import('./SourceEditor')
  loaderState.preload
    .mockRejectedValueOnce(new Error('chunk unavailable'))
    .mockResolvedValueOnce(SourceEditor)

  const ui = render(
    <SourceSurface
      documentId="retry-recovery"
      value="alpha"
      onChange={() => true}
      contentAttributes={{ 'aria-label': 'Source' }}
    />
  )
  const retry = await ui.findByRole('button', { name: 'Retry' })
  fireEvent.click(retry)
  await waitFor(() => expect(ui.container.querySelector('.cm-content')).not.toBeNull())
  expect(ui.queryByRole('button', { name: 'Retry' })).toBeNull()
})

it('routes full-selection paste and file drops through the degraded Textarea fallback', async () => {
  const apply = vi.fn()
  const onPasteText = vi.fn(() => ({ apply, revert: vi.fn() }))
  const onFileDrop = vi.fn()
  const ui = render(
    <SourceSurface
      documentId="fallback-paste-drop"
      value="alpha"
      onChange={() => true}
      onPasteText={onPasteText}
      onFileDrop={onFileDrop}
      contentAttributes={{ 'aria-label': 'Source' }}
    />
  )
  const input = (await ui.findByRole('textbox', { name: 'Source' })) as HTMLTextAreaElement
  input.setSelectionRange(0, 5)
  fireEvent.paste(input, {
    clipboardData: { getData: () => '---\nname: pasted\n---\nbody' }
  })
  expect(onPasteText).toHaveBeenCalledWith('---\nname: pasted\n---\nbody', { from: 0, to: 5 })
  expect(apply).toHaveBeenCalledWith('---\nname: pasted\n---\nbody')

  const file = new File(['dropped'], 'SKILL.md', { type: 'text/markdown' })
  fireEvent.drop(input, { dataTransfer: { files: [file] } })
  expect(onFileDrop).toHaveBeenCalledWith(file)

  // Read-only fallback blocks both paste-import and file drop.
  onPasteText.mockClear()
  onFileDrop.mockClear()
  ui.rerender(
    <SourceSurface
      documentId="fallback-paste-drop"
      value="alpha"
      readOnly
      onChange={() => true}
      onPasteText={onPasteText}
      onFileDrop={onFileDrop}
      contentAttributes={{ 'aria-label': 'Source' }}
    />
  )
  fireEvent.paste(input, { clipboardData: { getData: () => 'ignored' } })
  fireEvent.drop(input, { dataTransfer: { files: [file] } })
  expect(onPasteText).not.toHaveBeenCalled()
  expect(onFileDrop).not.toHaveBeenCalled()
})

it('falls back from MarkdownDraft Preview to Source when PreviewBoundary catches a render error', async () => {
  const { SourceEditor } = await import('./SourceEditor')
  loaderState.preload.mockResolvedValue(SourceEditor)
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  const CrashingPreview = (): React.JSX.Element => {
    throw new Error('broken markdown preview')
  }
  try {
    const ui = render(
      <MarkdownDraft
        documentId="draft-crash"
        language="markdown"
        value="# Safe source"
        onChange={() => true}
        previewBody={<CrashingPreview />}
        contentAttributes={{ 'aria-label': 'Draft' }}
      />
    )
    await waitFor(() => expect(ui.container.querySelector('.cm-content')).not.toBeNull())
    fireEvent.click(ui.getByRole('button', { name: 'Preview' }))
    await waitFor(() =>
      expect(ui.getByRole('button', { name: 'Source' }).getAttribute('aria-pressed')).toBe('true')
    )
    expect(ui.container.querySelector('.cm-content')).not.toBeNull()
  } finally {
    consoleError.mockRestore()
  }
})
