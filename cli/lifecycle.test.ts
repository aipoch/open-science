import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { closeSync, openSync, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { join, resolve } from 'node:path'

import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: vi.fn(actual.homedir) }
})

import {
  buildBackendLaunchArgs,
  formatStartupFailure,
  isProcessAlive,
  openLaunchLog,
  parseCliArgs,
  readLogTail,
  runCli,
  reportCliError,
  statusCommand,
  startCommand,
  stopCommand,
  terminateDaemon,
  urlCommand,
  waitForStartup
} from './index.mjs'
import {
  DEV_CONFIG_DIR,
  PROD_CONFIG_DIR,
  findServiceState,
  readWebToken,
  STATE_FILE,
  TOKEN_FILE
} from './config-root.mjs'
import { connectToOpenScience } from '../packages/open-science/index.mjs'

import { startLaunchLogReader } from '../packages/open-science/launch-log.mjs'

// A running daemon's on-disk state, as findServiceState would return it.
const RUNNING_STATE = { pid: 4242, port: 44100, configRoot: '/tmp/os-config' }

type CommandDeps = {
  findServiceState: Mock
  readWebToken: Mock
  isAlive: Mock
  forceKill: Mock
  removeState: Mock
  fetch: Mock
  sleep: Mock
  now: Mock
  log: Mock
  warn: Mock
  verifyServiceConfigRoot: Mock
}

// Builds an injectable deps bag over the command functions, with sensible "healthy running daemon"
// defaults that individual tests override. `sleep`/`now` are faked so timeout loops resolve instantly.
const makeDeps = (overrides: Partial<CommandDeps> = {}): CommandDeps => {
  let clock = 0
  return {
    findServiceState: vi.fn().mockResolvedValue(RUNNING_STATE),
    readWebToken: vi.fn().mockResolvedValue('token-abc'),
    isAlive: vi.fn().mockReturnValue(true),
    // Legacy destructive seam: retained in the harness so regression tests prove stopCommand never
    // delegates a persisted PID to the old external process-tree kill path.
    forceKill: vi.fn(),
    removeState: vi.fn().mockResolvedValue(undefined),
    fetch: vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ configRoot: RUNNING_STATE.configRoot }),
      arrayBuffer: async () => new ArrayBuffer(0)
    }),
    verifyServiceConfigRoot: vi.fn().mockResolvedValue(undefined),
    // Advance a virtual clock instead of really waiting, so wait loops terminate immediately.
    sleep: vi.fn().mockImplementation(async (ms) => {
      clock += ms
    }),
    now: vi.fn().mockImplementation(() => (clock += 1000)),
    log: vi.fn(),
    warn: vi.fn(),
    ...overrides
  }
}

afterEach(() => {
  process.exitCode = undefined
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.mocked(homedir).mockReset()
})

describe('C01 automatic service discovery', () => {
  const withCandidates = async (
    preferred: 'dead' | 'unhealthy' | 'healthy',
    check: (fixture: { deps: CommandDeps; devRoot: string; prodRoot: string }) => Promise<void>
  ): Promise<void> => {
    const home = await mkdtemp(join(tmpdir(), 'open-science-candidates-'))
    const devRoot = join(home, DEV_CONFIG_DIR)
    const prodRoot = join(home, PROD_CONFIG_DIR)
    vi.mocked(homedir).mockReturnValue(home)
    vi.stubEnv('OPEN_SCIENCE_CONFIG_ROOT', undefined)
    vi.stubEnv('OPEN_SCIENCE_STORAGE_ROOT', undefined)
    let stopped = false
    try {
      for (const [configRoot, pid, port] of [
        [devRoot, 4241, 44101],
        [prodRoot, 4242, 44102]
      ] as const) {
        await mkdir(configRoot)
        await writeFile(
          join(configRoot, STATE_FILE),
          JSON.stringify({ configRoot, pid, port, startedAt: '2026-09-01T00:00:00Z' })
        )
        await writeFile(join(configRoot, TOKEN_FILE), `token-${port}`)
      }
      const deps = makeDeps({
        findServiceState: vi.fn((options) => findServiceState(options)),
        readWebToken: vi.fn(readWebToken),
        removeState: vi.fn((root) => rm(join(root, STATE_FILE), { force: true })),
        isAlive: vi.fn((pid) => (pid === 4241 ? preferred !== 'dead' : !stopped)),
        fetch: vi.fn(async (input: string) => {
          const url = new URL(input)
          const healthy = url.port === '44102' ? !stopped : preferred === 'healthy'
          if (url.pathname === '/api/shutdown' && healthy) stopped = true
          return {
            ok: healthy,
            status: healthy ? 200 : 503,
            json: async () => ({
              appName: 'Open-Science',
              configRoot: url.port === '44102' ? prodRoot : devRoot
            }),
            arrayBuffer: async () => new ArrayBuffer(0)
          }
        })
      })
      await check({ deps, devRoot, prodRoot })
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }

  it.each(['dead', 'unhealthy'] as const)(
    'connects the SDK past a %s candidate',
    async (preferred) => {
      await withCandidates(preferred, async ({ deps }) => {
        const client = await connectToOpenScience({ fetch: deps.fetch })
        expect(client.baseUrl).toBe('http://127.0.0.1:44102')
      })
    }
  )

  it('reuses the healthy production service on start past an unhealthy candidate', async () => {
    await withCandidates('unhealthy', async ({ deps }) => {
      vi.stubGlobal('fetch', deps.fetch)
      vi.spyOn(process, 'kill').mockImplementation(() => true)
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      await runCli(['start', '--no-open', '--app-path', join(tmpdir(), 'missing-open-science-app')])
      expect(log).toHaveBeenCalledWith('Open-Science is already running (PID 4242).')
    })
  })

  it.each(['dead', 'unhealthy'] as const)(
    'finds the healthy production service on both queries with a %s preferred PID',
    async (preferred) => {
      await withCandidates(preferred, async ({ deps, devRoot, prodRoot }) => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          deps.log.mockClear()
          deps.fetch.mockClear()
          await statusCommand({ json: true }, deps)
          expect.soft(JSON.parse(deps.log.mock.calls[0][0])).toMatchObject({
            running: true,
            configRoot: prodRoot
          })
          expect
            .soft(deps.fetch)
            .toHaveBeenCalledWith(
              'http://127.0.0.1:44102/api/bootstrap',
              expect.objectContaining({ headers: { authorization: 'Bearer token-44102' } })
            )
        }
        if (preferred === 'unhealthy') {
          expect(deps.removeState).not.toHaveBeenCalledWith(devRoot)
          await expect(readFile(join(devRoot, STATE_FILE), 'utf8')).resolves.toContain('4241')
        }
      })
    }
  )

  it.each(['dead', 'unhealthy'] as const)(
    'gets the healthy URL past a %s candidate',
    async (preferred) => {
      await withCandidates(preferred, async ({ deps }) => {
        await urlCommand({}, deps)
        expect(deps.log).toHaveBeenCalledWith('http://127.0.0.1:44102/?token=token-44102')
      })
    }
  )

  it.each(['dead', 'unhealthy'] as const)(
    'stops only the selected authenticated target past a %s candidate',
    async (preferred) => {
      await withCandidates(preferred, async ({ deps, devRoot }) => {
        await stopCommand({}, deps)
        expect(deps.fetch.mock.calls.filter(([url]) => url.endsWith('/api/shutdown'))).toEqual([
          [
            'http://127.0.0.1:44102/api/shutdown',
            expect.objectContaining({
              method: 'POST',
              headers: { authorization: 'Bearer token-44102' }
            })
          ]
        ])
        expect(deps.removeState).not.toHaveBeenCalled()
        if (preferred === 'unhealthy') expect(deps.removeState).not.toHaveBeenCalledWith(devRoot)
        expect(deps.forceKill).not.toHaveBeenCalled()
      })
    }
  )

  it.each(['dead', 'unhealthy'] as const)(
    'keeps explicit discovery bounded with a %s candidate',
    async (preferred) => {
      await withCandidates(preferred, async ({ deps, devRoot }) => {
        await statusCommand({ json: true, configRoot: devRoot }, deps)
        if (preferred === 'dead')
          expect(JSON.parse(deps.log.mock.calls[0][0])).toMatchObject({
            running: false,
            upgrade: {
              profile: devRoot,
              backend: { status: 'stopped', instance: null },
              registry: { status: 'unchecked' }
            }
          })
        else
          expect(JSON.parse(deps.log.mock.calls[0][0])).toMatchObject({
            configRoot: devRoot,
            running: null,
            status: 'unreachable',
            lifetime: 'unknown'
          })
        expect(deps.fetch.mock.calls.some(([url]) => url.includes(':44102/'))).toBe(false)
      })
    }
  )

  it('preserves development-first selection when both instances are healthy', async () => {
    await withCandidates('healthy', async ({ deps, devRoot }) => {
      await statusCommand({ json: true }, deps)
      expect(JSON.parse(deps.log.mock.calls[0][0])).toMatchObject({
        running: true,
        configRoot: devRoot
      })
      expect(deps.fetch.mock.calls.some(([url]) => url.includes(':44102/'))).toBe(false)
    })
  })

  it.each(['OPEN_SCIENCE_CONFIG_ROOT', 'OPEN_SCIENCE_STORAGE_ROOT'])(
    'keeps discovery bounded by %s',
    async (name) => {
      await withCandidates('unhealthy', async ({ deps, devRoot }) => {
        vi.stubEnv(name, devRoot)
        await statusCommand({ json: true }, deps)
        expect(JSON.parse(deps.log.mock.calls[0][0])).toMatchObject({
          configRoot: devRoot,
          running: null,
          status: 'unreachable',
          lifetime: 'unknown'
        })
        expect(deps.fetch.mock.calls.some(([url]) => url.includes(':44102/'))).toBe(false)
        await expect(connectToOpenScience({ fetch: deps.fetch })).rejects.toThrow()
        expect(deps.fetch.mock.calls.some(([url]) => url.includes(':44102/'))).toBe(false)
      })
    }
  )

  it('cleans the enumerated dead root even when its record names another root', async () => {
    await withCandidates('dead', async ({ deps, devRoot, prodRoot }) => {
      const path = join(devRoot, STATE_FILE)
      const state = JSON.parse(await readFile(path, 'utf8'))
      await writeFile(path, JSON.stringify({ ...state, configRoot: prodRoot }))
      await statusCommand({ json: true }, deps)
      expect
        .soft(JSON.parse(deps.log.mock.calls[0][0]))
        .toMatchObject({ running: true, configRoot: prodRoot })
      await expect.soft(readFile(join(prodRoot, STATE_FILE), 'utf8')).resolves.toContain('4242')
      expect(deps.removeState).not.toHaveBeenCalled()
    })
  })

  it('reads tokens only from the explicit root even when its record names another root', async () => {
    await withCandidates('unhealthy', async ({ deps, devRoot, prodRoot }) => {
      const path = join(devRoot, STATE_FILE)
      const state = JSON.parse(await readFile(path, 'utf8'))
      await writeFile(path, JSON.stringify({ ...state, configRoot: prodRoot }))
      await statusCommand({ configRoot: devRoot, json: true }, deps)
      expect(deps.readWebToken.mock.calls.every(([root]) => root === devRoot)).toBe(true)
      expect(deps.removeState).not.toHaveBeenCalled()
    })
  })

  it('fails a bounded stop without deleting or signalling a live unhealthy candidate', async () => {
    await withCandidates('unhealthy', async ({ deps, devRoot }) => {
      await expect(stopCommand({ configRoot: devRoot }, deps)).rejects.toThrow(
        'could not prove its Config Root'
      )
      expect(deps.removeState).not.toHaveBeenCalled()
      expect(deps.forceKill).not.toHaveBeenCalled()
      expect(deps.fetch.mock.calls.some(([url]) => url.includes(':44102/'))).toBe(false)
    })
  })

  it('does not continue SDK discovery after cancellation', async () => {
    await withCandidates('unhealthy', async ({ deps }) => {
      const controller = new AbortController()
      const reason = new Error('cancel connection')
      deps.fetch.mockImplementationOnce(async () => {
        controller.abort(reason)
        throw reason
      })
      await expect(
        connectToOpenScience({ fetch: deps.fetch, signal: controller.signal })
      ).rejects.toBe(reason)
      expect(deps.fetch).toHaveBeenCalledTimes(1)
    })
  })
})

describe('C05 stop --json output', () => {
  it.each(['already stopped', 'daemon', 'attached web service'] as const)(
    'emits one parseable JSON object when stopping %s',
    async (kind) => {
      let stopped = false
      const deps = makeDeps({
        findServiceState: vi
          .fn()
          .mockResolvedValue(
            kind === 'already stopped'
              ? undefined
              : { ...RUNNING_STATE, attached: kind === 'attached web service' }
          ),
        isAlive: vi.fn(() => kind === 'attached web service' || !stopped),
        fetch: vi.fn(async (url: string) => {
          if (url.endsWith('/api/shutdown')) {
            stopped = true
            return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
          }
          return { ok: !stopped, json: async () => ({ configRoot: RUNNING_STATE.configRoot }) }
        })
      })
      await stopCommand(parseCliArgs(['stop', '--json']).options, deps)
      expect(deps.log).toHaveBeenCalledTimes(1)
      const stdout = deps.log.mock.calls.map((args) => args.join(' ')).join('\n')
      if (kind === 'already stopped') {
        expect(JSON.parse(stdout)).toEqual({ result: 'already-stopped' })
        expect(process.exitCode).toBeUndefined()
      } else {
        expect(JSON.parse(stdout)).toMatchObject({
          result: 'shutdown-requested',
          completionStatus: 'unconfirmed'
        })
        expect(process.exitCode).toBe(1)
      }
    }
  )

  it('keeps rejected shutdown machine-readable and unsuccessful', async () => {
    const errorOutput = vi.fn()
    const deps = makeDeps({
      fetch: vi.fn().mockResolvedValue({ ok: false, status: 401 }),
      warn: errorOutput
    })
    const setExitCode = vi.fn()
    await stopCommand({ json: true }, deps).catch((error) => {
      reportCliError(error, ['stop', '--json'], { error: errorOutput, setExitCode })
    })
    expect(deps.log).not.toHaveBeenCalled()
    expect(JSON.parse(errorOutput.mock.calls.map(([line]) => line).join('\n'))).toMatchObject({
      error: { code: 'service_identity_unverified' },
      exitCode: 1
    })
    expect(setExitCode).toHaveBeenCalledWith(1)
    expect(deps.removeState).not.toHaveBeenCalled()
    expect(deps.forceKill).not.toHaveBeenCalled()
  })
})

describe('terminateDaemon', () => {
  const base = {
    sleep: async () => {},
    now: (() => {
      let t = 0
      return () => (t += 1000)
    })(),
    gracefulTimeoutMs: 5_000
  }

  it('returns true when the process exits gracefully', async () => {
    const stopped = await terminateDaemon(1, {
      ...base,
      isAlive: () => false
    })
    expect(stopped).toBe(true)
  })

  it('returns false when the process remains alive through the graceful timeout', async () => {
    const stopped = await terminateDaemon(99, {
      ...base,
      isAlive: () => true
    })
    expect(stopped).toBe(false)
  })
})

describe('headless startup', () => {
  it('keeps the requested Profile when backend discovery fails', async () => {
    const profile = join(tmpdir(), 'missing-backend-profile')
    const deps = {
      ...makeDeps({ findServiceState: vi.fn().mockResolvedValue(undefined) }),
      locateBackend: vi.fn().mockRejectedValue(new Error('Private backend discovery detail'))
    }
    await expect(startCommand({ configRoot: profile, open: false }, deps)).rejects.toMatchObject({
      code: 'service_start_blocked',
      configRoot: profile,
      next: [expect.objectContaining({ argv: expect.arrayContaining(['--profile', profile]) })],
      message: expect.not.stringContaining('Private backend discovery detail')
    })
  })

  it('pins the reader bootstrap at launch and ignores executable paths in control messages', async () => {
    const root = await mkdtemp(join(tmpdir(), 'launch-log-bootstrap-'))
    const entry = join(root, 'out/backend/index.cjs')
    const injected = join(root, 'injected.cjs')
    const marker = join(root, 'executed')
    await writeFile(
      join(root, 'installation-startup.cjs'),
      "exports.protectInstallationStartup=()=>{throw Error('invalid owner')}"
    )
    await writeFile(
      injected,
      `require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed')`
    )
    const fd = openSync(join(root, 'log'), 'w')
    const reader = await startLaunchLogReader(process.execPath, fd, {
      entryPath: entry,
      packaged: true
    })
    try {
      const reply = once(reader.control, 'data')
      reader.control.write(
        JSON.stringify({ bootstrapPath: injected, entryPath: injected, owner: {} }) + '\n'
      )
      expect(String((await reply)[0])).toBe('failed\n')
      expect(existsSync(marker)).toBe(false)
      reader.input.write('diagnostics survive rejected ownership')
    } finally {
      reader.input.end()
      reader.control.destroy()
      await reader.closed
      expect(await readFile(join(root, 'log'), 'utf8')).toContain(
        'diagnostics survive rejected ownership'
      )
      closeSync(fd)
      await rm(root, { recursive: true, force: true })
    }
  })

  it('caps combined native output and drains the writer after its launcher exits', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'open-science-detached-log-'))
    const path = join(directory, 'launch.log')
    const writer = join(directory, 'writer.cjs')
    try {
      await writeFile(
        writer,
        `
        const fs = require('node:fs')
        const deadline = Date.now() + 10000
        const timer = setInterval(() => {
          if (Date.now() > deadline) process.exit(1)
          if (!fs.existsSync('go')) return
          clearInterval(timer)
          process.stdout.write(Buffer.alloc(3 * 1024 * 1024, 65), () => {
            process.stderr.write(Buffer.alloc(4 * 1024 * 1024, 66), () => fs.writeFileSync('done', 'ok'))
          })
        }, 20)
      `
      )
      const moduleUrl = pathToFileURL(resolve('packages/open-science/launch-log.mjs')).href
      const launcher = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import { spawn } from 'node:child_process'
        import { closeSync, openSync } from 'node:fs'
        import { startLaunchLogReader } from ${JSON.stringify(moduleUrl)}
        const fd = openSync('launch.log', 'wx', 0o600)
        const capture = await startLaunchLogReader(process.execPath, fd, {entryPath: 'writer.cjs', packaged: true})
        closeSync(fd)
        const child = spawn(process.execPath, ['writer.cjs'], {
          detached: true, windowsHide: true, stdio: ['ignore', capture.input, capture.input]
        })
        child.unref()
        capture.input.destroy()
        capture.control.destroy()
      `
        ],
        { cwd: directory, stdio: 'ignore', windowsHide: true }
      )
      expect(await once(launcher, 'exit')).toEqual([0, null])
      await writeFile(join(directory, 'go'), '')
      await vi.waitFor(
        async () => expect(await readFile(join(directory, 'done'), 'utf8')).toBe('ok'),
        { timeout: 5000 }
      )
      const output = await readFile(path)
      expect(output.length).toBe(5 * 1024 * 1024)
      expect(output[0]).toBe(65)
      expect(output.at(-1)).toBe(66)
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5 })
    }
  }, 15000)

  it('bounds startup diagnostics even when the daemon emits one long line', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'open-science-cli-tail-'))
    const path = join(directory, 'daemon.log')
    try {
      await writeFile(path, 'x'.repeat(128 * 1024) + '\r\nlatest error')
      const tail = await readLogTail(path)
      expect(tail.length).toBeLessThanOrEqual(64 * 1024)
      expect(tail).toMatch(/x\nlatest error$/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('refuses to overwrite another launch diagnostic log', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'open-science-cli-log-'))
    const logPath = join(directory, 'cli-daemon.log')
    try {
      await writeFile(logPath, 'stale SUID sandbox failure')

      expect(() => openLaunchLog(logPath)).toThrow()
      await expect(readFile(logPath, 'utf8')).resolves.toBe('stale SUID sandbox failure')
      const fresh = join(directory, 'unique-launch.log')
      closeSync(openLaunchLog(fresh))
      await expect(readFile(fresh, 'utf8')).resolves.toBe('')
    } finally {
      await rm(directory, { recursive: true })
    }
  })

  it('rejects a credential store selection when a daemon is already running', async () => {
    const deps = makeDeps()
    await expect(startCommand({ credentialStore: 'file' }, deps)).rejects.toThrow('already running')
    expect(deps.log).not.toHaveBeenCalled()
  })

  it.each(['darwin', 'win32'])('rejects file storage before startup on %s', (platform) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }))
    expect(() => parseCliArgs(['start', '--credential-store=file'])).toThrow(
      'supported only on Linux'
    )
    expect(parseCliArgs(['start', '--credential-store=os']).options.credentialStore).toBe('os')
  })

  it('validates and forwards explicit credential storage without changing the default', () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
    for (const args of [['--credential-store=file'], ['--credential-store', 'file']]) {
      expect(parseCliArgs(['start', ...args]).options.credentialStore).toBe('file')
    }
    expect(() => parseCliArgs(['start', '--credential-store=auto'])).toThrow()
    expect(() => parseCliArgs(['run', '--credential-store=file'])).toThrow()
    expect(() =>
      parseCliArgs(['start', '--credential-store=file', '--credential-store', 'os'])
    ).toThrow()
    expect(
      buildBackendLaunchArgs({ entry: 'backend.cjs' }, { credentialStore: 'file' }, 44100)
    ).toEqual(['backend.cjs', '--credential-store=file', '--serve=44100'])
    expect(buildBackendLaunchArgs({ entry: 'backend.cjs' }, {}, 44100).join(' ')).not.toContain(
      'credential-store'
    )
  })

  it('uses the same Node entry with explicit development and vault settings', () => {
    expect(
      buildBackendLaunchArgs(
        { entry: 'backend.cjs', development: true },
        { passwordStore: 'gnome-libsecret' },
        44100
      )
    ).toEqual(['backend.cjs', '--development', '--password-store=gnome-libsecret', '--serve=44100'])
  })

  it('allows a cold service to become ready after thirty seconds', async () => {
    let now = 0
    const deps = makeDeps({
      now: vi.fn(() => now),
      sleep: vi.fn(async (ms: number) => {
        now += ms
      }),
      findServiceState: vi.fn(async () => (now >= 45_000 ? RUNNING_STATE : undefined))
    })
    await expect(waitForStartup('/tmp/os-config', new EventEmitter(), deps)).resolves.toEqual({
      kind: 'ready',
      state: RUNNING_STATE
    })
    expect(now).toBe(45_000)
    expect(parseCliArgs(['start', '--timeout-ms', '60000']).options.timeoutMs).toBe(60_000)
    expect(() => parseCliArgs(['start', '--timeout-ms', '1', '--cancel-on-timeout'])).toThrow()
  })

  it('stops waiting as soon as the packaged app exits', async () => {
    const child = new EventEmitter()
    const deps = makeDeps({
      findServiceState: vi.fn().mockImplementation(() => {
        child.emit('exit', 1, null)
        return Promise.resolve(undefined)
      })
    })

    await expect(waitForStartup('/tmp/os-config', child, deps, 30_000)).resolves.toEqual({
      kind: 'exit',
      code: 1,
      signal: null
    })
    expect(deps.sleep).not.toHaveBeenCalled()
  })

  it('waits for the winner of concurrent directory ownership', async () => {
    const child = new EventEmitter()
    const findServiceState = vi
      .fn()
      .mockImplementationOnce(() => {
        child.emit('exit', 75, null)
        return Promise.resolve(undefined)
      })
      .mockResolvedValue(RUNNING_STATE)
    const deps = makeDeps({ findServiceState })

    await expect(waitForStartup('/tmp/os-config', child, deps, 30_000)).resolves.toEqual({
      kind: 'ready',
      state: RUNNING_STATE
    })
    expect(findServiceState).toHaveBeenCalledTimes(2)
  })

  it('reports the Node process exit and keeps raw startup details in the local log', () => {
    const message = formatStartupFailure(
      { kind: 'exit', code: 1, signal: null },
      'OS vault is locked'
    )
    expect(message).toContain('exit code 1')
    expect(message).toContain('Inspect the local startup log for details.')
    expect(message).not.toContain('OS vault is locked')
    expect(message).not.toContain('--no-sandbox')
  })
})

describe('stopCommand', () => {
  it('reports not running and does nothing when no live daemon is found', async () => {
    const deps = makeDeps({ findServiceState: vi.fn().mockResolvedValue(undefined) })
    await stopCommand({}, deps)
    expect(deps.log).toHaveBeenCalledWith('Open-Science is not running.')
    expect(deps.fetch).not.toHaveBeenCalled()
    expect(deps.removeState).not.toHaveBeenCalled()
  })

  it('requests legacy shutdown but does not treat the old recorded PID disappearing as exact exit proof', async () => {
    // Alive at findCurrentState, then gone on the first graceful poll.
    const isAlive = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    const deps = makeDeps({ isAlive })
    await stopCommand({}, deps)

    expect(deps.fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:44100/api/shutdown',
      expect.objectContaining({ method: 'POST' })
    )
    expect(deps.forceKill).not.toHaveBeenCalled()
    expect(deps.removeState).not.toHaveBeenCalled()
    expect(deps.log).toHaveBeenCalledWith(
      expect.stringContaining('Shutdown requested; completion is unconfirmed')
    )
    expect(process.exitCode).toBe(1)
  })

  it('does not signal, remove state or claim completion when a legacy process remains live', async () => {
    const deps = makeDeps({ isAlive: vi.fn().mockReturnValue(true) })
    await stopCommand({}, deps)
    expect(process.exitCode).toBe(1)

    expect(deps.forceKill).not.toHaveBeenCalled()
    expect(deps.removeState).not.toHaveBeenCalled()
    expect(deps.log).not.toHaveBeenCalledWith('Open-Science stopped.')
  })

  it('fails closed without signalling when the authenticated shutdown request fails', async () => {
    const deps = makeDeps({
      isAlive: vi.fn().mockReturnValue(true),
      fetch: vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/api/bootstrap'))
          return { ok: true, json: async () => ({ configRoot: RUNNING_STATE.configRoot }) }
        throw new Error('connection refused')
      })
    })
    await expect(stopCommand({}, deps)).rejects.toThrow(
      /authenticated shutdown request was not accepted/
    )
    expect(deps.warn).toHaveBeenCalledWith(expect.stringContaining('Graceful shutdown failed'))
    expect(deps.forceKill).not.toHaveBeenCalled()
    expect(deps.removeState).not.toHaveBeenCalled()
  })

  it('does not force-kill an unrelated live process when stale state contains its reused PID', async () => {
    const configRoot = await mkdtemp(join(tmpdir(), 'open-science-cli-stale-pid-'))
    const forceKill = vi.fn()
    try {
      // Reproduce PID reuse deterministically: this state belongs to a long-gone daemon, while its PID
      // now names the unrelated Vitest process. The real liveness probe therefore reports the PID alive.
      await writeFile(
        join(configRoot, STATE_FILE),
        JSON.stringify({
          pid: process.pid,
          port: 44100,
          startedAt: '2000-01-01T00:00:00.000Z',
          appVersion: '0.0.0',
          configRoot,
          attached: false
        })
      )
      const deps = makeDeps({
        findServiceState: vi.fn((options) => findServiceState(options)),
        isAlive: vi.fn(isProcessAlive),
        forceKill,
        fetch: vi.fn().mockRejectedValue(new Error('connection refused'))
      })

      await expect(stopCommand({ configRoot }, deps)).rejects.toThrow(
        /could not prove its Config Root/
      )

      expect(isProcessAlive(process.pid)).toBe(true)
      expect(forceKill).not.toHaveBeenCalled()
      expect(deps.removeState).not.toHaveBeenCalled()
    } finally {
      await rm(configRoot, { recursive: true })
    }
  })

  it('stops only the web service and never kills the pid when the state is attached', async () => {
    // Attached = the web service rides on the running desktop app. The /api/shutdown request succeeds,
    // then the health-check endpoint stops responding (service down) — the app process itself stays up.
    let stopped = false
    const deps = makeDeps({
      findServiceState: vi.fn().mockResolvedValue({ ...RUNNING_STATE, attached: true }),
      fetch: vi.fn().mockImplementation(async (url: string) => {
        if (String(url).endsWith('/api/shutdown')) {
          stopped = true
          return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
        }
        if (!stopped)
          return { ok: true, json: async () => ({ configRoot: RUNNING_STATE.configRoot }) }
        throw new Error('connection refused')
      })
    })

    await stopCommand({}, deps)

    expect(deps.fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:44100/api/shutdown',
      expect.objectContaining({ method: 'POST' })
    )
    // The pid is the user's app — it must never be signalled.
    expect(deps.forceKill).not.toHaveBeenCalled()
    expect(deps.removeState).not.toHaveBeenCalled()
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('older service protocol'))
    expect(process.exitCode).toBe(1)
  })

  it('retains attached state when the authenticated shutdown request is not accepted', async () => {
    const deps = makeDeps({
      findServiceState: vi.fn().mockResolvedValue({ ...RUNNING_STATE, attached: true }),
      fetch: vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/api/bootstrap'))
          return { ok: true, json: async () => ({ configRoot: RUNNING_STATE.configRoot }) }
        throw new Error('connection refused')
      })
    })

    await expect(stopCommand({}, deps)).rejects.toThrow(
      /authenticated shutdown request was not accepted/
    )
    expect(deps.forceKill).not.toHaveBeenCalled()
    expect(deps.removeState).not.toHaveBeenCalled()
  })

  it('keeps an accepted attached legacy shutdown unconfirmed without killing its App', async () => {
    // Attached, but the service keeps answering health checks (never stops). We must fail rather than
    // escalate to a force-kill, because that pid is the desktop app, not a daemon we own.
    const deps = makeDeps({
      findServiceState: vi.fn().mockResolvedValue({ ...RUNNING_STATE, attached: true })
    })

    await stopCommand({}, deps)
    expect(process.exitCode).toBe(1)
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining('completion is unconfirmed'))
    expect(deps.forceKill).not.toHaveBeenCalled()
    expect(deps.removeState).not.toHaveBeenCalled()
  })
})

describe('statusCommand', () => {
  it('prints the running status and clears the error exit code', async () => {
    const deps = makeDeps()
    await statusCommand({}, deps)
    expect(deps.log).toHaveBeenCalledWith(
      expect.stringContaining('is running (PID 4242, port 44100)')
    )
    expect(deps.log.mock.calls.flat().join('\n')).not.toContain('token-abc')
    expect(process.exitCode).toBeUndefined()
  })

  it('prints not running and sets a non-zero exit code when the daemon is down', async () => {
    const deps = makeDeps({ findServiceState: vi.fn().mockResolvedValue(undefined) })
    await statusCommand({}, deps)
    expect(deps.log).toHaveBeenCalledWith('Open-Science is not running.')
    expect(process.exitCode).toBe(1)
  })

  it('emits machine-readable JSON with --json', async () => {
    const deps = makeDeps()
    await statusCommand({ json: true }, deps)
    const payload = JSON.parse(deps.log.mock.calls[0][0])
    expect(payload).toMatchObject({ running: true, pid: 4242, port: 44100 })
    expect(payload.url).toBeUndefined()
  })
})

describe('urlCommand', () => {
  it('prints the authenticated URL when running', async () => {
    const deps = makeDeps()
    await urlCommand({}, deps)
    expect(deps.log).toHaveBeenCalledWith('http://127.0.0.1:44100/?token=token-abc')
  })

  it('throws when the daemon is not running', async () => {
    const deps = makeDeps({ isAlive: vi.fn().mockReturnValue(false) })
    await expect(urlCommand({}, deps)).rejects.toThrow('Open-Science is not running.')
  })
})
