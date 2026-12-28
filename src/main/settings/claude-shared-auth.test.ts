import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ClaudeSharedAuthController } from './claude-shared-auth'
import * as windowsOwnedProcess from '../process-tree-windows'

// Mock node:child_process so tests can script the subprocess without launching anything.
const spawnCalls: {
  command: string
  args: string[]
  env?: NodeJS.ProcessEnv
  windowsHide?: boolean
}[] = []
let nextSpawn: (() => FakeChild) | undefined

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: (
    command: string,
    args: string[],
    options?: { env?: NodeJS.ProcessEnv; windowsHide?: boolean }
  ) => {
    // Assert the logical CLI invocation; real admission-pipe behavior lives in verification tests.
    if (process.platform === 'darwin') {
      expect(command).toBe('/bin/sh')
      expect(args.slice(0, 3)).toEqual([
        '-c',
        'IFS= read -r start <&3 && [ "$start" = start ] || exit 125; exec 3<&-; exec "$@"',
        'open-science-verification-start'
      ])
      command = args[3]
      args = args.slice(4)
    }
    spawnCalls.push({ command, args, env: options?.env, windowsHide: options?.windowsHide })
    return (nextSpawn ?? (() => new FakeChild()))()
  }
}))
vi.mock('../process-tree-windows', async (original) => ({
  ...(await original<typeof import('../process-tree-windows')>()),
  spawnWindowsOwnedProcess: vi.fn(),
  reapWindowsOwnedJob: vi.fn(async () => true)
}))

class FakeChild extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  stdio = [null, this.stdout, this.stderr, new PassThrough()]
}

const scriptChild =
  (stdout: string, stderr: string, code: number): (() => FakeChild) =>
  () => {
    const child = new FakeChild()
    setImmediate(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout))
      if (stderr) child.stderr.emit('data', Buffer.from(stderr))
      child.emit('close', code)
    })
    return child
  }

const makeController = (
  claudePath: string | (() => string | Promise<string>) = 'claude',
  opts?: { configDir?: string; loginTimeoutMs?: number; statusTimeoutMs?: number }
): ClaudeSharedAuthController => new ClaudeSharedAuthController({ claudePath, ...opts })

beforeEach(() => {
  spawnCalls.length = 0
  nextSpawn = undefined
  vi.mocked(windowsOwnedProcess.spawnWindowsOwnedProcess).mockImplementation(
    (_jobName, command, args, options) => {
      spawnCalls.push({
        command,
        args: [...args],
        env: options.env,
        windowsHide: options.windowsHide ?? (process.platform === 'win32' ? true : undefined)
      })
      return (nextSpawn ?? (() => new FakeChild()))() as never
    }
  )
})

describe('ClaudeSharedAuthController.getStatus', () => {
  it('reads loggedIn (not authenticated) from the CLI JSON output', async () => {
    nextSpawn = scriptChild('{"loggedIn":true,"authMethod":"oauth_token"}', '', 0)
    const ctrl = makeController()
    await expect(ctrl.getStatus()).resolves.toEqual({
      supported: true,
      authenticated: true,
      subscription: false
    })
    expect(spawnCalls[0]?.windowsHide).toBe(true)
    expect(spawnCalls[0]?.args).toEqual(['auth', 'status', '--json'])
  })

  it.each([
    ['claude.ai', true, true],
    ['claude.ai', false, false],
    ['oauth_token', true, false],
    ['api_key', true, false],
    ['api_key_helper', true, false],
    ['third_party', true, false],
    ['none', false, false],
    ['future-auth-method', true, false],
    [undefined, true, false]
  ])(
    'projects stored subscription status for %s without exposing account data',
    async (authMethod, loggedIn, subscription) => {
      nextSpawn = scriptChild(
        JSON.stringify({
          loggedIn,
          authMethod,
          email: 'private@example.test',
          token: 'private-test-token'
        }),
        '',
        0
      )
      const status = await makeController().getStatus()
      expect(status).toEqual({ supported: true, authenticated: loggedIn, subscription })
      expect(JSON.stringify(status)).not.toContain('private')
    }
  )

  it('checks auth status in the configured shared profile directory', async () => {
    nextSpawn = scriptChild('{"loggedIn":true}', '', 0)
    const ctrl = makeController('claude', { configDir: '/profiles/shared-claude' })

    await ctrl.getStatus()

    expect(spawnCalls[0]?.env?.CLAUDE_CONFIG_DIR).toBe('/profiles/shared-claude')
  })

  it('reports signed out when loggedIn is false', async () => {
    nextSpawn = scriptChild('{"loggedIn":false}', '', 0)
    const ctrl = makeController()
    await expect(ctrl.getStatus()).resolves.toMatchObject({ supported: true, authenticated: false })
  })

  it('treats a non-zero exit as not signed in and surfaces stderr', async () => {
    nextSpawn = scriptChild('', 'Error: daemon not running', 1)
    const ctrl = makeController()
    const result = await ctrl.getStatus()
    expect(result.authenticated).toBe(false)
    expect(result.message).toContain('daemon not running')
  })

  it('surfaces a parse failure without crashing', async () => {
    nextSpawn = scriptChild('not json', '', 0)
    const ctrl = makeController()
    const result = await ctrl.getStatus()
    expect(result.authenticated).toBe(false)
    expect(result.message).toMatch(/parse/i)
  })

  it('surfaces a timeout without hanging', async () => {
    // A child that never emits close — triggers the timeout.
    nextSpawn = () => new FakeChild()
    const ctrl = makeController('claude', { statusTimeoutMs: 50 })
    const result = await ctrl.getStatus()
    expect(result.authenticated).toBe(false)
    expect(result.message).toMatch(/timed out/i)
  })

  it('resolves the path lazily for each call', async () => {
    let calls = 0
    nextSpawn = scriptChild('{"loggedIn":true}', '', 0)
    const ctrl = makeController(() => {
      calls++
      return 'my-claude'
    })
    await ctrl.getStatus()
    expect(calls).toBe(1)
    expect(spawnCalls[0]?.command).toBe('my-claude')
  })

  it('returns a structured failure when the path resolver rejects', async () => {
    const ctrl = makeController(() => Promise.reject(new Error('Claude path unavailable')))

    await expect(ctrl.getStatus()).resolves.toEqual({
      supported: true,
      authenticated: false,
      message: 'Claude path unavailable'
    })
  })
})

describe('ClaudeSharedAuthController.loginShared', () => {
  it('returns authenticated:true when the CLI exits 0', async () => {
    nextSpawn = scriptChild('', '', 0)
    const ctrl = makeController()
    await expect(ctrl.loginShared()).resolves.toMatchObject({
      supported: true,
      authenticated: true
    })
    expect(spawnCalls[0]?.windowsHide).toBe(true)
    expect(spawnCalls[0]?.args).toEqual(['auth', 'login', '--claudeai'])
  })

  it('runs browser login in the configured shared profile directory', async () => {
    nextSpawn = scriptChild('', '', 0)
    const ctrl = makeController('claude', { configDir: '/profiles/shared-claude' })

    await ctrl.loginShared()

    expect(spawnCalls[0]?.env?.CLAUDE_CONFIG_DIR).toBe('/profiles/shared-claude')
  })

  it('returns authenticated:false and surfaces stderr on non-zero exit', async () => {
    nextSpawn = scriptChild('', 'OAuth failed', 1)
    const ctrl = makeController()
    const result = await ctrl.loginShared()
    expect(result.authenticated).toBe(false)
    expect(result.message).toContain('OAuth failed')
  })

  it('refuses a second concurrent login with a clear message', async () => {
    // First login never closes — stays in flight.
    nextSpawn = () => new FakeChild()
    const ctrl = makeController()
    const first = ctrl.loginShared() // in flight

    const second = await ctrl.loginShared()
    expect(second.authenticated).toBe(false)
    expect(second.message).toMatch(/already in progress/i)

    // Clean up: cancel the first one.
    ctrl.cancelLogin()
    await first
  })

  it('respects a timeout', async () => {
    nextSpawn = () => new FakeChild()
    const ctrl = makeController('claude', { loginTimeoutMs: 50 })
    const result = await ctrl.loginShared()
    expect(result.authenticated).toBe(false)
    expect(result.message).toMatch(/timed out/i)
  })

  it('uses the lazy path resolver', async () => {
    nextSpawn = scriptChild('', '', 0)
    const ctrl = makeController(async () => '/resolved/claude')
    await ctrl.loginShared()
    expect(spawnCalls[0]?.command).toBe('/resolved/claude')
  })

  it('runs a resolved JavaScript CLI through Electron in Node mode', async () => {
    nextSpawn = scriptChild('', '', 0)
    const ctrl = makeController('/resolved/cli.js')

    await ctrl.loginShared()

    expect(spawnCalls[0]).toMatchObject({
      windowsHide: true,
      command: process.execPath,
      args: ['/resolved/cli.js', 'auth', 'login', '--claudeai'],
      env: { ELECTRON_RUN_AS_NODE: process.versions.electron ? '1' : undefined }
    })
  })
})

describe('ClaudeSharedAuthController.cancelLogin', () => {
  it('aborts an in-flight login and returns a cancelled result', async () => {
    nextSpawn = () => new FakeChild() // never closes
    const ctrl = makeController()
    const pending = ctrl.loginShared()
    ctrl.cancelLogin()
    const result = await pending
    expect(result.authenticated).toBe(false)
    expect(result.message).not.toMatch(/timed out/)
    expect(result.cancelled).toBe(true)
  })

  it('is a no-op when no login is in flight', () => {
    const ctrl = makeController()
    expect(() => ctrl.cancelLogin()).not.toThrow()
  })
})

configureTestRuntimeMetadata()
