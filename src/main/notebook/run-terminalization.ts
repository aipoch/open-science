import { notebookErrorRecovery } from '../../shared/notebook-execution-error'
import type { NotebookEnvironmentManifest } from '../../shared/notebook'
import type {
  NotebookRunEnvironmentCapture,
  NotebookRunEnvironmentLockCapture
} from '@aipoch/environment/contracts'
import type {
  NotebookHelperModuleEvidence,
  NotebookHelperEvidenceStatus,
  NotebookOutput,
  NotebookRunRecord,
  NotebookRunInputFile,
  NotebookRunStatus,
  NotebookWorkingFile
} from '../../shared/notebook'
import type { ExecutionFileEvidenceSummary } from '../../shared/execution-file-evidence'
import type { NotebookRunRepository } from './repository'
import { notebookLaneKey, type NotebookLaneIdentity } from './lane-identity'
import { limitNotebookTerminalContent } from './content-limits'
import { inputVersionKey, notebookPromptInputPaths } from './prompt-input-materialization'
import { reportNotebookEvidence } from './evidence-diagnostics'

type NotebookRunIdentity = Readonly<{
  runId: string
  sequence: number
}>

type NotebookRunTerminalizationSession = Readonly<{
  projectId: string
  sessionId: string
  lane: NotebookLaneIdentity
}>

type NotebookRunTerminalResult = {
  status: Exclude<NotebookRunStatus, 'queued' | 'running'>
  stdout: string
  stderr: string
  traceback: string
  cwdBefore?: string
  cwdAfter?: string
  outputs: NotebookOutput[]
  truncated?: boolean
  exitCode?: number | null
  managedFolderAccess?: true
  folderAccessResolution?: NotebookRunRecord['folderAccessResolution']
  runtimeStatus?: NotebookRunRecord['shellRuntimeStatus']
  errorCode?: NotebookRunRecord['shellErrorCode']
  shellCommandState?: NotebookRunRecord['shellCommandState']
  shellCleanupFailure?: NotebookRunRecord['shellCleanupFailure']
  recovery?: NotebookRunRecord['recovery']
  workingFiles?: NotebookWorkingFile[]
  fileEvidence?: ExecutionFileEvidenceSummary
  confirmedReadPaths?: string[]
  environmentManifest?: NotebookEnvironmentManifest
  environmentManifestChecksum?: string
  environmentCapture?: NotebookRunEnvironmentCapture
  environmentLock?: NotebookRunEnvironmentLockCapture
  kernelDispatched?: boolean
  // False proves no user source began execution; absent evidence remains conservative.
  executionStarted?: boolean
  connectorAttempts?: NotebookRunRecord['connectorAttempts']
  helperModules?: NotebookHelperModuleEvidence[]
  helperEvidenceStatus?: NotebookHelperEvidenceStatus
}

type TerminalizeNotebookRunRequest<Result extends NotebookRunTerminalResult> = {
  session: NotebookRunTerminalizationSession
  runningRun: NotebookRunRecord
  historicalInputCandidates?: readonly NotebookRunInputFile[]
  invoke: (markRunning: () => Promise<void>) => Promise<Result>
  settleLive?: (result: NotebookRunTerminalResult) => void
}

type AdmitNotebookRunRequest = {
  session: NotebookRunTerminalizationSession
  queuedRun: NotebookRunRecord
  signal?: AbortSignal
}

type RunAdmittedNotebookRunRequest<Result extends NotebookRunTerminalResult> = Omit<
  TerminalizeNotebookRunRequest<Result>,
  'runningRun'
> & { queuedRun: NotebookRunRecord; startLive?: (run: NotebookRunRecord) => void }

type NotebookRunTerminalizationOwnerOptions = {
  repository: Pick<
    NotebookRunRepository,
    | 'appendOrGetRun'
    | 'findRunBySubmission'
    | 'transitionRun'
    | 'commitTerminalRun'
    | 'appendRun'
    | 'updateRun'
    | 'requestRunCancellation'
  >
  notifyChanged: (session: NotebookRunTerminalizationSession) => void
  afterCommit?: (
    session: NotebookRunTerminalizationSession,
    run: NotebookRunRecord
  ) => Promise<void>
  now?: () => number
}

const outputPlainText = (stdout: string, stderr: string): string[] =>
  [stdout, stderr].filter((text) => text.trim().length > 0)

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const inputsWithConfirmedAccess = (
  run: NotebookRunRecord,
  result: NotebookRunTerminalResult,
  inherited?: ReadonlySet<NotebookRunInputFile>
): NotebookRunRecord['inputFiles'] => {
  const inputs = run.inputFiles ?? []
  const reads = new Set(result.status === 'completed' ? result.confirmedReadPaths : [])
  // Resolve aliases before removing inherited inputs. Dropping a candidate first
  // can turn an ambiguous historical path into false evidence for an attached file.
  const identities = new Map<string, string | null>()
  if (reads.size) {
    for (const input of inputs) {
      const identity = inputVersionKey(input)
      for (const path of notebookPromptInputPaths(input)) {
        if (!reads.has(`data/${path}`)) continue
        const previous = identities.get(path)
        identities.set(path, previous === undefined || previous === identity ? identity : null)
      }
    }
  }
  const confirmed = new Set(identities.values())
  if (inherited?.size) {
    const retained = inputs.filter(
      (input) =>
        !inherited.has(input) ||
        input.accessEvidence === 'resolver' ||
        confirmed.has(inputVersionKey(input))
    )
    inputs.splice(0, inputs.length, ...retained)
  }
  if (!confirmed.size) return inputs
  return inputs.map((input) =>
    confirmed.has(inputVersionKey(input))
      ? { ...input, accessEvidence: 'file-evidence' as const }
      : input
  )
}

const unavailableFileEvidence = (activityId: string): ExecutionFileEvidenceSummary => ({
  schemaVersion: 1,
  activityId,
  activityKind: 'notebook-run',
  state: 'unavailable',
  scientificOutputCount: 0,
  initialViewState: 'unavailable',
  managedRootsFinalState: 'unavailable',
  scientificOutputAnalysis: 'unavailable',
  fileReads: 'unavailable',
  externalPaths: 'unavailable',
  writerAttribution: 'unavailable',
  reasonCodes: [
    'external-paths-not-observed',
    'remote-outputs-not-observed',
    'file-reads-not-observed',
    'initial-file-generations-not-captured',
    'observation-not-started',
    'delayed-writes-not-observed',
    'transient-files-not-captured',
    'writer-not-isolated'
  ]
})

class NotebookRunTerminalizationOwner {
  private sequence = 0
  private readonly now: () => number
  private readonly pendingTerminalRuns = new Map<
    string,
    Readonly<{
      session: NotebookRunTerminalizationSession
      run: NotebookRunRecord
      durable: boolean
      settleAfterRecovery?: () => void
    }>
  >()
  private readonly terminalRecoveryByLane = new Map<string, Promise<void>>()

  constructor(private readonly options: NotebookRunTerminalizationOwnerOptions) {
    this.now = options.now ?? (() => Date.now())
  }

  allocateRunIdentity(): NotebookRunIdentity {
    this.sequence += 1
    return {
      runId: `notebook-run-${this.now()}-${this.sequence}`,
      sequence: this.sequence
    }
  }

  async admit(
    request: AdmitNotebookRunRequest
  ): Promise<{ run: NotebookRunRecord; admitted: boolean }> {
    if (request.queuedRun.status !== 'queued') {
      throw new Error('Notebook Run admission requires queued status.')
    }
    await this.reconcilePending(request.session)
    const admission = await this.options.repository.appendOrGetRun({
      projectId: request.session.projectId,
      sessionId: request.session.sessionId,
      lane: request.session.lane,
      run: request.queuedRun,
      signal: request.signal
    })
    if (admission.admitted) this.options.notifyChanged(request.session)
    return { run: admission.run, admitted: admission.admitted }
  }

  async findSubmission(
    session: NotebookRunTerminalizationSession,
    submissionIdentity: string
  ): Promise<NotebookRunRecord | undefined> {
    await this.reconcilePending(session)
    return this.options.repository.findRunBySubmission(
      session.projectId,
      session.sessionId,
      session.lane,
      submissionIdentity
    )
  }

  async runAdmitted<Result extends NotebookRunTerminalResult>(
    request: RunAdmittedNotebookRunRequest<Result>
  ): Promise<{ run: NotebookRunRecord; result?: Result; dispatched: boolean }> {
    const runningRun: NotebookRunRecord = {
      ...request.queuedRun,
      inputFiles: (request.queuedRun.inputFiles ??= []),
      status: 'running',
      startedAt: this.now()
    }
    const claimed = await this.options.repository.transitionRun({
      projectId: request.session.projectId,
      sessionId: request.session.sessionId,
      lane: request.session.lane,
      expectedStatus: 'queued',
      run: runningRun
    })
    if (!claimed.transitioned) return { run: claimed.run, dispatched: false }
    this.options.notifyChanged(request.session)
    request.startLive?.(claimed.run)
    const inputs = (runningRun.inputFiles ??= [])
    const identities = new Set(inputs.map(inputVersionKey))
    const inherited = new Set<NotebookRunInputFile>()
    for (const candidate of request.historicalInputCandidates ?? []) {
      const identity = inputVersionKey(candidate)
      if (candidate.sourceProjectId !== request.session.projectId || identities.has(identity))
        continue
      identities.add(identity)
      inputs.push(candidate)
      inherited.add(candidate)
    }

    let liveResult: NotebookRunTerminalResult | undefined
    let terminalRecorded = false
    const settleLive = (): void => {
      if (liveResult) request.settleLive?.(liveResult)
    }
    try {
      let result: Result
      try {
        result = await request.invoke(async () => undefined)
      } catch (error) {
        liveResult = {
          status: 'interrupted',
          stdout: '',
          stderr: errorMessage(error),
          ...(notebookErrorRecovery(error) ? { recovery: notebookErrorRecovery(error) } : {}),
          traceback: '',
          cwdAfter: runningRun.cwdBefore,
          outputs: [],
          ...(runningRun.kernelKind === 'bash' ? { exitCode: null } : {})
        }
        await this.commitOrRememberTerminalRun(
          request.session,
          this.buildTerminalRun(runningRun, liveResult, inherited, 'execution-error'),
          true,
          settleLive
        )
        terminalRecorded = true
        throw error
      }
      liveResult = result
      const run = await this.commitOrRememberTerminalRun(
        request.session,
        this.buildTerminalRun(runningRun, result, inherited),
        true,
        settleLive
      )
      terminalRecorded = true
      return { run, result, dispatched: true }
    } finally {
      try {
        if (terminalRecorded) settleLive()
      } finally {
        if (terminalRecorded) this.options.notifyChanged(request.session)
      }
    }
  }

  async cancelQueued(
    session: NotebookRunTerminalizationSession,
    queuedRun: NotebookRunRecord,
    reason: unknown
  ): Promise<NotebookRunRecord> {
    const message = errorMessage(reason)
    const cancelled = this.buildTerminalRun(queuedRun, {
      status: 'cancelled',
      stdout: '',
      stderr: message,
      traceback: '',
      cwdAfter: queuedRun.cwdBefore,
      outputs: [],
      kernelDispatched: false,
      ...(queuedRun.kernelKind === 'bash'
        ? { exitCode: null, shellCommandState: 'not-submitted' as const, executionStarted: false }
        : {})
    })
    const result = await this.options.repository.transitionRun({
      projectId: session.projectId,
      sessionId: session.sessionId,
      lane: session.lane,
      expectedStatus: 'queued',
      run: cancelled
    })
    if (result.transitioned) this.options.notifyChanged(session)
    return result.run
  }

  async requestCancellation(
    session: NotebookRunTerminalizationSession,
    run: NotebookRunRecord,
    reason: unknown
  ): Promise<NotebookRunRecord> {
    const requested = await this.options.repository.requestRunCancellation({
      projectId: session.projectId,
      sessionId: session.sessionId,
      lane: session.lane,
      run,
      requestedAt: this.now(),
      reason: errorMessage(reason)
    })
    this.options.notifyChanged(session)
    return requested
  }

  async run<Result extends NotebookRunTerminalResult>(
    request: TerminalizeNotebookRunRequest<Result>
  ): Promise<{ run: NotebookRunRecord; result: Result }> {
    const { session, runningRun } = request
    const lane = session.lane
    let liveResult: NotebookRunTerminalResult | undefined
    const inheritedInputs = new Set<NotebookRunInputFile>()
    try {
      await this.reconcilePending(session)
      const document = await this.options.repository.appendRun({
        projectId: session.projectId,
        sessionId: session.sessionId,
        lane,
        run: runningRun
      })
      // Prior immutable registrations remain usable by later messages in this Notebook lane.
      // Offer them to the file observer, which checks frozen bytes against their checksum.
      // Keep the lease-owned array live, but persist inherited inputs only after a confirmed read.
      const inputs = (runningRun.inputFiles ??= [])
      const identities = new Set(inputs.map(inputVersionKey))
      for (const previous of document.runs) {
        if (
          previous.runId === runningRun.runId ||
          previous.startedAt > runningRun.startedAt ||
          previous.messageBranchId !== runningRun.messageBranchId
        )
          continue
        for (const input of previous.inputFiles ?? []) {
          const identity = inputVersionKey(input)
          if (input.sourceProjectId !== session.projectId || identities.has(identity)) continue
          identities.add(identity)
          const inherited = {
            ...input,
            association: 'turn-attached' as const,
            accessEvidence: undefined
          }
          inputs.push(inherited)
          inheritedInputs.add(inherited)
        }
      }
      this.options.notifyChanged(session)

      let result: Result
      try {
        let runningPublished = runningRun.status === 'running'
        const markRunning = async (): Promise<void> => {
          if (runningPublished) return
          await this.options.repository.updateRun({
            projectId: session.projectId,
            sessionId: session.sessionId,
            lane,
            run: { ...runningRun, status: 'running' }
          })
          runningPublished = true
          this.options.notifyChanged(session)
        }
        result = await request.invoke(markRunning)
      } catch (error) {
        liveResult = {
          status: 'interrupted',
          stdout: '',
          stderr: errorMessage(error),
          ...(notebookErrorRecovery(error) ? { recovery: notebookErrorRecovery(error) } : {}),
          traceback: '',
          cwdAfter: runningRun.cwdBefore,
          outputs: []
        }
        await this.commitOrRememberTerminalRun(
          session,
          this.buildTerminalRun(runningRun, liveResult, inheritedInputs, 'execution-error')
        )
        throw error
      }
      liveResult = result
      const terminalRun = this.buildTerminalRun(runningRun, result, inheritedInputs)
      const run = await this.commitOrRememberTerminalRun(session, terminalRun)

      return { run, result }
    } catch (error) {
      liveResult ??= {
        status: 'interrupted',
        stdout: '',
        stderr: errorMessage(error),
        ...(notebookErrorRecovery(error) ? { recovery: notebookErrorRecovery(error) } : {}),
        traceback: '',
        cwdAfter: runningRun.cwdBefore,
        outputs: []
      }
      throw error
    } finally {
      try {
        if (liveResult) request.settleLive?.(liveResult)
      } finally {
        if (liveResult) this.options.notifyChanged(session)
      }
    }
  }

  // A transient final-write failure must not require an app restart to repair. The Notebook state
  // poll and the next execution both re-enter here; each caller joins one bounded retry per lane.
  async reconcilePending(session: NotebookRunTerminalizationSession): Promise<void> {
    const laneKey = notebookLaneKey(session.lane)
    const pending = Array.from(this.pendingTerminalRuns.entries()).filter(
      ([, candidate]) => notebookLaneKey(candidate.session.lane) === laneKey
    )
    if (pending.length === 0) return

    const activeRecovery = this.terminalRecoveryByLane.get(laneKey)
    if (activeRecovery) return activeRecovery

    const recovery = (async () => {
      for (const [pendingKey, candidate] of pending) {
        await this.commitTerminalRun(candidate.session, candidate.run, candidate.durable)
        if (this.pendingTerminalRuns.get(pendingKey) === candidate) {
          this.pendingTerminalRuns.delete(pendingKey)
        }
        try {
          candidate.settleAfterRecovery?.()
        } finally {
          this.options.notifyChanged(candidate.session)
        }
      }
    })().finally(() => {
      if (this.terminalRecoveryByLane.get(laneKey) === recovery) {
        this.terminalRecoveryByLane.delete(laneKey)
      }
    })
    this.terminalRecoveryByLane.set(laneKey, recovery)
    return recovery
  }

  private buildTerminalRun(
    runningRun: NotebookRunRecord,
    result: NotebookRunTerminalResult,
    inherited?: ReadonlySet<NotebookRunInputFile>,
    interruptionReason?: NotebookRunRecord['interruptionReason']
  ): NotebookRunRecord {
    const limitedResult = limitNotebookTerminalContent(result)
    const environmentCapture: NotebookRunEnvironmentCapture =
      limitedResult.environmentCapture ??
      (runningRun.kernelKind === 'python' || runningRun.kernelKind === 'r'
        ? { state: 'unavailable', reason: 'environment-capture-failed' }
        : { state: 'unavailable', reason: 'environment-not-supported' })
    const terminalRun: NotebookRunRecord = {
      ...runningRun,
      status: limitedResult.status,
      endedAt: this.now(),
      cwdBefore: limitedResult.cwdBefore ?? runningRun.cwdBefore,
      cwdAfter: limitedResult.cwdAfter,
      text: {
        stdout: limitedResult.stdout,
        stderr: limitedResult.stderr,
        traceback: limitedResult.traceback,
        plain: outputPlainText(limitedResult.stdout, limitedResult.stderr)
      },
      // The normalized outputs already include any traceback; appending another error output would
      // make the preview render it twice.
      outputs: limitedResult.outputs,
      workingFiles: limitedResult.workingFiles ?? [],
      fileEvidence: limitedResult.fileEvidence ?? unavailableFileEvidence(runningRun.runId),
      inputFiles: inputsWithConfirmedAccess(runningRun, limitedResult, inherited),
      ...(limitedResult.truncated ? { truncated: true } : {}),
      ...(limitedResult.exitCode !== undefined ? { exitCode: limitedResult.exitCode } : {}),
      ...(limitedResult.managedFolderAccess ? { managedFolderAccess: true } : {}),
      ...(limitedResult.folderAccessResolution
        ? { folderAccessResolution: limitedResult.folderAccessResolution }
        : {}),
      ...(limitedResult.runtimeStatus ? { shellRuntimeStatus: limitedResult.runtimeStatus } : {}),
      ...(limitedResult.errorCode ? { shellErrorCode: limitedResult.errorCode } : {}),
      ...(limitedResult.shellCommandState
        ? { shellCommandState: limitedResult.shellCommandState }
        : {}),
      ...(limitedResult.shellCleanupFailure
        ? { shellCleanupFailure: limitedResult.shellCleanupFailure }
        : {}),
      ...(limitedResult.recovery ? { recovery: limitedResult.recovery } : {}),
      environmentCapture,
      ...(limitedResult.environmentLock ? { environmentLock: limitedResult.environmentLock } : {}),
      ...(limitedResult.executionStarted !== undefined
        ? { executionStarted: limitedResult.executionStarted }
        : {}),
      ...(limitedResult.kernelDispatched !== undefined
        ? { kernelDispatched: limitedResult.kernelDispatched }
        : {}),
      ...(limitedResult.connectorAttempts
        ? { connectorAttempts: limitedResult.connectorAttempts }
        : {}),
      ...(limitedResult.helperModules ? { helperModules: limitedResult.helperModules } : {}),
      ...(limitedResult.helperEvidenceStatus
        ? { helperEvidenceStatus: limitedResult.helperEvidenceStatus }
        : {}),
      ...(interruptionReason ? { interruptionReason } : {}),
      ...(environmentCapture.state !== 'unavailable' && limitedResult.environmentManifest
        ? { environmentManifest: limitedResult.environmentManifest }
        : {}),
      ...(environmentCapture.state !== 'unavailable' && limitedResult.environmentManifestChecksum
        ? { environmentManifestChecksum: limitedResult.environmentManifestChecksum }
        : {})
    }
    reportNotebookEvidence(terminalRun)
    return terminalRun
  }

  private async commitTerminalRun(
    session: NotebookRunTerminalizationSession,
    terminalRun: NotebookRunRecord,
    durable = false
  ): Promise<NotebookRunRecord> {
    const request = {
      projectId: session.projectId,
      sessionId: session.sessionId,
      lane: session.lane,
      run: terminalRun
    }
    const run = durable
      ? (await this.options.repository.commitTerminalRun({ ...request, expectedStatus: 'running' }))
          .run
      : (await this.options.repository.updateRun(request)).runs.find(
          (candidate) => candidate.runId === terminalRun.runId
        )

    if (!run) {
      throw new Error(`Notebook run not found after update: ${terminalRun.runId}`)
    }

    await this.options.afterCommit?.(session, run)

    return run
  }

  private async commitOrRememberTerminalRun(
    session: NotebookRunTerminalizationSession,
    terminalRun: NotebookRunRecord,
    durable = false,
    settleAfterRecovery?: () => void
  ): Promise<NotebookRunRecord> {
    try {
      return await this.commitTerminalRun(session, terminalRun, durable)
    } catch (error) {
      this.pendingTerminalRuns.set(`${notebookLaneKey(session.lane)}:${terminalRun.runId}`, {
        session,
        run: terminalRun,
        durable,
        ...(settleAfterRecovery ? { settleAfterRecovery } : {})
      })
      throw error
    }
  }
}

export { NotebookRunTerminalizationOwner }
