import type {
  TeamCheckRequest,
  TeamSignInChallenge,
  TeamView,
  SetTeamServerRequest
} from '../../shared/team'
import type {
  TeamAnnouncementDetailResult,
  TeamAnnouncementMarkReadResult,
  TeamNotificationSnapshot
} from '../../shared/team-notifications'
import type { DeleteProviderRequest } from '../../shared/settings'
import {
  defineApplicationCommand,
  defineApplicationCommandGroup,
  type ApplicationCommandInstallation,
  type ApplicationCommandRegistrar
} from '../application-command-router'
import { requireDesktopCaller, type CallerContext } from '../caller-context'
import {
  readAgentRouting,
  readIsolatedClaudeToken,
  readReasoningEffort,
  readRestoreCodexSubscriptionTransport
} from './transport-validation'
import type { SettingsService } from './service'
import type { SettingsSnapshotCommitOwner } from './settings-snapshot-commit-owner'
import type { RuntimeSettingsWorkflows } from './workflows/runtime'

type RuntimeSettingsCommandWorkflows = Pick<
  RuntimeSettingsWorkflows,
  | 'deleteProvider'
  | 'loginClaudeShared'
  | 'loginIsolatedClaude'
  | 'loginIsolatedClaudeBrowser'
  | 'codeBuddyAccount'
  | 'loginIsolatedCodex'
  | 'restoreCodexSubscriptionTransport'
  | 'logoutClaudeShared'
  | 'logoutIsolatedClaude'
  | 'logoutIsolatedCodex'
  | 'beginXaiOAuthLogin'
  | 'waitXaiOAuthLogin'
  | 'cancelXaiOAuthLogin'
  | 'logoutXaiOAuth'
  | 'setActiveProvider'
  | 'setAgentFramework'
  | 'setAgentRouting'
  | 'setReasoningEffort'
  | 'uninstallRuntime'
  | 'upsertProvider'
>

type WorkflowArgs<Method extends keyof RuntimeSettingsCommandWorkflows> =
  RuntimeSettingsCommandWorkflows[Method] extends (...args: infer Args) => unknown
    ? Readonly<Args>
    : never

type WorkflowResult<Method extends keyof RuntimeSettingsCommandWorkflows> =
  RuntimeSettingsCommandWorkflows[Method] extends (...args: never[]) => infer Result
    ? Awaited<Result>
    : never

type RuntimeSettingsTeamOwner = Pick<
  SettingsService,
  | 'setTeamServer'
  | 'checkTeam'
  | 'getTeamCallPoints'
  | 'beginTeamLogin'
  | 'waitTeamLogin'
  | 'cancelTeamLogin'
  | 'refreshTeam'
  | 'logoutTeam'
  | 'getTeamNotificationsSnapshot'
  | 'refreshTeamNotifications'
  | 'loadMoreTeamAnnouncements'
  | 'getTeamAnnouncementDetail'
  | 'markTeamAnnouncementRead'
  | 'acknowledgeTeamSkillChanges'
  | 'notifyTeamNotificationsOnline'
>

const settingsRuntimeApplicationCommands = Object.freeze({
  uninstallClaude: defineApplicationCommand<
    'settings:uninstall-claude',
    readonly [],
    WorkflowResult<'uninstallRuntime'>
  >('settings:uninstall-claude'),
  uninstallCodex: defineApplicationCommand<
    'settings:uninstall-codex',
    readonly [],
    WorkflowResult<'uninstallRuntime'>
  >('settings:uninstall-codex'),
  uninstallCodeBuddy: defineApplicationCommand<
    'settings:uninstall-codebuddy',
    readonly [],
    WorkflowResult<'uninstallRuntime'>
  >('settings:uninstall-codebuddy'),
  uninstallPi: defineApplicationCommand<
    'settings:uninstall-pi',
    readonly [],
    WorkflowResult<'uninstallRuntime'>
  >('settings:uninstall-pi'),
  uninstallOpencode: defineApplicationCommand<
    'settings:uninstall-opencode',
    readonly [],
    WorkflowResult<'uninstallRuntime'>
  >('settings:uninstall-opencode'),
  upsertProvider: defineApplicationCommand<
    'settings:upsert-provider',
    WorkflowArgs<'upsertProvider'>,
    WorkflowResult<'upsertProvider'>
  >('settings:upsert-provider'),
  deleteProvider: defineApplicationCommand<
    'settings:delete-provider',
    readonly [request: DeleteProviderRequest],
    WorkflowResult<'deleteProvider'>
  >('settings:delete-provider'),
  setActiveProvider: defineApplicationCommand<
    'settings:set-active-provider',
    WorkflowArgs<'setActiveProvider'>,
    WorkflowResult<'setActiveProvider'>
  >('settings:set-active-provider'),
  setAgentFramework: defineApplicationCommand<
    'settings:set-agent-framework',
    WorkflowArgs<'setAgentFramework'>,
    WorkflowResult<'setAgentFramework'>
  >('settings:set-agent-framework'),
  setAgentRouting: defineApplicationCommand<
    'settings:set-agent-routing',
    WorkflowArgs<'setAgentRouting'>,
    WorkflowResult<'setAgentRouting'>
  >('settings:set-agent-routing'),
  setReasoningEffort: defineApplicationCommand<
    'settings:set-reasoning-effort',
    WorkflowArgs<'setReasoningEffort'>,
    WorkflowResult<'setReasoningEffort'>
  >('settings:set-reasoning-effort'),
  loginSharedClaude: defineApplicationCommand<
    'settings:login-shared-claude',
    readonly [],
    WorkflowResult<'loginClaudeShared'>
  >('settings:login-shared-claude'),
  logoutSharedClaude: defineApplicationCommand<
    'settings:logout-shared-claude',
    readonly [],
    WorkflowResult<'logoutClaudeShared'>
  >('settings:logout-shared-claude'),
  loginIsolatedClaude: defineApplicationCommand<
    'settings:login-isolated-claude',
    WorkflowArgs<'loginIsolatedClaude'>,
    WorkflowResult<'loginIsolatedClaude'>
  >('settings:login-isolated-claude'),
  loginIsolatedClaudeBrowser: defineApplicationCommand<
    'settings:login-isolated-claude-browser',
    readonly [],
    WorkflowResult<'loginIsolatedClaudeBrowser'>
  >('settings:login-isolated-claude-browser'),
  logoutIsolatedClaude: defineApplicationCommand<
    'settings:logout-isolated-claude',
    readonly [],
    WorkflowResult<'logoutIsolatedClaude'>
  >('settings:logout-isolated-claude'),
  codeBuddyAccount: defineApplicationCommand<
    'settings:codebuddy-account',
    WorkflowArgs<'codeBuddyAccount'>,
    WorkflowResult<'codeBuddyAccount'>
  >('settings:codebuddy-account'),
  loginIsolatedCodex: defineApplicationCommand<
    'settings:login-isolated-codex',
    readonly [],
    WorkflowResult<'loginIsolatedCodex'>
  >('settings:login-isolated-codex'),
  restoreCodexSubscriptionTransport: defineApplicationCommand<
    'settings:restore-codex-subscription-transport',
    WorkflowArgs<'restoreCodexSubscriptionTransport'>,
    WorkflowResult<'restoreCodexSubscriptionTransport'>
  >('settings:restore-codex-subscription-transport'),
  logoutIsolatedCodex: defineApplicationCommand<
    'settings:logout-isolated-codex',
    readonly [],
    WorkflowResult<'logoutIsolatedCodex'>
  >('settings:logout-isolated-codex'),
  beginXaiOAuthLogin: defineApplicationCommand<
    'settings:begin-xai-oauth-login',
    readonly [],
    WorkflowResult<'beginXaiOAuthLogin'>
  >('settings:begin-xai-oauth-login'),
  waitXaiOAuthLogin: defineApplicationCommand<
    'settings:wait-xai-oauth-login',
    readonly [],
    WorkflowResult<'waitXaiOAuthLogin'>
  >('settings:wait-xai-oauth-login'),
  cancelXaiOAuthLogin: defineApplicationCommand<
    'settings:cancel-xai-oauth-login',
    readonly [],
    void
  >('settings:cancel-xai-oauth-login'),
  logoutXaiOAuth: defineApplicationCommand<
    'settings:logout-xai-oauth',
    readonly [],
    WorkflowResult<'logoutXaiOAuth'>
  >('settings:logout-xai-oauth'),
  // The Team panel reaches these through the runtime: credentials and tokens never cross into the
  // renderer, and the browser build installs rejecting stubs for every one of them.
  setTeamServer: defineApplicationCommand<
    'settings:lab-set-server',
    readonly [request: SetTeamServerRequest],
    TeamView
  >('settings:lab-set-server'),
  checkTeam: defineApplicationCommand<
    'settings:lab-check',
    readonly [request?: TeamCheckRequest],
    TeamView
  >('settings:lab-check'),
  getTeamCallPoints: defineApplicationCommand<
    'settings:team-call-points',
    readonly [reference: unknown],
    number | undefined
  >('settings:team-call-points'),
  beginTeamLogin: defineApplicationCommand<
    'settings:lab-begin-login',
    readonly [],
    TeamSignInChallenge
  >('settings:lab-begin-login'),
  waitTeamLogin: defineApplicationCommand<'settings:lab-wait-login', readonly [], TeamView>(
    'settings:lab-wait-login'
  ),
  cancelTeamLogin: defineApplicationCommand<'settings:lab-cancel-login', readonly [], TeamView>(
    'settings:lab-cancel-login'
  ),
  refreshTeam: defineApplicationCommand<'settings:lab-refresh', readonly [], TeamView>(
    'settings:lab-refresh'
  ),
  logoutTeam: defineApplicationCommand<'settings:lab-logout', readonly [], TeamView>(
    'settings:lab-logout'
  ),
  teamNotificationsGetSnapshot: defineApplicationCommand<
    'settings:team-notifications-snapshot',
    readonly [],
    TeamNotificationSnapshot
  >('settings:team-notifications-snapshot'),
  teamNotificationsRefresh: defineApplicationCommand<
    'settings:team-notifications-refresh',
    readonly [],
    TeamNotificationSnapshot
  >('settings:team-notifications-refresh'),
  teamNotificationsLoadMore: defineApplicationCommand<
    'settings:team-notifications-load-more',
    readonly [],
    TeamNotificationSnapshot
  >('settings:team-notifications-load-more'),
  teamNotificationsGetDetail: defineApplicationCommand<
    'settings:team-notifications-detail',
    readonly [id: string, connectionKey: string],
    TeamAnnouncementDetailResult
  >('settings:team-notifications-detail'),
  teamNotificationsMarkRead: defineApplicationCommand<
    'settings:team-notifications-mark-read',
    readonly [id: string, connectionKey: string],
    TeamAnnouncementMarkReadResult
  >('settings:team-notifications-mark-read'),
  teamNotificationsAckSkillChanges: defineApplicationCommand<
    'settings:team-notifications-ack-skills',
    readonly [keys: readonly string[], connectionKey: string],
    TeamNotificationSnapshot
  >('settings:team-notifications-ack-skills'),
  teamNotificationsNotifyOnline: defineApplicationCommand<
    'settings:team-notifications-online',
    readonly [],
    void
  >('settings:team-notifications-online')
})

const settingsRuntimeApplicationCommandGroup = defineApplicationCommandGroup('settings-runtime', [
  settingsRuntimeApplicationCommands.uninstallClaude,
  settingsRuntimeApplicationCommands.uninstallCodex,
  settingsRuntimeApplicationCommands.uninstallCodeBuddy,
  settingsRuntimeApplicationCommands.uninstallPi,
  settingsRuntimeApplicationCommands.uninstallOpencode,
  settingsRuntimeApplicationCommands.upsertProvider,
  settingsRuntimeApplicationCommands.deleteProvider,
  settingsRuntimeApplicationCommands.setActiveProvider,
  settingsRuntimeApplicationCommands.setAgentFramework,
  settingsRuntimeApplicationCommands.setAgentRouting,
  settingsRuntimeApplicationCommands.setReasoningEffort,
  settingsRuntimeApplicationCommands.loginSharedClaude,
  settingsRuntimeApplicationCommands.logoutSharedClaude,
  settingsRuntimeApplicationCommands.loginIsolatedClaude,
  settingsRuntimeApplicationCommands.loginIsolatedClaudeBrowser,
  settingsRuntimeApplicationCommands.logoutIsolatedClaude,
  settingsRuntimeApplicationCommands.codeBuddyAccount,
  settingsRuntimeApplicationCommands.loginIsolatedCodex,
  settingsRuntimeApplicationCommands.restoreCodexSubscriptionTransport,
  settingsRuntimeApplicationCommands.logoutIsolatedCodex,
  settingsRuntimeApplicationCommands.beginXaiOAuthLogin,
  settingsRuntimeApplicationCommands.waitXaiOAuthLogin,
  settingsRuntimeApplicationCommands.cancelXaiOAuthLogin,
  settingsRuntimeApplicationCommands.logoutXaiOAuth,
  settingsRuntimeApplicationCommands.setTeamServer,
  settingsRuntimeApplicationCommands.checkTeam,
  settingsRuntimeApplicationCommands.getTeamCallPoints,
  settingsRuntimeApplicationCommands.beginTeamLogin,
  settingsRuntimeApplicationCommands.waitTeamLogin,
  settingsRuntimeApplicationCommands.cancelTeamLogin,
  settingsRuntimeApplicationCommands.refreshTeam,
  settingsRuntimeApplicationCommands.logoutTeam,
  settingsRuntimeApplicationCommands.teamNotificationsGetSnapshot,
  settingsRuntimeApplicationCommands.teamNotificationsRefresh,
  settingsRuntimeApplicationCommands.teamNotificationsLoadMore,
  settingsRuntimeApplicationCommands.teamNotificationsGetDetail,
  settingsRuntimeApplicationCommands.teamNotificationsMarkRead,
  settingsRuntimeApplicationCommands.teamNotificationsAckSkillChanges,
  settingsRuntimeApplicationCommands.teamNotificationsNotifyOnline
] as const)

type RuntimeSettingsApplicationCommandDependencies = Readonly<{
  workflows: RuntimeSettingsCommandWorkflows
  team: RuntimeSettingsTeamOwner
  snapshotCommits: SettingsSnapshotCommitOwner
}>

const requireLocalCaller = (context: CallerContext, channel: string): void => {
  if (context.location !== 'local') {
    throw new Error(`Channel only available from the local app: ${channel}`)
  }
}

const registerRuntimeSettingsApplicationCommands = (
  registrar: ApplicationCommandRegistrar,
  dependencies: RuntimeSettingsApplicationCommandDependencies
): ApplicationCommandInstallation => {
  const scope = registrar.createScope()

  try {
    scope.registerGroup(settingsRuntimeApplicationCommandGroup, {
      'settings:uninstall-claude': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:uninstall-claude')
        return dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.workflows.uninstallRuntime('uninstallClaude', 'claude-code')
        )
      },
      'settings:uninstall-codex': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:uninstall-codex')
        return dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.workflows.uninstallRuntime('uninstallCodex', 'codex')
        )
      },
      'settings:uninstall-codebuddy': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:uninstall-codebuddy')
        return dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.workflows.uninstallRuntime('uninstallCodeBuddy', 'codebuddy')
        )
      },
      'settings:uninstall-pi': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:uninstall-pi')
        return dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.workflows.uninstallRuntime('uninstallPi', 'pi')
        )
      },
      'settings:uninstall-opencode': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:uninstall-opencode')
        return dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.workflows.uninstallRuntime('uninstallOpencode', 'opencode')
        )
      },
      'settings:upsert-provider': ({ args }) =>
        dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.workflows.upsertProvider(args[0])
        ),
      'settings:delete-provider': ({ args }) =>
        dependencies.snapshotCommits.currentSnapshotAfter(
          args[0].scenarioModelHandling === undefined
            ? dependencies.workflows.deleteProvider(args[0].id)
            : dependencies.workflows.deleteProvider(args[0].id, args[0].scenarioModelHandling)
        ),
      'settings:set-active-provider': ({ args }) =>
        dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.workflows.setActiveProvider(args[0])
        ),
      'settings:set-agent-framework': ({ args }) =>
        dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.workflows.setAgentFramework(args[0])
        ),
      'settings:set-agent-routing': ({ args }) =>
        dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.workflows.setAgentRouting(readAgentRouting(args[0]))
        ),
      'settings:set-reasoning-effort': ({ args }) =>
        dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.workflows.setReasoningEffort({ effort: readReasoningEffort(args[0]) })
        ),
      'settings:login-shared-claude': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:login-shared-claude')
        return dependencies.snapshotCommits.projectAfter(dependencies.workflows.loginClaudeShared())
      },
      'settings:logout-shared-claude': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:logout-shared-claude')
        return dependencies.snapshotCommits.projectAfter(
          dependencies.workflows.logoutClaudeShared()
        )
      },
      'settings:login-isolated-claude': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:login-isolated-claude')
        return dependencies.snapshotCommits.projectAfter(
          dependencies.workflows.loginIsolatedClaude(readIsolatedClaudeToken(args[0]))
        )
      },
      'settings:login-isolated-claude-browser': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:login-isolated-claude-browser')
        return dependencies.snapshotCommits.projectAfter(
          dependencies.workflows.loginIsolatedClaudeBrowser()
        )
      },
      'settings:logout-isolated-claude': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:logout-isolated-claude')
        return dependencies.snapshotCommits.projectAfter(
          dependencies.workflows.logoutIsolatedClaude()
        )
      },
      'settings:codebuddy-account': ({ callerContext, args: [request] }) => {
        requireLocalCaller(callerContext, 'settings:codebuddy-account')
        const result = dependencies.workflows.codeBuddyAccount(request)
        return request.action !== 'status' && request.action !== 'cancel'
          ? dependencies.snapshotCommits.projectAfter(result)
          : result
      },
      'settings:login-isolated-codex': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:login-isolated-codex')
        return dependencies.snapshotCommits.projectAfter(
          dependencies.workflows.loginIsolatedCodex()
        )
      },
      'settings:restore-codex-subscription-transport': ({ args: [request], callerContext }) => {
        requireLocalCaller(callerContext, 'settings:restore-codex-subscription-transport')
        return dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.workflows.restoreCodexSubscriptionTransport(
            readRestoreCodexSubscriptionTransport(request)
          )
        )
      },
      'settings:logout-isolated-codex': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:logout-isolated-codex')
        return dependencies.snapshotCommits.projectAfter(
          dependencies.workflows.logoutIsolatedCodex()
        )
      },
      'settings:begin-xai-oauth-login': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:begin-xai-oauth-login')
        return dependencies.workflows.beginXaiOAuthLogin()
      },
      'settings:wait-xai-oauth-login': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:wait-xai-oauth-login')
        return dependencies.snapshotCommits.projectAfter(dependencies.workflows.waitXaiOAuthLogin())
      },
      'settings:cancel-xai-oauth-login': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:cancel-xai-oauth-login')
        dependencies.workflows.cancelXaiOAuthLogin()
      },
      'settings:logout-xai-oauth': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:logout-xai-oauth')
        return dependencies.snapshotCommits.currentSnapshotAfter(
          dependencies.workflows.logoutXaiOAuth()
        )
      },
      'settings:lab-set-server': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:lab-set-server')
        return dependencies.snapshotCommits.projectAfter(dependencies.team.setTeamServer(args[0]))
      },
      'settings:lab-check': ({ args, callerContext }) => {
        requireLocalCaller(callerContext, 'settings:lab-check')
        return dependencies.snapshotCommits.projectAfter(dependencies.team.checkTeam(args[0]))
      },
      'settings:team-call-points': ({ args, callerContext, callerLease }) => {
        requireDesktopCaller(callerContext)
        return dependencies.team.getTeamCallPoints(args[0], callerLease.signal)
      },
      'settings:lab-begin-login': ({ callerContext, callerLease }) => {
        requireLocalCaller(callerContext, 'settings:lab-begin-login')
        return dependencies.snapshotCommits.projectAfter(
          callerContext.surface === 'web'
            ? dependencies.team.beginTeamLogin(false, callerLease.signal)
            : dependencies.team.beginTeamLogin()
        )
      },
      'settings:lab-wait-login': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:lab-wait-login')
        return dependencies.snapshotCommits.projectAfter(dependencies.team.waitTeamLogin())
      },
      'settings:lab-cancel-login': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:lab-cancel-login')
        return dependencies.snapshotCommits.projectAfter(dependencies.team.cancelTeamLogin())
      },
      'settings:lab-refresh': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:lab-refresh')
        return dependencies.snapshotCommits.projectAfter(dependencies.team.refreshTeam())
      },
      'settings:lab-logout': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:lab-logout')
        return dependencies.snapshotCommits.projectAfter(dependencies.team.logoutTeam())
      },
      'settings:team-notifications-snapshot': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:team-notifications-snapshot')
        return dependencies.team.getTeamNotificationsSnapshot()
      },
      'settings:team-notifications-refresh': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:team-notifications-refresh')
        return dependencies.team.refreshTeamNotifications()
      },
      'settings:team-notifications-load-more': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:team-notifications-load-more')
        return dependencies.team.loadMoreTeamAnnouncements()
      },
      'settings:team-notifications-detail': ({ callerContext, args: [id, connectionKey] }) => {
        requireLocalCaller(callerContext, 'settings:team-notifications-detail')
        if (typeof id !== 'string' || !id.trim()) {
          return { ok: false as const, code: 'not-found' as const }
        }
        return dependencies.team.getTeamAnnouncementDetail(id, connectionKey)
      },
      'settings:team-notifications-mark-read': ({ callerContext, args: [id, connectionKey] }) => {
        requireLocalCaller(callerContext, 'settings:team-notifications-mark-read')
        if (typeof id !== 'string' || !id.trim()) {
          return { ok: false as const, code: 'not-found' as const }
        }
        return dependencies.team.markTeamAnnouncementRead(id, connectionKey)
      },
      'settings:team-notifications-ack-skills': ({
        callerContext,
        args: [keys, connectionKey]
      }) => {
        requireLocalCaller(callerContext, 'settings:team-notifications-ack-skills')
        const validKeys = Array.isArray(keys)
          ? keys.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
          : []
        return dependencies.team.acknowledgeTeamSkillChanges(validKeys, connectionKey)
      },
      'settings:team-notifications-online': ({ callerContext }) => {
        requireLocalCaller(callerContext, 'settings:team-notifications-online')
        dependencies.team.notifyTeamNotificationsOnline()
      }
    })
    return scope.complete()
  } catch (error) {
    scope.rollback()
    throw error
  }
}

export {
  registerRuntimeSettingsApplicationCommands,
  settingsRuntimeApplicationCommandGroup,
  settingsRuntimeApplicationCommands
}
export type { RuntimeSettingsApplicationCommandDependencies, RuntimeSettingsCommandWorkflows }
