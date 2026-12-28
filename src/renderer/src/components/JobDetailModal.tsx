import { computeQueueBlockedLabel } from '@/lib/compute/queue-blocked-label'
import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, ExternalLink, ShieldAlert, TriangleAlert, X } from 'lucide-react'
import * as Dialog from '@/components/ui/dialog'
import { useTranslation } from 'react-i18next'

import type { JobSummary } from '../../../shared/compute'
import { isComputeJobTrackingStopped, isComputeJobCancelled } from '@aipoch/compute'
import { useSessionJobStore } from '@/stores/session-job-store'
import { StagedResourceCleanupButton } from '@/components/StagedResourceCleanupButton'
import { Button } from '@/components/ui/button'
import {
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { cn, formatByteSize } from '@/lib/utils'
import { JobStatusBadge } from './JobStatusBadge'
import { ComputeJobOutputs } from '@/components/ComputeJobOutputs'
import { JobTerminalOutput } from './JobTerminalOutput'
import { Alert } from '@/components/ui/alert'
import { formatDuration, isJobElapsedLive, jobElapsedMs } from './remote-job-badge-utils'
import { FileBrowserModal } from '../pages/settings/FileBrowserModal'
import { useSettingsStore } from '@/stores/settings-store'
import {
  computeRuntimeAuthenticationCode,
  computeRuntimeRecoveryAction,
  computeRuntimeRecoveryCopy
} from '../pages/settings/compute-runtime-recovery'

// How often the terminal output auto-refreshes (design.md §15.3: ≈15s).
const TERMINAL_REFRESH_MS = 15_000

// ─── Session jobs list view (Back view inside the modal) ─────────────────────

type SessionJobsListProps = {
  sessionId: string
  onSelectJob: (job: JobSummary) => void
  onClose: () => void
}

function SessionJobsList({
  sessionId,
  onSelectJob,
  onClose
}: SessionJobsListProps): React.JSX.Element {
  const { t } = useTranslation()
  const jobsById = useSessionJobStore((s) => s.jobsById)
  const jobs = Array.from(jobsById.values())
    .filter((j) => j.session_id === sessionId)
    .sort((a, b) => b.created_at - a.created_at)

  const [now, setNow] = useState(() => Date.now())
  const hasLiveElapsed = jobs.some(isJobElapsedLive)
  useEffect(() => {
    if (!hasLiveElapsed) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [hasLiveElapsed])

  return (
    <>
      {/* Body */}
      <div className="flex min-h-0 flex-1 flex-col overflow-auto" data-testid="session-jobs-list">
        {jobs.length === 0 ? (
          <div className="flex flex-1 items-center justify-center py-10 text-sm text-muted-foreground">
            {t('No remote jobs in this session.')}
          </div>
        ) : (
          jobs.map((job) => {
            const trackingStopped = isComputeJobTrackingStopped(job)
            const isRunning = isJobElapsedLive(job)
            const elapsedMs = jobElapsedMs(job, now)
            const elapsedStr = formatDuration(elapsedMs)
            const intentDisplay =
              job.intent.length > 55 ? `${job.intent.slice(0, 52)}…` : job.intent

            return (
              <button
                key={job.job_id}
                type="button"
                data-testid="session-job-row"
                className="flex cursor-pointer items-start gap-2.5 border-b border-border px-4.5 py-3 text-left hover:bg-muted/50 transition-colors last:border-b-0"
                onClick={() => onSelectJob(job)}
              >
                <div className="flex flex-1 flex-col gap-1.5 min-w-0">
                  <span className="text-[13px] text-foreground truncate">{intentDisplay}</span>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="rounded bg-muted px-2 py-0.5 text-xs text-secondary-foreground">
                      {job.display_name}
                    </span>
                    <JobStatusBadge
                      status={job.status}
                      trackingStopped={trackingStopped}
                      cancellationStatus={job.cancellation_status}
                      errorCode={job.error_code}
                    />
                  </div>
                </div>
                <span className="shrink-0 min-w-[6ch] text-right text-[12px] tabular-nums text-muted-foreground">
                  {isRunning ? elapsedStr : trackingStopped ? '—' : ''}
                </span>
              </button>
            )
          })
        )}
      </div>

      {/* Footer */}
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3">
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          {t('Close')}
        </Button>
      </div>
    </>
  )
}

// ─── Job detail view ──────────────────────────────────────────────────────────

type ActiveTab = 'stdout' | 'stderr'

type JobDetailViewProps = {
  job: JobSummary
  onBack: () => void
  onOpened: () => void
  onOpenFileBrowser: (path: string, providerId: string) => void
}

function JobDetailView({
  job,
  onBack,
  onOpened,
  onOpenFileBrowser
}: JobDetailViewProps): React.JSX.Element {
  const { t } = useTranslation()
  const [activeTab, setActiveTab] = useState<ActiveTab>('stdout')

  // Pull latest data from the store on every render (store subscribes to compute:job-updated).
  const latestJob = useSessionJobStore((s) => s.jobsById.get(job.job_id)) ?? job
  const { remote_workdir: workdir, execution_mode: mode, provider_id: providerId } = latestJob
  const sshWorkdir =
    providerId.startsWith('ssh:') &&
    providerId.length > 4 &&
    (mode === undefined || mode === 'direct_ssh' || mode === 'slurm')
      ? workdir
      : undefined
  const hydrateJobs = useSessionJobStore((s) => s.hydrate)
  const loadError = useSessionJobStore((s) => s.loadErrorBySession.get(job.session_id))
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [isCancellingRequest, setIsCancellingRequest] = useState(false)
  const [cancelError, setCancelError] = useState<string>()
  const refreshJob = useCallback(async (): Promise<void> => {
    setIsRefreshing(true)
    try {
      await hydrateJobs(job.session_id, { activate: false })
    } finally {
      setIsRefreshing(false)
    }
  }, [hydrateJobs, job.session_id])
  const openSettingsToComputeAuthentication = useSettingsStore(
    (state) => state.openSettingsToComputeAuthentication
  )
  const runtimeErrorCode = computeRuntimeAuthenticationCode(
    latestJob.error_code,
    latestJob.last_poll_error,
    latestJob.harvest_error
  )

  // Track elapsed time for running jobs
  const [now, setNow] = useState(() => Date.now())
  const trackingStopped = isComputeJobTrackingStopped(latestJob)
  const isRunning = isJobElapsedLive(latestJob)
  const isCancelled = isComputeJobCancelled(latestJob)
  const isActive =
    !isCancelled &&
    (latestJob.status === 'queued' ||
      latestJob.status === 'submitted' ||
      latestJob.status === 'running')
  const isCancelling = latestJob.cancellation_status === 'cancelling'
  const isStatusUnavailable =
    latestJob.status === 'error' && latestJob.error_code === 'job_status_unavailable'
  const hasCancellationFailure =
    latestJob.cancellation_status === 'failed' && (isActive || isStatusUnavailable)
  const cancellationFailureTitle =
    latestJob.cancellation_error?.code === 'cancel_confirmation_failed'
      ? t('Unable to confirm cancellation')
      : t('Cancellation failed')
  const cancelJob = useCallback(async (): Promise<void> => {
    if (!latestJob.project_id) return
    setIsCancellingRequest(true)
    setCancelError(undefined)
    try {
      await window.api.compute.jobsCancel({
        jobId: latestJob.job_id,
        providerId: latestJob.provider_id,
        sessionId: latestJob.session_id,
        projectId: latestJob.project_id
      })
      await hydrateJobs(latestJob.session_id, { activate: false })
    } catch (error) {
      setCancelError(error instanceof Error ? error.message : t('Unable to cancel remote job.'))
    } finally {
      setIsCancellingRequest(false)
    }
  }, [hydrateJobs, latestJob, t])

  const [isRetryingHarvest, setIsRetryingHarvest] = useState(false)
  const [harvestRetryFailed, setHarvestRetryFailed] = useState(false)
  const canRetryHarvest =
    ['success', 'failed', 'timeout'].includes(latestJob.status) &&
    latestJob.harvested_at === undefined &&
    !!latestJob.remote_workdir &&
    !!latestJob.project_id &&
    !latestJob.needs_attention
  const retryHarvest = async (): Promise<void> => {
    if (!canRetryHarvest || isRetryingHarvest) return
    setIsRetryingHarvest(true)
    setHarvestRetryFailed(false)
    try {
      await window.api.compute.jobsRetryHarvest({
        jobId: latestJob.job_id,
        providerId: latestJob.provider_id,
        sessionId: latestJob.session_id,
        projectId: latestJob.project_id!
      })
      await refreshJob()
    } catch {
      setHarvestRetryFailed(true)
    } finally {
      setIsRetryingHarvest(false)
    }
  }

  // Tick for elapsed time
  useEffect(() => {
    if (!isRunning) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [isRunning])

  // Broadcasts are the fast path; a real list fetch repairs a missed renderer event or stale tail.
  useEffect(() => {
    if (!isRunning) return undefined
    const timer = setInterval(() => void refreshJob(), TERMINAL_REFRESH_MS)
    return () => clearInterval(timer)
  }, [isRunning, refreshJob])

  // Compute runtime display
  const runtimeDisplay = (): string => {
    if (latestJob.finished_at && latestJob.started_at) {
      return formatDuration(latestJob.finished_at - latestJob.started_at)
    }
    if (isRunning) {
      return formatDuration(jobElapsedMs(latestJob, now))
    }
    return '—'
  }

  const tabContent = activeTab === 'stdout' ? latestJob.stdout_tail : latestJob.stderr_tail

  return (
    <>
      {/* Sub-header: Back + job title + status badge */}
      <div className="flex shrink-0 items-center gap-2.5 border-b border-border px-4 py-2.5">
        <button
          type="button"
          data-testid="job-detail-back"
          className="flex items-center gap-1 rounded px-2 py-0.5 text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
          onClick={onBack}
        >
          <ArrowLeft size={13} aria-hidden="true" />
          {t('Back')}
        </button>
        <span className="flex-1 min-w-0 truncate text-[13px] font-medium">{latestJob.intent}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="job-detail-refresh"
          disabled={isRefreshing}
          onClick={() => void refreshJob()}
        >
          {t('Refresh')}
        </Button>
        {isActive && !trackingStopped ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="job-cancel"
            disabled={isCancelling || isCancellingRequest || !latestJob.project_id}
            onClick={() => void cancelJob()}
          >
            {isCancelling || isCancellingRequest ? t('Cancelling') : t('Cancel')}
          </Button>
        ) : null}
        {latestJob.manualStagedCleanup && latestJob.project_id && (
          <StagedResourceCleanupButton
            key={latestJob.job_id}
            scope={{
              jobId: latestJob.job_id,
              providerId,
              projectId: latestJob.project_id,
              sessionId: latestJob.session_id
            }}
            resource={latestJob.manualStagedCleanup}
            onCleaned={() => void refreshJob()}
          />
        )}
        <JobStatusBadge
          status={latestJob.status}
          trackingStopped={trackingStopped}
          cancellationStatus={latestJob.cancellation_status}
          errorCode={latestJob.error_code}
        />
      </div>

      {/* Meta info grid */}
      <div
        className="grid shrink-0 grid-cols-2 bg-muted/40 border-b border-border"
        data-testid="job-meta"
      >
        <MetaRow label={t('Provider')} value={latestJob.display_name} />
        <MetaRow
          label={t('Execution result')}
          value={
            trackingStopped
              ? t('Unknown')
              : isCancelled
                ? t('Cancelled')
                : latestJob.cancellation_status === 'cancelling'
                  ? t('Cancelling')
                  : ((latestJob.status === 'queued'
                      ? computeQueueBlockedLabel(latestJob.queue_blocked_reason, t)
                      : latestJob.status === 'success'
                        ? t('Success')
                        : latestJob.status === 'failed'
                          ? t('Failed')
                          : latestJob.status === 'timeout'
                            ? t('Timed out')
                            : latestJob.status === 'submitted'
                              ? t('Submitted')
                              : latestJob.status === 'running'
                                ? t('Running')
                                : t('Error')) ?? latestJob.status)
          }
        />
        <MetaRow
          label={t('Result collection')}
          value={
            latestJob.harvested_at === undefined
              ? isCancelled || latestJob.status === 'error'
                ? t('Not collected')
                : t('Results pending')
              : latestJob.harvest_error
                ? t('Collection finished with errors')
                : t('Results collected')
          }
        />
        <MetaRow
          label={t('Analysis')}
          value={
            latestJob.analysis_state === 'succeeded'
              ? t('Completed')
              : latestJob.analysis_state === 'failed'
                ? t('Failed')
                : latestJob.analysis_state === 'cancelled'
                  ? t('Cancelled')
                  : latestJob.analysis_state === 'dispatched'
                    ? t('Analyzing')
                    : latestJob.result_delivery_path
                      ? t('Managed by result delivery')
                      : isCancelled || latestJob.status === 'error'
                        ? t('Not scheduled')
                        : t('Waiting')
          }
        />
        <MetaRow
          label={t('Exit code')}
          value={latestJob.exit_code === undefined ? t('Unknown') : String(latestJob.exit_code)}
        />
        <MetaRow label={t('Runtime', { context: 'duration' })} value={runtimeDisplay()} />
        <MetaRow
          label={t('Remote workdir')}
          value={workdir ?? '—'}
          onLinkClick={sshWorkdir ? () => onOpenFileBrowser(sshWorkdir, providerId) : undefined}
        />
        {/* Job ID spans full width (design.md: mono, break-all) */}
        <div className="col-span-2 flex items-baseline gap-2 border-b border-border px-4 py-1.5">
          <span className="min-w-[54px] shrink-0 text-[11px] text-muted-foreground">
            {t('Job ID')}
          </span>
          <span className="break-all font-mono text-[10.5px] text-muted-foreground">
            {latestJob.job_id}
          </span>
        </div>
      </div>

      {latestJob.needs_attention ? (
        <div
          data-testid="job-integrity-diagnostic"
          className="flex justify-center border-b border-border p-5"
        >
          <Alert
            level="error"
            icon={ShieldAlert}
            role="alert"
            title={t('Saved remote job data needs attention')}
            description={t(
              'This job remains visible, but automatic result analysis is paused because its saved state is incompatible.'
            )}
            diagnostics={{
              mode: 'disclosure',
              label: t('Diagnostics'),
              text: latestJob.integrity_issues
                ?.map((issue) => `${issue.code}: ${issue.rawErrorCode ?? issue.rawStatus}`)
                .join('\n')
            }}
          />
        </div>
      ) : null}

      {runtimeErrorCode ? (
        <div role="alert" className="flex justify-center border-b border-border p-5">
          <Alert
            level="error"
            icon={ShieldAlert}
            title={computeRuntimeRecoveryCopy(runtimeErrorCode, t)}
            actions={{
              primary: {
                label: computeRuntimeRecoveryAction(runtimeErrorCode, t),
                onClick: () =>
                  openSettingsToComputeAuthentication(latestJob.provider_id, runtimeErrorCode)
              }
            }}
          />
        </div>
      ) : null}

      {cancelError ? (
        <div role="alert" className="flex justify-center border-b border-border p-5">
          <Alert
            level="warning"
            icon={TriangleAlert}
            title={t('Unable to cancel remote job.')}
            actions={{
              primary: {
                label: t('Retry'),
                onClick: () => void cancelJob(),
                loading: isCancellingRequest
              }
            }}
          />
        </div>
      ) : null}

      {isStatusUnavailable || hasCancellationFailure ? (
        <div
          role="alert"
          className="flex justify-center border-b border-border p-5"
          data-testid={isStatusUnavailable ? 'job-status-unavailable' : 'job-cancellation-failed'}
        >
          <Alert
            level={isStatusUnavailable ? 'error' : 'warning'}
            icon={TriangleAlert}
            title={isStatusUnavailable ? t('Unable to get job status') : cancellationFailureTitle}
            description={
              <>
                <div>
                  {isStatusUnavailable
                    ? t(
                        'The scheduler has no available result for this job. The remote process may still be running. Check the scheduler and remote files before deciding what to do next.'
                      )
                    : trackingStopped
                      ? t('The remote job may still be running.')
                      : t('The cancellation attempt ended. The job is still being tracked.')}
                </div>
                {isStatusUnavailable && hasCancellationFailure ? (
                  <p>{cancellationFailureTitle}</p>
                ) : undefined}
              </>
            }
            diagnostics={{
              mode: 'disclosure',
              label: t('Diagnostics'),
              text: isStatusUnavailable
                ? [
                    latestJob.error_message,
                    hasCancellationFailure ? latestJob.cancellation_error?.message : undefined
                  ]
                    .filter(Boolean)
                    .join('\n\n') || undefined
                : latestJob.cancellation_error?.message
            }}
            actions={{
              primary: isActive
                ? {
                    label: t('Retry cancellation'),
                    onClick: () => void cancelJob(),
                    loading: isCancellingRequest
                  }
                : undefined
            }}
          />
        </div>
      ) : null}

      {loadError ? (
        <div role="alert" className="flex justify-center border-b border-border p-5">
          <Alert
            level="warning"
            icon={TriangleAlert}
            title={t('Unable to load remote jobs.')}
            actions={{
              primary: {
                label: t('Retry'),
                onClick: () => void refreshJob(),
                loading: isRefreshing
              }
            }}
          />
        </div>
      ) : null}

      {latestJob.last_poll_error && !isStatusUnavailable ? (
        <div className="border-b border-border p-3 text-sm" role="status">
          {latestJob.last_poll_error.startsWith('slurm_pending')
            ? t('Waiting in the Slurm queue.')
            : latestJob.last_poll_error.includes('ambiguous')
              ? t(
                  'Remote execution evidence is ambiguous. Keep the remote files and inspect the job before another execution.'
                )
              : latestJob.last_poll_error.includes('recovery_pending')
                ? t(
                    'Checking whether the original job started. Open-Science will check again without resubmitting it.'
                  )
                : t(
                    'The latest remote observation failed. The last confirmed execution state is shown; Open-Science will check again.'
                  )}
        </div>
      ) : null}

      {latestJob.harvest_error || canRetryHarvest ? (
        <div role="alert" className="flex justify-center border-b border-border p-5">
          <Alert
            level="warning"
            icon={TriangleAlert}
            title={
              latestJob.harvested_at === undefined
                ? t('Harvest pending. Open-Science will retry automatically.')
                : t('Harvest failed. Remote files were left untouched.')
            }
            description={
              canRetryHarvest
                ? t(
                    'Retry collection to retrieve the original results. The command will not run again.'
                  )
                : undefined
            }
            actions={{
              primary: canRetryHarvest
                ? {
                    label: t('Retry collection'),
                    onClick: () => void retryHarvest(),
                    loading: isRetryingHarvest
                  }
                : undefined
            }}
          />
        </div>
      ) : null}
      {harvestRetryFailed ? (
        <p role="alert" className="p-3 text-sm text-destructive">
          {t('Unable to retry collection. Refresh the job and check the connection.')}
        </p>
      ) : null}
      <ComputeJobOutputs job={latestJob} onOpened={onOpened} />
      {latestJob.left_on_remote?.length ? (
        <details className="border-b border-border p-3 text-sm">
          <summary>{t('Files left on remote')}</summary>
          <ul className="max-h-32 overflow-auto">
            {latestJob.left_on_remote.map((file) => (
              <li key={file.uri} className="mt-2 break-all">
                <span className="font-mono">{file.uri}</span>
                <span>
                  {' '}
                  · {formatByteSize(file.size_mb * 1024 * 1024)} · {file.reason}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {/* stdout / stderr tabs */}
      <div className="flex shrink-0 border-b border-border bg-background px-4">
        <TabButton
          label={t('stdout')}
          active={activeTab === 'stdout'}
          onClick={() => setActiveTab('stdout')}
        />
        <TabButton
          label={t('stderr')}
          active={activeTab === 'stderr'}
          onClick={() => setActiveTab('stderr')}
        />
      </div>

      {/* Terminal output body */}
      <div className="flex min-h-24 flex-1 overflow-auto p-3.5">
        <div className="w-full">
          <JobTerminalOutput content={tabContent} />
        </div>
      </div>
    </>
  )
}

// ─── Shared sub-components ────────────────────────────────────────────────────

type MetaRowProps = {
  label: string
  value: string
  onLinkClick?: () => void
}

function MetaRow({ label, value, onLinkClick }: MetaRowProps): React.JSX.Element {
  return (
    <div className="flex items-baseline gap-2 border-b border-border px-4 py-1.5">
      <span className="min-w-[54px] shrink-0 text-[11px] text-muted-foreground">{label}</span>
      {onLinkClick ? (
        <button
          type="button"
          className="flex items-center gap-1 text-[12.5px] text-secondary-foreground hover:underline"
          onClick={onLinkClick}
        >
          <span className="truncate max-w-[160px]">{value}</span>
          <ExternalLink size={11} className="shrink-0" aria-hidden="true" />
        </button>
      ) : (
        <span className="text-[12.5px] tabular-nums text-secondary-foreground truncate">
          {value}
        </span>
      )}
    </div>
  )
}

type TabButtonProps = {
  label: string
  active: boolean
  onClick: () => void
}

function TabButton({ label, active, onClick }: TabButtonProps): React.JSX.Element {
  return (
    <button
      type="button"
      data-testid={`tab-${label}`}
      className={`px-3 py-1.5 text-[12px] transition-colors border-b-2 -mb-px ${
        active
          ? 'border-primary text-foreground'
          : 'border-transparent text-muted-foreground hover:text-foreground'
      }`}
      onClick={onClick}
    >
      {label}
    </button>
  )
}

// ─── JobDetailModal (top-level) ───────────────────────────────────────────────

type ModalView = { kind: 'list' } | { kind: 'detail'; job: JobSummary }

type JobDetailModalProps = {
  open: boolean
  sessionId: string
  // Job to open directly (e.g. when clicking RemoteJobRow). If undefined, shows the list first.
  initialJob?: JobSummary
  onClose: () => void
}

export function JobDetailModal({
  open,
  sessionId,
  initialJob,
  onClose
}: JobDetailModalProps): React.JSX.Element {
  const { t } = useTranslation()
  const [view, setView] = useState<ModalView>(() =>
    initialJob ? { kind: 'detail', job: initialJob } : { kind: 'list' }
  )
  const [fileBrowserOpen, setFileBrowserOpen] = useState(false)
  const [fileBrowserState, setFileBrowserState] = useState<{
    providerId: string
    path: string
  } | null>(null)

  // Keep closing content stable for the exit animation, then reset before the next open is committed.
  const [previousInput, setPreviousInput] = useState(() => ({
    open,
    sessionId,
    initialJobId: initialJob?.job_id
  }))
  const inputChanged =
    open !== previousInput.open ||
    sessionId !== previousInput.sessionId ||
    initialJob?.job_id !== previousInput.initialJobId
  if (inputChanged) {
    setPreviousInput({ open, sessionId, initialJobId: initialJob?.job_id })
    if (open) {
      setView(initialJob ? { kind: 'detail', job: initialJob } : { kind: 'list' })
    }
  }

  const handleSelectJob = useCallback((job: JobSummary) => {
    setView({ kind: 'detail', job })
  }, [])

  const handleBack = useCallback(() => {
    setView({ kind: 'list' })
  }, [])

  const handleOpenFileBrowser = useCallback((path: string, providerId: string) => {
    setFileBrowserState({ path, providerId })
    setFileBrowserOpen(true)
  }, [])

  return (
    <>
      <Dialog.Root
        open={open}
        onOpenChange={(o) => {
          if (!o) onClose()
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className={cn(dialogOverlayClassName, 'z-[70]')} />
          <Dialog.Content
            className={dialogPanelClassName(
              'z-[70] flex w-[640px] max-w-[calc(100vw-2rem)] max-h-[82vh] flex-col overflow-auto p-0'
            )}
            aria-label={t('Remote job details')}
            data-testid="job-detail-modal"
          >
            {/* Header */}
            <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <span className={dialogTitleClassName}>{t('Remote job details')}</span>
              <Dialog.Close asChild>
                <Button type="button" variant="ghost" size="icon-sm" aria-label={t('Close')}>
                  <X className="size-4" />
                </Button>
              </Dialog.Close>
            </div>

            {/* View: list or detail */}
            {view.kind === 'list' ? (
              <SessionJobsList
                sessionId={sessionId}
                onSelectJob={handleSelectJob}
                onClose={onClose}
              />
            ) : (
              <JobDetailView
                job={view.job}
                onBack={handleBack}
                onOpened={onClose}
                onOpenFileBrowser={handleOpenFileBrowser}
              />
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* FileBrowserModal for remote workdir navigation */}
      {fileBrowserState && (
        <FileBrowserModal
          open={fileBrowserOpen}
          onClose={() => setFileBrowserOpen(false)}
          initialProviderId={fileBrowserState.providerId}
          initialPath={fileBrowserState.path}
        />
      )}
    </>
  )
}
