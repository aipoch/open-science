import {
  createContext,
  useCallback,
  useContext,
  useState,
  type Dispatch,
  type SetStateAction
} from 'react'
import { createStore, useStore, type StoreApi } from 'zustand'
import {
  readComposerDraftSettings,
  removeComposerDraftSettings,
  writeComposerDraftSettings,
  type DraftSettings
} from './composer-draft-storage'

const createDraftSettings = (initial?: DraftSettings): StoreApi<DraftSettings> =>
  createStore<DraftSettings>(
    () => initial ?? { autoReview: false, enabledHosts: [], selectedHosts: [] }
  )
export function createTabDraftSettings(
  projectId: string,
  key: string
): { store: StoreApi<DraftSettings>; dispose: () => void } {
  const store = createDraftSettings(readComposerDraftSettings(projectId, key))
  const unsubscribe = store.subscribe((settings) =>
    writeComposerDraftSettings(projectId, key, settings)
  )
  return {
    store,
    dispose: () => {
      unsubscribe()
      removeComposerDraftSettings(projectId, key)
    }
  }
}
export type DraftSettingsStore = ReturnType<typeof createTabDraftSettings>
export const DraftSettingsContext = createContext<StoreApi<DraftSettings> | undefined>(undefined)
export function useDraftSetting<K extends keyof DraftSettings>(
  key: K
): readonly [DraftSettings[K], Dispatch<SetStateAction<DraftSettings[K]>>] {
  const shared = useContext(DraftSettingsContext)
  const [local] = useState(createDraftSettings)
  const store = shared ?? local
  const value = useStore(store, (state) => state[key])
  const set = useCallback(
    (update: SetStateAction<DraftSettings[K]>) => {
      store.setState((state) => ({
        ...state,
        [key]: typeof update === 'function' ? update(state[key]) : update
      }))
    },
    [key, store]
  )
  return [value, set] as const
}
