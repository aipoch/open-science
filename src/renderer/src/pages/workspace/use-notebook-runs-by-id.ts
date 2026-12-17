import { useCallback, useEffect, useRef, useState } from 'react'

import { isRemoteWebSurface } from '../../lib/session-package-capabilities'
import {
  NOTEBOOK_STATE_TARGET_RUN_LIMIT,
  type NotebookRunRecord,
  type NotebookSessionReference
} from '../../../../shared/notebook'
import { resolveProjectId } from '../../../../shared/project-scope'

type NotebookRunSnapshot = {
  scopeKey?: string
  recentRunIds: ReadonlySet<string>
  retries: ReadonlyMap<string, () => void>
  runsById: ReadonlyMap<string, NotebookRunRecord>
  hydratingRunIds: ReadonlySet<string>
  hydrationRequestKey?: string
}

type NotebookRunResult = Omit<
  NotebookRunSnapshot,
  'recentRunIds' | 'hydratingRunIds' | 'hydrationRequestKey'
> & {
  isHydratingRequestedRuns: boolean
}

const EMPTY_RUN_IDS: ReadonlySet<string> = new Set()
const EMPTY_RUNS_BY_ID: ReadonlyMap<string, NotebookRunRecord> = new Map()
const EMPTY_RETRIES: ReadonlyMap<string, () => void> = new Map()
const MAX_HISTORICAL_RUN_CACHE = 20

const isInFlightRunStatus = (status: NotebookRunRecord['status']): boolean =>
  status === 'queued' || status === 'running'

type NotebookRunCache = {
  scopeKey?: string
  recentRunsById: Map<string, NotebookRunRecord>
  historicalRunsById: Map<string, NotebookRunRecord>
  failedRunIds: Set<string>
  protectedRunIds: ReadonlySet<string>
  hydratingRunIds: Set<string>
  hydrationRequestKey?: string
}

const needsHistoricalHydration = (cache: NotebookRunCache, runId: string): boolean => {
  if (cache.recentRunsById.has(runId)) return false
  const historical = cache.historicalRunsById.get(runId)
  return !historical || isInFlightRunStatus(historical.status)
}

const trimHistoricalRuns = (
  cache: NotebookRunCache,
  protectedRunIds: ReadonlySet<string>
): void => {
  for (const runId of cache.historicalRunsById.keys()) {
    if (cache.historicalRunsById.size <= MAX_HISTORICAL_RUN_CACHE) break
    if (!protectedRunIds.has(runId)) cache.historicalRunsById.delete(runId)
  }
}

// Completed receipts identify their own runs. Live and older activities also need the recent
// window for invocation correlation. Both paths keep captured image bytes outside this cache.
const useNotebookRunsById = (
  reference: NotebookSessionReference | undefined,
  referencedRunIds: readonly string[] = [],
  loadRecentRuns = true
): NotebookRunResult => {
  const [snapshot, setSnapshot] = useState<NotebookRunSnapshot>({
    recentRunIds: EMPTY_RUN_IDS,
    retries: EMPTY_RETRIES,
    runsById: EMPTY_RUNS_BY_ID,
    hydratingRunIds: EMPTY_RUN_IDS
  })
  const [historicalRevision, setHistoricalRevision] = useState(0)
  const sessionId = reference?.sessionId
  const projectId = reference ? resolveProjectId(reference) : undefined
  const workspaceCwd = reference?.workspaceCwd
  const scopeKey =
    sessionId && projectId && workspaceCwd !== undefined
      ? JSON.stringify([projectId, sessionId, workspaceCwd])
      : undefined
  const referencedRunIdsKey = JSON.stringify([...new Set(referencedRunIds)].sort())
  const hydrationRequestKey = scopeKey
    ? `${scopeKey}|${historicalRevision}|${referencedRunIdsKey}`
    : undefined
  const cacheRef = useRef<NotebookRunCache>({
    recentRunsById: new Map(),
    historicalRunsById: new Map(),
    failedRunIds: new Set(),
    protectedRunIds: new Set(),
    hydratingRunIds: new Set()
  })

  const retry = useCallback(() => setHistoricalRevision((revision) => revision + 1), [])
  const publish = useCallback(
    (cache: NotebookRunCache): void => {
      if (cacheRef.current !== cache || !cache.scopeKey) return
      setSnapshot({
        scopeKey: cache.scopeKey,
        recentRunIds: new Set(cache.recentRunsById.keys()),
        retries: new Map([...cache.failedRunIds].map((id) => [id, retry])),
        runsById: new Map([...cache.historicalRunsById, ...cache.recentRunsById]),
        hydratingRunIds: new Set(cache.hydratingRunIds),
        hydrationRequestKey: cache.hydrationRequestKey
      })
    },
    [retry]
  )

  const loadRecentRunsRef = useRef(loadRecentRuns)
  const loadRef = useRef<(() => Promise<void>) | undefined>(undefined)

  useEffect(() => {
    if (!sessionId || !projectId || workspaceCwd === undefined) {
      loadRef.current = undefined
      cacheRef.current = {
        recentRunsById: new Map(),
        historicalRunsById: new Map(),
        failedRunIds: new Set(),
        protectedRunIds: new Set(),
        hydratingRunIds: new Set()
      }
      return undefined
    }

    const cache: NotebookRunCache = {
      scopeKey,
      recentRunsById: new Map(),
      historicalRunsById: new Map(),
      failedRunIds: new Set(),
      protectedRunIds: new Set(),
      hydratingRunIds: new Set()
    }
    cacheRef.current = cache
    let active = true
    let loading = false
    let reloadQueued = false
    let refreshHistorical = false
    const load = async (): Promise<void> => {
      if (!window.api?.notebook?.state) return
      if (loading) {
        reloadQueued = true
        return
      }
      loading = true
      do {
        reloadQueued = false
        try {
          const state = await window.api.notebook.state({
            sessionId,
            projectId,
            workspaceCwd,
            deferImages: true
          })

          if (!active) return
          const nextRecentRunsById = new Map(state.runs.map((run) => [run.runId, run]))
          for (const [runId, run] of cache.recentRunsById) {
            if (!nextRecentRunsById.has(runId) && cache.protectedRunIds.has(runId)) {
              cache.historicalRunsById.delete(runId)
              cache.historicalRunsById.set(runId, run)
            }
          }
          for (const runId of nextRecentRunsById.keys()) cache.historicalRunsById.delete(runId)
          cache.recentRunsById = nextRecentRunsById
          trimHistoricalRuns(cache, cache.protectedRunIds)
          publish(cache)
          if (refreshHistorical) {
            refreshHistorical = false
            setHistoricalRevision((revision) => revision + 1)
          }
        } catch (error) {
          if (!active) return
          console.warn('Notebook run preview hydration failed', error)
        }
      } while (active && reloadQueued)
      loading = false
    }
    loadRef.current = load

    const stopChanged =
      window.api?.notebook?.onChanged?.((event) => {
        // A background command can finish after its receipt collapsed. Refresh on live
        // run changes without eagerly loading historical outputs on conversation open.
        if (
          event.sessionId === sessionId &&
          (loadRecentRunsRef.current ||
            (!event.codeAppendOnly &&
              !event.codeWriteOnly &&
              !isRemoteWebSurface() &&
              Boolean(window.api?.localFs)))
        ) {
          refreshHistorical = true
          void load()
        }
      }) ?? (() => undefined)

    return () => {
      if (loadRef.current === load) loadRef.current = undefined
      active = false
      stopChanged()
    }
  }, [projectId, publish, scopeKey, sessionId, workspaceCwd])

  useEffect(() => {
    loadRecentRunsRef.current = loadRecentRuns
    if (loadRecentRuns) void loadRef.current?.()
  }, [loadRecentRuns, scopeKey])

  useEffect(() => {
    if (!sessionId || !projectId || workspaceCwd === undefined) return undefined
    const cache = cacheRef.current
    if (cache.scopeKey !== scopeKey) return undefined

    const requestedRunIds = JSON.parse(referencedRunIdsKey) as string[]
    const protectedRunIds = new Set(requestedRunIds)
    cache.failedRunIds.clear()
    cache.protectedRunIds = protectedRunIds
    trimHistoricalRuns(cache, protectedRunIds)
    publish(cache)
    const missingRunIds = requestedRunIds.filter((runId) => needsHistoricalHydration(cache, runId))
    cache.hydrationRequestKey = hydrationRequestKey
    cache.hydratingRunIds = new Set(missingRunIds)
    publish(cache)
    if (missingRunIds.length === 0) return undefined

    let active = true
    const hydrate = async (): Promise<void> => {
      if (!window.api?.notebook?.state) return
      for (
        let offset = 0;
        offset < missingRunIds.length;
        offset += NOTEBOOK_STATE_TARGET_RUN_LIMIT
      ) {
        const batch = missingRunIds.slice(offset, offset + NOTEBOOK_STATE_TARGET_RUN_LIMIT)
        try {
          const targetedState = await window.api.notebook.state({
            sessionId,
            projectId,
            workspaceCwd,
            deferImages: true,
            runIds: batch
          })
          if (!active || cacheRef.current !== cache) return
          const batchIds = new Set(batch)
          const found = new Set(targetedState.runs.map((run) => run.runId))
          for (const id of batch) {
            cache.hydratingRunIds.delete(id)
            if (!found.has(id)) cache.failedRunIds.add(id)
          }
          for (const run of targetedState.runs) {
            if (!batchIds.has(run.runId)) continue
            cache.historicalRunsById.delete(run.runId)
            cache.historicalRunsById.set(run.runId, run)
          }
          trimHistoricalRuns(cache, cache.protectedRunIds)
          publish(cache)
        } catch (error) {
          if (!active || cacheRef.current !== cache) return
          for (const id of batch) {
            cache.hydratingRunIds.delete(id)
            cache.failedRunIds.add(id)
          }
          publish(cache)
          console.warn('Notebook historical run hydration failed', error)
        }
      }
    }
    void hydrate()

    return () => {
      active = false
    }
  }, [
    historicalRevision,
    hydrationRequestKey,
    projectId,
    publish,
    referencedRunIdsKey,
    scopeKey,
    sessionId,
    workspaceCwd
  ])

  const activeSnapshot =
    snapshot.scopeKey === scopeKey
      ? snapshot
      : {
          recentRunIds: EMPTY_RUN_IDS,
          retries: EMPTY_RETRIES,
          runsById: EMPTY_RUNS_BY_ID,
          hydratingRunIds: EMPTY_RUN_IDS,
          hydrationRequestKey: undefined
        }
  const canHydrate = Boolean(scopeKey && typeof window.api?.notebook?.state === 'function')
  const isHydratingRequestedRuns =
    canHydrate &&
    (activeSnapshot.hydrationRequestKey !== hydrationRequestKey
      ? referencedRunIds.some((runId) => {
          const run = activeSnapshot.runsById.get(runId)
          if (!run) return !activeSnapshot.retries.has(runId)
          return !activeSnapshot.recentRunIds.has(runId) && isInFlightRunStatus(run.status)
        })
      : referencedRunIds.some((runId) => activeSnapshot.hydratingRunIds.has(runId)))

  return {
    scopeKey: activeSnapshot.scopeKey,
    retries: activeSnapshot.retries,
    runsById: activeSnapshot.runsById,
    isHydratingRequestedRuns
  }
}

export { useNotebookRunsById }
