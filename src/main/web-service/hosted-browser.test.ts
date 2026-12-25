import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { expect, it, vi } from 'vitest'
import { HostedNavigation } from './hosted-navigation'
import { HostedBrowsers } from './hosted-browser'

const launch = vi.hoisted(() => vi.fn())
vi.mock('playwright-core', () => ({ chromium: { launchPersistentContext: launch } }))

it('closes a stale popup tab when its callback finished before the client attached', async () => {
  const service = new HostedBrowsers('test')
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    close: vi.fn()
  })
  service.connect(
    socket as unknown as WebSocket,
    'local',
    'client',
    () => true,
    () => true
  )
  socket.emit(
    'message',
    JSON.stringify({ type: 'attach', id: randomUUID(), child: true, width: 640, height: 480 }),
    false
  )
  expect(socket.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'child-closed' }))
  expect(socket.close).toHaveBeenCalledOnce()
  await service.close()
})

it.each([
  ['chrome', 'close'],
  ['msedge', 'disconnect']
])(
  '%s releases the host page after %s and preserves session cookies across idle shutdown',
  async (channel, reason) => {
    vi.useFakeTimers()
    const cdp = Object.assign(new EventEmitter(), { send: async () => undefined })
    const page = Object.assign(new EventEmitter(), {
      keyboard: { insertText: vi.fn() },
      context: () => profile,
      setViewportSize: vi.fn(),
      bringToFront: vi.fn(),
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined)
    })
    const session = {
      name: 'reader',
      value: 'active',
      domain: 'paper.test',
      path: '/',
      expires: -1
    }
    const blank = { url: () => 'about:blank', close: vi.fn() }
    const restored = { url: () => 'https://paper.test/', close: vi.fn() }
    const profile = {
      cookies: vi.fn(async () => [
        session,
        { ...session, name: 'persistent', expires: 2_000_000_000 }
      ]),
      addCookies: vi.fn(),
      pages: () => [restored, blank],
      newPage: vi.fn(async () => page),
      newCDPSession: async () => cdp,
      close: vi.fn(async () => undefined)
    }
    launch.mockImplementation(async (_, options) => {
      if (options.channel !== channel) throw Error('Browser unavailable')
      return profile
    })
    const service = new HostedBrowsers('test')
    const id = randomUUID()
    const connect = (visible = true): EventEmitter => {
      const socket = Object.assign(new EventEmitter(), {
        readyState: WebSocket.OPEN,
        send: vi.fn(),
        close: vi.fn()
      })
      let current = true
      socket.on('close', () => {
        current = false
      })
      service.connect(
        socket as unknown as WebSocket,
        'local',
        'client',
        () => current,
        () => true
      )
      socket.emit(
        'message',
        JSON.stringify({
          type: 'attach',
          id,
          visible,
          width: 640,
          height: 480,
          url: 'https://paper.test/'
        }),
        false
      )
      return socket
    }
    try {
      const first = connect()
      await vi.advanceTimersByTimeAsync(0)
      expect(page.goto).toHaveBeenCalledOnce()
      first.emit('message', JSON.stringify({ type: 'text', text: '统计笔记' }), false)
      first.emit('close')
      await vi.advanceTimersByTimeAsync(14999)
      expect(page.keyboard.insertText).toHaveBeenCalledExactlyOnceWith('统计笔记')
      expect(page.close).not.toHaveBeenCalled()
      if (reason === 'close') {
        page.bringToFront.mockClear()
        const next = connect(false)
        await vi.advanceTimersByTimeAsync(1)
        expect(page.close).not.toHaveBeenCalled()
        expect(profile.newPage).toHaveBeenCalledOnce()
        expect(page.bringToFront).not.toHaveBeenCalled()
        next.emit('message', JSON.stringify({ type: 'visible', value: true }), false)
        await vi.advanceTimersByTimeAsync(0)
        expect(page.bringToFront).toHaveBeenCalledOnce()
        next.emit('message', JSON.stringify({ type: 'close' }), false)
      } else await vi.advanceTimersByTimeAsync(1)
      expect(page.close).toHaveBeenCalledOnce()
      expect(restored.close).toHaveBeenCalledOnce()
      // Edge drops session cookies when the last page closes, before idle cleanup.
      expect(blank.close).toHaveBeenCalledTimes(channel === 'msedge' ? 0 : 1)
      expect(profile.close).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1000)
      expect(profile.close).toHaveBeenCalledOnce()
      connect()
      await vi.advanceTimersByTimeAsync(0)
      expect(profile.addCookies).toHaveBeenCalledExactlyOnceWith([session])
    } finally {
      await service.close()
      vi.useRealTimers()
    }
  }
)

it('allows site reload only for the committed GET, including back and failed navigation', async () => {
  const frame = { loaderId: 'paper', unreachableUrl: '' }
  const cdp = Object.assign(new EventEmitter(), { send: async () => ({ frameTree: { frame } }) })
  const navigation = new HostedNavigation(cdp as unknown as import('playwright-core').CDPSession)
  await navigation.start()
  for (const [loaderId, method] of [
    ['paper', 'GET'],
    ['answer', 'POST'],
    ['export', 'GET']
  ]) {
    cdp.emit('Network.requestWillBeSent', { type: 'Document', loaderId, request: { method } })
  }
  expect(await navigation.canReload()).toBe(true)
  frame.loaderId = 'answer'
  expect(await navigation.canReload()).toBe(false)
  expect((await navigation.snapshot())?.method).toBe('POST')
  frame.loaderId = 'paper'
  expect(await navigation.canReload()).toBe(true)
  frame.unreachableUrl = 'https://paper.test/'
  expect(await navigation.canReload()).toBe(false)
  expect((await navigation.snapshot())?.method).toBeUndefined()
})
