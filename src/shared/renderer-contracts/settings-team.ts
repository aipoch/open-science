import type { TeamCheckRequest, TeamSignInChallenge, TeamView, SetTeamServerRequest } from '../team'
import { callable, LOCAL } from './definition'

// Team is authenticated and driven entirely by the Electron main process. Every entry is LOCAL so the
// browser build installs a rejecting stub instead of exposing an enterprise credential flow there.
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
