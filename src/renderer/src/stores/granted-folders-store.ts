// Renderer-side cache of the folders the user granted the app access to ("Grant folder access").
// The main-process SQLite table is authoritative; every mutation channel returns the full updated
// list. A refresh that started before a successful mutation cannot replace that newer list. `loaded`
// distinguishes "never fetched" from "fetched, user granted nothing" so surfaces don't flash an
// empty state on first paint.
import { create } from 'zustand'

import {
  FOLDER_ACCESS_CHANGED,
  sameLocalDirectory,
  type FolderGrantSnapshot,
  type GrantedLocalRoot,
  type GrantedLocalRootAccess
} from '../../../shared/local-fs'

export const FOLDER_ACCESS_UNKNOWN = 'FOLDER_ACCESS_UNKNOWN'
export { FOLDER_ACCESS_CHANGED }

const channel =
  typeof window !== 'undefined' && window.BroadcastChannel
    ? new window.BroadcastChannel('open-science-folder-access')
    : undefined

const snapshot = ({ id, path, access }: FolderGrantSnapshot): FolderGrantSnapshot => ({
  id,
  path,
  access
})

type GrantedFoldersStoreData = {
  roots: GrantedLocalRoot[]
  loaded: boolean
}

type GrantedFoldersStore = GrantedFoldersStoreData & {
  refresh: () => Promise<GrantedLocalRoot[]>
  grant: (
    path: string,
    access: GrantedLocalRootAccess,
    expected?: FolderGrantSnapshot | null,
    createDirectory?: boolean
  ) => Promise<GrantedLocalRoot[]>
  setAccess: (
    id: string,
    access: GrantedLocalRootAccess,
    expected?: FolderGrantSnapshot
  ) => Promise<GrantedLocalRoot[]>
  remove: (id: string, expected?: FolderGrantSnapshot) => Promise<GrantedLocalRoot[]>
}

// Fresh transient state for the app and isolated tests.
export const createInitialGrantedFoldersState = (): GrantedFoldersStoreData => ({
  roots: [],
  loaded: false
})

export const useGrantedFoldersStore = create<GrantedFoldersStore>((set, get) => {
  let mutationRevision = 0
  let refreshSequence = 0
  let mutationQueue: Promise<void> = Promise.resolve()
  let restrictionRefresh: ReturnType<typeof setTimeout> | undefined
  let refreshDelay = 1000

  const scheduleRefresh = (roots: GrantedLocalRoot[]): void => {
    clearTimeout(restrictionRefresh)
    if (roots.some((root) => root.writeRestriction?.pending)) {
      restrictionRefresh = setTimeout(invalidate, refreshDelay)
    }
  }

  // Only invalidate. Each window reads its own profile and waits for any in-flight reply first.
  const invalidate = (): void => {
    if (!get().loaded && refreshSequence === 0) return
    clearTimeout(restrictionRefresh)
    refreshSequence += 1
    void mutationQueue.then(() => get().refresh()).catch(() => undefined)
  }
  channel?.addEventListener('message', invalidate)
  if (typeof window !== 'undefined') window.addEventListener('focus', invalidate)

  const apply = (roots: GrantedLocalRoot[]): GrantedLocalRoot[] => {
    refreshDelay = 1000
    scheduleRefresh(roots)
    set({ roots, loaded: true })
    return roots
  }

  const notifyMutation = (): void => {
    mutationRevision += 1
    channel?.postMessage('refresh')
  }

  const applyMutation = (roots: GrantedLocalRoot[]): GrantedLocalRoot[] => {
    notifyMutation()
    return apply(roots)
  }

  // Full-list responses must publish in submission order within this renderer.
  const mutate = (
    operation: () => Promise<GrantedLocalRoot[]>,
    path: string | undefined,
    expected: FolderGrantSnapshot | null | undefined,
    access?: GrantedLocalRootAccess
  ): Promise<GrantedLocalRoot[]> => {
    const result = mutationQueue.then(async () => {
      try {
        return applyMutation(await operation())
      } catch (error) {
        if (!path || expected === undefined) throw error
        // A lost response is ambiguous. Read back before offering to repeat the write.
        const roots = await window.api.localFs.listGrantedRoots().catch(() => {
          // The write may have committed. Discard earlier reads and let peers check independently.
          notifyMutation()
          throw new Error(FOLDER_ACCESS_UNKNOWN)
        })
        const current = roots.find((root) =>
          sameLocalDirectory(root.path, path, window.api.platform)
        )
        if (
          (!access && !current) ||
          (access && current?.access === access && (!expected || expected.id === current.id))
        )
          return applyMutation(roots)
        mutationRevision += 1
        apply(roots)
        if (
          current?.id !== expected?.id ||
          current?.access !== expected?.access ||
          String(error).includes(FOLDER_ACCESS_CHANGED)
        )
          throw new Error(FOLDER_ACCESS_CHANGED)
        throw error
      }
    })
    mutationQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  return {
    ...createInitialGrantedFoldersState(),

    refresh: async () => {
      const sequence = ++refreshSequence
      const startedAtRevision = mutationRevision
      const current = (): boolean =>
        sequence === refreshSequence && startedAtRevision === mutationRevision
      try {
        const roots = await window.api.localFs.listGrantedRoots()
        return current() ? apply(roots) : get().roots
      } catch (error) {
        if (current()) {
          refreshDelay = Math.min(refreshDelay * 2, 30000)
          scheduleRefresh(get().roots)
        }
        throw error
      }
    },

    grant: (path, access, expected, createDirectory) =>
      mutate(
        () =>
          window.api.localFs.grantRoot({
            path,
            access,
            ...(expected !== undefined ? { expected: expected ? snapshot(expected) : null } : {}),
            ...(createDirectory ? { createDirectory: true } : {})
          }),
        path,
        expected,
        access
      ),

    setAccess: (id, access, expected) =>
      mutate(
        () =>
          window.api.localFs.setGrantedRootAccess({
            id,
            access,
            expected: expected && snapshot(expected)
          }),
        expected?.path,
        expected,
        access
      ),

    remove: (id, expected) =>
      mutate(
        () =>
          window.api.localFs.removeGrantedRoot({ id, expected: expected && snapshot(expected) }),
        expected?.path,
        expected
      )
  }
})
