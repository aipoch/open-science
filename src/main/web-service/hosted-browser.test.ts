import { createRequire } from 'node:module'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applicationProfile, HostedProfiles } from './hosted-profiles'
import { HostedMaintenance } from './hosted-maintenance'
import { HostedNavigation } from './hosted-navigation'
import { HostedApplicationResponses } from './hosted-application-responses'
import { HostedBrowsers } from './hosted-browser'

const launch = vi.hoisted(() => vi.fn())
vi.mock('playwright-core', () => ({ chromium: { launchPersistentContext: launch } }))
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>())
}))

// Resolve test installations independently of browsers installed on the runner.
const { registry } = createRequire(import.meta.url)('playwright-core/lib/coreBundle').registry as {
  registry: { findExecutable(name: string): { executablePath(): string | undefined } }
}
beforeEach(() => {
  vi.spyOn(registry, 'findExecutable').mockReturnValue({ executablePath: () => process.execPath })
  launch.mockReset()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

class MockProfile {
  pages = vi.fn(() => [])
  cookies = vi.fn(async () => [])
  route = vi.fn()
  addInitScript = vi.fn()
  close = vi.fn()
}

it.each(['local', applicationProfile('local', 'a'.repeat(64))])(
  'guards top-level requests including the first popup request in %s',
  async (key) => {
    const profiles = new HostedProfiles('test')
    const profile = new MockProfile()
    launch.mockResolvedValueOnce(profile)
    try {
      await profiles.context(key)
      const policy = profile.route.mock.calls.find(([matches]) =>
        matches(new URL('file:///blocked'))
      )
      expect(policy).toBeDefined()
      const [matches, handle] = policy!
      expect(matches(new URL('http://paper.test/'))).toBe(false)
      expect(matches(new URL('https://paper.test/'))).toBe(false)
      expect(matches(new URL('https://user@paper.test/'))).toBe(true)
      expect(matches(new URL('chrome://settings/'))).toBe(true)
      const frame = vi.fn().mockReturnValue({ parentFrame: () => null })
      const request = { isNavigationRequest: () => true, frame }
      const route = { request: () => request, abort: vi.fn(), continue: vi.fn() }
      await handle(route)
      expect(route.abort).toHaveBeenCalledOnce()
      frame.mockImplementationOnce(() => {
        throw Error('Popup frame not created yet')
      })
      await handle(route)
      expect(route.abort).toHaveBeenCalledTimes(2)
      frame.mockReturnValue({ parentFrame: () => ({}) })
      await handle(route)
      request.isNavigationRequest = () => false
      await handle(route)
      expect(route.continue).toHaveBeenCalledTimes(2)
    } finally {
      await profiles.close()
    }
  }
)

it('blocks external popup POSTs and defers GETs to the online profile before page binding', async () => {
  const profiles = new HostedProfiles('test')
  const profile = new MockProfile()
  launch.mockResolvedValueOnce(profile)
  try {
    await profiles.context(applicationProfile('local', 'b'.repeat(64)))
    const target = new URL('https://paper.test/submit')
    const policy = profile.route.mock.calls.find(([matches]) => matches(target))
    expect(policy).toBeDefined()
    const request = {
      url: () => target.href,
      method: () => 'POST',
      isNavigationRequest: () => true,
      frame: () => {
        throw Error('Popup frame not created yet')
      }
    }
    const route = { request: () => request, abort: vi.fn(), continue: vi.fn(), fulfill: vi.fn() }
    await policy![1](route)
    expect(route.abort).toHaveBeenCalledOnce()
    expect(route.continue).not.toHaveBeenCalled()
    expect(route.fulfill).not.toHaveBeenCalled()
    request.method = () => 'GET'
    await policy![1](route)
    expect(route.fulfill).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({ 'content-security-policy': 'sandbox' })
      })
    )
    expect(route.continue).not.toHaveBeenCalled()
    request.isNavigationRequest = () => false
    await policy![1](route)
    expect(route.continue).toHaveBeenCalledOnce()
  } finally {
    await profiles.close()
  }
})

it('does not start a profile without an installed engine and detects a newly provisioned shell on retry', async () => {
  const profiles = new HostedProfiles('test')
  const lookup = vi.mocked(registry.findExecutable)
  lookup.mockReturnValue({ executablePath: () => undefined })
  const resolve = vi.spyOn(fs, 'realpath').mockRejectedValue(new Error('missing'))
  launch.mockRejectedValue(new Error('Browser unavailable'))
  try {
    await expect(profiles.context('local')).rejects.toThrow('Browser unavailable')
    expect(launch).not.toHaveBeenCalled()
    resolve.mockRestore()
    lookup.mockImplementation((name) => ({
      executablePath: () => (name === 'chromium-headless-shell' ? process.execPath : undefined)
    }))
    const profile = new MockProfile()
    launch.mockResolvedValueOnce(profile)
    expect(await profiles.context('local')).toBe(profile)
    expect(launch).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ channel: undefined, chromiumSandbox: true })
    )
  } finally {
    await profiles.close()
  }
})

it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
  'detects a system Chromium installation outside the Playwright cache',
  async () => {
    const profiles = new HostedProfiles('test')
    vi.mocked(registry.findExecutable).mockReturnValue({ executablePath: () => undefined })
    const systemPath =
      process.platform === 'darwin'
        ? '/Applications/Chromium.app/Contents/MacOS/Chromium'
        : '/usr/bin/chromium'
    vi.spyOn(fs, 'realpath').mockImplementation(async (path) => {
      if (path !== systemPath) throw Error('missing')
      return process.execPath
    })
    const profile = new MockProfile()
    launch.mockResolvedValueOnce(profile)
    try {
      expect(await profiles.context('local')).toBe(profile)
      expect(launch).toHaveBeenCalledExactlyOnceWith(
        expect.any(String),
        expect.objectContaining({ executablePath: process.execPath, chromiumSandbox: true })
      )
    } finally {
      await profiles.close()
    }
  }
)

it('detects Chromium from PATH when it is outside standard browser locations', async () => {
  const profiles = new HostedProfiles('test')
  vi.mocked(registry.findExecutable).mockReturnValue({ executablePath: () => undefined })
  const executable = process.platform === 'win32' ? 'chromium.exe' : 'chromium'
  const systemPath = join('/custom/bin', executable)
  vi.stubEnv('PATH', '/custom/bin')
  vi.spyOn(fs, 'realpath').mockImplementation(async (path) => {
    if (path !== systemPath) throw Error('missing')
    return process.execPath
  })
  const profile = new MockProfile()
  launch.mockResolvedValueOnce(profile)
  try {
    expect(await profiles.context('local')).toBe(profile)
    expect(launch).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ executablePath: process.execPath, chromiumSandbox: true })
    )
  } finally {
    await profiles.close()
  }
})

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
    const shot = Promise.withResolvers<{ data: string }>()
    const previous = { data: Buffer.from('old').toString('base64') }
    const capture = vi
      .fn()
      .mockReturnValueOnce(shot.promise)
      .mockResolvedValue({
        data: Buffer.from('new').toString('base64')
      })
    const cdp = Object.assign(new EventEmitter(), {
      send: async (command: string) => {
        if (command === 'Page.captureScreenshot') return capture()
        return command === 'Page.getFrameTree'
          ? { frameTree: { frame: { id: 'main' } } }
          : undefined
      }
    })
    const mainFrame = { url: () => 'https://paper.test/next' }
    const page = Object.assign(new EventEmitter(), {
      mainFrame: () => mainFrame,
      url: mainFrame.url,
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
      ...new MockProfile(),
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
    vi.mocked(registry.findExecutable).mockImplementation((name) => ({
      executablePath: () => (name === channel ? process.execPath : undefined)
    }))
    launch.mockImplementation(async (_, options) => {
      if (options.channel !== channel) throw Error('Browser unavailable')
      return profile
    })
    const service = new HostedBrowsers('test')
    const id = randomUUID()
    const connect = (visible = true): EventEmitter & { send: ReturnType<typeof vi.fn> } => {
      const socket = Object.assign(new EventEmitter(), {
        readyState: WebSocket.OPEN,
        bufferedAmount: 0,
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
      await vi.waitFor(() => expect(page.goto).toHaveBeenCalledOnce())
      // ResizeObserver can request a visible tab before the first snapshot returns.
      first.emit('message', JSON.stringify({ type: 'visible', value: true }), false)
      first.emit('message', JSON.stringify({ type: 'text', text: '统计笔记' }), false)
      expect(capture).toHaveBeenCalledOnce()
      if (reason === 'disconnect') {
        // The previous document's stalled capture cannot suppress the new one
        // or overwrite it when the old compositor finally responds.
        page.emit('framenavigated', mainFrame)
        page.emit('load')
        await vi.advanceTimersByTimeAsync(0)
        expect(first.send).toHaveBeenCalledWith(Buffer.from('new'))
        shot.resolve(previous)
        await vi.advanceTimersByTimeAsync(0)
        expect(first.send).not.toHaveBeenCalledWith(Buffer.from('old'))
      }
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
        // The new socket must get a first frame even if the old capture never returned.
        expect(next.send).toHaveBeenCalledWith(Buffer.from('new'))
        expect(first.send).not.toHaveBeenCalledWith(Buffer.from('new'))
        shot.resolve(previous)
        await vi.advanceTimersByTimeAsync(0)
        expect(next.send).not.toHaveBeenCalledWith(Buffer.from('old'))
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
      await vi.waitFor(() => expect(profile.addCookies).toHaveBeenCalledExactlyOnceWith([session]))
    } finally {
      await service.close()
      vi.useRealTimers()
    }
  }
)

it('allows site reload only for the committed GET, including back and failed navigation', async () => {
  const frame = { id: 'main', loaderId: 'paper', unreachableUrl: '' }
  const cdp = Object.assign(new EventEmitter(), { send: async () => ({ frameTree: { frame } }) })
  const navigation = new HostedNavigation(cdp as unknown as import('playwright-core').CDPSession)
  await navigation.start()
  for (const [loaderId, method] of [
    ['paper', 'GET'],
    ['answer', 'POST'],
    ['export', 'GET']
  ]) {
    cdp.emit('Network.requestWillBeSent', {
      type: 'Document',
      frameId: 'main',
      loaderId,
      request: { method }
    })
  }
  expect(await navigation.canReload()).toBe(true)
  for (let i = 0; i < 130; i++)
    cdp.emit('Network.requestWillBeSent', {
      type: 'Document',
      frameId: 'child',
      loaderId: String(i),
      request: { method: 'GET' }
    })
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

it('uses the same isolated profile for each application across tabs and data operations', async () => {
  vi.spyOn(HostedProfiles.prototype, 'exists').mockResolvedValue(true)
  const context = vi
    .spyOn(HostedProfiles.prototype, 'context')
    .mockRejectedValue(new Error('offline'))
  const service = new HostedBrowsers('test')
  const first = 'a'.repeat(64),
    second = 'b'.repeat(64)
  const profileFor = async (
    app: string,
    principal: string,
    action?: 'inspect' | 'clear'
  ): Promise<string> => {
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn()
    })
    const client = randomUUID(),
      resourceId = randomUUID()
    service.retain(
      client,
      {
        id: resourceId,
        application: { id: app, path: 'index.html' },
        url: 'open-science-preview://' + resourceId + '/index.html',
        size: 1,
        version: 1,
        mimeType: 'text/html'
      },
      principal
    )
    service.connect(
      socket as unknown as WebSocket,
      principal,
      client,
      () => true,
      () => true
    )
    socket.emit(
      'message',
      JSON.stringify(
        action
          ? { type: 'data', action, app }
          : { type: 'attach', id: randomUUID(), resourceId, width: 640, height: 480 }
      ),
      false
    )
    await vi.waitFor(() => expect(socket.close).toHaveBeenCalled())
    return context.mock.calls.at(-1)![0]
  }
  try {
    const a = await profileFor(first, 'local')
    const b = await profileFor(second, 'local')
    expect(a).not.toBe(b)
    expect(await profileFor(first, 'local')).toBe(a)
    expect(await profileFor(first, 'remote:paired')).not.toBe(a)
    expect(await profileFor(first, 'local', 'inspect')).toBe(a)
    expect(await profileFor(second, 'local', 'clear')).toBe(b)
  } finally {
    await service.close()
  }
})

it('clears only the selected principal’s active and persisted application caches once', async () => {
  vi.useFakeTimers()
  const [web, first, second, remote] = Array.from({ length: 4 }, () => {
    const send = vi.fn()
    return {
      send,
      ...new MockProfile(),
      newPage: async () => ({ close: vi.fn(async () => {}) }),
      newCDPSession: async () => ({ send }),
      cookies: async () => [],
      close: vi.fn()
    }
  })
  const root = await fs.mkdtemp(join(tmpdir(), 'hosted-apps-'))
  const profiles = new HostedProfiles(root)
  const maintenance = new HostedMaintenance(
    profiles,
    (key) => profiles.scheduleClose(key),
    () => 0
  )
  const a = 'a'.repeat(64),
    b = 'b'.repeat(64)
  const folders: string[] = []
  launch.mockImplementation(async (path) => {
    await fs.mkdir(path, { recursive: true })
    folders.push(path)
    return [first, remote, second, web, second][folders.length - 1]
  })
  try {
    await expect(
      maintenance.manage('local', { type: 'data', action: 'inspect', app: a }, () => true)
    ).resolves.toEqual({ tabs: [], bytes: 0 })
    expect(launch).not.toHaveBeenCalled()
    await profiles.context(applicationProfile('local', a))
    await profiles.context(applicationProfile('remote:paired', a))
    const idle = applicationProfile('local', b)
    await profiles.context(idle)
    profiles.scheduleClose(idle)
    await vi.advanceTimersByTimeAsync(1000)
    expect(second.close).toHaveBeenCalledOnce()
    await maintenance.manage(
      'local',
      { type: 'data', action: 'cache', apps: [b, b, 'c'.repeat(64)] },
      () => true
    )
    for (const profile of [web, first, second])
      expect(profile.send).toHaveBeenCalledExactlyOnceWith('Network.clearBrowserCache')
    expect(remote.send).not.toHaveBeenCalled()
    expect(new Set(folders).size).toBe(4)
    expect(folders[4]).toBe(folders[2])
    await vi.advanceTimersByTimeAsync(1000)
    expect(web.close).toHaveBeenCalledOnce()
    expect(first.close).toHaveBeenCalledOnce()
    expect(second.close).toHaveBeenCalledTimes(2)
    profiles.scheduleClose(applicationProfile('remote:paired', a))
    await vi.advanceTimersByTimeAsync(1000)
    profiles.revoke('paired')
    await vi.waitFor(async () => {
      await expect(fs.stat(folders[1])).rejects.toMatchObject({ code: 'ENOENT' })
    })
    await expect(fs.stat(folders[0])).resolves.toBeDefined()
  } finally {
    await profiles.close()
    vi.useRealTimers()
    await fs.rm(root, { recursive: true, force: true })
  }
})

it.each([null, 'invalid', '67108865'])(
  'rejects an unsafe length %s before reading hosted application bytes',
  async (length) => {
    const cancel = vi.fn(),
      pull = vi.fn(),
      fulfill = vi.fn()
    const result = new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), {
      headers: length ? { 'content-length': length } : {}
    })
    expect(await new HostedApplicationResponses().fulfill({ fulfill }, result)).toBe(false)
    expect(pull).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
    expect(fulfill).toHaveBeenCalledExactlyOnceWith({ status: 413, body: '' })
  }
)

it('limits actual bytes even if the application response understates its length', async () => {
  const fulfill = vi.fn()
  const response = new Response('abc', { headers: { 'content-length': '2' } })
  expect(await new HostedApplicationResponses().fulfill({ fulfill }, response)).toBe(false)
  expect(fulfill).toHaveBeenCalledExactlyOnceWith({ status: 413, body: '' })
})

it('reserves application bytes through fulfillment, releasing them even on failure, and passes HEAD and byte ranges through', async () => {
  const responses = new HostedApplicationResponses(3)
  const headers = { 'content-length': '3', 'content-range': 'bytes 1-3/100' }
  const range = (): Response => new Response(Buffer.from('abc'), { status: 206, headers })
  const gate = Promise.withResolvers<void>()
  const blocked = { fulfill: vi.fn(() => gate.promise) }
  const first = responses.fulfill(blocked, range())
  const second = responses.fulfill(blocked, range())
  await vi.waitFor(() => expect(blocked.fulfill).toHaveBeenCalledTimes(2))
  const fulfill = vi.fn()
  expect(await responses.fulfill({ fulfill }, range())).toBe(false)
  expect(
    await responses.fulfill(
      { fulfill },
      new Response(null, { headers: { 'content-length': '100' } })
    )
  ).toBe(true)
  expect(fulfill).toHaveBeenLastCalledWith({ status: 200, headers: { 'content-length': '100' } })
  gate.reject(new Error('page closed'))
  await expect(Promise.all([first, second])).rejects.toThrow('page closed')
  expect(await responses.fulfill({ fulfill }, range())).toBe(true)
  expect(fulfill).toHaveBeenLastCalledWith({ status: 206, headers, body: Buffer.from('abc') })
})

it('does not resurrect a remote profile revoked while launching', async () => {
  const profiles = new HostedProfiles('test')
  const gate = Promise.withResolvers<unknown>()
  const close = vi.fn(async () => {})
  launch.mockReturnValue(gate.promise)
  const context = profiles.context('remote:temporary')
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce())
  profiles.revoke('temporary')
  gate.resolve({ ...new MockProfile(), close })
  try {
    await expect(context).rejects.toThrow()
    expect(close).toHaveBeenCalledOnce()
  } finally {
    await profiles.close()
  }
})

it.each([true, false])(
  'waits for a disconnected owner and rechecks the origin before clearing (released: %s)',
  async (released) => {
    const origin = 'https://journal.test'
    let closed = false
    const owner = {
      isClosed: () => closed,
      frames: () => [{ url: () => origin + '/read' }],
      waitForEvent: vi.fn(async () => {
        closed = released
      })
    }
    const page = {
      context: () => ({ pages: () => [page, owner] })
    } as unknown as import('playwright-core').Page
    const maintenance = new HostedMaintenance(new HostedProfiles('test'), vi.fn(), () => 16000)
    expect(await maintenance.waitForRelease(page, origin)).toBe(released)
    expect(owner.waitForEvent).toHaveBeenCalledExactlyOnceWith('close', { timeout: 16000 })
    expect(maintenance.inUse(page, origin)).toBe(!released)
    expect(maintenance.inUse(page, 'https://other.test')).toBe(false)
  }
)
