// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useBrowserFileCommands } from './browser-file-context'
import { BrowserFailure } from './BrowserFailure'
import { BrowserFind } from './BrowserNavigation'
import { useBrowserBranches } from './use-browser-branches'
import { notifyMaintenance } from '@/lib/browser/browser-maintenance'
import { findLimit } from '../../../../shared/browser-command'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s }) }))
afterEach(cleanup)
const url = 'https://example.org/paper'
it('restores the live forward branch after an interrupted navigation and pauses only its owner', () => {
  const { result } = renderHook(() => useBrowserBranches('app', 'file', 'file', ''))
  act(() => result.current.startWeb(url))
  act(() =>
    result.current.handleLoad('web', {
      phase: 'loaded',
      navigationId: 1,
      sourceUrl: url,
      currentUrl: url
    })
  )
  const first = result.current.contexts.web
  act(() => result.current.setActive('file'))
  act(() => result.current.startWeb('https://next.example.org/'))
  expect(result.current.parked?.web).toBe(first)
  act(() => notifyMaintenance('https://next.example.org'))
  expect(result.current.contexts.web).toBe(first)
  expect(result.current.pending).toBe(false)
  act(() => notifyMaintenance('https://example.org'))
  expect(result.current.contexts.web?.paused).toBe(true)
  expect(result.current.contexts.file.paused).toBeFalsy()
})
it('never replays a paused POST when resuming a file branch', () => {
  const { result } = renderHook(() => useBrowserBranches('app', 'file', 'file', ''))
  act(() => result.current.startWeb(url))
  act(() =>
    result.current.handleLoad('web', {
      phase: 'loaded',
      navigationId: 1,
      sourceUrl: url,
      currentUrl: url
    })
  )
  act(() =>
    result.current.update('web', {
      paused: true,
      history: {
        type: 'history',
        guestId: 1,
        index: 0,
        entries: [{ url, title: 'sent', method: 'POST' }]
      }
    })
  )
  act(() => result.current.resume())
  expect(result.current.active).toBe('file')
  expect(result.current.contexts.web).toBeUndefined()
})
it('limits find input before sending a backwards search', () => {
  const onFind = vi.fn()
  render(<BrowserFind onFind={onFind} onClose={vi.fn()} />)
  const field = screen.getByRole('textbox')
  fireEvent.change(field, { target: { value: 'a'.repeat(findLimit + 1) } })
  fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })
  expect(onFind).toHaveBeenCalledExactlyOnceWith('a'.repeat(findLimit), true)
})
it('offers a retry for an unavailable host without exposing an invalid source link', () => {
  const retry = vi.fn()
  render(
    <BrowserFailure
      loadState={{
        phase: 'failed',
        navigationId: 1,
        sourceUrl: url,
        currentUrl: url,
        failure: 'network',
        errorDescription: 'ERR_BROWSER_UNAVAILABLE'
      }}
      retry={retry}
    />
  )
  expect(screen.getByRole('alert').textContent).toContain('Chrome')
  expect(screen.queryByText('Open source in browser')).toBeNull()
  fireEvent.click(screen.getByText('Try again'))
  expect(retry).toHaveBeenCalledOnce()
})

it('retains browser command identity, uses fresh handlers and rejects stale file actions', () => {
  const first = vi.fn(),
    next = vi.fn()
  const make = (
    execute: () => void,
    identityKey = 'first',
    disabled = false
  ): ReturnType<typeof useBrowserFileCommands> => ({
    identityKey,
    close: execute,
    select: execute,
    bindings: { download: { execute, disabled } }
  })
  const { result, rerender } = renderHook(useBrowserFileCommands, { initialProps: make(first) })
  const commands = result.current
  rerender(make(next))
  expect(result.current).toBe(commands)
  commands.bindings.download!.execute(undefined)
  expect(first).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledOnce()
  rerender(make(next, 'first', true))
  expect(result.current.bindings.download?.disabled).toBe(true)
  rerender(make(next, 'other'))
  commands.close()
  commands.select('version')
  commands.bindings.download!.execute(undefined)
  expect(next).toHaveBeenCalledOnce()
})
