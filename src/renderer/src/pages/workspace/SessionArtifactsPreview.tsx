import { canDownloadArtifacts } from './browser-artifact-download'
import {
  Download,
  LayoutGrid,
  List,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Search,
  X
} from 'lucide-react'
import { ToggleGroup } from 'radix-ui'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import type { PreviewToolItem } from '@/stores/preview-workbench-contract'
import { useSessionStore } from '@/stores/session-store'

import type { ProjectFileItem } from '../../../../shared/project-files'
import type { ChatSession } from '@/stores/session-store-contract'
import { DownloadSessionArtifactsDialog } from './DownloadSessionArtifactsDialog'
import { createPreviewFileItem } from './preview-file-item'
import { useProjectFilePreviewReader, useProjectFilePreviews } from './project-files-preview-owner'
import { ProjectFileItems } from './project-files-presentation-owner'
import { fileLoadMessage, indexWarning } from './project-files-query-model'
import { useProjectFilesIndex } from './use-project-files-index'

type SessionArtifactsViewMode = 'grid' | 'list'

const SEARCH_DEBOUNCE_MS = 250

// The stable right-side tab for one Session's generated Artifacts: search, grid/list browsing, and
// per-file previews over the same indexed collection the Files tab reads. The bulk "Download all"
// export stays a one-shot action here and in the Session menus; the tab only browses and previews.
const SessionArtifactsPreview = ({
  item
}: {
  item: PreviewToolItem
  isActive?: boolean
}): React.JSX.Element => {
  const { t } = useTranslation()
  const projectId = item.projectId
  const sessionId = item.sessionId
  const session = useSessionStore((state) =>
    state.sessions.find((candidate) => candidate.id === sessionId)
  )
  const isExpanded = usePreviewWorkbenchStore((state) => state.expandedToolItemId === item.id)
  const setToolItemExpanded = usePreviewWorkbenchStore((state) => state.setToolItemExpanded)
  const openFileDialog = usePreviewWorkbenchStore((state) => state.openFileDialog)

  const [viewMode, setViewMode] = useState<SessionArtifactsViewMode>('grid')
  const [searchQuery, setSearchQuery] = useState('')
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('')
  const [downloadDialogSession, setDownloadDialogSession] = useState<ChatSession>()

  useEffect(() => {
    const timer = window.setTimeout(
      () => setDebouncedSearchQuery(searchQuery.trim()),
      SEARCH_DEBOUNCE_MS
    )
    return () => window.clearTimeout(timer)
  }, [searchQuery])

  const index = useProjectFilesIndex(
    projectId,
    undefined,
    debouncedSearchQuery ? { filenameContains: debouncedSearchQuery } : undefined,
    { kind: 'sessionArtifacts', sessionId }
  )
  const page = index.artifactsBySession[sessionId]
  const files = useMemo<ProjectFileItem[]>(() => page?.items ?? [], [page])
  const isLoading = page?.isLoading ?? true
  const isLoaded = page?.isLoaded ?? false
  const loadError = page?.error
  const isSearchActive = debouncedSearchQuery.length > 0

  // Only grid tiles consume thumbnails; list rows use the lightweight availability probe.
  const previewFiles = useMemo<ProjectFileItem[]>(
    () => (viewMode === 'grid' ? files : []),
    [files, viewMode]
  )
  const previewReader = useProjectFilePreviewReader()
  const previewById = useProjectFilePreviews(previewFiles, previewReader)

  // An incomplete, pending, or failed overview cannot prove a session is empty, so the empty
  // state waits for an authoritative index status; failure surfaces the Files panel's copy
  // and the Files panel's warning banner owns the repair flow.
  const indexIncompleteWarning = indexWarning(index, t)
  const isOverviewFailed = index.isOverviewLoaded && Boolean(index.overviewError)
  const isOverviewPending = !index.isOverviewLoaded
  const canShowEmptyState =
    isLoaded && !isOverviewPending && !isOverviewFailed && index.overview.isIndexComplete

  const toPreviewFile = (file: ProjectFileItem): ReturnType<typeof createPreviewFileItem> =>
    createPreviewFileItem({
      id: file.id,
      projectId,
      sessionId: file.sessionId,
      path: file.path,
      name: file.name,
      mimeType: file.mimeType,
      source: file.source === 'upload' ? 'upload' : undefined,
      size: file.size,
      checksum: file.checksum,
      mtimeMs: file.mtimeMs,
      artifactId: file.source === 'artifact' ? file.sourceFileId : undefined,
      managedFileId: file.sourceFileId,
      originSession: file.originSession
    })

  const previewFile = (file: ProjectFileItem): void => {
    openFileDialog(toPreviewFile(file))
  }

  const openFileInPanel = (file: ProjectFileItem): void => {
    const workbench = usePreviewWorkbenchStore.getState()
    workbench.upsertAndActivateItem(toPreviewFile(file))
    workbench.openPanel()
  }

  const canDownloadAll = canDownloadArtifacts('session') && Boolean(session) && files.length > 0
  const canBrowse = Boolean(projectId)

  if (!canBrowse) {
    return (
      <div
        data-testid="session-artifacts-view"
        className="flex h-full flex-col items-center justify-center px-6 text-center text-[12px] text-text-300"
      >
        {t('This Session has no Project yet, so its Artifacts cannot be listed.')}
      </div>
    )
  }

  return (
    <div
      data-testid="session-artifacts-view"
      className="flex h-full min-h-0 w-full flex-col bg-bg-10"
    >
      <div className="flex shrink-0 items-center justify-between gap-3 px-4 pb-2 pt-1">
        <div className="min-w-0 flex-1">
          <div className="relative">
            <Search
              className="pointer-events-none absolute inset-y-0 start-2.5 my-auto size-3.5 text-text-300"
              aria-hidden="true"
            />
            <Input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={t('Search artifacts...')}
              className="h-8 rounded-full border-transparent bg-muted ps-8 pe-8 [&::-webkit-search-cancel-button]:hidden"
            />
            {searchQuery && (
              <Button
                size="icon-sm"
                variant="ghost"
                className="absolute inset-y-0 end-1 my-auto size-6"
                aria-label={t('Clear search')}
                onClick={() => setSearchQuery('')}
              >
                <X className="size-3.5" />
              </Button>
            )}
          </div>
        </div>
        <TooltipProvider delayDuration={200}>
          <div className="flex shrink-0 items-center gap-1.5">
            <span
              data-testid="session-artifacts-count"
              className="text-[11px] tabular-nums text-text-000"
            >
              {t('{{count}} files', {
                defaultValue_one: '{{count}} file',
                count: page?.totalCount ?? files.length
              })}
            </span>
            {canDownloadAll ? (
              <Button
                size="sm"
                variant="outline"
                className="h-8 gap-1.5"
                data-testid="session-artifacts-download-all"
                onClick={() => setDownloadDialogSession(session)}
              >
                <Download className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                {t('Download all')}
              </Button>
            ) : null}
            <ToggleGroup.Root
              type="single"
              value={viewMode}
              aria-label={t('File view')}
              className="flex h-8 shrink-0 items-center rounded-lg border border-border bg-card p-0.5"
              onValueChange={(value) => {
                if (value === 'grid' || value === 'list') setViewMode(value)
              }}
            >
              <Tooltip>
                <TooltipTrigger asChild>
                  <ToggleGroup.Item
                    value="grid"
                    aria-label={t('Grid view')}
                    className="flex size-7 items-center justify-center rounded-md text-text-300 outline-none hover:bg-muted hover:text-text-000 focus-visible:ring-3 focus-visible:ring-ring/50 aria-checked:bg-bg-400 aria-checked:text-text-000 aria-checked:shadow-sm aria-checked:hover:bg-bg-400"
                  >
                    <LayoutGrid className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
                  </ToggleGroup.Item>
                </TooltipTrigger>
                <TooltipContent className="z-[70]">{t('Grid view')}</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <ToggleGroup.Item
                    value="list"
                    aria-label={t('List view')}
                    className="flex size-7 items-center justify-center rounded-md text-text-300 outline-none hover:bg-muted hover:text-text-000 focus-visible:ring-3 focus-visible:ring-ring/50 aria-checked:bg-bg-400 aria-checked:text-text-000 aria-checked:shadow-sm aria-checked:hover:bg-bg-400"
                  >
                    <List className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
                  </ToggleGroup.Item>
                </TooltipTrigger>
                <TooltipContent className="z-[70]">{t('List view')}</TooltipContent>
              </Tooltip>
            </ToggleGroup.Root>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={isExpanded ? t('Exit full screen files') : t('Expand files')}
                  onClick={() => setToolItemExpanded(isExpanded ? null : item.id)}
                >
                  {isExpanded ? (
                    <Minimize2 className="size-4" strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <Maximize2 className="size-4" strokeWidth={1.75} aria-hidden="true" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent className="z-[70]" side="bottom" align="end">
                {isExpanded ? t('Exit full screen files') : t('Expand files')}
              </TooltipContent>
            </Tooltip>
          </div>
        </TooltipProvider>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="session-artifacts-body">
        {indexIncompleteWarning ? (
          <div className="mx-4 mb-2 flex items-center justify-between gap-3 border-l-2 border-status-warning-foreground/30 dark:border-status-warning-dark-foreground/30 px-3 py-2 text-[11px] text-text-200">
            <span className="min-w-0 flex-1">{indexIncompleteWarning.message}</span>
            {indexIncompleteWarning.button && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                {...indexIncompleteWarning.button}
              />
            )}
          </div>
        ) : null}
        {isOverviewFailed ? (
          <div className="flex min-h-32 flex-col items-center justify-center gap-3 px-6 text-center text-[12px] text-text-300">
            <p role="alert">{fileLoadMessage(t, { error: index.overviewError })}</p>
            <Button variant="outline" onClick={() => void index.reloadOverview()}>
              {t('Retry')}
            </Button>
          </div>
        ) : loadError ? (
          <div className="flex min-h-32 flex-col items-center justify-center gap-3 px-6 text-center text-[12px] text-text-300">
            <p role="alert">{loadError.detail || t('Could not load session artifacts.')}</p>
            <Button variant="outline" onClick={() => void index.loadMoreArtifacts(sessionId)}>
              {t('Retry')}
            </Button>
          </div>
        ) : !isLoaded || isOverviewPending ? (
          <div className="flex min-h-32 items-center justify-center gap-2 text-sm text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            {t('Loading…')}
          </div>
        ) : files.length === 0 && canShowEmptyState ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-[12px] text-text-300">
            <p>
              {isSearchActive
                ? t('No files match “{{query}}”', { query: debouncedSearchQuery })
                : t('No artifacts yet')}
            </p>
            {!isSearchActive ? (
              <p className="max-w-sm">{t('Generated files from this Session will appear here.')}</p>
            ) : null}
          </div>
        ) : (
          <>
            <ProjectFileItems
              files={files}
              viewMode={viewMode}
              previewById={previewById}
              onPreview={previewFile}
              onOpenInPanel={openFileInPanel}
            />
            {page?.nextCursor ? (
              <div className="flex justify-center pb-4">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isLoading}
                  onClick={() => void index.loadMoreArtifacts(sessionId)}
                >
                  {t('Load more')}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>

      <DownloadSessionArtifactsDialog
        session={downloadDialogSession}
        onClose={() => setDownloadDialogSession(undefined)}
      />
    </div>
  )
}

export { SessionArtifactsPreview }
