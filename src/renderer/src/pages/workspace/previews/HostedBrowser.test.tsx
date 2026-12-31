// @vitest-environment jsdom
import { createRef } from 'react'
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react'
import { it, expect, vi, afterEach } from 'vitest'
import { HostedBrowser, type HostedControls } from '@/components/browser/HostedBrowser'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s }) }))
const sockets: Socket[] = []
class Socket {
  static OPEN = 1
  readyState = 1
  messages: { type: string }[] = []
  onopen?: () => void
  onmessage?: (e: { data: string }) => void
  onclose?: (e: { code: number }) => void
  constructor() {
    sockets.push(this)
  }
  send(data: string): void {
    this.messages.push(JSON.parse(data))
  }
  close(): void {
    this.readyState = 3
    this.onclose?.({ code: 1006 })
  }
  event(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) })
  }
}

function mount(zoom = 100): {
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
      zoom={zoom}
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
  expect(sockets[1].messages.map((m) => m.type)).toEqual(['attach', 'reload'])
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

it('maps input and context menus through the capped hosted viewport', () => {
  const { socket, onBrowserEvent } = mount(50)
  const node = document.querySelector('canvas')!
  Object.defineProperties(node, { clientWidth: { value: 2560 }, clientHeight: { value: 1200 } })
  node.getBoundingClientRect = () => new DOMRect(20, 30, 2560, 1200)
  fireEvent.mouseDown(node, { clientX: 2120, clientY: 630 })
  expect(socket.messages.at(-1)).toMatchObject({ x: 3360, y: 1200 })
  expect(document.querySelector('textarea')!.style.left).toBe('2100px')
  act(() => socket.event({ type: 'page-menu', x: 3360, y: 1200 }))
  expect(onBrowserEvent).toHaveBeenCalledWith(expect.objectContaining({ x: 2100, y: 600 }))
})

it('ignores blank searches and clears failed results when closing Find', () => {
  const { socket, controls } = mount()
  act(() => controls.current!.find())
  const find = (): HTMLElement => screen.getByRole('textbox', { name: 'Find' })
  fireEvent.keyDown(find(), { key: 'Enter' })
  expect(socket.messages.map((m) => m.type)).not.toContain('find')
  fireEvent.change(find(), { target: { value: 'missing' } })
  fireEvent.keyDown(find(), { key: 'Enter' })
  act(() => socket.event({ type: 'found', found: false }))
  expect(find().getAttribute('aria-invalid')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(document.activeElement).toBe(document.querySelector('textarea'))
  act(() => controls.current!.find())
  expect(find().getAttribute('aria-invalid')).not.toBe('true')
  fireEvent.keyDown(find(), { key: 'Escape' })
  expect(document.activeElement).toBe(document.querySelector('textarea'))
})

it('shows a dismissible warning when a hosted application resource exceeds the limit', () => {
  const { socket } = mount()
  act(() => socket.event({ type: 'resource-too-large' }))
  expect(screen.getByRole('alert').textContent).toContain('File too large to preview')
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('explicitly closes the host tab on maintenance unmount before dropping the socket', () => {
  const { socket } = mount()
  cleanup()
  expect(socket.messages.at(-1)).toEqual({ type: 'close' })
  expect(socket.readyState).toBe(3)
})
it('closes an in-flight socket without sending a command before it is open', () => {
  const { socket } = mount()
  socket.readyState = 0
  cleanup()
  expect(socket.messages.map((m) => m.type)).toEqual(['attach'])
  expect(socket.readyState).toBe(3)
})

it('keeps oversized pasted input off the transport and reports the limit', () => {
  const { socket } = mount()
  const text = 'a'.repeat(1024 * 1024 + 1)
  fireEvent.input(screen.getByRole('textbox'), {
    target: { value: text },
    inputType: 'insertFromPaste'
  })
  expect(screen.getByText('Paste a shorter selection.')).toBeTruthy()
  expect(socket.messages.map((message) => message.type)).not.toContain('text')
})
