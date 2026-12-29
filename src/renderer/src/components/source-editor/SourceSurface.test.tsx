// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SourceSurface } from './SourceSurface'

vi.mock('./source-loader', () => ({
  loaded: undefined,
  preloadSourceEditor: vi.fn(() => Promise.reject(new Error('chunk unavailable')))
}))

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

it('shows a retry action after the lazy editor fails', async () => {
  const ui = render(
    <SourceSurface
      documentId="fallback"
      value="alpha"
      onChange={() => true}
      contentAttributes={{ 'aria-label': 'Source' }}
    />
  )
  await waitFor(() => expect(ui.getByRole('button', { name: 'Retry' })).toBeTruthy())
})
