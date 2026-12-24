import { notebookFolderAccessPath } from '../../shared/notebook-folder-access'
import type { NotebookFolderAccessDecision, NotebookFolderAccessRequest } from './process-sandbox'
import { notebookExecutionIntent, notebookExecutionCredential } from './execution-intent'
import { createHash } from 'node:crypto'
import { resourceActivity } from '../resource-diagnostics/activity'
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { NotebookExecutionStopError } from '../../shared/notebook-execution-error'
import { directNotebookExecutionScope } from './direct-execution-approval'
import {
  NotebookExecutionAdmissionError,
  notebookExecutionAdmission,
  withNotebookExecutionAdmission,
  prepareNotebookExecution,
  guardNotebookExecutionAdmission
} from './execution-admission'
import {
  markTrustedNotebookBindingPermissionPrompts,
  readTrustedNotebookBindingPermissionPrompts
} from './runtime-binding-admission'

import type { Logger } from '@aipoch/diagnostics/node'
import {
  EnvironmentManifestPublicationError,
  EnvironmentStateTracker,
  prepareNotebookWorkloadCache,
  type EnvironmentCaptureTarget
} from '@aipoch/environment'
import {
  unavailableNotebookDependencyProjection,
  type NotebookDependencyInterpreter,
  type NotebookDependencyProjection
} from '@aipoch/notebook-analysis'
import type { NotebookSourceFileAccessContext } from '@aipoch/notebook-analysis/contracts'
import type { ExecutionFileEvidenceSummary } from '../../shared/execution-file-evidence'
import { isSameOrInsideLocalDirectory, type GrantedLocalRoot } from '../../shared/local-fs'
import { NOTEBOOK_SHELL_DEFAULT_TIMEOUT_MS } from '../../shared/notebook'
import type {
  ExecuteNotebookControlRequest,
  ExecuteShellRequest,
  NotebookCell,
  NotebookOutput,
  NotebookRunInputFile,
  NotebookRunProvenanceContext,
  NotebookRunRecord,
  NotebookRunSource,
  NotebookRunStatus,
  NotebookWorkingFile,
  RunNotebookCellRequest,
  ShellRuntimeBinding
} from '../../shared/notebook'
import type { NotebookLanguage } from '../../shared/notebook-language-contract'
import { getAppClaudeConfigDir } from '../settings/provider-env'
import { NotebookDataExecutionAdmissionOwner } from './data-execution-admission'
import type { NotebookHelperModuleHost, NotebookHelperModuleScope } from './helper-module-host'
import type { TransientViewImage } from './execution-model-contract'
import { HostViewImageError } from './host-view-image-service'
import { getNotebookInputRoot } from './input-staging'
import { notebookLaneKey, notebookLaneScope } from './lane-identity'
import { detectManagedRuntimeMutation } from './managed-runtime-guard'
import { NotebookRunSubmissionConflictError, getNotebookFileEvidenceLocation } from './repository'
import { NotebookRunTerminalizationOwner } from './run-terminalization'
import type {
  NotebookSessionAggregate,
  NotebookSessionExecutionResult,
  NotebookSessionMcpRpcConnection,
  NotebookSessionResolvedInterpreter,
  NotebookSessionRuntimeBinding
} from './session-aggregate'
import { notebookInterpreterIdentity } from './session-aggregate'
import {
  NotebookShellProcessAdapter,
  ShellPreparationError,
  buildShellEnv,
  type NotebookShellProcess
} from './shell-process'
import {
  hasIncompleteShellCleanup,
  retiredShellDispatchResult,
  type NotebookShellDispatchBinding,
  type NotebookShellResult
} from './shell-process-contract'
import {
  captureShellRuntimeBinding,
  defaultShellRuntimeBinding,
  shellRuntimePlatform
} from './shell-runtime'
import { startWorkingFileObservation } from './working-file-observer'

type NotebookControlResult = Pick<
  NotebookSessionExecutionResult,
  | 'stdout'
  | 'stderr'
  | 'traceback'
  | 'outputs'
  | 'truncated'
  | 'workingFiles'
  | 'fileEvidence'
  | 'executionStarted'
  | 'kernelDispatched'
  | 'recovery'
> & {
  runId?: string
  executionInvocationId?: string
  status: Exclude<NotebookRunStatus, 'queued' | 'running'>
  viewImages?: readonly TransientViewImage[]
  viewImageError?: 'evidence-unavailable'
}

type NotebookControlCompletionInterceptor = {
  intercept<T>(options: {
    context: {
      sessionId: string
      turnId: string
      controlInvocationGeneration: number
      toolInvocationId: string
      originatingTurnId?: string
      originatingUserMessageId?: string
      attachmentIds?: string[]
      artifactIds?: string[]
    }
    execute(): Promise<T>
  }): Promise<{ kind: 'deliver'; result: T } | { kind: 'captured' }>
}

class NotebookControlCompletionCapturedError extends Error {
  constructor() {
    super('Control tool completion was captured for specialist handoff.')
    this.name = 'NotebookControlCompletionCapturedError'
  }
}

type McpRpcConnectionBinding = {
  sessionId: string
  projectId: string
  agentFrameId: string
  attemptId?: string
  executionCwd: string
}
type McpRpcConnectionResolver = (
  binding: McpRpcConnectionBinding
) => Promise<NotebookSessionMcpRpcConnection>

type NotebookExecutionOwnerOptions = {
  requestFolderAccess?: (
    request: NotebookFolderAccessRequest
  ) => Promise<NotebookFolderAccessDecision>
  configRoot: string
  storageRoot: string
  runTerminalization: NotebookRunTerminalizationOwner
  dataExecutionAdmission: NotebookDataExecutionAdmissionOwner
  environmentStateTracker: Pick<EnvironmentStateTracker, 'prepareRun' | 'captureCompletedRun'>
  createEnvironmentCaptureTarget: (
    language: NotebookLanguage,
    environment: string,
    binding: NotebookSessionRuntimeBinding | undefined,
    resolvedInterpreter: NotebookSessionResolvedInterpreter | undefined,
    runtimeRoot: string
  ) => EnvironmentCaptureTarget
  setKernelStatus: (
    session: NotebookSessionAggregate,
    status: 'running' | 'idle',
    processKey: string
  ) => void
  persistRecoveredKernelIdle: (
    session: NotebookSessionAggregate,
    processKey: string
  ) => Promise<void>
  getMcpRpcConnectionResolver: () => McpRpcConnectionResolver | undefined
  notifyAvailable: (session: NotebookSessionAggregate, source: NotebookRunSource) => void
  projectDependencies: (
    session: NotebookSessionAggregate,
    run: NotebookRunRecord,
    interpreter?: NotebookDependencyInterpreter
  ) => Promise<NotebookDependencyProjection>
  sourceFileAccessContext?: (
    session: NotebookSessionAggregate,
    run: NotebookRunRecord
  ) => Promise<NotebookSourceFileAccessContext | undefined>
  reviewCode?: (
    session: NotebookSessionAggregate,
    run: NotebookRunRecord,
    context: NotebookSourceFileAccessContext | undefined,
    signal?: AbortSignal,
    permissionPrompts?: 'none'
  ) => Promise<void>
  prepareRuntimeSelection?: (
    session: NotebookSessionAggregate,
    language: NotebookLanguage,
    request: RunNotebookCellRequest,
    signal?: AbortSignal
  ) => Promise<void>
  helperModules: Pick<
    NotebookHelperModuleHost,
    'preflight' | 'plan' | 'commitInitialized' | 'loadedEvidence'
  >
  logger: Pick<Logger, 'error'> & Partial<Pick<Logger, 'info'>>
  platform?: NodeJS.Platform
  shellProcess?: NotebookShellProcess
  shellStopProcessId?: (identity: object) => string
  shellConcurrencyLimit?: number
  shellRuntimeBinding?: ShellRuntimeBinding
  getGrantedLocalRoots?: () => Promise<readonly GrantedLocalRoot[]>
}

const errorToExecutionResult = (error: unknown, cwd: string): NotebookSessionExecutionResult => {
  if (error instanceof NotebookExecutionStopError) throw error
  const message = error instanceof Error ? error.message : String(error)

  return {
    status: 'failed',
    kernelDispatched: false,
    ...(error instanceof NotebookExecutionAdmissionError
      ? { executionStarted: false, recovery: error.recovery }
      : {}),
    stdout: '',
    stderr: message,
    traceback: message,
    cwdAfter: cwd,
    outputs: [{ type: 'error', message, traceback: message }]
  }
}

const CANCELLED_MESSAGE = 'Run cancelled: the runtime was stopped while this cell was executing.'
const SHELL_CANCELLED_MESSAGE = 'Shell command was cancelled.'
const cancelledExecutionResult = (cwd: string): NotebookSessionExecutionResult => ({
  ...errorToExecutionResult(new Error(CANCELLED_MESSAGE), cwd),
  status: 'cancelled'
})

// Root runtime ownership is Session-scoped, but every durable Run still belongs to the authenticated
// conversation Frame that produced it. A renderer state read may have created the shared owner first.
const runAgentFrameId = (
  session: NotebookSessionAggregate,
  provenanceContext: NotebookRunProvenanceContext | undefined
): string => provenanceContext?.agentFrameId ?? notebookLaneScope(session.lane).agentFrameId

type ImmutableInputIdentity = Pick<
  NotebookRunInputFile,
  | 'inputFileVersionId'
  | 'sourceKind'
  | 'sourceFileId'
  | 'sourceProjectId'
  | 'sourceSessionId'
  | 'filename'
  | 'sizeBytes'
  | 'checksum'
> & {
  sourceVersionNumber: number | null
  contentType: string | null
}

const immutableInputIdentities = (
  inputs: readonly NotebookRunInputFile[] | undefined
): ImmutableInputIdentity[] =>
  (inputs ?? [])
    .map((input) => ({
      inputFileVersionId: input.inputFileVersionId,
      sourceKind: input.sourceKind,
      sourceFileId: input.sourceFileId,
      sourceVersionNumber: input.sourceVersionNumber ?? null,
      sourceProjectId: input.sourceProjectId,
      sourceSessionId: input.sourceSessionId,
      filename: input.filename,
      contentType: input.contentType ?? null,
      sizeBytes: input.sizeBytes,
      checksum: input.checksum
    }))
    .sort((left, right) => left.inputFileVersionId.localeCompare(right.inputFileVersionId))

const observationInputs = (
  admitted: readonly NotebookRunInputFile[] | undefined,
  historical: readonly NotebookRunInputFile[] | undefined
): { registeredInputFiles?: NotebookRunInputFile[] } => {
  const inputs = new Map<string, NotebookRunInputFile>()
  for (const input of [...(admitted ?? []), ...(historical ?? [])]) {
    const key = `${input.sourceKind}\0${input.inputFileVersionId}`
    if (!inputs.has(key)) inputs.set(key, input)
  }
  return inputs.size ? { registeredInputFiles: [...inputs.values()] } : {}
}

const dataRunFingerprint = (
  session: NotebookSessionAggregate,
  cell: Readonly<NotebookCell>,
  request: RunNotebookCellRequest,
  helperModuleIds: readonly string[] | undefined
): string =>
  createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        lane: notebookLaneKey(session.lane),
        code: cell.code,
        language: cell.language,
        ...(request.branchId === undefined ? {} : { branchId: request.branchId }),
        ...(request.background ? { executionMode: 'background' } : {}),
        timeoutMs: request.timeoutMs ?? null,
        source: request.source ?? 'agent',
        inputKind: request.inputKind ?? 'cell',
        provenanceContext: request.provenanceContext ?? null,
        allowedHelperSkillIds: [...(request.registeredHelperSkillIds ?? [])].sort(),
        inputFiles: immutableInputIdentities(request.registeredInputFiles),
        helperModuleIds: helperModuleIds ?? []
      })
    )
    .digest('hex')

const controlRunFingerprint = (
  session: NotebookSessionAggregate,
  request: ExecuteNotebookControlRequest
): string =>
  createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        lane: notebookLaneKey(session.lane),
        code: request.code,
        ...(request.background ? { executionMode: 'background' } : {}),
        timeoutMs: request.timeoutMs ?? null,
        provenanceContext: request.provenanceContext ?? null,
        inputFiles: immutableInputIdentities(request.registeredInputFiles)
      })
    )
    .digest('hex')

const shellRunFingerprint = (
  session: NotebookSessionAggregate,
  request: ExecuteShellRequest,
  frozenShellContext: NonNullable<NotebookRunRecord['frozenShellContext']>,
  runtimeBinding: ShellRuntimeBinding
): string =>
  createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        lane: notebookLaneKey(session.lane),
        command: request.command,
        ...(request.background ? { executionMode: 'background' } : {}),
        provenanceContext: request.provenanceContext ?? null,
        inputFiles: immutableInputIdentities(request.registeredInputFiles),
        frozenShellContext,
        runtimeBinding
      })
    )
    .digest('hex')

const controlResultFromRun = (run: NotebookRunRecord): NotebookControlResult => {
  if (run.status === 'queued' || run.status === 'running') {
    throw new Error(`REPL Run ${run.runId} has no terminal foreground result.`)
  }
  return {
    runId: run.runId,
    executionInvocationId: run.executionInvocationId,
    status: run.status,
    kernelDispatched: run.kernelDispatched,
    executionStarted: run.executionStarted,
    stdout: run.text.stdout,
    stderr: run.text.stderr,
    traceback: run.text.traceback,
    outputs: run.outputs,
    ...(run.truncated ? { truncated: true } : {}),
    workingFiles: run.workingFiles,
    fileEvidence: run.fileEvidence,
    ...(run.recovery ? { recovery: run.recovery } : {})
  }
}

const publicShellResult = (
  run: NotebookRunRecord,
  live?: Pick<NotebookShellResult, 'stdout' | 'stderr' | 'truncated'>
): NotebookShellResult => ({
  stdout: live?.stdout ?? run.text.stdout,
  stderr: live?.stderr ?? run.text.stderr,
  exitCode: run.exitCode ?? null,
  ...(run.exitCode == null || run.shellCommandState || run.shellCleanupFailure
    ? { status: run.status }
    : {}),
  ...(run.shellCommandState ? { shellCommandState: run.shellCommandState } : {}),
  ...(run.shellCleanupFailure ? { shellCleanupFailure: run.shellCleanupFailure } : {}),
  executionStarted: run.executionStarted,
  kernelDispatched: run.kernelDispatched,
  ...(run.shellRuntimeStatus ? { runtimeStatus: run.shellRuntimeStatus } : {}),
  runId: run.runId,
  ...(run.shellErrorCode ? { errorCode: run.shellErrorCode } : {}),
  ...(run.recovery ? { recovery: run.recovery } : {}),
  ...((live ? live.truncated : run.truncated) ? { truncated: true } : {})
})

type ShellQueueWaiter = {
  sessionId: string
  signal?: AbortSignal
  resolve: (lease: ShellAdmissionLease) => void
  reject: (reason?: unknown) => void
  abort?: () => void
}

type ShellAdmissionLease = Readonly<{
  slot: number
  limit: number
  release: () => void
}>

class BoundedShellAdmission {
  private readonly activeSlotsByProject = new Map<string, Set<number>>()
  private readonly activeSessionsByProject = new Map<string, Set<string>>()
  private readonly queuedByProject = new Map<string, ShellQueueWaiter[]>()

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('Shell concurrency limit must be a positive integer.')
    }
  }

  acquire(
    projectId: string,
    sessionId: string,
    signal?: AbortSignal
  ): Promise<ShellAdmissionLease> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    const activeSlots = this.activeSlotsByProject.get(projectId) ?? new Set<number>()
    const activeSessions = this.activeSessionsByProject.get(projectId) ?? new Set<string>()
    if (activeSlots.size < this.limit && !activeSessions.has(sessionId)) {
      const slot = this.nextAvailableSlot(activeSlots)
      activeSlots.add(slot)
      activeSessions.add(sessionId)
      this.activeSlotsByProject.set(projectId, activeSlots)
      this.activeSessionsByProject.set(projectId, activeSessions)
      return Promise.resolve(this.lease(projectId, sessionId, slot))
    }
    return new Promise<ShellAdmissionLease>((resolve, reject) => {
      const waiter: ShellQueueWaiter = { sessionId, signal, resolve, reject }
      waiter.abort = () => {
        const queue = this.queuedByProject.get(projectId)
        const index = queue?.indexOf(waiter) ?? -1
        if (index >= 0) queue?.splice(index, 1)
        if (queue?.length === 0) this.queuedByProject.delete(projectId)
        reject(signal?.reason)
      }
      signal?.addEventListener('abort', waiter.abort, { once: true })
      const queue = this.queuedByProject.get(projectId) ?? []
      queue.push(waiter)
      this.queuedByProject.set(projectId, queue)
    })
  }

  private nextAvailableSlot(activeSlots: ReadonlySet<number>): number {
    for (let slot = 1; slot <= this.limit; slot += 1) {
      if (!activeSlots.has(slot)) return slot
    }
    throw new Error('Shell concurrency slot accounting exceeded its configured limit.')
  }

  private lease(projectId: string, sessionId: string, slot: number): ShellAdmissionLease {
    return { slot, limit: this.limit, release: this.releaseOnce(projectId, sessionId, slot) }
  }

  private releaseOnce(projectId: string, sessionId: string, slot: number): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const activeSlots = this.activeSlotsByProject.get(projectId)
      const activeSessions = this.activeSessionsByProject.get(projectId)
      activeSlots?.delete(slot)
      activeSessions?.delete(sessionId)
      const queue = this.queuedByProject.get(projectId)
      while (queue && queue.length > 0 && activeSlots && activeSlots.size < this.limit) {
        const index = queue.findIndex((waiter) => !activeSessions?.has(waiter.sessionId))
        if (index < 0) break
        const [waiter] = queue.splice(index, 1)
        if (!waiter) break
        waiter.signal?.removeEventListener('abort', waiter.abort!)
        if (waiter.signal?.aborted) continue
        const nextSlot = this.nextAvailableSlot(activeSlots)
        activeSlots.add(nextSlot)
        activeSessions?.add(waiter.sessionId)
        waiter.resolve(this.lease(projectId, waiter.sessionId, nextSlot))
      }
      if (queue?.length === 0) this.queuedByProject.delete(projectId)
      if (activeSlots?.size === 0) this.activeSlotsByProject.delete(projectId)
      if (activeSessions?.size === 0) this.activeSessionsByProject.delete(projectId)
    }
  }

  capacity(): number {
    return this.limit
  }
}

class NotebookExecutionOwner {
  private readonly shellProcess: NotebookShellProcess
  private readonly shellAdmission: BoundedShellAdmission
  private readonly shellRuntimeBinding: ShellRuntimeBinding
  private controlCompletionInterceptor: NotebookControlCompletionInterceptor | undefined
  private readonly activeDataSubmissions = new Map<
    string,
    {
      fingerprint: string
      admitted: Promise<NotebookRunRecord>
      promise: Promise<{
        run: NotebookRunRecord
        dependencyProjection: NotebookDependencyProjection
      }>
    }
  >()
  private readonly activeControlSubmissions = new Map<
    string,
    {
      fingerprint: string
      admitted: Promise<NotebookRunRecord>
      executionSettled: Promise<unknown>
      promise: Promise<NotebookControlResult>
    }
  >()
  // Keeps only the latest terminal foreground result per REPL lane. Durable Run history remains the
  // canonical result; this bounded transient copy preserves view-image blocks when a lost local-RPC
  // response retries the same authorized submission during the active app lifetime.
  private readonly completedControlSubmissions = new Map<
    string,
    {
      submissionIdentity: string
      fingerprint: string
      result: NotebookControlResult
    }
  >()
  private readonly activeShellSubmissions = new Map<
    string,
    {
      fingerprint: string
      admitted: Promise<NotebookRunRecord>
      promise: Promise<NotebookShellResult>
    }
  >()
  private readonly liveShellRuns = new Map<
    string,
    {
      projectId: string
      sessionId: string
      laneKey: string
      controller: AbortController
      settled: Promise<boolean>
      requestCancellation: (reason: unknown) => Promise<void>
    }
  >()
  private shellAdmissionGlobalFences = 0
  private readonly shellAdmissionProjectFences = new Map<string, number>()
  private readonly shellAdmissionSessionFences = new Map<string, number>()
  private readonly shellAdmissionLaneFences = new Map<string, number>()

  constructor(private readonly options: NotebookExecutionOwnerOptions) {
    this.shellProcess = options.shellProcess ?? new NotebookShellProcessAdapter(options.platform)
    this.shellAdmission = new BoundedShellAdmission(options.shellConcurrencyLimit ?? 6)
    this.shellRuntimeBinding = captureShellRuntimeBinding(
      options.shellRuntimeBinding ?? defaultShellRuntimeBinding(options.platform)
    )
  }

  private inputRoot(session: NotebookSessionAggregate): string {
    return getNotebookInputRoot(this.options.storageRoot, session.projectId, session.sessionId)
  }

  private fileEvidenceLocation(session: NotebookSessionAggregate): {
    fileEvidenceStorageRoot: string
    fileEvidenceRoot: string
    fileEvidenceStoragePrefix: string
  } {
    const location = getNotebookFileEvidenceLocation(
      this.options.storageRoot,
      session.projectId,
      session.sessionId,
      session.lane
    )
    return {
      fileEvidenceStorageRoot: this.options.storageRoot,
      fileEvidenceRoot: location.root,
      fileEvidenceStoragePrefix: location.storageKeyPrefix
    }
  }

  fenceShellRuns(scope: {
    projectId?: string
    sessionId?: string
    laneKey?: string
    global?: boolean
  }): () => void {
    if (scope.global) {
      this.shellAdmissionGlobalFences += 1
      let released = false
      return () => {
        if (released) return
        released = true
        this.shellAdmissionGlobalFences -= 1
      }
    }
    const entry = scope.laneKey
      ? ([this.shellAdmissionLaneFences, scope.laneKey] as const)
      : scope.sessionId
        ? ([this.shellAdmissionSessionFences, scope.sessionId] as const)
        : scope.projectId
          ? ([this.shellAdmissionProjectFences, scope.projectId] as const)
          : undefined
    if (!entry) throw new Error('Shell admission fence requires a scope.')
    const [fences, key] = entry
    fences.set(key, (fences.get(key) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (fences.get(key) ?? 1) - 1
      if (remaining === 0) fences.delete(key)
      else fences.set(key, remaining)
    }
  }

  private assertShellAdmissionAvailable(session: NotebookSessionAggregate): void {
    if (
      this.shellAdmissionGlobalFences > 0 ||
      this.shellAdmissionProjectFences.has(session.projectId) ||
      this.shellAdmissionSessionFences.has(session.sessionId) ||
      this.shellAdmissionLaneFences.has(notebookLaneKey(session.lane))
    ) {
      throw new Error('Notebook Shell admission is closed for teardown.')
    }
  }

  async cancelShellRuns(
    scope: { projectId?: string; sessionId?: string; laneKey?: string; runId?: string },
    reason: unknown
  ): Promise<{ reaped: boolean }> {
    const runs = Array.from(this.liveShellRuns.entries())
      .filter(
        ([runId, run]) =>
          (scope.runId === undefined || runId === scope.runId) &&
          (scope.projectId === undefined || run.projectId === scope.projectId) &&
          (scope.sessionId === undefined || run.sessionId === scope.sessionId) &&
          (scope.laneKey === undefined || run.laneKey === scope.laneKey)
      )
      .map(([, run]) => run)
    const cancellationWrites = await Promise.allSettled(
      runs.map((run) => run.requestCancellation(reason))
    )
    for (const run of runs) run.controller.abort(reason)
    const settlements = await Promise.allSettled(runs.map((run) => run.settled))
    const shellShutdown =
      scope.runId === undefined ? await this.shellProcess.shutdown?.(scope) : undefined
    const failures = cancellationWrites.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Shell cancellation intent could not be persisted.')
    }
    return {
      reaped:
        shellShutdown?.reaped !== false &&
        settlements.every((result) => result.status === 'fulfilled' && result.value)
    }
  }

  setControlCompletionInterceptor(
    interceptor: NotebookControlCompletionInterceptor | undefined
  ): void {
    this.controlCompletionInterceptor = interceptor
  }
  async executeDataCell(
    session: NotebookSessionAggregate,
    request: RunNotebookCellRequest,
    signal?: AbortSignal,
    helperModuleIds?: readonly string[],
    onAdmitted?: (run: NotebookRunRecord) => void
  ): Promise<{ run: NotebookRunRecord; dependencyProjection: NotebookDependencyProjection }> {
    // Snapshot caller-owned inputs before the first queue/preparation/persistence wait.
    // The host-owned input lease stays live so resolver access reaches the completed run.
    const { registeredInputFiles, ...submittedRequest } = request
    const frozenRequest = markTrustedNotebookBindingPermissionPrompts(
      { ...structuredClone(submittedRequest), registeredInputFiles },
      readTrustedNotebookBindingPermissionPrompts(request)
    )
    const executionAdmission = notebookExecutionAdmission(request)
    const executionRequest = executionAdmission
      ? withNotebookExecutionAdmission(frozenRequest, executionAdmission)
      : frozenRequest
    const executionHelperIds = helperModuleIds?.slice()
    return session.withCellExecution(executionRequest.cellId, async (cell) => {
      const submissionFingerprint = dataRunFingerprint(
        session,
        cell,
        executionRequest,
        executionHelperIds
      )
      let runId: string | undefined
      const submissionIdentity =
        executionRequest.executionInvocationId ??
        (runId = this.options.runTerminalization.allocateRunIdentity().runId)
      const submissionKey = `${notebookLaneKey(session.lane)}:${submissionIdentity}`
      const active = this.activeDataSubmissions.get(submissionKey)
      if (active) {
        if (active.fingerprint !== submissionFingerprint) {
          throw new NotebookRunSubmissionConflictError(submissionIdentity)
        }
        if (onAdmitted) void active.admitted.then(onAdmitted, () => undefined)
        return active.promise
      }
      let resolveAdmitted!: (run: NotebookRunRecord) => void
      let rejectAdmitted!: (error: unknown) => void
      const admitted = new Promise<NotebookRunRecord>((resolve, reject) => {
        resolveAdmitted = resolve
        rejectAdmitted = reject
      })
      // The admission promise is an internal replay seam. The primary execution promise remains the
      // public error surface, so admission failures must not become unhandled when no retry is waiting.
      void admitted.catch(() => undefined)
      const promise = resourceActivity
        .run(async () => {
          if (executionRequest.executionInvocationId) {
            const existing = await this.options.runTerminalization.findSubmission(
              session,
              submissionIdentity
            )
            if (existing) {
              if (existing.submissionFingerprint !== submissionFingerprint) {
                throw new NotebookRunSubmissionConflictError(submissionIdentity)
              }
              resolveAdmitted(existing)
              onAdmitted?.(existing)
              const dependencyProjection = await this.options
                .projectDependencies(session, existing)
                .catch(() => unavailableNotebookDependencyProjection([existing]))
              return { run: existing, dependencyProjection }
            }
          }
          runId ??= this.options.runTerminalization.allocateRunIdentity().runId
          return this.executeDataCellDurable(
            session,
            cell,
            executionRequest,
            runId,
            submissionIdentity,
            submissionFingerprint,
            signal,
            executionHelperIds,
            (run) => {
              resolveAdmitted(run)
              onAdmitted?.(run)
            }
          )
        })
        .catch((error) => {
          rejectAdmitted(error)
          throw error
        })
      const entry = { fingerprint: submissionFingerprint, admitted, promise }
      this.activeDataSubmissions.set(submissionKey, entry)
      try {
        return await promise
      } finally {
        if (this.activeDataSubmissions.get(submissionKey) === entry) {
          this.activeDataSubmissions.delete(submissionKey)
        }
      }
    })
  }

  private async executeDataCellDurable(
    session: NotebookSessionAggregate,
    cell: Readonly<NotebookCell>,
    request: RunNotebookCellRequest,
    runId: string,
    submissionIdentity: string,
    submissionFingerprint: string,
    signal?: AbortSignal,
    helperModuleIds?: readonly string[],
    onAdmitted?: (run: NotebookRunRecord) => void
  ): Promise<{ run: NotebookRunRecord; dependencyProjection: NotebookDependencyProjection }> {
    const directScope = directNotebookExecutionScope.getStore()
    if ((request.source ?? 'agent') === 'agent') {
      await this.options.prepareRuntimeSelection?.(session, cell.language, request, signal)
    }
    const admittedAt = Date.now()
    const executionCount = session.nextExecutionCount()
    const cwdBefore = session.cwd
    const admission = await this.options.dataExecutionAdmission.admit(
      session,
      cell,
      (request.source ?? 'agent') === 'agent'
    )
    const { environment, processKey } = admission.route
    const { binding, resolvedInterpreter } = admission
    const kernelEpoch = session.kernelEpoch(
      processKey,
      false,
      notebookInterpreterIdentity(resolvedInterpreter)
    )
    const kernelEpochId = kernelEpoch.id
    const helperModuleScope: NotebookHelperModuleScope = {
      projectId: request.projectId,
      sessionId: request.sessionId,
      ...(request.executionInvocationId && request.registeredHelperSkillIds
        ? { allowedSkillIds: request.registeredHelperSkillIds }
        : {})
    }
    const helperRequest = await this.options.helperModules.preflight(
      cell.language,
      helperModuleIds,
      kernelEpoch,
      helperModuleScope
    )
    await this.options.helperModules.plan(kernelEpoch, helperRequest)
    const queuedRun: NotebookRunRecord = {
      runId,
      executionMode: request.background ? 'background' : 'foreground',
      submissionIdentity,
      submissionFingerprint,
      admittedAt,
      kernelEpochId,
      ...(request.executionInvocationId
        ? { executionInvocationId: request.executionInvocationId }
        : {}),
      cellId: cell.id,
      source: request.source ?? 'agent',
      inputKind: request.inputKind ?? 'cell',
      kernelKind: cell.language,
      script: cell.code,
      status: 'queued',
      startedAt: admittedAt,
      cwdBefore,
      executionCount,
      environment,
      ...(binding?.source === 'external' ? { runtimeId: binding.runtimeId } : {}),
      // Direct branch ownership does not grant frame or prompt provenance.
      ...(directScope ? { messageBranchId: directScope.branchId } : {}),
      ...request.provenanceContext,
      agentFrameId: runAgentFrameId(session, request.provenanceContext),
      text: { stdout: '', stderr: '', traceback: '', plain: [] },
      outputs: [],
      workingFiles: [],
      inputFiles: request.provenanceContext ? (request.registeredInputFiles ?? []) : []
    }
    queuedRun.frozenPermissionScope = {
      allowedHelperSkillIds: [...(request.registeredHelperSkillIds ?? [])].sort()
    }
    queuedRun.frozenRuntimeTarget = {
      language: cell.language,
      environment,
      processKey,
      ...(binding?.runtimeId ? { runtimeId: binding.runtimeId } : {}),
      ...(binding?.source ? { source: binding.source } : {}),
      ...(binding?.interpreterPath ? { interpreterPath: binding.interpreterPath } : {}),
      ...(resolvedInterpreter?.command ? { command: resolvedInterpreter.command } : {}),
      ...(resolvedInterpreter?.args ? { args: [...resolvedInterpreter.args] } : {}),
      ...(resolvedInterpreter?.condaPrefix ? { condaPrefix: resolvedInterpreter.condaPrefix } : {})
    }
    if (!existsSync(cwdBefore)) {
      this.options.logger.error('session working directory is missing before execution', {
        sessionId: session.sessionId
      })
    }
    if (directScope) await directScope.assertActiveBranch()
    signal?.throwIfAborted()
    const durableAdmission = await this.options.runTerminalization.admit({
      session,
      queuedRun,
      signal
    })
    if (!durableAdmission.admitted) {
      onAdmitted?.(durableAdmission.run)
      const dependencyProjection = await this.options
        .projectDependencies(session, durableAdmission.run, resolvedInterpreter)
        .catch(() => unavailableNotebookDependencyProjection([durableAdmission.run]))
      return { run: durableAdmission.run, dependencyProjection }
    }
    onAdmitted?.(durableAdmission.run)
    this.options.notifyAvailable(session, request.source ?? 'agent')

    try {
      return await session.enqueueExecution(
        processKey,
        async () => {
          // Admission freezes the target and inputs, not the process or directory that survives
          // preceding executions. A termination may have arrived after this entry joined the FIFO.
          await session.drainExecutorLifecycle()
          const cwdBefore = session.cwd
          const kernelStatusBefore = session.kernelStatus(processKey)
          const kernelWasTerminated =
            session.isKernelTerminated(processKey) || kernelStatusBefore === 'terminated'
          // A failed idle write leaves durable termination behind even if this epoch is live.
          const durableTerminationPending = session.hasDurableKernelTermination(processKey)
          const kernelEpoch = session.kernelEpoch(
            processKey,
            kernelWasTerminated,
            notebookInterpreterIdentity(resolvedInterpreter)
          )
          const kernelEpochId = kernelEpoch.id
          const executionAdmission = guardNotebookExecutionAdmission(
            notebookExecutionAdmission(request),
            signal,
            () => {
              if (
                session.currentKernelEpochId(processKey) !== kernelEpochId ||
                !isDeepStrictEqual(session.runtimeBinding(cell.language), binding)
              ) {
                throw new Error(
                  'Notebook runtime changed before dispatch. Retry against the current runtime.'
                )
              }
            }
          )
          const executionRun = {
            ...durableAdmission.run,
            inputFiles: queuedRun.inputFiles,
            cwdBefore,
            kernelEpochId
          }
          const kernelMarkedRunning = admission.rejection === undefined
          let executedOnLiveKernel = true
          let reachedExecutor = false
          const terminalized = await this.options.runTerminalization.runAdmitted({
            session,
            historicalInputCandidates: request.historicalInputCandidates,
            // Admission freezes the exact Version identities. The request-owned copies retain only
            // the monotonic access association gathered while that frozen Version is resolved.
            queuedRun: executionRun,
            startLive: () => {
              session.markCellRunning(cell.id, runId, executionCount)
              if (kernelMarkedRunning) {
                session.clearKernelTerminated(processKey)
                this.options.setKernelStatus(session, 'running', processKey)
              }
            },
            invoke: () =>
              this.options.dataExecutionAdmission.runShared(
                session,
                admission,
                async (rejection): Promise<NotebookSessionExecutionResult> => {
                  if (rejection !== undefined) {
                    executedOnLiveKernel = false
                    return errorToExecutionResult(rejection, cwdBefore)
                  }
                  const target = this.options.createEnvironmentCaptureTarget(
                    cell.language,
                    environment,
                    binding,
                    resolvedInterpreter,
                    session.runtimeRoot
                  )
                  let environmentRunStart
                  try {
                    environmentRunStart =
                      await this.options.environmentStateTracker.prepareRun(target)
                  } catch (error) {
                    executedOnLiveKernel = false
                    return errorToExecutionResult(error, cwdBefore)
                  }
                  const helperPlan = await this.options.helperModules.plan(
                    kernelEpoch,
                    helperRequest
                  )
                  const sourceFileAccessContext = await this.options
                    .sourceFileAccessContext?.(session, executionRun)
                    .catch(() => undefined)
                  await this.options.reviewCode?.(
                    session,
                    executionRun,
                    sourceFileAccessContext,
                    signal,
                    readTrustedNotebookBindingPermissionPrompts(request)
                  )
                  try {
                    await prepareNotebookExecution(request, 'dispatch')
                  } catch (error) {
                    if (error instanceof NotebookExecutionAdmissionError)
                      return errorToExecutionResult(error, cwdBefore)
                    throw error
                  }
                  if (directScope) {
                    try {
                      await directScope.assertActiveBranch()
                    } catch (error) {
                      executedOnLiveKernel = false
                      return errorToExecutionResult(error, cwdBefore)
                    }
                  }
                  signal?.throwIfAborted()
                  if (
                    session.currentKernelEpochId(processKey) !== kernelEpochId ||
                    !isDeepStrictEqual(session.runtimeBinding(cell.language), binding)
                  ) {
                    throw new Error(
                      'Notebook runtime changed while code approval was pending. Retry against the current runtime.'
                    )
                  }
                  reachedExecutor = true
                  let executionResult = await session
                    .execute({
                      executionAdmission,
                      runId,
                      kernelEpochId,
                      code: durableAdmission.run.script,
                      ...(helperPlan.injections.length
                        ? { helperModules: helperPlan.injections }
                        : {}),
                      cwd: cwdBefore,
                      language: cell.language,
                      environment,
                      notebookSessionRoot: session.notebookSessionRoot,
                      inputRoot: this.inputRoot(session),
                      dataRoot: session.dataRoot,
                      ...this.fileEvidenceLocation(session),
                      runtimeRoot: session.runtimeRoot,
                      protectedDirs: [
                        getAppClaudeConfigDir(this.options.configRoot),
                        ...helperPlan.protectedGenerationRoots
                      ],
                      timeoutMs: request.timeoutMs,
                      signal,
                      resolvedInterpreter,
                      sessionId: session.sessionId,
                      projectId: session.projectId,
                      inputRunLeaseId: request.inputRunLeaseId,
                      ...observationInputs(
                        durableAdmission.run.inputFiles,
                        request.historicalInputCandidates
                      ),
                      ...(sourceFileAccessContext ? { sourceFileAccessContext } : {})
                    })
                    .catch((error: unknown) => {
                      if (error instanceof NotebookExecutionStopError) throw error
                      if (error instanceof NotebookExecutionAdmissionError)
                        return errorToExecutionResult(error, cwdBefore)
                      executedOnLiveKernel = false
                      const fallback =
                        session.consumeForceStopped(processKey) || signal?.aborted
                          ? cancelledExecutionResult(cwdBefore)
                          : errorToExecutionResult(error, cwdBefore)
                      return { ...fallback, kernelDispatched: true }
                    })
                  const forceStopped = session.consumeForceStopped(processKey)
                  if (forceStopped && executionResult.status !== 'completed') {
                    executionResult = {
                      ...cancelledExecutionResult(cwdBefore),
                      kernelDispatched: executionResult.kernelDispatched ?? true
                    }
                  }
                  this.options.helperModules.commitInitialized(
                    kernelEpoch,
                    executionResult.helperModulesInitialized ?? []
                  )
                  const resultWithEvidence = {
                    ...executionResult,
                    ...this.options.helperModules.loadedEvidence(kernelEpoch)
                  }
                  const result =
                    resultWithEvidence.kernelDispatched === undefined
                      ? { ...resultWithEvidence, kernelDispatched: true }
                      : resultWithEvidence
                  if (result.status !== 'completed') return result
                  try {
                    const capture = await this.options.environmentStateTracker.captureCompletedRun(
                      target,
                      result.environmentOverlay,
                      environmentRunStart,
                      {
                        sessionRoot: session.notebookSessionRoot,
                        searchRoots: [result.cwdAfter ?? cwdBefore, session.notebookSessionRoot]
                      }
                    )
                    return {
                      ...result,
                      environmentCapture: {
                        state:
                          capture.manifest.captureStatus === 'complete' ? 'available' : 'partial',
                        manifestChecksum: capture.checksum,
                        ...(capture.manifest.warnings?.length
                          ? { warnings: [...capture.manifest.warnings] }
                          : {})
                      },
                      environmentManifest: capture.manifest,
                      environmentManifestChecksum: capture.checksum,
                      environmentLock: capture.environmentLock
                    }
                  } catch (error) {
                    return {
                      ...result,
                      environmentCapture: {
                        state: 'unavailable',
                        reason:
                          error instanceof EnvironmentManifestPublicationError
                            ? 'environment-manifest-publication-failed'
                            : 'environment-capture-failed'
                      }
                    }
                  }
                }
              ),
            settleLive: (result) => {
              session.completeCellRun(cell.id, result.status, result.cwdAfter ?? cwdBefore)
              // Live activity ends even if either Run write fails. Only settle this process epoch's
              // running state; lifecycle transitions (termination, restart, error) own their own status.
              if (
                kernelMarkedRunning &&
                session.currentKernelEpochId(processKey) === kernelEpochId &&
                session.kernelStatus(processKey) === 'running' &&
                !session.isKernelTerminated(processKey) &&
                (executedOnLiveKernel || !reachedExecutor)
              ) {
                if (
                  !reachedExecutor &&
                  (kernelWasTerminated ||
                    (kernelStatusBefore === undefined && durableTerminationPending))
                ) {
                  session.markKernelTerminated(processKey)
                  session.setKernelStatus(processKey, 'terminated')
                } else if (!reachedExecutor && kernelStatusBefore === 'error') {
                  session.setKernelStatus(processKey, 'error')
                } else {
                  this.options.setKernelStatus(session, 'idle', processKey)
                }
              }
            }
          })
          const run = terminalized.run
          if (
            reachedExecutor &&
            terminalized.result?.kernelDispatched !== false &&
            (kernelWasTerminated || durableTerminationPending) &&
            session.currentKernelEpochId(processKey) === kernelEpochId &&
            session.kernelStatus(processKey) === 'idle' &&
            !session.isKernelTerminated(processKey)
          ) {
            await this.options.persistRecoveredKernelIdle(session, processKey)
          }
          const dependencyProjection = await this.options
            .projectDependencies(session, run, resolvedInterpreter)
            .catch(() => unavailableNotebookDependencyProjection([run]))
          return { run, dependencyProjection }
        },
        signal
      )
    } catch (error) {
      if (error instanceof NotebookExecutionStopError || !signal?.aborted) throw error
      const run = await this.options.runTerminalization.cancelQueued(
        session,
        durableAdmission.run,
        signal.reason
      )
      if (run.status === 'queued' || run.status === 'running') {
        throw new Error(`Notebook queued cancellation lost its terminal race: ${run.runId}`)
      }
      session.markCellRunning(cell.id, runId, executionCount)
      session.completeCellRun(cell.id, run.status, run.cwdAfter ?? cwdBefore)
      if (!request.background) throw signal.reason
      const dependencyProjection = await this.options
        .projectDependencies(session, run, resolvedInterpreter)
        .catch(() => unavailableNotebookDependencyProjection([run]))
      return { run, dependencyProjection }
    }
  }
  async executeControl(
    session: NotebookSessionAggregate,
    request: ExecuteNotebookControlRequest,
    signal?: AbortSignal,
    onAdmitted?: (run: NotebookRunRecord) => void,
    onExecutionSettled?: (error?: unknown) => void
  ): Promise<NotebookControlResult> {
    const submissionFingerprint = controlRunFingerprint(session, request)
    const initialIdentity = request.executionInvocationId
      ? undefined
      : this.options.runTerminalization.allocateRunIdentity()
    const submissionIdentity = request.executionInvocationId ?? initialIdentity!.runId
    const laneKey = notebookLaneKey(session.lane)
    const submissionKey = `${laneKey}:${submissionIdentity}`
    const active = this.activeControlSubmissions.get(submissionKey)
    if (active) {
      if (active.fingerprint !== submissionFingerprint) {
        throw new NotebookRunSubmissionConflictError(submissionIdentity)
      }
      if (onAdmitted) void active.admitted.then(onAdmitted, () => undefined)
      if (onExecutionSettled) void active.executionSettled.then(onExecutionSettled)
      return active.promise
    }
    const completed = this.completedControlSubmissions.get(laneKey)
    if (
      !request.background &&
      request.executionInvocationId &&
      completed?.submissionIdentity === submissionIdentity
    ) {
      if (completed.fingerprint !== submissionFingerprint) {
        throw new NotebookRunSubmissionConflictError(submissionIdentity)
      }
      onExecutionSettled?.()
      return completed.result
    }

    let resolveAdmitted!: (run: NotebookRunRecord) => void
    let rejectAdmitted!: (error: unknown) => void
    const admitted = new Promise<NotebookRunRecord>((resolve, reject) => {
      resolveAdmitted = resolve
      rejectAdmitted = reject
    })
    void admitted.catch(() => undefined)
    let resolveExecutionSettled!: (error?: unknown) => void
    const executionSettled = new Promise<unknown>((resolve) => {
      resolveExecutionSettled = resolve
    })
    if (onExecutionSettled) void executionSettled.then(onExecutionSettled)
    const promise = resourceActivity
      .run(async () => {
        if (request.executionInvocationId) {
          const existing = await this.options.runTerminalization.findSubmission(
            session,
            submissionIdentity
          )
          if (existing) {
            if (existing.submissionFingerprint !== submissionFingerprint) {
              throw new NotebookRunSubmissionConflictError(submissionIdentity)
            }
            resolveAdmitted(existing)
            onAdmitted?.(existing)
            return controlResultFromRun(existing)
          }
        }
        const identity = initialIdentity ?? this.options.runTerminalization.allocateRunIdentity()
        return this.executeControlDurable(
          session,
          request,
          identity.runId,
          identity.sequence,
          submissionIdentity,
          submissionFingerprint,
          signal,
          (run) => {
            resolveAdmitted(run)
            onAdmitted?.(run)
          },
          resolveExecutionSettled
        )
      })
      .catch((error) => {
        rejectAdmitted(error)
        throw error
      })
    const entry = { fingerprint: submissionFingerprint, admitted, executionSettled, promise }
    this.activeControlSubmissions.set(submissionKey, entry)
    try {
      const result = await promise
      if (!request.background && request.executionInvocationId) {
        this.completedControlSubmissions.set(laneKey, {
          submissionIdentity,
          fingerprint: submissionFingerprint,
          result
        })
      }
      return result
    } finally {
      resolveExecutionSettled()
      if (this.activeControlSubmissions.get(submissionKey) === entry) {
        this.activeControlSubmissions.delete(submissionKey)
      }
    }
  }

  private async executeControlDurable(
    session: NotebookSessionAggregate,
    request: ExecuteNotebookControlRequest,
    controlInvocationId: string,
    controlInvocationGeneration: number,
    submissionIdentity: string,
    submissionFingerprint: string,
    signal?: AbortSignal,
    onAdmitted?: (run: NotebookRunRecord) => void,
    onExecutionSettled?: (error?: unknown) => void
  ): Promise<NotebookControlResult> {
    const admittedAt = Date.now()
    const kernelEpochId = session.currentKernelEpochId('repl')
    const queuedRun: NotebookRunRecord = {
      runId: controlInvocationId,
      executionMode: request.background ? 'background' : 'foreground',
      submissionIdentity,
      submissionFingerprint,
      admittedAt,
      kernelEpochId,
      ...(request.executionInvocationId
        ? { executionInvocationId: request.executionInvocationId }
        : {}),
      cellId: `repl-${controlInvocationId}`,
      source: 'agent',
      inputKind: 'cell',
      kernelKind: 'repl',
      replPersistentBindings: true,
      script: request.code,
      status: 'queued',
      startedAt: admittedAt,
      cwdBefore: session.cwd,
      ...request.provenanceContext,
      agentFrameId: runAgentFrameId(session, request.provenanceContext),
      text: { stdout: '', stderr: '', traceback: '', plain: [] },
      outputs: [],
      artifacts: [],
      workingFiles: [],
      inputFiles: request.provenanceContext ? (request.registeredInputFiles ?? []) : []
    }
    queuedRun.frozenRuntimeTarget = {
      language: 'repl',
      environment: 'control-plane',
      processKey: 'repl'
    }

    signal?.throwIfAborted()
    const blockedMutation = detectManagedRuntimeMutation({
      source: request.code,
      surface: 'repl',
      runtimeRoot: session.runtimeRoot,
      cwd: session.cwd,
      platform: this.options.platform
    })
    const durableAdmission = await this.options.runTerminalization.admit({
      session,
      queuedRun,
      signal
    })
    onAdmitted?.(durableAdmission.run)
    if (!durableAdmission.admitted) return controlResultFromRun(durableAdmission.run)
    this.options.notifyAvailable(session, 'agent')

    const rawRun = (async (): Promise<NotebookControlResult> => {
      try {
        return await session.enqueueControl(
          () =>
            this.executeControlExclusive(
              session,
              request,
              durableAdmission.run,
              controlInvocationGeneration,
              blockedMutation,
              signal
            ),
          signal
        )
      } catch (error) {
        if (!signal?.aborted || error !== signal.reason) throw error
        const run = await this.options.runTerminalization.cancelQueued(
          session,
          durableAdmission.run,
          signal.reason
        )
        return controlResultFromRun(run)
      }
    })().then(
      (result) => {
        // Release the execution drain before handoff, which may itself wait for turn cleanup.
        onExecutionSettled?.()
        return result
      },
      (error: unknown) => {
        onExecutionSettled?.(error)
        throw error
      }
    )

    try {
      // The completion gate deliberately stays outside enqueueControl: an approved continuation may
      // re-enter this same Session and must not deadlock behind the old invocation's handoff.
      const interceptor = request.background ? undefined : this.controlCompletionInterceptor
      let result: NotebookControlResult
      if (!interceptor) {
        result = await rawRun
      } else {
        const outcome = await interceptor.intercept({
          context: {
            sessionId: session.sessionId,
            turnId: controlInvocationId,
            toolInvocationId: controlInvocationId,
            controlInvocationGeneration,
            ...(request.provenanceContext
              ? {
                  originatingTurnId: request.provenanceContext.promptMessageId,
                  originatingUserMessageId:
                    request.provenanceContext.originMessageId ??
                    request.provenanceContext.promptMessageId
                }
              : {}),
            attachmentIds:
              request.registeredInputFiles
                ?.filter((input) => input.sourceKind === 'upload-version')
                .map((input) => input.sourceFileId) ?? [],
            artifactIds:
              request.registeredInputFiles
                ?.filter((input) => input.sourceKind === 'artifact-version')
                .map((input) => input.sourceFileId) ?? []
          },
          execute: () => rawRun
        })
        if (outcome.kind === 'captured') throw new NotebookControlCompletionCapturedError()
        result = outcome.result
      }
      if (result.status !== 'completed') {
        session.discardControlInvocation(controlInvocationId)
        return result
      }
      try {
        const viewImages = await session.completeControlInvocation(controlInvocationId, signal)
        return viewImages.length > 0 ? { ...result, viewImages } : result
      } catch (error) {
        if (signal?.aborted || !(error instanceof HostViewImageError)) throw error
        return {
          ...result,
          viewImageError: 'evidence-unavailable'
        }
      }
    } catch (error) {
      session.discardControlInvocation(controlInvocationId)
      throw error
    }
  }

  private async executeControlExclusive(
    session: NotebookSessionAggregate,
    request: ExecuteNotebookControlRequest,
    queuedRun: NotebookRunRecord,
    controlInvocationGeneration: number,
    blockedMutation: ReturnType<typeof detectManagedRuntimeMutation>,
    signal?: AbortSignal
  ): Promise<NotebookControlResult> {
    // A lifecycle projection may have been appended after this entry already joined the FIFO.
    await session.drainExecutorLifecycle()
    const replStatusBefore = session.kernelStatus('repl')
    const replWasTerminated =
      session.isKernelTerminated('repl') || replStatusBefore === 'terminated'
    const durableTerminationPending = session.hasDurableKernelTermination('repl')
    const epoch = session.kernelEpoch('repl', replWasTerminated)
    // The queued record describes admission. Persist the actual dispatch epoch in the existing
    // queued -> running transition, before any process receives this invocation.
    queuedRun = { ...queuedRun, kernelEpochId: epoch.id }
    const runId = queuedRun.runId
    const kernelEpochId = epoch.id
    const replEpochId = blockedMutation ? undefined : kernelEpochId
    const assertCurrentEpoch = (): void => {
      if (session.currentKernelEpochId('repl') !== kernelEpochId)
        throw new Error('Notebook interpreter was stopped before execution. Run the code again.')
    }
    const executionAdmission = guardNotebookExecutionAdmission(
      notebookExecutionAdmission(request),
      signal,
      assertCurrentEpoch
    )
    let executedOnLiveKernel = !blockedMutation
    let reachedExecutor = false
    let connectorAttempts: readonly string[] | void
    const admittedInputs = queuedRun.inputFiles?.map((input) => ({ ...input }))
    const terminalized = await this.options.runTerminalization.runAdmitted({
      session,
      historicalInputCandidates: request.historicalInputCandidates,
      queuedRun,
      startLive: () => {
        if (!blockedMutation) {
          session.clearKernelTerminated('repl')
          this.setReplStatus(session, 'running')
        }
      },
      invoke: () =>
        (blockedMutation
          ? Promise.resolve(
              errorToExecutionResult(
                new Error(`MANAGED_RUNTIME_MUTATION_BLOCKED: ${blockedMutation.message}`),
                session.cwd
              )
            )
          : (async () => {
              const mcpRpc = await session.resolveMcpRpcConnection(
                this.options.getMcpRpcConnectionResolver(),
                epoch
              )
              signal?.throwIfAborted()
              const sourceFileAccessContext = await this.options
                .sourceFileAccessContext?.(session, queuedRun)
                .catch(() => undefined)
              await this.options.reviewCode?.(
                session,
                queuedRun,
                sourceFileAccessContext,
                signal,
                readTrustedNotebookBindingPermissionPrompts(request)
              )
              await prepareNotebookExecution(request, 'dispatch')
              signal?.throwIfAborted()
              assertCurrentEpoch()
              if (mcpRpc) session.retainControlInvocationConnection(runId, mcpRpc)
              const releaseControlInvocation = mcpRpc?.beginControlInvocation?.(
                {
                  rootExecutionId: request.rootExecutionId,
                  turnId: runId,
                  controlInvocationGeneration,
                  toolInvocationId: runId,
                  executionMode: request.background ? 'background' : 'foreground',
                  ...(request.provenanceContext
                    ? {
                        originatingTurnId: request.provenanceContext.promptMessageId,
                        originatingUserMessageId:
                          request.provenanceContext.originMessageId ??
                          request.provenanceContext.promptMessageId
                      }
                    : {}),
                  attachmentIds:
                    request.registeredInputFiles
                      ?.filter((input) => input.sourceKind === 'upload-version')
                      .map((input) => input.sourceFileId) ?? [],
                  artifactIds:
                    request.registeredInputFiles
                      ?.filter((input) => input.sourceKind === 'artifact-version')
                      .map((input) => input.sourceFileId) ?? []
                },
                notebookExecutionIntent(request),
                notebookExecutionCredential(request),
                (input) => {
                  if (input.sourceProjectId !== session.projectId) return
                  // Terminalization uses this live array to retain inputs read by this Run.
                  const inputs = (queuedRun.inputFiles ??= [])
                  const existing = inputs.find(
                    (candidate) =>
                      candidate.sourceKind === input.sourceKind &&
                      candidate.inputFileVersionId === input.inputFileVersionId
                  )
                  if (existing) {
                    existing.association = 'resolver-accessed'
                    existing.accessEvidence = 'resolver'
                  } else {
                    inputs.push({
                      ...input,
                      association: 'resolver-accessed',
                      accessEvidence: 'resolver'
                    })
                  }
                }
              )
              reachedExecutor = true
              return session
                .execute({
                  executionAdmission,
                  runId,
                  kernelEpochId,
                  code: request.code,
                  kind: 'repl',
                  ...(sourceFileAccessContext ? { sourceFileAccessContext } : {}),
                  cwd: session.cwd,
                  notebookSessionRoot: session.notebookSessionRoot,
                  inputRoot: this.inputRoot(session),
                  dataRoot: session.dataRoot,
                  ...this.fileEvidenceLocation(session),
                  runtimeRoot: session.runtimeRoot,
                  protectedDirs: [getAppClaudeConfigDir(this.options.configRoot)],
                  timeoutMs: request.timeoutMs,
                  signal,
                  mcpRpcEndpoint: mcpRpc?.endpoint,
                  mcpRpcSocketPath: mcpRpc?.socketPath,
                  mcpRpcToken: mcpRpc?.token,
                  sessionId: session.sessionId,
                  projectId: session.projectId,
                  workspaceCwd: request.workspaceCwd,
                  inputRunLeaseId: request.inputRunLeaseId,
                  ...observationInputs(admittedInputs, request.historicalInputCandidates),
                  controlInvocationId: runId,
                  controlInvocationNonce: releaseControlInvocation?.nonce
                })
                .finally(() => {
                  connectorAttempts = releaseControlInvocation?.()
                })
            })()
        )
          .catch((error: unknown): NotebookSessionExecutionResult => {
            // Preparation can yield after the Run starts but before the interpreter receives it.
            if (
              !reachedExecutor &&
              signal?.aborted &&
              error === signal.reason &&
              !(error instanceof NotebookExecutionStopError)
            ) {
              return {
                status: 'cancelled',
                kernelDispatched: false,
                stdout: '',
                stderr: error instanceof Error ? error.message : String(error),
                traceback: '',
                cwdAfter: session.cwd,
                outputs: []
              }
            }
            if (error instanceof NotebookExecutionAdmissionError)
              return errorToExecutionResult(error, session.cwd)
            executedOnLiveKernel = false
            return errorToExecutionResult(error, session.cwd)
          })
          .then((result) =>
            connectorAttempts?.length ? { ...result, connectorAttempts } : result
          ),
      settleLive: () => {
        if (
          executedOnLiveKernel &&
          session.currentKernelEpochId('repl') === replEpochId &&
          session.kernelStatus('repl') === 'running' &&
          !session.isKernelTerminated('repl')
        ) {
          if (
            !reachedExecutor &&
            (replWasTerminated || (replStatusBefore === undefined && durableTerminationPending))
          ) {
            session.markKernelTerminated('repl')
            session.setKernelStatus('repl', 'terminated')
          } else if (!reachedExecutor && replStatusBefore === 'error') {
            session.setKernelStatus('repl', 'error')
          } else {
            this.setReplStatus(session, 'idle')
          }
        }
      }
    })

    // Clear durable termination only after the recovered Run commits; ordinary activity is volatile.
    if (
      terminalized.dispatched &&
      reachedExecutor &&
      terminalized.result?.kernelDispatched !== false &&
      (replWasTerminated || durableTerminationPending) &&
      session.currentKernelEpochId('repl') === replEpochId &&
      session.kernelStatus('repl') === 'idle' &&
      !session.isKernelTerminated('repl')
    ) {
      await this.options.persistRecoveredKernelIdle(session, 'repl')
    }

    const result = terminalized.result
    if (!result) return controlResultFromRun(terminalized.run)

    return {
      runId: terminalized.run.runId,
      executionInvocationId: terminalized.run.executionInvocationId,
      status: result.status,
      executionStarted: result.executionStarted,
      kernelDispatched: result.kernelDispatched,
      stdout: result.stdout,
      stderr: result.stderr,
      traceback: result.traceback,
      outputs: result.outputs,
      ...(result.truncated ? { truncated: true } : {}),
      ...(result.recovery ? { recovery: result.recovery } : {}),
      workingFiles: result.workingFiles,
      fileEvidence: result.fileEvidence
    }
  }

  async executeShell(
    session: NotebookSessionAggregate,
    request: ExecuteShellRequest,
    signal?: AbortSignal,
    onAdmitted?: (run: NotebookRunRecord) => void,
    onStopFailure?: (error: NotebookExecutionStopError) => void,
    dispatchBinding?: NotebookShellDispatchBinding
  ): Promise<NotebookShellResult> {
    const runtimeBinding = captureShellRuntimeBinding(
      request.shellRuntime ?? this.shellRuntimeBinding
    )
    this.assertShellAdmissionAvailable(session)
    const platform = this.options.platform ?? process.platform
    const runtimeRoot = session.runtimeRoot
    const handoffDir = join(session.notebookSessionRoot, 'handoff')
    const inputRoot = this.inputRoot(session)
    const protectedDirs = [getAppClaudeConfigDir(this.options.configRoot)]
    const frozenShellContext: NonNullable<NotebookRunRecord['frozenShellContext']> = {
      cwd: session.cwd,
      handoffDir,
      runtimeRoot,
      notebookSessionRoot: session.notebookSessionRoot,
      inputRoot,
      protectedDirs,
      environment: {},
      timeoutMs: request.timeoutMs ?? NOTEBOOK_SHELL_DEFAULT_TIMEOUT_MS,
      platform
    }
    const replayExisting = (existing: NotebookRunRecord): NotebookShellResult => {
      // Replaying admitted work must not depend on today's runtime readiness or environment.
      // Keep validating the command, runtime binding and all other caller-controlled context.
      const fingerprint = shellRunFingerprint(
        session,
        request,
        {
          ...frozenShellContext,
          // Runs admitted with the previous default froze 120 seconds in the submission hash.
          ...(request.timeoutMs === undefined && existing.frozenShellContext?.timeoutMs === 120_000
            ? { timeoutMs: 120_000 }
            : {}),
          environment: existing.frozenShellContext?.environment ?? {}
        },
        runtimeBinding
      )
      if (existing.submissionFingerprint !== fingerprint) {
        throw new NotebookRunSubmissionConflictError(request.executionInvocationId!)
      }
      onAdmitted?.(existing)
      return publicShellResult(existing)
    }
    if (request.executionInvocationId) {
      const existing = await this.options.runTerminalization.findSubmission(
        session,
        request.executionInvocationId
      )
      const active = this.activeShellSubmissions.get(
        `${notebookLaneKey(session.lane)}:${request.executionInvocationId}`
      )
      if (active) {
        replayExisting(await active.admitted)
        return active.promise
      }
      if (existing) return replayExisting(existing)
      this.assertShellAdmissionAvailable(session)
    }
    let environment: NodeJS.ProcessEnv = {}
    let preparationFailure: NotebookShellResult | undefined
    try {
      environment = this.shellProcess.prepareEnvironment
        ? await this.shellProcess.prepareEnvironment({
            handoffDir,
            runtimeRoot,
            runtimeBinding,
            signal
          })
        : buildShellEnv(
            handoffDir,
            shellRuntimePlatform(runtimeBinding, platform),
            process.env,
            runtimeRoot,
            prepareNotebookWorkloadCache(runtimeRoot),
            runtimeBinding
          )
    } catch (error) {
      if (!(error instanceof ShellPreparationError)) throw error
      // No command can use this empty environment: persist the preparation failure below.
      preparationFailure = error.result
    }
    frozenShellContext.environment = Object.fromEntries(
      Object.entries(environment).filter(
        (entry): entry is [string, string] => entry[1] !== undefined
      )
    )
    const submissionFingerprint = shellRunFingerprint(
      session,
      request,
      frozenShellContext,
      runtimeBinding
    )
    let runId: string | undefined
    const submissionIdentity =
      request.executionInvocationId ??
      (runId = this.options.runTerminalization.allocateRunIdentity().runId)
    const submissionKey = `${notebookLaneKey(session.lane)}:${submissionIdentity}`
    const active = this.activeShellSubmissions.get(submissionKey)
    if (active) {
      if (active.fingerprint !== submissionFingerprint) {
        throw new NotebookRunSubmissionConflictError(submissionIdentity)
      }
      if (onAdmitted) void active.admitted.then(onAdmitted, () => undefined)
      return active.promise
    }
    let resolveAdmitted!: (run: NotebookRunRecord) => void
    let rejectAdmitted!: (error: unknown) => void
    const admitted = new Promise<NotebookRunRecord>((resolve, reject) => {
      resolveAdmitted = resolve
      rejectAdmitted = reject
    })
    // The admission promise is an internal replay seam. The primary execution promise remains the
    // public error surface, so admission failures must not become unhandled when no retry is waiting.
    void admitted.catch(() => undefined)
    const promise = resourceActivity.run(async (): Promise<NotebookShellResult> => {
      if (request.executionInvocationId) {
        const existing = await this.options.runTerminalization.findSubmission(
          session,
          submissionIdentity
        )
        if (existing) {
          const result = replayExisting(existing)
          resolveAdmitted(existing)
          return result
        }
      }
      // A teardown may have fenced this scope while an idempotency lookup was awaiting storage.
      this.assertShellAdmissionAvailable(session)
      runId ??= this.options.runTerminalization.allocateRunIdentity().runId
      const admittedAt = Date.now()
      const queuedRun: NotebookRunRecord = {
        runId,
        executionMode: request.background ? 'background' : 'foreground',
        submissionIdentity,
        submissionFingerprint,
        admittedAt,
        frozenShellContext,
        shellConcurrency: { limit: this.shellAdmission.capacity() },
        ...(request.executionInvocationId
          ? { executionInvocationId: request.executionInvocationId }
          : {}),
        cellId: `bash-${runId}`,
        source: 'agent',
        inputKind: 'cell',
        kernelKind: 'bash',
        shellRuntime: runtimeBinding,
        script: request.command,
        status: 'queued',
        startedAt: admittedAt,
        cwdBefore: frozenShellContext.cwd,
        ...request.provenanceContext,
        agentFrameId: runAgentFrameId(session, request.provenanceContext),
        text: { stdout: '', stderr: '', traceback: '', plain: [] },
        outputs: [],
        artifacts: [],
        workingFiles: [],
        inputFiles: request.provenanceContext ? (request.registeredInputFiles ?? []) : []
      }
      const lifecycleController = new AbortController()
      const lifecycleSignal = signal
        ? AbortSignal.any([signal, lifecycleController.signal])
        : lifecycleController.signal
      let settleLifecycle!: (reaped: boolean) => void
      const lifecycleSettled = new Promise<boolean>((resolve) => {
        settleLifecycle = resolve
      })
      let ownedTreeReaped = true
      let shellStop: NotebookExecutionStopError['stop']
      let lifecycleFinished = false
      const finishLifecycle = (): void => {
        if (lifecycleFinished) return
        lifecycleFinished = true
        this.liveShellRuns.delete(runId!)
        settleLifecycle(ownedTreeReaped)
      }
      const liveRun = {
        projectId: session.projectId,
        sessionId: session.sessionId,
        laneKey: notebookLaneKey(session.lane),
        controller: lifecycleController,
        settled: lifecycleSettled,
        requestCancellation: async (reason: unknown): Promise<void> => {
          void reason
        }
      }
      // Register the live run before async lookup to maintain cancellation coverage
      this.liveShellRuns.set(runId, liveRun)
      let preparedShell:
        Awaited<ReturnType<NonNullable<NotebookShellProcess['prepare']>>> | undefined
      let lease: ShellAdmissionLease | undefined
      try {
        // Fetch granted roots with cancellation coverage via liveRun lifecycle
        // Only await if the function exists to avoid unnecessary async overhead
        const grantedRoots = this.options.getGrantedLocalRoots
          ? await this.options.getGrantedLocalRoots()
          : []
        // Recheck admission after async lookup - shutdown or revocation could have happened
        this.assertShellAdmissionAvailable(session)
        const interactive =
          runtimeBinding.kind !== 'wsl2-bash' &&
          !directNotebookExecutionScope.getStore() &&
          readTrustedNotebookBindingPermissionPrompts(request) !== 'none'
        const shellProcessRequest = {
          executionAdmission: guardNotebookExecutionAdmission(
            notebookExecutionAdmission(request),
            lifecycleSignal,
            () => this.assertShellAdmissionAvailable(session)
          ),
          laneKey: notebookLaneKey(session.lane),
          runId,
          executionReference: runId,
          runtimeBinding,
          command: request.command,
          cwd: frozenShellContext.cwd,
          handoffDir: frozenShellContext.handoffDir,
          runtimeRoot: frozenShellContext.runtimeRoot,
          notebookSessionRoot: frozenShellContext.notebookSessionRoot,
          inputRoot: frozenShellContext.inputRoot,
          protectedDirs: frozenShellContext.protectedDirs,
          environment: frozenShellContext.environment,
          sessionId: session.sessionId,
          projectId: session.projectId,
          timeoutMs: frozenShellContext.timeoutMs,
          grantedRoots
        }
        let durableAdmission: Awaited<ReturnType<NotebookRunTerminalizationOwner['admit']>>
        try {
          if (lifecycleSignal.aborted) throw lifecycleSignal.reason
          // Freeze this request before admission. The lane validates it against the live cwd and
          // activates per-command network grants when it reaches the front of its execution queue.
          if (!preparationFailure)
            preparedShell = await this.shellProcess.prepare?.(shellProcessRequest)
          durableAdmission = await this.options.runTerminalization.admit({ session, queuedRun })
        } catch (error) {
          rejectAdmitted(error)
          throw error
        }
        resolveAdmitted(durableAdmission.run)
        onAdmitted?.(durableAdmission.run)
        if (!durableAdmission.admitted) {
          return publicShellResult(durableAdmission.run)
        }
        liveRun.requestCancellation = async (reason: unknown) => {
          await this.options.runTerminalization.requestCancellation(
            session,
            durableAdmission.run,
            reason
          )
        }
        if (lifecycleSignal.aborted) {
          await liveRun.requestCancellation(lifecycleSignal.reason)
        }
        this.options.notifyAvailable(session, 'agent')
        if (preparationFailure) {
          const result = preparationFailure
          const terminalized = await this.options.runTerminalization.runAdmitted({
            session,
            queuedRun: durableAdmission.run,
            invoke: async () => ({
              ...result,
              shellCommandState: 'not-submitted',
              executionStarted: false,
              shellCleanupFailure: hasIncompleteShellCleanup(result)
                ? (result.stopFailure?.stage ?? 'unknown')
                : undefined,
              status: 'failed',
              traceback: '',
              cwdAfter: frozenShellContext.cwd,
              outputs: [{ type: 'stream', name: 'stderr', text: result.stderr }]
            })
          })
          return publicShellResult(terminalized.run)
        }
        try {
          lease = await this.shellAdmission.acquire(
            session.projectId,
            session.sessionId,
            lifecycleSignal
          )
        } catch {
          const cancelled = await this.options.runTerminalization.cancelQueued(
            session,
            durableAdmission.run,
            new Error(SHELL_CANCELLED_MESSAGE)
          )
          return publicShellResult(cancelled)
        }
        {
          const terminalized = await this.options.runTerminalization.runAdmitted({
            session,
            historicalInputCandidates: request.historicalInputCandidates,
            queuedRun: {
              ...durableAdmission.run,
              inputFiles: queuedRun.inputFiles,
              shellConcurrency: { limit: lease.limit, slot: lease.slot }
            },
            invoke: async () => {
              let workingFileObservation: Awaited<ReturnType<typeof startWorkingFileObservation>>
              try {
                lifecycleSignal.throwIfAborted()
                await this.options.reviewCode?.(
                  session,
                  durableAdmission.run,
                  undefined,
                  lifecycleSignal,
                  readTrustedNotebookBindingPermissionPrompts(request)
                )
                await prepareNotebookExecution(request, 'dispatch')
                lifecycleSignal.throwIfAborted()
                workingFileObservation = await startWorkingFileObservation({
                  dataRoot: session.dataRoot,
                  notebookSessionRoot: frozenShellContext.notebookSessionRoot,
                  ...this.fileEvidenceLocation(session),
                  runId: runId!,
                  ...observationInputs(
                    durableAdmission.run.inputFiles,
                    request.historicalInputCandidates
                  ),
                  signal: lifecycleSignal
                })
              } catch (error) {
                if (!lifecycleSignal.aborted && !(error instanceof NotebookExecutionAdmissionError))
                  throw error
                const result = errorToExecutionResult(error, frozenShellContext.cwd)
                return {
                  ...result,
                  ...(lifecycleSignal.aborted
                    ? {
                        status: 'cancelled' as const,
                        stderr: SHELL_CANCELLED_MESSAGE,
                        traceback: '',
                        recovery: undefined,
                        outputs: []
                      }
                    : {}),
                  exitCode: null,
                  shellCommandState: 'not-submitted' as const,
                  executionStarted: false
                }
              }
              let workingFiles: NotebookWorkingFile[] = []
              let fileEvidence: ExecutionFileEvidenceSummary | undefined
              let confirmedReadPaths: string[] | undefined
              const blockedMutation = detectManagedRuntimeMutation({
                source: request.command,
                surface: runtimeBinding.kind === 'powershell' ? 'powershell' : 'bash',
                runtimeRoot: frozenShellContext.runtimeRoot,
                cwd: frozenShellContext.cwd,
                platform: shellRuntimePlatform(runtimeBinding)
              })
              let shellResult: NotebookShellResult | undefined
              let managedFolderAccess = false
              let folderAccessResolution: 'approved' | 'denied' | 'review-required' | undefined
              try {
                shellResult = await (dispatchBinding && !dispatchBinding.isCurrent()
                  ? Promise.resolve(retiredShellDispatchResult())
                  : blockedMutation
                    ? Promise.resolve<NotebookShellResult>({
                        stdout: '',
                        stderr: `MANAGED_RUNTIME_MUTATION_BLOCKED: ${blockedMutation.message}`,
                        exitCode: null,
                        shellCommandState: 'not-submitted',
                        executionStarted: false
                      })
                    : preparedShell
                      ? preparedShell.execute(lifecycleSignal)
                      : this.shellProcess.execute({
                          ...shellProcessRequest,
                          signal: lifecycleSignal
                        }))

                // The OS denial has already ended this attempt. Keep the tool call pending, and
                // replay at most once only after the user explicitly approves this exact command.
                // A fresh grantedRoots snapshot makes ShellCellSession rebuild its sandbox.
                const diagnosticPath = (result: NotebookShellResult): string | undefined =>
                  notebookFolderAccessPath(
                    {
                      ...durableAdmission.run,
                      status: result.exitCode === 0 ? 'completed' : 'failed',
                      exitCode: result.exitCode,
                      outputs: [],
                      text: {
                        stdout: result.stdout,
                        stderr: result.stderr,
                        traceback: '',
                        plain: []
                      }
                    },
                    platform
                  )
                const path = diagnosticPath(shellResult)
                // Probing protected app data (such as Notebook inputs) is not a reason
                // to request an external folder grant, regardless of exit status.
                const canonicalizeWithAncestor = (targetPath: string): string => {
                  let current = resolve(targetPath)
                  const tail: string[] = []
                  while (true) {
                    try {
                      const canonical = realpathSync.native(current)
                      return tail.length ? join(canonical, ...tail) : canonical
                    } catch {
                      const parent = dirname(current)
                      if (parent === current) return resolve(targetPath)
                      tail.unshift(basename(current))
                      current = parent
                    }
                  }
                }
                const isInsideManagedRoot = (candidate: string, root: string): boolean =>
                  isSameOrInsideLocalDirectory(
                    canonicalizeWithAncestor(candidate),
                    canonicalizeWithAncestor(root),
                    platform
                  )
                // Never resolve a network share from an untrusted diagnostic before consent.
                const isRemotePath = (candidate: string): boolean =>
                  platform === 'win32' && /^[\\/]{2}/.test(candidate)
                const isManagedPath = (candidate: string | undefined): boolean =>
                  Boolean(
                    candidate &&
                    !isRemotePath(candidate) &&
                    [
                      this.options.storageRoot,
                      this.options.configRoot,
                      frozenShellContext.runtimeRoot,
                      frozenShellContext.inputRoot,
                      frozenShellContext.notebookSessionRoot
                    ].some((root) => Boolean(root) && isInsideManagedRoot(candidate, root))
                  )
                managedFolderAccess = isManagedPath(path)
                const boundedRetryExcerpt = (text: string, maxChars = 4_096): string => {
                  if (!text || text.length <= maxChars) return text
                  return `${text.slice(0, maxChars)}\n…[truncated]\n`
                }
                if (
                  path &&
                  !blockedMutation &&
                  interactive &&
                  !lifecycleSignal.aborted &&
                  !shellResult.cancelled &&
                  !shellResult.timedOut &&
                  shellResult.ownedTreeReaped !== false &&
                  !shellResult.errorCode &&
                  shellResult.exitCode !== null &&
                  !isRemotePath(path) &&
                  !managedFolderAccess &&
                  this.options.requestFolderAccess
                ) {
                  const first = shellResult
                  let decision: NotebookFolderAccessDecision = 'review-required'
                  let prompted = false
                  try {
                    decision = await this.options.requestFolderAccess({
                      projectId: session.projectId,
                      sessionId: session.sessionId,
                      runId: runId!,
                      command: shellProcessRequest.command,
                      path,
                      diagnostics: first.stderr + '\n' + first.stdout,
                      language: runtimeBinding.kind === 'powershell' ? 'powershell' : 'bash',
                      onPrompted: () => {
                        prompted = true
                      },
                      signal: lifecycleSignal
                    })
                  } catch (error) {
                    if (!lifecycleSignal.aborted) throw error
                  }
                  if (lifecycleSignal.aborted) {
                    shellResult = { ...first, exitCode: null, cancelled: true }
                  } else if (decision === 'approved') {
                    folderAccessResolution = 'approved'
                    try {
                      await prepareNotebookExecution(request, 'dispatch')
                      const grantedRoots = (await this.options.getGrantedLocalRoots?.()) ?? []
                      lifecycleSignal.throwIfAborted()
                      this.assertShellAdmissionAvailable(session)
                      preparedShell?.dispose()
                      preparedShell = undefined
                      const retryRequest = { ...shellProcessRequest, grantedRoots }
                      preparedShell = await this.shellProcess.prepare?.(retryRequest)
                      lifecycleSignal.throwIfAborted()
                      const retried = preparedShell
                        ? await preparedShell.execute(lifecycleSignal)
                        : await this.shellProcess.execute({
                            ...retryRequest,
                            signal: lifecycleSignal
                          })
                      managedFolderAccess = isManagedPath(diagnosticPath(retried))
                      const firstStarted = first.executionStarted !== false
                      const firstDispatched = first.kernelDispatched !== false
                      const recovery =
                        retried.recovery &&
                        firstStarted &&
                        retried.recovery.execution === 'not-started'
                          ? { ...retried.recovery, execution: 'may-have-run' as const }
                          : retried.recovery
                      const stdoutPrefix = boundedRetryExcerpt(first.stdout)
                      const stderrPrefix = boundedRetryExcerpt(first.stderr)
                      shellResult = {
                        ...retried,
                        ...(retried.ownedTreeReaped === false ? { ownedTreeReaped: false } : {}),
                        ...(firstStarted ? { executionStarted: true } : {}),
                        ...(firstDispatched ? { kernelDispatched: true } : {}),
                        ...(recovery ? { recovery } : {}),
                        // Keep the retry's stdout parseable for JSON-based CLI clients.
                        stderr:
                          (stdoutPrefix ? stdoutPrefix + '\n' : '') +
                          stderrPrefix +
                          '\nFOLDER_ACCESS_APPROVED: The preceding diagnostics are from the first attempt. The command was retried once with updated folder access.\n' +
                          retried.stderr,
                        truncated:
                          first.truncated ||
                          retried.truncated ||
                          stdoutPrefix !== first.stdout ||
                          stderrPrefix !== first.stderr
                      }
                    } catch (error) {
                      if (lifecycleSignal.aborted) {
                        shellResult = { ...first, exitCode: null, cancelled: true }
                      } else if (error instanceof NotebookExecutionStopError) {
                        throw error
                      } else {
                        const message = error instanceof Error ? error.message : String(error)
                        const stderrPrefix = boundedRetryExcerpt(first.stderr)
                        const recovery =
                          error instanceof NotebookExecutionAdmissionError
                            ? {
                                ...error.recovery,
                                execution:
                                  first.executionStarted === false
                                    ? error.recovery.execution
                                    : ('may-have-run' as const)
                              }
                            : undefined
                        shellResult = {
                          stdout: first.stdout,
                          stderr:
                            (stderrPrefix ? stderrPrefix + '\n' : '') +
                            'FOLDER_ACCESS_APPROVED: Folder access was updated, but the retry did not start: ' +
                            message +
                            '\n',
                          exitCode: 1,
                          executionStarted: first.executionStarted !== false,
                          kernelDispatched: first.kernelDispatched !== false,
                          ...(first.truncated || stderrPrefix !== first.stderr
                            ? { truncated: true }
                            : {}),
                          ...(recovery ? { recovery } : {})
                        }
                      }
                    }
                  } else if (decision === 'denied' || (decision !== 'ineligible' && prompted)) {
                    folderAccessResolution = 'denied'
                    shellResult = {
                      ...first,
                      stderr:
                        first.stderr + '\nFOLDER_ACCESS_DENIED: Do not retry without permission.\n'
                    }
                  } else if (decision === 'review-required') {
                    folderAccessResolution = 'review-required'
                    shellResult = {
                      ...first,
                      stderr:
                        first.stderr +
                        '\nFOLDER_ACCESS_REVIEW_REQUIRED: Wait for manual folder selection before retrying.\n'
                    }
                  }
                }
              } finally {
                // An interpreter can exit without a command receipt after writing files.
                const exitedWithoutReceipt =
                  shellResult?.shellCommandState === 'receipt-missing' &&
                  !shellResult.timedOut &&
                  !hasIncompleteShellCleanup(shellResult)
                const observation = await workingFileObservation.finish(
                  shellResult === undefined ||
                    signal?.aborted ||
                    lifecycleSignal.aborted ||
                    shellResult.cancelled ||
                    (shellResult.exitCode === null && !exitedWithoutReceipt)
                    ? AbortSignal.abort()
                    : signal
                )
                workingFiles = observation.workingFiles
                fileEvidence = observation.fileEvidence
                confirmedReadPaths = observation.confirmedReadPaths
              }
              if (!shellResult)
                throw new Error('Notebook shell execution completed without a result.')
              ownedTreeReaped = !hasIncompleteShellCleanup(shellResult)
              if (!ownedTreeReaped) {
                shellStop = {
                  ...(shellResult.stopFailure ?? { stage: 'unknown' }),
                  processId: shellResult.stopIdentity
                    ? this.options.shellStopProcessId?.(shellResult.stopIdentity)
                    : undefined,
                  ...(shellResult.temporaryCleanupId
                    ? { temporaryCleanupId: shellResult.temporaryCleanupId }
                    : {})
                }
              }
              const status: NotebookRunStatus = shellResult.cancelled
                ? 'cancelled'
                : shellResult.timedOut
                  ? 'timeout'
                  : shellResult.exitCode === 0
                    ? 'completed'
                    : 'failed'
              this.options.logger.info?.('shell execution completed', {
                executionId: runId,
                runtime: runtimeBinding.kind,
                ...(runtimeBinding.kind === 'wsl2-bash'
                  ? { profileReference: runtimeBinding.profileId }
                  : {}),
                stage:
                  shellResult.runtimeStatus === 'unavailable' ? 'sandbox-prepare' : 'execution',
                status,
                terminationReason: shellResult.cancelled
                  ? 'cancel'
                  : status === 'timeout'
                    ? 'timeout'
                    : shellResult.exitCode !== null
                      ? 'exit'
                      : undefined,
                cleanupState: ownedTreeReaped ? 'complete' : 'incomplete',
                shellCommandState: shellResult.shellCommandState,
                shellCleanupFailure: shellStop?.stage,
                exitCode: shellResult.exitCode,
                stdoutByteCount: Buffer.byteLength(shellResult.stdout, 'utf8'),
                stderrByteCount: Buffer.byteLength(shellResult.stderr, 'utf8'),
                outputByteCount: Buffer.byteLength(shellResult.stdout + shellResult.stderr, 'utf8'),
                truncated: shellResult.truncated === true
              })
              const outputs: NotebookOutput[] = [
                ...(shellResult.stdout
                  ? [{ type: 'stream' as const, name: 'stdout' as const, text: shellResult.stdout }]
                  : []),
                ...(shellResult.stderr
                  ? [{ type: 'stream' as const, name: 'stderr' as const, text: shellResult.stderr }]
                  : [])
              ]

              return {
                status,
                stdout: shellResult.stdout,
                stderr: shellResult.stderr,
                traceback: '',
                cwdAfter: shellResult.cwd ?? frozenShellContext.cwd,
                cwdBefore: shellResult.cwdBefore,
                outputs,
                truncated: shellResult.truncated,
                workingFiles,
                fileEvidence,
                confirmedReadPaths,
                exitCode: shellResult.exitCode,
                ...(managedFolderAccess ? { managedFolderAccess: true as const } : {}),
                ...(folderAccessResolution ? { folderAccessResolution } : {}),
                runtimeStatus: shellResult.runtimeStatus,
                errorCode: shellResult.errorCode,
                recovery: shellResult.recovery,
                kernelDispatched: shellResult.kernelDispatched,
                executionStarted: shellResult.executionStarted,
                shellCommandState: shellResult.shellCommandState,
                shellCleanupFailure: shellStop?.stage
              }
            }
          })
          // The owning turn still needs the live stop target even though the Run has settled.
          if (shellStop && lifecycleSignal.aborted)
            onStopFailure?.(new NotebookExecutionStopError(undefined, { stop: shellStop }))
          return publicShellResult(terminalized.run, terminalized.result)
        }
      } finally {
        try {
          preparedShell?.dispose()
        } finally {
          lease?.release()
          finishLifecycle()
        }
      }
    })
    // Fail duplicate callers waiting for admission even when an error occurs before durable admit.
    void promise.catch(rejectAdmitted)
    const entry = { fingerprint: submissionFingerprint, admitted, promise }
    this.activeShellSubmissions.set(submissionKey, entry)
    try {
      return await promise
    } finally {
      if (this.activeShellSubmissions.get(submissionKey) === entry) {
        this.activeShellSubmissions.delete(submissionKey)
      }
    }
  }

  private setReplStatus(session: NotebookSessionAggregate, status: 'running' | 'idle'): void {
    session.setKernelStatus('repl', status)
  }
}

export { NotebookControlCompletionCapturedError, NotebookExecutionOwner }
export type { NotebookControlCompletionInterceptor, NotebookControlResult }
