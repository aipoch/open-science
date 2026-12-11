import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ErrorNotice } from '@/components/error-notice'
import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
import type { ClassifiedFailure } from '../../../../shared/failure/contract'
import type { NotebookProcessObservation } from '../../../../shared/notebook-process-monitor'

type StopScope = {
  sessionId: string
  projectId: string
  failure: ClassifiedFailure
}

export function NotebookStopNotice({
  sessionId,
  projectId,
  failure,
  onRecovered,
  onTargetUnavailable
}: StopScope & { onRecovered: () => void; onTargetUnavailable?: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const [resource, setResource] = useState<NotebookProcessObservation>()
  const [pending, setPending] = useState(false)
  const [retryFailed, setRetryFailed] = useState(false)
  const [targetUnavailable, setTargetUnavailable] = useState(false)
  const retrying = useRef(false)
  const processId = failure.diagnostics.requestId
  const canRetry = Boolean(
    processId && !isRemoteWebSurface() && window.api?.notebook?.terminateMonitoredProcess
  )
  const recover = useEffectEvent(onRecovered)
  const targetMissing = useEffectEvent(() => onTargetUnavailable?.())

  useEffect(() => {
    if (!canRetry || !window.api.notebook.getProcessMonitor) return
    let current = true
    let revision = 0
    const load = (): void => {
      const requested = ++revision
      void window.api.notebook
        .getProcessMonitor({ sourceIds: processId ? [processId] : [] })
        .then(({ instances, stoppedSourceIds }) => {
          if (!current || revision !== requested) return
          if (processId && stoppedSourceIds?.includes(processId)) {
            recover()
            return
          }
          const target = instances.find(
            (item) =>
              item.id === processId && item.sessionId === sessionId && item.projectId === projectId
          )
          setResource(target)
          setTargetUnavailable(!target)
          if (!target) targetMissing()
        })
        .catch(() => undefined)
    }
    load()
    const unsubscribe = window.api.notebook.onChanged?.((event) => {
      if (event.sessionId === sessionId && event.projectId === projectId && !retrying.current)
        load()
    })
    return () => {
      current = false
      unsubscribe?.()
    }
  }, [canRetry, processId, projectId, sessionId])

  const retry = async (): Promise<void> => {
    if (!processId || retrying.current) return
    retrying.current = true
    setPending(true)
    setRetryFailed(false)
    try {
      await window.api.notebook.terminateMonitoredProcess({ id: processId, projectId, sessionId })
      onRecovered()
    } catch {
      setRetryFailed(true)
      const snapshot = await window.api.notebook
        .getProcessMonitor({ sourceIds: [processId] })
        .catch(() => undefined)
      if (snapshot)
        setResource(
          snapshot.instances.find(
            (item) =>
              item.id === processId && item.sessionId === sessionId && item.projectId === projectId
          )
        )
    } finally {
      retrying.current = false
      setPending(false)
    }
  }

  if (pending)
    return (
      <div role="status" className="py-2 text-sm text-muted-foreground">
        {t('Stopping…')}
      </div>
    )

  const stage =
    resource?.stopFailure?.stage ?? failure.diagnostics.code?.slice('notebook-stop-'.length)
  const title =
    stage === 'process'
      ? t('Could not confirm that the Notebook process exited.')
      : stage === 'network'
        ? t('Could not confirm that the Notebook network was closed.')
        : stage === 'files'
          ? t('Could not delete Notebook temporary files.')
          : t('Could not confirm that the run stopped.')
  const path = stage === 'files' ? resource?.stopFailure?.path : undefined
  return (
    <ErrorNotice
      role="alert"
      level="error"
      title={title}
      description={retryFailed ? t('Notebook cleanup is still incomplete.') : undefined}
      content={path ? <code className="select-text break-all">{path}</code> : undefined}
      primaryButton={
        canRetry && !targetUnavailable
          ? { label: t('Retry stop'), onClick: () => void retry() }
          : undefined
      }
    />
  )
}
