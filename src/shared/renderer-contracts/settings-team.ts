import type { TeamCheckRequest, TeamSignInChallenge, TeamView, SetTeamServerRequest } from '../team'
import { callable, ELECTRON, LOCAL } from './definition'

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
  ])
} as const
