import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Archive, Download, LoaderCircle, X } from 'lucide-react'
import * as Dialog from '@/components/ui/dialog'

import { useArtifactSaveProgress } from './use-artifact-save-progress'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  dialogCancelButtonClassName,
  dialogCloseButtonClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { useRetainedDialogValue } from '@/components/ui/use-retained-dialog-value'
import type { ChatSession } from '@/stores/session-store-contract'
import { formatBytes } from '../../../../shared/update'
import type { ProjectFileItem } from '../../../../shared/project-files'
import {
  listAllSessionArtifacts,
  SessionArtifactIndexIncompleteError
} from './session-artifact-download-data'
import {
  downloadArtifactsIndividually,
  isLocalWebArtifactDownload
} from './browser-artifact-download'
import { chooseDownloadDirectory } from '../../../web/download-destination'

type DownloadSessionArtifactsDialogProps = {
  session: ChatSession | undefined
  onClose: () => void
}

type ArtifactListStatus = 'loading' | 'ready' | 'error'

type SettledArtifactList = { requestKey: string } & (
  { status: 'ready'; artifacts: ProjectFileItem[] } | { status: 'error'; loadError: unknown }
)

type DownloadError =
  | { kind: 'partial'; downloaded: number; total: number; failed: number }
  | { kind: 'raw'; message: string }

const EMPTY_ARTIFACTS: ProjectFileItem[] = []

const getArtifactType = (artifact: ProjectFileItem): string => {
  const dotIndex = artifact.name.lastIndexOf('.')
  if (dotIndex >= 0 && dotIndex < artifact.name.length - 1) {
    return artifact.name.slice(dotIndex + 1).toLowerCase()
  }
  return artifact.mimeType?.split('/').at(-1) ?? 'file'
}

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const DownloadSessionArtifactsDialog = ({
  session,
  onClose
}: DownloadSessionArtifactsDialogProps): React.JSX.Element => {
  const { t } = useTranslation()

  const dialogSession = useRetainedDialogValue(session)
  const [settledArtifactList, setSettledArtifactList] = useState<SettledArtifactList>()
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [downloadError, setDownloadError] = useState<DownloadError>()
  const [isDownloading, setIsDownloading] = useState(false)
  const transfer = useArtifactSaveProgress()
  const [retryVersion, setRetryVersion] = useState(0)
  const projectId = session?.projectId
  const sessionId = session?.id
  const requestKey =
    projectId && sessionId ? `${projectId}\u0000${sessionId}\u0000${retryVersion}` : undefined
  const currentArtifactList =
    settledArtifactList?.requestKey === requestKey ? settledArtifactList : undefined
  const artifacts =
    currentArtifactList?.status === 'ready' ? currentArtifactList.artifacts : EMPTY_ARTIFACTS
  const status: ArtifactListStatus = currentArtifactList?.status ?? 'loading'

  useEffect(() => {
    if (!projectId || !sessionId || !requestKey) return
    let isCurrent = true

    void listAllSessionArtifacts({
      getOverview: window.api.projectFiles.getOverview,
      readExportFiles: window.api.projectFiles.readExportFiles,
      repairIndex: window.api.projectFiles.repairIndex,
      projectId,
      sessionId
    }).then(
      (nextArtifacts) => {
        if (!isCurrent) return
        setSettledArtifactList({
          requestKey,
          status: 'ready',
          artifacts: nextArtifacts
        })
        setSelectedIds(new Set(nextArtifacts.map((artifact) => artifact.id)))
        setDownloadError(undefined)
      },
      (error: unknown) => {
        if (!isCurrent) return
        setSettledArtifactList({
          requestKey,
          status: 'error',
          loadError: error
        })
      }
    )

    return () => {
      isCurrent = false
    }
  }, [projectId, requestKey, sessionId])

  // Keep the retained title for the closing animation, but invalidate the previous selection.
  const [wasOpen, setWasOpen] = useState(Boolean(session))
  const isOpen = Boolean(session)
  if (isOpen !== wasOpen) {
    setWasOpen(isOpen)
    if (!isOpen) {
      setSettledArtifactList(undefined)
      setSelectedIds(new Set())
      setDownloadError(undefined)
    }
  }

  const selectedArtifacts = useMemo(
    () => artifacts.filter((artifact) => selectedIds.has(artifact.id)),
    [artifacts, selectedIds]
  )
  const allSelected = artifacts.length > 0 && selectedArtifacts.length === artifacts.length

  const toggleArtifact = (artifactId: string): void => {
    setDownloadError(undefined)
    setSelectedIds((current) => {
      const next = new Set(current)
      if (next.has(artifactId)) next.delete(artifactId)
      else next.add(artifactId)
      return next
    })
  }

  const toggleAll = (): void => {
    setDownloadError(undefined)
    setSelectedIds(allSelected ? new Set() : new Set(artifacts.map((artifact) => artifact.id)))
  }

  const downloadSelected = async (): Promise<void> => {
    if (!session || selectedArtifacts.length === 0 || isDownloading) return
    const { operationId, browserSignal } = transfer.begin(
      selectedArtifacts.length,
      isLocalWebArtifactDownload()
    )
    setIsDownloading(true)
    setDownloadError(undefined)
    try {
      if (browserSignal) {
        const directory = await chooseDownloadDirectory()
        if (directory === null) {
          setSelectedIds(new Set(selectedArtifacts.map((artifact) => artifact.id)))
          return
        }
        const result = await downloadArtifactsIndividually(
          selectedArtifacts,
          browserSignal,
          transfer.report,
          directory
        )
        if (result.cancelled) {
          setSelectedIds(new Set(result.failedIds))
          setDownloadError({
            kind: 'raw',
            message: t(
              'Download cancelled. Completed files were kept; remaining files stay selected.'
            )
          })
          return
        }
        if (result.failedIds.length) {
          setSelectedIds(new Set(result.failedIds))
          setDownloadError({
            kind: 'partial',
            downloaded: result.completedIds.length,
            total: selectedArtifacts.length,
            failed: result.failedIds.length
          })
          return
        }
        onClose()
        return
      }
      const result = await window.api.saveSessionArtifacts({
        operationId,
        projectId: session.projectId,
        sessionId: session.id,
        files: selectedArtifacts.map((artifact) => ({
          fileId: artifact.sourceFileId,
          versionId: artifact.sourceVersionId,
          suggestedName: artifact.name
        }))
      })
      if (result.cancelled) {
        if (result.saved) {
          const completed = new Set(result.completedFileIds)
          setSelectedIds(
            new Set(
              selectedArtifacts
                .filter((file) => !completed.has(file.sourceFileId))
                .map((file) => file.id)
            )
          )
        }
        setDownloadError({
          kind: 'raw',
          message: t(
            'Download cancelled. Completed files were kept; remaining files stay selected.'
          )
        })
        return
      }
      if (!result.saved) return
      if (result.failures?.length) {
        const failedFileIds = new Set(result.failures.map((failure) => failure.fileId))
        setSelectedIds(
          new Set(
            artifacts
              .filter((artifact) => failedFileIds.has(artifact.sourceFileId))
              .map((artifact) => artifact.id)
          )
        )
        setDownloadError({
          kind: 'partial',
          downloaded: result.filePaths.length,
          total: selectedArtifacts.length,
          failed: result.failures.length
        })
        return
      }
      onClose()
    } catch (error) {
      setDownloadError({ kind: 'raw', message: getErrorMessage(error) })
    } finally {
      transfer.end()
      setIsDownloading(false)
    }
  }

  return (
    <Dialog.Root
      open={Boolean(session)}
      onOpenChange={(open) => {
        if (!open && !isDownloading) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName(
            'flex max-h-[80svh] w-[min(640px,calc(100vw-2rem))] flex-col overflow-hidden p-0'
          )}
          onEscapeKeyDown={(event) => {
            if (isDownloading) event.preventDefault()
          }}
          onInteractOutside={(event) => {
            if (isDownloading) event.preventDefault()
          }}
        >
          <div className="flex shrink-0 items-center justify-between gap-4 border-b border-border-300/90 px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2">
              <Archive className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0">
                <Dialog.Title className={dialogTitleClassName}>
                  {t('Download session artifacts')}
                </Dialog.Title>
                <Dialog.Description className="truncate text-xs text-muted-foreground">
                  {dialogSession?.title ?? t('Session')}
                </Dialog.Description>
              </div>
              {status === 'ready' ? (
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {t('{{selected}} of {{total}} selected', {
                    selected: selectedArtifacts.length,
                    total: artifacts.length
                  })}
                </span>
              ) : null}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('Close')}
              className={dialogCloseButtonClassName}
              disabled={isDownloading}
              onClick={onClose}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {status === 'loading' ? (
              <div className="flex min-h-32 items-center justify-center gap-2 text-sm text-muted-foreground">
                <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                {t('Loading artifacts…')}
              </div>
            ) : currentArtifactList?.status === 'error' ? (
              <div className="flex min-h-32 flex-col items-center justify-center gap-3 px-6 text-center">
                <p role="alert" className="text-sm text-danger-000">
                  {currentArtifactList.loadError instanceof SessionArtifactIndexIncompleteError
                    ? t('Some files could not be indexed yet.')
                    : getErrorMessage(currentArtifactList.loadError)}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setRetryVersion((v) => v + 1)}
                >
                  {t('Retry')}
                </Button>
              </div>
            ) : artifacts.length === 0 ? (
              <div className="flex min-h-32 items-center justify-center px-6 text-center text-sm text-muted-foreground">
                {t('No downloadable artifacts in this session.')}
              </div>
            ) : (
              <div role="group" aria-label={t('Session artifacts')}>
                {artifacts.map((artifact) => (
                  <label
                    key={artifact.id}
                    className="flex cursor-pointer items-center gap-3 px-5 py-2 transition-colors hover:bg-muted"
                  >
                    <input
                      type="checkbox"
                      disabled={isDownloading}
                      checked={selectedIds.has(artifact.id)}
                      onChange={() => toggleArtifact(artifact.id)}
                      className="size-4 cursor-pointer accent-primary"
                    />
                    <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                      {artifact.name}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {getArtifactType(artifact)}
                    </span>
                    <span className="w-16 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                      {formatBytes(artifact.size)}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>

          {isDownloading ? (
            <div className="shrink-0 space-y-2 border-t border-border-300/90 px-5 py-3 text-sm">
              <p role="status" aria-live="polite">
                {transfer.cancelPending
                  ? t('Cancelling download…')
                  : transfer.progress?.phase === 'preparing'
                    ? t('Choose a destination to start the download.')
                    : t('Processed {{completed}} of {{total}} files.', {
                        completed: transfer.progress?.completedFiles ?? 0,
                        total: transfer.progress?.totalFiles ?? 0
                      })}
              </p>
              <p className="text-xs text-muted-foreground">
                {t('Cancellation takes effect at the next safe stopping point.')}
              </p>
              {transfer.progressUnavailable ? (
                <Alert
                  level="warning"
                  variant="inline"
                  role="alert"
                  description={t(
                    'Download progress is temporarily unavailable. The download is still running.'
                  )}
                />
              ) : null}
              {transfer.cancelError ? (
                <Alert
                  level="warning"
                  variant="inline"
                  role="alert"
                  description={t(
                    'Could not cancel the download. It is still running; try Cancel again.'
                  )}
                />
              ) : null}
            </div>
          ) : null}

          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border-300/90 px-5 py-3.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={status !== 'ready' || artifacts.length === 0 || isDownloading}
              onClick={toggleAll}
            >
              {allSelected ? t('Uncheck all') : t('Check all')}
            </Button>
            <div className="flex min-w-0 items-center gap-3">
              {status === 'ready' && downloadError ? (
                <p
                  role="alert"
                  className="whitespace-normal [overflow-wrap:anywhere] text-xs text-danger-000"
                >
                  {downloadError.kind === 'partial'
                    ? t(
                        'Downloaded {{downloaded}} of {{total}} artifacts. {{failed}} failed.',
                        downloadError
                      )
                    : downloadError.message}
                </p>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={dialogCancelButtonClassName}
                disabled={
                  isDownloading &&
                  (transfer.cancelPending ||
                    (!isLocalWebArtifactDownload() &&
                      typeof window.api.cancelArtifactSave !== 'function'))
                }
                onClick={() => {
                  if (isDownloading) void transfer.cancel()
                  else onClose()
                }}
              >
                {transfer.cancelPending ? t('Cancelling download…') : t('Cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid="download-session-artifacts-confirm"
                disabled={status !== 'ready' || selectedArtifacts.length === 0 || isDownloading}
                onClick={() => void downloadSelected()}
                aria-busy={Boolean(isDownloading)}
              >
                <span key={String(isDownloading)} className="button-feedback">
                  {isDownloading ? (
                    <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Download className="size-4" aria-hidden="true" />
                  )}
                  {isDownloading
                    ? t('Downloading…')
                    : t('Download {{count}} artifacts', {
                        count: selectedArtifacts.length,
                        defaultValue_one: 'Download {{count}} artifact'
                      })}
                </span>
              </Button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

export { DownloadSessionArtifactsDialog }
export type { DownloadSessionArtifactsDialogProps }
