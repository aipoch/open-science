import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction
} from 'react'

import { errorDetail } from '@/lib/error-detail'
import { isDesktopRuntimeConnectionError } from '../../../../shared/desktop-runtime-recovery'
import { unwrapIpcErrorDetail } from '../../../../shared/failure/messages'
import type {
  ArtifactGroupItem,
  ProjectFileItem,
  ProjectFilesChangedEvent,
  ProjectFilesOverview,
  ProjectFilesSearch
} from '../../../../shared/project-files'

const FILE_PAGE_SIZE = 20
const GROUP_PAGE_SIZE = 10
const EMPTY_EXCLUDED_SESSION_IDS: readonly string[] = []

// Each cursor layer owns its loading and retry state. failedCursor distinguishes retrying the first
// page (replace) from retrying a continuation page (append) without coupling the three collections.
type PageState<Item> = {
  items: Item[]
  nextCursor?: string
  totalCount: number
  isLoading: boolean
  isLoaded: boolean
  error?: ProjectFilesError
  failedCursor?: string
}

type ProjectFilesIndexState = {
  overview: ProjectFilesOverview
  overviewError?: ProjectFilesError
  isOverviewLoaded: boolean
  isRepairing: boolean
  repairError?: ProjectFilesError
  uploads: PageState<ProjectFileItem>
  groups: PageState<ArtifactGroupItem>
  artifactsBySession: Record<string, PageState<ProjectFileItem> | undefined>
  loadMoreUploads(): Promise<void>
  loadMoreGroups(): Promise<void>
  loadMoreArtifacts(sessionId: string): Promise<void>
  repairIndex(): Promise<void>
  reloadOverview(): Promise<void>
}

type ProjectFilesIndexScope =
  | { kind: 'all' }
  | { kind: 'uploads' }
  | { kind: 'artifactGroups' }
  | { kind: 'sessionArtifacts'; sessionId: string }

type IndexRepairState = {
  projectId?: string
  isRepairing: boolean
  error?: ProjectFilesError
}

const EMPTY_OVERVIEW: ProjectFilesOverview = {
  totalCount: 0,
  uploadCount: 0,
  artifactCount: 0,
  artifactGroupCount: 0,
  isIndexComplete: true
}

const emptyPage = <Item>(): PageState<Item> => ({
  items: [],
  totalCount: 0,
  isLoading: false,
  isLoaded: false
})

type ProjectFilesError = {
  detail: string
  connection?: 'desktop-runtime-disconnected' | 'desktop-runtime-not-submitted'
}

const projectFilesError = (error: unknown): ProjectFilesError => {
  const detail = unwrapIpcErrorDetail(errorDetail(error) ?? '')
  if (isDesktopRuntimeConnectionError(error)) return { detail, connection: error.code }
  // Electron may preserve only the serialized exception name across the bridge.
  if (detail.startsWith('DesktopRuntimeDisconnectedError:'))
    return { detail, connection: 'desktop-runtime-disconnected' }
  if (detail.startsWith('DesktopRuntimeWriteNotSubmittedError:'))
    return { detail, connection: 'desktop-runtime-not-submitted' }
  return { detail: detail.replace(/^ApplicationCommandError:\s*/, '') }
}

// Omits blank state entirely so ordinary catalog reads retain their indexed path. Archive exclusions
// remain part of the same query identity, keeping counts and cursors aligned with visible files.
const withProjectFilesSearch = (
  filenameContains: string | undefined,
  excludedSessionIds: readonly string[]
): { search?: ProjectFilesSearch } =>
  filenameContains || excludedSessionIds.length > 0
    ? {
        search: {
          filenameContains: filenameContains ?? '',
          ...(excludedSessionIds.length > 0 ? { excludedSessionIds: [...excludedSessionIds] } : {})
        }
      }
    : {}

type RequestLimiter = <Result>(task: () => Promise<Result>) => Promise<Result>

// Bounds aggregate Files IPC pressure when several expanded session groups request pages together.
// Tasks remain FIFO, and completion immediately pumps the next queued request.
const createRequestLimiter = (maxConcurrency: number): RequestLimiter => {
  let activeCount = 0
  const pending: Array<() => void> = []

  const pump = (): void => {
    while (activeCount < maxConcurrency) {
      const run = pending.shift()
      if (!run) return
      activeCount += 1
      run()
    }
  }

  return <Result>(task: () => Promise<Result>): Promise<Result> =>
    new Promise<Result>((resolve, reject) => {
      pending.push(() => {
        void task()
          .then(resolve, reject)
          .finally(() => {
            activeCount -= 1
            pump()
          })
      })
      pump()
    })
}

const appendUnique = <Item>(
  current: Item[],
  incoming: Item[],
  getId: (item: Item) => string
): Item[] => {
  const ids = new Set(current.map(getId))
  return [...current, ...incoming.filter((item) => !ids.has(getId(item)))]
}

// Rebuild a previously loaded range using only fresh cursors. Callers retain the old snapshot until
// every page succeeds, so a failed continuation never publishes a shortened or mixed collection.
const readPageRange = async <Item>(
  read: (cursor?: string) => Promise<{ items: Item[]; totalCount: number; nextCursor?: string }>,
  minimumCount: number,
  cursor?: string
): Promise<{ items: Item[]; totalCount: number; nextCursor?: string }> => {
  let page = await read(cursor)
  const items = [...page.items]
  while (page.nextCursor && items.length < minimumCount) {
    page = await read(page.nextCursor)
    items.push(...page.items)
  }
  return { ...page, items }
}

type InitialProjectFilesLoad = {
  projectId: string
  filenameContains?: string
  excludedSessionIds: readonly string[]
  requestLimiter: RequestLimiter
  isOverviewCurrent: () => boolean
  isUploadsCurrent: () => boolean
  isGroupsCurrent: () => boolean
  setOverview: Dispatch<SetStateAction<ProjectFilesOverview>>
  setOverviewError: Dispatch<SetStateAction<ProjectFilesError | undefined>>
  setIsOverviewLoaded: Dispatch<SetStateAction<boolean>>
  setUploads: Dispatch<SetStateAction<PageState<ProjectFileItem>>>
  setGroups: Dispatch<SetStateAction<PageState<ArtifactGroupItem>>>
}

// Runs overview, uploads, and artifact-group first pages independently. Lifecycle predicates are
// supplied by the owning hook so a project switch can discard each response without cancelable IPC.
const startInitialProjectFilesLoad = ({
  projectId,
  filenameContains,
  excludedSessionIds,
  requestLimiter,
  isOverviewCurrent,
  isUploadsCurrent,
  isGroupsCurrent,
  setOverview,
  setOverviewError,
  setIsOverviewLoaded,
  setUploads,
  setGroups
}: InitialProjectFilesLoad): void => {
  void window.api.projectFiles
    .getOverview({ projectId, ...withProjectFilesSearch(filenameContains, excludedSessionIds) })
    .then((nextOverview) => {
      if (isOverviewCurrent()) {
        setOverview(nextOverview)
        setIsOverviewLoaded(true)
      }
    })
    .catch((error: unknown) => {
      if (isOverviewCurrent()) {
        setOverviewError(projectFilesError(error))
        setIsOverviewLoaded(true)
      }
    })

  void requestLimiter(() =>
    isUploadsCurrent()
      ? window.api.projectFiles.listFiles({
          projectId,
          collection: { kind: 'uploads' },
          ...withProjectFilesSearch(filenameContains, excludedSessionIds),
          limit: FILE_PAGE_SIZE
        })
      : Promise.reject(new Error('Stale project files request.'))
  )
    .then((page) => {
      if (!isUploadsCurrent()) return
      setUploads({ ...page, isLoading: false, isLoaded: true, failedCursor: undefined })
    })
    .catch((error: unknown) => {
      if (!isUploadsCurrent()) return
      setUploads({ ...emptyPage(), isLoaded: true, error: projectFilesError(error) })
    })

  void requestLimiter(() =>
    isGroupsCurrent()
      ? window.api.projectFiles.listArtifactGroups({
          projectId,
          ...withProjectFilesSearch(filenameContains, excludedSessionIds),
          limit: GROUP_PAGE_SIZE
        })
      : Promise.reject(new Error('Stale project files request.'))
  )
    .then((page) => {
      if (!isGroupsCurrent()) return
      setGroups({ ...page, isLoading: false, isLoaded: true, failedCursor: undefined })
    })
    .catch((error: unknown) => {
      if (!isGroupsCurrent()) return
      setGroups({ ...emptyPage(), isLoaded: true, error: projectFilesError(error) })
    })
}

/**
 * Owns the Files tab's layered pagination and invalidation state.
 *
 * Uploads, artifact-group headers, and every session artifact collection retain independent cursors.
 * Monotonic generation/request tokens reject late responses after project changes, resets, deletes,
 * or overlapping events. This preserves uploads-first/session-grouped UI without flattening the DB
 * query into one cursor that could not be resumed per section.
 */
const useProjectFilesIndex = (
  projectId: string | undefined,
  onChanged?: (event: ProjectFilesChangedEvent) => void,
  search?: ProjectFilesSearch,
  scope?: ProjectFilesIndexScope,
  excludedSessionIdsInput: readonly string[] = EMPTY_EXCLUDED_SESSION_IDS
): ProjectFilesIndexState => {
  const filenameContains = search?.filenameContains
  const excludedSessionIds = useMemo(
    () => [...new Set(excludedSessionIdsInput)].sort(),
    [excludedSessionIdsInput]
  )
  const scopeKind = scope?.kind ?? 'all'
  const scopeSessionId = scope?.kind === 'sessionArtifacts' ? scope.sessionId : undefined
  const [overview, setOverview] = useState(EMPTY_OVERVIEW)
  const [overviewError, setOverviewError] = useState<ProjectFilesError>()
  const [isOverviewLoaded, setIsOverviewLoaded] = useState(false)
  const [repairState, setRepairState] = useState<IndexRepairState>({ isRepairing: false })
  const [uploads, setUploads] = useState<PageState<ProjectFileItem>>(emptyPage)
  const [groups, setGroups] = useState<PageState<ArtifactGroupItem>>(emptyPage)
  const [artifactsBySession, setArtifactsBySession] = useState<
    Record<string, PageState<ProjectFileItem> | undefined>
  >({})
  // Event subscriptions read the last rendered range without resubscribing for every loaded page.
  const pagesRef = useRef({ uploads, groups, artifactsBySession })
  pagesRef.current = { uploads, groups, artifactsBySession }
  // generation invalidates the whole project view; the per-layer counters invalidate only one first
  // page. Per-session versions allow artifact requests for different groups to remain independent.
  const generationRef = useRef(0)
  const overviewRequestRef = useRef(0)
  const uploadsRequestRef = useRef(0)
  const groupsRequestRef = useRef(0)
  const artifactRequestVersionsRef = useRef(new Map<string, number>())
  const loadingArtifactsRef = useRef(new Map<string, string>())
  const loadingUploadsRef = useRef<string | undefined>(undefined)
  const loadingGroupsRef = useRef<string | undefined>(undefined)
  const requestLimiterRef = useRef<RequestLimiter>(createRequestLimiter(4))
  const isRepairing = repairState.projectId === projectId && repairState.isRepairing
  const repairError = repairState.projectId === projectId ? repairState.error : undefined

  useEffect(() => {
    // Reset all renderer-owned cursor state before starting the new project's first-page requests.
    // Queued tasks check these captured tokens again before invoking IPC and before committing state.
    const generation = ++generationRef.current
    const overviewRequest = ++overviewRequestRef.current
    const uploadsRequest = ++uploadsRequestRef.current
    const groupsRequest = ++groupsRequestRef.current
    artifactRequestVersionsRef.current.clear()
    loadingArtifactsRef.current.clear()
    loadingUploadsRef.current = undefined
    loadingGroupsRef.current = undefined
    setOverview(EMPTY_OVERVIEW)
    setOverviewError(undefined)
    setIsOverviewLoaded(!projectId)
    setUploads({
      ...emptyPage(),
      isLoading: Boolean(projectId) && (scopeKind === 'all' || scopeKind === 'uploads')
    })
    setGroups({
      ...emptyPage(),
      isLoading: Boolean(projectId) && (scopeKind === 'all' || scopeKind === 'artifactGroups')
    })
    setArtifactsBySession(
      projectId && scopeKind === 'sessionArtifacts' && scopeSessionId
        ? { [scopeSessionId]: { ...emptyPage(), isLoading: true } }
        : {}
    )

    if (!projectId) return

    if (scopeSessionId !== undefined) {
      // Session-scoped reads still need the overview's index-completeness verdict: an
      // incomplete index can return zero or partial rows, which must never read as an
      // empty Session. The Files surface owns the same check for its own scope.
      void window.api.projectFiles
        .getOverview({
          projectId,
          sessionId: scopeSessionId,
          ...withProjectFilesSearch(filenameContains, excludedSessionIds)
        })
        .then((nextOverview) => {
          if (
            generation !== generationRef.current ||
            overviewRequest !== overviewRequestRef.current
          )
            return
          setOverview(nextOverview)
          setIsOverviewLoaded(true)
        })
        .catch((error: unknown) => {
          if (
            generation !== generationRef.current ||
            overviewRequest !== overviewRequestRef.current
          )
            return
          setOverviewError(projectFilesError(error))
          setIsOverviewLoaded(true)
        })
    }

    if (scopeKind === 'all') {
      startInitialProjectFilesLoad({
        projectId,
        filenameContains,
        excludedSessionIds,
        requestLimiter: requestLimiterRef.current,
        isOverviewCurrent: () =>
          generation === generationRef.current && overviewRequest === overviewRequestRef.current,
        isUploadsCurrent: () =>
          generation === generationRef.current && uploadsRequest === uploadsRequestRef.current,
        isGroupsCurrent: () =>
          generation === generationRef.current && groupsRequest === groupsRequestRef.current,
        setOverview,
        setOverviewError,
        setIsOverviewLoaded,
        setUploads,
        setGroups
      })
      return
    }

    if (scopeKind === 'artifactGroups') {
      // The filter menu owns this cursor independently so expanding it never advances the content
      // view or causes newly discovered sessions to load their file pages and thumbnails.
      void requestLimiterRef
        .current(() =>
          generation === generationRef.current && groupsRequest === groupsRequestRef.current
            ? window.api.projectFiles.listArtifactGroups({
                projectId,
                ...withProjectFilesSearch(filenameContains, excludedSessionIds),
                limit: GROUP_PAGE_SIZE
              })
            : Promise.reject(new Error('Stale project files request.'))
        )
        .then((page) => {
          if (generation !== generationRef.current || groupsRequest !== groupsRequestRef.current) {
            return
          }
          setGroups({ ...page, isLoading: false, isLoaded: true, failedCursor: undefined })
        })
        .catch((error: unknown) => {
          if (generation !== generationRef.current || groupsRequest !== groupsRequestRef.current) {
            return
          }
          setGroups({ ...emptyPage(), isLoaded: true, error: projectFilesError(error) })
        })
      return
    }

    if (scopeKind === 'uploads') {
      void requestLimiterRef
        .current(() =>
          generation === generationRef.current && uploadsRequest === uploadsRequestRef.current
            ? window.api.projectFiles.listFiles({
                projectId,
                collection: { kind: 'uploads' },
                ...withProjectFilesSearch(filenameContains, excludedSessionIds),
                limit: FILE_PAGE_SIZE
              })
            : Promise.reject(new Error('Stale project files request.'))
        )
        .then((page) => {
          if (
            generation !== generationRef.current ||
            uploadsRequest !== uploadsRequestRef.current
          ) {
            return
          }
          setUploads({ ...page, isLoading: false, isLoaded: true })
        })
        .catch((error: unknown) => {
          if (
            generation !== generationRef.current ||
            uploadsRequest !== uploadsRequestRef.current
          ) {
            return
          }
          setUploads({ ...emptyPage(), isLoaded: true, error: projectFilesError(error) })
        })
      return
    }

    if (!scopeSessionId) return
    const artifactRequest = 1
    artifactRequestVersionsRef.current.set(scopeSessionId, artifactRequest)
    void requestLimiterRef
      .current(() =>
        generation === generationRef.current &&
        artifactRequest === artifactRequestVersionsRef.current.get(scopeSessionId)
          ? window.api.projectFiles.listFiles({
              projectId,
              collection: { kind: 'sessionArtifacts', sessionId: scopeSessionId },
              ...withProjectFilesSearch(filenameContains, excludedSessionIds),
              limit: FILE_PAGE_SIZE
            })
          : Promise.reject(new Error('Stale project files request.'))
      )
      .then((page) => {
        if (
          generation !== generationRef.current ||
          artifactRequest !== artifactRequestVersionsRef.current.get(scopeSessionId)
        ) {
          return
        }
        setArtifactsBySession({
          [scopeSessionId]: { ...page, isLoading: false, isLoaded: true }
        })
      })
      .catch((error: unknown) => {
        if (
          generation !== generationRef.current ||
          artifactRequest !== artifactRequestVersionsRef.current.get(scopeSessionId)
        ) {
          return
        }
        setArtifactsBySession({
          [scopeSessionId]: { ...emptyPage(), isLoaded: true, error: projectFilesError(error) }
        })
      })
  }, [excludedSessionIds, filenameContains, projectId, scopeKind, scopeSessionId])

  const reloadOverview = useCallback(async (): Promise<void> => {
    if (!projectId) return
    const request = ++overviewRequestRef.current
    setOverviewError(undefined)
    setIsOverviewLoaded(false)
    try {
      const next = await window.api.projectFiles.getOverview({
        projectId,
        ...(scopeSessionId === undefined ? {} : { sessionId: scopeSessionId }),
        ...withProjectFilesSearch(filenameContains, excludedSessionIds)
      })
      if (request !== overviewRequestRef.current) return
      setOverview(next)
      setGroups((current) => ({ ...current, totalCount: next.artifactGroupCount }))
      // A read started after the repair error can resolve its uncertainty.
      if (repairError) {
        setRepairState((current) =>
          current.error === repairError ? { projectId, isRepairing: false } : current
        )
      }
    } catch (error) {
      if (request === overviewRequestRef.current) setOverviewError(projectFilesError(error))
    } finally {
      if (request === overviewRequestRef.current) setIsOverviewLoaded(true)
    }
  }, [excludedSessionIds, filenameContains, projectId, repairError, scopeSessionId])

  const handleIndexChanged = useCallback(
    (event: ProjectFilesChangedEvent): void => {
      if (!projectId || event.projectId !== projectId) return

      onChanged?.(event)
      const refreshAll =
        event.kind === 'reset' || (event.sources.includes('artifact') && !event.sessionId)

      const generation = generationRef.current
      // Every scope trusts its overview: a reset rebuilds the whole index, so a scoped hook
      // must re-fetch its status or the incomplete-index warning and empty state go stale
      // after a repair.
      if (scopeKind === 'all' || (refreshAll && scopeKind === 'sessionArtifacts')) {
        void reloadOverview()
      }

      if (
        (refreshAll || event.sources.includes('upload')) &&
        (scopeKind === 'all' || scopeKind === 'uploads')
      ) {
        // Rebuild the loaded upload range from a fresh cursor without hiding the previous snapshot.
        const uploadsRequest = ++uploadsRequestRef.current
        const requestKey = `${generation}:${uploadsRequest}:first`
        loadingUploadsRef.current = requestKey
        setUploads((current) => ({
          ...current,
          nextCursor: undefined,
          isLoading: true,
          error: undefined,
          failedCursor: undefined
        }))
        void readPageRange(
          (cursor) =>
            requestLimiterRef.current(() =>
              generation === generationRef.current && uploadsRequest === uploadsRequestRef.current
                ? window.api.projectFiles.listFiles({
                    projectId,
                    collection: { kind: 'uploads' },
                    ...withProjectFilesSearch(filenameContains, excludedSessionIds),
                    cursor,
                    limit: FILE_PAGE_SIZE
                  })
                : Promise.reject(new Error('Stale project files request.'))
            ),
          pagesRef.current.uploads.items.length
        )
          .then((page) => {
            if (
              generation !== generationRef.current ||
              uploadsRequest !== uploadsRequestRef.current
            ) {
              return
            }
            setUploads({ ...page, isLoading: false, isLoaded: true, failedCursor: undefined })
          })
          .catch((error: unknown) => {
            if (
              generation !== generationRef.current ||
              uploadsRequest !== uploadsRequestRef.current
            ) {
              return
            }
            setUploads((current) => ({
              ...current,
              isLoading: false,
              isLoaded: true,
              error: projectFilesError(error)
            }))
          })
          .finally(() => {
            if (loadingUploadsRef.current === requestKey) loadingUploadsRef.current = undefined
          })
      }

      if (refreshAll || (event.sources.includes('artifact') && event.sessionId)) {
        // The group list shares the same DB projection. Invalidate any page captured before this
        // session mutation, then rebuild its loaded range from the updated projection.
        if (scopeKind === 'all' || scopeKind === 'artifactGroups') {
          const groupsRequest = ++groupsRequestRef.current
          const groupsRequestKey = `${generation}:${groupsRequest}:first`
          loadingGroupsRef.current = groupsRequestKey
          setGroups((current) => ({
            ...current,
            nextCursor: undefined,
            isLoading: true,
            error: undefined,
            failedCursor: undefined
          }))
          void readPageRange(
            (cursor) =>
              requestLimiterRef.current(() =>
                generation === generationRef.current && groupsRequest === groupsRequestRef.current
                  ? window.api.projectFiles.listArtifactGroups({
                      projectId,
                      ...withProjectFilesSearch(filenameContains, excludedSessionIds),
                      cursor,
                      limit: GROUP_PAGE_SIZE
                    })
                  : Promise.reject(new Error('Stale project files request.'))
              ),
            pagesRef.current.groups.items.length
          )
            .then((page) => {
              if (
                generation !== generationRef.current ||
                groupsRequest !== groupsRequestRef.current
              ) {
                return
              }
              setGroups({
                ...page,
                isLoading: false,
                isLoaded: true,
                failedCursor: undefined
              })
            })
            .catch((error: unknown) => {
              if (
                generation !== generationRef.current ||
                groupsRequest !== groupsRequestRef.current
              ) {
                return
              }
              setGroups((current) => ({
                ...current,
                isLoading: false,
                isLoaded: true,
                error: projectFilesError(error),
                failedCursor: undefined
              }))
            })
            .finally(() => {
              if (loadingGroupsRef.current === groupsRequestKey) {
                loadingGroupsRef.current = undefined
              }
            })
        }

        const sessionIds = refreshAll
          ? [
              ...new Set([
                ...Object.keys(pagesRef.current.artifactsBySession),
                // Requests register synchronously, before React commits their loading pages.
                ...loadingArtifactsRef.current.keys(),
                ...(scopeSessionId ? [scopeSessionId] : [])
              ])
            ]
          : [event.sessionId!]
        for (const sessionId of sessionIds) {
          if (
            scopeKind === 'uploads' ||
            scopeKind === 'artifactGroups' ||
            (scopeKind === 'sessionArtifacts' && scopeSessionId !== sessionId)
          ) {
            continue
          }
          // Session files refresh independently from the group list. Their response never edits group
          // ordering; only listArtifactGroups owns groupSortAtMs ordering and its continuation cursor.
          const artifactRequest = (artifactRequestVersionsRef.current.get(sessionId) ?? 0) + 1
          artifactRequestVersionsRef.current.set(sessionId, artifactRequest)
          const requestKey = `${generation}:${artifactRequest}:first`
          loadingArtifactsRef.current.set(sessionId, requestKey)
          setArtifactsBySession((current) => ({
            ...current,
            [sessionId]: {
              ...(current[sessionId] ?? emptyPage()),
              nextCursor: undefined,
              isLoading: true,
              error: undefined,
              failedCursor: undefined
            }
          }))
          void readPageRange(
            (cursor) =>
              requestLimiterRef.current(() =>
                generation === generationRef.current &&
                artifactRequest === artifactRequestVersionsRef.current.get(sessionId)
                  ? window.api.projectFiles.listFiles({
                      projectId,
                      collection: { kind: 'sessionArtifacts', sessionId },
                      ...withProjectFilesSearch(filenameContains, excludedSessionIds),
                      cursor,
                      limit: FILE_PAGE_SIZE
                    })
                  : Promise.reject(new Error('Stale project files request.'))
              ),
            pagesRef.current.artifactsBySession[sessionId]?.items.length ?? 0
          )
            .then((page) => {
              if (
                generation !== generationRef.current ||
                artifactRequest !== artifactRequestVersionsRef.current.get(sessionId)
              ) {
                return
              }
              setArtifactsBySession((current) => ({
                ...current,
                [sessionId]: {
                  ...page,
                  isLoading: false,
                  isLoaded: true,
                  failedCursor: undefined
                }
              }))
            })
            .catch((error: unknown) => {
              if (
                generation !== generationRef.current ||
                artifactRequest !== artifactRequestVersionsRef.current.get(sessionId)
              ) {
                return
              }
              setArtifactsBySession((current) => ({
                ...current,
                [sessionId]: {
                  ...(current[sessionId] ?? emptyPage()),
                  isLoading: false,
                  isLoaded: true,
                  error: projectFilesError(error)
                }
              }))
            })
            .finally(() => {
              if (loadingArtifactsRef.current.get(sessionId) === requestKey) {
                loadingArtifactsRef.current.delete(sessionId)
              }
            })
        }
      }
    },
    [
      excludedSessionIds,
      filenameContains,
      onChanged,
      projectId,
      reloadOverview,
      scopeKind,
      scopeSessionId
    ]
  )

  useEffect(() => {
    if (!projectId) return
    return window.api.projectFiles.onChanged(handleIndexChanged)
  }, [handleIndexChanged, projectId])

  const repairIndex = useCallback(async (): Promise<void> => {
    if (!projectId || isRepairing) return

    setRepairState({ projectId, isRepairing: true })
    try {
      await window.api.projectFiles.repairIndex({ projectId })
    } catch (error) {
      setRepairState({ projectId, isRepairing: false, error: projectFilesError(error) })
    } finally {
      setRepairState((current) =>
        current.projectId === projectId ? { ...current, isRepairing: false } : current
      )
    }
  }, [isRepairing, projectId])

  const loadMoreUploads = useCallback(async (): Promise<void> => {
    if (
      !projectId ||
      uploads.isLoading ||
      (uploads.isLoaded && !uploads.nextCursor && !uploads.error)
    ) {
      return
    }

    const generation = generationRef.current
    const uploadsRequest = uploadsRequestRef.current
    // Retry the cursor that failed; otherwise advance from the last committed page.
    const cursor = uploads.error ? uploads.failedCursor : uploads.nextCursor
    const requestKey = `${generation}:${cursor ?? 'first'}`
    if (loadingUploadsRef.current) return
    loadingUploadsRef.current = requestKey
    setUploads((page) => ({ ...page, isLoading: true, error: undefined }))

    try {
      const page = await readPageRange(
        (nextCursor) =>
          requestLimiterRef.current(() =>
            generation === generationRef.current && uploadsRequest === uploadsRequestRef.current
              ? window.api.projectFiles.listFiles({
                  projectId,
                  collection: { kind: 'uploads' },
                  ...withProjectFilesSearch(filenameContains, excludedSessionIds),
                  cursor: nextCursor,
                  limit: FILE_PAGE_SIZE
                })
              : Promise.reject(new Error('Stale project files request.'))
          ),
        cursor ? 0 : uploads.items.length,
        cursor
      )
      if (generation !== generationRef.current || uploadsRequest !== uploadsRequestRef.current) {
        return
      }
      setUploads((current) => ({
        ...page,
        items: cursor ? appendUnique(current.items, page.items, (item) => item.id) : page.items,
        isLoading: false,
        isLoaded: true,
        error: undefined,
        failedCursor: undefined
      }))
    } catch (error) {
      if (generation !== generationRef.current || uploadsRequest !== uploadsRequestRef.current) {
        return
      }
      setUploads((page) => ({
        ...page,
        isLoading: false,
        error: projectFilesError(error),
        failedCursor: cursor
      }))
    } finally {
      if (loadingUploadsRef.current === requestKey) loadingUploadsRef.current = undefined
    }
  }, [excludedSessionIds, filenameContains, projectId, uploads])

  const loadMoreGroups = useCallback(async (): Promise<void> => {
    if (
      !projectId ||
      groups.isLoading ||
      (groups.isLoaded && !groups.nextCursor && !groups.error)
    ) {
      return
    }

    const generation = generationRef.current
    const groupsRequest = groupsRequestRef.current
    const cursor = groups.error ? groups.failedCursor : groups.nextCursor
    const requestKey = `${generation}:${cursor ?? 'first'}`
    if (loadingGroupsRef.current) return
    loadingGroupsRef.current = requestKey
    setGroups((page) => ({ ...page, isLoading: true, error: undefined }))

    try {
      const page = await readPageRange(
        (nextCursor) =>
          requestLimiterRef.current(() =>
            generation === generationRef.current && groupsRequest === groupsRequestRef.current
              ? window.api.projectFiles.listArtifactGroups({
                  projectId,
                  ...withProjectFilesSearch(filenameContains, excludedSessionIds),
                  cursor: nextCursor,
                  limit: GROUP_PAGE_SIZE
                })
              : Promise.reject(new Error('Stale project files request.'))
          ),
        cursor ? 0 : groups.items.length,
        cursor
      )
      if (generation !== generationRef.current || groupsRequest !== groupsRequestRef.current) return
      setGroups((current) => ({
        ...page,
        // A first-page retry is authoritative and must remove stale groups. Continuation pages append
        // by stable session identity so repeated responses cannot duplicate headers.
        items: cursor
          ? appendUnique(current.items, page.items, (item) => item.sessionId)
          : page.items,
        isLoading: false,
        isLoaded: true,
        error: undefined,
        failedCursor: undefined
      }))
    } catch (error) {
      if (generation !== generationRef.current || groupsRequest !== groupsRequestRef.current) return
      setGroups((page) => ({
        ...page,
        isLoading: false,
        error: projectFilesError(error),
        failedCursor: cursor
      }))
    } finally {
      if (loadingGroupsRef.current === requestKey) loadingGroupsRef.current = undefined
    }
  }, [excludedSessionIds, filenameContains, groups, projectId])

  const loadMoreArtifacts = useCallback(
    async (sessionId: string): Promise<void> => {
      if (!projectId || loadingArtifactsRef.current.has(sessionId)) return

      const currentPage = artifactsBySession[sessionId]
      if (currentPage?.isLoaded && !currentPage.nextCursor && !currentPage.error) return

      const generation = generationRef.current
      const artifactRequest = artifactRequestVersionsRef.current.get(sessionId) ?? 0
      // Each session retries and advances independently, so one failed group never blocks another.
      const cursor = currentPage?.error ? currentPage.failedCursor : currentPage?.nextCursor
      const requestKey = `${generation}:${artifactRequest}:${cursor ?? 'first'}`
      loadingArtifactsRef.current.set(sessionId, requestKey)
      setArtifactsBySession((current) => ({
        ...current,
        [sessionId]: {
          ...(current[sessionId] ?? emptyPage()),
          isLoading: true,
          error: undefined
        }
      }))

      try {
        const page = await readPageRange(
          (nextCursor) =>
            requestLimiterRef.current(() =>
              generation === generationRef.current &&
              artifactRequest === (artifactRequestVersionsRef.current.get(sessionId) ?? 0)
                ? window.api.projectFiles.listFiles({
                    projectId,
                    collection: { kind: 'sessionArtifacts', sessionId },
                    ...withProjectFilesSearch(filenameContains, excludedSessionIds),
                    cursor: nextCursor,
                    limit: FILE_PAGE_SIZE
                  })
                : Promise.reject(new Error('Stale project files request.'))
            ),
          cursor ? 0 : (currentPage?.items.length ?? 0),
          cursor
        )
        if (
          generation !== generationRef.current ||
          artifactRequest !== (artifactRequestVersionsRef.current.get(sessionId) ?? 0)
        ) {
          return
        }
        setArtifactsBySession((current) => ({
          ...current,
          [sessionId]: {
            ...page,
            items: cursor
              ? appendUnique(current[sessionId]?.items ?? [], page.items, (item) => item.id)
              : page.items,
            isLoading: false,
            isLoaded: true,
            error: undefined,
            failedCursor: undefined
          }
        }))
      } catch (error) {
        if (
          generation !== generationRef.current ||
          artifactRequest !== (artifactRequestVersionsRef.current.get(sessionId) ?? 0)
        ) {
          return
        }
        setArtifactsBySession((current) => ({
          ...current,
          [sessionId]: {
            ...(current[sessionId] ?? emptyPage()),
            isLoading: false,
            isLoaded: true,
            error: projectFilesError(error),
            failedCursor: cursor
          }
        }))
      } finally {
        if (loadingArtifactsRef.current.get(sessionId) === requestKey) {
          loadingArtifactsRef.current.delete(sessionId)
        }
      }
    },
    [artifactsBySession, excludedSessionIds, filenameContains, projectId]
  )

  return {
    overview,
    overviewError,
    isOverviewLoaded,
    isRepairing,
    repairError,
    uploads,
    groups,
    artifactsBySession,
    loadMoreUploads,
    loadMoreGroups,
    loadMoreArtifacts,
    repairIndex,
    reloadOverview
  }
}

export { FILE_PAGE_SIZE, GROUP_PAGE_SIZE, useProjectFilesIndex }
export type { PageState, ProjectFilesError, ProjectFilesIndexScope, ProjectFilesIndexState }
