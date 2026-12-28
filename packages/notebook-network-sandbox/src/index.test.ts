import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const backend = vi.hoisted(() => ({
  initialize: vi.fn(),
  wrap: vi.fn(),
  updateConfig: vi.fn(),
  annotateStderr: vi.fn(),
  resetCommandConnections: vi.fn(),
  setCommandExecutionActive: vi.fn(),
  cleanupAfterCommand: vi.fn(),
  refreshWindowsProtection: vi.fn(),
  reset: vi.fn()
}))

vi.mock('../runtime/src/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime/src/index.js')>()),
  NotebookNetworkRuntime: backend
}))

import { NotebookNetworkSandbox, NotebookSandboxPreparationError } from './index.js'
import type { NotebookNetworkSandboxOptions } from './types.js'

const options = (): NotebookNetworkSandboxOptions => ({
  policy: { allowedDomains: ['openalex.org'], deniedDomains: [] },
  resources: { root: '/app/resources/notebook-network-sandbox' }
})
const denyNetwork = async (): Promise<boolean> => false

beforeEach(() => {
  vi.restoreAllMocks()
  for (const mock of Object.values(backend)) mock.mockReset()
  backend.initialize.mockResolvedValue(undefined)
  backend.refreshWindowsProtection.mockResolvedValue({ warnings: [], errors: [] })
  backend.cleanupAfterCommand.mockImplementation(async (_commandId, _reason, processOutcome) => ({
    processesTerminated: processOutcome.processesTerminated,
    networkClosed: true,
    temporaryResourcesRemoved: true
  }))
  backend.reset.mockResolvedValue(undefined)
})

describe('NotebookNetworkSandbox', () => {
  it('admits a new command without forgetting independently releasable process debt', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    const complete = {
      processesTerminated: true,
      networkClosed: true,
      temporaryResourcesRemoved: true
    }
    const debt = {
      ...complete,
      processesTerminated: false,
      admission: 'independent-command-allowed'
    }
    backend.cleanupAfterCommand.mockResolvedValue(debt)
    await sandbox.initialize()
    try {
      const command = { command: 'true', cwd: '/workspace', onNetworkAccessRequest: denyNetwork }
      const first = await sandbox.wrap(command)
      const confirmTermination = vi.fn().mockResolvedValue(false)
      await expect(
        first.cleanup('cancel', { processesTerminated: false, confirmTermination })
      ).resolves.toEqual(debt)
      const fresh = await sandbox.wrap(command)
      expect(() => first.setExecutionActive(true)).toThrow('already closed')
      expect(() => fresh.setExecutionActive(true)).not.toThrow()
      await expect(sandbox.dispose()).rejects.toThrow('cleanup was incomplete')
      expect(backend.reset).not.toHaveBeenCalled()
      expect(confirmTermination).toHaveBeenCalled()
      backend.cleanupAfterCommand.mockResolvedValue(complete)
      confirmTermination.mockResolvedValue(true)
      await expect(first.cleanup('cancel', { processesTerminated: false })).resolves.toEqual(
        complete
      )
      await fresh.cleanup('exit', { processesTerminated: true })
    } finally {
      backend.cleanupAfterCommand.mockResolvedValue(complete)
      await sandbox.dispose()
    }
  })

  it('admits a new command while a launched kernel still owns pending cleanup', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    await sandbox.initialize()
    const command = { command: 'true', cwd: '/workspace', onNetworkAccessRequest: denyNetwork }
    const first = await sandbox.wrap({ ...command, kernelEpochId: 'old-kernel' })
    const entered = Promise.withResolvers<void>()
    const cleanup = Promise.withResolvers<void>()
    const debt = {
      processesTerminated: false,
      networkClosed: false,
      temporaryResourcesRemoved: false
    }
    const complete = {
      processesTerminated: true,
      networkClosed: true,
      temporaryResourcesRemoved: true
    }
    const confirmTermination = vi.fn(async () => false)
    backend.cleanupAfterCommand.mockImplementationOnce(async () => {
      entered.resolve()
      await cleanup.promise
      return debt
    })
    const pending = first.cleanup('exit', { processesTerminated: false, confirmTermination })
    try {
      await entered.promise
      const successor = await sandbox.wrap({ ...command, kernelEpochId: 'new-kernel' })
      const shell = await sandbox.wrap(command)
      expect(backend.cleanupAfterCommand).toHaveBeenCalledOnce()
      expect(confirmTermination).not.toHaveBeenCalled()
      cleanup.resolve()
      await expect(pending).resolves.toEqual(debt)
      await expect(successor.cleanup('exit', { processesTerminated: true })).resolves.toEqual(
        complete
      )
      await shell.cleanup('exit', { processesTerminated: true })
      await expect(sandbox.dispose()).rejects.toThrow('cleanup was incomplete')
      expect(backend.reset).not.toHaveBeenCalled()
      await expect(
        first.cleanup('exit', { processesTerminated: true, processState: 'started-and-reaped' })
      ).resolves.toEqual(complete)
      await sandbox.dispose()
      expect(confirmTermination).toHaveBeenCalledOnce()
      expect(backend.reset).toHaveBeenCalledOnce()
    } finally {
      cleanup.resolve()
      await pending
      backend.cleanupAfterCommand.mockResolvedValue(complete)
      await sandbox.dispose()
    }
  })

  it('keeps Windows Shell proof with its owner while admitting only independent kernels', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    const command = { command: 'fixture', cwd: '/workspace', onNetworkAccessRequest: denyNetwork }
    const shell = { ...command, windowsProcessKind: 'shell' as const }
    const kernel = { ...command, windowsProcessKind: 'kernel' as const, kernelEpochId: 'epoch' }
    const confirmTermination = vi.fn(async () => false)
    try {
      await sandbox.initialize()
      const original = await sandbox.wrap(shell)
      await original.cleanup('timeout', { processesTerminated: false, confirmTermination })
      const independent = await sandbox.wrap(kernel)
      expect(confirmTermination).not.toHaveBeenCalled()
      await independent.cleanup('exit', { processesTerminated: true })
      await expect(sandbox.wrap(shell)).rejects.toThrow('SHELL_CLEANUP_INCOMPLETE')
      await expect(sandbox.wrap(command)).rejects.toThrow('SHELL_CLEANUP_INCOMPLETE')
      expect(confirmTermination).toHaveBeenCalledTimes(2)
      confirmTermination.mockResolvedValue(true)
      const other = await sandbox.wrap(command)
      await other.cleanup('exit', { processesTerminated: false })
      await expect(sandbox.wrap(kernel)).rejects.toThrow('SHELL_CLEANUP_INCOMPLETE')
    } finally {
      Object.defineProperty(process, 'platform', platform)
      backend.cleanupAfterCommand.mockResolvedValue({
        processesTerminated: true,
        networkClosed: true,
        temporaryResourcesRemoved: true
      })
      await sandbox.dispose()
    }
  })

  it('shares one termination verification across concurrent admissions', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    await sandbox.initialize()
    const command = { command: 'true', cwd: '/workspace', onNetworkAccessRequest: denyNetwork }
    const first = await sandbox.wrap(command)
    let confirm!: (value: boolean) => void
    const confirmTermination = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          confirm = resolve
        })
    )
    await first.cleanup('exit', { processesTerminated: false, confirmTermination })
    const next = Promise.all([sandbox.wrap(command), sandbox.wrap(command)])
    await vi.waitFor(() => expect(confirmTermination).toHaveBeenCalledOnce())
    confirm(true)
    const commands = await next
    expect(backend.cleanupAfterCommand).toHaveBeenCalledTimes(2)
    await Promise.all(
      commands.map((wrapped) => wrapped.cleanup('exit', { processesTerminated: true }))
    )
    await sandbox.dispose()
  })
  it('reconciles native cleanup only when the original process owner supplies new evidence', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    await sandbox.initialize()
    const command = { command: 'true', cwd: '/workspace', onNetworkAccessRequest: denyNetwork }
    const first = await sandbox.wrap(command)
    const confirmTermination = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    await first.cleanup('exit', { processesTerminated: false, confirmTermination })
    expect(confirmTermination).not.toHaveBeenCalled()
    await expect(sandbox.wrap(command)).rejects.toThrow('SHELL_CLEANUP_INCOMPLETE')
    expect(backend.wrap).toHaveBeenCalledTimes(1)
    const second = await sandbox.wrap(command)
    expect(confirmTermination).toHaveBeenCalledTimes(2)
    expect(backend.cleanupAfterCommand).toHaveBeenLastCalledWith(expect.any(String), 'exit', {
      processesTerminated: true,
      processState: 'started-and-reaped'
    })
    await second.cleanup('exit', { processesTerminated: true })
    await sandbox.dispose()
  })

  it('releases a never-started command without retaining a process fence', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    await sandbox.initialize()
    const command = { command: 'true', cwd: '/workspace', onNetworkAccessRequest: denyNetwork }
    const wrapped = await sandbox.wrap(command)
    await expect(
      wrapped.cleanup('spawn-failed', {
        processesTerminated: true,
        processState: 'never-started'
      })
    ).resolves.toMatchObject({ processesTerminated: true })
    expect(backend.cleanupAfterCommand.mock.lastCall?.[2]).toMatchObject({
      processesTerminated: true
    })
    expect(backend.cleanupAfterCommand.mock.lastCall?.[2].processState).toBe('never-started')
    const next = await sandbox.wrap(command)
    await next.cleanup('exit', { processesTerminated: true })
    await sandbox.dispose()
  })

  it('keeps termination-unknown fenced until the owning proof succeeds', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    await sandbox.initialize()
    const command = { command: 'true', cwd: '/workspace', onNetworkAccessRequest: denyNetwork }
    const wrapped = await sandbox.wrap(command)
    await expect(
      wrapped.cleanup('exit', {
        processesTerminated: false,
        processState: 'termination-unknown'
      })
    ).resolves.toMatchObject({ processesTerminated: false })
    await expect(sandbox.wrap(command)).rejects.toThrow('SHELL_CLEANUP_INCOMPLETE')
    expect(backend.cleanupAfterCommand.mock.calls.at(-1)?.[2].processState).toBe(
      'termination-unknown'
    )
    backend.cleanupAfterCommand.mockResolvedValue({
      processesTerminated: true,
      networkClosed: true,
      temporaryResourcesRemoved: true
    })
    await sandbox.dispose()
  })
  it('keeps native execution blocked without new termination evidence', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    await sandbox.initialize()
    const command = { command: 'true', cwd: '/workspace', onNetworkAccessRequest: denyNetwork }
    const first = await sandbox.wrap(command)
    await first.cleanup('exit', { processesTerminated: false })
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(sandbox.wrap(command)).rejects.toThrow(
        'SHELL_CLEANUP_INCOMPLETE: Previous shell cleanup could not be reconciled.'
      )
    }
    expect(backend.wrap).toHaveBeenCalledTimes(1)
    expect(backend.cleanupAfterCommand).toHaveBeenCalledTimes(4)
    for (const call of backend.cleanupAfterCommand.mock.calls) {
      expect(call[2]).toEqual({ processesTerminated: false })
    }
    // Release the module singleton after reproducing the retained failure.
    backend.cleanupAfterCommand.mockResolvedValue({
      processesTerminated: true,
      networkClosed: true,
      temporaryResourcesRemoved: true
    })
    await sandbox.dispose()
  })
  it('reports unsupported platforms without starting a backend', async () => {
    const sandbox = new NotebookNetworkSandbox(options())

    await expect(sandbox.status('aix')).resolves.toEqual({ kind: 'unsupported', platform: 'aix' })
    expect(backend.initialize).not.toHaveBeenCalled()
  })

  it('fails closed before initialization', async () => {
    const sandbox = new NotebookNetworkSandbox(options())

    await expect(
      sandbox.wrap({
        command: 'python notebook.py',
        cwd: '/workspace',
        onNetworkAccessRequest: denyNetwork
      })
    ).rejects.toThrow('Notebook network sandbox is not initialized.')
    expect(() => sandbox.updatePolicy({ allowedDomains: [], deniedDomains: [] })).toThrow(
      'Notebook network sandbox is not initialized.'
    )
  })

  it.each(['incomplete', 'throw'] as const)(
    'certifies only the rejected request when admission cleanup is %s',
    async (failure) => {
      const sandbox = new NotebookNetworkSandbox(options())
      vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
      const command = { command: 'true', cwd: '/workspace', onNetworkAccessRequest: denyNetwork }
      const complete = {
        processesTerminated: true,
        networkClosed: true,
        temporaryResourcesRemoved: true
      }
      backend.wrap.mockRejectedValueOnce(new Error('preparation failed'))
      backend.cleanupAfterCommand.mockResolvedValue({ ...complete, networkClosed: false })
      await sandbox.initialize()
      try {
        await expect(sandbox.wrap(command)).rejects.toMatchObject({
          name: 'NotebookSandboxPreparationCleanupError',
          retryCleanup: expect.any(Function)
        })
        const originalId = backend.wrap.mock.calls[0][0].commandId
        if (failure === 'throw')
          backend.cleanupAfterCommand.mockRejectedValue(new Error('cleanup rejected'))
        const results = await Promise.allSettled([sandbox.wrap(command), sandbox.wrap(command)])
        for (const result of results) {
          expect(result.status).toBe('rejected')
          if (result.status === 'rejected') {
            expect(result.reason).toBeInstanceOf(NotebookSandboxPreparationError)
            expect(result.reason.cleanupComplete).toBe(true)
          }
        }
        expect(backend.wrap).toHaveBeenCalledOnce()
        expect(backend.cleanupAfterCommand.mock.calls.every(([id]) => id === originalId)).toBe(true)
        backend.cleanupAfterCommand.mockResolvedValue(complete)
        backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
        const fresh = await sandbox.wrap(command)
        expect(backend.wrap).toHaveBeenCalledTimes(2)
        expect(backend.cleanupAfterCommand.mock.lastCall?.[0]).toBe(originalId)
        await fresh.cleanup('exit', { processesTerminated: true })
      } finally {
        backend.cleanupAfterCommand.mockResolvedValue(complete)
        await sandbox.dispose()
      }
    }
  )

  it('awaits one backend cleanup when command preparation fails', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockRejectedValue(new Error('preparation failed'))

    await sandbox.initialize()
    const failure = sandbox.wrap({
      command: 'python notebook.py',
      cwd: '/workspace',
      onNetworkAccessRequest: denyNetwork
    })
    await expect(failure).rejects.toBeInstanceOf(NotebookSandboxPreparationError)
    await expect(failure).rejects.toMatchObject({
      message: 'preparation failed',
      cleanupComplete: true,
      cause: expect.objectContaining({ message: 'preparation failed' })
    })
    expect(backend.cleanupAfterCommand).toHaveBeenCalledOnce()
    await sandbox.dispose()
  })

  it('aborts and awaits in-flight preparation before disposing it as never spawned', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockImplementationOnce(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )

    await sandbox.initialize()
    const wrapping = sandbox.wrap({
      command: 'python notebook.py',
      cwd: '/workspace',
      onNetworkAccessRequest: denyNetwork
    })
    await vi.waitFor(() => expect(backend.wrap).toHaveBeenCalledOnce())
    const disposal = sandbox.dispose()

    await expect(wrapping).rejects.toThrow('Notebook process ended.')
    await expect(disposal).resolves.toBeUndefined()
    expect(backend.cleanupAfterCommand).toHaveBeenCalledOnce()
    expect(backend.cleanupAfterCommand).toHaveBeenCalledWith(expect.any(String), 'spawn-failed', {
      processesTerminated: true,
      processState: 'never-started'
    })
  })

  it('surfaces incomplete preparation cleanup before the backend failure classification', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockRejectedValue(new Error('runtime unavailable'))
    backend.cleanupAfterCommand
      .mockResolvedValueOnce({
        processesTerminated: true,
        networkClosed: false,
        temporaryResourcesRemoved: false
      })
      .mockResolvedValueOnce({
        processesTerminated: true,
        networkClosed: true,
        temporaryResourcesRemoved: true
      })

    await sandbox.initialize()
    await expect(
      sandbox.wrap({
        command: 'python notebook.py',
        cwd: '/workspace',
        onNetworkAccessRequest: denyNetwork
      })
    ).rejects.toThrow('SHELL_CLEANUP_INCOMPLETE')
    await expect(sandbox.dispose()).resolves.toBeUndefined()
  })

  it('owns one process sandbox, wraps commands, and releases ownership', async () => {
    const first = new NotebookNetworkSandbox(options())
    const second = new NotebookNetworkSandbox(options())
    vi.spyOn(first, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    vi.spyOn(second, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    const spawnLease = { started: vi.fn(), notStarted: vi.fn() }
    const beginSpawn = vi.fn(() => spawnLease)
    const processTreeProof = {
      path: '/tmp/.open-science-process-tree-terminated-proof.proof',
      token: 'proof-token',
      requestPath: '/tmp/.open-science-process-tree-terminated-proof.proof.request'
    }
    backend.wrap.mockResolvedValue({
      argv: ['/bin/sh', '-c', 'sandboxed'],
      env: { HTTPS_PROXY: 'http://127.0.0.1:4123' },
      processTreeProof,
      confirmProcessTreeTermination: async () => true,
      beginSpawn
    })

    await first.initialize()
    await expect(second.initialize()).rejects.toThrow(
      'Only one Notebook network sandbox owner may be active in a process.'
    )
    const wrapped = await first.wrap({
      command: 'python notebook.py',
      cwd: '/workspace',
      superviseProcessTree: true,
      windowsShellControlPipe: 'OpenScience.Shell.0123456789abcdef0123456789abcdef',
      onNetworkAccessRequest: denyNetwork
    })
    expect(wrapped).toMatchObject({
      argv: ['/bin/sh', '-c', 'sandboxed'],
      env: { HTTPS_PROXY: 'http://127.0.0.1:4123' },
      processTreeProof
    })
    expect(wrapped.annotateStderr).toBeTypeOf('function')
    expect(wrapped.resetNetworkConnections).toBeTypeOf('function')
    expect(wrapped.cleanup).toBeTypeOf('function')
    expect(wrapped.beginSpawn?.()).toBe(spawnLease)
    expect(beginSpawn).toHaveBeenCalledOnce()
    await expect(wrapped.confirmProcessTreeTermination?.()).resolves.toBe(true)
    expect(backend.wrap).toHaveBeenCalledWith(
      expect.objectContaining({
        superviseProcessTree: true,
        windowsShellControlPipe: 'OpenScience.Shell.0123456789abcdef0123456789abcdef'
      })
    )

    first.updatePolicy({ allowedDomains: ['api.crossref.org'], deniedDomains: [] })
    expect(backend.updateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedDomains: ['api.crossref.org']
      })
    )

    await wrapped.cleanup('exit', { processesTerminated: true })
    await first.dispose()
    await expect(second.initialize()).resolves.toBeUndefined()
    await second.dispose()
    expect(backend.reset).toHaveBeenCalledTimes(2)
  })

  it('coalesces concurrent initialization for the same owner', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })

    await Promise.all([sandbox.initialize(), sandbox.initialize()])

    expect(backend.initialize).toHaveBeenCalledOnce()
    await sandbox.dispose()
  })

  it('forwards unknown destinations to the application decision callback', async () => {
    let decisionSignal: AbortSignal | undefined
    const onNetworkAccessRequest = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      decisionSignal = signal
      return true
    })
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })

    await sandbox.initialize()
    const wrapped = await sandbox.wrap({
      command: 'python notebook.py',
      cwd: '/workspace',
      onNetworkAccessRequest
    })
    const commandId = backend.wrap.mock.calls[0]?.[0]?.commandId
    expect(commandId).toEqual(expect.any(String))
    const decision = backend.initialize.mock.calls[0]?.[1]
    await expect(decision?.({ host: 'new.example.org', port: 443, commandId })).resolves.toBe(true)
    await expect(
      decision?.({ host: 'new.example.org', port: 443, commandId: 'unknown' })
    ).resolves.toBe(false)
    expect(onNetworkAccessRequest).toHaveBeenCalledWith({
      host: 'new.example.org',
      port: 443,
      signal: expect.any(AbortSignal)
    })
    expect(decisionSignal?.aborted).toBe(false)
    await wrapped.cleanup('exit', { processesTerminated: true })
    expect(decisionSignal?.aborted).toBe(true)
    await expect(decision?.({ host: 'new.example.org', port: 443, commandId })).resolves.toBe(false)
    await sandbox.dispose()
  })

  it('fails closed when a live process decision handler rejects', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })

    await sandbox.initialize()
    const wrapped = await sandbox.wrap({
      command: 'python notebook.py',
      cwd: '/workspace',
      onNetworkAccessRequest: async () => {
        throw new Error('approval unavailable')
      }
    })
    const commandId = backend.wrap.mock.calls[0]?.[0]?.commandId
    const decision = backend.initialize.mock.calls[0]?.[1]

    await expect(decision?.({ host: 'new.example.org', port: 443, commandId })).resolves.toBe(false)
    await wrapped.cleanup('exit', { processesTerminated: true })
    await sandbox.dispose()
  })

  it('ignores an approval that resolves after its process is cleaned up', async () => {
    let resolveDecision: ((allowed: boolean) => void) | undefined
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })

    await sandbox.initialize()
    const wrapped = await sandbox.wrap({
      command: 'python notebook.py',
      cwd: '/workspace',
      onNetworkAccessRequest: () =>
        new Promise<boolean>((resolve) => {
          resolveDecision = resolve
        })
    })
    const commandId = backend.wrap.mock.calls[0]?.[0]?.commandId
    const decision = backend.initialize.mock.calls[0]?.[1]?.({
      host: 'new.example.org',
      port: 443,
      commandId
    })

    await wrapped.cleanup('exit', { processesTerminated: true })
    resolveDecision?.(true)

    await expect(decision).resolves.toBe(false)
    await sandbox.dispose()
  })

  it.each(['incomplete', 'throw'] as const)(
    'rejects direct reactivation after %s cleanup while allowing cleanup retries',
    async (failure) => {
      const sandbox = new NotebookNetworkSandbox(options())
      vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
      const beginSpawn = vi.fn(() => ({ started: vi.fn(), notStarted: vi.fn() }))
      backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {}, beginSpawn })
      const complete = {
        processesTerminated: true,
        networkClosed: true,
        temporaryResourcesRemoved: true
      }
      backend.cleanupAfterCommand.mockResolvedValue(complete)
      if (failure === 'throw')
        backend.cleanupAfterCommand.mockRejectedValueOnce(new Error('cleanup failed'))
      else
        backend.cleanupAfterCommand.mockResolvedValueOnce({
          ...complete,
          temporaryResourcesRemoved: false
        })
      await sandbox.initialize()
      try {
        const wrapped = await sandbox.wrap({
          command: 'true',
          cwd: '/workspace',
          onNetworkAccessRequest: denyNetwork
        })
        wrapped.beginSpawn?.().started()
        wrapped.setExecutionActive(true)
        const cleanup = wrapped.cleanup('exit', { processesTerminated: true })
        expect(() => wrapped.setExecutionActive(true)).toThrow('already closed')
        expect(() => wrapped.beginSpawn?.()).toThrow('already closed')
        if (failure === 'throw') await expect(cleanup).rejects.toThrow('cleanup failed')
        else await expect(cleanup).resolves.toMatchObject({ temporaryResourcesRemoved: false })
        expect(() => wrapped.setExecutionActive(true)).toThrow('already closed')
        expect(() => wrapped.beginSpawn?.()).toThrow('already closed')
        expect(() => wrapped.setExecutionActive(false)).not.toThrow()
        expect(
          backend.setCommandExecutionActive.mock.calls.filter(([, active]) => active)
        ).toHaveLength(1)
        await expect(wrapped.cleanup('exit', { processesTerminated: true })).resolves.toEqual(
          complete
        )
        expect(() => wrapped.setExecutionActive(true)).toThrow('already closed')
        const fresh = await sandbox.wrap({
          command: 'true',
          cwd: '/workspace',
          onNetworkAccessRequest: denyNetwork
        })
        expect(() => fresh.setExecutionActive(true)).not.toThrow()
        fresh.beginSpawn?.().started()
        expect(beginSpawn).toHaveBeenCalledTimes(2)
        await fresh.cleanup('exit', { processesTerminated: true })
      } finally {
        await sandbox.dispose()
      }
    }
  )

  it('surfaces sandbox denial annotations and cleans up each command once', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    backend.annotateStderr.mockReturnValue('annotated stderr')

    await sandbox.initialize()
    const wrapped = await sandbox.wrap({
      command: 'python notebook.py',
      cwd: '/workspace',
      onNetworkAccessRequest: denyNetwork
    })
    expect(wrapped.annotateStderr('curl failed')).toBe('annotated stderr')
    expect(backend.annotateStderr).toHaveBeenLastCalledWith(
      expect.any(String),
      'curl failed',
      undefined
    )
    wrapped.annotateStderr('', 'redirected diagnostic')
    expect(backend.annotateStderr).toHaveBeenLastCalledWith(
      expect.any(String),
      '',
      'redirected diagnostic'
    )
    wrapped.resetNetworkConnections()
    expect(backend.resetCommandConnections).toHaveBeenCalledWith(expect.any(String))
    const firstCleanup = wrapped.cleanup('timeout', { processesTerminated: false })
    const secondCleanup = wrapped.cleanup('cancel', { processesTerminated: true })
    await expect(firstCleanup).resolves.toEqual({
      processesTerminated: false,
      networkClosed: true,
      temporaryResourcesRemoved: true
    })
    await expect(secondCleanup).resolves.toEqual({
      processesTerminated: false,
      networkClosed: true,
      temporaryResourcesRemoved: true
    })
    expect(firstCleanup).toBe(secondCleanup)
    expect(backend.cleanupAfterCommand).toHaveBeenCalledOnce()
    expect(backend.cleanupAfterCommand).toHaveBeenCalledWith(expect.any(String), 'timeout', {
      processesTerminated: false
    })
    backend.cleanupAfterCommand.mockResolvedValueOnce({
      processesTerminated: true,
      networkClosed: true,
      temporaryResourcesRemoved: true
    })
    await wrapped.cleanup('cancel', { processesTerminated: true })
    await sandbox.dispose()
  })

  it('retains command ownership and retries incomplete backend cleanup', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    backend.cleanupAfterCommand
      .mockResolvedValueOnce({
        processesTerminated: false,
        networkClosed: true,
        temporaryResourcesRemoved: false
      })
      .mockResolvedValueOnce({
        processesTerminated: true,
        networkClosed: true,
        temporaryResourcesRemoved: true
      })

    await sandbox.initialize()
    const wrapped = await sandbox.wrap({
      command: 'sleep 30',
      cwd: '/workspace',
      onNetworkAccessRequest: denyNetwork
    })
    await expect(wrapped.cleanup('cancel', { processesTerminated: false })).resolves.toMatchObject({
      processesTerminated: false,
      temporaryResourcesRemoved: false
    })
    const next = await sandbox.wrap({
      command: 'echo next',
      cwd: '/workspace',
      onNetworkAccessRequest: denyNetwork
    })
    expect(backend.cleanupAfterCommand).toHaveBeenCalledTimes(2)
    expect(backend.cleanupAfterCommand.mock.calls[1]?.[0]).toBe(
      backend.cleanupAfterCommand.mock.calls[0]?.[0]
    )
    await next.cleanup('exit', { processesTerminated: true })
    await sandbox.dispose()
  })

  it('keeps disposal retryable when an active command cleanup is incomplete', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    backend.cleanupAfterCommand
      .mockResolvedValueOnce({
        processesTerminated: false,
        networkClosed: false,
        temporaryResourcesRemoved: false
      })
      .mockResolvedValueOnce({
        processesTerminated: true,
        networkClosed: true,
        temporaryResourcesRemoved: true
      })

    await sandbox.initialize()
    await sandbox.wrap({
      command: 'sleep 30',
      cwd: '/workspace',
      onNetworkAccessRequest: denyNetwork
    })

    await expect(sandbox.dispose()).rejects.toThrow(
      'Notebook network sandbox cleanup was incomplete.'
    )
    expect(backend.reset).not.toHaveBeenCalled()
    await expect(sandbox.dispose()).resolves.toBeUndefined()
    expect(backend.cleanupAfterCommand).toHaveBeenCalledTimes(2)
    expect(backend.reset).toHaveBeenCalledOnce()
  })

  it('allows a native wrap while cleanup remains incomplete for a previous WSL2 profile', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    backend.cleanupAfterCommand
      .mockResolvedValueOnce({
        processesTerminated: false,
        networkClosed: false,
        temporaryResourcesRemoved: false
      })
      .mockResolvedValue({
        processesTerminated: true,
        networkClosed: true,
        temporaryResourcesRemoved: true
      })
    const wslTarget = {
      kind: 'wsl2' as const,
      profileId: 'profile-1',
      distro: 'Ubuntu-22.04',
      user: 'researcher'
    }

    await sandbox.initialize()
    const wsl2 = await sandbox.wrap({
      target: wslTarget,
      command: 'sleep 30',
      cwd: 'C:\\workspace',
      onNetworkAccessRequest: denyNetwork
    })
    await expect(wsl2.cleanup('timeout', { processesTerminated: false })).resolves.toMatchObject({
      processesTerminated: false,
      networkClosed: false,
      temporaryResourcesRemoved: false
    })

    const nativeOutcome = await sandbox
      .wrap({
        target: { kind: 'native' },
        command: 'Write-Output ready',
        cwd: 'C:\\workspace',
        onNetworkAccessRequest: denyNetwork
      })
      .then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (error) => ({ status: 'rejected' as const, error })
      )
    const wrapCallCountBeforeCleanup = backend.wrap.mock.calls.length
    const cleanupCallCountBeforeCleanup = backend.cleanupAfterCommand.mock.calls.length
    backend.cleanupAfterCommand.mockResolvedValue({
      processesTerminated: true,
      networkClosed: true,
      temporaryResourcesRemoved: true
    })
    if (nativeOutcome.status === 'fulfilled') {
      await nativeOutcome.value.cleanup('exit', { processesTerminated: true })
    }
    await sandbox.dispose()

    expect(nativeOutcome).toMatchObject({ status: 'fulfilled' })
    expect(wrapCallCountBeforeCleanup).toBe(2)
    expect(cleanupCallCountBeforeCleanup).toBe(1)
  })

  it('blocks another wrap for the same WSL2 profile while its previous cleanup is incomplete', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    backend.cleanupAfterCommand.mockResolvedValue({
      processesTerminated: false,
      networkClosed: false,
      temporaryResourcesRemoved: false
    })
    const target = {
      kind: 'wsl2' as const,
      profileId: 'profile-1',
      distro: 'Ubuntu-22.04',
      user: 'researcher'
    }
    const command = {
      target,
      command: 'sleep 30',
      cwd: 'C:\\workspace',
      onNetworkAccessRequest: denyNetwork
    }

    await sandbox.initialize()
    const first = await sandbox.wrap(command)
    await first.cleanup('timeout', { processesTerminated: false })

    await expect(
      sandbox.wrap({
        ...command,
        target: { ...target, profileId: 'profile-id-was-regenerated' }
      })
    ).rejects.toThrow('SHELL_CLEANUP_INCOMPLETE: Previous shell cleanup could not be reconciled.')
    expect(backend.cleanupAfterCommand).toHaveBeenCalledTimes(2)
    expect(backend.wrap).toHaveBeenCalledTimes(1)

    backend.cleanupAfterCommand.mockResolvedValue({
      processesTerminated: true,
      networkClosed: true,
      temporaryResourcesRemoved: true
    })
    await sandbox.dispose()
  })

  it('allows a different WSL2 distro and user while previous profile cleanup is incomplete', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    backend.cleanupAfterCommand
      .mockResolvedValueOnce({
        processesTerminated: false,
        networkClosed: false,
        temporaryResourcesRemoved: false
      })
      .mockResolvedValue({
        processesTerminated: true,
        networkClosed: true,
        temporaryResourcesRemoved: true
      })
    const oldTarget = {
      kind: 'wsl2' as const,
      profileId: 'old-profile-id',
      distro: 'Ubuntu-22.04',
      user: 'researcher'
    }

    await sandbox.initialize()
    const old = await sandbox.wrap({
      target: oldTarget,
      command: 'sleep 30',
      cwd: 'C:\\workspace',
      onNetworkAccessRequest: denyNetwork
    })
    await old.cleanup('timeout', { processesTerminated: false })

    const different = await sandbox.wrap({
      target: {
        kind: 'wsl2',
        profileId: 'different-profile-id',
        distro: 'Debian',
        user: 'analyst'
      },
      command: 'true',
      cwd: 'C:\\workspace',
      onNetworkAccessRequest: denyNetwork
    })
    expect(backend.wrap).toHaveBeenCalledTimes(2)
    expect(backend.cleanupAfterCommand).toHaveBeenCalledTimes(1)

    await different.cleanup('exit', { processesTerminated: true })
    backend.cleanupAfterCommand.mockResolvedValue({
      processesTerminated: true,
      networkClosed: true,
      temporaryResourcesRemoved: true
    })
    await sandbox.dispose()
  })

  it('defaults omitted targets to native and forwards explicit WSL2 targets', async () => {
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })
    backend.cleanupAfterCommand.mockResolvedValue({
      processesTerminated: true,
      networkClosed: true,
      temporaryResourcesRemoved: true
    })

    await sandbox.initialize()
    const native = await sandbox.wrap({
      command: 'python notebook.py',
      cwd: '/workspace',
      onNetworkAccessRequest: denyNetwork
    })
    const target = {
      kind: 'wsl2' as const,
      profileId: 'profile-1',
      distro: 'Ubuntu',
      user: 'researcher'
    }
    const wsl2 = await sandbox.wrap({
      target,
      command: 'python notebook.py',
      cwd: 'C:\\workspace',
      pathEnvironment: { UV_CACHE_DIR: 'C:\\workspace\\cache\\uv' },
      onNetworkAccessRequest: denyNetwork
    })

    expect(backend.wrap.mock.calls[0]?.[0]).toMatchObject({ target: { kind: 'native' } })
    expect(backend.wrap.mock.calls[1]?.[0]).toMatchObject({
      target,
      pathEnvironment: { UV_CACHE_DIR: 'C:\\workspace\\cache\\uv' }
    })
    await native.cleanup('exit', { processesTerminated: true })
    await wsl2.cleanup('exit', { processesTerminated: true })
    await sandbox.dispose()
  })

  it('supports concurrent Windows commands with independent runtime gateways', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    const sandbox = new NotebookNetworkSandbox(options())
    vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
    backend.wrap.mockResolvedValue({ argv: ['sandboxed'], env: {} })

    try {
      await sandbox.initialize()
      const first = await sandbox.wrap({
        command: 'python first.py',
        cwd: 'C:\\workspace',
        onNetworkAccessRequest: denyNetwork
      })
      const second = await sandbox.wrap({
        command: 'python second.py',
        cwd: 'C:\\workspace',
        onNetworkAccessRequest: denyNetwork
      })

      await first.cleanup('exit', { processesTerminated: true })
      await second.cleanup('exit', { processesTerminated: true })
      expect(backend.wrap).toHaveBeenCalledTimes(2)
    } finally {
      await sandbox.dispose()
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  it('initializes Windows standard mode when protected mode is not set up', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    const sandbox = new NotebookNetworkSandbox(options())
    const initialStatus = vi.spyOn(sandbox, 'status').mockResolvedValueOnce({
      kind: 'setupRequired',
      platform: 'win32',
      reasons: ['Notebook AppContainer profile is not installed']
    })

    try {
      await expect(sandbox.initialize()).resolves.toBeUndefined()
      expect(backend.initialize).toHaveBeenCalledOnce()
      initialStatus.mockRestore()
      backend.refreshWindowsProtection.mockResolvedValue({
        warnings: [],
        errors: ['Notebook AppContainer profile is not installed']
      })

      await expect(sandbox.status()).resolves.toEqual({
        kind: 'setupRequired',
        platform: 'win32',
        reasons: ['Notebook AppContainer profile is not installed']
      })
    } finally {
      await sandbox.dispose()
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  it('refreshes the active Windows fence when Settings checks status', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
    const sandbox = new NotebookNetworkSandbox(options())
    const initialStatus = vi
      .spyOn(sandbox, 'status')
      .mockResolvedValueOnce({ kind: 'ready', warnings: [] })

    try {
      await sandbox.initialize()
      initialStatus.mockRestore()
      backend.refreshWindowsProtection.mockResolvedValue({
        warnings: [],
        errors: ['Notebook AppContainer loopback network fence is not installed']
      })

      await expect(sandbox.status()).resolves.toEqual({
        kind: 'setupRequired',
        platform: 'win32',
        reasons: ['Notebook AppContainer loopback network fence is not installed']
      })
      expect(backend.refreshWindowsProtection).toHaveBeenCalledOnce()
    } finally {
      await sandbox.dispose()
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })

  it.runIf(process.platform !== 'win32')('never starts Windows setup off Windows', async () => {
    const sandbox = new NotebookNetworkSandbox(options())

    await expect(sandbox.installWindows()).rejects.toThrow(
      'Windows sandbox installation is only available on Windows.'
    )
    await expect(sandbox.removeWindows()).rejects.toThrow(
      'Windows sandbox removal is only available on Windows.'
    )
  })
})

// Exercise the public sandbox lifecycle; only the OS runtime is replaced.
it.each([
  { packaged: false, variable: 'OPEN_SCIENCE_STORAGE_ROOT', suffix: 'override' },
  { packaged: false, variable: undefined, suffix: '.open-science-project' },
  { packaged: true, variable: 'OPEN_SCIENCE_STORAGE_ROOT', suffix: 'local/Aipoch/Open-Science' }
])(
  'uses the same brand config rules in sandbox initialization ($packaged, $variable)',
  async ({ packaged, variable, suffix }) => {
    const root = mkdtempSync(join(tmpdir(), 'brand-sandbox-call-'))
    const sandbox = new NotebookNetworkSandbox({ ...options(), packaged })
    try {
      for (const key of [
        'OPEN_SCIENCE_E2E_STORAGE_ROOT',
        'OPEN_SCIENCE_CONFIG_ROOT',
        'OPEN_SCIENCE_STORAGE_ROOT'
      ])
        vi.stubEnv(key, '')
      vi.stubEnv('HOME', root)
      vi.stubEnv('USERPROFILE', root)
      vi.stubEnv('LOCALAPPDATA', join(root, 'local'))
      if (variable) vi.stubEnv(variable, `  ${root}/ignored/../override  `)
      vi.spyOn(sandbox, 'status').mockResolvedValue({ kind: 'ready', warnings: [] })
      await sandbox.initialize()
      expect(backend.initialize).toHaveBeenCalledWith(
        expect.objectContaining({
          windowsOwnershipRoot: join(root, suffix, 'notebook-sandbox', '0f3cd2a44c3d4e4e9f1e2a5b')
        }),
        expect.any(Function)
      )
    } finally {
      await sandbox.dispose()
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  }
)
