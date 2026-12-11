import { useEffect, useMemo, useState } from 'react'
import { Archive, Download, LoaderCircle, X } from 'lucide-react'
import * as Dialog from '@/components/ui/dialog'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'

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
import type { Project } from '../../../../shared/projects'
import { formatBytes } from '../../../../shared/update'
import type { ProjectFileItem } from '../../../../shared/project-files'
import { listAllProjectFiles } from './project-artifact-download-data'
import { WEB_MANAGED_FILE_SIZE_LIMIT_ERROR_NAME } from '../../../../shared/file-save'
import { downloadProjectArchive, PROJECT_EXPORT_LIMIT_ERROR_NAME } from './browser-project-archive'
import { isLocalWebArtifactDownload } from './browser-artifact-download'

type DownloadProjectArtifactsDialogProps = {
  project: Project | undefined
  onClose: () => void
  // Mirrors the dialog's in-flight download so the sidebar menu item stays disabled meanwhile.
  onDownloadingChange?: (isDownloading: boolean) => void
}

type FileListStatus = 'loading' | 'ready' | 'error'

type SettledFileList = {
  requestKey: string
  status: Exclude<FileListStatus, 'loading'>
  files: ProjectFileItem[]
  loadError?: string
}

type FileGroup = {
  label: string
  files: ProjectFileItem[]
}

type DownloadError =
  | { kind: 'partial'; downloaded: number; total: number; failed: number }
  | { kind: 'raw'; message: string }

const EMPTY_FILES: ProjectFileItem[] = []

const getFileType = (file: ProjectFileItem): string => {
  const dotIndex = file.name.lastIndexOf('.')
  if (dotIndex >= 0 && dotIndex < file.name.length - 1) {
    return file.name.slice(dotIndex + 1).toLowerCase()
  }
  return file.mimeType?.split('/').at(-1) ?? 'file'
}

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

// Generated output is the primary product of a Project, so it leads; Uploads follow. Empty groups
// are dropped entirely, and rows stay flat inside a group — no per-session nesting.
const groupFiles = (files: ProjectFileItem[], t: TFunction): FileGroup[] =>
  [
    { label: t('Generated'), files: files.filter((file) => file.source === 'artifact') },
    { label: t('Uploads'), files: files.filter((file) => file.source === 'upload') }
  ].filter((group) => group.files.length > 0)

const DownloadProjectArtifactsDialog = ({
  project,
  onClose,
  onDownloadingChange
}: DownloadProjectArtifactsDialogProps): React.JSX.Element => {
  const { t } = useTranslation()
  const dialogProject = useRetainedDialogValue(project)
  const [settledFileList, setSettledFileList] = useState<SettledFileList>()
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [downloadError, setDownloadError] = useState<DownloadError>()
  const [isDownloading, setIsDownloading] = useState(false)
  const transfer = useArtifactSaveProgress()
  const [retryVersion, setRetryVersion] = useState(0)
  const projectId = project?.id
  const requestKey = projectId ? `${projectId}\u0000${retryVersion}` : undefined
  const currentFileList = settledFileList?.requestKey === requestKey ? settledFileList : undefined
  const files = currentFileList?.files ?? EMPTY_FILES
  const status: FileListStatus = currentFileList?.status ?? 'loading'
  const loadError = currentFileList?.loadError

  useEffect(() => {
    if (!projectId || !requestKey) return
    let isCurrent = true

    void listAllProjectFiles({
      getOverview: window.api.projectFiles.getOverview,
      readExportFiles: window.api.projectFiles.readExportFiles,
      repairIndex: window.api.projectFiles.repairIndex,
      projectId
    }).then(
      (nextFiles) => {
        if (!isCurrent) return
        setSettledFileList({
          requestKey,
          status: 'ready',
          files: nextFiles
        })
        setSelectedIds(new Set(nextFiles.map((file) => file.id)))
        setDownloadError(undefined)
      },
      (error: unknown) => {
        if (!isCurrent) return
        setSettledFileList({
          requestKey,
          status: 'error',
          files: [],
          loadError: getErrorMessage(error)
        })
      }
    )

    return () => {
      isCurrent = false
    }
  }, [projectId, requestKey])

  // The dialog stays mounted between opens, so closing wipes the previous run's selection, error
  // and settled list; the next open starts from loading with a fresh snapshot instead of flashing
  // stale state. Render-phase reset mirrors useRetainedDialogValue.
  const [wasOpen, setWasOpen] = useState(Boolean(project))
  const isOpen = Boolean(project)
  if (isOpen !== wasOpen) {
    setWasOpen(isOpen)
    if (!isOpen) {
      setSettledFileList(undefined)
      setSelectedIds(new Set())
      setDownloadError(undefined)
    }
  }

  const groups = useMemo(() => groupFiles(files, t), [files, t])
  const selectedFiles = useMemo(
    () => files.filter((file) => selectedIds.has(file.id)),
    [files, selectedIds]
  )
  const allSelected = files.length > 0 && selectedFiles.length === files.length

  const toggleFile = (fileId: string): void => {
    setDownloadError(undefined)
    setSelectedIds((current) => {
      const next = new Set(current)
      if (next.has(fileId)) next.delete(fileId)
      else next.add(fileId)
      return next
    })
  }

  const toggleAll = (): void => {
    setDownloadError(undefined)
    setSelectedIds(allSelected ? new Set() : new Set(files.map((file) => file.id)))
  }

  const downloadSelected = async (): Promise<void> => {
    if (!project || selectedFiles.length === 0 || isDownloading) return
    const { operationId, browserSignal } = transfer.begin(
      selectedFiles.length,
      isLocalWebArtifactDownload()
    )
    setIsDownloading(true)
    onDownloadingChange?.(true)
    setDownloadError(undefined)
    try {
      if (browserSignal) {
        const result = await downloadProjectArchive(
          project.name,
          selectedFiles,
          browserSignal,
          transfer.report
        )
        if (result.cancelled) {
          setDownloadError({
            kind: 'raw',
            message: t('Download cancelled. No archive was replaced.')
          })
          return
        }
        if (result.failed) {
          setDownloadError({
            kind: 'partial',
            downloaded: selectedFiles.length - result.failed,
            total: selectedFiles.length,
            failed: result.failed
          })
          return
        }
        onClose()
        return
      }
      const result = await window.api.saveProjectArtifacts({
        operationId,
        projectId: project.id,
        suggestedArchiveName: project.name,
        files: selectedFiles.map((file) => ({
          source: file.source,
          sessionId: file.sessionId,
          fileId: file.sourceFileId,
          versionId: file.sourceVersionId,
          suggestedName: file.name
        }))
      })
      if (!result.saved) {
        if (result.cancelled)
          setDownloadError({
            kind: 'raw',
            message: t('Download cancelled. No archive was replaced.')
          })
        return
      }
      if (result.failures?.length) {
        // A retry replaces the whole ZIP, so retain successful files in the selection too.
        setDownloadError({
          kind: 'partial',
          downloaded: selectedFiles.length - result.failures.length,
          total: selectedFiles.length,
          failed: result.failures.length
        })
        return
      }
      onClose()
    } catch (error) {
      setDownloadError({
        kind: 'raw',
        message: browserSignal
          ? error instanceof Error && error.name === WEB_MANAGED_FILE_SIZE_LIMIT_ERROR_NAME
            ? t('File too large')
            : error instanceof Error && error.name === PROJECT_EXPORT_LIMIT_ERROR_NAME
              ? t('The selected files are too large to download as one archive.')
              : t('Download failed. Try again')
          : getErrorMessage(error)
      })
    } finally {
      transfer.end()
      setIsDownloading(false)
      onDownloadingChange?.(false)
    }
  }

  return (
    <Dialog.Root
      open={Boolean(project)}
      onOpenChange={(open) => {
        // Closing mid-download would strand the in-flight save with no visible progress or result.
        if (!open && !isDownloading) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          className={dialogPanelClassName(
            'flex max-h-[90vh] min-h-[16rem] w-[min(640px,calc(100vw-2rem))] flex-col overflow-hidden p-0'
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
                  {t('Download project artifacts')}
                </Dialog.Title>
                <Dialog.Description className="truncate text-xs text-muted-foreground">
                  {dialogProject?.name ?? t('Project')}
                </Dialog.Description>
              </div>
              {status === 'ready' ? (
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {t('{{selected}} of {{total}} selected', {
                    selected: selectedFiles.length,
                    total: files.length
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
            ) : status === 'error' ? (
              <div className="flex min-h-32 flex-col items-center justify-center gap-3 px-6 text-center">
                <p role="alert" className="text-sm text-danger-000">
                  {loadError ?? t('Could not load project artifacts.')}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setRetryVersion((v) => v + 1)}
                >
                  {t('Retry')}
                </Button>
              </div>
            ) : files.length === 0 ? (
              <div className="flex min-h-32 items-center justify-center px-6 text-center text-sm text-muted-foreground">
                {t('No downloadable artifacts in this project.')}
              </div>
            ) : (
              <div role="group" aria-label={t('Project artifacts')} className="pb-2">
                {groups.map((group) => (
                  <div
                    key={group.label}
                    role="group"
                    aria-label={group.label}
                    data-testid="project-artifacts-group"
                    data-group={group.label}
                  >
                    <div className="px-5 pb-1 pt-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {group.label}
                    </div>
                    {group.files.map((file) => (
                      <label
                        key={file.id}
                        className="flex cursor-pointer items-center gap-3 px-5 py-2 transition-colors hover:bg-muted"
                      >
                        <input
                          type="checkbox"
                          disabled={isDownloading}
                          checked={selectedIds.has(file.id)}
                          onChange={() => toggleFile(file.id)}
                          className="size-4 cursor-pointer accent-primary"
                        />
                        <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                          {file.name}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {getFileType(file)}
                        </span>
                        <span className="w-16 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                          {formatBytes(file.size)}
                        </span>
                      </label>
                    ))}
                  </div>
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
              disabled={status !== 'ready' || files.length === 0 || isDownloading}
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
                className={dialogCancelButtonClassName}
                size="sm"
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
                data-testid="download-project-artifacts-confirm"
                disabled={status !== 'ready' || selectedFiles.length === 0 || isDownloading}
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
                        defaultValue_one: 'Download {{count}} artifact',
                        count: selectedFiles.length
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

export { DownloadProjectArtifactsDialog }
export type { DownloadProjectArtifactsDialogProps }
