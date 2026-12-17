import { useLiteratureHost } from '../renderer-host'
import { ExternalTextLink } from '@/components/ExternalTextLink'
import { AlertDiagnostics } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import * as Dialog from '@/components/ui/dialog'
import {
  dialogDescriptionClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type {
  LiteratureFailure,
  LiteratureMetadataField
} from '@aipoch/literature-discovery/contracts'
import { literatureJobProgress, type LiteratureJobRequest } from '@aipoch/literature-discovery/jobs'
import { oversizedLiteratureReference } from '@aipoch/literature-library/client'
import type { LiteratureItemView } from '@aipoch/literature-library/contracts'
import { literatureMetadataProviderLabel } from '@aipoch/literature-library/contracts'
import type { TFunction } from 'i18next'
import { ChevronRight, CircleAlert, LoaderCircle, X } from 'lucide-react'
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatBytes } from '../../../../../shared/update'
import { LiteratureOversizedNotice } from '../list/LiteratureOversizedNotice'
import { useLiteratureClient } from '../literature-read-pages'
import { LiteratureAlert } from '../LiteratureAlert'

type BatchLookupMode = 'metadata' | 'full-text'
const progressClassName =
  'h-1.5 w-full overflow-hidden rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary [&::-moz-progress-bar]:bg-primary'
type Row = import('@aipoch/literature-discovery/jobs').LiteratureJobRowView
type Job = import('@aipoch/literature-discovery/jobs').LiteratureJobView

const warningClassName = 'text-status-warning-foreground dark:text-status-warning-dark-foreground'

const canRetry = (row: Row): boolean =>
  row.status === 'error' &&
  (!row.failures?.length || row.failures.some(({ retryable }) => retryable))

type BatchSummary = Record<Row['status'], number> & {
  total: number
  selected: number
  retryable: number
  failurePhase?: LiteratureFailure['phase']
}

// A source can fail even when another source supplied a usable PDF.
// Count references by their outcome, and only classify failures with known provenance.
function summarizeRows(rows: Row[], mode: BatchLookupMode): BatchSummary {
  const counts = { ready: 0, done: 0, skipped: 0, pending: 0, searching: 0, saving: 0, error: 0 }
  const phases = new Set<LiteratureFailure['phase'] | undefined>()
  let selected = 0
  let retryable = 0
  for (const row of rows) {
    counts[row.status]++
    if (row.status === 'ready' && row.checked) selected++
    if (row.status !== 'error') continue
    if (canRetry(row)) retryable++
    if (!row.failures?.length) phases.add(undefined)
    for (const failure of row.failures ?? []) phases.add(failure.phase)
  }
  return {
    ...counts,
    selected,
    retryable,
    pending: counts.pending + counts.searching,
    total: rows.length,
    failurePhase: mode === 'full-text' && phases.size === 1 ? [...phases][0] : undefined
  }
}

function BatchResults({ counts }: { counts: BatchSummary }): React.JSX.Element {
  const { t } = useTranslation()
  const failureLabel =
    counts.failurePhase === 'search'
      ? t('Search failed')
      : counts.failurePhase === 'apply'
        ? t('Download failed')
        : t('Failed')
  const results = [
    { label: t('Total references'), value: counts.total },
    { label: t('Awaiting review'), value: counts.ready },
    { label: t('Completed'), value: counts.done },
    { label: t('Skipped'), value: counts.skipped },
    { label: t('Pending'), value: counts.pending },
    { label: failureLabel, value: counts.error, warning: true }
  ].filter(({ value }) => value > 0)
  const columns =
    results.length === 4
      ? 'grid-cols-2 sm:grid-cols-4'
      : 'grid-cols-[repeat(auto-fit,minmax(5rem,1fr))]'
  return (
    <dl className={`grid gap-3 py-1 text-center text-xs ${columns}`}>
      {results.map(({ label, value, warning }) => (
        <div key={label} className="flex min-w-0 flex-col [overflow-wrap:anywhere]">
          <dt>{label}</dt>
          <dd
            className={`order-first text-lg font-semibold ${warning ? warningClassName : 'text-foreground'}`}
          >
            {value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

const spinner = (
  <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
)

type ReviewPatch = Partial<Pick<Row, 'checked' | 'candidateId'>>
type RowLabels = {
  status: Record<Row['status'], string>
  message: Record<string, string>
  failure: (failure: LiteratureFailure) => string
}

function getRowLabels(t: TFunction): RowLabels {
  const failureLabels = {
    'rate-limit': t('Source rate limit reached. Search again later.'),
    authentication: t('Check this source’s credentials in Settings, then search again.'),
    timeout: t('The source timed out. Retry this reference.'),
    network: t('The source could not be reached. Check the connection and retry.'),
    unavailable: t('This reference is deleted or unavailable. Check it in the Library.'),
    conflict: t('This reference changed. Search again and review the results.'),
    'no-result': t('No metadata was found. Check the identifier or edit the reference.'),
    'no-full-text': t('No freely accessible full-text PDF was found.'),
    unknown: t('The source could not complete this operation. Retry or edit the reference.')
  }
  const sourceNames: Record<string, string> = {
    openalex: t('OpenAlex'),
    unpaywall: t('Unpaywall'),
    pmc: t('PubMed Central'),
    arxiv: t('arXiv')
  }
  const failureMessage = (failure: LiteratureFailure): string => {
    if (failure.source === 'provider' || failure.source === 'catalog')
      return failureLabels[failure.code]
    const source = sourceNames[failure.source] ?? literatureMetadataProviderLabel(failure.source)
    if (failure.code === 'timeout') return t('{{source}} request timed out.', { source })
    if (failure.code === 'rate-limit')
      return t('{{source}} is rate limiting requests. Try again later.', { source })
    return `${source}: ${failureLabels[failure.code]}`
  }
  const messageLabels: Record<string, string> = {
    'Search again to refresh this older metadata review.': t(
      'Search again to refresh this older metadata review.'
    ),
    'Needs identifiers': t('Needs identifiers'),
    'No missing metadata was found.': t('No missing metadata was found.'),
    'PDF already attached': t('PDF already attached'),
    'Some sources were unavailable. Results may be incomplete.': t(
      'Some sources were unavailable. Results may be incomplete.'
    ),
    'No freely accessible full-text PDF was found.': t(
      'No freely accessible full-text PDF was found.'
    ),
    'Source rate limit reached. Search again later.': t(
      'Source rate limit reached. Search again later.'
    ),
    'The selected source changed. Search again and review the results.': t(
      'The selected source changed. Search again and review the results.'
    ),
    'Metadata could not be completed.': t('Metadata could not be completed.'),
    'PDF could not be added': t('PDF could not be added'),
    'Full-text search failed. Try again.': t('Full-text search failed. Try again.')
  }

  const status = {
    pending: t('Pending'),
    searching: t('Searching…'),
    ready: t('Awaiting review'),
    skipped: t('Skipped'),
    error: t('Failed'),
    saving: t('Saving…'),
    done: t('Completed')
  }
  return { status, message: messageLabels, failure: failureMessage }
}

function BatchLookupRow({
  row,
  index,
  mode,
  busy,
  labels,
  fieldLabel,
  showFailurePhase,
  progress,
  retrying,
  onUpdate,
  onRetry
}: {
  row: Row
  index: number
  mode: BatchLookupMode
  busy: boolean
  labels: RowLabels
  fieldLabel: (field: LiteratureMetadataField) => string
  showFailurePhase: boolean
  progress?: NonNullable<Job['progress']>['value']
  retrying?: boolean
  onUpdate: (id: string, patch: ReviewPatch) => void
  onRetry?: (id: string) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const candidate = row.candidates?.find(({ id }) => id === row.candidateId)
  const reference = row.item?.item.title || row.id
  const hasPdf = mode === 'full-text' && row.status === 'ready' && Boolean(candidate)
  const diagnostics = row.failures?.length ? (
    <AlertDiagnostics
      mode="disclosure"
      label={hasPdf ? t('Unavailable sources') : t('Technical details')}
      text={row.failures
        .map(({ source, code, phase }) => `${source} / ${code} / ${phase}`)
        .join('\n')}
    >
      {hasPdf
        ? row.failures.map((failure, index) => (
            <p key={index} className="mt-1">
              {labels.failure(failure)}
            </p>
          ))
        : null}
    </AlertDiagnostics>
  ) : null
  return (
    <li className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-2 py-3">
      <div className="pt-0.5 text-xs text-muted-foreground">
        {row.status === 'ready' ? (
          <input
            type="checkbox"
            className="accent-primary"
            checked={row.checked}
            disabled={busy}
            aria-label={`${t('Select reference')}: ${reference}`}
            onChange={(event) => onUpdate(row.id, { checked: event.target.checked })}
          />
        ) : row.status === 'error' ? (
          <CircleAlert className={`size-4 ${warningClassName}`} aria-hidden="true" />
        ) : (
          index + 1
        )}
      </div>
      <div className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p className="min-w-0 flex-[1_1_10rem] break-words text-sm font-medium leading-5">
            {row.item?.item.title ?? t('Reference')}
          </p>
          {onRetry && canRetry(row) ? (
            <Button
              variant="ghost"
              className="h-6 px-1.5 text-xs"
              aria-busy={retrying || undefined}
              aria-label={`${t('Retry this reference')}: ${reference}`}
              size="sm"
              disabled={busy}
              onClick={() => onRetry(row.id)}
            >
              {retrying ? spinner : null}
              {t('Retry')}
            </Button>
          ) : (
            <span className="shrink-0 text-xs text-muted-foreground">
              {labels.status[row.status]}
            </span>
          )}
        </div>
        {!hasPdf && row.failures?.length ? (
          <div className="space-y-1 text-xs text-muted-foreground">
            {row.failures.map((failure, index) => (
              <p key={index}>
                {mode === 'full-text' && showFailurePhase && row.status === 'error'
                  ? `${failure.phase === 'apply' ? t('Download') : t('Search')}: `
                  : null}
                {labels.failure(failure)}
              </p>
            ))}
            {diagnostics}
          </div>
        ) : null}
        {row.message && !row.failures?.length ? (
          <p className="text-xs text-muted-foreground">
            {labels.message[row.message] ?? row.message}
          </p>
        ) : null}
        {row.metadata ? (
          <details className="text-xs">
            <summary className="cursor-pointer text-primary">
              {t('View details')} ·{' '}
              {[
                ...new Set(
                  (row.metadata.sources ?? [{ provider: row.metadata.provider }]).map((source) =>
                    literatureMetadataProviderLabel(source.provider)
                  )
                )
              ].join(' / ')}{' '}
              ·{' '}
              {t('{{count}} missing fields', {
                count: row.metadata.filled.length,
                defaultValue_one: '{{count}} missing field'
              })}
            </summary>
            <dl className="mt-2 space-y-2">
              {row.metadata.filled.map(({ field, value }) => (
                <div key={field}>
                  <dt className="text-muted-foreground">{fieldLabel(field)}</dt>
                  <dd className="break-words">{value}</dd>
                </div>
              ))}
              {row.metadata.conflicts.length ? (
                <div>
                  <dt className="font-medium">{t('Existing values kept')}</dt>
                  <dd className="mt-1 space-y-1">
                    {row.metadata.conflicts.map(({ field, currentValue }) => (
                      <p key={field}>
                        {fieldLabel(field)}: {currentValue}
                      </p>
                    ))}
                  </dd>
                </div>
              ) : null}
            </dl>
          </details>
        ) : null}
        {candidate ? (
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={row.candidateId}
              disabled={busy || row.status !== 'ready'}
              onValueChange={(candidateId) => onUpdate(row.id, { candidateId })}
            >
              <SelectTrigger
                className="h-8 min-w-0 flex-1 text-xs max-sm:basis-full"
                aria-label={`${t('Source')}: ${reference}`}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-w-[calc(100vw-2rem)]">
                {row.candidates?.map((source) => (
                  <SelectItem
                    key={source.id}
                    value={source.id}
                    className="[overflow-wrap:anywhere]"
                  >
                    {source.source} ({new URL(source.sourceUrl ?? source.url).hostname})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <ExternalTextLink
              href={candidate.sourceUrl ?? new URL(candidate.url).origin}
              className="shrink-0 text-xs"
            >
              {t('Open source')}
            </ExternalTextLink>
          </div>
        ) : null}
        {hasPdf && diagnostics ? (
          <div className="text-xs text-muted-foreground">{diagnostics}</div>
        ) : null}
        {progress ? (
          <div className="space-y-1 text-xs text-muted-foreground">
            <progress
              className={progressClassName}
              max={progress.totalBytes}
              value={progress.totalBytes ? progress.receivedBytes : undefined}
              aria-label={t('Downloading…')}
            />
            <p>
              {formatBytes(progress.receivedBytes)}
              {progress.totalBytes ? ` / ${formatBytes(progress.totalBytes)}` : ''} ·{' '}
              {formatBytes(progress.bytesPerSecond)}/s
            </p>
          </div>
        ) : null}
      </div>
    </li>
  )
}

export const LiteratureBatchLookupDialog = ({
  itemIds,
  initialItems,
  mode,
  jobId: existingJobId,
  fieldLabel,
  onClose,
  onChanged
}: {
  itemIds: string[]
  initialItems: LiteratureItemView[]
  mode: BatchLookupMode
  jobId?: string
  fieldLabel: (field: LiteratureMetadataField) => string
  onClose: () => void
  onChanged: (itemIds: string[]) => void
}): React.JSX.Element => {
  const { readLiteratureJobPages } = useLiteratureClient()

  const { api: hostApi } = useLiteratureHost()

  const { t } = useTranslation()
  const dialogId = useId()
  const [requestId] = useState(() => crypto.randomUUID())
  const [job, setJob] = useState<Job>()
  const [rows, setRows] = useState<Row[]>(() =>
    itemIds.map((id) => ({
      id,
      item: initialItems.find((item) => item.id === id),
      status: 'pending',
      checked: true
    }))
  )
  const [oversizedItemId, setOversizedItemId] = useState<string>()
  const [error, setError] = useState(false)
  const [pendingCommand, setPendingCommand] = useState<LiteratureJobRequest>()
  const sending = pendingCommand !== undefined
  const retrying = pendingCommand?.action === 'retry-failed' ? pendingCommand : undefined
  const retryingBatch = Boolean(retrying && !retrying.itemIds)
  const restarting = pendingCommand?.action === 'retry'
  const jobRef = useRef<Job | undefined>(undefined)
  const failedCommand = useRef<LiteratureJobRequest | undefined>(undefined)
  const draftWrites = useRef(Promise.resolve())
  const pendingDrafts = useRef(
    new Map<string, { itemId: string; checked: boolean; candidateId?: string }>()
  )
  const receive = (value: Job): void => {
    const prior = jobRef.current
    if (prior && value.updatedAt < prior.updatedAt) return
    const failed = failedCommand.current
    // A newer snapshot can already include a retry whose response was lost.
    if (
      prior &&
      value.updatedAt > prior.updatedAt &&
      (failed?.action === 'retry' || failed?.action === 'retry-failed')
    )
      failedCommand.current = undefined
    if (
      failed?.action === 'apply' &&
      failed.selections.some((selection) => {
        if (pendingDrafts.current.has(selection.itemId)) return false
        const row = value.rows.find(({ id }) => id === selection.itemId)
        return (
          !row ||
          row.status !== 'ready' ||
          !row.checked ||
          row.candidateId !== selection.candidateId
        )
      })
    )
      failedCommand.current = undefined
    const changedRows = prior
      ? value.rows
          .filter((row, index) => row.status === 'done' && prior.rows[index]?.status !== 'done')
          .map((row) => row.id)
      : []
    jobRef.current = value
    if (!prior || prior.state !== value.state)
      window.dispatchEvent(new Event('literature-jobs-changed'))
    setJob(value)
    setRows((current) => {
      const byId = new Map(current.map((row) => [row.id, row]))
      return value.rows.map((row) => {
        const local = byId.get(row.id)
        return pendingDrafts.current.has(row.id) &&
          local &&
          local.status === 'ready' &&
          row.status === 'ready'
          ? {
              ...row,
              checked: local.checked,
              candidateId: row.candidates?.some(({ id }) => id === local.candidateId)
                ? local.candidateId
                : row.candidateId
            }
          : row
      })
    })
    if (changedRows.length) onChanged(changedRows)
  }
  const receiveFromPoll = useEffectEvent(receive)
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    let id = existingJobId
    let inFlight = false
    const poll = async (): Promise<void> => {
      if (inFlight) return
      inFlight = true
      try {
        const result = await readLiteratureJobPages(
          await hostApi.literature.jobs(
            id
              ? { action: 'get', jobId: id, ifUpdatedAt: jobRef.current?.updatedAt }
              : { action: 'create', mode, itemIds, requestId }
          )
        )
        if (!active) return
        const value = result.jobs[0]
        if (value) {
          id = value.id
          receiveFromPoll(value)
        } else if (!jobRef.current) throw new Error('Task unavailable')
        else if (result.progress || jobRef.current.progress)
          setJob((current) => (current ? { ...current, progress: result.progress } : current))
        setOversizedItemId(undefined)
        if (pendingDrafts.current.size === 0 && !failedCommand.current) setError(false)
      } catch (error) {
        if (active) {
          setOversizedItemId(oversizedLiteratureReference(error))
          setError(true)
        }
      } finally {
        inFlight = false
        const running =
          jobRef.current && ['queued', 'running', 'pausing'].includes(jobRef.current.state)
        if (active)
          timer = setTimeout(() => void poll(), !document.hidden && running ? 1000 : 30_000)
      }
    }
    timer = setTimeout(() => void poll(), 0)
    const wake = (): void => {
      if (!document.hidden) {
        clearTimeout(timer)
        void poll()
      }
    }
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('focus', wake)
    window.addEventListener('literature-job-refresh', wake)
    return () => {
      active = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('focus', wake)
      window.removeEventListener('literature-job-refresh', wake)
    }
  }, [existingJobId, requestId, mode, itemIds, readLiteratureJobPages, hostApi.literature])
  const running = Boolean(job && ['queued', 'running', 'pausing'].includes(job.state))
  const busy = !job || running || sending
  const stopping = job?.state === 'pausing'
  const download = job?.progress
  const saveDrafts = (): Promise<void> => {
    const write = async (): Promise<void> => {
      const currentJob = jobRef.current
      const selections = [...pendingDrafts.current.values()]
      if (!currentJob || selections.length === 0) return
      const result = await readLiteratureJobPages(
        await hostApi.literature.jobs({
          action: 'review',
          jobId: currentJob.id,
          selections
        })
      )
      for (const selection of selections) {
        if (pendingDrafts.current.get(selection.itemId) === selection)
          pendingDrafts.current.delete(selection.itemId)
      }
      if (result.jobs[0]) receive(result.jobs[0])
    }
    // Retain failed selections so Retry and later commands can persist them again.
    draftWrites.current = draftWrites.current.then(write, write)
    return draftWrites.current
  }
  const update = (id: string, patch: ReviewPatch): void => {
    const row = rows.find((row) => row.id === id)
    if (!job || !row) return
    failedCommand.current = undefined
    const selected = { ...row, ...patch }
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)))
    pendingDrafts.current.set(id, {
      itemId: id,
      checked: selected.checked,
      candidateId: selected.candidateId
    })
    void saveDrafts().then(
      () => setError(false),
      () => setError(true)
    )
  }
  const sendCommand = async (request: LiteratureJobRequest): Promise<void> => {
    if (sending) return
    setPendingCommand(request)
    try {
      failedCommand.current = request
      await saveDrafts()
      const result = await readLiteratureJobPages(await hostApi.literature.jobs(request))
      if (result.jobs[0]) receive(result.jobs[0])
      failedCommand.current = undefined
      setError(false)
    } catch {
      setError(true)
    } finally {
      setPendingCommand(undefined)
    }
  }
  const command = async (
    action: 'apply' | 'retry' | 'retry-failed' | 'resume' | 'pause'
  ): Promise<void> => {
    if (!job) return
    await sendCommand(
      action === 'apply'
        ? {
            action,
            jobId: job.id,
            selections: rows
              .filter((row) => row.status === 'ready' && row.checked)
              .map((row) => ({ itemId: row.id, candidateId: row.candidateId }))
          }
        : { action, jobId: job.id }
    )
  }
  const retryReference = (itemId: string): void => {
    if (job) void sendCommand({ action: 'retry-failed', jobId: job.id, itemIds: [itemId] })
  }
  const rowLabels = getRowLabels(t)
  const paused = job?.state === 'paused'
  const counts = summarizeRows(rows, mode)
  const { selected, done, error: failed, skipped, retryable, pending } = counts
  const hasCandidates = counts.ready > 0
  const settled = Boolean(job) && !running && !paused
  const restartHint = t('Search again resets unfinished results and their selections.')
  const showRestart = !running && done < rows.length && (paused || done + retryable < rows.length)
  const notices = new Set(rows.flatMap((row) => row.notices ?? []))
  const optionalSources = [
    { name: t('OpenAlex'), requirement: t('API key required'), notice: 'openalex-not-configured' },
    {
      name: t('Unpaywall'),
      requirement: t('Contact email required'),
      notice: 'unpaywall-not-configured'
    }
  ].filter(({ notice }) => notices.has(notice))
  const allDone = settled && rows.length > 0 && done === rows.length
  const title = mode === 'metadata' ? t('Complete metadata') : t('Find full-text PDF')
  const phaseProgress = job ? literatureJobProgress(job) : { processed: 0, phaseTotal: rows.length }
  const progressLabel = (): string => {
    if (paused) return t('Paused')
    if (stopping) return t('Pausing after the current reference…')
    if (job?.state === 'queued') return t('Queued')
    if (job?.phase === 'apply') return mode === 'metadata' ? t('Saving…') : t('Downloading…')
    return t('Searching…')
  }
  const getStatusHint = (): string | null => {
    if (paused) return t('Progress is saved. Resume to continue unfinished references.')
    if (stopping) return t('Finishing the current reference before pausing.')
    if (running) return t('You can close this window. Tasks continue in the background.')
    if (failed) return null
    if (hasCandidates) return t('Review the results before applying them.')
    return done ? t('Completed results are saved.') : t('No results are available to apply.')
  }
  const statusHint = getStatusHint()
  const resumeLabel =
    job?.phase === 'apply'
      ? mode === 'metadata'
        ? t('Continue applying')
        : t('Continue download')
      : t('Continue search')
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName(
            'flex max-h-[85vh] w-[min(52rem,calc(100vw-2rem))] flex-col p-0'
          )}
        >
          <header className={`${dialogHeaderClassName} max-sm:px-4 max-sm:py-2`}>
            <div className="min-w-0">
              <Dialog.Title className={dialogTitleClassName}>{title}</Dialog.Title>
              <Dialog.Description
                className={
                  settled && !hasCandidates
                    ? 'sr-only'
                    : `${dialogDescriptionClassName} max-sm:sr-only`
                }
              >
                {mode === 'metadata'
                  ? t('Review missing fields before applying. Existing values are kept.')
                  : t(
                      'Review a source for each reference before downloading. References with PDFs are skipped.'
                    )}
              </Dialog.Description>
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onClose}
              aria-label={`${t('Close')}: ${title}`}
            >
              <X aria-hidden="true" />
            </Button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="space-y-2 border-b border-border-300/80 px-5 py-2 text-xs text-muted-foreground max-sm:space-y-1 max-sm:px-4 max-sm:py-2">
              {job ? (
                <>
                  <div role="status" className="tabular-nums">
                    {settled ? (
                      <BatchResults counts={counts} />
                    ) : (
                      <span className="font-medium text-foreground">{progressLabel()}</span>
                    )}
                  </div>
                  {statusHint ? <p>{statusHint}</p> : null}
                </>
              ) : null}
              {oversizedItemId ? <LiteratureOversizedNotice itemId={oversizedItemId} /> : null}
              {error && !oversizedItemId ? (
                <LiteratureAlert
                  title={t('Background task could not be updated. Try again.')}
                  actions={{
                    primary: {
                      label: t('Retry'),
                      disabled: sending,
                      onClick: () => {
                        if (failedCommand.current) {
                          void sendCommand(failedCommand.current)
                          return
                        }
                        void saveDrafts().then(
                          () => window.dispatchEvent(new Event('literature-job-refresh')),
                          () => setError(true)
                        )
                      }
                    }
                  }}
                />
              ) : null}
              {!settled && pending > 0 ? (
                <p>
                  {t('Pending')}: {pending}
                </p>
              ) : null}
              {!settled ? (
                <div className="flex flex-wrap justify-between gap-2 tabular-nums">
                  <span>
                    {job?.phase === 'apply'
                      ? `${phaseProgress.processed} / ${phaseProgress.phaseTotal}`
                      : t('Checked {{checked}} of {{total}}', {
                          checked: rows.length - pending,
                          total: rows.length
                        })}
                  </span>
                  <span>
                    {t('Completed {{done}} · Skipped {{skipped}} · Failed {{failed}}', {
                      done,
                      skipped,
                      failed
                    })}
                  </span>
                </div>
              ) : null}
              {running || paused ? (
                <progress
                  className={progressClassName}
                  max={phaseProgress.phaseTotal || 1}
                  value={phaseProgress.processed}
                  aria-label={
                    job?.phase === 'apply'
                      ? mode === 'full-text'
                        ? t('Downloading…')
                        : t('Saving…')
                      : t('Search progress')
                  }
                />
              ) : null}
            </div>
            {optionalSources.length > 0 ? (
              <details className="group px-5 pt-2 text-xs text-muted-foreground max-sm:px-4">
                <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm leading-5 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                  <ChevronRight
                    className="size-3 shrink-0 group-open:rotate-90"
                    aria-hidden="true"
                  />
                  {t('{{count}} optional sources not searched', {
                    count: optionalSources.length,
                    defaultValue_one: '{{count}} optional source not searched'
                  })}
                </summary>
                <ul className="mt-1 space-y-1 pl-4">
                  {optionalSources.map(({ name, requirement }) => (
                    <li key={name}>
                      {name}: {requirement}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            <ol className="divide-y divide-border-300/60 px-5 max-sm:px-4">
              {rows.map((row, index) => (
                <BatchLookupRow
                  key={row.id}
                  row={row}
                  index={index}
                  mode={mode}
                  busy={busy}
                  labels={rowLabels}
                  fieldLabel={fieldLabel}
                  showFailurePhase={!counts.failurePhase}
                  progress={download?.itemId === row.id ? download.value : undefined}
                  retrying={retrying?.itemIds?.includes(row.id)}
                  onUpdate={update}
                  onRetry={settled ? retryReference : undefined}
                />
              ))}
            </ol>
          </div>
          {job ? (
            <footer
              className={`${dialogFooterClassName} items-center gap-2 max-sm:gap-1 max-sm:px-4 max-sm:py-2 [&_button]:py-1`}
            >
              {showRestart ? (
                <div className="mr-auto flex max-w-full items-center gap-2">
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-muted-foreground"
                          disabled={sending}
                          aria-busy={restarting || undefined}
                          aria-describedby={`${dialogId}-restart`}
                          onClick={() => void command('retry')}
                        >
                          {restarting ? spinner : null}
                          {t('Search again')}
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="top">{restartHint}</TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                  <span
                    id={`${dialogId}-restart`}
                    className="sr-only pointer-coarse:not-sr-only text-xs text-muted-foreground"
                  >
                    {restartHint}
                  </span>
                </div>
              ) : null}
              <Button
                variant={allDone ? 'default' : 'ghost'}
                className={hasCandidates && !running ? 'max-sm:hidden' : undefined}
                size="sm"
                onClick={onClose}
              >
                {allDone ? t('Done') : t('Close')}
              </Button>
              {running ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={stopping || sending}
                  onClick={() => void command('pause')}
                >
                  {stopping ? spinner : null}
                  {stopping ? t('Pausing after the current reference…') : t('Pause')}
                </Button>
              ) : (
                <>
                  {settled && rows.length > 1 && retryable > 0 ? (
                    <Button
                      variant={hasCandidates || error ? 'outline' : 'default'}
                      size="sm"
                      disabled={sending}
                      aria-busy={retryingBatch || undefined}
                      onClick={() => void command('retry-failed')}
                    >
                      {retryingBatch ? spinner : null}
                      {t('Retry failed references')}
                      {retryable < failed ? ` (${retryable})` : null}
                    </Button>
                  ) : null}
                  {hasCandidates ? (
                    <div className="flex max-w-full flex-wrap items-center justify-end gap-2 max-sm:gap-1">
                      {!selected ? (
                        <span
                          id={`${dialogId}-selection`}
                          className="text-xs text-muted-foreground"
                        >
                          {t('Select at least one result.')}
                        </span>
                      ) : null}
                      <Button
                        size="sm"
                        variant={paused || error ? 'outline' : 'default'}
                        aria-describedby={!selected ? `${dialogId}-selection` : undefined}
                        disabled={!selected || sending}
                        onClick={() => void command('apply')}
                      >
                        {mode === 'metadata' ? t('Apply selected') : t('Add selected')} ({selected})
                      </Button>
                    </div>
                  ) : null}
                  {paused ? (
                    <Button
                      size="sm"
                      variant={error ? 'outline' : 'default'}
                      disabled={sending}
                      onClick={() => void command('resume')}
                    >
                      {resumeLabel}
                    </Button>
                  ) : null}
                </>
              )}
            </footer>
          ) : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

export type { BatchLookupMode }
