import type {
  CreateReproductionRuntime,
  NotebookReproductionEnvironmentOutput,
  NotebookReproductionEnvironmentProgress,
  NotebookReproductionStep,
  NotebookReproductionRuntime as ReproductionRuntime
} from '@aipoch/reproducibility'
import { restoreRRandomState, validatePythonRandomState } from '@aipoch/reproducibility'
import type { ArtifactReproducibilityEnvironmentRequirement } from '@aipoch/reproducibility/contracts'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveNotebookMicromamba as resolveMicromamba } from './environment-resources'
import type { NotebookSessionExecutionResult } from './session-aggregate'
import type { NotebookOwnedResource } from './owned-resources'

import {
  buildManagedRuntimeProcessEnvironment,
  createFromLockArgv,
  isChildUnconfirmedError,
  micromambaCacheLockKey,
  micromambaSpawnEnv,
  nativeLockRestoreState,
  normalizeRuntimeArchitecture,
  parseNotebookEnvironmentLock,
  pkgsCache,
  prepareNotebookWorkloadCache,
  pythonBin,
  restoreNativeEnvironmentLock,
  retainMicromambaWorkingCache,
  rScriptBin,
  runtimeRoot,
  selectMicromambaCache,
  verifyRestoredEnvironment,
  withSharedCacheLocks,
  type MicromambaWorkingCacheRetainer
} from '@aipoch/environment'
import type { NotebookEnvironmentLock } from '@aipoch/environment/contracts'
import type { NotebookHelperModuleEvidence } from '../../shared/notebook'
import { resolveStorageKey, storageKey } from '../artifacts/provenance-storage'
import { runMicromamba, verifyExecutable } from './environment-process'
import { NotebookHelperModuleHost } from './helper-module-host'
import type { NotebookKernelEpochOwnership } from './kernel-epoch-contract'
import { NotebookKernelExecutor, type NotebookKernelExecutorOptions } from './kernel-executor'
import { sandboxedPackageSpawn } from './package-process-sandbox'
import type { NotebookProcessSandbox } from './process-sandbox'
import { resolveLoopScriptPaths } from './runtime-service'
import { resolveConfigRoot } from '../storage-root'
import {
  createNotebookMemoryPolicy,
  createNotebookExecutionAdmission,
  NotebookExecutionAdmissionError,
  type NotebookExecutionAdmission,
  type NotebookMemoryPolicyPort
} from './execution-admission'
import type { NotebookSessionExecutor } from './session-aggregate'

type CreateNotebookReproductionRuntimeInput = Parameters<CreateReproductionRuntime>[0] & {
  storageRoot: string
  configRoot?: string
  createExecutionAdmission?: (signal?: AbortSignal) => NotebookExecutionAdmission
  onAdmissionRejected?: (error: NotebookExecutionAdmissionError) => void
  processSandbox: NotebookProcessSandbox
  projectId: string
  sessionId: string
}

type CreateNotebookReproductionRuntimeDependencies = {
  micromamba?: string
  runMicromamba?: typeof runMicromamba
  verifyExecutable?: typeof verifyExecutable
  verifyEnvironment?: typeof verifyRestoredEnvironment
  createExecutor?: (options: NotebookKernelExecutorOptions) => NotebookSessionExecutor
  restoreNativeLock?: typeof restoreNativeEnvironmentLock
  // Leases the operation-scoped Windows package cache exactly like provisioner writes do, so a
  // concurrent lease finalization cannot delete it while this restore extracts into it.
  retainWorkingCache?: MicromambaWorkingCacheRetainer
  platform?: NodeJS.Platform
  architecture?: string
}

type RestoredEnvironment = {
  environmentName: string
  prefix: string
  command: string
}

type HelperEpoch = {
  ownership: NotebookKernelEpochOwnership
  host: NotebookHelperModuleHost
  activeById: Map<string, NotebookHelperModuleEvidence>
}

const helperDescriptor = (
  helper: NotebookHelperModuleEvidence
): {
  id: string
  language: 'python'
  source: string
  sourceDigest: string
  exports: string[]
  dependencies?: string[]
  skillIdentity: string
  packageOrigin: string
  interfaceRevision: string
  registeredGeneration: string
} => ({
  id: helper.helperId,
  language: 'python' as const,
  source: helper.source,
  sourceDigest: helper.sourceDigest,
  exports: helper.exports,
  dependencies: helper.dependencies,
  skillIdentity: helper.skillIdentity,
  packageOrigin: helper.packageOrigin,
  interfaceRevision: helper.interfaceRevision,
  registeredGeneration: helper.registeredGeneration
})

const environmentLockPath = (storageRoot: string, checksum: string): string =>
  resolveStorageKey(
    storageRoot,
    storageKey('runtime', 'provenance', 'environment-locks', `${checksum}.json`)
  )

const loadEnvironmentLock = async (
  requirement: ArtifactReproducibilityEnvironmentRequirement,
  input: CreateNotebookReproductionRuntimeInput,
  dependencies: CreateNotebookReproductionRuntimeDependencies
): Promise<NotebookEnvironmentLock> => {
  if (requirement.lockState !== 'available') {
    throw new Error(`Reproducibility Environment lock is not exact: ${requirement.requirementId}`)
  }
  const serialized = await readFile(
    environmentLockPath(input.storageRoot, requirement.lockChecksum),
    'utf8'
  )
  if (createHash('sha256').update(serialized).digest('hex') !== requirement.lockChecksum) {
    throw new Error(
      `Reproducibility Environment lock checksum changed: ${requirement.requirementId}`
    )
  }
  const lock = parseNotebookEnvironmentLock(serialized)
  if (
    lock.kernelKind !== requirement.kernelKind ||
    (requirement.environmentName !== undefined &&
      lock.environmentName !== requirement.environmentName)
  ) {
    throw new Error(
      `Reproducibility Environment lock identity changed: ${requirement.requirementId}`
    )
  }
  const platform = dependencies.platform ?? process.platform
  if (
    (lock.platform !== undefined && lock.platform !== platform) ||
    (lock.architecture !== undefined &&
      normalizeRuntimeArchitecture(lock.architecture) !==
        normalizeRuntimeArchitecture(dependencies.architecture ?? process.arch))
  ) {
    throw new Error(`Reproducibility Environment lock targets another platform.`)
  }
  const conda = lock.components.find((component) => component.ecosystem === 'conda')
  if (!conda || conda.format !== 'conda-explicit-md5') {
    throw new Error(`Reproducibility Environment lock has no exact Conda component.`)
  }
  if (nativeLockRestoreState(lock).state === 'unsupported') {
    throw new Error(
      `Reproducibility Environment lock has no exact restorable native package component: ${requirement.requirementId}`
    )
  }

  return lock
}

// Reuse only identical restoration contents, never merge locks or mutate a running prefix.
// Omission records contain names but no prior package version/hash, so they cannot prove that
// a larger native lock preserves the earlier environment. Pip declaration order can differ;
// other native lock formats must have identical payloads before they can share a runtime.
const restoreIdentity = (lock: NotebookEnvironmentLock): string => {
  const state = nativeLockRestoreState(lock)
  const component = state.state === 'ready' ? state.plan.component : undefined
  let pip: Map<string, string> | undefined
  if (component?.format === 'pip-requirements' && component.files.length === 1) {
    pip = new Map()
    for (const line of component.files[0]!.content.replace(/\\\r?\n/gu, ' ').split(/\r?\n/u)) {
      const declaration = line.trim()
      if (!declaration || declaration.startsWith('#')) continue
      const match = /^([A-Za-z0-9_.-]+)==([^\s;]+)(?:\s+--hash=sha256:[a-f0-9]{64})+$/u.exec(
        declaration
      )
      const name = match?.[1]?.toLowerCase().replace(/[-_.]+/gu, '-')
      if (!name || pip.has(name)) {
        pip = undefined
        break
      }
      pip.set(name, declaration)
    }
  }
  return JSON.stringify([
    lock.kernelKind,
    lock.environmentName,
    lock.platform,
    lock.architecture === undefined ? undefined : normalizeRuntimeArchitecture(lock.architecture),
    lock.components.find((candidate) => candidate.ecosystem === 'conda'),
    pip
      ? ['pip-requirements', [...pip].sort(([left], [right]) => left.localeCompare(right))]
      : component
  ])
}

const restoreEnvironment = async (
  requirement: ArtifactReproducibilityEnvironmentRequirement,
  lock: NotebookEnvironmentLock,
  input: CreateNotebookReproductionRuntimeInput,
  dependencies: CreateNotebookReproductionRuntimeDependencies,
  index: number
): Promise<RestoredEnvironment> => {
  input.signal?.throwIfAborted()
  const progress = (stage: NotebookReproductionEnvironmentProgress['stage']): void =>
    input.onEnvironmentProgress?.({
      requirementId: requirement.requirementId,
      kernelKind: requirement.kernelKind,
      index,
      total: input.requirements.length,
      stage
    })
  const platform = dependencies.platform ?? process.platform
  const conda = lock.components.find((component) => component.ecosystem === 'conda')!

  const mm =
    dependencies.micromamba ?? resolveMicromamba({ runtimeRoot: runtimeRoot(input.storageRoot) })
  if (!mm) throw new Error('Micromamba is unavailable for reproducibility execution.')

  const locksRoot = join(input.attemptRoot, 'locks')
  const environmentsRoot = join(input.attemptRoot, 'environments')
  await Promise.all([
    mkdir(locksRoot, { recursive: true, mode: 0o700 }),
    mkdir(environmentsRoot, { recursive: true, mode: 0o700 })
  ])
  const lockPath = join(locksRoot, `${requirement.lockChecksum}.lock`)
  await writeFile(lockPath, conda.explicitLock, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  const prefix = join(environmentsRoot, requirement.lockChecksum)
  const sharedRuntimeRoot = runtimeRoot(input.storageRoot)
  progress('restoring-packages')
  const bufferedOutput: Array<Pick<NotebookReproductionEnvironmentOutput, 'stream' | 'text'>> = []
  let outputTimer: ReturnType<typeof setTimeout> | undefined
  const flushOutput = (): void => {
    if (outputTimer) clearTimeout(outputTimer)
    outputTimer = undefined
    for (const { stream, text } of bufferedOutput.splice(0)) {
      input.onEnvironmentOutput?.({
        requirementId: requirement.requirementId,
        kernelKind: requirement.kernelKind,
        index,
        total: input.requirements.length,
        stream,
        text
      })
    }
  }
  const bufferOutput = ({ stream, text }: { stream: 'stdout' | 'stderr'; text: string }): void => {
    const previous = bufferedOutput.at(-1)
    if (previous?.stream === stream) previous.text += text
    else bufferedOutput.push({ stream, text })
    outputTimer ??= setTimeout(flushOutput, 100)
  }
  try {
    // Select the Windows working cache only under a lease: lease finalization removes that cache once
    // the last holder releases it, so an unleased extraction could lose its cache mid-restore.
    const releaseWorkingCache = await (
      dependencies.retainWorkingCache ??
      ((root: string) => retainMicromambaWorkingCache(root, { platform }))
    )(sharedRuntimeRoot)
    let workingCacheChildUnconfirmed = false
    try {
      const cache = selectMicromambaCache(sharedRuntimeRoot, undefined, { platform })
      const cacheLockKeys = [
        cache.lockKey,
        micromambaCacheLockKey(pkgsCache(sharedRuntimeRoot), { platform })
      ]
      await withSharedCacheLocks(cacheLockKeys, () => {
        input.signal?.throwIfAborted()
        return (dependencies.runMicromamba ?? runMicromamba)(
          // Python attempts are short-lived: compile only modules actually imported during replay,
          // instead of eagerly compiling every Python package in the restored inventory.
          createFromLockArgv(mm, sharedRuntimeRoot, prefix, lockPath, {
            compilePyc: requirement.kernelKind !== 'python'
          }),
          micromambaSpawnEnv(sharedRuntimeRoot, undefined, {
            platform,
            selectCache: () => cache
          }),
          input.signal,
          undefined,
          undefined,
          undefined,
          bufferOutput
        )
      })
    } catch (error) {
      // A micromamba tree whose stop was not confirmed may still be extracting into the cache.
      workingCacheChildUnconfirmed = isChildUnconfirmedError(error)
      throw error
    } finally {
      // Reproductions publish no archives; releasing only lets the last holder finalize the cache.
      await releaseWorkingCache({ retainForRecovery: workingCacheChildUnconfirmed }).catch(
        () => false
      )
    }
    input.signal?.throwIfAborted()
    const nativeLocksRoot = join(locksRoot, requirement.lockChecksum)
    await (dependencies.restoreNativeLock ?? restoreNativeEnvironmentLock)({
      lock,
      prefix,
      locksRoot: nativeLocksRoot,
      platform,
      inheritedEnv: prepareNotebookWorkloadCache(sharedRuntimeRoot),
      signal: input.signal,
      spawn: sandboxedPackageSpawn({
        processSandbox: input.processSandbox,
        request: {
          projectId: input.projectId,
          sessionId: input.sessionId,
          language: requirement.kernelKind,
          packages: [],
          environment: `repro-${requirement.lockChecksum.slice(0, 12)}`,
          workspaceCwd: nativeLocksRoot
        },
        runtimeRoot: sharedRuntimeRoot,
        storageRoot: input.storageRoot,
        interpreter: {
          command:
            requirement.kernelKind === 'r'
              ? rScriptBin(prefix, platform)
              : pythonBin(prefix, platform),
          condaPrefix: prefix
        },
        platform
      }),
      onOutput: bufferOutput
    })
  } finally {
    flushOutput()
  }

  const command =
    requirement.kernelKind === 'r' ? rScriptBin(prefix, platform) : pythonBin(prefix, platform)
  input.signal?.throwIfAborted()
  progress('verifying-runtime')
  input.signal?.throwIfAborted()
  const env = buildManagedRuntimeProcessEnvironment(sharedRuntimeRoot, {
    language: requirement.kernelKind,
    prefix,
    platform
  })
  await (dependencies.verifyExecutable ?? verifyExecutable)(command, {
    prefix,
    platform,
    signal: input.signal,
    env,
    completeEnv: true
  })
  input.signal?.throwIfAborted()
  await (dependencies.verifyEnvironment ?? verifyRestoredEnvironment)({
    lock,
    prefix,
    env,
    signal: input.signal,
    platform,
    spawn: sandboxedPackageSpawn({
      processSandbox: input.processSandbox,
      request: {
        projectId: input.projectId,
        sessionId: input.sessionId,
        language: requirement.kernelKind,
        packages: [],
        workspaceCwd: prefix
      },
      runtimeRoot: sharedRuntimeRoot,
      storageRoot: input.storageRoot,
      interpreter: { command, condaPrefix: prefix },
      platform
    })
  })
  input.signal?.throwIfAborted()
  progress('completed')
  return {
    environmentName: `repro-${requirement.lockChecksum.slice(0, 12)}`,
    prefix,
    command
  }
}

const createNotebookReproductionRuntime = async (
  input: CreateNotebookReproductionRuntimeInput,
  dependencies: CreateNotebookReproductionRuntimeDependencies = {}
): Promise<NotebookReproductionRuntime> => {
  input.signal?.throwIfAborted()
  const restored = new Map<string, RestoredEnvironment>()
  const captured: Array<{
    requirement: ArtifactReproducibilityEnvironmentRequirement
    lock: NotebookEnvironmentLock
    identity: ReturnType<typeof restoreIdentity>
  }> = []
  for (const requirement of input.requirements) {
    input.signal?.throwIfAborted()
    const lock = await loadEnvironmentLock(requirement, input, dependencies)
    captured.push({
      requirement,
      lock,
      identity: restoreIdentity(lock)
    })
  }
  const restoredByIdentity = new Map<string, RestoredEnvironment>()
  for (const [index, { requirement, lock, identity }] of captured.entries()) {
    input.signal?.throwIfAborted()
    // Publish validated entries in restoration order; a preflight over all locks must not
    // make the visible environment number jump backwards before restoration begins.
    input.onEnvironmentProgress?.({
      requirementId: requirement.requirementId,
      kernelKind: requirement.kernelKind,
      index,
      total: input.requirements.length,
      stage: 'validating-lock'
    })
    let environment = restoredByIdentity.get(identity)
    if (!environment) {
      environment = await restoreEnvironment(requirement, lock, input, dependencies, index)
      restoredByIdentity.set(identity, environment)
    } else {
      input.onEnvironmentProgress?.({
        requirementId: requirement.requirementId,
        kernelKind: requirement.kernelKind,
        index,
        total: input.requirements.length,
        stage: 'completed'
      })
    }
    restored.set(requirement.requirementId, environment)
  }
  input.signal?.throwIfAborted()
  const executorOptions: NotebookKernelExecutorOptions = {
    ...resolveLoopScriptPaths(),
    processSandbox: input.processSandbox
  }
  const executor =
    dependencies.createExecutor?.(executorOptions) ?? new NotebookKernelExecutor(executorOptions)
  let ownedMemoryPolicy: Promise<NotebookMemoryPolicyPort> | undefined
  const createAdmission =
    input.createExecutionAdmission ??
    ((signal?: AbortSignal) =>
      createNotebookExecutionAdmission({
        signal,
        policy: () =>
          (ownedMemoryPolicy ??= createNotebookMemoryPolicy(
            input.configRoot ?? resolveConfigRoot(),
            dependencies.platform
          ))
      }))
  const helperEpochs = new Map<string, HelperEpoch>()
  const environmentNames = new Map<string, string>()
  const epochPrefixes = new Map<string, string>()

  const executionEnvironment = (
    step: NotebookReproductionStep,
    environment: RestoredEnvironment,
    kernelEpochId: string | undefined
  ): { name: string; epochKey: string } => {
    const originalEpoch = [step.kernelKind, kernelEpochId ?? step.runId].join('\0')
    const priorPrefix = epochPrefixes.get(originalEpoch)
    if (priorPrefix && priorPrefix !== environment.prefix) {
      throw new Error(
        'Cannot replay incompatible captured Environment locks in one Notebook kernel epoch.'
      )
    }
    epochPrefixes.set(originalEpoch, environment.prefix)
    const epochKey = [step.kernelKind, environment.prefix, kernelEpochId ?? step.runId].join('\0')
    let name = environmentNames.get(epochKey)
    if (!name) {
      name = `${environment.environmentName}-${environmentNames.size + 1}`
      environmentNames.set(epochKey, name)
    }
    return { name, epochKey }
  }

  return {
    resources: () => executor.resources?.() ?? [],
    execute: async ({
      step,
      source,
      executionContext,
      sessionRoot,
      kernelEpochId,
      helperModules = [],
      signal
    }) => {
      const baseAdmission = createAdmission(signal)
      let rejected = false
      const reportRejection = (error: unknown): never => {
        if (!rejected && error instanceof NotebookExecutionAdmissionError) {
          rejected = true
          input.onAdmissionRejected?.(error)
        }
        throw error
      }
      const admission: NotebookExecutionAdmission = {
        prepare: async (boundary) => {
          try {
            await baseAdmission.prepare(boundary)
          } catch (error) {
            reportRejection(error)
          }
        },
        assertCurrent: (boundary) => {
          try {
            baseAdmission.assertCurrent(boundary)
          } catch (error) {
            reportRejection(error)
          }
        }
      }
      try {
        await admission.prepare('submit')
        admission.assertCurrent('submit')
        const requirementId = step.environmentRequirementId
        const environment = requirementId ? restored.get(requirementId) : undefined
        if (!environment) {
          throw new Error(`Reproducibility step has no restored Environment: ${step.stepId}`)
        }
        const execution = executionEnvironment(step, environment, kernelEpochId)
        let helperEpoch = helperEpochs.get(execution.epochKey)
        let helperPlan: Awaited<ReturnType<NotebookHelperModuleHost['plan']>> | undefined
        if (helperModules.length > 0) {
          if (!helperEpoch) {
            const activeById = new Map<string, NotebookHelperModuleEvidence>()
            helperEpoch = {
              ownership: { id: kernelEpochId ?? step.runId, processKey: execution.epochKey },
              activeById,
              host: new NotebookHelperModuleHost({
                resolve: async (id) => {
                  const helper = activeById.get(id)
                  return helper ? helperDescriptor(helper) : undefined
                }
              })
            }
            helperEpochs.set(execution.epochKey, helperEpoch)
          }
          for (const helper of helperModules) helperEpoch.activeById.set(helper.helperId, helper)
          const request = await helperEpoch.host.preflight(
            step.kernelKind,
            helperModules.map(({ helperId }) => helperId),
            helperEpoch.ownership
          )
          helperPlan = await helperEpoch.host.plan(helperEpoch.ownership, request)
        }
        const dataRoot = join(sessionRoot, 'data')
        await admission.prepare('dispatch')
        admission.assertCurrent('dispatch')
        const result = await executor.execute({
          executionAdmission: admission,
          ...(step.kernelKind === 'python'
            ? {
                pythonRandomState: validatePythonRandomState(
                  executionContext?.before.pythonRandomState
                )
              }
            : {}),
          code:
            step.kernelKind === 'r'
              ? restoreRRandomState(source, executionContext?.before.rRandomState)
              : source,
          ...(helperPlan?.injections.length ? { helperModules: helperPlan.injections } : {}),
          cwd: dataRoot,
          notebookSessionRoot: sessionRoot,
          dataRoot,
          runtimeRoot: join(input.attemptRoot, 'runtime'),
          protectedDirs: [input.storageRoot],
          signal,
          language: step.kernelKind,
          environment: execution.name,
          resolvedInterpreter: {
            command: environment.command,
            condaPrefix: environment.prefix
          },
          sessionId: input.sessionId,
          projectId: input.projectId
        })
        if (helperEpoch) {
          helperEpoch.host.commitInitialized(
            helperEpoch.ownership,
            result.helperModulesInitialized ?? []
          )
        }
        return result
      } catch (error) {
        if (!(error instanceof NotebookExecutionAdmissionError)) throw error
        return {
          status: 'failed',
          kernelDispatched: false,
          executionStarted: false,
          recovery: error.recovery,
          stdout: '',
          stderr: error.message,
          traceback: error.message,
          cwdAfter: join(sessionRoot, 'data'),
          outputs: []
        }
      }
    },
    shutdown: async () => {
      try {
        return await executor.shutdown()
      } finally {
        const policy = await ownedMemoryPolicy?.catch(() => undefined)
        policy?.dispose?.()
      }
    }
  }
}

export { createNotebookReproductionRuntime }
export type {
  CreateNotebookReproductionRuntimeDependencies,
  CreateNotebookReproductionRuntimeInput,
  NotebookReproductionEnvironmentOutput,
  NotebookReproductionEnvironmentProgress,
  NotebookReproductionRuntime,
  NotebookReproductionStep
}

import {
  createReproductionExecutor,
  type ExecuteArtifactReproducibilityDependencies,
  type ExecuteArtifactReproducibilityInput
} from '@aipoch/reproducibility'
import { reproductionEvidence, reproductionRecipes } from '../artifacts/reproducibility-host'
import { copyFileWithinBudget, digestFileWithinBudget } from '../bounded-file-io'
const executeReproduction = createReproductionExecutor({
  recipes: reproductionRecipes,
  fileIO: { copyFile: copyFileWithinBudget, digestFile: digestFileWithinBudget }
})
export type HostReproductionInput = Omit<ExecuteArtifactReproducibilityInput, 'evidence'> & {
  storageRoot: string
  processSandbox: NotebookProcessSandbox
  configRoot?: string
  createExecutionAdmission?: (signal?: AbortSignal) => NotebookExecutionAdmission
  onAdmissionRejected?: (error: NotebookExecutionAdmissionError) => void
  onRuntimeCreated?: (runtime: NotebookReproductionRuntime) => void
}
export type HostReproductionDependencies = Omit<
  ExecuteArtifactReproducibilityDependencies,
  'createRuntime'
> & { createRuntime?: typeof createNotebookReproductionRuntime }

// This adapter composes existing Notebook ownership, product identity and sandbox policy.
// The caller retains authorization, storage leases and receipt publication/SQL transactions.
export const executeArtifactReproducibility = (
  input: HostReproductionInput,
  dependencies: HostReproductionDependencies = {}
): ReturnType<typeof executeReproduction> => {
  const {
    storageRoot,
    processSandbox,
    configRoot,
    createExecutionAdmission,
    onAdmissionRejected,
    onRuntimeCreated,
    ...attempt
  } = input
  return executeReproduction(
    { ...attempt, evidence: reproductionEvidence(storageRoot) },
    {
      createAttemptRoot: dependencies.createAttemptRoot,
      createRuntime: async (runtime) => {
        const created = await (dependencies.createRuntime ?? createNotebookReproductionRuntime)({
          ...runtime,
          storageRoot,
          processSandbox,
          configRoot,
          createExecutionAdmission,
          onAdmissionRejected,
          projectId: 'artifact-reproducibility',
          sessionId: 'reproduction-' + input.execution.reproducibilityRecipe!.recipeId.slice(0, 16)
        })
        onRuntimeCreated?.(created)
        return created
      }
    }
  )
}

// Host callers may inspect kernel outputs; replay needs only the base execution result.
type NotebookReproductionRuntime = Omit<ReproductionRuntime, 'execute'> & {
  resources?: () => NotebookOwnedResource[]
  execute(
    input: Parameters<ReproductionRuntime['execute']>[0]
  ): Promise<NotebookSessionExecutionResult>
}
