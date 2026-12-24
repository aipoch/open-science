// @vitest-environment jsdom
import { createRef } from 'react'
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react'
import { it, expect, vi, afterEach } from 'vitest'
import { HostedBrowser, type HostedControls } from './HostedBrowser'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s }) }))
const sockets: Socket[] = []
class Socket {
  static OPEN = 1
  readyState = 1
  sent: string[] = []
  onopen?: () => void
  onmessage?: (e: { data: string }) => void
  onclose?: (e: { code: number }) => void
  constructor() {
    sockets.push(this)
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data).type)
  }
  close(): void {
    this.readyState = 3
    this.onclose?.({ code: 1006 })
  }
  event(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) })
  }
}

function mount(): {
  socket: Socket
  controls: React.RefObject<HostedControls | null>
  onBrowserEvent: ReturnType<typeof vi.fn>
  onState: ReturnType<typeof vi.fn>
} {
  vi.stubGlobal('WebSocket', Socket)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn()
      disconnect = vi.fn()
    }
  )
  const controls = createRef<HostedControls>()
  const onBrowserEvent = vi.fn()
  const onState = vi.fn()
  render(
    <HostedBrowser
      title="Paper"
      controls={controls}
      sourceUrl="https://example.test/"
      onState={onState}
      onBrowserEvent={onBrowserEvent}
    />
  )
  const socket = sockets[0]
  act(() => socket.onopen!())
  return { socket, controls, onBrowserEvent, onState }
}
afterEach(() => {
  cleanup()
  sockets.length = 0
  localStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('reattaches and retries after a network failure followed by a transport loss', () => {
  vi.useFakeTimers()
  const { socket, controls } = mount()
  act(() => {
    socket.event({ type: 'error', reason: 'navigation' })
    socket.close()
    controls.current!.reload()
    vi.advanceTimersByTime(251)
  })
  expect(sockets).toHaveLength(2)
  act(() => sockets[1].onopen!())
  expect(sockets[1].sent).toEqual(['attach', 'reload'])
})
it('keeps both completed downloads until each has been decided', () => {
  localStorage.setItem('open-science-browser-library-v1', JSON.stringify({ download: 'ask' }))
  const { socket, onBrowserEvent } = mount()
  act(() => {
    for (const name of ['A.csv', 'B.csv']) {
      const id = crypto.randomUUID()
      socket.event({ type: 'download', id, name })
      socket.event({ type: 'chunk', id, data: 'YQ==' })
      socket.event({ type: 'complete', id })
    }
  })
  expect(screen.getByText('A.csv')).toBeTruthy()
  fireEvent.click(screen.getByText('Cancel'))
  expect(screen.getByText('B.csv')).toBeTruthy()
  expect(onBrowserEvent).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Cancel'))
  expect(onBrowserEvent).toHaveBeenCalledExactlyOnceWith({ type: 'download-ended', guestId: 0 })
})

it('rejects an out-of-range host history before forwarding it to the workbench', () => {
  const { socket, onState, onBrowserEvent } = mount()
  act(() =>
    socket.event({
      type: 'history',
      entries: [{ id: '1', url: 'https://example.test/', title: 'ok' }],
      index: 1,
      failed: false
    })
  )
  expect(onBrowserEvent).not.toHaveBeenCalled()
  expect(onState).toHaveBeenCalledWith(
    expect.objectContaining({ phase: 'failed', failure: 'process-gone' })
  )
})
