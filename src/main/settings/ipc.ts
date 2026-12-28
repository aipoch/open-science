import type { TeamSkillsRequest } from '../../shared/team-skills'
import { readSourceLinkImage, readSourceLinkMetadata } from './source-link-metadata'
import type { AddSkillSourceRequest, RemoveSkillSourceRequest } from '../../shared/skill-sources'
import type { TeamCheckRequest, SetTeamServerRequest } from '../../shared/team'
import type { SettingsFileCommands } from './file-commands'
import { callerContextForEvent, requireDesktopCaller } from '../caller-context'
import { callerLeaseForEvent } from '../caller-lifecycle'
import type { PrivateDestinationRequest } from '../../shared/notebook-network-settings'
import { ipcMainHandle } from '../ipc-handler-registry'

import {
  type AppIconPreview,
  type SetAppIconVariantRequest,
  type CreateSkillRequest,
  type DeleteProviderRequest,
  type DeleteSkillRequest,
  type ExportSkillRequest,
  type ImportAgentHomeSkillsRequest,
  type ImportSkillRequest,
  type ImportSkillZipRequest,
  type ImportSkillZipBatchRequest,
  type SaveGitHubTokenRequest,
  type PreviewAgentHomeSkillRequest,
  type PreviewGitHubSkillRequest,
  type PreviewSkillZipRequest,
  type ScanRepoRequest,
  type InstallClaudeRequest,
  type InstallCodeBuddyRequest,
  type InstallPiRequest,
  type InstallCodexRequest,
  type InstallOpencodeRequest,
  type ClaudeInstallEvent,
  type RefreshProviderModelsRequest,
  type SetActiveProviderRequest,
  type SetAgentFrameworkRequest,
  type AddCustomServerRequest,
  type CreateDeviceCredentialRequest,
  type DeviceCredentialAuthenticationRequest,
  type AuthenticateCustomServerRequest,
  type DisconnectCustomServerRequest,
  type ExportCustomServerTemplateRequest,
  type RemoveCustomServerRequest,
  type RemoveDeviceCredentialRequest,
  type ResolveSkillDocumentRequest,
  type SelectCustomServerTemplateRequest,
  type SetCustomServerEnabledRequest,
  type UpdateCustomServerRequest,
  type UpdateDeviceCredentialRequest,
  type SetConnectorAutoAllowRequest,
  type SetConnectorEnabledRequest,
  type SetNcbiCredentialsRequest,
  type SetOpenAlexCredentialRequest,
  type ValidateOpenAlexCredentialRequest,
  type SetPackageMirrorRequest,
  type SetNetworkProxyRequest,
  type SetNotebookNetworkRequest,
  type SetClosePreferenceRequest,
  type SetDefaultPermissionProfileRequest,
  type SetConversationSkillImportEnabledRequest,
  type SetNotificationsEnabledRequest,
  type SetShowNotificationContentRequest,
  type SetProjectFilesFilterRequest,
  type SetReasoningEffortRequest,
  type SetPromptOptimizationModelRequest,
  type SetReviewerModelRequest,
  type SetSessionDetailsModelRequest,
  type SetSubagentModelRequest,
  type SetVisionModelRequest,
  type SetSkillEnabledRequest,
  type SetSkillsEnabledRequest,
  type SetToolPermissionRequest,
  type UpdateSkillRequest,
  type UpsertProviderRequest,
  type ValidateProviderRequest
} from '../../shared/settings'
import type {
  InstallMissingWslDependenciesRequest,
  InstallWslDistroRequest,
  OpenWslTerminalRequest,
  SelectWslProfileRequest
} from '../../shared/wsl-setup'
import { SettingsService } from './service'
import type {
  AddSkillMarketplaceSourceRequest,
  InspectSkillMarketplaceSourceRequest,
  RemoveSkillMarketplaceSourceRequest,
  SkillMarketplaceDetailRequest,
  SkillMarketplaceCatalogRequest,
  SkillMarketplaceBatchRequest,
  SkillMarketplaceInstallRequest
} from '../../shared/skill-marketplace'
import type { SettingsWorkflows } from './workflows'
import { createLogger } from '@aipoch/diagnostics/node'
import { broadcastToRenderers } from '../renderer-broadcast'
import type { SettingsSnapshotCommitOwner } from './settings-snapshot-commit-owner'
import {
  readAppIconVariant,
  readClosePreference,
  readDefaultPermissionProfile,
  readGitHubToken,
  readConversationSkillImportEnabled,
  readIsolatedClaudeToken,
  readNotebookFolderRestrictionEnabled,
  readNotificationsEnabled,
  readShowNotificationContent,
  readProjectFilesFilter,
  readReasoningEffort,
  readRestoreCodexSubscriptionTransport,
  readReviewerModel,
  readSessionDetailsModel,
  readSubagentModel,
  readVisionModel
} from './transport-validation'

const log = createLogger('settings-ipc')

// IPC channel names for the settings/onboarding surface. Kept together so preload and main agree.
// Carries both log lines and progress ticks (a `ClaudeInstallEvent` discriminated union).
const SETTINGS_INSTALL_LOG_CHANNEL = 'settings:install-log'

export type SettingsIpcOptions = {
  service: SettingsService
  workflows: SettingsWorkflows
  snapshotCommits: SettingsSnapshotCommitOwner
  // Renders the built-in icon variants to preview data URLs for the Appearance picker. Absent means
  // the picker gets an empty list (no bundled assets available, e.g. an environment without them).
  fileCommands: SettingsFileCommands
  listAppIconPreviews?: () => AppIconPreview[]
}

// Streams one install event (log line or progress tick) to every open renderer window.
const broadcastInstallEvent = (event: ClaudeInstallEvent): void => {
  broadcastToRenderers(SETTINGS_INSTALL_LOG_CHANNEL, event)
}

// Registers renderer-callable settings commands. Secret handling stays entirely in the service; the
// handlers only marshal typed requests and forward install log streaming.
const registerSettingsIpcHandlers = ({
  service,
  workflows,
  snapshotCommits,
  listAppIconPreviews,
  fileCommands
}: SettingsIpcOptions): void => {
  ipcMainHandle(
    'settings:organization-skill',
    (event, request: TeamSkillsRequest, connection: string) => {
      requireDesktopCaller(callerContextForEvent(event))
      return workflows.skills.executeTeamSkill(
        request,
        connection,
        callerLeaseForEvent(event).signal
      )
    }
  )
  ipcMainHandle('settings:get-preflight', () => service.getPreflight())
  ipcMainHandle('settings:encryption-available', () => service.isEncryptionAvailable())
  ipcMainHandle('settings:npm-available', () => service.isNpmAvailable())
  ipcMainHandle('settings:check-environment', () =>
    snapshotCommits.projectAfter(service.checkEnvironment())
  )
  ipcMainHandle('settings:detect-claude', () =>
    snapshotCommits.projectAfter(service.detectClaude())
  )
  ipcMainHandle('settings:detect-codebuddy', () =>
    snapshotCommits.currentSnapshotAfter(service.detectCodeBuddy())
  )
  ipcMainHandle('settings:detect-opencode', () =>
    snapshotCommits.currentSnapshotAfter(service.detectOpencode())
  )
  ipcMainHandle('settings:detect-codex', () =>
    snapshotCommits.currentSnapshotAfter(service.detectCodex())
  )
  ipcMainHandle('settings:install-opencode', (_event, request: InstallOpencodeRequest) =>
    snapshotCommits.projectAfter(service.installOpencode(request, broadcastInstallEvent))
  )
  ipcMainHandle('settings:install-codebuddy', (_event, request: InstallCodeBuddyRequest) =>
    snapshotCommits.projectAfter(service.installCodeBuddy(request, broadcastInstallEvent))
  )
  ipcMainHandle('settings:install-pi', (_event, request: InstallPiRequest) =>
    snapshotCommits.projectAfter(service.installPi(request, broadcastInstallEvent))
  )
  ipcMainHandle('settings:install-codex', (_event, request: InstallCodexRequest) =>
    snapshotCommits.projectAfter(service.installCodex(request, broadcastInstallEvent))
  )

  ipcMainHandle('settings:install-claude', (_event, request: InstallClaudeRequest) =>
    snapshotCommits.projectAfter(service.installClaude(request, broadcastInstallEvent))
  )

  ipcMainHandle('settings:uninstall-claude', () =>
    snapshotCommits.currentSnapshotAfter(
      workflows.runtime.uninstallRuntime('uninstallClaude', 'claude-code')
    )
  )

  ipcMainHandle('settings:uninstall-opencode', () =>
    snapshotCommits.currentSnapshotAfter(
      workflows.runtime.uninstallRuntime('uninstallOpencode', 'opencode')
    )
  )

  ipcMainHandle('settings:uninstall-codebuddy', () =>
    snapshotCommits.currentSnapshotAfter(
      workflows.runtime.uninstallRuntime('uninstallCodeBuddy', 'codebuddy')
    )
  )
  ipcMainHandle('settings:uninstall-pi', () =>
    snapshotCommits.currentSnapshotAfter(workflows.runtime.uninstallRuntime('uninstallPi', 'pi'))
  )

  ipcMainHandle('settings:uninstall-codex', () =>
    snapshotCommits.currentSnapshotAfter(
      workflows.runtime.uninstallRuntime('uninstallCodex', 'codex')
    )
  )

  ipcMainHandle('settings:upsert-provider', (_event, request: UpsertProviderRequest) =>
    snapshotCommits.currentSnapshotAfter(workflows.runtime.upsertProvider(request))
  )
  ipcMainHandle('settings:delete-provider', (_event, request: DeleteProviderRequest) =>
    snapshotCommits.currentSnapshotAfter(
      request.scenarioModelHandling === undefined
        ? workflows.runtime.deleteProvider(request.id)
        : workflows.runtime.deleteProvider(request.id, request.scenarioModelHandling)
    )
  )
  ipcMainHandle('settings:set-active-provider', (_event, request: SetActiveProviderRequest) =>
    snapshotCommits.currentSnapshotAfter(workflows.runtime.setActiveProvider(request))
  )
  ipcMainHandle(
    'settings:set-agent-framework',
    async (_event, request: SetAgentFrameworkRequest) => {
      log.info('set agent framework requested', { id: request.id })
      return snapshotCommits.currentSnapshotAfter(workflows.runtime.setAgentFramework(request))
    }
  )
  ipcMainHandle(
    'settings:set-reasoning-effort',
    async (_event, request: SetReasoningEffortRequest) => {
      const effort = readReasoningEffort(request)
      log.info('set reasoning effort requested', { effort })
      return snapshotCommits.currentSnapshotAfter(workflows.runtime.setReasoningEffort({ effort }))
    }
  )
  ipcMainHandle('settings:set-subagent-model', async (_event, request: SetSubagentModelRequest) => {
    const configuration = readSubagentModel(request)
    return snapshotCommits.currentSnapshotAfter(service.setSubagentModel(configuration))
  })
  ipcMainHandle('settings:set-reviewer-model', async (_event, request: SetReviewerModelRequest) => {
    const configuration = readReviewerModel(request)
    return snapshotCommits.currentSnapshotAfter(service.setReviewerModel(configuration))
  })
  ipcMainHandle(
    'settings:set-prompt-optimization-model',
    async (_event, request: SetPromptOptimizationModelRequest) =>
      snapshotCommits.currentSnapshotAfter(
        service.setPromptOptimizationModel(readSubagentModel(request))
      )
  )
  ipcMainHandle(
    'settings:set-session-details-model',
    async (_event, request: SetSessionDetailsModelRequest) => {
      const configuration = readSessionDetailsModel(request)
      return snapshotCommits.currentSnapshotAfter(service.setSessionDetailsModel(configuration))
    }
  )
  ipcMainHandle('settings:set-vision-model', async (_event, request: SetVisionModelRequest) => {
    const configuration = readVisionModel(request)
    return snapshotCommits.currentSnapshotAfter(service.setVisionModel(configuration))
  })
  ipcMainHandle(
    'settings:set-notifications-enabled',
    async (_event, request: SetNotificationsEnabledRequest) => {
      const enabled = readNotificationsEnabled(request)
      log.info('set notifications enabled requested', { enabled })
      return snapshotCommits.currentSnapshotAfter(service.setNotificationsEnabled(enabled))
    }
  )
  ipcMainHandle(
    'settings:set-notebook-folder-restriction-enabled',
    async (_event, request: { enabled: boolean }) =>
      snapshotCommits.currentSnapshotAfter(
        service.setNotebookFolderRestrictionEnabled(readNotebookFolderRestrictionEnabled(request))
      )
  )
  ipcMainHandle(
    'settings:set-show-notification-content',
    async (_event, request: SetShowNotificationContentRequest) => {
      const enabled = readShowNotificationContent(request)
      log.info('set show notification content requested', { enabled })
      return snapshotCommits.currentSnapshotAfter(service.setShowNotificationContent(enabled))
    }
  )
  ipcMainHandle(
    'settings:set-conversation-skill-import-enabled',
    async (_event, request: SetConversationSkillImportEnabledRequest) => {
      const enabled = readConversationSkillImportEnabled(request)
      log.info('set conversation Skill import enabled requested', { enabled })
      return snapshotCommits.currentSnapshotAfter(
        workflows.skills.setConversationSkillImportEnabled({ enabled })
      )
    }
  )
  ipcMainHandle(
    'settings:set-close-preference',
    async (_event, request: SetClosePreferenceRequest) => {
      const preference = readClosePreference(request)
      log.info('set close preference requested', { preference: preference ?? 'ask' })
      return snapshotCommits.currentSnapshotAfter(service.setClosePreference(preference))
    }
  )
  ipcMainHandle(
    'settings:set-project-files-filter',
    async (_event, request: SetProjectFilesFilterRequest) => {
      const filter = readProjectFilesFilter(request)
      log.info('set project files filter requested', { filter: filter ?? 'default' })
      return snapshotCommits.currentSnapshotAfter(service.setProjectFilesFilter(filter))
    }
  )
  ipcMainHandle(
    'settings:set-default-permission-profile',
    async (_event, request: SetDefaultPermissionProfileRequest) => {
      const profile = readDefaultPermissionProfile(request)
      log.info('set default permission profile requested', { profile })
      return snapshotCommits.currentSnapshotAfter(service.setDefaultPermissionProfile(profile))
    }
  )
  ipcMainHandle('settings:list-app-icons', (): AppIconPreview[] => listAppIconPreviews?.() ?? [])
  ipcMainHandle(
    'settings:set-app-icon-variant',
    async (_event, request: SetAppIconVariantRequest) => {
      const variant = readAppIconVariant(request)
      log.info('set app icon variant requested', { variant })
      return snapshotCommits.currentSnapshotAfter(workflows.appearance.setAppIconVariant(variant))
    }
  )
  ipcMainHandle('settings:save-validated-provider', (_event, request: UpsertProviderRequest) =>
    snapshotCommits.projectAfter(
      workflows.runtime.saveValidatedProvider({ ...request, allowInsecureHttp: true })
    )
  )
  ipcMainHandle('settings:validate-provider', (_event, request: ValidateProviderRequest) =>
    snapshotCommits.projectAfter(service.validateProvider({ ...request, allowInsecureHttp: true }))
  )
  ipcMainHandle('settings:cancel-codex-login', (_event, signInInstallId?: string) =>
    service.cancelCodexLogin(signInInstallId)
  )
  ipcMainHandle('settings:cancel-claude-login', (_event, signInInstallId?: string) =>
    service.cancelClaudeLogin(signInInstallId)
  )
  ipcMainHandle('settings:login-shared-claude', () =>
    snapshotCommits.projectAfter(workflows.runtime.loginClaudeShared())
  )
  ipcMainHandle('settings:logout-shared-claude', () =>
    snapshotCommits.projectAfter(workflows.runtime.logoutClaudeShared())
  )
  ipcMainHandle('settings:login-isolated-claude', (_event, token: string) =>
    snapshotCommits.projectAfter(
      workflows.runtime.loginIsolatedClaude(readIsolatedClaudeToken(token))
    )
  )
  ipcMainHandle('settings:login-isolated-claude-browser', () =>
    snapshotCommits.projectAfter(workflows.runtime.loginIsolatedClaudeBrowser())
  )
  ipcMainHandle('settings:cancel-isolated-claude-login', async () => {
    await service.cancelClaudeIsolatedLogin()
  })
  ipcMainHandle('settings:logout-isolated-claude', () =>
    snapshotCommits.projectAfter(workflows.runtime.logoutIsolatedClaude())
  )
  ipcMainHandle('settings:codebuddy-account', (_event, request) => {
    const result = workflows.runtime.codeBuddyAccount(request)
    return request?.action !== 'status' && request?.action !== 'cancel'
      ? snapshotCommits.projectAfter(result)
      : result
  })
  ipcMainHandle('settings:login-isolated-codex', () =>
    snapshotCommits.projectAfter(workflows.runtime.loginIsolatedCodex())
  )
  ipcMainHandle('settings:restore-codex-subscription-transport', (_event, request) =>
    snapshotCommits.currentSnapshotAfter(
      workflows.runtime.restoreCodexSubscriptionTransport(
        readRestoreCodexSubscriptionTransport(request)
      )
    )
  )
  ipcMainHandle('settings:logout-isolated-codex', () =>
    snapshotCommits.projectAfter(workflows.runtime.logoutIsolatedCodex())
  )
  ipcMainHandle('settings:begin-xai-oauth-login', () => workflows.runtime.beginXaiOAuthLogin())
  ipcMainHandle('settings:wait-xai-oauth-login', () =>
    snapshotCommits.projectAfter(workflows.runtime.waitXaiOAuthLogin())
  )
  ipcMainHandle('settings:cancel-xai-oauth-login', () => workflows.runtime.cancelXaiOAuthLogin())
  ipcMainHandle('settings:logout-xai-oauth', () =>
    snapshotCommits.currentSnapshotAfter(workflows.runtime.logoutXaiOAuth())
  )
  ipcMainHandle('settings:lab-set-server', (_event, request: SetTeamServerRequest) =>
    snapshotCommits.projectAfter(service.setTeamServer(request))
  )
  ipcMainHandle('settings:lab-check', (_event, request?: TeamCheckRequest) =>
    snapshotCommits.projectAfter(service.checkTeam(request))
  )
  ipcMainHandle('settings:lab-begin-login', () =>
    snapshotCommits.projectAfter(service.beginTeamLogin())
  )
  ipcMainHandle('settings:lab-wait-login', () =>
    snapshotCommits.projectAfter(service.waitTeamLogin())
  )
  ipcMainHandle('settings:lab-cancel-login', () =>
    snapshotCommits.projectAfter(service.cancelTeamLogin())
  )
  ipcMainHandle('settings:lab-refresh', () => snapshotCommits.projectAfter(service.refreshTeam()))
  ipcMainHandle('settings:lab-logout', () => snapshotCommits.projectAfter(service.logoutTeam()))
  ipcMainHandle('settings:team-notifications-snapshot', () =>
    service.getTeamNotificationsSnapshot()
  )
  ipcMainHandle('settings:team-notifications-refresh', () => service.refreshTeamNotifications())
  ipcMainHandle('settings:team-notifications-load-more', () => service.loadMoreTeamAnnouncements())
  ipcMainHandle(
    'settings:team-notifications-detail',
    (_event, id: unknown, connectionKey: unknown) => {
      if (typeof id !== 'string' || !id.trim()) {
        return { ok: false as const, code: 'not-found' as const }
      }
      return service.getTeamAnnouncementDetail(
        id,
        typeof connectionKey === 'string' ? connectionKey : ''
      )
    }
  )
  ipcMainHandle(
    'settings:team-notifications-mark-read',
    (_event, id: unknown, connectionKey: unknown) => {
      if (typeof id !== 'string' || !id.trim()) {
        return { ok: false as const, code: 'not-found' as const }
      }
      return service.markTeamAnnouncementRead(
        id,
        typeof connectionKey === 'string' ? connectionKey : ''
      )
    }
  )
  ipcMainHandle(
    'settings:team-notifications-ack-skills',
    (_event, keys: unknown, connectionKey: unknown) => {
      const validKeys = Array.isArray(keys)
        ? keys.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
        : []
      return service.acknowledgeTeamSkillChanges(
        validKeys,
        typeof connectionKey === 'string' ? connectionKey : ''
      )
    }
  )
  ipcMainHandle('settings:team-notifications-online', () => {
    service.notifyTeamNotificationsOnline()
  })
  ipcMainHandle(
    'settings:refresh-provider-models',
    (_event, request: RefreshProviderModelsRequest) =>
      snapshotCommits.projectAfter(
        workflows.runtime.refreshProviderModels({ ...request, allowInsecureHttp: true })
      )
  )
  ipcMainHandle('settings:add-onboarding-kilo-provider', () =>
    snapshotCommits.currentSnapshotAfter(service.addOnboardingKiloProvider())
  )
  ipcMainHandle('settings:mark-onboarding-complete', () =>
    snapshotCommits.currentSnapshotAfter(service.markOnboardingComplete())
  )

  ipcMainHandle('settings:get-package-mirror', () => service.getPackageMirror())
  ipcMainHandle(
    'settings:review-notebook-private-destination',
    (_event, request: PrivateDestinationRequest) =>
      service.reviewNotebookPrivateDestination(request)
  )
  ipcMainHandle('settings:get-source-link-metadata', (_event, url: string) =>
    readSourceLinkMetadata(url)
  )
  ipcMainHandle('settings:get-source-link-image', (_event, url: string) => readSourceLinkImage(url))
  ipcMainHandle('settings:get-notebook-network-status', () => service.getNotebookNetworkStatus())
  ipcMainHandle('settings:get-wsl2-bash-preview-status', () => service.getWsl2BashPreviewStatus())
  ipcMainHandle('settings:get-wsl-setup-status', () => service.getWslSetupStatus())
  ipcMainHandle('settings:get-local-shell-runtime-preference', () =>
    service.getLocalShellRuntimePreference()
  )
  ipcMainHandle('settings:probe-wsl-setup', () => service.probeWslSetup())
  ipcMainHandle('settings:install-wsl-platform', () => service.installWslPlatform())
  ipcMainHandle(
    'settings:install-missing-wsl-dependencies',
    (_event, request: InstallMissingWslDependenciesRequest) =>
      service.installMissingWslDependencies(request)
  )
  ipcMainHandle('settings:create-wsl-support-handoff', () => service.createWslSupportHandoff())
  ipcMainHandle('settings:select-wsl-profile', (_event, request: SelectWslProfileRequest) =>
    service.selectWslProfile(request)
  )
  ipcMainHandle('settings:switch-local-shell-to-powershell', () =>
    workflows.localShell.switchToPowerShell()
  )
  ipcMainHandle('settings:use-wsl2-bash', () => workflows.localShell.useWsl2Bash())
  ipcMainHandle(
    'settings:install-recommended-wsl-distro',
    (_event, request: InstallWslDistroRequest) => service.installRecommendedWslDistro(request)
  )
  ipcMainHandle('settings:open-wsl-terminal', (_event, request: OpenWslTerminalRequest) =>
    service.openWslTerminal(request)
  )
  ipcMainHandle('settings:set-package-mirror', (_event, request: SetPackageMirrorRequest) =>
    snapshotCommits.projectAfter(service.setPackageMirror(request))
  )
  ipcMainHandle('settings:set-network-proxy', (_event, request: SetNetworkProxyRequest) =>
    snapshotCommits.projectAfter(service.setNetworkProxy(request))
  )
  ipcMainHandle('settings:set-notebook-network', (_event, request: SetNotebookNetworkRequest) =>
    snapshotCommits.projectAfter(service.setNotebookNetwork(request))
  )
  ipcMainHandle('settings:install-notebook-network', () => service.installNotebookNetwork())
  ipcMainHandle('settings:cancel-notebook-network-setup', () =>
    service.cancelNotebookNetworkSetup()
  )
  ipcMainHandle('settings:remove-notebook-network', () => service.removeNotebookNetwork())

  ipcMainHandle('settings:list-skill-sources', () => service.listSkillSources())
  ipcMainHandle('settings:add-skill-source', (_event, request: AddSkillSourceRequest) =>
    service.addSkillSource(request)
  )
  ipcMainHandle('settings:remove-skill-source', (_event, request: RemoveSkillSourceRequest) =>
    service.removeSkillSource(request)
  )
  ipcMainHandle('settings:list-skills', () => service.listSkills())
  ipcMainHandle(
    'settings:list-skill-marketplace',
    (_event, request?: SkillMarketplaceCatalogRequest) => service.listSkillMarketplace(request)
  )
  ipcMainHandle('settings:list-skill-marketplace-sources', () =>
    service.listSkillMarketplaceSources()
  )
  ipcMainHandle(
    'settings:inspect-skill-marketplace-source',
    (_event, request: InspectSkillMarketplaceSourceRequest) =>
      service.inspectSkillMarketplaceSource(request)
  )
  ipcMainHandle(
    'settings:add-skill-marketplace-source',
    (_event, request: AddSkillMarketplaceSourceRequest) =>
      service.addSkillMarketplaceSource(request)
  )
  ipcMainHandle(
    'settings:remove-skill-marketplace-source',
    (_event, request: RemoveSkillMarketplaceSourceRequest) =>
      service.removeSkillMarketplaceSource(request)
  )
  ipcMainHandle('settings:get-skill-marketplace-batch', () => service.getSkillMarketplaceBatch())
  ipcMainHandle('settings:stop-skill-marketplace-batch', (_event, id: string) =>
    service.stopSkillMarketplaceBatch(id)
  )
  ipcMainHandle(
    'settings:start-skill-marketplace-batch',
    (_event, request: SkillMarketplaceBatchRequest) =>
      workflows.skills.startSkillMarketplaceBatch(request)
  )
  ipcMainHandle(
    'settings:install-skill-marketplace',
    (_event, request: SkillMarketplaceInstallRequest) =>
      workflows.skills.installSkillMarketplace(request)
  )
  ipcMainHandle(
    'settings:get-skill-marketplace-detail',
    (_event, request: SkillMarketplaceDetailRequest) => service.getSkillMarketplaceDetail(request)
  )
  ipcMainHandle('settings:get-github-token-status', () => service.getGitHubTokenStatus())
  ipcMainHandle('settings:save-github-token', (_event, request: SaveGitHubTokenRequest) =>
    service.saveGitHubToken(readGitHubToken(request))
  )
  ipcMainHandle('settings:remove-github-token', () => service.removeGitHubToken())
  ipcMainHandle('settings:get-skill-detail', (_event, id: string) => service.getSkillDetail(id))
  ipcMainHandle('settings:resolve-skill-document', (_event, request: ResolveSkillDocumentRequest) =>
    service.resolveSkillDocument(request)
  )
  ipcMainHandle('settings:export-skill', (event, request: ExportSkillRequest) =>
    fileCommands.exportSkill({
      callerContext: callerContextForEvent(event),
      callerLease: callerLeaseForEvent(event),
      args: [request]
    })
  )
  ipcMainHandle('settings:set-skill-enabled', (_event, request: SetSkillEnabledRequest) =>
    workflows.skills.setSkillEnabled(request)
  )
  ipcMainHandle('settings:set-skills-enabled', (_event, request: SetSkillsEnabledRequest) =>
    workflows.skills.setSkillsEnabled(request)
  )
  ipcMainHandle('settings:create-skill', (_event, request: CreateSkillRequest) =>
    workflows.skills.createSkill(request)
  )
  ipcMainHandle('settings:update-skill', (_event, request: UpdateSkillRequest) =>
    workflows.skills.updateSkill(request)
  )
  ipcMainHandle('settings:delete-skill', (_event, request: DeleteSkillRequest) =>
    workflows.skills.deleteSkill(request)
  )
  ipcMainHandle('settings:import-skill', (_event, request: ImportSkillRequest) =>
    workflows.skills.importSkill(request)
  )
  ipcMainHandle('settings:import-skill-zip', (_event, request: ImportSkillZipRequest) =>
    workflows.skills.importSkillZip(request)
  )
  ipcMainHandle('settings:import-skill-zip-batch', (_event, request: ImportSkillZipBatchRequest) =>
    workflows.skills.importSkillZipBatch(request)
  )
  ipcMainHandle('settings:preview-skill-zip', (_event, request: PreviewSkillZipRequest) =>
    service.previewSkillZip(request)
  )
  ipcMainHandle('settings:preview-github-skill', (_event, request: PreviewGitHubSkillRequest) =>
    service.previewGitHubSkill(request)
  )
  ipcMainHandle('settings:scan-repo-skills', (_event, request: ScanRepoRequest) =>
    service.scanRepoSkills(request)
  )
  // Lists the generic global skill source plus the active framework's source. Read-only — the
  // renderer submits checked source-id/slug pairs through the batch import handler below.
  ipcMainHandle('settings:list-agent-home-skills', () => service.listAgentHomeSkills())
  ipcMainHandle(
    'settings:preview-agent-home-skill',
    (_event, request: PreviewAgentHomeSkillRequest) => service.previewAgentHomeSkill(request)
  )
  ipcMainHandle(
    'settings:import-agent-home-skills',
    (_event, request: ImportAgentHomeSkillsRequest) =>
      workflows.skills.importAgentHomeSkills(request)
  )

  ipcMainHandle('settings:list-connectors', () => service.listConnectors())
  ipcMainHandle('settings:retry-connector-projection', () =>
    workflows.connectors.retryConnectorProjection()
  )
  ipcMainHandle('settings:retry-custom-server', (_event, request: DisconnectCustomServerRequest) =>
    workflows.connectors.retryCustomServer(request)
  )
  ipcMainHandle('settings:preview-custom-server-template-export', (_event, id: string) =>
    service.previewCustomServerTemplateExport(id)
  )
  ipcMainHandle(
    'settings:select-custom-server-template',
    (event, request?: SelectCustomServerTemplateRequest) =>
      fileCommands.selectTemplate({
        callerContext: callerContextForEvent(event),
        callerLease: callerLeaseForEvent(event),
        args: [request]
      })
  )
  ipcMainHandle(
    'settings:export-custom-server-template',
    (event, request: ExportCustomServerTemplateRequest) =>
      fileCommands.exportTemplate({
        callerContext: callerContextForEvent(event),
        callerLease: callerLeaseForEvent(event),
        args: [request]
      })
  )
  ipcMainHandle('settings:get-connector-detail', (_event, id: string) =>
    service.getConnectorDetail(id)
  )
  ipcMainHandle('settings:set-connector-enabled', (_event, request: SetConnectorEnabledRequest) =>
    workflows.connectors.setConnectorEnabled(request)
  )
  ipcMainHandle(
    'settings:set-connector-auto-allow',
    (_event, request: SetConnectorAutoAllowRequest) =>
      workflows.connectors.setConnectorAutoAllow(request)
  )
  ipcMainHandle('settings:set-tool-permission', (_event, request: SetToolPermissionRequest) =>
    workflows.connectors.setToolPermission(request)
  )
  ipcMainHandle('settings:set-ncbi-credentials', (_event, request: SetNcbiCredentialsRequest) =>
    workflows.connectors.setNcbiCredentials(request)
  )
  ipcMainHandle('settings:get-speech-models', () => service.speechModels.snapshot())
  ipcMainHandle('settings:update-speech-models', (_event, request) =>
    service.speechModels.mutate(request)
  )
  ipcMainHandle('settings:test-speech-model', (event, request) =>
    service.speechModels.test(String(event.sender.id), request, callerLeaseForEvent(event).signal)
  )
  ipcMainHandle('settings:cancel-speech-test', (event, request) =>
    service.speechModels.cancel(String(event.sender.id), request)
  )
  ipcMainHandle('settings:test-image-model', (_event, request) => service.imageModels.test(request))
  ipcMainHandle('settings:refresh-image-model-catalog', (_event, request) =>
    service.imageModels.refreshCatalog(request)
  )
  ipcMainHandle('settings:get-image-models', () => service.imageModels.snapshot())
  ipcMainHandle('settings:update-image-models', (_event, request) =>
    service.imageModels.mutate(request)
  )
  ipcMainHandle('settings:get-classification', () => service.classification.snapshot())
  ipcMainHandle('settings:update-classification', (_event, request) =>
    service.classification.mutate(request)
  )
  ipcMainHandle('settings:test-classification', (_event, request) =>
    service.classification.probe(request)
  )
  ipcMainHandle('settings:list-device-credentials', () =>
    workflows.connectors.listDeviceCredentials()
  )
  ipcMainHandle(
    'settings:create-device-credential',
    (_event, request: CreateDeviceCredentialRequest) =>
      workflows.connectors.createDeviceCredential(request)
  )
  ipcMainHandle(
    'settings:update-device-credential',
    (_event, request: UpdateDeviceCredentialRequest) =>
      workflows.connectors.updateDeviceCredential(request)
  )
  ipcMainHandle(
    'settings:remove-device-credential',
    (_event, request: RemoveDeviceCredentialRequest) =>
      workflows.connectors.removeDeviceCredential(request)
  )
  ipcMainHandle(
    'settings:authenticate-device-credential',
    (_event, request: DeviceCredentialAuthenticationRequest) =>
      workflows.connectors.authenticateDeviceCredential(request)
  )
  ipcMainHandle(
    'settings:cancel-device-credential-authentication',
    (_event, request: DeviceCredentialAuthenticationRequest) =>
      workflows.connectors.cancelDeviceCredentialAuthentication(request)
  )
  ipcMainHandle(
    'settings:disconnect-device-credential',
    (_event, request: DeviceCredentialAuthenticationRequest) =>
      workflows.connectors.disconnectDeviceCredential(request)
  )
  ipcMainHandle(
    'settings:set-openalex-credential',
    (_event, request: SetOpenAlexCredentialRequest) =>
      workflows.connectors.setOpenAlexCredential(request)
  )
  ipcMainHandle(
    'settings:validate-openalex-credential',
    (_event, request: ValidateOpenAlexCredentialRequest) =>
      workflows.connectors.validateOpenAlexCredential(request)
  )
  ipcMainHandle('settings:add-custom-server', (_event, request: AddCustomServerRequest) =>
    workflows.connectors.addCustomServer(request)
  )
  ipcMainHandle(
    'settings:set-custom-server-enabled',
    (_event, request: SetCustomServerEnabledRequest) =>
      workflows.connectors.setCustomServerEnabled(request)
  )
  ipcMainHandle('settings:remove-custom-server', (_event, request: RemoveCustomServerRequest) =>
    workflows.connectors.removeCustomServer(request)
  )
  ipcMainHandle('settings:update-custom-server', (_event, request: UpdateCustomServerRequest) =>
    workflows.connectors.updateCustomServer(request)
  )
  ipcMainHandle(
    'settings:authenticate-custom-server',
    (_event, request: AuthenticateCustomServerRequest) =>
      workflows.connectors.authenticateCustomServer(request)
  )
  ipcMainHandle(
    'settings:cancel-custom-server-authentication',
    (_event, request: AuthenticateCustomServerRequest) =>
      workflows.connectors.cancelCustomServerAuthentication(request)
  )
  ipcMainHandle(
    'settings:disconnect-custom-server',
    (_event, request: AuthenticateCustomServerRequest) =>
      workflows.connectors.disconnectCustomServer(request)
  )
  // Compute file browser bookmarks: keyed by provider_id in settings.computeBookmarks.
  ipcMainHandle('compute:bookmarks:get', (_event, providerId: string) =>
    service.getComputeBookmarks(providerId)
  )
  ipcMainHandle('compute:bookmarks:set', (_event, providerId: string, folders: string[]) =>
    service.setComputeBookmarks(providerId, folders)
  )
}

export { SETTINGS_INSTALL_LOG_CHANNEL, registerSettingsIpcHandlers }
