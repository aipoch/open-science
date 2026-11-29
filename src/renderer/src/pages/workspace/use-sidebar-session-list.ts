import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionPendingInteractionFacts } from '@/hooks/useSessionPendingInteractions'
import type { ChatSession } from '@/stores/session-store-contract'
import { isImportedSession } from './session-action-menu'
import { projectPresentedSessionActionability } from './session-wait-reason'

const ACTIVE_SESSION_GRACE_MS = 15 * 60_000
export const sessionGroups = ['Pinned', 'Imported research', 'Active', 'Recents'] as const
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

export const getSessionSections = (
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

export const getNextSessionSectionRefreshAt = (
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

export type SidebarSessionList = {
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

export function useSessionList(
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
  const collator = useMemo(
    () => new Intl.Collator(locale, { numeric: true, sensitivity: 'base' }),
    [locale]
  )
  const sorted = useMemo(
    () =>
      sort === 'updated'
        ? sessions
        : [...sessions].sort(
            (a, b) => collator.compare(a.title, b.title) || a.id.localeCompare(b.id, 'en')
          ),
    [sessions, sort, collator]
  )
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
  const shortcuts = useMemo(
    () =>
      sections
        .flatMap((section) => (collapsed.has(section.label) ? [] : section.items))
        .slice(0, 9),
    [sections, collapsed]
  )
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
