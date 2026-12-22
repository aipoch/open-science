import { useCallback, useSyncExternalStore } from 'react'
import {
  filterInactivePackageIntroduction,
  type PackageAttachmentGroup
} from '../../../../shared/package-attachment'

type Result = { groups: PackageAttachmentGroup[]; error?: string; awaitingImport?: boolean }
type ProjectQuery = {
  invalidateImport: () => void
  refresh: () => void
  getSnapshot: () => Result
  subscribe: (listener: () => void) => () => void
}
const EMPTY_RESULT: Result = { groups: [] }
const projectQueries = new Map<string, ProjectQuery>()

function createProjectQuery(projectId: string): ProjectQuery {
  let result = EMPTY_RESULT
  let loading = false
  let invalidated = false
  let detach: (() => void) | undefined
  const listeners = new Set<() => void>()
  const refresh = (): void => {
    const api = window.api?.packageAttachments
    if (!api || !listeners.size) return
    if (loading) {
      invalidated = true
      return
    }
    loading = true
    void api
      .list({ projectId })
      .then(
        (groups) => ({
          groups: groups.map((group) => ({
            ...group,
            index: filterInactivePackageIntroduction(group.index)
          }))
        }),
        (error) => ({ groups: result.groups, error: String(error) })
      )
      .then((next) => {
        loading = false
        if (!listeners.size) return
        if (invalidated) {
          invalidated = false
          refresh()
          return
        }
        result = next
        for (const listener of listeners) listener()
      })
  }
  return {
    refresh,
    invalidateImport() {
      // A list already in flight may predate the import. Keep existing readers
      // mounted, but do not let that response settle the new guide.
      result = { groups: result.groups, awaitingImport: true }
      refresh()
      for (const listener of listeners) listener()
    },
    getSnapshot: () => result,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      if (!detach) {
        window.addEventListener('focus', refresh)
        const unsubscribeFiles = window.api?.projectFiles?.onChanged?.((event) => {
          if (event.projectId === projectId) refresh()
        })
        const unsubscribeCatalog = window.api?.sessions?.onCatalogChanged?.(refresh)
        detach = () => {
          window.removeEventListener('focus', refresh)
          unsubscribeFiles?.()
          unsubscribeCatalog?.()
        }
        refresh()
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          // StrictMode and adjacent surfaces can replace a subscriber in the same commit.
          queueMicrotask(() => {
            if (listeners.size || !detach) return
            detach()
            detach = undefined
            projectQueries.delete(projectId)
          })
        }
      }
    }
  }
}

export function importedAttachmentGroup(
  groups: PackageAttachmentGroup[],
  projectId: string,
  sessionId: string
): PackageAttachmentGroup | undefined {
  return groups.find(
    (g) => g.readOnly && g.index.sessionId === sessionId && g.index.projectId === projectId
  )
}

// A receipt can outlive its guide tab. Only a settled lookup can confirm an inline import.
export function hasImportedAttachments(projectId: string, sessionId: string): boolean | undefined {
  const result = projectQueries.get(projectId)?.getSnapshot()
  if (!result || result === EMPTY_RESULT || result.awaitingImport || result.error) return undefined
  return Boolean(importedAttachmentGroup(result.groups, projectId, sessionId))
}

export function invalidateImportedAttachments(projectId: string): void {
  projectQueries.get(projectId)?.invalidateImport()
}

export function usePackageAttachments(
  projectId?: string,
  active = true
): Result & { refresh: () => void; pending: boolean } {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!projectId) return () => {}
      let query = projectQueries.get(projectId)
      if (!query) {
        query = createProjectQuery(projectId)
        projectQueries.set(projectId, query)
      }
      // Retain the query across tab switches. Recheck its snapshot on activation
      // instead of rendering hidden file trees on every catalog update.
      return query.subscribe(active ? listener : () => {})
    },
    [projectId, active]
  )
  const getSnapshot = useCallback(
    () =>
      projectId ? (projectQueries.get(projectId)?.getSnapshot() ?? EMPTY_RESULT) : EMPTY_RESULT,
    [projectId]
  )
  const refresh = useCallback(() => {
    if (projectId) projectQueries.get(projectId)?.refresh()
  }, [projectId])
  const result = useSyncExternalStore(subscribe, getSnapshot)
  return { ...result, refresh, pending: Boolean(projectId && result === EMPTY_RESULT) }
}
