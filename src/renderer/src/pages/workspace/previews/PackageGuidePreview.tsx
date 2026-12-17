import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  BookOpen,
  GitBranch,
  Play,
  Link2,
  LockKeyhole,
  MessageSquare,
  PackageOpen
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ResearchVideoButton } from '@/components/research-video-button'
import { sessionForkAvailable, forkSession } from '@/lib/session-fork'
import { sessionExportLocked, usePackageOperationStore } from '@/stores/package-operation-store'
import type { ChatSession } from '@/stores/session-store-contract'
import { SessionDiscussionButton } from '../SessionDiscussionButton'
import { createSessionReplayItem } from '../workspace-session-actions'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { cn } from '@/lib/utils'
import {
  openPackageAttachment,
  openPackageItem,
  packagePreviewId,
  resolvePackageResourceIntent
} from '@/lib/package-attachments/package-attachment-actions'
import { usePackageAttachments } from '@/lib/package-attachments/use-package-attachments'
import { useNavigationStore } from '@/stores/navigation-store'
import {
  createProjectMarketplacePreviewItem,
  PROJECT_MARKETPLACE_PREVIEW_ID,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import { previewTab, tabPane, useWorkspaceTabs } from '@/stores/workspace-tabs-store'
import {
  getPackageIntroduction,
  packageResourceKey,
  type PackageAttachmentGroup,
  type PackageResource
} from '../../../../../shared/package-attachment'
import { formatPackageBytes } from '../../../../../shared/session-package'
import { PackageAttachmentContents } from '../PackageAttachmentBanner'
import { ExtensionPreservingFileName } from '../ExtensionPreservingFileName'
import { FileTypeIcon } from '../file-type-icon'

type AttachmentFile = PackageAttachmentGroup['index']['files'][number]

const rowClass =
  'flex w-full min-w-0 min-h-9 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-start text-xs @md/attachments:text-[13px] hover:bg-foreground/5 focus-visible:keyboard-focus focus-visible:-outline-offset-2 [@media(pointer:coarse)]:min-h-11'

export const PackageGuidePreview = memo(function PackageGuidePreview({
  projectId,
  sessionId,
  isActive,
  onReady,
  source
}: {
  source?: ChatSession
  onReady?: (group?: PackageAttachmentGroup) => void
  projectId: string
  sessionId: string
  isActive: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const { groups, pending, awaitingImport, error, refresh } = usePackageAttachments(
    projectId,
    isActive
  )
  const group = groups.find(
    (g) => g.readOnly && g.index.sessionId === sessionId && g.index.projectId === projectId
  )
  const title = source?.title || group?.title || t('Session package guide')
  const loading = pending || awaitingImport
  useEffect(() => {
    if (!isActive) onReady?.()
    else if (!loading && !error) onReady?.(group)
  }, [group, isActive, onReady, loading, error])

  const center = useWorkspaceTabs((s) => {
    const layout = isActive && s.projects[projectId]
    return layout && !layout.conversationCollapsed && layout.conversation.active
  })
  const rightOpen = usePreviewWorkbenchStore((s) => isActive && s.panelState === 'open')
  const right = useWorkspaceTabs((s) => rightOpen && s.projects[projectId]?.preview.active)
  const reading = (file: AttachmentFile): boolean => {
    if (!group) return false
    const key = previewTab(packagePreviewId(group.index, file))
    return key === center || key === right
  }
  const warning = useRef<HTMLDivElement>(null)
  const [unavailable, setUnavailable] = useState<string>()
  useLayoutEffect(() => {
    if (isActive && unavailable) warning.current?.scrollIntoView?.({ block: 'nearest' })
  }, [isActive, unavailable])
  const request = useRef(0)
  useLayoutEffect(
    () => () => {
      request.current++
    },
    [isActive, projectId, sessionId]
  )
  const beginRequest = useCallback((): number => {
    setUnavailable(undefined)
    return ++request.current
  }, [])
  const openReference = async (resource: PackageResource): Promise<void> => {
    const id = beginRequest()
    const navigation = useNavigationStore.getState()
    const layout = useWorkspaceTabs.getState().projects[projectId]
    const key = previewTab(PROJECT_MARKETPLACE_PREVIEW_ID)
    const existing = layout && tabPane(layout, key)
    const target = existing ?? 'conversation'
    const panel = usePreviewWorkbenchStore.getState().panelState
    const intent = await resolvePackageResourceIntent(resource)
    const current = useNavigationStore.getState()
    const next = useWorkspaceTabs.getState().projects[projectId]
    // The guide can stay visible while the reader changes the destination pane.
    if (
      id !== request.current ||
      current.explicitNavigationRevision !== navigation.explicitNavigationRevision ||
      current.activeProjectId !== navigation.activeProjectId ||
      current.view !== navigation.view ||
      (next && tabPane(next, key)) !== existing ||
      next?.[target] !== layout?.[target] ||
      (target === 'preview'
        ? usePreviewWorkbenchStore.getState().panelState !== panel
        : next?.conversationCollapsed !== layout?.conversationCollapsed)
    )
      return
    if (!intent) {
      setUnavailable(packageResourceKey(resource))
      return
    }
    openPackageItem(projectId, createProjectMarketplacePreviewItem(intent), 'conversation')
  }

  const introduction = getPackageIntroduction(group?.index)
  const openFile = useCallback(
    (file: AttachmentFile): void => {
      if (!group) return
      beginRequest()
      openPackageAttachment(group, file, 'conversation')
    },
    [group, beginRequest]
  )

  return (
    <section
      data-session-id={sessionId}
      aria-label={t('Session package guide')}
      className="@container/attachments flex h-full min-h-0 flex-col text-text-000"
    >
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-3 @md/attachments:px-4">
        <div className="flex w-full min-w-0 items-start gap-2">
          <PackageOpen aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-primary" />
          <h2
            className="line-clamp-2 min-w-0 text-base font-semibold [overflow-wrap:anywhere]"
            title={title}
          >
            {title}
          </h2>
        </div>
        <Button
          size="sm"
          className="h-auto min-h-8 max-w-full rounded-lg py-1.5 whitespace-normal [overflow-wrap:anywhere]"
          onClick={() => {
            beginRequest()
            useNavigationStore.getState().openSession(projectId, sessionId, 'user')
          }}
        >
          <MessageSquare className="size-4" aria-hidden="true" />
          {t('Open conversation')}
        </Button>
        <div className="ms-auto flex items-center gap-1 text-xs text-muted-foreground">
          <LockKeyhole className="size-3" aria-hidden="true" />
          {t('Read-only Session')}
        </div>
      </header>
      {group && introduction && (
        <GuideFileRow
          file={introduction}
          introduction
          current={reading(introduction)}
          onOpen={openFile}
        />
      )}
      <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]]:scroll-pt-12 [&_[data-slot=scroll-area-viewport]>div]:!block">
        <div className="space-y-3 px-2.5 pb-4 @md/attachments:px-3.5">
          {error && (
            <Alert
              variant="inline"
              level="warning"
              title={t('Could not load package attachments')}
              actions={{ primary: { label: t('Retry'), onClick: refresh } }}
            />
          )}
          {!group && !error && (
            <p className="rounded-xl bg-bg-200 px-3 py-10 text-center text-sm text-muted-foreground">
              {loading ? t('Loading…') : t('No attachments to display')}
            </p>
          )}
          {group && (
            <PackageAttachmentContents
              index={group.index}
              guide={{
                renderFile: (file) => (
                  <GuideFileRow
                    key={file.id}
                    file={file}
                    current={reading(file)}
                    onOpen={openFile}
                  />
                ),
                renderReference: (resource) => (
                  <li key={packageResourceKey(resource)}>
                    <button
                      type="button"
                      className={rowClass}
                      aria-label={resource.name}
                      title={resource.name}
                      onClick={() => void openReference(resource)}
                    >
                      <Link2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{resource.name}</span>
                      <span className="text-xs text-muted-foreground">{t('Reference only')}</span>
                    </button>
                    {unavailable === packageResourceKey(resource) && (
                      <div ref={warning} className="scroll-mb-3">
                        <Alert
                          variant="inline"
                          level="warning"
                          title={t('Unavailable')}
                          description={resource.name}
                          dismissLabel={t('Dismiss error')}
                          onDismiss={() => setUnavailable(undefined)}
                          actions={{
                            primary: {
                              label: t('Retry'),
                              onClick: () => void openReference(resource)
                            }
                          }}
                        />
                      </div>
                    )}
                  </li>
                )
              }}
            />
          )}
        </div>
      </ScrollArea>
      {source?.packageOrigin && (
        <PackageGuideActions key={sessionId} session={source} isActive={isActive} />
      )}
    </section>
  )
})

// Actions always belong to this guide's import, even when another Session is selected.
function PackageGuideActions({
  session,
  isActive
}: {
  session: ChatSession
  isActive: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const operation = usePackageOperationStore((state) => state.operation)
  const { projectId, id: sessionId, conversationGraph } = session
  const branchId = conversationGraph?.frames.find(
    (frame) => frame.id === conversationGraph.rootFrameId
  )?.activeBranchId
  return (
    <footer className="shrink-0 px-2.5 pb-2.5 pt-2 @md/attachments:px-3.5 @md/attachments:pb-3.5">
      {sessionExportLocked(operation, session) ? (
        <p
          role="status"
          className="rounded-xl bg-bg-200 px-3 py-3 text-center text-xs text-muted-foreground"
        >
          {operation?.kind === 'fork'
            ? t('Temporarily read-only during fork')
            : t('Temporarily read-only during export')}
        </p>
      ) : (
        <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-bg-200 p-1.5 @min-[560px]/attachments:flex @min-[560px]/attachments:items-center [&_button]:h-auto [&_button]:min-h-9 [&_button]:min-w-0 [&_button]:rounded-lg [&_button]:border-0 [&_button]:px-2 [&_button]:text-xs [&_button]:whitespace-normal [&_button]:shadow-none [&_button]:[overflow-wrap:anywhere] [&_button[data-variant=outline]]:bg-transparent [&_button[data-variant=outline]:hover]:bg-foreground/5">
          {isActive && <SessionDiscussionButton projectId={projectId} sessionId={sessionId} />}
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              usePreviewWorkbenchStore
                .getState()
                .upsertAndActivateItem(createSessionReplayItem(projectId, sessionId, session.title))
            }
          >
            <Play className="size-4" aria-hidden="true" />
            {t('View replay')}
          </Button>
          <ResearchVideoButton
            pollWhenIdle={isActive}
            preferSavedFilm
            projectId={projectId}
            sessionId={sessionId}
            branchId={branchId}
          />
          {sessionForkAvailable() && (
            <Button
              size="sm"
              className="font-semibold @min-[560px]/attachments:ms-auto"
              onClick={() => void forkSession(session)}
            >
              <GitBranch className="size-4" aria-hidden="true" />
              {t('Fork to continue')}
            </Button>
          )}
        </div>
      )}
    </footer>
  )
}

const GuideFileRow = memo(function GuideFileRow({
  file,
  introduction,
  onOpen,
  current
}: {
  current: boolean
  file: AttachmentFile
  introduction?: boolean
  onOpen: (file: AttachmentFile) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const name = introduction ? file.name : (file.resource?.name ?? file.originalName)
  const size = formatPackageBytes(file.size)
  const Row = introduction ? 'div' : 'li'
  return (
    <Row
      className={
        introduction
          ? 'shrink-0 px-2.5 pb-2.5 @md/attachments:px-3.5 @min-[500px]/attachments:pb-3'
          : 'min-w-0'
      }
    >
      <button
        type="button"
        title={name}
        aria-label={name}
        aria-description={size}
        aria-current={current || undefined}
        className={cn(
          rowClass,
          introduction && 'min-h-16 gap-3 rounded-xl bg-bg-200 px-3 py-2.5 @md/attachments:px-4',
          current && 'bg-primary/10 font-medium text-primary hover:bg-primary/15 dark:bg-primary/15'
        )}
        onClick={() => onOpen(file)}
      >
        {introduction ? (
          <>
            <span
              className={cn(
                'grid size-9 shrink-0 place-items-center rounded-lg text-primary',
                current ? 'bg-card' : 'bg-primary/10'
              )}
            >
              <BookOpen aria-hidden="true" className="size-5" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-sm font-semibold">{t('Session package introduction')}</span>
              <span className="flex items-center gap-2 text-xs font-normal text-muted-foreground">
                <span className="truncate">{name}</span>
                <span className="hidden shrink-0 @xs/attachments:inline">{size}</span>
              </span>
            </span>
          </>
        ) : (
          <>
            <FileTypeIcon
              name={file.name}
              mimeType={file.mimeType}
              className="size-4 border-0 bg-transparent p-0"
            />
            <span className="min-w-0 flex-1">
              <ExtensionPreservingFileName name={name} keepEnding />
            </span>
          </>
        )}
        {current && (
          <span className="flex shrink-0 items-center gap-1 text-xs text-primary">
            <span className="size-1.5 rounded-full bg-primary" />
            {introduction && (
              <span className="hidden @xs/attachments:inline">
                {t('Reading', { context: 'readingStatus' })}
              </span>
            )}
          </span>
        )}
        {!introduction && (
          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums @md/attachments:text-xs">
            {size}
          </span>
        )}
      </button>
    </Row>
  )
})
