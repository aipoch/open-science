import { afterEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_SERVICE_STOP_BUDGET_MS } from './local-service-lifetime'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  attachDiscoveredDesktopBackend,
  discoverDesktopBackend,
  desktopBackendPaths,
  DesktopRuntimeStoppingError
} from './desktop-runtime-launcher'
import type { DesktopRuntimeClient } from './desktop-runtime-client'
import { createDesktopPreviewProxy } from './desktop-preview-proxy'
const recoveryMocks = vi.hoisted(() => ({ connect: vi.fn() }))
vi.mock('./desktop-runtime-client', () => ({ connectDesktopRuntime: recoveryMocks.connect }))
const directories: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  recoveryMocks.connect.mockReset()
  vi.unstubAllGlobals()
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true })
})
function proof(
  root: string,
  owner: { generation: string; pid: number; desktop: { generation: string } }
): object {
  return {
    generation: owner.generation,
    pid: owner.pid,
    desktopGeneration: owner.desktop.generation,
    startupOptions: {
      configRoot: root,
      dataRoot: root,
      profilePath: root,
      port: 0,
      host: '127.0.0.1',
      credentialStore: 'os'
    }
  }
}
function legacyProof(owner: { generation: string; pid: number }): object {
  return { generation: owner.generation, pid: owner.pid }
}
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'desktop-launch-'))
  directories.push(root)
  const owner = {
    schemaVersion: 1,
    generation: randomUUID(),
    pid: 123,
    host: 'node',
    port: 40000,
    desktop: {
      path: join(root, 'runtime.sock'),
      generation: randomUUID(),
      secret: 'a'.repeat(64),
      version: 'test'
    }
  }
  await writeFile(join(root, 'runtime-owner.json'), JSON.stringify(owner))
  await writeFile(join(root, 'web-token'), 'b'.repeat(43))
  const fetcher = vi
    .fn()
    .mockImplementation(async () => new Response(JSON.stringify(proof(root, owner))))
  vi.stubGlobal('fetch', fetcher)
  return { root, owner, fetcher }
}
describe('desktop backend discovery', () => {
  it('leaves an incompatible idle desktop alone during recovery discovery', async () => {
    const { root, owner, fetcher } = await fixture()
    fetcher.mockImplementation(async () =>
      Response.json({
        ...proof(root, owner),
        launch: 'desktop',
        lifetime: { explicit: false, apps: 0 }
      })
    )
    const attach = vi.fn()
    await expect(
      attachDiscoveredDesktopBackend(root, 'new', new AbortController().signal, attach)
    ).rejects.toMatchObject({ issue: { reason: 'version-mismatch' } })
    expect(fetcher).toHaveBeenCalledOnce()
    expect(attach).not.toHaveBeenCalled()
    expect(recoveryMocks.connect).not.toHaveBeenCalled()
  })

  it('closes a discovered socket if its authenticated PID differs from the owner proof', async () => {
    const { root, owner } = await fixture()
    const close = vi.fn()
    const attach = vi.fn(
      async () =>
        ({
          processId: () => owner.pid + 1,
          close
        }) as unknown as DesktopRuntimeClient
    )
    await expect(
      attachDiscoveredDesktopBackend(root, 'test', new AbortController().signal, attach)
    ).rejects.toThrow('process changed during discovery')
    expect(attach).toHaveBeenCalledWith({ endpoint: owner.desktop })
    expect(close).toHaveBeenCalledOnce()
  })

  it.each([false, true])(
    'retires an old desktop service and preserves modern authentication grace: %s',
    async (modern) => {
      const { root, owner, fetcher } = await fixture()
      if (modern) {
        fetcher.mockImplementation(async () =>
          Response.json({
            ...proof(root, owner),
            launch: 'desktop',
            lifetime: { explicit: false, apps: 0 }
          })
        )
        vi.useFakeTimers()
      }
      const release = vi.fn()
      const stopRuntime = vi.fn(async () => ({ release }))
      const lifecycle = vi.fn(async (request: { operation: string }) => {
        if (modern && request.operation === 'prepare')
          await new Promise((resolve) => setTimeout(resolve, 14_000))
        return {
          sessions: [{ id: 'borrowed-cli-work' }],
          fingerprint: 'work',
          migrationActive: false,
          packageTransferActive: false
        }
      })
      recoveryMocks.connect.mockResolvedValue({
        runtimeInfo: () => ({
          startupOptions: { configRoot: root },
          entryPath: '/fixture/backend.cjs',
          launch: 'desktop',
          control: 'granted',
          ...(modern ? { lifetime: { explicit: false, apps: 1 } } : {})
        }),
        lifecycle,
        refreshControl: vi.fn(),
        stopRuntime,
        close: vi.fn()
      })
      const discovering = discoverDesktopBackend(
        root,
        'new',
        {
          inspect: async () => ({
            commandLine: '/fixture/backend.cjs',
            birthToken: 'fixture',
            parentPid: 1
          })
        },
        '/fixture/backend.cjs'
      )
      if (modern) {
        await vi.waitFor(() =>
          expect(lifecycle).toHaveBeenCalledWith(expect.objectContaining({ operation: 'prepare' }))
        )
        await vi.advanceTimersByTimeAsync(14_000)
      }
      await expect(discovering).resolves.toBeUndefined()
      expect(stopRuntime).toHaveBeenCalledWith('restart', {
        requireCleanExit: false,
        ...(modern ? { deadlineAt: expect.any(Number) } : {})
      })
      if (modern) {
        const deadline = (
          stopRuntime.mock.calls[0] as unknown as [string, { deadlineAt: number }]
        )[1].deadlineAt
        expect(deadline - Date.now()).toBeGreaterThan(LOCAL_SERVICE_STOP_BUDGET_MS - 15_000)
      }
      expect(lifecycle).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'prepare',
          fingerprint: 'work',
          deadlineAt: expect.any(Number)
        })
      )
      expect(release).toHaveBeenCalledOnce()
    }
  )

  it.each(['cli', 'held', 'unknown'])(
    'requires consent for old service with %s origin or control',
    async (kind) => {
      const { root } = await fixture()
      const stopRuntime = vi.fn()
      recoveryMocks.connect.mockResolvedValue({
        runtimeInfo: () => ({
          startupOptions: { configRoot: root },
          entryPath: '/fixture/backend.cjs',
          launch: kind === 'cli' ? 'cli' : 'desktop',
          control: kind === 'held' ? 'held' : kind === 'unknown' ? undefined : 'granted'
        }),
        stopRuntime,
        close: vi.fn()
      })
      await expect(
        discoverDesktopBackend(root, 'new', undefined, '/fixture/backend.cjs')
      ).rejects.toMatchObject({ issue: { canStop: true } })
      expect(stopRuntime).not.toHaveBeenCalled()
    }
  )
  it('reuses a compatible authenticated service from another installation path', async () => {
    const { root, owner, fetcher } = await fixture()
    fetcher.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            ...proof(root, owner),
            entryPath: '/another/installation/backend/index.cjs'
          })
        )
    )
    await expect(
      discoverDesktopBackend(root, 'test', undefined, '/current/backend/index.cjs')
    ).resolves.toEqual(owner.desktop)
    expect(recoveryMocks.connect).not.toHaveBeenCalled()
  })

  it('does not stop an initially unused service after a new independent hold wins retirement', async () => {
    const { root, owner, fetcher } = await fixture()
    fetcher.mockImplementation(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith('/owner')
              ? {
                  ...proof(root, owner),
                  launch: 'desktop',
                  lifetime: { explicit: false, apps: 0 }
                }
              : {
                  pid: owner.pid,
                  generation: owner.generation,
                  lifetime: {
                    generation: owner.desktop.generation,
                    stopping: false,
                    explicit: true
                  }
                }
          )
        )
    )
    recoveryMocks.connect.mockRejectedValue(new Error('desktop endpoint unavailable'))
    await expect(
      discoverDesktopBackend(
        root,
        'test',
        {
          inspect: async () => ({
            commandLine: '/fixture/backend/index.cjs',
            birthToken: 'verified',
            parentPid: 1
          })
        },
        '/fixture/backend/index.cjs',
        true
      )
    ).resolves.toEqual(owner.desktop)
    expect(fetcher).toHaveBeenCalledWith(
      expect.stringContaining('/service/retire'),
      expect.objectContaining({ method: 'POST' })
    )
  })

  it('checks preserved credential configuration before retiring a same-version residue', async () => {
    const { root, owner, fetcher } = await fixture()
    fetcher.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            ...proof(root, owner),
            launch: 'desktop',
            lifetime: { explicit: false, apps: 0 }
          })
        )
    )
    const verify = vi.fn(() => {
      throw new Error('Credential profile differs')
    })
    await expect(
      discoverDesktopBackend(
        root,
        'test',
        {
          inspect: async () => ({
            birthToken: 'verified',
            parentPid: 1,
            commandLine: '/fixture/backend.cjs'
          })
        },
        '/fixture/backend.cjs',
        true,
        undefined,
        undefined,
        verify
      )
    ).rejects.toThrow('Credential profile differs')
    expect(verify).toHaveBeenCalledOnce()
    expect(recoveryMocks.connect).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('authenticates the recorded generation before returning its private attachment', async () => {
    const { root, owner, fetcher } = await fixture()
    await expect(discoverDesktopBackend(root, 'test')).resolves.toEqual(owner.desktop)
    expect(fetcher).toHaveBeenCalledWith(
      'http://127.0.0.1:40000/owner',
      expect.objectContaining({
        headers: {
          authorization: `Bearer ${'b'.repeat(43)}`,
          'x-open-science-runtime-generation': owner.generation
        },
        redirect: 'error'
      })
    )
  })
  it.each(['pid', 'generation'] as const)(
    'ignores stale %s evidence without deleting records',
    async (field) => {
      const { root, owner, fetcher } = await fixture()
      fetcher.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            generation: owner.generation,
            pid: owner.pid,
            [field]: field === 'pid' ? 999 : randomUUID()
          })
        )
      )
      await expect(discoverDesktopBackend(root, 'test')).resolves.toBeUndefined()
      await expect(discoverDesktopBackend(root, 'test')).resolves.toEqual(owner.desktop)
    }
  )
  it('reports a same-version service that predates startup options as a legacy service', async () => {
    const { root, owner, fetcher } = await fixture()
    fetcher.mockImplementation(
      async () => new Response(JSON.stringify({ generation: owner.generation, pid: owner.pid }))
    )
    await expect(discoverDesktopBackend(root, 'test')).rejects.toMatchObject({
      issue: { reason: 'legacy-service', canStop: true, canRecover: true }
    })
  })
  it('rejects an authenticated server version mismatch and a legacy Electron writer', async () => {
    const { root, owner, fetcher } = await fixture()
    await expect(discoverDesktopBackend(root, 'different')).rejects.toMatchObject({
      issue: { reason: 'version-mismatch', canStop: true }
    })
    await writeFile(
      join(root, 'runtime-owner.json'),
      JSON.stringify({ ...owner, host: 'electron', desktop: undefined })
    )
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ generation: owner.generation, pid: owner.pid }))
    )
    await expect(discoverDesktopBackend(root, 'test')).rejects.toMatchObject({
      issue: { reason: 'legacy-service', canStop: true, canRecover: true }
    })
  })
  it('force-stops a verified legacy service when graceful control is unavailable', async () => {
    const { root, owner, fetcher } = await fixture()
    owner.pid = process.pid
    await writeFile(join(root, 'runtime-owner.json'), JSON.stringify(owner))
    let alive = true
    const signals: string[] = []
    fetcher.mockImplementation(async () => new Response(JSON.stringify(legacyProof(owner))))
    const error = await discoverDesktopBackend(root, 'different', {
      selfPid: -1,
      proveOwner: async () => true,
      inspect: async () => ({
        birthToken: 'test-birth',
        commandLine: '/r/node /r/backend/out/backend/index.cjs --desktop',
        parentPid: 1
      }),
      lockHeld: () => alive,
      isAlive: () => alive,
      signal: async (_pid, mode) => {
        signals.push(mode)
        if (mode === 'kill') alive = false
      },
      graceMs: 100,
      settleMs: 100
    }).catch((error) => error)
    fetcher.mockImplementation(async (url: string) =>
      url.endsWith('/owner')
        ? new Response(JSON.stringify(legacyProof(owner)))
        : new Response(null, { status: 404 })
    )
    await expect(error.stopAndContinue()).resolves.toBeUndefined()
    expect(signals).toEqual(['terminate', 'kill'])
  })
  it('does not signal when graceful control fails and identity cannot be proven', async () => {
    const { root, owner, fetcher } = await fixture()
    owner.pid = process.pid
    await writeFile(join(root, 'runtime-owner.json'), JSON.stringify(owner))
    const signals: string[] = []
    fetcher.mockImplementation(async () => new Response(JSON.stringify(legacyProof(owner))))
    const error = await discoverDesktopBackend(root, 'different', {
      selfPid: -1,
      proveOwner: async () => true,
      inspect: async () => ({ commandLine: '/usr/bin/other', parentPid: 1 }),
      lockHeld: () => true,
      signal: async (_pid, mode) => void signals.push(mode)
    }).catch((error) => error)
    fetcher.mockImplementation(async (url: string) =>
      url.endsWith('/owner')
        ? new Response(JSON.stringify(legacyProof(owner)))
        : new Response(null, { status: 404 })
    )
    await expect(error.stopAndContinue()).rejects.toMatchObject({ code: 'identity-unproven' })
    expect(signals).toEqual([])
  })
  it('force-stops an Electron-hosted legacy app only after verifying its executable', async () => {
    const { root, owner, fetcher } = await fixture()
    owner.pid = process.pid
    await writeFile(
      join(root, 'runtime-owner.json'),
      JSON.stringify({ ...owner, host: 'electron', desktop: undefined })
    )
    fetcher.mockImplementation(async () => new Response(JSON.stringify(legacyProof(owner))))
    let alive = true
    const signals: string[] = []
    const error = await discoverDesktopBackend(root, 'test', {
      selfPid: -1,
      proveOwner: async () => true,
      inspect: async () => ({
        birthToken: 'test-birth',
        commandLine: '/Applications/Open-Science.app/Contents/MacOS/Open-Science',
        parentPid: 1
      }),
      isAlive: () => alive,
      lockHeld: () => alive,
      signal: async (_pid, mode) => {
        signals.push(mode)
        if (mode === 'kill') alive = false
      },
      graceMs: 100,
      settleMs: 100
    }).catch((error) => error)
    await expect(error.stopAndContinue()).resolves.toBeUndefined()
    expect(signals).toEqual(['terminate', 'kill'])
  })
  it('does not stop a replacement owner after the confirmation was opened', async () => {
    const { root, owner, fetcher } = await fixture()
    owner.pid = process.pid
    await writeFile(join(root, 'runtime-owner.json'), JSON.stringify(owner))
    fetcher.mockResolvedValue(
      new Response(JSON.stringify({ generation: owner.generation, pid: owner.pid }))
    )
    const error = await discoverDesktopBackend(root, 'different').catch((error) => error)
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ generation: randomUUID(), pid: owner.pid }))
    )
    await expect(error.stopAndContinue()).rejects.toThrow('server changed')
    expect(fetcher.mock.calls.every(([, init]) => !init.method)).toBe(true)
  })
  it('refuses to adopt a runtime that reports it is already stopping', async () => {
    const { root, owner, fetcher } = await fixture()
    fetcher.mockImplementation(
      async () => new Response(JSON.stringify({ ...proof(root, owner), stopping: true }))
    )
    await expect(discoverDesktopBackend(root, 'test')).rejects.toBeInstanceOf(
      DesktopRuntimeStoppingError
    )
  })
  it('locates the bundled ordinary Node without a PATH or Electron fallback', () => {
    const paths = desktopBackendPaths({
      applicationPath: join(tmpdir(), 'app'),
      resourcesPath: join(tmpdir(), 'resources'),
      packaged: true
    })
    expect(paths.command).toBe(
      join(
        tmpdir(),
        'resources',
        'node-runtime',
        process.platform === 'win32' ? 'node.exe' : 'node'
      )
    )
    expect(paths.entry).toBe(join(tmpdir(), 'resources', 'backend', 'out', 'backend', 'index.cjs'))
  })
})
describe('desktop preview proxy', () => {
  it('preserves range/CSP and streams through the fixed backend without exposing its token', async () => {
    const { root, fetcher } = await fixture()
    await writeFile(join(root, 'web-service.json'), JSON.stringify({ pid: 123, port: 40001 }))
    const proxy = await createDesktopPreviewProxy(root, 123)
    expect(proxy.port).toBe(40001)
    const id = randomUUID()
    const preview = `open-science-preview://${id}/file?part=2`
    fetcher.mockResolvedValueOnce(
      new Response('data', {
        status: 206,
        headers: {
          'content-range': 'bytes 1-4/10',
          'content-security-policy': "default-src 'none'"
        }
      })
    )
    const response = await proxy.fetch(
      new Request(preview, {
        headers: { range: 'bytes=1-4', cookie: 'untrusted', authorization: 'untrusted' }
      })
    )
    expect(await response.text()).toBe('data')
    expect(response.status).toBe(206)
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'")
    const [url, init] = fetcher.mock.calls[0]
    expect(String(url)).toBe(`http://127.0.0.1:40001/preview/${id}/file?part=2`)
    expect(init.headers.get('range')).toBe('bytes=1-4')
    expect(response.headers.get('content-range')).toBe('bytes 1-4/10')
    expect(init.headers.get('authorization')).toBe(`Bearer ${'b'.repeat(43)}`)
    expect(init.headers.get('cookie')).toBeNull()
    expect(response.headers.get('authorization')).toBeNull()
    proxy.dispose()
    await expect(proxy.fetch(new Request(preview))).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledOnce()
  })
  it('rejects a replaced backend, non-preview schemes, invalid resource IDs and POSTs', async () => {
    const { root, fetcher } = await fixture()
    await writeFile(join(root, 'web-service.json'), JSON.stringify({ pid: 123, port: 40001 }))
    await expect(createDesktopPreviewProxy(root, 124)).rejects.toThrow()
    const proxy = await createDesktopPreviewProxy(root, 123)
    await expect(proxy.fetch(new Request('file:///private/secret'))).rejects.toThrow()
    await expect(proxy.fetch(new Request('open-science-preview://resource/file'))).rejects.toThrow()
    await expect(
      proxy.fetch(new Request(`open-science-preview://${randomUUID()}/file`, { method: 'POST' }))
    ).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
    proxy.dispose()
  })
})
