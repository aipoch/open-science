import { ResearchVideoDialog } from '@/components/research-video-button'
import type { ResearchVideoPresentationRequest } from '../../../../shared/research-video-presentation'
import type { ScheduleSummary } from '../../../../shared/session-schedules'
import { OverlayLayerProvider } from '@/components/ui/overlay-layer'
import { SchedulePage } from './schedules/SchedulePage'
import { useSessionStore } from '@/stores/session-store'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { useNavigationStore } from '@/stores/navigation-store'
import {
  createSessionReplayItem,
  loadSessionDiscussionContext,
  openDiscussionDraft
} from './workspace-session-actions'
import { SessionPackageImportMenu } from '@/components/SessionPackageImportMenu'
import {
  BookOpen,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CopyMinus,
  CopyPlus,
  Download,
  Files,
  Clock,
  Cpu,
  Lock,
  FolderOpen,
  MoreVertical,
  PanelLeft,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  Store,
  Toolbox,
  Video,
  X
} from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { packageOperationActive, usePackageOperationStore } from '@/stores/package-operation-store'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

import { cn } from '@/lib/utils'
import { GitHubStarBadge } from '@/components/GitHubStarBadge'
import { NetworkStatusIndicator } from '@/components/NetworkStatusIndicator'
import { UpdateCapsule } from '@/components/UpdateCapsule'
import { sessionWaitReasonLabelKeys } from '@/lib/session-wait-reason-labels'
import type { ChatSession, SessionStatus } from '@/stores/session-store-contract'
import { NotificationBell } from '@/components/NotificationBell'
import {
  useSessionPendingInteractions,
  type SessionPendingInteractionFacts
} from '@/hooks/useSessionPendingInteractions'
import {
  ActionMenuItems,
  ActionMenuProvider,
  ActionMenuTarget,
  useActionMenuTarget
} from '@/components/action-menu'

import { projectPresentedSessionActionability } from './session-wait-reason'
import { HighlightedText } from './composer/HighlightedText'
import { fuzzyScore } from './composer/fuzzy-match'
import {
  SessionHoverPreview,
  SessionHoverPreviewProvider,
  type SessionPreviewRequest
} from './SessionHoverPreview'
import {
  SESSION_ACTION_CATALOG,
  SESSION_ACTION_RECIPE,
  createSessionActionBindings,
  isImportedSession,
  type SessionActionId,
  type SessionActionInvocation
} from './session-action-menu'

type WorkspaceSidebarProps = {
  importProjectId?: string
  projectName: string
  otherProjects?: ReadonlyArray<{
    id: string
    name: string
    description: string
  }>
  onOpenProject?: (projectId: string) => void
  sessions: ChatSession[]
  credentialPendingSessionIds?: ReadonlySet<string>
  activeFilmSessionIds?: ReadonlySet<string>
  activeSessionId: string | undefined
  canCreateConversation: boolean
  canMutateConversations: boolean
  canDeleteConversations: boolean
  onGoHome: () => void
  onNewConversation: () => void
  isFilesOpen: boolean
  onOpenFiles: () => void
  isLibraryOpen?: boolean
  onOpenLiterature?: () => void
  isMarketplaceOpen?: boolean
  onOpenMarketplace?: () => void
  isScheduleOpen?: boolean
  scheduleSessionId?: string
  onScheduleDetail?: (task?: ScheduleSummary) => void
  scheduleDetailId?: string
  onOpenSchedule?: () => void
  isComputeOpen?: boolean
  onOpenCompute?: () => void
  onOpenSession: (sessionId: string) => void
  onPreviewSession?: SessionPreviewRequest
  onRenameSession: (session: ChatSession) => void
  // Desktop hover card: renames a session from the inline title editor. Absent or
  // `canMutateConversations === false` keeps the hover card title read-only.
  onRenameSessionTitle?: (
    session: ChatSession,
    title: string,
    expectedTitle: string
  ) => Promise<boolean> | void
  canDownloadArtifacts: boolean
  onDownloadArtifacts: (session: ChatSession) => void
  onOpenArtifacts?: (session: ChatSession) => void
  onCheckArtifacts?: (session: ChatSession) => void
  onViewNotebook: (session: ChatSession) => void
  onExportSession?: (session: ChatSession) => void
  onForkSession?: (session: ChatSession) => Promise<void>
  onExportPackage?: (session: ChatSession) => Promise<void>
  onExportDiagnostics?: (session: ChatSession) => void
  onTogglePin: (session: ChatSession) => void
  canArchiveSession?: (session: ChatSession) => boolean
  onArchiveSession?: (session: ChatSession) => void
  onDeleteSession: (session: ChatSession) => void
  onOpenSettings: () => void
  onOpenProjectSettings: () => void
  onNewProject: () => void
  // Either absent renders the menu item disabled (the page disables it only for an authoritatively
  // complete empty project or while a download is already running; an unknown or incomplete index
  // stays clickable so the click path can repair the index).
  canDownloadProjectArtifacts?: boolean
  onDownloadProjectArtifacts?: () => void
  // Desktop only: rendered in the header row right after the project menu. Hidden while the
  // sidebar is collapsed — the panel layout mounts its floating fallback then, keeping a single
  // workspace-sidebar-toggle instance mounted at a time.
  sidebarToggle?: {
    state: 'open' | 'collapsed'
    onToggle: () => void
  }
  // The layout shares one ref between this header instance and the floating collapsed fallback.
  sidebarToggleButtonRef?: React.Ref<HTMLButtonElement>
  mobileMode?: boolean
  isMobileOpen?: boolean
  onMobileClose?: () => HTMLElement | null | void
}

type WorkspaceSidebarViewProps = WorkspaceSidebarProps & {
  pendingInteractionFactsBySession?: ReadonlyMap<string, SessionPendingInteractionFacts>
  onViewReplay?: (session: ChatSession) => void
  onDiscussSession?: (session: ChatSession) => Promise<void>
  rowActions?: SessionRowCallbacks
  now: number
  packageBusy?: boolean
  sessionList?: SidebarSessionList
  showSessionShortcuts?: boolean
  openSessionActionsId?: string | null
  onSessionActionsOpenChange?: (sessionId: string, open: boolean) => void
  showAllProjects?: boolean
  onShowAllProjectsChange?: (showAllProjects: boolean) => void
  projectQuery?: string
  onProjectQueryChange?: (query: string) => void
  projectMatches?: ProjectMenuMatch[]
  onProjectMenuOpenChange?: (open: boolean) => void
}

type SessionRowCallbacks = Pick<
  WorkspaceSidebarViewProps,
  | 'onPreviewSession'
  | 'onRenameSession'
  | 'onRenameSessionTitle'
  | 'onDownloadArtifacts'
  | 'onOpenArtifacts'
  | 'onCheckArtifacts'
  | 'onViewNotebook'
  | 'onViewReplay'
  | 'onDiscussSession'
  | 'onExportSession'
  | 'onForkSession'
  | 'onExportPackage'
  | 'onExportDiagnostics'
  | 'onTogglePin'
  | 'onArchiveSession'
  | 'onDeleteSession'
  | 'onSessionActionsOpenChange'
> & {
  onOpenSession: (sessionId: string, clickDetail?: number) => void
  onOpenResearchFilm?: (session: ChatSession) => Promise<void>
  onSessionContextMenu?: () => void
}

const sessionRowCallbacks = ({
  onOpenSession,
  onPreviewSession,
  onRenameSession,
  onRenameSessionTitle,
  onDownloadArtifacts,
  onOpenArtifacts,
  onCheckArtifacts,
  onViewNotebook,
  onViewReplay,
  onDiscussSession,
  onExportSession,
  onForkSession,
  onExportPackage,
  onExportDiagnostics,
  onTogglePin,
  onArchiveSession,
  onDeleteSession,
  onSessionActionsOpenChange
}: WorkspaceSidebarViewProps): SessionRowCallbacks => ({
  onOpenSession,
  onPreviewSession,
  onRenameSession,
  onRenameSessionTitle,
  onDownloadArtifacts,
  onOpenArtifacts,
  onCheckArtifacts,
  onViewNotebook,
  onViewReplay,
  onDiscussSession,
  onExportSession,
  onForkSession,
  onExportPackage,
  onExportDiagnostics,
  onTogglePin,
  onArchiveSession,
  onDeleteSession,
  onSessionActionsOpenChange
})

// Maps each session status to the left-side indicator dot using emitted theme colors.
const sessionStatusDotClassName: Record<SessionStatus, string> = {
  idle: 'border border-text-100 bg-transparent',
  running: 'bg-session-running ring-2 ring-session-running/20',
  'waiting-for-user': 'bg-session-waiting ring-2 ring-session-waiting/25',
  'waiting-permission': 'bg-session-waiting ring-2 ring-session-waiting/25',
  'waiting-plan-approval': 'bg-session-waiting ring-2 ring-session-waiting/25',
  error: 'bg-destructive'
}

// Status label keys, resolved per component instance via useTranslation. `as const` keeps them as
// literals so t() stays compile-time checked against the English catalog.
const sessionStatusLabelKeys = {
  idle: 'Idle',
  running: 'Running',
  ...sessionWaitReasonLabelKeys,
  error: 'Error'
} as const satisfies Record<SessionStatus, string>

const EMPTY_CREDENTIAL_SESSION_IDS = new Set<string>()
const EMPTY_ACTIVE_FILM_SESSION_IDS: ReadonlySet<string> = new Set()
const EMPTY_PENDING_INTERACTION_FACTS = new Map<string, SessionPendingInteractionFacts>()
const INITIAL_PROJECT_MENU_LIMIT = 5
const FIRST_PROJECT_MENU_DESTINATION_SELECTOR = '[data-project-id], [data-project-new]'
const OPEN_DIALOG_SELECTOR =
  '[role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"])'

const getPresentedSessionStatus = (
  session: ChatSession,
  credentialPendingSessionIds: ReadonlySet<string>,
  pendingInteractionFactsBySession: ReadonlyMap<string, SessionPendingInteractionFacts>
): SessionStatus => {
  const projection = projectPresentedSessionActionability(session, {
    ...pendingInteractionFactsBySession.get(session.id),
    credentialPending:
      credentialPendingSessionIds.has(session.id) ||
      pendingInteractionFactsBySession.get(session.id)?.credentialPending === true
  })
  return projection.activity === 'inactive' && projection.attention
    ? 'error'
    : projection.presentedStatus
}

const ACTIVE_SESSION_GRACE_MS = 15 * 60_000
const sessionGroups = ['Pinned', 'Imported research', 'Active', 'Recents'] as const
type SessionGroup = (typeof sessionGroups)[number]
type Sort = 'updated' | 'title'
const sortKey = 'open-science:session-sidebar-sort'

const isLiveSession = (
  session: ChatSession,
  credentialPendingSessionIds: ReadonlySet<string>,
  pendingInteractionFactsBySession: ReadonlyMap<string, SessionPendingInteractionFacts>
): boolean => {
  const activity = projectPresentedSessionActionability(session, {
    ...pendingInteractionFactsBySession.get(session.id),
    credentialPending:
      credentialPendingSessionIds.has(session.id) ||
      pendingInteractionFactsBySession.get(session.id)?.credentialPending === true
  }).activity
  return activity === 'running' || activity === 'waiting'
}

// The label is English source text that travels to the header as data, so it is translated where it
// is read rather than here. Keeping the union closed means a section added upstream fails typecheck
// until its text is added, instead of silently rendering untranslated.
type SidebarSessionSection = {
  label: SessionGroup
  items: ChatSession[]
}

const getSessionSections = (
  sessions: ChatSession[],
  now: number,
  credentialPendingSessionIds: ReadonlySet<string>,
  pendingInteractionFactsBySession: ReadonlyMap<string, SessionPendingInteractionFacts>,
  activeFilmSessionIds: ReadonlySet<string>
): SidebarSessionSection[] => {
  const imports = sessions.filter(isImportedSession)
  const children = new Map(imports.map((source) => [source.id, [] as ChatSession[]]))
  const pinned: ChatSession[] = []
  const active: ChatSession[] = []
  const recents: ChatSession[] = []

  sessions.forEach((session) => {
    if (isImportedSession(session)) return
    const siblings = session.parentSessionId && children.get(session.parentSessionId)
    if (siblings) {
      siblings.push(session)
      return
    }
    if (session.pinned) {
      pinned.push(session)
    } else if (
      activeFilmSessionIds.has(session.id) ||
      isLiveSession(session, credentialPendingSessionIds, pendingInteractionFactsBySession) ||
      (session.status === 'idle' && now - session.updatedAt < ACTIVE_SESSION_GRACE_MS)
    ) {
      active.push(session)
    } else {
      recents.push(session)
    }
  })

  const sections: SidebarSessionSection[] = [
    { label: 'Pinned', items: pinned },
    {
      label: 'Imported research',
      items: imports.flatMap((source) => [source, ...children.get(source.id)!])
    },
    { label: 'Active', items: active },
    { label: 'Recents', items: recents }
  ]
  return sections.filter((section) => section.items.length > 0)
}

const getNextSessionSectionRefreshAt = (
  sessions: ChatSession[],
  now: number
): number | undefined => {
  return sessions.reduce<number | undefined>((nextRefreshAt, session) => {
    if (session.pinned || session.status !== 'idle') return nextRefreshAt
    const activeUntil = session.updatedAt + ACTIVE_SESSION_GRACE_MS
    if (activeUntil <= now) return nextRefreshAt
    return nextRefreshAt === undefined ? activeUntil : Math.min(nextRefreshAt, activeUntil)
  }, undefined)
}

type SidebarSessionList = {
  sections: SidebarSessionSection[]
  shortcuts: ChatSession[]
  collapsed: ReadonlySet<SessionGroup>
  toggleGroups: (groups: SessionGroup[], close: boolean) => void
  hidden: SessionGroup[]
  toggleFilter: (group: SessionGroup) => void
  query: string | null
  changeQuery: (value: string | null) => void
  sort: Sort
  changeSort: (value: Sort) => void
  filtered: boolean
  clearFilters: () => void
}

function createSessionSorter(sort: Sort, locale: string | undefined) {
  const collator =
    sort === 'title' ? new Intl.Collator(locale, { numeric: true, sensitivity: 'base' }) : null
  const compare = (a: ChatSession, b: ChatSession): number =>
    (collator ? collator.compare(a.title, b.title) : b.updatedAt - a.updatedAt) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  const field = sort === 'title' ? 'title' : 'updatedAt'
  let previous: ChatSession[] = []
  let order: number[] | undefined
  return (sessions: ChatSession[]): ChatSession[] => {
    // Streaming can replace a row without changing its sort key. Reuse positions, never stale rows.
    const sameKeys =
      previous.length === sessions.length &&
      sessions.every(
        (row, i) =>
          row === previous[i] || (row.id === previous[i].id && row[field] === previous[i][field])
      )
    if (!sameKeys) {
      const alreadySorted = sessions.every(
        (row, i) => i === 0 || compare(sessions[i - 1], row) <= 0
      )
      order = alreadySorted
        ? undefined
        : sessions.map((_, i) => i).sort((a, b) => compare(sessions[a], sessions[b]))
    }
    previous = sessions
    return order ? order.map((i) => sessions[i]) : sessions
  }
}

function useSessionList(
  sessions: ChatSession[],
  now: number,
  credentials: ReadonlySet<string>,
  interactions: ReadonlyMap<string, SessionPendingInteractionFacts>,
  films: ReadonlySet<string>,
  activeSessionId: string | undefined
): SidebarSessionList {
  const { i18n } = useTranslation()
  const locale = i18n?.resolvedLanguage || i18n?.language
  const [sort, setSort] = useState<Sort>(() => {
    try {
      return localStorage.getItem(sortKey) === 'title' ? 'title' : 'updated'
    } catch {
      return 'updated'
    }
  })
  const [query, setQuery] = useState<string | null>(null)
  const search = query?.trim().toLocaleLowerCase(locale) ?? ''
  const [hidden, setHidden] = useState<SessionGroup[]>([])
  const [browseCollapsed, setBrowseCollapsed] = useState<Set<SessionGroup>>(() => new Set())
  const [searchCollapsed, setSearchCollapsed] = useState<Set<SessionGroup>>(() => new Set())
  const collapsed = search ? searchCollapsed : browseCollapsed
  function changeQuery(value: string | null): void {
    setQuery(value)
    setSearchCollapsed(new Set())
  }
  function changeSort(value: Sort): void {
    setSort(value)
    try {
      localStorage.setItem(sortKey, value)
    } catch {
      /* Keep the in-memory preference when storage is unavailable. */
    }
  }
  const sortSessions = useMemo(() => createSessionSorter(sort, locale), [sort, locale])
  const sorted = useMemo(() => sortSessions(sessions), [sessions, sortSessions])
  const allSections = useMemo(
    () => getSessionSections(sorted, now, credentials, interactions, films),
    [sorted, now, credentials, interactions, films]
  )
  const activeGroup = allSections.find((group) =>
    group.items.some((session) => session.id === activeSessionId)
  )?.label
  // Navigation reveals its destination. Changing a query alone preserves the browsing disclosures.
  const previousSelection = useRef({ activeSessionId, activeGroup })
  useLayoutEffect(() => {
    const previous = previousSelection.current
    previousSelection.current = { activeSessionId, activeGroup }
    if (
      search ||
      !activeGroup ||
      (previous.activeSessionId === activeSessionId && previous.activeGroup === activeGroup)
    )
      return
    setBrowseCollapsed((current) => {
      if (!current.has(activeGroup)) return current
      const next = new Set(current)
      next.delete(activeGroup)
      return next
    })
  }, [activeSessionId, activeGroup, search])
  const sections = useMemo(
    () =>
      allSections.flatMap((section) => {
        if (hidden.includes(section.label)) return []
        if (!search) return [section]
        const items = section.items.filter((session) =>
          session.title.toLocaleLowerCase(locale).includes(search)
        )
        return items.length ? [{ ...section, items }] : []
      }),
    [allSections, hidden, search, locale]
  )
  const shortcuts = useMemo(() => {
    const visible: ChatSession[] = []
    for (const section of sections) {
      if (!collapsed.has(section.label)) visible.push(...section.items.slice(0, 9 - visible.length))
      if (visible.length === 9) break
    }
    return visible
  }, [sections, collapsed])
  function toggleGroups(labels: SessionGroup[], close: boolean): void {
    const setCollapsed = search ? setSearchCollapsed : setBrowseCollapsed
    setCollapsed((current) => {
      const next = new Set(current)
      for (const label of labels) {
        if (close) next.add(label)
        else next.delete(label)
      }
      return next
    })
  }
  function toggleFilter(group: SessionGroup): void {
    setHidden((current) =>
      current.includes(group) ? current.filter((item) => item !== group) : [...current, group]
    )
  }
  function clearFilters(): void {
    setHidden([])
    changeQuery(query === null ? null : '')
  }
  return {
    sections,
    shortcuts,
    collapsed,
    toggleGroups,
    hidden,
    toggleFilter,
    query,
    changeQuery,
    sort,
    changeSort,
    filtered: Boolean(search || hidden.length),
    clearFilters
  }
}

function SessionListControls({ list }: { list: SidebarSessionList }): React.JSX.Element {
  const { t } = useTranslation()
  const trigger = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const labels = list.sections.map((section) => section.label)
  const canCollapse = labels.some((label) => !list.collapsed.has(label))
  const FoldIcon = canCollapse ? CopyMinus : CopyPlus
  function closeSearch(): void {
    list.changeQuery(null)
    trigger.current?.focus()
  }
  return (
    <div className="shrink-0 px-2">
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          className="me-auto min-w-0 gap-1.5 px-1.5 text-xs text-muted-foreground"
          disabled={!labels.length}
          onClick={() => list.toggleGroups(labels, canCollapse)}
        >
          <FoldIcon className="size-3.5" />
          {canCollapse ? t('Collapse all') : t('Expand all')}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className={
                list.hidden.length ? 'relative bg-primary/10 text-primary' : 'text-muted-foreground'
              }
              title={t('Session view options')}
              aria-label={t('Session view options')}
            >
              <SlidersHorizontal className="size-3.5" />
              {list.hidden.length > 0 && (
                <span
                  className="absolute end-1 top-1 size-1 rounded-full bg-primary"
                  aria-hidden="true"
                />
              )}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-44">
            <DropdownMenuLabel>{t('Sort by')}</DropdownMenuLabel>
            {(['updated', 'title'] as const).map((mode) => (
              <DropdownMenuCheckboxItem
                key={mode}
                role="menuitemradio"
                checked={list.sort === mode}
                onCheckedChange={() => list.changeSort(mode)}
              >
                {mode === 'title' ? t('Title A–Z') : t('Last updated')}
              </DropdownMenuCheckboxItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t('Show groups')}</DropdownMenuLabel>
            {sessionGroups.map((group) => (
              <DropdownMenuCheckboxItem
                key={group}
                checked={!list.hidden.includes(group)}
                onSelect={(event) => event.preventDefault()}
                onCheckedChange={() => list.toggleFilter(group)}
              >
                {t(group)}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          ref={trigger}
          variant={list.query === null ? 'ghost' : 'secondary'}
          size="icon-sm"
          title={t('Search session titles')}
          aria-label={t('Search session titles')}
          aria-expanded={list.query !== null}
          onClick={() => (list.query === null ? list.changeQuery('') : closeSearch())}
        >
          <Search className="size-3.5" />
        </Button>
      </div>
      {list.query !== null && (
        <div className="relative mt-1">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            autoFocus
            ref={input}
            type="search"
            aria-label={t('Search session titles')}
            placeholder={t('Search session titles')}
            value={list.query}
            onChange={(event) => list.changeQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                event.stopPropagation()
                closeSearch()
              }
            }}
            className="h-8 rounded-full border-transparent bg-muted ps-8 pe-8 [&::-webkit-search-cancel-button]:hidden"
          />
          {list.query && (
            <Button
              size="icon-sm"
              variant="ghost"
              className="absolute inset-y-0 end-1 my-auto size-6"
              aria-label={t('Clear search')}
              onClick={() => {
                list.changeQuery('')
                input.current?.focus()
              }}
            >
              <X className="size-3.5" />
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

const sidebarInteractiveTransitionClassName = 'transition-none'

const sessionRowClassName = cn(
  'group relative mx-1.5 select-none rounded-md px-2.5 py-1.5 text-sm text-text-000 hover:bg-bg-300',
  sidebarInteractiveTransitionClassName
)

const sessionRowActionClassName =
  'absolute right-1.5 top-1/2 z-10 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded text-text-100 opacity-0 transition-opacity duration-200 ease-out hover:!opacity-100 hover:bg-bg-400 hover:text-text-000 focus-visible:opacity-100 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 data-[state=open]:opacity-100'

// A generating film mark rests in the actions slot, so the actions fade in and accept pointer
// hits only after the mark has slid clear of it, and drop pointer hits immediately on leave.
// Reduced motion drops the transition altogether: an instant swap cannot overlap.
const filmRowActionClassName = cn(
  'pointer-events-none transition-[opacity,pointer-events] [transition-behavior:allow-discrete] [transition-duration:200ms,0ms]',
  'group-hover:delay-100 group-hover:duration-200 group-hover:pointer-events-auto',
  'group-has-[:focus-visible]:delay-100 group-has-[:focus-visible]:duration-200 group-has-[:focus-visible]:pointer-events-auto',
  'focus-visible:duration-200 focus-visible:pointer-events-auto',
  'data-[state=open]:duration-200 data-[state=open]:pointer-events-auto',
  'motion-reduce:transition-none'
)

// `mr-7` keeps the mark's flow slot reserved so the title truncates the same in every state; the
// resting position is a translate into the actions slot. The mark yields that slot whenever the
// actions are shown (hover, keyboard focus, or open menu) and returns only once they have faded.
const filmSlotSwapClassName = cn(
  'translate-x-7 transition-transform duration-150 ease-out delay-200 motion-reduce:transition-none',
  'group-hover:translate-x-0 group-hover:delay-0',
  'group-has-[:focus-visible]:translate-x-0 group-has-[:focus-visible]:delay-0',
  'group-has-[[data-state=open]]:translate-x-0 group-has-[[data-state=open]]:delay-0'
)

const SESSION_ACTION_TARGET_PREFIX = 'session:'
const sessionButtonId = (sessionId: string, mobile?: boolean): string =>
  `sidebar-session-${mobile ? 'mobile' : 'desktop'}-${sessionId}`
const sessionActionDangerClassName =
  'text-danger-000 data-[highlighted]:bg-danger-900 data-[highlighted]:text-danger-000'
// Shared icon wrapper inside each project menu item row.
const sessionMenuIconClassName = 'flex size-4 shrink-0 items-center justify-center'

const SessionActionDropdown = ({
  session,
  mobileMode,
  showShortcut,
  filmMarkSharesSlot,
  onOpenChange
}: {
  session: ChatSession
  mobileMode: boolean
  showShortcut: boolean
  filmMarkSharesSlot: boolean
  onOpenChange?: (open: boolean) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const { entries, execute, renderLabel } = useActionMenuTarget<SessionActionId>()
  const suppressCloseFocusRef = useRef(false)

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) suppressCloseFocusRef.current = false
        onOpenChange?.(open)
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={cn(
            sessionRowActionClassName,
            filmMarkSharesSlot && filmRowActionClassName,
            mobileMode && 'opacity-100',
            showShortcut && 'invisible'
          )}
          aria-label={t('Open actions for {{title}}', { title: session.title })}
        >
          <span className="flex size-3.5 items-center justify-center" aria-hidden="true">
            <MoreVertical className="size-3.5" strokeWidth={2} />
          </span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        aria-label={t('Session actions')}
        className={cn('min-w-[9rem]', mobileMode && 'z-[80]')}
        side="right"
        align="start"
        sideOffset={6}
        onPointerDownOutside={() => {
          // Clicking outside the menu must not bounce Chromium's `:focus-visible` back onto the
          // row trigger, which would keep the action button visible and the film mark shifted.
          suppressCloseFocusRef.current = true
        }}
        onEscapeKeyDown={() => {
          suppressCloseFocusRef.current = false
        }}
        onCloseAutoFocus={(event) => {
          if (suppressCloseFocusRef.current) {
            suppressCloseFocusRef.current = false
            event.preventDefault()
          }
        }}
      >
        <ActionMenuItems
          entries={entries}
          onSelect={(actionId) => void execute(actionId)}
          compact={false}
          dangerClassName={sessionActionDangerClassName}
          renderLabel={renderLabel}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const handleProjectMenuActionKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
  if (event.key !== 'ArrowDown') return
  const menu = event.currentTarget.closest<HTMLElement>('[role="menu"]')
  const actions = Array.from(
    menu?.querySelectorAll<HTMLElement>('[data-project-menu-action]:not([data-disabled])') ?? []
  )
  const search = menu?.querySelector<HTMLInputElement>('[data-project-search]')
  if (actions.at(-1) !== event.currentTarget || !search) return

  // Search is outside Radix's item collection, so bridge the visual order explicitly.
  event.preventDefault()
  event.stopPropagation()
  search.focus()
}

type ProjectMenuMatch = {
  project: NonNullable<WorkspaceSidebarProps['otherProjects']>[number]
  description: string
  titlePositions: number[]
  descriptionPositions: number[]
}

const matchProjects = (
  projects: NonNullable<WorkspaceSidebarProps['otherProjects']>,
  query: string
): ProjectMenuMatch[] => {
  const needle = query.trim()
  if (!needle) {
    return projects.map((project) => ({
      project,
      description: project.description.trim(),
      titlePositions: [],
      descriptionPositions: []
    }))
  }

  const titleMatches: ProjectMenuMatch[] = []
  const descriptionMatches: ProjectMenuMatch[] = []
  projects.forEach((project) => {
    const description = project.description.trim()
    const titleMatch = fuzzyScore(needle, project.name)
    const descriptionMatch = description ? fuzzyScore(needle, description) : null
    if (!titleMatch && !descriptionMatch) return

    const match = {
      project,
      description,
      titlePositions: titleMatch?.positions ?? [],
      descriptionPositions: descriptionMatch?.positions ?? []
    }
    // Separate arrays make title priority absolute while preserving the store order within each tier.
    if (titleMatch) titleMatches.push(match)
    else descriptionMatches.push(match)
  })
  return [...titleMatches, ...descriptionMatches]
}

type SessionRowProps = {
  t: ReturnType<typeof useTranslation>['t']
  session: ChatSession
  sectionLabel: string
  isActive: boolean
  imported: boolean
  shortcutNumber?: number
  presentedStatus: SessionStatus
  filmInProgress: boolean
  archiveAvailable: boolean
  mobileMode: boolean
  isMac: boolean
  showSessionShortcuts: boolean
  previewSuppressed: boolean
  canMutateConversations: boolean
  canDeleteConversations: boolean
  canDownloadArtifacts: boolean
  packageBusy: boolean
  canPreviewSession: boolean
  canRenameTitle: boolean
  canOpenArtifacts: boolean
  canCheckArtifacts: boolean
  canExportSession: boolean
  canForkSession: boolean
  canExportPackage: boolean
  canExportDiagnostics: boolean
  canArchiveAction: boolean
  actions: SessionRowCallbacks
}

// Keep the costly action-menu and hover-preview subtree stable when the page rerenders for a
// draft edit, or when selection moves between two otherwise unchanged Sessions. The full Session
// object is a prop so a stream, status, title, permission, or preview update still refreshes it.
const ArchivedDiscussionParent = ({
  projectId,
  parentId
}: {
  projectId: string
  parentId: string
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const title = useSessionStore(
    (state) =>
      state.sessions.find(
        (row) => row.id === parentId && row.projectId === projectId && row.archivedAt !== undefined
      )?.title
  )
  return title ? (
    <span className="block truncate text-[11px] text-muted-foreground" title={title}>
      {t('Archived source: {{title}}', { title })}
    </span>
  ) : null
}

const SessionRow = memo(function SessionRow({
  t,
  session,
  sectionLabel,
  isActive,
  imported,
  shortcutNumber,
  presentedStatus,
  filmInProgress,
  archiveAvailable,
  mobileMode,
  isMac,
  showSessionShortcuts,
  previewSuppressed,
  canMutateConversations,
  canDeleteConversations,
  canDownloadArtifacts,
  packageBusy,
  canPreviewSession,
  canRenameTitle,
  canOpenArtifacts,
  canCheckArtifacts,
  canExportSession,
  canForkSession,
  canExportPackage,
  canExportDiagnostics,
  canArchiveAction,
  actions
}: SessionRowProps): React.JSX.Element {
  const sessionActionInvocation: SessionActionInvocation = { session, presentedStatus }
  const sessionActionBindings = createSessionActionBindings({
    canMutateConversations,
    canDeleteConversations,
    canDownloadArtifacts,
    canArchiveSession: () => archiveAvailable,
    canTogglePin: !imported,
    onTogglePin: (target) => actions.onTogglePin(target),
    onRenameSession: (target) => actions.onRenameSession(target),
    onDownloadArtifacts: (target) => actions.onDownloadArtifacts(target),
    onOpenArtifacts: canOpenArtifacts ? (target) => actions.onOpenArtifacts?.(target) : undefined,
    onCheckArtifacts: canCheckArtifacts
      ? (target) => actions.onCheckArtifacts?.(target)
      : undefined,
    onViewNotebook: (target) => actions.onViewNotebook(target),
    onViewReplay: actions.onViewReplay,
    onOpenResearchFilm: actions.onOpenResearchFilm,
    onDiscussSession: imported ? actions.onDiscussSession : undefined,
    onExportSession: canExportSession ? (target) => actions.onExportSession?.(target) : undefined,
    onForkSession: canForkSession
      ? async (target) => {
          await actions.onForkSession?.(target)
        }
      : undefined,
    onExportPackage: canExportPackage
      ? async (target) => {
          await actions.onExportPackage?.(target)
        }
      : undefined,
    onExportDiagnostics: canExportDiagnostics
      ? (target) => actions.onExportDiagnostics?.(target)
      : undefined,
    packageBusy,
    onArchiveSession: canArchiveAction ? (target) => actions.onArchiveSession?.(target) : undefined,
    onDeleteSession: (target) => actions.onDeleteSession(target)
  })
  const sessionActionIdentityKey = JSON.stringify([
    session.id,
    session.isPending,
    session.firstPromptDraft,
    imported,
    session.updatedAt,
    session.pinned ?? false,
    presentedStatus,
    session.status,
    session.runtimeContext?.permission?.state,
    session.runtimeContext?.plan?.approval,
    session.activeMessageCount ?? session.messages.length,
    canMutateConversations,
    canDeleteConversations,
    canDownloadArtifacts,
    canOpenArtifacts,
    canExportSession,
    canForkSession,
    canExportPackage,
    canExportDiagnostics,
    packageBusy,
    archiveAvailable
  ])
  const showShortcut = showSessionShortcuts && shortcutNumber !== undefined
  const filmActivityLabel = filmInProgress ? t('Research film in progress') : undefined
  // Only a row whose end is free shares the actions slot: mobile keeps the actions visible, and an
  // imported row keeps its read-only lock there.
  const filmMarkSharesSlot = Boolean(filmActivityLabel) && !mobileMode && !imported
  const openSessionButton = (
    <button
      type="button"
      id={sessionButtonId(session.id, mobileMode)}
      data-slot="session-open-button"
      title={imported ? t('Read-only') : undefined}
      className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left after:absolute after:inset-0 after:rounded-[inherit]"
      aria-current={isActive ? 'page' : undefined}
      aria-keyshortcuts={
        [
          shortcutNumber ? `${isMac ? 'Meta' : 'Control'}+${shortcutNumber}` : undefined,
          !mobileMode ? 'ArrowRight' : undefined
        ]
          .filter(Boolean)
          .join(' ') || undefined
      }
      onClick={(event) => actions.onOpenSession(session.id, event.detail)}
      onDoubleClick={() => {
        if (canMutateConversations) actions.onRenameSession(session)
      }}
    >
      <span className="inline-flex size-3 shrink-0 items-center justify-center" aria-hidden="true">
        <span
          className={cn(
            'size-[7px] shrink-0 rounded-full',
            sessionStatusDotClassName[presentedStatus]
          )}
        />
      </span>
      <span className="sr-only">
        {t('Session status: {{status}}', { status: t(sessionStatusLabelKeys[presentedStatus]) })}
      </span>
      <span
        className={cn(
          'min-w-0 flex-1 truncate',
          sectionLabel === 'Active' && presentedStatus !== 'idle' && 'font-semibold'
        )}
      >
        {session.title}
        {session.parentSessionId && sectionLabel !== 'Imported research' && (
          <ArchivedDiscussionParent
            projectId={session.projectId}
            parentId={session.parentSessionId}
          />
        )}
      </span>
      {filmActivityLabel && (
        <span
          role="img"
          aria-label={filmActivityLabel}
          title={filmActivityLabel}
          className={cn(
            'relative z-[2] inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-session-running/10 text-session-running',
            // Keep the flow slot reserved while the actions share it; drop `mr-7` when the
            // shortcut pill takes its own flex slot at the row end so wider hints (`Ctrl+1`) never
            // overlap the mark.
            !(filmMarkSharesSlot && showShortcut) && 'mr-7',
            filmMarkSharesSlot && !showShortcut && filmSlotSwapClassName
          )}
        >
          <Video className="size-3.5" aria-hidden="true" />
        </span>
      )}
      {showShortcut ? (
        <kbd
          aria-hidden="true"
          className={cn(
            'pointer-events-none z-[3] rounded-full bg-bg-300 px-1.5 py-0.5 font-sans text-[11px] font-medium leading-none tabular-nums text-text-100',
            filmMarkSharesSlot
              ? 'relative -mr-1 shrink-0'
              : 'absolute right-1.5 top-1/2 -translate-y-1/2'
          )}
        >
          {isMac ? `⌘${shortcutNumber}` : `Ctrl+${shortcutNumber}`}
        </kbd>
      ) : null}
      {imported ? (
        <span
          role="img"
          aria-label={t('Read-only')}
          className={cn(
            'relative z-[2] inline-flex size-4 shrink-0 items-center justify-center text-text-200 transition-opacity motion-reduce:transition-none',
            mobileMode ? 'mr-5' : 'group-hover:opacity-0 group-has-[:focus-visible]:opacity-0',
            ((!mobileMode && previewSuppressed) || showShortcut) && 'opacity-0'
          )}
        >
          <Lock className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        </span>
      ) : null}
    </button>
  )
  const row = (
    <ActionMenuTarget<SessionActionId, SessionActionInvocation>
      targetId={`${SESSION_ACTION_TARGET_PREFIX}${session.id}`}
      onContextMenu={actions.onSessionContextMenu}
      identityKey={sessionActionIdentityKey}
      catalog={SESSION_ACTION_CATALOG}
      recipe={SESSION_ACTION_RECIPE}
      bindings={sessionActionBindings}
      invocation={sessionActionInvocation}
      compact={false}
      dangerClassName={sessionActionDangerClassName}
      renderLabel={(entry, translatedLabel) =>
        entry.action === 'archive' ? t('Archive', { context: 'verb' }) : translatedLabel
      }
      asChild
    >
      <div
        data-session-id={session.id}
        data-parent-session-id={
          sectionLabel === 'Imported research' ? session.parentSessionId : undefined
        }
        className={cn(
          sessionRowClassName,
          sectionLabel === 'Imported research' &&
            session.parentSessionId &&
            'ms-5 ps-3 before:absolute before:-start-2 before:inset-y-0 before:border-s before:border-border-200/70 after:absolute after:start-[-8px] after:top-1/2 after:w-2 after:border-t after:border-border-200/70',
          isActive && 'bg-bg-300 text-text-000'
        )}
        title={mobileMode ? session.title : undefined}
      >
        <div className="flex w-full min-w-0 items-center">
          {openSessionButton}
          <span
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute inset-y-0 right-0 z-[1] w-12 rounded-r-md bg-gradient-to-r from-transparent via-rail-card-bg to-rail-card-bg group-hover:via-bg-300 group-hover:to-bg-300',
              isActive && 'via-bg-300 to-bg-300'
            )}
          />
          <SessionActionDropdown
            session={session}
            mobileMode={mobileMode}
            showShortcut={showShortcut}
            filmMarkSharesSlot={filmMarkSharesSlot}
            onOpenChange={(open) => actions.onSessionActionsOpenChange?.(session.id, open)}
          />
        </div>
      </div>
    </ActionMenuTarget>
  )

  return mobileMode ? (
    row
  ) : (
    <SessionHoverPreview
      session={session}
      onPreviewRequest={
        canPreviewSession ? (sessionId) => actions.onPreviewSession?.(sessionId) : undefined
      }
      canRename={canMutateConversations && canRenameTitle}
      previewSuppressed={previewSuppressed}
      onRenameTitle={
        canRenameTitle
          ? (title, expectedTitle) => actions.onRenameSessionTitle?.(session, title, expectedTitle)
          : undefined
      }
    >
      {row}
    </SessionHoverPreview>
  )
})

const SessionList = ({
  activeSessionId,
  visible,
  children
}: {
  activeSessionId: string | undefined
  visible: boolean
  children: React.ReactNode
}): React.JSX.Element => {
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!visible) return
    listRef.current
      ?.querySelector<HTMLElement>('[aria-current="page"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeSessionId, visible])
  return (
    <div ref={listRef} className="scrollbar-auto-hide min-h-0 flex-1 overflow-y-auto py-1">
      {children}
    </div>
  )
}

// Left navigation owns session selection, creation entry, and workspace settings.
const WorkspaceSidebarView = (props: WorkspaceSidebarViewProps): React.JSX.Element => {
  const {
    importProjectId,
    projectName,
    otherProjects = [],
    onOpenProject,
    sessions,
    credentialPendingSessionIds = EMPTY_CREDENTIAL_SESSION_IDS,
    activeFilmSessionIds = EMPTY_ACTIVE_FILM_SESSION_IDS,
    pendingInteractionFactsBySession = EMPTY_PENDING_INTERACTION_FACTS,
    activeSessionId,
    canCreateConversation,
    canMutateConversations,
    canDeleteConversations,
    onGoHome,
    onNewConversation,
    isFilesOpen,
    onOpenFiles,
    isLibraryOpen = false,
    onOpenLiterature,
    isMarketplaceOpen = false,
    onOpenMarketplace,
    isScheduleOpen = false,
    onOpenSchedule,
    isComputeOpen = false,
    onOpenCompute,
    onPreviewSession,
    onRenameSessionTitle,
    canDownloadArtifacts,
    onOpenArtifacts,
    onCheckArtifacts,
    onExportSession,
    onForkSession,
    onExportPackage,
    onExportDiagnostics,
    packageBusy = false,
    canArchiveSession,
    onArchiveSession,
    onOpenSettings,
    onOpenProjectSettings,
    onNewProject,
    canDownloadProjectArtifacts = false,
    onDownloadProjectArtifacts,
    sidebarToggle,
    sidebarToggleButtonRef,
    mobileMode = false,
    isMobileOpen = false,
    onMobileClose,
    now,
    showSessionShortcuts = false,
    openSessionActionsId = null,
    onSessionActionsOpenChange,
    showAllProjects = false,
    onShowAllProjectsChange,
    projectQuery = '',
    onProjectQueryChange,
    projectMatches: providedProjectMatches,
    onProjectMenuOpenChange
  } = props
  const { t } = useTranslation()
  const rowActions = props.rowActions ?? sessionRowCallbacks(props)
  const list = props.sessionList
  const sections =
    list?.sections ??
    getSessionSections(
      sessions,
      now,
      credentialPendingSessionIds,
      pendingInteractionFactsBySession,
      activeFilmSessionIds
    )
  const shortcutNumberBySessionId = new Map(
    (list?.shortcuts ?? sections.flatMap((section) => section.items).slice(0, 9)).map(
      (session, index) => [session.id, index + 1]
    )
  )
  const isMac = window.api?.platform === 'darwin'
  const scheduleProjectId = isScheduleOpen ? importProjectId : undefined
  const sidebarControls = (
    <>
      {!mobileMode && sidebarToggle && sidebarToggle.state !== 'collapsed' ? (
        <button
          ref={sidebarToggleButtonRef}
          type="button"
          data-testid="workspace-sidebar-toggle"
          className={cn(
            'grid size-7 shrink-0 cursor-pointer place-items-center rounded-lg text-action-panel-toggle hover:bg-bg-300',
            sidebarInteractiveTransitionClassName
          )}
          aria-label={t('Collapse sidebar panel')}
          aria-expanded={true}
          aria-controls="left-panel"
          aria-keyshortcuts={isMac ? 'Meta+B' : 'Control+B'}
          title={t('Collapse sidebar panel')}
          onClick={sidebarToggle.onToggle}
        >
          <PanelLeft className="size-4" strokeWidth={2} fill="none" aria-hidden="true" />
        </button>
      ) : null}
      {mobileMode ? (
        <button
          type="button"
          onClick={onMobileClose}
          className="grid size-8 shrink-0 place-items-center rounded-lg text-text-300 hover:bg-bg-300 hover:text-text-000"
          aria-label={t('Close navigation')}
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      ) : null}
    </>
  )
  const projectMatches = providedProjectMatches ?? matchProjects(otherProjects, projectQuery)
  const visibleProjectMatches = showAllProjects
    ? projectMatches
    : projectMatches.slice(0, INITIAL_PROJECT_MENU_LIMIT)
  const remainingProjectCount = Math.max(0, projectMatches.length - INITIAL_PROJECT_MENU_LIMIT)

  return (
    <aside
      aria-label={t('Workspace navigation')}
      aria-hidden={mobileMode && !isMobileOpen ? true : undefined}
      inert={mobileMode && !isMobileOpen ? true : undefined}
      data-mobile-open={isMobileOpen ? 'true' : 'false'}
      className={cn(
        mobileMode
          ? 'fixed bottom-0 left-0 top-[var(--windows-titlebar-height,0px)] z-[70] flex w-[min(86vw,320px)] min-w-0 shrink-0 flex-col bg-bg-10 transition-transform duration-200 ease-out'
          : 'z-10 flex h-full w-full min-w-0 flex-col overflow-hidden',
        mobileMode && (isMobileOpen ? 'translate-x-0' : '-translate-x-full')
      )}
    >
      <div className="m-[0.7px] flex min-h-0 flex-1 flex-col rounded-lg bg-rail-card-bg shadow-card">
        {scheduleProjectId && (
          <OverlayLayerProvider value={mobileMode ? 70 : 40}>
            <SchedulePage
              key={scheduleProjectId}
              projectId={scheduleProjectId}
              sessionId={props.scheduleSessionId}
              onBack={onOpenSchedule}
              onScheduleDetail={props.onScheduleDetail}
              scheduleDetailId={props.scheduleDetailId}
              headerActions={sidebarControls}
              onNavigate={mobileMode ? onMobileClose : undefined}
            />
          </OverlayLayerProvider>
        )}
        <div
          className={scheduleProjectId ? 'shrink-0 border-t border-border px-3 py-2' : 'px-3 pt-3'}
        >
          <div className="flex items-center">
            <button
              type="button"
              onClick={onGoHome}
              aria-label={t('All projects')}
              title={t('All projects')}
              className={cn(
                'grid h-7 w-5 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-bg-300 hover:text-text-000',
                sidebarInteractiveTransitionClassName
              )}
            >
              {scheduleProjectId ? (
                <FolderOpen className="size-4" aria-hidden="true" />
              ) : (
                <ChevronLeft className="size-4" strokeWidth={2} aria-hidden="true" />
              )}
            </button>
            <DropdownMenu onOpenChange={onProjectMenuOpenChange}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  title={projectName}
                  className={cn(
                    'flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-lg py-1 pl-1 pr-2 text-left hover:bg-bg-300 data-[state=open]:bg-bg-300',
                    scheduleProjectId
                      ? 'text-sm font-medium text-muted-foreground'
                      : 'font-serif text-[15px] font-bold tracking-[-0.02em] text-text-000',
                    sidebarInteractiveTransitionClassName
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{projectName}</span>
                  <ChevronDown
                    className="size-3.5 shrink-0 text-text-100"
                    strokeWidth={2}
                    aria-hidden="true"
                  />
                </button>
              </DropdownMenuTrigger>
              {/* Project action menu: mirrors the session row menu chrome below. */}
              <DropdownMenuContent
                aria-label={t('Project actions')}
                className={cn(
                  'flex max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))] w-56 flex-col overflow-hidden',
                  mobileMode && 'z-[80]'
                )}
                side="bottom"
                align="start"
                sideOffset={6}
                collisionPadding={8}
                onFocus={(event) => {
                  if (
                    event.target !== event.currentTarget ||
                    (event.relatedTarget instanceof Node &&
                      event.currentTarget.contains(event.relatedTarget))
                  )
                    return
                  const search =
                    event.currentTarget.querySelector<HTMLInputElement>('[data-project-search]')
                  search?.focus({ preventScroll: true })
                }}
              >
                <DropdownMenuItem
                  data-project-menu-action
                  className="gap-2"
                  onSelect={() => onOpenProjectSettings()}
                  onKeyDown={handleProjectMenuActionKeyDown}
                >
                  <span className={sessionMenuIconClassName}>
                    <Settings className="size-4" strokeWidth={2} aria-hidden="true" />
                  </span>
                  {t('Project settings')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  data-project-menu-action
                  className="gap-2"
                  disabled={!canDownloadProjectArtifacts || !onDownloadProjectArtifacts}
                  onSelect={() => onDownloadProjectArtifacts?.()}
                  onKeyDown={handleProjectMenuActionKeyDown}
                >
                  <span className={sessionMenuIconClassName}>
                    <Download className="size-4" strokeWidth={2} aria-hidden="true" />
                  </span>
                  {t('Download artifacts…')}
                </DropdownMenuItem>
                {importProjectId ? <SessionPackageImportMenu projectId={importProjectId} /> : null}
                <DropdownMenuSeparator />
                {otherProjects.length > INITIAL_PROJECT_MENU_LIMIT ? (
                  // Keep the input outside the Radix item collection so typing never selects a row.
                  <div className="relative mx-1 mb-1">
                    <Search
                      className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <Input
                      data-project-search
                      type="search"
                      aria-label={t('Search projects')}
                      placeholder={t('Search projects…')}
                      value={projectQuery}
                      autoComplete="off"
                      className="h-8 pl-7 pr-8 [&::-webkit-search-cancel-button]:hidden"
                      onChange={(event) => onProjectQueryChange?.(event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) {
                          event.stopPropagation()
                          return
                        }
                        if (event.key === 'ArrowDown') {
                          event.preventDefault()
                          event.currentTarget
                            .closest<HTMLElement>('[role="menu"]')
                            ?.querySelector<HTMLElement>(FIRST_PROJECT_MENU_DESTINATION_SELECTOR)
                            ?.focus()
                          event.stopPropagation()
                          return
                        }
                        if (event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey)) {
                          event.preventDefault()
                          const actions = Array.from(
                            event.currentTarget
                              .closest<HTMLElement>('[role="menu"]')
                              ?.querySelectorAll<HTMLElement>(
                                '[data-project-menu-action]:not([data-disabled])'
                              ) ?? []
                          )
                          actions.at(-1)?.focus()
                          event.stopPropagation()
                          return
                        }
                        if (event.key === 'Tab') {
                          event.preventDefault()
                          const menu = event.currentTarget.closest<HTMLElement>('[role="menu"]')
                          const nextTarget = projectQuery
                            ? menu?.querySelector<HTMLElement>('[data-project-clear]')
                            : menu?.querySelector<HTMLElement>(
                                FIRST_PROJECT_MENU_DESTINATION_SELECTOR
                              )
                          nextTarget?.focus()
                          event.stopPropagation()
                          return
                        }
                        if (event.key !== 'Escape') event.stopPropagation()
                      }}
                    />
                    {projectQuery ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        data-project-clear
                        aria-label={t('Clear search')}
                        className="absolute right-1 top-1/2 -translate-y-1/2 text-text-100 hover:bg-bg-200 hover:text-text-100"
                        onMouseDown={(event) => event.preventDefault()}
                        onKeyDown={(event) => {
                          if (
                            event.key === 'ArrowUp' ||
                            event.key === 'ArrowLeft' ||
                            (event.key === 'Tab' && event.shiftKey)
                          ) {
                            event.preventDefault()
                            event.currentTarget.parentElement
                              ?.querySelector<HTMLInputElement>('[data-project-search]')
                              ?.focus()
                            event.stopPropagation()
                            return
                          }
                          if (event.key === 'ArrowDown' || event.key === 'Tab') {
                            event.preventDefault()
                            event.currentTarget
                              .closest<HTMLElement>('[role="menu"]')
                              ?.querySelector<HTMLElement>(FIRST_PROJECT_MENU_DESTINATION_SELECTOR)
                              ?.focus()
                            event.stopPropagation()
                            return
                          }
                          if (event.key !== 'Escape') event.stopPropagation()
                        }}
                        onClick={(event) => {
                          // Restore focus before the controlled clear unmounts this keyboard target.
                          event.currentTarget.parentElement
                            ?.querySelector<HTMLInputElement>('[data-project-search]')
                            ?.focus()
                          onProjectQueryChange?.('')
                        }}
                      >
                        <X className="size-3.5" strokeWidth={2} aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                <div data-project-list className="min-h-0 overflow-y-auto overscroll-contain">
                  {projectQuery.trim() && projectMatches.length === 0 ? (
                    <p
                      role="status"
                      className="px-2 py-3 text-center text-sm text-muted-foreground"
                    >
                      {t('No matching projects')}
                    </p>
                  ) : null}
                  {visibleProjectMatches.map(
                    ({ project, description, titlePositions, descriptionPositions }, index) => (
                      <DropdownMenuItem
                        key={project.id}
                        data-project-id={project.id}
                        className="items-start py-2"
                        disabled={!onOpenProject}
                        onSelect={() => onOpenProject?.(project.id)}
                        onKeyDown={(event) => {
                          if (index !== 0 || event.key !== 'ArrowUp') return
                          const search = event.currentTarget
                            .closest<HTMLElement>('[role="menu"]')
                            ?.querySelector<HTMLInputElement>('[data-project-search]')
                          if (!search) return
                          event.preventDefault()
                          event.stopPropagation()
                          search.focus()
                        }}
                      >
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span
                            data-project-title
                            className="truncate font-medium"
                            title={project.name}
                          >
                            <HighlightedText
                              text={project.name}
                              positions={titlePositions}
                              highlightClassName="bg-transparent text-primary"
                            />
                          </span>
                          {description ? (
                            <span
                              data-project-description
                              className="line-clamp-2 break-words text-xs leading-4 text-muted-foreground"
                            >
                              <HighlightedText
                                text={description}
                                positions={descriptionPositions}
                                highlightClassName="bg-transparent text-primary"
                              />
                            </span>
                          ) : null}
                        </span>
                      </DropdownMenuItem>
                    )
                  )}
                  {!showAllProjects && remainingProjectCount > 0 ? (
                    <DropdownMenuItem
                      asChild
                      onSelect={(event) => {
                        event.preventDefault()
                        const menu = (event.currentTarget as HTMLElement).closest<HTMLElement>(
                          '[role="menu"]'
                        )
                        onShowAllProjectsChange?.(true)
                        // Continue at the first newly revealed project when the expand control unmounts.
                        window.setTimeout(() => {
                          menu
                            ?.querySelectorAll<HTMLElement>('[data-project-id]')
                            [visibleProjectMatches.length]?.focus()
                        }, 0)
                      }}
                    >
                      <button
                        type="button"
                        className="min-h-0! w-fit! gap-1 rounded-sm! bg-transparent! px-2 py-1 text-[11px]! text-muted-foreground! hover:bg-transparent! focus:bg-transparent! focus-visible:ring-[3px] focus-visible:ring-ring/50 data-[highlighted]:bg-transparent! data-[highlighted]:text-foreground!"
                      >
                        <ChevronDown
                          className="size-3.5 shrink-0"
                          strokeWidth={2}
                          aria-hidden="true"
                        />
                        <span>
                          {t('Show remaining {{count}} projects', {
                            count: remainingProjectCount,
                            defaultValue_one: 'Show remaining {{count}} project'
                          })}
                        </span>
                      </button>
                    </DropdownMenuItem>
                  ) : null}
                </div>
                {otherProjects.length > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem
                  data-project-new
                  className="gap-2"
                  onSelect={() => onNewProject()}
                  onKeyDown={(event) => {
                    if (event.key !== 'ArrowUp') return
                    const menu = event.currentTarget.closest<HTMLElement>('[role="menu"]')
                    if (menu?.querySelector('[data-project-id]')) return
                    const search = menu?.querySelector<HTMLInputElement>('[data-project-search]')
                    if (!search) return
                    event.preventDefault()
                    event.stopPropagation()
                    search.focus()
                  }}
                >
                  <span className={sessionMenuIconClassName}>
                    <Plus className="size-4" strokeWidth={2} aria-hidden="true" />
                  </span>
                  {t('New project')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {!scheduleProjectId && sidebarControls}
          </div>
        </div>

        <nav
          aria-label={t('Sessions')}
          className={scheduleProjectId ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}
        >
          {/* New stays disabled until persistence hydration has reconciled restored sessions. */}
          <div className="flex h-9 items-center gap-1 px-1.5">
            <button
              type="button"
              className={cn(
                'flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-sm text-text-000 hover:bg-bg-300 disabled:cursor-not-allowed disabled:opacity-50',
                sidebarInteractiveTransitionClassName
              )}
              disabled={!canCreateConversation}
              onClick={onNewConversation}
            >
              <span
                className="flex size-3.5 shrink-0 items-center justify-center"
                aria-hidden="true"
              >
                <Plus className="size-3.5" strokeWidth={2} />
              </span>
              <span>{t('New')}</span>
            </button>
          </div>
          <div className="flex h-9 items-center gap-1 px-1.5">
            <button
              type="button"
              className={cn(
                'flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-sm text-text-000 hover:bg-bg-300',
                sidebarInteractiveTransitionClassName
              )}
              onClick={onOpenSettings}
            >
              <span
                className="flex size-3.5 shrink-0 items-center justify-center"
                aria-hidden="true"
              >
                <Toolbox className="size-3.5" strokeWidth={2} />
              </span>
              <span>{t('Customize')}</span>
            </button>
          </div>
          <div className="flex h-9 items-center gap-1 px-1.5">
            <button
              type="button"
              className={cn(
                'flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-sm text-text-000 hover:bg-bg-300 disabled:cursor-not-allowed disabled:opacity-50',
                isFilesOpen && 'bg-bg-300',
                sidebarInteractiveTransitionClassName
              )}
              disabled={!canCreateConversation}
              aria-controls="right-panel"
              aria-pressed={isFilesOpen}
              onClick={onOpenFiles}
            >
              <span
                className="flex size-3.5 shrink-0 items-center justify-center"
                aria-hidden="true"
              >
                <Files className="size-3.5" strokeWidth={2} />
              </span>
              <span>{t('Files')}</span>
            </button>
          </div>
          <div className="flex h-9 items-center gap-1 px-1.5">
            <button
              type="button"
              className={cn(
                'flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-sm text-text-000 hover:bg-bg-300 disabled:cursor-not-allowed disabled:opacity-50',
                isComputeOpen && 'bg-bg-300',
                sidebarInteractiveTransitionClassName
              )}
              disabled={!canCreateConversation || !onOpenCompute}
              aria-controls="right-panel"
              aria-pressed={isComputeOpen}
              onClick={onOpenCompute}
            >
              <span
                className="flex size-3.5 shrink-0 items-center justify-center"
                aria-hidden="true"
              >
                <Cpu className="size-3.5" strokeWidth={2} />
              </span>
              <span>{t('Compute')}</span>
            </button>
          </div>
          <div className="flex h-9 items-center gap-1 px-1.5">
            <button
              type="button"
              className={cn(
                'flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-sm text-text-000 hover:bg-bg-300 disabled:cursor-not-allowed disabled:opacity-50',
                isScheduleOpen && 'bg-bg-300',
                sidebarInteractiveTransitionClassName
              )}
              aria-expanded={isScheduleOpen}
              disabled={!onOpenSchedule}
              onClick={onOpenSchedule}
            >
              <span
                className="flex size-3.5 shrink-0 items-center justify-center"
                aria-hidden="true"
              >
                <Clock className="size-3.5" strokeWidth={2} />
              </span>
              <span>{t('Schedule')}</span>
            </button>
          </div>
          <div className="flex h-9 items-center gap-1 px-1.5">
            <button
              type="button"
              className={cn(
                'flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-sm text-text-000 hover:bg-bg-300 disabled:cursor-not-allowed disabled:opacity-50',
                isLibraryOpen && 'bg-bg-300',
                sidebarInteractiveTransitionClassName
              )}
              aria-controls="right-panel"
              aria-pressed={isLibraryOpen}
              disabled={!onOpenLiterature}
              onClick={onOpenLiterature}
            >
              <span
                className="flex size-3.5 shrink-0 items-center justify-center"
                aria-hidden="true"
              >
                <BookOpen className="size-3.5" strokeWidth={2} />
              </span>
              <span>{t('Library')}</span>
            </button>
          </div>

          <div className="flex h-9 items-center gap-1 px-1.5">
            <button
              type="button"
              title={t('Resource center')}
              className={cn(
                'flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left text-sm text-text-000 hover:bg-bg-300 disabled:cursor-not-allowed disabled:opacity-50',
                isMarketplaceOpen && 'bg-bg-300',
                sidebarInteractiveTransitionClassName
              )}
              aria-controls="right-panel"
              aria-pressed={isMarketplaceOpen}
              disabled={!onOpenMarketplace}
              onClick={onOpenMarketplace}
            >
              <Store className="size-3.5 shrink-0" strokeWidth={2} aria-hidden="true" />
              <span className="min-w-0 truncate">{t('Resource center')}</span>
            </button>
          </div>

          <div className="mx-2 my-1 h-px bg-border-300/15" />

          {list && <SessionListControls list={list} />}
          <SessionHoverPreviewProvider>
            <ActionMenuProvider
              testId="session-context-menu"
              contentClassName={mobileMode ? 'z-[80]' : undefined}
              onOpenChange={(targetId, open) => {
                if (!targetId.startsWith(SESSION_ACTION_TARGET_PREFIX)) return
                onSessionActionsOpenChange?.(
                  targetId.slice(SESSION_ACTION_TARGET_PREFIX.length),
                  open
                )
              }}
            >
              <SessionList
                activeSessionId={activeSessionId}
                visible={
                  (!mobileMode || isMobileOpen) &&
                  sessions.some((session) => session.id === activeSessionId)
                }
              >
                {list?.filtered && !sections.length && (
                  <div className="space-y-1 px-2 py-5 text-center text-sm text-muted-foreground">
                    <p>{t('No matching sessions')}</p>
                    <Button size="sm" variant="ghost" onClick={list.clearFilters}>
                      {t('Clear filters')}
                    </Button>
                  </div>
                )}
                {sections.map((section) => (
                  <details
                    key={section.label}
                    open={!list?.collapsed.has(section.label)}
                    data-section={section.label}
                    className="group/section"
                  >
                    <summary
                      onClick={
                        list
                          ? (event) => {
                              event.preventDefault()
                              list.toggleGroups([section.label], !list.collapsed.has(section.label))
                            }
                          : undefined
                      }
                      className="flex cursor-pointer list-none items-center gap-1 px-2 pb-[5px] pt-3.5 text-[11px] font-medium text-muted-foreground outline-none [&::-webkit-details-marker]:hidden focus-visible:text-text-000"
                    >
                      <ChevronRight
                        className="size-3 shrink-0 transition-transform group-open/section:rotate-90 motion-reduce:transition-none"
                        aria-hidden="true"
                      />
                      <span>
                        {section.label === 'Imported research'
                          ? t('Imported research')
                          : t(section.label)}
                      </span>
                    </summary>
                    {section.items.map((session) => {
                      const presentedStatus = getPresentedSessionStatus(
                        session,
                        credentialPendingSessionIds,
                        pendingInteractionFactsBySession
                      )
                      return (
                        <SessionRow
                          key={session.id}
                          t={t}
                          session={session}
                          sectionLabel={section.label}
                          isActive={session.id === activeSessionId}
                          imported={isImportedSession(session)}
                          shortcutNumber={shortcutNumberBySessionId.get(session.id)}
                          presentedStatus={presentedStatus}
                          filmInProgress={activeFilmSessionIds.has(session.id)}
                          archiveAvailable={canArchiveSession?.(session) ?? false}
                          mobileMode={mobileMode}
                          isMac={isMac}
                          showSessionShortcuts={showSessionShortcuts}
                          previewSuppressed={openSessionActionsId === session.id}
                          canMutateConversations={canMutateConversations}
                          canDeleteConversations={canDeleteConversations}
                          canDownloadArtifacts={canDownloadArtifacts}
                          packageBusy={packageBusy}
                          canPreviewSession={onPreviewSession !== undefined}
                          canRenameTitle={onRenameSessionTitle !== undefined}
                          canOpenArtifacts={onOpenArtifacts !== undefined}
                          canCheckArtifacts={onCheckArtifacts !== undefined}
                          canExportSession={onExportSession !== undefined}
                          canForkSession={onForkSession !== undefined}
                          canExportPackage={onExportPackage !== undefined}
                          canExportDiagnostics={onExportDiagnostics !== undefined}
                          canArchiveAction={onArchiveSession !== undefined}
                          actions={rowActions}
                        />
                      )
                    })}
                  </details>
                ))}
              </SessionList>
            </ActionMenuProvider>
          </SessionHoverPreviewProvider>

          <div className="relative shrink-0 px-2 pt-2">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 -top-12 h-12 bg-gradient-to-t from-rail-card-bg to-rail-card-bg/0"
            />
            <UpdateCapsule variant="session" className="mb-1.5" />
            <div className="flex items-center gap-1 pb-2">
              <button
                type="button"
                onClick={onOpenSettings}
                className={cn(
                  'inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-text-300 hover:bg-bg-300 hover:text-text-000',
                  sidebarInteractiveTransitionClassName
                )}
                aria-label={t('Settings')}
              >
                <Settings className="size-4" strokeWidth={2} aria-hidden="true" />
              </button>
              <NotificationBell
                side="top"
                align="start"
                className="size-8 rounded-md"
                onOpen={mobileMode ? onMobileClose : undefined}
              />
              <GitHubStarBadge variant="workspace" />
              <NetworkStatusIndicator variant="icon" />
            </div>
          </div>
        </nav>
      </div>
    </aside>
  )
}

const WorkspaceSidebarConnectedView = (props: WorkspaceSidebarViewProps): React.JSX.Element => {
  const { t } = useTranslation()
  const [film, setFilm] = useState<ResearchVideoPresentationRequest>()
  const filmInvocation = useRef(0)
  const filmReturnFocus = useRef<HTMLElement | null>(null)
  const mounted = useRef(true)
  const pendingOpen = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cancelPendingOpen = useCallback(() => {
    clearTimeout(pendingOpen.current)
    pendingOpen.current = undefined
  }, [])
  useLayoutEffect(
    () => cancelPendingOpen,
    [props.mobileMode, props.isMobileOpen, cancelPendingOpen]
  )
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const callbacks: SessionRowCallbacks = {
    ...sessionRowCallbacks(props),
    onViewReplay: (session) => {
      usePreviewWorkbenchStore
        .getState()
        .upsertAndActivateItem(
          createSessionReplayItem(
            session.projectId,
            session.id,
            session.title,
            useNavigationStore.getState().activeProjectId ?? session.projectId
          )
        )
    },
    onDiscussSession: async (session) => {
      const navigationRevision = useNavigationStore.getState().explicitNavigationRevision
      const context = await loadSessionDiscussionContext(session.projectId, session.id)
      if (
        !mounted.current ||
        useNavigationStore.getState().explicitNavigationRevision !== navigationRevision
      )
        return
      if (!context) throw new Error(t('No recorded steps are available.'))
      if (!openDiscussionDraft(context))
        throw new Error(
          t(
            'Could not open the discussion. Check that the source project is available and try again.'
          )
        )
    }
  }
  const latestCallbacks = useRef(callbacks)
  const latestProps = useRef(props)
  useLayoutEffect(() => {
    latestCallbacks.current = callbacks
    latestProps.current = props
  })
  const rowActions = useMemo<SessionRowCallbacks>(
    () => ({
      onOpenResearchFilm: async (session) => {
        const revision = ++filmInvocation.current
        const sidebar = latestProps.current
        filmReturnFocus.current = sidebar.mobileMode
          ? (sidebar.onMobileClose?.() ?? null)
          : document.getElementById(sessionButtonId(session.id, false))
        const request = { projectId: session.projectId, sessionId: session.id }
        const source =
          session.contentLoaded === false ? await window.api.sessions.loadOne(request) : session
        if (
          !mounted.current ||
          revision !== filmInvocation.current ||
          !latestProps.current.sessions.some(
            (row) => row.id === session.id && row.projectId === session.projectId
          )
        )
          return
        const graph = source?.conversationGraph
        setFilm({
          ...request,
          branchId: graph?.frames.find((frame) => frame.id === graph.rootFrameId)?.activeBranchId
        })
      },
      onSessionContextMenu: cancelPendingOpen,
      onOpenSession: (sessionId, clickDetail = 0) => {
        cancelPendingOpen()
        if (latestProps.current.mobileMode && clickDetail > 0) {
          // Opening closes the mobile sidebar and makes it inert. Keep it interactive
          // briefly so a second pointer click can reach the existing editor action.
          pendingOpen.current = setTimeout(() => {
            pendingOpen.current = undefined
            if (latestProps.current.sessions.some((session) => session.id === sessionId)) {
              latestCallbacks.current.onOpenSession(sessionId)
            }
          }, 300)
        } else {
          latestCallbacks.current.onOpenSession(sessionId)
        }
      },
      onPreviewSession: (sessionId) => latestCallbacks.current.onPreviewSession?.(sessionId),
      onRenameSession: (session) => {
        cancelPendingOpen()
        latestCallbacks.current.onRenameSession(session)
      },
      onRenameSessionTitle: (session, title, expectedTitle) =>
        latestCallbacks.current.onRenameSessionTitle?.(session, title, expectedTitle),
      onDownloadArtifacts: (session) => latestCallbacks.current.onDownloadArtifacts(session),
      onOpenArtifacts: (session) => latestCallbacks.current.onOpenArtifacts?.(session),
      onCheckArtifacts: (session) => latestCallbacks.current.onCheckArtifacts?.(session),
      onViewNotebook: (session) => latestCallbacks.current.onViewNotebook(session),
      onViewReplay: (session) => latestCallbacks.current.onViewReplay?.(session),
      onDiscussSession: async (session) => {
        await latestCallbacks.current.onDiscussSession?.(session)
      },
      onExportSession: (session) => latestCallbacks.current.onExportSession?.(session),
      onForkSession: async (session) => {
        await latestCallbacks.current.onForkSession?.(session)
      },
      onExportPackage: async (session) => {
        await latestCallbacks.current.onExportPackage?.(session)
      },
      onExportDiagnostics: (session) => latestCallbacks.current.onExportDiagnostics?.(session),
      onTogglePin: (session) => latestCallbacks.current.onTogglePin(session),
      onArchiveSession: (session) => latestCallbacks.current.onArchiveSession?.(session),
      onDeleteSession: (session) => latestCallbacks.current.onDeleteSession(session),
      onSessionActionsOpenChange: (sessionId, open) => {
        if (open) cancelPendingOpen()
        latestCallbacks.current.onSessionActionsOpenChange?.(sessionId, open)
      }
    }),
    [cancelPendingOpen]
  )
  return (
    <>
      <WorkspaceSidebarView {...props} rowActions={rowActions} />
      {film && (
        <ResearchVideoDialog
          key={JSON.stringify(film)}
          {...film}
          onDismiss={() => {
            setFilm(undefined)
            filmReturnFocus.current?.focus()
            filmReturnFocus.current = null
          }}
        />
      )}
    </>
  )
}

const WorkspaceSidebar = (props: WorkspaceSidebarProps): React.JSX.Element => {
  const pendingInteractionFactsBySession = useSessionPendingInteractions()
  const packageBusy = usePackageOperationStore((state) => packageOperationActive(state.operation))
  const {
    credentialPendingSessionIds = EMPTY_CREDENTIAL_SESSION_IDS,
    activeFilmSessionIds = EMPTY_ACTIVE_FILM_SESSION_IDS,
    onOpenSession,
    sessions
  } = props
  const [now, setNow] = useState(Date.now)
  const sessionList = useSessionList(
    sessions,
    now,
    credentialPendingSessionIds,
    pendingInteractionFactsBySession,
    activeFilmSessionIds,
    props.activeSessionId
  )
  const { shortcuts } = sessionList
  const [showSessionShortcuts, setShowSessionShortcuts] = useState(false)
  const [openSessionActionsId, setOpenSessionActionsId] = useState<string | null>(null)
  const [showAllProjects, setShowAllProjects] = useState(false)
  const [projectQuery, setProjectQuery] = useState('')
  const canSearchProjects = (props.otherProjects?.length ?? 0) > INITIAL_PROJECT_MENU_LIMIT
  const effectiveProjectQuery = canSearchProjects ? projectQuery : ''
  if (!canSearchProjects && (projectQuery || showAllProjects)) {
    setProjectQuery('')
    setShowAllProjects(false)
  }
  const projectMatches = useMemo(
    () => matchProjects(props.otherProjects ?? [], effectiveProjectQuery),
    [effectiveProjectQuery, props.otherProjects]
  )
  const nextSectionRefreshAt = getNextSessionSectionRefreshAt(sessions, now)
  const isMac = window.api?.platform === 'darwin'
  // Reclassify recent completions after their 15-minute grace period without waiting for unrelated
  // Session activity to trigger a render.
  useEffect(() => {
    if (nextSectionRefreshAt === undefined) return
    const timeoutId = window.setTimeout(
      () => setNow(Date.now()),
      Math.max(1, nextSectionRefreshAt - Date.now() + 1)
    )
    return () => window.clearTimeout(timeoutId)
  }, [nextSectionRefreshAt])

  useEffect(() => {
    const primaryModifierKey = isMac ? 'Meta' : 'Control'

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === primaryModifierKey) {
        if (!event.repeat && document.querySelector(OPEN_DIALOG_SELECTOR) === null) {
          setShowSessionShortcuts(true)
        }
        return
      }

      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.shiftKey ||
        !(isMac ? event.metaKey : event.ctrlKey) ||
        document.querySelector(OPEN_DIALOG_SELECTOR) !== null
      ) {
        return
      }

      const shortcutNumber = Number(event.key)
      if (!Number.isInteger(shortcutNumber) || shortcutNumber < 1 || shortcutNumber > 9) return

      const session = shortcuts[shortcutNumber - 1]
      if (!session) return

      event.preventDefault()
      onOpenSession(session.id)
    }

    const handleKeyUp = (event: KeyboardEvent): void => {
      if (event.key === primaryModifierKey) setShowSessionShortcuts(false)
    }

    const hideSessionShortcuts = (): void => setShowSessionShortcuts(false)

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', hideSessionShortcuts)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', hideSessionShortcuts)
    }
  }, [isMac, onOpenSession, shortcuts])

  return (
    <WorkspaceSidebarConnectedView
      {...props}
      pendingInteractionFactsBySession={pendingInteractionFactsBySession}
      packageBusy={packageBusy}
      now={now}
      sessionList={sessionList}
      showSessionShortcuts={showSessionShortcuts}
      openSessionActionsId={openSessionActionsId}
      onSessionActionsOpenChange={(sessionId, open) => {
        setOpenSessionActionsId((current) =>
          open ? sessionId : current === sessionId ? null : current
        )
      }}
      showAllProjects={showAllProjects}
      onShowAllProjectsChange={setShowAllProjects}
      projectQuery={effectiveProjectQuery}
      projectMatches={projectMatches}
      onProjectQueryChange={(query) => {
        setProjectQuery(query)
        setShowAllProjects(false)
      }}
      onProjectMenuOpenChange={(open) => {
        if (!open) {
          setProjectQuery('')
          setShowAllProjects(false)
        }
      }}
    />
  )
}

export { WorkspaceSidebar }
export { WorkspaceSidebarView }
export { SessionRow }
