import { access, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import type { AcpRuntime, AcpRuntimeOptions } from '../acp/runtime'
import type { ResolvedAgentBackend } from '../agent-framework'
import type {
  AgentBackendResolutionContext,
  ExplicitAgentBackendTarget
} from '../settings/backend-resolver'
import { ReviewerModelRuntimeOwner } from './model-runtime-owner'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, rm: vi.fn(fs.rm) }
})

describe('ReviewerModelRuntimeOwner', () => {
  class FixedFixture {
    readonly target: ExplicitAgentBackendTarget
    readonly release = vi.fn(async () => undefined)
    readonly shutdownForQuit = vi.fn(async () => ({ reaped: true }))
    readonly createRuntime = vi.fn((options: AcpRuntimeOptions) => ({
      options,
      buildReviewerSession: vi.fn(),
      disposeReviewerSession: vi.fn(),
      sendPrompt: vi.fn(),
      sendApplicationPrompt: vi.fn(),
      shutdownForQuit: this.shutdownForQuit
    }))
    readonly config: Partial<ResolvedAgentBackend> = {
      restrictedLaunchKey: 'launch',
      executablePath: '/agent',
      modelRoute: 'open-science-agent',
      sessionModel: 'fixed'
    }
    readonly profiles: string[] = []
    readonly owner = new ReviewerModelRuntimeOwner({
      appVersion: 'test',
      captureModel: async () => ({ model: 'fixed', fixedTarget: this.target }),
      resolveTarget: async (_, context: AgentBackendResolutionContext) => {
        const profile =
          context.codeBuddyReviewerProfile ??
          (typeof context.opencodeProfile === 'object' ? context.opencodeProfile.root : undefined)
        if (profile) {
          this.profiles.push(profile)
          await writeFile(join(profile, 'config.json'), '{}')
        }
        return {
          framework: { id: this.target.frameworkId },
          providerTransportLease: { release: this.release, setTarget: () => false },
          ...this.config
        } as ResolvedAgentBackend
      },
      createRuntime: this.createRuntime
    })

    constructor(
      id: 'open-science-agent' | 'pi' | 'opencode' | 'codex' | 'codebuddy' = 'open-science-agent'
    ) {
      this.target = {
        frameworkId: id,
        reasoningEffort: 'default',
        providerId: 'reviewer-provider',
        model: { kind: 'required', id: 'fixed' }
      }
      if (id === 'pi') Object.assign(this.config, { modelRoute: 'pi' })
      if (id === 'codebuddy') Object.assign(this.config, { modelRoute: 'codebuddy-openai' })
      if (id === 'opencode')
        Object.assign(this.config, {
          modelRoute: 'opencode-openai',
          opencodeMajorVersion: 1,
          opencodeDesktopPlugin: 'plugin',
          opencodeUsageApi: { baseUrl: 'http://localhost', authorization: 'token' }
        })
      if (id === 'codex')
        Object.assign(this.config, {
          modelRoute: 'codex-bridge',
          providerTransportLease: undefined,
          responsesTransportLease: {
            registerReviewerSession: vi.fn(),
            unregisterReviewerSession: vi.fn(),
            release: this.release
          }
        })
    }
  }

  it.each(['open-science-agent', 'pi', 'opencode', 'codex'] as const)(
    'pins a compatible %s Reviewer until its last concurrent admission releases it',
    async (id) => {
      const { owner, createRuntime, release, shutdownForQuit } = new FixedFixture(id)
      const [a, b] = await Promise.all([owner.admit(), owner.admit()])
      expect(a.reviewerAcpRuntime).toBe(b.reviewerAcpRuntime)
      expect(createRuntime).toHaveBeenCalledOnce()
      expect(release).toHaveBeenCalledOnce()
      await Promise.all([a.release(), a.release()])
      expect(shutdownForQuit).not.toHaveBeenCalled()
      const closing = b.release()
      const c = await owner.admit()
      expect(c.reviewerAcpRuntime).not.toBe(b.reviewerAcpRuntime)
      await closing
      expect(shutdownForQuit).toHaveBeenCalledOnce()
      expect(release).toHaveBeenCalledTimes(2)
      await c.release()
      expect(owner.hasActiveWork()).toBe(false)
    }
  )

  it('shares native Codex only within the same account, transport and configuration', async () => {
    const { config, owner, createRuntime, shutdownForQuit } = new FixedFixture('codex')
    Object.assign(config, {
      providerId: 'builtin-codex-subscription',
      modelRoute: 'codex-responses',
      codexHistoryReplayDestination: 'account-a',
      codexSubscriptionTransport: 'https',
      responsesTransportLease: undefined,
      env: { CODEX_CONFIG: '{}' }
    })
    const [a, b] = await Promise.all([owner.admit(), owner.admit()])
    expect(a.reviewerAcpRuntime).toBe(b.reviewerAcpRuntime)
    await a.release()
    expect(shutdownForQuit).not.toHaveBeenCalled()
    const admissions = [b]
    for (const change of [
      { codexHistoryReplayDestination: 'account-b' },
      { codexSubscriptionTransport: 'websocket' },
      { env: { CODEX_CONFIG: '{"model_context_window":65536}' } },
      { codexHistoryReplayDestination: undefined },
      {}
    ]) {
      Object.assign(config, change)
      admissions.push(await owner.admit())
    }
    expect(createRuntime).toHaveBeenCalledTimes(6)
    await Promise.all(admissions.map((admission) => admission.release()))
    expect(shutdownForQuit).toHaveBeenCalledTimes(6)
  })

  it.each([
    ['opencode', { opencodeDesktopPlugin: undefined }],
    ['opencode', { opencodeMajorVersion: 2 }],
    ['opencode', { opencodeUsageApi: undefined }],
    ['opencode', { modelRoute: 'opencode-anthropic' }],
    ['codex', { responsesTransportLease: undefined }],
    ['codex', { responsesTransportLease: { registerReviewerSession: vi.fn(), release: vi.fn() } }],
    ['codex', { codexSubscriptionTransport: 'https' }],
    ['codex', { modelRoute: 'codex-responses' }],
    ['pi', { providerTransportLease: undefined }],
    ['pi', { modelRoute: 'opencode-openai' }]
  ] as const)('never shares unverified %s launches with %o', async (id, change) => {
    const { config, owner, createRuntime } = new FixedFixture(id)
    Object.assign(config, change)
    await Promise.all([owner.admit(), owner.admit()])
    expect(createRuntime).toHaveBeenCalledTimes(2)
    await owner.shutdown()
  })

  it('isolates concurrent fixed CodeBuddy Reviewers and waits for each reap before deleting its profile', async () => {
    const { owner, profiles, shutdownForQuit } = new FixedFixture('codebuddy')
    try {
      const [a, b] = await Promise.all([owner.admit(), owner.admit()])
      expect(a.reviewerAcpRuntime).not.toBe(b.reviewerAcpRuntime)
      expect(new Set(profiles).size).toBe(2)
      shutdownForQuit.mockResolvedValueOnce({ reaped: false })
      await a.release()
      await Promise.all(profiles.map((profile) => access(profile)))
      await b.release()
      const files = await Promise.allSettled(profiles.map((profile) => access(profile)))
      expect(files.filter((file) => file.status === 'fulfilled')).toHaveLength(1)
      await expect(owner.shutdownForUpdateGate()).resolves.toEqual({ reaped: true })
      for (const profile of profiles)
        await expect(access(profile)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await owner.shutdown()
    }
  })

  it('discards redundant OpenCode profiles and retains each live profile until its own reap', async () => {
    const { owner, profiles, config, shutdownForQuit } = new FixedFixture('opencode')
    const a = await owner.admit()
    const b = await owner.admit()
    expect(b.reviewerAcpRuntime).toBe(a.reviewerAcpRuntime)
    await expect(access(profiles[1])).rejects.toMatchObject({ code: 'ENOENT' })
    Object.assign(config, { restrictedLaunchKey: 'another-model' })
    const c = await owner.admit()
    expect(c.reviewerAcpRuntime).not.toBe(a.reviewerAcpRuntime)
    expect(new Set(profiles).size).toBe(3)
    await a.release()
    await access(profiles[0])
    await c.release()
    expect(owner.hasActiveWork()).toBe(true)
    await expect(access(profiles[2])).rejects.toMatchObject({ code: 'ENOENT' })
    shutdownForQuit.mockResolvedValueOnce({ reaped: false })
    await b.release()
    // The install preflight must be able to reach the gate to retry cleanup.
    expect(owner.hasActiveWork()).toBe(false)
    shutdownForQuit.mockResolvedValueOnce({ reaped: false })
    await expect(owner.shutdownForUpdateGate()).resolves.toEqual({ reaped: false })
    expect(owner.hasActiveWork()).toBe(false)
    await access(profiles[0])
    await expect(owner.shutdownForUpdateGate()).resolves.toEqual({ reaped: true })
    await expect(access(profiles[0])).rejects.toMatchObject({ code: 'ENOENT' })
    expect(owner.hasActiveWork()).toBe(false)
  })

  it.each([
    ['EBUSY', 5],
    ['EACCES', 1]
  ] as const)(
    'bounds OpenCode cleanup on %s and keeps the profile for the next gate',
    async (code, attempts) => {
      const { owner, profiles, shutdownForQuit } = new FixedFixture('opencode')
      const admission = await owner.admit()
      const failure = Object.assign(new Error('profile unavailable'), { code })
      const remove = vi.mocked(rm).mockClear().mockRejectedValue(failure)
      try {
        await expect(admission.release()).rejects.toBe(failure)
        expect(remove).toHaveBeenCalledTimes(attempts)
        expect(remove).toHaveBeenCalledWith(profiles[0], { recursive: true, force: true })
        expect(owner.hasActiveWork()).toBe(false)
        await access(profiles[0])
      } finally {
        remove.mockReset()
        await owner.shutdownForUpdateGate()
      }
      expect(shutdownForQuit).toHaveBeenCalledOnce()
      await expect(access(profiles[0])).rejects.toMatchObject({ code: 'ENOENT' })
    }
  )

  it('completes the original release when a temporary OpenCode lock clears', async () => {
    const { owner, profiles, shutdownForQuit } = new FixedFixture('opencode')
    const admission = await owner.admit()
    const remove = vi
      .mocked(rm)
      .mockClear()
      .mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'EPERM' }))
    try {
      await admission.release()
      expect(remove).toHaveBeenCalledTimes(2)
      await expect(access(profiles[0])).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      remove.mockReset()
      await owner.shutdown()
    }
    expect(shutdownForQuit).toHaveBeenCalledOnce()
  })

  it('retries a discarded profile without disrupting the shared Reviewer or blocking preflight', async () => {
    const { owner, profiles, shutdownForQuit, release } = new FixedFixture('opencode')
    const first = await owner.admit()
    const locked = Object.assign(new Error('profile locked'), { code: 'EACCES' })
    const remove = vi.mocked(rm).mockClear().mockRejectedValueOnce(locked)
    try {
      const second = await owner.admit()
      expect(second.reviewerAcpRuntime).toBe(first.reviewerAcpRuntime)
      expect(release).toHaveBeenCalledOnce()
      await access(profiles[1])
      await second.release()
      expect(shutdownForQuit).not.toHaveBeenCalled()
      await first.release()
      await expect(access(profiles[0])).rejects.toMatchObject({ code: 'ENOENT' })
      expect(owner.hasActiveWork()).toBe(false)

      remove.mockRejectedValueOnce(locked)
      await expect(owner.shutdownForUpdateGate()).resolves.toEqual({ reaped: false })
      await access(profiles[1])
      expect(owner.hasActiveWork()).toBe(false)
      await expect(owner.shutdown()).resolves.toEqual({ reaped: true })
      await expect(access(profiles[1])).rejects.toMatchObject({ code: 'ENOENT' })
      expect(shutdownForQuit).toHaveBeenCalledOnce()
      expect(release).toHaveBeenCalledTimes(2)
      remove.mockClear()
      await owner.shutdown()
      expect(remove).not.toHaveBeenCalled()
    } finally {
      remove.mockReset()
      await owner.shutdown()
      for (const path of profiles) await rm(path, { recursive: true, force: true })
    }
  })

  it.each(['resolve', 'create'])('cleans the OpenCode profile on %s failure', async (stage) => {
    const { target, createRuntime } = new FixedFixture('opencode')
    let root!: string
    const owner = new ReviewerModelRuntimeOwner({
      appVersion: 'test',
      captureModel: async () => ({ model: 'fixed', fixedTarget: target }),
      resolveTarget: async (_, { opencodeProfile }) => {
        if (!opencodeProfile || opencodeProfile === 'deferred') throw new Error('Missing profile')
        root = opencodeProfile.root
        await access(root)
        if (stage === 'resolve') throw new Error('unavailable')
        return { framework: { id: 'opencode' } } as ResolvedAgentBackend
      },
      createRuntime: createRuntime.mockImplementation(() => {
        throw new Error('factory failed')
      })
    })
    if (stage === 'resolve') await (await owner.admit()).release()
    else await expect(owner.admit()).rejects.toThrow('factory failed')
    await expect(access(root)).rejects.toMatchObject({ code: 'ENOENT' })

    const remove = vi.mocked(rm).mockRejectedValueOnce(new Error('profile locked'))
    try {
      if (stage === 'resolve') await (await owner.admit()).release()
      else await expect(owner.admit()).rejects.toThrow('factory failed')
      await access(root)
      expect(owner.hasActiveWork()).toBe(false)
      await expect(owner.shutdownForUpdateGate()).resolves.toEqual({ reaped: true })
      await expect(access(root)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      remove.mockReset()
      await owner.shutdown()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('keeps the first connection alive while a second admission releases its bridge', async () => {
    const { owner, release, shutdownForQuit } = new FixedFixture()
    const first = await owner.admit()
    let unblock!: () => void
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve
    })
    release.mockImplementationOnce(async () => {
      await blocked
      return undefined
    })
    const joining = owner.admit()
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
    await first.release()
    expect(shutdownForQuit).not.toHaveBeenCalled()
    unblock()
    const second = await joining
    expect(second.reviewerAcpRuntime).toBe(first.reviewerAcpRuntime)
    await second.release()
    expect(shutdownForQuit).toHaveBeenCalledOnce()
  })

  it.each([
    { modelRoute: undefined },
    { sessionOptions: { private: true } },
    { systemPromptAppends: ['different context'] },
    { providerId: 'other' },
    { restrictedLaunchKey: undefined },
    { providerTransportLease: undefined },
    { restrictedLaunchKey: 'rotated' },
    { executablePath: '/other' },
    { sessionModel: 'other' },
    { sessionEffort: 'high' },
    { proxyEnvironmentMode: 'inherit' }
  ])('isolates incompatible or unverified fixed launches %o', async (change) => {
    const { owner, createRuntime, config } = new FixedFixture()
    await owner.admit()
    Object.assign(config, change)
    await owner.admit()
    expect(createRuntime).toHaveBeenCalledTimes(2)
    await owner.shutdown()
  })

  it('retires failed generations and drains shared Reviewers once across the update gate', async () => {
    const { owner, createRuntime, shutdownForQuit } = new FixedFixture()
    const a = await owner.admit()
    const callbacks = createRuntime.mock.calls[0][0].callbacks!
    callbacks.onStateChanged?.({ status: 'error' } as never)
    const b = await owner.admit()
    expect(b.reviewerAcpRuntime).not.toBe(a.reviewerAcpRuntime)
    callbacks.onStateChanged?.({ status: 'closed' } as never)
    const c = await owner.admit()
    expect(c.reviewerAcpRuntime).toBe(b.reviewerAcpRuntime)
    await owner.shutdownForUpdateGate()
    await Promise.all([a.release(), b.release(), c.release()])
    expect(shutdownForQuit).toHaveBeenCalledTimes(2)
    const d = await owner.admit()
    expect(d.reviewerAcpRuntime).not.toBe(c.reviewerAcpRuntime)
    await d.release()
  })

  it('rejects new Reviewer admission for the full data-root handoff window', async () => {
    let dataRootHandoffActive = true
    const owner = new ReviewerModelRuntimeOwner({
      appVersion: 'test',
      captureModel: async () => ({ model: 'inherited-model' }),
      resolveTarget: vi.fn(),
      isDataRootHandoffActive: () => dataRootHandoffActive
    })

    await expect(owner.admit()).rejects.toThrow(/moving data/i)

    dataRootHandoffActive = false
    const admission = await owner.admit()
    await admission.release()
  })

  it('tracks inherited Reviewer work until its shared-runtime admission is released', async () => {
    const owner = new ReviewerModelRuntimeOwner({
      appVersion: 'test',
      captureModel: async () => ({ model: 'inherited-model' }),
      resolveTarget: vi.fn()
    })

    expect(owner.hasActiveWork()).toBe(false)
    const admission = await owner.admit()

    expect(admission.reviewerAcpRuntime).toBeUndefined()
    expect(owner.hasActiveWork()).toBe(true)

    await admission.release()
    expect(owner.hasActiveWork()).toBe(false)
  })

  it.each([
    {
      path: 'claude-code',
      frameworkId: 'claude-code',
      modelRoute: 'claude-anthropic'
    },
    {
      path: 'opencode',
      frameworkId: 'opencode',
      modelRoute: 'opencode-openai'
    },
    {
      path: 'codex-response',
      frameworkId: 'codex',
      modelRoute: 'codex-responses'
    },
    {
      path: 'codex-response-compatibility',
      frameworkId: 'codex',
      modelRoute: 'codex-responses-compatibility'
    },
    {
      path: 'codex-bridge',
      frameworkId: 'codex',
      modelRoute: 'codex-bridge'
    }
  ] as const)(
    'owns an isolated runtime without rewriting the $path backend',
    async ({ path, frameworkId, modelRoute }) => {
      const shutdownForQuit = vi.fn(async () => ({ reaped: true }))
      const fixedRuntime = {
        buildReviewerSession: vi.fn(),
        disposeReviewerSession: vi.fn(),
        sendPrompt: vi.fn(),
        shutdownForQuit
      } as unknown as AcpRuntime
      let runtimeOptions: AcpRuntimeOptions | undefined
      const target = {
        frameworkId,
        providerId: `${path}-reviewer-provider`,
        model: { kind: 'required' as const, id: `${path}-reviewer-model` },
        reasoningEffort: 'high' as const
      }
      const backend = {
        framework: { id: frameworkId },
        modelRoute,
        executablePath: '/agent',
        env: {},
        contextUsageModel: `${target.model.id}-tokenizer`
      } as ResolvedAgentBackend
      const resolveTarget = vi.fn(async () => backend)
      const owner = new ReviewerModelRuntimeOwner({
        appVersion: 'test',
        captureModel: async () => ({ model: target.model.id, fixedTarget: target }),
        resolveTarget,
        createRuntime: (options) => {
          runtimeOptions = options
          return fixedRuntime
        }
      })

      expect(owner.hasActiveWork()).toBe(false)
      const admission = await owner.admit()
      expect(owner.hasActiveWork()).toBe(true)

      expect(admission.model).toBe(target.model.id)
      expect(admission.reviewerAcpRuntime).toBe(fixedRuntime)
      expect(
        runtimeOptions?.resolveBackend?.({
          forcedSkillIds: [],
          systemPromptAppends: ['reviewer rubric']
        })
      ).toBe(backend)
      expect(resolveTarget).toHaveBeenCalledWith(target, {
        ...(frameworkId === 'opencode' ? { opencodeProfile: { root: expect.any(String) } } : {}),
        forcedSkillIds: [],
        systemPromptAppends: [],
        includeSkillAndConnectorContext: false
      })
      expect(() =>
        runtimeOptions?.resolveBackend?.({ forcedSkillIds: [], systemPromptAppends: [] })
      ).toThrow('no longer available')

      await admission.release()
      expect(owner.hasActiveWork()).toBe(false)
      expect(shutdownForQuit).toHaveBeenCalledOnce()
    }
  )

  it('shuts down every admitted runtime and closes further admission', async () => {
    const shutdownForQuit = vi.fn(async () => ({ reaped: true }))
    const releaseBridge = vi.fn(async () => undefined)
    const fixedRuntime = {
      buildReviewerSession: vi.fn(),
      disposeReviewerSession: vi.fn(),
      sendPrompt: vi.fn(),
      shutdownForQuit
    } as unknown as AcpRuntime
    const target = {
      frameworkId: 'claude-code' as const,
      providerId: 'reviewer-provider',
      model: { kind: 'required' as const, id: 'reviewer-model' },
      reasoningEffort: 'high' as const
    }
    const owner = new ReviewerModelRuntimeOwner({
      appVersion: 'test',
      captureModel: async () => ({ model: 'reviewer-model', fixedTarget: target }),
      resolveTarget: vi.fn(
        async () =>
          ({
            framework: { id: 'claude-code' },
            executablePath: '/agent',
            env: {},
            responsesTransportLease: { release: releaseBridge }
          }) as unknown as ResolvedAgentBackend
      ),
      createRuntime: () => fixedRuntime
    })

    const admission = await owner.admit()
    await owner.shutdown()

    expect(shutdownForQuit).toHaveBeenCalledOnce()
    expect(releaseBridge).toHaveBeenCalledOnce()
    await admission.release()
    expect(shutdownForQuit).toHaveBeenCalledOnce()
    await expect(owner.admit()).rejects.toThrow('shutting down')
  })

  it('releases a fixed backend that resolves after shutdown starts', async () => {
    let finishResolution: ((backend: ResolvedAgentBackend) => void) | undefined
    const releaseBridge = vi.fn(async () => undefined)
    const resolution = new Promise<ResolvedAgentBackend>((resolve) => {
      finishResolution = resolve
    })
    const createRuntime = vi.fn()
    const resolveTarget = vi.fn(() => resolution)
    const owner = new ReviewerModelRuntimeOwner({
      appVersion: 'test',
      captureModel: async () => ({
        model: 'reviewer-model',
        fixedTarget: {
          frameworkId: 'claude-code',
          providerId: 'reviewer-provider',
          model: { kind: 'required', id: 'reviewer-model' },
          reasoningEffort: 'high'
        }
      }),
      resolveTarget,
      createRuntime
    })

    const admission = owner.admit()
    await vi.waitFor(() => expect(resolveTarget).toHaveBeenCalledOnce())
    expect(owner.hasActiveWork()).toBe(true)
    let shutdownFinished = false
    const shutdown = owner.shutdown().then(() => {
      shutdownFinished = true
    })
    await Promise.resolve()
    expect(shutdownFinished).toBe(false)
    finishResolution?.({
      framework: { id: 'claude-code' },
      executablePath: '/agent',
      env: {},
      responsesTransportLease: { release: releaseBridge }
    } as unknown as ResolvedAgentBackend)

    await expect(admission).rejects.toThrow('shutting down')
    await shutdown
    expect(owner.hasActiveWork()).toBe(false)
    expect(releaseBridge).toHaveBeenCalledOnce()
    expect(createRuntime).not.toHaveBeenCalled()
  })

  it('uses a non-latching update gate before admitting a fresh runtime', async () => {
    let finishFirstShutdown: ((outcome: { reaped: boolean }) => void) | undefined
    const firstShutdownOutcome = new Promise<{ reaped: boolean }>((resolve) => {
      finishFirstShutdown = resolve
    })
    const firstShutdown = vi.fn(() => firstShutdownOutcome)
    const secondShutdown = vi.fn(async () => ({ reaped: true }))
    const runtimes = [firstShutdown, secondShutdown].map(
      (shutdownForQuit) =>
        ({
          buildReviewerSession: vi.fn(),
          disposeReviewerSession: vi.fn(),
          sendPrompt: vi.fn(),
          shutdownForQuit
        }) as unknown as AcpRuntime
    )
    const owner = new ReviewerModelRuntimeOwner({
      appVersion: 'test',
      captureModel: async () => ({
        model: 'reviewer-model',
        fixedTarget: {
          frameworkId: 'claude-code',
          providerId: 'reviewer-provider',
          model: { kind: 'required', id: 'reviewer-model' },
          reasoningEffort: 'high'
        }
      }),
      resolveTarget: vi.fn(
        async () =>
          ({
            framework: { id: 'claude-code' },
            executablePath: '/agent',
            env: {}
          }) as ResolvedAgentBackend
      ),
      createRuntime: vi.fn(() => {
        const runtime = runtimes.shift()
        if (!runtime) throw new Error('Unexpected Reviewer runtime creation.')
        return runtime
      })
    })

    const firstAdmission = await owner.admit()

    const updateGate = owner.shutdownForUpdateGate()
    await vi.waitFor(() => expect(firstShutdown).toHaveBeenCalledOnce())
    await expect(owner.admit()).rejects.toThrow(
      'Reviewer cannot start while an update is preparing to install.'
    )
    finishFirstShutdown?.({ reaped: true })
    await expect(updateGate).resolves.toEqual({ reaped: true })
    await firstAdmission.release()
    expect(firstShutdown).toHaveBeenCalledOnce()

    const secondAdmission = await owner.admit()
    expect(secondAdmission.reviewerAcpRuntime).toBeDefined()
    await expect(owner.shutdown()).resolves.toEqual({ reaped: true })
    expect(secondShutdown).toHaveBeenCalledOnce()
  })

  it('makes shutdown await a release that is already closing its runtime', async () => {
    let finishRuntimeShutdown: ((outcome: { reaped: boolean }) => void) | undefined
    const runtimeShutdown = new Promise<{ reaped: boolean }>((resolve) => {
      finishRuntimeShutdown = resolve
    })
    const shutdownForQuit = vi.fn(() => runtimeShutdown)
    const fixedRuntime = {
      buildReviewerSession: vi.fn(),
      disposeReviewerSession: vi.fn(),
      sendPrompt: vi.fn(),
      shutdownForQuit
    } as unknown as AcpRuntime
    const owner = new ReviewerModelRuntimeOwner({
      appVersion: 'test',
      captureModel: async () => ({
        model: 'reviewer-model',
        fixedTarget: {
          frameworkId: 'claude-code',
          providerId: 'reviewer-provider',
          model: { kind: 'required', id: 'reviewer-model' },
          reasoningEffort: 'high'
        }
      }),
      resolveTarget: vi.fn(
        async () =>
          ({
            framework: { id: 'claude-code' },
            executablePath: '/agent',
            env: {}
          }) as ResolvedAgentBackend
      ),
      createRuntime: () => fixedRuntime
    })
    const admission = await owner.admit()

    const release = admission.release()
    await vi.waitFor(() => expect(shutdownForQuit).toHaveBeenCalledOnce())
    let shutdownFinished = false
    const shutdown = owner.shutdown().then(() => {
      shutdownFinished = true
    })
    await Promise.resolve()
    expect(shutdownFinished).toBe(false)

    finishRuntimeShutdown?.({ reaped: true })
    await Promise.all([release, shutdown])
    expect(shutdownForQuit).toHaveBeenCalledOnce()
  })

  it('turns an unavailable fixed backend into an actionable Reviewer runtime failure', async () => {
    const createRuntime = vi.fn()
    const owner = new ReviewerModelRuntimeOwner({
      appVersion: 'test',
      captureModel: async () => ({
        model: 'removed-model',
        fixedTarget: {
          frameworkId: 'codex',
          providerId: 'removed-provider',
          model: { kind: 'required', id: 'removed-model' },
          reasoningEffort: 'high'
        }
      }),
      resolveTarget: vi.fn(async () => {
        throw new Error('No active model provider is configured.')
      }),
      createRuntime
    })

    const admission = await owner.admit()

    expect(admission.model).toBe('removed-model')
    expect(createRuntime).not.toHaveBeenCalled()
    await expect(
      admission.reviewerAcpRuntime?.buildReviewerSession({ cwd: '/work', mcpServers: [] })
    ).rejects.toThrow(
      'The configured Reviewer model is unavailable: No active model provider is configured.'
    )
  })

  it('keeps Follow Active on the existing scoped runtime path', async () => {
    const createRuntime = vi.fn()
    const owner = new ReviewerModelRuntimeOwner({
      appVersion: 'test',
      captureModel: async () => ({ model: 'active-model' }),
      resolveTarget: vi.fn(),
      createRuntime
    })

    const admission = await owner.admit()

    expect(admission.model).toBe('active-model')
    expect(admission.reviewerAcpRuntime).toBeUndefined()
    expect(createRuntime).not.toHaveBeenCalled()
    await admission.release()
  })
})
