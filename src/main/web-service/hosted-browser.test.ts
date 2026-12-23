import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { expect, it, vi } from 'vitest'
import { HostedBrowsers } from './hosted-browser'

const launch = vi.hoisted(() => vi.fn())
vi.mock('playwright-core', () => ({ chromium: { launchPersistentContext: launch } }))

it.each(['close', 'disconnect'])(
  'releases the host page and idle profile after %s',
  async (reason) => {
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
    const profile = {
      cookies: vi.fn(async () => [
        session,
        { ...session, name: 'persistent', expires: 2_000_000_000 }
      ]),
      addCookies: vi.fn(),
      pages: () => [],
      newPage: vi.fn(async () => page),
      newCDPSession: async () => cdp,
      close: vi.fn(async () => undefined)
    }
    launch.mockResolvedValue(profile)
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
