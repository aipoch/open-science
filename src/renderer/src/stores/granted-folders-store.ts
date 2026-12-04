// Renderer-side cache of the folders the user granted the app access to ("Grant folder access").
// The main-process SQLite table is authoritative; every mutation channel returns the full updated
// list. A refresh that started before a successful mutation cannot replace that newer list. `loaded`
// distinguishes "never fetched" from "fetched, user granted nothing" so surfaces don't flash an
// empty state on first paint.
import { create } from 'zustand'
import { getActiveProjectId, subscribeActiveProject } from './active-project-scope'
import type { GrantedLocalRoot, GrantedLocalRootAccess } from '../../../shared/local-fs'

type GrantedFoldersStoreData = {
  roots: GrantedLocalRoot[]
  loaded: boolean
}

type GrantedFoldersStore = GrantedFoldersStoreData & {
  refresh: () => Promise<GrantedLocalRoot[]>
  grant: (path: string, access: GrantedLocalRootAccess) => Promise<GrantedLocalRoot[]>
  setAccess: (id: string, access: GrantedLocalRootAccess) => Promise<GrantedLocalRoot[]>
  remove: (id: string) => Promise<GrantedLocalRoot[]>
}

// Fresh transient state for the app and isolated tests.
export const createInitialGrantedFoldersState = (): GrantedFoldersStoreData => ({
  roots: [],
  loaded: false
})

export const useGrantedFoldersStore = create<GrantedFoldersStore>((set, get) => {
  let projectRevision = 0
  let mutationRevision = 0
  let refreshSequence = 0
  let mutationQueue: Promise<void> = Promise.resolve()

  let navigationSubscribed = false
  const ensureProjectSubscription = (): void => {
    if (navigationSubscribed) return
    subscribeActiveProject(() => {
      projectRevision += 1
      set(createInitialGrantedFoldersState())
    })
    navigationSubscribed = true
  }

  const projectId = (): string => {
    ensureProjectSubscription()
    const id = getActiveProjectId()
    if (!id) throw new Error('Project ID is required.')
    return id
  }

  const apply = (roots: GrantedLocalRoot[]): GrantedLocalRoot[] => {
    set({ roots, loaded: true })
    return roots
  }

  const applyMutation = (roots: GrantedLocalRoot[]): GrantedLocalRoot[] => {
    mutationRevision += 1
    return apply(roots)
  }

  // Full-list responses must publish in submission order within this renderer.
  const mutate = (operation: () => Promise<GrantedLocalRoot[]>): Promise<GrantedLocalRoot[]> => {
    const revision = projectRevision
    const result = mutationQueue
      .then(operation)
      .then((roots) => (revision === projectRevision ? applyMutation(roots) : []))
    mutationQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  return {
    ...createInitialGrantedFoldersState(),

    refresh: async () => {
      const revision = projectRevision
      const sequence = ++refreshSequence
      const startedAtRevision = mutationRevision
      const roots = await window.api.localFs.listGrantedRoots(projectId())
      if (revision !== projectRevision) return []
      return sequence === refreshSequence && startedAtRevision === mutationRevision
        ? apply(roots)
        : get().roots
    },

    // Rejections carry a user-presentable message from main; callers surface them and the store
    // keeps the previous list.
    grant: (path, access) => {
      const request = { projectId: projectId(), path, access }
      return mutate(() => window.api.localFs.grantRoot(request))
    },

    setAccess: (id, access) => {
      const request = { projectId: projectId(), id, access }
      return mutate(() => window.api.localFs.setGrantedRootAccess(request))
    },

    remove: (id) => {
      const request = { projectId: projectId(), id }
      return mutate(() => window.api.localFs.removeGrantedRoot(request))
    }
  }
})
