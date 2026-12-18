import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import {
  assertDesktopRuntimeRestartAllowed,
  createDesktopRuntimeRecovery,
  RuntimeRecoveryStoppedError
} from './desktop-runtime-recovery'
import type { DesktopRuntimeClient } from './desktop-runtime-client'
import type { ServiceLifetimeRecord } from './local-service-lifetime'
import { DesktopBackendStartupError } from './backend-startup'
import type { CredentialDiagnostic } from './credential-identity/diagnostic'

const recoveryLog = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }))
vi.mock('@aipoch/diagnostics/node', () => ({ createLogger: () => recoveryLog }))

vi.mock('./runtime-stop-confirmation', () => ({ isRuntimeProcessAlive: vi.fn(() => true) }))
import { isRuntimeProcessAlive } from './runtime-stop-confirmation'
const client = (pid = 7, owned = false): DesktopRuntimeClient =>
  ({
    processId: () => pid,
    ownsRuntime: () => owned,
    runtimeInfo: () => ({ generation: 'test-generation' }),
    close: vi.fn()
  }) as unknown as DesktopRuntimeClient
const deferred = <T>(): { promise: Promise<T>; resolve(value: T): void } => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}
afterEach(() => {
  vi.useRealTimers()
  vi.mocked(isRuntimeProcessAlive).mockReturnValue(true)
})
describe('same-backend desktop recovery', () => {
  it('discovers a slow replacement and synchronizes it without repeating the launch', async () => {
    vi.useFakeTimers()
    const original = client()
    const replacement = client(8)
    Object.assign(replacement, { runtimeInfo: () => ({ generation: 'replacement' }) })
    vi.mocked(isRuntimeProcessAlive).mockImplementation((pid) => pid === 8)
    const restart = vi.fn(async () => {
      throw new DesktopBackendStartupError('Slow startup', 'bootstrap', false, '/logs')
    })
    const discover = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue(replacement)
    const connect = vi.fn(async () => original)
    const activate = vi.fn(async (_client, _signal, announce) => announce())
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      connect,
      restart,
      discover,
      activate,
      automatic: true,
      timeoutMs: 1_000,
      onState: vi.fn()
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(restart).toHaveBeenCalledOnce()
    expect(discover).toHaveBeenCalledTimes(2)
    expect(connect).not.toHaveBeenCalled()
    expect(activate).toHaveBeenCalledExactlyOnceWith(
      replacement,
      expect.any(AbortSignal),
      expect.any(Function)
    )
    expect(recovery.state()).toMatchObject({
      phase: 'connected',
      generation: 'replacement',
      restartedGeneration: 'replacement'
    })
  })

  it('publishes timeout diagnostics when the next retry starts after the deadline', async () => {
    vi.useFakeTimers()
    const original = client()
    const connect = vi.fn(async () => {
      throw Object.assign(new Error('endpoint refused'), { code: 'ECONNREFUSED' })
    })
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      connect,
      activate: vi.fn(),
      onState: vi.fn(),
      automatic: true,
      timeoutMs: 400
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(400)
    expect(connect).toHaveBeenCalledOnce()
    expect(recovery.state()).toMatchObject({ phase: 'disconnected', reason: 'recovery-timeout' })
    expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({
      timedOut: true,
      operation: 'connect',
      failurePid: 7,
      failureGeneration: 'test-generation',
      error: { message: 'endpoint refused', code: 'ECONNREFUSED' }
    })
  })

  it('keeps a manual repair failure through later discovery misses and requires child exit before relaunch', async () => {
    vi.useFakeTimers()
    const original = client()
    const replacement = client(9)
    Object.assign(replacement, { runtimeInfo: () => ({ generation: 'replacement' }) })
    const slow = { pid: 8, exitCode: null as number | null, signalCode: null }
    const repair: NonNullable<
      Parameters<typeof createDesktopRuntimeRecovery>[0]['repair']
    > = async (_signal, trackLaunch) => {
      trackLaunch(slow as import('node:child_process').ChildProcess)
      throw new DesktopBackendStartupError('Slow repair', 'bootstrap', false, '/logs')
    }
    const discover = vi.fn(async () => undefined)
    const restart = vi.fn(async () => replacement)
    const connect = vi.fn(async () => {
      throw new Error('old endpoint unavailable')
    })
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      connect,
      restart,
      repair: vi.fn(repair),
      discover,
      activate: vi.fn(async () => undefined),
      automatic: true,
      timeoutMs: 700,
      onState: vi.fn()
    })
    recovery.disconnect(original)
    await recovery.reconnect()
    vi.mocked(isRuntimeProcessAlive).mockImplementation((pid) => pid === 9)
    await vi.advanceTimersByTimeAsync(700)
    expect(recovery.state().reason).toBe('recovery-timeout')
    expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({
      timedOut: true,
      operation: 'repair',
      failureGeneration: 'test-generation',
      failurePid: 7,
      error: { message: 'Slow repair' }
    })
    await recovery.reconnect()
    expect(discover).toHaveBeenCalledTimes(3)
    expect(connect).toHaveBeenCalledOnce()
    expect(restart).not.toHaveBeenCalled()
    slow.exitCode = 1
    await recovery.reconnect()
    expect(discover).toHaveBeenCalledTimes(4)
    expect(restart).toHaveBeenCalledOnce()
    expect(recovery.state()).toMatchObject({
      phase: 'connected',
      restartedGeneration: 'replacement'
    })
  })

  it('stops automatic discovery if the newly authenticated backend is already stopping', async () => {
    vi.useFakeTimers()
    const original = client()
    const next = client(8)
    Object.assign(next, {
      runtimeInfo: () => ({ generation: 'replacement', controlReason: 'runtime-stopping' })
    })
    vi.mocked(isRuntimeProcessAlive).mockImplementation((pid) => pid === 8)
    const restart = vi
      .fn()
      .mockRejectedValue(
        new DesktopBackendStartupError('Slow startup', 'bootstrap', false, '/logs')
      )
    const discover = vi.fn().mockResolvedValue(next)
    const activate = vi.fn()
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      connect: vi.fn(),
      restart,
      discover,
      activate,
      automatic: true,
      timeoutMs: 1_000,
      onState: vi.fn()
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(restart).toHaveBeenCalledOnce()
    expect(discover).toHaveBeenCalledOnce()
    expect(next.close).toHaveBeenCalledOnce()
    expect(activate).not.toHaveBeenCalled()
    expect(recovery.state().reason).toBe('service-stopped')
    expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({ timedOut: false })
  })

  it('keeps timeout diagnostics terminal if the candidate disconnects at the deadline', async () => {
    vi.useFakeTimers()
    const original = client()
    const next = client()
    const activation = deferred<void>()
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      connect: async () => next,
      activate: async (_client, _signal, ready) => {
        ready()
        await activation.promise
      },
      onState: vi.fn(),
      automatic: true,
      timeoutMs: 500
    })
    recovery.disconnect(original)
    const attempt = recovery.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(recovery.state().phase).toBe('reconciling')
    vi.setSystemTime(Date.now() + 500)
    recovery.disconnect(next)
    await attempt
    activation.resolve()
    expect(recovery.state()).toMatchObject({ phase: 'disconnected', reason: 'recovery-timeout' })
    expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({ timedOut: true })
  })

  it('does not start activation when waiting for control used the remaining deadline', async () => {
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const original = client()
      const next = client()
      const refreshed = deferred<ReturnType<DesktopRuntimeClient['runtimeInfo']>>()
      const refreshControl = vi.fn(() => refreshed.promise)
      Object.assign(next, {
        runtimeInfo: () => ({ generation: 'test-generation', controlReason: 'operation-pending' }),
        refreshControl
      })
      const activate = vi.fn()
      const recovery = createDesktopRuntimeRecovery({
        client: original,
        connect: async () => next,
        activate,
        timeoutMs: 1_000,
        onState: vi.fn()
      })
      recovery.disconnect(original)
      const attempt = recovery.reconnect()
      await vi.waitFor(() => expect(refreshControl).toHaveBeenCalledOnce())
      now += 1_000
      Object.assign(next, { runtimeInfo: () => ({ generation: 'test-generation' }) })
      refreshed.resolve(next.runtimeInfo())
      await attempt
      expect(activate).not.toHaveBeenCalled()
      expect(recovery.state().reason).toBe('recovery-timeout')
      expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({ timedOut: true })
    } finally {
      clock.mockRestore()
    }
  })

  it('retries an explicitly retryable startup error', async () => {
    vi.useFakeTimers()
    const original = client()
    const next = client(8)
    vi.mocked(isRuntimeProcessAlive).mockImplementation((pid) => pid === 8)
    const restart = vi
      .fn()
      .mockRejectedValueOnce(
        new DesktopBackendStartupError('Exited during startup', 'bootstrap', true, '/logs')
      )
      .mockResolvedValue(next)
    const discover = vi.fn()
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      connect: vi.fn(),
      restart,
      discover,
      activate: vi.fn(async (_client, _signal, ready) => ready()),
      automatic: true,
      timeoutMs: 1_000,
      onState: vi.fn()
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(500)
    expect(restart).toHaveBeenCalledTimes(2)
    expect(discover).not.toHaveBeenCalled()
    expect(recovery.state().phase).toBe('connected')
  })

  it('allows a new automatic round to restart after a tracked slow child has exited', async () => {
    vi.useFakeTimers()
    const original = client()
    const slow = { pid: 8, exitCode: null as number | null, signalCode: null }
    const discovered = client(9)
    const next = client(10)
    const alive = new Set([8, 9, 10])
    vi.mocked(isRuntimeProcessAlive).mockImplementation((pid) => alive.has(pid))
    const restart = vi
      .fn<NonNullable<Parameters<typeof createDesktopRuntimeRecovery>[0]['restart']>>()
      .mockImplementationOnce(async (_signal, _authorization, trackLaunch) => {
        trackLaunch(slow as import('node:child_process').ChildProcess)
        throw new DesktopBackendStartupError('Slow startup', 'bootstrap', false, '/logs')
      })
      .mockResolvedValue(next)
    const discover = vi.fn().mockResolvedValueOnce(discovered).mockResolvedValue(undefined)
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      connect: vi.fn(),
      restart,
      discover,
      activate: vi.fn(async (_client, _signal, ready) => ready()),
      automatic: true,
      timeoutMs: 1_000,
      onState: vi.fn()
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(500)
    expect(recovery.state().phase).toBe('connected')
    expect(restart).toHaveBeenCalledOnce()
    slow.exitCode = 75
    alive.delete(slow.pid)
    alive.delete(discovered.processId())
    recovery.disconnect(discovered)
    await vi.advanceTimersByTimeAsync(250)
    expect(discover).toHaveBeenCalledTimes(2)
    expect(restart).toHaveBeenCalledTimes(2)
    expect(recovery.state().phase).toBe('connected')
  })

  it('deduplicates discovery after canceled startup and closes an attachment that arrives after quit', async () => {
    vi.useFakeTimers()
    const original = client()
    const next = client(8)
    const late = deferred<DesktopRuntimeClient>()
    const discover = vi.fn(() => late.promise)
    const restart = vi.fn<
      NonNullable<Parameters<typeof createDesktopRuntimeRecovery>[0]['restart']>
    >(async (_signal, _authorization, trackLaunch) => {
      trackLaunch({
        pid: 8,
        exitCode: null,
        signalCode: null
      } as import('node:child_process').ChildProcess)
      return new Promise(() => {})
    })
    const activate = vi.fn()
    vi.mocked(isRuntimeProcessAlive).mockImplementation((pid) => pid === 8)
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      restart,
      discover,
      connect: vi.fn(),
      activate,
      onState: vi.fn(),
      timeoutMs: 500
    })
    recovery.disconnect(original)
    const starting = recovery.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    recovery.setClosing(true)
    await starting
    recovery.setClosing(false)
    const finding = recovery.reconnect()
    expect(recovery.reconnect()).toBe(finding)
    await vi.advanceTimersByTimeAsync(0)
    expect(discover).toHaveBeenCalledOnce()
    expect(restart).toHaveBeenCalledOnce()
    recovery.setClosing(true)
    await finding
    late.resolve(next)
    await vi.advanceTimersByTimeAsync(0)
    expect(next.close).toHaveBeenCalledOnce()
    expect(activate).not.toHaveBeenCalled()
  })

  it.each(['connect', 'control'])(
    'keeps the concrete failure when %s reaches the deadline',
    async (stage) => {
      vi.useFakeTimers()
      const original = client()
      const pending = client()
      Object.assign(pending, {
        runtimeInfo: () => ({ generation: 'test-generation', controlReason: 'operation-pending' }),
        refreshControl: vi.fn(async () => {})
      })
      const connect = vi
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error('endpoint refused'), { code: 'ECONNREFUSED' })
        )
        .mockImplementation(() =>
          stage === 'connect' ? new Promise(() => {}) : Promise.resolve(pending)
        )
      const recovery = createDesktopRuntimeRecovery({
        client: original,
        connect,
        activate: vi.fn(),
        onState: vi.fn(),
        automatic: true,
        timeoutMs: 1_000
      })
      recovery.disconnect(original)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(connect).toHaveBeenCalledTimes(2)
      expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({
        timedOut: true,
        operation: 'connect',
        error: { message: 'endpoint refused', code: 'ECONNREFUSED' }
      })
      recovery.setClosing(true)
    }
  )
  it('retains the credential classification without logging a raw startup error', async () => {
    const original = client()
    const failure = new DesktopBackendStartupError(
      'Startup failed api_key=private-recovery-key at C:\\private-user\\logs',
      'credentials',
      true,
      'C:\\private-user\\logs',
      {
        protocolVersion: 1,
        attemptId: '84467a64-32a4-40d9-88a7-c509b8bcc923',
        stage: 'credentials',
        kind: 'failed',
        code: 'credential-unavailable',
        reason: 'ciphertext-inventory-unavailable',
        diagnostic: {
          code: 'inventory-failed',
          source: 'cookies',
          stage: 'read-files',
          reason: 'operation-failed',
          systemCode: 'EACCES'
        }
      }
    )
    Object.assign(failure, { cause: Object.assign(new Error('read denied'), { code: 'EACCES' }) })
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      connect: async () => {
        throw failure
      },
      activate: vi.fn(),
      onState: vi.fn()
    })
    recovery.disconnect(original)
    await recovery.reconnect()
    const diagnostics = JSON.parse(recovery.state().diagnostics!)
    expect(diagnostics).toMatchObject({
      reason: 'attempt-failed',
      startupStage: 'credentials',
      credentialReason: 'ciphertext-inventory-unavailable',
      error: { name: 'DesktopBackendStartupError' },
      credentialDiagnostic: { code: 'inventory-failed', source: 'cookies', systemCode: 'EACCES' }
    })
    expect(recovery.state().diagnostics).not.toContain('private-recovery-key')
    expect(recovery.state().diagnostics).not.toContain('private-user')
    expect(recovery.state().diagnostics).not.toContain('read denied')
    expect(recoveryLog.warn).toHaveBeenCalledWith(
      'desktop runtime recovery failed',
      expect.objectContaining({ startupStage: 'credentials', error: diagnostics.error })
    )
    expect(recoveryLog.warn.mock.lastCall?.[1]).toHaveProperty('startupFailure', {
      reason: 'ciphertext-inventory-unavailable',
      diagnostic: {
        code: 'inventory-failed',
        source: 'cookies',
        stage: 'read-files',
        reason: 'operation-failed',
        systemCode: 'EACCES'
      }
    })
  })
  it('deduplicates concurrent attempts, waits for reconciliation, ignores old disconnects', async () => {
    recoveryLog.info.mockClear()
    const old = client()
    const next = client()
    const hydration = deferred<void>()
    const connect = vi.fn(async () => next)
    const recovery = createDesktopRuntimeRecovery({
      client: old,
      connect,
      activate: async (_client, _signal, announce) => {
        announce()
        await hydration.promise
      },
      onState: vi.fn()
    })
    recovery.disconnect(old)
    const a = recovery.reconnect()
    const b = recovery.reconnect()
    expect(a).toBe(b)
    await vi.waitFor(() => expect(recovery.state().phase).toBe('reconciling'))
    expect(recoveryLog.info).not.toHaveBeenCalled()
    hydration.resolve()
    await a
    recovery.disconnect(old)
    expect(recovery.state().phase).toBe('connected')
    expect(connect).toHaveBeenCalledTimes(1)
    expect(recoveryLog.info).toHaveBeenCalledExactlyOnceWith('desktop runtime reconnected', {
      epoch: recovery.state().epoch
    })
  })
  it('preserves owned authority only while the original retained child is alive', async () => {
    const old = client(7, true)
    const child = {
      pid: 7,
      exitCode: null,
      signalCode: null
    } as unknown as import('node:child_process').ChildProcess
    const next = client(7, true)
    const recovery = createDesktopRuntimeRecovery({
      client: old,
      startedProcess: child,
      connect: async () => next,
      activate: async () => undefined,
      onState: vi.fn()
    })
    recovery.disconnect(old)
    await recovery.reconnect()
    expect(recovery.state().phase).toBe('connected')
    vi.mocked(isRuntimeProcessAlive).mockReturnValue(false)
    recovery.disconnect(next)
    expect(recovery.state().phase).toBe('unavailable')
  })
  it('rejects a replacement generation even when the PID is reused', async () => {
    const old = client()
    const next = client(7, true)
    Object.assign(next, { runtimeInfo: () => ({ generation: 'replacement' }) })
    const activate = vi.fn()
    const recovery = createDesktopRuntimeRecovery({
      client: old,
      connect: async () => next,
      activate,
      onState: vi.fn()
    })
    recovery.disconnect(old)
    await recovery.reconnect()
    expect(recovery.state().phase).toBe('unavailable')
    expect(activate).not.toHaveBeenCalled()
  })
  it('refuses an authenticated replacement PID without acquiring lifecycle authority', async () => {
    const old = client()
    const replacement = client(8)
    const activate = vi.fn()
    const recovery = createDesktopRuntimeRecovery({
      client: old,
      connect: async () => replacement,
      activate,
      onState: vi.fn()
    })
    recovery.disconnect(old)
    await recovery.reconnect()
    expect(recovery.state().phase).toBe('unavailable')
    expect(replacement.close).toHaveBeenCalledOnce()
    expect(activate).not.toHaveBeenCalled()
  })
  it('reconnects a healthy service before considering residual repair', async () => {
    const old = client(7, true)
    const repair = vi.fn()
    const recovery = createDesktopRuntimeRecovery({
      client: old,
      connect: async () => client(7, true),
      repair,
      activate: vi.fn(async () => undefined),
      onState: vi.fn()
    })
    recovery.disconnect(old)
    await recovery.reconnect()
    expect(repair).not.toHaveBeenCalled()
    expect(recovery.state().phase).toBe('connected')
  })

  it('does not let retirement of the original process cancel its explicit repair', async () => {
    const old = client(7, true)
    const next = client(8, true)
    const replacement = deferred<DesktopRuntimeClient>()
    const repair = vi.fn(() => replacement.promise)
    const recovery = createDesktopRuntimeRecovery({
      client: old,
      connect: async () => {
        throw new Error('ENOENT')
      },
      repair,
      activate: async () => undefined,
      onState: vi.fn()
    })
    recovery.disconnect(old)
    const attempt = recovery.reconnect()
    await vi.waitFor(() => expect(repair).toHaveBeenCalledOnce())
    vi.mocked(isRuntimeProcessAlive).mockImplementation((pid) => pid === 8)
    recovery.disconnect(old)
    replacement.resolve(next)
    await attempt
    expect(recovery.state().phase).toBe('connected')
    recovery.disconnect(old)
    expect(recovery.state().phase).toBe('connected')
    recovery.disconnect(next)
    expect(recovery.state().phase).toBe('disconnected')
  })

  it('bounds a hung connection and closes its late result', async () => {
    vi.useFakeTimers()
    const old = client()
    const next = client()
    const connection = deferred<DesktopRuntimeClient>()
    const recovery = createDesktopRuntimeRecovery({
      client: old,
      connect: () => connection.promise,
      activate: vi.fn(),
      onState: vi.fn(),
      timeoutMs: 100
    })
    recovery.disconnect(old)
    const result = recovery.reconnect()
    await vi.advanceTimersByTimeAsync(100)
    await result
    expect(recovery.state().phase).toBe('disconnected')
    connection.resolve(next)
    await vi.advanceTimersByTimeAsync(0)
    expect(next.close).toHaveBeenCalledOnce()
  })
  it('cancels an unanswered control refresh and ignores its late reply', async () => {
    const old = client()
    const next = client()
    const refresh = deferred<ReturnType<DesktopRuntimeClient['runtimeInfo']>>()
    const refreshControl = vi.fn(() => refresh.promise)
    Object.assign(next, {
      runtimeInfo: () => ({ generation: 'test-generation', controlReason: 'operation-pending' }),
      refreshControl
    })
    const activate = vi.fn()
    const recovery = createDesktopRuntimeRecovery({
      client: old,
      connect: async () => next,
      activate,
      onState: vi.fn()
    })
    recovery.disconnect(old)
    const result = recovery.reconnect()
    await vi.waitFor(() => expect(refreshControl).toHaveBeenCalledOnce())
    recovery.setClosing(true)
    await result
    expect(next.close).toHaveBeenCalledOnce()
    expect(recovery.state()).toMatchObject({ phase: 'disconnected', closing: true })
    Object.assign(next, {
      runtimeInfo: () => ({ generation: 'test-generation', control: 'granted' })
    })
    refresh.resolve(next.runtimeInfo())
    await Promise.resolve()
    expect(activate).not.toHaveBeenCalled()
  })
  it('retains a mid-quit disconnect and resumes automatic recovery only after canceled quit', async () => {
    vi.useFakeTimers()
    const old = client()
    const next = client()
    const connect = vi.fn(async () => next)
    const recovery = createDesktopRuntimeRecovery({
      client: old,
      connect,
      automatic: true,
      activate: async () => undefined,
      onState: vi.fn()
    })
    recovery.setClosing(true)
    recovery.disconnect(old)
    await recovery.reconnect()
    await vi.advanceTimersByTimeAsync(1000)
    expect(connect).not.toHaveBeenCalled()
    expect(recovery.state()).toMatchObject({ closing: true, reason: 'connection-lost' })
    expect(recovery.state().phase).not.toBe('connected')
    recovery.setClosing(false)
    await vi.advanceTimersByTimeAsync(250)
    expect(connect).toHaveBeenCalledOnce()
    expect(recovery.state()).toMatchObject({ phase: 'connected', closing: false })
  })
  it('cancels hung activation on quit and allows another attempt after canceled quit', async () => {
    const old = client()
    const next = client()
    const hydration = deferred<void>()
    const activate = vi.fn(() => hydration.promise)
    const recovery = createDesktopRuntimeRecovery({
      client: old,
      connect: async () => next,
      activate,
      onState: vi.fn()
    })
    recovery.disconnect(old)
    const result = recovery.reconnect()
    await vi.waitFor(() => expect(activate).toHaveBeenCalledOnce())
    recovery.setClosing(true)
    await result
    expect(next.close).toHaveBeenCalledOnce()
    expect(recovery.state().closing).toBe(true)
    recovery.setClosing(false)
    expect(recovery.state()).toMatchObject({ phase: 'disconnected', closing: false })
  })
  it('does not announce connected after candidate disconnects during hydration', async () => {
    const old = client()
    const next = client()
    const hydration = deferred<void>()
    const recovery = createDesktopRuntimeRecovery({
      client: old,
      connect: async () => next,
      activate: (_client, _signal, announce) => {
        announce()
        return hydration.promise
      },
      onState: vi.fn()
    })
    recovery.disconnect(old)
    const result = recovery.reconnect()
    await vi.waitFor(() => expect(recovery.state().phase).toBe('reconciling'))
    recovery.disconnect(next)
    hydration.resolve()
    await result
    expect(recovery.state().phase).toBe('disconnected')
  })
})

describe('reconciliation event buffer', () => {
  it('exports bounded channel diagnostics for count and byte overflows across resets', async () => {
    const { createDesktopRecoveryEventBuffer } = await import('./desktop-recovery-event-buffer')
    const { projectDiagnosticError } = await import('./session-diagnostics/detail')
    const buffer = createDesktopRecoveryEventBuffer()
    const event = { channel: 'sessions:catalog-changed', payload: null }
    const bytes = Buffer.byteLength(JSON.stringify(event))
    for (let i = 0; i < 2048; i++) buffer.push(event)
    const overflow = (incoming: { channel: string; payload: unknown }): unknown => {
      const error = vi.fn(() => buffer.push(incoming))
      expect(error).toThrow('Desktop recovery event budget exceeded.')
      const details = projectDiagnosticError(error.mock.results[0].value)?.details
      return JSON.parse(String(details))
    }
    expect(overflow(event)).toEqual({
      countExceeded: true,
      bytesExceeded: false,
      queuedEvents: 2048,
      queuedBytes: 2048 * bytes,
      incomingChannel: event.channel,
      incomingBytes: bytes,
      elapsedSinceResetMs: expect.any(Number),
      topQueuedChannels: { [event.channel]: { count: 2048, bytes: 2048 * bytes } }
    })

    buffer.clear()
    const large = { channel: 'private-channel-name', payload: 'x'.repeat(16 * 1024 * 1024) }
    expect(overflow(large)).toMatchObject({
      countExceeded: false,
      bytesExceeded: true,
      queuedEvents: 0,
      queuedBytes: 0,
      incomingChannel: 'other',
      incomingBytes: Buffer.byteLength(JSON.stringify(large)),
      topQueuedChannels: {}
    })
  })

  it('drops an in-flight Session snapshot when its deletion arrives before replay finishes', async () => {
    const { createDesktopRecoveryEventBuffer } = await import('./desktop-recovery-event-buffer')
    const buffer = createDesktopRecoveryEventBuffer()
    const snapshot = deferred<unknown>()
    const deliver = vi.fn()
    buffer.push({
      channel: 'session:updated',
      payload: {
        kind: 'session-invalidation',
        projectId: 'p',
        sessionId: 's',
        revision: 1,
        originClientId: 'other'
      }
    })
    const replay = buffer.drain({
      load: () => snapshot.promise,
      deliver,
      signal: new AbortController().signal
    })
    buffer.push({ channel: 'session:deleted', payload: { projectId: 'p', sessionId: 's' } })
    snapshot.resolve({ id: 's', projectId: 'p', revision: 1 })
    await replay
    expect(deliver).toHaveBeenCalledExactlyOnceWith({
      channel: 'session:deleted',
      payload: { projectId: 'p', sessionId: 's' }
    })
  })

  it('cancels replay without installing a late snapshot and can begin a new recovery', async () => {
    const { createDesktopRecoveryEventBuffer } = await import('./desktop-recovery-event-buffer')
    const buffer = createDesktopRecoveryEventBuffer()
    const snapshot = deferred<unknown>()
    const deliver = vi.fn()
    const controller = new AbortController()
    buffer.push({
      channel: 'session:updated',
      payload: {
        kind: 'session-invalidation',
        projectId: 'p',
        sessionId: 's',
        revision: 1,
        originClientId: 'other'
      }
    })
    const replay = buffer.drain({
      load: () => snapshot.promise,
      deliver,
      signal: controller.signal
    })
    const outcome = expect(replay).rejects.toThrow('canceled')
    controller.abort()
    await outcome
    snapshot.resolve({ id: 's', projectId: 'p', revision: 1 })
    buffer.clear()
    buffer.push({ channel: 'project:created', payload: { id: 'p' } })
    await buffer.drain({ load: vi.fn(), deliver, signal: new AbortController().signal })
    expect(deliver).toHaveBeenCalledExactlyOnceWith({
      channel: 'project:created',
      payload: { id: 'p' }
    })
  })
})

describe('Windows live proof recovery', () => {
  type RecoveryOptions = Parameters<typeof createDesktopRuntimeRecovery>[0]

  function startupFailure(
    diagnostic: CredentialDiagnostic = { code: 'live-proof-failed', detail: 'encrypt-failed' },
    options: {
      canRetry?: boolean
      liveProof?: boolean
      stage?: DesktopBackendStartupError['stage']
    } = {}
  ): DesktopBackendStartupError {
    return new DesktopBackendStartupError(
      'Synthetic raw credential message and path',
      options.stage ?? 'credentials',
      options.canRetry ?? true,
      '/logs',
      {
        protocolVersion: 1,
        attemptId: '84467a64-32a4-40d9-88a7-c509b8bcc923',
        stage: 'credentials',
        kind: 'failed',
        code: 'credential-unavailable',
        reason: 'windows-profile-key-unavailable',
        diagnostic
      },
      options.liveProof ?? true
    )
  }

  function setup(overrides: Partial<RecoveryOptions> = {}): {
    original: DesktopRuntimeClient
    replacement: DesktopRuntimeClient
    alive: Set<number>
    discover: Mock<NonNullable<RecoveryOptions['discover']>>
    restart: Mock<NonNullable<RecoveryOptions['restart']>>
    recovery: ReturnType<typeof createDesktopRuntimeRecovery>
  } {
    const original = client()
    const replacement = client(8)
    Object.assign(replacement, { runtimeInfo: () => ({ generation: 'replacement' }) })
    const alive = new Set([replacement.processId()])
    vi.mocked(isRuntimeProcessAlive).mockImplementation((pid) => alive.has(pid))
    const discover = vi.fn<NonNullable<RecoveryOptions['discover']>>().mockResolvedValue(undefined)
    const restart = vi.fn<NonNullable<RecoveryOptions['restart']>>(
      async (_signal, _authorization, trackLaunch, retryingCredentials) => {
        if (retryingCredentials)
          trackLaunch({
            pid: replacement.processId(),
            exitCode: null,
            signalCode: null
          } as import('node:child_process').ChildProcess)
        return replacement
      }
    )
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      automatic: true,
      connect: vi.fn(),
      discover,
      restart,
      activate: async (_client, _signal, ready) => ready(),
      onState: vi.fn(),
      ...overrides
    })
    return { original, replacement, alive, discover, restart, recovery }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    recoveryLog.warn.mockClear()
    recoveryLog.info.mockClear()
  })

  afterEach(() => vi.restoreAllMocks())

  it.each([
    { detail: 'ipc-timeout', elapsedMs: 3000 },
    { detail: 'ipc-disconnected' },
    { detail: 'ipc-send-failed' },
    { detail: 'encrypt-failed' },
    { detail: 'profile-read-failed', systemCode: 'EBUSY' }
  ] as const)('schedules one rediscovery and restart after $detail', async (details) => {
    const { original, discover, restart, recovery } = setup()
    const diagnostic = { code: 'live-proof-failed', ...details } as const
    restart.mockRejectedValueOnce(startupFailure(diagnostic))
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(249)
    expect(restart).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(restart.mock.calls.map(([, , , retry]) => retry)).toEqual([false])
    expect(discover).not.toHaveBeenCalled()
    expect(recovery.state().phase).toBe('reconnecting')
    expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({
      credentialDiagnostic: diagnostic,
      proofRetryCount: 0,
      crashesInWindow: 1
    })
    await vi.advanceTimersByTimeAsync(249)
    expect(discover).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(discover).toHaveBeenCalledOnce()
    expect(restart.mock.calls.map(([, , , retry]) => retry)).toEqual([false, true])
    expect(discover.mock.invocationCallOrder[0]).toBeLessThan(restart.mock.invocationCallOrder[1])
    expect(recovery.state()).toMatchObject({
      phase: 'connected',
      restartedGeneration: 'replacement'
    })
    expect(recoveryLog.info).toHaveBeenCalledExactlyOnceWith('desktop runtime reconnected', {
      epoch: recovery.state().epoch,
      proofRetryCount: 1
    })
    expect(JSON.stringify(recoveryLog.warn.mock.calls)).not.toContain('Synthetic raw')
  })

  it.each([
    { label: 'missing detail', diagnostic: { code: 'live-proof-failed' } },
    { label: 'unknown detail', diagnostic: { code: 'live-proof-failed', detail: 'unknown' } },
    { label: 'proof size', diagnostic: { code: 'live-proof-failed', detail: 'proof-too-large' } },
    {
      label: 'invalid response',
      diagnostic: { code: 'live-proof-failed', detail: 'invalid-response' }
    },
    {
      label: 'mismatched challenge',
      diagnostic: { code: 'live-proof-failed', detail: 'challenge-mismatch' }
    },
    { label: 'decryption', diagnostic: { code: 'live-proof-failed', detail: 'decrypt-failed' } },
    { label: 'Profile identity', diagnostic: { code: 'profile-changed' } },
    { label: 'key identity', diagnostic: { code: 'key-verification-failed' } },
    {
      label: 'Profile access denied',
      diagnostic: { code: 'live-proof-failed', detail: 'profile-read-failed', systemCode: 'EACCES' }
    },
    {
      label: 'Profile read without a system code',
      diagnostic: { code: 'live-proof-failed', detail: 'profile-read-failed' }
    },
    { label: 'unconfirmed child exit', options: { canRetry: false } },
    { label: 'no locally requested proof', options: { liveProof: false } },
    { label: 'wrong stage', options: { stage: 'bootstrap' } }
  ] as const)('requires explicit recovery after $label', async (input) => {
    const { original, discover, restart, recovery } = setup()
    restart.mockRejectedValueOnce(
      startupFailure(
        'diagnostic' in input ? input.diagnostic : undefined,
        'options' in input ? input.options : undefined
      )
    )
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(recovery.state()).toMatchObject({
      phase: 'unavailable',
      reason: 'credential-recovery-required'
    })
    expect(discover).not.toHaveBeenCalled()
    expect(restart).toHaveBeenCalledOnce()
  })

  it('does not retry a transient failure during an explicit restart', async () => {
    const { original, discover, restart, recovery } = setup()
    restart.mockRejectedValueOnce(startupFailure())
    recovery.disconnect(original)
    await recovery.reconnect()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(recovery.state().reason).toBe('credential-recovery-required')
    expect(discover).not.toHaveBeenCalled()
    expect(restart).toHaveBeenCalledOnce()
  })

  it.each(['ipc-timeout', 'challenge-mismatch', 'bootstrap'] as const)(
    'prevents a third launch when the retry fails with %s',
    async (detail) => {
      const { original, replacement, discover, restart, recovery } = setup()
      restart
        .mockRejectedValueOnce(startupFailure())
        .mockImplementationOnce(async (_signal, _authorization, trackLaunch) => {
          trackLaunch({
            pid: replacement.processId(),
            exitCode: 1,
            signalCode: null
          } as import('node:child_process').ChildProcess)
          throw detail === 'bootstrap'
            ? new DesktopBackendStartupError('Exited', 'bootstrap', true, '/logs')
            : startupFailure({ code: 'live-proof-failed', detail })
        })
      recovery.disconnect(original)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(recovery.state()).toMatchObject({
        phase: 'unavailable',
        reason: detail === 'bootstrap' ? 'startup-not-retryable' : 'credential-recovery-required'
      })
      expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({
        proofRetryCount: 1,
        crashesInWindow: 1,
        ...(detail === 'bootstrap'
          ? {}
          : { credentialDiagnostic: { code: 'live-proof-failed', detail } })
      })
      expect(recoveryLog.warn.mock.lastCall?.[1]).toMatchObject({ proofRetryCount: 1 })
      expect(restart.mock.calls.map(([, , , retry]) => retry)).toEqual([false, true])
      expect(discover).toHaveBeenCalledOnce()
      expect(recoveryLog.info).not.toHaveBeenCalled()
    }
  )

  it.each([true, false])(
    'attaches a discovered replacement without a second restart (ready: %s)',
    async (ready) => {
      const activate = vi.fn<RecoveryOptions['activate']>()
      const { original, replacement, alive, discover, restart, recovery } = setup({ activate })
      activate.mockImplementation(async (_client, _signal, announce) => {
        if (!ready) {
          alive.delete(replacement.processId())
          throw new Error('Discovered replacement exited before activation')
        }
        announce()
      })
      restart.mockRejectedValueOnce(startupFailure())
      discover.mockResolvedValue(replacement)
      recovery.disconnect(original)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(activate).toHaveBeenCalledOnce()
      expect(restart).toHaveBeenCalledOnce()
      expect(discover).toHaveBeenCalledOnce()
      if (ready) {
        expect(recovery.state().phase).toBe('connected')
        expect(recoveryLog.info).toHaveBeenCalledExactlyOnceWith('desktop runtime reconnected', {
          epoch: recovery.state().epoch
        })
      } else {
        expect(recovery.state().reason).toBe('startup-not-retryable')
        expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({ proofRetryCount: 0 })
      }
    }
  )

  it('closes a discovery result from a canceled retry and never launches while closing', async () => {
    const { original, replacement, discover, restart, recovery } = setup()
    const discovery = deferred<DesktopRuntimeClient>()
    discover.mockReturnValue(discovery.promise)
    restart.mockRejectedValueOnce(startupFailure())
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(500)
    expect(discover).toHaveBeenCalledOnce()
    recovery.setClosing(true)
    discovery.resolve(replacement)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(discover.mock.calls[0][0].aborted).toBe(true)
    expect(replacement.close).toHaveBeenCalledOnce()
    expect(restart).toHaveBeenCalledOnce()
  })

  it.each([true, false])(
    'reserves the retry without counting a launch when no child was created (attached: %s)',
    async (attached) => {
      const { original, replacement, restart, recovery } = setup()
      restart.mockRejectedValueOnce(startupFailure()).mockImplementationOnce(async () => {
        if (attached) return replacement
        throw new RuntimeRecoveryStoppedError('A stop was committed before launch')
      })
      recovery.disconnect(original)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(restart.mock.calls.map(([, , , retry]) => retry)).toEqual([false, true])
      if (attached) {
        expect(recovery.state().phase).toBe('connected')
        expect(recoveryLog.info).toHaveBeenCalledExactlyOnceWith('desktop runtime reconnected', {
          epoch: recovery.state().epoch
        })
      } else {
        expect(recovery.state().reason).toBe('service-stopped')
        expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({ proofRetryCount: 0 })
      }
    }
  )

  it('does not turn a rediscovery exception into a later launch opportunity', async () => {
    const { original, discover, restart, recovery } = setup()
    restart.mockRejectedValueOnce(startupFailure())
    discover.mockRejectedValueOnce(new Error('Replacement authentication rejected (403)'))
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(recovery.state().reason).toBe('startup-not-retryable')
    expect(discover).toHaveBeenCalledOnce()
    expect(restart).toHaveBeenCalledOnce()
  })

  it('does not launch again after closing during the one permitted retry', async () => {
    const { original, replacement, alive, discover, restart, recovery } = setup()
    const launch = deferred<DesktopRuntimeClient>()
    const child = {
      pid: replacement.processId(),
      exitCode: null as number | null,
      signalCode: null
    }
    restart
      .mockRejectedValueOnce(startupFailure())
      .mockImplementationOnce(async (_signal, _authorization, trackLaunch) => {
        trackLaunch(child as import('node:child_process').ChildProcess)
        return launch.promise
      })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(500)
    expect(restart).toHaveBeenCalledTimes(2)
    recovery.setClosing(true)
    launch.resolve(replacement)
    await vi.advanceTimersByTimeAsync(0)
    expect(restart.mock.calls[1][0].aborted).toBe(true)
    expect(replacement.close).toHaveBeenCalledOnce()
    child.exitCode = 1
    alive.delete(child.pid)
    recovery.setClosing(false)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(recovery.state().reason).toBe('startup-not-retryable')
    expect(discover).toHaveBeenCalledTimes(2)
    expect(restart).toHaveBeenCalledTimes(2)
  })

  it('does not launch after the first failed attempt and delay have used the recovery deadline', async () => {
    const { original, discover, restart, recovery } = setup()
    restart.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 11_600))
      throw startupFailure({ code: 'live-proof-failed', detail: 'ipc-timeout' })
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(recovery.state()).toMatchObject({ phase: 'unavailable', reason: 'recovery-timeout' })
    expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({
      credentialDiagnostic: { code: 'live-proof-failed', detail: 'ipc-timeout' },
      proofRetryCount: 0,
      timedOut: true
    })
    expect(discover).not.toHaveBeenCalled()
    expect(restart).toHaveBeenCalledOnce()
  })

  it('includes readiness of the retry in the original 12 second deadline', async () => {
    const activate = vi.fn<RecoveryOptions['activate']>(() => new Promise(() => undefined))
    const { original, replacement, restart, recovery } = setup({ activate })
    restart.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 6_000))
      throw startupFailure({ code: 'live-proof-failed', detail: 'ipc-timeout' })
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(11_999)
    expect(activate).toHaveBeenCalledOnce()
    expect(activate.mock.calls[0][1].aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(activate.mock.calls[0][1].aborted).toBe(true)
    expect(replacement.close).toHaveBeenCalledOnce()
    expect(restart).toHaveBeenCalledTimes(2)
    expect(recovery.state().reason).toBe('recovery-timeout')
    expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({
      proofRetryCount: 1,
      credentialDiagnostic: { code: 'live-proof-failed', detail: 'ipc-timeout' },
      timedOut: true
    })
  })
})

describe('automatic recovery rounds', () => {
  it.each([
    { operation: 'restart', reason: 'windows-profile-key-unavailable' },
    { operation: 'restart', reason: 'decryption-failed' },
    {
      operation: 'repair',
      reason: 'ciphertext-inventory-unavailable',
      diagnostic: {
        code: 'inventory-failed',
        source: 'cookies',
        stage: 'read-files',
        reason: 'operation-failed',
        systemCode: 'EBUSY'
      }
    }
  ] as const)(
    'pauses Windows $operation after $reason until the user retries',
    async ({ operation, reason, ...details }) => {
      const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
      try {
        vi.useFakeTimers()
        const original = client()
        let alive = operation === 'repair'
        vi.mocked(isRuntimeProcessAlive).mockImplementation(() => alive)
        const failure = new DesktopBackendStartupError(
          'Startup failed',
          'credentials',
          true,
          '/logs',
          {
            protocolVersion: 1,
            attemptId: '84467a64-32a4-40d9-88a7-c509b8bcc923',
            stage: 'credentials',
            kind: 'failed',
            code: 'credential-unavailable',
            reason,
            ...details
          }
        )
        const launch = vi.fn(async (): Promise<DesktopRuntimeClient> => {
          alive = false
          throw failure
        })
        const recovery = createDesktopRuntimeRecovery({
          client: original,
          automatic: true,
          connect: vi.fn().mockRejectedValue(new Error('Endpoint unavailable')),
          restart: launch,
          repair: launch,
          activate: async () => undefined,
          onState: vi.fn()
        })
        recovery.disconnect(original)
        // Manual repair can finish while the first automatic retry is still queued.
        if (operation === 'repair') await recovery.reconnect()
        await vi.advanceTimersByTimeAsync(20_000)
        expect(launch).toHaveBeenCalledOnce()
        expect(recovery.state()).toMatchObject({
          phase: 'unavailable',
          reason: 'credential-recovery-required'
        })
        expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({
          operation,
          reason: 'credential-recovery-required',
          credentialReason: reason,
          ...('diagnostic' in details ? { credentialDiagnostic: details.diagnostic } : {})
        })
        launch.mockImplementation(async () => {
          alive = true
          return client(8)
        })
        const retry = recovery.reconnect()
        expect(recovery.state()).toMatchObject({
          phase: 'reconnecting',
          reason: undefined,
          diagnostics: undefined
        })
        await retry
        expect(launch).toHaveBeenCalledTimes(2)
        expect(recovery.state().phase).toBe('connected')
      } finally {
        platform.mockRestore()
      }
    }
  )

  it.each([false, true])(
    'never authorizes a stop committed after reconnecting a live generation (quit canceled: %s)',
    async (cancelQuit) => {
      vi.useFakeTimers()
      const original = client()
      const next = {
        ...client(8),
        runtimeInfo: () => ({ generation: 'replacement-b' })
      } as unknown as DesktopRuntimeClient
      let alive = true
      vi.mocked(isRuntimeProcessAlive).mockImplementation(() => alive)
      const lifetime = { intent: undefined as ServiceLifetimeRecord | undefined }
      const pendingReview = deferred<ServiceLifetimeRecord | undefined>()
      const reviewRestart = vi.fn(() => pendingReview.promise)
      const connection = deferred<DesktopRuntimeClient>()
      const launch = vi.fn(async () => {
        alive = true
        return next
      })
      const recovery = createDesktopRuntimeRecovery({
        client: original,
        automatic: true,
        reviewRestart,
        connect: () => connection.promise,
        restart: async (_signal, authorization) => {
          assertDesktopRuntimeRestartAllowed(lifetime.intent, authorization, false)
          return launch()
        },
        activate: async () => undefined,
        onState: vi.fn()
      })
      recovery.disconnect(original)
      const first = recovery.reconnect()
      await vi.advanceTimersByTimeAsync(0)
      expect(reviewRestart).not.toHaveBeenCalled()
      lifetime.intent = {
        version: 1,
        generation: 'test-generation',
        explicit: false,
        stopping: true,
        reason: 'user-stop'
      }
      alive = false
      if (cancelQuit) recovery.setClosing(true)
      connection.resolve(original)
      pendingReview.resolve(lifetime.intent)
      await first
      if (cancelQuit) recovery.setClosing(false)
      await vi.advanceTimersByTimeAsync(300)
      expect(launch).not.toHaveBeenCalled()
      expect(recovery.state()).toMatchObject({ phase: 'unavailable', reason: 'service-stopped' })
      await recovery.reconnect()
      expect(reviewRestart).toHaveBeenCalledWith('test-generation')
      expect(launch).toHaveBeenCalledOnce()
      expect(recovery.state().phase).toBe('connected')
      recovery.setClosing(true)
    }
  )

  it('does not renew a manual restart authorization after the replacement is force-stopped during hydration', async () => {
    vi.useFakeTimers()
    const original = client(7)
    const replacement = {
      ...client(8),
      runtimeInfo: () => ({ generation: 'replacement-b' })
    } as unknown as DesktopRuntimeClient
    const later = {
      ...client(9),
      runtimeInfo: () => ({ generation: 'replacement-c' })
    } as unknown as DesktopRuntimeClient
    const alive = new Set<number>()
    vi.mocked(isRuntimeProcessAlive).mockImplementation((pid) => alive.has(pid))
    let intent: ServiceLifetimeRecord = {
      version: 1,
      generation: 'test-generation',
      explicit: false,
      stopping: true,
      reason: 'user-stop'
    }
    const readIntent = vi.fn(async () => ({ ...intent }))
    const reviewRestart = vi.fn(async (generation: string) => {
      const reviewed = await readIntent()
      return reviewed.stopping && reviewed.generation === generation ? reviewed : undefined
    })
    const launch = vi.fn(async () => {
      const candidate = launch.mock.calls.length === 1 ? replacement : later
      alive.add(candidate.processId())
      return candidate
    })
    const hydration = deferred<void>()
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      automatic: true,
      reviewRestart,
      connect: async () => replacement,
      restart: async (_signal, authorization) => {
        assertDesktopRuntimeRestartAllowed(await readIntent(), authorization, false)
        return launch()
      },
      activate: async (candidate, _signal, announce) => {
        announce()
        if (candidate === replacement) await hydration.promise
      },
      onState: vi.fn()
    })
    recovery.disconnect(original)
    const first = recovery.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(recovery.state()).toMatchObject({ phase: 'reconciling', generation: 'replacement-b' })
    intent = { ...intent, generation: 'replacement-b' }
    alive.delete(8)
    recovery.disconnect(replacement)
    await first
    await vi.advanceTimersByTimeAsync(300)
    expect(recovery.state()).toMatchObject({ phase: 'unavailable', reason: 'service-stopped' })
    expect(launch).toHaveBeenCalledOnce()
    expect(reviewRestart.mock.calls).toEqual([['test-generation']])
    // Only a second explicit click can review B's new stop record and authorize C.
    await recovery.reconnect()
    expect(reviewRestart.mock.calls).toEqual([['test-generation'], ['replacement-b']])
    expect(launch).toHaveBeenCalledTimes(2)
    expect(recovery.state()).toMatchObject({
      phase: 'connected',
      restartedGeneration: 'replacement-c'
    })
    recovery.setClosing(true)
    hydration.resolve()
  })

  it('rejects a changed stop or committed update at the final launch check', () => {
    const reviewed: ServiceLifetimeRecord = {
      version: 1,
      generation: 'a',
      explicit: false,
      stopping: true,
      reason: 'user-stop'
    }
    expect(() => assertDesktopRuntimeRestartAllowed(reviewed, { ...reviewed }, false)).not.toThrow()
    expect(() =>
      assertDesktopRuntimeRestartAllowed({ ...reviewed, generation: 'b' }, reviewed, false)
    ).toThrow('intentionally stopped')
    expect(() => assertDesktopRuntimeRestartAllowed(reviewed, reviewed, true)).toThrow(
      'intentionally stopped'
    )
  })

  it('bounds an unanswered manual stop review and never launches from its late result', async () => {
    vi.useFakeTimers()
    vi.mocked(isRuntimeProcessAlive).mockReturnValue(false)
    const original = client()
    const review = deferred<ServiceLifetimeRecord | undefined>()
    const restart = vi.fn()
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      timeoutMs: 100,
      reviewRestart: () => review.promise,
      restart,
      connect: vi.fn(),
      activate: vi.fn(),
      onState: vi.fn()
    })
    recovery.disconnect(original)
    const result = recovery.reconnect()
    await vi.advanceTimersByTimeAsync(100)
    await result
    expect(recovery.state().phase).toBe('unavailable')
    review.resolve({
      version: 1,
      generation: 'test-generation',
      explicit: false,
      stopping: true,
      reason: 'user-stop'
    })
    await Promise.resolve()
    expect(restart).not.toHaveBeenCalled()
  })

  it('does not reset the recovery deadline when a socket connects but synchronization hangs', async () => {
    vi.useFakeTimers()
    const original = client()
    const connect = vi.fn(async () => client())
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      automatic: true,
      timeoutMs: 1000,
      connect,
      activate: async (_candidate, _signal, announce) => {
        announce()
        await new Promise(() => undefined)
      },
      onState: vi.fn()
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(1500)
    expect(recovery.state().phase).not.toBe('connected')
    const attempts = connect.mock.calls.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(connect).toHaveBeenCalledTimes(attempts)
    recovery.setClosing(true)
  })

  it('keeps automatic retry in progress without flashing manual actions between attempts', async () => {
    vi.useFakeTimers()
    const original = client()
    const onState = vi.fn()
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      automatic: true,
      connect: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      activate: vi.fn(),
      onState
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(600)
    expect(onState.mock.calls.map(([state]) => state.phase)).not.toContain('unavailable')
    recovery.setClosing(true)
  })

  it('does not launch another backend after a non-retryable startup timeout', async () => {
    vi.useFakeTimers()
    vi.mocked(isRuntimeProcessAlive).mockReturnValue(false)
    const original = client()
    const restart = vi
      .fn()
      .mockRejectedValue(
        new DesktopBackendStartupError('Surviving backend', 'bootstrap', false, '/logs')
      )
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      automatic: true,
      restart,
      connect: vi.fn(),
      activate: vi.fn(),
      onState: vi.fn()
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(restart).toHaveBeenCalledOnce()
    expect(recovery.state()).toMatchObject({
      phase: 'unavailable',
      reason: 'startup-not-retryable'
    })
  })

  it('stops automatic restarts after the third proven process death', async () => {
    vi.useFakeTimers()
    const original = client()
    let latest = original
    let alive = true
    vi.mocked(isRuntimeProcessAlive).mockImplementation(() => alive)
    const restart = vi.fn(async () => {
      alive = true
      latest = {
        ...client(),
        runtimeInfo: () => ({ generation: `generation-${restart.mock.calls.length}` })
      } as unknown as DesktopRuntimeClient
      return latest
    })
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      automatic: true,
      restart,
      connect: async () => latest,
      activate: async () => undefined,
      onState: vi.fn()
    })
    for (let index = 0; index < 3; index++) {
      alive = false
      recovery.disconnect(latest)
      await vi.advanceTimersByTimeAsync(300)
    }
    expect(restart).toHaveBeenCalledTimes(2)
    expect(recovery.state()).toMatchObject({ phase: 'unavailable', reason: 'crash-limit' })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(restart).toHaveBeenCalledTimes(2)
    // The crash-limit branch throws before its first await. Its settled Promise must not
    // occupy the in-flight slot and prevent the user's new recovery round.
    await recovery.reconnect()
    expect(restart).toHaveBeenCalledTimes(3)
    expect(recovery.state().phase).toBe('connected')
    alive = false
    recovery.disconnect(latest)
    await vi.advanceTimersByTimeAsync(300)
    expect(restart).toHaveBeenCalledTimes(4)
    recovery.setClosing(true)
  })

  it('bounds repeated synchronous connection failures and gives manual retry a new budget', async () => {
    vi.useFakeTimers()
    const original = client()
    const connect = vi.fn<() => Promise<DesktopRuntimeClient>>(() => {
      throw new Error('connection refused')
    })
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      automatic: true,
      timeoutMs: 1000,
      connect,
      activate: async () => undefined,
      onState: vi.fn()
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(2000)
    expect(recovery.state()).toMatchObject({ phase: 'disconnected', reason: 'recovery-timeout' })
    expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({
      timedOut: true,
      error: { message: 'connection refused' }
    })
    const count = connect.mock.calls.length
    await vi.advanceTimersByTimeAsync(2000)
    expect(connect).toHaveBeenCalledTimes(count)
    connect.mockImplementation(async () => client())
    await recovery.reconnect()
    expect(recovery.state().phase).toBe('connected')
    recovery.setClosing(true)
  })

  it('resumes a canceled quit within the existing recovery budget', async () => {
    vi.useFakeTimers()
    const original = client()
    let next = client()
    const connect = vi.fn(async () => next)
    let syncing = true
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      automatic: true,
      timeoutMs: 1000,
      connect,
      activate: async () => {
        if (syncing) await new Promise(() => undefined)
      },
      onState: vi.fn()
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(300)
    recovery.setClosing(true)
    await vi.advanceTimersByTimeAsync(100)
    syncing = false
    next = client()
    recovery.setClosing(false)
    await vi.advanceTimersByTimeAsync(300)
    expect(recovery.state().phase).toBe('connected')
    expect(connect).toHaveBeenCalledTimes(2)
    recovery.setClosing(true)
  })

  it('does not grant a new deadline when quit cancellation comes after budget expiry', async () => {
    vi.useFakeTimers()
    const original = client()
    const connect = vi.fn(async () => client())
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      automatic: true,
      timeoutMs: 1000,
      connect,
      activate: async () => new Promise(() => undefined),
      onState: vi.fn()
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(300)
    // Cross the wall-clock deadline before the deadline timer callback gets to run.
    vi.setSystemTime(Date.now() + 1_000)
    recovery.setClosing(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(recovery.state()).toMatchObject({ closing: true, reason: 'connection-lost' })
    expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({ timedOut: false })
    recovery.setClosing(false)
    expect(recovery.state()).toMatchObject({ phase: 'disconnected', reason: 'recovery-timeout' })
    expect(JSON.parse(recovery.state().diagnostics!)).toMatchObject({ timedOut: true })
    expect(connect).toHaveBeenCalledTimes(1)
    recovery.setClosing(true)
  })

  it('retains restart evidence until a later socket completes synchronization', async () => {
    vi.useFakeTimers()
    const original = client()
    const next = {
      ...client(8),
      runtimeInfo: () => ({ generation: 'new-generation' })
    } as unknown as DesktopRuntimeClient
    let alive = false
    vi.mocked(isRuntimeProcessAlive).mockImplementation(() => alive)
    let syncFails = true
    const recovery = createDesktopRuntimeRecovery({
      client: original,
      automatic: true,
      connect: async () => next,
      restart: async () => {
        alive = true
        return next
      },
      activate: async () => {
        if (syncFails) {
          syncFails = false
          throw new Error('snapshot failed')
        }
      },
      onState: vi.fn()
    })
    recovery.disconnect(original)
    await vi.advanceTimersByTimeAsync(600)
    expect(recovery.state()).toMatchObject({
      phase: 'connected',
      restartedGeneration: 'new-generation'
    })
    recovery.setClosing(true)
  })
})
