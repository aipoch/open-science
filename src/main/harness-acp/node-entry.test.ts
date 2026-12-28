import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { pruneHarnessHelperLogs } from './helper-log'

const { runHarnessAcp, initLogger, flushLogs } = vi.hoisted(() => ({
  runHarnessAcp: vi.fn(async () => undefined),
  initLogger: vi.fn(),
  flushLogs: vi.fn(async () => ({ failed: false }))
}))

vi.mock('./entry', () => ({ runHarnessAcp }))
vi.mock('@aipoch/diagnostics/node', () => ({ initLogger, flushLogs }))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
  runHarnessAcp.mockClear()
  initLogger.mockClear()
  flushLogs.mockClear()
})

it('initializes the host log before starting the ACP helper', async () => {
  const home = resolve('fixture-home')
  vi.stubEnv('OPEN_SCIENCE_HOST_HOME', home)
  vi.stubEnv('OPEN_SCIENCE_HOST_PACKAGED', '0')
  vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', '')
  vi.stubEnv('OPEN_SCIENCE_CONFIG_ROOT', '')
  vi.stubEnv('OPEN_SCIENCE_STORAGE_ROOT', '')
  await import('./node-entry')
  expect(initLogger).toHaveBeenCalledWith({
    logDir: join(home, '.open-science-project', 'logs'),
    fileName: expect.stringMatching(/^harness-\d+-\d+\.log$/),
    maxBytes: 1024 * 1024,
    maxFiles: 1,
    mirrorToConsole: false
  })
  expect(runHarnessAcp).toHaveBeenCalledWith(process.argv)
})

it('honors the config root propagated to the helper', async () => {
  const home = resolve('fixture-home')
  const configRoot = resolve('fixture-profile')
  vi.stubEnv('OPEN_SCIENCE_HOST_HOME', home)
  vi.stubEnv('OPEN_SCIENCE_HOST_PACKAGED', '0')
  vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', '')
  vi.stubEnv('OPEN_SCIENCE_CONFIG_ROOT', configRoot)
  vi.stubEnv('OPEN_SCIENCE_STORAGE_ROOT', '')
  await import('./node-entry')
  expect(initLogger).toHaveBeenCalledWith({
    logDir: join(configRoot, 'logs'),
    fileName: expect.stringMatching(/^harness-\d+-\d+\.log$/),
    maxBytes: 1024 * 1024,
    maxFiles: 1,
    mirrorToConsole: false
  })
})

it('preserves logs of running helpers during retention pruning', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-helper-logs-'))
  try {
    const current = 'harness-999-1700000009999.log'
    const active = 'harness-424242-1700000000000.log'
    for (let index = 0; index < 60; index++)
      await writeFile(join(directory, `harness-${1000 + index}-${1700000001000 + index}.log`), '')
    await writeFile(join(directory, active), 'active helper failure')
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid: number) => {
      if (pid === 424242) return true
      throw Object.assign(new Error('gone'), { code: 'ESRCH' })
    })
    try {
      await pruneHarnessHelperLogs(directory, current)
    } finally {
      kill.mockRestore()
    }
    const remaining = await readdir(directory)
    expect(remaining).toContain(active)
    expect(remaining).not.toContain(`harness-1000-${1700000001000}.log`)
    expect(remaining.length).toBeLessThanOrEqual(51)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('drains helper diagnostics before exiting on a fatal error', async () => {
  vi.stubEnv('OPEN_SCIENCE_HOST_HOME', resolve('fixture-home'))
  vi.stubEnv('OPEN_SCIENCE_HOST_PACKAGED', '0')
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const order: string[] = []
  flushLogs.mockImplementation(async () => {
    order.push('flush')
    return { failed: false }
  })
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
    order.push('exit')
    return undefined as never
  }) as never)
  runHarnessAcp.mockRejectedValueOnce(new Error('fatal helper error'))
  try {
    await import('./node-entry')
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1))
    expect(order).toEqual(['flush', 'exit'])
  } finally {
    flushLogs.mockImplementation(async () => ({ failed: false }))
    stderr.mockRestore()
    exit.mockRestore()
  }
})
