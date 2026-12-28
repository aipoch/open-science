import type { TeamCheckRequest, TeamSignInChallenge, TeamView, SetTeamServerRequest } from '../team'
import type {
  TeamAnnouncementDetailResult,
  TeamAnnouncementMarkReadResult,
  TeamNotificationSnapshot
} from '../team-notifications'
import {
  callable,
  ELECTRON,
  LOCAL,
  LOCAL_EVENT,
  type AcpListener,
  type RemoveListener
} from './definition'

// Team credentials stay in the host process. Call billing is available only to the desktop.
export const settingsTeamContracts = {
  'settings.labBeginLogin': callable<() => Promise<TeamSignInChallenge>>()('settings', [
    'settings:lab-begin-login',
    LOCAL
  ]),
  'settings.labCancelLogin': callable<() => Promise<TeamView>>()('settings', [
    'settings:lab-cancel-login',
    LOCAL
  ]),
  'settings.labCheck': callable<(request?: TeamCheckRequest) => Promise<TeamView>>()('settings', [
    'settings:lab-check',
    LOCAL
  ]),
  'settings.teamCallPoints': callable<
    (reference: string | readonly string[]) => Promise<number | undefined>
  >()('settings', ['settings:team-call-points', ELECTRON], { optionalMember: true }),
  'settings.labLogout': callable<() => Promise<TeamView>>()('settings', [
    'settings:lab-logout',
    LOCAL
  ]),
  'settings.labRefresh': callable<() => Promise<TeamView>>()('settings', [
    'settings:lab-refresh',
    LOCAL
  ]),
  'settings.labSetServer': callable<(request: SetTeamServerRequest) => Promise<TeamView>>()(
    'settings',
    ['settings:lab-set-server', LOCAL]
  ),
  'settings.labWaitLogin': callable<() => Promise<TeamView>>()('settings', [
    'settings:lab-wait-login',
    LOCAL
  ]),
  'settings.teamNotificationsGetSnapshot': callable<() => Promise<TeamNotificationSnapshot>>()(
    'settings',
    ['settings:team-notifications-snapshot', LOCAL]
  ),
  'settings.teamNotificationsRefresh': callable<() => Promise<TeamNotificationSnapshot>>()(
    'settings',
    ['settings:team-notifications-refresh', LOCAL]
  ),
  'settings.teamNotificationsLoadMore': callable<() => Promise<TeamNotificationSnapshot>>()(
    'settings',
    ['settings:team-notifications-load-more', LOCAL]
  ),
  'settings.teamNotificationsGetDetail': callable<
    (id: string, connectionKey: string) => Promise<TeamAnnouncementDetailResult>
  >()('settings', ['settings:team-notifications-detail', LOCAL]),
  'settings.teamNotificationsMarkRead': callable<
    (id: string, connectionKey: string) => Promise<TeamAnnouncementMarkReadResult>
  >()('settings', ['settings:team-notifications-mark-read', LOCAL]),
  'settings.teamNotificationsAckSkillChanges': callable<
    (keys: readonly string[], connectionKey: string) => Promise<TeamNotificationSnapshot>
  >()('settings', ['settings:team-notifications-ack-skills', LOCAL]),
  'settings.teamNotificationsNotifyOnline': callable<() => Promise<void>>()('settings', [
    'settings:team-notifications-online',
    LOCAL
  ]),
  'settings.onTeamNotificationsChanged': callable<
    (listener: AcpListener<TeamNotificationSnapshot>) => RemoveListener
  >()('settings', ['settings:team-notifications-changed', LOCAL_EVENT])
} as const
