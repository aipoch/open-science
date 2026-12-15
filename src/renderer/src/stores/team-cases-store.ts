import { useCallback, useEffect, useRef } from 'react'
import { create } from 'zustand'
import type { TeamView } from '../../../shared/team'
import {
  buildTeamConnectionKey,
  normalizeTeamCaseSearchQuery,
  TEAM_CASE_DEFAULT_PAGE_SIZE,
  type TeamCaseDetail,
  type TeamCaseDownloadSnapshot,
  type TeamCaseErrorCode,
  type TeamCaseItem
} from '../../../shared/team-cases'
import { useSettingsStore } from '@/stores/settings-store'

export type UseCaseSourceKind = 'official' | 'team'

const CLEAR_ITEMS_ON_LIST_ERROR = new Set<TeamCaseErrorCode>([
  'unconfigured',
  'signed-out',
  'expired',
  'storage-not-configured',
  'license-inactive',
  'seat-required',
  'org-inactive',
  'account-disabled',
  'no-organization'
])

type TeamCaseStoreState = {
  source: UseCaseSourceKind
  connectionKey: string
  epoch: number
  listRequestSeq: number
  detailRequestSeq: number
  query: string
  committedQuery: string
  items: TeamCaseItem[]
  total: number
  page: number
  pageSize: number
  loading: boolean
  loadingMore: boolean
  hasLoadedOnce: boolean
  listError: TeamCaseErrorCode | null
  lastListRequestFailedAppend: boolean
  detailById: Record<string, TeamCaseDetail>
  detailLoadingId: string | null
  detailError: { caseId: string; errorCode: TeamCaseErrorCode } | null
  download: TeamCaseDownloadSnapshot | null
  downloadError: { caseId: string; errorCode: TeamCaseErrorCode } | null
  setSource: (source: UseCaseSourceKind) => void
  setQuery: (query: string) => void
  dismissDownloadError: () => void
  syncTeamConnection: (team: TeamView | undefined) => boolean
  applyDownloadSnapshot: (snapshot: TeamCaseDownloadSnapshot | null) => void
  loadCases: (options?: { q?: string; page?: number; append?: boolean }) => Promise<void>
  loadCaseDetail: (caseId: string) => Promise<void>
  importCase: (caseId: string, onHandedOff?: () => void) => Promise<void>
  cancelImport: (caseId?: string) => Promise<void>
  reset: () => void
}

function createEmptyTeamData(): {
  query: string
  committedQuery: string
  items: TeamCaseItem[]
  total: number
  page: number
  pageSize: number
  loading: boolean
  loadingMore: boolean
  hasLoadedOnce: boolean
  listError: TeamCaseErrorCode | null
  lastListRequestFailedAppend: boolean
  detailById: Record<string, TeamCaseDetail>
  detailLoadingId: string | null
  detailError: { caseId: string; errorCode: TeamCaseErrorCode } | null
  download: TeamCaseDownloadSnapshot | null
  downloadError: { caseId: string; errorCode: TeamCaseErrorCode } | null
} {
  return {
    query: '',
    committedQuery: '',
    items: [] as TeamCaseItem[],
    total: 0,
    page: 1,
    pageSize: TEAM_CASE_DEFAULT_PAGE_SIZE,
    loading: false,
    loadingMore: false,
    hasLoadedOnce: false,
    listError: null as TeamCaseErrorCode | null,
    lastListRequestFailedAppend: false,
    detailById: {} as Record<string, TeamCaseDetail>,
    detailLoadingId: null as string | null,
    detailError: null as { caseId: string; errorCode: TeamCaseErrorCode } | null,
    download: null as TeamCaseDownloadSnapshot | null,
    downloadError: null as { caseId: string; errorCode: TeamCaseErrorCode } | null
  }
}

export const useTeamCaseStore = create<TeamCaseStoreState>((set, get) => ({
  source: 'official',
  connectionKey: 'none',
  epoch: 0,
  listRequestSeq: 0,
  detailRequestSeq: 0,
  ...createEmptyTeamData(),

  setSource: (source) => {
    set({ source })
  },

  setQuery: (query) => {
    set({ query })
  },

  dismissDownloadError: () => {
    set({ downloadError: null })
  },

  syncTeamConnection: (team) => {
    const nextKey = buildTeamConnectionKey(team)
    const current = get()
    if (nextKey === current.connectionKey) return false
    set({
      source: team?.state === 'authenticated' ? current.source : 'official',
      connectionKey: nextKey,
      epoch: current.epoch + 1,
      listRequestSeq: current.listRequestSeq + 1,
      detailRequestSeq: current.detailRequestSeq + 1,
      ...createEmptyTeamData()
    })
    return true
  },

  applyDownloadSnapshot: (snapshot) => {
    if (!snapshot) {
      set({ download: null })
      return
    }
    if (snapshot.state === 'handed-off' || snapshot.state === 'cancelled') {
      set((state) => ({
        download: state.download?.caseId === snapshot.caseId ? null : state.download
      }))
      return
    }
    if (snapshot.state === 'failed') {
      set({
        download: null,
        downloadError: snapshot.errorCode
          ? { caseId: snapshot.caseId, errorCode: snapshot.errorCode }
          : null
      })
      return
    }
    set({ download: snapshot, downloadError: null })
  },

  loadCases: async (options = {}) => {
    const current = get()
    const append = options.append === true
    const targetQuery = normalizeTeamCaseSearchQuery(
      options.q !== undefined ? options.q : current.query
    )
    const targetPage = options.page ?? (append ? current.page + 1 : 1)
    const seq = current.listRequestSeq + 1
    const epoch = current.epoch

    const teamCasesList = window.api?.sessions?.orgCasesList
    if (!teamCasesList) {
      set((state) => ({
        loading: false,
        loadingMore: false,
        hasLoadedOnce: true,
        listError: 'unknown',
        lastListRequestFailedAppend: append,
        items: !append ? [] : state.items,
        total: !append ? 0 : state.total
      }))
      return
    }

    set({
      listRequestSeq: seq,
      loading: !append,
      loadingMore: append,
      listError: null,
      lastListRequestFailedAppend: false
    })

    try {
      const result = await teamCasesList({
        ...(targetQuery ? { q: targetQuery } : {}),
        page: targetPage,
        pageSize: TEAM_CASE_DEFAULT_PAGE_SIZE
      })
      const latest = get()
      if (latest.epoch !== epoch || latest.listRequestSeq !== seq) return

      if (!result.ok) {
        if (result.errorCode === 'cancelled') {
          set({ loading: false, loadingMore: false })
          return
        }
        set((state) => ({
          loading: false,
          loadingMore: false,
          hasLoadedOnce: true,
          listError: result.errorCode,
          lastListRequestFailedAppend: append,
          items: !append || CLEAR_ITEMS_ON_LIST_ERROR.has(result.errorCode) ? [] : state.items,
          total: !append || CLEAR_ITEMS_ON_LIST_ERROR.has(result.errorCode) ? 0 : state.total
        }))
        return
      }

      const incoming = result.page.items
      set((state) => {
        if (!append || result.page.page <= 1) {
          return {
            items: incoming,
            total: result.page.total,
            page: result.page.page,
            pageSize: result.page.page_size,
            committedQuery: targetQuery,
            loading: false,
            loadingMore: false,
            hasLoadedOnce: true,
            listError: null,
            lastListRequestFailedAppend: false
          }
        }
        const seen = new Set(state.items.map((item) => item.id))
        const merged = [...state.items, ...incoming.filter((item) => !seen.has(item.id))]
        return {
          items: merged,
          total: result.page.total,
          page: result.page.page,
          pageSize: result.page.page_size,
          committedQuery: targetQuery,
          loading: false,
          loadingMore: false,
          hasLoadedOnce: true,
          listError: null,
          lastListRequestFailedAppend: false
        }
      })
    } catch {
      const latest = get()
      if (latest.epoch !== epoch || latest.listRequestSeq !== seq) return
      set((state) => ({
        loading: false,
        loadingMore: false,
        hasLoadedOnce: true,
        listError: 'unknown',
        lastListRequestFailedAppend: append,
        items: !append ? [] : state.items,
        total: !append ? 0 : state.total
      }))
    }
  },

  loadCaseDetail: async (caseId) => {
    const teamCaseDetail = window.api?.sessions?.orgCaseDetail
    if (!teamCaseDetail) return

    const current = get()
    const seq = current.detailRequestSeq + 1
    const epoch = current.epoch
    set({ detailRequestSeq: seq, detailLoadingId: caseId, detailError: null })

    try {
      const result = await teamCaseDetail(caseId)
      const latest = get()
      if (latest.epoch !== epoch || latest.detailRequestSeq !== seq) return
      if (!result.ok) {
        if (result.errorCode === 'cancelled') {
          set({ detailLoadingId: null })
          return
        }
        set({
          detailLoadingId: null,
          detailError: { caseId, errorCode: result.errorCode }
        })
        return
      }
      set((state) => ({
        detailLoadingId: null,
        detailError: null,
        detailById: { ...state.detailById, [caseId]: result.case }
      }))
    } catch {
      const latest = get()
      if (latest.epoch !== epoch || latest.detailRequestSeq !== seq) return
      set({
        detailLoadingId: null,
        detailError: { caseId, errorCode: 'unknown' }
      })
    }
  },

  importCase: async (caseId, onHandedOff) => {
    const teamCaseImport = window.api?.sessions?.orgCaseImport
    if (!teamCaseImport) return
    if (get().download) return
    const epoch = get().epoch
    const existingItem = get().detailById[caseId] ?? get().items.find((item) => item.id === caseId)
    set({
      downloadError: null,
      download: {
        caseId,
        name: existingItem?.name ?? caseId,
        code: existingItem?.code ?? '',
        state: 'preparing',
        completedBytes: 0,
        ...(existingItem ? { totalBytes: existingItem.size_bytes } : {})
      }
    })
    try {
      const result = await teamCaseImport(caseId)
      if (get().epoch !== epoch) return
      if (result.status === 'handed-off') {
        set((state) => ({
          download: state.download?.caseId === caseId ? null : state.download,
          downloadError: null
        }))
        onHandedOff?.()
        return
      }
      if (result.status === 'cancelled') {
        set((state) => ({
          download: state.download?.caseId === caseId ? null : state.download
        }))
        return
      }
      set((state) => ({
        download: state.download?.caseId === caseId ? null : state.download,
        downloadError: { caseId, errorCode: result.errorCode }
      }))
    } catch {
      if (get().epoch !== epoch) return
      set((state) => ({
        download: state.download?.caseId === caseId ? null : state.download,
        downloadError: { caseId, errorCode: 'unknown' }
      }))
    }
  },

  cancelImport: async (caseId) => {
    await window.api?.sessions?.orgCaseCancelImport?.(caseId).catch(() => undefined)
  },

  reset: () => {
    set({
      source: 'official',
      connectionKey: 'none',
      epoch: 0,
      listRequestSeq: 0,
      detailRequestSeq: 0,
      ...createEmptyTeamData()
    })
  }
}))

export function useTeamCaseConnectionSync(enabled: boolean): void {
  const team = useSettingsStore((state) => state.team)
  const source = useTeamCaseStore((state) => state.source)
  const hasLoadedOnce = useTeamCaseStore((state) => state.hasLoadedOnce)
  const loading = useTeamCaseStore((state) => state.loading)
  const syncTeamConnection = useTeamCaseStore((state) => state.syncTeamConnection)
  const loadCases = useTeamCaseStore((state) => state.loadCases)
  const applyDownloadSnapshot = useTeamCaseStore((state) => state.applyDownloadSnapshot)

  useEffect(() => {
    const changed = syncTeamConnection(team)
    if (!enabled) return
    if (
      source === 'team' &&
      team?.state === 'authenticated' &&
      (changed || (!hasLoadedOnce && !loading))
    ) {
      void loadCases({ page: 1 })
    }
  }, [enabled, hasLoadedOnce, team, loadCases, loading, source, syncTeamConnection])

  useEffect(() => {
    if (!enabled) return
    const subscribe = window.api?.sessions?.onOrgCaseDownload
    if (!subscribe) return
    return subscribe((snapshot) => {
      applyDownloadSnapshot(snapshot)
    })
  }, [applyDownloadSnapshot, enabled])
}

export function useTeamCaseSearchActions(active: boolean): {
  query: string
  committedQuery: string
  setQuery: (query: string) => void
  submitSearch: (overrideQuery?: string) => void
  refresh: () => void
} {
  const team = useSettingsStore((state) => state.team)
  const query = useTeamCaseStore((state) => state.query)
  const committedQuery = useTeamCaseStore((state) => state.committedQuery)
  const hasLoadedOnce = useTeamCaseStore((state) => state.hasLoadedOnce)
  const setQuery = useTeamCaseStore((state) => state.setQuery)
  const loadCases = useTeamCaseStore((state) => state.loadCases)
  const timerRef = useRef<number | null>(null)

  const clearPendingDebounce = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => clearPendingDebounce, [clearPendingDebounce])

  useEffect(() => {
    if (!active || team?.state !== 'authenticated') return
    const normalized = query.trim()
    if (!hasLoadedOnce) return
    if (normalized === committedQuery) return

    clearPendingDebounce()
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      void loadCases({ q: normalized, page: 1 })
    }, 250)

    return clearPendingDebounce
  }, [active, clearPendingDebounce, committedQuery, hasLoadedOnce, team?.state, loadCases, query])

  const submitSearch = useCallback(
    (overrideQuery?: string) => {
      clearPendingDebounce()
      const currentQuery = useTeamCaseStore.getState().query
      const next = overrideQuery !== undefined ? overrideQuery : currentQuery
      if (overrideQuery !== undefined) {
        setQuery(overrideQuery)
      }
      if (useSettingsStore.getState().team?.state !== 'authenticated') return
      void loadCases({ q: next.trim(), page: 1 })
    },
    [clearPendingDebounce, loadCases, setQuery]
  )

  return {
    query,
    committedQuery,
    setQuery,
    submitSearch,
    refresh: () => submitSearch()
  }
}
