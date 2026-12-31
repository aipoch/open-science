import { randomUUID } from 'node:crypto'
import type { NotebookOwnedResource } from './owned-resources'
import type {
  NotebookExecutionIntentReference,
  NotebookKernelEpochOwnership
} from './execution-model-contract'
export type { NotebookKernelEpochOwnership } from './execution-model-contract'

import type {
  NotebookRunEnvironmentCapture,
  NotebookRunEnvironmentLockCapture
} from '@aipoch/environment/contracts'
import type { NotebookSourceFileAccessContext } from '@aipoch/notebook-analysis/contracts'
import type { TrustedControlInvocationIdentity } from '../../shared/agents-contract'
import type { ExecutionFileEvidenceSummary } from '../../shared/execution-file-evidence'
import type {
  NotebookCell,
  NotebookEnvironmentManifest,
  NotebookHelperEvidenceStatus,
  NotebookHelperModuleEvidence,
  NotebookKernelInstanceIdentity,
  NotebookKernelMetadata,
  NotebookLiveEnvironmentOverlay,
  NotebookNamespaceVariable,
  NotebookOutput,
  NotebookRunInputFile,
  NotebookRunSource,
  NotebookRunStatus,
  NotebookWorkingFile,
  NotebookWriteLock
} from '../../shared/notebook'
import type { NotebookLanguage } from '../../shared/notebook-language-contract'
import type { NotebookRuntimeBinding } from '../../shared/notebook-runtime'
import { resolveProjectId, type ProjectIdScope } from '../../shared/project-scope'
import type { NotebookHelperModuleInjection } from './helper-module-host'
import type { TransientViewImage } from './execution-model-contract'
import { notebookLaneKey, notebookLaneScope, type NotebookLaneIdentity } from './lane-identity'

export type NotebookSessionResolvedInterpreter = {
  command: string
  args?: string[]
  condaPrefix?: string
  /** Transient execution context from current personal-library consent, never a wire binding. */
  rLibrary?: string
}

export const notebookInterpreterIdentity = (
  interpreter: NotebookSessionResolvedInterpreter | undefined
): string =>
  interpreter
    ? [
        interpreter.command,
        ...(interpreter.args ?? []),
        interpreter.condaPrefix ?? '',
        ...(interpreter.rLibrary ? [interpreter.rLibrary] : [])
      ].join('\n')
    : ''

const enqueueSerialTask = <T>(
  previous: Promise<unknown>,
  task: () => Promise<T>,
  signal?: AbortSignal
): { result: Promise<T>; tail: Promise<unknown> } => {
  if (!signal) {
    const result = previous.then(task)
    return { result, tail: result.catch(() => undefined) }
  }

  signal.throwIfAborted()
  let started = false
  let resolveResult!: (result: T | PromiseLike<T>) => void
  let rejectResult!: (reason?: unknown) => void
  const result = new Promise<T>((resolve, reject) => {
    resolveResult = resolve
    rejectResult = reject
  })
  const onAbort = (): void => {
    if (!started) rejectResult(signal.reason)
  }
  signal.addEventListener('abort', onAbort, { once: true })

  const run = previous.then(async () => {
    if (signal.aborted) return
    started = true
    signal.removeEventListener('abort', onAbort)
    try {
      resolveResult(await task())
    } catch (error) {
      rejectResult(error)
    }
  })
  return { result, tail: run.catch(() => undefined) }
}

export type NotebookSessionRuntimeBinding = NotebookRuntimeBinding & {
  resolvedInterpreter?: NotebookSessionResolvedInterpreter
  envName?: string
}

export type NotebookSessionExecutionRequest = {
  resolveSessionEnv?: import('./session-environment').ResolveSessionEnvironment
  executionAdmission?: import('./execution-admission').NotebookExecutionAdmission
  // App-owned identity used to seal per-run file evidence. Optional keeps injected executors and
  // direct tests source-compatible; production execution always supplies it.
  runId?: string
  // Immutable persistent-kernel generation selected before dispatch. The process lifecycle sidecar
  // binds this domain epoch to the OS process owner so startup recovery never adopts a stale writer.
  kernelEpochId?: string
  code: string
  pythonRandomState?: import('@aipoch/reproducibility/execution-context').NotebookExecutionContext['before']['pythonRandomState']
  helperModules?: readonly NotebookHelperModuleInjection[]
  cwd: string
  notebookSessionRoot: string
  inputRoot?: string
  dataRoot: string
  fileEvidenceStorageRoot?: string
  fileEvidenceRoot?: string
  fileEvidenceStoragePrefix?: string
  runtimeRoot: string
  protectedDirs?: string[]
  timeoutMs?: number
  signal?: AbortSignal
  language?: NotebookLanguage
  environment?: string
  resolvedInterpreter?: NotebookSessionResolvedInterpreter
  kind?: 'repl'
  mcpRpcEndpoint?: string
  mcpRpcSocketPath?: string
  mcpRpcToken?: string
  sessionId?: string
  projectId?: string
  // Trusted Agent Session workspace used by host.compute to resolve relative job inputs. Optional
  // keeps injected executors and older callers source-compatible; the REPL falls back to its cwd.
  workspaceCwd?: string
  inputRunLeaseId?: string
  registeredInputFiles?: readonly NotebookRunInputFile[]
  sourceFileAccessContext?: NotebookSourceFileAccessContext
  // Opaque per-control invocation identity forwarded through the REPL request frame. It binds a
  // host.agents.switch approval to this exact outer repl_execute completion.
  controlInvocationId?: string
  controlInvocationNonce?: string
}

export type NotebookSessionExecutionResult = {
  recovery?: import('../../shared/execution-recovery').NotebookExecutionRecovery
  status: Extract<NotebookRunStatus, 'completed' | 'failed' | 'timeout' | 'cancelled'>
  stdout: string
  stderr: string
  traceback: string
  // Actual data-process cwd, which can differ from the Session's last selected directory.
  cwdBefore?: string
  cwdAfter: string
  outputs: NotebookOutput[]
  truncated?: boolean
  workingFiles?: NotebookWorkingFile[]
  fileEvidence?: ExecutionFileEvidenceSummary
  // Exact session-relative reads from complete source/file-evidence analysis. This is internal
  // execution metadata used to distinguish an available turn attachment from an input the run used.
  confirmedReadPaths?: string[]
  environmentOverlay?: NotebookLiveEnvironmentOverlay
  environmentCapture?: NotebookRunEnvironmentCapture
  environmentManifest?: NotebookEnvironmentManifest
  environmentManifestChecksum?: string
  environmentLock?: NotebookRunEnvironmentLockCapture
  // Dispatch evidence persisted onto data runs and exposed in Agent results. Optional keeps injected/legacy executors
  // source-compatible; the execution owner treats a missing value after dispatch conservatively.
  kernelDispatched?: boolean
  // False proves no user source began execution; absent evidence remains conservative.
  executionStarted?: boolean
  // Exact helper initializations acknowledged by the persistent loop before producer dispatch.
  // The host uses this even when the producer later fails, so same-epoch retries stay idempotent.
  helperModulesInitialized?: readonly string[]
  helperModules?: NotebookHelperModuleEvidence[]
  helperEvidenceStatus?: NotebookHelperEvidenceStatus
}

export type NotebookSessionNamespaceRequest = {
  language: NotebookLanguage
  environment: string
  includePrivate?: boolean
}

export type NotebookSessionNamespaceResult =
  | {
      status: 'available'
      variableCount: number
      variablesTruncated: boolean
      variables: NotebookNamespaceVariable[]
    }
  | { status: 'unavailable' }

export type NotebookSessionExecutor<
  Request = NotebookSessionExecutionRequest,
  Result = NotebookSessionExecutionResult
> = {
  execute: (request: Request) => Promise<Result>
  inspectNamespace?: (
    request: NotebookSessionNamespaceRequest
  ) => Promise<NotebookSessionNamespaceResult>
  shutdown: () => Promise<{ reaped: boolean }>
  restart?: () => Promise<void>
  terminate?: (kind: 'python' | 'r' | 'repl', env: string) => Promise<void>
  restartProcess?: (kind: 'python' | 'r' | 'repl', env: string) => Promise<void>
  resources?: () => NotebookOwnedResource[]
  monitoredProcesses?: () => import('./process-monitor').MonitoredKernelProcess[]
  idleProcesses?: () => Array<{
    identity: object
    processKey: string
    executionDomain?: 'host'
    release: () => Promise<boolean>
    // Detaches the idle process while its executor retains responsibility for reaping it.
    retire?: () => boolean
  }>
}

export type NotebookSessionExecutorGeneration = symbol

// Stable object identity owned by the Aggregate for exactly one concrete process epoch. Host-owned
// kernel extensions key their volatile state by this object, so retiring a process cannot accidentally
// reuse loaded state even if a caller retains the printable UUID.

type NotebookKernelEpochSlot = {
  ownership: NotebookKernelEpochOwnership
  interpreterIdentity?: string
  cleanupResource?: NotebookOwnedResource
}

export type NotebookSessionOwnedExecutor<
  Request = NotebookSessionExecutionRequest,
  Result = NotebookSessionExecutionResult
> = {
  executor: NotebookSessionExecutor<Request, Result>
  generation: NotebookSessionExecutorGeneration
}

export type NotebookSessionMcpRpcConnection = {
  endpoint: string
  socketPath?: string
  token: string
  beginControlInvocation?(
    context: TrustedControlInvocationIdentity,
    intent?: NotebookExecutionIntentReference,
    credential?: string,
    recordInputRead?: (input: NotebookRunInputFile) => void
  ): (() => readonly string[] | void) & { readonly nonce?: string }
  completeControlInvocation?: (
    controlInvocationId: string,
    signal?: AbortSignal
  ) => Promise<readonly TransientViewImage[]>
  discardControlInvocation?: (controlInvocationId: string) => void
  // Revoke process authority without discarding output awaiting invocation completion.
  revoke?: () => void
  release?: () => void
}

export type NotebookSessionAggregateInit<
  Request = NotebookSessionExecutionRequest,
  Result = NotebookSessionExecutionResult
> = ProjectIdScope & {
  sessionId: string
  cwd: string
  notebookSessionRoot: string
  dataRoot: string
  runtimeRoot: string
  runJsonPath: string
  executionCount: number
  initialKernelStatus?: NotebookKernelMetadata['lastKnownStatus']
  initialTerminatedKernelInstances?: readonly NotebookKernelInstanceIdentity[]
  executor: NotebookSessionExecutor<Request, Result>
  executorGeneration: NotebookSessionExecutorGeneration
  lane: NotebookLaneIdentity
  onKernelEpochsRetired?: (epochs: readonly NotebookKernelEpochOwnership[]) => Promise<void>
}

export type NotebookSessionSnapshot = Readonly<{
  id: string
  sessionId: string
  projectId: string
  cwd: string
  notebookSessionRoot: string
  dataRoot: string
  runtimeRoot: string
  runJsonPath: string
  cells: ReadonlyArray<Readonly<NotebookCell>>
  activeWrite?: Readonly<NotebookWriteLock>
  activeRunId?: string
  executionCount: number
  kernelStatuses: ReadonlyArray<readonly [string, NotebookKernelMetadata['lastKnownStatus']]>
}>

type BeginCellWrite = {
  cellId: string
  language?: NotebookLanguage
  writeId: string
  source: NotebookRunSource
  startedAt: number
}

const cloneCell = (cell: NotebookCell): NotebookCell => ({ ...cell })

const cloneBinding = (binding: NotebookSessionRuntimeBinding): NotebookSessionRuntimeBinding => ({
  ...binding,
  resolvedInterpreter: binding.resolvedInterpreter
    ? structuredClone(binding.resolvedInterpreter)
    : undefined
})

export class NotebookSessionAggregate<
  Request = NotebookSessionExecutionRequest,
  Result = NotebookSessionExecutionResult
> {
  readonly id: string
  readonly sessionId: string
  readonly projectId: string
  readonly notebookSessionRoot: string
  readonly dataRoot: string
  readonly runtimeRoot: string
  readonly runJsonPath: string
  readonly lane: NotebookLaneIdentity

  private cwdValue: string
  private readonly cells = new Map<string, NotebookCell>()
  private writeCancellationCleanup: (() => void) | undefined
  private readonly cellExecutions = new Map<string, number>()
  private activeWriteValue: NotebookWriteLock | undefined
  private readonly activeRunIds = new Set<string>()
  private activeRunIdValue: string | undefined
  private cwdOwnerRunId: string | undefined
  private executionCountValue: number
  private executorValue: NotebookSessionExecutor<Request, Result>
  private executorGenerationValue: NotebookSessionExecutorGeneration
  private executorGenerationActive = true
  // A reusable stop can leave physical cleanup owned by an executor whose callbacks are retired.
  private readonly retiredExecutors = new Map<
    NotebookSessionExecutor<Request, Result>,
    NotebookSessionExecutorGeneration
  >()
  // Serializes lifecycle callback commits with executor teardown. Teardown synchronously closes
  // admission, then drains the callbacks that already proved ownership before replacing/removing the
  // executor, so their persistence cannot land on a successor.
  private executorLifecycleQueue: Promise<void> = Promise.resolve()
  private readonly executionQueues = new Map<string, Promise<unknown>>()
  private readonly pendingExecutions = new Map<string, Promise<unknown>>()
  private controlQueue: Promise<unknown> = Promise.resolve()
  private mcpRpcConnection:
    | {
        epoch: NotebookKernelEpochOwnership
        pending: Promise<NotebookSessionMcpRpcConnection | undefined>
        connection?: NotebookSessionMcpRpcConnection
      }
    | undefined
  // Completion gates run outside the FIFO and may outlive their process epoch. Keep their exact
  // connection owned until completion/discard so session shutdown can still dispose pending output.
  private readonly controlInvocationConnections = new Map<string, NotebookSessionMcpRpcConnection>()
  private readonly terminatedKernels = new Set<string>()
  private readonly kernelStatuses = new Map<string, NotebookKernelMetadata['lastKnownStatus']>()
  private readonly kernelStatusLastActivityAt = new Map<string, number>()
  private readonly restoredKernelStatusValue?: NotebookKernelMetadata['lastKnownStatus']
  private readonly durableTerminatedKernelKeys = new Set<string>()
  private durableUnknownKernelTermination: boolean
  private readonly runtimeBindings = new Map<NotebookLanguage, NotebookSessionRuntimeBinding>()
  private readonly forceStoppedKeys = new Set<string>()
  private readonly kernelEpochs = new Map<string, NotebookKernelEpochSlot>()
  private readonly onKernelEpochsRetired?: NotebookSessionAggregateInit<
    Request,
    Result
  >['onKernelEpochsRetired']

  constructor(init: NotebookSessionAggregateInit<Request, Result>) {
    this.id = `notebook-session-${init.sessionId}`
    this.sessionId = init.sessionId
    this.projectId = resolveProjectId(init)
    this.cwdValue = init.cwd
    this.notebookSessionRoot = init.notebookSessionRoot
    this.dataRoot = init.dataRoot
    this.runtimeRoot = init.runtimeRoot
    this.runJsonPath = init.runJsonPath
    this.lane = init.lane
    notebookLaneScope(this.lane)
    this.executionCountValue = init.executionCount
    for (const instance of init.initialTerminatedKernelInstances ?? []) {
      this.durableTerminatedKernelKeys.add(
        instance.kind === 'repl' ? 'repl' : `${instance.kind}:${instance.environment}`
      )
    }
    this.durableUnknownKernelTermination =
      init.initialKernelStatus === 'terminated' &&
      init.initialTerminatedKernelInstances === undefined
    this.restoredKernelStatusValue = init.initialKernelStatus
    this.executorValue = init.executor
    this.executorGenerationValue = init.executorGeneration
    this.onKernelEpochsRetired = init.onKernelEpochsRetired
  }

  get cwd(): string {
    return this.cwdValue
  }

  snapshot(): NotebookSessionSnapshot {
    return {
      id: this.id,
      sessionId: this.sessionId,
      projectId: this.projectId,
      cwd: this.cwdValue,
      notebookSessionRoot: this.notebookSessionRoot,
      dataRoot: this.dataRoot,
      runtimeRoot: this.runtimeRoot,
      runJsonPath: this.runJsonPath,
      cells: Array.from(this.cells.values(), cloneCell),
      activeWrite: this.activeWriteValue ? { ...this.activeWriteValue } : undefined,
      activeRunId: this.activeRunIdValue,
      executionCount: this.executionCountValue,
      kernelStatuses: Array.from(
        this.kernelStatuses.entries(),
        ([key, status]) => [key, status] as const
      )
    }
  }

  beginCellWrite(
    input: BeginCellWrite,
    cancellation?: { signal: AbortSignal; onAbort: () => void }
  ): Readonly<NotebookCell> {
    cancellation?.signal.throwIfAborted()
    if (this.cellExecutions.has(input.cellId)) {
      throw new Error(`Notebook cell is queued or running: ${input.cellId}`)
    }
    if (this.activeWriteValue) {
      throw new Error(`Notebook cell is already receiving code: ${this.activeWriteValue.cellId}`)
    }

    const existing = this.cells.get(input.cellId)
    const cell: NotebookCell = existing ?? {
      id: input.cellId,
      language: input.language ?? 'python',
      code: '',
      status: 'receiving-code'
    }
    cell.language = input.language ?? cell.language
    cell.status = 'receiving-code'
    cell.code = ''
    cell.writeId = input.writeId
    this.cells.set(input.cellId, cell)
    this.activeWriteValue = {
      writeId: input.writeId,
      cellId: input.cellId,
      source: input.source,
      startedAt: input.startedAt
    }
    if (cancellation) {
      const abort = (): void => {
        this.abortCellWrite(input.cellId, input.writeId)
        cancellation.onAbort()
      }
      cancellation.signal.addEventListener('abort', abort, { once: true })
      this.writeCancellationCleanup = () => cancellation.signal.removeEventListener('abort', abort)
    }
    return cloneCell(cell)
  }

  appendCellCode(cellId: string, writeId: string, delta: string): Readonly<NotebookCell> {
    const cell = this.requireCell(cellId)
    this.assertActiveWrite(writeId, cellId)
    cell.code += delta
    return cloneCell(cell)
  }

  abortCellWrite(cellId: string, writeId: string): Readonly<NotebookCell> {
    const cell = this.requireCell(cellId)
    this.assertActiveWrite(writeId, cellId)
    this.writeCancellationCleanup?.()
    this.writeCancellationCleanup = undefined
    this.activeWriteValue = undefined
    cell.writeId = undefined
    cell.code = ''
    cell.status = 'idle'
    return cloneCell(cell)
  }

  finishCellWrite(cellId: string, writeId: string): Readonly<NotebookCell> {
    const cell = this.requireCell(cellId)
    this.assertActiveWrite(writeId, cellId)
    this.writeCancellationCleanup?.()
    this.writeCancellationCleanup = undefined
    this.activeWriteValue = undefined
    cell.writeId = undefined
    cell.status = 'idle'
    return cloneCell(cell)
  }

  cellView(cellId: string): Readonly<NotebookCell> {
    return cloneCell(this.requireCell(cellId))
  }

  // Hold editing from admission through queueing and settlement. Count submissions so repeated
  // runs of the same cell retain the write restriction until the last one settles or is cancelled.
  async withCellExecution<T>(
    cellId: string,
    execute: (cell: Readonly<NotebookCell>) => Promise<T>
  ): Promise<T> {
    const cell = this.cellView(cellId)
    if (this.isCellReceiving(cellId)) {
      throw new Error(`Notebook cell is still receiving code: ${cellId}`)
    }
    this.cellExecutions.set(cellId, (this.cellExecutions.get(cellId) ?? 0) + 1)
    try {
      return await execute(cell)
    } finally {
      const remaining = this.cellExecutions.get(cellId)! - 1
      if (remaining === 0) this.cellExecutions.delete(cellId)
      else this.cellExecutions.set(cellId, remaining)
    }
  }

  isCellReceiving(cellId: string): boolean {
    return this.activeWriteValue?.cellId === cellId
  }

  discardUnusedCell(cellId: string): boolean {
    const cell = this.cells.get(cellId)
    if (!cell || cell.status !== 'idle' || cell.latestRunId || cell.writeId) return false
    return this.cells.delete(cellId)
  }

  nextExecutionCount(): number {
    this.executionCountValue += 1
    return this.executionCountValue
  }

  markCellRunning(cellId: string, runId: string, executionCount: number): void {
    const cell = this.requireCell(cellId)
    this.activeRunIds.add(runId)
    this.activeRunIdValue = runId
    this.cwdOwnerRunId = runId
    cell.status = 'running'
    cell.executionCount = executionCount
    cell.latestRunId = runId
  }

  completeCellRun(
    cellId: string,
    status: Exclude<NotebookRunStatus, 'queued' | 'running'>,
    cwdAfter: string
  ): void {
    const cell = this.requireCell(cellId)
    const runId = cell.latestRunId
    if (runId) {
      this.activeRunIds.delete(runId)
      if (this.cwdOwnerRunId === runId) this.cwdValue = cwdAfter
      if (this.activeRunIdValue === runId) {
        this.activeRunIdValue = Array.from(this.activeRunIds).at(-1)
      }
    }
    cell.status = status
  }

  hasActiveRun(): boolean {
    return this.activeRunIds.size > 0
  }

  enqueueExecution<T>(
    processKey: string,
    task: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const previous = this.executionQueues.get(processKey) ?? Promise.resolve()
    const queued = enqueueSerialTask(previous, task, signal)
    this.executionQueues.set(processKey, queued.tail)
    this.trackPendingExecution(processKey, queued.tail)
    return queued.result
  }

  private trackPendingExecution(processKey: string, tail: Promise<unknown>): void {
    this.pendingExecutions.set(processKey, tail)
    void tail.then(() => {
      if (this.pendingExecutions.get(processKey) === tail) this.pendingExecutions.delete(processKey)
    })
  }

  canRestartIdleProcess(processKey: string, epoch: string): boolean {
    return Boolean(
      epoch &&
      this.currentKernelEpochId(processKey) === epoch &&
      this.kernelStatus(processKey) === 'idle' &&
      !this.pendingExecutions.has(processKey) &&
      (this.executorValue.restartProcess || this.executorValue.terminate)
    )
  }

  async drainExecution(processKey: string): Promise<void> {
    // Capture the existing tail before the caller installs its own lifecycle barrier.
    const current =
      processKey === 'repl'
        ? this.controlQueue
        : (this.executionQueues.get(processKey) ?? Promise.resolve())
    await current.catch(() => undefined)
  }

  enqueueControl<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const queued = enqueueSerialTask(this.controlQueue, task, signal)
    this.controlQueue = queued.tail
    this.trackPendingExecution('repl', queued.tail)
    return queued.result
  }

  // Reserves the next execution turn behind an executor lifecycle projection without making the
  // current execution wait on its own queue tail. This matters for onTerminated callbacks fired from
  // inside execute(): the callback may be awaited by an injected executor, while later work must not
  // start until its durable kernel-state transition settles.
  blockKernelExecutionUntil(processKey: string, transition: Promise<unknown>): void {
    const current =
      processKey === 'repl'
        ? this.controlQueue
        : (this.executionQueues.get(processKey) ?? Promise.resolve())
    const barrier = Promise.all([current, transition]).then(
      () => undefined,
      () => undefined
    )
    if (processKey === 'repl') this.controlQueue = barrier
    else this.executionQueues.set(processKey, barrier)
  }

  clearProcessState(processKey: string): void {
    this.kernelStatuses.delete(processKey)
    this.kernelStatusLastActivityAt.delete(processKey)
    this.terminatedKernels.delete(processKey)
    this.executionQueues.delete(processKey)
    void this.retireKernelEpoch(processKey).catch(() => undefined)
  }

  kernelStatus(processKey: string): NotebookKernelMetadata['lastKnownStatus'] | undefined {
    return this.kernelStatuses.get(processKey)
  }

  restoredKernelStatus(): NotebookKernelMetadata['lastKnownStatus'] | undefined {
    return this.restoredKernelStatusValue
  }

  kernelStatusEntries(): Array<[string, NotebookKernelMetadata['lastKnownStatus']]> {
    return Array.from(this.kernelStatuses.entries())
  }

  kernelActivityEntries(): Array<[string, NotebookKernelMetadata['lastKnownStatus'], number]> {
    return Array.from(this.kernelStatuses, ([processKey, status]) => [
      processKey,
      status,
      this.kernelStatusLastActivityAt.get(processKey)!
    ])
  }

  kernelProcessKeys(): string[] {
    return Array.from(this.kernelStatuses.keys())
  }

  idleProcesses(): ReturnType<NonNullable<NotebookSessionExecutor['idleProcesses']>> {
    return this.executorValue.idleProcesses?.() ?? []
  }

  resources(
    afterRelease?: (resource: NotebookOwnedResource) => Promise<void>
  ): NotebookOwnedResource[] {
    const resources = new Map<
      object,
      { resource: NotebookOwnedResource; generation: NotebookSessionExecutorGeneration }
    >()
    for (const [executor, generation] of this.ownedExecutors()) {
      for (const resource of executor.resources?.() ?? []) {
        resources.set(resource.identity, { resource, generation })
      }
    }
    for (const slot of this.kernelEpochs.values()) {
      const resource = slot.cleanupResource
      if (resource)
        resources.set(resource.identity, { resource, generation: this.executorGenerationValue })
    }
    return Array.from(resources.values(), ({ resource, generation }) => {
      const slot = resource.processKey ? this.kernelEpochs.get(resource.processKey) : undefined
      const ownedSlot = slot?.ownership.id === resource.kernelEpochId ? slot : undefined
      return {
        ...resource,
        projectId: this.projectId,
        sessionId: this.sessionId,
        laneKey: notebookLaneKey(this.lane),
        executorGeneration: generation,
        ...(ownedSlot?.cleanupResource ? { phase: 'cleanup-pending' as const } : {}),
        retainForRelease: () => {
          if (ownedSlot && this.kernelEpochs.get(ownedSlot.ownership.processKey) === ownedSlot)
            ownedSlot.cleanupResource = resource
        },
        release: async (force) => {
          if (ownedSlot && this.kernelEpochs.get(ownedSlot.ownership.processKey) === ownedSlot) {
            ownedSlot.cleanupResource = resource
          }
          const result = await resource.release(force)
          const currentSlot = resource.processKey
            ? this.kernelEpochs.get(resource.processKey)
            : undefined
          if (
            !ownedSlot ||
            currentSlot !== ownedSlot ||
            this.executorGenerationValue !== generation
          )
            return result.reaped ? { ...result, projection: 'complete' as const } : result

          // A detached epoch is no longer runnable even if the executor still owns its cleanup.
          // Project that transition once, while this slot still owns the process key.
          ownedSlot.cleanupResource = resource
          try {
            await afterRelease?.(resource)
            await this.onKernelEpochsRetired?.([ownedSlot.ownership])
            if (this.kernelEpochs.get(ownedSlot.ownership.processKey) === ownedSlot) {
              await this.retireKernelEpochs([ownedSlot.ownership.processKey], false)
            }
            return result.reaped ? { ...result, projection: 'complete' as const } : result
          } catch (error) {
            return { ...result, projection: 'failed' as const, error }
          }
        }
      }
    })
  }

  monitoredProcesses(): import('./process-monitor').MonitoredKernelProcess[] {
    return Array.from(this.ownedExecutors().keys()).flatMap(
      (executor) => executor.monitoredProcesses?.() ?? []
    )
  }

  private ownedExecutors(): Map<
    NotebookSessionExecutor<Request, Result>,
    NotebookSessionExecutorGeneration
  > {
    return new Map(this.retiredExecutors).set(this.executorValue, this.executorGenerationValue)
  }

  setKernelStatus(processKey: string, status: NotebookKernelMetadata['lastKnownStatus']): void {
    this.kernelStatuses.set(processKey, status)
    this.kernelStatusLastActivityAt.set(processKey, Date.now())
  }

  markKernelTerminated(processKey: string): void {
    this.terminatedKernels.add(processKey)
  }

  clearKernelTerminated(processKey: string): void {
    this.terminatedKernels.delete(processKey)
  }

  isKernelTerminated(processKey: string): boolean {
    return this.terminatedKernels.has(processKey)
  }

  hasDurableKernelTermination(processKey: string): boolean {
    return this.durableTerminatedKernelKeys.has(processKey)
  }

  hasAnyDurableKernelTermination(): boolean {
    return this.durableUnknownKernelTermination || this.durableTerminatedKernelKeys.size > 0
  }

  markDurableKernelTermination(processKey: string): void {
    this.durableTerminatedKernelKeys.add(processKey)
  }

  clearDurableKernelTermination(processKey: string): void {
    this.durableTerminatedKernelKeys.delete(processKey)
  }

  hasUnknownDurableKernelTermination(): boolean {
    return this.durableUnknownKernelTermination
  }

  clearAllDurableKernelTerminations(): void {
    this.durableTerminatedKernelKeys.clear()
    this.durableUnknownKernelTermination = false
  }

  runtimeBinding(language: NotebookLanguage): NotebookSessionRuntimeBinding | undefined {
    const binding = this.runtimeBindings.get(language)
    return binding ? cloneBinding(binding) : undefined
  }

  setRuntimeBinding(language: NotebookLanguage, binding: NotebookSessionRuntimeBinding): void {
    this.runtimeBindings.set(language, cloneBinding(binding))
  }

  runtimeBindingEntries(): Array<[NotebookLanguage, NotebookSessionRuntimeBinding]> {
    return Array.from(this.runtimeBindings, ([language, binding]) => [
      language,
      cloneBinding(binding)
    ])
  }

  markForceStopped(processKey: string): void {
    this.forceStoppedKeys.add(processKey)
  }

  consumeForceStopped(processKey: string): boolean {
    return this.forceStoppedKeys.delete(processKey)
  }

  execute(request: Request): Promise<Result> {
    if (!this.executorGenerationActive)
      return Promise.reject(new Error('Notebook executor cleanup is incomplete.'))
    return this.executorValue.execute(request)
  }

  inspectNamespace(
    request: NotebookSessionNamespaceRequest
  ): Promise<NotebookSessionNamespaceResult> {
    return (
      this.executorValue.inspectNamespace?.(request) ?? Promise.resolve({ status: 'unavailable' })
    )
  }

  kernelEpochId(processKey: string, reset = false): string {
    return this.kernelEpoch(processKey, reset).id
  }

  kernelEpoch(
    processKey: string,
    reset = false,
    interpreterIdentity?: string
  ): NotebookKernelEpochOwnership {
    if (reset) void this.retireKernelEpoch(processKey).catch(() => undefined)
    const existing = this.kernelEpochs.get(processKey)
    if (existing) {
      if (existing.cleanupResource)
        throw new Error(
          'Notebook kernel cleanup projection is incomplete. Retry cleanup before executing.'
        )
      if (interpreterIdentity === undefined) return existing.ownership
      if (existing.interpreterIdentity === undefined) {
        existing.interpreterIdentity = interpreterIdentity
        return existing.ownership
      }
      if (existing.interpreterIdentity === interpreterIdentity) return existing.ownership
      void this.retireKernelEpoch(processKey).catch(() => undefined)
    }
    const ownership = { id: randomUUID(), processKey }
    this.kernelEpochs.set(processKey, { ownership, interpreterIdentity })
    return ownership
  }

  currentKernelEpochId(processKey: string): string | undefined {
    return this.kernelEpochs.get(processKey)?.ownership.id
  }

  async retireKernelEpoch(processKey: string): Promise<void> {
    await this.retireKernelEpochs([processKey])
  }

  async retireKernelEpochAndProject(
    processKey: string,
    project: () => Promise<void>
  ): Promise<void> {
    // Detach synchronously, then put persistence on the lifecycle queue that existing FIFO
    // entries drain before they dispatch a replacement.
    const generation = this.executorGenerationValue
    const retirement = this.retireKernelEpoch(processKey)
    const projection = this.runExecutorLifecycleCallback(generation, async () => {
      await retirement
      await project()
    })
    await Promise.all([retirement, projection])
  }

  private async retireKernelEpochs(processKeys: readonly string[], finalize = true): Promise<void> {
    const epochs = processKeys.flatMap((processKey) => {
      const slot = this.kernelEpochs.get(processKey)
      if (finalize && slot?.cleanupResource) return []
      const epoch = slot?.ownership
      this.kernelEpochs.delete(processKey)
      if (epoch && this.mcpRpcConnection?.epoch === epoch) {
        const connection = this.mcpRpcConnection.connection
        this.mcpRpcConnection = undefined
        if (connection?.revoke) connection.revoke()
        else connection?.release?.()
      }
      return epoch ? [epoch] : []
    })
    if (finalize && epochs.length > 0) await this.onKernelEpochsRetired?.(epochs)
  }

  ownsExecutorGeneration(generation: NotebookSessionExecutorGeneration): boolean {
    return this.executorGenerationActive && this.executorGenerationValue === generation
  }

  // Commits one executor-owned callback only while its generation still owns this Aggregate. A stale
  // callback still joins the queue, but resolves as a no-op before it can mutate, persist, or notify.
  runExecutorLifecycleCallback<T>(
    generation: NotebookSessionExecutorGeneration,
    callback: () => Promise<T>
  ): Promise<T | undefined> {
    const run = this.executorLifecycleQueue.then(() => {
      if (!this.ownsExecutorGeneration(generation)) return undefined
      return callback()
    })
    this.executorLifecycleQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  async drainExecutorLifecycle(): Promise<void> {
    await this.executorLifecycleQueue
  }

  async terminateExecutor(kind: 'python' | 'r' | 'repl', env: string): Promise<void> {
    const results = await Promise.allSettled(
      Array.from(this.ownedExecutors().keys(), async (executor) => executor.terminate?.(kind, env))
    )
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
    await this.retireKernelEpoch(kind === 'repl' ? 'repl' : `${kind}:${env}`)
  }

  async restartExecutorProcess(kind: 'python' | 'r' | 'repl', env: string): Promise<void> {
    const executor = this.executorValue
    if (executor.restartProcess) await executor.restartProcess(kind, env)
    else await executor.terminate?.(kind, env)
    await this.retireKernelEpoch(kind === 'repl' ? 'repl' : `${kind}:${env}`)
  }

  async restartExecutor(
    replacement: () => NotebookSessionOwnedExecutor<Request, Result>
  ): Promise<void> {
    if (this.executorValue.restart) {
      await this.executorValue.restart()
      await this.retireKernelEpochs([...this.kernelEpochs.keys()])
      return
    }
    await this.shutdownExecutor()
    await this.resumeExecutor(replacement)
  }

  // Admission calls this after the registry's reusable teardown gate has settled.
  resumeExecutor(replacement: () => NotebookSessionOwnedExecutor<Request, Result>): Promise<void> {
    if (this.executorGenerationActive) return Promise.resolve()
    const next = replacement()
    this.executorValue = next.executor
    this.executorGenerationValue = next.generation
    this.executorGenerationActive = true
    const epochs = Array.from(this.kernelEpochs.values(), ({ ownership }) => ownership)
    const retirement = this.retireKernelEpochs([...this.kernelEpochs.keys()], false).then(
      async () => {
        if (epochs.length > 0) await this.onKernelEpochsRetired?.(epochs)
      }
    )
    this.executorLifecycleQueue = retirement.catch(() => undefined)
    this.releaseMcpRpcConnection()
    return retirement
  }

  async shutdownExecutor(): Promise<{ reaped: boolean }> {
    if (this.activeWriteValue) {
      this.abortCellWrite(this.activeWriteValue.cellId, this.activeWriteValue.writeId)
    }
    this.executorGenerationActive = false
    for (const processKey of this.kernelStatuses.keys())
      this.setKernelStatus(processKey, 'terminated')
    await this.executorLifecycleQueue
    const results = await Promise.allSettled(
      Array.from(this.ownedExecutors(), async ([executor, generation]) => {
        this.retiredExecutors.set(executor, generation)
        const result = await executor.shutdown()
        if (result.reaped) this.retiredExecutors.delete(executor)
        return result
      })
    )
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
    if (results.some((result) => result.status !== 'fulfilled' || !result.value.reaped))
      return { reaped: false }
    this.releaseMcpRpcConnection()
    await this.onKernelEpochsRetired?.(
      Array.from(this.kernelEpochs.values(), ({ ownership }) => ownership)
    )
    await this.retireKernelEpochs([...this.kernelEpochs.keys()], false)
    return { reaped: true }
  }

  async resolveMcpRpcConnection(
    resolver:
      | ((binding: {
          sessionId: string
          projectId: string
          agentFrameId: string
          attemptId?: string
          executionCwd: string
        }) => Promise<NotebookSessionMcpRpcConnection>)
      | undefined,
    epoch: NotebookKernelEpochOwnership
  ): Promise<NotebookSessionMcpRpcConnection | undefined> {
    if (this.kernelEpochs.get('repl')?.ownership !== epoch) {
      throw new Error('Notebook REPL epoch retired before capability acquisition.')
    }
    if (this.mcpRpcConnection?.epoch === epoch) return this.mcpRpcConnection.pending
    if (!resolver) return undefined
    const slot: NonNullable<typeof this.mcpRpcConnection> = {
      epoch,
      pending: Promise.resolve(undefined)
    }
    this.mcpRpcConnection = slot
    slot.pending = (async () => {
      const lane = notebookLaneScope(this.lane)
      let connection: NotebookSessionMcpRpcConnection
      try {
        connection = await resolver({
          sessionId: this.sessionId,
          projectId: this.projectId,
          agentFrameId: lane.agentFrameId,
          executionCwd: this.dataRoot,
          ...(lane.attemptId ? { attemptId: lane.attemptId } : {})
        })
      } catch {
        if (this.mcpRpcConnection !== slot || this.kernelEpochs.get('repl')?.ownership !== epoch) {
          throw new Error('Notebook REPL epoch retired during capability acquisition.')
        }
        this.mcpRpcConnection = undefined
        return undefined
      }
      if (this.mcpRpcConnection !== slot || this.kernelEpochs.get('repl')?.ownership !== epoch) {
        connection.release?.()
        throw new Error('Notebook REPL epoch retired during capability acquisition.')
      }
      slot.connection = connection
      return connection
    })()
    return slot.pending
  }

  retainControlInvocationConnection(
    controlInvocationId: string,
    connection: NotebookSessionMcpRpcConnection
  ): void {
    this.controlInvocationConnections.set(controlInvocationId, connection)
  }

  async completeControlInvocation(
    controlInvocationId: string,
    signal?: AbortSignal
  ): Promise<readonly TransientViewImage[]> {
    const connection = this.controlInvocationConnections.get(controlInvocationId)
    if (!connection) return []
    try {
      const images =
        (await connection.completeControlInvocation?.(controlInvocationId, signal)) ?? []
      // Shutdown may retire the connection while image analysis is settling.
      if (this.controlInvocationConnections.get(controlInvocationId) !== connection) return []
      if (images.length > 0) signal?.throwIfAborted()
      return images
    } catch (error) {
      if (this.controlInvocationConnections.get(controlInvocationId) !== connection) return []
      connection.discardControlInvocation?.(controlInvocationId)
      throw error
    } finally {
      this.finishControlInvocationConnection(controlInvocationId, connection)
    }
  }

  discardControlInvocation(controlInvocationId: string): void {
    const connection = this.controlInvocationConnections.get(controlInvocationId)
    if (!connection) return
    try {
      connection.discardControlInvocation?.(controlInvocationId)
    } finally {
      this.finishControlInvocationConnection(controlInvocationId, connection)
    }
  }

  private finishControlInvocationConnection(
    controlInvocationId: string,
    connection: NotebookSessionMcpRpcConnection
  ): void {
    if (this.controlInvocationConnections.get(controlInvocationId) !== connection) return
    this.controlInvocationConnections.delete(controlInvocationId)
    if (
      this.mcpRpcConnection?.connection !== connection &&
      !Array.from(this.controlInvocationConnections.values()).includes(connection)
    )
      connection.release?.()
  }

  releaseMcpRpcConnection(): void {
    const connections = new Set(this.controlInvocationConnections.values())
    if (this.mcpRpcConnection?.connection) connections.add(this.mcpRpcConnection.connection)
    this.mcpRpcConnection = undefined
    this.controlInvocationConnections.clear()
    const errors: unknown[] = []
    for (const connection of connections) {
      try {
        connection.release?.()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 0)
      throw new AggregateError(errors, 'Notebook RPC connection release failed.')
  }

  private requireCell(cellId: string): NotebookCell {
    const cell = this.cells.get(cellId)
    if (!cell) throw new Error(`Notebook cell not found: ${cellId}`)
    return cell
  }

  private assertActiveWrite(writeId: string, cellId: string): void {
    if (this.activeWriteValue?.writeId !== writeId || this.activeWriteValue.cellId !== cellId) {
      throw new Error('Notebook write lock is not active for this cell.')
    }
  }
}
