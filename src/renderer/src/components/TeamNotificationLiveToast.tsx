import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { TeamNotificationNotice } from '../../../shared/team-notifications'

import { ActionToast } from '@/components/ActionToast'
import { NotificationErrorBoundary } from '@/components/NotificationErrorBoundary'
import { useNavigationStore } from '@/stores/navigation-store'
import { useTeamNotificationsStore } from '@/stores/team-notifications-store'
import {
  isVisibleNotificationBell,
  NOTIFICATION_CENTER_OPENED_EVENT,
  OPEN_NOTIFICATION_CENTER_EVENT,
  type OpenNotificationCenterDetail
} from './notification-bell-events'

const AUTO_DISMISS_MS = 6000

const findVisibleNotificationBell = (): HTMLButtonElement | undefined => {
  try {
    return [
      ...document.querySelectorAll<HTMLButtonElement>('[data-notification-bell-trigger="true"]')
    ]
      .filter(isVisibleNotificationBell)
      .sort(
        (left, right) => right.getBoundingClientRect().bottom - left.getBoundingClientRect().bottom
      )[0]
  } catch {
    return undefined
  }
}

const dispatchOpenTeamTab = (bellId?: string): void => {
  window.dispatchEvent(
    new CustomEvent<OpenNotificationCenterDetail>(OPEN_NOTIFICATION_CENTER_EVENT, {
      detail: {
        ...(bellId ? { bellId } : {}),
        tab: 'team'
      }
    })
  )
}

const openTeamTabWhenBellMounts = (remainingFrames = 8): void => {
  const homeAnchor = findVisibleNotificationBell()
  if (homeAnchor) {
    dispatchOpenTeamTab(homeAnchor.dataset.notificationBellId)
    return
  }
  if (remainingFrames <= 0) return
  window.requestAnimationFrame(() => openTeamTabWhenBellMounts(remainingFrames - 1))
}

const openTeamNotificationTarget = (notice: TeamNotificationNotice): void => {
  try {
    const anchor = findVisibleNotificationBell()
    if (anchor) {
      dispatchOpenTeamTab(anchor.dataset.notificationBellId)
      return
    }
    const hasManualAnnouncements = notice.importantAnnouncementCount > 0
    const hasNewSkills = notice.newSkillCount > 0
    const hasNewCases = notice.newCaseCount > 0
    const hasSkills = notice.skillUpdateCount + notice.skillRemovedCount > 0
    if (!hasManualAnnouncements && !hasNewCases && (hasSkills || hasNewSkills)) {
      useNavigationStore
        .getState()
        .openResourceCenter('notification', { resource: 'skills', teamMarketplace: true }, () => {
          const store = useTeamNotificationsStore.getState()
          if (store.snapshot.unseenSkillChangeKeys.length > 0) {
            void store.ackSkillChanges(store.snapshot.unseenSkillChangeKeys, notice.connectionKey)
          }
        })
      return
    }
    if (!hasManualAnnouncements && !hasNewSkills && !hasSkills && hasNewCases) {
      useNavigationStore
        .getState()
        .openResourceCenter('notification', { resource: 'marketplace', teamSource: true })
      return
    }
    if (useNavigationStore.getState().view === 'workspace') {
      return
    }
    useNavigationStore.getState().goHome('notification')
    window.requestAnimationFrame(() => openTeamTabWhenBellMounts())
  } catch {
    // Keep the durable main-process snapshot intact if transient navigation fails.
  }
}

const TeamNotificationLiveToastContent = (): React.JSX.Element | null => {
  const { t } = useTranslation()
  const status = useTeamNotificationsStore((state) => state.snapshot.status)
  const [activeNotice, setActiveNotice] = useState<TeamNotificationNotice>()
  const initial = useTeamNotificationsStore.getState()
  const baselineSeededRef = useRef<boolean>(initial.hydrated)
  const lastConsumedIdRef = useRef<string | undefined>(initial.snapshot.notice?.id)

  useEffect(() => {
    const unsubscribe = useTeamNotificationsStore.subscribe((state) => {
      const { snapshot, hydrated } = state
      if (!baselineSeededRef.current) {
        if (!hydrated) return
        baselineSeededRef.current = true
        lastConsumedIdRef.current = snapshot.notice?.id
        return
      }
      if (snapshot.status !== 'ready') {
        setActiveNotice(undefined)
        return
      }
      const incoming = snapshot.notice
      if (!incoming || incoming.id === lastConsumedIdRef.current) return
      lastConsumedIdRef.current = incoming.id

      let windowHasFocus = false
      try {
        windowHasFocus = document.hasFocus()
      } catch {
        return
      }
      if (!windowHasFocus) return
      setActiveNotice(incoming)
    })
    return unsubscribe
  }, [])

  useEffect(() => {
    const dismiss = (): void => setActiveNotice(undefined)
    window.addEventListener(NOTIFICATION_CENTER_OPENED_EVENT, dismiss)
    return () => window.removeEventListener(NOTIFICATION_CENTER_OPENED_EVENT, dismiss)
  }, [])

  if (!activeNotice || status !== 'ready') return null

  const totalSkills = activeNotice.skillUpdateCount + activeNotice.skillRemovedCount
  const hasAnnouncements = activeNotice.importantAnnouncementCount > 0
  const hasNewSkills = activeNotice.newSkillCount > 0
  const hasNewCases = activeNotice.newCaseCount > 0
  const hasSkills = totalSkills > 0
  const activeCategories =
    Number(hasAnnouncements) + Number(hasNewSkills) + Number(hasNewCases) + Number(hasSkills)

  let title: string
  let detail: string | undefined

  if (activeCategories > 1) {
    title = t('New team updates')
    detail =
      activeNotice.firstAnnouncementTitle ??
      activeNotice.firstNewSkillName ??
      activeNotice.firstNewCaseName ??
      activeNotice.firstSkillName
  } else if (hasAnnouncements) {
    title = t('Important team announcement')
    detail = activeNotice.firstAnnouncementTitle
  } else if (hasNewSkills) {
    title = t('New team skill uploaded')
    detail = activeNotice.firstNewSkillName
  } else if (hasNewCases) {
    title = t('New team case shared')
    detail = activeNotice.firstNewCaseName
  } else {
    title = t('Team skill updates available')
    detail = activeNotice.firstSkillName
  }

  return (
    <ActionToast
      key={activeNotice.id}
      title={title}
      detail={detail}
      level="info"
      actionLabel={t('View')}
      onAction={() => {
        const noticeToOpen = activeNotice
        setActiveNotice(undefined)
        openTeamNotificationTarget(noticeToOpen)
      }}
      dismissLabel={t('Close')}
      onDismiss={() => setActiveNotice(undefined)}
      autoDismissMs={AUTO_DISMISS_MS}
      testId="team-notification-live-toast"
    />
  )
}

export const TeamNotificationLiveToast = (): React.JSX.Element => (
  <NotificationErrorBoundary surface="toast">
    <TeamNotificationLiveToastContent />
  </NotificationErrorBoundary>
)
