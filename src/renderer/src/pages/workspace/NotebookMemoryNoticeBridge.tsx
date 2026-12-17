import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigationStore } from '@/stores/navigation-store'
import { useSessionStore } from '@/stores/session-store'
import { ActionToast } from '@/components/ActionToast'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import * as Dialog from '@/components/ui/dialog'
import {
  dialogBodyClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import {
  dismissNotebookMemoryRejection,
  dismissNotebookMemoryPressure,
  observeNotebookMemoryPolicy,
  presentNotebookMemoryRejection,
  recordNotebookMemoryCheck,
  registerPressureCompute,
  useNotebookMemoryNoticeStore
} from '@/stores/notebook-memory-notice-store'
import type { ComputeResourceTarget } from '@/stores/preview-workbench-contract'
import { ComputeHostUsage } from './ComputePanel'
import type { NotebookProcessMonitorSnapshot } from '../../../../shared/notebook-process-monitor'
import type { NotebookMemoryRejectedEvent } from '../../../../shared/notebook-memory'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../shared/web-caller-location'

type MemoryReading = NotebookMemoryRejectedEvent['memory']

function MemoryCheckDetails({
  trigger,
  latest
}: {
  trigger: MemoryReading
  latest?: MemoryReading
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const readings = latest ? [trigger, latest] : [trigger]
  const formatted = new Intl.NumberFormat(i18n?.language, { maximumFractionDigits: 2 })
  const bytes = (value: number): string =>
    value < 1024 ** 3
      ? `${formatted.format(value / 1024 ** 2)} MiB`
      : `${formatted.format(value / 1024 ** 3)} GiB`
  // An ancestor can block a healthy-looking leaf. Compare the same group and limit across checks.
  const cgroupRows = readings
    .flatMap(({ reason, limitingCgroupPath }) =>
      limitingCgroupPath && (reason === 'linux-cgroup-high' || reason === 'linux-cgroup-low')
        ? [{ path: limitingCgroupPath, high: reason === 'linux-cgroup-high' }]
        : []
    )
    .filter(
      (entry, index, all) =>
        all.findIndex((other) => other.path === entry.path && other.high === entry.high) === index
    )
  const result = (reading: MemoryReading): string => {
    if (reading.status === 'healthy') return t('Memory has recovered')
    if (reading.status === 'unavailable') return t('Unavailable')
    if (reading.reason === 'windows-commit-low' || reading.reason === 'linux-commit-low')
      return t('Low remaining commit capacity')
    if (reading.reason === 'windows-physical-low' || reading.reason === 'linux-memory-low')
      return t('Low available RAM')
    switch (reading.reason) {
      case 'mac-memory-warning':
        return t('Memory pressure warning')
      case 'mac-memory-critical':
        return t('Critical memory pressure')
      case 'mac-memory-recovering':
        return t('Waiting for stable memory pressure')
      case 'linux-cgroup-high':
        return t('cgroup throttling threshold')
      case 'linux-cgroup-low':
        return t('Low cgroup memory headroom')
      default:
        return t('System memory is under pressure')
    }
  }
  const row = (
    label: string,
    value: (reading: MemoryReading) => string | undefined
  ): React.JSX.Element | null => {
    const cells = readings.map(value)
    if (cells.every((cell) => cell === undefined)) return null
    return (
      <tr key={label} className="border-t border-border">
        <th scope="row" className="py-2 pr-2 text-left font-normal text-muted-foreground">
          {label}
        </th>
        {cells.map((cell, index) => (
          <td key={index} className="px-1 py-2 align-top tabular-nums">
            {cell ?? '—'}
          </td>
        ))}
      </tr>
    )
  }
  return (
    <details className="mt-2 border-t border-border pt-2 text-xs leading-5">
      <summary className="cursor-pointer rounded-sm text-muted-foreground underline decoration-dotted underline-offset-4">
        {t('Memory check details')}
      </summary>
      <table className="mt-2 w-full table-fixed text-left">
        <thead>
          <tr>
            <td />
            <th scope="col" className="px-1 py-1 font-medium">
              {t('When execution was blocked')}
            </th>
            {latest && (
              <th scope="col" className="px-1 py-1 font-medium">
                {t('Latest check')}
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {row(t('Checked at'), (r) => new Date(r.checkedAt).toLocaleTimeString(i18n?.language))}
          {row(t('Status'), result)}
          {row(t('Recovery time remaining'), (r) =>
            r.recoveryRemainingMs === undefined
              ? undefined
              : Math.ceil(r.recoveryRemainingMs / 1000).toLocaleString(i18n?.language, {
                  style: 'unit',
                  unit: 'second',
                  unitDisplay: 'short'
                })
          )}
          {cgroupRows.map(({ path, high }) => {
            const metric = high
              ? t('cgroup usage / throttling limit')
              : t('cgroup usage / hard limit')
            return row(cgroupRows.length > 1 ? `${metric} (${path})` : metric, (r) => {
              const constraint = r.cgroupConstraints?.find((entry) => entry.path === path)
              const limit = high ? constraint?.highBytes : constraint?.maxBytes
              return constraint && limit !== undefined
                ? `${bytes(constraint.currentBytes)} / ${bytes(limit)}`
                : undefined
            })
          })}
          {row(t('Remaining capacity threshold'), (r) => {
            if (r.remainingThresholdRatio === undefined) return undefined
            const percent = r.remainingThresholdRatio.toLocaleString(i18n?.language, {
              style: 'percent',
              maximumFractionDigits: 2
            })
            return r.reason === 'windows-physical-low' && r.totalBytes !== undefined
              ? `${bytes(r.remainingThresholdRatio * r.totalBytes)} (${percent})`
              : percent
          })}
          {row(t('Available RAM / total'), (r) =>
            r.availableBytes !== undefined && r.totalBytes !== undefined
              ? `${bytes(r.availableBytes)} / ${bytes(r.totalBytes)}`
              : undefined
          )}
          {row(t('Committed / limit'), (r) =>
            r.committedBytes !== undefined && r.commitLimitBytes !== undefined
              ? `${bytes(r.committedBytes)} / ${bytes(r.commitLimitBytes)}`
              : undefined
          )}
        </tbody>
      </table>
      <details className="mt-2 text-muted-foreground">
        <summary className="cursor-pointer">{t('Technical details')}</summary>
        <pre className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap rounded bg-muted p-2">
          {JSON.stringify({ trigger, latest }, null, 2)}
        </pre>
      </details>
    </details>
  )
}

export const NotebookMemoryNoticeBridge = ({
  projectId,
  onManage,
  onContinue
}: {
  projectId?: string
  onManage?: (target: ComputeResourceTarget | undefined, onOpened: () => void) => void
  onContinue?: (event: NotebookMemoryRejectedEvent) => void | Promise<void>
}): React.JSX.Element => {
  const { t } = useTranslation()
  const { rejection, latestCheck, terminal, rejectedTerminalId } = useNotebookMemoryNoticeStore()
  const reproductionRejection = rejection?.source === 'reproduction'
  const terminalRejection = rejection?.source === 'user' && rejection.inputKind === 'terminal'
  const retryTerminal =
    terminalRejection && terminal && terminal.id === rejectedTerminalId && terminal.enabled
      ? terminal.retry
      : undefined
  useEffect(() => window.api.notebook?.onMemoryRejected?.(presentNotebookMemoryRejection), [])

  // The global toast outlives the workspace that owns Compute and its preview leave guards.
  useEffect(() => {
    if (!onManage) return
    return registerPressureCompute((onOpened) => onManage(undefined, onOpened))
  }, [onManage])

  const memory = latestCheck ?? rejection?.memory
  const polling = useRef(false)
  const retrying = useRef(false)
  const [busy, setBusy] = useState(false)
  const [failedCheck, setFailedCheck] = useState<NotebookMemoryRejectedEvent>()
  const refreshFailed = Boolean(rejection && failedCheck === rejection)
  const [actionError, setActionError] = useState<{ owner: string; message: string }>()
  const noticeScope = memory?.executionScope
  const noticeOwner = rejection
    ? `request:${rejection.refusalId ?? `${rejection.projectId}:${rejection.sessionId}:${rejection.inputKind}`}`
    : undefined
  useEffect(() => {
    const read = window.api.notebook?.getMemoryPolicyState
    if (!noticeScope || !rejection || !read) return
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async (): Promise<void> => {
      if (polling.current) {
        timer = setTimeout(() => void refresh(), 5000)
        return
      }
      polling.current = true
      try {
        const next = await read({ executionScope: noticeScope })
        if (!current) return
        setFailedCheck(undefined)
        const state = useNotebookMemoryNoticeStore.getState()
        if (state.rejection !== rejection) return
        recordNotebookMemoryCheck(rejection, next)
        if (
          next.status === 'healthy' &&
          useNotebookMemoryNoticeStore.getState().latestCheck === next
        ) {
          useNotebookMemoryNoticeStore.setState({
            dismissedPressureScopes: state.dismissedPressureScopes.filter(
              (scope) => scope !== noticeScope
            ),
            pressure:
              state.pressure?.memory.executionScope === noticeScope ? undefined : state.pressure
          })
        }
      } catch {
        if (current) setFailedCheck(rejection)
      } finally {
        polling.current = false
        if (current) timer = setTimeout(() => void refresh(), 5000)
      }
    }
    void refresh()
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [noticeScope, rejection])

  const recovered = memory?.status === 'healthy' && !refreshFailed
  const unavailable = memory?.status === 'unavailable'
  const repairRequired =
    unavailable &&
    [
      'memory-component-unavailable',
      'mac-memory-unavailable',
      'platform-unavailable',
      'execution-domain-unavailable'
    ].includes(memory.reason)
  const isRemote = document.documentElement.getAttribute(WEB_CALLER_LOCATION_ATTRIBUTE) === 'remote'
  const projectMismatch = Boolean(rejection && rejection.projectId !== projectId)
  const manageDisabled = !onManage || (isRemote && projectMismatch)
  const manage = (): void => {
    if (!rejection || !onManage || manageDisabled) return
    onManage(isRemote ? undefined : rejection, () => {
      if (useNotebookMemoryNoticeStore.getState().rejection === rejection)
        dismissNotebookMemoryRejection()
    })
  }
  const retry = async (): Promise<void> => {
    if (!rejection || retrying.current || !noticeOwner) return
    if (retryTerminal) {
      dismissNotebookMemoryRejection()
      await retryTerminal()
      return
    }
    if (!reproductionRejection || !onContinue || rejection.projectId !== projectId) return
    retrying.current = true
    setBusy(true)
    try {
      await onContinue(rejection)
      const latest = useNotebookMemoryNoticeStore.getState().rejection
      if (latest?.refusalId === rejection.refusalId && latest?.sessionId === rejection.sessionId)
        dismissNotebookMemoryRejection()
    } catch (error) {
      setActionError({
        owner: noticeOwner,
        message: error instanceof Error ? error.message : String(error)
      })
    } finally {
      retrying.current = false
      setBusy(false)
    }
  }
  return (
    <>
      <Dialog.Root
        open={Boolean(rejection)}
        onOpenChange={(open) => {
          if (!open) dismissNotebookMemoryRejection()
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className={dialogOverlayClassName} />
          <Dialog.Content
            className={dialogPanelClassName('flex w-[min(520px,calc(100vw-2rem))] flex-col p-0')}
            data-testid="notebook-memory-notice"
          >
            <div className={dialogHeaderClassName}>
              <Dialog.Title className={dialogTitleClassName}>
                {recovered
                  ? t('Notebook execution needs your decision.')
                  : unavailable
                    ? t('Notebook memory checking is unavailable')
                    : t('System memory is under pressure')}
              </Dialog.Title>
              <Dialog.Description className="sr-only">
                {t('Notebook execution needs your decision.')}
              </Dialog.Description>
            </div>
            <div className={dialogBodyClassName}>
              <Alert
                level="warning"
                variant="inline"
                description={
                  terminalRejection || reproductionRejection
                    ? t(
                        'This code did not run. Choose whether to retry or manage Notebook resources.'
                      )
                    : t(
                        'Manage Notebook resources or send a new message in the affected conversation when ready.'
                      )
                }
              >
                {rejection && (
                  <MemoryCheckDetails trigger={rejection.memory} latest={latestCheck} />
                )}
              </Alert>
              {repairRequired ? (
                <p className="mt-3 text-sm text-text-200">
                  {t(
                    'The memory checking component is unavailable. Update or repair the installation before retrying.'
                  )}
                </p>
              ) : unavailable ? (
                <p className="mt-3 text-sm text-text-200">
                  {t(
                    'Available memory could not be confirmed. Recheck after the sampling cooldown.'
                  )}
                </p>
              ) : null}
              {refreshFailed ? (
                <p className="mt-3 text-sm text-text-200" role="status">
                  {t('The latest memory status could not be read. Retry will check it again.')}
                </p>
              ) : null}
              {recovered ? (
                <p className="mt-3 text-sm text-text-200" role="status">
                  {t('Memory has recovered. Execution still requires your choice.')}
                </p>
              ) : null}
              {terminalRejection && !retryTerminal ? (
                <p className="mt-3 text-sm text-text-200">
                  {t('Return to the same active Notebook terminal to retry its current contents.')}
                </p>
              ) : null}
              {isRemote && projectMismatch ? (
                <p className="mt-3 text-sm text-text-200">
                  {t('Open the affected project to retry or manage its Notebook resources.')}
                </p>
              ) : null}
              {actionError && actionError.owner === noticeOwner ? (
                <Alert level="warning" variant="inline" description={actionError.message} />
              ) : null}
            </div>
            <div className={dialogFooterClassName}>
              <Button variant="ghost" onClick={dismissNotebookMemoryRejection}>
                {t('Cancel')}
              </Button>
              <Button variant="secondary" disabled={manageDisabled || busy} onClick={manage}>
                {t('Manage Notebook resources')}
              </Button>
              {rejection && (terminalRejection || reproductionRejection) ? (
                <Button
                  aria-busy={busy || undefined}
                  disabled={
                    busy ||
                    (terminalRejection
                      ? !retryTerminal
                      : rejection.projectId !== projectId || !onContinue)
                  }
                  onClick={() => void retry()}
                >
                  {reproductionRejection
                    ? t('Open reproducibility checks')
                    : t('Recheck and retry')}
                </Button>
              ) : null}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  )
}

const LocalMonitor = lazy(() =>
  import('./ComputeProcessMonitor').then(({ ComputeProcessMonitor }) => ({
    default: ComputeProcessMonitor
  }))
)

function HomeComputePanel(): React.JSX.Element {
  const sessions = useSessionStore((state) => state.sessions)
  const openSession = useNavigationStore((state) => state.openSession)
  return (
    <LocalMonitor
      sessionTitles={new Map(sessions.map(({ id, title }) => [id, title]))}
      openSession={(projectId, sessionId) => openSession(projectId, sessionId, 'user')}
    />
  )
}

function canReadLocalMonitor(): boolean {
  return (
    document.documentElement.getAttribute(WEB_CALLER_LOCATION_ATTRIBUTE) !== 'remote' &&
    typeof window.api.notebook?.getProcessMonitor === 'function'
  )
}

function PressureUsage(): React.JSX.Element | null {
  const [host, setHost] = useState<NotebookProcessMonitorSnapshot['host']>()
  useEffect(() => {
    if (!canReadLocalMonitor()) return
    let active = true
    // The toast needs a single sample. Ongoing refresh belongs to the Compute panel.
    const sample = async (): Promise<void> => {
      try {
        const snapshot = await window.api.notebook.getProcessMonitor({ sourceIds: [] })
        if (active) setHost(snapshot.host)
      } catch {
        // Keep the warning and its actions available when sampling fails.
      }
    }
    void sample()
    return () => {
      active = false
    }
  }, [])
  return host ? (
    <span className="flex flex-wrap gap-x-4 gap-y-1">
      <ComputeHostUsage host={host} />
    </span>
  ) : null
}

// Home has no project preview. Only mount the local monitor after an explicit request.
export function HomeComputeBridge(): React.JSX.Element | null {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!canReadLocalMonitor()) return
    return registerPressureCompute((onOpened) => {
      setOpen(true)
      onOpened()
    })
  }, [])
  if (!open) return null
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed inset-y-0 right-0 flex w-full flex-col border-l border-border bg-card pt-[var(--windows-titlebar-height,0px)] text-foreground shadow-dialog outline-none sm:w-[min(46rem,calc(100vw-4rem))]"
        >
          <header className={dialogHeaderClassName}>
            <Dialog.Title className={dialogTitleClassName}>{t('Compute')}</Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="ghost" size="sm">
                {t('Close')}
              </Button>
            </Dialog.Close>
          </header>
          <div className="@container/compute min-h-0 flex-1 overflow-y-auto p-4">
            <Suspense fallback={t('Loading…')}>
              <HomeComputePanel />
            </Suspense>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

// Render in the shared bottom stack, never in the workspace's height-constrained grid.
export const NotebookMemoryPressureNotice = (): React.JSX.Element | null => {
  const { t } = useTranslation()
  useEffect(() => window.api.notebook?.onMemoryPolicyChanged?.(observeNotebookMemoryPolicy), [])
  const pressure = useNotebookMemoryNoticeStore((state) => state.pressure)
  const rejection = useNotebookMemoryNoticeStore((state) => state.rejection)
  const openCompute = useNotebookMemoryNoticeStore((state) => state.openCompute)
  if (!pressure || rejection) return null
  const handleOpenCompute = (): void => {
    openCompute?.(() => {
      if (useNotebookMemoryNoticeStore.getState().pressure === pressure)
        dismissNotebookMemoryPressure()
    })
  }
  return (
    <div data-bottom-notice className="pointer-events-auto">
      <ActionToast
        key={pressure.memory.executionScope}
        title={t('System memory is under pressure')}
        level="warning"
        compactMeta={<PressureUsage />}
        actionLabel={t('Open Compute')}
        onAction={openCompute ? handleOpenCompute : undefined}
        dismissLabel={t('Close')}
        onDismiss={dismissNotebookMemoryPressure}
        autoDismissMs={6000}
        className="static inset-auto mx-0 w-full max-w-none"
        testId="notebook-memory-pressure-toast"
      />
    </div>
  )
}
