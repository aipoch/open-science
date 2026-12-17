import { useCallback, useSyncExternalStore } from 'react'
import {
  filterInactivePackageIntroduction,
  type PackageAttachmentGroup
} from '../../../../shared/package-attachment'

type Result = { groups: PackageAttachmentGroup[]; error?: string; awaitingImport?: boolean }
type ProjectQuery = {
  refresh: () => void
  getSnapshot: () => Result
  subscribe: (listener: () => void, afterImport?: boolean) => () => void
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
    getSnapshot: () => result,
    subscribe(listener, afterImport = false) {
      if (afterImport) {
        // A list already in flight may predate the import. Keep existing readers
        // mounted, but do not let that response settle the new guide.
        result = { groups: result.groups, awaitingImport: true }
        for (const notify of listeners) notify()
      }
      listeners.add(listener)
      const first = !detach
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
      }
      if (first || afterImport) refresh()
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

function projectQuery(projectId: string): ProjectQuery {
  let query = projectQueries.get(projectId)
  if (!query) {
    query = createProjectQuery(projectId)
    projectQueries.set(projectId, query)
  }
  return query
}

// Join the same fresh list as the composer before creating a preview tab.
// A rejected request still needs the guide's retry surface.
export function afterImportAttachments(projectId: string, ready: (result: Result) => void): void {
  const query = projectQuery(projectId)
  const unsubscribe = query.subscribe(() => {
    const result = query.getSnapshot()
    if (result.awaitingImport) return
    unsubscribe()
    ready(result)
  }, true)
}

export function usePackageAttachments(
  projectId?: string,
  active = true
): Result & { refresh: () => void; pending: boolean } {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!projectId) return () => {}
      const query = projectQuery(projectId)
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
