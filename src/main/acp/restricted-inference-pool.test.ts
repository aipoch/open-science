import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { harnessFramework } from '../agent-framework/harness'
import { codexFramework } from '../agent-framework/codex'
import { getAgentFramework } from '../agent-framework/registry'
import { OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION } from '../skills/runtime-mcp-constants'
import type { ResolvedAgentBackend } from '../agent-framework/types'
import type { AcpRuntimeOptions } from './runtime-contract'
import { RestrictedInferencePool } from './restricted-inference-pool'
import { RestrictedInferenceRunner } from './restricted-inference-runner'
import type { RestrictedRuntimeProfile } from './restricted-runtime-profile'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, rm: vi.fn(fs.rm) }
})

const profile = (systemPrompt: string): RestrictedRuntimeProfile => ({
  agentName: 'test',
  description: 'test',
  systemPrompt,
  openCodePermissions: { '*': 'deny' }
})

const backend = (key = 'provider-revision-1'): ResolvedAgentBackend => ({
  framework: harnessFramework,
  executablePath: '/app/internal-agent.cjs',
  env: {},
  sessionModel: 'model-a',
  restrictedLaunchKey: key,
  providerTransportLease: { setTarget: () => false, release: vi.fn(async () => undefined) }
})

class FakeRuntime {
  readonly prompts = new Map<string, PromiseWithResolvers<{ stopReason: 'end_turn' }>>()
  connection?: Promise<ResolvedAgentBackend>
  constructor(readonly options: AcpRuntimeOptions) {}
  readonly createSession = vi.fn(async ({ cwd }: { cwd: string }) => {
    this.connection ??= (this.options.resolveBackend as () => Promise<ResolvedAgentBackend>)()
    await this.connection
    return { sessionId: cwd }
  })
  readonly sendPrompt = vi.fn(({ sessionId }: { sessionId: string }) => {
    const result = Promise.withResolvers<{ stopReason: 'end_turn' }>()
    this.prompts.set(sessionId, result)
    return result.promise
  })
  readonly deleteSession = vi.fn(async () => undefined)
  readonly cancelPrompt = vi.fn(async () => undefined)
  readonly respondToPermission = vi.fn(async () => undefined)
  readonly shutdownForQuit = vi.fn(async () => {
    const backend = await this.connection?.catch(() => undefined)
    await backend?.providerTransportLease?.release()
    await backend?.responsesTransportLease?.release()
    return { reaped: true }
  })
}

type TestLease = {
  lease: NonNullable<ReturnType<RestrictedInferencePool['acquire']>>
  onEvent: ReturnType<typeof vi.fn>
  onPermissionRequest: ReturnType<typeof vi.fn>
  open: () => Promise<{ sessionId: string }>
}

function harness(root = '/app'): {
  pool: RestrictedInferencePool
  runtimes: FakeRuntime[]
  acquire: (prompt: string, config?: ResolvedAgentBackend) => TestLease
} {
  const runtimes: FakeRuntime[] = []
  const pool = new RestrictedInferencePool(root, '1', (options) => {
    const runtime = new FakeRuntime(options)
    runtimes.push(runtime)
    return runtime as never
  })
  const acquire = (prompt: string, config = backend()): TestLease => {
    const onEvent = vi.fn()
    const onPermissionRequest = vi.fn()
    const lease = pool.acquire(config, { onEvent, onPermissionRequest }, profile(prompt))!
    return { lease, onEvent, onPermissionRequest, open: () => lease.createSession({ cwd: prompt }) }
  }
  return { pool, runtimes, acquire }
}

afterEach(() => {
  vi.useRealTimers()
})

it('reserves one cold start, isolates instructions and events, and releases the redundant bridge', async () => {
  const { pool, runtimes, acquire } = harness()
  const first = backend(),
    second = backend()
  const a = acquire('a', first),
    b = acquire('b', second)
  await Promise.all([a.open(), b.open()])
  expect(runtimes).toHaveLength(1)
  const r = runtimes[0]
  expect(r.options.sessionCapabilityPolicy).toEqual({
    role: 'restricted-inference',
    delegation: 'denied'
  })
  expect(r.createSession).toHaveBeenCalledWith({ cwd: 'b' }, undefined, undefined, 'b')
  expect(second.providerTransportLease?.release).toHaveBeenCalledOnce()
  expect(first.providerTransportLease?.release).not.toHaveBeenCalled()
  r.options.callbacks?.onEvent?.({ sessionId: 'b', kind: 'message', text: 'B' } as never)
  r.options.callbacks?.onPermissionRequest?.({ sessionId: 'a', requestId: 'permission' } as never)
  expect(a.onEvent).not.toHaveBeenCalled()
  expect(b.onEvent).toHaveBeenCalledOnce()
  expect(b.onPermissionRequest).not.toHaveBeenCalled()
  expect(a.onPermissionRequest).toHaveBeenCalledOnce()
  await Promise.all([a.lease.shutdownForQuit(), a.lease.shutdownForQuit()])
  expect(r.deleteSession).toHaveBeenCalledExactlyOnceWith({ sessionId: 'a' })
  r.options.callbacks?.onPermissionRequest?.({ sessionId: 'a', requestId: 'late' } as never)
  expect(r.respondToPermission).toHaveBeenCalledWith({ requestId: 'late', cancelled: true })
  expect(r.shutdownForQuit).not.toHaveBeenCalled()
  await b.lease.shutdownForQuit()
  await pool.shutdown()
  expect(first.providerTransportLease?.release).toHaveBeenCalledOnce()
})

it('keeps model and revision changes separate and excludes unverified transports', async () => {
  const { pool, runtimes, acquire } = harness()
  for (const change of [
    { framework: codexFramework },
    { restrictedLaunchKey: undefined },
    { providerTransportLease: undefined }
  ]) {
    expect(pool.acquire({ ...backend(), ...change }, {}, profile('x'))).toBeUndefined()
  }
  await Promise.all([
    acquire('a').open(),
    acquire('b', { ...backend(), sessionModel: 'other' }).open(),
    acquire('c', backend('other')).open()
  ])
  expect(runtimes).toHaveLength(3)
  await pool.shutdown()
  for (const r of runtimes) expect(r.shutdownForQuit).toHaveBeenCalledOnce()
})

it('rotates a busy process without interrupting a long-running sibling', async () => {
  const { acquire, pool, runtimes } = harness()
  const sibling = acquire('long')
  await sibling.open()
  for (let i = 0; i < 256; i++) {
    const call = acquire(String(i))
    await call.open()
    await call.lease.shutdownForQuit()
  }
  expect(runtimes).toHaveLength(1)
  const fresh = acquire('fresh')
  await fresh.open()
  expect(runtimes).toHaveLength(2)
  expect(runtimes[0].shutdownForQuit).not.toHaveBeenCalled()
  await sibling.lease.shutdownForQuit()
  expect(runtimes[0].shutdownForQuit).toHaveBeenCalledOnce()
  expect(runtimes[1].shutdownForQuit).not.toHaveBeenCalled()
  await fresh.lease.shutdownForQuit()
  await pool.shutdown()
})

const openCodeBackend = (): ResolvedAgentBackend => ({
  ...backend(),
  framework: getAgentFramework('opencode'),
  opencodeMajorVersion: 1,
  opencodeDesktopPlugin: 'managed',
  opencodeUsageApi: { baseUrl: 'http://127.0.0.1:1234', authorization: 'test' }
})

it('limits the common OpenCode role to compatible, tool-less Session details and host.llm tasks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restricted-opencode-roles-'))
  const { pool, runtimes } = harness(root)
  const details = {
    ...profile('metadata only'),
    agentName: 'Session details',
    description: 'Generate metadata'
  }
  const host = {
    ...profile('answer only'),
    agentName: 'open-science-host-llm',
    description: 'Answer'
  }
  const lease = (
    task: RestrictedRuntimeProfile,
    change: Partial<ResolvedAgentBackend> = {}
  ): NonNullable<ReturnType<RestrictedInferencePool['acquire']>> =>
    pool.acquire({ ...openCodeBackend(), ...change }, {}, task)!
  try {
    const a = lease(details)
    const b = lease(host)
    await Promise.all([a.createSession({ cwd: 'details' }), b.createSession({ cwd: 'host' })])
    expect(runtimes).toHaveLength(1)
    const r = runtimes[0]
    expect(r.createSession).toHaveBeenCalledWith(
      { cwd: 'details' },
      undefined,
      undefined,
      details.systemPrompt
    )
    expect(r.createSession).toHaveBeenCalledWith(
      { cwd: 'host' },
      undefined,
      undefined,
      host.systemPrompt
    )
    const launch = await r.connection
    const config = JSON.parse(launch!.env.OPENCODE_CONFIG_CONTENT!)
    expect(config.default_agent).toBe('open-science-inference')
    expect(config.agent[config.default_agent].permission).toEqual({ '*': 'deny' })
    expect(config.permission).toEqual({ '*': 'deny' })
    expect(config.agent.title).toEqual({ disable: true })
    expect(launch!.systemPromptAppends).toEqual([])
    expect(r.options.sessionCapabilityPolicy).toEqual({
      role: 'restricted-inference',
      delegation: 'denied'
    })
    const separate = [
      lease(host, { sessionModel: 'model-b' }),
      lease(host, { sessionEffort: 'low' }),
      lease(host, { restrictedLaunchKey: 'provider-revision-2' }),
      lease({ ...host, steps: 2 }),
      lease({ ...host, taskOnly: true }),
      lease({ ...host, agentName: 'other' }),
      lease({ ...host, openCodePermissions: { '*': 'deny', read: 'allow' } }),
      lease({ ...host, openCodePermissions: { '*': 'allow' } })
    ]
    expect(runtimes).toHaveLength(1 + separate.length)
    await Promise.all([a, b, ...separate].map((item) => item.shutdownForQuit()))
  } finally {
    await pool.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

it('shares only concurrent OpenCode calls with the same restricted agent configuration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restricted-opencode-'))
  const { pool, runtimes, acquire } = harness(root)
  const config = openCodeBackend
  try {
    expect(
      pool.acquire({ ...config(), opencodeDesktopPlugin: undefined }, {}, profile('x'))
    ).toBeUndefined()
    const a = acquire('a', config())
    const b = acquire('b', config())
    await Promise.all([a.open(), b.open()])
    expect(runtimes).toHaveLength(1)
    const launch = await runtimes[0].connection
    const openCode = JSON.parse(launch!.env.OPENCODE_CONFIG_CONTENT!)
    expect(openCode.default_agent).toBe('test')
    expect(openCode.agent.title).toEqual({ disable: true })
    expect(openCode.agent.test.permission).toEqual({ '*': 'deny' })
    expect(openCode.permission).toEqual({ '*': 'deny' })
    const other = pool.acquire(config(), {}, { ...profile('a'), agentName: 'title' })!
    expect(runtimes).toHaveLength(2)
    await other.createSession({ cwd: 'title' })
    const title = JSON.parse((await runtimes[1].connection)!.env.OPENCODE_CONFIG_CONTENT!)
    expect(title.agent.title.mode).toBe('primary')
    expect(title.agent.title.disable).toBeUndefined()
    await other.shutdownForQuit()
    await a.lease.shutdownForQuit()
    expect(runtimes[0].shutdownForQuit).not.toHaveBeenCalled()
    const c = acquire('c', config())
    await c.open()
    expect(runtimes).toHaveLength(3)
    await b.lease.shutdownForQuit()
    expect(runtimes[0].shutdownForQuit).toHaveBeenCalledOnce()
    await c.lease.shutdownForQuit()
    expect(await readdir(join(root, 'runtime-support', 'restricted-inference'))).toEqual([])
  } finally {
    await pool.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

const codexBackend = (): ResolvedAgentBackend => ({
  ...backend(),
  framework: codexFramework,
  modelRoute: 'codex-bridge',
  providerTransportLease: undefined,
  responsesTransportLease: {
    selectSkills: async () => [],
    registerReviewerSession: vi.fn(),
    unregisterReviewerSession: vi.fn(() => false),
    registerToolLessSession: vi.fn(),
    unregisterToolLessSession: vi.fn(() => true),
    release: vi.fn(async () => undefined)
  }
})

it('isolates native Codex inference by account and uses separate disposable working directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-inference-'))
  const { pool, runtimes, acquire } = harness(root)
  const native: ResolvedAgentBackend = {
    ...codexBackend(),
    providerId: 'builtin-codex-subscription',
    modelRoute: 'codex-responses',
    codexSubscriptionTransport: 'https',
    codexHistoryReplayDestination: 'a',
    responsesTransportLease: undefined,
    env: { CODEX_HOME: root }
  }
  try {
    expect(
      pool.acquire({ ...native, codexHistoryReplayDestination: undefined }, {}, profile('missing'))
    ).toBeUndefined()
    await writeFile(join(root, 'auth.json'), '{"tokens":{"access_token":"test-only"}}')
    const a = acquire('a', native)
    const b = acquire('b', native)
    const other = acquire('other', { ...native, codexHistoryReplayDestination: 'b' })
    const [one, two] = await Promise.all([a.open(), b.open(), other.open()])
    expect(runtimes).toHaveLength(2)
    expect(one.sessionId).not.toBe(two.sessionId)
    expect(one.sessionId).toContain(join(root, 'runtime-support', 'restricted-inference'))
    const prepared = await runtimes[0].connection
    expect(JSON.parse(prepared!.env.CODEX_CONFIG!).features.shell_tool).toBe(false)
    await a.lease.shutdownForQuit()
    expect(runtimes[0].shutdownForQuit).not.toHaveBeenCalled()
    await b.lease.shutdownForQuit()
    expect(runtimes[0].shutdownForQuit).toHaveBeenCalledOnce()
    await other.lease.shutdownForQuit()
  } finally {
    await pool.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

it('returns a reaped worker before a file retry completes and joins the retry at shutdown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restricted-delayed-'))
  const { pool, acquire } = harness(root)
  const retry = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  try {
    const call = acquire('a', codexBackend())
    const { sessionId } = await call.open()
    const path = dirname(sessionId)
    vi.mocked(rm)
      .mockRejectedValueOnce(new Error('file busy'))
      .mockImplementationOnce(async () => {
        started.resolve()
        await retry.promise
        await rm(path, { recursive: true, force: true })
      })
    await expect(call.lease.shutdownForQuit()).resolves.toEqual({ reaped: true })
    const finished = vi.fn()
    const gate = pool.shutdownForUpdateGate().then(finished)
    await started.promise
    expect(finished).not.toHaveBeenCalled()
    expect(() => pool.admissionGeneration()).toThrow('shutting down')
    retry.resolve()
    await gate
    expect(finished).toHaveBeenCalledWith({ reaped: true })
    await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    retry.resolve()
    await pool.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

it('reports incomplete cleanup until the locked profile is removed without closing the process or bridge twice', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restricted-locked-'))
  const { pool, runtimes, acquire } = harness(root)
  const first = codexBackend()
  try {
    const call = acquire('a', first)
    const { sessionId } = await call.open()
    const path = dirname(sessionId)
    const locked = Object.assign(new Error('profile locked'), { code: 'EBUSY' })
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    let busy = true
    vi.mocked(rm).mockImplementation(async (target, options) => {
      if (busy && target === path) throw locked
      await fs.rm(target, options)
    })
    await expect(call.lease.shutdownForQuit()).resolves.toEqual({ reaped: true })
    await expect(readdir(path)).resolves.toBeDefined()

    const next = acquire('b', codexBackend())
    const replacement = await next.open()
    expect(dirname(replacement.sessionId)).not.toBe(path)
    await next.lease.shutdownForQuit()
    const gate = pool.shutdownForUpdateGate()
    expect(pool.shutdownForUpdateGate()).toBe(gate)
    await expect(gate).resolves.toEqual({ reaped: false })
    await expect(pool.shutdownForUpdateGate()).resolves.toEqual({ reaped: false })
    await expect(pool.shutdown()).resolves.toEqual({ reaped: false })
    await expect(readdir(path)).resolves.toBeDefined()
    busy = false
    await expect(pool.shutdown()).resolves.toEqual({ reaped: true })
    await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' })
    vi.mocked(rm).mockClear()
    await expect(pool.shutdown()).resolves.toEqual({ reaped: true })
    expect(rm).not.toHaveBeenCalled()
    expect(runtimes[0].shutdownForQuit).toHaveBeenCalledOnce()
    expect(first.responsesTransportLease?.unregisterToolLessSession).toHaveBeenCalledOnce()
    expect(first.responsesTransportLease?.release).toHaveBeenCalledOnce()
  } finally {
    vi.mocked(rm).mockReset()
    await pool.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

it('includes profiles first locked during the update gate and recovers on the next update', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restricted-gate-'))
  const { pool, acquire, runtimes } = harness(root)
  try {
    const call = acquire('a', codexBackend())
    const path = dirname((await call.open()).sessionId)
    const remove = vi.mocked(rm).mockRejectedValue(new Error('profile locked'))
    await expect(pool.shutdownForUpdateGate()).resolves.toEqual({ reaped: false })
    await expect(readdir(path)).resolves.toBeDefined()
    remove.mockReset()
    await expect(pool.shutdownForUpdateGate()).resolves.toEqual({ reaped: true })
    await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(runtimes[0].shutdownForQuit).toHaveBeenCalledOnce()
  } finally {
    vi.mocked(rm).mockReset()
    await pool.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

it('binds Codex restrictions to the owning bridge and retains cancelled guards until reaped', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restricted-codex-'))
  const { pool, runtimes, acquire } = harness(root)
  const first = codexBackend(),
    second = codexBackend()
  const bridge = first.responsesTransportLease!
  try {
    const a = acquire('a', first),
      b = acquire('b', second)
    const [one, two] = await Promise.all([a.open(), b.open()])
    expect(runtimes).toHaveLength(1)
    expect(one.sessionId).not.toEqual(two.sessionId)
    expect(bridge.registerToolLessSession).toHaveBeenCalledWith(one.sessionId)
    expect(bridge.registerToolLessSession).toHaveBeenCalledWith(two.sessionId)
    expect(second.responsesTransportLease?.registerToolLessSession).not.toHaveBeenCalled()
    expect(second.responsesTransportLease?.release).toHaveBeenCalledOnce()
    await a.lease.shutdownForQuit()
    expect(bridge.unregisterToolLessSession).not.toHaveBeenCalled()
    expect(b.lease.finishToolLessSession(one.sessionId)).toBe(false)
    vi.mocked(bridge.unregisterToolLessSession!).mockReturnValueOnce(false)
    expect(b.lease.finishToolLessSession(two.sessionId)).toBe(false)
    expect(bridge.unregisterToolLessSession).toHaveBeenCalledExactlyOnceWith(two.sessionId)
    await b.lease.shutdownForQuit()
    expect(bridge.unregisterToolLessSession).toHaveBeenLastCalledWith(one.sessionId)
    expect(bridge.release).toHaveBeenCalledOnce()
    expect(await readdir(join(root, 'runtime-support', 'restricted-inference'))).toEqual([])
  } finally {
    await pool.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

it('isolates different Codex instruction files and rejects a missing tool-less guard', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restricted-instructions-'))
  const { pool, runtimes } = harness(root)
  try {
    const unsafe = codexBackend()
    delete unsafe.responsesTransportLease!.registerToolLessSession
    expect(pool.acquire(unsafe, {}, profile('x'))).toBeUndefined()
    const calls = ['a', 'a', 'b'].map((text) =>
      pool.acquire(codexBackend(), {}, { ...profile(text), taskOnly: true })!
    )
    await Promise.all(calls.map((call) => call.createSession({ cwd: root })))
    expect(runtimes).toHaveLength(2)
    for (const [index, runtime] of runtimes.entries()) {
      const backend = await runtime.connection
      const config = JSON.parse(backend!.env.CODEX_CONFIG!)
      expect(await readFile(config.model_instructions_file, 'utf8')).toBe(index === 0 ? 'a' : 'b')
      expect(runtime.createSession).toHaveBeenCalledWith(
        expect.anything(),
        undefined,
        undefined,
        ''
      )
    }
    await Promise.all(calls.map((call) => call.shutdownForQuit()))
  } finally {
    await pool.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

it('isolates the Pi catalog from individual jobs and removes it only after reaping', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restricted-pi-'))
  const { pool, runtimes, acquire } = harness(root)
  const pi = (): ResolvedAgentBackend => ({
    ...backend(),
    framework: getAgentFramework('pi'),
    args: ['--agent-dir', root, '--session-dir', join(root, 'sessions')],
    sessionOptions: { [OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]: { command: 'forbidden' } },
    persistentSystemPrompt: 'not for this process',
    systemPromptAppends: ['not for this process']
  })
  try {
    await writeFile(join(root, 'models.json'), 'catalog')
    const a = acquire('title', pi())
    const b = acquire('host', pi())
    await Promise.all([a.open(), b.open()])
    const r = runtimes[0]
    const prepared = (await r.connection)!
    expect(prepared.systemPromptAppends).toEqual([])
    expect(prepared.persistentSystemPrompt).toBeUndefined()
    expect(prepared.sessionOptions?.[OPEN_SCIENCE_SKILL_RUNTIME_SESSION_OPTION]).toBeUndefined()
    expect(prepared.args?.[1]).toBe(prepared.env.PI_CODING_AGENT_DIR)
    expect(prepared.args?.[3]).toBe(prepared.env.PI_ACP_SESSION_DIR)
    await a.lease.shutdownForQuit()
    expect(r.deleteSession).toHaveBeenCalledExactlyOnceWith({ sessionId: 'title' })
    await rm(join(root, 'models.json'))
    const catalog = join(prepared.args![1], 'models.json')
    expect(await readFile(catalog, 'utf8')).toBe('catalog')
    await b.lease.shutdownForQuit()
    const c = acquire('follow-up', pi())
    await c.open()
    expect(runtimes).toHaveLength(1)
    await c.lease.shutdownForQuit()
    r.shutdownForQuit.mockResolvedValueOnce({ reaped: false })
    expect(await pool.shutdownForUpdateGate()).toEqual({ reaped: false })
    expect(await readFile(catalog, 'utf8')).toBe('catalog')
    await pool.shutdown()
    await expect(readFile(catalog)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await pool.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

it('releases the Pi bridge and removes a partially prepared profile on startup failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restricted-pi-'))
  const { pool, acquire } = harness(root)
  const config = { ...backend(), framework: getAgentFramework('pi'), args: ['--agent-dir', root] }
  try {
    const a = acquire('title', config)
    await expect(a.open()).rejects.toMatchObject({ code: 'ENOENT' })
    await a.lease.shutdownForQuit()
    expect(config.providerTransportLease?.release).toHaveBeenCalledOnce()
    expect(await readdir(join(root, 'runtime-support', 'restricted-inference'))).toEqual([])
  } finally {
    await pool.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

it('bounds idle processes by last release without evicting an active Session', async () => {
  const { pool, runtimes, acquire } = harness()
  const release = async (key: string): Promise<void> => {
    const job = acquire(key, backend(key))
    await job.open()
    await job.lease.shutdownForQuit()
  }
  try {
    const active = acquire('running', backend('long'))
    await active.open()
    await release('a')
    await release('b')
    await release('a')
    expect(runtimes).toHaveLength(3)
    await release('c')
    expect(runtimes).toHaveLength(4)
    expect(runtimes[2].shutdownForQuit).toHaveBeenCalledOnce()
    expect(runtimes[0].shutdownForQuit).not.toHaveBeenCalled()
    expect(runtimes[1].shutdownForQuit).not.toHaveBeenCalled()
    expect(runtimes[3].shutdownForQuit).not.toHaveBeenCalled()
    await release('a')
    expect(runtimes).toHaveLength(4)
    await active.lease.shutdownForQuit()
    expect(runtimes[3].shutdownForQuit).toHaveBeenCalledOnce()
    await release('b')
    expect(runtimes).toHaveLength(5)
  } finally {
    await pool.shutdown()
  }
  for (const runtime of runtimes) expect(runtime.shutdownForQuit).toHaveBeenCalledOnce()
})

it('reuses an idle process and expires it 60 seconds after the last release', async () => {
  vi.useFakeTimers()
  const { pool, runtimes, acquire } = harness()
  const a = acquire('a')
  await a.open()
  await a.lease.shutdownForQuit()
  await vi.advanceTimersByTimeAsync(59_999)
  const b = acquire('b')
  await b.open()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(runtimes).toHaveLength(1)
  expect(runtimes[0].shutdownForQuit).not.toHaveBeenCalled()
  await b.lease.shutdownForQuit()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(runtimes[0].shutdownForQuit).toHaveBeenCalledOnce()
  await acquire('c').open()
  expect(runtimes).toHaveLength(2)
  await pool.shutdown()
})

it('retires a timed-out process only after its sibling finishes and never admits a new job to it', async () => {
  const { pool, runtimes, acquire } = harness()
  const a = acquire('a'),
    b = acquire('b')
  await Promise.all([a.open(), b.open()])
  const r = runtimes[0]
  const pending = a.lease.sendPrompt({ sessionId: 'a', text: 'cancel' })
  const sibling = b.lease.sendPrompt({ sessionId: 'b', text: 'continue' })
  r.options.onInferenceCancelTimeout?.('a')
  await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
  await a.lease.shutdownForQuit()
  expect(r.shutdownForQuit).not.toHaveBeenCalled()
  await acquire('fresh').open()
  expect(runtimes).toHaveLength(2)
  r.prompts.get('b')!.resolve({ stopReason: 'end_turn' })
  await expect(sibling).resolves.toMatchObject({ stopReason: 'end_turn' })
  await b.lease.shutdownForQuit()
  expect(r.shutdownForQuit).toHaveBeenCalledOnce()
  await pool.shutdown()
})

it('cancels a pending session/new without closing a sibling already using the process', async () => {
  const { pool, runtimes, acquire } = harness()
  const first = acquire('first')
  await first.open()
  const next = acquire('next')
  const startup = Promise.withResolvers<{ sessionId: string }>()
  const runtime = runtimes[0]
  runtime.createSession.mockReturnValueOnce(startup.promise)
  const opening = expect(next.open()).rejects.toMatchObject({ code: 'cancelled' })
  await next.lease.shutdownForQuit()
  await opening
  expect(runtime.shutdownForQuit).not.toHaveBeenCalled()
  startup.resolve({ sessionId: 'late' })
  await first.lease.shutdownForQuit()
  expect(runtime.shutdownForQuit).toHaveBeenCalledOnce()
  await pool.shutdown()
})

it('evicts a crashed generation without losing the replacement', async () => {
  const { pool, runtimes, acquire } = harness()
  const a = acquire('a')
  await a.open()
  const prompt = a.lease.sendPrompt({ sessionId: 'a', text: 'x' })
  runtimes[0].options.callbacks?.onStateChanged?.({ status: 'error' } as never)
  await expect(prompt).rejects.toThrow('connection lost')
  await acquire('b').open()
  await a.lease.shutdownForQuit()
  await acquire('c').open()
  expect(runtimes).toHaveLength(2)
  await pool.shutdown()
})

it('drains pending admissions on update, retries unconfirmed cleanup and permanently stops on quit', async () => {
  const { pool, runtimes, acquire } = harness()
  const unused = backend()
  const generation = pool.admissionGeneration()
  acquire('a', unused)
  runtimes[0].shutdownForQuit.mockResolvedValueOnce({ reaped: false })
  const gate = pool.shutdownForUpdateGate()
  expect(() => acquire('during')).toThrow('shutting down')
  await expect(gate).resolves.toEqual({ reaped: false })
  expect(() => pool.acquire(backend(), {}, profile('stale'), generation)).toThrow('superseded')
  expect(unused.providerTransportLease?.release).toHaveBeenCalledOnce()
  await acquire('b').open()
  expect(runtimes).toHaveLength(2)
  await expect(pool.shutdown()).resolves.toEqual({ reaped: true })
  expect(runtimes[0].shutdownForQuit).toHaveBeenCalledTimes(2)
  expect(() => acquire('after')).toThrow('shutting down')
})

it('skips resolution on early abort and cancels a runaway stream only once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'restricted-abort-'))
  const { pool, runtimes } = harness(root)
  const resolveTarget = vi.fn(async () => backend())
  const runner = new RestrictedInferenceRunner({
    appVersion: '1',
    configRoot: root,
    profileNamespace: 'test',
    restrictedInferencePool: pool,
    resolveTarget
  })
  const input = {
    target: {
      frameworkId: 'open-science-agent',
      providerId: 'p',
      model: { kind: 'required', id: 'model-a' },
      reasoningEffort: 'default'
    },
    prompt: 'test',
    ...profile('first'),
    outputLimitBytes: 8
  } as const
  try {
    const controller = new AbortController()
    const early = runner.run({ ...input, signal: controller.signal })
    controller.abort()
    await expect(early).rejects.toMatchObject({ code: 'cancelled' })
    expect(resolveTarget).not.toHaveBeenCalled()
    expect(runtimes).toHaveLength(0)

    const overflow = runner.run(input)
    await vi.waitFor(() => expect(runtimes[0]?.prompts.size).toBe(1))
    const runtime = runtimes[0]
    const [sessionId] = runtime.prompts.keys()
    for (let i = 0; i < 100; i++) {
      runtime.options.callbacks?.onEvent?.({
        kind: 'message',
        sessionId,
        role: 'assistant',
        text: 'chunk'
      } as never)
    }
    runtime.prompts.get(sessionId)!.resolve({ stopReason: 'end_turn' })
    await expect(overflow).rejects.toMatchObject({ code: 'output-limit' })
    expect(runtime.cancelPrompt).toHaveBeenCalledExactlyOnceWith({ sessionId })
    expect(await readdir(join(root, 'runtime-support', 'test'))).toEqual([])
  } finally {
    await runner.shutdown()
    await pool.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([
  ['open-science-agent', 'cancel'],
  ['pi', 'cancel'],
  ['opencode', 'cancel'],
  ['opencode', 'permission']
] as const)('isolates independent %s consumers on %s', async (frameworkId, interruption) => {
  const root = await mkdtemp(join(tmpdir(), 'restricted-pool-'))
  const { pool, runtimes } = harness(root)
  if (frameworkId === 'pi') await writeFile(join(root, 'models.json'), '{}')
  const build = (profileNamespace: string): RestrictedInferenceRunner =>
    new RestrictedInferenceRunner({
      appVersion: '1',
      configRoot: root,
      profileNamespace,
      restrictedInferencePool: pool,
      resolveTarget: async () => ({
        ...(frameworkId === 'opencode' ? openCodeBackend() : backend()),
        framework: getAgentFramework(frameworkId),
        ...(frameworkId === 'pi' ? { args: ['--agent-dir', root] } : {})
      })
    })
  const input = {
    target: {
      frameworkId,
      providerId: 'p',
      model: { kind: 'required', id: 'model-a' },
      reasoningEffort: 'default'
    },
    prompt: 'test',
    agentName: 'Session details',
    description: 'Generate metadata',
    systemPrompt: 'first'
  } as const
  const a = build('session-details'),
    b = build('host-llm')
  try {
    const controller = new AbortController()
    const cancelled = expect(a.run({ ...input, signal: controller.signal })).rejects.toMatchObject({
      code: interruption === 'cancel' ? 'cancelled' : 'tool-violation'
    })
    const sibling = b.run({
      ...input,
      agentName: 'open-science-host-llm',
      description: 'Answer',
      systemPrompt: 'second'
    })
    await vi.waitFor(() => expect(runtimes[0]?.prompts.size).toBe(2))
    const r = runtimes[0]
    expect(runtimes).toHaveLength(1)
    const ids = [...r.prompts.keys()]
    const first = ids.find((id) => id.includes('session-details'))!
    const second = ids.find((id) => id.includes('host-llm'))!
    if (interruption === 'cancel') controller.abort()
    else {
      r.options.callbacks?.onPermissionRequest?.({ sessionId: first, requestId: 'denied' } as never)
      expect(r.respondToPermission).toHaveBeenCalledExactlyOnceWith({
        requestId: 'denied',
        cancelled: true
      })
    }
    r.prompts.get(first)!.resolve({ stopReason: 'end_turn' })
    await cancelled
    expect(r.cancelPrompt).toHaveBeenCalledExactlyOnceWith({ sessionId: first })
    expect(r.shutdownForQuit).not.toHaveBeenCalled()
    for (const sessionId of ids)
      r.options.callbacks?.onEvent?.({
        sessionId,
        kind: 'message',
        role: 'assistant',
        text: sessionId
      } as never)
    r.prompts.get(second)!.resolve({ stopReason: 'end_turn' })
    await expect(sibling).resolves.toMatchObject({ text: second })
  } finally {
    await pool.shutdown()
    await Promise.all([a.shutdown(), b.shutdown()])
    await rm(root, { recursive: true, force: true })
  }
})
