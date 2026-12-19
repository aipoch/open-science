import { create } from 'zustand'

import {
  EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
  type TeamAnnouncementDetailResult,
  type TeamAnnouncementMarkReadResult,
  type TeamNotificationSnapshot
} from '../../../shared/team-notifications'

type TeamNotificationsStore = {
  snapshot: TeamNotificationSnapshot
  hydrated: boolean
  hydrate: () => Promise<void>
  refresh: () => Promise<void>
  loadMore: () => Promise<void>
  getDetail: (id: string, connectionKey: string) => Promise<TeamAnnouncementDetailResult>
  markRead: (id: string, connectionKey: string) => Promise<TeamAnnouncementMarkReadResult>
  ackSkillChanges: (keys: readonly string[], connectionKey: string) => Promise<void>
  listen: () => () => void
}

export const useTeamNotificationsStore = create<TeamNotificationsStore>((set) => {
  const applySnapshot = (incoming: TeamNotificationSnapshot): void => {
    set((current) => {
      if (incoming.revision < current.snapshot.revision) {
        return current.hydrated ? current : { hydrated: true }
      }
      return { snapshot: incoming, hydrated: true }
    })
  }

  return {
    snapshot: EMPTY_TEAM_NOTIFICATION_SNAPSHOT,
    hydrated: false,

    hydrate: async () => {
      const fn = window.api?.settings?.teamNotificationsGetSnapshot
      if (!fn) return
      try {
        const snapshot = await fn()
        applySnapshot(snapshot)
      } catch {
        // Keep current snapshot if host bridge is temporarily unavailable.
      }
    },

    refresh: async () => {
      const fn = window.api?.settings?.teamNotificationsRefresh
      if (!fn) return
      try {
        const snapshot = await fn()
        applySnapshot(snapshot)
      } catch {
        // Keep current snapshot on transport failure.
      }
    },

    loadMore: async () => {
      const fn = window.api?.settings?.teamNotificationsLoadMore
      if (!fn) return
      try {
        const snapshot = await fn()
        applySnapshot(snapshot)
      } catch {
        // Keep current snapshot on transport failure.
      }
    },

    getDetail: async (id, connectionKey) => {
      const fn = window.api?.settings?.teamNotificationsGetDetail
      if (!fn) return { ok: false, code: 'unavailable' }
      try {
        return await fn(id, connectionKey)
      } catch (error) {
        return {
          ok: false,
          code: 'unavailable',
          message: error instanceof Error ? error.message : undefined
        }
      }
    },

    markRead: async (id, connectionKey) => {
      const fn = window.api?.settings?.teamNotificationsMarkRead
      if (!fn) return { ok: false, code: 'unavailable' }
      try {
        return await fn(id, connectionKey)
      } catch (error) {
        return {
          ok: false,
          code: 'unavailable',
          message: error instanceof Error ? error.message : undefined
        }
      }
    },

    ackSkillChanges: async (keys, connectionKey) => {
      if (keys.length === 0) return
      const fn = window.api?.settings?.teamNotificationsAckSkillChanges
      if (!fn) return
      try {
        const snapshot = await fn(keys, connectionKey)
        applySnapshot(snapshot)
      } catch {
        // Ignore transient bridge errors; unseen state remains safe in main process.
      }
    },

    listen: () => {
      const removeChanged =
        window.api?.settings?.onTeamNotificationsChanged?.((snapshot) => {
          applySnapshot(snapshot)
        }) ?? (() => undefined)

      const onOnline = (): void => {
        void window.api?.settings?.teamNotificationsNotifyOnline?.().catch(() => undefined)
      }
      window.addEventListener('online', onOnline)

      void window.api?.settings
        ?.teamNotificationsGetSnapshot?.()
        .then((snapshot) => {
          applySnapshot(snapshot)
        })
        .catch(() => undefined)

      return () => {
        removeChanged()
        window.removeEventListener('online', onOnline)
      }
    }
  }
})
