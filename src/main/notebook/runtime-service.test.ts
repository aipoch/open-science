import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import { buildNotebookToolContent, compactNotebookExecutionResult } from './mcp-server'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, posix, win32 } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi, type Mock } from 'vitest'
import { NotebookBackgroundRunError } from '../../shared/notebook'
import { resourceActivity } from '../resource-diagnostics/activity'
import { NotebookExecutionStopError } from '../../shared/notebook-execution-error'
import { NotebookExecutionAdmissionError } from './execution-admission'
import type { NotebookFolderAccessDecision } from './process-sandbox'
import { EnvironmentLeaseManager } from '@aipoch/environment'
import { markTrustedNotebookBindingPermissionPrompts } from './runtime-binding-admission'
import { directNotebookExecutionScope } from './direct-execution-approval'

import type {
  NotebookExecutionRequest,
  NotebookExecutionResult,
  NotebookExecutorLifecycleCallbacks
} from './runtime-service'
import { NotebookProcessMonitor } from './process-monitor'
import { KernelProcessLifecycleOwner } from './kernel-process-lifecycle.windows-posix'
import { NotebookSessionAggregate, type NotebookSessionExecutor } from './session-aggregate'
import {
  NotebookRuntimeService,
  resolveDefaultExecutorOptions,
  resolveLoopScriptPaths
} from './runtime-service'
import { effectiveMirrorAsync, resetAutoMirrorCache } from './mirror-probe'
import { getNotebookInputRoot } from './input-staging'
import { getNotebookDataRoot, NotebookRunRepository, getRuntimeRoot } from './repository'
import { createFrameNotebookLane, createRootNotebookLane } from './lane-identity'
import {
  RuntimeOperationJournal,
  operationJournalPath,
  recordSpawnIntentSync
} from '@aipoch/environment'
import { DefaultRuntimeProvisioner } from '@aipoch/environment'
import * as environmentDiscovery from '@aipoch/environment'
import {
  EnvironmentManifestPublicationError,
  type EnvironmentStateTracker
} from '@aipoch/environment'
import { CHILD_UNCONFIRMED, retainEnvironmentChildCleanup } from '@aipoch/environment'
import type {
  InstallDeps as InstallDepsForTest,
  InstallResult as InstallResultForTest
} from '@aipoch/environment'
import type { InstallRequest as InstallRequestForTest } from '../../shared/notebook-env'
import type { EnvironmentInfo, ProvisionProgress } from '@aipoch/environment/contracts'
import { type NotebookEnvironmentPackageChange } from '@aipoch/environment/contracts'
import { type NotebookEnvironmentManifest } from '../../shared/notebook'
import {
  NOTEBOOK_STATE_HISTORY_FRAME_ID_LIMIT_BYTES,
  NOTEBOOK_STATE_HISTORY_PAGE_LIMIT,
  NOTEBOOK_STATE_TARGET_RUN_LIMIT,
  type NotebookEnvironmentStatus,
  type NotebookKernelMetadata,
  type NotebookLanguage,
  type NotebookRunInputFile,
  type NotebookRunProvenanceContext
} from '../../shared/notebook'
import type { DiscoveredInterpreter } from '@aipoch/environment/contracts'
import type { RuntimeEnablement, RuntimeTargetReceipt } from '../../shared/notebook-runtime'
import {
  CompletionGateCoordinator,
  createCompletionGatedControlToolInterceptor
} from '../agents/completion-gate'
import {
  addRepairRequired,
  DEFAULT_ENV_VERSION,
  DEFAULT_PY_ENV,
  DEFAULT_R_ENV,
  envPrefix,
  isProtectedIdentityRepairRequired,
  isRepairRequired,
  managedRepairRegistryKey,
  pythonBin,
  rBin,
  rScriptBin,
  repairRegistryPath,
  writeReadyMarker,
  writeRReadyMarker
} from '@aipoch/environment'
import { ShellPreparationError, type NotebookShellProcess } from './shell-process'
import * as windowsNotebookRuntime from './windows-notebook-runtime'
import { NOTEBOOK_CODE_LIMIT_BYTES } from './content-limits'
import type { RuntimeDiagnosticLogger } from '@aipoch/diagnostics/node'
import { projectNotebookDependencies, type AnalyzedNotebookRun } from '@aipoch/notebook-analysis'
import { NotebookRuntimeBindingOwner } from './runtime-binding'
import type { NotebookEnvironmentManager } from './environment-management'
import { HostViewImageError } from './host-view-image-service'
import { MemoryPolicyError, MemoryPolicyService, type MemoryPolicyAdapter } from './memory-policy'
import { WindowsMemoryPolicyAdapter } from './memory-policy-platform'
import { healthyNotebookMemoryPolicy } from './memory-policy.test-support'

let storageRoot: string | undefined
const liveShellServices: NotebookRuntimeService[] = []

const helperDigest = (source: string): string => createHash('sha256').update(source).digest('hex')

const createStorageRoot = async (): Promise<string> => {
  storageRoot = await mkdtemp(join(tmpdir(), 'open-science-notebook-runtime-'))
  return storageRoot
}

const createDeferred = <Value>(): {
  promise: Promise<Value>
  resolve: (value: Value) => void
} => {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((promiseResolve) => {
    resolve = promiseResolve
  })
  return { promise, resolve }
}

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const service of liveShellServices.splice(0)) {
    expect(await service.shutdownAll()).toMatchObject({ reaped: true })
  }
  if (storageRoot) {
    await rm(storageRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    storageRoot = undefined
  }
})

// Prime the process-wide fastest-mirror memo with a no-network probe so managePackages tests never
// race real HTTP — the live probe adds nondeterministic latency (which flakes the timing-sensitive
// concurrency tests) and geography-dependent results. Tests that assert a specific mirror reset +
// inject their own probe on top of this.
beforeAll(async () => {
  resetAutoMirrorCache()
  await effectiveMirrorAsync(undefined, 'en-US', {
    probe: async () => {
      throw new Error('no network in tests')
    }
  })
})

const verifiedPackageMutationTracker = (): Pick<
  EnvironmentStateTracker,
  | 'prepareRun'
  | 'captureCompletedRun'
  | 'inspectPackages'
  | 'markPackageMutationDirty'
  | 'refreshAfterPackageMutation'
> => ({
  prepareRun: vi.fn(),
  captureCompletedRun: vi.fn(),
  inspectPackages: vi.fn(),
  markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
  refreshAfterPackageMutation: vi.fn().mockResolvedValue({ result: 'success' })
})

const expectedManagedTarget = (
  runtimeRoot: string,
  language: NotebookLanguage,
  environmentName: string,
  selection: 'implicit-default' | 'explicit-binding' = 'implicit-default'
): RuntimeTargetReceipt => {
  const prefix = envPrefix(runtimeRoot, environmentName)
  return {
    language,
    selection,
    runtimeSource: 'managed',
    environmentName,
    runtimeId: language === 'r' ? rBin(prefix) : pythonBin(prefix),
    label: environmentName,
    prefix
  }
}

const expectBoundedPackageFailure = (
  result: InstallResultForTest,
  target: RuntimeTargetReceipt,
  error: RegExp
): void => {
  expect(result).toMatchObject({
    ok: false,
    needsRestart: false,
    error: expect.stringMatching(error),
    target
  })
  expect(result.error?.length).toBeLessThanOrEqual(2_000)
}

const lifecycleCallbackHarness = (
  root: string,
  options: {
    inPlaceRestart?: boolean
    repository?: NotebookRunRepository
    shutdown?: () => Promise<{ reaped: boolean }>
    logger?: RuntimeDiagnosticLogger
  } = {}
): {
  service: NotebookRuntimeService
  lifecycles: NotebookExecutorLifecycleCallbacks[]
  changedSessions: string[]
} => {
  const lifecycles: NotebookExecutorLifecycleCallbacks[] = []
  const changedSessions: string[] = []
  const service = new NotebookRuntimeService({
    memoryPolicy: healthyNotebookMemoryPolicy(),
    configRoot: root,
    dataRoot: root,
    projectId: 'default-project',
    repository: options.repository ?? new NotebookRunRepository(root),
    logger: options.logger,
    callbacks: {
      onNotebookChanged: (event) => changedSessions.push(event.sessionId)
    },
    executorFactory: (_sessionId, lifecycle) => {
      lifecycles.push(lifecycle)
      return {
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: options.shutdown ?? (async () => ({ reaped: true })),
        restart: options.inPlaceRestart ? async () => undefined : undefined
      }
    }
  })
  return { service, lifecycles, changedSessions }
}

describe('notebook runtime service', () => {
  it('rejects unowned memory scopes without sampling or retaining them', async () => {
    const root = await createStorageRoot()
    const sample = vi
      .fn<MemoryPolicyAdapter['sample']>()
      .mockRejectedValue(
        new MemoryPolicyError('execution-domain-unavailable', 'Unrecognized memory scope')
      )
    const policy = new MemoryPolicyService({ adapter: { platform: 'linux', sample } })
    const publish = vi.fn()
    policy.subscribe(publish)
    const service = new NotebookRuntimeService({
      configRoot: root,
      dataRoot: root,
      projectId: 'project',
      memoryPolicy: policy
    })
    try {
      for (const executionScope of ['test:unowned', 'wsl:retired', '']) {
        await expect(service.getMemoryPolicyState({ executionScope })).rejects.toThrow(
          'no longer matches the current execution domain'
        )
      }
      expect(sample).not.toHaveBeenCalled()
      policy.invalidate()
      expect(publish).not.toHaveBeenCalled()
    } finally {
      await service.dispose()
    }
  })

  it('accepts the configured host memory scope before the first sample', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      configRoot: root,
      dataRoot: root,
      projectId: 'project',
      memoryPolicy: new MemoryPolicyService({ adapter: new WindowsMemoryPolicyAdapter() })
    })
    try {
      await expect(
        service.getMemoryPolicyState({ executionScope: 'windows:host' })
      ).resolves.toMatchObject({
        executionScope: 'windows:host',
        status: 'unavailable',
        reason: 'memory-component-unavailable'
      })
    } finally {
      await service.dispose()
    }
  })

  it('refreshes the observed Linux cgroup through the same host sampler after a read failure', async () => {
    const root = await createStorageRoot()
    const executionScope = 'linux:cgroup-v2:/notebook'
    let now = 1000
    const sample = vi.fn<MemoryPolicyAdapter['sample']>().mockResolvedValue({
      platform: 'linux',
      source: 'linux-proc-cgroup-v2',
      executionScope,
      facts: { availableBytes: 800, totalBytes: 1000, overcommitMode: 0 }
    })
    const service = new NotebookRuntimeService({
      configRoot: root,
      dataRoot: root,
      projectId: 'project',
      memoryPolicy: new MemoryPolicyService({
        adapter: { platform: 'linux', sample },
        now: () => now,
        wallNow: () => now
      })
    })
    try {
      await expect(service.getMemoryPolicyState({})).resolves.toMatchObject({ executionScope })
      await expect(service.getMemoryPolicyState({ executionScope })).resolves.toMatchObject({
        status: 'healthy',
        executionScope
      })
      expect(sample).toHaveBeenCalledOnce()

      now += 3000
      sample.mockRejectedValueOnce(new Error('Temporary read failure'))
      await expect(service.getMemoryPolicyState({ executionScope })).resolves.toMatchObject({
        status: 'unavailable',
        executionScope
      })
      now += 30_000
      await expect(service.getMemoryPolicyState({ executionScope })).resolves.toMatchObject({
        status: 'healthy',
        executionScope
      })
      expect(sample.mock.calls.map(([, scope]) => scope)).toEqual([undefined, undefined, undefined])
    } finally {
      await service.dispose()
    }
  })

  it('reads a WSL memory scope only while the original Shell owner provides its policy', async () => {
    const root = await createStorageRoot()
    const executionScope = 'wsl:Ubuntu'
    const host = healthyNotebookMemoryPolicy()
    const readHost = vi.spyOn(host, 'getState')
    const guest = healthyNotebookMemoryPolicy()
    const guestState = guest.currentState({ executionScope })
    const readGuest = vi.spyOn(guest, 'getState').mockResolvedValue(guestState)
    const memoryPolicy = vi.fn((scope: string) => (scope === executionScope ? guest : undefined))
    const service = new NotebookRuntimeService({
      configRoot: root,
      dataRoot: root,
      projectId: 'project',
      memoryPolicy: host,
      shellProcess: { memoryPolicy, execute: vi.fn() }
    })
    try {
      await expect(service.getMemoryPolicyState({ executionScope })).resolves.toMatchObject({
        executionScope,
        status: 'healthy'
      })
      const sample = Promise.withResolvers<typeof guestState>()
      readGuest.mockReturnValueOnce(sample.promise)
      const pending = service.getMemoryPolicyState({ executionScope })
      memoryPolicy.mockReturnValue(undefined)
      sample.resolve(guestState)
      await expect(pending).rejects.toThrow('no longer matches the current execution domain')
      await expect(service.getMemoryPolicyState({ executionScope })).rejects.toThrow(
        'no longer matches the current execution domain'
      )
      expect(readHost).not.toHaveBeenCalled()
    } finally {
      await service.dispose()
    }
  })

  it('holds session creation behind a folder policy commit and releases admission after failure', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const service = new NotebookRuntimeService({
      repository,
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project'
    })
    const commit = vi.fn(async () => {})
    vi.spyOn(repository, 'checkpointPendingRuns').mockRejectedValueOnce(
      new Error('checkpoint failed')
    )
    await expect(service.shutdownAll({ afterShutdown: commit })).rejects.toThrow(
      'checkpoint failed'
    )
    expect(commit).not.toHaveBeenCalled()
    const started = createDeferred<void>()
    const release = createDeferred<void>()
    const change = service.shutdownAll({
      afterShutdown: async () => {
        started.resolve()
        await release.promise
        throw new Error('settings write failed')
      }
    })
    const rejected = expect(change).rejects.toThrow('settings write failed')
    await started.promise
    let opened = false
    const state = service
      .state({ sessionId: 'folder-policy', workspaceCwd: root })
      .then((value) => {
        opened = true
        return value
      })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(opened).toBe(false)
    release.resolve()
    await rejected
    await state
    expect(opened).toBe(true)
    await service.shutdownAll()
  })

  it('rejects export-locked execution before creating a Notebook or kernel', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const load = vi.spyOn(repository, 'loadOrCreate')
    const executorFactory = vi.fn()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'project-1',
      repository,
      executorFactory,
      admitSessionWork: () => {
        throw new Error('Session locked for export')
      }
    })
    await expect(
      service.execute({
        projectId: 'project-1',
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'print(1)',
        source: 'user',
        language: 'python'
      })
    ).rejects.toThrow('locked for export')
    expect(load).not.toHaveBeenCalled()
    expect(executorFactory).not.toHaveBeenCalled()
  })

  it('explains missing network approval capability without claiming a user denial', async () => {
    const root = await createStorageRoot()
    const { service } = lifecycleCallbackHarness(root)
    await expect(
      service.requestNetworkAccess({
        sessionId: 'session-1',
        workspaceCwd: root,
        recordId: 'record-1',
        hostname: 'data.example.org',
        reason: 'Download data.'
      })
    ).resolves.toEqual({
      hostname: 'data.example.org',
      status: 'unavailable',
      message:
        'Network access approval is unavailable for the current Notebook runtime. No user decision was requested and no access was granted.'
    })
  })

  it('deletes generated prompt input copies with their Session and Project input caches', async () => {
    const root = await createStorageRoot()
    const { service } = lifecycleCallbackHarness(root)
    const sessionAData = getNotebookDataRoot(root, 'project-a', 'session-a')
    const sessionBData = getNotebookDataRoot(root, 'project-a', 'session-b')
    const otherProjectData = getNotebookDataRoot(root, 'project-b', 'session-a')
    const sessionAPromptInput = join(sessionAData, 'inputs', 'groups-a.csv')
    const sessionBPromptInput = join(sessionBData, 'inputs', 'groups-b.csv')
    const otherProjectPromptInput = join(otherProjectData, 'inputs', 'groups-other.csv')
    const sessionAWorkingFile = join(sessionAData, 'analysis.csv')
    const sessionBWorkingFile = join(sessionBData, 'analysis.csv')
    const sessionAStagedInput = join(getNotebookInputRoot(root, 'project-a', 'session-a'), 'staged')
    const sessionBStagedInput = join(getNotebookInputRoot(root, 'project-a', 'session-b'), 'staged')

    await Promise.all(
      [
        sessionAPromptInput,
        sessionBPromptInput,
        otherProjectPromptInput,
        sessionAWorkingFile,
        sessionBWorkingFile,
        sessionAStagedInput,
        sessionBStagedInput
      ].map(async (path) => {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, path)
      })
    )

    await service.deleteSessionInputs('project-a', 'session-a')
    await expect(readFile(sessionAPromptInput)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(sessionAStagedInput)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(sessionAWorkingFile, 'utf8')).resolves.toBe(sessionAWorkingFile)
    await expect(readFile(sessionBPromptInput, 'utf8')).resolves.toBe(sessionBPromptInput)
    await expect(readFile(otherProjectPromptInput, 'utf8')).resolves.toBe(otherProjectPromptInput)

    await service.deleteProjectInputs('project-a')
    await expect(readFile(sessionBPromptInput)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(sessionBStagedInput)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(sessionBWorkingFile, 'utf8')).resolves.toBe(sessionBWorkingFile)
    await expect(readFile(otherProjectPromptInput, 'utf8')).resolves.toBe(otherProjectPromptInput)
  })

  it('returns only live-epoch namespace snapshots and does not create a session to inspect', async () => {
    const root = await createStorageRoot()
    const inspectNamespace = vi.fn(async () => ({
      status: 'available' as const,
      variableCount: 1,
      variablesTruncated: false,
      variables: [{ name: 'x', type: 'int', preview: '42' }]
    }))
    let executorCreations = 0
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => {
        executorCreations += 1
        return {
          execute: async (request): Promise<NotebookExecutionResult> => ({
            status: 'completed',
            kernelDispatched: true,
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          inspectNamespace,
          restart: async () => undefined,
          shutdown: async () => ({ reaped: true })
        }
      }
    })
    const request = {
      projectId: 'default-project',
      sessionId: 'session-namespace',
      workspaceCwd: '/workspace'
    }

    await expect(
      service.inspectNamespace({
        ...request,
        language: 'python',
        environment: 'default-python'
      })
    ).resolves.toEqual({ status: 'unavailable', reason: 'kernel-not-live' })
    expect(executorCreations).toBe(0)

    await service.execute({ ...request, code: 'x = 42' })
    const snapshot = await service.inspectNamespace({
      ...request,
      language: 'python',
      environment: 'default-python'
    })
    expect(snapshot).toMatchObject({
      status: 'available',
      language: 'python',
      environment: 'default-python',
      variableCount: 1,
      variables: [{ name: 'x', type: 'int', preview: '42' }]
    })
    expect(snapshot.status === 'available' && snapshot.kernelEpochId).toEqual(expect.any(String))

    await service.restart(request)
    await expect(
      service.inspectNamespace({
        ...request,
        language: 'python',
        environment: 'default-python'
      })
    ).resolves.toEqual({ status: 'unavailable', reason: 'kernel-not-live' })
    expect(inspectNamespace).toHaveBeenCalledOnce()
  })

  it('resolves registered helper IDs before dispatching the producer request', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    let generation = 1
    let terminateKernel!: () => Promise<void>
    const repository = new NotebookRunRepository(root)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      environmentStateTracker: verifiedPackageMutationTracker(),
      helperModuleCatalog: {
        resolve: async (id: string) => {
          const source =
            `PRIVATE_CONSTANT = ${generation === 1 ? 40 : 50}\n` +
            'def public_add(value):\n    return PRIVATE_CONSTANT + value'
          return id === 'registered-test-helper'
            ? {
                id,
                language: 'python' as const,
                source,
                sourceDigest: helperDigest(source),
                exports: ['public_add'],
                skillIdentity: 'skill:registered-test-helper',
                packageOrigin: 'personal',
                interfaceRevision: '2026-08-01',
                registeredGeneration: `generation-${generation}`,
                generationRoot: join(root, 'registered', `generation-${generation}`)
              }
            : undefined
        }
      },
      executorFactory: (_sessionId, lifecycle) => {
        terminateKernel = () => lifecycle.onTerminated('python', 'default-python')
        return {
          execute: async (request) => {
            executions.push(request)
            return {
              status: 'completed' as const,
              stdout: '',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: [],
              helperModulesInitialized: request.helperModules?.map(({ id }) => id)
            }
          },
          shutdown: async () => ({ reaped: true }),
          restart: async () => undefined
        }
      }
    } as ConstructorParameters<typeof NotebookRuntimeService>[0])

    await service.execute({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root,
      language: 'python',
      code: 'print(public_add(2))',
      helperModules: ['registered-test-helper']
    } as Parameters<NotebookRuntimeService['execute']>[0])
    generation = 2
    await service.execute({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root,
      language: 'python',
      code: 'print(public_add(3))'
    } as Parameters<NotebookRuntimeService['execute']>[0])
    await terminateKernel()
    await service.execute({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root,
      language: 'python',
      code: 'print(public_add(4))',
      helperModules: ['registered-test-helper']
    } as Parameters<NotebookRuntimeService['execute']>[0])
    generation = 3
    await service.restart({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root
    })
    await service.execute({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root,
      language: 'python',
      code: 'print(public_add(5))',
      helperModules: ['registered-test-helper']
    } as Parameters<NotebookRuntimeService['execute']>[0])

    expect(executions).toHaveLength(4)
    expect(executions[0]).toMatchObject({
      code: 'print(public_add(2))',
      helperModules: [
        {
          id: 'registered-test-helper',
          language: 'python',
          exports: ['public_add']
        }
      ]
    })
    expect(executions[0]?.helperModules?.[0]?.code).not.toContain('print(public_add(2))')
    expect(executions[0]?.helperModules?.[0]).toMatchObject({
      registeredGeneration: 'generation-1'
    })
    expect(executions[0]?.protectedDirs).toContain(join(root, 'registered', 'generation-1'))
    expect(executions[1]?.helperModules).toBeUndefined()
    const persistedRuns = await repository.readSessionRuns('default-project', 'session-1')
    expect(persistedRuns[0]?.helperModules).toEqual(persistedRuns[1]?.helperModules)
    expect(persistedRuns[1]?.helperModules).toEqual([
      {
        helperId: 'registered-test-helper',
        skillIdentity: 'skill:registered-test-helper',
        packageOrigin: 'personal',
        interfaceRevision: '2026-08-01',
        registeredGeneration: 'generation-1',
        exports: ['public_add'],
        source:
          'PRIVATE_CONSTANT = 40\ndef public_add(value):\n    return PRIVATE_CONSTANT + value',
        sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/)
      }
    ])
    expect(executions[1]?.protectedDirs).toContain(join(root, 'registered', 'generation-1'))
    expect(executions[2]?.helperModules?.[0]).toMatchObject({
      registeredGeneration: 'generation-2'
    })
    expect(executions[2]?.protectedDirs).toContain(join(root, 'registered', 'generation-2'))
    expect(executions[3]?.helperModules?.[0]).toMatchObject({
      registeredGeneration: 'generation-3'
    })
    expect(executions[3]?.protectedDirs).toContain(join(root, 'registered', 'generation-3'))
  })

  it('forwards only authenticated bridge Skill scope to helper resolution', async () => {
    const root = await createStorageRoot()
    const scopes: unknown[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      helperModuleCatalog: {
        resolve: async (id, scope) => {
          scopes.push(scope)
          return {
            id,
            language: 'python',
            source: 'def public_value():\n    return 1',
            sourceDigest: helperDigest('def public_value():\n    return 1'),
            exports: ['public_value'],
            skillIdentity: 'skill:scope-helper',
            packageOrigin: 'personal',
            interfaceRevision: '1',
            registeredGeneration: 'generation-1'
          }
        }
      },
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'completed' as const,
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: [],
          helperModulesInitialized: request.helperModules?.map(({ id }) => id)
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    const base = {
      projectId: 'default-project',
      workspaceCwd: root,
      code: 'public_value()',
      helperModules: ['scope-helper'],
      registeredHelperSkillIds: ['forged-skill']
    }

    await service.execute({ ...base, sessionId: 'untrusted-session' })
    await service.execute({
      ...base,
      sessionId: 'trusted-session',
      executionInvocationId: 'trusted-invocation'
    })

    expect(scopes).toEqual([
      {
        projectId: 'default-project',
        sessionId: 'untrusted-session'
      },
      {
        projectId: 'default-project',
        sessionId: 'trusted-session',
        allowedSkillIds: ['forged-skill']
      }
    ])
  })

  it('rejects unknown, illegal, structured, and R helper requests before kernel dispatch', async () => {
    const root = await createStorageRoot()
    const execute = vi.fn()
    const executorFactory = vi.fn(() => ({
      execute,
      shutdown: async () => ({ reaped: true })
    }))
    const catalogResolve = vi.fn(async () => undefined)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      helperModuleCatalog: { resolve: catalogResolve },
      executorFactory
    })
    const base = {
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'producer_sentinel = True'
    }

    await expect(service.execute({ ...base, helperModules: ['unknown-helper'] })).rejects.toThrow(
      /UNKNOWN_HELPER_MODULE/
    )
    for (const id of [
      '',
      ' ',
      '.',
      '..',
      './helper',
      'helper/name',
      'helper\\name',
      'helper\0name',
      'Helper',
      'héĺper',
      'a'.repeat(129)
    ]) {
      await expect(service.execute({ ...base, helperModules: [id] })).rejects.toThrow(
        /INVALID_HELPER_ID/
      )
    }
    await expect(
      service.execute({
        ...base,
        helperModules: [{ id: 'unknown-helper', path: '/tmp/kernel.py', source: 'x', digest: 'x' }]
      } as unknown as Parameters<NotebookRuntimeService['execute']>[0])
    ).rejects.toThrow(/INVALID_HELPER_ID/)
    await expect(
      service.execute({ ...base, language: 'r', helperModules: ['unknown-helper'] })
    ).rejects.toThrow(/UNSUPPORTED_HELPER_LANGUAGE/)

    expect(catalogResolve).toHaveBeenCalledTimes(1)
    expect(executorFactory).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
  })

  it('routes root and child Frames through isolated owners while aggregating attributed history', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      executorFactory: () => ({
        execute: async (request) => {
          executions.push(request)
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const rootContext = {
      rootFrameId: 'root-frame-session-1',
      agentFrameId: 'root-frame-session-1',
      messageBranchId: 'branch-root',
      runtimeSegmentId: 'runtime-root',
      promptMessageId: 'message-root'
    }
    const childContext = {
      rootFrameId: 'root-frame-session-1',
      agentFrameId: 'child-frame-1',
      messageBranchId: 'branch-child',
      runtimeSegmentId: 'runtime-child',
      promptMessageId: 'message-child'
    }

    await service.execute({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      code: 'root_value = 1',
      provenanceContext: rootContext
    })
    await service.execute({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      code: 'child_value = 2',
      provenanceContext: childContext
    })

    expect(executions.map((request) => request.dataRoot)).toEqual([
      join(root, 'notebooks', 'default-project', 'session-1', 'data'),
      join(root, 'notebooks', 'default-project', 'session-1', 'frames', 'child-frame-1', 'data')
    ])
    const state = await service.state({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      provenanceContext: rootContext
    })
    expect(
      state.runs.map(({ agentFrameId, runtimeSegmentId }) => ({
        agentFrameId,
        runtimeSegmentId
      }))
    ).toEqual([
      { agentFrameId: 'root-frame-session-1', runtimeSegmentId: 'runtime-root' },
      { agentFrameId: 'child-frame-1', runtimeSegmentId: 'runtime-child' }
    ])

    await service.shutdown({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      provenanceContext: childContext
    })
    await service.execute({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      code: 'root_value += 1',
      provenanceContext: rootContext
    })
    expect(executions.at(-1)?.dataRoot).toBe(
      join(root, 'notebooks', 'default-project', 'session-1', 'data')
    )
  })

  it('shuts down every idle root and Frame lane owned by one Project', async () => {
    const root = await createStorageRoot()
    const shutdowns = [vi.fn(), vi.fn(), vi.fn()]
    let executorIndex = 0
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      executorFactory: () => {
        const shutdown = shutdowns[executorIndex++]
        return {
          execute: async (request) => ({
            status: 'completed' as const,
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          shutdown: async () => {
            shutdown()
            return { reaped: true }
          }
        }
      }
    })
    const rootContext = {
      rootFrameId: 'root-frame-session-1',
      agentFrameId: 'root-frame-session-1',
      messageBranchId: 'branch-root',
      runtimeSegmentId: 'runtime-root',
      promptMessageId: 'message-root'
    }
    const childContext = {
      ...rootContext,
      agentFrameId: 'child-frame-1',
      messageBranchId: 'branch-child',
      runtimeSegmentId: 'runtime-child',
      promptMessageId: 'message-child'
    }
    await service.execute({
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      code: 'root_value = 1',
      provenanceContext: rootContext
    })
    await service.execute({
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      code: 'child_value = 2',
      provenanceContext: childContext
    })
    await service.execute({
      projectId: 'project-2',
      sessionId: 'session-2',
      workspaceCwd: '/workspace',
      code: 'other_value = 3'
    })

    await service.shutdownProject('project-1')

    expect(shutdowns[0]).toHaveBeenCalledOnce()
    expect(shutdowns[1]).toHaveBeenCalledOnce()
    expect(shutdowns[2]).not.toHaveBeenCalled()
  })

  it('blocks new Project lanes and drains a pending lane creation before deletion snapshots', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const load = repository.loadOrCreate.bind(repository)
    const loading = createDeferred<void>()
    vi.spyOn(repository, 'loadOrCreate').mockImplementation(async (request) => {
      await loading.promise
      return load(request)
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      environmentStateTracker: verifiedPackageMutationTracker()
    })
    const request = {
      projectId: 'project-1',
      sessionId: 'session-pending',
      workspaceCwd: '/workspace'
    }

    const pending = service.state(request)
    await vi.waitFor(() => expect(repository.loadOrCreate).toHaveBeenCalledOnce())
    const deleting = service.shutdownProject('project-1')
    loading.resolve(undefined)

    await expect(pending).rejects.toThrow('Project is being deleted.')
    await expect(deleting).resolves.toBeUndefined()
    await expect(service.state(request)).rejects.toThrow('Project is being deleted.')

    service.releaseProjectDeletion('project-1')
    await expect(service.state(request)).resolves.toMatchObject({ sessionId: 'session-pending' })
    await service.shutdown(request)
  })

  it('fences a Session and shuts down its root and every Agent Frame lane', async () => {
    const root = await createStorageRoot()
    const shutdowns: Array<ReturnType<typeof vi.fn>> = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      executorFactory: () => {
        const shutdown = vi.fn(async () => ({ reaped: true }))
        shutdowns.push(shutdown)
        return {
          execute: async (request) => ({
            status: 'completed' as const,
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          shutdown
        }
      }
    })
    const rootContext = {
      rootFrameId: 'root-frame-session-1',
      agentFrameId: 'root-frame-session-1',
      messageBranchId: 'branch-root',
      runtimeSegmentId: 'runtime-root',
      promptMessageId: 'message-root'
    }
    const childContext = {
      ...rootContext,
      agentFrameId: 'child-frame-1',
      messageBranchId: 'branch-child',
      runtimeSegmentId: 'runtime-child',
      promptMessageId: 'message-child'
    }
    await service.execute({
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'root_value = 1',
      provenanceContext: rootContext
    })
    await service.execute({
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'child_value = 2',
      provenanceContext: childContext
    })

    await service.shutdownSession('session-1')

    expect(shutdowns).toHaveLength(2)
    expect(shutdowns.every((shutdown) => shutdown.mock.calls.length === 1)).toBe(true)
    await expect(
      service.state({ projectId: 'project-1', sessionId: 'session-1', workspaceCwd: root })
    ).rejects.toThrow('Session is being deleted.')
  })

  it('keeps Session deletion fenced when a persistent process tree cannot be proven reaped', async () => {
    const root = await createStorageRoot()
    const activityKernelCounts: number[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'completed' as const,
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: false })
      }),
      callbacks: {
        onNotebookChanged: () => {
          activityKernelCounts.push(
            service.getProjectActivity({ projectId: 'project-1' }).kernels.length
          )
        }
      }
    })
    const request = {
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: root
    }
    await service.execute({ ...request, code: '1' })

    expect(service.getProjectActivity({ projectId: 'project-1' }).kernels).toHaveLength(1)
    activityKernelCounts.length = 0

    const cleanupError = await service.shutdownSession('session-1').catch((error: unknown) => error)
    expect(cleanupError).toBeInstanceOf(AggregateError)
    expect((cleanupError as AggregateError).errors).toEqual([
      expect.objectContaining({
        message: expect.stringContaining('persistent process tree was not reaped')
      })
    ])
    expect(activityKernelCounts).toEqual([0])
    await expect(service.state(request)).rejects.toThrow('Session is being deleted.')
  })

  it('disposes kernels even when Shell cancellation intent cannot be saved', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const shutdown = vi.fn(async () => ({ reaped: true }))
    const shellStarted = createDeferred<void>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      environmentStateTracker: verifiedPackageMutationTracker(),
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown
      }),
      shellProcess: {
        execute: async (request) => {
          shellStarted.resolve()
          await new Promise<void>((resolve) =>
            request.signal?.addEventListener('abort', () => resolve(), { once: true })
          )
          return { stdout: '', stderr: '', exitCode: null, cancelled: true }
        }
      }
    })
    const scope = { sessionId: 'session-1', workspaceCwd: root }
    await service.execute({ ...scope, code: '1' })
    const shell = service.executeShell({ ...scope, command: 'wait-for-cancel' })
    await shellStarted.promise
    const write = vi
      .spyOn(repository, 'requestRunCancellation')
      .mockRejectedValue(new Error('cancellation intent unavailable'))
    try {
      await expect(service.dispose()).rejects.toThrow(
        'Shell cancellation intent could not be persisted'
      )
      await shell
      expect(shutdown).toHaveBeenCalledOnce()
    } finally {
      write.mockRestore()
    }
  })

  it('closes global admission, cancels and drains an active Run before terminal teardown', async () => {
    const root = await createStorageRoot()
    const events: string[] = []
    let executionStarted!: () => void
    const started = new Promise<void>((resolve) => {
      executionStarted = resolve
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      executorFactory: () => ({
        execute: async (request) => {
          executionStarted()
          await new Promise<void>((resolve) => {
            request.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          events.push('execution-cancelled')
          return {
            status: 'cancelled' as const,
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => {
          events.push('shutdown')
          return { reaped: true }
        }
      })
    })
    const request = { sessionId: 'session-1', workspaceCwd: root, code: 'long-running' }
    const execution = service.execute(request)
    await started

    const disposal = service.dispose()
    await expect(service.state(request)).rejects.toThrow('disposed')
    await expect(execution).resolves.toMatchObject({ status: 'cancelled' })
    await expect(disposal).resolves.toEqual({ reaped: true })
    expect(events).toEqual(['execution-cancelled', 'shutdown'])
  })

  it('drains an admitted restart before shutting down the Project lane', async () => {
    const root = await createStorageRoot()
    const restartGate = createDeferred<void>()
    const events: string[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => {
          events.push('shutdown')
          return { reaped: true }
        },
        restart: async () => {
          events.push('restart-started')
          await restartGate.promise
          events.push('restart-finished')
        }
      })
    })
    const request = {
      projectId: 'project-1',
      sessionId: 'session-restarting',
      workspaceCwd: root
    }
    await service.execute({ ...request, code: '1' })

    const restarting = service.restart(request)
    await vi.waitFor(() => expect(events).toContain('restart-started'))
    const deleting = service.shutdownProject('project-1')
    await Promise.resolve()

    expect(events).not.toContain('shutdown')
    await expect(service.state(request)).rejects.toThrow('Project is being deleted.')

    restartGate.resolve(undefined)
    await restarting
    await deleting

    expect(events).toEqual(['restart-started', 'restart-finished', 'shutdown'])
  })

  it('cancels an admitted execution before shutting down the Project lane', async () => {
    const root = await createStorageRoot()
    let executionSignal: AbortSignal | undefined
    const execute = vi.fn(
      (request: NotebookExecutionRequest) =>
        new Promise<NotebookExecutionResult>((resolve) => {
          executionSignal = request.signal
          request.signal?.addEventListener(
            'abort',
            () =>
              resolve({
                status: 'cancelled',
                stdout: '',
                stderr: 'cancelled',
                traceback: '',
                cwdAfter: request.cwd,
                outputs: []
              }),
            { once: true }
          )
        })
    )
    const shutdown = vi.fn(async () => ({ reaped: true }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      executorFactory: () => ({ execute, shutdown })
    })
    const request = {
      projectId: 'project-1',
      sessionId: 'session-executing',
      workspaceCwd: root
    }
    const begin = await service.beginCodeCell(request)
    await service.appendCodeCell({
      ...request,
      cellId: begin.cellId,
      writeId: begin.writeId,
      delta: '1'
    })
    await service.finishCodeCell({
      ...request,
      cellId: begin.cellId,
      writeId: begin.writeId
    })

    const running = service.runCell({ ...request, cellId: begin.cellId })
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce())
    const deleting = service.shutdownProject('project-1')
    await vi.waitFor(() => expect(executionSignal?.aborted).toBe(true))

    await expect(running).resolves.toMatchObject({ status: 'cancelled' })
    await deleting

    expect(shutdown).toHaveBeenCalledOnce()
  })

  it('cancels admitted control and shell executions before Project shutdown completes', async () => {
    const root = await createStorageRoot()
    let controlSignal: AbortSignal | undefined
    let shellSignal: AbortSignal | undefined
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      executorFactory: () => ({
        execute: (request) =>
          new Promise<NotebookExecutionResult>((resolve) => {
            controlSignal = request.signal
            request.signal?.addEventListener(
              'abort',
              () =>
                resolve({
                  status: 'cancelled',
                  stdout: '',
                  stderr: 'cancelled',
                  traceback: '',
                  cwdAfter: request.cwd,
                  outputs: []
                }),
              { once: true }
            )
          }),
        shutdown: async () => ({ reaped: true })
      }),
      shellProcess: {
        execute: (request) =>
          new Promise((resolve) => {
            shellSignal = request.signal
            request.signal?.addEventListener(
              'abort',
              () =>
                resolve({
                  stdout: '',
                  stderr: 'Shell command was cancelled.',
                  exitCode: null,
                  cancelled: true
                }),
              { once: true }
            )
          })
      }
    })
    const scope = { projectId: 'project-1', workspaceCwd: root }

    const control = service.executeControl({ ...scope, sessionId: 'control-session', code: '1' })
    const shell = service.executeShell({
      ...scope,
      sessionId: 'shell-session',
      command: 'long-running-command'
    })
    await vi.waitFor(
      () => {
        expect(controlSignal).toBeInstanceOf(AbortSignal)
        expect(shellSignal).toBeInstanceOf(AbortSignal)
      },
      { timeout: 5_000 }
    )

    const deleting = service.shutdownProject('project-1')
    await vi.waitFor(
      () => {
        expect(controlSignal?.aborted).toBe(true)
        expect(shellSignal?.aborted).toBe(true)
      },
      { timeout: 5_000 }
    )

    await expect(control).resolves.toMatchObject({ status: 'cancelled' })
    await expect(shell).resolves.toEqual({
      runId: expect.any(String),
      status: 'cancelled',
      stdout: '',
      stderr: 'Shell command was cancelled.',
      exitCode: null
    })
    await expect(deleting).resolves.toBeUndefined()
  })

  it('drains an admitted Project-scoped package install before shutdown completes', async () => {
    const root = await createStorageRoot()
    const installGate = createDeferred<InstallResultForTest>()
    const installPackagesImpl = vi.fn(() => installGate.promise)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      getPackageMirror: () => ({
        condaChannel: 'https://mirror.invalid/conda-forge/'
      }),
      installPackagesImpl
    })

    const installing = service.managePackages({
      projectId: 'project-1',
      language: 'python',
      packages: ['numpy']
    })
    await vi.waitFor(() => expect(installPackagesImpl).toHaveBeenCalledOnce())

    let shutdownCompleted = false
    const deleting = service.shutdownProject('project-1').then(() => {
      shutdownCompleted = true
    })
    await Promise.resolve()

    expect(shutdownCompleted).toBe(false)

    installGate.resolve({
      ok: true,
      needsRestart: false,
      log: 'installed',
      method: 'pip'
    })
    await installing
    await deleting

    expect(shutdownCompleted).toBe(true)
  })

  it('rejects new Project-scoped installs during deletion without blocking global installs', async () => {
    const root = await createStorageRoot()
    const installPackagesImpl = vi.fn().mockResolvedValue({
      ok: true,
      needsRestart: false,
      log: 'installed',
      method: 'pip'
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      installPackagesImpl
    })

    service.beginProjectDeletion('project-1')
    await expect(
      service.managePackages({
        projectId: 'project-1',
        language: 'python',
        packages: ['numpy']
      })
    ).rejects.toThrow('Project is being deleted.')
    expect(installPackagesImpl).not.toHaveBeenCalled()

    await expect(
      service.managePackages({ language: 'python', packages: ['numpy'] })
    ).resolves.toMatchObject({ ok: true })
    expect(installPackagesImpl).toHaveBeenCalledOnce()

    service.releaseProjectDeletion('project-1')
  })

  it('rejects session-scoped installs during deletion when projectId is omitted', async () => {
    const root = await createStorageRoot()
    const installPackagesImpl = vi.fn().mockResolvedValue({
      ok: true,
      needsRestart: false,
      log: 'installed',
      method: 'pip'
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      installPackagesImpl
    })

    service.beginProjectDeletion('default-project')

    await expect(
      service.managePackages({
        sessionId: 'session-1',
        language: 'python',
        packages: ['numpy']
      })
    ).rejects.toThrow('Project is being deleted.')
    expect(installPackagesImpl).not.toHaveBeenCalled()

    service.releaseProjectDeletion('default-project')
  })

  it('omits collapsed source and freshly discovers resource projects without mutating the metric cache', async () => {
    const root = await createStorageRoot()
    const { service } = lifecycleCallbackHarness(root)
    const snapshot = {
      sampledAt: Date.now(),
      host: {
        hostname: 'host',
        platform: 'darwin',
        cpuCount: 8,
        memoryTotalBytes: 1000,
        memoryUsedBytes: 500,
        uptimeSeconds: 1
      },
      processMetricsAvailable: true,
      instances: Array.from({ length: 100 }, (_, index) => ({
        id: `kernel-${index}`,
        projectId: 'default-project',
        sessionId: 'session-1',
        lane: 'root',
        kind: 'python' as const,
        status: 'idle' as const,
        startedAt: 1,
        processes: [],
        hasLastCell: true,
        lastCell: { code: 'x'.repeat(32_000), truncated: true }
      }))
    }
    const read = vi.spyOn(NotebookProcessMonitor.prototype, 'snapshot').mockResolvedValue(snapshot)
    const resource = {
      identity: {},
      phase: 'running' as const,
      startedAt: 1,
      release: async () => ({ reaped: true })
    }
    const resources = vi.spyOn(service, 'ownedResources').mockReturnValue([
      {
        ...resource,
        group: 'installer',
        projectId: 'project-with-installer',
        sessionId: 'install'
      },
      { ...resource, group: 'reproduction', projectId: 'project-with-repro', sessionId: 'repro' },
      { ...resource, group: 'batch', projectId: 'project-with-repro', sessionId: 'repro' },
      { ...resource, group: 'operation', projectId: 'pending-only-project', sessionId: 'pending' },
      { ...resource, group: 'installer', projectId: 'unscoped-installer' }
    ])
    try {
      const collapsed = await service.getProcessMonitor()
      expect(collapsed.instances.every((item) => item.hasLastCell && !item.lastCell)).toBe(true)
      expect(collapsed.resourceProjectIds).toEqual(['project-with-installer', 'project-with-repro'])
      expect(JSON.stringify(collapsed).length).toBeLessThan(25_000)
      resources.mockReturnValue([])
      const expanded = await service.getProcessMonitor({ sourceIds: ['kernel-99'] })
      expect(expanded.sampledAt).toBe(collapsed.sampledAt)
      expect(expanded.resourceProjectIds).toEqual([])
      expect(expanded.instances.filter((item) => item.lastCell)).toHaveLength(1)
      expect(expanded.instances[99].lastCell?.code).toHaveLength(32_000)
      expect(snapshot.instances.every((item) => item.lastCell.code.length === 32_000)).toBe(true)
      await expect(service.getProcessMonitor({ sourceIds: [42] } as never)).rejects.toThrow(
        'Invalid kernel source'
      )
    } finally {
      read.mockRestore()
      resources.mockRestore()
    }
  })

  it('peeks only actionable in-memory handoff state without creating or reloading a Session', async () => {
    const root = await createStorageRoot()
    const { service } = lifecycleCallbackHarness(root)
    const sessionRoot = join(root, 'notebooks', 'default-project', 'session-1')

    expect(service.peekHandoffContext('session-1')).toBeUndefined()
    expect(existsSync(sessionRoot)).toBe(false)

    const begin = await service.beginCodeCell({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace'
    })
    const handoff = service.peekHandoffContext('session-1')

    expect(handoff).toMatchObject({
      executionCount: 0,
      activeWriteCellId: begin.cellId,
      cells: [{ id: begin.cellId, language: 'python', status: 'receiving-code' }]
    })
    expect(JSON.stringify(handoff)).not.toContain('notebookSessionRoot')
    expect(JSON.stringify(handoff)).not.toContain('runtimeRoot')

    await service.shutdownSession('session-1')
    expect(service.peekHandoffContext('session-1')).toBeUndefined()
  })

  it('peeks REPL continuity without loading history and isolates project, session and child ownership', async () => {
    const root = await createStorageRoot()
    const { service, lifecycles } = lifecycleCallbackHarness(root)
    const request = {
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root,
      code: '1'
    }
    expect(service.isReplNamespaceUnavailable(request.projectId, request.sessionId)).toBe(true)
    expect(lifecycles).toHaveLength(0)
    expect(existsSync(join(root, 'notebooks'))).toBe(false)

    await service.executeControl({
      ...request,
      provenanceContext: {
        rootFrameId: 'custom-root',
        agentFrameId: 'child-frame',
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'segment-1',
        promptMessageId: 'prompt-1'
      }
    })
    expect(service.isReplNamespaceUnavailable(request.projectId, request.sessionId)).toBe(true)
    await service.executeControl(request)
    expect(service.isReplNamespaceUnavailable(request.projectId, request.sessionId)).toBe(false)
    expect(service.isReplNamespaceUnavailable('other-project', request.sessionId)).toBe(true)
    expect(service.isReplNamespaceUnavailable(request.projectId, 'other-session')).toBe(true)

    const restored = lifecycleCallbackHarness(root)
    expect(restored.service.isReplNamespaceUnavailable(request.projectId, request.sessionId)).toBe(
      true
    )
    expect(restored.lifecycles).toHaveLength(0)
    await restored.service.dispose()
    await lifecycles[1].onTerminated('repl', '')
    expect(service.isReplNamespaceUnavailable(request.projectId, request.sessionId)).toBe(true)
    await service.dispose()
  })

  it('shares provisional root aliases and retires continuity on restart and shutdown', async () => {
    const root = await createStorageRoot()
    const { service } = lifecycleCallbackHarness(root)
    const provenanceContext = {
      rootFrameId: 'custom-root',
      agentFrameId: 'custom-root',
      messageBranchId: 'branch-1',
      runtimeSegmentId: 'segment-1',
      promptMessageId: 'prompt-1'
    }
    const request = {
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root,
      code: '1',
      provenanceContext
    }
    const unavailable = (): boolean =>
      service.isReplNamespaceUnavailable(
        request.projectId,
        request.sessionId,
        provenanceContext.rootFrameId
      )
    await service.executeControl(request)
    expect(unavailable()).toBe(false)
    expect(service.isReplNamespaceUnavailable(request.projectId, request.sessionId)).toBe(false)
    await service.restart({ ...request, kernel: 'repl' })
    expect(unavailable()).toBe(true)
    await service.executeControl(request)
    expect(unavailable()).toBe(false)
    await service.shutdownSession(request.sessionId)
    expect(unavailable()).toBe(true)
    await service.dispose()
  })

  it('scopes explicit write cancellation and isolates later writes from stale producers', async () => {
    const root = await createStorageRoot()
    const { service } = lifecycleCallbackHarness(root)
    const request = { sessionId: 'session-1', workspaceCwd: root }
    const producer = new AbortController()
    const begin = await service.beginCodeCell({ ...request, cellId: 'unfinished' }, producer.signal)
    const write = { ...request, cellId: begin.cellId, writeId: begin.writeId }
    await service.appendCodeCell({ ...write, delta: 'print("partial")' })
    const other = { ...request, sessionId: 'session-2' }
    const otherBegin = await service.beginCodeCell({ ...other, cellId: begin.cellId })
    await expect(service.abortCodeCell({ ...write, writeId: 'wrong' })).rejects.toThrow(
      /write lock/
    )
    await expect(service.abortCodeCell({ ...write, cellId: 'wrong' })).rejects.toThrow(
      /cell not found/
    )
    await expect(service.abortCodeCell({ ...write, sessionId: other.sessionId })).rejects.toThrow(
      /write lock/
    )
    await expect(service.abortCodeCell({ ...write, projectId: 'wrong-project' })).rejects.toThrow()
    expect((await service.state(request)).activeWrite?.writeId).toBe(begin.writeId)
    await expect(service.abortCodeCell(write)).resolves.toMatchObject({ code: '', status: 'idle' })
    const next = await service.beginCodeCell(request)
    producer.abort()
    await expect(service.abortCodeCell(write)).rejects.toThrow(/write lock/)
    await expect(service.appendCodeCell({ ...write, delta: 'late' })).rejects.toThrow(/write lock/)
    await expect(service.finishCodeCell(write)).rejects.toThrow(/write lock/)
    expect((await service.state(request)).activeWrite?.writeId).toBe(next.writeId)
    expect((await service.state(other)).activeWrite?.writeId).toBe(otherBegin.writeId)
    expect((await service.state(request)).runCount).toBe(0)
    await service.shutdownSession(request.sessionId)
    await service.shutdownSession(other.sessionId)
  })

  it('detaches cancellation after a normal finish and rejects an already cancelled begin', async () => {
    const root = await createStorageRoot()
    const { service } = lifecycleCallbackHarness(root)
    const request = { sessionId: 'session-1', workspaceCwd: root }
    const producer = new AbortController()
    const begin = await service.beginCodeCell(request, producer.signal)
    await service.appendCodeCell({ ...request, ...begin, delta: 'print("complete")' })
    await service.finishCodeCell({ ...request, ...begin })
    const next = await service.beginCodeCell(request)
    producer.abort()
    expect((await service.state(request)).activeWrite?.writeId).toBe(next.writeId)
    await service.abortCodeCell({ ...request, ...next })
    await expect(service.beginCodeCell(request, producer.signal)).rejects.toThrow()
    const state = await service.state(request)
    expect(state.activeWrite).toBeUndefined()
    expect(state.cells.find((cell) => cell.id === begin.cellId)?.code).toBe('print("complete")')
    await service.shutdownSession(request.sessionId)
  })

  it('releases only the cancelled producer write and rejects its stale writeId', async () => {
    const root = await createStorageRoot()
    const { service, changedSessions } = lifecycleCallbackHarness(root)
    const request = { sessionId: 'session-1', workspaceCwd: root }
    const producer = new AbortController()
    const begin = await service.beginCodeCell({ ...request, cellId: 'unfinished' }, producer.signal)
    const write = { ...request, ...begin }
    await service.appendCodeCell({ ...write, delta: 'print("partial")' })
    const changes = changedSessions.length
    producer.abort()

    const next = await service.beginCodeCell(request)
    expect(changedSessions.length).toBeGreaterThan(changes)
    await expect(service.appendCodeCell({ ...write, delta: 'late' })).rejects.toThrow(/write lock/)
    await expect(service.finishCodeCell(write)).rejects.toThrow(/write lock/)
    const state = await service.state(request)
    expect(state.activeWrite?.writeId).toBe(next.writeId)
    expect(state.cells.find((cell) => cell.id === begin.cellId)?.code).toBe('')
    expect(state.runCount).toBe(0)
    await service.shutdownSession(request.sessionId)
  })

  it.each([false, true])(
    'releases an unfinished write on full restart (in-place: %s)',
    async (inPlaceRestart) => {
      const root = await createStorageRoot()
      const { service } = lifecycleCallbackHarness(root, { inPlaceRestart })
      const request = { sessionId: 'session-1', workspaceCwd: root }
      const begin = await service.beginCodeCell({ ...request, cellId: 'unfinished' })
      const write = { ...request, cellId: begin.cellId, writeId: begin.writeId }
      await service.appendCodeCell({ ...write, delta: 'print("partial")' })
      await expect(service.beginCodeCell(request)).rejects.toThrow(
        'Notebook cell is already receiving code: unfinished'
      )

      await service.restart(request)

      // Assert recovery through the same public begin boundary that was locked above.
      const next = await service.beginCodeCell(request)
      await expect(service.appendCodeCell({ ...write, delta: 'late' })).rejects.toThrow(
        /write lock/
      )
      await expect(service.finishCodeCell(write)).rejects.toThrow(/write lock/)
      const state = await service.state(request)
      expect(state.activeWrite?.writeId).toBe(next.writeId)
      expect(state.cells.find((cell) => cell.id === begin.cellId)).toMatchObject({
        code: '',
        status: 'idle',
        writeId: undefined
      })
      expect(state.runCount).toBe(0)
      await service.shutdownSession(request.sessionId)
    }
  )

  it('rejects oversized streamed code and releases the write lock', async () => {
    const root = await createStorageRoot()
    const { service } = lifecycleCallbackHarness(root)
    const begin = await service.beginCodeCell({
      sessionId: 'session-1',
      workspaceCwd: root
    })

    await expect(
      service.appendCodeCell({
        sessionId: 'session-1',
        workspaceCwd: root,
        cellId: begin.cellId,
        writeId: begin.writeId,
        delta: 'x'.repeat(NOTEBOOK_CODE_LIMIT_BYTES + 1)
      })
    ).rejects.toThrow(/exceeds/u)

    const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(state.activeWrite).toBeUndefined()
    expect(state.cells[0]).toMatchObject({ id: begin.cellId, code: '', status: 'idle' })
  })

  it('rejects an oversized targeted history request before creating a session', async () => {
    const root = await createStorageRoot()
    const { service } = lifecycleCallbackHarness(root)
    const runIds = Array.from(
      { length: NOTEBOOK_STATE_TARGET_RUN_LIMIT + 1 },
      (_, index) => `run-${index}`
    )

    await expect(
      service.state({ sessionId: 'session-1', workspaceCwd: root, runIds })
    ).rejects.toThrow(/at most 20 targeted run IDs/u)
    expect(service.peekHandoffContext('session-1')).toBeUndefined()
  })

  it('rejects an oversized history summary Frame ID before creating a session', async () => {
    const root = await createStorageRoot()
    const { service } = lifecycleCallbackHarness(root)

    await expect(
      service.state({
        sessionId: 'session-1',
        workspaceCwd: root,
        historySummaryFrameId: 'x'.repeat(NOTEBOOK_STATE_HISTORY_FRAME_ID_LIMIT_BYTES + 1)
      })
    ).rejects.toThrow(/history summary Frame ID must not exceed 1024 UTF-8 bytes/u)
    expect(service.peekHandoffContext('session-1')).toBeUndefined()
  })

  it('rejects invalid history page limits and cursors before creating a session', async () => {
    const root = await createStorageRoot()
    const { service } = lifecycleCallbackHarness(root)

    await expect(
      service.state({
        sessionId: 'session-1',
        workspaceCwd: root,
        historyLimit: NOTEBOOK_STATE_HISTORY_PAGE_LIMIT + 1
      })
    ).rejects.toThrow(/history limit must be 1-100/u)
    await expect(
      service.state({
        sessionId: 'session-1',
        workspaceCwd: root,
        historyBefore: { startedAt: Number.NaN, runId: '' }
      })
    ).rejects.toThrow(/history cursor is invalid/u)
    await expect(
      service.state({
        sessionId: 'session-1',
        workspaceCwd: root,
        historyBefore: { startedAt: 1, runId: 42 } as never
      })
    ).rejects.toThrow(/history cursor is invalid/u)
    await expect(
      service.state({
        sessionId: 'session-1',
        workspaceCwd: root,
        historyBefore: { startedAt: 1, runId: 'x'.repeat(1_025) }
      })
    ).rejects.toThrow(/history cursor is invalid/u)
    expect(service.peekHandoffContext('session-1')).toBeUndefined()
  })

  it('reports stale downstream runs when a new cell redefines their input', async () => {
    const root = await createStorageRoot()
    const analyzedRuns: AnalyzedNotebookRun[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      dependencyAnalyzer: {
        project: async ({ completedRun }) => {
          if (completedRun && !analyzedRuns.some(({ run }) => run.runId === completedRun.runId)) {
            analyzedRuns.push({
              run: completedRun,
              facts: completedRun.script.startsWith('y')
                ? {
                    state: 'available',
                    definedNames: ['y'],
                    usedNames: ['x'],
                    mutatedNames: []
                  }
                : {
                    state: 'available',
                    definedNames: ['x'],
                    usedNames: [],
                    mutatedNames: []
                  }
            })
          }
          return projectNotebookDependencies(analyzedRuns)
        }
      },
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })

    await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: 'x = 1' })
    const downstream = await service.execute({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'y = x + 1'
    })
    const replacement = await service.execute({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'x = 2'
    })

    expect(replacement.invalidatedRuns).toEqual([
      { runId: downstream.runId, cellId: downstream.cellId, names: ['x'], state: 'stale' }
    ])
  })

  it.each([false, true])(
    'passes the run epoch and its file-analysis context to the executor (history: %s)',
    async (withHistory) => {
      const root = await createStorageRoot()
      const input: NotebookRunInputFile = {
        inputFileVersionId: 'frozen-upload-version',
        sourceKind: 'upload-version',
        sourceFileId: 'upload',
        sourceProjectId: 'default-project',
        sourceSessionId: 'session-1',
        filename: 'sample.csv',
        sizeBytes: 10,
        checksum: 'a'.repeat(64),
        storageKey: 'upload-key',
        association: 'turn-attached'
      }
      const historicalInput = {
        ...input,
        inputFileVersionId: 'historical-version',
        sourceFileId: 'historical'
      }
      const sourceFileAccessContext = vi.fn(async () => {
        input.inputFileVersionId = 'changed-after-admission'
        return {
          staticStrings: [{ name: 'output_path', value: 'figures/result.png' }],
          staticCollections: [],
          localFileWrappers: []
        }
      })
      const execute = vi.fn(async (request: NotebookExecutionRequest) => ({
        status: 'completed' as const,
        stdout: '',
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: []
      }))
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: verifiedPackageMutationTracker(),
        dependencyAnalyzer: {
          project: async () => ({ stalenessByRunId: {}, invalidatedByRunId: {} }),
          sourceFileAccessContext
        },
        executorFactory: () => ({
          execute,
          shutdown: async () => ({ reaped: true })
        })
      })

      const run = await service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'plt.savefig(output_path)',
        provenanceContext: {
          rootFrameId: 'root',
          agentFrameId: 'root',
          messageBranchId: 'branch',
          runtimeSegmentId: 'runtime',
          promptMessageId: 'prompt'
        },
        registeredInputFiles: [input],
        ...(withHistory ? { historicalInputCandidates: [historicalInput] } : {})
      })

      expect(sourceFileAccessContext).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'default-project',
          sessionId: 'session-1',
          currentRunId: expect.any(String),
          language: 'python',
          environment: 'default-python',
          kernelEpochId: run.kernelEpochId
        })
      )
      expect(run.kernelEpochId).toEqual(expect.any(String))
      expect(execute).toHaveBeenCalledWith(
        expect.objectContaining({
          kernelEpochId: run.kernelEpochId,
          registeredInputFiles: [
            expect.objectContaining({ inputFileVersionId: 'frozen-upload-version' }),
            ...(withHistory
              ? [expect.objectContaining({ inputFileVersionId: 'historical-version' })]
              : [])
          ],
          sourceFileAccessContext: {
            staticStrings: [{ name: 'output_path', value: 'figures/result.png' }],
            staticCollections: [],
            localFileWrappers: []
          }
        })
      )
    }
  )

  it('executes REPL code when best-effort file-analysis context is unavailable', async () => {
    const root = await createStorageRoot()
    const sourceFileAccessContext = vi.fn(async () => {
      throw new Error('analysis unavailable')
    })
    const execute = vi.fn(async (request: NotebookExecutionRequest) => ({
      status: 'completed' as const,
      stdout: 'ran',
      stderr: '',
      traceback: '',
      cwdAfter: request.cwd,
      outputs: []
    }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      dependencyAnalyzer: {
        project: async () => ({ stalenessByRunId: {}, invalidatedByRunId: {} }),
        sourceFileAccessContext
      },
      executorFactory: () => ({ execute, shutdown: async () => ({ reaped: true }) })
    })
    const result = await service.executeControl({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: '1 + 1'
    })
    expect(sourceFileAccessContext).toHaveBeenCalledOnce()
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ kind: 'repl', code: '1 + 1' }))
    expect(execute.mock.calls[0]?.[0].sourceFileAccessContext).toBeUndefined()
    expect(result).toMatchObject({ status: 'completed', stdout: 'ran' })
    expect(
      (await service.state({ sessionId: 'session-1', workspaceCwd: root })).runs[0]
    ).toMatchObject({
      kernelKind: 'repl',
      replPersistentBindings: true
    })
  })

  it('streams agent code into a locked cell and runs it through the shared executor', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const environmentManifest: NotebookEnvironmentManifest = {
      schemaVersion: 1,
      captureKind: 'completed-run',
      capturedAt: '2026-07-27T12:00:00.000Z',
      installedInventory: {
        capturedAt: '2026-07-27T12:00:00.000Z',
        source: 'full-scan',
        validation: 'full-scan'
      },
      kernelKind: 'python',
      environmentName: 'default-python',
      runtimeSource: 'managed',
      runtimeVersion: '3.13.2',
      platform: 'darwin',
      architecture: 'arm64',
      inventorySources: ['kernel-native', 'interpreter-native'],
      packages: [],
      complete: true,
      captureStatus: 'complete'
    }
    const environmentManifestChecksum = createHash('sha256')
      .update(`${JSON.stringify(environmentManifest, null, 2)}\n`)
      .digest('hex')
    const captureCompletedRun = vi.fn().mockResolvedValue({
      manifest: environmentManifest,
      checksum: environmentManifestChecksum,
      storagePath: join(root, 'environment-manifest.json')
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: {
        prepareRun: vi.fn().mockResolvedValue({
          fingerprint: 'stable',
          inventoryRefreshed: false,
          warnings: []
        }),
        captureCompletedRun,
        inspectPackages: vi.fn(),
        markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
        refreshAfterPackageMutation: vi.fn().mockResolvedValue(undefined)
      },
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions.push(request)
          const rawRunJson = await readFile(
            join(root, 'notebooks', 'default-project', 'session-1', 'run.json'),
            'utf8'
          )
          const document = JSON.parse(rawRunJson) as Awaited<
            ReturnType<NotebookRunRepository['loadOrCreate']>
          >

          expect(document.runs).toHaveLength(1)
          expect(document.runs[0]).toMatchObject({
            script: "print('hello')",
            status: 'running'
          })

          return {
            status: 'completed',
            stdout: 'hello\n',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: [
              {
                type: 'stream',
                name: 'stdout',
                text: 'hello\n'
              }
            ],
            environmentOverlay: {
              runtimeVersion: '3.13.2',
              packages: []
            },
            workingFiles: [
              {
                path: join(root, 'notebooks', 'default-project', 'session-1', 'data', 'result.csv'),
                relativePath: 'data/result.csv',
                kind: 'other',
                size: 12,
                mtimeMs: 200
              }
            ]
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    const begin = await service.beginCodeCell({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace'
    })
    await service.appendCodeCell({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      writeId: begin.writeId,
      cellId: begin.cellId,
      delta: "print('hello')"
    })

    await expect(
      service.beginCodeCell({
        projectId: 'default-project',
        sessionId: 'session-1',
        workspaceCwd: '/workspace'
      })
    ).rejects.toThrow(/already receiving code/)

    await service.finishCodeCell({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      writeId: begin.writeId,
      cellId: begin.cellId
    })

    const now = vi.spyOn(Date, 'now').mockReturnValue(42)
    const summary = await service.runCell({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      cellId: begin.cellId
    })
    now.mockRestore()

    expect(summary).toMatchObject({
      runId: 'notebook-run-42-1',
      kernelEpochId: expect.any(String),
      cellId: begin.cellId,
      source: 'agent',
      script: "print('hello')",
      status: 'completed',
      text: {
        stdout: 'hello\n'
      },
      notebookSessionRoot: join(root, 'notebooks', 'default-project', 'session-1'),
      dataRoot: join(root, 'notebooks', 'default-project', 'session-1', 'data'),
      runtimeRoot: join(root, 'runtime'),
      workingFiles: [
        {
          relativePath: 'data/result.csv',
          kind: 'other'
        }
      ],
      environmentCapture: {
        state: 'available',
        manifestChecksum: environmentManifestChecksum
      },
      environmentManifest,
      environmentManifestChecksum
    })
    expect(executions[0]).toMatchObject({
      code: "print('hello')",
      // The interpreter runs in the session's writable data dir (Jupyter-style), not the workspace,
      // so relative writes land inside the artifact import roots.
      cwd: join(root, 'notebooks', 'default-project', 'session-1', 'data'),
      notebookSessionRoot: join(root, 'notebooks', 'default-project', 'session-1'),
      dataRoot: join(root, 'notebooks', 'default-project', 'session-1', 'data'),
      fileEvidenceStorageRoot: root,
      fileEvidenceRoot: join(root, 'execution-file-evidence', 'default-project', 'session-1'),
      fileEvidenceStoragePrefix: 'execution-file-evidence/default-project/session-1',
      runtimeRoot: join(root, 'runtime')
    })
    expect(captureCompletedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        language: 'python',
        environmentName: 'default-python',
        runtimeSource: 'managed',
        condaPrefix: envPrefix(join(root, 'runtime'), 'default-python')
      }),
      { runtimeVersion: '3.13.2', packages: [] },
      { fingerprint: 'stable', inventoryRefreshed: false, warnings: [] },
      {
        sessionRoot: join(root, 'notebooks', 'default-project', 'session-1'),
        searchRoots: [
          join(root, 'notebooks', 'default-project', 'session-1', 'data'),
          join(root, 'notebooks', 'default-project', 'session-1')
        ]
      }
    )

    const rawRunJson = await readFile(
      join(root, 'notebooks', 'default-project', 'session-1', 'run.json'),
      'utf8'
    )

    const { runs } = JSON.parse(rawRunJson)
    expect(runs).toHaveLength(1)
    const [persistedRun] = runs
    expect(persistedRun).toMatchObject({
      script: "print('hello')",
      workingFiles: [{ relativePath: 'data/result.csv' }],
      status: 'completed',
      kernelEpochId: expect.any(String),
      environmentCapture: {
        state: 'available',
        manifestChecksum: environmentManifestChecksum
      },
      environmentManifestChecksum
    })
    expect(persistedRun).not.toHaveProperty('environmentManifest')
    expect(
      JSON.parse(
        await readFile(
          join(
            root,
            'runtime',
            'provenance',
            'environment-manifests',
            `${environmentManifestChecksum}.json`
          ),
          'utf8'
        )
      )
    ).toEqual(environmentManifest)
  })

  it('captures executor failures as failed run summaries instead of throwing', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'failed',
          stdout: '',
          stderr: 'ModuleNotFoundError: No module named pandas\n',
          traceback: 'Traceback...\nModuleNotFoundError: No module named pandas',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })

    const summary = await service.execute({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      code: 'import pandas'
    })

    expect(summary).toMatchObject({
      status: 'failed',
      environmentCapture: {
        state: 'unavailable',
        reason: 'environment-capture-failed'
      },
      text: {
        stderr: 'ModuleNotFoundError: No module named pandas\n',
        traceback: 'Traceback...\nModuleNotFoundError: No module named pandas'
      },
      runtimeRoot: join(root, 'runtime')
    })
  })

  it('persists an Agent-cancelled data execution as a cancelled run', async () => {
    const root = await createStorageRoot()
    const executionStarted = createDeferred<NotebookExecutionRequest>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: verifiedPackageMutationTracker(),
      executorFactory: () => ({
        execute: async (request) => {
          executionStarted.resolve(request)
          await new Promise<void>((resolve) => {
            request.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          return {
            status: 'cancelled',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const cancellation = new AbortController()
    const run = service.execute(
      {
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'long_running_analysis()'
      },
      cancellation.signal
    )
    const execution = await executionStarted.promise

    expect(execution.signal).toBeInstanceOf(AbortSignal)
    expect(execution.signal?.aborted).toBe(false)
    cancellation.abort()
    expect(execution.signal?.aborted).toBe(true)

    await expect(run).resolves.toMatchObject({ status: 'cancelled' })
    await expect(
      service.state({ sessionId: 'session-1', workspaceCwd: root })
    ).resolves.toMatchObject({
      cells: [
        expect.objectContaining({
          status: 'cancelled'
        })
      ],
      runs: [
        expect.objectContaining({
          status: 'cancelled',
          script: 'long_running_analysis()'
        })
      ]
    })
    const runJson = JSON.parse(
      await readFile(join(root, 'notebooks', 'default-project', 'session-1', 'run.json'), 'utf8')
    ) as { runs: Array<{ status: string }> }
    expect(runJson.runs).toEqual([expect.objectContaining({ status: 'cancelled' })])
  })

  it('repairs a transient terminal write failure on the next same-process state read', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    vi.spyOn(repository, 'commitTerminalRun').mockRejectedValueOnce(
      new Error('transient terminal write failure')
    )
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'completed',
          stdout: 'done\n',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })

    await expect(
      service.execute({
        projectId: 'default-project',
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'print("done")'
      })
    ).rejects.toThrow('transient terminal write failure')

    const state = await service.state({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root
    })

    expect(state.runs).toEqual([
      expect.objectContaining({
        status: 'completed',
        text: expect.objectContaining({ stdout: 'done\n' })
      })
    ])
  })

  it.each(
    (['python', 'r', 'repl'] as const).flatMap((kind) =>
      (['appendOrGetRun', 'commitTerminalRun'] as const).map((write) => ({ kind, write }))
    )
  )('settles $kind kernel activity after a transient $write failure', async ({ kind, write }) => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const failure = new Error('injected run write failure')
    const writeSpy = vi.spyOn(repository, write).mockRejectedValueOnce(failure)
    const { service } = lifecycleCallbackHarness(root, { repository })
    const request = { sessionId: 'session-1', workspaceCwd: root, code: '1' }

    await expect(
      kind === 'repl'
        ? service.executeControl(request)
        : service.execute({ ...request, language: kind })
    ).rejects.toBe(failure)
    expect(writeSpy).toHaveBeenCalledTimes(1)

    // Reading state retries only the terminal record; live ownership must already be settled.
    const state = await service.state(request)
    expect(state.runs.map((run) => run.status)).toEqual(
      write === 'commitTerminalRun' ? ['completed'] : []
    )
    expect(state.activeRunId).toBeUndefined()
    expect(state.cells.every((cell) => cell.status !== 'running')).toBe(true)
    if (kind === 'python') expect.soft(state.kernelStatus).toBe('idle')
    const processKey =
      kind === 'repl' ? 'repl' : `${kind}:${kind === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV}`
    if (write === 'commitTerminalRun') {
      expect(state.environments).toContainEqual(
        expect.objectContaining({ processKey, status: 'idle' })
      )
    } else {
      expect(state.environments).toEqual([])
    }
    expect(
      (
        await new NotebookRunRepository(root).findExisting('default-project', 'session-1')
      )?.runs.map((run) => run.status)
    ).toEqual(write === 'commitTerminalRun' ? ['completed'] : [])
    await service.dispose()
  })

  it.each(['python', 'r', 'repl'] as const)(
    'preserves a later %s termination when retrying a terminal Run write',
    async (kind) => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const failure = new Error('injected terminal write failure')
      vi.spyOn(repository, 'commitTerminalRun').mockRejectedValueOnce(failure)
      const { service, lifecycles } = lifecycleCallbackHarness(root, { repository })
      const request = { sessionId: 'session-1', workspaceCwd: root, code: '1' }
      await expect(
        kind === 'repl'
          ? service.executeControl(request)
          : service.execute({ ...request, language: kind })
      ).rejects.toBe(failure)

      const environment = kind === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV
      await lifecycles[0].onTerminated(kind, environment)
      const state = await service.state(request)
      expect(state.runs).toEqual([expect.objectContaining({ status: 'completed' })])
      expect(state.activeRunId).toBeUndefined()
      if (kind === 'python') expect(state.kernelStatus).toBe('terminated')
      expect(state.environments).toContainEqual(
        expect.objectContaining({
          processKey: kind === 'repl' ? 'repl' : `${kind}:${environment}`,
          status: 'terminated'
        })
      )
      expect(
        (await new NotebookRunRepository(root).findExisting('default-project', 'session-1'))?.kernel
          .terminatedKernelInstances
      ).toContainEqual(kind === 'repl' ? { kind } : { kind, environment })
      await service.dispose()
    }
  )

  it.each(['terminated', 'idle-shutdown', 'error'] as const)(
    'preserves a concurrent %s transition when the terminal Run write fails',
    async (transition) => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const failure = new Error('injected terminal write failure')
      const restartFailure = new Error('injected restart failure')
      const { service, lifecycles } = lifecycleCallbackHarness(root, {
        repository,
        shutdown:
          transition === 'error'
            ? vi.fn().mockRejectedValueOnce(restartFailure).mockResolvedValue({ reaped: true })
            : undefined
      })
      const request = { sessionId: 'session-1', workspaceCwd: root, code: '1' }
      vi.spyOn(repository, 'commitTerminalRun').mockImplementationOnce(async () => {
        if (transition === 'error') {
          await expect(service.restart(request)).rejects.toBe(restartFailure)
        } else if (transition === 'idle-shutdown') {
          await lifecycles[0].onIdleShutdown('python', DEFAULT_PY_ENV)
        } else {
          await lifecycles[0].onTerminated('python', DEFAULT_PY_ENV)
        }
        throw failure
      })

      await expect(service.execute(request)).rejects.toBe(failure)
      const state = await service.state(request)
      const status = transition === 'error' ? 'error' : 'terminated'
      expect(state.runs).toEqual([expect.objectContaining({ status: 'completed' })])
      expect(state.activeRunId).toBeUndefined()
      expect(state.kernelStatus).toBe(status)
      expect(state.environments).toContainEqual(
        expect.objectContaining({ processKey: `python:${DEFAULT_PY_ENV}`, status })
      )
      await service.dispose()
    }
  )

  it.each(['python', 'r', 'repl'] as const)(
    'preserves an existing %s termination when the initial Run write prevents dispatch',
    async (kind) => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const { service, lifecycles } = lifecycleCallbackHarness(root, { repository })
      const request = { sessionId: 'session-1', workspaceCwd: root, code: '1' }
      const execute = (): Promise<unknown> =>
        kind === 'repl'
          ? service.executeControl(request)
          : service.execute({ ...request, language: kind })
      await execute()
      const environment = kind === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV
      await lifecycles[0].onTerminated(kind, environment)
      const failure = new Error('injected initial write failure')
      vi.spyOn(repository, 'appendOrGetRun').mockRejectedValueOnce(failure)

      await expect(execute()).rejects.toBe(failure)
      const state = await service.state(request)
      expect(state.activeRunId).toBeUndefined()
      expect(state.environments).toContainEqual(
        expect.objectContaining({
          processKey: kind === 'repl' ? 'repl' : `${kind}:${environment}`,
          status: 'terminated'
        })
      )
      await service.dispose()
    }
  )

  it('does not invoke the executor when the initial running record cannot be persisted', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const appendError = new Error('could not append running run')
    vi.spyOn(repository, 'appendOrGetRun').mockRejectedValue(appendError)
    const execute = vi.fn(async (request: NotebookExecutionRequest) => ({
      status: 'completed' as const,
      stdout: '',
      stderr: '',
      traceback: '',
      cwdAfter: request.cwd,
      outputs: []
    }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      })
    })
    const begin = await service.beginCodeCell({ sessionId: 'session-1', workspaceCwd: root })
    await service.appendCodeCell({
      sessionId: 'session-1',
      workspaceCwd: root,
      cellId: begin.cellId,
      writeId: begin.writeId,
      delta: '1 + 1'
    })
    await service.finishCodeCell({
      sessionId: 'session-1',
      workspaceCwd: root,
      cellId: begin.cellId,
      writeId: begin.writeId
    })

    await expect(
      service.runCell({ sessionId: 'session-1', workspaceCwd: root, cellId: begin.cellId })
    ).rejects.toBe(appendError)

    expect(execute).not.toHaveBeenCalled()
    const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(state.runs).toEqual([])
    expect(state.activeRunId).toBeUndefined()
  })

  it('releases live ownership while leaving the running record recoverable when its terminal update cannot be persisted', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const updateError = new Error('could not persist terminal run')
    vi.spyOn(repository, 'commitTerminalRun').mockRejectedValue(updateError)
    const execute = vi.fn(async (request: NotebookExecutionRequest) => ({
      status: 'completed' as const,
      stdout: 'done\n',
      stderr: '',
      traceback: '',
      cwdAfter: request.cwd,
      outputs: [{ type: 'stream' as const, name: 'stdout' as const, text: 'done\n' }]
    }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      environmentStateTracker: {
        ...verifiedPackageMutationTracker(),
        prepareRun: vi.fn().mockResolvedValue(undefined),
        captureCompletedRun: vi.fn().mockRejectedValue(new Error('capture unavailable'))
      },
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      })
    })
    const begin = await service.beginCodeCell({ sessionId: 'session-1', workspaceCwd: root })
    await service.appendCodeCell({
      sessionId: 'session-1',
      workspaceCwd: root,
      cellId: begin.cellId,
      writeId: begin.writeId,
      delta: 'print("done")'
    })
    await service.finishCodeCell({
      sessionId: 'session-1',
      workspaceCwd: root,
      cellId: begin.cellId,
      writeId: begin.writeId
    })

    await expect(
      service.runCell({ sessionId: 'session-1', workspaceCwd: root, cellId: begin.cellId })
    ).rejects.toBe(updateError)

    expect(execute).toHaveBeenCalledOnce()
    const document = await repository.loadOrCreate({
      projectId: 'default-project',
      sessionId: 'session-1',
      lane: createRootNotebookLane('default-project', 'session-1', 'root-frame-session-1'),
      workspaceCwd: root
    })
    expect(document.runs).toHaveLength(1)
    expect(document.runs[0]).toMatchObject({
      runId: expect.stringMatching(/^notebook-run-/),
      status: 'running',
      script: 'print("done")'
    })
    await expect(service.state({ sessionId: 'session-1', workspaceCwd: root })).rejects.toBe(
      updateError
    )
  })

  it('persists a fail-closed default-runtime admission without dispatching or capturing evidence', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const defaultInterpreter = pythonBin(envPrefix(getRuntimeRoot(root), DEFAULT_PY_ENV))
    const execute = vi.fn(
      async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
        status: 'completed',
        stdout: '',
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: []
      })
    )
    const environmentStateTracker = verifiedPackageMutationTracker()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      notebookRuntimeSettings: {
        getSnapshot: async (language) => ({
          language,
          runtimeEnablement: {
            enabled: { [defaultInterpreter]: false },
            installAuthorized: {}
          },
          manualInterpreters: [],
          packageMirror: {}
        })
      },
      environmentStateTracker,
      executorFactory: () => ({ execute, shutdown: async () => ({ reaped: true }) })
    })

    const summary = await service.execute({
      sessionId: 'session-1',
      workspaceCwd: root,
      language: 'python',
      code: 'print(1)'
    })
    const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })

    expect(summary).toMatchObject({
      status: 'failed',
      environment: DEFAULT_PY_ENV,
      text: { traceback: expect.stringMatching(/No enabled python runtime/i) }
    })
    expect(state.runs).toHaveLength(1)
    expect(state.runs[0]).toMatchObject({
      runId: summary.runId,
      status: 'failed',
      environment: DEFAULT_PY_ENV
    })
    expect(execute).not.toHaveBeenCalled()
    expect(environmentStateTracker.prepareRun).not.toHaveBeenCalled()
    expect(environmentStateTracker.captureCompletedRun).not.toHaveBeenCalled()
    await expect(repository.findExisting('default-project', 'session-1')).resolves.toMatchObject({
      runs: [expect.objectContaining({ kernelDispatched: false })]
    })
  })

  it('rejects install.packages in an R cell before the managed kernel executes it', async () => {
    const root = await createStorageRoot()
    const execute = vi.fn(async () => ({
      status: 'completed' as const,
      stdout: '',
      stderr: '',
      traceback: '',
      cwdAfter: root,
      outputs: []
    }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      })
    })

    const summary = await service.execute({
      sessionId: 'session-1',
      workspaceCwd: root,
      language: 'r',
      code: 'install.packages("dplyr")'
    })

    expect(execute).not.toHaveBeenCalled()
    expect(summary).toMatchObject({ status: 'failed' })
    expect(summary.text.traceback).toMatch(/manage_packages/)
  })

  it('rejects Python venv creation in a data cell before the managed kernel executes it', async () => {
    const root = await createStorageRoot()
    const execute = vi.fn(async () => ({
      status: 'completed' as const,
      stdout: '',
      stderr: '',
      traceback: '',
      cwdAfter: root,
      outputs: []
    }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      })
    })

    const summary = await service.execute({
      sessionId: 'session-1',
      workspaceCwd: root,
      language: 'python',
      code: 'import venv\nvenv.create("analysis-env")'
    })

    expect(execute).not.toHaveBeenCalled()
    expect(summary).toMatchObject({ status: 'failed' })
    expect(summary.text.traceback).toMatch(/manage_packages/)
  })

  it('retains the exact Environment manifest publication failure reason', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentStateTracker: {
        prepareRun: vi.fn().mockResolvedValue({
          fingerprint: 'stable',
          inventoryRefreshed: false,
          warnings: []
        }),
        captureCompletedRun: vi
          .fn()
          .mockRejectedValue(new EnvironmentManifestPublicationError(new Error('disk full'))),
        inspectPackages: vi.fn(),
        markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
        refreshAfterPackageMutation: vi.fn().mockResolvedValue(undefined)
      },
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'completed',
          stdout: 'ok\n',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })

    await expect(
      service.execute({
        projectId: 'default-project',
        sessionId: 'session-1',
        workspaceCwd: '/workspace',
        code: 'print("ok")'
      })
    ).resolves.toMatchObject({
      status: 'completed',
      environmentCapture: {
        state: 'unavailable',
        reason: 'environment-manifest-publication-failed'
      }
    })
  })

  it('records terminal submissions in the shared run history', async () => {
    const root = await createStorageRoot()
    const kernelIdentity = {}
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'completed',
          stdout: `${request.code}\n`,
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        idleProcesses: () => [
          {
            identity: kernelIdentity,
            processKey: `python:${DEFAULT_PY_ENV}`,
            release: async () => true
          }
        ],
        shutdown: async () => ({ reaped: true })
      })
    })

    await service.execute({
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      code: '# Start the shared interpreter before terminal input.'
    })
    const summary = await service.execute({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      code: 'print(os.getcwd())',
      source: 'user',
      inputKind: 'terminal'
    })
    const state = await service.state({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace'
    })

    expect(summary).toMatchObject({
      source: 'user',
      inputKind: 'terminal',
      script: 'print(os.getcwd())'
    })
    expect(state.runs).toHaveLength(2)
    expect(state.runs[1]).toMatchObject({
      source: 'user',
      inputKind: 'terminal',
      script: 'print(os.getcwd())'
    })
    expect(state.runs[1]).not.toHaveProperty('artifacts')
  })

  it('announces agent notebook availability once while publishing notebook changes', async () => {
    const root = await createStorageRoot()
    const notifications: string[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      callbacks: {
        onNotebookAvailable: (event) => notifications.push(`available:${event.sessionId}`),
        onNotebookChanged: (event) =>
          notifications.push(
            `${event.codeAppendOnly ? 'append' : event.codeWriteOnly ? 'write' : 'changed'}:${event.sessionId}`
          )
      },
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'completed',
          stdout: 'ok\n',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })

    await service.beginCodeCell({
      projectId: 'default-project',
      sessionId: 'user-session',
      workspaceCwd: '/workspace',
      source: 'user'
    })

    expect(notifications).toEqual(['write:user-session'])

    const begin = await service.beginCodeCell({
      projectId: 'default-project',
      sessionId: 'agent-session',
      workspaceCwd: '/workspace'
    })
    await service.appendCodeCell({
      projectId: 'default-project',
      sessionId: 'agent-session',
      workspaceCwd: '/workspace',
      writeId: begin.writeId,
      cellId: begin.cellId,
      delta: "print('ok')"
    })
    await service.finishCodeCell({
      projectId: 'default-project',
      sessionId: 'agent-session',
      workspaceCwd: '/workspace',
      writeId: begin.writeId,
      cellId: begin.cellId
    })
    await service.runCell({
      projectId: 'default-project',
      sessionId: 'agent-session',
      workspaceCwd: '/workspace',
      cellId: begin.cellId
    })

    expect(notifications).toEqual([
      'write:user-session',
      'available:agent-session',
      'write:agent-session',
      'append:agent-session',
      'write:agent-session',
      'changed:agent-session',
      'changed:agent-session',
      'changed:agent-session'
    ])
  })

  it('keeps agent notebook availability process-scoped across session shutdown', async () => {
    const root = await createStorageRoot()
    const availableSessions: string[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      callbacks: {
        onNotebookAvailable: (event) => availableSessions.push(event.sessionId)
      },
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'completed',
          stdout: request.code,
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })

    for (const code of ['before-shutdown', 'after-shutdown']) {
      if (availableSessions.length > 0) {
        await service.shutdown({ sessionId: 'session-1', workspaceCwd: root })
      }
      await service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code,
        language: 'python'
      })
    }

    expect(availableSessions).toEqual(['session-1'])
  })

  it('resumes execution and retries the original owner after a shutdown error', async () => {
    const root = await createStorageRoot()
    const shutdownError = new Error('kernel teardown failed')
    const originalShutdown = vi
      .fn(async () => ({ reaped: true }))
      .mockRejectedValueOnce(shutdownError)
    const replacementShutdown = vi.fn(async () => ({ reaped: true }))
    const nextShutdown = vi.fn(() => replacementShutdown).mockReturnValueOnce(originalShutdown)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request) => ({
          status: 'completed',
          stdout: request.code,
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: nextShutdown()
      })
    })

    await service.execute({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'before-failed-shutdown',
      language: 'python'
    })

    await expect(service.shutdown({ sessionId: 'session-1', workspaceCwd: root })).rejects.toBe(
      shutdownError
    )
    await expect(
      service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'after-failed-shutdown',
        language: 'python'
      })
    ).resolves.toMatchObject({ status: 'completed', script: 'after-failed-shutdown' })
    await expect(
      service.shutdown({ sessionId: 'session-1', workspaceCwd: root })
    ).resolves.toMatchObject({ status: 'shutdown' })
    expect(originalShutdown).toHaveBeenCalledTimes(2)
    expect(replacementShutdown).toHaveBeenCalledOnce()
    await expect(
      service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'after-verified-cleanup',
        language: 'python'
      })
    ).resolves.toMatchObject({ status: 'completed' })
  })

  it.each(['lane', 'session', 'project'] as const)(
    'releases Shell admission and preserves deletion intent when scoped cleanup rejects (%s)',
    async (scope) => {
      const root = await createStorageRoot()
      const cleanupError = new Error('shell teardown failed')
      const shutdownExecutor = vi.fn(async () => ({ reaped: true }))
      const shutdownShell = vi
        .fn(async () => ({ reaped: true }))
        .mockRejectedValueOnce(cleanupError)
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => ({
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          shutdown: shutdownExecutor
        }),
        shellProcess: {
          execute: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
          shutdown: shutdownShell
        }
      })
      const request = { sessionId: 'session-1', workspaceCwd: root }

      try {
        await service.state(request)
        const shutdown =
          scope === 'lane'
            ? service.shutdown(request)
            : scope === 'session'
              ? service.shutdownSession(request.sessionId)
              : service.shutdownProject('default-project')
        await expect(shutdown).rejects.toBe(cleanupError)
        expect(shutdownExecutor).not.toHaveBeenCalled()

        if (scope === 'project') {
          await expect(service.state(request)).rejects.toThrow('Project is being deleted.')
          service.releaseProjectDeletion('default-project')
        }
        await expect(service.state(request)).resolves.toMatchObject({
          sessionId: request.sessionId
        })
        await expect(
          service.executeShell({ ...request, command: 'after-failed-shutdown' })
        ).resolves.toMatchObject({ exitCode: 0 })
      } finally {
        await service.dispose()
      }
    }
  )

  it('does not thread the mcp RPC connection into the data-cell execute request', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions.push(request)
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    service.setMcpRpcConnectionResolver(async () => ({
      endpoint: 'http://127.0.0.1:1/x',
      socketPath: '\\\\.\\pipe\\open-science-notebook',
      token: 'tok'
    }))

    await service.execute({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      code: "print('hi')"
    })

    // Data kernels (python/r) have no host.mcp; the RPC connection stays with the control-plane repl.
    expect(executions[0].mcpRpcEndpoint).toBeUndefined()
    expect(executions[0].mcpRpcSocketPath).toBeUndefined()
    expect(executions[0].mcpRpcToken).toBeUndefined()
  })

  it('routes executeControl to the repl kernel kind, threads the RPC connection, and records a repl run', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions.push(request)
          return {
            status: 'completed',
            stdout: 'from-repl\n',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: [{ type: 'stream', name: 'stdout', text: 'from-repl\n' }],
            truncated: true
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    service.setMcpRpcConnectionResolver(async () => ({
      endpoint: 'http://127.0.0.1:1/x',
      socketPath: '\\\\.\\pipe\\open-science-notebook',
      token: 'tok'
    }))

    const state0 = await service.state({ sessionId: 'session-1', workspaceCwd: root })

    const result = await service.executeControl({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'return 1'
    })

    // The control path targets the repl kernel, not a language-derived data kernel.
    expect(executions).toHaveLength(1)
    expect(executions[0].kind).toBe('repl')
    expect(executions[0].language).toBeUndefined()
    expect(executions[0]).not.toHaveProperty('registeredInputFiles')
    expect(executions[0]).toMatchObject({
      code: 'return 1',
      mcpRpcEndpoint: 'http://127.0.0.1:1/x',
      mcpRpcSocketPath: '\\\\.\\pipe\\open-science-notebook',
      mcpRpcToken: 'tok',
      workspaceCwd: root
    })

    // Mapped outputs are still returned inline for the agent (recording is a side effect; the
    // repl_execute contract to the agent is unchanged).
    expect(result).toMatchObject({
      status: 'completed',
      stdout: 'from-repl\n',
      truncated: true,
      outputs: [{ type: 'stream', name: 'stdout', text: 'from-repl\n' }]
    })

    // A control-plane run now creates a run-history record tagged with kernelKind 'repl'.
    const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(state.runs).toHaveLength(state0.runs.length + 1)
    expect(state.runs[state.runs.length - 1]).toMatchObject({
      kernelKind: 'repl',
      script: 'return 1',
      status: 'completed',
      source: 'agent'
    })
    const current: NotebookRunInputFile = {
      inputFileVersionId: 'current-version',
      sourceKind: 'upload-version',
      sourceFileId: 'current',
      sourceProjectId: 'default-project',
      sourceSessionId: 'session-1',
      filename: 'current.csv',
      sizeBytes: 10,
      checksum: 'a'.repeat(64),
      storageKey: 'current-key',
      association: 'turn-attached'
    }
    const historical = {
      ...current,
      inputFileVersionId: 'historical-version',
      sourceFileId: 'historical'
    }
    await service.executeControl({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'return 2',
      provenanceContext: {
        rootFrameId: 'root',
        agentFrameId: 'root',
        messageBranchId: 'branch',
        runtimeSegmentId: 'runtime',
        promptMessageId: 'prompt'
      },
      registeredInputFiles: [current],
      historicalInputCandidates: [historical]
    })
    expect(executions[1].registeredInputFiles).toEqual([
      expect.objectContaining({ inputFileVersionId: 'current-version' }),
      expect.objectContaining({ inputFileVersionId: 'historical-version' })
    ])
  })

  it('durably admits queued control executions while preserving the single REPL FIFO lane', async () => {
    const root = await createStorageRoot()
    const entered: string[] = []
    let releaseFirst: (() => void) | undefined
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let announceFirst: (() => void) | undefined
    const firstEntered = new Promise<void>((resolve) => {
      announceFirst = resolve
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          entered.push(request.code)
          if (request.code === 'first') {
            announceFirst?.()
            await firstBlocked
          }
          return {
            status: 'completed',
            stdout: request.code,
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    const first = service.executeControl({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'first'
    })
    await firstEntered
    const second = service.executeControl({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'second'
    })

    await vi.waitFor(async () => {
      expect(entered).toEqual(['first'])
      await expect(
        service.state({ sessionId: 'session-1', workspaceCwd: root })
      ).resolves.toMatchObject({
        runs: [
          expect.objectContaining({ kernelKind: 'repl', script: 'first', status: 'running' }),
          expect.objectContaining({ kernelKind: 'repl', script: 'second', status: 'queued' })
        ]
      })
    })

    releaseFirst?.()
    await expect(Promise.all([first, second])).resolves.toMatchObject([
      { stdout: 'first' },
      { stdout: 'second' }
    ])
    expect(entered).toEqual(['first', 'second'])
  })

  it('turns foreground Stop into durable cancellation before a queued REPL run dispatches', async () => {
    const root = await createStorageRoot()
    let releaseFirst: (() => void) | undefined
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let announceFirst: (() => void) | undefined
    const firstEntered = new Promise<void>((resolve) => {
      announceFirst = resolve
    })
    const execute = vi.fn(
      async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => {
        announceFirst?.()
        await firstBlocked
        return {
          status: 'completed',
          stdout: request.code,
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }
      }
    )
    const repository = new NotebookRunRepository(root)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: () => ({ execute, shutdown: async () => ({ reaped: true }) })
    })

    const first = service.executeControl({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'first'
    })
    await firstEntered
    const stop = new AbortController()
    const second = service.executeControl(
      { sessionId: 'session-1', workspaceCwd: root, code: 'second' },
      stop.signal
    )
    await vi.waitFor(async () => {
      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.runs.at(-1)).toMatchObject({ script: 'second', status: 'queued' })
    })

    stop.abort(new Error('Stop requested'))
    await expect(second).resolves.toMatchObject({
      status: 'cancelled',
      stderr: 'Stop requested'
    })
    expect(execute).toHaveBeenCalledOnce()
    const document = await repository.findExisting('default-project', 'session-1')
    expect(document?.runs.at(-1)).toMatchObject({
      script: 'second',
      status: 'cancelled',
      kernelDispatched: false
    })

    releaseFirst?.()
    await first
  })

  it('does not admit or dispatch REPL work when foreground Stop precedes durable admission', async () => {
    const root = await createStorageRoot()
    const execute = vi.fn()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({ execute, shutdown: async () => ({ reaped: true }) })
    })
    const stop = new AbortController()
    stop.abort(new Error('Stop before admission'))

    await expect(
      service.executeControl(
        { sessionId: 'session-1', workspaceCwd: root, code: 'return 1' },
        stop.signal
      )
    ).rejects.toThrow('Stop before admission')
    expect(execute).not.toHaveBeenCalled()
    await expect(
      service.state({ sessionId: 'session-1', workspaceCwd: root })
    ).resolves.toMatchObject({ runs: [] })
  })

  it('waits for a running REPL Stop outcome and durably reports namespace impact', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    let announceDispatch: (() => void) | undefined
    const dispatched = new Promise<void>((resolve) => {
      announceDispatch = resolve
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: () => ({
        execute: (request) =>
          new Promise<NotebookExecutionResult>((resolve) => {
            announceDispatch?.()
            request.signal?.addEventListener(
              'abort',
              () =>
                resolve({
                  status: 'cancelled',
                  kernelDispatched: true,
                  stdout: '',
                  stderr: 'REPL stopped; the persistent namespace was terminated.',
                  traceback: '',
                  cwdAfter: request.cwd,
                  outputs: []
                }),
              { once: true }
            )
          }),
        shutdown: async () => ({ reaped: true })
      })
    })
    const stop = new AbortController()
    const execution = service.executeControl(
      { sessionId: 'session-1', workspaceCwd: root, code: 'await longOperation()' },
      stop.signal
    )
    await dispatched

    stop.abort(new Error('Stop requested'))
    await expect(execution).resolves.toMatchObject({
      status: 'cancelled',
      stderr: 'REPL stopped; the persistent namespace was terminated.'
    })
    const document = await repository.findExisting('default-project', 'session-1')
    expect(document?.runs.at(-1)).toMatchObject({
      status: 'cancelled',
      kernelDispatched: true,
      text: { stderr: 'REPL stopped; the persistent namespace was terminated.' }
    })
  })

  it.each([false, true])(
    'applies Stop after REPL completion only to staged image analysis (%s)',
    async (staged) => {
      const root = await createStorageRoot()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        executorFactory: () => ({
          execute: async (request) => ({
            status: 'completed',
            stdout: 'completed REPL result',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          shutdown: async () => ({ reaped: true })
        })
      })
      const analyzing = createDeferred<void>()
      const completeControlInvocation = vi.fn(async () => {
        await analyzing.promise
        return staged ? [{ evidence: 'late image evidence' }] : []
      })
      const discardControlInvocation = vi.fn()
      service.setMcpRpcConnectionResolver(async () => ({
        endpoint: 'http://127.0.0.1:1/x',
        token: 'session-token',
        completeControlInvocation,
        discardControlInvocation
      }))
      const stop = new AbortController()
      const execution = service.executeControl(
        { sessionId: 'session-1', workspaceCwd: root, code: 'return 1' },
        stop.signal
      )
      await vi.waitFor(() => expect(completeControlInvocation).toHaveBeenCalledOnce())
      expect(completeControlInvocation).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(AbortSignal)
      )
      stop.abort(new Error('Stopped after REPL completion'))
      analyzing.resolve()
      if (staged) {
        await expect(execution).rejects.toThrow('Stopped after REPL completion')
        expect(discardControlInvocation).toHaveBeenCalledOnce()
      } else {
        await expect(execution).resolves.toMatchObject({
          status: 'completed',
          stdout: 'completed REPL result',
          stderr: ''
        })
        expect(discardControlInvocation).not.toHaveBeenCalled()
      }
    }
  )

  it.each([19, 8_000, 30_000])(
    'preserves completed REPL output and safe MCP diagnostics with %s stderr characters when image evidence fails',
    async (stderrLength) => {
      const root = await createStorageRoot()
      const privateImage = Buffer.from('private staged image').toString('base64')
      const privateError = `provider failed with ${privateImage} and credential secret-token`
      const outputs = [{ type: 'stream' as const, name: 'stdout' as const, text: 'computed 42\n' }]
      const stderr = 'existing diagnostic'.padEnd(stderrLength, '!')
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        executorFactory: () => ({
          execute: async (request) => ({
            status: 'completed',
            stdout: 'computed 42\n',
            stderr,
            traceback: '',
            cwdAfter: request.cwd,
            outputs
          }),
          shutdown: async () => ({ reaped: true })
        })
      })
      const discardControlInvocation = vi.fn()
      service.setMcpRpcConnectionResolver(async () => ({
        endpoint: 'http://127.0.0.1:1/x',
        token: 'session-token',
        completeControlInvocation: async () => {
          throw new HostViewImageError('could not prepare image evidence.', new Error(privateError))
        },
        discardControlInvocation
      }))
      const request = { sessionId: 'session-1', workspaceCwd: root, code: 'return 42' }

      const result = await service.executeControl(request)

      expect(result).toMatchObject({
        status: 'completed',
        stdout: 'computed 42\n',
        stderr,
        viewImageError: 'evidence-unavailable',
        traceback: '',
        outputs
      })
      expect(result).not.toHaveProperty('viewImages')
      const content = buildNotebookToolContent(result, {
        includeViewImages: true,
        mapResult: compactNotebookExecutionResult,
        resultLimitChars: 24_000
      })
      expect(content).toEqual([
        { type: 'text', text: expect.stringContaining('computed 42') },
        { type: 'text', text: 'host.viewImage could not prepare image evidence.' }
      ])
      expect((content[0] as { text: string }).text).toContain('existing diagnostic')
      expect(discardControlInvocation).toHaveBeenCalledOnce()
      const serializedResult = JSON.stringify(result)
      for (const secret of [
        privateImage,
        privateError,
        'secret-token',
        'cause',
        'HostViewImageError'
      ]) {
        expect(serializedResult).not.toContain(secret)
      }
      await expect(service.state(request)).resolves.toMatchObject({
        runs: [
          expect.objectContaining({
            status: 'completed',
            text: expect.objectContaining({ stdout: 'computed 42\n', stderr }),
            outputs
          })
        ]
      })
    }
  )

  it('returns the canonical foreground REPL result when a submission identity is retried', async () => {
    const root = await createStorageRoot()
    const execute = vi.fn(
      async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
        status: 'completed',
        stdout: 'stable result',
        kernelDispatched: true,
        executionStarted: true,
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: []
      })
    )
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      })
    })
    const completeControlInvocation = vi.fn(async () => [
      { data: Buffer.from('stable image').toString('base64'), mimeType: 'image/png' as const }
    ])
    service.setMcpRpcConnectionResolver(async () => ({
      endpoint: 'http://127.0.0.1:1/x',
      token: 'session-token',
      completeControlInvocation,
      discardControlInvocation: vi.fn()
    }))
    const request = {
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'return globalThis.answer',
      executionInvocationId: 'control-submission-1'
    }

    const first = await service.executeControl(request)
    const retry = await service.executeControl(request)

    const expected = {
      runId: (await service.state(request)).runs[0].runId,
      executionInvocationId: request.executionInvocationId,
      status: 'completed',
      stdout: 'stable result',
      kernelDispatched: true,
      executionStarted: true,
      viewImages: [{ data: Buffer.from('stable image').toString('base64'), mimeType: 'image/png' }]
    }
    expect(first).toMatchObject(expected)
    expect(retry).toMatchObject(expected)
    expect(execute).toHaveBeenCalledOnce()
    expect(completeControlInvocation).toHaveBeenCalledOnce()
    await expect(service.state(request)).resolves.toMatchObject({
      runs: [expect.objectContaining({ kernelKind: 'repl', status: 'completed' })]
    })
  })

  it('rejects reuse of a foreground REPL submission identity for different work', async () => {
    const root = await createStorageRoot()
    const execute = vi.fn(
      async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
        status: 'completed',
        stdout: request.code,
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: []
      })
    )
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      })
    })
    const request = {
      sessionId: 'session-1',
      workspaceCwd: root,
      executionInvocationId: 'control-submission-1'
    }

    await service.executeControl({ ...request, code: 'return 1' })
    await expect(service.executeControl({ ...request, code: 'return 2' })).rejects.toThrow(
      'NOTEBOOK_RUN_SUBMISSION_CONFLICT'
    )
    expect(execute).toHaveBeenCalledOnce()
  })

  it('does not dispatch the REPL when durable queued admission fails', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    vi.spyOn(repository, 'appendOrGetRun').mockRejectedValue(new Error('REPL admission failed'))
    const execute = vi.fn()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      })
    })

    await expect(
      service.executeControl({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'return 1',
        executionInvocationId: 'control-admission-failure'
      })
    ).rejects.toThrow('REPL admission failed')
    expect(execute).not.toHaveBeenCalled()
  })

  it('intercepts an approved control completion before repl_execute can return it to the old prompt', async () => {
    const root = await createStorageRoot()
    const calls: string[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: 'after switch\n',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    const continuationContexts: unknown[] = []
    const coordinator = new CompletionGateCoordinator({
      stopOldPrompt: async () => {
        calls.push('stop-old-prompt')
      },
      waitForOwnershipRelease: async () => {
        calls.push('ownership-released')
      },
      reconfigure: async () => {
        calls.push('reconfigure')
      },
      continueAsApproved: async (_handoff, _context, continuationContext) => {
        calls.push('continue-approved')
        continuationContexts.push(continuationContext)
      },
      reportHandoffFailure: async () => undefined
    })
    const deliverToOldPrompt = vi.fn(async () => undefined)
    const now = vi.spyOn(Date, 'now').mockReturnValue(1)
    coordinator.arm(
      {
        sessionId: 'session-1',
        turnId: 'notebook-run-1-1',
        controlInvocationGeneration: 1,
        toolInvocationId: 'notebook-run-1-1'
      },
      'Approved Specialist'
    )

    service.setControlCompletionInterceptor(
      createCompletionGatedControlToolInterceptor(coordinator, deliverToOldPrompt)
    )

    await expect(
      service.executeControl({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'await host.agents.switch({ specialist: "Approved Specialist" })',
        provenanceContext: {
          rootFrameId: 'root-1',
          agentFrameId: 'agent-1',
          messageBranchId: 'branch-1',
          runtimeSegmentId: 'runtime-1',
          promptMessageId: 'prompt-1'
        },
        registeredInputFiles: [
          {
            inputFileVersionId: 'upload-version-1',
            sourceKind: 'upload-version',
            sourceFileId: 'upload-1',
            sourceProjectId: 'project-1',
            sourceSessionId: 'session-1',
            filename: 'sample.csv',
            sizeBytes: 10,
            checksum: 'sha256:upload',
            storageKey: 'upload-key',
            association: 'turn-attached'
          },
          {
            inputFileVersionId: 'artifact-version-1',
            sourceKind: 'artifact-version',
            sourceFileId: 'artifact-1',
            sourceProjectId: 'project-1',
            sourceSessionId: 'session-1',
            filename: 'prior.csv',
            sizeBytes: 20,
            checksum: 'sha256:artifact',
            storageKey: 'artifact-key',
            association: 'turn-attached'
          }
        ]
      })
    ).rejects.toThrow('captured for specialist handoff')

    expect(deliverToOldPrompt).not.toHaveBeenCalled()
    expect(calls).toEqual([
      'stop-old-prompt',
      'ownership-released',
      'reconfigure',
      'continue-approved'
    ])
    expect(continuationContexts).toEqual([
      expect.objectContaining({
        originatingTurnId: 'prompt-1',
        originatingUserMessageId: 'prompt-1',
        attachmentIds: ['upload-1'],
        artifactIds: ['artifact-1']
      })
    ])
    now.mockRestore()
  })

  it('releases the control queue before an approved continuation re-enters executeControl', async () => {
    const root = await createStorageRoot()
    const executedCodes: string[] = []
    const calls: string[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executedCodes.push(request.code)
          return {
            status: 'completed',
            stdout: request.code,
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const coordinator = new CompletionGateCoordinator({
      stopOldPrompt: async () => undefined,
      waitForOwnershipRelease: async () => undefined,
      reconfigure: async () => undefined,
      continueAsApproved: async () => {
        const continuation = await service.executeControl({
          sessionId: 'session-1',
          workspaceCwd: root,
          code: 'approved continuation'
        })
        calls.push(continuation.stdout)
      },
      reportHandoffFailure: async () => undefined
    })
    const now = vi.spyOn(Date, 'now').mockReturnValue(2)
    coordinator.arm(
      {
        sessionId: 'session-1',
        turnId: 'notebook-run-2-1',
        controlInvocationGeneration: 1,
        toolInvocationId: 'notebook-run-2-1'
      },
      'Approved Specialist'
    )
    service.setControlCompletionInterceptor(
      createCompletionGatedControlToolInterceptor(coordinator, async () => undefined)
    )

    await expect(
      service.executeControl({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'outer control tool'
      })
    ).rejects.toThrow('captured for specialist handoff')

    expect(executedCodes).toEqual(['outer control tool', 'approved continuation'])
    expect(calls).toEqual(['approved continuation'])
    now.mockRestore()
  })

  it('binds each executeControl generation to the cached session capability and releases both lifetimes', async () => {
    const root = await createStorageRoot()
    const projectWorkspace = join(root, 'project-workspace')
    await mkdir(projectWorkspace, { recursive: true })
    const executions: NotebookExecutionRequest[] = []
    const release = vi.fn()
    const releaseInvocation = vi.fn()
    const completeControlInvocation = vi.fn(async () => [
      { data: Buffer.from('image').toString('base64'), mimeType: 'image/png' as const }
    ])
    const discardControlInvocation = vi.fn()
    const beginControlInvocation = vi.fn(() => releaseInvocation)
    const resolveConnection = vi.fn(async (binding: { sessionId: string; projectId: string }) => ({
      endpoint: 'http://127.0.0.1:1/x',
      token: 'session-token',
      beginControlInvocation,
      completeControlInvocation,
      discardControlInvocation,
      release,
      binding
    }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions.push(request)
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    service.setMcpRpcConnectionResolver(resolveConnection)

    const now = vi.spyOn(Date, 'now').mockReturnValue(42)
    try {
      for (const code of ['return 1', 'return 2']) {
        await expect(
          service.executeControl({
            projectId: 'default-project',
            sessionId: 'session-1',
            workspaceCwd: projectWorkspace,
            code
          })
        ).resolves.toMatchObject({
          viewImages: [{ data: Buffer.from('image').toString('base64'), mimeType: 'image/png' }]
        })
      }
    } finally {
      now.mockRestore()
    }

    expect(resolveConnection).toHaveBeenCalledOnce()
    expect(resolveConnection).toHaveBeenCalledWith({
      sessionId: 'session-1',
      projectId: 'default-project',
      agentFrameId: 'root-frame-session-1',
      executionCwd: join(root, 'notebooks', 'default-project', 'session-1', 'data')
    })
    expect(executions.map((request) => request.mcpRpcToken)).toEqual([
      'session-token',
      'session-token'
    ])
    expect(beginControlInvocation).toHaveBeenNthCalledWith(
      1,
      {
        rootExecutionId: undefined,
        turnId: 'notebook-run-42-1',
        controlInvocationGeneration: 1,
        toolInvocationId: 'notebook-run-42-1',
        executionMode: 'foreground',
        attachmentIds: [],
        artifactIds: []
      },
      undefined,
      undefined,
      expect.any(Function)
    )
    expect(beginControlInvocation).toHaveBeenNthCalledWith(
      2,
      {
        rootExecutionId: undefined,
        turnId: 'notebook-run-42-2',
        controlInvocationGeneration: 2,
        toolInvocationId: 'notebook-run-42-2',
        executionMode: 'foreground',
        attachmentIds: [],
        artifactIds: []
      },
      undefined,
      undefined,
      expect.any(Function)
    )
    expect(releaseInvocation).toHaveBeenCalledTimes(2)
    expect(completeControlInvocation).toHaveBeenCalledTimes(2)
    expect(discardControlInvocation).not.toHaveBeenCalled()
    const persistedRun = await readFile(
      join(root, 'notebooks', 'default-project', 'session-1', 'run.json'),
      'utf8'
    )
    expect(persistedRun).not.toContain(Buffer.from('image').toString('base64'))
    expect(persistedRun).not.toContain('viewImages')

    await service.shutdown({ sessionId: 'session-1', workspaceCwd: projectWorkspace })
    expect(release).toHaveBeenCalledOnce()
  })

  it('holds the background REPL capability and Agent Frame invocation through terminalization without entering the completion gate', async () => {
    const root = await createStorageRoot()
    const dispatched = createDeferred<void>()
    const releaseExecution = createDeferred<void>()
    const releaseInvocation = vi.fn()
    const beginControlInvocation = vi.fn(() => releaseInvocation)
    const completeControlInvocation = vi.fn(async () => [])
    const completionInterceptor = vi.fn()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      backgroundExecutionEnabled: true,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          dispatched.resolve()
          await releaseExecution.promise
          return {
            status: 'completed',
            stdout: 'done',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    service.setMcpRpcConnectionResolver(async () => ({
      endpoint: 'http://127.0.0.1:1/x',
      token: 'control-token',
      beginControlInvocation,
      completeControlInvocation
    }))
    service.setControlCompletionInterceptor({ intercept: completionInterceptor })
    const provenanceContext = {
      rootFrameId: 'frame-root',
      agentFrameId: 'frame-child',
      messageBranchId: 'branch-child',
      runtimeSegmentId: 'segment-child',
      promptMessageId: 'prompt-child'
    }

    const receipt = await service.executeControlBackground({
      sessionId: 'session-repl-lease',
      workspaceCwd: root,
      code: 'await safeHostCall()',
      background: true,
      executionInvocationId: 'submission-repl-lease',
      provenanceContext
    })
    await dispatched.promise

    expect(beginControlInvocation).toHaveBeenCalledWith(
      {
        rootExecutionId: undefined,
        turnId: receipt.runId,
        controlInvocationGeneration: expect.any(Number),
        toolInvocationId: receipt.runId,
        executionMode: 'background',
        originatingTurnId: 'prompt-child',
        originatingUserMessageId: 'prompt-child',
        attachmentIds: [],
        artifactIds: []
      },
      undefined,
      undefined,
      expect.any(Function)
    )
    expect(releaseInvocation).not.toHaveBeenCalled()
    expect(completionInterceptor).not.toHaveBeenCalled()

    releaseExecution.resolve()
    await service.waitForBackgroundRun(receipt.runId)
    expect(releaseInvocation).toHaveBeenCalledOnce()
    expect(completeControlInvocation).toHaveBeenCalledWith(receipt.runId, expect.any(AbortSignal))
    await expect(
      service.getBackgroundRun({
        sessionId: 'session-repl-lease',
        workspaceCwd: root,
        runId: receipt.runId,
        agentFrameId: 'frame-child'
      })
    ).resolves.toMatchObject({ run: { agentFrameId: 'frame-child', status: 'completed' } })
  })

  it('discards transient images on failed execution and captured completion', async () => {
    const root = await createStorageRoot()
    const completeControlInvocation = vi.fn(async () => [
      { data: Buffer.from('image').toString('base64'), mimeType: 'image/png' as const }
    ])
    const discardControlInvocation = vi.fn()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: request.code === 'fail' ? 'failed' : 'completed',
          stdout: '',
          stderr: request.code === 'fail' ? 'failed' : '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    service.setMcpRpcConnectionResolver(async () => ({
      endpoint: 'http://127.0.0.1:1/x',
      token: 'session-token',
      beginControlInvocation: () => vi.fn<() => void>(),
      completeControlInvocation,
      discardControlInvocation
    }))

    await expect(
      service.executeControl({ sessionId: 'session-1', workspaceCwd: root, code: 'fail' })
    ).resolves.not.toHaveProperty('viewImages')
    expect(completeControlInvocation).not.toHaveBeenCalled()
    expect(discardControlInvocation).toHaveBeenCalledTimes(1)

    service.setControlCompletionInterceptor({
      intercept: async ({ execute }) => {
        await execute()
        return { kind: 'captured' as const }
      }
    })
    await expect(
      service.executeControl({ sessionId: 'session-1', workspaceCwd: root, code: 'complete' })
    ).rejects.toThrow(/captured for specialist handoff/u)
    expect(completeControlInvocation).not.toHaveBeenCalled()
    expect(discardControlInvocation).toHaveBeenCalledTimes(2)
  })

  it('binds a suppressed continuation to its durable authorization origin', async () => {
    const root = await createStorageRoot()
    const beginControlInvocation = vi.fn(() => vi.fn())
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    service.setMcpRpcConnectionResolver(async () => ({
      endpoint: 'http://127.0.0.1:1/x',
      token: 'session-token',
      beginControlInvocation
    }))

    await service.executeControl({
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'return 1',
      provenanceContext: {
        rootFrameId: 'root-frame-session-1',
        agentFrameId: 'root-frame-session-1',
        messageBranchId: 'root-branch',
        runtimeSegmentId: 'delegated-message-1',
        promptMessageId: 'synthetic-message-prompt',
        originMessageId: 'durable-root-message'
      }
    })

    expect(beginControlInvocation).toHaveBeenCalledWith(
      expect.objectContaining({
        originatingTurnId: 'synthetic-message-prompt',
        originatingUserMessageId: 'durable-root-message'
      }),
      undefined,
      undefined,
      expect.any(Function)
    )
  })

  it('binds a delegated control connection to the current Attempt and rotates it on restart', async () => {
    const root = await createStorageRoot()
    const releaseFirst = vi.fn()
    const releaseSecond = vi.fn()
    const resolveConnection = vi.fn(
      async (binding: {
        sessionId: string
        projectId: string
        agentFrameId: string
        attemptId?: string
      }) => ({
        endpoint: 'http://127.0.0.1:1/x',
        token: `${binding.attemptId}-token`,
        release: binding.attemptId === 'attempt-1' ? releaseFirst : releaseSecond
      })
    )
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: request.mcpRpcToken ?? '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    service.setMcpRpcConnectionResolver(resolveConnection)
    const request = (attemptId: string): Parameters<typeof service.executeControl>[0] =>
      ({
        projectId: 'project-1',
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'return 1',
        delegatedWorkAttemptId: attemptId,
        provenanceContext: {
          rootFrameId: 'root-frame-session-1',
          agentFrameId: 'child-frame',
          messageBranchId: 'child-branch',
          runtimeSegmentId: `runtime-${attemptId}`,
          promptMessageId: `prompt-${attemptId}`
        }
      }) as Parameters<typeof service.executeControl>[0]

    await expect(service.executeControl(request('attempt-1'))).resolves.toMatchObject({
      stdout: 'attempt-1-token'
    })
    await service.shutdown(request('attempt-1'))
    await expect(service.executeControl(request('attempt-2'))).resolves.toMatchObject({
      stdout: 'attempt-2-token'
    })

    expect(resolveConnection).toHaveBeenNthCalledWith(1, {
      sessionId: 'session-1',
      projectId: 'project-1',
      agentFrameId: 'child-frame',
      attemptId: 'attempt-1',
      executionCwd: join(
        root,
        'notebooks',
        'project-1',
        'session-1',
        'frames',
        'child-frame',
        'data'
      )
    })
    expect(resolveConnection).toHaveBeenNthCalledWith(2, {
      sessionId: 'session-1',
      projectId: 'project-1',
      agentFrameId: 'child-frame',
      attemptId: 'attempt-2',
      executionCwd: join(
        root,
        'notebooks',
        'project-1',
        'session-1',
        'frames',
        'child-frame',
        'data'
      )
    })
    expect(releaseFirst).toHaveBeenCalledOnce()
    expect(releaseSecond).not.toHaveBeenCalled()
  })

  it('keeps control connections and cleanup isolated between runtime sessions', async () => {
    const root = await createStorageRoot()
    const releases = new Map([
      ['session-1', vi.fn()],
      ['session-2', vi.fn()]
    ])
    const resolveConnection = vi.fn(
      async ({ sessionId }: { sessionId: string; projectId: string }) => ({
        endpoint: 'http://127.0.0.1:1/x',
        token: `${sessionId}-token`,
        release: releases.get(sessionId)
      })
    )
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: (sessionId) => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: `${sessionId}:${request.mcpRpcToken}`,
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    service.setMcpRpcConnectionResolver(resolveConnection)

    const [first, second] = await Promise.all(
      ['session-1', 'session-2'].map((sessionId) =>
        service.executeControl({ sessionId, workspaceCwd: root, code: 'return 1' })
      )
    )

    expect([first.stdout, second.stdout]).toEqual([
      'session-1:session-1-token',
      'session-2:session-2-token'
    ])

    await service.shutdown({ sessionId: 'session-1', workspaceCwd: root })
    expect(releases.get('session-1')).toHaveBeenCalledOnce()
    expect(releases.get('session-2')).not.toHaveBeenCalled()

    await expect(
      service.executeControl({ sessionId: 'session-2', workspaceCwd: root, code: 'return 2' })
    ).resolves.toMatchObject({ stdout: 'session-2:session-2-token' })
    expect(
      resolveConnection.mock.calls.filter(([binding]) => binding.sessionId === 'session-2')
    ).toHaveLength(1)

    await service.shutdownAll()
    expect(releases.get('session-2')).toHaveBeenCalledOnce()
  })

  it('rejects a dynamically executed package installer in the control REPL before dispatch', async () => {
    const root = await createStorageRoot()
    const execute = vi.fn()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      })
    })

    const result = await service.executeControl({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: `require('node:child_process').exec('pip install pandas')`
    })

    expect(result.status).toBe('failed')
    expect(result.traceback).toMatch(/manage_packages/)
    expect(execute).not.toHaveBeenCalled()
    const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(state.runs.at(-1)).toMatchObject({ kernelKind: 'repl', status: 'failed' })
    expect(state.kernelStatus).toBe('idle')
  })

  it('threads the session id and project name into the repl execute request for host.compute grants', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'my-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions.push(request)
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    await service.executeControl({
      projectId: 'my-project',
      sessionId: 'session-9',
      workspaceCwd: root,
      code: 'return 1'
    })

    // The control path threads session/project identity so the repl kernel can carry it into
    // host.compute call_command payloads (grant-scope approval memory: This conversation / This project).
    expect(executions).toHaveLength(1)
    expect(executions[0].kind).toBe('repl')
    expect(executions[0].sessionId).toBe('session-9')
    expect(executions[0].projectId).toBe('my-project')
  })

  it('records a failed repl run when the executor throws', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (): Promise<NotebookExecutionResult> => {
          throw new Error('repl kernel exploded')
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    const result = await service.executeControl({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'throw new Error("boom")'
    })

    expect(result.status).toBe('failed')

    const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(state.runs).toHaveLength(1)
    expect(state.runs[0]).toMatchObject({
      kernelKind: 'repl',
      status: 'failed'
    })
  })

  it('forwards repl working files and file evidence into the recorded run', async () => {
    const root = await createStorageRoot()
    const writtenFile = {
      path: join(root, 'notebooks', 'default-project', 'session-1', 'handoff', 'data.json'),
      relativePath: 'handoff/data.json',
      kind: 'other' as const
    }
    const fileEvidence = {
      schemaVersion: 1 as const,
      activityKind: 'notebook-run' as const,
      state: 'partial' as const,
      evidenceId: 'execution-file-evidence-runtime-service',
      checksum: 'a'.repeat(64),
      storageKey: 'execution-file-evidence/runtime-service/evidence.json',
      scientificOutputCount: 1,
      initialViewState: 'complete' as const,
      managedRootsFinalState: 'partial' as const,
      scientificOutputAnalysis: 'partial' as const,
      fileReads: 'unavailable' as const,
      externalPaths: 'unavailable' as const,
      writerAttribution: 'unavailable' as const,
      reasonCodes: ['file-reads-not-observed' as const]
    }
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: [],
            workingFiles: [writtenFile],
            fileEvidence: { ...fileEvidence, activityId: request.runId }
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    const result = await service.executeControl({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'writeHandoffFile()'
    })

    expect(result.workingFiles).toMatchObject([{ relativePath: 'handoff/data.json' }])
    expect(result.fileEvidence).toMatchObject(fileEvidence)
    expect(result.fileEvidence?.activityId).toEqual(expect.any(String))

    const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(state.runs[0].workingFiles).toMatchObject([{ relativePath: 'handoff/data.json' }])
    expect(state.runs[0].fileEvidence).toEqual(result.fileEvidence)
  })

  describe('executeShell', () => {
    const restoreWindowsRuntimeMocks: Array<() => void> = []
    afterEach(() => {
      for (const restore of restoreWindowsRuntimeMocks.splice(0)) restore()
    })

    const mockWindowsShellRuntime = (): void => {
      // These policy/admission tests inject the Shell process. Keep the Windows launch adapter
      // independent of the host's files and path format; native isolation has its own suite.
      const resolve = vi
        .spyOn(windowsNotebookRuntime, 'resolveWindowsNotebookRuntime')
        .mockReturnValue({
          root: 'C:\\fixture-runtime',
          node: 'C:\\fixture-runtime\\node\\node.exe',
          powershell: 'C:\\fixture-runtime\\powershell\\pwsh.exe'
        })
      const resolveNode = vi
        .spyOn(windowsNotebookRuntime, 'resolveWindowsNotebookNodeRuntime')
        .mockReturnValue({
          root: 'C:\\fixture-runtime\\node',
          node: 'C:\\fixture-runtime\\node\\node.exe'
        })
      const environment = vi
        .spyOn(windowsNotebookRuntime, 'windowsNotebookRuntimeEnvironment')
        .mockImplementation((environment) => ({ ...environment }))
      restoreWindowsRuntimeMocks.push(() => {
        environment.mockRestore()
        resolveNode.mockRestore()
        resolve.mockRestore()
      })
    }

    const createShellService = (root: string): NotebookRuntimeService => {
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        // Unit tests already run inside the host's process sandbox on macOS. Select the portable
        // semantic-policy path here; managed-runtime-guard.test.ts verifies the Seatbelt wrapper.
        platform: process.platform === 'darwin' ? 'linux' : process.platform
      })
      liveShellServices.push(service)
      return service
    }

    it('runs a command in the session shell and captures stdout/exitCode', async () => {
      const root = await createStorageRoot()
      const service = createShellService(root)

      const now = vi.spyOn(Date, 'now').mockReturnValue(42)
      const result = await service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'echo hi'
      })
      now.mockRestore()

      expect(result.stdout).toContain('hi')
      expect(result.exitCode).toBe(0)

      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.runs).toHaveLength(1)
      expect(state.runs[0]).toMatchObject({
        runId: 'notebook-run-42-1',
        kernelKind: 'bash',
        script: 'echo hi',
        status: 'completed',
        source: 'agent'
      })
      expect(state.runs[0].text.stdout).toContain('hi')
    })

    it('keeps unattended Shell code review non-interactive through lifecycle signals', async () => {
      const root = await createStorageRoot()
      const execute = vi.fn<NotebookShellProcess['execute']>(async () => ({
        stdout: '',
        stderr: '',
        exitCode: 0
      }))
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: { execute },
        platform: 'linux',
        backgroundExecutionEnabled: true
      })
      liveShellServices.push(service)
      const approval = vi.fn(async (request) => request.permissionPrompts !== 'none')
      service.setExecutionApproval(approval)
      const request = markTrustedNotebookBindingPermissionPrompts(
        {
          sessionId: 'unattended-shell',
          workspaceCwd: root,
          command: 'rm -rf sentinel',
          executionInvocationId: 'scheduled-shell'
        },
        'none'
      )
      const receipt = await service.executeShellBackground(request)
      await expect(service.waitForBackgroundRun(receipt.runId)).rejects.toThrow('one-time approval')
      expect(approval).toHaveBeenCalledWith(expect.objectContaining({ permissionPrompts: 'none' }))
      expect(execute).not.toHaveBeenCalled()
      expect(
        (await service.getBackgroundRun({ ...request, runId: receipt.runId })).receipt.status
      ).toBe('interrupted')
    })

    it('returns a durable background Shell receipt before execution completes and exposes its result', async () => {
      const root = await createStorageRoot()
      const samplingBefore = resourceActivity.state.sampling
      const executionStarted = createDeferred<void>()
      const releaseExecution = createDeferred<void>()
      const execute = vi.fn<NotebookShellProcess['execute']>(async () => {
        executionStarted.resolve()
        await releaseExecution.promise
        return { stdout: 'finished\n', stderr: '', exitCode: 0 }
      })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: { execute },
        backgroundExecutionEnabled: true
      })
      const request = {
        sessionId: 'session-shell-background',
        workspaceCwd: root,
        command: 'long-running-shell',
        background: true,
        executionInvocationId: 'shell-background-submission'
      }

      const receipt = await service.executeShellBackground(request)
      expect(resourceActivity.state.sampling).toBe(true)
      expect(receipt).toMatchObject({
        executionType: 'shell-command',
        sessionId: request.sessionId,
        status: expect.stringMatching(/queued|running/),
        lifecycleScope: 'app-process',
        submissionIdentity: request.executionInvocationId
      })
      await executionStarted.promise
      await expect(
        service.getBackgroundRun({ ...request, runId: receipt.runId })
      ).resolves.toMatchObject({
        receipt: { runId: receipt.runId, executionType: 'shell-command' },
        run: { kernelKind: 'bash', status: 'running' }
      })

      releaseExecution.resolve()
      await service.waitForBackgroundRun(receipt.runId)
      // Other live Notebook trees may still own diagnostic observation. This run releases its
      // activity without claiming that the whole application has become idle.
      expect(resourceActivity.state.sampling).toBe(samplingBefore)
      await expect(
        service.getBackgroundRun({ ...request, submissionIdentity: request.executionInvocationId })
      ).resolves.toMatchObject({
        receipt: { runId: receipt.runId },
        run: { status: 'completed', exitCode: 0, text: { stdout: 'finished\n' } }
      })
      expect(execute).toHaveBeenCalledOnce()
    })

    it.each(['linux', 'win32'] as const)(
      'keeps background Shell Runs in bounded FIFO order and cancels a queued Run idempotently on %s',
      async (platform) => {
        if (platform === 'win32') mockWindowsShellRuntime()
        const root = await createStorageRoot()
        const entered: string[] = []
        const releaseFirst = createDeferred<void>()
        const firstStarted = createDeferred<void>()
        const execute = vi.fn<NotebookShellProcess['execute']>(async ({ command }) => {
          entered.push(command)
          if (command === 'first') {
            firstStarted.resolve()
            await releaseFirst.promise
          }
          return { stdout: command, stderr: '', exitCode: 0 }
        })
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot: root,
          dataRoot: root,
          projectId: 'default-project',
          repository: new NotebookRunRepository(root),
          shellProcess: { execute },
          shellConcurrencyLimit: 1,
          backgroundExecutionEnabled: true,
          platform
        })
        const scope = { sessionId: 'session-shell-fifo', workspaceCwd: root, background: true }
        const first = await service.executeShellBackground({
          ...scope,
          command: 'first',
          executionInvocationId: 'shell-first'
        })
        const secondRequest = {
          ...scope,
          command: 'second',
          executionInvocationId: 'shell-second'
        }
        const second = await service.executeShellBackground(secondRequest)

        await firstStarted.promise
        const state = await service.state(scope)
        expect(state.runs.find((run) => run.runId === first.runId)).toMatchObject({
          status: 'running',
          executionMode: 'background',
          shellConcurrency: { limit: 1, slot: 1 }
        })
        expect(state.runs.find((run) => run.runId === second.runId)).toMatchObject({
          status: 'queued',
          executionMode: 'background',
          shellConcurrency: { limit: 1 }
        })
        expect(entered).toEqual(['first'])

        const cancelled = await service.cancelBackgroundRun({
          ...secondRequest,
          runId: second.runId
        })
        expect(cancelled.run).toMatchObject({ status: 'cancelled', exitCode: null })
        await expect(
          service.cancelBackgroundRun({ ...secondRequest, runId: second.runId })
        ).resolves.toMatchObject({ run: { status: 'cancelled' } })
        expect(entered).toEqual(['first'])

        releaseFirst.resolve()
        await service.waitForBackgroundRun(first.runId)
        expect(entered).toEqual(['first'])
      }
    )

    it.each([
      { platform: 'linux', dispatchDelayMs: 0 },
      { platform: 'win32', dispatchDelayMs: 0 },
      { platform: 'linux', dispatchDelayMs: 1500 }
    ] as const)(
      'recovers a lost background Shell receipt and idempotently cancels running work on $platform after $dispatchDelayMs ms dispatch delay',
      async ({ platform, dispatchDelayMs }) => {
        if (platform === 'win32') mockWindowsShellRuntime()
        const root = await createStorageRoot()
        const executionStarted = createDeferred<void>()
        const dispatchAllowed = createDeferred<void>()
        const repository = new NotebookRunRepository(root)
        const transitionRun = repository.transitionRun.bind(repository)
        vi.spyOn(repository, 'transitionRun').mockImplementation(async (request) => {
          if (dispatchDelayMs && request.run.status === 'running') await dispatchAllowed.promise
          return transitionRun(request)
        })
        let executions = 0
        const execute = vi.fn<NotebookShellProcess['execute']>(
          (request) =>
            new Promise((resolve) => {
              executions += 1
              executionStarted.resolve()
              request.signal?.addEventListener(
                'abort',
                () =>
                  resolve({
                    stdout: 'side-effect-once',
                    stderr: 'Shell command was cancelled.',
                    exitCode: null,
                    cancelled: true
                  }),
                { once: true }
              )
            })
        )
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot: root,
          dataRoot: root,
          projectId: 'default-project',
          repository,
          shellProcess: { execute },
          backgroundExecutionEnabled: true,
          platform
        })
        const request = {
          sessionId: 'session-shell-response-loss',
          workspaceCwd: root,
          command: 'append-one-row',
          background: true,
          executionInvocationId: 'shell-response-loss-submission'
        }

        const first = await service.executeShellBackground(request)
        const recovered = await service.executeShellBackground(request)

        // Admission can precede dispatch by more than waitFor's one-second default.
        const releaseDispatch = setTimeout(() => dispatchAllowed.resolve(), dispatchDelayMs)
        try {
          expect(recovered.runId).toBe(first.runId)
          await executionStarted.promise
          expect(executions).toBe(1)
          await expect(
            service.cancelBackgroundRun({ ...request, runId: first.runId })
          ).resolves.toMatchObject({
            run: { status: 'cancelled', cancellationRequestedAt: expect.any(Number) }
          })
          await expect(
            service.cancelBackgroundRun({ ...request, runId: first.runId })
          ).resolves.toMatchObject({ run: { status: 'cancelled' } })
          expect(executions).toBe(1)
        } finally {
          clearTimeout(releaseDispatch)
          dispatchAllowed.resolve()
          await executionStarted.promise
          await service.cancelBackgroundRun({ ...request, runId: first.runId })
          await service.waitForBackgroundRun(first.runId)
        }
      }
    )

    it('still stops an explicitly cancelled background Shell when saving intent fails', async () => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const started = createDeferred<void>()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        backgroundExecutionEnabled: true,
        shellProcess: {
          execute: async (request) => {
            started.resolve()
            await new Promise<void>((resolve) =>
              request.signal?.addEventListener('abort', () => resolve(), { once: true })
            )
            return { stdout: '', stderr: 'cancelled', exitCode: null, cancelled: true }
          }
        }
      })
      const input = {
        sessionId: 'shell-cancel-write-failure',
        workspaceCwd: root,
        command: 'wait-for-cancel',
        background: true,
        executionInvocationId: 'cancel-write-failure'
      }
      const receipt = await service.executeShellBackground(input)
      await started.promise
      const write = vi
        .spyOn(repository, 'requestRunCancellation')
        .mockRejectedValueOnce(new Error('disk unavailable'))
      try {
        await expect(
          service.cancelBackgroundRun({ ...input, runId: receipt.runId })
        ).rejects.toThrow('Shell cancellation intent could not be persisted')
        await service.waitForBackgroundRun(receipt.runId)
        expect(
          (await service.getBackgroundRun({ ...input, runId: receipt.runId })).run.status
        ).toBe('cancelled')
      } finally {
        write.mockRestore()
        await service.dispose()
      }
    })

    it('keeps a background Shell Run retryable when its durable result is temporarily unreadable', async () => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        backgroundExecutionEnabled: true
      })
      vi.spyOn(repository, 'findRun').mockRejectedValueOnce(new Error('temporary read failure'))

      await expect(
        service.getBackgroundRun({
          sessionId: 'session-shell-unreadable',
          workspaceCwd: root,
          runId: 'shell-run-unreadable'
        })
      ).rejects.toMatchObject({
        detail: {
          code: 'BACKGROUND_RUN_RESULT_UNAVAILABLE',
          stage: 'query',
          retryable: true,
          runId: 'shell-run-unreadable'
        },
        message: expect.stringContaining('temporarily unavailable')
      })
    })

    it.each([
      ['linux' as const, 'nohup long-command >/tmp/out 2>&1 &', 'nohup'],
      ['linux' as const, 'long-command &', '&'],
      ['win32' as const, 'Start-Process long-command', 'Start-Process'],
      ['win32' as const, 'Start-Job { long-command }', 'Start-Job']
    ])('blocks unmanaged %s Shell detachment via %s', async (platform, command, mechanism) => {
      const root = await createStorageRoot()
      const execute = vi.fn<NotebookShellProcess['execute']>()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: { execute },
        platform
      })

      await expect(
        service.executeShell({ sessionId: 'session-detached', workspaceCwd: root, command })
      ).rejects.toMatchObject({
        detail: {
          code: 'UNMANAGED_SHELL_BACKGROUND_BLOCKED',
          stage: 'pre-admission',
          retryable: false,
          hint: expect.stringContaining('background:true')
        },
        message: expect.stringContaining(mechanism)
      })
      expect(execute).not.toHaveBeenCalled()
    })

    it('parks a background shell command on folder denial and preserves retry stdout', async () => {
      const root = await createStorageRoot()
      const path = '/Users/fixture/.config/fixture-cli/user-access-token.txt'
      const url = 'https://auth.example.com/authorize?token=fixture_key'
      const login = {
        authorization_pending: true,
        authorized: false,
        browser_opened: false,
        link_url: url
      }
      const execute = vi
        .fn<NotebookShellProcess['execute']>()
        .mockResolvedValueOnce({
          stdout: JSON.stringify({
            ok: false,
            message: `EPERM: operation not permitted, open '${path}'`
          }),
          stderr: `<sandbox_violations>\nOPEN_SCIENCE_FILESYSTEM_ACCESS_BLOCKED: ${path} Filesystem access failed; native permissions, read-only mounts, or the sandbox may be responsible.\n</sandbox_violations>`,
          exitCode: 0
        })
        .mockResolvedValue({
          stdout: JSON.stringify(login),
          stderr: '',
          exitCode: 0
        })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: { execute },
        platform: 'darwin',
        backgroundExecutionEnabled: true
      })
      liveShellServices.push(service)
      const approval = vi.fn(async () => 'approved' as const)
      service.setFolderAccessApproval(approval)
      const request = {
        sessionId: 'background-login',
        workspaceCwd: root,
        executionInvocationId: 'login',
        command: 'fixture-cli login --json 2>&1 | grep -v UNDICI'
      }
      const receipt = await service.executeShellBackground(request)
      await service.waitForBackgroundRun(receipt.runId)
      expect(approval).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ path, command: request.command })
      )
      expect(execute).toHaveBeenCalledTimes(2)
      expect(execute.mock.calls[1][0].command).toBe(request.command)
      const { run } = await service.getBackgroundRun({ ...request, runId: receipt.runId })
      expect(JSON.parse(run!.text.stdout)).toEqual(login)
    })

    it.each(['approve', 'deny', 'cancel', 'fail-again'] as const)(
      'parks filesystem failures and handles %s without an unapproved replay',
      async (decision) => {
        const root = await createStorageRoot()
        const configRoot = join(root, 'app')
        const dataRoot = join(root, 'data')
        await Promise.all([configRoot, dataRoot].map((dir) => mkdir(dir, { recursive: true })))
        const path = join(root, 'external', 'fixture-cli')
        const failure = {
          stdout: 'first-attempt\n',
          stderr: `EPERM: operation not permitted, mkdir '${path}'`,
          exitCode: 1
        }
        const execute = vi
          .fn<NotebookShellProcess['execute']>()
          .mockResolvedValueOnce(failure)
          .mockResolvedValue(
            decision === 'fail-again' ? failure : { stdout: 'token-saved', stderr: '', exitCode: 0 }
          )
        let granted = false
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot,
          dataRoot,
          projectId: 'default-project',
          repository: new NotebookRunRepository(dataRoot),
          shellProcess: { execute },
          platform: 'linux',
          getGrantedLocalRoots: async () =>
            granted ? [{ id: 'grant', name: 'fixture-cli', path, access: 'rw' }] : []
        })
        liveShellServices.push(service)
        const waiting = Promise.withResolvers<void>()
        const approval = Promise.withResolvers<NotebookFolderAccessDecision>()
        const approve = vi.fn(async () => {
          waiting.resolve()
          return approval.promise
        })
        service.setFolderAccessApproval(approve)
        const abort = new AbortController()
        const request = {
          sessionId: 'folder-session',
          workspaceCwd: dataRoot,
          command: 'fixture-cli login',
          executionInvocationId: 'login'
        }
        let settled = false
        const pending = service.executeShell(request, abort.signal).then((result) => {
          settled = true
          return result
        })
        await waiting.promise
        expect(settled).toBe(false)
        expect(execute).toHaveBeenCalledTimes(1)
        if (decision === 'cancel') abort.abort(new Error('user stopped'))
        granted = decision === 'approve' || decision === 'fail-again'
        approval.resolve(granted ? 'approved' : 'denied')
        const result = await pending
        expect(result.stderr).toContain(failure.stderr)
        expect(execute).toHaveBeenCalledTimes(granted ? 2 : 1)
        expect(approve).toHaveBeenCalledOnce()
        if (decision === 'cancel') {
          expect(result.exitCode).toBeNull()
          expect(result.runId).toBeTruthy()
          const stored = await new NotebookRunRepository(dataRoot).readSessionRun(
            'default-project',
            'folder-session',
            result.runId!
          )
          expect(stored?.status).toBe('cancelled')
        }
        if (granted) {
          expect(execute.mock.calls[1][0].grantedRoots).toEqual([
            { id: 'grant', name: 'fixture-cli', path, access: 'rw' }
          ])
          expect(result.stderr).toContain('FOLDER_ACCESS_APPROVED')
          expect(result.exitCode).toBe(decision === 'approve' ? 0 : 1)
          expect((await service.executeShell(request)).runId).toBe(result.runId)
          expect(execute).toHaveBeenCalledTimes(2)
        }
      }
    )

    it('blocks folder recovery unconditionally for managed roots even on nonzero exit codes', async () => {
      const root = await createStorageRoot()
      const configRoot = join(root, 'app')
      const dataRoot = join(root, 'data')
      await Promise.all([configRoot, dataRoot].map((dir) => mkdir(dir, { recursive: true })))
      const managedTarget = join(configRoot, 'secrets')
      const execute = vi.fn<NotebookShellProcess['execute']>().mockResolvedValue({
        stdout: '',
        stderr: `EPERM: operation not permitted, mkdir '${managedTarget}'`,
        exitCode: 1
      })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot,
        dataRoot,
        projectId: 'default-project',
        repository: new NotebookRunRepository(dataRoot),
        shellProcess: { execute },
        platform: 'linux'
      })
      liveShellServices.push(service)
      const approve = vi.fn(async () => 'approved' as const)
      service.setFolderAccessApproval(approve)

      const result = await service.executeShell({
        sessionId: 'managed-probe-session',
        workspaceCwd: dataRoot,
        command: 'ls'
      })

      const stored = await new NotebookRunRepository(dataRoot).readSessionRun(
        'default-project',
        'managed-probe-session',
        result.runId!
      )
      expect(stored?.managedFolderAccess).toBe(true)
      expect(stored?.text.stderr).toContain(managedTarget)

      expect(approve).not.toHaveBeenCalled()
      expect(result.stderr).not.toContain('FOLDER_ACCESS_')
    })

    it('handles retry admission errors, oversized excerpts, and ineligible decisions safely', async () => {
      const root = await createStorageRoot()
      const configRoot = join(root, 'app')
      const dataRoot = join(root, 'data')
      await Promise.all([configRoot, dataRoot].map((dir) => mkdir(dir, { recursive: true })))
      const path = join(root, 'external', 'fixture-cli')
      const largeStdout = 'O'.repeat(6_000)
      const largeStderr = `${'E'.repeat(6_000)}\nEPERM: operation not permitted, mkdir '${path}'`
      const execute = vi
        .fn<NotebookShellProcess['execute']>()
        .mockResolvedValueOnce({ stdout: largeStdout, stderr: largeStderr, exitCode: 1 })
        .mockResolvedValueOnce({ stdout: '{"ok":true}', stderr: 'retry stderr', exitCode: 0 })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot,
        dataRoot,
        projectId: 'default-project',
        repository: new NotebookRunRepository(dataRoot),
        shellProcess: { execute },
        platform: 'linux',
        getGrantedLocalRoots: async () => [{ id: 'grant', name: 'fixture-cli', path, access: 'rw' }]
      })
      liveShellServices.push(service)
      service.setFolderAccessApproval(vi.fn(async () => 'approved' as const))
      const boundedResult = await service.executeShell({
        sessionId: 'bounded-session',
        workspaceCwd: dataRoot,
        command: 'fixture-cli bounded'
      })
      expect(boundedResult.truncated).toBe(true)
      expect(boundedResult.stdout).toBe('{"ok":true}')
      expect(boundedResult.stderr).toContain('…[truncated]')
      expect(boundedResult.stderr).toContain('FOLDER_ACCESS_APPROVED:')

      const prepare = vi
        .fn<NonNullable<NotebookShellProcess['prepare']>>()
        .mockResolvedValueOnce({
          execute: async () => ({
            stdout: '',
            stderr: `EPERM: operation not permitted, mkdir '${path}'`,
            exitCode: 1
          }),
          dispose: () => undefined
        })
        .mockRejectedValueOnce(
          new NotebookExecutionAdmissionError('NOTEBOOK_MEMORY_PRESSURED', 'pressured')
        )
      const admissionService = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot,
        dataRoot,
        projectId: 'default-project',
        repository: new NotebookRunRepository(dataRoot),
        shellProcess: { execute: vi.fn(), prepare },
        platform: 'linux'
      })
      liveShellServices.push(admissionService)
      admissionService.setFolderAccessApproval(vi.fn(async () => 'approved' as const))
      const admissionFailureResult = await admissionService.executeShell({
        sessionId: 'admission-session',
        workspaceCwd: dataRoot,
        command: 'fixture-cli admission'
      })
      expect(admissionFailureResult.exitCode).toBe(1)
      expect(admissionFailureResult.stderr).toContain('retry did not start')
      expect(admissionFailureResult.recovery).toMatchObject({ execution: 'may-have-run' })

      const ineligibleService = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot,
        dataRoot,
        projectId: 'default-project',
        repository: new NotebookRunRepository(dataRoot),
        shellProcess: {
          execute: vi.fn(async () => ({
            stdout: '',
            stderr: `EPERM: operation not permitted, mkdir '${path}'`,
            exitCode: 1
          }))
        },
        platform: 'linux'
      })
      liveShellServices.push(ineligibleService)
      ineligibleService.setFolderAccessApproval(vi.fn(async () => 'ineligible' as const))
      const ineligibleResult = await ineligibleService.executeShell({
        sessionId: 'ineligible-session',
        workspaceCwd: dataRoot,
        command: 'fixture-cli ineligible'
      })
      expect(ineligibleResult.stderr).not.toContain('FOLDER_ACCESS_DENIED')
      expect(ineligibleResult.stderr).not.toContain('FOLDER_ACCESS_REVIEW_REQUIRED')
    })

    it.each(['cleanup', 'cancelled', 'timeout', 'no-prompts', 'direct', 'success'] as const)(
      'does not request filesystem recovery for %s',
      async (reason) => {
        const root = await createStorageRoot()
        const execute = vi.fn<NotebookShellProcess['execute']>().mockResolvedValue({
          stdout: '',
          stderr: `EPERM: operation not permitted, mkdir '${join(root, 'external')}'`,
          exitCode: reason === 'success' ? 0 : 1,
          ...(reason === 'cleanup' ? { ownedTreeReaped: false } : {}),
          ...(reason === 'cancelled' ? { cancelled: true } : {}),
          ...(reason === 'timeout' ? { timedOut: true as const } : {})
        })
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot: root,
          dataRoot: root,
          projectId: 'default-project',
          repository: new NotebookRunRepository(root),
          shellProcess: { execute },
          platform: 'linux'
        })
        liveShellServices.push(service)
        const approve = vi.fn(async () => 'approved' as const)
        service.setFolderAccessApproval(approve)
        const input = {
          sessionId: 'folder-session',
          workspaceCwd: root,
          command: 'fixture-cli login'
        }
        const request =
          reason === 'no-prompts'
            ? markTrustedNotebookBindingPermissionPrompts(input, 'none')
            : input
        if (reason === 'direct') {
          await directNotebookExecutionScope.run(
            {
              branchId: 'external',
              approve: async () => false,
              assertActiveBranch: async () => {}
            },
            () => service.executeShell(request)
          )
        } else await service.executeShell(request)
        expect(approve).not.toHaveBeenCalled()
        expect(execute).toHaveBeenCalledOnce()
      }
    )

    it('routes one admitted call through the shell process port and preserves its public result', async () => {
      const root = await createStorageRoot()
      const info = vi.fn()
      const execute = vi.fn<NotebookShellProcess['execute']>().mockResolvedValue({
        stdout: 'partial output',
        stderr: 'command failed',
        exitCode: 9,
        truncated: true
      })
      const repository = new NotebookRunRepository(root)
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        logger: { info, warn: vi.fn(), error: vi.fn() },
        shellProcess: { execute },
        shellRuntimeBinding: {
          kind: 'wsl2-bash',
          profileId: 'profile-1',
          distro: 'Ubuntu-22.04',
          user: 'researcher'
        }
      })

      const result = await service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'opaque command',
        timeoutMs: 321
      })

      expect(execute).toHaveBeenCalledWith({
        command: 'opaque command',
        laneKey: expect.any(String),
        runId: expect.any(String),
        cwd: join(root, 'notebooks', 'default-project', 'session-1', 'data'),
        executionReference: expect.any(String),
        executionAdmission: {
          prepare: expect.any(Function),
          assertCurrent: expect.any(Function),
          withExecutionDomain: expect.any(Function)
        },
        handoffDir: join(root, 'notebooks', 'default-project', 'session-1', 'handoff'),
        notebookSessionRoot: join(root, 'notebooks', 'default-project', 'session-1'),
        inputRoot: getNotebookInputRoot(root, 'default-project', 'session-1'),
        projectId: 'default-project',
        protectedDirs: [join(root, 'claude')],
        environment: expect.any(Object),
        runtimeRoot: getRuntimeRoot(root),
        sessionId: 'session-1',
        timeoutMs: 321,
        signal: expect.any(AbortSignal),
        runtimeBinding: {
          kind: 'wsl2-bash',
          profileId: 'profile-1',
          distro: 'Ubuntu-22.04',
          user: 'researcher'
        },
        grantedRoots: []
      })
      expect(result).toEqual({
        runId: expect.any(String),
        stdout: 'partial output',
        stderr: 'command failed',
        exitCode: 9,
        truncated: true
      })
      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.runs[0]).toMatchObject({
        runId: result.runId,
        status: 'failed',
        shellRuntime: {
          kind: 'wsl2-bash',
          profileId: 'profile-1',
          distro: 'Ubuntu-22.04',
          user: 'researcher'
        },
        text: { stdout: 'partial output', stderr: 'command failed' }
      })
      expect(info).toHaveBeenCalledWith(
        'shell execution completed',
        expect.objectContaining({
          runtime: 'wsl2-bash',
          profileReference: 'profile-1',
          stage: 'execution',
          status: 'failed',
          exitCode: 9,
          stdoutByteCount: 14,
          stderrByteCount: 14,
          outputByteCount: 28,
          truncated: true
        })
      )
      const diagnosticText = JSON.stringify(info.mock.calls)
      expect(diagnosticText).not.toContain('opaque command')
      expect(diagnosticText).not.toContain('partial output')
      expect(diagnosticText).not.toContain('command failed')
      expect(diagnosticText).not.toContain(root)
      expect(diagnosticText).not.toContain('Ubuntu-22.04')
      expect(diagnosticText).not.toContain('researcher')
    })

    it('rejects an idempotent Shell retry that changes its captured runtime', async () => {
      mockWindowsShellRuntime()
      const root = await createStorageRoot()
      const execute = vi
        .fn<NotebookShellProcess['execute']>()
        .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: { execute }
      })
      const request = {
        sessionId: 'runtime-retry',
        workspaceCwd: root,
        command: 'echo hello',
        executionInvocationId: 'same-invocation'
      }
      await service.executeShell({
        ...request,
        shellRuntime: { kind: 'powershell', version: '5.1' }
      })
      await expect(
        service.executeShell({
          ...request,
          shellRuntime: {
            kind: 'wsl2-bash',
            profileId: 'profile-1',
            distro: 'Ubuntu',
            user: 'researcher'
          }
        })
      ).rejects.toThrow()
      expect(execute).toHaveBeenCalledOnce()
    })

    it.each([
      [{ runtimeStatus: 'unavailable', errorCode: 'shell-runtime-unavailable' }, 'failed'],
      [{ errorCode: 'shell-network-transport-unsupported' }, 'failed'],
      [{ timedOut: true }, 'timeout']
    ] as const)(
      'preserves the Shell terminal outcome for %o on durable retries',
      async (cause, status) => {
        const root = await createStorageRoot()
        const unavailable = {
          stdout: '',
          stderr: 'unavailable',
          exitCode: null,
          ...cause,
          ...('errorCode' in cause
            ? { recovery: { execution: 'not-started', retryAfter: 'runtime-ready' } as const }
            : {})
        }
        const execute = vi.fn<NotebookShellProcess['execute']>().mockResolvedValue(unavailable)
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot: root,
          dataRoot: root,
          projectId: 'default-project',
          repository: new NotebookRunRepository(root),
          shellProcess: { execute }
        })
        const request = {
          sessionId: 'unavailable-retry',
          workspaceCwd: root,
          command: 'echo hello',
          executionInvocationId: 'same-invocation'
        }
        const first = await service.executeShell(request)
        expect(first).toMatchObject({
          status,
          exitCode: null,
          ...('errorCode' in cause
            ? { errorCode: cause.errorCode, recovery: unavailable.recovery }
            : {})
        })
        expect(first).not.toHaveProperty('timedOut')
        expect((await service.state(request)).runs[0].status).toBe(status)
        expect(await service.executeShell(request)).toEqual(first)
        expect(execute).toHaveBeenCalledOnce()
      }
    )

    it.each([false, true])(
      'replays completed Shell work without checking current runtime readiness (background: %s)',
      async (background) => {
        const root = await createStorageRoot()
        const result = { stdout: 'completed', stderr: '', exitCode: 0 }
        const execute = vi.fn<NotebookShellProcess['execute']>().mockResolvedValue(result)
        const prepareEnvironment = vi.fn().mockResolvedValue({ PATH: 'verified-runtime' })
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot: root,
          dataRoot: root,
          projectId: 'default-project',
          platform: 'win32',
          shellRuntimeBinding: { kind: 'powershell', version: '7.6' },
          shellBackgroundExecutionEnabled: true,
          shellProcess: { execute, prepareEnvironment }
        })
        const request = {
          sessionId: 'completed-retry',
          workspaceCwd: root,
          command: '$PSVersionTable.PSVersion.ToString()',
          executionInvocationId: 'same-invocation'
        }
        try {
          let runId: string | undefined
          // This produces the same frozen context and fingerprint as the historical default.
          const original = { ...request, timeoutMs: 120_000 }
          if (background) {
            const receipt = await service.executeShellBackground(original)
            runId = receipt.runId
            await service.waitForBackgroundRun(runId)
          } else {
            const foreground = await service.executeShell(original)
            expect(foreground).toEqual({ ...result, runId: expect.any(String) })
            runId = foreground.runId
          }
          prepareEnvironment.mockRejectedValue(
            new ShellPreparationError({
              stdout: '',
              stderr: 'Notebook protection changed.',
              exitCode: null,
              runtimeStatus: 'unavailable',
              errorCode: 'shell-runtime-unavailable',
              recovery: { execution: 'not-started', retryAfter: 'runtime-ready' }
            })
          )
          if (background) {
            expect((await service.executeShellBackground(request)).runId).toBe(runId)
            expect((await service.getBackgroundRun({ ...request, runId })).run.status).toBe(
              'completed'
            )
          } else await expect(service.executeShell(request)).resolves.toEqual({ ...result, runId })
          expect(prepareEnvironment).toHaveBeenCalledOnce()
          expect(execute).toHaveBeenCalledOnce()
          const changed = { ...request, command: 'Write-Output different' }
          const changedTimeout = { ...request, timeoutMs: 300_000 }
          await expect(
            background
              ? service.executeShellBackground(changedTimeout)
              : service.executeShell(changedTimeout)
          ).rejects.toThrow('NOTEBOOK_RUN_SUBMISSION_CONFLICT')
          await expect(
            background ? service.executeShellBackground(changed) : service.executeShell(changed)
          ).rejects.toThrow('NOTEBOOK_RUN_SUBMISSION_CONFLICT')
        } finally {
          await service.shutdownAll()
        }
      }
    )

    it('blocks unmanaged WSL Bash detachment on a Windows host', async () => {
      const root = await createStorageRoot()
      const execute = vi.fn<NotebookShellProcess['execute']>()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: { execute },
        platform: 'win32',
        shellRuntimeBinding: {
          kind: 'wsl2-bash',
          profileId: 'profile-1',
          distro: 'Ubuntu',
          user: 'researcher'
        }
      })
      await expect(
        service.executeShell({
          sessionId: 'wsl-detached',
          workspaceCwd: root,
          command: 'sleep 30 &'
        })
      ).rejects.toMatchObject({ detail: { code: 'UNMANAGED_SHELL_BACKGROUND_BLOCKED' } })
      expect(execute).not.toHaveBeenCalled()
    })

    it('records a selected but unavailable WSL runtime as failed without falling back', async () => {
      const root = await createStorageRoot()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        platform: 'win32',
        shellRuntimeBinding: {
          kind: 'wsl2-bash',
          profileId: 'profile-1',
          distro: 'Ubuntu-22.04',
          user: 'researcher'
        }
      })

      await expect(
        service.executeShell({
          sessionId: 'session-1',
          workspaceCwd: root,
          command: 'Write-Output should-not-run'
        })
      ).resolves.toMatchObject({
        exitCode: null,
        runtimeStatus: 'unavailable',
        errorCode: 'shell-runtime-unavailable'
      })
      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.runs[0]).toMatchObject({
        status: 'failed',
        shellRuntime: {
          kind: 'wsl2-bash',
          profileId: 'profile-1',
          distro: 'Ubuntu-22.04',
          user: 'researcher'
        }
      })
    })

    it('uses the captured WSL POSIX dialect for mutation detection on a Windows host', async () => {
      const root = await createStorageRoot()
      const execute = vi.fn<NotebookShellProcess['execute']>()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        platform: 'win32',
        shellProcess: { execute },
        shellRuntimeBinding: {
          kind: 'wsl2-bash',
          profileId: 'profile-1',
          distro: 'Ubuntu-22.04',
          user: 'researcher'
        }
      })

      const result = await service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'tool=python3; mode=-m; action=venv; "$tool" "$mode" "$action" analysis-env'
      })

      expect(result).toMatchObject({ exitCode: null, shellCommandState: 'not-submitted' })
      expect(result.stderr).toMatch(/manage_packages/)
      expect(execute).not.toHaveBeenCalled()
    })

    it('durably queues shell calls when the bounded project capacity is occupied', async () => {
      const root = await createStorageRoot()
      const entered: string[] = []
      const firstStarted = createDeferred<void>()
      const secondStarted = createDeferred<void>()
      const releases = new Map<string, () => void>()
      const execute = vi.fn<NotebookShellProcess['execute']>(
        ({ command }) =>
          new Promise((resolve) => {
            entered.push(command)
            releases.set(command, () => resolve({ stdout: command, stderr: '', exitCode: 0 }))
            if (command === 'first') firstStarted.resolve(undefined)
            if (command === 'second') secondStarted.resolve(undefined)
          })
      )
      const repository = new NotebookRunRepository(root)
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        shellProcess: { execute },
        shellConcurrencyLimit: 1
      })
      const rootContext = {
        rootFrameId: 'root-frame-session-1',
        agentFrameId: 'root-frame-session-1',
        messageBranchId: 'branch-root',
        runtimeSegmentId: 'runtime-root',
        promptMessageId: 'message-root'
      }
      const childContext = {
        ...rootContext,
        agentFrameId: 'child-frame-1',
        messageBranchId: 'branch-child',
        runtimeSegmentId: 'runtime-child',
        promptMessageId: 'message-child'
      }

      const first = service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'first',
        provenanceContext: rootContext
      })
      // Filesystem preparation can exceed waitFor's default 1s under CI coverage.
      await firstStarted.promise
      const second = service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'second',
        provenanceContext: childContext
      })

      try {
        await vi.waitFor(
          async () => {
            const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
            expect(state.runs).toHaveLength(2)
            expect(state.runs.at(-1)).toMatchObject({ script: 'second', status: 'queued' })
          },
          { timeout: 10_000 }
        )
        expect(entered).toEqual(['first'])
        releases.get('first')?.()
        await secondStarted.promise
        expect(entered).toEqual(['first', 'second'])
        releases.get('second')?.()

        const results = await Promise.all([first, second])
        expect(results).toEqual([
          { runId: expect.any(String), stdout: 'first', stderr: '', exitCode: 0 },
          { runId: expect.any(String), stdout: 'second', stderr: '', exitCode: 0 }
        ])
        expect(results[0].runId).not.toBe(results[1].runId)
      } finally {
        execute.mockImplementation(async ({ command }) => ({
          stdout: command,
          stderr: '',
          exitCode: 0
        }))
        for (const release of releases.values()) release()
        await Promise.allSettled([first, second])
      }
      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.runs).toHaveLength(2)
      expect(state.runs.every((run) => run.status === 'completed')).toBe(true)
    })

    it('admits at most six shell processes across Sessions', async () => {
      const root = await createStorageRoot()
      const entered: string[] = []
      const releases = new Map<string, () => void>()
      const execute = vi.fn<NotebookShellProcess['execute']>(
        ({ command }) =>
          new Promise((resolve) => {
            entered.push(command)
            releases.set(command, () => resolve({ stdout: command, stderr: '', exitCode: 0 }))
          })
      )
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: { execute }
      })
      for (let index = 0; index < 7; index += 1) {
        await service.state({
          sessionId: `session-${index + 1}`,
          workspaceCwd: root
        })
      }
      const executions = Array.from({ length: 6 }, (_, index) =>
        service.executeShell({
          sessionId: `session-${index + 1}`,
          workspaceCwd: root,
          command: `command-${index + 1}`
        })
      )

      try {
        // Fill the slots before submitting the queued call; filesystem scheduling must not
        // decide which Session gets the seventh admission under coverage on a busy runner.
        await vi.waitFor(() => expect(entered).toHaveLength(6), { timeout: 10_000 })
        executions.push(
          service.executeShell({
            sessionId: 'session-7',
            workspaceCwd: root,
            command: 'command-7'
          })
        )
        await vi.waitFor(
          async () => {
            const state = await service.state({ sessionId: 'session-7', workspaceCwd: root })
            expect(state.runs).toHaveLength(1)
            expect(state.runs[0]).toMatchObject({ script: 'command-7', status: 'queued' })
          },
          { timeout: 10_000 }
        )
        expect(entered).toHaveLength(6)
        expect(entered).not.toContain('command-7')

        releases.get('command-1')?.()
        await vi.waitFor(() => expect(entered).toContain('command-7'), { timeout: 10_000 })
        for (const release of releases.values()) release()

        await expect(Promise.all(executions)).resolves.toHaveLength(7)
      } finally {
        // Drain calls that have not reached the process stub yet as well as those already
        // running, even when a readiness assertion fails before the normal release path.
        execute.mockImplementation(async ({ command }) => ({
          stdout: command,
          stderr: '',
          exitCode: 0
        }))
        for (const release of releases.values()) release()
        await Promise.allSettled(executions)
      }
    })

    it('cancels a queued shell call without starting its process', async () => {
      const root = await createStorageRoot()
      const entered: string[] = []
      const firstStarted = createDeferred<void>()
      const releases = new Map<string, () => void>()
      const execute = vi.fn<NotebookShellProcess['execute']>(
        ({ command }) =>
          new Promise((resolve) => {
            entered.push(command)
            releases.set(command, () => resolve({ stdout: command, stderr: '', exitCode: 0 }))
            if (command === 'first') firstStarted.resolve(undefined)
          })
      )
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: { execute }
      })
      const first = service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'first'
      })
      const cancellation = new AbortController()
      const queued = service.executeShell(
        {
          sessionId: 'session-1',
          workspaceCwd: root,
          command: 'cancelled-before-start'
        },
        cancellation.signal
      )

      try {
        // Wait for the process boundary; filesystem setup can exceed waitFor's default 1s in CI.
        await firstStarted.promise
        await vi.waitFor(
          async () => {
            const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
            expect(state.runs).toHaveLength(2)
            expect(state.runs.find((run) => run.script === 'cancelled-before-start')).toMatchObject(
              {
                script: 'cancelled-before-start',
                status: 'queued'
              }
            )
          },
          { timeout: 10_000 }
        )
        expect(entered).toEqual(['first'])
        cancellation.abort()
        await expect(queued).resolves.toEqual({
          runId: expect.any(String),
          status: 'cancelled',
          kernelDispatched: false,
          executionStarted: false,
          shellCommandState: 'not-submitted',
          stdout: '',
          stderr: 'Shell command was cancelled.',
          exitCode: null
        })
        expect(entered).toEqual(['first'])

        releases.get('first')?.()
        await expect(first).resolves.toEqual({
          runId: expect.any(String),
          stdout: 'first',
          stderr: '',
          exitCode: 0
        })
        const finalState = await service.state({ sessionId: 'session-1', workspaceCwd: root })
        expect(
          finalState.runs.find((run) => run.script === 'cancelled-before-start')
        ).toMatchObject({
          status: 'cancelled'
        })
      } finally {
        execute.mockImplementation(async ({ command }) => ({
          stdout: command,
          stderr: '',
          exitCode: 0
        }))
        for (const release of releases.values()) release()
        await Promise.allSettled([first, queued])
      }
    })

    it('cancels and drains queued shell work before Session shutdown completes', async () => {
      const root = await createStorageRoot()
      const entered: string[] = []
      const firstStarted = createDeferred<void>()
      const signals = new Map<string, AbortSignal | undefined>()
      const releases = new Map<string, () => void>()
      const execute = vi.fn<NotebookShellProcess['execute']>(
        ({ command, signal }) =>
          new Promise((resolve) => {
            let settled = false
            const finish = (cancelled: boolean): void => {
              if (settled) return
              settled = true
              resolve({
                stdout: cancelled ? '' : command,
                stderr: '',
                exitCode: cancelled ? null : 0,
                ...(cancelled ? { cancelled: true } : {})
              })
            }
            entered.push(command)
            signals.set(command, signal)
            releases.set(command, () => finish(false))
            signal?.addEventListener('abort', () => finish(true), { once: true })
            if (command === 'first') firstStarted.resolve(undefined)
          })
      )
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: { execute }
      })
      const rootContext = {
        rootFrameId: 'root-frame-session-1',
        agentFrameId: 'root-frame-session-1',
        messageBranchId: 'branch-root',
        runtimeSegmentId: 'runtime-root',
        promptMessageId: 'message-root'
      }
      const childContext = {
        ...rootContext,
        agentFrameId: 'child-frame-1',
        messageBranchId: 'branch-child',
        runtimeSegmentId: 'runtime-child',
        promptMessageId: 'message-child'
      }
      // A previously initialized child Frame can reach shell admission before a cold root Frame.
      await service.state({
        sessionId: 'session-1',
        workspaceCwd: root,
        provenanceContext: childContext
      })

      const first = service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'first',
        provenanceContext: rootContext
      })
      await firstStarted.promise
      const queued = service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'must-not-start',
        provenanceContext: childContext
      })

      const settledRuns = Promise.allSettled([first, queued])
      expect(entered).toEqual(['first'])
      const shutdown = service.shutdownSession('session-1')
      await shutdown

      const activeWasCancelled = signals.get('first')?.aborted === true
      if (!activeWasCancelled) {
        releases.get('first')?.()
        await vi.waitFor(() => expect(entered).toHaveLength(2))
        releases.get('must-not-start')?.()
      }
      await settledRuns

      expect(activeWasCancelled).toBe(true)
      expect(entered).toEqual(['first'])
    })

    it('waits for shell termination before removing the Session executor', async () => {
      const root = await createStorageRoot()
      let markShellStarted!: () => void
      const shellStarted = new Promise<void>((resolve) => {
        markShellStarted = resolve
      })
      let markCancellationStarted!: () => void
      const cancellationStarted = new Promise<void>((resolve) => {
        markCancellationStarted = resolve
      })
      let finishShell!: () => void
      const execute = vi.fn<NotebookShellProcess['execute']>(
        ({ signal }) =>
          new Promise((resolve) => {
            markShellStarted()
            finishShell = () => resolve({ stdout: '', stderr: '', exitCode: null, cancelled: true })
            signal?.addEventListener('abort', markCancellationStarted, { once: true })
          })
      )
      const shutdownExecutor = vi.fn(async () => ({ reaped: true }))
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => ({
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          shutdown: shutdownExecutor
        }),
        shellProcess: { execute }
      })
      const running = service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'long-running'
      })
      await shellStarted

      const shutdown = service.shutdownSession('session-1')
      await cancellationStarted
      await new Promise<void>((resolve) => setImmediate(resolve))
      const removedBeforeShellFinished = shutdownExecutor.mock.calls.length > 0
      finishShell()

      await Promise.all([running, shutdown])
      expect(removedBeforeShellFinished).toBe(false)
      expect(shutdownExecutor).toHaveBeenCalledOnce()
    })

    it('cancels and drains the running and queued Shell Runs before Session teardown', async () => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const firstStarted = createDeferred<void>()
      const secondAdmitted = createDeferred<void>()
      const appendOrGetRun = repository.appendOrGetRun.bind(repository)
      vi.spyOn(repository, 'appendOrGetRun').mockImplementation(async (input) => {
        const result = await appendOrGetRun(input)
        if (input.run.script === 'queued') secondAdmitted.resolve()
        return result
      })
      const execute = vi.fn<NotebookShellProcess['execute']>(
        (request) =>
          new Promise((resolve) => {
            firstStarted.resolve()
            const cancel = (): void =>
              resolve({
                stdout: '',
                stderr: 'Shell command was cancelled.',
                exitCode: null,
                cancelled: true
              })
            if (request.signal?.aborted) cancel()
            else request.signal?.addEventListener('abort', cancel, { once: true })
          })
      )
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        shellProcess: { execute },
        shellConcurrencyLimit: 1
      })
      const scope = { sessionId: 'session-1', workspaceCwd: root }
      const running = service.executeShell({ ...scope, command: 'running' })
      const queued = service.executeShell({ ...scope, command: 'queued' })

      // Real admission writes can exceed waitFor's one-second default on Windows CI.
      // Await lifecycle boundaries while propagating early execution failures.
      await Promise.race([firstStarted.promise, running])
      await Promise.race([secondAdmitted.promise, queued])
      expect((await service.state(scope)).runs.map((run) => run.status).sort()).toEqual([
        'queued',
        'running'
      ])
      const shutdown = service.shutdown(scope)

      await expect(Promise.all([running, queued])).resolves.toEqual([
        {
          runId: expect.any(String),
          stdout: '',
          stderr: 'Shell command was cancelled.',
          exitCode: null,
          status: 'cancelled'
        },
        expect.objectContaining({ exitCode: null })
      ])
      await expect(shutdown).resolves.toEqual({ sessionId: 'session-1', status: 'shutdown' })
      expect(execute).toHaveBeenCalledOnce()

      const state = await service.state(scope)
      expect(state.runs.every((run) => run.status === 'cancelled')).toBe(true)
    })

    it('cancels and drains a Shell Run before application disposal completes', async () => {
      const root = await createStorageRoot()
      let executionSignal: AbortSignal | undefined
      const executionStarted = createDeferred<void>()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: {
          execute: (request) =>
            new Promise((resolve) => {
              executionSignal = request.signal
              executionStarted.resolve()
              request.signal?.addEventListener(
                'abort',
                () =>
                  resolve({
                    stdout: '',
                    stderr: 'Shell command was cancelled.',
                    exitCode: null,
                    cancelled: true
                  }),
                { once: true }
              )
            })
        }
      })
      const execution = service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'long-running'
      })
      await executionStarted.promise
      expect(executionSignal).toBeInstanceOf(AbortSignal)

      const disposal = service.dispose()
      await expect(execution).resolves.toEqual({
        runId: expect.any(String),
        status: 'cancelled',
        stdout: '',
        stderr: 'Shell command was cancelled.',
        exitCode: null
      })
      expect(executionSignal?.aborted).toBe(true)
      await expect(disposal).resolves.toEqual({ reaped: true })
    })

    it('replays the canonical Shell result for one submission identity without executing twice', async () => {
      const root = await createStorageRoot()
      const execute = vi.fn<NotebookShellProcess['execute']>().mockResolvedValue({
        stdout: 'once',
        stderr: 'non-zero',
        exitCode: 7
      })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: { execute }
      })
      const request = {
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'same-command',
        executionInvocationId: 'shell-submission-1'
      }

      const [first, duplicate] = await Promise.all([
        service.executeShell(request),
        service.executeShell(request)
      ])
      expect(first).toEqual({
        runId: expect.any(String),
        stdout: 'once',
        stderr: 'non-zero',
        exitCode: 7
      })
      expect(duplicate).toEqual(first)
      await expect(service.executeShell(request)).resolves.toEqual(first)
      expect(execute).toHaveBeenCalledOnce()

      expect(execute.mock.calls[0][0].timeoutMs).toBe(300_000)
      await expect(
        service.executeShell({ ...request, command: 'different-command' })
      ).rejects.toMatchObject({
        code: 'NOTEBOOK_RUN_SUBMISSION_CONFLICT'
      })
      expect(execute).toHaveBeenCalledOnce()
    })

    it.each([false, true])(
      'recovers the original submission after an identical Shell call completes (background: %s)',
      async (background) => {
        const root = await createStorageRoot()
        let effects = 0
        const execute = vi.fn<NotebookShellProcess['execute']>(async () => ({
          stdout: String(++effects),
          stderr: '',
          exitCode: 0
        }))
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot: root,
          dataRoot: root,
          projectId: 'default-project',
          shellProcess: { execute },
          backgroundExecutionEnabled: true
        })
        const scope = { sessionId: 'lost-receipt', workspaceCwd: root }
        const original = { ...scope, command: 'count', executionInvocationId: 'submission-a' }
        const second = { ...original, executionInvocationId: 'submission-b' }
        try {
          // The caller loses A's receipt and observes B first. Recover by identity, never by order.
          if (background) {
            await service.executeShellBackground(original)
            const b = await service.executeShellBackground(second)
            await service.waitForBackgroundRun(b.runId)
            const recovered = await service.getBackgroundRun({
              ...scope,
              submissionIdentity: original.executionInvocationId
            })
            expect(recovered.run.runId).not.toBe(b.runId)
            expect(recovered.run.text.stdout).toBe('1')
          } else {
            await service.executeShell(original)
            const b = await service.executeShell(second)
            expect(b.stdout).toBe('2')
            const state = await service.state(scope)
            const recovered = state.runs.find(
              (run) => run.executionInvocationId === original.executionInvocationId
            )
            expect(recovered?.runId).not.toBe(b.runId)
            expect(recovered?.text.stdout).toBe('1')
          }
          expect(effects).toBe(2)
        } finally {
          await service.dispose()
        }
      }
    )

    it('does not spawn a Shell process when durable admission fails', async () => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const execute = vi.fn<NotebookShellProcess['execute']>()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        shellProcess: { execute }
      })
      await service.state({ sessionId: 'session-1', workspaceCwd: root })
      const admission = vi
        .spyOn(repository, 'appendOrGetRun')
        .mockRejectedValueOnce(new Error('durable admission unavailable'))

      await expect(
        service.executeShell({
          sessionId: 'session-1',
          workspaceCwd: root,
          command: 'must-not-run'
        })
      ).rejects.toThrow('durable admission unavailable')
      expect(execute).not.toHaveBeenCalled()
      admission.mockRestore()
      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.runs).toEqual([])
    })

    it('finishes runtime disposal after a queued Shell cancellation write fails', async () => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const firstStarted = createDeferred<void>()
      const secondAdmitted = createDeferred<void>()
      let releaseFirst!: () => void
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      const execute = vi.fn<NotebookShellProcess['execute']>(async () => {
        firstStarted.resolve()
        await firstGate
        return { stdout: '', stderr: '', exitCode: 0 }
      })
      const disposePrepared = vi.fn()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        shellConcurrencyLimit: 1,
        shellProcess: {
          execute,
          prepare: async (request) => ({
            execute: () => execute(request),
            dispose: disposePrepared
          })
        }
      })
      const scope = { sessionId: 'session-1', workspaceCwd: root }
      const first = service.executeShell({ ...scope, command: 'occupy-slot' })
      const cancellation = new AbortController()
      let second: Promise<unknown> | undefined
      const appendOrGetRun = repository.appendOrGetRun.bind(repository)
      const admission = vi.spyOn(repository, 'appendOrGetRun').mockImplementation(async (input) => {
        const result = await appendOrGetRun(input)
        if (input.run.script === 'queued-command') secondAdmitted.resolve()
        return result
      })
      const transition = repository.transitionRun.bind(repository)
      const write = vi.spyOn(repository, 'transitionRun').mockImplementation(async (input) => {
        if (input.run.script === 'queued-command' && input.run.status === 'cancelled') {
          throw new Error('queued cancellation write unavailable')
        }
        return transition(input)
      })
      try {
        // Wait for lifecycle boundaries, not the default one-second polling budget: admission
        // performs real filesystem writes and can take longer on a busy CI runner.
        await Promise.race([firstStarted.promise, first])
        expect(execute).toHaveBeenCalledOnce()
        second = service.executeShell({ ...scope, command: 'queued-command' }, cancellation.signal)
        const rejected = expect(second).rejects.toThrow('queued cancellation write unavailable')
        await Promise.race([secondAdmitted.promise, second])
        expect(
          (await service.state(scope)).runs.find((run) => run.script === 'queued-command')?.status
        ).toBe('queued')
        cancellation.abort(new Error('user cancellation'))
        await rejected
        expect(execute).toHaveBeenCalledOnce()
        releaseFirst()
        await first
        expect(disposePrepared).toHaveBeenCalledTimes(2)
        await service.dispose().then(
          () => undefined,
          () => undefined
        )
      } finally {
        releaseFirst()
        await Promise.allSettled([first, ...(second ? [second] : [])])
        admission.mockRestore()
        write.mockRestore()
      }
    })

    it('settles Shell ownership even when prepared resource disposal throws', async () => {
      const root = await createStorageRoot()
      const dispose = vi.fn(() => {
        throw new Error('prepared resource cleanup failed')
      })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellConcurrencyLimit: 1,
        shellProcess: {
          execute: vi.fn(),
          prepare: async () => ({
            execute: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
            dispose
          })
        }
      })
      await expect(
        service.executeShell({ sessionId: 'session-1', workspaceCwd: root, command: 'complete' })
      ).rejects.toThrow('prepared resource cleanup failed')
      expect(dispose).toHaveBeenCalledOnce()
      let settled = false
      void service.dispose().then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 1000 })
    })

    it('releases Shell admission after preparation rejects without persisting a Run', async () => {
      const root = await createStorageRoot()
      const execute = vi.fn<NotebookShellProcess['execute']>()
      const preparedExecute = vi
        .fn()
        .mockResolvedValue({ stdout: 'scoped', stderr: '', exitCode: 0 })
      const prepare = vi
        .fn<NonNullable<NotebookShellProcess['prepare']>>()
        .mockRejectedValueOnce(new Error('Shell runtime preparation failed'))
        .mockResolvedValue({ execute: preparedExecute, dispose: vi.fn() })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: { execute, prepare },
        shellConcurrencyLimit: 1
      })
      const scope = { sessionId: 'session-1', workspaceCwd: root }
      await expect(service.executeShell({ ...scope, command: 'unsafe-search' })).rejects.toThrow(
        /runtime preparation failed/i
      )
      expect((await service.state(scope)).runs).toEqual([])
      await expect(
        service.executeShell({ ...scope, command: 'scoped-search' })
      ).resolves.toMatchObject({ stdout: 'scoped', exitCode: 0 })
      expect(prepare).toHaveBeenCalledTimes(2)
      expect(preparedExecute).toHaveBeenCalledOnce()
      expect(execute).not.toHaveBeenCalled()
      expect((await service.state(scope)).runs).toHaveLength(1)
    })

    it.each(['unique', 'repeated'] as const)(
      'dispatches a queued Shell Run with the environment frozen at admission (%s PATH entries)',
      async (pathShape) => {
        const root = await createStorageRoot()
        const firstDirectory = join(root, 'admitted-first')
        const secondDirectory = join(root, 'admitted-second')
        const directories =
          pathShape === 'repeated'
            ? [firstDirectory, secondDirectory, firstDirectory]
            : [firstDirectory, secondDirectory]
        vi.stubEnv('PATH', directories.join(delimiter))
        let releaseFirst!: () => void
        const firstGate = new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
        const firstStarted = createDeferred<void>()
        const observedPaths: string[] = []
        const execute = vi.fn<NotebookShellProcess['execute']>(async (request) => {
          observedPaths.push(request.environment?.PATH ?? '')
          if (request.command === 'first') firstStarted.resolve(undefined)
          if (request.command === 'first') await firstGate
          return { stdout: '', stderr: '', exitCode: 0 }
        })
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot: root,
          dataRoot: root,
          projectId: 'default-project',
          repository: new NotebookRunRepository(root),
          shellProcess: { execute },
          shellConcurrencyLimit: 1
        })
        const scope = { sessionId: 'session-1', workspaceCwd: root }
        const first = service.executeShell({ ...scope, command: 'first' })
        let second: ReturnType<typeof service.executeShell> | undefined
        try {
          // Filesystem preparation can exceed waitFor's default 1s under CI coverage.
          await firstStarted.promise
          const admittedPath = observedPaths[0]
          const admittedDirectories = admittedPath.split(delimiter)
          // Platform PATH preparation may deduplicate directories or prepend trusted tools.
          expect(admittedDirectories).toEqual(
            expect.arrayContaining([firstDirectory, secondDirectory])
          )
          expect(admittedDirectories.indexOf(firstDirectory)).toBeLessThan(
            admittedDirectories.indexOf(secondDirectory)
          )
          second = service.executeShell({ ...scope, command: 'second' })
          await vi.waitFor(
            async () => {
              const state = await service.state(scope)
              expect(state.runs.find((run) => run.script === 'second')?.status).toBe('queued')
            },
            { timeout: 10_000 }
          )
          vi.stubEnv('PATH', join(root, 'mutated-after-admission'))
          releaseFirst()
          await Promise.all([first, second])
          expect(observedPaths).toEqual([admittedPath, admittedPath])
        } finally {
          releaseFirst()
          await Promise.allSettled([first, ...(second ? [second] : [])])
        }
      }
    )

    it('prepares queued Shell sandbox permissions before durable admission', async () => {
      const root = await createStorageRoot()
      let permissionEpoch = 'admission-v1'
      let releaseFirst!: () => void
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      const firstStarted = createDeferred<void>()
      const observedEpochs: string[] = []
      const prepare = vi.fn<NonNullable<NotebookShellProcess['prepare']>>(async (request) => {
        const frozenEpoch = permissionEpoch
        return {
          execute: async () => {
            observedEpochs.push(frozenEpoch)
            if (request.command === 'first') firstStarted.resolve(undefined)
            if (request.command === 'first') await firstGate
            return { stdout: '', stderr: '', exitCode: 0 }
          },
          dispose: vi.fn()
        }
      })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: { execute: vi.fn(), prepare },
        shellConcurrencyLimit: 1
      })
      const scope = { sessionId: 'session-1', workspaceCwd: root }
      const first = service.executeShell({ ...scope, command: 'first' })
      await firstStarted.promise
      const second = service.executeShell({ ...scope, command: 'second' })

      await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2), { timeout: 10_000 })
      permissionEpoch = 'mutated-after-admission'
      releaseFirst()
      await Promise.all([first, second])

      expect(observedEpochs).toEqual(['admission-v1', 'admission-v1'])
    })

    it('fences Shell admission before Session teardown drains its snapshot', async () => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const execute = vi.fn<NotebookShellProcess['execute']>()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        shellProcess: { execute }
      })
      const scope = { sessionId: 'session-1', workspaceCwd: root }
      await service.state(scope)
      const lookupEntered = createDeferred<void>()
      let releaseLookup!: () => void
      const lookupGate = new Promise<void>((resolve) => {
        releaseLookup = resolve
      })
      vi.spyOn(repository, 'findRunBySubmission').mockImplementationOnce(async () => {
        lookupEntered.resolve()
        await lookupGate
        return undefined
      })
      const pendingAdmission = service.executeShell({
        ...scope,
        command: 'must-stay-fenced',
        executionInvocationId: 'fenced-submission-1'
      })
      await lookupEntered.promise
      const shutdown = service.shutdownSession(scope.sessionId)
      releaseLookup()

      await expect(pendingAdmission).rejects.toThrow('Shell admission is closed for teardown')
      await expect(shutdown).resolves.toEqual({ sessionId: scope.sessionId, status: 'shutdown' })
      expect(execute).not.toHaveBeenCalled()
    })

    it('preserves Shell launch cleanup recovery when cancellation was not requested', async () => {
      const root = await createStorageRoot()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: {
          execute: async () => ({
            stdout: '',
            stderr: 'Shell cleanup could not be confirmed.',
            exitCode: null,
            ownedTreeReaped: false,
            errorCode: 'shell-cleanup-incomplete',
            recovery: { execution: 'may-have-run', retryAfter: 'cleanup-verified' }
          })
        }
      })
      const request = { sessionId: 'session-1', workspaceCwd: root, command: 'short-lived' }
      try {
        await expect(service.executeShell(request)).resolves.toMatchObject({
          errorCode: 'shell-cleanup-incomplete',
          recovery: { execution: 'may-have-run', retryAfter: 'cleanup-verified' }
        })
        expect((await service.state(request)).runs[0].status).toBe('failed')
      } finally {
        await service.dispose()
      }
    })

    it.each([
      { reason: 'cancel', cleanupFailed: false },
      { reason: 'cancel', cleanupFailed: true },
      { reason: 'timeout', cleanupFailed: false },
      { reason: 'timeout', cleanupFailed: true }
    ] as const)(
      'settles Shell $reason once (cleanup failure: $cleanupFailed)',
      async ({ reason, cleanupFailed }) => {
        const root = await createStorageRoot()
        const repository = new NotebookRunRepository(root)
        const commitTerminalRun = vi.spyOn(repository, 'commitTerminalRun')
        const started = createDeferred<void>()
        const cancellation = new AbortController()
        const stopIdentity = {}
        const stdout = 'partial stdout'
        const stderr = 'partial stderr'
        const status = reason === 'cancel' ? 'cancelled' : 'timeout'
        const onStopFailure = vi.fn()
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot: root,
          dataRoot: root,
          projectId: 'default-project',
          repository,
          shellProcess: {
            execute: async (request) => {
              if (reason === 'cancel') {
                await new Promise<void>((resolve) => {
                  if (request.signal?.aborted) resolve()
                  else request.signal?.addEventListener('abort', () => resolve(), { once: true })
                  started.resolve()
                })
              }
              return {
                stdout,
                stderr,
                exitCode: null,
                ...(reason === 'cancel' ? { cancelled: true } : { timedOut: true }),
                shellCommandState: 'receipt-missing',
                ...(cleanupFailed
                  ? {
                      ownedTreeReaped: false,
                      stopIdentity,
                      stopFailure: { stage: 'process' }
                    }
                  : {})
              }
            }
          }
        })
        const scope = { sessionId: 'session-1', workspaceCwd: root }
        const execution = service.executeShell(
          { ...scope, command: 'long-running' },
          cancellation.signal,
          onStopFailure
        )
        const outcome = execution.catch((error: unknown) => error)
        try {
          if (reason === 'cancel') {
            await Promise.race([started.promise, execution])
            cancellation.abort()
          }
          const result = await execution
          const facts = { status, exitCode: null, shellCommandState: 'receipt-missing' }
          expect(result).toMatchObject({ ...facts, stdout, stderr })
          expect(result.shellCleanupFailure).toBe(cleanupFailed ? 'process' : undefined)
          if (reason === 'cancel' && cleanupFailed) {
            expect(onStopFailure).toHaveBeenCalledExactlyOnceWith(
              expect.any(NotebookExecutionStopError)
            )
            expect(onStopFailure.mock.calls[0][0]).toMatchObject({
              stop: { stage: 'process', processId: expect.any(String) }
            })
          } else expect(onStopFailure).not.toHaveBeenCalled()
          expect((await service.state(scope)).runs[0]).toMatchObject(facts)
          const durable = await repository.findExisting('default-project', scope.sessionId)
          expect(durable?.runs).toHaveLength(1)
          expect(durable?.runs[0]).toMatchObject({
            ...facts,
            outputs: [
              { type: 'stream', name: 'stdout', text: stdout },
              { type: 'stream', name: 'stderr', text: stderr }
            ]
          })
          expect(durable?.runs[0].shellCleanupFailure).toBe(cleanupFailed ? 'process' : undefined)
          expect(commitTerminalRun).toHaveBeenCalledOnce()
        } finally {
          cancellation.abort()
          await outcome
          await service.shutdownAll()
        }
      }
    )

    it.each([0, 7])(
      'keeps Shell receipt %d across foreground, background and saved history',
      async (exitCode) => {
        const root = await createStorageRoot()
        const repository = new NotebookRunRepository(root)
        const commit = vi.spyOn(repository, 'commitTerminalRun')
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot: root,
          dataRoot: root,
          projectId: 'default-project',
          repository,
          shellBackgroundExecutionEnabled: true,
          shellProcess: {
            execute: async (request) => ({
              stdout: 'command output',
              stderr: 'command diagnostics',
              exitCode,
              shellCommandState: 'receipt-complete',
              ...(request.command === 'cleanup fails'
                ? { ownedTreeReaped: false, stopFailure: { stage: 'files' } }
                : {})
            })
          }
        })
        const scope = { sessionId: 'session-1', workspaceCwd: root }
        const facts = {
          status: exitCode === 0 ? 'completed' : 'failed',
          exitCode,
          shellCommandState: 'receipt-complete'
        }
        const output = { stdout: 'command output', stderr: 'command diagnostics' }
        try {
          for (const cleanupFailed of [false, true]) {
            const request = {
              ...scope,
              command: cleanupFailed ? 'cleanup fails' : 'cleanup succeeds'
            }
            const foreground = await service.executeShell(request)
            const { runId } = await service.executeShellBackground(request)
            await service.waitForBackgroundRun(runId)
            const { run } = await service.getBackgroundRun({ ...scope, runId })
            const history = await new NotebookRunRepository(root).findExisting(
              'default-project',
              scope.sessionId
            )
            expect(foreground).toMatchObject({ ...facts, ...output })
            for (const record of [
              run,
              ...history!.runs.filter((entry) => [foreground.runId, runId].includes(entry.runId))
            ]) {
              expect(record).toMatchObject({ ...facts, text: output })
              expect(record.shellCleanupFailure).toBe(cleanupFailed ? 'files' : undefined)
            }
            expect(
              history?.runs.filter((entry) => [foreground.runId, runId].includes(entry.runId))
            ).toHaveLength(2)
            expect(foreground.shellCleanupFailure).toBe(cleanupFailed ? 'files' : undefined)
          }
          expect(commit).toHaveBeenCalledTimes(4)
        } finally {
          await service.dispose()
        }
      }
    )

    it('persists running Shell cancellation intent before Stop reaches the process', async () => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const started = createDeferred<void>()
      const cancellation = new AbortController()
      let observedAbort = false
      let finishCancellation!: () => void
      const cancellationGate = new Promise<void>((resolve) => {
        finishCancellation = resolve
      })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        shellProcess: {
          execute: (request) =>
            new Promise((resolve) => {
              const cancel = async (): Promise<void> => {
                observedAbort = true
                await cancellationGate
                resolve({
                  stdout: '',
                  stderr: 'Shell command was cancelled.',
                  exitCode: null,
                  cancelled: true
                })
              }
              if (request.signal?.aborted) void cancel()
              else request.signal?.addEventListener('abort', () => void cancel(), { once: true })
              started.resolve()
            })
        }
      })
      const scope = { sessionId: 'session-1', workspaceCwd: root }
      const cancellationWrite = vi.spyOn(repository, 'requestRunCancellation')
      const execution = service.executeShell(
        { ...scope, command: 'long-running' },
        cancellation.signal
      )
      const settled = execution.catch(() => undefined)
      let shutdown: ReturnType<typeof service.shutdown> | undefined
      try {
        // The process starts only after durable admission; avoid a one-second polling budget
        // for filesystem work on a contended CI runner.
        await Promise.race([started.promise, execution])
        expect((await service.state(scope)).runs[0]?.status).toBe('running')
        shutdown = service.shutdown(scope)
        await vi.waitFor(() => expect(observedAbort).toBe(true), { timeout: 5_000 })
        expect(cancellationWrite).toHaveBeenCalledOnce()
        const durable = await repository.loadOrCreate({
          projectId: 'default-project',
          sessionId: scope.sessionId,
          workspaceCwd: root,
          lane: createRootNotebookLane('default-project', scope.sessionId, 'root-frame-session-1')
        })
        expect(durable.runs[0]).toMatchObject({
          status: 'running',
          cancellationRequestedAt: expect.any(Number),
          cancellationReason: 'Notebook Session is shutting down.'
        })
        finishCancellation()
        await execution
        await shutdown
      } finally {
        cancellation.abort()
        finishCancellation()
        await settled
        await shutdown
        await service.dispose()
      }
    })

    it('rejects a direct micromamba install before spawning the shell command', async () => {
      const root = await createStorageRoot()
      const service = createShellService(root)

      const result = await service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'micromamba install --help'
      })

      expect(result).toMatchObject({
        stdout: '',
        exitCode: null,
        shellCommandState: 'not-submitted'
      })
      expect(result.stderr).toMatch(/manage_packages/)
      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.runs[0]).toMatchObject({ status: 'failed', script: 'micromamba install --help' })
    })

    it.each(
      [
        ['R install.packages', `Rscript -e 'install.packages()'`],
        ['Python pip', 'python -m pip install --help'],
        ['Python venv', 'python -m venv --help'],
        [
          'dynamic Python venv',
          'tool=python3; mode=-m; action=venv; "$tool" "$mode" "$action" analysis-env'
        ],
        ['uv', 'uv venv --help'],
        ['Poetry', 'poetry add --help']
      ].filter(([label]) => process.platform !== 'win32' || label !== 'dynamic Python venv')
    )('rejects %s package/environment mutation through bash_execute', async (_label, command) => {
      const root = await createStorageRoot()
      const service = createShellService(root)

      const result = await service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command
      })

      expect(result).toMatchObject({
        stdout: '',
        exitCode: null,
        shellCommandState: 'not-submitted'
      })
      expect(result.stderr).toMatch(/manage_packages/)
    })

    it('rejects direct file mutation under the managed runtime', async () => {
      const root = await createStorageRoot()
      const service = createShellService(root)
      const target = join(root, 'runtime', 'envs', 'default-r', 'conda-meta', 'missing.json')

      const result = await service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: `rm -f ${JSON.stringify(target)}`
      })

      expect(result).toMatchObject({
        stdout: '',
        exitCode: null,
        shellCommandState: 'not-submitted'
      })
      expect(result.stderr).toMatch(/managed runtime is read-only/i)
    })

    it.each([
      'Set-Location $env:OPEN_SCIENCE_RUNTIME_DIR; New-Item conda-meta\\pwn.json',
      'Remove-Item "$env:OPEN_SCIENCE_RUNTIME_DIR\\conda-meta\\history"'
    ])('uses the PowerShell runtime-write policy on Windows: %s', async (command) => {
      mockWindowsShellRuntime()
      const root = await createStorageRoot()
      // This portable unit test owns runtime-write policy, not OS parsing or process launch.
      const execute = vi.fn<NotebookShellProcess['execute']>()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        platform: 'win32',
        shellProcess: { execute }
      })

      const result = await service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command
      })

      expect(result).toMatchObject({
        stdout: '',
        exitCode: null,
        shellCommandState: 'not-submitted'
      })
      expect(result.stderr).toMatch(/managed runtime is read-only/i)
      expect(execute).not.toHaveBeenCalled()
    })

    it.skipIf(process.platform === 'win32')(
      'records a shell-created file as a working file for provenance',
      async () => {
        const root = await createStorageRoot()
        const service = createShellService(root)

        await service.executeShell({
          sessionId: 'session-1',
          workspaceCwd: root,
          command: "printf 'x,y\\n1,2\\n' > shell-output.csv"
        })

        const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
        expect(state.runs[0].workingFiles).toEqual([
          expect.objectContaining({
            relativePath: 'data/shell-output.csv',
            kind: 'other',
            size: 8,
            createdByRunId: state.runs[0].runId
          })
        ])
      }
    )

    // POSIX-only: reads env via the shell. bash must NOT inherit arbitrary host env (secrets), only an
    // allowlist + the handoff channel — so a leaked connector token / API key can't reach the shell.
    it.skipIf(process.platform === 'win32')(
      'scrubs host secrets from the bash environment, keeping only the allowlist + handoff dir',
      async () => {
        const root = await createStorageRoot()
        process.env.OPEN_SCIENCE_TEST_SECRET = 'super-secret-token'
        try {
          const service = new NotebookRuntimeService({
            memoryPolicy: healthyNotebookMemoryPolicy(),
            configRoot: root,
            dataRoot: root,
            projectId: 'default-project',
            repository: new NotebookRunRepository(root),
            platform: 'linux'
          })

          const result = await service.executeShell({
            sessionId: 'session-1',
            workspaceCwd: root,
            command:
              'echo "secret=[${OPEN_SCIENCE_TEST_SECRET}]"; echo "handoff=[${OPEN_SCIENCE_HANDOFF_DIR:+set}]"'
          })

          // The host secret is dropped; the workspace channel var is preserved.
          expect(result.stdout).toContain('secret=[]')
          expect(result.stdout).toContain('handoff=[set]')
        } finally {
          delete process.env.OPEN_SCIENCE_TEST_SECRET
        }
      }
    )

    it('returns the process non-zero exit code instead of throwing', async () => {
      const root = await createStorageRoot()
      const service = createShellService(root)

      const result = await service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: process.platform === 'win32' ? 'cmd.exe /d /c exit 3' : '(exit 3)'
      })

      expect(result.exitCode).toBe(3)

      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.runs[0]).toMatchObject({
        kernelKind: 'bash',
        script: process.platform === 'win32' ? 'cmd.exe /d /c exit 3' : '(exit 3)',
        status: 'failed'
      })
    })

    it('kills a command that outlasts the timeout and returns a non-normal result', async () => {
      const root = await createStorageRoot()
      const service = createShellService(root)

      const startedAt = Date.now()
      const result = await service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: 'sleep 30',
        timeoutMs: 100
      })
      const elapsedMs = Date.now() - startedAt

      // Settlement waits for the process-tree terminator. Hosted Windows taskkill of PowerShell
      // Start-Sleep plus durable admission can exceed ten seconds on hosted Windows.
      // Keep the bound below the command duration while still checking timeout status below.
      expect(elapsedMs).toBeLessThan(process.platform === 'win32' ? 20_000 : 10_000)
      expect(result.exitCode).not.toBe(0)

      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.runs[0]).toMatchObject({
        kernelKind: 'bash',
        script: 'sleep 30',
        status: 'timeout'
      })
    })

    it('retains shell variables across calls while keeping distinct run records', async () => {
      const root = await createStorageRoot()
      const service = createShellService(root)

      await service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: process.platform === 'win32' ? "$env:FOO='bar'" : 'FOO=bar'
      })
      const result = await service.executeShell({
        sessionId: 'session-1',
        workspaceCwd: root,
        command: process.platform === 'win32' ? 'Write-Output "[$env:FOO]"' : 'echo "[$FOO]"'
      })

      expect(result.stdout).toContain('[bar]')

      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      // Each executeShell call produces its own record: two calls, two distinct runIds.
      expect(state.runs).toHaveLength(2)
      expect(state.runs.every((run) => run.kernelKind === 'bash')).toBe(true)
      expect(new Set(state.runs.map((run) => run.runId)).size).toBe(2)
    })

    it('resets only the restarted lane shell and preserves targeted kernel restart isolation', async () => {
      const root = await createStorageRoot()
      const service = createShellService(root)
      const request = { sessionId: 'session-1', workspaceCwd: root }
      const other = { ...request, sessionId: 'session-2' }
      const set = process.platform === 'win32' ? '$value="kept"' : 'value=kept'
      const read =
        process.platform === 'win32' ? '[Console]::Write("[$value]")' : 'printf "[%s]" "${value-}"'
      await service.executeShell({ ...request, command: set })
      await service.executeShell({ ...other, command: set })
      await service.restart({ ...request, kernel: 'repl' })
      expect((await service.executeShell({ ...request, command: read })).stdout).toBe('[kept]')
      await service.restart(request)
      expect((await service.executeShell({ ...request, command: read })).stdout).toBe('[]')
      expect((await service.executeShell({ ...other, command: read })).stdout).toBe('[kept]')
    })

    // POSIX-only: relies on process-group signals and signal-0 process probes. Windows semantics
    // differ entirely and use taskkill-backed tree termination instead.
    it.skipIf(process.platform === 'win32')(
      'SIGKILLs a timed-out command that ignores SIGTERM instead of leaving it running',
      async () => {
        const root = await createStorageRoot()
        const service = createShellService(root)
        // A marker unique to this test run. It appears on both the shell and its real Node descendant,
        // so the observable contract requires the whole timed-out command tree to disappear.
        const marker = `os-notebook-shell-test-${randomUUID()}`
        const descendantPidPath = join(root, `${marker}.pid`)
        const quoteForShell = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`
        const descendantScript = "process.on('SIGTERM', () => {}); setTimeout(() => {}, 30_000)"
        const parentScript = [
          "const { spawn } = require('node:child_process')",
          "const { writeFileSync } = require('node:fs')",
          "process.on('SIGTERM', () => {})",
          `const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendantScript)}, ${JSON.stringify(marker)}], { stdio: 'ignore' })`,
          `writeFileSync(${JSON.stringify(descendantPidPath)}, String(child.pid))`,
          'setTimeout(() => {}, 30_000)'
        ].join('; ')
        const execution = service.executeShell({
          sessionId: 'session-1',
          workspaceCwd: root,
          // A foreground Node parent records its real descendant's PID. Both ignore SIGTERM, so
          // cleanup must escalate and reap the group without relying on forbidden shell detachment.
          command: `${quoteForShell(process.execPath)} -e ${quoteForShell(parentScript)}`,
          timeoutMs: 5_000
        })

        // Start the execution first, then require the descendant to be observable well before the
        // timeout. This prevents a loaded runner from taking the process-tree snapshot before the
        // fixture has spawned the process that the cleanup contract is meant to cover. Coverage
        // shards on Ubuntu can spend more than 1.5s before the descendant writes its pid.
        const readinessDeadline = Date.now() + 4_000
        let descendantPid: number | undefined
        while (descendantPid === undefined && Date.now() < readinessDeadline) {
          try {
            const candidate = Number((await readFile(descendantPidPath, 'utf8')).trim())
            if (Number.isInteger(candidate) && candidate > 0) descendantPid = candidate
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
          if (descendantPid === undefined) await new Promise((r) => setTimeout(r, 20))
        }
        if (descendantPid === undefined) {
          throw new Error(
            'timed-out shell descendant did not become ready before the fixture deadline'
          )
        }

        const result = await execution

        // The RPC promise must not settle until the whole command tree has finished teardown.
        expect(result.exitCode).toBeNull()

        // Probe the exact descendant instead of searching the process table. The former pgrep fixture
        // wrapped the query in `sh -c`, whose own argv contained the marker and self-matched on Linux.
        const descendantIsRunning = (): boolean => {
          try {
            process.kill(descendantPid, 0)
            return true
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
            throw error
          }
        }

        const stillRunning = descendantIsRunning()

        try {
          expect(stillRunning).toBe(false)
        } finally {
          // A RED run must not leak the process whose survival it proves.
          if (stillRunning) {
            try {
              process.kill(descendantPid, 'SIGKILL')
            } catch {
              // It exited between the final probe and cleanup.
            }
          }
        }
      },
      15_000
    )

    it('records distinct evidence for back-to-back same-Session calls', async () => {
      const root = await createStorageRoot()
      const service = createShellService(root)

      // Submit without awaiting between calls. Session admission serializes their shared writable root,
      // while durable run writes retain both identities and terminal results.
      const [okResult, failResult] = await Promise.all([
        service.executeShell({ sessionId: 'session-1', workspaceCwd: root, command: 'echo one' }),
        service.executeShell({
          sessionId: 'session-1',
          workspaceCwd: root,
          command: process.platform === 'win32' ? 'cmd.exe /d /c exit 5' : '(exit 5)'
        })
      ])

      expect(okResult.exitCode).toBe(0)
      expect(failResult.exitCode).toBe(5)

      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.runs).toHaveLength(2)
      expect(new Set(state.runs.map((run) => run.runId)).size).toBe(2)
      expect(new Set(state.runs.map((run) => run.cellId)).size).toBe(2)

      const statuses = state.runs.map((run) => run.status).sort()
      expect(statuses).toEqual(['completed', 'failed'])
      expect(state.runs.every((run) => run.kernelKind === 'bash')).toBe(true)
      expect(
        state.runs.every((run) => !run.fileEvidence?.reasonCodes.includes('observer-conflict'))
      ).toBe(true)
    })
  })

  it('returns null when a session has no persisted notebook run history', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })

    const reference = await service.getSessionReference({
      projectId: 'default-project',
      sessionId: 'never-used',
      workspaceCwd: '/workspace'
    })

    expect(reference).toBeNull()
  })

  describe('N05 project-scoped session references', () => {
    const states = ['live', 'persisted', 'absent'] as const

    it.each(states.flatMap((p) => states.map((q) => ({ p, q }))))(
      'keeps a shared session ID scoped to its project (P=$p, Q=$q)',
      async ({ p, q }) => {
        const root = await createStorageRoot()
        const makeService = (): NotebookRuntimeService =>
          new NotebookRuntimeService({
            memoryPolicy: healthyNotebookMemoryPolicy(),
            configRoot: root,
            dataRoot: root,
            projectId: 'project-p',
            repository: new NotebookRunRepository(root)
          })
        const projects = [
          { projectId: 'project-p', state: p },
          { projectId: 'project-q', state: q }
        ]
        const writer = makeService()
        const service = makeService()
        try {
          for (const { projectId, state } of projects) {
            if (state === 'absent') continue
            const workspaceCwd = join(root, projectId)
            await mkdir(workspaceCwd)
            await writer.state({ projectId, sessionId: 'shared-session', workspaceCwd })
          }
          await writer.shutdownAll()
          for (const { projectId, state } of projects) {
            if (state !== 'live') continue
            await service.state({
              projectId,
              sessionId: 'shared-session',
              workspaceCwd: join(root, projectId)
            })
          }

          // Include the omitted project ID: it must still resolve to the configured default.
          for (const requestedProjectId of [undefined, 'project-p', 'project-q']) {
            const projectId = requestedProjectId ?? 'project-p'
            const state = projectId === 'project-p' ? p : q
            const reference = await service.getSessionReference({
              projectId: requestedProjectId,
              sessionId: 'shared-session',
              workspaceCwd: join(root, projectId)
            })
            const notebookSessionRoot = join(root, 'notebooks', projectId, 'shared-session')
            expect.soft(reference).toEqual(
              state === 'absent'
                ? null
                : {
                    projectId,
                    sessionId: 'shared-session',
                    workspaceCwd: expect.any(String),
                    notebookSessionRoot,
                    dataRoot: join(notebookSessionRoot, 'data'),
                    runtimeRoot: getRuntimeRoot(root),
                    runJsonPath: join(notebookSessionRoot, 'run.json')
                  }
            )
            if (reference && state !== 'absent') {
              // Live references expose the execution cwd; persisted references expose workspaceCwd.
              // Both must belong to the requested project, regardless of the selected read source.
              expect
                .soft([join(root, projectId), join(notebookSessionRoot, 'data')])
                .toContain(reference.workspaceCwd)
            }
          }
        } finally {
          await writer.dispose()
          await service.dispose()
        }
      }
    )
  })

  it('rebuilds a session reference from persisted run.json without a live runtime session', async () => {
    const root = await createStorageRoot()

    // Execute against one service instance, then throw it away to simulate an app restart.
    const firstService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: 'done\n',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })

    await firstService.execute({
      projectId: 'default-project',
      sessionId: 'restored-session',
      workspaceCwd: '/workspace',
      code: "print('done')"
    })

    // A fresh service has no in-memory session, mirroring the state after relaunch.
    const restartedService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })

    const reference = await restartedService.getSessionReference({
      sessionId: 'restored-session',
      workspaceCwd: '/workspace'
    })

    expect(reference).toMatchObject({
      sessionId: 'restored-session',
      projectId: 'default-project',
      workspaceCwd: '/workspace',
      notebookSessionRoot: join(root, 'notebooks', 'default-project', 'restored-session'),
      dataRoot: join(root, 'notebooks', 'default-project', 'restored-session', 'data'),
      runtimeRoot: join(root, 'runtime'),
      runJsonPath: join(root, 'notebooks', 'default-project', 'restored-session', 'run.json')
    })
  })

  it('recovers an interrupted download by cleaning orphan staging + clearing the journal (WS13)', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = join(root, 'runtime')
    // Simulate a process killed mid-download: an orphan .incoming-* staging dir + its journal entry.
    const staging = join(runtimeRoot, 'packs', '.incoming-crashed')
    await mkdir(staging, { recursive: true })
    const journal = new RuntimeOperationJournal(operationJournalPath(runtimeRoot))
    await journal.begin({
      operationId: 'd',
      kind: 'download',
      runtimeId: 'python-3.12',
      phase: 'fetch',
      startedAt: 100,
      targetPath: staging
    })

    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    await service.recoverInterruptedOperations()

    // The orphan staging dir is removed and the journal entry is cleared (not reprocessed next boot).
    expect(existsSync(staging)).toBe(false)
    expect(await journal.pending()).toEqual([])
  })

  it('shares one startup recovery attempt across concurrent callers', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const originalReadState = RuntimeOperationJournal.prototype.readState
    let releaseRead!: () => void
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    const readState = vi
      .spyOn(RuntimeOperationJournal.prototype, 'readState')
      .mockImplementation(async function (this: RuntimeOperationJournal) {
        await readGate
        return originalReadState.call(this)
      })

    const first = service.recoverInterruptedOperations()
    await vi.waitFor(() => expect(readState).toHaveBeenCalledOnce())
    const second = service.recoverInterruptedOperations()

    await Promise.resolve()
    expect(readState).toHaveBeenCalledOnce()

    releaseRead()
    await Promise.all([first, second])

    // One healthy recovery reads once for the fail-closed preflight, once for reconciliation, and
    // once more before cache cleanup so a journal mutation during publication remains fail-closed.
    expect(readState).toHaveBeenCalledTimes(3)
    readState.mockRestore()
  })

  it('treats a missing startup journal as ready without blocking runtimes', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })

    await service.recoverInterruptedOperations()

    expect(service.isPrefixRecoveryBlocked(envPrefix(runtimeRoot, DEFAULT_PY_ENV))).toBe(false)
    expect(service.isPrefixRecoveryBlocked(envPrefix(runtimeRoot, DEFAULT_R_ENV))).toBe(false)
    expect(existsSync(operationJournalPath(runtimeRoot))).toBe(false)
  })

  it('wipes the pack download cache on startup so a restart does not resume a partial (WS13)', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = join(root, 'runtime')
    // A leftover partial download from a prior session: a .part (and a stale complete archive) in the
    // version/subdir-keyed .cache. The design requires "app closes → start from scratch", so startup
    // recovery must remove these rather than let a restart Range-resume them.
    const cache = join(runtimeRoot, 'packs', '.cache', '1', 'osx-arm64')
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, 'python-3.12.tar.zst.part'), Buffer.from('half'))
    await writeFile(join(cache, 'r-4.4.tar.zst'), Buffer.from('whole-but-orphaned'))

    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    await service.recoverInterruptedOperations()

    // The entire .cache is gone — neither the partial nor the orphaned archive survives the restart.
    expect(existsSync(join(runtimeRoot, 'packs', '.cache'))).toBe(false)
  })

  it('wipes the pack download cache even when the operation journal is corrupt (WS13)', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = join(root, 'runtime')
    // A corrupt journal makes recovery early-return (blocking all runtime writes). The .cache wipe must
    // still run — it is ordered BEFORE that early return — so a corrupt journal can't strand a prior
    // session's .part for a later fetch. (Correctness also holds via the per-session cache key; this
    // covers the housekeeping path the reviewer flagged as untested.)
    const cache = join(runtimeRoot, 'packs', '.cache', '1', 'osx-arm64')
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, 'python-3.12.tar.zst.part'), Buffer.from('half'))
    await writeFile(operationJournalPath(runtimeRoot), 'not-json{{{')

    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    await service.recoverInterruptedOperations()

    expect(existsSync(join(runtimeRoot, 'packs', '.cache'))).toBe(false)
  })

  it('reconciles a stale running run to interrupted on first load after a crash (WS12)', async () => {
    const root = await createStorageRoot()

    // Simulate a prior process that died mid-run: persist a run left in 'running'.
    const priorRepo = new NotebookRunRepository(root)
    await priorRepo.loadOrCreate({
      projectId: 'default-project',
      sessionId: 'crashed',
      lane: createRootNotebookLane('default-project', 'crashed', 'root-frame-crashed'),
      workspaceCwd: '/workspace'
    })
    await priorRepo.appendRun({
      projectId: 'default-project',
      sessionId: 'crashed',
      lane: createRootNotebookLane('default-project', 'crashed', 'root-frame-crashed'),
      run: {
        runId: 'run-1',
        cellId: 'cell-1',
        source: 'agent',
        kernelKind: 'python',
        script: 'long()',
        status: 'running',
        startedAt: 100,
        text: { stdout: '', stderr: '', traceback: '', plain: [] },
        outputs: [],
        artifacts: [],
        workingFiles: []
      }
    })

    // Startup recovery reconciles the stale run before any renderer or caller opens the Session.
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    await service.recoverInterruptedOperations()
    const recoveredBeforeSessionOpen = await new NotebookRunRepository(root).findExisting(
      'default-project',
      'crashed'
    )
    expect(recoveredBeforeSessionOpen?.runs[0]).toMatchObject({
      runId: 'run-1',
      status: 'interrupted',
      interruptionReason: 'app-terminated'
    })

    const state = await service.state({ sessionId: 'crashed', workspaceCwd: '/workspace' })
    expect(state.runs[0]).toMatchObject({
      runId: 'run-1',
      status: 'interrupted',
      interruptionReason: 'app-terminated'
    })
  })

  it('replays a recovered background Run through durable Agent result delivery', async () => {
    const root = await createStorageRoot()
    const lane = createRootNotebookLane(
      'default-project',
      'crashed-background',
      'root-frame-crashed-background'
    )
    const priorRepository = new NotebookRunRepository(root)
    await priorRepository.loadOrCreate({
      projectId: 'default-project',
      sessionId: 'crashed-background',
      workspaceCwd: root,
      lane
    })
    const queuedRun = {
      runId: 'background-run-1',
      executionMode: 'background' as const,
      submissionIdentity: 'background-submission-1',
      submissionFingerprint: 'a'.repeat(64),
      cellId: 'cell-1',
      source: 'agent' as const,
      kernelKind: 'python' as const,
      script: 'long_running_analysis()',
      status: 'queued' as const,
      startedAt: 100,
      text: { stdout: '', stderr: '', traceback: '', plain: [] },
      outputs: [],
      artifacts: [],
      workingFiles: []
    }
    await priorRepository.appendOrGetRun({
      projectId: 'default-project',
      sessionId: 'crashed-background',
      lane,
      run: queuedRun
    })
    await priorRepository.transitionRun({
      projectId: 'default-project',
      sessionId: 'crashed-background',
      lane,
      expectedStatus: 'queued',
      run: { ...queuedRun, status: 'running' }
    })
    const onBackgroundRunTerminal = vi.fn(async () => undefined)
    const executorFactory = vi.fn()
    const createService = (): NotebookRuntimeService =>
      new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        executorFactory,
        onBackgroundRunTerminal
      })

    await createService().recoverInterruptedOperations()
    await createService().recoverInterruptedOperations()

    expect(onBackgroundRunTerminal).toHaveBeenCalledTimes(2)
    expect(onBackgroundRunTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceKind: 'local-run',
        sourceId: 'background-run-1',
        projectId: 'default-project',
        sessionId: 'crashed-background'
      })
    )
    expect(executorFactory).not.toHaveBeenCalled()
  })

  it('recovers an admitted REPL run as interrupted without redispatching stale control work', async () => {
    const root = await createStorageRoot()
    const lane = createRootNotebookLane(
      'default-project',
      'crashed-repl',
      'root-frame-crashed-repl'
    )
    const priorRepository = new NotebookRunRepository(root)
    await priorRepository.loadOrCreate({
      projectId: 'default-project',
      sessionId: 'crashed-repl',
      lane,
      workspaceCwd: root
    })
    await priorRepository.appendOrGetRun({
      projectId: 'default-project',
      sessionId: 'crashed-repl',
      lane,
      run: {
        runId: 'repl-run-1',
        submissionIdentity: 'repl-submission-1',
        submissionFingerprint: 'a'.repeat(64),
        admittedAt: 100,
        kernelEpochId: 'repl-epoch-1',
        frozenRuntimeTarget: {
          language: 'repl',
          environment: 'control-plane',
          processKey: 'repl'
        },
        cellId: 'repl-repl-run-1',
        source: 'agent',
        inputKind: 'cell',
        kernelKind: 'repl',
        script: 'globalThis.staleWriter = true',
        status: 'queued',
        startedAt: 100,
        cwdBefore: root,
        text: { stdout: '', stderr: '', traceback: '', plain: [] },
        outputs: [],
        artifacts: [],
        workingFiles: [],
        inputFiles: []
      }
    })
    const execute = vi.fn()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({ execute, shutdown: async () => ({ reaped: true }) })
    })

    await service.recoverInterruptedOperations()

    const recovered = await new NotebookRunRepository(root).findExisting(
      'default-project',
      'crashed-repl'
    )
    expect(recovered?.runs[0]).toMatchObject({
      runId: 'repl-run-1',
      status: 'interrupted',
      interruptionReason: 'app-terminated'
    })
    expect(execute).not.toHaveBeenCalled()
    await expect(
      service.state({ sessionId: 'crashed-repl', workspaceCwd: root })
    ).resolves.toMatchObject({
      runs: [expect.objectContaining({ status: 'interrupted' })]
    })
  })

  it('keeps a live root-Frame control run running when the renderer reads Session state', async () => {
    const root = await createStorageRoot()
    const executionStarted = createDeferred<void>()
    const releaseExecution = createDeferred<void>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executionStarted.resolve()
          await releaseExecution.promise
          return {
            status: 'completed',
            stdout: 'done\n',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const sessionId = 'codex-session'
    const rootFrameId = 'root-frame-pending-session-1'
    const executing = service.executeControl({
      projectId: 'default-project',
      sessionId,
      workspaceCwd: '/workspace',
      code: 'await host.mcp("pubmed", "search_articles", {})',
      executionInvocationId: 'invocation-1',
      provenanceContext: {
        rootFrameId,
        agentFrameId: rootFrameId,
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'prompt-1'
      }
    })

    await executionStarted.promise
    try {
      const state = await service.state({
        projectId: 'default-project',
        sessionId,
        workspaceCwd: '/workspace'
      })

      expect(state.runs).toContainEqual(
        expect.objectContaining({
          executionInvocationId: 'invocation-1',
          status: 'running'
        })
      )
    } finally {
      releaseExecution.resolve()
      await executing
    }
  })

  it('keeps root-Frame provenance when renderer state creates the Session owner first', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: 'done\n',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    const sessionId = 'codex-session'
    const rootFrameId = 'root-frame-pending-session-1'

    await service.state({
      projectId: 'default-project',
      sessionId,
      workspaceCwd: '/workspace'
    })
    await service.executeControl({
      projectId: 'default-project',
      sessionId,
      workspaceCwd: '/workspace',
      code: 'await host.mcp("pubmed", "search_articles", {})',
      executionInvocationId: 'invocation-1',
      provenanceContext: {
        rootFrameId,
        agentFrameId: rootFrameId,
        messageBranchId: 'branch-1',
        runtimeSegmentId: 'runtime-1',
        promptMessageId: 'prompt-1'
      }
    })

    const state = await service.state({
      projectId: 'default-project',
      sessionId,
      workspaceCwd: '/workspace'
    })
    expect(state.runs).toContainEqual(
      expect.objectContaining({
        executionInvocationId: 'invocation-1',
        agentFrameId: rootFrameId,
        rootFrameId
      })
    )

    const frameSummary = await service.state({
      projectId: 'default-project',
      sessionId,
      workspaceCwd: '/workspace',
      historySummaryFrameId: rootFrameId
    })
    expect(frameSummary.historySummary).toMatchObject({
      agentFrameId: rootFrameId,
      runCount: 1
    })
  })

  it.each([
    ['python', 'r', false],
    ['r', 'python', false],
    ['python', 'r', true],
    ['r', 'python', true],
    ['r', undefined, false],
    ['r', undefined, true]
  ] as const)(
    'reuses a cell from %s with requested language %s and consistent execution and history (queued=%s)',
    async (oldLanguage, requestedLanguage, queued) => {
      const newLanguage = requestedLanguage ?? oldLanguage
      const root = await createStorageRoot()
      const blockerStarted = createDeferred<void>()
      const releaseBlocker = createDeferred<void>()
      const execute = vi.fn(
        async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => {
          if (request.code === '# blocker') {
            blockerStarted.resolve()
            await releaseBlocker.promise
          }
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        }
      )
      const repository = new NotebookRunRepository(root)
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        executorFactory: () => ({ execute, shutdown: async () => ({ reaped: true }) })
      })
      const request = { sessionId: 'session-1', workspaceCwd: root, cellId: 'cell-b' }
      const code = { python: 'x = 42', r: 'x <- 42' }
      const writeCell = async (language: NotebookLanguage): Promise<void> => {
        const begin = await service.beginCodeCell({ ...request, language })
        await service.appendCodeCell({ ...request, writeId: begin.writeId, delta: code[language] })
        await service.finishCodeCell({ ...request, writeId: begin.writeId })
      }
      await writeCell(oldLanguage)

      const pending: Array<Promise<unknown>> = []
      let enqueue: ReturnType<typeof vi.spyOn> | undefined
      try {
        if (queued) {
          pending.push(
            service.execute({
              ...request,
              cellId: 'blocker',
              language: oldLanguage,
              code: '# blocker'
            })
          )
          await blockerStarted.promise
          // Real durable admission may exceed vi.waitFor's one-second default under CI load.
          const appendRun = repository.appendOrGetRun.bind(repository)
          vi.spyOn(repository, 'appendOrGetRun').mockImplementationOnce(async (input) => {
            await new Promise((resolve) => setTimeout(resolve, 1250))
            return appendRun(input)
          })
          // Data runs have no public queued-state projection. Observe the existing queue entry
          // without replacing its behavior so rewriting happens strictly after admission.
          const admitted = createDeferred<void>()
          const enqueueExecution = NotebookSessionAggregate.prototype.enqueueExecution
          enqueue = vi.spyOn(NotebookSessionAggregate.prototype, 'enqueueExecution')
          enqueue.mockImplementation(function (
            this: NotebookSessionAggregate,
            ...args: Parameters<typeof enqueueExecution>
          ) {
            const result = enqueueExecution.apply(this, args)
            admitted.resolve()
            return result
          })
          const queuedRun = service.runCell(request)
          pending.push(queuedRun)
          await Promise.race([admitted.promise, queuedRun])
          expect(enqueue).toHaveBeenCalledTimes(1)
          enqueue.mockRestore()
          await expect(
            service.beginCodeCell({ ...request, language: requestedLanguage })
          ).rejects.toThrow('Notebook cell is queued or running: cell-b')
          const rejected = await service.state(request)
          expect(rejected.cells.find((cell) => cell.id === request.cellId)).toMatchObject({
            language: oldLanguage,
            code: code[oldLanguage]
          })
          releaseBlocker.resolve()
          await Promise.all(pending)
        }

        const begin = await service.beginCodeCell({ ...request, language: requestedLanguage })
        const receiving = await service.state(request)
        await service.appendCodeCell({
          ...request,
          writeId: begin.writeId,
          delta: code[newLanguage]
        })
        await service.finishCodeCell({ ...request, writeId: begin.writeId })
        const written = await service.state(request)

        const result = await service.runCell(request)
        const state = await service.state(request)

        expect.soft(execute.mock.calls.at(-1)?.[0]).toMatchObject({
          language: newLanguage,
          code: code[newLanguage]
        })
        expect.soft(receiving.cells.find((cell) => cell.id === request.cellId)).toMatchObject({
          language: newLanguage,
          code: '',
          status: 'receiving-code'
        })
        expect.soft(written.cells.find((cell) => cell.id === request.cellId)).toMatchObject({
          language: newLanguage,
          code: code[newLanguage]
        })
        expect.soft(result.status).toBe('completed')
        expect.soft(state.runs.find((run) => run.runId === result.runId)).toMatchObject({
          kernelKind: newLanguage,
          script: code[newLanguage]
        })
        if (queued) {
          expect.soft(execute.mock.calls[1][0]).toMatchObject({
            language: oldLanguage,
            code: code[oldLanguage]
          })
          expect.soft(state.runs.filter((run) => run.cellId === request.cellId)).toMatchObject([
            { kernelKind: oldLanguage, script: code[oldLanguage] },
            { kernelKind: newLanguage, script: code[newLanguage] }
          ])
        }
      } finally {
        enqueue?.mockRestore()
        releaseBlocker.resolve()
        await Promise.allSettled(pending)
      }
    }
  )

  it('serializes overlapping runs on the shared interpreter instead of failing the second', async () => {
    const root = await createStorageRoot()
    let active = 0
    let maxConcurrent = 0
    const releases: Array<() => void> = []
    const executedCodes: string[] = []
    const repository = new NotebookRunRepository(root)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executedCodes.push(request.code)
          active += 1
          maxConcurrent = Math.max(maxConcurrent, active)

          // Mirror the real single-slot executor: a second concurrent execution is rejected.
          if (active > 1) {
            active -= 1
            throw new Error('Notebook execution is already running.')
          }

          // Hold this execution open so a second run can attempt to overlap with it.
          await new Promise<void>((resolve) => releases.push(resolve))
          active -= 1

          return {
            status: 'completed',
            stdout: `${request.code}\n`,
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: [],
            workingFiles: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    const submit = (code: string): Promise<unknown> =>
      service.execute({
        projectId: 'default-project',
        sessionId: 'session-1',
        workspaceCwd: '/workspace',
        code,
        source: 'user'
      })

    const first = submit("print('a')")
    // Wait until the first run has actually entered the executor and is holding the single slot.
    await vi.waitFor(() => expect(releases).toHaveLength(1), {
      timeout: 10_000,
      interval: 50
    })

    // Exercise slow durable admission instead of assuming it completes within a fixed sleep.
    const appendRun = repository.appendOrGetRun.bind(repository)
    vi.spyOn(repository, 'appendOrGetRun').mockImplementationOnce(async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 1250))
      return appendRun(input)
    })

    const second = submit("print('b')")
    // Observe durable admission before asserting that the second run cannot enter the executor.
    const queuedState = await vi.waitFor(
      async () => {
        const state = await service.state({
          projectId: 'default-project',
          sessionId: 'session-1',
          workspaceCwd: '/workspace'
        })
        expect(state.runs).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ script: "print('b')", status: 'queued' })
          ])
        )
        return state
      },
      { timeout: 5000 }
    )
    expect(releases).toHaveLength(1)
    const queuedCell = queuedState.cells.find((cell) => cell.code === "print('b')")
    expect(queuedCell).toBeDefined()
    await expect(
      service.beginCodeCell({
        sessionId: 'session-1',
        workspaceCwd: '/workspace',
        cellId: queuedCell!.id,
        language: 'python'
      })
    ).rejects.toThrow(`Notebook cell is queued or running: ${queuedCell!.id}`)

    // Drain the first run; the second should then take the freed slot and run on its own.
    releases[0]()
    await vi.waitFor(() => expect(releases).toHaveLength(2))
    releases[1]()

    const [firstSummary, secondSummary] = (await Promise.all([first, second])) as Array<{
      status: string
    }>

    expect(maxConcurrent).toBe(1)
    expect(executedCodes).toEqual(["print('a')", "print('b')"])
    expect(firstSummary.status).toBe('completed')
    expect(secondSummary.status).toBe('completed')

    const rawRunJson = await readFile(
      join(root, 'notebooks', 'default-project', 'session-1', 'run.json'),
      'utf8'
    )
    const document = JSON.parse(rawRunJson) as Awaited<
      ReturnType<NotebookRunRepository['loadOrCreate']>
    >
    expect(document.runs).toHaveLength(2)
    expect(document.runs.every((run) => run.status === 'completed')).toBe(true)
  })

  it('settles a cancelled queued run before the active interpreter execution finishes', async () => {
    const root = await createStorageRoot()
    const executionStarted = createDeferred<void>()
    const releaseExecution = createDeferred<void>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executionStarted.resolve()
          await releaseExecution.promise
          return {
            status: 'completed',
            stdout: `${request.code}\n`,
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: [],
            workingFiles: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const first = service.execute({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: 'long_running_analysis()'
    })
    await executionStarted.promise

    const cancellation = new AbortController()
    const queued = service.execute(
      {
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'should_not_run()'
      },
      cancellation.signal
    )
    await vi.waitFor(async () => {
      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.cells).toHaveLength(2)
    })
    cancellation.abort()

    await expect(queued).resolves.toMatchObject({ status: 'cancelled' })
    const queuedState = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(queuedState.runs).toHaveLength(2)
    expect(queuedState.runs).toContainEqual(
      expect.objectContaining({ script: 'should_not_run()', status: 'cancelled' })
    )
    expect(queuedState.cells[1]).toMatchObject({
      code: 'should_not_run()',
      status: 'cancelled'
    })
    const persisted = await new NotebookRunRepository(root).findExisting(
      'default-project',
      'session-1'
    )
    expect(persisted?.runs.find((run) => run.script === 'should_not_run()')).toMatchObject({
      status: 'cancelled',
      kernelDispatched: false
    })

    releaseExecution.resolve()
    await expect(first).resolves.toMatchObject({ status: 'completed' })
  })

  it('returns a durable background receipt before Python execution completes and exposes its result', async () => {
    const root = await createStorageRoot()
    const executionStarted = createDeferred<void>()
    const releaseExecution = createDeferred<void>()
    const onBackgroundRunAdmitted = vi.fn(async () => undefined)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      backgroundExecutionEnabled: true,
      onBackgroundRunAdmitted,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executionStarted.resolve()
          await releaseExecution.promise
          return {
            status: 'completed',
            stdout: 'finished\n',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    const receipt = await service.executeBackground({
      projectId: 'default-project',
      sessionId: 'session-background',
      workspaceCwd: root,
      code: 'long_running_analysis()',
      language: 'python',
      background: true,
      executionInvocationId: 'submission-background-1'
    })

    expect(receipt).toMatchObject({
      executionType: 'python-notebook-run',
      projectId: 'default-project',
      sessionId: 'session-background',
      status: expect.stringMatching(/queued|running/),
      lifecycleScope: 'app-process',
      submissionIdentity: 'submission-background-1'
    })
    expect(receipt).toHaveProperty('runId')
    expect(onBackgroundRunAdmitted).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceKind: 'local-run',
        sourceId: receipt.runId,
        projectId: 'default-project',
        sessionId: 'session-background'
      })
    )
    await executionStarted.promise
    await expect(
      service.getBackgroundRun({
        projectId: 'default-project',
        sessionId: 'session-background',
        workspaceCwd: root,
        runId: receipt.runId
      })
    ).resolves.toMatchObject({ receipt: { runId: receipt.runId }, run: { status: 'running' } })

    releaseExecution.resolve()
    await service.waitForBackgroundRun(receipt.runId)
    await expect(
      service.getBackgroundRun({
        projectId: 'default-project',
        sessionId: 'session-background',
        workspaceCwd: root,
        submissionIdentity: 'submission-background-1'
      })
    ).resolves.toMatchObject({
      receipt: { runId: receipt.runId },
      run: { status: 'completed', text: { stdout: 'finished\n' } }
    })
  })

  it.each([false, true])(
    'keeps direct Notebook Run history on its original branch (switch before dispatch=%s)',
    async (switchBranch) => {
      const root = await createStorageRoot()
      const scope = {
        projectId: 'default-project',
        sessionId: 'session-branch',
        workspaceCwd: root
      }
      const branchId = 'branch-original'
      const otherBranchId = 'branch-other'
      const submissionIdentity = 'direct-notebook-request'
      let activeBranchId = branchId
      const execute = vi.fn(
        async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '42\n',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        })
      )
      const options = {
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: scope.projectId,
        backgroundExecutionEnabled: true
      }
      const service = new NotebookRuntimeService({
        ...options,
        repository: new NotebookRunRepository(root),
        executorFactory: () => ({ execute, shutdown: async () => ({ reaped: true }) }),
        onBackgroundRunAdmitted: async () => {
          if (switchBranch) activeBranchId = otherBranchId
        }
      })
      const receipt = await directNotebookExecutionScope.run(
        {
          branchId,
          approve: async () => true,
          assertActiveBranch: async () => {
            if (activeBranchId !== branchId) throw new Error('Session branch changed.')
          }
        },
        () =>
          service.executeBackground({
            ...scope,
            branchId,
            language: 'python',
            code: 'print(42)',
            background: true,
            executionInvocationId: submissionIdentity
          })
      )
      await service.waitForBackgroundRun(receipt.runId)
      await service.shutdown(scope)
      const reopened = new NotebookRuntimeService({
        ...options,
        repository: new NotebookRunRepository(root)
      })
      await expect(reopened.readAgentRunIndex(scope)).resolves.toEqual([
        expect.objectContaining({ runId: receipt.runId, messageBranchId: branchId })
      ])
      await expect(
        reopened.getBackgroundRun({ ...scope, branchId: otherBranchId, submissionIdentity })
      ).rejects.toMatchObject({ detail: { code: 'BACKGROUND_RUN_NOT_FOUND' } })
      await expect(
        reopened.getBackgroundRun({ ...scope, branchId, submissionIdentity })
      ).resolves.toMatchObject({
        receipt: { runId: receipt.runId },
        run: { status: switchBranch ? 'failed' : 'completed', messageBranchId: branchId }
      })
      expect(execute).toHaveBeenCalledTimes(switchBranch ? 0 : 1)
    }
  )

  it('returns a durable background receipt before REPL execution completes and preserves its lane result', async () => {
    const root = await createStorageRoot()
    const executionStarted = createDeferred<void>()
    const releaseExecution = createDeferred<void>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      backgroundExecutionEnabled: true,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executionStarted.resolve()
          await releaseExecution.promise
          return {
            status: 'completed',
            stdout: 'globalThis.answer = 42\n',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    const receipt = await service.executeControlBackground({
      projectId: 'default-project',
      sessionId: 'session-repl-background',
      workspaceCwd: root,
      code: 'globalThis.answer = 42',
      background: true,
      executionInvocationId: 'submission-repl-background-1'
    })

    expect(receipt).toMatchObject({
      executionType: 'javascript-repl',
      projectId: 'default-project',
      sessionId: 'session-repl-background',
      status: expect.stringMatching(/queued|running/),
      lifecycleScope: 'app-process',
      submissionIdentity: 'submission-repl-background-1'
    })
    await executionStarted.promise
    await expect(
      service.getBackgroundRun({
        projectId: 'default-project',
        sessionId: 'session-repl-background',
        workspaceCwd: root,
        runId: receipt.runId
      })
    ).resolves.toMatchObject({ run: { kernelKind: 'repl', status: 'running' } })

    releaseExecution.resolve()
    await service.waitForBackgroundRun(receipt.runId)
    await expect(
      service.getBackgroundRun({
        projectId: 'default-project',
        sessionId: 'session-repl-background',
        workspaceCwd: root,
        submissionIdentity: 'submission-repl-background-1'
      })
    ).resolves.toMatchObject({
      receipt: { runId: receipt.runId, executionType: 'javascript-repl' },
      run: { status: 'completed', text: { stdout: 'globalThis.answer = 42\n' } }
    })
  })

  it.each(['rpc', 'file-context'] as const)(
    'cancels a background REPL during %s preparation without dispatching or losing the lane',
    async (preparation) => {
      const root = await createStorageRoot()
      const preparing = createDeferred<void>()
      const release = createDeferred<void>()
      const prepare = async (): Promise<undefined> => {
        preparing.resolve()
        await release.promise
        return undefined
      }
      const execute = vi.fn(async (request: NotebookExecutionRequest) => ({
        status: 'completed' as const,
        stdout: request.code,
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: []
      }))
      const repository = new NotebookRunRepository(root)
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        backgroundExecutionEnabled: true,
        ...(preparation === 'rpc'
          ? {
              getMcpRpcConnection: async () => {
                await prepare()
                return { endpoint: 'http://127.0.0.1:1', token: 'test-token' }
              }
            }
          : {
              dependencyAnalyzer: {
                project: async () => ({ stalenessByRunId: {}, invalidatedByRunId: {} }),
                sourceFileAccessContext: prepare
              }
            }),
        executorFactory: () => ({ execute, shutdown: async () => ({ reaped: true }) })
      })
      const request = { sessionId: 'session-repl-preparation', workspaceCwd: root }
      const receipt = await service.executeControlBackground({
        ...request,
        code: 'must not execute',
        background: true
      })
      await preparing.promise
      const abort = vi.spyOn(AbortController.prototype, 'abort')
      const cancelled = service.cancelBackgroundRun({ ...request, runId: receipt.runId })
      // Wait for the public cancel path to deliver its signal before releasing preparation.
      try {
        await vi.waitFor(() => expect(abort).toHaveBeenCalled())
      } finally {
        abort.mockRestore()
        release.resolve()
      }
      await expect(cancelled).resolves.toMatchObject({
        run: { status: 'cancelled', kernelDispatched: false }
      })
      expect(execute).not.toHaveBeenCalled()
      expect(service.getProjectActivity({ projectId: 'default-project' }).kernels).toEqual([
        expect.objectContaining({ kind: 'repl', status: 'idle' })
      ])
      await expect(
        service.cancelBackgroundRun({ ...request, runId: receipt.runId })
      ).resolves.toMatchObject({ run: { status: 'cancelled' } })
      expect(
        (await repository.findExisting('default-project', request.sessionId))?.runs[0]
      ).toMatchObject({ status: 'cancelled', kernelDispatched: false })
      await expect(
        service.executeControl({ ...request, code: 'return 42' })
      ).resolves.toMatchObject({
        status: 'completed',
        stdout: 'return 42'
      })
      expect(execute).toHaveBeenCalledOnce()
    }
  )

  it('cancels a background REPL idempotently and reports persistent namespace loss', async () => {
    const root = await createStorageRoot()
    const dispatched = createDeferred<void>()
    let executions = 0
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      backgroundExecutionEnabled: true,
      executorFactory: () => ({
        execute: (request) => {
          executions += 1
          dispatched.resolve()
          return new Promise<NotebookExecutionResult>((resolve) => {
            request.signal?.addEventListener(
              'abort',
              () =>
                resolve({
                  status: 'cancelled',
                  kernelDispatched: true,
                  stdout: '',
                  stderr: 'REPL stopped; the persistent namespace was terminated.',
                  traceback: '',
                  cwdAfter: request.cwd,
                  outputs: []
                }),
              { once: true }
            )
          })
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const request = {
      projectId: 'default-project',
      sessionId: 'session-repl-cancel',
      workspaceCwd: root,
      code: 'await neverSettles()',
      background: true,
      executionInvocationId: 'submission-repl-cancel'
    }

    const receipt = await service.executeControlBackground(request)
    const recovered = await service.executeControlBackground(request)
    expect(recovered.runId).toBe(receipt.runId)
    await dispatched.promise

    const cancelled = await service.cancelBackgroundRun({ ...request, runId: receipt.runId })
    expect(cancelled).toMatchObject({
      receipt: { executionType: 'javascript-repl' },
      run: {
        status: 'cancelled',
        text: { stderr: 'REPL stopped; the persistent namespace was terminated.' }
      }
    })
    await expect(
      service.cancelBackgroundRun({ ...request, runId: receipt.runId })
    ).resolves.toMatchObject({ run: { status: 'cancelled' } })
    expect(executions).toBe(1)
  })

  it('keeps background and later foreground REPL work on one FIFO lane', async () => {
    const root = await createStorageRoot()
    const firstDispatched = createDeferred<void>()
    const releaseFirst = createDeferred<void>()
    const entered: string[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      backgroundExecutionEnabled: true,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          entered.push(request.code)
          if (request.code === 'globalThis.order = [1]') {
            firstDispatched.resolve()
            await releaseFirst.promise
          }
          return {
            status: 'completed',
            stdout: request.code,
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const base = {
      sessionId: 'session-repl-fifo',
      workspaceCwd: root,
      background: true
    }

    const first = await service.executeControlBackground({
      ...base,
      code: 'globalThis.order = [1]',
      executionInvocationId: 'submission-repl-fifo-1'
    })
    await firstDispatched.promise
    const second = await service.executeControlBackground({
      ...base,
      code: 'globalThis.order.push(2)',
      executionInvocationId: 'submission-repl-fifo-2'
    })
    const foreground = service.executeControl({
      sessionId: base.sessionId,
      workspaceCwd: root,
      code: 'globalThis.order.push(3)'
    })

    await expect(service.getBackgroundRun({ ...base, runId: second.runId })).resolves.toMatchObject(
      { run: { status: 'queued' } }
    )
    expect(entered).toEqual(['globalThis.order = [1]'])

    releaseFirst.resolve()
    await Promise.all([
      service.waitForBackgroundRun(first.runId),
      service.waitForBackgroundRun(second.runId),
      foreground
    ])
    expect(entered).toEqual([
      'globalThis.order = [1]',
      'globalThis.order.push(2)',
      'globalThis.order.push(3)'
    ])
  })

  it.each(
    (['executeBackground', 'executeControlBackground', 'executeShellBackground'] as const).flatMap(
      (method) => ['submission-aborted', undefined].map((identity) => [method, identity] as const)
    )
  )(
    'keeps %s admission recovery usable with identity %s',
    async (method, executionInvocationId) => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const admissionReached = createDeferred<void>()
      const releaseAdmission = createDeferred<void>()
      const appendOrGetRun = repository.appendOrGetRun.bind(repository)
      vi.spyOn(repository, 'appendOrGetRun').mockImplementation(async (request) => {
        admissionReached.resolve()
        await releaseAdmission.promise
        if (method === 'executeShellBackground') throw new Error('Admission storage unavailable')
        return appendOrGetRun(request)
      })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        backgroundExecutionEnabled: true
      })
      const cancellation = new AbortController()
      const submission = service[method](
        {
          sessionId: 'session-background-aborted',
          workspaceCwd: root,
          code: 'must_not_run()',
          command: 'must_not_run',
          background: true,
          executionInvocationId
        },
        cancellation.signal
      )
      await admissionReached.promise
      cancellation.abort(new Error('MCP disconnected before admission'))
      releaseAdmission.resolve()

      await expect(submission).rejects.toMatchObject({
        message: expect.stringContaining(
          method === 'executeShellBackground'
            ? 'Admission storage unavailable'
            : 'MCP disconnected before admission'
        ),
        detail: {
          code: 'BACKGROUND_RUN_ADMISSION_FAILED',
          stage: 'pre-admission',
          retryable: Boolean(executionInvocationId),
          hint: executionInvocationId
            ? expect.stringContaining('Query background_run with this submissionIdentity')
            : expect.stringContaining('No Run lookup identity is available')
        }
      })
      const document = await repository.findAnyExisting(
        'default-project',
        'session-background-aborted'
      )
      expect(document?.runs).toEqual([])
    }
  )

  it('queries a provisional root Frame by its persisted owner and acknowledges a terminal result', async () => {
    const root = await createStorageRoot()
    const onBackgroundRunObserved = vi.fn(async () => 'suppressed' as const)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      backgroundExecutionEnabled: true,
      onBackgroundRunObserved,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: 'done',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    const provisionalRootFrameId = 'root-frame-pending-session-1'
    const receipt = await service.executeBackground({
      sessionId: 'canonical-session',
      workspaceCwd: root,
      code: 'root_work()',
      background: true,
      executionInvocationId: 'root-submission',
      provenanceContext: {
        rootFrameId: provisionalRootFrameId,
        agentFrameId: provisionalRootFrameId,
        messageBranchId: 'root-branch',
        runtimeSegmentId: 'root-segment',
        promptMessageId: 'root-prompt'
      }
    })
    await service.waitForBackgroundRun(receipt.runId)

    await expect(
      service.getBackgroundRun(
        {
          sessionId: 'canonical-session',
          workspaceCwd: root,
          runId: receipt.runId,
          agentFrameId: provisionalRootFrameId
        },
        { consumer: 'agent' }
      )
    ).resolves.toMatchObject({
      run: { runId: receipt.runId, status: 'completed' },
      followUpDelivery: 'suppressed'
    })
    expect(onBackgroundRunObserved).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceKind: 'local-run',
        sourceId: receipt.runId,
        sessionId: 'canonical-session'
      })
    )
  })

  it('keeps follow-up delivery pending for a nonterminal Agent query', async () => {
    const root = await createStorageRoot()
    const started = createDeferred<void>()
    const release = createDeferred<void>()
    const onBackgroundRunObserved = vi.fn(async () => 'suppressed' as const)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      backgroundExecutionEnabled: true,
      onBackgroundRunObserved,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          started.resolve()
          await release.promise
          return {
            status: 'completed',
            stdout: 'done',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const request = {
      sessionId: 'session-nonterminal-query',
      workspaceCwd: root,
      code: 'slow_work()',
      background: true,
      executionInvocationId: 'slow-submission'
    }
    const receipt = await service.executeBackground(request)
    await started.promise

    await expect(
      service.getBackgroundRun({ ...request, runId: receipt.runId }, { consumer: 'agent' })
    ).resolves.toMatchObject({
      run: { runId: receipt.runId, status: 'running' },
      followUpDelivery: 'pending'
    })
    expect(onBackgroundRunObserved).not.toHaveBeenCalled()

    release.resolve()
    await service.waitForBackgroundRun(receipt.runId)
  })

  it('does not claim suppression when acknowledging a terminal Run fails', async () => {
    const root = await createStorageRoot()
    const onBackgroundRunObserved = vi.fn(async () => {
      throw new Error('acknowledgement failed')
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      backgroundExecutionEnabled: true,
      onBackgroundRunObserved,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: 'done',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    const receipt = await service.executeBackground({
      sessionId: 'session-ack-failure',
      workspaceCwd: root,
      code: 'work()',
      background: true,
      executionInvocationId: 'ack-failure-submission'
    })
    await service.waitForBackgroundRun(receipt.runId)

    await expect(
      service.getBackgroundRun(
        {
          sessionId: 'session-ack-failure',
          workspaceCwd: root,
          runId: receipt.runId
        },
        { consumer: 'agent' }
      )
    ).rejects.toMatchObject({
      detail: { code: 'BACKGROUND_RUN_RESULT_UNAVAILABLE', stage: 'query', retryable: true },
      message: expect.stringContaining('temporarily unavailable')
    })
    expect(onBackgroundRunObserved).toHaveBeenCalledOnce()
  })

  it('uses bounded Agent Frame-scoped background lookup and rejects cross-frame cancellation', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const readSessionRuns = vi.spyOn(repository, 'readSessionRuns')
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      backgroundExecutionEnabled: true,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: 'done',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    const provenance = (agentFrameId: string): NotebookRunProvenanceContext => ({
      rootFrameId: 'frame-root',
      agentFrameId,
      messageBranchId: `branch-${agentFrameId}`,
      runtimeSegmentId: `runtime-${agentFrameId}`,
      promptMessageId: `prompt-${agentFrameId}`
    })
    const first = await service.executeBackground({
      sessionId: 'session-lanes',
      workspaceCwd: root,
      code: 'first()',
      background: true,
      executionInvocationId: 'shared-submission',
      provenanceContext: provenance('frame-a')
    })
    const second = await service.executeBackground({
      sessionId: 'session-lanes',
      workspaceCwd: root,
      code: 'second()',
      background: true,
      executionInvocationId: 'shared-submission',
      provenanceContext: provenance('frame-b')
    })
    // Finish execution-time dependency capture before measuring the query/cancel reads.
    await Promise.all([
      service.waitForBackgroundRun(first.runId),
      service.waitForBackgroundRun(second.runId)
    ])
    readSessionRuns.mockClear()

    await expect(
      service.getBackgroundRun({
        sessionId: 'session-lanes',
        workspaceCwd: root,
        submissionIdentity: 'shared-submission',
        agentFrameId: 'frame-b'
      })
    ).resolves.toMatchObject({ receipt: { runId: second.runId } })
    await expect(
      service.cancelBackgroundRun({
        sessionId: 'session-lanes',
        workspaceCwd: root,
        runId: first.runId,
        agentFrameId: 'frame-b'
      })
    ).rejects.toMatchObject({
      detail: { code: 'BACKGROUND_RUN_NOT_FOUND', stage: 'cancel' }
    })
    await expect(
      service.getBackgroundRun({
        sessionId: 'session-lanes',
        workspaceCwd: root,
        runId: first.runId,
        agentFrameId: 'frame-with-no-document'
      })
    ).rejects.toMatchObject({
      detail: { code: 'BACKGROUND_RUN_NOT_FOUND', stage: 'query' }
    })
    expect(readSessionRuns).not.toHaveBeenCalled()
  })

  it('preserves the legacy foreground submission fingerprint and returns structured errors', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      backgroundExecutionEnabled: false
    })
    await service.execute({
      sessionId: 'session-foreground-fingerprint',
      workspaceCwd: root,
      code: 'print(1)',
      executionInvocationId: 'legacy-submission'
    })
    const document = await repository.findExisting(
      'default-project',
      'session-foreground-fingerprint'
    )
    const expected = createHash('sha256')
      .update(
        JSON.stringify({
          version: 1,
          lane: JSON.stringify([
            'default-project',
            'session-foreground-fingerprint',
            'root',
            null,
            null
          ]),
          code: 'print(1)',
          language: 'python',
          timeoutMs: null,
          source: 'agent',
          inputKind: 'cell',
          provenanceContext: null,
          allowedHelperSkillIds: [],
          inputFiles: [],
          helperModuleIds: []
        })
      )
      .digest('hex')
    expect(document?.runs[0].submissionFingerprint).toBe(expected)

    await expect(
      service.executeBackground({
        sessionId: 'session-disabled-background',
        workspaceCwd: root,
        code: 'later()',
        background: true
      })
    ).rejects.toEqual(
      expect.objectContaining<Partial<NotebookBackgroundRunError>>({
        detail: expect.objectContaining({
          code: 'NOTEBOOK_BACKGROUND_EXECUTION_DISABLED',
          stage: 'pre-admission',
          retryable: false
        })
      })
    )
    await expect(
      service.execute({
        sessionId: 'session-disabled-background',
        workspaceCwd: root,
        code: 'must_not_be_mislabeled()',
        background: true
      })
    ).rejects.toMatchObject({
      detail: { code: 'BACKGROUND_EXECUTION_REQUIRES_BACKGROUND_API', retryable: false }
    })
  })

  it('enables each background execution API by default without changing foreground execution', async () => {
    const root = await createStorageRoot()
    const execute = vi.fn(
      async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
        status: 'completed',
        stdout: 'done',
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: []
      })
    )
    const shellExecute = vi.fn<NotebookShellProcess['execute']>(async () => ({
      stdout: 'done',
      stderr: '',
      exitCode: 0
    }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      }),
      shellProcess: { execute: shellExecute }
    })

    const python = await service.executeBackground({
      sessionId: 'session-default-python-background',
      workspaceCwd: root,
      code: 'print(1)',
      background: true,
      executionInvocationId: 'default-python-background'
    })
    const repl = await service.executeControlBackground({
      sessionId: 'session-default-repl-background',
      workspaceCwd: root,
      code: '1 + 1',
      background: true,
      executionInvocationId: 'default-repl-background'
    })
    const shell = await service.executeShellBackground({
      sessionId: 'session-default-shell-background',
      workspaceCwd: root,
      command: 'echo done',
      background: true,
      executionInvocationId: 'default-shell-background'
    })
    const foreground = await service.execute({
      sessionId: 'session-default-foreground',
      workspaceCwd: root,
      code: 'print(2)',
      executionInvocationId: 'default-foreground'
    })

    expect(python.executionType).toBe('python-notebook-run')
    expect(repl.executionType).toBe('javascript-repl')
    expect(shell.executionType).toBe('shell-command')
    expect(foreground.status).toBe('completed')
    await Promise.all([
      service.waitForBackgroundRun(python.runId),
      service.waitForBackgroundRun(repl.runId),
      service.waitForBackgroundRun(shell.runId)
    ])
    expect(execute).toHaveBeenCalledTimes(3)
    expect(shellExecute).toHaveBeenCalledOnce()
  })

  it('scopes the Python/R background execution flag to notebook Runs', async () => {
    vi.stubEnv('OPEN_SCIENCE_PYTHON_R_BACKGROUND_EXECUTION', '1')
    vi.stubEnv('OPEN_SCIENCE_REPL_BACKGROUND_EXECUTION', '0')
    vi.stubEnv('OPEN_SCIENCE_SHELL_BACKGROUND_EXECUTION', '0')
    const root = await createStorageRoot()
    const execute = vi.fn(
      async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
        status: 'completed',
        stdout: 'done',
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: []
      })
    )
    const shellExecute = vi.fn<NotebookShellProcess['execute']>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      }),
      shellProcess: { execute: shellExecute }
    })

    const receipt = await service.executeBackground({
      sessionId: 'session-python-flag',
      workspaceCwd: root,
      code: 'print(1)',
      background: true,
      executionInvocationId: 'python-flag-submission'
    })
    expect(receipt).toMatchObject({ executionType: 'python-notebook-run' })
    await expect(
      service.executeControlBackground({
        sessionId: 'session-repl-disabled-by-python-flag',
        workspaceCwd: root,
        code: '1 + 1',
        background: true,
        executionInvocationId: 'repl-disabled-by-python-flag'
      })
    ).rejects.toMatchObject({
      detail: { code: 'NOTEBOOK_BACKGROUND_EXECUTION_DISABLED', stage: 'pre-admission' }
    })
    await expect(
      service.executeShellBackground({
        sessionId: 'session-shell-disabled-by-python-flag',
        workspaceCwd: root,
        command: 'echo hi',
        background: true,
        executionInvocationId: 'shell-disabled-by-python-flag'
      })
    ).rejects.toMatchObject({
      detail: { code: 'NOTEBOOK_BACKGROUND_EXECUTION_DISABLED', stage: 'pre-admission' }
    })
    await service.waitForBackgroundRun(receipt.runId)
    expect(execute).toHaveBeenCalledOnce()
    expect(shellExecute).not.toHaveBeenCalled()
  })

  it('scopes the REPL background execution flag to JavaScript REPL Runs', async () => {
    vi.stubEnv('OPEN_SCIENCE_PYTHON_R_BACKGROUND_EXECUTION', '0')
    vi.stubEnv('OPEN_SCIENCE_REPL_BACKGROUND_EXECUTION', '1')
    vi.stubEnv('OPEN_SCIENCE_SHELL_BACKGROUND_EXECUTION', '0')
    const root = await createStorageRoot()
    const execute = vi.fn(
      async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
        status: 'completed',
        stdout: 'done',
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: []
      })
    )
    const shellExecute = vi.fn<NotebookShellProcess['execute']>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      }),
      shellProcess: { execute: shellExecute }
    })

    const receipt = await service.executeControlBackground({
      sessionId: 'session-repl-flag',
      workspaceCwd: root,
      code: '1 + 1',
      background: true,
      executionInvocationId: 'repl-flag-submission'
    })
    expect(receipt).toMatchObject({ executionType: 'javascript-repl' })
    await expect(
      service.executeBackground({
        sessionId: 'session-python-disabled-by-repl-flag',
        workspaceCwd: root,
        code: 'print(1)',
        background: true,
        executionInvocationId: 'python-disabled-by-repl-flag'
      })
    ).rejects.toMatchObject({
      detail: { code: 'NOTEBOOK_BACKGROUND_EXECUTION_DISABLED', stage: 'pre-admission' }
    })
    await expect(
      service.executeShellBackground({
        sessionId: 'session-shell-disabled-by-repl-flag',
        workspaceCwd: root,
        command: 'echo hi',
        background: true,
        executionInvocationId: 'shell-disabled-by-repl-flag'
      })
    ).rejects.toMatchObject({
      detail: { code: 'NOTEBOOK_BACKGROUND_EXECUTION_DISABLED', stage: 'pre-admission' }
    })
    await service.waitForBackgroundRun(receipt.runId)
    expect(execute).toHaveBeenCalledOnce()
    expect(shellExecute).not.toHaveBeenCalled()
  })

  it('scopes the Shell background execution flag to Shell Runs', async () => {
    vi.stubEnv('OPEN_SCIENCE_PYTHON_R_BACKGROUND_EXECUTION', '0')
    vi.stubEnv('OPEN_SCIENCE_REPL_BACKGROUND_EXECUTION', '0')
    vi.stubEnv('OPEN_SCIENCE_SHELL_BACKGROUND_EXECUTION', '1')
    const root = await createStorageRoot()
    const execute = vi.fn<NotebookSessionExecutor['execute']>()
    const shellExecute = vi.fn<NotebookShellProcess['execute']>(async () => ({
      stdout: 'done',
      stderr: '',
      exitCode: 0
    }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      }),
      shellProcess: { execute: shellExecute }
    })

    const receipt = await service.executeShellBackground({
      sessionId: 'session-shell-flag',
      workspaceCwd: root,
      command: 'echo hi',
      background: true,
      executionInvocationId: 'shell-flag-submission'
    })
    expect(receipt).toMatchObject({ executionType: 'shell-command' })
    await expect(
      service.executeBackground({
        sessionId: 'session-python-disabled-by-shell-flag',
        workspaceCwd: root,
        code: 'print(1)',
        background: true,
        executionInvocationId: 'python-disabled-by-shell-flag'
      })
    ).rejects.toMatchObject({
      detail: { code: 'NOTEBOOK_BACKGROUND_EXECUTION_DISABLED', stage: 'pre-admission' }
    })
    await expect(
      service.executeControlBackground({
        sessionId: 'session-repl-disabled-by-shell-flag',
        workspaceCwd: root,
        code: '1 + 1',
        background: true,
        executionInvocationId: 'repl-disabled-by-shell-flag'
      })
    ).rejects.toMatchObject({
      detail: { code: 'NOTEBOOK_BACKGROUND_EXECUTION_DISABLED', stage: 'pre-admission' }
    })
    await service.waitForBackgroundRun(receipt.runId)
    expect(shellExecute).toHaveBeenCalledOnce()
    expect(execute).not.toHaveBeenCalled()
  })

  it('recovers a lost background receipt without duplicate execution and cancels idempotently', async () => {
    const root = await createStorageRoot()
    let executions = 0
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      backgroundExecutionEnabled: true,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions += 1
          await new Promise<void>((_resolve, reject) => {
            request.signal?.addEventListener('abort', () => reject(request.signal?.reason), {
              once: true
            })
          })
          throw new Error('unreachable')
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const request = {
      projectId: 'default-project',
      sessionId: 'session-background-retry',
      workspaceCwd: root,
      code: 'long_running_analysis()',
      language: 'python' as const,
      background: true,
      executionInvocationId: 'submission-background-retry'
    }

    const first = await service.executeBackground(request)
    const recovered = await service.executeBackground(request)
    expect(recovered.runId).toBe(first.runId)
    await vi.waitFor(() => expect(executions).toBe(1))

    const cancelled = await service.cancelBackgroundRun({ ...request, runId: first.runId })
    expect(cancelled.run.status).toBe('cancelled')
    await expect(
      service.cancelBackgroundRun({ ...request, runId: first.runId })
    ).resolves.toMatchObject({ run: { status: 'cancelled' } })
    expect(executions).toBe(1)
  })

  it('executes a repeated submission identity only once and returns the canonical Run', async () => {
    const root = await createStorageRoot()
    let executions = 0
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions += 1
          return {
            status: 'completed',
            stdout: 'one\n',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const request = {
      projectId: 'default-project',
      sessionId: 'session-idempotent',
      workspaceCwd: root,
      code: 'counter += 1',
      executionInvocationId: 'submission-idempotent'
    }

    const first = await service.execute(request)
    const admission = Reflect.get(service, 'dataExecutionAdmission') as {
      admit: () => Promise<never>
    }
    vi.spyOn(admission, 'admit').mockRejectedValue(new Error('admission changed after completion'))
    const repeated = await service.execute(request)

    expect(executions).toBe(1)
    expect(repeated.runId).toBe(first.runId)
    const state = await service.state(request)
    expect(state.runs).toHaveLength(1)
    expect(state.cells).toHaveLength(1)
  })

  it('keeps a submission fingerprint stable when input association advances during execution', async () => {
    const root = await createStorageRoot()
    let executions = 0
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions += 1
          return {
            status: 'completed',
            stdout: 'one\n',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const input: NotebookRunInputFile = {
      inputFileVersionId: 'upload-version-1',
      sourceKind: 'upload-version',
      sourceFileId: 'upload-1',
      sourceProjectId: 'default-project',
      sourceSessionId: 'session-idempotent-input',
      filename: 'sample.csv',
      sizeBytes: 10,
      checksum: 'sha256:upload',
      storageKey: 'upload-key',
      association: 'turn-attached'
    }
    const request = {
      projectId: 'default-project',
      sessionId: 'session-idempotent-input',
      workspaceCwd: root,
      code: 'read_input()',
      executionInvocationId: 'submission-idempotent-input',
      registeredInputFiles: [input]
    }

    const first = await service.execute(request)
    request.registeredInputFiles![0].association = 'resolver-accessed'
    const repeated = await service.execute(request)

    expect(executions).toBe(1)
    expect(repeated.runId).toBe(first.runId)
  })

  it('rejects a submission identity reused for different Python code', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    const base = {
      projectId: 'default-project',
      sessionId: 'session-conflict',
      workspaceCwd: root,
      executionInvocationId: 'submission-conflict'
    }
    await service.execute({ ...base, code: 'x = 1' })

    await expect(service.execute({ ...base, code: 'x = 2' })).rejects.toMatchObject({
      code: 'NOTEBOOK_RUN_SUBMISSION_CONFLICT'
    })
  })

  it('rejects a submission identity reused with a different helper permission scope', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    const base = {
      projectId: 'default-project',
      sessionId: 'session-permission-conflict',
      workspaceCwd: root,
      code: 'x = 1',
      executionInvocationId: 'submission-permission-conflict'
    }
    await service.execute({ ...base, registeredHelperSkillIds: ['skill-a'] })

    await expect(
      service.execute({ ...base, registeredHelperSkillIds: ['skill-b'] })
    ).rejects.toMatchObject({ code: 'NOTEBOOK_RUN_SUBMISSION_CONFLICT' })
    const document = await repository.findExisting('default-project', 'session-permission-conflict')
    expect(document?.runs[0].frozenPermissionScope).toEqual({
      allowedHelperSkillIds: ['skill-a']
    })
  })

  it('does not dispatch a kernel when durable queued admission fails', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    repository.appendOrGetRun = async () => {
      throw new Error('injected admission failure')
    }
    let executions = 0
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: () => ({
        execute: async (): Promise<NotebookExecutionResult> => {
          executions += 1
          throw new Error('must not dispatch')
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    await expect(
      service.execute({
        sessionId: 'session-admission-failure',
        workspaceCwd: root,
        code: 'print(1)',
        executionInvocationId: 'submission-admission-failure'
      })
    ).rejects.toThrow('injected admission failure')
    expect(executions).toBe(0)
  })

  it('runs different sessions in parallel instead of serializing across sessions', async () => {
    const root = await createStorageRoot()
    const bothStarted = createDeferred<void>()
    let active = 0
    let maxConcurrent = 0
    const releases = new Map<string, () => void>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      // Each session gets its own executor; the shared counter proves both can be in flight at once.
      executorFactory: (sessionId) => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          active += 1
          maxConcurrent = Math.max(maxConcurrent, active)

          // Hold each session's execution open until released so both can overlap.
          await new Promise<void>((resolve) => {
            releases.set(sessionId, resolve)
            if (releases.size === 2) bothStarted.resolve(undefined)
          })
          active -= 1

          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: [],
            workingFiles: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    const submit = (sessionId: string): Promise<unknown> =>
      service.execute({
        projectId: 'default-project',
        sessionId,
        workspaceCwd: '/workspace',
        code: 'print(1)',
        source: 'user'
      })

    const runA = submit('session-a')
    const runB = submit('session-b')

    // Both sessions should be inside their own executors at the same time — the per-session queue
    // must not serialize one session behind another.
    await bothStarted.promise
    expect(maxConcurrent).toBe(2)

    releases.get('session-a')?.()
    releases.get('session-b')?.()
    await Promise.all([runA, runB])
  })

  it('threads the cell language to the executor (default python)', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions.push(request)
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    await service.execute({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: '1 + 1'
    })

    expect(executions).toHaveLength(1)
    expect(executions[0].language).toBe('python')

    const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(state.runs[0].kernelKind).toBe('python')
  })

  it('threads an explicit r language from the execute request to the executor', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions.push(request)
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })

    await service.execute({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: '1 + 1',
      language: 'r'
    })

    expect(executions).toHaveLength(1)
    expect(executions[0].language).toBe('r')

    // Guards the I1 mislabel: an R cell run must record kernelKind 'r', not the python default.
    const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(state.runs[0].kernelKind).toBe('r')
  })

  it.each([false, true])(
    'waits for shell cleanup on restart and requires proof (%s)',
    async (reaped) => {
      const root = await createStorageRoot()
      const cleanup = Promise.withResolvers<{ reaped: boolean }>()
      const shutdownStarted = Promise.withResolvers<void>()
      const shutdown = vi.fn(() => {
        shutdownStarted.resolve()
        return cleanup.promise
      })
      const restart = vi.fn(async () => undefined)
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        shellProcess: {
          execute: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
          shutdown
        },
        executorFactory: () => ({
          execute: vi.fn(),
          shutdown: async () => ({ reaped: true }),
          restart
        })
      })
      const request = { sessionId: 'session-1', workspaceCwd: root }
      const restarting = service.restart(request)
      await shutdownStarted.promise
      expect(shutdown).toHaveBeenCalledOnce()
      expect(restart).not.toHaveBeenCalled()
      await expect(service.executeShell({ ...request, command: 'echo blocked' })).rejects.toThrow(
        'admission is closed'
      )
      cleanup.resolve({ reaped })
      if (reaped) {
        await restarting
        expect(restart).toHaveBeenCalledOnce()
      } else {
        await expect(restarting).rejects.toThrow('SHELL_CLEANUP_INCOMPLETE')
        expect(restart).not.toHaveBeenCalled()
      }
      await service.dispose()
    }
  )

  it('restart calls executor.restart when the executor supports it', async () => {
    const root = await createStorageRoot()
    let restarts = 0
    let shutdowns = 0
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => {
          shutdowns += 1
          return { reaped: true }
        },
        restart: async () => {
          restarts += 1
        }
      })
    })

    await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })
    await service.restart({ sessionId: 'session-1', workspaceCwd: root })

    expect(restarts).toBe(1)
    // In-place restart keeps the same executor instance, so no shutdown+recreate is needed.
    expect(shutdowns).toBe(0)
  })

  it('restarts only the requested R environment without restarting the session executor', async () => {
    const root = await createStorageRoot()
    let restarts = 0
    const terminated: Array<['python' | 'r' | 'repl', string]> = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true }),
        restart: async () => {
          restarts += 1
        },
        terminate: async (kind, environment) => {
          terminated.push([kind, environment])
        }
      })
    })
    const request = { sessionId: 'session-1', workspaceCwd: root }
    await service.execute({ ...request, language: 'python', code: 'python_state = 1' })
    await service.execute({ ...request, language: 'r', code: 'r_state <- 1' })

    const restarted = await service.restart({
      ...request,
      language: 'r',
      environment: DEFAULT_R_ENV
    })

    expect(restarts).toBe(0)
    expect(terminated).toEqual([['r', DEFAULT_R_ENV]])
    expect(restarted.environments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ processKey: `python:${DEFAULT_PY_ENV}`, status: 'idle' }),
        expect.objectContaining({ processKey: `r:${DEFAULT_R_ENV}`, status: 'idle' })
      ])
    )
    for (const malformedTarget of [{ language: 'r' as const }, { environment: DEFAULT_R_ENV }]) {
      await expect(
        service.restart({
          ...request,
          ...malformedTarget
        } as never)
      ).rejects.toThrow('language and environment must be provided together')
    }
    expect(restarts).toBe(0)
    expect(terminated).toEqual([['r', DEFAULT_R_ENV]])
  })

  it('only restarts the confirmed idle process when applying folder access', async () => {
    const root = await createStorageRoot()
    const started = createDeferred<void>()
    const release = createDeferred<void>()
    const terminate = vi.fn(async () => undefined)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          if (request.code === 'busy') {
            started.resolve()
            await release.promise
          }
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        terminate,
        shutdown: async () => ({ reaped: true })
      })
    })
    const request = {
      sessionId: 'session-1',
      workspaceCwd: root,
      language: 'python' as const,
      environment: DEFAULT_PY_ENV
    }
    const run = await service.execute({ ...request, code: 'seed' })
    expect(run.kernelEpochId).toBeTruthy()
    const guarded = { ...request, expectedKernelEpochId: run.kernelEpochId }
    await expect(service.restart({ ...guarded, expectedKernelEpochId: 'stale' })).rejects.toThrow(
      'no longer idle'
    )
    const running = service.execute({ ...request, code: 'busy' })
    await started.promise
    try {
      await expect(service.restart(guarded)).rejects.toThrow('no longer idle')
      expect(terminate).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await running
    }
    await service.restart(guarded)
    expect(terminate).toHaveBeenCalledExactlyOnceWith('python', DEFAULT_PY_ENV)
    await expect(service.restart(guarded)).rejects.toThrow('no longer idle')
  })

  it('preserves Python and R state across a targeted REPL restart', async () => {
    const root = await createStorageRoot()
    const values = new Map<string, string>()
    const terminate = vi.fn(async (kind: string) => {
      values.delete(kind)
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          const kind = request.language ?? 'repl'
          if (request.code !== 'read') values.set(kind, request.code)
          return {
            status: 'completed',
            stdout: values.get(kind) ?? 'undefined',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        terminate,
        shutdown: async () => ({ reaped: true })
      })
    })
    const request = { sessionId: 'session-1', workspaceCwd: root }
    await service.execute({ ...request, language: 'python', code: 'python sentinel' })
    await service.execute({ ...request, language: 'r', code: 'r sentinel' })
    await service.executeControl({ ...request, code: 'repl sentinel' })
    await service.restart({ ...request, kernel: 'repl' })
    expect(terminate).toHaveBeenCalledExactlyOnceWith('repl', '')
    expect(await service.execute({ ...request, language: 'python', code: 'read' })).toMatchObject({
      text: { stdout: 'python sentinel' }
    })
    expect(await service.execute({ ...request, language: 'r', code: 'read' })).toMatchObject({
      text: { stdout: 'r sentinel' }
    })
    expect(await service.executeControl({ ...request, code: 'read' })).toMatchObject({
      stdout: 'undefined'
    })
    await service.shutdownAll()
  })

  it('persists default Python idle after reload when a targeted restart recovers a coarse error', async () => {
    const root = await createStorageRoot()
    const request = { sessionId: 'session-1', workspaceCwd: root }
    const executorFactory = (): NotebookSessionExecutor => ({
      execute: async (execution): Promise<NotebookExecutionResult> => ({
        status: 'completed',
        stdout: '',
        stderr: '',
        traceback: '',
        cwdAfter: execution.cwd,
        outputs: []
      }),
      shutdown: async () => ({ reaped: true }),
      restart: async () => {
        throw new Error('restart failed')
      },
      terminate: async () => undefined
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    await service.execute({ ...request, code: '1' })
    await expect(service.restart(request)).rejects.toThrow('restart failed')

    const reloadedService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    const restarted = await reloadedService.restart({
      ...request,
      language: 'python',
      environment: DEFAULT_PY_ENV
    })
    expect(restarted.kernelStatus).toBe('idle')

    const verifiedService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    expect((await verifiedService.state(request)).kernelStatus).toBe('idle')
  })

  it('preserves durable termination when targeted restart cleanup fails', async () => {
    const root = await createStorageRoot()
    const request = { sessionId: 'session-1', workspaceCwd: root }
    let lifecycle!: NotebookExecutorLifecycleCallbacks
    const firstService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: (_sessionId, callbacks) => {
        lifecycle = callbacks
        return {
          execute: async (execution): Promise<NotebookExecutionResult> => ({
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: execution.cwd,
            outputs: []
          }),
          shutdown: async () => ({ reaped: true })
        }
      }
    })
    await firstService.execute({ ...request, code: '1' })
    await lifecycle.onTerminated('python', DEFAULT_PY_ENV)

    const repository = new NotebookRunRepository(root)
    vi.spyOn(repository, 'clearKernelTermination').mockRejectedValueOnce(
      new Error('could not clear durable termination')
    )
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: () => ({
        execute: async (execution): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: execution.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true }),
        terminate: async () => undefined
      })
    })

    await expect(
      service.restart({ ...request, language: 'python', environment: DEFAULT_PY_ENV })
    ).rejects.toThrow('could not clear durable termination')
    expect((await service.state(request)).kernelStatus).toBe('terminated')
  })

  it('persists a targeted default Python restart failure across reload', async () => {
    const root = await createStorageRoot()
    const request = { sessionId: 'session-1', workspaceCwd: root }
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (execution): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: execution.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true }),
        terminate: async () => {
          throw new Error('targeted restart failed')
        }
      })
    })
    await service.execute({ ...request, code: '1' })

    await expect(
      service.restart({ ...request, language: 'python', environment: DEFAULT_PY_ENV })
    ).rejects.toThrow('targeted restart failed')
    expect((await service.state(request)).kernelStatus).toBe('error')

    const reloadedService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (execution): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: execution.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    expect((await reloadedService.state(request)).kernelStatus).toBe('error')
  })

  it('holds later executions until targeted restart persistence completes', async () => {
    const root = await createStorageRoot()
    const request = { sessionId: 'session-1', workspaceCwd: root }
    const repository = new NotebookRunRepository(root)
    const secondExecutionStarted = createDeferred<void>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: () => ({
        execute: async (execution): Promise<NotebookExecutionResult> => {
          if (execution.code === '2') secondExecutionStarted.resolve()
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: execution.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true }),
        terminate: async () => undefined
      })
    })
    await service.execute({ ...request, code: '1' })

    const persistenceGate = createDeferred<void>()
    const updateKernelStatus = repository.updateKernelStatus.bind(repository)
    let holdNextIdle = true
    const persistenceStarted = createDeferred<void>()
    vi.spyOn(repository, 'updateKernelStatus').mockImplementation(async (update) => {
      if (holdNextIdle && update.status === 'idle') {
        holdNextIdle = false
        persistenceStarted.resolve()
        await persistenceGate.promise
      }
      return updateKernelStatus(update)
    })

    const restarting = service.restart({
      ...request,
      language: 'python',
      environment: DEFAULT_PY_ENV
    })
    await persistenceStarted.promise
    const nextExecution = service.execute({ ...request, code: '2' })

    try {
      const startedBeforePersistence = await Promise.race([
        secondExecutionStarted.promise.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 20))
      ])
      expect(startedBeforePersistence).toBe(false)
    } finally {
      persistenceGate.resolve()
      await Promise.allSettled([restarting, nextExecution])
    }
  })

  it('does not create a live environment entry for a dormant targeted restart', async () => {
    const root = await createStorageRoot()
    const request = { sessionId: 'session-1', workspaceCwd: root }
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (execution): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: execution.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true }),
        terminate: async () => undefined
      })
    })

    const settled = await service.restart({
      ...request,
      language: 'python',
      environment: DEFAULT_PY_ENV
    })

    expect(settled.kernelStatus).toBe('idle')
    expect(settled.environments).toEqual([])
  })

  it('reports a restarting kernel status while restart() is in flight, then settles to idle', async () => {
    const root = await createStorageRoot()
    let releaseRestart: (() => void) | undefined
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true }),
        restart: () =>
          new Promise<void>((resolve) => {
            releaseRestart = resolve
          })
      })
    })

    await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })

    const restarting = service.restart({ sessionId: 'session-1', workspaceCwd: root })
    // Wait for restart() to reach and await executor.restart() (the in-flight window).
    await vi.waitFor(() => expect(releaseRestart).toBeDefined())

    const midFlight = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(midFlight.kernelStatus).toBe('restarting')

    releaseRestart?.()
    const settled = await restarting

    expect(settled.kernelStatus).toBe('idle')
  })

  it('reports and persists error when an in-place restart fails', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true }),
        restart: async () => {
          throw new Error('restart failed')
        }
      })
    })
    const request = { sessionId: 'session-1', workspaceCwd: root }
    await service.execute({ ...request, code: '1' })

    await expect(service.restart(request)).rejects.toThrow('restart failed')

    expect((await service.state(request)).kernelStatus).toBe('error')
    expect(
      (await new NotebookRunRepository(root).findExisting('default-project', 'session-1'))?.kernel
    ).toMatchObject({ lastKnownStatus: 'error' })
  })

  it('preserves terminated kernel evidence when restart fails', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    let lifecycle!: NotebookExecutorLifecycleCallbacks
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: (_sessionId, callbacks) => {
        lifecycle = callbacks
        return {
          execute: async (request): Promise<NotebookExecutionResult> => ({
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          shutdown: async () => ({ reaped: true }),
          restart: async () => {
            throw new Error('restart failed')
          }
        }
      }
    })
    const request = { sessionId: 'session-1', workspaceCwd: root }
    await service.execute({ ...request, code: '1' })
    await lifecycle.onTerminated('python', DEFAULT_PY_ENV)

    await expect(service.restart(request)).rejects.toThrow('restart failed')

    expect((await service.state(request)).kernelStatus).toBe('terminated')
    expect(
      (await new NotebookRunRepository(root).findExisting('default-project', 'session-1'))?.kernel
    ).toMatchObject({
      lastKnownStatus: 'terminated',
      terminatedKernelInstances: [{ kind: 'python', environment: DEFAULT_PY_ENV }]
    })
  })

  it('does not create a live environment entry when restarting before any kernel spawned', async () => {
    const root = await createStorageRoot()
    let releaseRestart: (() => void) | undefined
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true }),
        restart: () =>
          new Promise<void>((resolve) => {
            releaseRestart = resolve
          })
      })
    })

    const restarting = service.restart({ sessionId: 'session-1', workspaceCwd: root })
    await vi.waitFor(() => expect(releaseRestart).toBeDefined(), { timeout: 10_000 })

    const midFlight = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(midFlight.kernelStatus).toBe('restarting')
    expect(midFlight.environments).toEqual([])

    releaseRestart?.()
    const settled = await restarting
    expect(settled.kernelStatus).toBe('idle')
    expect(settled.environments).toEqual([])
  })

  it('keeps the executor callback current across an in-place restart', async () => {
    const root = await createStorageRoot()
    const { service, lifecycles, changedSessions } = lifecycleCallbackHarness(root, {
      inPlaceRestart: true
    })

    await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })
    await service.restart({ sessionId: 'session-1', workspaceCwd: root })
    const changedCountBefore = changedSessions.length

    expect(lifecycles).toHaveLength(1)
    await lifecycles[0].onIdleShutdown('python', DEFAULT_PY_ENV)

    expect((await service.state({ sessionId: 'session-1', workspaceCwd: root })).kernelStatus).toBe(
      'terminated'
    )
    expect(changedSessions).toHaveLength(changedCountBefore + 1)
  })

  it('idle-shutdown reports a terminated kernel status and notifies listeners', async () => {
    const root = await createStorageRoot()
    const changedSessions: string[] = []
    const finalizeEpochs = vi.fn(async () => undefined)
    let lifecycle!: NotebookExecutorLifecycleCallbacks
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      dependencyAnalyzer: {
        project: async () => ({ stalenessByRunId: {}, invalidatedByRunId: {} }),
        finalizeEpochs
      },
      callbacks: {
        onNotebookChanged: (event) => changedSessions.push(event.sessionId)
      },
      executorFactory: (_sessionId, callbacks) => {
        lifecycle = callbacks
        return {
          execute: async (request): Promise<NotebookExecutionResult> => ({
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          shutdown: async () => ({ reaped: true })
        }
      }
    })

    // Establishes the runtime session (and its persisted run.json) the idle-shutdown hook targets.
    const run = await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })

    // Simulates NotebookKernelExecutor's onIdleShutdown firing after its idle window elapses.
    await lifecycle.onIdleShutdown('python', DEFAULT_PY_ENV)

    const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(state.kernelStatus).toBe('terminated')
    expect(changedSessions).toContain('session-1')
    expect(finalizeEpochs).toHaveBeenCalledWith({
      projectId: 'default-project',
      sessionId: 'session-1',
      kernelEpochIds: [run.kernelEpochId]
    })
  })

  it('does not renew idle Shell lifetime when replay reads the run index', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const readFinished = createDeferred<void>()
    const readIndex = repository.readSessionRunIndex.bind(repository)
    const read = vi.spyOn(repository, 'readSessionRunIndex').mockImplementation(async (...args) => {
      const result = await readIndex(...args)
      await readFinished.promise
      return result
    })
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    let live = true
    const release = vi.fn(async () => {
      live = false
      return true
    })
    let admitted = 0
    const isSessionBusy = vi.fn(() => admitted > 0)
    const identity = {}
    const idleProcesses = vi.fn(() =>
      live
        ? [
            {
              identity,
              projectId: 'default-project',
              sessionId: 'idle-shell',
              group: 'shell' as const,
              lastUsedAt: 1_000_000,
              release
            }
          ]
        : []
    )
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      isSessionBusy,
      admitSessionWork: () => {
        admitted++
        return () => {
          admitted--
        }
      },
      shellProcess: {
        execute: vi.fn(),
        idleProcesses
      }
    })
    try {
      service.noteSessionActivity('idle-shell')
      await vi.waitFor(() => expect(isSessionBusy).toHaveBeenCalled())
      now.mockReturnValue(1_000_000 + 14 * 60_000)
      const reading = service.runIndex({ sessionId: 'idle-shell', workspaceCwd: root })
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
      now.mockReturnValue(1_000_000 + 15 * 60_000)
      const sweeps = idleProcesses.mock.calls.length
      service.noteSessionActivity('another-session')
      await vi.waitFor(() => expect(idleProcesses.mock.calls.length).toBeGreaterThan(sweeps))
      expect(release).not.toHaveBeenCalled()
      readFinished.resolve()
      await reading
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
    } finally {
      readFinished.resolve()
      await service.dispose()
      now.mockRestore()
    }
  })

  it('reclaims excess idle interpreter instances and gates cold execution until cleanup finishes', async () => {
    const root = await createStorageRoot()
    let busy = true
    const stopped = createDeferred<void>()
    const release = vi.fn(() => stopped.promise.then(() => true))
    const dispatch = vi.fn()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      isSessionBusy: () => busy,
      executorFactory: () => {
        let identity: object | undefined
        return {
          execute: async (request) => {
            identity ??= {}
            dispatch(request.sessionId)
            return {
              status: 'completed',
              stdout: 'ok',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }
          },
          idleProcesses: () =>
            identity
              ? [
                  {
                    identity,
                    processKey: `python:${DEFAULT_PY_ENV}`,
                    release: async () => {
                      await release()
                      identity = undefined
                      return true
                    }
                  }
                ]
              : [],
          shutdown: async () => ({ reaped: true })
        }
      }
    })
    try {
      const runs = []
      for (let index = 0; index < 4; index++)
        runs.push(
          await service.execute({ sessionId: `idle-${index}`, workspaceCwd: root, code: '1' })
        )
      expect(release).not.toHaveBeenCalled()
      busy = false
      service.noteSessionActivity('idle-3')
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce())
      const resumed = service.execute({ sessionId: 'idle-0', workspaceCwd: root, code: '2' })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(dispatch).toHaveBeenCalledTimes(4)
      stopped.resolve()
      const run = await resumed
      expect(run.status).toBe('completed')
      expect(run.kernelEpochId).not.toBe(runs[0].kernelEpochId)
      expect(dispatch).toHaveBeenCalledTimes(5)
      const history = await service.state({ sessionId: 'idle-0', workspaceCwd: root })
      expect(history.kernelStatus).toBe('idle')
    } finally {
      stopped.resolve()
      await service.dispose()
    }
  })

  it.each(['idle-shutdown', 'termination'] as const)(
    'keeps live and durable kernel state unchanged when %s persistence fails',
    async (callback) => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const { service, lifecycles, changedSessions } = lifecycleCallbackHarness(root, {
        repository
      })

      const firstRun = await service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: '1'
      })
      const before = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      const runJsonBefore = await readFile(before.runJsonPath, 'utf8')
      const changedCountBefore = changedSessions.length
      const persistenceError = new Error('kernel status persistence failed')
      vi.spyOn(repository, 'markKernelTerminated').mockRejectedValueOnce(persistenceError)

      const lifecycle = lifecycles[0]
      const statusUpdate =
        callback === 'idle-shutdown'
          ? lifecycle.onIdleShutdown('python', DEFAULT_PY_ENV)
          : lifecycle.onTerminated('python', DEFAULT_PY_ENV)
      const failure = await statusUpdate.catch((error: unknown) => error)

      expect(failure).toBe(persistenceError)
      expect(
        (await service.state({ sessionId: 'session-1', workspaceCwd: root })).kernelStatus
      ).toBe('idle')
      expect(await readFile(before.runJsonPath, 'utf8')).toBe(runJsonBefore)
      expect(changedSessions).toHaveLength(changedCountBefore)

      const nextRun = await service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: '2'
      })
      expect(nextRun.kernelEpochId).not.toBe(firstRun.kernelEpochId)
    }
  )

  it('orders a new execution after delayed idle-shutdown persistence', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const { service, lifecycles } = lifecycleCallbackHarness(root, { repository })

    await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })
    const persistenceGate = createDeferred<void>()
    const markKernelTerminated = repository.markKernelTerminated.bind(repository)
    const persistenceSpy = vi
      .spyOn(repository, 'markKernelTerminated')
      .mockImplementation(async (request) => {
        await persistenceGate.promise
        return markKernelTerminated(request)
      })

    const idleShutdown = lifecycles[0].onIdleShutdown('python', DEFAULT_PY_ENV)
    await vi.waitFor(() => expect(persistenceSpy).toHaveBeenCalledTimes(1))
    let nextExecutionSettled = false
    const nextExecution = service
      .execute({ sessionId: 'session-1', workspaceCwd: root, code: '2' })
      .finally(() => {
        nextExecutionSettled = true
      })

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(nextExecutionSettled).toBe(false)

    persistenceGate.resolve()
    await idleShutdown
    await nextExecution

    expect((await service.state({ sessionId: 'session-1', workspaceCwd: root })).kernelStatus).toBe(
      'idle'
    )
    expect(
      (await new NotebookRunRepository(root).findExisting('default-project', 'session-1'))?.kernel
    ).toMatchObject({ lastKnownStatus: 'idle' })
  })

  it('ignores an idle-shutdown callback from a session replaced under the same id', async () => {
    const root = await createStorageRoot()
    const { service, lifecycles, changedSessions } = lifecycleCallbackHarness(root)

    await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })
    await service.shutdown({ sessionId: 'session-1', workspaceCwd: root })
    const replacement = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    const runJsonBefore = await readFile(replacement.runJsonPath, 'utf8')
    const changedCountBefore = changedSessions.length

    expect(lifecycles).toHaveLength(2)
    await lifecycles[0].onIdleShutdown('python', DEFAULT_PY_ENV)

    expect(await readFile(replacement.runJsonPath, 'utf8')).toBe(runJsonBefore)
    expect((await service.state({ sessionId: 'session-1', workspaceCwd: root })).kernelStatus).toBe(
      'idle'
    )
    expect(changedSessions).toHaveLength(changedCountBefore)
  })

  it.each(['idle', 'terminated'] as const)(
    'ignores an old %s callback after shutdown and before same-id recreation',
    async (callback) => {
      const root = await createStorageRoot()
      const { service, lifecycles, changedSessions } = lifecycleCallbackHarness(root)

      const current = await service.state({
        sessionId: 'session-1',
        workspaceCwd: root
      })
      await service.shutdown({ sessionId: 'session-1', workspaceCwd: root })
      const runJsonBefore = await readFile(current.runJsonPath, 'utf8')
      const changedCountBefore = changedSessions.length

      expect(lifecycles).toHaveLength(1)
      if (callback === 'idle') {
        await lifecycles[0].onIdleShutdown('python', DEFAULT_PY_ENV)
      } else {
        await lifecycles[0].onTerminated('python', DEFAULT_PY_ENV)
      }

      expect(await readFile(current.runJsonPath, 'utf8')).toBe(runJsonBefore)
      expect(changedSessions).toHaveLength(changedCountBefore)

      const replacement = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(replacement.kernelStatus).toBe('idle')
      expect(lifecycles).toHaveLength(2)
    }
  )

  it('applies only the current terminated callback after executor replacement', async () => {
    const root = await createStorageRoot()
    const { service, lifecycles, changedSessions } = lifecycleCallbackHarness(root)

    await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })
    await service.restart({ sessionId: 'session-1', workspaceCwd: root })
    const restarted = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    const runJsonBefore = await readFile(restarted.runJsonPath, 'utf8')
    const environmentsBefore = restarted.environments
    const changedCountBefore = changedSessions.length

    expect(lifecycles).toHaveLength(2)
    await lifecycles[0].onTerminated('python', 'analysis')
    expect(
      (await service.state({ sessionId: 'session-1', workspaceCwd: root })).environments
    ).toEqual(environmentsBefore)
    expect(await readFile(restarted.runJsonPath, 'utf8')).toBe(runJsonBefore)
    expect(changedSessions).toHaveLength(changedCountBefore)

    await lifecycles[1].onTerminated('python', 'analysis')
    expect(
      (await service.state({ sessionId: 'session-1', workspaceCwd: root })).environments
    ).toEqual([
      ...environmentsBefore,
      {
        processKey: 'python:analysis',
        kind: 'python',
        environment: 'analysis',
        status: 'terminated',
        restartRecommended: false
      }
    ])
    expect(JSON.parse(await readFile(restarted.runJsonPath, 'utf8')).kernel).toMatchObject({
      lastKnownStatus: 'terminated',
      terminatedKernelInstances: [{ kind: 'python', environment: 'analysis' }]
    })
    expect(changedSessions).toHaveLength(changedCountBefore + 1)
  })

  it.each([
    { operation: 'session shutdown', callback: 'idle' },
    { operation: 'executor replacement', callback: 'terminated' }
  ] as const)(
    'drops the old $callback callback once $operation teardown begins',
    async ({ operation, callback }) => {
      const root = await createStorageRoot()
      let releaseShutdown!: () => void
      const shutdownGate = new Promise<void>((resolve) => {
        releaseShutdown = resolve
      })
      const shutdownExecutor = vi.fn(async () => {
        await shutdownGate
        return { reaped: true }
      })
      const { service, lifecycles, changedSessions } = lifecycleCallbackHarness(root, {
        shutdown: shutdownExecutor
      })

      await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })
      const beforeTeardown = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      const teardown =
        operation === 'session shutdown'
          ? service.shutdown({ sessionId: 'session-1', workspaceCwd: root })
          : service.restart({ sessionId: 'session-1', workspaceCwd: root })
      await vi.waitFor(() => expect(shutdownExecutor).toHaveBeenCalledTimes(1))

      const duringTeardown =
        operation === 'executor replacement'
          ? await service.state({ sessionId: 'session-1', workspaceCwd: root })
          : beforeTeardown
      const runJsonBefore = await readFile(duringTeardown.runJsonPath, 'utf8')
      const environmentsBefore = duringTeardown.environments
      const changedCountBefore = changedSessions.length

      if (callback === 'idle') {
        await lifecycles[0].onIdleShutdown('python', DEFAULT_PY_ENV)
      } else {
        await lifecycles[0].onTerminated('python', 'analysis')
      }

      try {
        expect(await readFile(duringTeardown.runJsonPath, 'utf8')).toBe(runJsonBefore)
        if (operation === 'executor replacement') {
          expect(
            (await service.state({ sessionId: 'session-1', workspaceCwd: root })).environments
          ).toEqual(environmentsBefore)
        }
        expect(changedSessions).toHaveLength(changedCountBefore)
      } finally {
        releaseShutdown()
        await teardown
      }
      if (operation === 'session shutdown') {
        await service.state({ sessionId: 'session-1', workspaceCwd: root })
      }
      expect(lifecycles).toHaveLength(2)
    }
  )

  it('drains a callback that already owns persistence before session teardown', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const shutdownExecutor = vi.fn(async () => ({ reaped: true }))
    const { service, lifecycles, changedSessions } = lifecycleCallbackHarness(root, {
      repository,
      shutdown: shutdownExecutor
    })
    await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })

    let releasePersistence!: () => void
    const persistenceGate = new Promise<void>((resolve) => {
      releasePersistence = resolve
    })
    const markKernelTerminated = repository.markKernelTerminated.bind(repository)
    const updateSpy = vi
      .spyOn(repository, 'markKernelTerminated')
      .mockImplementation(async (request) => {
        await persistenceGate
        return markKernelTerminated(request)
      })
    const changedCountBefore = changedSessions.length

    const callback = lifecycles[0].onIdleShutdown('python', DEFAULT_PY_ENV)
    await vi.waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1))
    const teardown = service.shutdown({ sessionId: 'session-1', workspaceCwd: root })

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(shutdownExecutor).not.toHaveBeenCalled()

    releasePersistence()
    await callback
    await teardown

    expect(shutdownExecutor).toHaveBeenCalledTimes(1)
    // The drained persistence callback and the completed lane removal each invalidate activity.
    expect(changedSessions).toHaveLength(changedCountBefore + 2)
  })

  it('clears a stale terminated status once a run completes on the transparently respawned kernel', async () => {
    const root = await createStorageRoot()
    let lifecycle!: NotebookExecutorLifecycleCallbacks
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: (_sessionId, callbacks) => {
        lifecycle = callbacks
        return {
          execute: async (request): Promise<NotebookExecutionResult> => ({
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          shutdown: async () => ({ reaped: true })
        }
      }
    })

    // Establishes the runtime session and persisted run.json the idle-shutdown hook targets.
    await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })

    // Simulates the executor's own idle timer dropping the proc between runs (see the
    // 'idle-shutdown reports a terminated kernel status' test above for the same mechanism).
    await lifecycle.onIdleShutdown('python', DEFAULT_PY_ENV)

    const afterShutdown = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(afterShutdown.kernelStatus).toBe('terminated')

    // The next execute() transparently respawns a fresh kernel (executorFactory above never actually
    // dies), so the run completes normally — the persisted status must no longer read 'terminated'.
    await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '2' })

    const afterRespawn = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(afterRespawn.kernelStatus).toBe('idle')
  })

  it.each(['python', 'repl'] as const)(
    'keeps the recovered %s epoch while retrying durable termination clearance',
    async (kind) => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
      const { service, lifecycles } = lifecycleCallbackHarness(root, { repository, logger })
      const scope = { sessionId: 'session-1', workspaceCwd: root }
      const environment = kind === 'python' ? DEFAULT_PY_ENV : undefined
      const identity = kind === 'python' ? { kind, environment } : { kind }
      const readKernel = async (): Promise<NotebookKernelMetadata | undefined> =>
        (await repository.findExisting('default-project', scope.sessionId))?.kernel
      const run = async (code: string): Promise<string | undefined> => {
        const request = { ...scope, code }
        const result = await (kind === 'python'
          ? service.execute(request)
          : service.executeControl(request))
        expect(result.status).toBe('completed')
        return (await service.state(scope)).runs.at(-1)?.kernelEpochId
      }

      const first = await run('1')
      await lifecycles[0].onIdleShutdown(kind, environment, first)
      const persistenceError = new Error('could not clear durable termination')
      vi.spyOn(repository, 'clearKernelTermination').mockRejectedValueOnce(persistenceError)

      const recovered = await run('2')
      expect(recovered).toEqual(expect.any(String))
      expect(recovered).not.toBe(first)
      expect((await service.state(scope)).environments).toContainEqual(
        expect.objectContaining({ ...identity, status: 'idle' })
      )
      expect(await readKernel()).toMatchObject({
        lastKnownStatus: 'terminated',
        terminatedKernelInstances: [identity]
      })
      expect(logger.error).toHaveBeenCalledWith(
        'notebook kernel lifecycle persistence failed',
        expect.objectContaining({
          error: persistenceError.message,
          operation: 'recovered-idle',
          kind,
          environment
        })
      )

      expect(await run('3')).toBe(recovered)
      expect(await readKernel()).toMatchObject({ lastKnownStatus: 'idle' })
      await lifecycles[0].onTerminated(kind, environment, undefined, recovered)
      expect(await readKernel()).toMatchObject({ terminatedKernelInstances: [identity] })
    }
  )

  it('persists idle after recovering a terminated kernel in a recreated runtime service', async () => {
    const root = await createStorageRoot()
    let lifecycle!: NotebookExecutorLifecycleCallbacks
    const executorFactory = (
      _sessionId: string,
      callbacks: NotebookExecutorLifecycleCallbacks
    ): NotebookSessionExecutor => {
      lifecycle = callbacks
      return {
        execute: async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      }
    }

    const firstService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    await firstService.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })
    await lifecycle.onIdleShutdown('python', DEFAULT_PY_ENV)

    const recoveredService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    await recoveredService.execute({ sessionId: 'session-1', workspaceCwd: root, code: '2' })

    const reloadedService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    const reloadedState = await reloadedService.state({
      sessionId: 'session-1',
      workspaceCwd: root
    })
    expect(reloadedState.kernelStatus).toBe('idle')
  })

  it('does not clear a terminated data-kernel status after an unrelated control run', async () => {
    const root = await createStorageRoot()
    let lifecycle!: NotebookExecutorLifecycleCallbacks
    const repository = new NotebookRunRepository(root)
    const statusWrite = vi.spyOn(repository, 'updateKernelStatus')
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: (_sessionId, callbacks) => {
        lifecycle = callbacks
        return {
          execute: async (request): Promise<NotebookExecutionResult> => ({
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          shutdown: async () => ({ reaped: true })
        }
      }
    })

    // Establishes the runtime session and persisted run.json the idle-shutdown hook targets.
    await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })

    await lifecycle.onIdleShutdown('python', DEFAULT_PY_ENV)

    const afterShutdown = await service.state({ sessionId: 'session-1', workspaceCwd: root })
    expect(afterShutdown.kernelStatus).toBe('terminated')
    statusWrite.mockClear()

    await service.executeControl({ sessionId: 'session-1', workspaceCwd: root, code: '2' })

    expect(statusWrite).not.toHaveBeenCalled()
  })

  it('does not durably recover a terminated data kernel through an unrelated control run after relaunch', async () => {
    const root = await createStorageRoot()
    let lifecycle!: NotebookExecutorLifecycleCallbacks
    const executorFactory = (
      _sessionId: string,
      callbacks: NotebookExecutorLifecycleCallbacks
    ): NotebookSessionExecutor => {
      lifecycle = callbacks
      return {
        execute: async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      }
    }

    const firstService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    await firstService.execute({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: '1'
    })
    const runJsonPath = (await firstService.state({ sessionId: 'session-1', workspaceCwd: root }))
      .runJsonPath
    await lifecycle.onIdleShutdown('python', DEFAULT_PY_ENV)

    const recoveredService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    await recoveredService.executeControl({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: '2'
    })

    const persisted = JSON.parse(await readFile(runJsonPath, 'utf8'))
    expect(persisted.kernel).toMatchObject({
      lastKnownStatus: 'terminated',
      terminatedKernelInstances: [{ kind: 'python', environment: DEFAULT_PY_ENV }]
    })
    const reloadedService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    expect(
      (await reloadedService.state({ sessionId: 'session-1', workspaceCwd: root })).kernelStatus
    ).toBe('terminated')
  })

  it('persists idle after recovering a terminated repl in a recreated runtime service', async () => {
    const root = await createStorageRoot()
    let lifecycle!: NotebookExecutorLifecycleCallbacks
    const executorFactory = (
      _sessionId: string,
      callbacks: NotebookExecutorLifecycleCallbacks
    ): NotebookSessionExecutor => {
      lifecycle = callbacks
      return {
        execute: async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      }
    }

    const firstService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    await firstService.executeControl({ sessionId: 'session-1', workspaceCwd: root, code: '1' })
    await lifecycle.onIdleShutdown('repl', undefined)

    const recoveredService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    await recoveredService.executeControl({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: '2'
    })

    const reloadedService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    const reloadedState = await reloadedService.state({
      sessionId: 'session-1',
      workspaceCwd: root
    })
    expect(reloadedState.kernelStatus).toBe('idle')
  })

  it('keeps a legacy coarse terminated status until an explicit restart', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const executorFactory = (): NotebookSessionExecutor => ({
      execute: async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
        status: 'completed',
        stdout: '',
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: []
      }),
      shutdown: async () => ({ reaped: true })
    })
    const firstService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory
    })
    await firstService.execute({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: '1'
    })
    const runJsonPath = (await firstService.state({ sessionId: 'session-1', workspaceCwd: root }))
      .runJsonPath
    await repository.updateKernelStatus({
      projectId: 'default-project',
      sessionId: 'session-1',
      lane: createRootNotebookLane('default-project', 'session-1', 'root-frame-session-1'),
      status: 'terminated'
    })

    const recoveredService = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory
    })
    await recoveredService.executeControl({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: '2'
    })
    expect(JSON.parse(await readFile(runJsonPath, 'utf8')).kernel).toMatchObject({
      lastKnownStatus: 'terminated'
    })
    expect(
      JSON.parse(await readFile(runJsonPath, 'utf8')).kernel.terminatedKernelInstances
    ).toBeUndefined()

    await recoveredService.restart({ sessionId: 'session-1', workspaceCwd: root })
    expect(JSON.parse(await readFile(runJsonPath, 'utf8')).kernel).toMatchObject({
      lastKnownStatus: 'idle'
    })
  })

  describe('lifecycle & concurrency (G2/G3/G4/G5)', () => {
    // Executor double that holds each run open until released, recording every start so a test can
    // observe how many runs are concurrently in flight and in what order.
    const holdingService = (
      root: string,
      onStart: (request: NotebookExecutionRequest, release: () => void) => void,
      repository = new NotebookRunRepository(root)
    ): NotebookRuntimeService =>
      new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository,
        environmentStateTracker: {
          prepareRun: vi.fn().mockResolvedValue({
            fingerprint: 'stable',
            inventoryRefreshed: false,
            warnings: []
          }),
          captureCompletedRun: vi.fn().mockRejectedValue(new Error('not under test')),
          inspectPackages: vi.fn(),
          markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
          refreshAfterPackageMutation: vi.fn().mockResolvedValue(undefined)
        },
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => {
            await new Promise<void>((resolve) => onStart(request, resolve))
            return {
              status: 'completed',
              stdout: '',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }
          },
          shutdown: async () => ({ reaped: true })
        })
      })

    it('writes a running kernel status during a live run, then settles to idle (G4)', async () => {
      const root = await createStorageRoot()
      let release: (() => void) | undefined
      let signalStarted!: () => void
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve
      })
      const service = holdingService(root, (_request, resolve) => {
        release = resolve
        signalStarted()
      })

      const run = service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })
      try {
        // Use the execution boundary, not a one-second polling budget under load.
        await Promise.race([
          started,
          run.then(() => {
            throw new Error('Run settled before the holding executor started')
          })
        ])
        const midFlight = await service.state({ sessionId: 'session-1', workspaceCwd: root })
        expect(midFlight.kernelStatus).toBe('running')
      } finally {
        // Settle before fixture deletion, including if the mid-flight assertion fails.
        release?.()
        await run
      }
      const settled = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(settled.kernelStatus).toBe('idle')
    })

    it('keeps ordinary running/idle status in memory without rewriting run.json', async () => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const statusWrite = vi.spyOn(repository, 'updateKernelStatus')
      let release: (() => void) | undefined
      let signalStarted!: () => void
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve
      })
      const service = holdingService(
        root,
        (_request, resolve) => {
          release = resolve
          signalStarted()
        },
        repository
      )

      const run = service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })
      try {
        // Await the executor boundary, not a one-second polling budget under CI coverage.
        await Promise.race([
          started,
          run.then(() => {
            throw new Error('Run settled before the holding executor started')
          })
        ])
        expect(
          (await service.state({ sessionId: 'session-1', workspaceCwd: root })).kernelStatus
        ).toBe('running')
      } finally {
        release?.()
        await run
      }

      expect(statusWrite).not.toHaveBeenCalled()
    })

    it('keeps the kernel idle when the runtime mutation policy rejects before execution', async () => {
      const root = await createStorageRoot()
      let executorStarted = false
      const service = holdingService(root, () => {
        executorStarted = true
      })

      const run = await service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: `open(os.path.join(os.environ["OPEN_SCIENCE_RUNTIME_DIR"], "blocked"), "w")`
      })

      expect(run.status).toBe('failed')
      expect(run.text.traceback).toMatch(/MANAGED_RUNTIME_MUTATION_BLOCKED/)
      expect(executorStarted).toBe(false)
      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.kernelStatus).toBe('idle')
    })

    it('runs python and r concurrently while serializing same-language runs (G5)', async () => {
      const root = await createStorageRoot()
      let active = 0
      let maxConcurrent = 0
      let finishing = false
      const releases: Array<{ language?: string; release: () => void }> = []
      const service = holdingService(root, (request, resolve) => {
        if (finishing) {
          resolve()
          return
        }
        active += 1
        maxConcurrent = Math.max(maxConcurrent, active)
        releases.push({ language: request.language, release: resolve })
      })
      // Undo the shared active counter as each held run is released.
      const drain = (entry: { release: () => void }): void => {
        active -= 1
        entry.release()
      }

      // Pre-create the cells sequentially (the write-lock dance can't run concurrently), then fire the
      // runs at once so the per-kind execution queues — not the write lock — govern concurrency.
      const makeCell = async (cellId: string, language: 'python' | 'r'): Promise<void> => {
        const begin = await service.beginCodeCell({
          sessionId: 's',
          workspaceCwd: root,
          cellId,
          language
        })
        await service.appendCodeCell({
          sessionId: 's',
          workspaceCwd: root,
          writeId: begin.writeId,
          cellId,
          delta: '1'
        })
        await service.finishCodeCell({
          sessionId: 's',
          workspaceCwd: root,
          writeId: begin.writeId,
          cellId
        })
      }
      await makeCell('py1', 'python')
      await makeCell('r1', 'r')
      await makeCell('py2', 'python')

      const py1 = service.runCell({ sessionId: 's', workspaceCwd: root, cellId: 'py1' })
      const r1 = service.runCell({ sessionId: 's', workspaceCwd: root, cellId: 'r1' })
      const py2 = service.runCell({ sessionId: 's', workspaceCwd: root, cellId: 'py2' })

      try {
        // python and r are independent processes → both enter the executor at once; the second python
        // queues behind the first, so exactly two runs (one python, one r) are in flight.
        await vi.waitFor(() => expect(releases).toHaveLength(2), { timeout: 10_000 })
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(releases).toHaveLength(2)
        expect(maxConcurrent).toBe(2)
        expect(releases.map((entry) => entry.language).sort()).toEqual(['python', 'r'])

        // Drain the first python; the queued second python now takes the freed python slot (still only
        // two concurrent, never three).
        drain(releases.find((entry) => entry.language === 'python')!)
        await vi.waitFor(() => expect(releases).toHaveLength(3), { timeout: 10_000 })
        expect(maxConcurrent).toBe(2)
      } finally {
        // Settle queued work before afterEach removes the repository, including assertion failures.
        finishing = true
        releases.forEach((entry) => entry.release())
        await Promise.all([py1, r1, py2])
      }
    })

    it('blocks a package install on the same language until an in-flight run finishes (G2)', async () => {
      const root = await createStorageRoot()
      const events: string[] = []
      const runStarted = Promise.withResolvers<void>()
      let releaseRun: (() => void) | undefined
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: {
          prepareRun: vi.fn().mockResolvedValue({
            fingerprint: 'stable',
            inventoryRefreshed: false,
            warnings: []
          }),
          captureCompletedRun: vi.fn().mockRejectedValue(new Error('not under test')),
          inspectPackages: vi.fn(),
          markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
          refreshAfterPackageMutation: vi.fn().mockResolvedValue(undefined)
        },
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => {
            events.push('run:start')
            await new Promise<void>((resolve) => {
              releaseRun = resolve
              runStarted.resolve()
            })
            events.push('run:end')
            return {
              status: 'completed',
              stdout: '',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }
          },
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: async () => {
          events.push('install:run')
          return { ok: true, needsRestart: false, log: '' }
        }
      })

      const run = service.execute({
        sessionId: 's',
        workspaceCwd: root,
        code: '1',
        language: 'python'
      })
      await runStarted.promise

      const install = service.managePackages({ language: 'python', packages: ['numpy'] })
      // The install (exclusive writer) must not start while the run holds the python env read lock.
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(events).toEqual(['run:start'])

      releaseRun?.()
      await Promise.all([run, install])
      expect(events).toEqual(['run:start', 'run:end', 'install:run'])
    })

    it('blocks a run on the same language until an in-flight install finishes (G2)', async () => {
      const root = await createStorageRoot()
      const events: string[] = []
      let releaseInstall: (() => void) | undefined
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: {
          prepareRun: vi.fn().mockResolvedValue({
            fingerprint: 'stable',
            inventoryRefreshed: false,
            warnings: []
          }),
          captureCompletedRun: vi.fn().mockRejectedValue(new Error('not under test')),
          inspectPackages: vi.fn(),
          markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
          refreshAfterPackageMutation: vi.fn().mockResolvedValue(undefined)
        },
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => {
            events.push('run:run')
            return {
              status: 'completed',
              stdout: '',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }
          },
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: async () => {
          events.push('install:start')
          await new Promise<void>((resolve) => {
            releaseInstall = resolve
          })
          events.push('install:end')
          return { ok: true, needsRestart: false, log: '' }
        }
      })

      const install = service.managePackages({ language: 'python', packages: ['numpy'] })
      await vi.waitFor(() => expect(releaseInstall).toBeDefined())

      const run = service.execute({
        sessionId: 's',
        workspaceCwd: root,
        code: '1',
        language: 'python'
      })
      // The run (reader) must wait out the install (exclusive writer) on the same env.
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(events).toEqual(['install:start'])

      releaseInstall?.()
      await Promise.all([install, run])
      expect(events).toEqual(['install:start', 'install:end', 'run:run'])
    })

    it('rechecks a stale repair rejection after a queued run acquires the repaired environment', async () => {
      const root = await createStorageRoot()
      const repairedPython: DiscoveredInterpreter = {
        language: 'python',
        provenance: 'app-managed',
        envId: pythonBin(envPrefix(getRuntimeRoot(root), DEFAULT_PY_ENV)),
        interpreterPath: pythonBin(envPrefix(getRuntimeRoot(root), DEFAULT_PY_ENV)),
        label: DEFAULT_PY_ENV,
        version: '3.12.0',
        runnable: true,
        condaEnv: DEFAULT_PY_ENV
      }
      const firstStarted = createDeferred<void>()
      const releaseFirst = createDeferred<void>()
      const executions: string[] = []
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        discoverRuntimes: async (language) => (language === 'python' ? [repairedPython] : []),
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => {
            executions.push(request.code)
            if (request.code === 'hold_environment()') {
              firstStarted.resolve()
              await releaseFirst.promise
            }
            return {
              status: 'completed',
              stdout: '',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }
          },
          shutdown: async () => ({ reaped: true })
        })
      })

      const first = service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'hold_environment()'
      })
      await firstStarted.promise

      addRepairRequired(getRuntimeRoot(root), DEFAULT_PY_ENV, 'protected-identity-change')
      const repair = service.withEnvLock(DEFAULT_PY_ENV, async () => {
        await service.completeRuntimeRepair('python')
      })
      const queued = service.execute({
        sessionId: 'session-2',
        workspaceCwd: root,
        code: 'run_after_repair()'
      })
      await vi.waitFor(async () => {
        const state = await service.state({ sessionId: 'session-2', workspaceCwd: root })
        expect(state.cells[0]?.status).toBe('running')
      })
      expect(executions).toEqual(['hold_environment()'])

      releaseFirst.resolve()
      await repair
      expect(isRepairRequired(getRuntimeRoot(root), DEFAULT_PY_ENV)).toBe(false)
      const queuedResult = await queued
      expect(queuedResult.text.traceback).not.toContain('RUNTIME_REPAIR_REQUIRED')
      expect(queuedResult).toMatchObject({ status: 'completed' })
      expect(executions).toEqual(['hold_environment()', 'run_after_repair()'])
      await first
    })

    it('does not clear a stale repair rejection after the queued Session changes runtime binding', async () => {
      const root = await createStorageRoot()
      const firstStarted = createDeferred<void>()
      const releaseFirst = createDeferred<void>()
      const executions: NotebookExecutionRequest[] = []
      const externalRuntime: DiscoveredInterpreter = {
        language: 'python',
        provenance: 'user-own',
        envId: '/opt/external-python/bin/python',
        interpreterPath: '/opt/external-python/bin/python',
        label: 'External Python',
        version: '3.13.2',
        runnable: true
      }
      const repairedPython: DiscoveredInterpreter = {
        language: 'python',
        provenance: 'app-managed',
        envId: pythonBin(envPrefix(getRuntimeRoot(root), DEFAULT_PY_ENV)),
        interpreterPath: pythonBin(envPrefix(getRuntimeRoot(root), DEFAULT_PY_ENV)),
        label: DEFAULT_PY_ENV,
        version: '3.12.0',
        runnable: true,
        condaEnv: DEFAULT_PY_ENV
      }
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        discoverRuntimes: async (language) =>
          language === 'python' ? [repairedPython, externalRuntime] : [],
        notebookRuntimeSettings: {
          getSnapshot: async (language) => ({
            language,
            runtimeEnablement: {
              enabled: { [externalRuntime.envId]: true },
              installAuthorized: {}
            },
            manualInterpreters: [],
            packageMirror: {}
          })
        },
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => {
            executions.push(request)
            if (request.code === 'hold_environment()') {
              firstStarted.resolve()
              await releaseFirst.promise
            }
            return {
              status: 'completed',
              stdout: '',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }
          },
          shutdown: async () => ({ reaped: true })
        })
      })

      const first = service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'hold_environment()'
      })
      await firstStarted.promise

      addRepairRequired(getRuntimeRoot(root), DEFAULT_PY_ENV, 'protected-identity-change')
      const repair = service.withEnvLock(DEFAULT_PY_ENV, async () => {
        await service.completeRuntimeRepair('python')
      })
      const queued = service.execute({
        sessionId: 'session-2',
        workspaceCwd: root,
        code: 'must_not_run_with_stale_binding()'
      })
      await vi.waitFor(async () => {
        const state = await service.state({ sessionId: 'session-2', workspaceCwd: root })
        expect(state.cells[0]?.status).toBe('running')
      })

      await service.bindRuntime({
        sessionId: 'session-2',
        workspaceCwd: root,
        language: 'python',
        runtimeId: externalRuntime.envId
      })
      releaseFirst.resolve()
      await repair

      const queuedResult = await queued
      expect(queuedResult).toMatchObject({
        status: 'failed',
        text: { traceback: expect.stringContaining('RUNTIME_BINDING_CHANGED') }
      })
      expect(executions.map((request) => request.code)).toEqual(['hold_environment()'])
      await first
    })

    it('does not block a different-language run behind an install (G2)', async () => {
      const root = await createStorageRoot()
      const events: string[] = []
      let releaseInstall: (() => void) | undefined
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: verifiedPackageMutationTracker(),
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => {
            events.push(`run:${request.language}`)
            return {
              status: 'completed',
              stdout: '',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }
          },
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: async () => {
          events.push('install:python:start')
          await new Promise<void>((resolve) => {
            releaseInstall = resolve
          })
          return { ok: true, needsRestart: false, log: '' }
        }
      })

      const install = service.managePackages({ language: 'python', packages: ['numpy'] })
      await vi.waitFor(() => expect(releaseInstall).toBeDefined())

      // An r run proceeds to completion even while a python install holds the python env lock — the
      // lock is keyed per language, so it only blocks the target env's queue.
      const rRun = await service.execute({
        sessionId: 's',
        workspaceCwd: root,
        code: '1',
        language: 'r'
      })
      expect(rRun.status).toBe('completed')
      expect(events).toContain('run:r')

      releaseInstall?.()
      await install
    })

    it('serializes environment mutations that target the same environment', async () => {
      const root = await createStorageRoot()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root)
      })
      const events: string[] = []
      let releaseFirst: (() => void) | undefined

      const first = service.withEnvLock('analysis', async () => {
        events.push('first:start')
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
        events.push('first:end')
      })
      await vi.waitFor(() => expect(releaseFirst).toBeDefined())

      const second = service.withEnvLock('analysis', async () => {
        events.push('second:start')
      })
      await Promise.resolve()
      expect(events).toEqual(['first:start'])

      releaseFirst?.()
      await Promise.all([first, second])
      expect(events).toEqual(['first:start', 'first:end', 'second:start'])
    })

    it('releases environment mutation admission after a failed operation', async () => {
      const root = await createStorageRoot()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root)
      })

      await expect(
        service.withEnvLock('analysis', async () => {
          throw new Error('mutation failed')
        })
      ).rejects.toThrow('mutation failed')

      await expect(
        service.withEnvLock('analysis', async () => 'next mutation admitted')
      ).resolves.toBe('next mutation admitted')
    })

    it('allows environment mutations for different environments to proceed concurrently', async () => {
      const root = await createStorageRoot()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root)
      })
      const events: string[] = []
      let releaseFirst: (() => void) | undefined

      const first = service.withEnvLock('analysis-a', async () => {
        events.push('first:start')
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
        events.push('first:end')
      })
      await vi.waitFor(() => expect(releaseFirst).toBeDefined())

      await service.withEnvLock('analysis-b', async () => {
        events.push('second:start')
      })
      expect(events).toEqual(['first:start', 'second:start'])

      releaseFirst?.()
      await first
      expect(events).toEqual(['first:start', 'second:start', 'first:end'])
    })

    it('leaves a terminated kernel status after a run whose kernel rejected (G3)', async () => {
      const root = await createStorageRoot()
      let lifecycle!: NotebookExecutorLifecycleCallbacks
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        executorFactory: (_sessionId, callbacks) => ({
          execute: async (): Promise<NotebookExecutionResult> => {
            lifecycle = callbacks
            // Simulate the executor's onTerminated firing mid-run (crash), then the run rejecting so
            // the runtime service's executor-rejection path sets executedOnLiveKernel false.
            await lifecycle.onTerminated('python', DEFAULT_PY_ENV)
            throw new Error('Notebook kernel process exited.')
          },
          shutdown: async () => ({ reaped: true })
        })
      })

      const summary = await service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: '1',
        language: 'python'
      })
      expect(summary.status).toBe('failed')

      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.kernelStatus).toBe('terminated')
    })

    it('does not overwrite a mid-run termination with idle when the executor resolves (G3)', async () => {
      const root = await createStorageRoot()
      let lifecycle!: NotebookExecutorLifecycleCallbacks
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        executorFactory: (_sessionId, callbacks) => ({
          execute: async (request): Promise<NotebookExecutionResult> => {
            lifecycle = callbacks
            // The real executor catches a crash internally and RESOLVES a failed result while its
            // onTerminated callback fires — the terminatedKernels guard must still keep 'terminated'.
            await lifecycle.onTerminated('python', DEFAULT_PY_ENV)
            return {
              status: 'failed',
              stdout: '',
              stderr: 'boom',
              traceback: 'boom',
              cwdAfter: request.cwd,
              outputs: []
            }
          },
          shutdown: async () => ({ reaped: true })
        })
      })

      await service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: '1',
        language: 'python'
      })

      const state = await service.state({ sessionId: 'session-1', workspaceCwd: root })
      expect(state.kernelStatus).toBe('terminated')
    })

    it('clears a crash terminated status once a clean run of that kind completes (G3)', async () => {
      const root = await createStorageRoot()
      let mode: 'crash' | 'ok' = 'crash'
      let lifecycle!: NotebookExecutorLifecycleCallbacks
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        executorFactory: (_sessionId, callbacks) => ({
          execute: async (request): Promise<NotebookExecutionResult> => {
            lifecycle = callbacks
            if (mode === 'crash') {
              await lifecycle.onTerminated('python', DEFAULT_PY_ENV)
              return {
                status: 'failed',
                stdout: '',
                stderr: 'boom',
                traceback: 'boom',
                cwdAfter: request.cwd,
                outputs: []
              }
            }
            return {
              status: 'completed',
              stdout: '',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }
          },
          shutdown: async () => ({ reaped: true })
        })
      })

      await service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: '1',
        language: 'python'
      })
      expect(
        (await service.state({ sessionId: 'session-1', workspaceCwd: root })).kernelStatus
      ).toBe('terminated')

      // The next clean run of the same kind clears the flag at run start and settles back to 'idle'.
      mode = 'ok'
      await service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: '2',
        language: 'python'
      })
      expect(
        (await service.state({ sessionId: 'session-1', workspaceCwd: root })).kernelStatus
      ).toBe('idle')
    })
  })

  it('restart falls back to shutdown+recreate when the executor has no restart()', async () => {
    const root = await createStorageRoot()
    let shutdowns = 0
    let factoryCalls = 0
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => {
        factoryCalls += 1
        return {
          execute: async (request): Promise<NotebookExecutionResult> => ({
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          shutdown: async () => {
            shutdowns += 1
            return { reaped: true }
          }
        }
      }
    })

    await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })
    expect(factoryCalls).toBe(1)

    await service.restart({ sessionId: 'session-1', workspaceCwd: root })

    expect(shutdowns).toBe(1)
    expect(factoryCalls).toBe(2)
  })

  it('surfaces (without throwing) when the session cwd has disappeared before a run', async () => {
    const root = await createStorageRoot()
    // A cell can os.chdir() to a directory outside the repository-managed session tree (whose
    // sub-directories are recreated on every write); simulate that, then delete it.
    const changedCwd = await mkdtemp(join(tmpdir(), 'open-science-notebook-chdir-'))
    const error = vi.fn()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      logger: { info: vi.fn(), warn: vi.fn(), error },
      executorFactory: () => ({
        execute: async (): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: changedCwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })

    // First run establishes the session and leaves it chdir'd into a real (temp) directory.
    const first = await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '1' })
    expect(first.status).toBe('completed')

    // The directory the interpreter last chdir'd into is now gone.
    await rm(changedCwd, { recursive: true, force: true })

    const second = await service.execute({ sessionId: 'session-1', workspaceCwd: root, code: '2' })

    expect(second.status).toBe('completed')
    expect(error).toHaveBeenCalledWith('session working directory is missing before execution', {
      sessionId: 'session-1'
    })
  })

  describe('inspectPackages', () => {
    it('reads package metadata from the session-bound runtime without invoking the installer', async () => {
      const root = await createStorageRoot()
      const runtimeRoot = getRuntimeRoot(root)
      const interpreter = pythonBin(envPrefix(runtimeRoot, DEFAULT_PY_ENV))
      await mkdir(dirname(interpreter), { recursive: true })
      await writeFile(interpreter, '', 'utf8')
      writeReadyMarker(runtimeRoot, DEFAULT_ENV_VERSION, 'ready')
      const inspectPackages = vi.fn().mockResolvedValue({
        inventory: { source: 'full-scan', validation: 'full-scan' },
        packages: [
          {
            requested: 'numpy',
            name: 'numpy',
            status: 'installed',
            version: '2.2.0',
            versionStatus: 'known'
          }
        ]
      })
      const installPackagesImpl = vi.fn()
      const provisionPython = vi.fn(async () => undefined)
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: {
          prepareRun: vi.fn(),
          captureCompletedRun: vi.fn(),
          inspectPackages,
          markPackageMutationDirty: vi.fn(),
          refreshAfterPackageMutation: vi.fn()
        },
        executorFactory: () => ({
          execute: async () => {
            throw new Error('not used')
          },
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl
      })
      service.setDefaultEnvProvisioner({
        provisionPython,
        provisionR: vi.fn(async () => undefined)
      })

      const result = await service.inspectPackages({
        language: 'python',
        packages: ['numpy'],
        projectId: 'default-project',
        sessionId: 'session-1',
        workspaceCwd: root
      })

      expect(result).toMatchObject({
        language: 'python',
        environmentName: 'default-python',
        runtimeSource: 'managed',
        packages: [{ name: 'numpy', status: 'installed', version: '2.2.0' }]
      })
      expect(inspectPackages).toHaveBeenCalledWith(
        expect.objectContaining({
          language: 'python',
          environmentName: 'default-python',
          runtimeSource: 'managed'
        }),
        ['numpy']
      )
      expect(provisionPython).not.toHaveBeenCalled()
      expect(installPackagesImpl).not.toHaveBeenCalled()
    })

    it('refuses to provision a missing default runtime under read-only inspection permission', async () => {
      const root = await createStorageRoot()
      const inspectPackages = vi.fn()
      const provisionPython = vi.fn(async () => undefined)
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: {
          prepareRun: vi.fn(),
          captureCompletedRun: vi.fn(),
          inspectPackages,
          markPackageMutationDirty: vi.fn(),
          refreshAfterPackageMutation: vi.fn()
        },
        executorFactory: () => ({
          execute: async () => {
            throw new Error('not used')
          },
          shutdown: async () => ({ reaped: true })
        })
      })
      service.setDefaultEnvProvisioner({
        provisionPython,
        provisionR: vi.fn(async () => undefined)
      })

      await expect(
        service.inspectPackages({
          language: 'python',
          packages: ['numpy'],
          projectId: 'default-project',
          sessionId: 'session-1',
          workspaceCwd: root
        })
      ).rejects.toThrow(/DEFAULT_RUNTIME_NOT_READY.*notebook_execute/)
      expect(provisionPython).not.toHaveBeenCalled()
      expect(inspectPackages).not.toHaveBeenCalled()
    })

    it('refuses package inspection for an external runtime so interpreter execution uses notebook approval', async () => {
      const root = await createStorageRoot()
      const runtimeId = '/opt/external-python/bin/python'
      const inspectPackages = vi.fn().mockResolvedValue({
        inventory: { source: 'full-scan', validation: 'full-scan' },
        packages: []
      })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        discoverRuntimes: async (language) =>
          language === 'python'
            ? [
                {
                  language: 'python',
                  provenance: 'user-own',
                  envId: runtimeId,
                  interpreterPath: runtimeId,
                  label: 'External Python',
                  version: '3.13.2',
                  runnable: true
                }
              ]
            : [],
        notebookRuntimeSettings: {
          getSnapshot: async (language) => ({
            language,
            runtimeEnablement: {
              enabled: { [runtimeId]: true },
              installAuthorized: {}
            },
            manualInterpreters: [],
            packageMirror: {}
          })
        },
        environmentStateTracker: {
          prepareRun: vi.fn(),
          captureCompletedRun: vi.fn(),
          inspectPackages,
          markPackageMutationDirty: vi.fn(),
          refreshAfterPackageMutation: vi.fn()
        },
        executorFactory: () => ({
          execute: async () => {
            throw new Error('not used')
          },
          shutdown: async () => ({ reaped: true })
        })
      })
      await service.bindRuntime({
        sessionId: 'session-1',
        workspaceCwd: root,
        language: 'python',
        runtimeId
      })

      await expect(
        service.inspectPackages({
          language: 'python',
          packages: ['numpy'],
          projectId: 'default-project',
          sessionId: 'session-1',
          workspaceCwd: root
        })
      ).rejects.toThrow(/EXTERNAL_RUNTIME_INSPECTION_REQUIRES_EXECUTION.*notebook_execute/)
      expect(inspectPackages).not.toHaveBeenCalled()
    })
  })

  describe('managePackages', () => {
    it('returns verified requested package changes alongside related inventory changes', async () => {
      const root = await createStorageRoot()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: {
          prepareRun: vi.fn(),
          captureCompletedRun: vi.fn(),
          inspectPackages: vi.fn(),
          markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
          refreshAfterPackageMutation: vi.fn().mockResolvedValue({
            result: 'success',
            packageChanges: [
              {
                name: 'numpy',
                ecosystem: 'python',
                relationship: 'requested',
                change: 'updated',
                beforeVersion: '2.1.0',
                afterVersion: '2.2.0'
              },
              {
                name: 'packaging',
                ecosystem: 'python',
                relationship: 'unattributed',
                change: 'updated',
                beforeVersion: '24.0',
                afterVersion: '25.0'
              }
            ]
          })
        },
        executorFactory: () => ({
          execute: async () => {
            throw new Error('not used')
          },
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: vi.fn().mockResolvedValue({
          ok: true,
          needsRestart: false,
          log: 'installer succeeded',
          method: 'conda'
        })
      })

      const result = await service.managePackages({ language: 'python', packages: ['numpy'] })

      expect(result.packageChanges).toEqual([
        expect.objectContaining({
          name: 'numpy',
          relationship: 'requested',
          change: 'updated',
          beforeVersion: '2.1.0',
          afterVersion: '2.2.0'
        }),
        expect.objectContaining({
          name: 'packaging',
          relationship: 'unattributed',
          change: 'updated',
          beforeVersion: '24.0',
          afterVersion: '25.0'
        })
      ])
      expect(result.target).toMatchObject({
        language: 'python',
        selection: 'implicit-default',
        runtimeSource: 'managed',
        environmentName: DEFAULT_PY_ENV,
        runtimeId: expect.any(String),
        label: DEFAULT_PY_ENV
      })
      expect(result.environmentName).toBe('default-python')
    })

    it('quarantines and stops an R runtime after a protected r-base identity violation', async () => {
      const root = await createStorageRoot()
      const execute = vi.fn(async (): Promise<NotebookExecutionResult> => {
        throw new Error('a quarantined kernel must not execute')
      })
      const terminate = vi.fn(async () => undefined)
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: {
          prepareRun: vi.fn(),
          captureCompletedRun: vi.fn(),
          inspectPackages: vi.fn(),
          markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
          refreshAfterPackageMutation: vi.fn().mockResolvedValue({ result: 'failure' })
        },
        executorFactory: () => ({
          execute,
          terminate,
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: vi.fn().mockResolvedValue({
          ok: false,
          needsRestart: false,
          log: 'r-base build changed',
          method: 'conda',
          repairRequired: true,
          error: 'Protected r-base changed unexpectedly. Run Repair.'
        })
      })

      await service.state({ sessionId: 'session-1', workspaceCwd: root })
      const result = await service.managePackages({
        sessionId: 'session-1',
        workspaceCwd: root,
        language: 'r',
        packages: ['dplyr']
      })

      // Quarantine runs while manage_packages still holds the environment install lock.
      expect(isRepairRequired(getRuntimeRoot(root), DEFAULT_R_ENV)).toBe(true)
      expect(terminate).toHaveBeenCalledWith('r', DEFAULT_R_ENV)

      const run = await service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        code: 'R.version.string',
        language: 'r'
      })
      expect(run.status).toBe('failed')
      expect(run.text.traceback).toMatch(/RUNTIME_REPAIR_REQUIRED/)
      expect(execute).not.toHaveBeenCalled()
      expect(result.repairRequired).toBe(true)
    })

    it('keeps the in-process repair gate when the protected-identity journal update fails', async () => {
      const root = await createStorageRoot()
      const execute = vi.fn(async (): Promise<NotebookExecutionResult> => {
        throw new Error('a repair-blocked kernel must not execute')
      })
      const terminate = vi.fn(async () => undefined)
      const update = vi
        .spyOn(RuntimeOperationJournal.prototype, 'update')
        .mockRejectedValueOnce(new Error('journal update denied'))
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: verifiedPackageMutationTracker(),
        executorFactory: () => ({
          execute,
          terminate,
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: vi.fn().mockResolvedValue({
          ok: false,
          needsRestart: false,
          log: 'r-base changed',
          repairRequired: true,
          error: 'Protected r-base changed unexpectedly. Run Repair.'
        })
      })

      try {
        await service.state({ sessionId: 'session-1', workspaceCwd: root })
        const failure = await service.managePackages({
          sessionId: 'session-1',
          workspaceCwd: root,
          language: 'r',
          packages: ['dplyr']
        })
        expectBoundedPackageFailure(
          failure,
          expectedManagedTarget(getRuntimeRoot(root), 'r', DEFAULT_R_ENV),
          /journal update denied/
        )

        const run = await service.execute({
          sessionId: 'session-1',
          workspaceCwd: root,
          code: 'R.version.string',
          language: 'r'
        })
        expect(run.status).toBe('failed')
        expect(run.text.traceback).toMatch(/RUNTIME_REPAIR_REQUIRED/)
        expect(terminate).toHaveBeenCalledWith('r', DEFAULT_R_ENV)
        expect(execute).not.toHaveBeenCalled()
      } finally {
        update.mockRestore()
      }
    })

    it('retains recovery evidence and blocks execution when the repair registry is unwritable', async () => {
      const root = await createStorageRoot()
      const runtimeRoot = getRuntimeRoot(root)
      const execute = vi.fn(async (): Promise<NotebookExecutionResult> => {
        throw new Error('a repair-blocked kernel must not execute')
      })
      const terminate = vi.fn(async () => undefined)
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: {
          prepareRun: vi.fn(),
          captureCompletedRun: vi.fn(),
          inspectPackages: vi.fn(),
          markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
          refreshAfterPackageMutation: vi.fn().mockResolvedValue({ result: 'failure' })
        },
        executorFactory: () => ({
          execute,
          terminate,
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: vi.fn().mockImplementation(async () => {
          // The pre-install gate must see a healthy, missing registry. Make the target unwritable only
          // after the simulated installer reports an identity change, so this test reaches quarantine.
          await mkdir(repairRegistryPath(runtimeRoot), { recursive: true })
          return {
            ok: false,
            needsRestart: false,
            log: 'r-base changed',
            repairRequired: true,
            error: 'Protected r-base changed unexpectedly. Run Repair.'
          }
        })
      })

      await service.state({ sessionId: 'session-1', workspaceCwd: root })
      const failure = await service.managePackages({
        sessionId: 'session-1',
        workspaceCwd: root,
        language: 'r',
        packages: ['dplyr']
      })
      expectBoundedPackageFailure(
        failure,
        expectedManagedTarget(runtimeRoot, 'r', DEFAULT_R_ENV),
        /REPAIR_QUARANTINE_FAILED/
      )

      expect(terminate).toHaveBeenCalledWith('r', DEFAULT_R_ENV)
      expect(
        await RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot)).pending()
      ).toHaveLength(1)
      const run = await service.execute({
        sessionId: 'session-1',
        workspaceCwd: root,
        language: 'r',
        code: 'R.version.string'
      })
      expect(run.status).toBe('failed')
      expect(run.text.traceback).toMatch(/RUNTIME_REPAIR_REQUIRED/)
      expect(execute).not.toHaveBeenCalled()

      // The registry failure is transient, but the retained journal is the only durable evidence that
      // this was a protected identity change. Recovery must replay the stronger reason rather than
      // downgrading it to an interrupted install that an ordinary package install could clear.
      await rm(repairRegistryPath(runtimeRoot), { recursive: true, force: true })
      const restartedInstall = vi
        .fn()
        .mockResolvedValue({ ok: true, needsRestart: false, log: 'ordinary install' })
      const restarted = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: verifiedPackageMutationTracker(),
        executorFactory: () => ({
          execute,
          terminate,
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: restartedInstall
      })

      await restarted.recoverInterruptedOperations()
      expect(isProtectedIdentityRepairRequired(runtimeRoot, DEFAULT_R_ENV)).toBe(true)
      const retry = await restarted.managePackages({ language: 'r', packages: ['ggplot2'] })
      expect(retry.ok).toBe(false)
      expect(retry.repairRequired).toBe(true)
      expect(restartedInstall).not.toHaveBeenCalled()
    })

    it('blocks both language bindings that share a managed prefix when quarantine persistence fails', async () => {
      const root = await createStorageRoot()
      const runtimeRoot = getRuntimeRoot(root)
      const envName = 'shared-analysis'
      const prefix = envPrefix(runtimeRoot, envName)
      const namedPython = pythonBin(prefix)
      const namedR = rBin(prefix)
      const terminate = vi.fn(async () => undefined)
      const execute = vi.fn(async (): Promise<NotebookExecutionResult> => {
        throw new Error('a repair-blocked shared prefix must not execute')
      })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: verifiedPackageMutationTracker(),
        discoverRuntimes: async (language) => [
          {
            language,
            provenance: 'agent-created',
            envId: language === 'python' ? namedPython : namedR,
            interpreterPath: language === 'python' ? namedPython : namedR,
            label: envName,
            condaEnv: envName,
            version: language === 'python' ? '3.12' : '4.4.3',
            runnable: true
          }
        ],
        executorFactory: () => ({
          execute,
          terminate,
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: vi.fn().mockImplementation(async () => {
          await mkdir(repairRegistryPath(runtimeRoot), { recursive: true })
          return {
            ok: false,
            needsRestart: false,
            log: 'r-base changed',
            repairRequired: true,
            error: 'Protected r-base changed unexpectedly. Run Repair.'
          }
        })
      })

      await service.bindRuntime({
        sessionId: 'shared',
        workspaceCwd: root,
        language: 'python',
        runtimeId: namedPython
      })
      await service.bindRuntime({
        sessionId: 'shared',
        workspaceCwd: root,
        language: 'r',
        runtimeId: namedR
      })
      const failure = await service.managePackages({
        sessionId: 'shared',
        workspaceCwd: root,
        language: 'r',
        packages: ['dplyr']
      })
      expectBoundedPackageFailure(
        failure,
        expectedManagedTarget(runtimeRoot, 'r', envName, 'explicit-binding'),
        /REPAIR_QUARANTINE_FAILED/
      )

      expect(terminate).toHaveBeenCalledWith('r', envName)
      expect(terminate).toHaveBeenCalledWith('python', envName)
      const run = await service.execute({
        sessionId: 'shared',
        workspaceCwd: root,
        language: 'python',
        code: '1'
      })
      expect(run.status).toBe('failed')
      expect(run.text.traceback).toMatch(/RUNTIME_REPAIR_REQUIRED/)
      expect(execute).not.toHaveBeenCalled()
    })

    it('does not start an installer when the durable Environment dirty marker cannot be written', async () => {
      const root = await createStorageRoot()
      const installPackagesImpl = vi.fn().mockResolvedValue({
        ok: true,
        needsRestart: false,
        log: 'unexpected install'
      })
      const dirtyFailure = new Error('environment binding is unwritable')
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: {
          prepareRun: vi.fn(),
          captureCompletedRun: vi.fn(),
          inspectPackages: vi.fn(),
          markPackageMutationDirty: vi.fn().mockRejectedValue(dirtyFailure),
          refreshAfterPackageMutation: vi.fn()
        },
        executorFactory: () => ({
          execute: async () => {
            throw new Error('not used')
          },
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl
      })

      const failure = await service.managePackages({
        language: 'python',
        packages: ['numpy'],
        usePip: true
      })
      expectBoundedPackageFailure(
        failure,
        expectedManagedTarget(getRuntimeRoot(root), 'python', DEFAULT_PY_ENV),
        /environment binding is unwritable/
      )
      expect(installPackagesImpl).not.toHaveBeenCalled()
    })

    it('reports failure when the refreshed inventory cannot verify an installed package', async () => {
      const root = await createStorageRoot()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: {
          prepareRun: vi.fn(),
          captureCompletedRun: vi.fn(),
          inspectPackages: vi.fn(),
          markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
          refreshAfterPackageMutation: vi.fn().mockResolvedValue({
            result: 'failure',
            unsatisfiedPackages: ['dplyr']
          })
        },
        executorFactory: () => ({
          execute: async () => {
            throw new Error('not used')
          },
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: vi.fn().mockResolvedValue({
          ok: true,
          needsRestart: true,
          log: 'micromamba transaction output',
          method: 'conda'
        })
      })

      const result = await service.managePackages({ language: 'r', packages: ['dplyr'] })

      expect(result).toMatchObject({
        ok: false,
        failureStage: 'verification',
        needsRestart: true,
        method: 'conda'
      })
      expect(result.error).toContain('dplyr')
      expect(result.error).toMatch(/could not be verified/i)
    })

    it('reports failure when the post-install inventory refresh throws', async () => {
      const root = await createStorageRoot()
      const info = vi.fn()
      const warn = vi.fn()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        logger: { info, warn, error: vi.fn() },
        environmentStateTracker: {
          prepareRun: vi.fn(),
          captureCompletedRun: vi.fn(),
          inspectPackages: vi.fn(),
          markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
          refreshAfterPackageMutation: vi.fn().mockRejectedValue(new Error('scan failed'))
        },
        executorFactory: () => ({
          execute: async () => {
            throw new Error('not used')
          },
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: vi.fn().mockResolvedValue({
          ok: true,
          needsRestart: true,
          log: 'installer succeeded',
          method: 'conda'
        })
      })

      const result = await service.managePackages({ language: 'python', packages: ['numpy'] })

      expect(result).toMatchObject({ ok: false, needsRestart: true, method: 'conda' })
      expect(result.error).toMatch(/inventory refresh failed/i)
      expect(info).not.toHaveBeenCalledWith('package installer completed', expect.anything())
      expect(warn).toHaveBeenCalledWith(
        'package installer completed',
        expect.objectContaining({
          ok: false,
          error: expect.stringMatching(/inventory refresh failed/i)
        })
      )
    })

    it('writes bounded redacted installer diagnostics to the main-process logger', async () => {
      const root = await createStorageRoot()
      const info = vi.fn()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        logger: { info, warn: vi.fn(), error: vi.fn() },
        environmentStateTracker: {
          prepareRun: vi.fn(),
          captureCompletedRun: vi.fn(),
          inspectPackages: vi.fn(),
          markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
          refreshAfterPackageMutation: vi.fn().mockResolvedValue({ result: 'success' })
        },
        executorFactory: () => ({
          execute: async () => {
            throw new Error('not used')
          },
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: vi.fn().mockResolvedValue({
          ok: true,
          needsRestart: true,
          method: 'conda',
          log:
            'FETCH https://user:password@example.test/channel?token=secret\n' +
            `${'x'.repeat(20_000)}\ntransaction-tail-marker`
        })
      })

      await service.managePackages({ language: 'r', packages: ['ggplot2'] })

      expect(info).toHaveBeenCalledWith(
        'package installer completed',
        expect.objectContaining({
          language: 'r',
          environmentName: 'default-r',
          packages: ['ggplot2'],
          method: 'conda',
          installerLog: expect.objectContaining({ truncated: true })
        })
      )
      const serialized = JSON.stringify(info.mock.calls)
      expect(serialized).not.toContain('password')
      expect(serialized).not.toContain('token=secret')
      expect(serialized).toContain('transaction-tail-marker')
    })

    it('resolves the effective mirror from the injected getPackageMirror + locale and forwards it as installPackages deps', async () => {
      const root = await createStorageRoot()
      const calls: Array<[InstallRequestForTest, Partial<InstallDepsForTest> | undefined]> = []
      const processSandbox = { wrap: vi.fn() }
      const scriptedResult: InstallResultForTest = { ok: true, needsRestart: false, log: 'done' }
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: {
          prepareRun: vi.fn(),
          captureCompletedRun: vi.fn(),
          inspectPackages: vi.fn(),
          markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
          refreshAfterPackageMutation: vi.fn().mockResolvedValue({ result: 'success' })
        },
        executorFactory: () => ({
          execute: async () => {
            throw new Error('not used')
          },
          shutdown: async () => ({ reaped: true })
        }),
        getPackageMirror: () => ({ pypiIndex: 'https://corp.example/simple' }),
        locale: 'zh-CN',
        processSandbox,
        installPackagesImpl: async (request, deps) => {
          calls.push([request, deps])
          return scriptedResult
        }
      })

      const request: InstallRequestForTest = {
        language: 'python',
        packages: ['numpy'],
        usePip: true
      }
      const result = await service.managePackages(request)

      expect(result).toMatchObject(scriptedResult)
      expect(result.target).toMatchObject({
        language: 'python',
        selection: 'implicit-default',
        runtimeSource: 'managed',
        environmentName: DEFAULT_PY_ENV
      })
      expect(result.environmentName).toBe('default-python')
      expect(calls).toHaveLength(1)
      // The service forwards the request with the install target PINNED to the binding-resolved env
      // (default-python here), so it is a copy of the original fields plus `environment`, not the same
      // object reference (the service pins the install target to the binding-resolved env).
      expect(calls[0][0]).toEqual({ ...request, environment: DEFAULT_PY_ENV })
      // The configured pypiIndex overrides the CN region default entirely (effectiveMirror semantics):
      // a configured field wins outright, so condaChannel/cranMirror stay unset rather than CN defaults.
      expect(calls[0][1]).toMatchObject({
        storageRoot: root,
        pypiIndex: 'https://corp.example/simple'
      })
      expect(calls[0][1]?.condaChannel).toBeUndefined()
      expect(calls[0][1]?.cranMirror).toBeUndefined()
      expect(calls[0][1]?.spawn).toBeTypeOf('function')
    })

    it('does not resolve a mirror for a package admission refusal', async () => {
      const root = await createStorageRoot()
      const probe = vi.fn(async () => {
        throw new Error('probe unreachable (test)')
      })
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        getPackageMirror: () => undefined,
        mirrorProbe: { probe }
      })

      resetAutoMirrorCache()
      const result = await service.managePackages({
        language: 'python',
        packages: ['numpy'],
        sessionId: 'unloaded-session'
      })

      expect(probe).not.toHaveBeenCalled()
      expect(result.error).toContain('RUNTIME_SESSION_UNAVAILABLE')
      expect(result.target).toEqual({ language: 'python', selection: 'unresolved' })
    })

    it('falls back to public indexes when no configured or probed mirror is reachable', async () => {
      const root = await createStorageRoot()
      const calls: Array<Partial<InstallDepsForTest> | undefined> = []
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: verifiedPackageMutationTracker(),
        executorFactory: () => ({
          execute: async () => {
            throw new Error('not used')
          },
          shutdown: async () => ({ reaped: true })
        }),
        getPackageMirror: () => undefined,
        locale: 'zh-CN',
        // Force the latency probe to find nothing reachable. The resolver must use public indexes
        // rather than reviving an unverified locale mirror that the probe just rejected.
        mirrorProbe: {
          probe: async () => {
            throw new Error('probe unreachable (test)')
          }
        },
        installPackagesImpl: async (_request, deps) => {
          calls.push(deps)
          return { ok: true, needsRestart: false, log: '' }
        }
      })

      // Clear any mirror cached by an earlier test so the injected probe actually runs.
      resetAutoMirrorCache()
      await service.managePackages({ language: 'r', packages: ['ggplot2'] })

      expect(calls[0]?.condaChannel).toBeUndefined()
      expect(calls[0]?.pypiIndex).toBeUndefined()
      expect(calls[0]?.cranMirror).toBeUndefined()
    })

    it('never spawns real installs when installPackagesImpl is injected (no getPackageMirror wired)', async () => {
      const root = await createStorageRoot()
      let called = false
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: verifiedPackageMutationTracker(),
        executorFactory: () => ({
          execute: async () => {
            throw new Error('not used')
          },
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: async () => {
          called = true
          return { ok: false, needsRestart: false, log: '', error: 'boom' }
        }
      })

      const result = await service.managePackages({ language: 'python', packages: ['seaborn'] })

      expect(called).toBe(true)
      expect(result.error).toBe('boom')
    })
  })

  describe('default executor factory (D-B4)', () => {
    afterEach(() => {
      delete process.env.OPEN_SCIENCE_PYTHON_LOOP
      delete process.env.OPEN_SCIENCE_R_LOOP
      delete process.env.OPEN_SCIENCE_REPL_LOOP
    })

    it('returns every executable notebook resource path (de-pinned: no single pythonBin/rEnvPrefix)', async () => {
      await createStorageRoot()
      const options = resolveDefaultExecutorOptions()

      // The executor now derives each interpreter prefix per request (from request.runtimeRoot + the
      // resolved env name), so the default options no longer pin a single env's bin/prefix.
      expect(options.pythonBin).toBeUndefined()
      expect(options.rEnvPrefix).toBeUndefined()
      // Resolved against the real repo tree (not the temp storage root), so these should exist.
      expect(options.pythonLoopPath).toMatch(/python_loop\.py$/)
      expect(options.rLoopPath).toMatch(/r_loop\.R$/)
      expect(options.replLoopPath).toMatch(/repl_loop\.js$/)
      expect(options.processHostPath).toMatch(/kernel_process_host\.js$/)
      expect(existsSync(options.pythonLoopPath as string)).toBe(true)
      expect(existsSync(options.rLoopPath as string)).toBe(true)
      expect(existsSync(options.replLoopPath as string)).toBe(true)
      expect(existsSync(options.processHostPath as string)).toBe(true)
    })

    it("resolves the crash-safe process host from Electron's unpacked resources layout", async () => {
      const root = await createStorageRoot()
      const resourcesPath = join(root, 'Resources')
      const unpackedNotebook = join(resourcesPath, 'app.asar.unpacked', 'resources', 'notebook')
      const processHostPath = join(unpackedNotebook, 'kernel_process_host.js')
      await mkdir(unpackedNotebook, { recursive: true })
      await writeFile(processHostPath, '// fixture', 'utf8')

      const previous = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
      Object.defineProperty(process, 'resourcesPath', {
        configurable: true,
        value: resourcesPath
      })
      try {
        expect(resolveDefaultExecutorOptions().processHostPath).toBe(processHostPath)
      } finally {
        if (previous) Object.defineProperty(process, 'resourcesPath', previous)
        else Reflect.deleteProperty(process, 'resourcesPath')
      }
    })

    it('honors OPEN_SCIENCE_PYTHON_LOOP / OPEN_SCIENCE_R_LOOP / OPEN_SCIENCE_REPL_LOOP overrides', () => {
      process.env.OPEN_SCIENCE_PYTHON_LOOP = '/tmp/custom-python-loop.py'
      process.env.OPEN_SCIENCE_R_LOOP = '/tmp/custom-r-loop.R'
      process.env.OPEN_SCIENCE_REPL_LOOP = '/tmp/custom-repl-loop.js'

      expect(resolveLoopScriptPaths()).toEqual({
        pythonLoopPath: '/tmp/custom-python-loop.py',
        rLoopPath: '/tmp/custom-r-loop.R',
        replLoopPath: '/tmp/custom-repl-loop.js'
      })
    })

    it('creates and shuts down a session through the default executor', async () => {
      const root = await createStorageRoot()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root)
      })

      const cell = await service.beginCodeCell({ sessionId: 'session-1', workspaceCwd: root })

      expect(cell).toMatchObject({ sessionId: 'session-1', status: 'receiving-code' })
      await expect(
        service.shutdown({ sessionId: 'session-1', workspaceCwd: root })
      ).resolves.toEqual({ sessionId: 'session-1', status: 'shutdown' })
    })
  })

  describe('named environments (D1/D4/D5/D2)', () => {
    const recordingService = (
      root: string,
      executions: NotebookExecutionRequest[],
      platform?: NodeJS.Platform
    ): NotebookRuntimeService =>
      new NotebookRuntimeService({
        platform,
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => {
            executions.push(request)
            return {
              status: 'completed',
              stdout: '',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }
          },
          shutdown: async () => ({ reaped: true })
        })
      })

    it.each([true, false])(
      'admits default R with an unrelated Windows kernel receipt and provisions when needed (ready=%s)',
      async (ready) => {
        const root = await createStorageRoot()
        const previous = new KernelProcessLifecycleOwner({ storageRoot: root, platform: 'win32' })
        const intent = previous.beginSpawn({
          laneKey: 'old-session',
          processKey: 'python:default-python',
          kernelEpochId: 'old-epoch'
        })
        const receipt = previous.recordSpawned(intent, { pid: 4242 })
        const runtimeRoot = getRuntimeRoot(root)
        const prefix = envPrefix(runtimeRoot, DEFAULT_R_ENV)
        await mkdir(dirname(rBin(prefix)), { recursive: true })
        await writeFile(rBin(prefix), '')
        await writeFile(rScriptBin(prefix), '')
        if (ready) writeRReadyMarker(runtimeRoot, DEFAULT_ENV_VERSION, 'now')

        const service = recordingService(root, [], 'win32')
        const provisionR = vi.fn()
        service.setDefaultEnvProvisioner({ provisionPython: vi.fn(), provisionR })
        try {
          await service.recoverInterruptedOperations()
          const run = await service.execute({
            sessionId: 'new-session',
            workspaceCwd: root,
            code: '1',
            language: 'r'
          })
          expect(run.status, run.text.traceback).toBe('completed')
          expect(provisionR).toHaveBeenCalledTimes(ready ? 0 : 1)
          expect(existsSync(receipt.path)).toBe(true)
        } finally {
          await service.dispose()
        }
      }
    )

    it('auto-provisions a missing default env on demand, but not a named env or an existing default', async () => {
      const root = await createStorageRoot()
      const service = recordingService(root, [])
      const provisionR = vi.fn(async () => undefined)
      const provisionPython = vi.fn(async () => undefined)
      service.setDefaultEnvProvisioner({ provisionPython, provisionR })

      // default-r missing → an R run (unbound → managed default) triggers provisionR (build on demand).
      await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'r' })
      expect(provisionR).toHaveBeenCalledTimes(1)
      expect(provisionPython).not.toHaveBeenCalled()

      // An already-materialized default env is not re-provisioned.
      const rBinPath = rBin(envPrefix(join(root, 'runtime'), DEFAULT_R_ENV))
      await mkdir(join(rBinPath, '..'), { recursive: true })
      await writeFile(rBinPath, '')
      await writeFile(rScriptBin(envPrefix(join(root, 'runtime'), DEFAULT_R_ENV)), '')
      writeRReadyMarker(join(root, 'runtime'), DEFAULT_ENV_VERSION, 'now')
      await service.execute({ sessionId: 's', workspaceCwd: root, code: '2', language: 'r' })
      expect(provisionR).toHaveBeenCalledTimes(1)
    })

    it('broadcasts lazy provisioning progress and records its root cause as a failed run', async () => {
      const root = await createStorageRoot()
      const executions: NotebookExecutionRequest[] = []
      const service = recordingService(root, executions)
      const progress: ProvisionProgress[] = []
      service.setDefaultEnvProvisioner(
        {
          provisionPython: async () => undefined,
          provisionR: async (onProgress) => {
            onProgress({
              phase: 'fetch-r',
              event: { code: 'downloading-r-runtime' },
              progress: 0.4
            })
            throw new Error('checksum mismatch')
          }
        },
        (event) => progress.push(event)
      )

      const run = await service.execute({
        sessionId: 's',
        workspaceCwd: root,
        code: '1',
        language: 'r'
      })

      expect(executions).toHaveLength(0)
      expect(run.status).toBe('failed')
      expect(run.text.traceback).toContain('Could not prepare default-r: checksum mismatch')
      expect(progress).toEqual([
        {
          phase: 'fetch-r',
          event: { code: 'downloading-r-runtime' },
          progress: 0.4,
          scope: 'r',
          sessionId: 's'
        },
        {
          phase: 'error',
          diagnostic: 'Could not prepare default-r: checksum mismatch',
          progress: 0,
          scope: 'r',
          sessionId: 's',
          // Tagged so the Settings R card settles out of "preparing" on a first-use provision failure.
          language: 'r'
        }
      ])
    })

    it('threads the binding-resolved env to the executor and records it on the run', async () => {
      const root = await createStorageRoot()
      const executions: NotebookExecutionRequest[] = []
      const service = recordingService(root, executions)

      // Unbound python → the app-managed default env; v4 always threads the resolved env name to the
      // executor (not a per-call argument) and records it on the run for history/replay.
      await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'python' })

      expect(executions[0].environment).toBe('default-python')
      const state = await service.state({ sessionId: 's', workspaceCwd: root })
      expect(state.runs[0].environment).toBe('default-python')
    })

    it('blocks a run on the same bound env until an in-flight install into that env finishes (D5)', async () => {
      const root = await createStorageRoot()
      const events: string[] = []
      let releaseInstall: (() => void) | undefined
      const installStarted = Promise.withResolvers<void>()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: {
          prepareRun: vi.fn().mockResolvedValue({
            fingerprint: 'stable',
            inventoryRefreshed: false,
            warnings: []
          }),
          captureCompletedRun: vi.fn().mockRejectedValue(new Error('not under test')),
          inspectPackages: vi.fn(),
          markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
          refreshAfterPackageMutation: vi.fn().mockResolvedValue(undefined)
        },
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => {
            events.push('run:run')
            return {
              status: 'completed',
              stdout: '',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }
          },
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: async () => {
          events.push('install:start')
          await new Promise<void>((resolve) => {
            releaseInstall = resolve
            installStarted.resolve()
          })
          events.push('install:end')
          return { ok: true, needsRestart: false, log: '' }
        }
      })

      const install = service.managePackages({ language: 'python', packages: ['numpy'] })
      await installStarted.promise

      const run = service.execute({
        sessionId: 's',
        workspaceCwd: root,
        code: '1',
        language: 'python'
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      // The run (reader) waits out the install (writer) on the SAME (default) env.
      expect(events).toEqual(['install:start'])

      releaseInstall?.()
      await Promise.all([install, run])
      expect(events).toEqual(['install:start', 'install:end', 'run:run'])
    })

    it('rechecks the repair gate after a queued run acquires the environment lock', async () => {
      const root = await createStorageRoot()
      let releaseInstall: (() => void) | undefined
      const installStarted = Promise.withResolvers<void>()
      const execute = vi.fn(async (request): Promise<NotebookExecutionResult> => ({
        status: 'completed',
        stdout: '',
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: []
      }))
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: verifiedPackageMutationTracker(),
        executorFactory: () => ({
          execute,
          terminate: async () => undefined,
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: async () => {
          await new Promise<void>((resolve) => {
            releaseInstall = resolve
            installStarted.resolve()
          })
          return {
            ok: false,
            needsRestart: false,
            log: 'protected interpreter changed',
            repairRequired: true,
            error: 'Run Repair.'
          }
        }
      })

      const install = service.managePackages({ language: 'python', packages: ['numpy'] })
      await installStarted.promise
      const run = service.execute({
        sessionId: 's',
        workspaceCwd: root,
        code: '1',
        language: 'python'
      })
      await new Promise((resolve) => setTimeout(resolve, 20))

      releaseInstall?.()
      const [, completedRun] = await Promise.all([install, run])
      expect(completedRun.status).toBe('failed')
      expect(completedRun.text.traceback).toMatch(/RUNTIME_REPAIR_REQUIRED/)
      expect(execute).not.toHaveBeenCalled()
    })

    it('does not block a run in a different env behind an install (D5)', async () => {
      const root = await createStorageRoot()
      const events: string[] = []
      let releaseInstall: (() => void) | undefined
      const installStarted = Promise.withResolvers<void>()
      // v4: a session runs ONE env per language, so "different envs" now means different SESSIONS —
      // an installer session bound to a named env vs a runner session on the app-managed default.
      const namedPy = pythonBin(envPrefix(getRuntimeRoot(root), 'my-analysis'))
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: verifiedPackageMutationTracker(),
        // Surface the named agent-created env so the installer session can bind it.
        discoverRuntimes: async (language) =>
          language === 'python'
            ? [
                {
                  language: 'python',
                  provenance: 'agent-created',
                  envId: namedPy,
                  interpreterPath: namedPy,
                  label: 'my-analysis',
                  condaEnv: 'my-analysis',
                  version: '3.12',
                  runnable: true
                }
              ]
            : [],
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => {
            events.push(`run:${request.environment ?? 'default'}`)
            return {
              status: 'completed',
              stdout: '',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }
          },
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: async () => {
          events.push('install:my-analysis:start')
          await new Promise<void>((resolve) => {
            releaseInstall = resolve
            installStarted.resolve()
          })
          return { ok: true, needsRestart: false, log: '' }
        }
      })

      // Installer session bound to the named env -> its install holds the 'my-analysis' env lock.
      await service.bindRuntime({
        sessionId: 'installer',
        workspaceCwd: root,
        language: 'python',
        runtimeId: namedPy
      })
      const install = service.managePackages({
        sessionId: 'installer',
        language: 'python',
        packages: ['numpy']
      })
      await installStarted.promise

      // A run in a DIFFERENT session on the DEFAULT python env proceeds while the my-analysis install
      // holds only its own env lock — the lock is keyed by resolved env name, not language.
      const run = await service.execute({
        sessionId: 'runner',
        workspaceCwd: root,
        code: '1',
        language: 'python'
      })
      expect(run.status).toBe('completed')
      expect(events).toContain('run:default-python')

      releaseInstall?.()
      await install
    })

    it('manageEnvironments create/list/remove delegates to the injected environment manager', async () => {
      const root = await createStorageRoot()
      const envs: EnvironmentInfo[] = [
        { name: 'default-python', language: 'python', ready: true, isDefault: true }
      ]
      const created: Array<{ name: string; language: string; packages?: string[] }> = []
      const removed: string[] = []
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentManager: {
          createNamedEnvironment: async (name, language, packages) => {
            created.push({ name, language, packages })
            const info: EnvironmentInfo = { name, language, ready: true, isDefault: false }
            envs.push(info)
            return info
          },
          listEnvironments: () => [...envs],
          removeEnvironment: (name) => {
            removed.push(name)
            return envs.filter((env) => env.name !== name)
          }
        }
      })

      const createResult = await service.manageEnvironments({
        action: 'create',
        language: 'python',
        name: 'my-analysis',
        packages: ['numpy']
      })
      expect(created).toEqual([{ name: 'my-analysis', language: 'python', packages: ['numpy'] }])
      expect(createResult).not.toHaveProperty('environments')

      const listResult = await service.manageEnvironments({ action: 'list' })
      expect(listResult).toEqual({
        environments: [
          { name: 'default-python', language: 'python', ready: true, isDefault: true },
          { name: 'my-analysis', language: 'python', ready: true, isDefault: false }
        ]
      })

      const removeResult = await service.manageEnvironments({
        action: 'remove',
        name: 'my-analysis'
      })
      expect(removed).toEqual(['my-analysis'])
      expect(removeResult).toEqual({ removed: { name: 'my-analysis' } })
      expect(removeResult).not.toHaveProperty('environments')
    })

    it('named-env create awaits crash recovery before writing a prefix (barrier)', async () => {
      // create writes into <root>/envs, so it must wait for startup recovery to finish reconciling —
      // otherwise recovery's cleanup/verify could race the fresh create. Seed an interrupted op so
      // recovery has real async work, kick it off, then create WITHOUT awaiting recovery and assert the
      // create only runs after recovery settled.
      const root = await createStorageRoot()
      const runtimeRoot = join(root, 'runtime')
      const staging = join(runtimeRoot, 'packs', '.incoming-crashed')
      await mkdir(staging, { recursive: true })
      const journal = new RuntimeOperationJournal(operationJournalPath(runtimeRoot))
      await journal.begin({
        operationId: 'd',
        kind: 'download',
        runtimeId: 'python-3.12',
        phase: 'fetch',
        startedAt: 100,
        targetPath: staging
      })

      let recoveryDone = false
      const order: string[] = []
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentManager: {
          createNamedEnvironment: async (name, language) => {
            // The observable check: recovery MUST have settled before create touches the prefix.
            order.push(recoveryDone ? 'create-after-recovery' : 'create-before-recovery')
            return { name, language, ready: true, isDefault: false }
          },
          listEnvironments: () => [],
          removeEnvironment: () => []
        }
      })

      // Kick off recovery (do NOT await) and mark when it settles, then immediately create.
      const recovery = service.recoverInterruptedOperations().then(() => {
        recoveryDone = true
        order.push('recovery-done')
      })
      await service.manageEnvironments({
        action: 'create',
        language: 'python',
        name: 'my-analysis'
      })
      await recovery

      expect(order).toEqual(['recovery-done', 'create-after-recovery'])
    })

    it('named-env remove awaits crash recovery before rm -rf a prefix (barrier)', async () => {
      // remove rm -rf's a prefix, so — like create — it must wait for recovery to finish reconciling, or
      // recovery's verify/rebuild could race the delete. Seed an interrupted op for real async recovery
      // work, kick recovery off, remove WITHOUT awaiting it, and assert the delete ran only after
      // recovery settled.
      const root = await createStorageRoot()
      const runtimeRoot = join(root, 'runtime')
      const staging = join(runtimeRoot, 'packs', '.incoming-crashed')
      await mkdir(staging, { recursive: true })
      const journal = new RuntimeOperationJournal(operationJournalPath(runtimeRoot))
      await journal.begin({
        operationId: 'd',
        kind: 'download',
        runtimeId: 'python-3.12',
        phase: 'fetch',
        startedAt: 100,
        targetPath: staging
      })

      let recoveryDone = false
      const order: string[] = []
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentManager: {
          createNamedEnvironment: async (name, language) => ({
            name,
            language,
            ready: true,
            isDefault: false
          }),
          listEnvironments: () => [],
          removeEnvironment: () => {
            order.push(recoveryDone ? 'remove-after-recovery' : 'remove-before-recovery')
            return []
          }
        }
      })

      const recovery = service.recoverInterruptedOperations().then(() => {
        recoveryDone = true
        order.push('recovery-done')
      })
      // 'my-analysis' is agent-created provenance, so it passes the remove guard.
      await service.manageEnvironments({ action: 'remove', name: 'my-analysis' })
      await recovery

      expect(order).toEqual(['recovery-done', 'remove-after-recovery'])
    })

    it('refuses to remove an environment that is in use by a live kernel', async () => {
      const root = await createStorageRoot()
      const removed: string[] = []
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        discoverRuntimes: async (language) =>
          language === 'python'
            ? [
                {
                  language: 'python',
                  provenance: 'agent-created',
                  envId: pythonBin(envPrefix(getRuntimeRoot(root), 'my-analysis')),
                  interpreterPath: pythonBin(envPrefix(getRuntimeRoot(root), 'my-analysis')),
                  label: 'my-analysis',
                  condaEnv: 'my-analysis',
                  version: '3.12',
                  runnable: true
                },
                {
                  language: 'python',
                  provenance: 'agent-created',
                  envId: pythonBin(envPrefix(getRuntimeRoot(root), 'replacement')),
                  interpreterPath: pythonBin(envPrefix(getRuntimeRoot(root), 'replacement')),
                  label: 'replacement',
                  condaEnv: 'replacement',
                  version: '3.12',
                  runnable: true
                }
              ]
            : [],
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => ({
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          shutdown: async () => ({ reaped: true })
        }),
        environmentManager: {
          createNamedEnvironment: async (name, language) => ({
            name,
            language,
            ready: true,
            isDefault: false
          }),
          listEnvironments: () => [],
          removeEnvironment: (name) => {
            removed.push(name)
            return []
          }
        }
      })

      // Bind the named env, then a completed run leaves the my-analysis python proc live (idle, not
      // terminated) — a run now targets the bound env, not a per-call environment argument.
      await service.bindRuntime({
        sessionId: 's',
        workspaceCwd: root,
        language: 'python',
        runtimeId: pythonBin(envPrefix(getRuntimeRoot(root), 'my-analysis'))
      })
      await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'python' })

      await expect(
        service.manageEnvironments({ action: 'remove', name: 'my-analysis' })
      ).rejects.toThrow(/live python Kernel \(status: idle\)/)
      expect(removed).toEqual([])

      // A different env with no live proc is removable.
      await service.manageEnvironments({ action: 'remove', name: 'other-env' })
      expect(removed).toEqual(['other-env'])

      // Follow the public recovery guidance: discover, switch, then remove the old target.
      const listed = await service.listRuntimes({ sessionId: 's', workspaceCwd: root })
      const replacement = listed.runtimes.find((runtime) => runtime.label === 'replacement')!
      await service.switchRuntime({
        sessionId: 's',
        workspaceCwd: root,
        language: 'python',
        runtimeId: replacement.runtimeId
      })
      await expect(
        service.manageEnvironments({ action: 'remove', name: 'my-analysis' })
      ).resolves.toEqual({ removed: { name: 'my-analysis' } })
      expect(removed).toEqual(['other-env', 'my-analysis'])
    })

    it('rejects hostile / reserved environment names before touching the manager (security)', async () => {
      const root = await createStorageRoot()
      const created: string[] = []
      const removed: string[] = []
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        executorFactory: () => ({
          execute: async () => {
            throw new Error('not used')
          },
          shutdown: async () => ({ reaped: true })
        }),
        environmentManager: {
          createNamedEnvironment: async (name, language) => {
            created.push(name)
            return { name, language, ready: true, isDefault: false }
          },
          listEnvironments: () => [],
          removeEnvironment: (name) => {
            removed.push(name)
            return []
          }
        }
      })

      // Path traversal must never reach removeEnvironment's rm -rf (the ship-blocking finding).
      await expect(
        service.manageEnvironments({ action: 'remove', name: '../../../../tmp/victim' })
      ).rejects.toThrow(/Invalid environment name/)
      // Reserved/default/alias names are refused on create so a created env is always reachable.
      for (const reserved of ['python', 'r', 'default-python', 'default-r']) {
        await expect(
          service.manageEnvironments({ action: 'create', language: 'python', name: reserved })
        ).rejects.toThrow(/reserved environment name/)
      }
      // create without a language is a clean domain error, not a raw crash.
      await expect(
        service.manageEnvironments({
          action: 'create',
          name: 'x'
        } as unknown as Parameters<typeof service.manageEnvironments>[0])
      ).rejects.toThrow(/requires a language/)

      expect(created).toEqual([])
      expect(removed).toEqual([])
    })

    it('surfaces the resolved per-env kernel status in state().environments', async () => {
      const root = await createStorageRoot()
      const executions: NotebookExecutionRequest[] = []
      const service = recordingService(root, executions)

      await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'python' })

      const state = await service.state({ sessionId: 's', workspaceCwd: root })
      expect(state.environments).toContainEqual({
        processKey: 'python:default-python',
        kind: 'python',
        environment: 'default-python',
        status: 'idle',
        restartRecommended: false
      })
    })

    it.each([true, false])(
      'flags restartRecommended on the R env after an install (ok: %s) and clears it on restart',
      async (ok) => {
        const root = await createStorageRoot()
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot: root,
          dataRoot: root,
          projectId: 'default-project',
          repository: new NotebookRunRepository(root),
          environmentStateTracker: {
            prepareRun: vi.fn(),
            captureCompletedRun: vi.fn(),
            inspectPackages: vi.fn(),
            markPackageMutationDirty: vi.fn().mockResolvedValue(undefined),
            refreshAfterPackageMutation: vi.fn().mockResolvedValue({ result: 'success' })
          },
          executorFactory: () => ({
            execute: async (request): Promise<NotebookExecutionResult> => ({
              status: 'completed',
              stdout: '',
              stderr: '',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }),
            shutdown: async () => ({ reaped: true })
          }),
          // An R install reports needsRestart; a Python install would not (asserted below).
          installPackagesImpl: async (request) => ({
            ok,
            needsRestart: request.language === 'r',
            log: 'done'
          })
        })

        // Spawn the R kernel status entry so the env view has something to flag.
        await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'r' })

        const rEntry = (
          s: Awaited<ReturnType<typeof service.state>>
        ): NotebookEnvironmentStatus | undefined =>
          s.environments.find((entry) => entry.processKey === 'r:default-r')

        await service.managePackages({ language: 'r', packages: ['ggplot2'] })
        const afterInstall = await service.state({ sessionId: 's', workspaceCwd: root })
        expect(rEntry(afterInstall)?.restartRecommended).toBe(true)

        await service.restart({ sessionId: 's', workspaceCwd: root })
        const afterRestart = await service.state({ sessionId: 's', workspaceCwd: root })
        expect(rEntry(afterRestart)?.restartRecommended).toBe(false)
      }
    )

    it('does not flag restartRecommended for a Python install', async () => {
      const root = await createStorageRoot()
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        repository: new NotebookRunRepository(root),
        environmentStateTracker: verifiedPackageMutationTracker(),
        executorFactory: () => ({
          execute: async (request): Promise<NotebookExecutionResult> => ({
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }),
          shutdown: async () => ({ reaped: true })
        }),
        installPackagesImpl: async () => ({ ok: true, needsRestart: false, log: 'done' })
      })

      await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'python' })
      await service.managePackages({ language: 'python', packages: ['numpy'], usePip: true })
      const state = await service.state({ sessionId: 's', workspaceCwd: root })
      expect(
        state.environments.find((entry) => entry.processKey === 'python:default-python')
          ?.restartRecommended
      ).toBe(false)
    })
  })
})

describe('v4 runtime bindings & agent tools', () => {
  const managedPy: DiscoveredInterpreter = {
    language: 'python',
    provenance: 'app-managed',
    envId: '/root/runtime/envs/default-python/bin/python',
    interpreterPath: '/root/runtime/envs/default-python/bin/python',
    label: 'default-python',
    version: '3.12.0',
    runnable: true,
    condaEnv: DEFAULT_PY_ENV
  }
  const userPyA: DiscoveredInterpreter = {
    language: 'python',
    provenance: 'user-own',
    envId: '/usr/bin/python3',
    interpreterPath: '/usr/bin/python3',
    label: '/usr/bin/python3',
    version: '3.11.0',
    runnable: true
  }
  const userPyB: DiscoveredInterpreter = {
    language: 'python',
    provenance: 'user-own',
    envId: '/opt/py/bin/python3',
    interpreterPath: '/opt/py/bin/python3',
    label: '/opt/py/bin/python3',
    version: '3.10.0',
    runnable: true
  }
  const managedR: DiscoveredInterpreter = {
    language: 'r',
    provenance: 'app-managed',
    envId: '/root/runtime/envs/default-r/bin/R',
    interpreterPath: '/root/runtime/envs/default-r/bin/R',
    label: 'default-r',
    version: '4.3.1',
    runnable: true,
    condaEnv: DEFAULT_R_ENV
  }
  const userR: DiscoveredInterpreter = {
    language: 'r',
    provenance: 'user-own',
    envId: '/usr/local/bin/R',
    interpreterPath: '/usr/local/bin/R',
    label: '/usr/local/bin/R',
    version: '4.4.0',
    runnable: true
  }

  it.each([true, false])(
    'isolates external R restart recommendations across runtimes and sessions (targeted=%s)',
    async (targeted) => {
      const root = await createStorageRoot()
      const otherR = { ...userR, envId: '/other/bin/R', interpreterPath: '/other/bin/R' }
      await mkdir(join(root, 'personal-r-library'))
      const service = bindingService(root, {
        discovered: [userR, otherR, managedR],
        enablement: {
          enabled: { [userR.envId]: true, [otherR.envId]: true, [managedR.envId]: true },
          installAuthorized: { [userR.envId]: true },
          installLibraries: { [userR.envId]: await realpath(join(root, 'personal-r-library')) }
        },
        installPackagesImpl: async () => ({ ok: true, needsRestart: true, log: 'installed' })
      })
      const request = (
        sessionId: string
      ): { sessionId: string; workspaceCwd: string; language: 'r' } => ({
        sessionId,
        workspaceCwd: root,
        language: 'r' as const
      })
      for (const [id, runtimeId] of [
        ['first', userR.envId],
        ['second', userR.envId],
        ['other', otherR.envId],
        ['managed', managedR.envId]
      ]) {
        await service.bindRuntime({ ...request(id), runtimeId })
        expect((await service.state(request(id))).runtimeBindings.r?.runtimeId).toBe(runtimeId)
        expect((await service.execute({ ...request(id), code: '1' })).status).toBe('completed')
      }
      const recommended = async (id: string): Promise<boolean | undefined> =>
        (await service.state(request(id))).environments.find(
          (entry) => entry.processKey === 'r:default-r'
        )?.restartRecommended
      expect(
        (await service.managePackages({ ...request('first'), packages: ['praise'] })).needsRestart
      ).toBe(true)
      expect(await recommended('first')).toBe(true)
      expect(await recommended('second')).toBe(true)
      expect(await recommended('other')).toBe(false)
      expect(await recommended('managed')).toBe(false)
      await service.restart(
        targeted
          ? { sessionId: 'first', workspaceCwd: root, language: 'r', environment: DEFAULT_R_ENV }
          : { sessionId: 'first', workspaceCwd: root }
      )
      expect(await recommended('first')).toBe(false)
      expect(await recommended('second')).toBe(true)
      await service.switchRuntime({ ...request('second'), runtimeId: otherR.envId })
      await service.switchRuntime({ ...request('second'), runtimeId: userR.envId })
      await service.execute({ ...request('second'), code: '1' })
      expect(await recommended('second')).toBe(false)
    }
  )

  // Service with injected discovery + enablement + a recording executor, so the tools run without any
  // real interpreter and executions can be inspected for the resolved interpreter.
  const bindingService = (
    root: string,
    options: {
      discovered?: DiscoveredInterpreter[]
      enablement?: RuntimeEnablement
      executions?: NotebookExecutionRequest[]
      terminations?: string[]
      notebookChanges?: string[]
      terminate?: (kind: 'python' | 'r' | 'repl', env: string) => Promise<void>
      platform?: NodeJS.Platform
      repository?: NotebookRunRepository
      discoverRuntimes?: (language: 'python' | 'r') => Promise<DiscoveredInterpreter[]>
      installPackagesImpl?: (
        request: InstallRequestForTest,
        deps?: Partial<InstallDepsForTest>
      ) => Promise<InstallResultForTest>
      packageChanges?: NotebookEnvironmentPackageChange[]
      environmentManager?: NotebookEnvironmentManager
    } = {}
  ): NotebookRuntimeService => {
    const enablement = options.enablement ?? { enabled: {}, installAuthorized: {} }
    return new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: options.repository ?? new NotebookRunRepository(root),
      discoverRuntimes:
        options.discoverRuntimes ??
        (async (language) =>
          (options.discovered ?? [managedPy, userPyA, userPyB]).filter(
            (env) => env.language === language
          )),
      notebookRuntimeSettings: {
        getSnapshot: async (language) => ({
          language,
          runtimeEnablement: enablement,
          manualInterpreters: [],
          packageMirror: {}
        }),
        setEnvironmentEnabled: async (_language, envId, enabled) => {
          enablement.enabled[envId] = enabled
          return enablement
        }
      },
      platform: options.platform,
      environmentManager: options.environmentManager,
      callbacks: {
        onNotebookChanged: (reference) => options.notebookChanges?.push(reference.sessionId)
      },
      installPackagesImpl: options.installPackagesImpl,
      // A fake installer must have a fake inventory refresh too. Mixing the fake installer with a
      // scan of the host's real /usr/bin/python3 makes these tests depend on runner packages.
      environmentStateTracker: options.installPackagesImpl
        ? {
            ...verifiedPackageMutationTracker(),
            refreshAfterPackageMutation: vi.fn().mockResolvedValue({
              result: 'success',
              ...(options.packageChanges ? { packageChanges: options.packageChanges } : {})
            })
          }
        : undefined,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          options.executions?.push(request)
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true }),
        terminate:
          options.terminate ??
          (async (kind, env) => {
            options.terminations?.push(`${kind}:${env}`)
          })
      })
    })
  }

  describe.each(['python', 'r'] as const)('%s host-owned default binding admission', (language) => {
    const makeApprovalHarness = async (
      multiple = false
    ): Promise<{
      root: string
      service: NotebookRuntimeService
      repository: NotebookRunRepository
      managed: DiscoveredInterpreter
      external: DiscoveredInterpreter
      discovered: DiscoveredInterpreter[]
      enablement: RuntimeEnablement
      executions: NotebookExecutionRequest[]
      terminations: string[]
      request: {
        projectId: string
        sessionId: string
        workspaceCwd: string
        language: NotebookLanguage
        runtimeId: string
      }
      code: string
      discovery: Mock<(language: NotebookLanguage) => Promise<DiscoveredInterpreter[]>>
    }> => {
      const root = await createStorageRoot()
      const managed = { ...(language === 'r' ? managedR : managedPy) }
      const external = { ...(language === 'r' ? userR : userPyA) }
      const discovered = multiple ? [managed, external] : [managed]
      const enablement: RuntimeEnablement = {
        enabled: { [external.envId]: true },
        installAuthorized: {}
      }
      const executions: NotebookExecutionRequest[] = []
      const terminations: string[] = []
      const repository = new NotebookRunRepository(root)
      const discovery = vi.fn(async (language: NotebookLanguage) =>
        discovered.filter((runtime) => runtime.language === language)
      )
      const service = bindingService(root, {
        discovered,
        enablement,
        executions,
        terminations,
        repository,
        discoverRuntimes: discovery
      })
      const request = {
        projectId: 'default-project',
        sessionId: 'admission',
        workspaceCwd: root,
        language,
        runtimeId: managed.envId
      }
      const code = language === 'r' ? 'print(1)' : 'print(1)'
      return {
        root,
        service,
        repository,
        managed,
        external,
        discovered,
        enablement,
        executions,
        terminations,
        request,
        code,
        discovery
      }
    }
    const waitingApproval = (): {
      approve: Mock<() => Promise<boolean>>
      requested: Promise<void>
      respond: (approved: boolean) => void
    } => {
      let markRequested!: () => void
      const requested = new Promise<void>((resolve) => {
        markRequested = resolve
      })
      let respond!: (approved: boolean) => void
      const decision = new Promise<boolean>((resolve) => {
        respond = resolve
      })
      const approve = vi.fn(() => {
        markRequested()
        return decision
      })
      return { approve, requested, respond }
    }

    it('does not probe the other language before first execution', async () => {
      const h = await makeApprovalHarness()
      const pending = waitingApproval()
      h.service.setRuntimeBindingApproval(pending.approve)
      const operation = h.service.execute({ ...h.request, code: h.code })
      await pending.requested
      const probedLanguages = h.discovery.mock.calls.map(([language]) => language)
      pending.respond(false)
      await operation.catch(() => undefined)
      const beforeRun = await h.service.state(h.request)
      expect(beforeRun.cells.some((cell) => cell.code === h.code)).toBe(true)
      expect(probedLanguages).not.toContain(language === 'python' ? 'r' : 'python')
    })

    it('does not replace the Task target with a default or change an existing binding', async () => {
      const h = await makeApprovalHarness(true)
      const signal = new AbortController().signal
      const selected = { ...h.request, runtimeId: h.external.envId }
      h.external.runnable = false
      await expect(h.service.bindTaskRuntime(selected, signal)).rejects.toThrow(/not ready/)
      expect((await h.service.listRuntimes(h.request)).bindings[language]).toBeUndefined()

      h.external.runnable = true
      await h.service.bindTaskRuntime(selected, signal)
      await expect(h.service.bindTaskRuntime(h.request, signal)).rejects.toThrow(/already bound/)
      expect((await h.service.listRuntimes(h.request)).bindings[language]?.runtimeId).toBe(
        h.external.envId
      )
      expect(h.terminations).toEqual([])
    })

    it.each([false, true])(
      'Auto admits the verified default with multiple=%s and preserves the other binding',
      async (multiple) => {
        const h = await makeApprovalHarness(multiple)
        const approval = vi.fn(async (request) => request.defaultManagedFirstBinding)
        h.service.setRuntimeBindingApproval(approval)
        const other = language === 'r' ? managedPy : managedR
        h.discovered.push(other)
        await h.service.bindRuntime({
          ...h.request,
          language: other.language,
          runtimeId: other.envId
        })
        approval.mockClear()
        const write = vi.spyOn(h.repository, 'setRuntimeBindings')
        expect(await h.service.canOwnRuntimeBindingDecision(h.request)).toBe(true)
        expect(write).not.toHaveBeenCalled()
        expect(
          await h.service.bindRuntime(h.request, undefined, { requireHostDecision: true })
        ).toHaveProperty('bound.runtimeId', h.managed.envId)
        expect(approval).toHaveBeenCalledTimes(1)
        expect(approval).toHaveBeenCalledWith(
          expect.objectContaining({ defaultManagedFirstBinding: true })
        )
        const bindings = (await h.service.listRuntimes(h.request)).bindings
        expect(bindings[other.language]?.runtimeId).toBe(other.envId)
        expect(h.terminations).toEqual([])
      }
    )

    it.each(
      (['explicit', 'implicit'] as const).flatMap((entry) =>
        [false, true].map((multiple) => ({ entry, multiple }))
      )
    )(
      'Ask waits once before $entry binding with multiple=$multiple and resumes without another environment approval',
      async ({ entry, multiple }) => {
        const h = await makeApprovalHarness(multiple)
        const pending = waitingApproval()
        h.service.setRuntimeBindingApproval(pending.approve)
        const codeApproval = vi.fn(async () => false)
        h.service.setExecutionApproval(codeApproval)
        const operation =
          entry === 'implicit'
            ? h.service.execute({ ...h.request, code: h.code })
            : h.service.bindRuntime(h.request, undefined, { requireHostDecision: true })
        await pending.requested
        expect(pending.approve).toHaveBeenCalledTimes(1)
        expect(
          (await h.repository.findExisting(h.request.projectId, h.request.sessionId))
            ?.runtimeBindings?.[language]
        ).toBeUndefined()
        expect(h.executions).toEqual([])
        pending.respond(true)
        await operation
        await h.service.execute({ ...h.request, code: h.code })
        expect(pending.approve).toHaveBeenCalledTimes(1)
        expect(codeApproval).not.toHaveBeenCalled()
        expect((await h.service.listRuntimes(h.request)).bindings[language]?.runtimeId).toBe(
          h.managed.envId
        )
        expect(h.executions.length).toBe(entry === 'implicit' ? 2 : 1)
        expect(h.terminations).toEqual([])
      }
    )

    it('Ask asks once for an explicit default even with another enabled candidate', async () => {
      const h = await makeApprovalHarness(true)
      const approval = vi.fn(async () => true)
      const legacy = vi.fn(async () => true)
      h.service.setRuntimeBindingApproval(approval)
      h.service.setExecutionApproval(legacy)
      await h.service.bindRuntime(h.request)
      expect(approval).toHaveBeenCalledTimes(1)
      expect(legacy).not.toHaveBeenCalled()
    })

    it.each(['disabled', 'unrunnable', 'repair-required'] as const)(
      'does not prefer a %s default over multiple other enabled runtimes',
      async (condition) => {
        const h = await makeApprovalHarness(true)
        const additional = {
          ...h.external,
          envId: `${h.external.envId}-other`,
          interpreterPath: `${h.external.interpreterPath}-other`
        }
        h.discovered.push(additional)
        h.enablement.enabled[additional.envId] = true
        if (condition === 'disabled') h.enablement.enabled[h.managed.envId] = false
        if (condition === 'unrunnable') h.managed.runnable = false
        if (condition === 'repair-required') {
          addRepairRequired(
            getRuntimeRoot(h.root),
            language === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV,
            'protected-identity-change'
          )
        }
        const approval = vi.fn(async () => true)
        h.service.setRuntimeBindingApproval(approval)
        await expect(h.service.execute({ ...h.request, code: h.code })).rejects.toThrow(
          `Several ${language} environments`
        )
        expect(approval).not.toHaveBeenCalled()
        expect(h.executions).toEqual([])
        expect((await h.service.listRuntimes(h.request)).bindings[language]).toBeUndefined()
      }
    )

    it.each([false, true])(
      'preserves an existing external binding when the default is ready (unavailable=%s)',
      async (unavailable) => {
        const h = await makeApprovalHarness(true)
        await h.service.bindRuntime({ ...h.request, runtimeId: h.external.envId })
        if (unavailable) {
          h.enablement.enabled[h.external.envId] = false
          await h.service.revokeRuntime(language, h.external.envId)
        }
        const approval = vi.fn(async () => true)
        h.service.setRuntimeBindingApproval(approval)
        const operation = h.service.execute({ ...h.request, code: h.code })
        if (unavailable) {
          expect(await operation).toMatchObject({ status: 'failed', kernelDispatched: false })
          expect(h.executions).toEqual([])
        } else {
          expect(await operation).toMatchObject({ status: 'completed' })
          expect(h.executions).toHaveLength(1)
          expect(h.executions[0].resolvedInterpreter?.command).toBe(
            language === 'r' ? '/usr/local/bin/Rscript' : h.external.interpreterPath
          )
        }
        expect(approval).not.toHaveBeenCalled()
        expect((await h.service.listRuntimes(h.request)).bindings[language]).toMatchObject({
          runtimeId: h.external.envId,
          status: unavailable ? 'unavailable' : 'active'
        })
      }
    )

    it('reuses a live and persisted binding without persistence, approval or kernel stop', async () => {
      const h = await makeApprovalHarness()
      const approval = vi.fn(async () => true)
      h.service.setRuntimeBindingApproval(approval)
      await h.service.bindRuntime(h.request)
      await h.service.execute({ ...h.request, code: h.code })
      approval.mockClear()
      const write = vi.spyOn(h.repository, 'setRuntimeBindings')
      await h.service.bindRuntime(h.request)
      expect(write).not.toHaveBeenCalled()
      expect(approval).not.toHaveBeenCalled()
      const restored = bindingService(h.root, {
        discovered: h.discovered,
        enablement: h.enablement,
        repository: h.repository,
        terminations: h.terminations
      })
      restored.setRuntimeBindingApproval(approval)
      expect(await restored.canOwnRuntimeBindingDecision(h.request)).toBe(true)
      await restored.bindRuntime(h.request, undefined, { requireHostDecision: true })
      expect(approval).not.toHaveBeenCalled()
      expect(h.terminations).toEqual([])
      await h.service.shutdownAll()
      await restored.shutdownAll()
    })

    it.each(['deny', 'cancel', 'delete'] as const)(
      'does not commit or execute after Ask %s, even after late Allow',
      async (action) => {
        const h = await makeApprovalHarness()
        const pending = waitingApproval()
        const controller = new AbortController()
        h.service.setRuntimeBindingApproval(pending.approve)
        const operation = h.service.execute({ ...h.request, code: h.code }, controller.signal)
        const rejected = expect(operation).rejects.toThrow(
          action === 'deny' ? 'declined' : action === 'cancel' ? 'cancelled approval' : 'deleted'
        )
        await pending.requested
        expect(pending.approve).toHaveBeenCalledTimes(1)
        if (action === 'deny') pending.respond(false)
        if (action === 'cancel') controller.abort(new Error('cancelled approval'))
        if (action === 'delete') await h.service.shutdownSession(h.request.sessionId)
        await rejected
        pending.respond(true)
        expect(
          (await h.repository.findExisting(h.request.projectId, h.request.sessionId))
            ?.runtimeBindings?.[language]
        ).toBeUndefined()
        expect(h.executions).toEqual([])
        expect(h.terminations).toEqual([])
      }
    )

    it.each(['disable', 'remove', 'provenance', 'path', 'default-name', 'unrunnable'] as const)(
      'rejects old approval after target %s changes',
      async (change) => {
        const h = await makeApprovalHarness()
        const pending = waitingApproval()
        h.service.setRuntimeBindingApproval(pending.approve)
        const operation = h.service.bindRuntime(h.request)
        await pending.requested
        expect(pending.approve).toHaveBeenCalledTimes(1)
        if (change === 'disable') h.enablement.enabled[h.managed.envId] = false
        if (change === 'remove') h.discovered.splice(0)
        if (change === 'provenance') h.managed.provenance = 'agent-created'
        if (change === 'path') h.managed.interpreterPath += '-replacement'
        if (change === 'default-name') h.managed.condaEnv = undefined
        if (change === 'unrunnable') h.managed.runnable = false
        pending.respond(true)
        expect(await operation).toMatchObject({ ok: false, bindingChanged: false })
        expect((await h.service.listRuntimes(h.request)).bindings[language]).toBeUndefined()
        expect(h.terminations).toEqual([])
      }
    )

    it('rejects a correlated handoff if default ownership changes before actual bind', async () => {
      const h = await makeApprovalHarness()
      const approval = vi.fn(async () => true)
      h.service.setRuntimeBindingApproval(approval)
      expect(await h.service.canOwnRuntimeBindingDecision(h.request)).toBe(true)
      h.managed.provenance = 'user-own'
      h.enablement.enabled[h.managed.envId] = true
      expect(
        await h.service.bindRuntime(h.request, undefined, { requireHostDecision: true })
      ).toMatchObject({ ok: false, bindingChanged: false })
      expect(approval).not.toHaveBeenCalled()
      expect((await h.service.listRuntimes(h.request)).bindings[language]).toBeUndefined()
    })

    it('serializes concurrent identical binds and does not repeat approval or commit', async () => {
      const h = await makeApprovalHarness()
      const pending = waitingApproval()
      h.service.setRuntimeBindingApproval(pending.approve)
      const write = vi.spyOn(h.repository, 'setRuntimeBindings')
      const first = h.service.bindRuntime(h.request)
      const second = h.service.bindRuntime(h.request)
      await pending.requested
      expect(pending.approve).toHaveBeenCalledTimes(1)
      pending.respond(true)
      expect(await first).toHaveProperty('bound.runtimeId', h.managed.envId)
      expect(await second).toHaveProperty('bound.runtimeId', h.managed.envId)
      expect(pending.approve).toHaveBeenCalledTimes(1)
      expect(write).toHaveBeenCalledTimes(1)
      expect(h.terminations).toEqual([])
    })

    it('cancels one binding and makes the next request require its own decision', async () => {
      const h = await makeApprovalHarness()
      const firstApproval = waitingApproval()
      const nextApproval = waitingApproval()
      h.service.setRuntimeBindingApproval(
        vi
          .fn()
          .mockImplementationOnce(firstApproval.approve)
          .mockImplementationOnce(nextApproval.approve)
      )
      const controller = new AbortController()
      const first = h.service.bindRuntime(h.request, controller.signal)
      await firstApproval.requested
      expect(firstApproval.approve).toHaveBeenCalledTimes(1)
      controller.abort(new Error('cancelled first binding'))
      expect(await first).toMatchObject({ ok: false, bindingChanged: false })
      const second = h.service.bindRuntime(h.request)
      await nextApproval.requested
      expect(nextApproval.approve).toHaveBeenCalledTimes(1)
      firstApproval.respond(true)
      expect((await h.service.listRuntimes(h.request)).bindings[language]).toBeUndefined()
      nextApproval.respond(false)
      expect(await second).toMatchObject({ ok: false, bindingChanged: false })
    })

    it('leaves dangerous code under a separate approval after Auto binding', async () => {
      const h = await makeApprovalHarness()
      h.service.setRuntimeBindingApproval(async (request) => request.defaultManagedFirstBinding)
      const codeApproval = vi.fn(async () => false)
      h.service.setExecutionApproval(codeApproval)
      await h.service.bindRuntime(h.request)
      const code =
        language === 'r' ? 'unlink("sentinel.txt")' : 'import os\nos.unlink("sentinel.txt")'
      await expect(h.service.execute({ ...h.request, code })).rejects.toThrow('one-time approval')
      expect(codeApproval).toHaveBeenCalledTimes(1)
      expect(h.executions).toEqual([])
      expect((await h.service.listRuntimes(h.request)).bindings[language]?.runtimeId).toBe(
        h.managed.envId
      )
    })

    it('does not add an environment decision to manual execution', async () => {
      const h = await makeApprovalHarness()
      const approval = vi.fn(async () => false)
      h.service.setRuntimeBindingApproval(approval)
      await h.service.execute({ ...h.request, code: h.code, source: 'user' })
      expect(approval).not.toHaveBeenCalled()
      expect(h.executions).toHaveLength(1)
    })

    it.each(['explicit', 'implicit', 'background'] as const)(
      'carries trusted no-interaction policy to %s binding and ends Ask without waiting',
      async (entry) => {
        const h = await makeApprovalHarness()
        const approval = vi.fn(async (request) => request.permissionPrompts !== 'none')
        h.service.setRuntimeBindingApproval(approval)
        const request = markTrustedNotebookBindingPermissionPrompts(
          { ...h.request, code: h.code },
          'none'
        )
        if (entry === 'explicit') {
          expect(await h.service.bindRuntime(request)).toMatchObject({
            ok: false,
            bindingChanged: false
          })
        } else if (entry === 'implicit') {
          await expect(h.service.execute(request)).rejects.toThrow('declined')
        } else {
          await expect(h.service.executeBackground(request)).rejects.toThrow('declined')
        }
        expect(approval).toHaveBeenCalledTimes(1)
        expect(approval).toHaveBeenCalledWith(
          expect.objectContaining({ permissionPrompts: 'none', defaultManagedFirstBinding: true })
        )
        expect((await h.service.listRuntimes(h.request)).bindings[language]).toBeUndefined()
        expect(h.executions).toEqual([])
      }
    )

    it('keeps missing-default creation disabled even when the host Auto decision is installed', async () => {
      const root = await createStorageRoot()
      const execute = vi.fn(
        async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        })
      )
      const service = new NotebookRuntimeService({
        memoryPolicy: healthyNotebookMemoryPolicy(),
        configRoot: root,
        dataRoot: root,
        projectId: 'default-project',
        discoverRuntimes: async () => [],
        getAgentEnvironmentCreationEnabled: async () => false,
        executorFactory: () => ({ execute, shutdown: async () => ({ reaped: true }) })
      })
      const approval = vi.fn(async () => true)
      const provision = vi.fn(async () => undefined)
      service.setRuntimeBindingApproval(approval)
      service.setDefaultEnvProvisioner({ provisionPython: provision, provisionR: provision })
      const run = await service.execute({
        sessionId: 'missing',
        workspaceCwd: root,
        language,
        code: 'print(1)'
      })
      expect(run).toMatchObject({ status: 'failed', kernelDispatched: false })
      expect(run.text.stderr).toContain('AGENT_ENVIRONMENT_CREATION_DISABLED')
      expect(approval).not.toHaveBeenCalled()
      expect(provision).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      await service.shutdownAll()
    })

    it('forwards no-interaction legacy binding decisions so Full can keep its existing bypass', async () => {
      const h = await makeApprovalHarness(true)
      const legacyApproval = vi.fn(async () => true)
      h.service.setRuntimeBindingApproval(async () => true)
      h.service.setExecutionApproval(legacyApproval)
      const externalRequest = markTrustedNotebookBindingPermissionPrompts(
        { ...h.request, runtimeId: h.external.envId },
        'none'
      )
      expect(await h.service.bindRuntime(externalRequest)).toHaveProperty(
        'bound.runtimeId',
        h.external.envId
      )
      expect(legacyApproval).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: h.request.projectId,
          sessionId: h.request.sessionId,
          permissionPrompts: 'none'
        })
      )
      const switchRequest = markTrustedNotebookBindingPermissionPrompts({ ...h.request }, 'none')
      expect(await h.service.switchRuntime(switchRequest)).toHaveProperty(
        'bound.runtimeId',
        h.managed.envId
      )
      expect(legacyApproval).toHaveBeenCalledTimes(2)
    })

    it('lets Auto use a ready default with trusted no-interaction policy', async () => {
      const h = await makeApprovalHarness()
      const approval = vi.fn(async (request) => request.defaultManagedFirstBinding)
      h.service.setRuntimeBindingApproval(approval)
      const request = markTrustedNotebookBindingPermissionPrompts(
        { ...h.request, code: h.code },
        'none'
      )
      await h.service.execute(request)
      expect(approval).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: h.request.projectId,
          sessionId: h.request.sessionId,
          permissionPrompts: 'none',
          defaultManagedFirstBinding: true
        })
      )
      expect(h.executions).toHaveLength(1)
    })

    it.each([false, true])(
      'preserves unattended code review through request snapshots (background=%s)',
      async (background) => {
        const h = await makeApprovalHarness()
        h.service.setRuntimeBindingApproval(async () => true)
        const approval = vi.fn(async (request) => request.permissionPrompts !== 'none')
        h.service.setExecutionApproval(approval)
        const request = markTrustedNotebookBindingPermissionPrompts(
          {
            ...h.request,
            background,
            executionInvocationId: 'schedule:code-approval',
            code:
              language === 'r' ? 'unlink("sentinel.txt")' : 'import os\nos.unlink("sentinel.txt")'
          },
          'none'
        )
        if (background) {
          const receipt = await h.service.executeBackground(request)
          await expect(h.service.waitForBackgroundRun(receipt.runId)).rejects.toThrow(
            'one-time approval'
          )
          const result = await h.service.getBackgroundRun({ ...h.request, runId: receipt.runId })
          expect(result.receipt.status).toBe('interrupted')
        } else {
          await expect(h.service.execute(request)).rejects.toThrow('one-time approval')
        }
        expect(approval).toHaveBeenCalledWith(
          expect.objectContaining({
            projectId: h.request.projectId,
            sessionId: h.request.sessionId,
            permissionPrompts: 'none'
          })
        )
        expect(h.executions).toEqual([])
        await h.service.execute({ ...h.request, code: request.code })
        expect(approval.mock.calls.at(-1)?.[0].permissionPrompts).toBeUndefined()
        expect(h.executions).toHaveLength(1)
      }
    )

    it('reads Auto to Ask at the final decision and keeps the displayed Ask pending after Auto', async () => {
      const h = await makeApprovalHarness()
      const pending = waitingApproval()
      let mode: 'auto' | 'ask' = 'auto'
      h.service.setRuntimeBindingApproval((request) => {
        if (mode === 'auto' && request.defaultManagedFirstBinding) return Promise.resolve(true)
        return pending.approve()
      })
      let releaseDiscovery!: () => void
      let markDiscoveryEntered!: () => void
      const discoveryEntered = new Promise<void>((resolve) => {
        markDiscoveryEntered = resolve
      })
      const discoveryBarrier = new Promise<void>((resolve) => {
        releaseDiscovery = resolve
      })
      h.discovery.mockImplementationOnce(async () => {
        markDiscoveryEntered()
        await discoveryBarrier
        return h.discovered
      })
      const operation = h.service.bindRuntime(h.request)
      await discoveryEntered
      expect(h.discovery).toHaveBeenCalledTimes(1)
      mode = 'ask'
      releaseDiscovery()
      await pending.requested
      expect(pending.approve).toHaveBeenCalledTimes(1)
      mode = 'auto'
      expect((await h.service.listRuntimes(h.request)).bindings[language]).toBeUndefined()
      pending.respond(true)
      expect(await operation).toHaveProperty('bound.runtimeId', h.managed.envId)
      await h.service.bindRuntime({ ...h.request, sessionId: 'later-session' })
      expect(pending.approve).toHaveBeenCalledTimes(1)
    })

    it('refuses default repair and unavailable persisted binding without replacing the target', async () => {
      const h = await makeApprovalHarness()
      const approval = vi.fn(async () => true)
      h.service.setRuntimeBindingApproval(approval)
      await h.service.bindRuntime(h.request)
      h.enablement.enabled[h.managed.envId] = false
      await h.service.revokeRuntime(language, h.managed.envId)
      h.enablement.enabled[h.managed.envId] = true
      expect(await h.service.canOwnRuntimeBindingDecision(h.request)).toBe(false)
      approval.mockClear()
      expect(
        await h.service.bindRuntime(h.request, undefined, { requireHostDecision: true })
      ).toMatchObject({ ok: false, bindingChanged: false })
      expect(approval).not.toHaveBeenCalled()
      expect((await h.service.listRuntimes(h.request)).bindings[language]?.status).toBe(
        'unavailable'
      )
      addRepairRequired(
        getRuntimeRoot(h.root),
        language === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV,
        'protected-identity-change'
      )
      const repairRequest = { ...h.request, sessionId: 'repair-session' }
      expect(await h.service.canOwnRuntimeBindingDecision(repairRequest)).toBe(false)
      expect(await h.service.bindRuntime(repairRequest)).toMatchObject({
        ok: false,
        bindingChanged: false
      })
      expect(approval).not.toHaveBeenCalled()
    })

    it.each(['external', 'agent-created', 'nondefault', 'missing-default-name'] as const)(
      'does not delegate first %s identity or grant it the default exception',
      async (kind) => {
        const h = await makeApprovalHarness()
        const approval = vi.fn(async () => true)
        h.service.setRuntimeBindingApproval(approval)
        if (kind === 'external') h.managed.provenance = 'user-own'
        if (kind === 'agent-created') h.managed.provenance = 'agent-created'
        if (kind === 'nondefault') h.managed.condaEnv = 'custom-environment'
        if (kind === 'missing-default-name') h.managed.condaEnv = undefined
        h.enablement.enabled[h.managed.envId] = true
        expect(await h.service.canOwnRuntimeBindingDecision(h.request)).toBe(false)
        expect(
          await h.service.bindRuntime(h.request, undefined, { requireHostDecision: true })
        ).toMatchObject({ ok: false, bindingChanged: false })
        expect(approval).not.toHaveBeenCalled()
      }
    )
  })

  it.each(
    [
      { operation: 'bindRuntime', running: false },
      { operation: 'bindRuntime', running: true },
      { operation: 'switchRuntime', running: true }
    ].flatMap((scenario) =>
      (['before-write', 'after-write', 'unreadable'] as const).map((failurePhase) => ({
        ...scenario,
        operation: scenario.operation as 'bindRuntime' | 'switchRuntime',
        failurePhase
      }))
    )
  )(
    'N06 reports $failurePhase failure in $operation (running kernel: $running)',
    async ({ operation, running, failurePhase }) => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const executions: NotebookExecutionRequest[] = []
      const terminations: string[] = []
      const notebookChanges: string[] = []
      const enablement = {
        enabled: { [userPyA.envId]: true, [userPyB.envId]: true },
        installAuthorized: {}
      }
      const service = bindingService(root, {
        repository,
        enablement,
        executions,
        terminations,
        notebookChanges
      })
      const request = { projectId: 'default-project', sessionId: 's', workspaceCwd: root }
      const runJsonPath = join(root, 'notebooks', request.projectId, request.sessionId, 'run.json')
      const diskBindings = async (): Promise<unknown> =>
        JSON.parse(await readFile(runJsonPath, 'utf8')).runtimeBindings
      let restarted: NotebookRuntimeService | undefined
      try {
        if (operation === 'switchRuntime') {
          await expect(
            service.bindRuntime({ ...request, language: 'python', runtimeId: userPyA.envId })
          ).resolves.toHaveProperty('bound.runtimeId', userPyA.envId)
        }
        if (running) {
          await expect(service.execute({ ...request, code: '1' })).resolves.toHaveProperty(
            'status',
            'completed'
          )
        }
        const before = (await service.state(request)).runtimeBindings
        const beforeDisk = await diskBindings()
        const failure = new Error('N06 injected runtime binding write failure')
        const persistBindings = repository.setRuntimeBindings.bind(repository)
        const write = vi
          .spyOn(repository, 'setRuntimeBindings')
          .mockImplementation(async (...args) => {
            if (failurePhase === 'after-write') await persistBindings(...args)
            if (failurePhase === 'unreadable') {
              vi.spyOn(repository, 'findExisting').mockRejectedValueOnce(
                new Error('N06 readback failed')
              )
            }
            throw failure
          })
        notebookChanges.length = 0

        const operationResult = service[operation]({
          ...request,
          language: 'python',
          runtimeId: userPyB.envId
        })
        if (failurePhase === 'unreadable') {
          await expect(operationResult).rejects.toThrow(/confirm.*stored.*binding/i)
          return
        }
        const result = await operationResult
        const published = failurePhase === 'after-write'

        expect(write).toHaveBeenCalledTimes(1)
        expect.soft(result).not.toHaveProperty('bound')
        expect.soft(result).toMatchObject({
          ok: false,
          bindingChanged: published,
          error: expect.stringContaining(failure.message),
          target: {
            selection:
              published || operation === 'switchRuntime' ? 'explicit-binding' : 'implicit-default',
            runtimeId: published
              ? userPyB.envId
              : operation === 'switchRuntime'
                ? userPyA.envId
                : managedPy.envId
          }
        })
        const expected = published
          ? { python: expect.objectContaining({ runtimeId: userPyB.envId }), r: undefined }
          : before
        expect.soft(result.bindings).toEqual(expected)
        expect.soft((await service.state(request)).runtimeBindings).toEqual(expected)
        if (published) {
          expect.soft(await diskBindings()).toMatchObject({ python: { runtimeId: userPyB.envId } })
        } else {
          expect.soft(await diskBindings()).toEqual(beforeDisk)
        }
        if (running) {
          expect.soft(result).toHaveProperty('error', expect.stringMatching(/kernel.*stopped/i))
          expect.soft(notebookChanges).toContain(request.sessionId)
        }
        // This is a new repository and owner, not the live service's in-memory projection.
        restarted = bindingService(root, { enablement, executions })
        expect.soft((await restarted.state(request)).runtimeBindings).toEqual(expected)
        await expect(restarted.execute({ ...request, code: '2' })).resolves.toHaveProperty(
          'status',
          'completed'
        )
        expect
          .soft(executions.at(-1)?.resolvedInterpreter?.command)
          .toBe(
            published
              ? userPyB.interpreterPath
              : operation === 'switchRuntime'
                ? userPyA.interpreterPath
                : undefined
          )
        expect.soft(executions.at(-1)?.environment).toBe(DEFAULT_PY_ENV)
        // Record the existing teardown boundary separately from the binding commit contract.
        expect.soft(terminations).toEqual(running ? ['python:default-python'] : [])
        write.mockRestore()
      } finally {
        await restarted?.dispose()
        await service.dispose()
      }
    }
  )

  it.each(
    (['bindRuntime', 'switchRuntime'] as const).flatMap((operation) =>
      [false, true].flatMap((writeFails) =>
        [false, true].map((childLane) => ({ operation, writeFails, childLane }))
      )
    )
  )(
    'N06 waits for $operation before dispatch (write fails: $writeFails, child lane: $childLane)',
    async ({ operation, writeFails, childLane }) => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const executions: NotebookExecutionRequest[] = []
      const terminations: string[] = []
      const service = bindingService(root, {
        repository,
        executions,
        terminations,
        enablement: {
          enabled: { [userPyA.envId]: true, [userPyB.envId]: true },
          installAuthorized: {}
        }
      })
      const request = {
        projectId: 'project-q',
        sessionId: 'same-session',
        workspaceCwd: root,
        ...(childLane
          ? {
              provenanceContext: {
                rootFrameId: 'root-frame-same-session',
                agentFrameId: 'child',
                messageBranchId: 'branch',
                runtimeSegmentId: 'segment',
                promptMessageId: 'message'
              }
            }
          : {})
      }
      const started = createDeferred<void>()
      const gate = createDeferred<void>()
      let changing: Promise<unknown> | undefined
      let executing: Promise<unknown> | undefined
      try {
        if (operation === 'switchRuntime') {
          await service.bindRuntime({ ...request, language: 'python', runtimeId: userPyA.envId })
        }
        const cell = await service.execute({ ...request, code: '1' })
        executions.length = 0
        const persist = repository.setRuntimeBindings.bind(repository)
        vi.spyOn(repository, 'setRuntimeBindings').mockImplementationOnce(async (...args) => {
          started.resolve()
          await gate.promise
          if (writeFails) throw new Error('binding commit failed')
          return persist(...args)
        })
        changing = service[operation]({
          ...request,
          language: 'python',
          runtimeId: userPyB.envId
        })
        await started.promise
        expect(terminations).toEqual(['python:default-python'])
        executing = service.runCell({ ...request, cellId: cell.cellId })
        // Another project's identical session ID remains executable while this lane is held.
        await expect(
          service.execute({
            projectId: 'other-project',
            sessionId: request.sessionId,
            workspaceCwd: root,
            code: '2'
          })
        ).resolves.toHaveProperty('status', 'completed')
        expect.soft(executions.filter((run) => run.projectId === request.projectId)).toEqual([])
        gate.resolve()
        await changing
        await expect(executing).resolves.toHaveProperty('status', 'completed')
        const dispatched = executions.filter((run) => run.projectId === request.projectId)
        expect(dispatched).toHaveLength(1)
        expect(dispatched[0].resolvedInterpreter?.command).toBe(
          writeFails
            ? operation === 'switchRuntime'
              ? userPyA.interpreterPath
              : undefined
            : userPyB.interpreterPath
        )
      } finally {
        gate.resolve()
        await Promise.allSettled([changing, executing])
        await service.dispose()
      }
    }
  )

  it('reconciles a failed binding write against its project and child lane, not the root binding', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const service = bindingService(root, {
      repository,
      enablement: {
        enabled: { [userPyA.envId]: true, [userPyB.envId]: true },
        installAuthorized: {}
      }
    })
    const request = { projectId: 'project-q', sessionId: 's', workspaceCwd: root }
    const child = {
      ...request,
      provenanceContext: {
        rootFrameId: 'root-frame-s',
        agentFrameId: 'child',
        messageBranchId: 'branch',
        runtimeSegmentId: 'segment',
        promptMessageId: 'message'
      }
    }
    try {
      await service.bindRuntime({ ...request, language: 'python', runtimeId: userPyB.envId })
      await service.bindRuntime({ ...child, language: 'python', runtimeId: userPyA.envId })
      vi.spyOn(repository, 'setRuntimeBindings').mockRejectedValueOnce(
        new Error('child write failed')
      )
      await expect(
        service.switchRuntime({ ...child, language: 'python', runtimeId: userPyB.envId })
      ).resolves.toMatchObject({
        ok: false,
        bindingChanged: false,
        target: { runtimeId: userPyA.envId }
      })
      expect((await service.state(child)).runtimeBindings.python?.runtimeId).toBe(userPyA.envId)
      const fresh = new NotebookRunRepository(root)
      expect((await fresh.findExisting('project-q', 's'))?.runtimeBindings?.python?.runtimeId).toBe(
        userPyB.envId
      )
      expect(
        (
          await fresh.findExisting(
            'project-q',
            's',
            createFrameNotebookLane('project-q', 's', 'child')
          )
        )?.runtimeBindings?.python?.runtimeId
      ).toBe(userPyA.envId)
    } finally {
      await service.dispose()
    }
  })

  it('publishes bindings after commit and preserves both languages during concurrent selections', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const service = bindingService(root, {
      repository,
      discovered: [userPyA, userR],
      enablement: { enabled: { [userPyA.envId]: true, [userR.envId]: true }, installAuthorized: {} }
    })
    const request = { projectId: 'default-project', sessionId: 's', workspaceCwd: root }
    const started = createDeferred<void>()
    const gate = createDeferred<void>()
    const persist = repository.setRuntimeBindings.bind(repository)
    vi.spyOn(repository, 'setRuntimeBindings').mockImplementationOnce(async (...args) => {
      started.resolve()
      await gate.promise
      return persist(...args)
    })
    const python = service.bindRuntime({ ...request, language: 'python', runtimeId: userPyA.envId })
    const r = service.bindRuntime({ ...request, language: 'r', runtimeId: userR.envId })
    try {
      await started.promise
      expect
        .soft((await service.listRuntimes(request)).bindings)
        .toEqual({ python: undefined, r: undefined })
      gate.resolve()
      const results = await Promise.all([python, r])
      expect(results.every((result) => 'bound' in result)).toBe(true)
      const expected = { python: { runtimeId: userPyA.envId }, r: { runtimeId: userR.envId } }
      expect((await service.state(request)).runtimeBindings).toMatchObject(expected)
      expect(
        (await new NotebookRunRepository(root).findExisting(request.projectId, request.sessionId))
          ?.runtimeBindings
      ).toMatchObject(expected)
    } finally {
      gate.resolve()
      await Promise.allSettled([python, r])
      await service.dispose()
    }
  })

  it.each(
    (['revoke-old', 'revoke-new', 'prepare-repair', 'complete-repair'] as const).flatMap(
      (mutation) => [false, true].map((childLane) => ({ mutation, childLane }))
    )
  )(
    'N06 serializes $mutation with a published switch (child lane: $childLane)',
    async ({ mutation, childLane }) => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const enablement = {
        enabled: { [managedPy.envId]: true, [userPyB.envId]: true },
        installAuthorized: {}
      }
      const service = bindingService(root, { repository, enablement })
      const request = {
        projectId: 'project-q',
        sessionId: 'same-session',
        workspaceCwd: root,
        ...(childLane
          ? {
              provenanceContext: {
                rootFrameId: 'root-frame-same-session',
                agentFrameId: 'child',
                messageBranchId: 'branch',
                runtimeSegmentId: 'segment',
                promptMessageId: 'message'
              }
            }
          : {})
      }
      const published = createDeferred<void>()
      const gate = createDeferred<void>()
      let switching: Promise<unknown> | undefined
      let mutating: Promise<unknown> | undefined
      let restarted: NotebookRuntimeService | undefined
      try {
        await service.bindRuntime({ ...request, language: 'python', runtimeId: managedPy.envId })
        const persist = repository.setRuntimeBindings.bind(repository)
        vi.spyOn(repository, 'setRuntimeBindings').mockImplementationOnce(async (...args) => {
          const document = await persist(...args)
          published.resolve()
          await gate.promise
          return document
        })
        switching = service.switchRuntime({
          ...request,
          language: 'python',
          runtimeId: userPyB.envId
        })
        await published.promise
        if (mutation.startsWith('revoke')) {
          const runtimeId = mutation === 'revoke-old' ? managedPy.envId : userPyB.envId
          enablement.enabled[runtimeId] = false
          mutating = service.revokeRuntime('python', runtimeId)
        } else if (mutation === 'prepare-repair') {
          mutating = service.prepareRuntimeRepair('python', {
            kind: 'runtime',
            runtimeId: managedPy.envId
          })
        } else {
          mutating = service.completeRuntimeRepair('python')
        }
        // Let the competing public operation enter while publication is held. No wall-clock race.
        await new Promise<void>((resolve) => setImmediate(resolve))
        gate.resolve()
        await expect(switching).resolves.toHaveProperty('bound.runtimeId', userPyB.envId)
        await mutating
        const expected = {
          runtimeId: userPyB.envId,
          status: mutation === 'revoke-new' ? 'unavailable' : 'active'
        }
        expect.soft((await service.state(request)).runtimeBindings.python).toMatchObject(expected)
        const lane = childLane
          ? createFrameNotebookLane(request.projectId, request.sessionId, 'child')
          : createRootNotebookLane(request.projectId, request.sessionId, 'root-frame-same-session')
        expect
          .soft(
            (
              await new NotebookRunRepository(root).findExisting(
                request.projectId,
                request.sessionId,
                lane
              )
            )?.runtimeBindings?.python
          )
          .toMatchObject(expected)
        restarted = bindingService(root, { enablement })
        expect.soft((await restarted.state(request)).runtimeBindings.python).toMatchObject(expected)
      } finally {
        gate.resolve()
        await Promise.allSettled([switching, mutating])
        await restarted?.dispose()
        await service.dispose()
      }
    }
  )

  it('prepares a healthy managed Python reinstall by closing explicit and implicit kernels', async () => {
    const root = await createStorageRoot()
    const terminations: string[] = []
    const service = bindingService(root, { discovered: [managedPy], terminations })

    await service.execute({ sessionId: 'implicit', workspaceCwd: root, code: '1' })
    await service.bindRuntime({
      sessionId: 'explicit',
      workspaceCwd: root,
      language: 'python',
      runtimeId: managedPy.envId
    })
    await service.execute({ sessionId: 'explicit', workspaceCwd: root, code: '2' })

    await service.prepareRuntimeRepair('python', { kind: 'runtime', runtimeId: managedPy.envId })

    expect(terminations).toEqual(['python:default-python', 'python:default-python'])
    expect(isRepairRequired(getRuntimeRoot(root), DEFAULT_PY_ENV)).toBe(true)
    const quarantined = await service.state({
      sessionId: 'explicit',
      workspaceCwd: root
    })
    expect(quarantined.runtimeBindings.python).toMatchObject({
      status: 'unavailable',
      reason: 'repair-required'
    })

    await service.completeRuntimeRepair('python')

    expect(isRepairRequired(getRuntimeRoot(root), DEFAULT_PY_ENV)).toBe(false)
    const repaired = await service.state({ sessionId: 'explicit', workspaceCwd: root })
    expect(repaired.runtimeBindings.python).toMatchObject({
      runtimeId: managedPy.envId,
      status: 'active'
    })
  })

  it('accepts a healthy managed R default and rejects external or legacy managed identities', async () => {
    const root = await createStorageRoot()
    const service = bindingService(root, { discovered: [managedR, userPyA] })

    await service.prepareRuntimeRepair('r', { kind: 'runtime', runtimeId: managedR.envId })
    expect(isRepairRequired(getRuntimeRoot(root), DEFAULT_R_ENV)).toBe(true)
    await service.completeRuntimeRepair('r')
    expect(isRepairRequired(getRuntimeRoot(root), DEFAULT_R_ENV)).toBe(false)

    await expect(
      service.prepareRuntimeRepair('python', { kind: 'runtime', runtimeId: userPyA.envId })
    ).rejects.toThrow(/no longer the app-managed python default/i)

    const legacy: DiscoveredInterpreter = {
      ...managedPy,
      envId: '/root/runtime/envs/default-python-legacy/bin/python',
      interpreterPath: '/root/runtime/envs/default-python-legacy/bin/python',
      condaEnv: 'default-python-legacy'
    }
    const legacyService = bindingService(root, { discovered: [legacy] })
    await expect(
      legacyService.prepareRuntimeRepair('python', { kind: 'runtime', runtimeId: legacy.envId })
    ).rejects.toThrow(/no longer the app-managed python default/i)

    addRepairRequired(getRuntimeRoot(root), DEFAULT_PY_ENV, 'protected-identity-change')
    const recoveryService = bindingService(root, { discovered: [] })
    await expect(
      recoveryService.prepareRuntimeRepair('python', {
        kind: 'default-environment',
        environmentName: DEFAULT_PY_ENV
      })
    ).resolves.toBeUndefined()
  })

  it('accepts the exact discovered managed default when its interpreter is broken', async () => {
    const root = await createStorageRoot()
    const brokenManagedPython: DiscoveredInterpreter = {
      ...managedPy,
      runnable: false
    }
    const service = bindingService(root, { discovered: [brokenManagedPython] })

    await expect(
      service.prepareRuntimeRepair('python', {
        kind: 'runtime',
        runtimeId: brokenManagedPython.envId
      })
    ).resolves.toBeUndefined()
    expect(isRepairRequired(getRuntimeRoot(root), DEFAULT_PY_ENV)).toBe(true)
  })

  it('list_notebook_runtimes returns only enabled runtimes (never disabled), flagging the binding', async () => {
    const root = await createStorageRoot()
    // No enablement override: user-own defaults OFF, app-managed defaults ON.
    const service = bindingService(root)

    const listedDefault = await service.listRuntimes({ sessionId: 's', workspaceCwd: root })
    expect(listedDefault.runtimes.map((r) => r.runtimeId)).toEqual([managedPy.envId])

    // Enabling one external env surfaces it too, still excluding the other (disabled) one.
    const enabledService = bindingService(root, {
      enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} }
    })
    const listed = await enabledService.listRuntimes({ sessionId: 's2', workspaceCwd: root })
    expect(listed.runtimes.map((r) => r.runtimeId).sort()).toEqual(
      [managedPy.envId, userPyA.envId].sort()
    )
    expect(listed.runtimes.every((r) => r.runtimeId !== userPyB.envId)).toBe(true)
  })

  it('creates canonical runtime receipts for explicit first-bind and later switch', async () => {
    const root = await createStorageRoot()
    const environments: EnvironmentInfo[] = []
    const discovered: DiscoveredInterpreter[] = []
    const environmentManager: NotebookEnvironmentManager = {
      createNamedEnvironment: async (name, language) => {
        const info = { name, language, ready: true, isDefault: false }
        environments.push(info)
        const prefix = envPrefix(getRuntimeRoot(root), name)
        const runtimeId = language === 'r' ? rBin(prefix) : pythonBin(prefix)
        discovered.push({
          language,
          provenance: 'agent-created',
          envId: runtimeId,
          interpreterPath: runtimeId,
          label: `conda: ${name}`,
          condaEnv: name,
          runnable: true
        })
        return info
      },
      listEnvironments: () => [...environments],
      removeEnvironment: () => [...environments]
    }
    const service = bindingService(root, {
      environmentManager,
      discoverRuntimes: async (language) =>
        discovered.filter((runtime) => runtime.language === language)
    })
    const request = { sessionId: 's', workspaceCwd: root } as const

    const createdA = await service.manageEnvironments({
      action: 'create',
      language: 'python',
      name: 'analysis-a'
    })
    expect(createdA.created).toMatchObject({
      name: 'analysis-a',
      language: 'python',
      runnable: true
    })
    expect((await service.state(request)).runtimeBindings.python).toBeUndefined()
    await expect(
      service.bindRuntime({ ...request, language: 'python', runtimeId: 'analysis-a' })
    ).resolves.toMatchObject({
      ok: false,
      bindingChanged: false,
      error: expect.stringMatching(/not an enabled python runtime/),
      target: { language: 'python', selection: 'unresolved' }
    })
    expect((await service.state(request)).runtimeBindings.python).toBeUndefined()

    await service.bindRuntime({
      ...request,
      language: 'python',
      runtimeId: createdA.created!.runtimeId
    })
    expect((await service.state(request)).runtimeBindings.python?.runtimeId).toBe(
      createdA.created!.runtimeId
    )

    const createdB = await service.manageEnvironments({
      action: 'create',
      language: 'python',
      name: 'analysis-b'
    })
    expect((await service.state(request)).runtimeBindings.python?.runtimeId).toBe(
      createdA.created!.runtimeId
    )
    await expect(
      service.switchRuntime({ ...request, language: 'python', runtimeId: 'analysis-b' })
    ).resolves.toMatchObject({
      ok: false,
      bindingChanged: false,
      error: expect.stringMatching(/not an enabled python runtime/),
      target: {
        language: 'python',
        selection: 'explicit-binding',
        runtimeId: createdA.created!.runtimeId
      }
    })
    expect((await service.state(request)).runtimeBindings.python?.runtimeId).toBe(
      createdA.created!.runtimeId
    )
    await service.switchRuntime({
      ...request,
      language: 'python',
      runtimeId: createdB.created!.runtimeId
    })
    expect((await service.state(request)).runtimeBindings.python?.runtimeId).toBe(
      createdB.created!.runtimeId
    )
  })

  it('refuses binding a disabled or unknown runtime IN THE MAIN process', async () => {
    const root = await createStorageRoot()
    const service = bindingService(root)

    // userPyA is discovered but disabled (user-own default OFF) -> refused even with a valid id.
    await expect(
      service.bindRuntime({
        sessionId: 's',
        workspaceCwd: root,
        language: 'python',
        runtimeId: userPyA.envId
      })
    ).resolves.toMatchObject({
      ok: false,
      bindingChanged: false,
      error: expect.stringMatching(/not an enabled python runtime/),
      target: {
        language: 'python',
        selection: 'implicit-default',
        runtimeSource: 'managed',
        runtimeId: managedPy.envId,
        label: managedPy.label
      }
    })

    // A completely unknown id is likewise refused (a guessed path cannot bypass the gate).
    await expect(
      service.bindRuntime({
        sessionId: 's',
        workspaceCwd: root,
        language: 'python',
        runtimeId: '/tmp/hacker/python'
      })
    ).resolves.toMatchObject({
      ok: false,
      bindingChanged: false,
      error: expect.stringMatching(/not an enabled python runtime/),
      target: { language: 'python', selection: 'implicit-default', runtimeId: managedPy.envId }
    })
  })

  it('refuses a no-binding execute when the app-managed default is disabled (no silent fallback)', async () => {
    const root = await createStorageRoot()
    // Explicitly disable the app-managed default python (as toggling it off in Settings would), keyed
    // by the same interpreter path isDefaultEnvDisabled computes for this data root.
    const defaultPyId = pythonBin(envPrefix(getRuntimeRoot(root), DEFAULT_PY_ENV))
    const service = bindingService(root, {
      enablement: { enabled: { [defaultPyId]: false }, installAuthorized: {} }
    })

    // No bind: the run must FAIL with an actionable message rather than silently running the disabled
    // default (Settings would show no available runtime while execute still ran it).
    const summary = await service.execute({ sessionId: 's', workspaceCwd: root, code: '1' })
    expect(summary.status).toBe('failed')
    expect(summary.text.traceback).toMatch(/No enabled python runtime/i)
  })

  it('runs a bound enabled NAMED env even when the app-managed default is disabled', async () => {
    // Regression: disabling default-python must not block a session already bound to an enabled
    // agent-created env. The run resolves to the named env (not the default), so the disabled-default
    // gate must not fire.
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const namedPyId = pythonBin(envPrefix(getRuntimeRoot(root), 'my-analysis'))
    const defaultPyId = pythonBin(envPrefix(getRuntimeRoot(root), DEFAULT_PY_ENV))
    const namedEnv: DiscoveredInterpreter = {
      language: 'python',
      provenance: 'agent-created',
      envId: namedPyId,
      interpreterPath: namedPyId,
      label: 'my-analysis',
      condaEnv: 'my-analysis',
      version: '3.12',
      runnable: true
    }
    const provisionPython = vi.fn(async () => undefined)
    const service = bindingService(root, {
      discovered: [managedPy, namedEnv],
      // Default OFF, named env ON.
      enablement: { enabled: { [defaultPyId]: false, [namedPyId]: true }, installAuthorized: {} },
      executions
    })
    service.setDefaultEnvProvisioner({ provisionPython, provisionR: async () => undefined })

    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: namedPyId
    })

    const summary = await service.execute({
      sessionId: 's',
      workspaceCwd: root,
      code: '1',
      language: 'python'
    })
    // The run succeeds against the named env; the disabled default never gates it.
    expect(summary.status).toBe('completed')
    expect(executions).toHaveLength(1)
    expect(executions[0].environment).toBe('my-analysis')
    // A managed named env is not the default, so the on-demand default provision never runs.
    expect(provisionPython).not.toHaveBeenCalled()
  })

  it('binds an enabled external runtime and runs the user interpreter without touching the managed default', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const executions: NotebookExecutionRequest[] = []
    const provisionPython = vi.fn(async () => undefined)
    const service = bindingService(root, {
      repository,
      enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} },
      executions
    })
    service.setDefaultEnvProvisioner({ provisionPython, provisionR: async () => undefined })

    const write = vi.spyOn(repository, 'setRuntimeBindings')
    const request = {
      sessionId: 's',
      workspaceCwd: root,
      language: 'python' as const,
      runtimeId: userPyA.envId
    }
    const bound = await service.bindRuntime(request)
    expect(await service.bindRuntime(request)).toEqual(bound)
    expect(write).toHaveBeenCalledTimes(1)
    expect(bound.bindings.python?.runtimeId).toBe(userPyA.envId)
    expect(bound.bindings.python?.source).toBe('external')

    const summary = await service.execute({
      sessionId: 's',
      workspaceCwd: root,
      code: '1',
      language: 'python'
    })
    // The bound external interpreter is threaded to the executor, and the managed default is NOT built.
    expect(executions[0].resolvedInterpreter?.command).toBe(userPyA.interpreterPath)
    expect(provisionPython).not.toHaveBeenCalled()
    expect(summary.kernelDispatched).toBe(true)
    expect(summary).not.toHaveProperty('runtimeId')
    await expect(repository.findExisting('default-project', 's')).resolves.toMatchObject({
      runs: [expect.objectContaining({ kernelDispatched: true, runtimeId: userPyA.envId })]
    })

    // notebook_state surfaces the current binding.
    const state = await service.state({ sessionId: 's', workspaceCwd: root })
    expect(state.runtimeBindings.python?.runtimeId).toBe(userPyA.envId)
  })

  it('rotates the kernel epoch when first binding an external runtime after managed execution', async () => {
    const root = await createStorageRoot()
    const terminations: string[] = []
    const service = bindingService(root, {
      enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} },
      terminations
    })

    const managedRun = await service.execute({
      sessionId: 's',
      workspaceCwd: root,
      code: 'managed_value = 1',
      language: 'python'
    })
    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })
    const externalRun = await service.execute({
      sessionId: 's',
      workspaceCwd: root,
      code: 'external_value = 1',
      language: 'python'
    })
    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })

    expect(terminations).toEqual(['python:default-python'])
    expect(externalRun.kernelEpochId).not.toBe(managedRun.kernelEpochId)
  })

  it('switch tears down the language kernel, clears its state, and rebinds to the new runtime', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const terminations: string[] = []
    const service = bindingService(root, {
      enablement: {
        enabled: { [userPyA.envId]: true, [userPyB.envId]: true },
        installAuthorized: {}
      },
      executions,
      terminations
    })

    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })
    await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'python' })

    // The run left the python default-env kernel live.
    const before = await service.state({ sessionId: 's', workspaceCwd: root })
    expect(before.environments.some((e) => e.processKey === 'python:default-python')).toBe(true)

    const switched = await service.switchRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyB.envId
    })
    expect(switched.bindings.python?.runtimeId).toBe(userPyB.envId)

    // The old kernel was PHYSICALLY torn down via the executor (external bindings share the default
    // env key), not just left to the interpreter-identity respawn seam.
    expect(terminations).toContain('python:default-python')

    // The old kernel's state was torn down (dropped from the live env view).
    const after = await service.state({ sessionId: 's', workspaceCwd: root })
    expect(after.environments.some((e) => e.processKey === 'python:default-python')).toBe(false)
    expect(after.runtimeBindings.python?.runtimeId).toBe(userPyB.envId)

    // Subsequent runs use the newly-bound interpreter.
    await service.execute({ sessionId: 's', workspaceCwd: root, code: '2', language: 'python' })
    expect(executions.at(-1)?.resolvedInterpreter?.command).toBe(userPyB.interpreterPath)
  })

  it('clears exact persisted terminations when intentionally switching or revoking a runtime', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const seedTerminatedDefault = async (sessionId: string): Promise<void> => {
      const lane = createRootNotebookLane('default-project', sessionId, `root-frame-${sessionId}`)
      await repository.loadOrCreate({
        projectId: 'default-project',
        sessionId,
        workspaceCwd: root,
        lane
      })
      await repository.markKernelTerminated({
        projectId: 'default-project',
        sessionId,
        lane,
        kernelInstance: { kind: 'python', environment: DEFAULT_PY_ENV }
      })
    }
    await seedTerminatedDefault('switch-session')
    await seedTerminatedDefault('revoke-session')

    const service = bindingService(root, {
      repository,
      enablement: {
        enabled: { [userPyA.envId]: true, [userPyB.envId]: true },
        installAuthorized: {}
      }
    })

    await service.bindRuntime({
      sessionId: 'switch-session',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })
    await service.switchRuntime({
      sessionId: 'switch-session',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyB.envId
    })

    await service.bindRuntime({
      sessionId: 'revoke-session',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })
    await service.revokeRuntime('python', userPyA.envId, { force: true })

    for (const sessionId of ['switch-session', 'revoke-session']) {
      const persisted = await repository.findExisting('default-project', sessionId)
      expect(persisted?.kernel).toMatchObject({ lastKnownStatus: 'idle' })
      expect(persisted?.kernel.terminatedKernelInstances).toBeUndefined()
    }
  })

  it('preserves a switched and revoked binding across a replacement session generation', async () => {
    const root = await createStorageRoot()
    const discovered = [managedPy, userPyA, userPyB]
    const enablement: RuntimeEnablement = {
      enabled: { [userPyA.envId]: true, [userPyB.envId]: true },
      installAuthorized: {}
    }
    const service = bindingService(root, { discovered, enablement })

    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })
    await service.switchRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyB.envId
    })

    const persistedAfterSwitch = await new NotebookRunRepository(root).findExisting(
      'default-project',
      's'
    )
    expect(persistedAfterSwitch?.runtimeBindings).toEqual({
      python: {
        language: 'python',
        runtimeId: userPyB.envId,
        source: 'external',
        provenance: 'user-own',
        interpreterPath: userPyB.interpreterPath,
        label: userPyB.label,
        version: userPyB.version,
        status: 'active'
      }
    })

    enablement.enabled[userPyB.envId] = false
    await service.revokeRuntime('python', userPyB.envId)
    await service.shutdownAll()

    const reloaded = await service.state({ sessionId: 's', workspaceCwd: root })
    expect(reloaded.runtimeBindings).toEqual({
      python: {
        language: 'python',
        runtimeId: userPyB.envId,
        source: 'external',
        provenance: 'user-own',
        interpreterPath: userPyB.interpreterPath,
        label: userPyB.label,
        version: userPyB.version,
        status: 'unavailable',
        reason: 'disabled'
      },
      r: undefined
    })
  })

  it('finishes a binding persistence commit before replacing the session generation', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const persistRuntimeBindings = repository.setRuntimeBindings.bind(repository)
    let releasePersistence!: () => void
    const persistenceGate = new Promise<void>((resolve) => {
      releasePersistence = resolve
    })
    let markPersistenceStarted!: () => void
    const persistenceStarted = new Promise<void>((resolve) => {
      markPersistenceStarted = resolve
    })
    vi.spyOn(repository, 'setRuntimeBindings').mockImplementation(async (...args) => {
      markPersistenceStarted()
      await persistenceGate
      return persistRuntimeBindings(...args)
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      discoverRuntimes: async (language) => (language === 'python' ? [userPyA] : []),
      notebookRuntimeSettings: {
        getSnapshot: async (language) => ({
          language,
          runtimeEnablement: {
            enabled: { [userPyA.envId]: true },
            installAuthorized: {}
          },
          manualInterpreters: [],
          packageMirror: {}
        })
      },
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: '',
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    const request = { sessionId: 's', workspaceCwd: root }
    await service.state(request)

    const bind = service.bindRuntime({
      ...request,
      language: 'python',
      runtimeId: userPyA.envId
    })
    await persistenceStarted

    let shutdownSettled = false
    let replacementSettled = false
    const shutdown = service.shutdownAll().then((result) => {
      shutdownSettled = true
      return result
    })
    const replacement = service.state(request).then((state) => {
      replacementSettled = true
      return state
    })

    await new Promise<void>((resolve) => setImmediate(resolve))
    const shutdownSettledBeforeCommit = shutdownSettled
    const replacementSettledBeforeCommit = replacementSettled
    releasePersistence()

    await expect(bind).resolves.toEqual(
      expect.objectContaining({ bound: expect.objectContaining({ runtimeId: userPyA.envId }) })
    )
    await expect(shutdown).resolves.toEqual({ reaped: true })
    await expect(replacement).resolves.toEqual(
      expect.objectContaining({
        runtimeBindings: expect.objectContaining({
          python: expect.objectContaining({ runtimeId: userPyA.envId })
        })
      })
    )
    expect(shutdownSettledBeforeCommit).toBe(false)
    expect(replacementSettledBeforeCommit).toBe(false)
  })

  it.each(['shutdown', 'dispose'] as const)(
    'starts fresh-session binding creation before an immediate %s teardown',
    async (teardown) => {
      const root = await createStorageRoot()
      const service = bindingService(root, {
        discovered: [userPyA],
        enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} }
      })

      const bind = service.bindRuntime({
        sessionId: 'fresh',
        workspaceCwd: root,
        language: 'python',
        runtimeId: userPyA.envId
      })
      const close = teardown === 'shutdown' ? service.shutdownAll() : service.dispose()
      await Promise.all([bind, close])
    }
  )

  it('does not let another session runtime listing delay a session shutdown', async () => {
    const root = await createStorageRoot()
    let releaseDiscovery!: () => void
    const discoveryGate = new Promise<void>((resolve) => {
      releaseDiscovery = resolve
    })
    let markDiscoveryStarted!: () => void
    const discoveryStarted = new Promise<void>((resolve) => {
      markDiscoveryStarted = resolve
    })
    const service = bindingService(root, {
      discoverRuntimes: async (language) => {
        if (language !== 'python') return []
        markDiscoveryStarted()
        await discoveryGate
        return [managedPy]
      }
    })
    await service.state({ sessionId: 'a', workspaceCwd: root })

    const listing = service.listRuntimes({ sessionId: 'b', workspaceCwd: root })
    await discoveryStarted
    let shutdownSettled = false
    const shutdown = service.shutdownSession('a').then((result) => {
      shutdownSettled = true
      return result
    })

    await new Promise<void>((resolve) => setImmediate(resolve))
    const shutdownSettledBeforeDiscovery = shutdownSettled
    releaseDiscovery()

    await expect(shutdown).resolves.toEqual({ sessionId: 'a', status: 'shutdown' })
    await expect(listing).resolves.toEqual(expect.objectContaining({ runtimes: expect.any(Array) }))
    expect(shutdownSettledBeforeDiscovery).toBe(true)
  })

  it('does not let another session binding write delay a session shutdown', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const persistRuntimeBindings = repository.setRuntimeBindings.bind(repository)
    let releasePersistence!: () => void
    const persistenceGate = new Promise<void>((resolve) => {
      releasePersistence = resolve
    })
    let markPersistenceStarted!: () => void
    const persistenceStarted = new Promise<void>((resolve) => {
      markPersistenceStarted = resolve
    })
    vi.spyOn(repository, 'setRuntimeBindings').mockImplementation(async (...args) => {
      if (args[1] === 'b') {
        markPersistenceStarted()
        await persistenceGate
      }
      return persistRuntimeBindings(...args)
    })
    const service = bindingService(root, {
      repository,
      discovered: [userPyA],
      enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} }
    })
    await Promise.all([
      service.state({ sessionId: 'a', workspaceCwd: root }),
      service.state({ sessionId: 'b', workspaceCwd: root })
    ])

    const bind = service.bindRuntime({
      sessionId: 'b',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })
    await persistenceStarted
    let shutdownSettled = false
    const shutdown = service.shutdownSession('a').then((result) => {
      shutdownSettled = true
      return result
    })

    await new Promise<void>((resolve) => setImmediate(resolve))
    const shutdownSettledBeforeCommit = shutdownSettled
    releasePersistence()

    await expect(shutdown).resolves.toEqual({ sessionId: 'a', status: 'shutdown' })
    await expect(bind).resolves.toEqual(
      expect.objectContaining({ bound: expect.objectContaining({ runtimeId: userPyA.envId }) })
    )
    expect(shutdownSettledBeforeCommit).toBe(true)
  })

  it('does not let read-only runtime discovery delay terminal disposal', async () => {
    const root = await createStorageRoot()
    let releaseDiscovery!: () => void
    const discoveryGate = new Promise<void>((resolve) => {
      releaseDiscovery = resolve
    })
    let markDiscoveryStarted!: () => void
    const discoveryStarted = new Promise<void>((resolve) => {
      markDiscoveryStarted = resolve
    })
    const service = bindingService(root, {
      discoverRuntimes: async (language) => {
        if (language !== 'python') return []
        markDiscoveryStarted()
        await discoveryGate
        return [managedPy]
      }
    })

    const listing = service.listRuntimes({ sessionId: 'b', workspaceCwd: root })
    await discoveryStarted
    let disposalSettled = false
    const disposal = service.dispose().then((result) => {
      disposalSettled = true
      return result
    })

    await new Promise<void>((resolve) => setImmediate(resolve))
    const disposalSettledBeforeDiscovery = disposalSettled
    releaseDiscovery()

    await expect(disposal).resolves.toEqual({ reaped: true })
    await expect(listing).resolves.toEqual(expect.objectContaining({ runtimes: expect.any(Array) }))
    expect(disposalSettledBeforeDiscovery).toBe(true)
  })

  it('refuses switching to a disabled runtime', async () => {
    const root = await createStorageRoot()
    const service = bindingService(root, {
      enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} }
    })
    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })
    await expect(
      service.switchRuntime({
        sessionId: 's',
        workspaceCwd: root,
        language: 'python',
        runtimeId: userPyB.envId
      })
    ).resolves.toMatchObject({
      ok: false,
      bindingChanged: false,
      error: expect.stringMatching(/not an enabled python runtime/),
      target: {
        language: 'python',
        selection: 'explicit-binding',
        runtimeSource: 'external',
        runtimeId: userPyA.envId,
        label: userPyA.label
      }
    })
  })

  it('binds an enabled external R runtime and runs the user Rscript without provisioning managed R', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const provisionR = vi.fn(async () => undefined)
    const service = bindingService(root, {
      discovered: [managedR, userR],
      enablement: { enabled: { [userR.envId]: true }, installAuthorized: {} },
      executions
    })
    service.setDefaultEnvProvisioner({ provisionPython: async () => undefined, provisionR })

    const bound = await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'r',
      runtimeId: userR.envId
    })
    expect(bound.bindings.r?.runtimeId).toBe(userR.envId)
    expect(bound.bindings.r?.source).toBe('external')

    await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'r' })
    // External R launches via Rscript (…/bin/R -> …/bin/Rscript), not the R binary, matching the
    // managed rScriptBin path; the managed R env is NOT built.
    expect(executions[0].resolvedInterpreter?.command).toBe('/usr/local/bin/Rscript')
    expect(provisionR).not.toHaveBeenCalled()
  })

  it('uses fresh external R library consent for each execution without persisting a new binding field', async () => {
    const root = await createStorageRoot()
    const library = join(root, 'personal-r-library')
    await mkdir(library)
    const physical = await realpath(library)
    const executions: NotebookExecutionRequest[] = []
    const enablement: RuntimeEnablement = {
      enabled: { [userR.envId]: true },
      installAuthorized: { [userR.envId]: true },
      installLibraries: { [userR.envId]: physical }
    }
    const service = bindingService(root, { discovered: [userR], enablement, executions })
    const request = { sessionId: 'library', workspaceCwd: root, language: 'r' as const }
    await service.bindRuntime({ ...request, runtimeId: userR.envId })
    expect((await service.execute({ ...request, code: '1' })).status).toBe('completed')
    expect(executions[0].resolvedInterpreter).toMatchObject({ rLibrary: physical })
    expect((await service.state(request)).runtimeBindings.r).not.toHaveProperty('rLibrary')
    enablement.installAuthorized[userR.envId] = false
    expect((await service.execute({ ...request, code: '2' })).status).toBe('completed')
    expect(executions[1].resolvedInterpreter).not.toHaveProperty('rLibrary')
    enablement.installAuthorized[userR.envId] = true
    await rm(library, { recursive: true })
    expect((await service.execute({ ...request, code: '3' })).status).toBe('failed')
    expect(executions).toHaveLength(2)
  })

  it.each(['revoke', 'replace'] as const)(
    'rejects queued external R execution when library consent changes (%s)',
    async (change) => {
      const root = await createStorageRoot()
      const library = join(root, 'personal-r-library')
      const replacement = join(root, 'replacement-r-library')
      await mkdir(library)
      await mkdir(replacement)
      const enablement: RuntimeEnablement = {
        enabled: { [userR.envId]: true },
        installAuthorized: { [userR.envId]: true },
        installLibraries: { [userR.envId]: await realpath(library) }
      }
      const executions: NotebookExecutionRequest[] = []
      const service = bindingService(root, { discovered: [userR], enablement, executions })
      const request = { sessionId: 'queued-library', workspaceCwd: root, language: 'r' as const }
      await service.bindRuntime({ ...request, runtimeId: userR.envId })
      const entered = createDeferred<void>()
      const release = createDeferred<void>()
      const holding = service.withEnvLock(DEFAULT_R_ENV, async () => {
        entered.resolve()
        await release.promise
      })
      await entered.promise
      const queued = service.execute({ ...request, code: '1' })
      try {
        await vi.waitFor(async () =>
          expect((await service.state(request)).cells[0]?.status).toBe('running')
        )
        if (change === 'revoke') enablement.installAuthorized[userR.envId] = false
        else enablement.installLibraries![userR.envId] = await realpath(replacement)
      } finally {
        release.resolve()
      }
      await holding
      expect(await queued).toMatchObject({
        status: 'failed',
        text: { traceback: expect.stringContaining('RUNTIME_BINDING_CHANGED') }
      })
      expect(executions).toEqual([])
    }
  )

  it('carries an external Windows conda R own activation prefix into execution', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const prefix = 'C:\\Users\\HM\\miniforge3\\envs\\analysis'
    const windowsCondaR: DiscoveredInterpreter = {
      language: 'r',
      provenance: 'user-own',
      envId: `${prefix}\\Lib\\R\\bin\\R.exe`,
      interpreterPath: `${prefix}\\Lib\\R\\bin\\R.exe`,
      label: 'analysis',
      version: '4.4.3',
      runnable: true
    }
    const service = bindingService(root, {
      discovered: [windowsCondaR],
      enablement: { enabled: { [windowsCondaR.envId]: true }, installAuthorized: {} },
      executions,
      platform: 'win32'
    })

    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'r',
      runtimeId: windowsCondaR.envId
    })
    await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'r' })

    expect(executions[0].resolvedInterpreter).toMatchObject({
      command: `${prefix}\\Lib\\R\\bin\\Rscript.exe`,
      condaPrefix: prefix
    })
    const dependencyInterpreter = await (
      service as unknown as { runtimeBindingOwner: NotebookRuntimeBindingOwner }
    ).runtimeBindingOwner.dependencyInterpreter('r', windowsCondaR.envId)
    expect(dependencyInterpreter).toMatchObject({ condaPrefix: prefix })
  })

  it('does not infer Windows conda activation from a Windows-shaped R path on another platform', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const prefix = 'C:\\Users\\HM\\miniforge3\\envs\\analysis'
    const windowsShapedR: DiscoveredInterpreter = {
      language: 'r',
      provenance: 'user-own',
      envId: `${prefix}\\Lib\\R\\bin\\R.exe`,
      interpreterPath: `${prefix}\\Lib\\R\\bin\\R.exe`,
      label: 'analysis',
      version: '4.4.3',
      runnable: true
    }
    const service = bindingService(root, {
      discovered: [windowsShapedR],
      enablement: { enabled: { [windowsShapedR.envId]: true }, installAuthorized: {} },
      executions,
      platform: 'darwin'
    })

    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'r',
      runtimeId: windowsShapedR.envId
    })
    await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'r' })

    expect(executions[0].resolvedInterpreter?.condaPrefix).toBeUndefined()
  })

  it('binds an agent-created named env and runs cells in it via the managed conda path', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const namedAgent: DiscoveredInterpreter = {
      language: 'python',
      provenance: 'agent-created',
      envId: '/root/runtime/envs/my-analysis/bin/python',
      interpreterPath: '/root/runtime/envs/my-analysis/bin/python',
      label: 'my-analysis',
      condaEnv: 'my-analysis',
      version: '3.12',
      runnable: true
    }
    // No enablement override: agent-created defaults ENABLED, so it is bindable without a manual enable.
    const service = bindingService(root, { discovered: [managedPy, namedAgent], executions })

    const bound = await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: namedAgent.envId
    })
    if (!('bound' in bound)) throw new Error(bound.error)
    // A conda env WE own is 'managed' (executor resolves it by NAME), not 'external'.
    expect(bound.bound.source).toBe('managed')

    await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'python' })
    // The run targets the bound named env by name via the managed path — no raw external interpreter.
    expect(executions[0].environment).toBe('my-analysis')
    expect(executions[0].resolvedInterpreter).toBeUndefined()
  })

  it('protects a dormant bound environment until the Session switches to another runtime', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const executions: NotebookExecutionRequest[] = []
    const removed: string[] = []
    const namedRuntime = (name: string): DiscoveredInterpreter => ({
      language: 'python',
      provenance: 'agent-created',
      envId: pythonBin(envPrefix(runtimeRoot, name)),
      interpreterPath: pythonBin(envPrefix(runtimeRoot, name)),
      label: name,
      condaEnv: name,
      version: '3.12',
      runnable: true
    })
    const analysis = namedRuntime('analysis')
    const replacement = namedRuntime('replacement')
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      discoverRuntimes: async (language) => (language === 'python' ? [analysis, replacement] : []),
      notebookRuntimeSettings: {
        getSnapshot: async (language) => ({
          language,
          runtimeEnablement: { enabled: {}, installAuthorized: {} },
          manualInterpreters: [],
          packageMirror: {}
        })
      },
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions.push(request)
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true }),
        terminate: async () => undefined
      }),
      environmentManager: {
        createNamedEnvironment: async (name, language) => ({
          name,
          language,
          ready: true,
          isDefault: false
        }),
        listEnvironments: () => [],
        removeEnvironment: (name) => {
          removed.push(name)
          return []
        }
      }
    })

    await service.bindRuntime({
      sessionId: 'session-1',
      workspaceCwd: root,
      language: 'python',
      runtimeId: analysis.envId
    })

    await expect(
      service.manageEnvironments({ action: 'remove', name: 'analysis' })
    ).rejects.toThrow(
      'Session "session-1" has an active Runtime Binding to it. In that Session, use list_notebook_runtimes then notebook_switch_runtime'
    )
    expect(removed).toEqual([])

    await service.switchRuntime({
      sessionId: 'session-1',
      workspaceCwd: root,
      language: 'python',
      runtimeId: replacement.envId
    })
    await expect(
      service.manageEnvironments({ action: 'remove', name: 'analysis' })
    ).resolves.toEqual({ removed: { name: 'analysis' } })
    expect(removed).toEqual(['analysis'])

    await service.execute({
      sessionId: 'session-1',
      workspaceCwd: root,
      code: '1',
      language: 'python'
    })
    expect(executions.at(-1)?.environment).toBe('replacement')
  })

  it('installs into the bound external interpreter when the user authorized package install', async () => {
    const root = await createStorageRoot()
    const captured: Array<{ command: string; args?: string[] } | undefined> = []
    const service = bindingService(root, {
      discovered: [managedPy, userPyA],
      enablement: {
        enabled: { [userPyA.envId]: true },
        installAuthorized: { [userPyA.envId]: true }
      },
      installPackagesImpl: async (_request, deps) => {
        captured.push(deps?.interpreter)
        return { ok: true, needsRestart: false, log: '' }
      }
    })
    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })

    const result = await service.managePackages({
      sessionId: 's',
      language: 'python',
      packages: ['numpy']
    })
    expect(result.ok).toBe(true)
    expect(result.target).toEqual({
      language: 'python',
      selection: 'explicit-binding',
      runtimeSource: 'external',
      runtimeId: userPyA.envId,
      label: userPyA.label
    })
    // pip runs against the user's OWN interpreter (no app-owned overlay).
    expect(captured[0]?.command).toBe(userPyA.interpreterPath)
  })

  it('returns an unchanged package outcome with the explicit managed target that was mutated', async () => {
    const root = await createStorageRoot()
    const namedRuntime: DiscoveredInterpreter = {
      language: 'python',
      provenance: 'agent-created',
      envId: pythonBin(envPrefix(getRuntimeRoot(root), 'analysis')),
      interpreterPath: pythonBin(envPrefix(getRuntimeRoot(root), 'analysis')),
      label: 'conda: analysis',
      condaEnv: 'analysis',
      version: '3.12',
      runnable: true
    }
    const service = bindingService(root, {
      discovered: [managedPy, namedRuntime],
      installPackagesImpl: async () => ({ ok: true, needsRestart: false, log: '' }),
      packageChanges: [
        {
          name: 'numpy',
          ecosystem: 'python',
          relationship: 'requested',
          change: 'unchanged',
          beforeVersion: '2.2.0',
          afterVersion: '2.2.0'
        }
      ]
    })
    const bound = await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: namedRuntime.envId
    })
    expect(bound).toHaveProperty('bound')

    const result = await service.managePackages({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      packages: ['numpy']
    })

    expect(result).toMatchObject({
      ok: true,
      packageChanges: [{ name: 'numpy', change: 'unchanged' }],
      target: {
        language: 'python',
        selection: 'explicit-binding',
        runtimeSource: 'managed',
        environmentName: 'analysis',
        runtimeId: namedRuntime.envId,
        label: namedRuntime.label,
        prefix: envPrefix(getRuntimeRoot(root), 'analysis')
      }
    })
  })

  it('refuses installing into a bound external runtime that is not install-authorized', async () => {
    const root = await createStorageRoot()
    let installRan = false
    const service = bindingService(root, {
      discovered: [managedPy, userPyA],
      // Enabled (so it can be bound), but NOT install-authorized.
      enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} },
      installPackagesImpl: async () => {
        installRan = true
        return { ok: true, needsRestart: false, log: '' }
      }
    })
    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })

    const result = await service.managePackages({
      sessionId: 's',
      language: 'python',
      packages: ['numpy']
    })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/not authorized/)
    expect(result.target).toEqual({
      language: 'python',
      selection: 'explicit-binding',
      runtimeSource: 'external',
      runtimeId: userPyA.envId,
      label: userPyA.label
    })
    expect(installRan).toBe(false)
  })

  it('refuses installing into a MANAGED (agent-created) binding that has been revoked/disabled (unified gate)', async () => {
    // Regression: the manage_packages gate was external-only, so a disabled MANAGED runtime still
    // installed. This binds a genuinely MANAGED runtime (an agent-created named env — source 'managed',
    // NOT the user-own/external branch), revokes it, and asserts the install is refused by the managed
    // gate (an earlier version bound userPyA, which is provenance user-own and only exercised the
    // external branch, so it never covered the managed gate).
    const root = await createStorageRoot()
    let installRan = false
    const namedPyId = pythonBin(envPrefix(getRuntimeRoot(root), 'my-analysis'))
    const namedEnv: DiscoveredInterpreter = {
      language: 'python',
      provenance: 'agent-created',
      envId: namedPyId,
      interpreterPath: namedPyId,
      label: 'my-analysis',
      condaEnv: 'my-analysis',
      version: '3.12',
      runnable: true
    }
    const service = bindingService(root, {
      discovered: [managedPy, namedEnv],
      enablement: { enabled: { [namedPyId]: true }, installAuthorized: {} },
      installPackagesImpl: async () => {
        installRan = true
        return { ok: true, needsRestart: false, log: '' }
      }
    })
    // Bind the MANAGED named env, then disable+revoke it -> the binding is kept but unavailable.
    const bound = await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: namedPyId
    })
    if (!('bound' in bound)) throw new Error(bound.error)
    // Guard the regression: this MUST be the managed branch, not external, or the test is vacuous.
    expect(bound.bound.source).toBe('managed')
    await service.revokeRuntime('python', namedPyId)

    const result = await service.managePackages({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      packages: ['numpy']
    })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/RUNTIME_BINDING_UNAVAILABLE/)
    expect(installRan).toBe(false)
  })

  it('pins the install target to the binding env, ignoring a stale request.environment', async () => {
    // Regression: package-manager re-derived the env from request.environment and the local RPC forwards
    // the raw request, so a stale/mismatched environment could install into a DIFFERENT env than the one
    // whose lock/journal/repair the service resolved. The service now overrides it with the binding env.
    const root = await createStorageRoot()
    const captured: Array<string | undefined> = []
    const service = bindingService(root, {
      discovered: [managedPy, userPyA],
      enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} },
      installPackagesImpl: async (request) => {
        captured.push(request.environment)
        return { ok: true, needsRestart: false, log: '' }
      }
    })
    // No session/binding -> managed default. A caller passing a bogus environment must not redirect the
    // install. (No sessionId: a caller with no session context legitimately targets the default; a
    // sessionId with no workspaceCwd would instead be refused, covered by its own test.)
    const result = await service.managePackages({
      language: 'python',
      packages: ['numpy'],
      environment: 'some-other-env'
    } as InstallRequestForTest)
    expect(result.ok).toBe(true)
    // The forwarded request carries the binding-resolved default env, not the caller's stale value.
    expect(captured[0]).toBe(DEFAULT_PY_ENV)
    expect(result.target).toEqual({
      language: 'python',
      selection: 'implicit-default',
      runtimeSource: 'managed',
      environmentName: DEFAULT_PY_ENV,
      runtimeId: pythonBin(envPrefix(getRuntimeRoot(root), DEFAULT_PY_ENV)),
      label: DEFAULT_PY_ENV,
      prefix: envPrefix(getRuntimeRoot(root), DEFAULT_PY_ENV)
    })
  })

  it('honors a PERSISTED binding on the first manage_packages after a restart (fresh service)', async () => {
    // Regression: managePackages resolved the session with a bare sessions.get, so the FIRST install
    // after an app restart (session not yet in memory) saw no binding and silently installed into the
    // default env — bypassing the bound runtime + its install authorization. It now ensureSession()s
    // first, rehydrating the persisted binding.
    const root = await createStorageRoot()
    // Service A: bind an external, install-authorized runtime and persist it to run.json.
    const serviceA = bindingService(root, {
      discovered: [managedPy, userPyA],
      enablement: {
        enabled: { [userPyA.envId]: true },
        installAuthorized: { [userPyA.envId]: true }
      }
    })
    await serviceA.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })

    // Service B: a fresh process (no in-memory session). Its FIRST call is manage_packages — it must
    // load the session, rehydrate the persisted external binding, and pip into the user's OWN
    // interpreter, NOT micromamba into the default managed prefix.
    const captured: Array<{ interpreter?: string; environment?: string }> = []
    const serviceB = bindingService(root, {
      discovered: [managedPy, userPyA],
      enablement: {
        enabled: { [userPyA.envId]: true },
        installAuthorized: { [userPyA.envId]: true }
      },
      installPackagesImpl: async (request, deps) => {
        captured.push({ interpreter: deps?.interpreter?.command, environment: request.environment })
        return { ok: true, needsRestart: false, log: '' }
      }
    })

    const result = await serviceB.managePackages({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      packages: ['numpy']
    })
    expect(result.ok).toBe(true)
    // Installed into the user's own interpreter (external pip), proving the persisted binding was
    // honored — not the managed default prefix.
    expect(captured[0]?.interpreter).toBe(userPyA.interpreterPath)
  })

  it('refuses manage_packages with a sessionId but no workspaceCwd on a memory miss (no silent default)', async () => {
    // A sessionId names a session whose persisted binding we must honor, but with no workspaceCwd we
    // can't load it and it isn't in memory. Installing would silently target the default env, bypassing
    // the binding — so refuse instead.
    const root = await createStorageRoot()
    let installRan = false
    const service = bindingService(root, {
      installPackagesImpl: async () => {
        installRan = true
        return { ok: true, needsRestart: false, log: '' }
      }
    })
    const result = await service.managePackages({
      sessionId: 'ghost',
      language: 'python',
      packages: ['numpy']
    } as InstallRequestForTest)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/RUNTIME_SESSION_UNAVAILABLE/)
    expect(result.target).toEqual({ language: 'python', selection: 'unresolved' })
    expect(installRan).toBe(false)
  })

  it('awaits startup recovery before executing bound external or named runtimes', async () => {
    const root = await createStorageRoot()
    const namedId = pythonBin(envPrefix(getRuntimeRoot(root), 'my-analysis'))
    const namedRuntime: DiscoveredInterpreter = {
      language: 'python',
      provenance: 'agent-created',
      envId: namedId,
      interpreterPath: namedId,
      label: 'my-analysis',
      condaEnv: 'my-analysis',
      version: '3.12',
      runnable: true
    }
    const scenarios = [
      {
        label: 'external',
        runtimeId: userPyA.envId,
        discovered: [managedPy, userPyA],
        enablement: {
          enabled: { [userPyA.envId]: true },
          installAuthorized: {}
        }
      },
      {
        label: 'named',
        runtimeId: namedId,
        discovered: [managedPy, namedRuntime],
        enablement: { enabled: { [namedId]: true }, installAuthorized: {} }
      }
    ] satisfies Array<{
      label: string
      runtimeId: string
      discovered: DiscoveredInterpreter[]
      enablement: RuntimeEnablement
    }>

    for (const [index, scenario] of scenarios.entries()) {
      const executions: NotebookExecutionRequest[] = []
      const service = bindingService(root, {
        discovered: scenario.discovered,
        enablement: scenario.enablement,
        executions
      })
      const sessionId = `recovery-${index}`
      await service.bindRuntime({
        sessionId,
        workspaceCwd: root,
        language: 'python',
        runtimeId: scenario.runtimeId
      })

      let releaseRecovery!: () => void
      const recoveryGate = new Promise<void>((resolve) => {
        releaseRecovery = resolve
      })
      const ensureRecovered = vi
        .spyOn(service, 'ensureRecovered')
        .mockImplementation(() => recoveryGate)

      const run = service.execute({ sessionId, workspaceCwd: root, code: '1' })
      await vi.waitFor(() => expect(ensureRecovered).toHaveBeenCalledOnce())
      expect(executions, scenario.label).toEqual([])

      releaseRecovery()
      const result = await run
      ensureRecovered.mockRestore()
      expect(result.status, scenario.label).toBe('completed')
      expect(executions, scenario.label).toHaveLength(1)
    }
  })

  it('blocks a no-binding execute + install on a DEFAULT prefix an unknown-liveness orphan may hold', async () => {
    // After recovery, an interrupted materialize whose child could NOT be confirmed dead ('unknown' —
    // here a live pid with no recorded start time) must leave its prefix BLOCKED for this process, so a
    // fresh materialize/install refuses rather than racing the possible survivor. Verifies the barrier
    // resolving is not mistaken for "safe to write this prefix". The provision/repair/restore side of
    // this guarantee is exercised in provisioner.test.ts (the provisioner self-guards via the same
    // isPrefixRecoveryBlocked predicate ipc.ts injects), and the named/external runtimeId side below.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const defaultPrefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
    const journal = new RuntimeOperationJournal(operationJournalPath(runtimeRoot))
    // childPid alive (this process) + no token => defaultOperationChildLiveness = 'unknown'
    // deterministically, on every platform. childStartedAt is written atomically with childPid.
    await journal.begin({
      operationId: 'm',
      kind: 'materialize',
      runtimeId: DEFAULT_PY_ENV,
      phase: 'create',
      startedAt: 100,
      childPid: process.pid,
      childStartedAt: 100,
      targetPath: defaultPrefix
    })

    const provisionPython = vi.fn(async () => undefined)
    let installRan = false
    const service = bindingService(root, {
      installPackagesImpl: async () => {
        installRan = true
        return { ok: true, needsRestart: false, log: '' }
      }
    })
    service.setDefaultEnvProvisioner({ provisionPython, provisionR: async () => undefined })

    await service.recoverInterruptedOperations()

    // The default prefix is now recovery-blocked — both via the language helper AND the raw-prefix
    // predicate ipc.ts hands to the provisioner (so the startup gate self-guards through the same seam).
    expect(service.isDefaultEnvRecoveryBlocked('python')).toBe(true)
    expect(service.isPrefixRecoveryBlocked(defaultPrefix)).toBe(true)

    // A no-binding execute (default env) fails rather than materializing over the blocked prefix.
    const run = await service.execute({ sessionId: 's', workspaceCwd: root, code: '1' })
    expect(run.status).toBe('failed')
    expect(run.text.traceback).toMatch(/RUNTIME_RECOVERY_BLOCKED/)
    expect(provisionPython).not.toHaveBeenCalled()

    // A manage_packages install into that env refuses too.
    const install = await service.managePackages({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      packages: ['numpy']
    })
    expect(install.ok).toBe(false)
    expect(install.error).toMatch(/RUNTIME_RECOVERY_BLOCKED/)
    expect(installRan).toBe(false)
  })

  it('re-derives the recovery block from the retained journal across sessions (persistent quarantine)', async () => {
    // An unprobeable record is RETAINED (never auto-cleared on a guess), so the block is re-derived
    // from the journal on every startup — a fresh service (a new session) blocks the same prefix. This
    // is the service-side blockedPrefixes lifecycle: it lives only in memory and is rebuilt from the
    // durable journal each session, so recovery only truly clears once the child is confirmed gone.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const defaultPrefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
    const journal = new RuntimeOperationJournal(operationJournalPath(runtimeRoot))
    // Alive pid + NO childStartedAt => 'unknown' deterministically -> block + retain.
    await journal.begin({
      operationId: 'm',
      kind: 'materialize',
      runtimeId: DEFAULT_PY_ENV,
      phase: 'create',
      startedAt: 100,
      childPid: process.pid,
      childStartedAt: 100, // written atomically with childPid; alive + no token => 'unknown'
      targetPath: defaultPrefix
    })

    // Session A blocks and RETAINS the record (does not clear it under a possible writer).
    const serviceA = bindingService(root)
    await serviceA.recoverInterruptedOperations()
    expect(serviceA.isPrefixRecoveryBlocked(defaultPrefix)).toBe(true)
    expect((await journal.pending()).map((r) => r.operationId)).toEqual(['m'])

    // Session B (a fresh service on the same journal) re-derives the same block from the retained record.
    const serviceB = bindingService(root)
    await serviceB.recoverInterruptedOperations()
    expect(serviceB.isPrefixRecoveryBlocked(defaultPrefix)).toBe(true)
  })

  it('refreshes a startup recovery block after the operation owner durably completes it', async () => {
    // During a data-root relaunch the new app can observe the old app's still-finishing runtime child
    // and conservatively block its prefix. The old owner then commits and removes the journal record,
    // but the new app must not retain that now-stale block for its entire process lifetime.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const defaultPrefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
    const journal = new RuntimeOperationJournal(operationJournalPath(runtimeRoot))
    await journal.begin({
      operationId: 'migration-owner',
      kind: 'materialize',
      runtimeId: DEFAULT_PY_ENV,
      phase: 'create',
      startedAt: 100,
      childPid: process.pid,
      childStartedAt: 100,
      targetPath: defaultPrefix
    })

    const service = bindingService(root)
    await service.recoverInterruptedOperations()
    expect(service.isPrefixRecoveryBlocked(defaultPrefix)).toBe(true)

    // Rechecking while the owner's record is still present must remain fail-closed.
    await service.ensureRecovered()
    expect(service.isPrefixRecoveryBlocked(defaultPrefix)).toBe(true)

    // The process that owned the operation is the authority that removes this record after commit.
    await journal.complete('migration-owner')
    await service.ensureRecovered()

    expect(service.isPrefixRecoveryBlocked(defaultPrefix)).toBe(false)
  })

  it('integration: a real provisioner writes the spawn-intent sidecar; service recovery hydrates it and blocks', async () => {
    // The production chain end-to-end (not mocks): a real DefaultRuntimeProvisioner rooted at the same
    // runtime root the service recovers from journals the op + writes a synchronous spawn-intent sidecar
    // before its create runs. We hang the create (simulating a crash mid-op that never records a PID),
    // then a fresh service recovers from the SAME root: it hydrates the intent sidecar and BLOCKS the
    // prefix (a child may be live), without probing/killing.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const prefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
    const cachePath = join(runtimeRoot, 'pkgs')
    const provisioner = new DefaultRuntimeProvisioner({
      root: runtimeRoot,
      mm: '/mm',
      channel: 'conda-forge',
      // Cache selection and Windows ACL hardening are covered separately. Keep this integration test
      // focused on the provisioner-to-recovery journal boundary and independent of host ACL latency.
      cache: { path: cachePath, lockKey: cachePath },
      fetchBundle: async (spec) => ({
        lockPath: join(runtimeRoot, `${spec.name}.lock`),
        // This fake lock has no package paths. Avoid applying the production bundle's worst-case
        // Windows path budget to the deliberately long temporary test root.
        pathBudget: { maxCacheRelativePath: 1, maxEnvRelativePath: 1 }
      }),
      // Real runMicromamba calls onBeforeSpawn right before spawning; mimic that (write the intent) then
      // hang, modelling a crash after spawn but before the PID is recorded.
      runArgv: (_argv, _signal, _onChild, onBeforeSpawn) => {
        onBeforeSpawn?.()
        return new Promise<void>(() => {})
      },
      verify: async () => undefined
    })
    void provisioner.provisionPython(() => {}) // leaves an interrupted materialize (do not await)

    // Wait until the provisioner has journaled the op (its spawn-intent sidecar is written just before).
    const journal = new RuntimeOperationJournal(operationJournalPath(runtimeRoot))
    await vi.waitFor(async () => {
      expect((await journal.pending()).some((r) => r.kind === 'materialize')).toBe(true)
    })

    const service = bindingService(root)
    await service.recoverInterruptedOperations()
    expect(service.isPrefixRecoveryBlocked(prefix)).toBe(true)
  })

  it.skipIf(process.platform === 'win32')(
    'refuses an install when the journal cannot record it (begin fails closed, no spawn)',
    async () => {
      // If the install can't be journaled for crash recovery, spawning the installer could strand a
      // worker. managePackages must refuse with a structured error instead of installing.
      const root = await createStorageRoot()
      const runtimeRoot = getRuntimeRoot(root)
      await mkdir(runtimeRoot, { recursive: true })

      let installRan = false
      const service = bindingService(root, {
        installPackagesImpl: async () => {
          installRan = true
          return { ok: true, needsRestart: false, log: '' }
        }
      })
      await service.ensureRecovered()
      // Keep the runtime readable so the repair-registry gate remains healthy, but deny the journal's
      // atomic temp-file write. chmod semantics are not portable to Windows, hence the explicit skip.
      await chmod(runtimeRoot, 0o555)
      try {
        const result = await service.managePackages({
          sessionId: 's',
          workspaceCwd: root,
          language: 'python',
          packages: ['numpy']
        })
        expect(result.ok).toBe(false)
        expect(result.error).toMatch(/RUNTIME_JOURNAL_UNWRITABLE/)
        expect(installRan).toBe(false)
      } finally {
        await chmod(runtimeRoot, 0o755)
      }
    }
  )

  it('blocks a named-env REMOVE on a prefix an unknown-liveness orphan may still hold', async () => {
    // After a restart there is no in-memory kernel state, so isEnvironmentLive() can't see a surviving
    // installer — the prefix-block from recovery is the only thing standing between rm -rf and a live
    // orphan still writing the named prefix. Assert the guard fires BEFORE the manager deletes anything.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const namedPrefix = envPrefix(runtimeRoot, 'my-analysis')
    const journal = new RuntimeOperationJournal(operationJournalPath(runtimeRoot))
    await journal.begin({
      operationId: 'i',
      kind: 'install',
      runtimeId: 'my-analysis',
      phase: 'install-python',
      startedAt: 100,
      childPid: process.pid, // alive + no token => 'unknown'
      childStartedAt: 100, // written atomically with childPid
      targetPath: namedPrefix
    })

    const removed: string[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentManager: {
        createNamedEnvironment: async (name, language) => ({
          name,
          language,
          ready: true,
          isDefault: false
        }),
        listEnvironments: () => [],
        removeEnvironment: (name) => {
          removed.push(name)
          return []
        }
      }
    })

    await service.recoverInterruptedOperations()
    expect(service.isPrefixRecoveryBlocked(namedPrefix)).toBe(true)

    await expect(
      service.manageEnvironments({ action: 'remove', name: 'my-analysis' })
    ).rejects.toThrow(/RUNTIME_RECOVERY_BLOCKED/)
    // The rm -rf never reached the manager — nothing was deleted out from under a possible survivor.
    expect(removed).toEqual([])
  })

  it('blocks a bound external execute + install by runtimeId after an interrupted external install', async () => {
    // An external install writes the user's OWN env, not a path under runtimeRoot, so it is blocked by
    // runtimeId (blockUnknownChildTarget), NOT a prefix. execute() and managePackages() must consume
    // that runtimeId block for the bound runtime — the default-prefix guard alone would never fire here.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const journal = new RuntimeOperationJournal(operationJournalPath(runtimeRoot))
    await journal.begin({
      operationId: 'x',
      kind: 'install',
      runtimeId: userPyA.envId, // the external runtime's identity
      phase: 'install-python',
      startedAt: 100,
      childPid: process.pid, // alive + no token => 'unknown'
      childStartedAt: 100 // written atomically with childPid
      // NOTE: no targetPath — an external install carries none (that is exactly the journal-target fix).
    })

    let installRan = false
    const service = bindingService(root, {
      discovered: [managedPy, userPyA],
      enablement: {
        enabled: { [userPyA.envId]: true },
        installAuthorized: { [userPyA.envId]: true }
      },
      installPackagesImpl: async () => {
        installRan = true
        return { ok: true, needsRestart: false, log: '' }
      }
    })
    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })

    await service.recoverInterruptedOperations()
    // The external runtime is blocked by id; the app-managed DEFAULT prefix is NOT (no false-positive).
    expect(service.isPrefixRecoveryBlocked(envPrefix(runtimeRoot, DEFAULT_PY_ENV))).toBe(false)

    const run = await service.execute({ sessionId: 's', workspaceCwd: root, code: '1' })
    expect(run.status).toBe('failed')
    expect(run.text.traceback).toMatch(/RUNTIME_RECOVERY_BLOCKED/)

    const install = await service.managePackages({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      packages: ['numpy']
    })
    expect(install.ok).toBe(false)
    expect(install.error).toMatch(/RUNTIME_RECOVERY_BLOCKED/)
    expect(installRan).toBe(false)
  })

  it('journals an external install by runtimeId with NO managed prefix as target', async () => {
    // The bug: an external install recorded envPrefix(default) as its targetPath, so recovery would
    // clean/block the unrelated app-managed default and never identify the real external runtime. Assert
    // the in-flight journal record carries the external runtimeId and an UNDEFINED targetPath.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const inspectJournal = new RuntimeOperationJournal(operationJournalPath(runtimeRoot))
    let recordedDuringInstall: { runtimeId: string; targetPath?: string } | undefined

    const service = bindingService(root, {
      discovered: [managedPy, userPyA],
      enablement: {
        enabled: { [userPyA.envId]: true },
        installAuthorized: { [userPyA.envId]: true }
      },
      installPackagesImpl: async () => {
        // Read the journal WHILE the install is in flight (before the finally clears it).
        const pending = await inspectJournal.pending()
        const install = pending.find((r) => r.kind === 'install')
        recordedDuringInstall = install
          ? { runtimeId: install.runtimeId, targetPath: install.targetPath }
          : undefined
        return { ok: true, needsRestart: false, log: '' }
      }
    })
    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })

    const result = await service.managePackages({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      packages: ['numpy']
    })
    expect(result.ok).toBe(true)
    expect(recordedDuringInstall?.runtimeId).toBe(userPyA.envId)
    expect(recordedDuringInstall?.targetPath).toBeUndefined()
  })

  it('refuses an install when the operation journal is corrupt (fail closed inside the lock)', async () => {
    // begin() runs inside the env lock and throws on a corrupt journal; managePackages must map that to
    // a structured refusal (no installer spawned) rather than proceeding without a recovery record.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    await mkdir(runtimeRoot, { recursive: true })
    await writeFile(operationJournalPath(runtimeRoot), '{ not json', 'utf8')
    let installRan = false
    const service = bindingService(root, {
      installPackagesImpl: async () => {
        installRan = true
        return { ok: true, needsRestart: false, log: '' }
      }
    })

    const result = await service.managePackages({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      packages: ['numpy']
    })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/RUNTIME_JOURNAL_UNWRITABLE/)
    expect(installRan).toBe(false)
  })

  it('blocks when a later spawn intent supersedes a stale journal PID (multi-spawn recovery)', async () => {
    // Multi-spawn op (e.g. materialize's cache-repair retry): spawn #1's PID landed in the journal, then
    // a second spawn was armed ({ spawning: true } sidecar) but crashed before its PID was recorded. The
    // journal still names the (exited) first child. Trusting it would probe a dead pid, conclude 'dead',
    // and clean the prefix while spawn #2 may still be writing. The sidecar is authoritative: a bare
    // spawn intent must BLOCK regardless of the stale journal PID.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const defaultPrefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
    const journal = new RuntimeOperationJournal(operationJournalPath(runtimeRoot))
    await journal.begin({
      operationId: 'm',
      kind: 'materialize',
      runtimeId: DEFAULT_PY_ENV,
      phase: 'create',
      startedAt: 100,
      // A stale PID that is definitely GONE (would probe 'dead' and reconcile if trusted).
      childPid: 2_147_483_646,
      childStartedAt: 100,
      targetPath: defaultPrefix
    })
    // The current spawn re-armed the sidecar to a bare intent (its PID never landed).
    recordSpawnIntentSync(runtimeRoot, 'm')

    const service = bindingService(root)
    service.setDefaultEnvProvisioner({
      provisionPython: async () => undefined,
      provisionR: async () => undefined
    })

    await service.recoverInterruptedOperations()

    // The sidecar intent wins over the stale journal PID -> the prefix is blocked, not reconciled.
    expect(service.isPrefixRecoveryBlocked(defaultPrefix)).toBe(true)
  })

  it('fails safe on a corrupt operation journal by blocking the managed default prefixes', async () => {
    // A corrupt/unreadable journal is NOT proof that nothing was in flight — an install may have been
    // mid-write. Recovery can't know which prefix, so it blocks BOTH managed defaults for this session
    // and leaves the journal untouched (a later boot / explicit Reset recovers), rather than reading it
    // as empty and opening the barrier.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    await mkdir(runtimeRoot, { recursive: true })
    await writeFile(operationJournalPath(runtimeRoot), '{ not json', 'utf8')

    const service = bindingService(root)
    await service.recoverInterruptedOperations()

    expect(service.isPrefixRecoveryBlocked(envPrefix(runtimeRoot, DEFAULT_PY_ENV))).toBe(true)
    expect(service.isPrefixRecoveryBlocked(envPrefix(runtimeRoot, DEFAULT_R_ENV))).toBe(true)
    // The corrupt journal is left in place for a later boot to recover.
    expect(existsSync(operationJournalPath(runtimeRoot))).toBe(true)
  })

  it('corrupt journal blocks ALL prefixes (not just the two managed defaults)', async () => {
    // A corrupt journal means we can't enumerate what was in flight: a named env's orphan might still
    // be writing, so blocking only the defaults would leave that env exposed. recoveryCorrupt must make
    // isPrefixRecoveryBlocked return true for ANY prefix, including named-env and external targets.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    await mkdir(runtimeRoot, { recursive: true })
    await writeFile(operationJournalPath(runtimeRoot), '{ not json', 'utf8')

    const service = bindingService(root)
    await service.recoverInterruptedOperations()

    const namedPrefix = envPrefix(runtimeRoot, 'my-analysis')
    const pyPrefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
    expect(service.isPrefixRecoveryBlocked(namedPrefix)).toBe(true)
    expect(service.isPrefixRecoveryBlocked(pyPrefix)).toBe(true)
    // A force Reset releases only the prefix it reset from the global corrupt barrier — resetting the
    // Python default must NOT unblock the named env (we can't know which env the corrupt journal's
    // in-flight work targeted). The others stay blocked until their own Reset or a restart.
    service.clearCorruptRecoveryBlock(pyPrefix)
    expect(service.isPrefixRecoveryBlocked(pyPrefix)).toBe(false)
    expect(service.isPrefixRecoveryBlocked(namedPrefix)).toBe(true)
  })

  it('lets an allowlisted default env EXECUTE cells after a corrupt-journal Reset (no restart needed)', async () => {
    // Fix D: the execute path must gate a managed/default run by its per-prefix block (allowlist-aware),
    // NOT the raw recoveryCorrupt flag. Otherwise a force-Reset Python env stays un-runnable until a
    // restart even though its prefix was explicitly released. A DIFFERENT default (R) stays blocked.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    await mkdir(runtimeRoot, { recursive: true })
    await writeFile(operationJournalPath(runtimeRoot), '{ not json', 'utf8')

    const executions: NotebookExecutionRequest[] = []
    const service = bindingService(root, { executions })
    // A ready marker so the default-env readiness gate doesn't try to provision during execute.
    service.setDefaultEnvProvisioner({
      provisionPython: async () => undefined,
      provisionR: async () => undefined
    })
    await service.recoverInterruptedOperations()

    // Release ONLY the Python default prefix (what a force Reset of Python does via clearQuarantine).
    service.clearCorruptRecoveryBlock(envPrefix(runtimeRoot, DEFAULT_PY_ENV))

    // A no-binding Python execute now runs (reaches the executor) instead of failing recovery-blocked.
    const pyRun = await service.execute({ sessionId: 's', workspaceCwd: root, code: '1' })
    expect(pyRun.status).not.toBe('failed')
    expect(executions.length).toBe(1)

    // R was NOT reset, so its execute is still refused under the corrupt barrier.
    const rRun = await service.execute({
      sessionId: 's',
      workspaceCwd: root,
      language: 'r',
      code: '1'
    })
    expect(rRun.status).toBe('failed')
    expect(rRun.text.traceback).toMatch(/RUNTIME_RECOVERY_BLOCKED/)
  })

  it('blocks the install target in-process after an unconfirmed-child install failure, refusing a retry', async () => {
    // An install whose worker could not be confirmed stopped leaves a possibly-live orphan. Retaining the
    // journal record only guards the NEXT boot — so managePackages must ALSO block the runtimeId + prefix
    // in THIS process, or an in-session retry would begin() a SECOND install racing the orphan. The
    // installer throws the CHILD_UNCONFIRMED marker (recording failed, exit unconfirmed) on the first call
    // only; the second must be refused before it ever runs.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const pyPrefix = envPrefix(runtimeRoot, DEFAULT_PY_ENV)
    let installAttempts = 0
    const service = bindingService(root, {
      installPackagesImpl: async () => {
        installAttempts += 1
        throw new Error(`install failed: ${CHILD_UNCONFIRMED}`)
      }
    })

    const failure = await service.managePackages({ language: 'python', packages: ['numpy'] })
    expectBoundedPackageFailure(
      failure,
      expectedManagedTarget(runtimeRoot, 'python', DEFAULT_PY_ENV),
      new RegExp(CHILD_UNCONFIRMED)
    )
    expect(installAttempts).toBe(1)
    // The managed default's prefix is now blocked in-process (not just via the retained journal entry).
    expect(service.isPrefixRecoveryBlocked(pyPrefix)).toBe(true)
    // It is ALSO marked live-unconfirmed, so a force Reset this session refuses to delete it out from
    // under the possibly-live installer (the provisioner reads this via the injected dep).
    expect(service.isPrefixLiveUnconfirmed(pyPrefix)).toBe(true)

    // An in-session retry is refused by the block — the installer is never spawned a second time.
    const retry = await service.managePackages({ language: 'python', packages: ['numpy'] })
    expect(retry).toMatchObject({
      ok: false,
      needsRestart: false,
      error: expect.stringMatching(/RUNTIME_RECOVERY_BLOCKED/),
      target: failure.target
    })
    expect(installAttempts).toBe(1)
  })

  it('keeps an unconfirmed installer available to Stop all after managePackages returns', async () => {
    const root = await createStorageRoot()
    const scope = { projectId: 'default-project', sessionId: 'installer' }
    let live = true
    const forceClose = vi.fn(async () => {
      live = false
    })
    const cleanup = vi.fn(async () => ({ reaped: !live, processesTerminated: !live }))
    const service = bindingService(root, {
      installPackagesImpl: async () => {
        throw retainEnvironmentChildCleanup(new Error(CHILD_UNCONFIRMED), {
          identity: {},
          startedAt: Date.now(),
          processControl: { hasLiveProcess: () => live, forceClose },
          release: cleanup
        })
      }
    })
    try {
      await expect(
        service.managePackages({
          ...scope,
          workspaceCwd: root,
          language: 'python',
          packages: ['numpy']
        })
      ).resolves.toMatchObject({ ok: false, error: expect.stringContaining(CHILD_UNCONFIRMED) })
      const [group] = (await service.getProjectResources(scope)).groups
      expect(group?.resources).toEqual([
        expect.objectContaining({ group: 'installer', phase: 'cleanup-pending' })
      ])
      expect(service.ownedResources({ ...scope, sessionId: 'another' })).toEqual([])
      await expect(service.shutdownAll()).resolves.toMatchObject({ reaped: false })
      expect((await service.getProjectResources(scope)).groups).toContainEqual(group)
      const { operationId } = await service.releaseSessionResources(
        { ...scope, revision: group.revision, stopAll: {} },
        () => undefined
      )
      await service.waitForSessionTeardown(scope)

      expect(forceClose).toHaveBeenCalledOnce()
      expect(cleanup).toHaveBeenCalledTimes(4)
      expect(service.getResourceRelease({ ...scope, operationId })).toMatchObject({
        status: 'released',
        phase: 'force-close',
        resources: [
          { status: 'released', processesTerminated: true, environmentRecoveryRequired: true }
        ]
      })
      expect(service.ownedResources(scope)).toEqual([])
      expect(service.isPrefixRecoveryBlocked(envPrefix(getRuntimeRoot(root), DEFAULT_PY_ENV))).toBe(
        true
      )
    } finally {
      live = false
      await service.dispose()
    }
  })

  it('uses one repair key for bound and unbound sessions sharing a managed R prefix', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const terminations: string[] = []
    const executions: NotebookExecutionRequest[] = []
    const service = bindingService(root, {
      discovered: [managedR],
      executions,
      terminations,
      installPackagesImpl: async () => ({
        ok: false,
        needsRestart: false,
        log: 'r-base changed',
        repairRequired: true,
        error: 'Protected r-base changed unexpectedly. Run Repair.'
      })
    })

    await service.bindRuntime({
      sessionId: 'bound',
      workspaceCwd: root,
      language: 'r',
      runtimeId: managedR.envId
    })
    await service.state({ sessionId: 'unbound', workspaceCwd: root })

    const result = await service.managePackages({
      sessionId: 'bound',
      workspaceCwd: root,
      language: 'r',
      packages: ['dplyr']
    })

    expect(result.repairRequired).toBe(true)
    expect(isRepairRequired(runtimeRoot, DEFAULT_R_ENV)).toBe(true)
    expect(isRepairRequired(runtimeRoot, managedR.envId)).toBe(false)
    expect(terminations.filter((entry) => entry === `r:${DEFAULT_R_ENV}`)).toHaveLength(2)

    for (const sessionId of ['bound', 'unbound']) {
      const run = await service.execute({
        sessionId,
        workspaceCwd: root,
        language: 'r',
        code: 'R.version.string'
      })
      expect(run.status).toBe('failed')
      expect(run.text.traceback).toMatch(/RUNTIME_REPAIR_REQUIRED/)
    }
    expect(executions).toHaveLength(0)
  })

  it('keeps raw-path-only legacy repair aliases out of the public binding projection', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    addRepairRequired(runtimeRoot, pythonBin(envPrefix(runtimeRoot, DEFAULT_PY_ENV)))
    const executions: NotebookExecutionRequest[] = []
    const service = bindingService(root, { discovered: [managedPy], executions })

    const bound = await service.bindRuntime({
      sessionId: 'raw-alias',
      workspaceCwd: root,
      language: 'python',
      runtimeId: managedPy.envId
    })
    if (!('bound' in bound)) throw new Error(bound.error)
    expect(bound.bound).toMatchObject({ status: 'active', reason: undefined })

    const run = await service.execute({
      sessionId: 'raw-alias',
      workspaceCwd: root,
      language: 'python',
      code: '1'
    })
    expect(run.status).toBe('failed')
    expect(run.text.traceback).toMatch(/RUNTIME_REPAIR_REQUIRED/)
    expect(executions).toHaveLength(0)
  })

  it('keeps an interrupted install scoped to its language in a shared managed env', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const envName = 'shared-analysis'
    const prefix = envPrefix(runtimeRoot, envName)
    const namedPython: DiscoveredInterpreter = {
      language: 'python',
      provenance: 'agent-created',
      envId: pythonBin(prefix),
      interpreterPath: pythonBin(prefix),
      label: envName,
      condaEnv: envName,
      version: '3.12',
      runnable: true
    }
    const namedR: DiscoveredInterpreter = {
      language: 'r',
      provenance: 'agent-created',
      envId: rBin(prefix),
      interpreterPath: rBin(prefix),
      label: envName,
      condaEnv: envName,
      version: '4.4.3',
      runnable: true
    }
    const executions: NotebookExecutionRequest[] = []
    const installPackagesImpl = vi
      .fn()
      .mockResolvedValue({ ok: true, needsRestart: false, log: 'installed' })
    const service = bindingService(root, {
      discovered: [namedPython, namedR],
      executions,
      installPackagesImpl
    })

    for (const [language, runtimeId] of [
      ['python', namedPython.envId],
      ['r', namedR.envId]
    ] as const) {
      await service.bindRuntime({
        sessionId: 'shared',
        workspaceCwd: root,
        language,
        runtimeId
      })
    }
    await RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot)).begin({
      operationId: 'interrupted-r-install',
      kind: 'install',
      runtimeId: envName,
      phase: 'install-r',
      startedAt: 100,
      targetPath: prefix
    })
    await service.recoverInterruptedOperations()

    const pythonBeforeRepair = await service.execute({
      sessionId: 'shared',
      workspaceCwd: root,
      language: 'python',
      code: '1'
    })
    expect(pythonBeforeRepair.status).toBe('completed')
    const rBeforeRepair = await service.execute({
      sessionId: 'shared',
      workspaceCwd: root,
      language: 'r',
      code: '1'
    })
    expect(rBeforeRepair.status).toBe('failed')
    expect(rBeforeRepair.text.traceback).toMatch(/RUNTIME_REPAIR_REQUIRED/)

    const pythonInstall = await service.managePackages({
      sessionId: 'shared',
      workspaceCwd: root,
      language: 'python',
      packages: ['numpy']
    })
    expect(pythonInstall.ok).toBe(true)
    const rAfterPythonInstall = await service.execute({
      sessionId: 'shared',
      workspaceCwd: root,
      language: 'r',
      code: '1'
    })
    expect(rAfterPythonInstall.status).toBe('failed')
    expect(rAfterPythonInstall.text.traceback).toMatch(/RUNTIME_REPAIR_REQUIRED/)

    const rInstall = await service.managePackages({
      sessionId: 'shared',
      workspaceCwd: root,
      language: 'r',
      packages: ['dplyr']
    })
    expect(rInstall.ok).toBe(true)
    const rAfterRepair = await service.execute({
      sessionId: 'shared',
      workspaceCwd: root,
      language: 'r',
      code: '1'
    })
    expect(rAfterRepair.status).toBe('completed')
  })

  it('E06 does not leave restart advice after repairing a protected R identity', async () => {
    const root = await createStorageRoot()
    const service = bindingService(root, {
      discovered: [managedR],
      installPackagesImpl: async () => ({
        ok: false,
        needsRestart: false,
        repairRequired: true,
        log: 'r-base changed',
        attempts: [
          {
            groupOrdinal: 0,
            installer: 'conda',
            packages: ['dplyr'],
            status: 'succeeded',
            mutationRisk: 'confirmed'
          }
        ]
      })
    })
    const target = { sessionId: 's', workspaceCwd: root, language: 'r' as const }
    await service.bindRuntime({ ...target, runtimeId: managedR.envId })
    const result = await service.managePackages({ ...target, packages: ['dplyr'] })
    expect(result.repairRequired).toBe(true)
    expect(isProtectedIdentityRepairRequired(getRuntimeRoot(root), DEFAULT_R_ENV)).toBe(true)
    expect.soft(result.needsRestart).toBe(false)

    // Use the same service: an app restart would discard the process-local recommendation.
    // The completion callback represents a verified rebuild, as in the other repair tests.
    await service.completeRuntimeRepair('r')
    expect((await service.execute({ ...target, code: 'R.version.string' })).status).toBe(
      'completed'
    )
    const state = await service.state(target)
    expect(state.runtimeBindings.r?.status).toBe('active')
    expect
      .soft(
        state.environments.find((entry) => entry.processKey === 'r:default-r')?.restartRecommended
      )
      .toBe(false)
  })

  it('does not let an ordinary package install clear a protected R identity quarantine', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    let installAttempts = 0
    const serviceOptions = {
      discovered: [managedR],
      installPackagesImpl: async () => {
        installAttempts += 1
        if (installAttempts === 1) {
          return {
            ok: false,
            needsRestart: false,
            log: 'r-base changed',
            repairRequired: true,
            error: 'Protected r-base changed unexpectedly. Run Repair.'
          }
        }
        return { ok: true, needsRestart: false, log: 'ordinary install completed' }
      }
    }
    const service = bindingService(root, serviceOptions)

    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'r',
      runtimeId: managedR.envId
    })
    const quarantined = await service.managePackages({
      sessionId: 's',
      workspaceCwd: root,
      language: 'r',
      packages: ['dplyr']
    })
    expect(quarantined.repairRequired).toBe(true)
    expect(isRepairRequired(runtimeRoot, DEFAULT_R_ENV)).toBe(true)
    expect(isProtectedIdentityRepairRequired(runtimeRoot, DEFAULT_R_ENV)).toBe(true)

    // A fresh service proves the durable reason survives an app restart; the process-local gate from
    // the first service cannot be what refuses this retry.
    const restarted = bindingService(root, serviceOptions)

    const retry = await restarted.managePackages({
      sessionId: 's',
      workspaceCwd: root,
      language: 'r',
      packages: ['ggplot2']
    })

    expect(retry.ok).toBe(false)
    expect(retry.repairRequired).toBe(true)
    expect(retry.error).toMatch(/RUNTIME_REPAIR_REQUIRED/)
    expect(installAttempts).toBe(1)
    expect(isRepairRequired(runtimeRoot, DEFAULT_R_ENV)).toBe(true)
    const state = await restarted.state({ sessionId: 's', workspaceCwd: root })
    expect(state.runtimeBindings.r?.reason).toBe('repair-required')

    // This callback represents a successful provisioner Reset: only that verified rebuild releases
    // the durable marker, in-memory gate, and persisted binding state.
    await restarted.completeRuntimeRepair('r')
    expect(isRepairRequired(runtimeRoot, DEFAULT_R_ENV)).toBe(false)
    const repairedState = await restarted.state({ sessionId: 's', workspaceCwd: root })
    expect(repairedState.runtimeBindings.r?.status).toBe('active')
    expect(repairedState.runtimeBindings.r?.reason).toBeUndefined()

    const run = await restarted.execute({
      sessionId: 's',
      workspaceCwd: root,
      language: 'r',
      code: 'R.version.string'
    })
    expect(run.status).toBe('completed')

    const reloaded = bindingService(root, serviceOptions)
    const reloadedState = await reloaded.state({ sessionId: 's', workspaceCwd: root })
    expect(reloadedState.runtimeBindings.r?.status).toBe('active')
    expect(reloadedState.runtimeBindings.r?.reason).toBeUndefined()
  })

  it('releases a named managed quarantine only after the environment is removed', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const envName = 'named-r-analysis'
    const prefix = envPrefix(runtimeRoot, envName)
    const namedR: DiscoveredInterpreter = {
      language: 'r',
      provenance: 'agent-created',
      envId: rBin(prefix),
      interpreterPath: rBin(prefix),
      label: envName,
      condaEnv: envName,
      version: '4.4.3',
      runnable: true
    }
    const executions: NotebookExecutionRequest[] = []
    let present = true
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      discoverRuntimes: async (language) => (language === 'r' ? [namedR] : []),
      environmentManager: {
        createNamedEnvironment: async (name, language) => {
          present = true
          return { name, language, ready: true, isDefault: false }
        },
        listEnvironments: () =>
          present ? [{ name: envName, language: 'r', ready: true, isDefault: false }] : [],
        removeEnvironment: () => {
          present = false
          return []
        }
      },
      environmentStateTracker: verifiedPackageMutationTracker(),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions.push(request)
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        terminate: async () => undefined,
        shutdown: async () => ({ reaped: true })
      }),
      installPackagesImpl: async () => ({
        ok: false,
        needsRestart: false,
        log: 'r-base changed',
        repairRequired: true,
        error: 'Protected r-base changed unexpectedly. Run Repair.'
      })
    })

    await service.bindRuntime({
      sessionId: 'named',
      workspaceCwd: root,
      language: 'r',
      runtimeId: namedR.envId
    })
    const quarantined = await service.managePackages({
      sessionId: 'named',
      workspaceCwd: root,
      language: 'r',
      packages: ['dplyr']
    })
    expect(quarantined.repairRequired).toBe(true)
    expect(isProtectedIdentityRepairRequired(runtimeRoot, envName)).toBe(true)

    await service.manageEnvironments({ action: 'remove', name: envName })
    expect(isRepairRequired(runtimeRoot, envName)).toBe(false)
    await service.manageEnvironments({ action: 'create', name: envName, language: 'r' })
    const rebound = await service.bindRuntime({
      sessionId: 'named',
      workspaceCwd: root,
      language: 'r',
      runtimeId: namedR.envId
    })
    if (!('bound' in rebound)) throw new Error(rebound.error)
    expect(rebound.bound.status).toBe('active')
    const run = await service.execute({
      sessionId: 'named',
      workspaceCwd: root,
      language: 'r',
      code: '1'
    })
    expect(run.status).toBe('completed')
    expect(executions).toHaveLength(1)
  })

  it('keeps an untyped legacy external install marker repairable by an authorized reinstall', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    await mkdir(runtimeRoot, { recursive: true })
    await writeFile(
      repairRegistryPath(runtimeRoot),
      `${JSON.stringify({ runtimeIds: [userPyA.envId] })}\n`,
      'utf8'
    )
    const installPackagesImpl = vi
      .fn()
      .mockResolvedValue({ ok: true, needsRestart: false, log: 'repaired' })
    const service = bindingService(root, {
      discovered: [managedPy, userPyA],
      enablement: {
        enabled: { [userPyA.envId]: true },
        installAuthorized: { [userPyA.envId]: true }
      },
      installPackagesImpl
    })

    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })
    const result = await service.managePackages({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      packages: ['numpy']
    })

    expect(result.ok).toBe(true)
    expect(installPackagesImpl).toHaveBeenCalledOnce()
    expect(isRepairRequired(runtimeRoot, userPyA.envId)).toBe(false)
  })

  it('recomputes repair aliases after installation before clearing legacy markers', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const postInstallAlias = 'post-install-canonical-runtime'
    addRepairRequired(runtimeRoot, postInstallAlias)
    const service = bindingService(root, {
      installPackagesImpl: async () => ({ ok: true, needsRestart: false, log: 'repaired' })
    })
    const repairRegistryKeys = vi.spyOn(
      (
        service as unknown as {
          repairPolicy: {
            registryKeys: (
              language: 'python' | 'r',
              environment: string,
              binding: unknown
            ) => readonly string[]
          }
        }
      ).repairPolicy,
      'registryKeys'
    )
    repairRegistryKeys
      .mockReturnValueOnce([DEFAULT_PY_ENV, managedRepairRegistryKey(DEFAULT_PY_ENV, 'python')])
      .mockReturnValueOnce([DEFAULT_PY_ENV, managedRepairRegistryKey(DEFAULT_PY_ENV, 'python')])
      .mockReturnValueOnce([DEFAULT_PY_ENV, managedRepairRegistryKey(DEFAULT_PY_ENV, 'python')])
      .mockReturnValueOnce([
        DEFAULT_PY_ENV,
        managedRepairRegistryKey(DEFAULT_PY_ENV, 'python'),
        postInstallAlias
      ])

    const result = await service.managePackages({ language: 'python', packages: ['numpy'] })

    expect(result.ok).toBe(true)
    expect(repairRegistryKeys).toHaveBeenCalledTimes(4)
    expect(isRepairRequired(runtimeRoot, postInstallAlias)).toBe(false)
  })

  it('does not quarantine an external binding that shares the managed default env key', async () => {
    const root = await createStorageRoot()
    const terminations: string[] = []
    const executions: NotebookExecutionRequest[] = []
    const service = bindingService(root, {
      discovered: [managedR, userR],
      enablement: { enabled: { [userR.envId]: true }, installAuthorized: {} },
      executions,
      terminations,
      installPackagesImpl: async () => ({
        ok: false,
        needsRestart: false,
        log: 'managed r-base changed',
        repairRequired: true,
        error: 'Protected r-base changed unexpectedly. Run Repair.'
      })
    })

    await service.bindRuntime({
      sessionId: 'external',
      workspaceCwd: root,
      language: 'r',
      runtimeId: userR.envId
    })
    await service.state({ sessionId: 'managed', workspaceCwd: root })

    const result = await service.managePackages({
      sessionId: 'managed',
      workspaceCwd: root,
      language: 'r',
      packages: ['dplyr']
    })

    expect(result.repairRequired).toBe(true)
    expect(terminations.filter((entry) => entry === `r:${DEFAULT_R_ENV}`)).toHaveLength(1)
    const state = await service.state({ sessionId: 'external', workspaceCwd: root })
    expect(state.runtimeBindings.r?.status).toBe('active')
    expect(state.runtimeBindings.r?.reason).toBeUndefined()

    const run = await service.execute({
      sessionId: 'external',
      workspaceCwd: root,
      language: 'r',
      code: 'R.version.string'
    })
    expect(run.status).toBe('completed')
    expect(executions.at(-1)?.resolvedInterpreter?.command).toBe('/usr/local/bin/Rscript')
  })

  it('honors and clears a legacy managed runtimeId marker for an unbound default session', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    const interpreterPath = rBin(envPrefix(runtimeRoot, DEFAULT_R_ENV))
    const discovered: DiscoveredInterpreter = {
      ...managedR,
      envId: interpreterPath,
      interpreterPath
    }
    const executions: NotebookExecutionRequest[] = []
    addRepairRequired(runtimeRoot, interpreterPath)
    const service = bindingService(root, {
      discovered: [discovered],
      executions,
      installPackagesImpl: async () => ({ ok: true, needsRestart: false, log: 'repaired' })
    })

    await service.state({ sessionId: 'unbound', workspaceCwd: root })
    const run = await service.execute({
      sessionId: 'unbound',
      workspaceCwd: root,
      language: 'r',
      code: 'R.version.string'
    })

    expect(run.status).toBe('failed')
    expect(run.text.traceback).toMatch(/RUNTIME_REPAIR_REQUIRED/)
    expect(executions).toHaveLength(0)

    const repaired = await service.managePackages({ language: 'r', packages: ['dplyr'] })
    expect(repaired.ok).toBe(true)
    expect(isRepairRequired(runtimeRoot, interpreterPath)).toBe(false)

    const afterRepair = await service.execute({
      sessionId: 'unbound',
      workspaceCwd: root,
      language: 'r',
      code: 'R.version.string'
    })
    expect(afterRepair.status).toBe('completed')
    expect(executions).toHaveLength(1)
  })

  it('clears a legacy managed runtimeId marker when an unbound session repairs the env', async () => {
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    addRepairRequired(runtimeRoot, managedR.envId)
    const service = bindingService(root, {
      discovered: [managedR],
      installPackagesImpl: async () => ({ ok: true, needsRestart: false, log: 'repaired' })
    })

    const bound = await service.bindRuntime({
      sessionId: 'bound',
      workspaceCwd: root,
      language: 'r',
      runtimeId: managedR.envId
    })
    if (!('bound' in bound)) throw new Error(bound.error)
    expect(bound.bound.reason).toBe('repair-required')

    const result = await service.managePackages({ language: 'r', packages: ['dplyr'] })
    expect(result.ok).toBe(true)
    expect(isRepairRequired(runtimeRoot, managedR.envId)).toBe(false)
    expect(isRepairRequired(runtimeRoot, DEFAULT_R_ENV)).toBe(false)
    const state = await service.state({ sessionId: 'bound', workspaceCwd: root })
    expect(state.runtimeBindings.r?.status).toBe('active')
    expect(state.runtimeBindings.r?.reason).toBeUndefined()
  })

  it('restores a repaired binding to active in EVERY bound session after a successful repair install', async () => {
    // A binding resolved while its runtime was repair-required is held unavailable/repair-required in
    // memory. A completed repair install clears the disk flag AND must restore the in-memory binding to
    // active in EVERY session that bound it — restoreRepairedBindings() walks all live sessions, so this
    // uses TWO distinct sessions (s and t) bound to the SAME runtime and asserts both flip back.
    const root = await createStorageRoot()
    const runtimeRoot = getRuntimeRoot(root)
    // Flag the external runtime repair-required BEFORE binding, so each bind resolves it as unavailable.
    addRepairRequired(runtimeRoot, userPyA.envId)
    const service = bindingService(root, {
      discovered: [managedPy, userPyA],
      enablement: {
        enabled: { [userPyA.envId]: true },
        installAuthorized: { [userPyA.envId]: true }
      },
      installPackagesImpl: async () => ({ ok: true, needsRestart: false, log: '' })
    })

    // Bind the same repair-required runtime in two separate sessions.
    for (const sessionId of ['s', 't']) {
      const bound = await service.bindRuntime({
        sessionId,
        workspaceCwd: root,
        language: 'python',
        runtimeId: userPyA.envId
      })
      if (!('bound' in bound)) throw new Error(bound.error)
      expect(bound.bound.status).toBe('unavailable')
      expect(bound.bound.reason).toBe('repair-required')
    }

    // Repair via a completed install issued from session s only.
    const result = await service.managePackages({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      packages: ['numpy']
    })
    expect(result.ok).toBe(true)

    // BOTH sessions' bindings are active again — including session t, which never issued the install.
    for (const sessionId of ['s', 't']) {
      const state = await service.state({ sessionId, workspaceCwd: root })
      expect(state.runtimeBindings.python?.status).toBe('active')
      expect(state.runtimeBindings.python?.reason).toBeUndefined()
    }
  })

  it('revokes a disabled runtime from a bound session so execution rejects (no silent fallback)', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const service = bindingService(root, {
      enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} },
      executions
    })
    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })

    // Disable the bound runtime -> revoke it from the session.
    await service.revokeRuntime('python', userPyA.envId)

    // notebook_state surfaces the binding as unavailable/disabled (kept, not cleared — no fallback).
    const state = await service.state({ sessionId: 's', workspaceCwd: root })
    expect(state.runtimeBindings.python?.status).toBe('unavailable')
    expect(state.runtimeBindings.python?.reason).toBe('disabled')

    // A subsequent run FAILS with an actionable message instead of silently running the managed default.
    const run = await service.execute({
      sessionId: 's',
      workspaceCwd: root,
      code: '1',
      language: 'python'
    })
    expect(run.status).toBe('failed')
    expect(run.text.traceback).toContain('RUNTIME_BINDING_UNAVAILABLE')
    // The revoked interpreter was never dispatched to the executor.
    expect(executions).toHaveLength(0)
  })

  it('drains then physically closes a revoked runtime kernel in the background (WS10 remainder)', async () => {
    const root = await createStorageRoot()
    const terminations: string[] = []
    const service = bindingService(root, {
      enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} },
      terminations
    })
    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })
    // A completed run leaves the external kernel live under the default env key.
    await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'python' })

    await service.revokeRuntime('python', userPyA.envId)

    // Disable is non-blocking: the drain-and-close runs in the background — the kernel is torn down
    // after the in-flight run drains (here already finished), not left to idle-timeout.
    await vi.waitFor(() => expect(terminations).toContain('python:default-python'))
    await service.shutdownAll()
  })

  it('retries failed R kernel termination before confirming synchronous runtime revocation', async () => {
    const root = await createStorageRoot()
    const terminate = vi
      .fn<(_kind: 'python' | 'r' | 'repl', _env: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error('R process termination failed'))
      .mockResolvedValue(undefined)
    const service = bindingService(root, {
      discovered: [userR],
      enablement: { enabled: { [userR.envId]: true }, installAuthorized: {} },
      terminate
    })
    try {
      await service.bindRuntime({
        sessionId: 's',
        workspaceCwd: root,
        language: 'r',
        runtimeId: userR.envId
      })
      await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'r' })

      await expect(service.revokeRuntime('r', userR.envId, { waitForDrain: true })).rejects.toThrow(
        'R process termination failed'
      )
      expect(terminate).toHaveBeenCalledTimes(1)

      await service.revokeRuntime('r', userR.envId, { waitForDrain: true })
      expect(terminate).toHaveBeenCalledTimes(2)
    } finally {
      await service.shutdownAll()
    }
  })

  it('waits for a deferred runtime-revocation drain before removing the Project lane', async () => {
    const root = await createStorageRoot()
    const terminationStarted = createDeferred<void>()
    const terminationGate = createDeferred<void>()
    const events: string[] = []
    const service = bindingService(root, {
      enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} },
      terminate: async () => {
        events.push('revocation-started')
        terminationStarted.resolve(undefined)
        await terminationGate.promise
        events.push('revocation-finished')
      }
    })
    const request = {
      projectId: 'project-1',
      sessionId: 's',
      workspaceCwd: root
    }
    await service.bindRuntime({
      ...request,
      language: 'python',
      runtimeId: userPyA.envId
    })
    await service.execute({ ...request, code: '1', language: 'python' })

    await service.revokeRuntime('python', userPyA.envId)
    await terminationStarted.promise

    let deletionCompleted = false
    const deleting = service.shutdownProject('project-1').then(() => {
      deletionCompleted = true
      events.push('project-deleted')
    })
    await Promise.resolve()

    expect(deletionCompleted).toBe(false)
    expect(events).toEqual(['revocation-started'])

    terminationGate.resolve(undefined)
    await deleting

    expect(events).toEqual(['revocation-started', 'revocation-finished', 'project-deleted'])
  })

  it('shares one aggregate initialization across concurrent public session reads', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const loadOrCreate = repository.loadOrCreate.bind(repository)
    let releaseFirstLoad!: () => void
    const firstLoadGate = new Promise<void>((resolve) => {
      releaseFirstLoad = resolve
    })
    let gateFirstLoad = true
    const loadSpy = vi.spyOn(repository, 'loadOrCreate').mockImplementation(async (request) => {
      if (gateFirstLoad) {
        gateFirstLoad = false
        await firstLoadGate
      }
      return loadOrCreate(request)
    })
    const executorFactory = vi.fn(() => ({
      execute: async (request: NotebookExecutionRequest): Promise<NotebookExecutionResult> => ({
        status: 'completed',
        stdout: request.code,
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: []
      }),
      shutdown: async () => ({ reaped: true })
    }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory
    })
    const request = { sessionId: 's', workspaceCwd: root }

    const first = service.state(request)
    const second = service.state(request)

    await vi.waitFor(() => expect(loadSpy).toHaveBeenCalledTimes(1))
    expect(executorFactory).not.toHaveBeenCalled()
    releaseFirstLoad()
    await expect(Promise.all([first, second])).resolves.toHaveLength(2)
    expect(executorFactory).toHaveBeenCalledTimes(1)
  })

  it('remains usable after temporary shutdowns for update and migration gates', async () => {
    const root = await createStorageRoot()
    const executions: string[] = []
    let shutdowns = 0
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions.push(request.code)
          return {
            status: 'completed',
            stdout: request.code,
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => {
          shutdowns += 1
          return { reaped: true }
        }
      })
    })

    for (const code of ['before-gate', 'after-update-gate', 'after-migration-gate']) {
      if (executions.length > 0) await service.shutdownAll()

      const result = await service.execute({
        sessionId: 's',
        workspaceCwd: root,
        code,
        language: 'python'
      })

      expect(result.status).toBe('completed')
    }

    expect(executions).toEqual(['before-gate', 'after-update-gate', 'after-migration-gate'])
    expect(shutdowns).toBe(2)
  })

  it('starts kernel teardown without waiting for startup recovery to settle', async () => {
    const root = await createStorageRoot()
    let releaseRecovery: (() => void) | undefined
    const recoveryDisposal = new Promise<void>((resolve) => {
      releaseRecovery = resolve
    })
    const shutdown = vi.fn(async () => ({ reaped: true }))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: request.code,
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown
      })
    })

    await service.execute({
      sessionId: 's',
      workspaceCwd: root,
      code: 'before-quit',
      language: 'python'
    })
    Object.defineProperty(service, 'recoveryCoordinator', {
      value: { dispose: vi.fn(() => recoveryDisposal) }
    })

    const disposal = service.dispose()
    expect(service.dispose()).toBe(disposal)
    let disposed = false
    void disposal.then(() => {
      disposed = true
    })

    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledTimes(1))
    expect(disposed).toBe(false)
    releaseRecovery?.()
    await expect(disposal).resolves.toEqual({ reaped: true })
  })

  it('closes environment leases before terminal disposal can release queued operations', async () => {
    const root = await createStorageRoot()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root)
    })
    const operationOwner = (
      service as unknown as {
        environmentOperations: {
          runMutation: <T>(environment: string, operation: () => Promise<T>) => Promise<T>
          snapshot: () => { disposed: boolean }
        }
      }
    ).environmentOperations
    let releaseHeld!: () => void
    const held = operationOwner.runMutation(
      'default',
      () =>
        new Promise<void>((resolve) => {
          releaseHeld = resolve
        })
    )
    await vi.waitFor(() => expect(releaseHeld).toBeTypeOf('function'))
    const queued = operationOwner.runMutation('default', async () => undefined)

    const disposal = service.dispose()

    await expect(queued).rejects.toThrow(/disposed/)
    expect(operationOwner.snapshot().disposed).toBe(true)
    releaseHeld()
    await held
    await expect(disposal).resolves.toEqual({ reaped: true })
  })

  it('waits for recovery disposal before propagating a kernel teardown failure', async () => {
    const root = await createStorageRoot()
    let releaseRecovery: (() => void) | undefined
    const recoveryDisposal = new Promise<void>((resolve) => {
      releaseRecovery = resolve
    })
    const shutdownError = new Error('kernel teardown failed')
    const shutdown = vi.fn(async () => Promise.reject(shutdownError))
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: request.code,
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown
      })
    })

    await service.execute({
      sessionId: 's',
      workspaceCwd: root,
      code: 'before-quit',
      language: 'python'
    })
    Object.defineProperty(service, 'recoveryCoordinator', {
      value: { dispose: vi.fn(() => recoveryDisposal) }
    })

    const disposal = service.dispose()
    let disposed = false
    void disposal.then(
      () => {
        disposed = true
      },
      () => {
        disposed = true
      }
    )

    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledTimes(1))
    expect(disposed).toBe(false)
    releaseRecovery?.()
    await expect(disposal).rejects.toBe(shutdownError)
  })

  it('reports kernel and recovery disposal failures together in deterministic order', async () => {
    const root = await createStorageRoot()
    const shutdownError = new Error('kernel teardown failed')
    const recoveryError = new Error('recovery disposal failed')
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => ({
          status: 'completed',
          stdout: request.code,
          stderr: '',
          traceback: '',
          cwdAfter: request.cwd,
          outputs: []
        }),
        shutdown: vi.fn(async () => Promise.reject(shutdownError))
      })
    })
    await service.state({ sessionId: 's', workspaceCwd: root })
    Object.defineProperty(service, 'recoveryCoordinator', {
      value: { dispose: vi.fn(async () => Promise.reject(recoveryError)) }
    })

    const failure = await service.dispose().catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toEqual([shutdownError, recoveryError])
  })

  it('describeRuntimeUsage counts bound sessions by kernel state for the disable warning (WS11)', async () => {
    const root = await createStorageRoot()
    const service = bindingService(root, {
      enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} }
    })
    // s1: bound + ran -> a live-but-idle kernel. s2: bound, never ran -> dormant (no kernel).
    for (const sessionId of ['s1', 's2']) {
      await service.bindRuntime({
        sessionId,
        workspaceCwd: root,
        language: 'python',
        runtimeId: userPyA.envId
      })
    }
    await service.execute({ sessionId: 's1', workspaceCwd: root, code: '1', language: 'python' })

    expect(service.describeRuntimeUsage('python', userPyA.envId)).toEqual({
      running: 0,
      idle: 1,
      dormant: 1
    })
    // A runtime nobody is bound to has no usage.
    expect(service.describeRuntimeUsage('python', userPyB.envId)).toEqual({
      running: 0,
      idle: 0,
      dormant: 0
    })
  })

  it('notifies Project activity consumers after a Kernel lane is removed by shutdown', async () => {
    const root = await createStorageRoot()
    const { service, changedSessions } = lifecycleCallbackHarness(root)
    const request = { projectId: 'project-a', sessionId: 'session-a', workspaceCwd: root }
    await service.execute({ ...request, language: 'python', code: '1' })
    expect(service.getProjectActivity({ projectId: 'project-a' }).kernels).toHaveLength(1)
    changedSessions.length = 0
    await service.shutdown(request)
    expect(service.getProjectActivity({ projectId: 'project-a' }).kernels).toEqual([])
    expect(changedSessions).toEqual(['session-a'])
    // Repeated shutdown of an absent lane must not manufacture additional invalidations.
    await service.shutdown(request)
    expect(changedSessions).toEqual(['session-a'])
  })

  it('reports only live Kernels owned by the requested Project without materializing dormant Sessions', async () => {
    const root = await createStorageRoot()
    const { service } = lifecycleCallbackHarness(root)
    await service.execute({
      projectId: 'project-a',
      sessionId: 'session-a',
      workspaceCwd: root,
      language: 'python',
      code: '1'
    })
    await service.state({
      projectId: 'project-a',
      sessionId: 'dormant-session',
      workspaceCwd: root
    })
    await service.execute({
      projectId: 'project-b',
      sessionId: 'session-b',
      workspaceCwd: root,
      language: 'python',
      code: '2'
    })

    const projectActivity = service.getProjectActivity({ projectId: 'project-a' })

    expect(projectActivity).toEqual({
      kernels: [
        {
          projectId: 'project-a',
          sessionId: 'session-a',
          processKey: 'python:default-python',
          kind: 'python',
          environment: 'default-python',
          status: 'idle',
          lastActivityAt: expect.any(Number)
        }
      ],
      backgroundRuns: []
    })
  })

  it('attaches an active background Run to its Kernel and removes it after completion', async () => {
    const root = await createStorageRoot()
    const executionStarted = createDeferred<void>()
    const releaseExecution = createDeferred<void>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      backgroundExecutionEnabled: true,
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executionStarted.resolve()
          await releaseExecution.promise
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    const receipt = await service.executeBackground({
      projectId: 'project-a',
      sessionId: 'session-a',
      workspaceCwd: root,
      language: 'python',
      code: 'long_running_analysis()\nprint("done")',
      background: true,
      executionInvocationId: 'project-activity-background'
    })
    await executionStarted.promise

    expect(service.getProjectActivity({ projectId: 'project-a' }).backgroundRuns).toEqual([
      {
        projectId: 'project-a',
        sessionId: 'session-a',
        runId: receipt.runId,
        executionType: 'python',
        processKey: 'python:default-python',
        title: 'long_running_analysis()',
        acceptedAt: receipt.acceptedAt
      }
    ])

    releaseExecution.resolve()
    await service.waitForBackgroundRun(receipt.runId)
    expect(service.getProjectActivity({ projectId: 'project-a' }).backgroundRuns).toEqual([])
  })

  it('force-stop disable aborts the running cell and records it cancelled (WS10 force-stop)', async () => {
    const root = await createStorageRoot()
    // A blocking executor: execute() stays pending until terminate() rejects it (a killed kernel).
    let rejectRun: ((error: unknown) => void) | undefined
    let executionCount = 0
    const executionStarted = createDeferred<void>()
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      discoverRuntimes: async (language) => (language === 'python' ? [userPyA, userPyB] : []),
      notebookRuntimeSettings: {
        getSnapshot: async (language) => ({
          language,
          runtimeEnablement: {
            enabled: { [userPyA.envId]: true, [userPyB.envId]: true },
            installAuthorized: {}
          },
          manualInterpreters: [],
          packageMirror: {}
        })
      },
      executorFactory: () => ({
        execute: () => {
          executionCount += 1
          if (executionCount > 1) return Promise.reject(new Error('ordinary kernel failure'))
          return new Promise<NotebookExecutionResult>((_resolve, reject) => {
            rejectRun = reject
            executionStarted.resolve()
          })
        },
        shutdown: async () => ({ reaped: true }),
        terminate: async () => {
          rejectRun?.(new Error('kernel killed'))
          rejectRun = undefined
        }
      })
    })
    await service.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })
    const runPromise = service.execute({
      sessionId: 's',
      workspaceCwd: root,
      code: 'long()',
      language: 'python'
    })
    // Wait until the cell is genuinely in flight (the executor was invoked).
    await Promise.race([
      executionStarted.promise,
      runPromise.then(() => {
        throw new Error('run settled before executor admission')
      })
    ])

    // Force-stop: abort the running cell now. The killed run is recorded 'cancelled', not 'failed'.
    await service.revokeRuntime('python', userPyA.envId, { force: true })
    const summary = await runPromise
    expect(summary.status).toBe('cancelled')

    // The force-stop marker is one-shot even though external runtimes share the default-python key.
    // A later ordinary executor rejection must not inherit the earlier cancellation classification.
    await service.switchRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyB.envId
    })
    const laterSummary = await service.execute({
      sessionId: 's',
      workspaceCwd: root,
      code: 'fail_later()',
      language: 'python'
    })
    expect(laterSummary).toMatchObject({
      status: 'failed',
      text: { traceback: 'ordinary kernel failure' }
    })
  })

  it('managed reinstall aborts an executing default-runtime cell before prefix mutation', async () => {
    const root = await createStorageRoot()
    const executionStarted = createDeferred<void>()
    let resolveRun: ((result: NotebookExecutionResult) => void) | undefined
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      discoverRuntimes: async (language) => (language === 'python' ? [managedPy] : []),
      notebookRuntimeSettings: {
        getSnapshot: async (language) => ({
          language,
          runtimeEnablement: { enabled: {}, installAuthorized: {} },
          manualInterpreters: [],
          packageMirror: {}
        })
      },
      executorFactory: () => ({
        execute: () =>
          new Promise<NotebookExecutionResult>((resolve) => {
            resolveRun = resolve
            executionStarted.resolve()
          }),
        shutdown: async () => ({ reaped: true }),
        terminate: async () => {
          // The real NotebookKernelExecutor catches its rejected pending request and resolves execute()
          // with a failed result. Reinstall still owns the terminal classification and records cancelled.
          resolveRun?.({
            status: 'failed',
            kernelDispatched: true,
            stdout: '',
            stderr: 'kernel killed for reinstall',
            traceback: 'kernel killed for reinstall',
            cwdAfter: root,
            outputs: []
          })
          resolveRun = undefined
        }
      })
    })
    const run = service.execute({
      sessionId: 's',
      workspaceCwd: root,
      code: 'long_running()',
      language: 'python'
    })
    await executionStarted.promise

    await service.prepareRuntimeRepair('python', { kind: 'runtime', runtimeId: managedPy.envId })

    await expect(run).resolves.toMatchObject({ status: 'cancelled' })
    expect(isRepairRequired(getRuntimeRoot(root), DEFAULT_PY_ENV)).toBe(true)
  })

  it('persists a binding and restores it active on a fresh service (WS1-rest/WS12 boot revalidation)', async () => {
    const root = await createStorageRoot()
    const enablement = { enabled: { [userPyA.envId]: true }, installAuthorized: {} }
    // Service A binds an external runtime -> persisted to run.json.
    const serviceA = bindingService(root, { enablement })
    await serviceA.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })

    // A FRESH service over the same root (app restart) reloads + revalidates the persisted binding.
    const serviceB = bindingService(root, { enablement })
    const state = await serviceB.state({ sessionId: 's', workspaceCwd: root })
    expect(state.runtimeBindings.python?.runtimeId).toBe(userPyA.envId)
    expect(state.runtimeBindings.python?.status).toBe('active')
  })

  it('reloads a persisted binding as unavailable when its runtime is now disabled (no silent fallback)', async () => {
    const root = await createStorageRoot()
    // Bind while enabled...
    const serviceA = bindingService(root, {
      enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} }
    })
    await serviceA.bindRuntime({
      sessionId: 's',
      workspaceCwd: root,
      language: 'python',
      runtimeId: userPyA.envId
    })

    // ...then a fresh service where the runtime is DISABLED (still detected, gate off) -> unavailable.
    const serviceB = bindingService(root, {
      enablement: { enabled: {}, installAuthorized: {} }
    })
    const state = await serviceB.state({ sessionId: 's', workspaceCwd: root })
    expect(state.runtimeBindings.python?.runtimeId).toBe(userPyA.envId)
    expect(state.runtimeBindings.python?.status).toBe('unavailable')
    expect(state.runtimeBindings.python?.reason).toBe('disabled')
  })

  it('migrates persisted Windows legacy default bindings to the current managed prefixes', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const sessionId = 'legacy-defaults'
    const lane = createRootNotebookLane('default-project', sessionId, `root-frame-${sessionId}`)
    const runtimeRoot = getRuntimeRoot(root)
    const legacyPython = win32.join(runtimeRoot, 'envs', DEFAULT_PY_ENV.toUpperCase(), 'PYTHON.EXE')
    const legacyR = win32.join(
      runtimeRoot,
      'envs',
      DEFAULT_R_ENV.toUpperCase(),
      'lib',
      'r',
      'BIN',
      'r.exe'
    )
    const currentPython = win32.join(runtimeRoot, 'envs', '.p', 'python.exe')
    const currentR = win32.join(runtimeRoot, 'envs', '.r', 'Lib', 'R', 'bin', 'R.exe')

    await repository.loadOrCreate({
      projectId: 'default-project',
      sessionId,
      workspaceCwd: root,
      lane
    })
    await repository.setRuntimeBindings(
      'default-project',
      sessionId,
      {
        python: {
          language: 'python',
          runtimeId: legacyPython,
          source: 'managed',
          provenance: 'app-managed',
          interpreterPath: legacyPython,
          label: 'Python (managed)',
          status: 'active'
        },
        r: {
          language: 'r',
          runtimeId: legacyR,
          source: 'managed',
          provenance: 'app-managed',
          interpreterPath: legacyR,
          label: 'R (managed)',
          status: 'active'
        }
      },
      lane
    )

    const service = bindingService(root, {
      platform: 'win32',
      repository,
      discovered: [
        {
          language: 'python',
          provenance: 'app-managed',
          envId: currentPython,
          interpreterPath: currentPython,
          label: 'Python (managed)',
          version: '3.12.4',
          runnable: true,
          condaEnv: DEFAULT_PY_ENV
        },
        {
          language: 'r',
          provenance: 'app-managed',
          envId: currentR,
          interpreterPath: currentR,
          label: 'R (managed)',
          version: '4.4.1',
          runnable: true,
          condaEnv: DEFAULT_R_ENV
        }
      ]
    })

    const state = await service.state({ sessionId, workspaceCwd: root })
    expect(state.runtimeBindings.python?.runtimeId).toBe(currentPython)
    expect(state.runtimeBindings.r?.runtimeId).toBe(currentR)

    const persisted = await repository.loadOrCreate({
      projectId: 'default-project',
      sessionId,
      workspaceCwd: root,
      lane
    })
    expect(persisted.runtimeBindings?.python?.runtimeId).toBe(currentPython)
    expect(persisted.runtimeBindings?.r?.runtimeId).toBe(currentR)
  })

  const relocationBindingCases: Array<{
    scenario: string
    platform: NodeJS.Platform
    environment: string
    provenance: 'app-managed' | 'agent-created'
    previous: string
    current: string
    status?: 'active' | 'unavailable'
    reason?: 'disabled' | 'repair-required'
    previousEnabled?: boolean
  }> = [
    {
      scenario: 'linux-default',
      platform: 'linux' as const,
      environment: DEFAULT_PY_ENV,
      provenance: 'app-managed' as const,
      previous: posix.join(
        '/mnt/old/OpenScience',
        'runtime',
        'envs',
        DEFAULT_PY_ENV,
        'bin',
        'python'
      ),
      current: posix.join(
        '/mnt/new/OpenScience',
        'runtime',
        'envs',
        DEFAULT_PY_ENV,
        'bin',
        'python'
      )
    },
    {
      scenario: 'darwin-default',
      platform: 'darwin' as const,
      environment: DEFAULT_PY_ENV,
      provenance: 'app-managed' as const,
      previous: posix.join(
        '/Volumes/Old/OpenScience',
        'runtime',
        'envs',
        DEFAULT_PY_ENV,
        'bin',
        'python'
      ),
      current: posix.join(
        '/Volumes/New/OpenScience',
        'runtime',
        'envs',
        DEFAULT_PY_ENV,
        'bin',
        'python'
      )
    },
    {
      scenario: 'windows-default',
      platform: 'win32' as const,
      environment: DEFAULT_PY_ENV,
      provenance: 'app-managed' as const,
      previous: win32.join('D:\\Old\\OpenScience', 'runtime', 'envs', '.p', 'python.exe'),
      current: win32.join('E:\\New\\OpenScience', 'runtime', 'envs', '.p', 'python.exe')
    },
    {
      scenario: 'windows-legacy-default',
      platform: 'win32' as const,
      environment: DEFAULT_PY_ENV,
      provenance: 'app-managed' as const,
      previous: 'd:\\OLD\\OPENSCIENCE\\runtime\\envs\\DEFAULT-PYTHON\\PYTHON.EXE',
      current: win32.join('E:\\New\\OpenScience', 'runtime', 'envs', '.p', 'python.exe')
    },
    {
      scenario: 'linux-named',
      platform: 'linux' as const,
      environment: 'analysis',
      provenance: 'agent-created' as const,
      previous: posix.join('/mnt/old/OpenScience', 'runtime', 'envs', 'analysis', 'bin', 'python'),
      current: posix.join('/mnt/new/OpenScience', 'runtime', 'envs', 'analysis', 'bin', 'python')
    },
    {
      scenario: 'windows-named',
      platform: 'win32' as const,
      environment: 'analysis',
      provenance: 'agent-created' as const,
      previous: win32.join('D:\\Old\\OpenScience', 'runtime', 'envs', 'analysis', 'python.exe'),
      current: win32.join('E:\\New\\OpenScience', 'runtime', 'envs', 'analysis', 'python.exe')
    },
    {
      scenario: 'linux-disabled-default',
      platform: 'linux',
      environment: DEFAULT_PY_ENV,
      provenance: 'app-managed',
      previous: posix.join(
        '/mnt/old/OpenScience',
        'runtime',
        'envs',
        DEFAULT_PY_ENV,
        'bin',
        'python'
      ),
      current: posix.join(
        '/mnt/new/OpenScience',
        'runtime',
        'envs',
        DEFAULT_PY_ENV,
        'bin',
        'python'
      ),
      status: 'unavailable',
      reason: 'disabled',
      previousEnabled: false
    },
    {
      scenario: 'windows-repair-required-default',
      platform: 'win32',
      environment: DEFAULT_PY_ENV,
      provenance: 'app-managed',
      previous: win32.join('D:\\Old\\OpenScience', 'runtime', 'envs', '.p', 'python.exe'),
      current: win32.join('E:\\New\\OpenScience', 'runtime', 'envs', '.p', 'python.exe'),
      status: 'unavailable',
      reason: 'repair-required'
    }
  ]

  it.each(relocationBindingCases)(
    'migrates a persisted $scenario managed binding after data-root relocation',
    async ({
      platform,
      previous,
      current,
      environment,
      provenance,
      status = 'active',
      reason,
      previousEnabled
    }) => {
      const root = await createStorageRoot()
      const repository = new NotebookRunRepository(root)
      const sessionId = `relocated-${platform}-${environment}`
      const lane = createRootNotebookLane('default-project', sessionId, `root-frame-${sessionId}`)
      const enablement: RuntimeEnablement = {
        enabled: previousEnabled === undefined ? {} : { [previous]: previousEnabled },
        installAuthorized: {}
      }

      await repository.loadOrCreate({
        projectId: 'default-project',
        sessionId,
        workspaceCwd: root,
        lane
      })
      await repository.setRuntimeBindings(
        'default-project',
        sessionId,
        {
          python: {
            language: 'python',
            runtimeId: previous,
            source: 'managed',
            provenance,
            interpreterPath: previous,
            label: 'Python (managed)',
            status,
            ...(reason ? { reason } : {})
          }
        },
        lane
      )
      if (reason === 'repair-required') {
        addRepairRequired(
          getRuntimeRoot(root),
          managedRepairRegistryKey(environment, 'python'),
          'interrupted-install'
        )
      }

      const service = bindingService(root, {
        platform,
        repository,
        enablement,
        discovered: [
          {
            language: 'python',
            provenance,
            envId: current,
            interpreterPath: current,
            label: 'Python (managed)',
            version: '3.12.4',
            runnable: true,
            condaEnv: environment
          }
        ]
      })

      const state = await service.state({ sessionId, workspaceCwd: root })
      expect(state.runtimeBindings.python).toMatchObject({
        runtimeId: current,
        interpreterPath: current,
        status
      })
      expect(state.runtimeBindings.python?.reason).toBe(reason)
      if (previousEnabled === false) expect(enablement.enabled[current]).toBe(false)

      const persisted = await repository.loadOrCreate({
        projectId: 'default-project',
        sessionId,
        workspaceCwd: root,
        lane
      })
      expect(persisted.runtimeBindings?.python?.runtimeId).toBe(current)

      const reloaded = bindingService(root, {
        platform,
        repository,
        enablement,
        discovered: [
          {
            language: 'python',
            provenance,
            envId: current,
            interpreterPath: current,
            label: 'Python (managed)',
            version: '3.12.4',
            runnable: true,
            condaEnv: environment
          }
        ]
      })
      const reloadedState = await reloaded.state({ sessionId, workspaceCwd: root })
      expect(reloadedState.runtimeBindings.python).toMatchObject({ runtimeId: current, status })
      expect(reloadedState.runtimeBindings.python?.reason).toBe(reason)
    }
  )

  it('waits for startup environment restoration before migrating a relocated binding', async () => {
    const root = await createStorageRoot()
    const repository = new NotebookRunRepository(root)
    const sessionId = 'relocated-startup-race'
    const lane = createRootNotebookLane('default-project', sessionId, `root-frame-${sessionId}`)
    const previous = posix.join(
      '/mnt/old/OpenScience',
      'runtime',
      'envs',
      'analysis',
      'bin',
      'python'
    )
    const current = posix.join(
      '/mnt/new/OpenScience',
      'runtime',
      'envs',
      'analysis',
      'bin',
      'python'
    )
    let finishStartup!: () => void
    const startup = new Promise<void>((resolve) => {
      finishStartup = resolve
    })
    let restorationComplete = false
    const discoverRuntimes = vi.fn(async (language: 'python' | 'r') =>
      restorationComplete && language === 'python'
        ? [
            {
              language: 'python' as const,
              provenance: 'agent-created' as const,
              envId: current,
              interpreterPath: current,
              label: 'analysis',
              version: '3.12.4',
              runnable: true,
              condaEnv: 'analysis'
            }
          ]
        : []
    )

    await repository.loadOrCreate({
      projectId: 'default-project',
      sessionId,
      workspaceCwd: root,
      lane
    })
    await repository.setRuntimeBindings(
      'default-project',
      sessionId,
      {
        python: {
          language: 'python',
          runtimeId: previous,
          source: 'managed',
          provenance: 'agent-created',
          interpreterPath: previous,
          label: 'analysis',
          status: 'active'
        }
      },
      lane
    )

    const service = bindingService(root, {
      platform: 'linux',
      repository,
      discoverRuntimes
    })
    service.setEnvironmentStartupBarrier(startup)

    const statePromise = service.state({ sessionId, workspaceCwd: root })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(discoverRuntimes).not.toHaveBeenCalled()

    restorationComplete = true
    finishStartup()

    await expect(statePromise).resolves.toMatchObject({
      runtimeBindings: {
        python: {
          runtimeId: current,
          interpreterPath: current,
          status: 'active'
        }
      }
    })
    await expect(
      repository.loadOrCreate({
        projectId: 'default-project',
        sessionId,
        workspaceCwd: root,
        lane
      })
    ).resolves.toMatchObject({
      runtimeBindings: {
        python: {
          runtimeId: current,
          interpreterPath: current,
          status: 'active'
        }
      }
    })
  })

  // WS9: certify the disable/binding lifecycle across the scenarios from the disable-binding spec.
  describe('disable lifecycle certification (WS9)', () => {
    it('dormant session: revoking a runtime with no live kernel marks it unavailable + rejects', async () => {
      const root = await createStorageRoot()
      const terminations: string[] = []
      const service = bindingService(root, {
        enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} },
        terminations
      })
      // Bind but NEVER run -> the session is "dormant" (no live kernel).
      await service.bindRuntime({
        sessionId: 's',
        workspaceCwd: root,
        language: 'python',
        runtimeId: userPyA.envId
      })

      // revokeRuntime marks the in-memory binding unavailable synchronously (before the background
      // drain), so no live kernel + no shutdown needed to observe it.
      await service.revokeRuntime('python', userPyA.envId)

      const state = await service.state({ sessionId: 's', workspaceCwd: root })
      expect(state.runtimeBindings.python?.status).toBe('unavailable')
      const run = await service.execute({
        sessionId: 's',
        workspaceCwd: root,
        code: '1',
        language: 'python'
      })
      expect(run.status).toBe('failed')
      expect(run.text.traceback).toContain('RUNTIME_BINDING_UNAVAILABLE')
    })

    it('disable-then-resume: after a revoke, switching to an enabled runtime restores execution', async () => {
      const root = await createStorageRoot()
      const executions: NotebookExecutionRequest[] = []
      const service = bindingService(root, {
        enablement: { enabled: { [userPyA.envId]: true }, installAuthorized: {} },
        executions
      })
      await service.bindRuntime({
        sessionId: 's',
        workspaceCwd: root,
        language: 'python',
        runtimeId: userPyA.envId
      })
      await service.revokeRuntime('python', userPyA.envId)
      // Rejected while unavailable...
      const rejected = await service.execute({
        sessionId: 's',
        workspaceCwd: root,
        code: '1',
        language: 'python'
      })
      expect(rejected.status).toBe('failed')

      // ...the agent recovers by switching to the (enabled) app-managed default.
      await service.switchRuntime({
        sessionId: 's',
        workspaceCwd: root,
        language: 'python',
        runtimeId: managedPy.envId
      })
      const resumed = await service.execute({
        sessionId: 's',
        workspaceCwd: root,
        code: '2',
        language: 'python'
      })
      expect(resumed.status).toBe('completed')
      // Managed binding runs via the managed path (no external interpreter override).
      expect(executions.at(-1)?.resolvedInterpreter).toBeUndefined()
    })

    it('A->B->A: switching back to a previously-bound runtime rebinds it', async () => {
      const root = await createStorageRoot()
      const terminations: string[] = []
      const service = bindingService(root, {
        enablement: {
          enabled: { [userPyA.envId]: true, [userPyB.envId]: true },
          installAuthorized: {}
        },
        terminations
      })
      const bind = (runtimeId: string): Promise<unknown> =>
        service.bindRuntime({ sessionId: 's', workspaceCwd: root, language: 'python', runtimeId })
      const to = (runtimeId: string): Promise<unknown> =>
        service.switchRuntime({ sessionId: 's', workspaceCwd: root, language: 'python', runtimeId })

      await bind(userPyA.envId)
      await to(userPyB.envId)
      const back = await service.switchRuntime({
        sessionId: 's',
        workspaceCwd: root,
        language: 'python',
        runtimeId: userPyA.envId
      })
      expect(back.bindings.python?.runtimeId).toBe(userPyA.envId)
      // Each switch physically tore down the outgoing kernel.
      expect(terminations.length).toBeGreaterThanOrEqual(2)
    })
  })

  it('leaves the managed-default path unchanged when no runtime is bound', async () => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const provisionPython = vi.fn(async () => undefined)
    const service = bindingService(root, { executions })
    service.setDefaultEnvProvisioner({ provisionPython, provisionR: async () => undefined })

    await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'python' })
    // No binding -> managed default: no resolved interpreter override, and the default env is built.
    expect(executions[0].resolvedInterpreter).toBeUndefined()
    expect(provisionPython).toHaveBeenCalledTimes(1)
  })

  it('remove-guard: only agent-created envs are removable (app-managed refused)', async () => {
    const root = await createStorageRoot()
    const removed: string[] = []
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      environmentManager: {
        createNamedEnvironment: async (name, language) => ({
          name,
          language,
          ready: true,
          isDefault: false
        }),
        listEnvironments: () => [],
        removeEnvironment: (name) => {
          removed.push(name)
          return []
        }
      }
    })

    // Versioned defaults share the same reserved-name guard on creation and removal.
    await expect(
      service.manageEnvironments({ action: 'remove', name: 'default-python-3.13' })
    ).rejects.toThrow(/reserved environment name/)
    expect(removed).toEqual([])

    // An agent-created env is removable.
    await service.manageEnvironments({ action: 'remove', name: 'my-analysis' })
    expect(removed).toEqual(['my-analysis'])
  })

  // End-to-end constructor wiring of NotebookRuntimeSettings: a Settings-added interpreter is folded
  // into the service's default discovery (NOT an injected discoverRuntimes), so it becomes
  // discoverable, enable-able, and bindable — and survives a restart (a fresh service with the same
  // capability still resolves it active, not 'missing'). Uses a real executable interpreter so the
  // version probe + runnability classification run for real. POSIX-only:
  // it relies on a chmod-executable shell shim, which Windows can't run as `<path> --version`.
  it.skipIf(process.platform === 'win32')(
    'discovers, binds, and (across a restart) keeps a constructor-injected manual interpreter',
    async () => {
      // Keep real probing and binding, but bound candidate enumeration to this fixture. Host PATH
      // and conda inventory are covered in environment-discovery.test.ts, not constructor wiring.
      const root = await createStorageRoot()

      // A real, runnable Python shim OUTSIDE runtime/envs (so discovery classifies it 'user-own'): it
      // answers `--version` with a Python-3 string, which is exactly what the default probe validates.
      const manualDir = await mkdtemp(join(tmpdir(), 'open-science-manual-interp-'))
      const shim = join(manualDir, 'python3')
      await writeFile(shim, '#!/bin/sh\necho "Python 3.12.7"\n')
      await chmod(shim, 0o755)
      // Key everything by the canonical path — discovery's realpath-dedup makes envId the real path.
      const manualPath = await realpath(shim)

      // A host interpreter must not leak into this constructor-wiring test.
      const hostBin = join(root, 'host-bin')
      await mkdir(hostBin)
      const hostInterpreter = join(hostBin, 'python3')
      await writeFile(
        hostInterpreter,
        '#!/bin/sh\necho probed > "$0.probed"\necho "Python 3.11.9"\n'
      )
      await chmod(hostInterpreter, 0o755)
      vi.stubEnv('PATH', `${hostBin}${delimiter}${process.env.PATH ?? ''}`)

      let manualResolverCalls = 0
      const resolver = async (language: 'python' | 'r'): Promise<string[]> => {
        manualResolverCalls += 1
        return language === 'python' ? [manualPath] : []
      }
      // A user-own interpreter defaults OFF, so it must be explicitly enabled (as toggling it on in
      // Settings would) before it is bindable — keyed by the same envId discovery computes.
      const enablement: RuntimeEnablement = {
        enabled: { [manualPath]: true },
        installAuthorized: {}
      }
      const executions: NotebookExecutionRequest[] = []
      const makeService = (): NotebookRuntimeService => {
        // NO discoverRuntimes injected: the REAL default discovery runs and must consult the manual
        // resolver — the wiring under test. Enablement is wired so the user-own env can be enabled.
        const service = new NotebookRuntimeService({
          memoryPolicy: healthyNotebookMemoryPolicy(),
          configRoot: root,
          dataRoot: root,
          projectId: 'default-project',
          repository: new NotebookRunRepository(root),
          notebookRuntimeSettings: {
            getSnapshot: async (language) => ({
              language,
              runtimeEnablement: enablement,
              manualInterpreters: await resolver(language),
              packageMirror: {}
            })
          },
          executorFactory: () => ({
            execute: async (request): Promise<NotebookExecutionResult> => {
              executions.push(request)
              return {
                status: 'completed',
                stdout: '',
                stderr: '',
                traceback: '',
                cwdAfter: request.cwd,
                outputs: []
              }
            },
            shutdown: async () => ({ reaped: true }),
            terminate: async () => undefined
          })
        })
        return service
      }

      const realDiscoveryDeps = environmentDiscovery.defaultDiscoveryDeps
      const discovery = vi
        .spyOn(environmentDiscovery, 'defaultDiscoveryDeps')
        .mockImplementation((runtimeRoot, manualPaths, runtimeDeps) => ({
          ...realDiscoveryDeps(runtimeRoot, manualPaths, runtimeDeps),
          candidatePaths: async (language) => manualPaths?.(language) ?? []
        }))
      try {
        const service = makeService()

        // 1) The manual interpreter surfaces through the agent-facing list (real discovery folded it in).
        const listed = await service.listRuntimes({ sessionId: 's', workspaceCwd: root })
        expect(existsSync(`${hostInterpreter}.probed`)).toBe(false)
        const manualListing = listed.runtimes.find((r) => r.runtimeId === manualPath)
        expect(manualResolverCalls).toBeGreaterThan(0) // proves the resolver was consulted by discovery
        expect(manualListing).toBeDefined()
        expect(manualListing?.provenance).toBe('user-own')
        expect(manualListing?.runnable).toBe(true)
        expect(manualListing?.version).toMatch(/^3\.12\.7/)

        // 2) It is bindable, and a subsequent state/execute reflects the binding + threads the interpreter.
        const bound = await service.bindRuntime({
          sessionId: 's',
          workspaceCwd: root,
          language: 'python',
          runtimeId: manualPath
        })
        if (!('bound' in bound)) throw new Error(bound.error)
        expect(bound.bound.source).toBe('external')
        expect(bound.bound.runtimeId).toBe(manualPath)

        const state = await service.state({ sessionId: 's', workspaceCwd: root })
        expect(state.runtimeBindings.python?.runtimeId).toBe(manualPath)
        expect(state.runtimeBindings.python?.status ?? 'active').toBe('active')

        await service.execute({ sessionId: 's', workspaceCwd: root, code: '1', language: 'python' })
        expect(executions.at(-1)?.resolvedInterpreter?.command).toBe(manualPath)

        // 3) Restart: a FRESH service instance (same manual resolver + same on-disk repository) must still
        // discover the interpreter and rehydrate the persisted binding as ACTIVE — never 'missing'.
        const afterRestart = makeService()
        const restartState = await afterRestart.state({ sessionId: 's', workspaceCwd: root })
        expect(restartState.runtimeBindings.python?.runtimeId).toBe(manualPath)
        expect(restartState.runtimeBindings.python?.status ?? 'active').toBe('active')
        expect(restartState.runtimeBindings.python?.reason).toBeUndefined()

        const relisted = await afterRestart.listRuntimes({ sessionId: 's', workspaceCwd: root })
        expect(relisted.runtimes.some((r) => r.runtimeId === manualPath)).toBe(true)

        expect(existsSync(`${hostInterpreter}.probed`)).toBe(false)
      } finally {
        discovery.mockRestore()
        await rm(manualDir, { recursive: true, force: true })
      }
    },
    60_000
  )
})

it('retries Notebook lifecycle recovery after a transient repository failure', async () => {
  const root = await createStorageRoot()
  const repository = new NotebookRunRepository(root)
  const recover = vi
    .spyOn(repository, 'recoverAllRunLifecycles')
    .mockRejectedValueOnce(new Error('transient EIO'))
    .mockResolvedValue([])
  const service = new NotebookRuntimeService({
    memoryPolicy: healthyNotebookMemoryPolicy(),
    dataRoot: root,
    repository,
    projectId: 'recovery-project',
    configRoot: root
  })
  try {
    await expect(service.recoverInterruptedOperations()).rejects.toThrow('transient EIO')
    await expect(service.recoverInterruptedOperations()).resolves.toBeUndefined()
    await expect(service.ensureRecovered()).resolves.toBeUndefined()
    expect(recover).toHaveBeenCalledTimes(2)
  } finally {
    await service.dispose()
  }
})

it('does not let an unverified R receipt in one lane block a new REPL lane', async () => {
  const root = await createStorageRoot()
  const ledger = join(getRuntimeRoot(root), 'kernel-processes')
  const oldLaneKey = '["project-a","old-session","root",null,null]'
  const oldProcessKey = 'r:default-r'
  const receiptPrefix = createHash('sha256').update(`${oldLaneKey}\0${oldProcessKey}`).digest('hex')
  await mkdir(ledger, { recursive: true })
  await writeFile(
    join(ledger, `${receiptPrefix}.old-receipt.json`),
    `${JSON.stringify({
      version: 1,
      receiptId: 'old-receipt',
      ownerInstanceId: 'old-app',
      ownerToken: 'old-owner',
      platform: process.platform,
      spawnedAt: Date.now(),
      laneKey: oldLaneKey,
      processKey: oldProcessKey,
      kernelEpochId: 'old-r-epoch'
    })}\n`
  )
  const service = new NotebookRuntimeService({
    memoryPolicy: healthyNotebookMemoryPolicy(),
    configRoot: root,
    dataRoot: root,
    projectId: 'project-a',
    repository: new NotebookRunRepository(root),
    executorFactory: () => ({
      execute: async (request): Promise<NotebookExecutionResult> => ({
        status: 'completed',
        stdout: request.code,
        stderr: '',
        traceback: '',
        cwdAfter: request.cwd,
        outputs: []
      }),
      shutdown: async () => ({ reaped: true })
    })
  })

  try {
    await expect(service.recoverInterruptedOperations()).resolves.toBeUndefined()
    await expect(
      service.executeControl({
        projectId: 'project-a',
        sessionId: 'new-session',
        workspaceCwd: root,
        code: 'repl-isolated'
      })
    ).resolves.toMatchObject({ status: 'completed', stdout: 'repl-isolated' })
  } finally {
    await service.dispose()
  }
})

it('keeps a failed recovery round joined until its other owners finish', async () => {
  const root = await createStorageRoot()
  const runtimeRoot = getRuntimeRoot(root)
  const journal = RuntimeOperationJournal.forPath(operationJournalPath(runtimeRoot))
  await journal.begin({
    operationId: 'slow-recovery',
    kind: 'install',
    runtimeId: 'analysis',
    phase: 'install-python',
    startedAt: 100,
    targetPath: envPrefix(runtimeRoot, 'analysis')
  })
  const repository = new NotebookRunRepository(root)
  const recover = vi
    .spyOn(repository, 'recoverAllRunLifecycles')
    .mockRejectedValueOnce(new Error('transient EIO'))
    .mockResolvedValue([])
  const originalComplete = journal.complete.bind(journal)
  const entered = createDeferred<void>()
  const release = createDeferred<void>()
  const complete = vi.spyOn(journal, 'complete').mockImplementationOnce(async (id) => {
    entered.resolve()
    await release.promise
    await originalComplete(id)
  })
  const service = new NotebookRuntimeService({
    memoryPolicy: healthyNotebookMemoryPolicy(),
    configRoot: root,
    dataRoot: root,
    repository,
    projectId: 'recovery-project'
  })
  let settled = false
  const first = service.recoverInterruptedOperations().catch((error: unknown) => {
    settled = true
    return error
  })
  try {
    await entered.promise
    expect.soft(settled).toBe(false)
    const joined = service.recoverInterruptedOperations().catch((error: unknown) => error)
    expect(recover).toHaveBeenCalledTimes(1)
    release.resolve()
    expect(await first).toMatchObject({ message: 'transient EIO' })
    expect(await joined).toMatchObject({ message: 'transient EIO' })
    await expect(
      Promise.all([service.ensureRecovered(), service.ensureRecovered()])
    ).resolves.toEqual([undefined, undefined])
    expect(recover).toHaveBeenCalledTimes(2)
    await service.ensureRecovered()
    expect(recover).toHaveBeenCalledTimes(2)
  } finally {
    release.resolve()
    await first
    await service.dispose()
    recover.mockRestore()
    complete.mockRestore()
  }
})

it.each(['python', 'r'] as const)(
  'AUDIT: queued %s execution rotates epoch after the preceding kernel crashes',
  async (language) => {
    const root = await createStorageRoot()
    const gate = createDeferred<void>()
    const entered = createDeferred<void>()
    let calls = 0
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: (_sessionId, lifecycle) => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          calls += 1
          if (calls === 1) {
            entered.resolve()
            await gate.promise
            await lifecycle.onTerminated(
              language,
              language === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV
            )
            return {
              status: 'failed',
              stdout: '',
              stderr: 'kernel crashed',
              traceback: '',
              cwdAfter: request.cwd,
              outputs: []
            }
          }
          return {
            status: 'completed',
            stdout: 'fresh kernel',
            stderr: '',
            traceback: '',
            cwdAfter: request.cwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    try {
      const request = {
        sessionId: 'audit-epoch',
        language,
        workspaceCwd: root,
        background: true as const
      }
      const first = await service.executeBackground({ ...request, code: 'first' })
      await entered.promise
      const second = await service.executeBackground({ ...request, code: 'second' })
      gate.resolve()
      await Promise.all([
        service.waitForBackgroundRun(first.runId),
        service.waitForBackgroundRun(second.runId)
      ])
      const state = await service.state(request)
      const a = state.runs.find((run) => run.runId === first.runId)!
      const b = state.runs.find((run) => run.runId === second.runId)!
      expect(a.status).toBe('failed')
      expect(a.kernelEpochId).toBeTruthy()
      expect(b.status).toBe('completed')
      expect(b.kernelEpochId).toBeTruthy()
      expect.soft(b.kernelEpochId).not.toBe(a.kernelEpochId)
      expect.soft(state.environments).toContainEqual(
        expect.objectContaining({
          processKey: `${language}:${language === 'r' ? DEFAULT_R_ENV : DEFAULT_PY_ENV}`,
          status: 'idle'
        })
      )
      if (language === 'python') expect.soft(state.kernelStatus).toBe('idle')
    } finally {
      gate.resolve()
      await service.shutdownAll()
    }
  }
)

it.each(['python', 'r'] as const)(
  'AUDIT: queued %s execution records cwd at actual dispatch after preceding chdir',
  async (language) => {
    const root = await createStorageRoot()
    const executions: NotebookExecutionRequest[] = []
    const nextCwd = join(root, 'analysis')
    await mkdir(nextCwd)
    const gate = createDeferred<void>()
    const entered = createDeferred<void>()
    let calls = 0
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async (request): Promise<NotebookExecutionResult> => {
          executions.push(request)
          if (++calls === 1) {
            entered.resolve()
            await gate.promise
          }
          return {
            status: 'completed',
            stdout: '',
            stderr: '',
            traceback: '',
            cwdAfter: nextCwd,
            outputs: []
          }
        },
        shutdown: async () => ({ reaped: true })
      })
    })
    try {
      const request = {
        sessionId: 'audit-cwd',
        language,
        workspaceCwd: root,
        background: true as const
      }
      const first = await service.executeBackground({
        ...request,
        code:
          language === 'python'
            ? 'import os; os.chdir(' + JSON.stringify(nextCwd) + ')'
            : 'setwd(' + JSON.stringify(nextCwd) + ')'
      })
      await entered.promise
      const second = await service.executeBackground({
        ...request,
        code:
          language === 'python'
            ? 'open("result.csv", "w").write("ok")'
            : 'writeLines("ok", "result.csv")'
      })
      gate.resolve()
      await Promise.all([
        service.waitForBackgroundRun(first.runId),
        service.waitForBackgroundRun(second.runId)
      ])
      const state = await service.state(request)
      expect(state.runs.find((run) => run.runId === first.runId)?.cwdAfter).toBe(nextCwd)
      expect(state.runs.find((run) => run.runId === second.runId)?.status).toBe('completed')
      expect.soft(executions[1]?.cwd).toBe(nextCwd)
      expect.soft(state.runs.find((run) => run.runId === second.runId)?.cwdBefore).toBe(nextCwd)
    } finally {
      gate.resolve()
      await service.shutdownAll()
    }
  }
)

it('AUDIT: removal cannot overtake a managed binding whose durable commit is in flight', async () => {
  const root = await createStorageRoot()
  const repository = new NotebookRunRepository(root)
  const commitEntered = createDeferred<void>()
  const finishCommit = createDeferred<void>()
  const removalRequested = createDeferred<void>()
  const runtimeId = pythonBin(envPrefix(getRuntimeRoot(root), 'analysis'))
  const removeEnvironment = vi.fn()
  const service = new NotebookRuntimeService({
    memoryPolicy: healthyNotebookMemoryPolicy(),
    configRoot: root,
    dataRoot: root,
    projectId: 'default-project',
    repository,
    discoverRuntimes: async (language) =>
      language === 'python'
        ? [
            {
              language,
              provenance: 'agent-created',
              envId: runtimeId,
              interpreterPath: runtimeId,
              label: 'analysis',
              condaEnv: 'analysis',
              runnable: true
            }
          ]
        : [],
    environmentManager: {
      createNamedEnvironment: async (name, language) => ({
        name,
        language,
        ready: true,
        isDefault: false
      }),
      listEnvironments: () => [],
      removeEnvironment
    },
    executorFactory: () => ({
      execute: async () => {
        throw new Error('unexpected execution')
      },
      shutdown: async () => ({ reaped: true })
    })
  })
  const request = { sessionId: 'binding-removal', workspaceCwd: root }
  await service.state(request)
  const persist = repository.setRuntimeBindings.bind(repository)
  const commit = vi
    .spyOn(repository, 'setRuntimeBindings')
    .mockImplementationOnce(async (...args) => {
      commitEntered.resolve()
      await finishCommit.promise
      return persist(...args)
    })
  const acquire = EnvironmentLeaseManager.prototype.acquire
  const lease = vi.spyOn(EnvironmentLeaseManager.prototype, 'acquire').mockImplementation(function (
    this: EnvironmentLeaseManager,
    environment,
    mode
  ) {
    const result = acquire.call(this, environment, mode)
    if (environment === 'analysis' && mode === 'exclusive') removalRequested.resolve()
    return result
  })
  try {
    const binding = service.bindRuntime({ ...request, language: 'python', runtimeId })
    await commitEntered.promise
    const removing = service
      .manageEnvironments({ action: 'remove', name: 'analysis' })
      .catch((error: unknown) => error)
    // Observe the real lease request; do not replace its locking or wait a wall-clock interval.
    await removalRequested.promise
    finishCommit.resolve()
    const [bound, removed] = await Promise.all([binding, removing])
    expect(bound).toHaveProperty('bound.runtimeId', runtimeId)
    expect.soft(removed).toBeInstanceOf(Error)
    expect.soft(removeEnvironment).not.toHaveBeenCalled()
    expect((await service.state(request)).runtimeBindings.python?.runtimeId).toBe(runtimeId)
    await service.withEnvLock('analysis', async () => {
      const selection = await service.switchRuntime({ ...request, language: 'python', runtimeId })
      expect(selection).toMatchObject({
        ok: false,
        bindingChanged: false,
        error: expect.stringContaining('ENVIRONMENT_MUTATION_ALREADY_PENDING')
      })
    })
    expect((await service.state(request)).runtimeBindings.python?.runtimeId).toBe(runtimeId)
  } finally {
    finishCommit.resolve()
    await service.shutdownAll()
    commit.mockRestore()
    lease.mockRestore()
  }
})

configureTestRuntimeMetadata()
