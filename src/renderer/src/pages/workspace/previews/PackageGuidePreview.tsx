import { useEffect, useRef, useState } from 'react'
import {
  BookOpen,
  GitBranch,
  Play,
  Link2,
  LockKeyhole,
  MessageSquare,
  PackageOpen,
  PanelLeft,
  PanelRight
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ResearchVideoButton } from '@/components/research-video-button'
import { sessionForkAvailable, forkSession } from '@/lib/session-fork'
import { sessionExportLocked, usePackageOperationStore } from '@/stores/package-operation-store'
import type { ChatSession } from '@/stores/session-store-contract'
import { SessionDiscussionButton } from '../SessionDiscussionButton'
import { createSessionReplayItem } from '../workspace-session-actions'
import { ErrorNotice } from '@/components/error-notice'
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
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import {
  previewTab,
  tabPane,
  useWorkspaceTabs,
  type WorkspaceTabs
} from '@/stores/workspace-tabs-store'
import {
  packageResourceKey,
  type PackageAttachmentGroup,
  type PackageResource
} from '../../../../../shared/package-attachment'
import { formatPackageBytes } from '../../../../../shared/session-package'
import { PackageAttachmentContents } from '../PackageAttachmentBanner'
import { ExtensionPreservingFileName } from '../ExtensionPreservingFileName'
import { FileTypeIcon } from '../file-type-icon'

const rowClass =
  'flex w-full min-w-0 min-h-9 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-start text-xs @md/attachments:text-[13px] hover:bg-foreground/5 focus-visible:keyboard-focus focus-visible:-outline-offset-2 [@media(pointer:coarse)]:min-h-11'

export function PackageGuidePreview({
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
  const title = source?.title
  const { groups, pending, error, refresh } = usePackageAttachments(projectId)
  const group = groups.find(
    (g) => g.readOnly && g.index.sessionId === sessionId && g.index.projectId === projectId
  )
  // Another tab may have subscribed before this import was committed. Wait for
  // a fresh index in that case instead of treating the cached miss as an empty package.
  const [refreshing, setRefreshing] = useState(!pending && !group && Boolean(onReady))
  const stale = useRef(refreshing ? groups : undefined)
  useEffect(() => {
    if (!refreshing) return
    if (stale.current === groups && !error) refresh()
    else {
      stale.current = undefined
      setRefreshing(false)
    }
  }, [refreshing, groups, error, refresh])
  // A late result after a tab change or a retry must not take the reader away.
  useEffect(() => {
    if (!isActive || error) onReady?.()
    else if (!pending && !refreshing) onReady?.(group)
  }, [group, isActive, onReady, pending, refreshing, error])
  const layout = useWorkspaceTabs((s) => s.projects[projectId])
  const rightOpen = usePreviewWorkbenchStore((s) => s.panelState === 'open')
  const [unavailable, setUnavailable] = useState<string>()
  const request = useRef(0)
  useEffect(
    () => () => {
      request.current++
    },
    [isActive, projectId, sessionId]
  )
  const beginRequest = (): number => {
    setUnavailable(undefined)
    return ++request.current
  }
  const openReference = async (resource: PackageResource): Promise<void> => {
    const id = beginRequest()
    const intent = await resolvePackageResourceIntent(resource)
    if (id !== request.current) return
    if (!intent) {
      setUnavailable(resource.name)
      return
    }
    openPackageItem(projectId, createProjectMarketplacePreviewItem(intent), 'conversation')
  }

  return (
    <section
      aria-label={t('Session package guide')}
      className="@container/attachments flex h-full min-h-0 flex-col rounded-xl bg-[color-mix(in_oklab,var(--primary)_3%,var(--bg-200))] text-text-000 dark:bg-card"
    >
      <header className="flex shrink-0 flex-wrap items-center gap-3 px-3 py-4 @min-[420px]/attachments:px-5">
        <div className="flex min-w-0 flex-1 basis-full items-center gap-3 @min-[420px]/attachments:basis-0">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-card text-primary dark:bg-bg-200">
            <PackageOpen aria-hidden="true" className="size-5" />
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-base font-semibold" title={title}>
              {title || group?.title || t('Session package guide')}
            </h2>
            <div className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
              <LockKeyhole className="size-3" aria-hidden="true" />
              {t('Read-only Session')}
            </div>
          </div>
        </div>
        <Button
          size="sm"
          className="h-9 w-full rounded-lg @min-[420px]/attachments:w-auto"
          onClick={() => {
            beginRequest()
            useNavigationStore.getState().openSession(projectId, sessionId, 'user')
          }}
        >
          <MessageSquare className="size-4" aria-hidden="true" />
          {t('Open conversation messages')}
        </Button>
      </header>
      <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
        <div className="space-y-3 px-2.5 pb-4 @md/attachments:px-3.5">
          {error && (
            <ErrorNotice
              inline
              title={t('Could not load package attachments')}
              primaryButton={{ label: t('Retry'), onClick: refresh }}
            />
          )}
          {unavailable && (
            <ErrorNotice
              inline
              title={t('Unavailable')}
              description={unavailable}
              dismissButton={{
                label: t('Dismiss error'),
                onClick: () => setUnavailable(undefined)
              }}
            />
          )}
          {!group && !error && (
            <p className="rounded-xl bg-card px-3 py-10 text-center text-sm text-muted-foreground dark:bg-bg-200">
              {pending || refreshing ? t('Loading…') : t('No attachments to display')}
            </p>
          )}
          {group && (
            <PackageAttachmentContents
              index={group.index}
              guide={{
                renderFile: (file, introduction) => (
                  <GuideFileRow
                    placement={{ layout, rightOpen }}
                    key={file.id}
                    group={group}
                    file={file}
                    introduction={introduction}
                    onOpen={() => {
                      beginRequest()
                      openPackageAttachment(group, file, 'conversation')
                    }}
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
                  </li>
                )
              }}
            />
          )}
        </div>
      </ScrollArea>
      {source?.packageOrigin && <PackageGuideActions session={source} />}
    </section>
  )
}

// Actions always belong to this guide's import, even when another Session is selected.
export function PackageGuideActions({ session }: { session: ChatSession }): React.JSX.Element {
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
          className="rounded-xl bg-card px-3 py-3 text-center text-xs text-muted-foreground dark:bg-bg-200"
        >
          {operation?.kind === 'fork'
            ? t('Temporarily read-only during fork')
            : t('Temporarily read-only during export')}
        </p>
      ) : (
        <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-card p-1.5 dark:bg-bg-200 @min-[560px]/attachments:flex @min-[560px]/attachments:items-center [&_button]:h-auto [&_button]:min-h-9 [&_button]:min-w-0 [&_button]:rounded-lg [&_button]:border-0 [&_button]:px-2 [&_button]:text-xs [&_button]:whitespace-normal [&_button]:shadow-none [&_button]:[overflow-wrap:anywhere] [&_button[data-variant=outline]]:bg-transparent [&_button[data-variant=outline]:hover]:bg-foreground/5">
          <SessionDiscussionButton projectId={projectId} sessionId={sessionId} />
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

function GuideFileRow({
  group,
  file,
  introduction,
  onOpen,
  placement
}: {
  placement: { layout?: WorkspaceTabs; rightOpen: boolean }
  group: PackageAttachmentGroup
  file: PackageAttachmentGroup['index']['files'][number]
  introduction: boolean
  onOpen: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { layout, rightOpen } = placement
  const name = introduction ? file.name : (file.resource?.name ?? file.originalName)
  const key = previewTab(packagePreviewId(group.index, file))
  const pane = layout && tabPane(layout, key)
  const current =
    pane &&
    layout[pane].active === key &&
    (pane === 'conversation' ? !layout.conversationCollapsed : rightOpen)
  const location =
    pane === 'preview' ? t('Right pane') : pane === 'conversation' ? t('Center pane') : undefined
  const PaneIcon = pane === 'preview' ? PanelRight : PanelLeft
  const size = formatPackageBytes(file.size)
  return (
    <li className={cn('min-w-0', introduction && 'col-span-full')}>
      <button
        type="button"
        title={name}
        aria-label={name}
        aria-description={[location, size].filter(Boolean).join(' · ')}
        aria-current={current || undefined}
        className={cn(
          rowClass,
          introduction &&
            'min-h-16 gap-3 rounded-xl bg-card px-3 py-2.5 @md/attachments:px-4 dark:bg-bg-200',
          current && 'bg-primary/10 font-medium text-primary hover:bg-primary/15 dark:bg-primary/15'
        )}
        onClick={onOpen}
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
        {current ? (
          <span className="flex shrink-0 items-center gap-1 text-xs text-primary">
            <span className="size-1.5 rounded-full bg-primary" />
            {introduction && (
              <span className="hidden @xs/attachments:inline">
                {t('Reading', { context: 'readingStatus' })}
              </span>
            )}
          </span>
        ) : (
          location && (
            <span
              title={location}
              className="flex shrink-0 items-center gap-1 text-xs text-primary"
            >
              <PaneIcon className="size-3.5" aria-hidden="true" />
              <span className="hidden @md/attachments:inline">{location}</span>
            </span>
          )
        )}
        {!introduction && (
          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums @md/attachments:text-xs">
            {size}
          </span>
        )}
      </button>
    </li>
  )
}
