import type {
  BackgroundResultActivityItem,
  BackgroundResultDelivery,
  BackgroundResultExecutionType
} from '../../shared/background-result-delivery'
import type { JobSummary } from '../../shared/compute'
import type { NotebookRunRecord } from '../../shared/notebook'
import { notebookDiagnosticPreview } from '../notebook/content-limits'
import { shellCommandGuidance } from '../notebook/shell-runtime'
import {
  isComputeJobCancelled,
  isComputeJobTrackingStopped,
  projectComputeJobConclusion
} from '@aipoch/compute'

const SUMMARY_LIMIT = 8_000
const WORKING_FILE_LIMIT = 100
const NOTEBOOK_SOURCE_BATCH_LIMIT = 20

type BackgroundResultPromptOutcome = Readonly<Record<string, unknown>>

type BackgroundResultOrigin = Readonly<{
  projectId: string
  sessionId: string
  agentFrameId: string
  messageBranchId: string
  promptMessageId: string
}>

type ResolvedBackgroundResultSource = Readonly<{
  delivery: BackgroundResultDelivery
  availability: 'terminal' | 'not-ready' | 'missing' | 'unavailable'
  activity: BackgroundResultActivityItem
  outcome?: BackgroundResultPromptOutcome
  origin?: BackgroundResultOrigin
}>

type NotebookSourceGroup = Readonly<{
  projectId: string
  sessionId: string
  runIds: readonly string[]
}>

type BackgroundResultComputeJob = JobSummary & { producerRunId?: string }

type BackgroundResultSourceResolverDeps = Readonly<{
  loadNotebookRuns(group: NotebookSourceGroup): Promise<readonly NotebookRunRecord[]>
  loadComputeJobs(
    sources: readonly BackgroundResultDelivery[]
  ): Promise<ReadonlyMap<string, BackgroundResultComputeJob>>
}>

const truncate = (value: string, limit = SUMMARY_LIMIT): string =>
  value.length <= limit ? value : `${value.slice(0, limit - 1)}…`

const activityBase = (delivery: BackgroundResultDelivery): BackgroundResultActivityItem => ({
  id: delivery.id,
  sourceKind: delivery.sourceKind,
  sourceId: delivery.sourceId,
  projectId: delivery.projectId,
  sessionId: delivery.sessionId,
  ...(delivery.agentFrameId ? { agentFrameId: delivery.agentFrameId } : {}),
  active: delivery.state === 'waiting-result',
  needsAttention: delivery.state === 'needs-attention',
  updatedAt: delivery.updatedAt
})

const notebookSummary = (run: NotebookRunRecord): string => {
  const diagnostics = [
    ['traceback', run.text.traceback.trim()],
    ['stderr', run.text.stderr.trim()]
  ].filter(([, text]) => text)
  if (run.status !== 'completed' && diagnostics.length) {
    const exit = run.exitCode === undefined ? '' : `exitCode: ${String(run.exitCode)}\n\n`
    const perStream = Math.floor((SUMMARY_LIMIT - exit.length - 2) / diagnostics.length)
    const summary =
      exit +
      diagnostics
        .map(([label, text]) => notebookDiagnosticPreview(`${label}:\n${text}`, perStream))
        .join('\n\n')
    const remaining = SUMMARY_LIMIT - summary.length
    const stdout = run.text.stdout.trim()
    return stdout && remaining > 10
      ? summary + '\n\n' + truncate(`stdout:\n${stdout}`, remaining - 2)
      : summary
  }
  return truncate(
    [
      run.exitCode === undefined ? undefined : `exitCode: ${String(run.exitCode)}`,
      run.text.stdout.trim() ? `stdout:\n${run.text.stdout.trim()}` : undefined,
      run.text.stderr.trim() ? `stderr:\n${run.text.stderr.trim()}` : undefined,
      run.text.traceback.trim() ? `traceback:\n${run.text.traceback.trim()}` : undefined
    ]
      .filter((part): part is string => part !== undefined)
      .join('\n\n') || `Run ended with status ${run.status}.`
  )
}

const notebookErrorGuidance = (run: NotebookRunRecord): string | undefined => {
  if (run.kernelKind === 'bash') {
    const guidance = shellCommandGuidance(run.shellCommandState, run.shellCleanupFailure)
    if (guidance) return guidance
  }
  if (run.status === 'completed') return undefined
  if (run.status === 'cancelled')
    return 'The Run was cancelled. Decide whether any follow-up is needed.'
  if (run.status === 'timeout')
    return 'The Run timed out. Inspect its output before deciding whether to run new work.'
  if (run.status === 'interrupted')
    return 'The Run was interrupted. Inspect its durable output and runtime state before continuing.'
  return 'The Run failed. Inspect its durable error and decide the next step; do not assume it should be rerun.'
}

const notebookPresentation = (
  run: NotebookRunRecord
): Readonly<{
  executionType: Exclude<BackgroundResultExecutionType, 'compute-job'>
  lane: string
}> => ({
  executionType: run.kernelKind === 'bash' ? 'shell' : run.kernelKind,
  lane:
    run.kernelKind === 'repl'
      ? 'project-control'
      : run.kernelKind === 'bash'
        ? run.shellConcurrency?.slot
          ? `${run.shellConcurrency.slot}/${run.shellConcurrency.limit}`
          : 'shell'
        : (run.environment ?? (run.kernelKind === 'r' ? 'R' : 'Python'))
})

const notebookRunOrigin = (
  { projectId, sessionId }: BackgroundResultDelivery,
  run: NotebookRunRecord
): BackgroundResultOrigin | undefined => {
  const { agentFrameId, messageBranchId, promptMessageId } = run
  if (run.source !== 'agent' || !agentFrameId || !messageBranchId || !promptMessageId)
    return undefined
  return { projectId, sessionId, agentFrameId, messageBranchId, promptMessageId }
}

const mapNotebookSource = (
  delivery: BackgroundResultDelivery,
  run: NotebookRunRecord | undefined
): ResolvedBackgroundResultSource => {
  const base = activityBase(delivery)
  if (!run) return { delivery, availability: 'missing', activity: base }
  const presentation = notebookPresentation(run)
  const active = run.status === 'queued' || run.status === 'running'
  const activity: BackgroundResultActivityItem = {
    ...base,
    ...presentation,
    status: active
      ? run.status
      : delivery.state === 'needs-attention'
        ? 'needs-attention'
        : delivery.state === 'waiting-result'
          ? run.status
          : 'pending-delivery',
    active,
    ...(!active ? { outcomeStatus: run.status } : {})
  }
  if (run.executionMode !== 'background' || active) {
    return { delivery, availability: 'not-ready', activity }
  }
  const workingFiles = run.workingFiles.slice(0, WORKING_FILE_LIMIT).map((file) => ({
    relativePath: file.relativePath,
    ...(file.size === undefined ? {} : { size: file.size }),
    ...(file.createdByRunId ? { createdByRunId: file.createdByRunId } : {})
  }))
  const provenance = {
    ...(run.messageBranchId ? { messageBranchId: run.messageBranchId } : {}),
    ...(run.runtimeSegmentId ? { runtimeSegmentId: run.runtimeSegmentId } : {}),
    ...(run.promptMessageId ? { promptMessageId: run.promptMessageId } : {}),
    ...(run.executionInvocationId ? { executionInvocationId: run.executionInvocationId } : {})
  }
  const guidance = notebookErrorGuidance(run)
  return {
    delivery,
    availability: 'terminal',
    activity,
    outcome: {
      sourceKind: 'local-run',
      runId: run.runId,
      executionType: presentation.executionType,
      terminalStatus: run.status,
      resultSummary: notebookSummary(run),
      ...(run.shellCommandState ? { shellCommandState: run.shellCommandState } : {}),
      ...(run.shellCleanupFailure ? { shellCleanupFailure: run.shellCleanupFailure } : {}),
      ...(guidance ? { errorGuidance: guidance } : {}),
      sessionId: delivery.sessionId,
      ...(delivery.agentFrameId ? { agentFrameId: delivery.agentFrameId } : {}),
      ...(workingFiles.length > 0 ? { workingFiles } : {}),
      ...(Object.keys(provenance).length > 0 ? { provenance } : {})
    }
  }
}

const computeTerminalStatus = (job: JobSummary): string => projectComputeJobConclusion(job).status

const computeSummary = (job: JobSummary): string =>
  truncate(
    [
      `Compute Job ${job.job_id} ended with status ${computeTerminalStatus(job)} on ${job.display_name}.`,
      job.exit_code === undefined ? undefined : `exitCode: ${String(job.exit_code)}`,
      job.stdout_tail?.trim() ? `stdout:\n${job.stdout_tail.trim()}` : undefined,
      job.stderr_tail?.trim() ? `stderr:\n${job.stderr_tail.trim()}` : undefined,
      job.featured_files?.length
        ? `featured files:\n${job.featured_files.join('\n')}`
        : 'featured files: none',
      job.harvest_error ? `harvest error: ${job.harvest_error}` : undefined,
      job.left_on_remote?.length
        ? `left on remote:\n${job.left_on_remote.map(({ uri, reason }) => `${uri} (${reason})`).join('\n')}`
        : undefined
    ]
      .filter((part): part is string => part !== undefined)
      .join('\n\n')
  )

const computeErrorGuidance = (job: JobSummary): string | undefined => {
  if (isComputeJobCancelled(job))
    return 'The remote Compute Job was cancelled. Decide whether any follow-up is needed.'
  if (job.status === 'success' && !job.harvest_error) return undefined
  if (job.harvest_error)
    return 'Result harvesting was incomplete. Inspect featured files, files left on the remote Host, and the harvest error before continuing.'
  if (job.status === 'timeout')
    return 'The remote Compute Job timed out. Inspect its durable output before deciding whether to submit new work.'
  if (job.status === 'error')
    return 'Automatic job handling ended with an error. The remote process may still be running. Inspect the scheduler and available output before deciding the next step.'
  return 'The remote Compute Job failed. Inspect its durable output and remote work directory; do not assume it should be resubmitted.'
}

const mapComputeSource = (
  delivery: BackgroundResultDelivery,
  job: JobSummary | undefined
): ResolvedBackgroundResultSource => {
  const base = activityBase(delivery)
  if (!job) return { delivery, availability: 'missing', activity: base }
  const active =
    !isComputeJobCancelled(job) &&
    (job.status === 'queued' || job.status === 'submitted' || job.status === 'running')
  const terminalStatus = computeTerminalStatus(job)
  const activity: BackgroundResultActivityItem = {
    ...base,
    executionType: 'compute-job',
    title: job.intent,
    lane: job.display_name,
    status: active
      ? job.status
      : delivery.state === 'needs-attention'
        ? 'needs-attention'
        : delivery.state === 'waiting-result'
          ? (terminalStatus as BackgroundResultActivityItem['status'])
          : 'pending-delivery',
    active,
    ...(!active
      ? { outcomeStatus: terminalStatus as BackgroundResultActivityItem['outcomeStatus'] }
      : {})
  }
  if (
    active ||
    (!isComputeJobCancelled(job) &&
      job.status !== 'error' &&
      job.harvested_at === undefined &&
      job.notified_at === undefined)
  ) {
    return { delivery, availability: 'not-ready', activity }
  }
  return {
    delivery,
    availability: 'terminal',
    activity,
    outcome: {
      sourceKind: 'compute-job',
      jobId: job.job_id,
      job_id: job.job_id,
      ...(job.scheduler_job_id ? { scheduler_job_id: job.scheduler_job_id } : {}),
      ...projectComputeJobConclusion(job),
      result_final: true,
      executionType: 'compute-job',
      terminalStatus,
      resultSummary: computeSummary(job),
      ...(computeErrorGuidance(job) ? { errorGuidance: computeErrorGuidance(job) } : {}),
      sessionId: delivery.sessionId,
      computeHost: { providerId: job.provider_id, displayName: job.display_name },
      ...(job.remote_workdir ? { remoteWorkdir: job.remote_workdir } : {}),
      featuredFiles: job.featured_files ?? [],
      leftOnRemote: job.left_on_remote ?? [],
      ...(job.harvest_error ? { harvestError: job.harvest_error } : {})
    }
  }
}

const unavailable = (delivery: BackgroundResultDelivery): ResolvedBackgroundResultSource => ({
  delivery,
  availability: 'unavailable',
  activity: activityBase(delivery)
})

const mapComputeCancellationSource = (
  delivery: BackgroundResultDelivery,
  job: JobSummary | undefined
): ResolvedBackgroundResultSource => {
  const failure = delivery.sourceSnapshot
  if (
    !job ||
    !failure ||
    failure.jobId !== job.job_id ||
    delivery.sourceId !== `${failure.operationId}:${failure.revision}` ||
    job.project_id !== delivery.projectId ||
    job.session_id !== delivery.sessionId
  ) {
    return { delivery, availability: 'missing', activity: activityBase(delivery) }
  }
  return {
    delivery,
    availability: 'terminal',
    activity: {
      ...activityBase(delivery),
      executionType: 'compute-job',
      title: job.intent,
      lane: job.display_name,
      active: false,
      status: delivery.state === 'needs-attention' ? 'needs-attention' : 'pending-delivery'
    },
    outcome: {
      sourceKind: 'compute-cancellation',
      event: 'cancellation_failed',
      job_id: job.job_id,
      ...(job.scheduler_job_id ? { scheduler_job_id: job.scheduler_job_id } : {}),
      status: failure.jobStatus,
      result_final: false,
      cancellation: { status: 'failed', error: failure.error },
      operation_id: failure.operationId,
      revision: failure.revision,
      remote_workdir: job.remote_workdir,
      sessionId: delivery.sessionId,
      computeHost: { providerId: job.provider_id, displayName: job.display_name },
      errorGuidance: isComputeJobTrackingStopped({
        execution_mode: job.execution_mode,
        status: failure.jobStatus,
        cancellation_status: 'failed',
        cancellation_error: failure.error
      })
        ? 'The remote process may still be running. Automatic checks stopped for this attempt. Report the failure and wait for the user to request another cancellation.'
        : 'The cancellation operation failed. The computation may still be running; this event does not consume its final result. Inspect the current scheduler state and output before deciding whether to cancel again.'
    }
  }
}

const resolveBackgroundResultSources = async (
  deliveries: readonly BackgroundResultDelivery[],
  deps: BackgroundResultSourceResolverDeps
): Promise<ResolvedBackgroundResultSource[]> => {
  const resolved = new Map<string, ResolvedBackgroundResultSource>()
  const notebookGroups = new Map<string, { source: BackgroundResultDelivery; runId: string }[]>()
  const requestRun = (source: BackgroundResultDelivery, runId: string): void => {
    const key = JSON.stringify([source.projectId, source.sessionId])
    const group = notebookGroups.get(key) ?? []
    group.push({ source, runId })
    notebookGroups.set(key, group)
  }
  for (const delivery of deliveries) {
    if (delivery.sourceKind === 'local-run') requestRun(delivery, delivery.sourceId)
  }

  const compute = deliveries.filter(
    ({ sourceKind }) => sourceKind === 'compute-job' || sourceKind === 'compute-cancellation'
  )
  if (compute.length > 0) {
    try {
      const jobs = await deps.loadComputeJobs(compute)
      for (const source of compute) {
        const job = jobs.get(source.sourceId)
        if (source.sourceKind === 'compute-cancellation') {
          resolved.set(source.id, mapComputeCancellationSource(source, job))
          continue
        }
        const ownedJob =
          job?.job_id === source.sourceId &&
          job.project_id === source.projectId &&
          job.session_id === source.sessionId
            ? job
            : undefined
        const result = mapComputeSource(source, ownedJob)
        resolved.set(source.id, result)
        if (result.availability === 'terminal' && ownedJob?.producerRunId) {
          requestRun(source, ownedJob.producerRunId)
        }
      }
    } catch {
      for (const source of compute) resolved.set(source.id, unavailable(source))
    }
  }

  const notebookBatches = [...notebookGroups.values()].flatMap((group) =>
    Array.from({ length: Math.ceil(group.length / NOTEBOOK_SOURCE_BATCH_LIMIT) }, (_, index) =>
      group.slice(index * NOTEBOOK_SOURCE_BATCH_LIMIT, (index + 1) * NOTEBOOK_SOURCE_BATCH_LIMIT)
    )
  )
  await Promise.all(
    notebookBatches.map(async (requests) => {
      const { projectId, sessionId } = requests[0]!.source
      try {
        const runs = await deps.loadNotebookRuns({
          projectId,
          sessionId,
          runIds: [...new Set(requests.map(({ runId }) => runId))]
        })
        for (const { source, runId } of requests) {
          const matches = runs.filter(
            (candidate) =>
              candidate.runId === runId &&
              (!source.agentFrameId || candidate.agentFrameId === source.agentFrameId)
          )
          const run = matches[0]
          const result =
            source.sourceKind === 'local-run'
              ? mapNotebookSource(source, run)
              : resolved.get(source.id)!
          const origin =
            matches.length === 1 &&
            run &&
            result.availability === 'terminal' &&
            (source.sourceKind === 'local-run' || run.kernelKind === 'repl')
              ? notebookRunOrigin(source, run)
              : undefined
          resolved.set(source.id, origin ? { ...result, origin } : result)
        }
      } catch {
        // Compute delivery remains available if its Notebook producer cannot be read.
        for (const { source } of requests) {
          if (source.sourceKind === 'local-run') resolved.set(source.id, unavailable(source))
        }
      }
    })
  )
  return deliveries.map((delivery) => resolved.get(delivery.id) ?? unavailable(delivery))
}

export { mapComputeSource, mapNotebookSource, resolveBackgroundResultSources }
export type {
  BackgroundResultOrigin,
  BackgroundResultPromptOutcome,
  BackgroundResultSourceResolverDeps,
  NotebookSourceGroup,
  ResolvedBackgroundResultSource
}
