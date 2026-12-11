import { create } from 'zustand'
import { compareSemver } from '@aipoch/specialists'
import {
  MARKETPLACE_DOCUMENT_INTEGRITY_CODE,
  type MarketplaceSnapshot
} from '../../../shared/specialist-marketplace'

// Marketplace snapshot outlives the settings view that loaded it: re-entering the Marketplace tab
// renders the last snapshot immediately and refreshes in the background, instead of showing a
// full-screen loader for data the app already has. The refresh state lives here too, so the
// "Refreshing… · Showing data from <time>" status line renders the same across view entries.

type MarketplaceStoreData = {
  snapshot: MarketplaceSnapshot | undefined
  isRefreshing: boolean
  // A flag, not a translated string: the view renders the message with i18next so it follows the
  // interface language at render time instead of freezing the locale that was active on failure.
  lastRefreshFailed: boolean
  integrityFailed: boolean
}

type MarketplaceStoreActions = {
  refresh: (options?: { forceRefresh?: boolean }) => Promise<void>
  recordInstallation: (sourceId: string, specialistId: string, version: string) => void
}

type MarketplaceStore = MarketplaceStoreData & MarketplaceStoreActions

let latestRefreshRequest = 0
let pendingInstallReceipts: Map<string, string> | undefined
const receiptKey = (sourceId: string, specialistId: string): string =>
  JSON.stringify([sourceId, specialistId])

export const useMarketplaceStore = create<MarketplaceStore>((set) => ({
  snapshot: undefined,
  isRefreshing: false,
  lastRefreshFailed: false,
  integrityFailed: false,

  recordInstallation: (sourceId, specialistId, version) => {
    // Overlay receipts on in-flight responses without discarding their newer catalog metadata.
    pendingInstallReceipts?.set(receiptKey(sourceId, specialistId), version)
    set((state) => ({
      snapshot: state.snapshot
        ? {
            ...state.snapshot,
            specialists: state.snapshot.specialists.map((item) =>
              item.sourceId === sourceId && item.id === specialistId
                ? {
                    ...item,
                    installedVersion: version,
                    updateAvailable: compareSemver(item.version, version) === 1
                  }
                : item
            )
          }
        : undefined
    }))
  },

  refresh: async (options) => {
    // Defensive: keep the view inert if a host surface omits this capability.
    if (typeof window.api?.specialist?.listMarketplace !== 'function') {
      latestRefreshRequest += 1
      set({ isRefreshing: false, lastRefreshFailed: true, integrityFailed: false })
      return
    }
    const receipts = new Map<string, string>()
    pendingInstallReceipts = receipts
    const requestId = ++latestRefreshRequest
    set({ isRefreshing: true, lastRefreshFailed: false })
    try {
      // Explicit undefined becomes null in the Web RPC argument array.
      const snapshot = options?.forceRefresh
        ? await window.api.specialist.listMarketplace({ forceRefresh: true })
        : await window.api.specialist.listMarketplace()
      if (requestId !== latestRefreshRequest) return
      set({
        snapshot: {
          ...snapshot,
          specialists: snapshot.specialists.map((item) => {
            const version = receipts.get(receiptKey(item.sourceId, item.id))
            return version
              ? {
                  ...item,
                  installedVersion: version,
                  updateAvailable: compareSemver(item.version, version) === 1
                }
              : item
          })
        },
        isRefreshing: false,
        lastRefreshFailed: false,
        integrityFailed: false
      })
    } catch (error) {
      if (requestId !== latestRefreshRequest) return
      // Keep any existing snapshot: stale content stays on screen and the view shows a
      // could-not-refresh notice instead of dropping the user back to an empty loader.
      set({
        isRefreshing: false,
        lastRefreshFailed: true,
        integrityFailed:
          error instanceof Error && error.message.includes(MARKETPLACE_DOCUMENT_INTEGRITY_CODE)
      })
    } finally {
      if (pendingInstallReceipts === receipts) pendingInstallReceipts = undefined
    }
  }
}))

// Exposed for tests: the store is module-level state, so each case pins it back to pristine data.
export const resetMarketplaceStoreForTests = (): void => {
  latestRefreshRequest += 1
  pendingInstallReceipts = undefined
  useMarketplaceStore.setState({
    snapshot: undefined,
    isRefreshing: false,
    lastRefreshFailed: false,
    integrityFailed: false
  })
}
