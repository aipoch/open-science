import {
  ArrowUpCircle,
  GalleryHorizontalEnd,
  LoaderCircle,
  Megaphone,
  PackagePlus,
  PackageX,
  RefreshCw,
  X
} from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import type {
  TeamAnnouncementDetail,
  TeamAnnouncementSummary,
  TeamSkillChangeItem
} from '../../../shared/team-notifications'

import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import * as Dialog from '@/components/ui/dialog'
import {
  dialogCloseButtonClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { noticeToneClassNames } from '@/components/ui/notice-chrome'
import { useRetainedDialogValue } from '@/components/ui/use-retained-dialog-value'
import { cn } from '@/lib/utils'
import { useNavigationStore } from '@/stores/navigation-store'
import { useTeamNotificationsStore } from '@/stores/team-notifications-store'
import { runNotificationTask } from './notification-safety'

const WARNING_CHIP_CLASS = cn(
  'border-status-warning-foreground/25 dark:border-status-warning-dark-foreground/30',
  noticeToneClassNames.warning
)
const INFO_CHIP_CLASS = cn(
  'border-status-info-foreground/25 dark:border-status-info-dark-foreground/30',
  noticeToneClassNames.info
)

const ANNOUNCEMENT_REMARK_PLUGINS = [remarkGfm]

const sanitizeAnnouncementUrl = (url: string, key?: string): string => {
  const trimmed = url.trim()
  if (!trimmed || trimmed.startsWith('//')) return ''
  try {
    const parsed = new URL(trimmed)
    if (key === 'src') {
      return parsed.protocol === 'https:' ? parsed.href : ''
    }
    if (
      parsed.protocol === 'https:' ||
      parsed.protocol === 'http:' ||
      parsed.protocol === 'mailto:'
    ) {
      return parsed.href
    }
    return ''
  } catch {
    return ''
  }
}

const TeamAnnouncementImage = ({
  src,
  label
}: {
  src: string
  label: string
}): React.JSX.Element => {
  const [failedSrc, setFailedSrc] = useState<string>()
  if (!src || failedSrc === src) {
    return (
      <span className="inline-flex rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
        [{label}]
      </span>
    )
  }
  return (
    <img
      src={src}
      alt={label}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailedSrc(src)}
      className="my-2 block max-h-96 max-w-full rounded-md border border-border object-contain"
    />
  )
}

const TeamAnnouncementMarkdown = memo(function TeamAnnouncementMarkdown({
  body
}: {
  body: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const components = useMemo<Components>(
    () => ({
      a: ({ href, children }) => {
        const safeHref = typeof href === 'string' ? sanitizeAnnouncementUrl(href, 'href') : ''
        if (!safeHref) return <span>{children}</span>
        return (
          <a
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
          >
            {children}
          </a>
        )
      },
      img: ({ src, alt }) => {
        const safeSrc = typeof src === 'string' ? sanitizeAnnouncementUrl(src, 'src') : ''
        const label = typeof alt === 'string' && alt.trim() ? alt.trim() : t('Image')
        return <TeamAnnouncementImage src={safeSrc} label={label} />
      },
      table: ({ children }) => (
        <div className="my-3 max-w-full overflow-x-auto">
          <table>{children}</table>
        </div>
      )
    }),
    [t]
  )

  return (
    <div className="agent-markdown prose prose-sm max-w-none break-words text-sm leading-relaxed text-foreground dark:prose-invert [&_pre]:overflow-x-auto [&_table]:w-full">
      <ReactMarkdown
        remarkPlugins={ANNOUNCEMENT_REMARK_PLUGINS}
        skipHtml
        urlTransform={(url, key) => sanitizeAnnouncementUrl(url, key)}
        components={components}
      >
        {body}
      </ReactMarkdown>
    </div>
  )
})

type TeamNotificationsPanelProps = Readonly<{
  panelId: string
  isMobile: boolean
  relativeTime: (timestamp: number) => string
  onClosePanel: () => void
  onOpenAnnouncement: (item: TeamAnnouncementSummary) => void
}>

const parseTimestamp = (iso?: string | null): number | undefined => {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

export const TeamNotificationsPanel = ({
  panelId,
  isMobile,
  relativeTime,
  onClosePanel,
  onOpenAnnouncement
}: TeamNotificationsPanelProps): React.JSX.Element => {
  const { t } = useTranslation()
  const snapshot = useTeamNotificationsStore((state) => state.snapshot)
  const refresh = useTeamNotificationsStore((state) => state.refresh)
  const loadMore = useTeamNotificationsStore((state) => state.loadMore)
  const markRead = useTeamNotificationsStore((state) => state.markRead)
  const openResourceCenter = useNavigationStore((state) => state.openResourceCenter)

  const lastSyncedMs = parseTimestamp(snapshot.lastSyncedAt)
  const hasAnnouncements = snapshot.announcements.length > 0
  const hasSkills = snapshot.skillsEnabled && snapshot.skillChanges.length > 0

  const handleOpenNotificationItem = (item: TeamAnnouncementSummary): void => {
    const afterNavigate = (): void => {
      const current = useTeamNotificationsStore.getState().snapshot
      if (current.status !== 'ready' || current.connectionKey !== snapshot.connectionKey) return
      onClosePanel()
      if (item.read_at === null) {
        runNotificationTask(() => markRead(item.id, snapshot.connectionKey))
      }
    }
    const kind = item.kind ?? 'announcement'
    if (kind === 'skill_uploaded') {
      openResourceCenter(
        'notification',
        {
          resource: 'skills',
          teamMarketplace: true,
          ...(item.target_id ? { teamSkillId: item.target_id } : {})
        },
        afterNavigate
      )
      return
    }
    if (kind === 'case_shared') {
      openResourceCenter(
        'notification',
        {
          resource: 'marketplace',
          teamSource: true,
          ...(item.target_id ? { teamCaseId: item.target_id } : {})
        },
        afterNavigate
      )
      return
    }
    onOpenAnnouncement(item)
  }

  const handleOpenSkillChange = (item: TeamSkillChangeItem): void => {
    if (item.kind === 'update') {
      openResourceCenter(
        'notification',
        { resource: 'skills', teamMarketplace: true, teamSkillId: item.skillId },
        () => onClosePanel()
      )
    } else {
      openResourceCenter('notification', { resource: 'skills', skillId: item.localSkillId }, () =>
        onClosePanel()
      )
    }
  }

  return (
    <div className="space-y-2">
      {snapshot.syncError ? (
        <Alert
          level="warning"
          role="alert"
          title={t('Team updates could not be synced.')}
          description={
            lastSyncedMs !== undefined
              ? t('Last synced {{time}}.', { time: relativeTime(lastSyncedMs) })
              : undefined
          }
          actions={{
            primary: {
              label: t('Retry'),
              onClick: () => runNotificationTask(refresh),
              loading: snapshot.syncing
            }
          }}
        />
      ) : null}

      {!hasAnnouncements && !hasSkills ? (
        <div className="px-3 py-10 text-center text-sm text-text-100">
          {snapshot.syncing ? t('Syncing team updates…') : t('No team updates yet.')}
        </div>
      ) : (
        <>
          {hasAnnouncements ? (
            <section aria-labelledby={`${panelId}-team-announcements`}>
              <div
                id={`${panelId}-team-announcements`}
                className={cn(
                  'sticky z-10 bg-bg-000 pb-0.5 pt-1.5 text-[10px] font-semibold uppercase tracking-wide text-text-100',
                  isMobile ? '-mx-2 -top-2 px-[18px]' : '-mx-1.5 -top-1.5 px-4'
                )}
              >
                {t('Announcements')}
              </div>
              {snapshot.announcements.map((item) => {
                const publishedMs = parseTimestamp(item.published_at)
                const unread = item.read_at === null
                const kind = item.kind ?? 'announcement'
                const displayTitle =
                  kind === 'skill_uploaded' && item.target_name
                    ? t('New team skill: {{name}}', { name: item.target_name })
                    : kind === 'case_shared' && item.target_name
                      ? t('New team case: {{name}}', { name: item.target_name })
                      : item.title
                const ItemIcon =
                  kind === 'skill_uploaded'
                    ? PackagePlus
                    : kind === 'case_shared'
                      ? GalleryHorizontalEnd
                      : Megaphone
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleOpenNotificationItem(item)}
                    className={cn(
                      'group flex w-full items-start gap-2.5 rounded-lg px-2.5 text-left transition-colors duration-150 ease-out hover:bg-bg-300 active:bg-bg-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                      isMobile ? 'py-2.5' : 'py-2',
                      unread && 'bg-bg-100/70'
                    )}
                  >
                    <span
                      className={cn(
                        'mt-0.5 grid size-7 shrink-0 place-items-center rounded-full',
                        kind === 'announcement' && item.priority === 'important'
                          ? noticeToneClassNames.warning
                          : noticeToneClassNames.info
                      )}
                    >
                      <ItemIcon className="size-3.5" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span
                        className={cn(
                          'flex min-w-0 items-center gap-1.5 text-text-100',
                          isMobile ? 'text-xs' : 'text-[10px]'
                        )}
                      >
                        <span className="min-w-0 flex-1 truncate">{item.publisher}</span>
                        {publishedMs !== undefined ? (
                          <span className="shrink-0 tabular-nums">{relativeTime(publishedMs)}</span>
                        ) : null}
                      </span>
                      <span
                        className={cn(
                          'mt-0.5 block truncate',
                          unread ? 'font-semibold text-text-000' : 'font-medium text-text-100',
                          isMobile ? 'text-sm' : 'text-xs'
                        )}
                        title={displayTitle}
                      >
                        {displayTitle}
                      </span>
                      {kind === 'announcement' && item.priority === 'important' ? (
                        <span
                          className={cn(
                            'mt-1 inline-flex w-fit items-center rounded-full border px-1.5 py-px font-medium',
                            WARNING_CHIP_CLASS,
                            isMobile ? 'text-[11px]' : 'text-[10px]'
                          )}
                        >
                          {t('Important')}
                        </span>
                      ) : null}
                    </span>
                    {unread ? (
                      <>
                        <span className="sr-only">{t('Unread')}</span>
                        <span
                          className="mt-2 size-1.5 shrink-0 rounded-full bg-destructive"
                          aria-hidden="true"
                        />
                      </>
                    ) : null}
                  </button>
                )
              })}

              {snapshot.hasMoreAnnouncements ? (
                <div className="px-2 pt-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={snapshot.loadingMoreAnnouncements}
                    onClick={() => runNotificationTask(loadMore)}
                    className="w-full text-xs text-text-100"
                  >
                    {snapshot.loadingMoreAnnouncements ? (
                      <LoaderCircle
                        className="mr-1.5 size-3.5 animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : null}
                    {t('Load more')}
                  </Button>
                </div>
              ) : null}
            </section>
          ) : null}

          {hasSkills ? (
            <section aria-labelledby={`${panelId}-team-skills`}>
              <div
                id={`${panelId}-team-skills`}
                className={cn(
                  'sticky z-10 bg-bg-000 pb-0.5 pt-1.5 text-[10px] font-semibold uppercase tracking-wide text-text-100',
                  isMobile ? '-mx-2 -top-2 px-[18px]' : '-mx-1.5 -top-1.5 px-4'
                )}
              >
                {t('Installed Skills')}
              </div>
              {snapshot.skillChanges.map((item) => {
                const isUpdate = item.kind === 'update'
                const updatedMs = parseTimestamp(item.updatedAt)
                return (
                  <button
                    key={item.dedupeKey}
                    type="button"
                    onClick={() => handleOpenSkillChange(item)}
                    className={cn(
                      'group flex w-full items-start gap-2.5 rounded-lg px-2.5 text-left transition-colors duration-150 ease-out hover:bg-bg-300 active:bg-bg-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                      isMobile ? 'py-2.5' : 'py-2'
                    )}
                  >
                    <span
                      className={cn(
                        'mt-0.5 grid size-7 shrink-0 place-items-center rounded-full',
                        isUpdate ? noticeToneClassNames.info : noticeToneClassNames.warning
                      )}
                    >
                      {isUpdate ? (
                        <ArrowUpCircle className="size-3.5" aria-hidden="true" />
                      ) : (
                        <PackageX className="size-3.5" aria-hidden="true" />
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span
                        className={cn(
                          'flex min-w-0 items-center gap-1.5 text-text-100',
                          isMobile ? 'text-xs' : 'text-[10px]'
                        )}
                      >
                        <span className="min-w-0 flex-1 truncate tabular-nums">
                          {isUpdate && item.latestVersion
                            ? t('v{{current}} → v{{latest}}', {
                                current: item.installedVersion.replace(/^[vV]/u, ''),
                                latest: item.latestVersion.replace(/^[vV]/u, '')
                              })
                            : t('v{{current}}', {
                                current: item.installedVersion.replace(/^[vV]/u, '')
                              })}
                        </span>
                        {updatedMs !== undefined ? (
                          <span className="shrink-0 tabular-nums">{relativeTime(updatedMs)}</span>
                        ) : null}
                      </span>
                      <span
                        className={cn(
                          'mt-0.5 block truncate font-semibold text-text-000',
                          isMobile ? 'text-sm' : 'text-xs'
                        )}
                        title={item.displayName}
                      >
                        {item.displayName}
                      </span>
                      <span
                        className={cn(
                          'mt-0.5 line-clamp-2 break-words text-text-100 [overflow-wrap:anywhere]',
                          isMobile ? 'text-sm leading-5' : 'text-[11px] leading-4'
                        )}
                      >
                        {isUpdate
                          ? item.changelog || t('Review changes and confirm update.')
                          : t(
                              'Removed from Team. Local files and existing references remain intact.'
                            )}
                      </span>
                      <span
                        className={cn(
                          'mt-1 inline-flex w-fit items-center rounded-full border px-1.5 py-px font-medium',
                          isMobile ? 'text-[11px]' : 'text-[10px]',
                          isUpdate ? INFO_CHIP_CLASS : WARNING_CHIP_CLASS
                        )}
                      >
                        {isUpdate ? t('Update available') : t('Removed from Team')}
                      </span>
                    </span>
                  </button>
                )
              })}
            </section>
          ) : null}
        </>
      )}

      {!snapshot.syncError && lastSyncedMs !== undefined ? (
        <div className="flex items-center justify-end gap-1 px-2 pt-1 text-[10px] text-text-100">
          <span>{t('Last synced {{time}}', { time: relativeTime(lastSyncedMs) })}</span>
        </div>
      ) : null}
    </div>
  )
}

type TeamAnnouncementDetailDialogProps = Readonly<{
  announcementId: string | undefined
  connectionKey: string
  onClose: () => void
  onRestoreFocus?: () => void
}>

const TeamAnnouncementDetailDialogBody = ({
  announcementId,
  connectionKey,
  onClose
}: Readonly<{
  announcementId: string
  connectionKey: string
  onClose: () => void
}>): React.JSX.Element => {
  const { t, i18n } = useTranslation()
  const snapshot = useTeamNotificationsStore((state) => state.snapshot)
  const getDetail = useTeamNotificationsStore((state) => state.getDetail)
  const markRead = useTeamNotificationsStore((state) => state.markRead)

  const [loading, setLoading] = useState(true)
  const [detail, setDetail] = useState<TeamAnnouncementDetail>()
  const [loadError, setLoadError] = useState<'not-found' | 'unavailable'>()
  const [markReadFailed, setMarkReadFailed] = useState(false)
  const [markReadBusy, setMarkReadBusy] = useState(false)
  const requestEpochRef = useRef(0)
  const verifiedRevisionRef = useRef<string | undefined>(undefined)
  const pendingOwnMarkReadRef = useRef(false)
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const sendMarkRead = useCallback(
    async (id: string, epoch: number): Promise<void> => {
      setMarkReadBusy(true)
      setMarkReadFailed(false)
      pendingOwnMarkReadRef.current = true
      const result = await markRead(id, connectionKey)
      if (requestEpochRef.current !== epoch) return
      setMarkReadBusy(false)
      if (result.ok) {
        const latestSnapshot = useTeamNotificationsStore.getState().snapshot
        if (
          pendingOwnMarkReadRef.current &&
          latestSnapshot.status === 'ready' &&
          latestSnapshot.connectionKey === connectionKey &&
          latestSnapshot.hasMoreAnnouncements &&
          !latestSnapshot.announcements.some((item) => item.id === id)
        ) {
          verifiedRevisionRef.current = latestSnapshot.announcementRevision
        }
        pendingOwnMarkReadRef.current = false
        setDetail((current) =>
          current && current.id === id ? { ...current, read_at: result.readAt } : current
        )
        return
      }
      pendingOwnMarkReadRef.current = false
      if (result.code === 'not-found' || result.code === 'session-changed') {
        onCloseRef.current()
        return
      }
      setMarkReadFailed(true)
    },
    [connectionKey, markRead]
  )

  const fetchAnnouncementDetail = useCallback(
    async (id: string, epoch: number): Promise<void> => {
      const result = await getDetail(id, connectionKey)
      if (requestEpochRef.current !== epoch) return
      setLoading(false)
      if (!result.ok) {
        if (result.code === 'session-changed') {
          onCloseRef.current()
          return
        }
        setLoadError(result.code)
        return
      }
      setDetail(result.announcement)
      verifiedRevisionRef.current =
        useTeamNotificationsStore.getState().snapshot.announcementRevision
      if (result.announcement.read_at === null) {
        void sendMarkRead(id, epoch)
      }
    },
    [connectionKey, getDetail, sendMarkRead]
  )

  const loadAnnouncement = useCallback(
    async (id: string): Promise<void> => {
      const epoch = ++requestEpochRef.current
      pendingOwnMarkReadRef.current = false
      setLoading(true)
      setDetail(undefined)
      setLoadError(undefined)
      setMarkReadFailed(false)
      await fetchAnnouncementDetail(id, epoch)
    },
    [fetchAnnouncementDetail]
  )

  useEffect(() => {
    const epoch = ++requestEpochRef.current
    pendingOwnMarkReadRef.current = false
    void fetchAnnouncementDetail(announcementId, epoch)
    return () => {
      requestEpochRef.current += 1
      pendingOwnMarkReadRef.current = false
    }
  }, [announcementId, fetchAnnouncementDetail])

  // Natural expiry does not advance the announcement revision. An open detail may also
  // have fallen off the loaded pages, so give it its own deadline using the server clock.
  useEffect(() => {
    const expiresAt = parseTimestamp(detail?.expires_at)
    if (expiresAt === undefined) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const checkExpiry = (): void => {
      const remaining = expiresAt - (Date.now() + (snapshot.serverClockOffsetMs ?? 0))
      if (remaining <= 0) {
        onCloseRef.current()
        return
      }
      timer = setTimeout(checkExpiry, Math.min(remaining, 86_400_000))
    }
    checkExpiry()
    return () => clearTimeout(timer)
  }, [detail?.expires_at, snapshot.serverClockOffsetMs])

  const detailLoaded = detail !== undefined

  // Close immediately if the Team session changes, disables, or the open announcement was revoked/expired.
  // When more pages exist on the server and a Page 1 refresh drops Page 2+ items from the in-memory list,
  // verify availability via getDetail once per announcementRevision instead of closing a still-valid dialog.
  useEffect(() => {
    if (snapshot.status !== 'ready' || snapshot.connectionKey !== connectionKey) {
      onCloseRef.current()
      return
    }
    if (loading || !detailLoaded) return
    const stillExists = snapshot.announcements.some((item) => item.id === announcementId)
    if (stillExists) {
      verifiedRevisionRef.current = snapshot.announcementRevision
      return
    }
    if (!snapshot.hasMoreAnnouncements) {
      onCloseRef.current()
      return
    }
    if (
      snapshot.announcementRevision !== undefined &&
      snapshot.announcementRevision === verifiedRevisionRef.current
    ) {
      return
    }
    if (pendingOwnMarkReadRef.current) {
      pendingOwnMarkReadRef.current = false
      verifiedRevisionRef.current = snapshot.announcementRevision
      return
    }
    verifiedRevisionRef.current = snapshot.announcementRevision
    let cancelled = false
    void getDetail(announcementId, connectionKey).then((result) => {
      if (cancelled) return
      if (!result.ok && (result.code === 'not-found' || result.code === 'session-changed')) {
        onCloseRef.current()
      }
    })
    return () => {
      cancelled = true
    }
  }, [
    announcementId,
    connectionKey,
    detailLoaded,
    getDetail,
    loading,
    snapshot.announcementRevision,
    snapshot.announcements,
    snapshot.connectionKey,
    snapshot.hasMoreAnnouncements,
    snapshot.status
  ])

  const formattedPublished = useMemo(() => {
    const ms = parseTimestamp(detail?.published_at)
    if (ms === undefined) return ''
    try {
      return new Intl.DateTimeFormat(i18n.language || undefined, {
        dateStyle: 'medium',
        timeStyle: 'short'
      }).format(new Date(ms))
    } catch {
      return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short'
      }).format(new Date(ms))
    }
  }, [detail?.published_at, i18n.language])

  return (
    <>
      <div className={cn(dialogHeaderClassName, 'items-start')}>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {detail?.priority === 'important' ? (
              <span
                className={cn(
                  'inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium',
                  WARNING_CHIP_CLASS
                )}
              >
                {t('Important')}
              </span>
            ) : null}
            <Dialog.Title className={cn(dialogTitleClassName, 'text-base leading-snug')}>
              {detail?.title ?? t('Team announcement')}
            </Dialog.Title>
          </div>
          {detail ? (
            <p className="mt-1 text-xs text-muted-foreground">
              {t('Published by {{publisher}} · {{time}}', {
                publisher: detail.publisher,
                time: formattedPublished
              })}
            </p>
          ) : null}
        </div>
        <Dialog.Close asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('Close')}
            className={cn(dialogCloseButtonClassName, 'size-7 shrink-0')}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </Dialog.Close>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
            <LoaderCircle
              className="size-4 animate-spin motion-reduce:animate-none"
              aria-hidden="true"
            />
            <span>{t('Loading announcement…')}</span>
          </div>
        ) : loadError === 'not-found' ? (
          <Alert
            level="warning"
            role="alert"
            title={t('This announcement is no longer available.')}
            description={t('It may have been revoked or expired.')}
          />
        ) : loadError === 'unavailable' ? (
          <Alert
            level="warning"
            role="alert"
            title={t('Could not load this announcement.')}
            actions={{
              primary: {
                label: t('Retry'),
                onClick: () => runNotificationTask(() => loadAnnouncement(announcementId))
              }
            }}
          />
        ) : detail ? (
          <div className="space-y-4">
            {markReadFailed ? (
              <Alert
                level="warning"
                role="alert"
                title={t('Could not mark this announcement as read.')}
                actions={{
                  primary: {
                    label: t('Retry'),
                    loading: markReadBusy,
                    onClick: () =>
                      runNotificationTask(() => sendMarkRead(detail.id, requestEpochRef.current))
                  }
                }}
              />
            ) : null}
            <TeamAnnouncementMarkdown body={detail.body} />
          </div>
        ) : null}
      </div>

      <div className={dialogFooterClassName}>
        <Button type="button" variant="secondary" size="sm" onClick={onClose}>
          {t('Close')}
        </Button>
      </div>
    </>
  )
}

export const TeamAnnouncementDetailDialog = ({
  announcementId,
  connectionKey,
  onClose,
  onRestoreFocus
}: TeamAnnouncementDetailDialogProps): React.JSX.Element => {
  const { t } = useTranslation()
  const targetInput = useMemo(
    () => (announcementId ? { announcementId, connectionKey } : null),
    [announcementId, connectionKey]
  )
  const retainedTarget = useRetainedDialogValue(targetInput)
  return (
    <Dialog.Root open={Boolean(announcementId)} onOpenChange={(next) => !next && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className={dialogOverlayClassName} />
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            if (!onRestoreFocus) return
            event.preventDefault()
            onRestoreFocus()
          }}
          className={dialogPanelClassName(
            'flex max-h-[min(80svh,640px)] w-[min(560px,calc(100vw-2rem))] flex-col overflow-hidden p-0'
          )}
        >
          {retainedTarget ? (
            <TeamAnnouncementDetailDialogBody
              key={`${retainedTarget.connectionKey}:${retainedTarget.announcementId}`}
              announcementId={retainedTarget.announcementId}
              connectionKey={retainedTarget.connectionKey}
              onClose={onClose}
            />
          ) : (
            <Dialog.Title className="sr-only">{t('Team announcement')}</Dialog.Title>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

export const TeamNotificationsRefreshButton = ({
  isMobile
}: {
  isMobile: boolean
}): React.JSX.Element => {
  const { t } = useTranslation()
  const syncing = useTeamNotificationsStore((state) => state.snapshot.syncing)
  const refresh = useTeamNotificationsStore((state) => state.refresh)
  return (
    <button
      type="button"
      disabled={syncing}
      aria-busy={syncing}
      onClick={() => runNotificationTask(refresh)}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-text-100 transition-colors duration-150 ease-out hover:bg-bg-300 hover:text-text-000 active:bg-bg-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:opacity-40',
        isMobile ? 'h-11 text-sm' : 'h-8 text-xs'
      )}
    >
      {syncing ? (
        <LoaderCircle
          className="size-3.5 animate-spin motion-reduce:animate-none"
          aria-hidden="true"
        />
      ) : (
        <RefreshCw className="size-3.5" strokeWidth={2} aria-hidden="true" />
      )}
      {t('Refresh')}
    </button>
  )
}
