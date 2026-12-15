import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import {
  getServiceStatus,
  requireStandaloneStartupHandoff,
  startService,
  stopService
} from './service-control.mjs'

const cleanup: string[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

const profile = async (state: Record<string, unknown>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'open-science-service-control-'))
  cleanup.push(root)
  await writeFile(join(root, 'web-service.json'), JSON.stringify(state))
  await writeFile(join(root, 'web-token'), 'test-token\n')
  return root
}

it('returns an executable host handoff for sandboxed service shutdown', () => {
  vi.stubEnv('CODEBUDDY_SANDBOX_BROKER_TOOL_CALL_ID', 'sandboxed-terminal-fixture')
  try {
    expect(() =>
      requireStandaloneStartupHandoff({
        configRoot: 'C:\\profiles\\research',
        operation: 'stop'
      })
    ).toThrow(
      expect.objectContaining({
        code: 'host_service_start_requires_handoff',
        handoff: {
          action: 'run_terminal',
          owner: 'user',
          executable: process.execPath,
          argv: [
            fileURLToPath(new URL('./cli.mjs', import.meta.url)),
            'stop',
            '--profile',
            'C:\\profiles\\research'
          ]
        }
      })
    )
  } finally {
    vi.unstubAllEnvs()
  }
})

it.each([
  ['NODE_OPTIONS', '--require=node-safe-delete-shim.cjs'],
  [
    'NODE_OPTIONS',
    '--require="C:/Program Files/WorkBuddy/resources/app.asar.unpacked/cli/vendor/shim/genie-safe-delete.cjs"'
  ],
  [
    'NODE_OPTIONS',
    '--require="C:\\WorkBuddy\\cli\\vendor\\sandbox-center-runtime-kit\\shim\\node-language-shim.cjs"'
  ],
  ['CODEBUDDY_SAFE_DELETE_BULK_GUARD', 'C:\\WorkBuddy\\shim\\safe-delete-bulk-guard.cjs']
])('hands off when %s marks a WorkBuddy deletion guard without a broker ID', (key, value) => {
  vi.stubEnv('CODEBUDDY_SANDBOX_BROKER_TOOL_CALL_ID', undefined)
  vi.stubEnv('CODEBUDDY_SAFE_DELETE_BULK_GUARD', undefined)
  vi.stubEnv('NODE_OPTIONS', undefined)
  vi.stubEnv(key, value)
  try {
    expect(() => requireStandaloneStartupHandoff()).toThrow(
      expect.objectContaining({ code: 'host_service_start_requires_handoff' })
    )
  } finally {
    vi.unstubAllEnvs()
  }
})

it('reports a stopped Profile without probing or starting a backend', async () => {
  const root = await mkdtemp(join(tmpdir(), 'open-science-service-stopped-'))
  cleanup.push(root)
  const fetch = vi.fn()

  await expect(getServiceStatus({ configRoot: root, fetch })).resolves.toMatchObject({
    status: 'stopped',
    profile: root,
    instance: null
  })
  expect(fetch).not.toHaveBeenCalled()
})

it('distinguishes an alive but unreachable service from a stopped process', async () => {
  const root = await profile({ pid: process.pid, port: 43123, startedAt: '2026-01-01T00:00:00Z' })
  const fetch = vi.fn().mockRejectedValue(new Error('connection refused'))

  await expect(getServiceStatus({ configRoot: root, fetch })).resolves.toMatchObject({
    status: 'unconfirmed',
    profile: root,
    instance: { pid: process.pid, port: 43123 },
    reason: 'process_unreachable'
  })
  expect(fetch).toHaveBeenCalledOnce()
})

it('reports a corrupt owner record as a Profile failure instead of a stopped service', async () => {
  const root = await mkdtemp(join(tmpdir(), 'open-science-service-corrupt-owner-'))
  cleanup.push(root)
  await writeFile(join(root, 'runtime-owner.json'), '{invalid-json')
  const fetch = vi.fn()

  await expect(getServiceStatus({ configRoot: root, fetch })).resolves.toMatchObject({
    status: 'unconfirmed',
    profile: root,
    reason: 'profile_read_failed',
    next: [{ action: 'check_profile' }]
  })
  expect(fetch).not.toHaveBeenCalled()
})

it('checks the configured default Profile for a corrupt owner record', async () => {
  const root = await mkdtemp(join(tmpdir(), 'open-science-service-default-owner-'))
  cleanup.push(root)
  await writeFile(join(root, 'runtime-owner.json'), '{invalid-json')
  vi.stubEnv('OPEN_SCIENCE_CONFIG_ROOT', root)
  try {
    await expect(getServiceStatus()).resolves.toMatchObject({
      status: 'unconfirmed',
      profile: root,
      reason: 'profile_read_failed'
    })
  } finally {
    vi.unstubAllEnvs()
  }
})

it('keeps a corrupt owner record unconfirmed after the backend responds', async () => {
  const root = await profile({
    pid: process.pid,
    port: 43123,
    startedAt: '2026-01-01T00:00:00Z'
  })
  await writeFile(join(root, 'runtime-owner.json'), '{invalid-json')
  const fetch = vi.fn(async (url: string) => {
    if (new URL(url).pathname === '/api/bootstrap') return Response.json({ configRoot: root })
    throw new Error('The owner endpoint is unavailable.')
  })

  await expect(getServiceStatus({ configRoot: root, fetch })).resolves.toMatchObject({
    status: 'unconfirmed',
    profile: root,
    reason: 'profile_read_failed',
    lifetime: 'unknown',
    next: [{ action: 'check_profile' }]
  })
})

it('reports a running authenticated instance without changing service state', async () => {
  const root = await profile({
    pid: process.pid,
    port: 43123,
    generation: 'generation-1',
    startedAt: '2026-01-01T00:00:00Z'
  })
  const fetch = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ configRoot: root, version: '1.3.6' }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  )

  await expect(getServiceStatus({ configRoot: root, fetch })).resolves.toMatchObject({
    status: 'running',
    profile: root,
    instance: { pid: process.pid, port: 43123, generation: 'generation-1' },
    version: '1.3.6',
    lifetime: 'unknown'
  })
})

it('reports authenticated App holds and persistent running for the observed instance', async () => {
  const generation = 'd1ed69cd-9883-452a-9ddd-e67c4a530a1e'
  const serviceGeneration = '042a3798-beda-4e60-9d8a-179223668d45'
  const root = await profile({ pid: process.pid, port: 43123, startedAt: '2026-01-01T00:00:00Z' })
  await writeFile(
    join(root, 'runtime-owner.json'),
    JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      port: 43124,
      generation,
      desktop: { generation: serviceGeneration, version: '1.3.5' }
    })
  )
  const lifetime = {
    version: 1,
    generation: serviceGeneration,
    apps: 1,
    explicit: false,
    stopping: false
  }
  let ownerPid = process.pid
  const fetch = vi.fn(async (url: string) => {
    if (new URL(url).pathname === '/api/bootstrap') return Response.json({ configRoot: root })
    return Response.json({
      pid: ownerPid,
      generation,
      desktopGeneration: serviceGeneration,
      startupOptions: {
        configRoot: root,
        dataRoot: root,
        profilePath: root,
        host: '127.0.0.1',
        port: 0,
        credentialStore: 'os'
      },
      lifetime
    })
  })
  await expect(getServiceStatus({ configRoot: root, fetch })).resolves.toMatchObject({
    status: 'running',
    lifetime
  })
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/api/bootstrap',
    '/owner'
  ])
  ownerPid += 1
  await expect(getServiceStatus({ configRoot: root, fetch })).resolves.toMatchObject({
    status: 'running',
    lifetime: 'unknown'
  })
})

it('requires an explicit startup callback and preserves reuse information', async () => {
  await expect(startService({ configRoot: '/profile' })).rejects.toMatchObject({
    code: 'unsupported_capability'
  })
  await expect(
    startService({
      configRoot: '/profile',
      start: async () => ({ configRoot: '/profile', started: false })
    })
  ).resolves.toMatchObject({ status: 'running', profile: '/profile', started: false })
})

it('requires an explicit stop mode and relays the current instance', async () => {
  const root = await profile({
    pid: process.pid,
    port: 43123,
    generation: 'generation-1',
    startedAt: '2026-01-01T00:00:00Z'
  })
  const stop = vi.fn(async ({ mode, instance }: { mode: string; instance: unknown }) => ({
    status: 'stopped',
    mode,
    instance
  }))
  await expect(
    stopService({
      configRoot: root,
      mode: 'force',
      instance: { pid: process.pid, port: 43123, generation: 'generation-1' },
      stop
    })
  ).resolves.toEqual({
    status: 'stopped',
    mode: 'force',
    instance: { pid: process.pid, port: 43123, generation: 'generation-1' }
  })
  expect(stop).toHaveBeenCalledWith({
    mode: 'force',
    instance: { pid: process.pid, port: 43123, generation: 'generation-1' },
    requireIdle: false,
    signal: undefined
  })
  await expect(
    stopService({
      configRoot: root,
      mode: 'normal',
      instance: { pid: process.pid, port: 43124 },
      stop
    })
  ).rejects.toMatchObject({ code: 'state_conflict', status: 409 })
  await expect(stopService({ configRoot: root, mode: 'normal', stop })).rejects.toMatchObject({
    code: 'invalid_request'
  })
  await expect(stopService({ mode: 'unknown', stop })).rejects.toMatchObject({
    code: 'invalid_request'
  })
})

it('reports already-stopped when the state record has no live process', async () => {
  const root = await profile({ pid: 999_999, port: 43123, startedAt: '2026-01-01T00:00:00Z' })
  const stop = vi.fn()

  await expect(
    stopService({ configRoot: root, mode: 'normal', instance: { pid: 999_999, port: 43123 }, stop })
  ).resolves.toEqual({ status: 'already-stopped', mode: 'normal', instance: null })
  expect(stop).not.toHaveBeenCalled()
})
