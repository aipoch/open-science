import { afterEach, expect, it, vi } from 'vitest'
import { readTaskNotebookReadiness } from './task-notebook-readiness'

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')

const setPlatform = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', { configurable: true, value: platform })
}

const environment = {
  pythonReady: true,
  rReady: false,
  version: 1,
  provisioning: false
}

const memory = {
  status: 'healthy' as const,
  source: 'windows-performance-info' as const,
  executionScope: 'windows:host' as const
}

afterEach(() => {
  vi.useRealTimers()
  if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor)
})

it('uses the Windows compatibility probe for ready Notebook isolation', async () => {
  setPlatform('win32')
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'notebook-env:status') return environment
    if (channel === 'settings:get-notebook-network-status')
      return { kind: 'ready', warnings: [] as const }
    if (channel === 'notebook:memory-policy-state') return memory
    throw new Error(`Unexpected channel: ${channel}`)
  })

  await expect(readTaskNotebookReadiness(invoke)).resolves.toMatchObject({
    environment: { status: 'ready', python: { status: 'ready' } },
    dependencies: { status: 'ready' },
    sandbox: { status: 'ready' },
    memoryPolicy: { status: 'ready' },
    phaseDiagnostics: {
      hostStatus: { outcome: 'completed', durationMs: expect.any(Number) },
      networkFence: { outcome: 'completed', durationMs: expect.any(Number) },
      runtimePreparation: { outcome: 'completed', durationMs: expect.any(Number) }
    }
  })
  expect(invoke).toHaveBeenCalledWith('settings:get-notebook-network-status')
})

it('reports executable Windows standard mode separately from optional protection', async () => {
  setPlatform('win32')
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'notebook-env:status') return environment
    if (channel === 'settings:get-notebook-network-status') {
      return {
        kind: 'setupRequired',
        platform: 'win32',
        reasons: ['windowsProfileMissing'] as const
      }
    }
    if (channel === 'notebook:memory-policy-state') return memory
    throw new Error(`Unexpected channel: ${channel}`)
  })

  await expect(readTaskNotebookReadiness(invoke)).resolves.toMatchObject({
    executionMode: 'standard',
    dependencies: { status: 'ready' },
    sandbox: {
      status: 'blocked',
      reason: 'notebook_windows_protection_off',
      diagnostics: ['windowsProfileMissing']
    },
    phaseDiagnostics: {
      hostStatus: { outcome: 'completed' },
      networkFence: { outcome: 'completed' },
      runtimePreparation: { outcome: 'completed' }
    }
  })
})

it('blocks configured Windows protection if its native check fails', async () => {
  setPlatform('win32')
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'notebook-env:status') return environment
    if (channel === 'settings:get-notebook-network-status')
      return { kind: 'error', reason: 'windowsNetworkFenceMissing' as const }
    if (channel === 'notebook:memory-policy-state') return memory
    throw new Error(`Unexpected channel: ${channel}`)
  })

  await expect(readTaskNotebookReadiness(invoke)).resolves.toMatchObject({
    dependencies: { status: 'blocked', reason: 'notebook_windows_protection_repair_required' },
    sandbox: {
      status: 'blocked',
      reason: 'notebook_windows_protection_repair_required',
      diagnostics: ['windowsNetworkFenceMissing']
    },
    phaseDiagnostics: {
      networkFence: { outcome: 'completed' }
    }
  })
})

it('reports Windows protection runtime preparation failure with recovery diagnostics', async () => {
  setPlatform('win32')
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'notebook-env:status') return environment
    if (channel === 'settings:get-notebook-network-status')
      return { kind: 'error', reason: 'runtimeFailure' as const }
    if (channel === 'notebook:memory-policy-state') return memory
    throw new Error(`Unexpected channel: ${channel}`)
  })

  await expect(readTaskNotebookReadiness(invoke)).resolves.toMatchObject({
    executionMode: 'protected',
    dependencies: { status: 'blocked', reason: 'notebook_sandbox_unavailable' },
    sandbox: {
      status: 'blocked',
      reason: 'notebook_sandbox_unavailable',
      diagnostics: ['runtimeFailure']
    },
    phaseDiagnostics: {
      networkFence: { outcome: 'completed' }
    }
  })
})

it('distinguishes a timed-out phase from an invocation failure without inferring execution mode', async () => {
  setPlatform('win32')
  vi.useFakeTimers()
  const invoke = vi.fn(async (channel: string) => {
    if (channel === 'notebook-env:status') return environment
    if (channel === 'settings:get-notebook-network-status') return new Promise(() => undefined)
    if (channel === 'notebook:memory-policy-state') throw new Error('memory owner unavailable')
    throw new Error(`Unexpected channel: ${channel}`)
  })

  const readiness = readTaskNotebookReadiness(invoke)
  await vi.advanceTimersByTimeAsync(6_000)
  await expect(readiness).resolves.toMatchObject({
    environment: { status: 'ready' },
    dependencies: { status: 'unconfirmed' },
    sandbox: { status: 'unconfirmed' },
    memoryPolicy: { status: 'unconfirmed' },
    phaseDiagnostics: {
      hostStatus: { outcome: 'invocation_failed', durationMs: 0 },
      networkFence: { outcome: 'timed_out', durationMs: 6_000 },
      runtimePreparation: { outcome: 'completed', durationMs: 0 }
    }
  })
  const result = await readiness
  expect(result).not.toHaveProperty('executionMode')
})
