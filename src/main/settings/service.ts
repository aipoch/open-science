import type { RestoreCodexSubscriptionTransportRequest } from '../../shared/settings-types'
import { TeamSkillService } from '../team-skills/service'
import type { CodeBuddyAccountRequest } from '../../shared/codebuddy-subscription'
import { ProviderAcpValidator } from './provider-acp-validation'
import { SkillSourceRepository } from '../skills/source-repository'
import type {
  SavedSkillSource,
  AddSkillSourceRequest,
  RemoveSkillSourceRequest
} from '../../shared/skill-sources'
import { SkillReleaseInstallConflict as MarketplaceInstallConflict } from '@aipoch/skills'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  BootstrapError,
  bootstrapRequestSchema,
  type BootstrapResult
} from '../../shared/bootstrap'
import type {
  PrivateDestinationRequest,
  PrivateDestinationReview
} from '../../shared/notebook-network-settings'
import {
  OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID,
  type AddSkillMarketplaceSourceRequest,
  type InspectSkillMarketplaceSourceRequest,
  type RemoveSkillMarketplaceSourceRequest,
  type SkillMarketplaceBatchRequest,
  type SkillMarketplaceCatalog,
  type SkillMarketplaceCatalogRequest,
  type SkillMarketplaceDetail,
  type SkillMarketplaceDetailRequest,
  type SkillMarketplaceInstallRequest,
  type SkillMarketplaceInstallResult,
  type SkillMarketplaceResult,
  type SkillMarketplaceSourceCandidate,
  type SkillMarketplaceSourceView
} from '../../shared/skill-marketplace'
import type { SpecialistListItem } from '../../shared/specialist'
import { netFetchWithManualRedirect } from '../network-fetch'
import { getProjectDbClient } from '../projects/prisma-client'
import { policyForSkillMarketplaceEntry } from '../skill-marketplace/installation'
import { SkillMarketplaceInstallQueue } from '../skill-marketplace/install-queue'
import { SkillMarketplaceService } from '../skill-marketplace/service'
import { SkillMarketplaceSourceRepository } from '../skill-marketplace/source-repository'
import { attachSkillDiagnostics } from '../skills/diagnostics'
import { ClaudeCodeSkillMaterializer } from '../skills/materializer'
import { ClassificationSettingsOwner } from './classification-settings'
import { ClassificationUsageRecorder } from './classification-usage'
import { ProviderRuntimeHealthOwner } from './provider-runtime-health-owner'
import type {
  ListTeamCasesQuery,
  TeamCaseDetail,
  TeamCaseDownloadTicket,
  TeamCasesPage
} from '../../shared/team-cases'
import { TeamAccountOwner } from './team-account-owner'
import type { UploadTeamCaseInput } from './team-api'
import { ProviderTransportOwner } from './provider-transport-owner'
import type { ResponsesReasoningReplayStore } from './responses-reasoning-replay-store'
import { providerNetworkDestinationIsTrusted } from '../../shared/provider-network-authorization'
import {
  HarnessSessionOwner,
  type HarnessSession,
  type HarnessSessionRequest
} from './harness-session-owner'

import {
  createLogger,
  diagnosticErrorFields,
  startDiagnosticOperation,
  type Logger
} from '@aipoch/diagnostics/node'
import type { BundledSkill, SkillRegistry } from '@aipoch/skills'
import type {
  AgentHomeSkillView,
  SkillBundlePreviewResult,
  SkillSource
} from '@aipoch/skills/document'
import { SAFE_SKILL_NAME, parseFrontmatter } from '@aipoch/skills/document'
import type { FetchLike, SkillExportArchive } from '@aipoch/skills/sources'
import { SKILL_IMPORT_LIMITS } from '@aipoch/skills/sources'
import type { GrantedLocalRoot } from '../../shared/local-fs'
import type { PackageMirror } from '../../shared/mirror'
import type { ReasoningEffort } from '../../shared/model-preference-contract'
import type { ResolvedReasoningEffort } from '@aipoch/providers'
import type { NetworkProxySettings } from '../../shared/network-proxy'
import type { NotebookLanguage } from '../../shared/notebook-language-contract'
import type { NotebookNetworkStatus } from '../../shared/notebook-network'
import type { NotebookNetworkSettings } from '../../shared/notebook-network-settings'
import type { RuntimeEnablement } from '../../shared/notebook-runtime'
import type { PermissionProfileId } from '../../shared/permission-profiles'
import type {
  TeamCheckRequest,
  TeamSignInChallenge,
  TeamView,
  SetTeamServerRequest
} from '../../shared/team'
import { TEAM_PROVIDER_ID } from '../../shared/team'

import type {
  AddCustomServerRequest,
  AppIconVariant,
  ClaudeDetectResult,
  ClaudeInstallEvent,
  ClaudeInstallResult,
  ConnectorDetailView,
  ConnectorTemplateExportPreview,
  ConnectorTemplatePreview,
  ConnectorsSnapshot,
  CreateDeviceCredentialRequest,
  CreateDeviceCredentialResult,
  CreateSkillRequest,
  DeleteSkillRequest,
  DeviceCredentialAuthenticationRequest,
  DeviceCredentialsSnapshot,
  EnvironmentCheckResult,
  GitHubTokenStatus,
  ImportAgentHomeSkillsRequest,
  ImportAgentHomeSkillsResult,
  ImportSkillRequest,
  ImportSkillResult,
  ImportSkillZipBatchRequest,
  ImportSkillZipBatchResult,
  ImportSkillZipRequest,
  InstallClaudeRequest,
  InstallCodeBuddyRequest,
  InstallPiRequest,
  InstallCodexRequest,
  InstallOpencodeRequest,
  OpenAlexCredentialValidation,
  PreviewAgentHomeSkillRequest,
  PreviewGitHubSkillRequest,
  PreviewSkillZipRequest,
  ProjectFilesFilterPreference,
  ProviderDeletionScenarioModelHandling,
  ReadinessPreflight,
  RefreshProviderModelsRequest,
  RefreshProviderModelsResult,
  RemoveCustomServerRequest,
  RemoveDeviceCredentialRequest,
  ResolveSkillDocumentRequest,
  ResolvedSkillDocument,
  ReviewerModelConfiguration,
  PromptOptimizationModelConfiguration,
  SaveValidatedProviderResult,
  ScanRepoRequest,
  ScanRepoResult,
  SessionDetailsModelConfiguration as SessionDetailsModel,
  SetAgentRoutingRequest,
  SetConnectorAutoAllowRequest,
  SetConnectorEnabledRequest,
  SetCustomServerEnabledRequest,
  SetNcbiCredentialsRequest,
  SetNetworkProxyRequest,
  SetNotebookNetworkRequest,
  SetOpenAlexCredentialRequest,
  SetPackageMirrorRequest,
  SetSkillEnabledRequest,
  SetSkillsEnabledRequest,
  SetToolPermissionRequest,
  SettingsSnapshot,
  SkillDetailView,
  SkillImportPreviewContent,
  SkillView,
  SubagentModelConfiguration,
  UpdateCustomServerRequest,
  UpdateDeviceCredentialRequest,
  UpdateSkillRequest,
  UpsertProviderRequest,
  ValidateOpenAlexCredentialRequest,
  ValidateProviderRequest,
  ValidateProviderResult,
  VisionModelConfiguration as VisionModel
} from '../../shared/settings'
import {
  isCodexSubscriptionProvider,
  isProviderUsableByFramework
} from '../../shared/settings-runtime'
import { KILO_FREE_MODEL_ID } from '../../shared/provider-model-catalog'
import type { CloseActionPreference } from '../../shared/window-controls'
import type {
  InstallMissingWslDependenciesRequest,
  InstallWslDistroRequest,
  LocalShellRuntimePreference,
  OpenWslTerminalRequest,
  SelectWslProfileRequest,
  SwitchToPowerShellResult,
  UseWsl2BashResult,
  Wsl2BashPreviewStatus,
  WslPlatformInstallResult,
  WslSelection,
  WslSetupConversationBootstrap,
  WslSetupSnapshot,
  WslSetupStatus,
  WslSupportHandoff
} from '../../shared/wsl-setup'
import {
  DEFAULT_AGENT_FRAMEWORK_ID,
  getAgentFramework,
  type AgentFrameworkId,
  type AgentModelChangeTarget,
  type ResolvedAgentBackend
} from '../agent-framework'
import { CONNECTOR_CATALOG } from '../connectors/catalog'
import { connectorSkillSourceDir } from '../connectors/provision'
import { ALL_CONNECTOR_IDS } from '../connectors/registry'
import { renderSkillDoc } from '../connectors/skill-doc'
import { SkillCatalogModule, type SkillCatalogEntry } from '../skills/catalog'
import { broadcastToRenderers } from '../renderer-broadcast'
import { resourceActivity } from '../resource-diagnostics/activity'
import { TeamNotificationSyncService } from './team-notifications'
import type {
  TeamAnnouncementDetailResult,
  TeamAnnouncementMarkReadResult,
  TeamNotificationSnapshot
} from '../../shared/team-notifications'
import { UserSkillRepository } from '../skills/user-skill-repository'
import { resolveConfigRoot } from '../storage-root'
import { wsl2BashPreviewStatus } from '../wsl/wsl2-preview-gate'
import {
  AgentRuntimeManager,
  type AgentRuntimeManagerOptions,
  type ExecuteClaudeProbe
} from './agent-runtime-manager'
import {
  AgentBackendResolver,
  type AgentBackendResolutionContext,
  type AgentBackendSelection,
  type ExplicitAgentBackendTarget
} from './backend-resolver'
import type { ClaudeDetectDeps } from './claude-detect'
import type { ClaudeIsolatedAuthControllerPort } from './claude-isolated-auth'
import type { ClaudeSharedAuthControllerPort } from './claude-shared-auth'
import type { CodeBuddyDetectDeps } from './codebuddy-detect'
import type { CodexAuthControllerPort } from './codex-auth'
import type { CodexDetectDeps } from './codex-detect'
import type {
  CustomServerRuntimeProjectionProvider,
  DeviceCredentialConsumerMutation
} from './connector-settings'
import type { ConnectorTemplateExport } from './connector-template'
import { ConnectorSettingsModule, type CustomServerSecurityChangeGuard } from './connector-settings'
import { getCredentialStore } from './credential-store-mode'
import {
  encryptKey,
  isCredentialStorageAvailable,
  isEncryptionAvailable,
  tryDecryptKey
} from './crypto'
import { DeviceCredentialStore, type ResolvedOAuthDeviceCredential } from './device-credentials'
import { createSettingsIdSequence } from './id-sequence'
import type { LocalShellRuntimeMutation } from './local-shell-runtime-mutation'
import type { InstallManagedClaudeOptions, ManagedInstallOutcome } from './managed-claude'
import type { InstallManagedCodexOptions, ManagedCodexInstallOutcome } from './managed-codex'
import type { InstallManagedOpencodeOptions } from './managed-opencode'
import { NetworkProxySettingsOwner } from './network-proxy-settings-owner'
import { NotebookNetworkSettingsOwner } from './notebook-network-settings-owner'
import { NotebookRuntimeSettingsModule } from './notebook-runtime-settings'
import type { OpencodeDetectDeps } from './opencode-detect'
import { PackageMirrorSettingsOwner } from './package-mirror-settings-owner'
import { SettingsPreferencesModule, type SetDataRootOptions } from './preferences'
import { ProviderAccountsModule } from './provider-accounts'
import { getUserClaudeConfigDir } from './provider-env'
import { SettingsRepository } from './repository'
import { ScenarioModelOwner, createScenarioModels } from './scenario-model-owner'
import { SettingsInstallCoordinator } from './settings-install-coordinator'
import { buildSettingsSnapshot } from './settings-view'
import type { SystemProxyEnvironment } from './system-proxy'
import type { StoredConnectors, StoredCustomMcpOAuthState, StoredSettings } from './types'

// Outcome of uninstalling a managed runtime. `activeBackendAffected` is true only when the removed
// runtime backed the active framework, so the IPC layer reconnects the agent for that case alone —
// removing the inactive framework's runtime leaves the live agent untouched.
export type UninstallResult = {
  snapshot: SettingsSnapshot
  activeBackendAffected: boolean
}

export type SettingsServiceOptions = {
  reasoningReplayStore?: () => ResponsesReasoningReplayStore
  repository?: SettingsRepository
  configRoot?: string
  installCoordinator?: SettingsInstallCoordinator
  // Packaged main entry reused as the isolated stdio Skill runtime MCP child.
  skillRuntimeMcpEntryPath?: string
  log?: Logger
  detectDeps?: ClaudeDetectDeps
  opencodeDetectDeps?: OpencodeDetectDeps
  codebuddyDetectDeps?: CodeBuddyDetectDeps
  // Reserves the authenticated loopback HTTP port exposed by `opencode acp`. Injectable so settings
  // tests do not bind real sockets.
  allocateOpenCodeUsagePort?: () => Promise<number>
  codexDetectDeps?: CodexDetectDeps
  // The machine's own Claude config dir, used by the shared provider for auth/spawn and scanned as a
  // user skill source. Injectable so tests don't touch the real ~/.claude.
  userClaudeDir?: string
  // The machine's own Codex config dir, scanned for installed skills; injectable like userClaudeDir.
  userCodexDir?: string
  // The framework-neutral Agents config dir. Codex and other compatible agents discover skills
  // under ~/.agents/skills; it is scanned regardless of the active framework.
  userAgentsDir?: string
  skillRegistry?: SkillRegistry
  userSkills?: UserSkillRepository
  withUserSkillRecoveryBarrier?: <T>(operation: () => Promise<T>) => Promise<T>
  githubFetch?: FetchLike
  readMarketplaceSpecialists?: () => Promise<SpecialistListItem[]>
  withMarketplaceImpactLock?: <T>(operation: () => Promise<T>) => Promise<T>
  // OpenAlex validation transport. Production injects Electron net.fetch so proxy settings apply.
  onProviderHealthChanged?: () => Promise<void>
  // Fired after a background Team status change so the renderer receives a fresh settings snapshot.
  onTeamStateChanged?: () => Promise<void>
  onNotebookNetworkDomainAllowed?: () => Promise<void>
  openAlexFetch?: typeof fetch
  // One-shot Claude command runner, injectable so validation tests can inspect the exact auth env.
  executeClaudeProbe?: ExecuteClaudeProbe
  // One-shot managed Claude installer, injectable so tests avoid real network/fs.
  installManagedClaudeImpl?: (
    options: InstallManagedClaudeOptions
  ) => Promise<ManagedInstallOutcome>
  // Same for the managed OpenCode installer.
  installManagedClaudeAcpImpl?: AgentRuntimeManagerOptions['installManagedClaudeAcpImpl']
  installManagedOpencodeImpl?: (
    options: InstallManagedOpencodeOptions
  ) => Promise<ManagedInstallOutcome>
  installManagedCodexImpl?: (
    options: InstallManagedCodexOptions
  ) => Promise<ManagedCodexInstallOutcome>
  installManagedPiImpl?: AgentRuntimeManagerOptions['installManagedPiImpl']
  probeRegistry?: AgentRuntimeManagerOptions['probeRegistry']
  codexAuth?: CodexAuthControllerPort
  // Resolves the user's current native/PAC proxy for Codex subscription traffic. Injectable so
  // tests do not depend on the host machine's Electron session configuration.
  resolveCodexProxyEnvironment?: () => Promise<SystemProxyEnvironment | undefined>
  // Projects a persisted proxy preference into the live Electron Session and future child process
  // environment. Tests omit it to keep SettingsService free of host-global side effects.
  applyNetworkProxy?: (settings: NetworkProxySettings) => Promise<void>
  // Runs the settings commit while interpreter teardown and new execution admission are fenced.
  withNotebookFolderPolicyChange?: (commit: () => Promise<void>) => Promise<void>
  // Applies a committed Notebook egress policy to live kernels without requiring a restart.
  applyNotebookNetwork?: (settings: NotebookNetworkSettings) => Promise<void>
  validatePackageMirror?: (settings: SetPackageMirrorRequest) => Promise<void>
  applyPackageMirror?: (settings: PackageMirror) => Promise<void>
  beforePackageMirrorCaBundleChange?: () => Promise<void>
  getNotebookNetworkStatus?: () => Promise<NotebookNetworkStatus>
  installNotebookNetwork?: () => Promise<{ cancelled: boolean }>
  cancelNotebookNetworkSetup?: () => boolean
  removeNotebookNetwork?: () => Promise<{ cancelled: boolean }>
  refreshNotebookShellCapabilities?: () => Promise<void>
  wslSetup?: {
    getStatus?(): WslSetupStatus
    reconcileInterruptedOperation?(): Promise<WslSetupStatus>
    probe(): Promise<WslSetupSnapshot>
    installPlatform(): Promise<WslPlatformInstallResult>
    installMissingDependencies(expectedRevision: number): Promise<WslSetupSnapshot>
    select(request: SelectWslProfileRequest): Promise<WslSetupSnapshot>
    installRecommendedDistro(distro?: string): Promise<WslSetupSnapshot>
    openTerminal(request: OpenWslTerminalRequest): Promise<WslSetupSnapshot>
    createSupportHandoff(): Promise<WslSupportHandoff>
    requireLatestReadySelection(): Promise<WslSelection>
  }
  wslSetupSessions?: { mintLocalToken(): string }
  ensureDefaultWslSetupWorkspace?: () => Promise<void>
  wsl2PreviewStatus?: () => Wsl2BashPreviewStatus
  // Encrypted-token controller for claude-isolated; default-constructed against this.configRoot
  // when omitted. Storage is delegated to the host's SettingsRepository + encrypt/tryDecryptKey
  // pipeline, mirroring how CodexAuthController delegates to openCodexAuthSession.
  claudeIsolatedAuth?: ClaudeIsolatedAuthControllerPort
  // Browser OAuth controller for claude-shared; default-constructed when omitted. Calls
  // `claude auth login --claudeai` to open the browser and stores credentials in ~/.claude.
  claudeSharedAuth?: ClaudeSharedAuthControllerPort
}

// Orchestrates the settings units (repository + crypto + detect/install + validate) behind one
// object shared by the settings IPC handlers and the ACP runtime. Secrets are decrypted here only
// transiently; nothing that leaves this object (views, spawn config aside) carries plaintext.
class SettingsService {
  private readonly skillMarketplace: SkillMarketplaceService
  private readonly skillMarketplaceQueue = new SkillMarketplaceInstallQueue({
    retainSnapshot: (request) => this.skillMarketplace.retainSnapshot(request),
    install: (request, signal) => this.performSkillMarketplaceInstall(request, false, signal),
    refresh: () => this.skills.refreshMarketplace()
  })

  listSkillMarketplaceSources(): Promise<SkillMarketplaceSourceView[]> {
    return this.skillMarketplace.listSources()
  }

  inspectSkillMarketplaceSource(
    request: InspectSkillMarketplaceSourceRequest,
    callerId?: string
  ): Promise<SkillMarketplaceSourceCandidate> {
    return this.skillMarketplace.inspectSource(request, callerId)
  }

  addSkillMarketplaceSource(
    request: AddSkillMarketplaceSourceRequest,
    callerId?: string
  ): Promise<SkillMarketplaceSourceView> {
    return this.skillMarketplace.addSource(request, callerId)
  }

  removeSkillMarketplaceSource(request: RemoveSkillMarketplaceSourceRequest): Promise<boolean> {
    return this.skillMarketplace.removeSource(request)
  }

  startSkillMarketplaceBatch(
    request: SkillMarketplaceBatchRequest,
    notifyChanged: () => void
  ): ReturnType<SkillMarketplaceInstallQueue['start']> {
    return this.skillMarketplaceQueue.start(request, notifyChanged)
  }

  getSkillMarketplaceBatch(): ReturnType<SkillMarketplaceInstallQueue['get']> {
    return this.skillMarketplaceQueue.get()
  }

  stopSkillMarketplaceBatch(id: string): boolean {
    return this.skillMarketplaceQueue.stop(id)
  }

  async listSkillMarketplace(
    request?: SkillMarketplaceCatalogRequest
  ): Promise<SkillMarketplaceResult<SkillMarketplaceCatalog>> {
    const result = await this.skillMarketplace.list(request)
    if (!result.ok) return result
    return {
      ok: true,
      value: {
        ...result.value,
        installations: await this.skills.marketplaceInstallations(result.value.entries)
      }
    }
  }

  async getSkillMarketplaceDetail(
    request: SkillMarketplaceDetailRequest
  ): Promise<SkillMarketplaceResult<SkillMarketplaceDetail>> {
    const parsed = z
      .strictObject({
        snapshotId: z.string().regex(/^[a-f0-9]{64}$/),
        id: z
          .string()
          .min(1)
          .max(256)
          .refine(
            (value) => !value.includes('\0') && !value.includes('\r') && !value.includes('\n')
          ),
        sourceId: z.string().min(1).max(128).optional(),
        previewUpdate: z.boolean().optional()
      })
      .refine(
        (value) =>
          (value.sourceId && value.sourceId !== OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID) ||
          /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.id)
      )
      .safeParse(request)
    if (!parsed.success) return { ok: false, error: 'snapshot-unavailable' }
    const identity: SkillMarketplaceDetailRequest = {
      snapshotId: parsed.data.snapshotId,
      id: parsed.data.id,
      ...(parsed.data.sourceId ? { sourceId: parsed.data.sourceId } : {})
    }
    const result = await this.skillMarketplace.detail(identity)
    if (!result.ok) return result
    let updatePreview: SkillMarketplaceDetail['updatePreview']
    if (parsed.data.previewUpdate) {
      const downloaded = await this.skillMarketplace.download(identity)
      if (!downloaded.ok) return downloaded
      try {
        updatePreview = await this.skills.previewMarketplaceUpdate(downloaded.value)
      } catch (error) {
        return {
          ok: true,
          value: {
            ...result.value,
            installation: {
              kind: 'conflict',
              reason:
                error instanceof MarketplaceInstallConflict
                  ? error.reason
                  : 'installation-unverifiable'
            }
          }
        }
      }
    }
    const isSubscribed = Boolean(
      result.value.entry.sourceId &&
      result.value.entry.sourceId !== OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID
    )
    let installation = isSubscribed
      ? await this.skills.marketplaceInstallation(
          result.value.entry.installationKey ??
            result.value.entry.skillName ??
            result.value.entry.id,
          result.value.entry.version,
          undefined,
          undefined,
          policyForSkillMarketplaceEntry(result.value.entry)
        )
      : await this.skills.marketplaceInstallation(
          result.value.entry.installationKey ?? result.value.entry.id,
          result.value.entry.version
        )
    if (
      installation.kind === 'not-installed' &&
      (result.value.entry.skillName ?? result.value.entry.id) !== result.value.entry.installationKey
    ) {
      installation = await this.skills.marketplaceInstallation(
        result.value.entry.skillName ?? result.value.entry.id,
        result.value.entry.version,
        undefined,
        undefined,
        policyForSkillMarketplaceEntry(result.value.entry)
      )
    }
    return {
      ok: true,
      value: {
        ...result.value,
        ...(updatePreview ? { updatePreview } : {}),
        installation
      }
    }
  }

  async installSkillMarketplace(
    request: SkillMarketplaceInstallRequest
  ): Promise<SkillMarketplaceInstallResult> {
    return this.performSkillMarketplaceInstall(request, true)
  }

  private async performSkillMarketplaceInstall(
    request: SkillMarketplaceInstallRequest,
    refresh: boolean,
    signal?: AbortSignal
  ): Promise<SkillMarketplaceInstallResult> {
    const parsed = z
      .strictObject({
        snapshotId: z.string().regex(/^[a-f0-9]{64}$/),
        id: z
          .string()
          .min(1)
          .max(256)
          .refine(
            (value) => !value.includes('\0') && !value.includes('\r') && !value.includes('\n')
          ),
        sourceId: z.string().min(1).max(128).optional(),
        expectedVersion: z.string().min(1).max(128).nullable(),
        updateToken: z.string().uuid().optional()
      })
      .refine(
        (value) =>
          (value.sourceId && value.sourceId !== OFFICIAL_SKILL_MARKETPLACE_SOURCE_ID) ||
          /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.id)
      )
      .safeParse(request)
    if (!parsed.success) return { ok: false, error: 'conflict' }
    const { expectedVersion, updateToken, ...identity } = parsed.data
    const downloaded = await this.skillMarketplace.download(identity, signal)
    if (!downloaded.ok) return downloaded
    try {
      signal?.throwIfAborted()
      const result: {
        id: string
        status: 'imported' | 'unchanged' | 'updated'
        refreshFailed?: boolean
      } = refresh
        ? await this.skills.installMarketplace(downloaded.value, expectedVersion, updateToken)
        : await this.skills.installMarketplacePackage(
            downloaded.value,
            expectedVersion,
            updateToken
          )
      return {
        ok: true,
        value: {
          id: result.id,
          status: result.status,
          version: downloaded.value.receipt.version,
          ...(result.refreshFailed ? { refreshFailed: true } : {})
        }
      }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof MarketplaceInstallConflict ? 'conflict' : 'installation-failed',
        ...(error instanceof MarketplaceInstallConflict ? { reason: error.reason } : {})
      }
    }
  }

  readonly classification: ClassificationSettingsOwner
  private readonly repository: SettingsRepository
  private readonly preferences: SettingsPreferencesModule
  private readonly notebookRuntimeSettings: NotebookRuntimeSettingsModule
  private readonly skills: SkillCatalogModule
  private readonly connectors: ConnectorSettingsModule
  private readonly teamSkills: TeamSkillService
  private readonly teamNotifications: TeamNotificationSyncService
  private readonly team: TeamAccountOwner
  private readonly providers: ProviderAccountsModule
  private readonly deviceCredentials: DeviceCredentialStore
  private readonly runtimeManager: AgentRuntimeManager
  private readonly installCoordinator: SettingsInstallCoordinator
  private readonly providerAcpValidator: ProviderAcpValidator
  private readonly backendResolver: AgentBackendResolver
  private readonly harnessSessions: HarnessSessionOwner
  private readonly scenarioModels: ScenarioModelOwner
  private readonly skillSources: SkillSourceRepository
  private readonly configRoot: string
  private readonly networkProxy: NetworkProxySettingsOwner
  private readonly notebookNetwork: NotebookNetworkSettingsOwner
  private readonly onNotebookNetworkDomainAllowed?: () => Promise<void>
  private readonly withNotebookFolderPolicyChange: (commit: () => Promise<void>) => Promise<void>
  private notebookFolderPolicyWrite: Promise<unknown> = Promise.resolve()
  private readonly packageMirror: PackageMirrorSettingsOwner
  private readonly getNotebookNetworkStatusImpl: () => Promise<NotebookNetworkStatus>
  private readonly installNotebookNetworkImpl: () => Promise<{ cancelled: boolean }>
  private readonly cancelNotebookNetworkSetupImpl: () => boolean
  private readonly removeNotebookNetworkImpl: () => Promise<{ cancelled: boolean }>
  private readonly refreshNotebookShellCapabilities: () => Promise<void>
  private readonly wslSetup?: SettingsServiceOptions['wslSetup']
  private readonly wslSetupSessions?: SettingsServiceOptions['wslSetupSessions']
  private readonly ensureDefaultWslSetupWorkspace?: SettingsServiceOptions['ensureDefaultWslSetupWorkspace']
  private readonly wsl2PreviewStatus: () => Wsl2BashPreviewStatus
  private readonly userClaudeDir: string
  private readonly log: Logger
  private customServerAuthenticator?: (serverId: string) => Promise<void>
  private customServerAuthenticationCanceller?: (serverId: string) => Promise<void>
  private customServerDisconnector?: (serverId: string) => Promise<void>
  private deviceCredentialAuthenticator?: (credentialId: string) => Promise<void>
  private deviceCredentialAuthenticationCanceller?: (credentialId: string) => Promise<void>
  private deviceCredentialDisconnector?: (credentialId: string) => Promise<void>
  private skillDeletionGuard?: (request: DeleteSkillRequest) => Promise<void>

  hasActiveInstall(): boolean {
    return this.installCoordinator.getActiveId() !== undefined
  }

  getActiveInstallId(): string | undefined {
    return this.installCoordinator.getActiveId()
  }

  holdInstallAdmission(): () => void {
    return this.installCoordinator.holdAdmission()
  }

  quiesceAuthentication(): ReturnType<ProviderAccountsModule['quiesceAuthentication']> {
    return this.providers.quiesceAuthentication()
  }

  private readonly detachSkillDiagnostics: () => void

  async dispose(): Promise<void> {
    this.teamNotifications.dispose()
    this.teamSkills.dispose()
    const outcomes = await Promise.allSettled([
      this.skillMarketplaceQueue.dispose(),
      this.providerAcpValidator.dispose(),
      this.providers.dispose(),
      this.team.dispose(),
      this.classification.flushUsage(false),
      this.runtimeManager.dispose(),
      this.harnessSessions.dispose()
    ])
    this.detachSkillDiagnostics()
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') throw outcome.reason
    }
  }

  constructor(options: SettingsServiceOptions = {}) {
    this.configRoot = options.configRoot ?? resolveConfigRoot()
    this.skillSources = new SkillSourceRepository(this.configRoot)
    this.installCoordinator = options.installCoordinator ?? new SettingsInstallCoordinator()
    this.repository = options.repository ?? new SettingsRepository(this.configRoot)
    this.withNotebookFolderPolicyChange =
      options.withNotebookFolderPolicyChange ??
      (async () => {
        throw new Error('Notebook policy lifecycle is not ready.')
      })
    this.classification = new ClassificationSettingsOwner(
      this.repository,
      undefined,
      undefined,
      new ClassificationUsageRecorder(() => getProjectDbClient(this.configRoot))
    )
    this.networkProxy = new NetworkProxySettingsOwner({
      repository: this.repository,
      apply: options.applyNetworkProxy ?? (async () => undefined)
    })
    this.onNotebookNetworkDomainAllowed = options.onNotebookNetworkDomainAllowed
    this.notebookNetwork = new NotebookNetworkSettingsOwner({
      repository: this.repository,
      apply: options.applyNotebookNetwork ?? (async () => undefined)
    })
    this.packageMirror = new PackageMirrorSettingsOwner({
      repository: this.repository,
      validate: options.validatePackageMirror ?? (async () => undefined),
      apply: options.applyPackageMirror ?? (async () => undefined),
      beforeCaBundleChange: options.beforePackageMirrorCaBundleChange
    })
    this.getNotebookNetworkStatusImpl =
      options.getNotebookNetworkStatus ??
      (async () => ({ kind: 'error', reason: 'runtimeFailure' }))
    this.installNotebookNetworkImpl =
      options.installNotebookNetwork ??
      (async () => {
        throw new Error('Notebook network sandbox installation is unavailable.')
      })
    this.removeNotebookNetworkImpl =
      options.removeNotebookNetwork ??
      (async () => {
        throw new Error('Notebook network sandbox removal is unavailable.')
      })
    this.cancelNotebookNetworkSetupImpl = options.cancelNotebookNetworkSetup ?? (() => false)
    this.wslSetup = options.wslSetup
    this.refreshNotebookShellCapabilities =
      options.refreshNotebookShellCapabilities ?? (async () => undefined)
    this.wslSetupSessions = options.wslSetupSessions
    this.ensureDefaultWslSetupWorkspace = options.ensureDefaultWslSetupWorkspace
    this.wsl2PreviewStatus = options.wsl2PreviewStatus ?? wsl2BashPreviewStatus
    this.log = options.log ?? createLogger('settings')
    this.preferences = new SettingsPreferencesModule(this.repository)
    this.notebookRuntimeSettings = new NotebookRuntimeSettingsModule(this.repository)
    this.deviceCredentials = new DeviceCredentialStore(this.configRoot)
    this.connectors = new ConnectorSettingsModule(
      this.repository,
      options.openAlexFetch,
      this.deviceCredentials
    )
    this.userClaudeDir = options.userClaudeDir ?? getUserClaudeConfigDir()
    const userCodexDir = options.userCodexDir ?? join(homedir(), '.codex')
    this.skills = new SkillCatalogModule({
      repository: this.repository,
      storageRoot: this.configRoot,
      userClaudeDir: this.userClaudeDir,
      userCodexDir,
      userAgentsDir: options.userAgentsDir ?? join(homedir(), '.agents'),
      skillRegistry: options.skillRegistry,
      userSkills: options.userSkills,
      withUserSkillRecoveryBarrier: options.withUserSkillRecoveryBarrier,
      readMarketplaceSpecialists: options.readMarketplaceSpecialists,
      withMarketplaceImpactLock: options.withMarketplaceImpactLock,
      githubFetch: options.githubFetch
    })
    this.skillMarketplace = new SkillMarketplaceService(netFetchWithManualRedirect, {
      sourceRepository: new SkillMarketplaceSourceRepository(this.configRoot),
      getGitHubFetch: (tokenOverride) => this.skills.getAuthenticatedGitHubFetch(tokenOverride),
      encryptToken: (plaintext) => encryptKey(plaintext),
      decryptToken: (encrypted) => tryDecryptKey(encrypted),
      onSourceInvalidated: (sourceId) => {
        const batch = this.skillMarketplaceQueue.get()
        if (batch?.sourceId === sourceId) this.skillMarketplaceQueue.stop(batch.id)
      },
      installedEntryIds: async (entries) => {
        const states = await this.skills.marketplaceInstallations(entries)
        return new Set(
          entries.filter(({ id }) => states[id]?.kind === 'installed').map(({ id }) => id)
        )
      }
    })
    const allocateSettingsIdSequence = createSettingsIdSequence()
    this.runtimeManager = new AgentRuntimeManager({
      repository: this.repository,
      configRoot: this.configRoot,
      userClaudeDir: this.userClaudeDir,
      skills: this.skills,
      connectors: this.connectors,
      installCoordinator: this.installCoordinator,
      allocateSettingsIdSequence,
      detectDeps: options.detectDeps,
      opencodeDetectDeps: options.opencodeDetectDeps,
      codebuddyDetectDeps: options.codebuddyDetectDeps,
      codexDetectDeps: options.codexDetectDeps,
      allocateOpenCodeUsagePort: options.allocateOpenCodeUsagePort,
      executeClaudeProbe: options.executeClaudeProbe,
      installManagedClaudeImpl: options.installManagedClaudeImpl,
      installManagedClaudeAcpImpl: options.installManagedClaudeAcpImpl,
      installManagedOpencodeImpl: options.installManagedOpencodeImpl,
      installManagedCodexImpl: options.installManagedCodexImpl,
      installManagedPiImpl: options.installManagedPiImpl,
      probeRegistry: options.probeRegistry,
      resolveCodexProxyEnvironment: options.resolveCodexProxyEnvironment
    })
    this.team = new TeamAccountOwner({
      configRoot: this.configRoot,
      repository: this.repository,
      onChange: () => {
        this.teamSkills?.handleTeamViewChanged()
        this.teamNotifications?.handleTeamViewChanged()
        Promise.resolve()
          .then(() => options.onTeamStateChanged?.())
          .catch(() => undefined)
      }
    })
    this.teamSkills = new TeamSkillService(this.team, this.skills, this.configRoot)
    this.teamNotifications = new TeamNotificationSyncService({
      team: this.team,
      skills: this.skills,
      getDesktopActivity: () => resourceActivity.desktopState,
      subscribeDesktopActivity: (listener) => resourceActivity.subscribeDesktop(listener),
      onChanged: (snapshot) => {
        broadcastToRenderers('settings:team-notifications-changed', snapshot)
      },
      onAuthBlocked: () => {
        void this.team.check().catch(() => undefined)
      },
      onRecoverUnreachable: () => {
        void this.team.check().catch(() => undefined)
      }
    })
    this.providers = new ProviderAccountsModule({
      commitSharedDestination: (write) => this.notebookNetwork.commitSharedDestination(write),
      repository: this.repository,
      storageRoot: this.configRoot,
      userClaudeDir: this.userClaudeDir,
      userCodexDir,
      allocateSettingsIdSequence,
      resolveCodeBuddyExecutable: (path, site, signal) =>
        this.runtimeManager.resolveCodeBuddyExecutable(path, site, signal),
      resolveCodexExecutable: async (adapterPath, nativePath, prepareForHarness) => {
        if (
          prepareForHarness ||
          (await this.repository.getSettings()).agentFrameworkId === 'open-science-agent'
        )
          return this.runtimeManager.prepareCodexAuthenticationRuntime()
        return this.runtimeManager.resolveCodexExecutable(adapterPath, nativePath)
      },
      resolveCodexProxyEnvironment: () => this.runtimeManager.resolveCodexProxyEnvironment(),
      runAcpValidation: (provider, settings, codexAuthenticationHome) =>
        codexAuthenticationHome === undefined
          ? this.providerAcpValidator.validate(provider, settings)
          : this.providerAcpValidator.validate(provider, settings, codexAuthenticationHome),
      runClaudeSubscriptionProbe: (provider, settings) =>
        this.runtimeManager.runClaudeSubscriptionProbe(provider, settings),
      codexAuth: options.codexAuth,
      claudeIsolatedAuth: options.claudeIsolatedAuth,
      claudeSharedAuth: options.claudeSharedAuth,
      team: { isUsable: () => this.team.isUsable() }
    })
    const providerHealth = new ProviderRuntimeHealthOwner(
      this.repository,
      this.providers,
      options.onProviderHealthChanged
    )
    this.harnessSessions = new HarnessSessionOwner(
      this.repository,
      new ProviderTransportOwner({
        onProviderFailure: (target, failure) => providerHealth.observe(target, failure),
        isProviderHttpAllowed: async (url) => {
          const settings = await this.repository.getSettings()
          return providerNetworkDestinationIsTrusted(
            url,
            settings.notebookNetwork?.trustedPrivateDestinations ?? []
          )
        },
        getXaiOAuthAccessToken: (forceRefresh) =>
          this.providers.getXaiOAuthAccessToken(forceRefresh),
        getTeamAccessToken: (forceRefresh, expectedServerUrl) =>
          this.team.getAccessToken(forceRefresh, expectedServerUrl)
      })
    )
    this.backendResolver = new AgentBackendResolver({
      reasoningReplayStore: options.reasoningReplayStore,
      onProviderFailure: (target, failure) => providerHealth.observe(target, failure),
      readSettings: () => this.repository.getSettings(),
      providers: this.providers,
      runtime: this.runtimeManager,
      connectors: this.connectors,
      storageRoot: this.configRoot,
      userClaudeDir: this.userClaudeDir,
      skillRuntimeMcpEntryPath: options.skillRuntimeMcpEntryPath ?? process.argv[1] ?? '',
      bindCodexHarnessConnection: (target) => this.providers.bindCodexHarnessConnection(target),
      getXaiOAuthAccessToken: (forceRefresh) => this.providers.getXaiOAuthAccessToken(forceRefresh),
      getTeamAccessToken: (forceRefresh, expectedServerUrl) =>
        this.team.getAccessToken(forceRefresh, expectedServerUrl)
    })
    this.providerAcpValidator = new ProviderAcpValidator(
      this.configRoot,
      (provider, settings, storageRoot, codexAuthenticationHome) =>
        this.backendResolver.resolveValidationTarget(
          provider,
          settings,
          storageRoot,
          codexAuthenticationHome
        )
    )
    this.detachSkillDiagnostics = attachSkillDiagnostics()
    this.scenarioModels = createScenarioModels(
      this.repository,
      this.providers,
      this.backendResolver
    )
  }

  // Returns the raw stored settings document (unmasked), for main-process bootstrap needs (e.g. priming
  // the data-root cache) that shouldn't go through the renderer-safe view.
  async getStoredSettings(): Promise<StoredSettings> {
    return this.migrateLegacyKeyRefs(await this.repository.getSettings())
  }

  // Returns the renderer-safe (masked) snapshot of settings.
  async getSettingsView(): Promise<SettingsSnapshot> {
    const operation = startDiagnosticOperation(this.log, { operation: 'settings-load' })
    try {
      operation.phase('read-authority')
      // Publish the durable one-time network migration before any renderer takes its baseline.
      await this.notebookNetwork.get()
      const stored = await this.repository.getSettings()
      operation.phase('migrate-legacy-key-refs')
      const settings = await this.migrateLegacyKeyRefs(stored)
      operation.phase('build-renderer-view')
      const snapshot = {
        ...buildSettingsSnapshot(settings, this.runtimeManager, this.providers),
        credentialStore: getCredentialStore(),
        lab: this.team.getView()
      }
      await Promise.all(
        snapshot.providers.map(async (view) => {
          if (!isCodexSubscriptionProvider(view.type)) return
          const provider = settings.providers.find(({ id }) => id === view.id)!
          view.codexHarnessAvailable = await this.providers.isProviderKeyUsable(
            provider,
            'open-science-agent'
          )
        })
      )
      operation.complete({ providerCount: settings.providers.length })
      return snapshot
    } catch (error) {
      operation.fail(error)
      throw error
    }
  }

  async getPackageMirror(): Promise<PackageMirror> {
    return this.notebookRuntimeSettings.getPackageMirror()
  }

  // The persisted v4 environment enablement for a language, read fresh. Always returns a concrete
  // RuntimeEnablement (empty maps when nothing is stored) so callers can index it and apply the
  // provenance default (isEnvEnabled) without a null check.
  async getRuntimeEnablement(language: NotebookLanguage): Promise<RuntimeEnablement> {
    return (await this.notebookRuntimeSettings.getSnapshot(language)).runtimeEnablement
  }

  // Sets one env's explicit enabled override (keyed by envId) for a language, read-modify-write over
  // the per-language RuntimeEnablement, returning the refreshed value. The enabled map records the
  // explicit choice regardless of the provenance default, so it survives re-detection.
  async setEnvironmentEnabled(
    language: NotebookLanguage,
    envId: string,
    enabled: boolean
  ): Promise<RuntimeEnablement> {
    return this.notebookRuntimeSettings.setEnvironmentEnabled(language, envId, enabled)
  }

  // Sets one env's high-risk package-install authorization (keyed by envId) for a language, returning
  // the refreshed enablement. This is the separate opt-in that lets Open-Science write packages into an
  // external env; it does not affect whether the env is enabled for execution.
  async setInstallAuthorized(
    language: NotebookLanguage,
    envId: string,
    authorized: boolean,
    library?: string
  ): Promise<RuntimeEnablement> {
    return this.notebookRuntimeSettings.setInstallAuthorized(language, envId, authorized, library)
  }

  async getAgentEnvironmentCreationEnabled(): Promise<boolean> {
    return this.notebookRuntimeSettings.getAgentEnvironmentCreationEnabled()
  }

  async setAgentEnvironmentCreationEnabled(enabled: boolean): Promise<boolean> {
    return this.notebookRuntimeSettings.setAgentEnvironmentCreationEnabled(enabled)
  }

  async getComputePythonRuntime(
    provider: import('../../shared/compute-accounts').ComputeAccountProvider
  ): Promise<import('../../shared/compute-python-runtime').ComputePythonSelection | undefined> {
    const settings = await this.repository.getSettings()
    return provider === 'modal' ? settings.modalRuntime : settings.huggingFaceRuntime
  }

  setComputePythonRuntime(
    provider: import('../../shared/compute-accounts').ComputeAccountProvider,
    selection: import('../../shared/compute-python-runtime').ComputePythonSelection
  ): Promise<void> {
    return this.repository.setComputePythonRuntime(provider, selection)
  }

  async getManualInterpreters(language: NotebookLanguage): Promise<string[]> {
    return (await this.notebookRuntimeSettings.getSnapshot(language)).manualInterpreters
  }

  async addManualInterpreter(language: NotebookLanguage, path: string): Promise<string[]> {
    return this.notebookRuntimeSettings.addManualInterpreter(language, path)
  }

  async removeManualInterpreter(language: NotebookLanguage, path: string): Promise<string[]> {
    return this.notebookRuntimeSettings.removeManualInterpreter(language, path)
  }

  async setPackageMirror(request: SetPackageMirrorRequest): Promise<PackageMirror> {
    return this.packageMirror.set(request)
  }

  setNetworkProxy(request: SetNetworkProxyRequest): Promise<NetworkProxySettings> {
    return this.networkProxy.set(request)
  }

  async getNotebookFolderRestrictionEnabled(): Promise<boolean> {
    return (await this.repository.getSettings()).notebookFolderRestrictionEnabled !== false
  }

  setNotebookFolderRestrictionEnabled(enabled: boolean): Promise<SettingsSnapshot> {
    if (typeof enabled !== 'boolean') throw new Error('Invalid Notebook folder restriction flag.')
    const operation = this.notebookFolderPolicyWrite.then(async () => {
      if ((await this.getNotebookFolderRestrictionEnabled()) !== enabled) {
        await this.withNotebookFolderPolicyChange(async () => {
          await this.repository.setNotebookFolderRestrictionEnabled(enabled)
        })
      }
      return this.getSettingsView()
    })
    this.notebookFolderPolicyWrite = operation.catch(() => undefined)
    return operation
  }

  async setNotebookNetwork(request: SetNotebookNetworkRequest): Promise<NotebookNetworkSettings> {
    return this.notebookNetwork.set(request)
  }

  reviewNotebookPrivateDestination(
    request: PrivateDestinationRequest
  ): Promise<PrivateDestinationReview> {
    return this.notebookNetwork.review(request)
  }

  getNotebookNetwork(): Promise<NotebookNetworkSettings> {
    return this.notebookNetwork.get()
  }

  async allowNotebookNetworkDomain(
    hostname: string,
    assertCurrent?: () => Promise<void>,
    finalize?: () => Promise<void>
  ): Promise<NotebookNetworkSettings> {
    const settings = await this.notebookNetwork.allowDomain(hostname, assertCurrent, finalize)
    try {
      await this.onNotebookNetworkDomainAllowed?.()
    } catch (error) {
      // Publication must not undo consent that has already committed.
      this.log.warn(
        'Network access saved, but settings publication failed.',
        diagnosticErrorFields(error)
      )
    }
    return settings
  }

  async allowNotebookNetworkDestination(
    grant: import('../../shared/network-destination-grants').NetworkDestinationGrant,
    assertCurrent?: () => Promise<void>,
    finalize?: () => Promise<void>
  ): Promise<NotebookNetworkSettings> {
    const result = await this.notebookNetwork.allowDestination(grant, assertCurrent, finalize)
    try {
      await this.onNotebookNetworkDomainAllowed?.()
    } catch (error) {
      this.log.warn('Network settings publication failed.', diagnosticErrorFields(error))
    }
    return result
  }

  getNotebookNetworkStatus(): Promise<NotebookNetworkStatus> {
    return this.getNotebookNetworkStatusImpl()
  }

  async installNotebookNetwork(): Promise<NotebookNetworkStatus> {
    const result = await this.installNotebookNetworkImpl()
    if (!result.cancelled) await this.refreshNotebookShellCapabilities()
    return this.getNotebookNetworkStatusImpl()
  }

  cancelNotebookNetworkSetup(): boolean {
    return this.cancelNotebookNetworkSetupImpl()
  }

  async removeNotebookNetwork(): Promise<NotebookNetworkStatus> {
    const result = await this.removeNotebookNetworkImpl()
    if (!result.cancelled) await this.refreshNotebookShellCapabilities()
    return this.getNotebookNetworkStatusImpl()
  }

  probeWslSetup(): Promise<WslSetupSnapshot> {
    this.requireWsl2Preview()
    if (!this.wslSetup) throw new Error('WSL setup is unavailable.')
    return this.wslSetup.probe()
  }

  async getWslSetupStatus(): Promise<WslSetupStatus> {
    this.requireWsl2Preview()
    if (!this.wslSetup) throw new Error('WSL setup is unavailable.')
    let status: WslSetupStatus
    if (this.wslSetup.reconcileInterruptedOperation) {
      status = await this.wslSetup.reconcileInterruptedOperation()
    } else if (this.wslSetup.getStatus) {
      status = this.wslSetup.getStatus()
    } else {
      throw new Error('WSL setup status is unavailable.')
    }
    if (!status.snapshot) return status

    // Readiness is intentionally cached until the user checks again, but Shell activation is a
    // separate persisted setting and can change without another WSL probe. Project the current
    // activation into the cached readiness snapshot so reopening Settings never revives the prior
    // runtime label.
    const settings = await this.repository.getSettings()
    const readiness = { ...status.snapshot }
    delete readiness.activeRuntime
    delete readiness.activatedSelection
    const snapshot = Object.freeze({
      ...readiness,
      ...(settings.localShellRuntime ? { activeRuntime: settings.localShellRuntime } : {}),
      ...(settings.activatedWslSelection
        ? { activatedSelection: Object.freeze({ ...settings.activatedWslSelection }) }
        : {})
    })
    return Object.freeze({ ...status, snapshot })
  }

  installWslPlatform(): Promise<WslPlatformInstallResult> {
    this.requireWsl2Preview()
    if (!this.wslSetup) throw new Error('WSL setup is unavailable.')
    return this.wslSetup.installPlatform()
  }

  installMissingWslDependencies(
    request: InstallMissingWslDependenciesRequest
  ): Promise<WslSetupSnapshot> {
    this.requireWsl2Preview()
    if (!this.wslSetup) throw new Error('WSL setup is unavailable.')
    return this.wslSetup.installMissingDependencies(request.expectedRevision)
  }

  selectWslProfile(request: SelectWslProfileRequest): Promise<WslSetupSnapshot> {
    this.requireWsl2Preview()
    if (!this.wslSetup) throw new Error('WSL setup is unavailable.')
    return this.wslSetup.select(request)
  }

  installRecommendedWslDistro(request: InstallWslDistroRequest): Promise<WslSetupSnapshot> {
    this.requireWsl2Preview()
    if (!this.wslSetup) throw new Error('WSL setup is unavailable.')
    return this.wslSetup.installRecommendedDistro(request.distro)
  }

  openWslTerminal(request: OpenWslTerminalRequest): Promise<WslSetupSnapshot> {
    this.requireWsl2Preview()
    if (!this.wslSetup) throw new Error('WSL setup is unavailable.')
    return this.wslSetup.openTerminal(request)
  }

  async createWslSupportHandoff(): Promise<WslSetupConversationBootstrap> {
    this.requireWsl2Preview()
    if (!this.wslSetup) throw new Error('WSL setup is unavailable.')
    if (!this.wslSetupSessions) throw new Error('WSL setup Session capability is unavailable.')
    await this.ensureDefaultWslSetupWorkspace?.()
    await this.wslSetup.probe()
    const handoff = await this.wslSetup.createSupportHandoff()
    return Object.freeze({
      handoff,
      setupSessionToken: this.wslSetupSessions.mintLocalToken()
    })
  }

  async switchLocalShellToPowerShell(): Promise<{
    result: SwitchToPowerShellResult
    mutation: LocalShellRuntimeMutation
  }> {
    const status = await this.getNotebookNetworkStatusImpl()
    if (status.kind === 'checking' || status.kind === 'error') {
      throw new Error(
        'Prepare Notebook protection in Settings before switching this Session runtime.'
      )
    }
    const write = await this.repository.setLocalShellRuntime('powershell')
    return Object.freeze({
      result: Object.freeze({
        runtimeBinding: Object.freeze({
          kind: 'powershell',
          version: status.kind === 'ready' ? '7.6' : '5.1'
        }),
        appliesTo: 'subsequent-executions',
        wslProfilePreserved:
          write.settings.wslSelection !== undefined ||
          write.settings.activatedWslSelection !== undefined
      }),
      mutation: write.mutation
    })
  }

  async useWsl2Bash(): Promise<{
    result: UseWsl2BashResult
    mutation: LocalShellRuntimeMutation
  }> {
    this.requireWsl2Preview()
    if (!this.wslSetup) throw new Error('WSL setup is unavailable.')
    const selection = await this.wslSetup.requireLatestReadySelection()
    const write = await this.repository.setLocalShellRuntime('wsl2-bash', selection)
    return Object.freeze({
      result: Object.freeze({
        runtime: 'wsl2-bash',
        selection: Object.freeze({ ...selection }),
        appliesTo: 'subsequent-executions'
      }),
      mutation: write.mutation
    })
  }

  getWsl2BashPreviewStatus(): Wsl2BashPreviewStatus {
    return this.wsl2PreviewStatus()
  }

  private requireWsl2Preview(): void {
    if (!this.wsl2PreviewStatus().available) {
      throw new Error('Notebook WSL2 Bash Preview is unavailable.')
    }
  }

  async getLocalShellRuntimePreference(): Promise<LocalShellRuntimePreference | undefined> {
    return (await this.repository.getSettings()).localShellRuntime
  }

  restoreLocalShellRuntimePreference(mutation: LocalShellRuntimeMutation): Promise<boolean> {
    return this.repository.restoreLocalShellRuntime(mutation)
  }

  private async migrateLegacyKeyRefs(settings: StoredSettings): Promise<StoredSettings> {
    if (getCredentialStore() === 'file' || !isEncryptionAvailable()) return settings
    let changed = await this.providers.migrateLegacyKeyRefs(settings.providers)
    changed = (await this.connectors.migrateLegacyNcbiKeyRef(settings.connectors)) || changed
    return changed ? this.repository.getSettings() : settings
  }

  async setAgentFramework(id: AgentFrameworkId): Promise<SettingsSnapshot> {
    await this.repository.setAgentFramework(id)
    return this.getSettingsView()
  }

  async setAgentRouting(request: SetAgentRoutingRequest): Promise<SettingsSnapshot> {
    if (
      request.framework === undefined &&
      request.reviewer === undefined &&
      request.subagent === undefined
    ) {
      throw new Error('Agent routing update requires at least one field.')
    }
    await this.repository.setAgentRouting(request, (candidate) => {
      const frameworkId = candidate.agentFrameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID
      return {
        ...candidate,
        reviewerModel: this.scenarioModels.reviewer.validate(
          candidate,
          candidate.reviewerModel ?? { mode: 'inherit' },
          frameworkId
        ),
        subagentModel: this.scenarioModels.subagent.validate(
          candidate,
          candidate.subagentModel ?? { mode: 'inherit' },
          frameworkId
        )
      }
    })
    return this.getSettingsView()
  }

  // Sets the reasoning-effort preference. Where the framework supports it the caller applies the
  // level live over ACP (otherwise it reconnects); the persisted value drives the next spawn.
  async setReasoningEffort(effort: ReasoningEffort): Promise<SettingsSnapshot> {
    await this.preferences.setReasoningEffort(effort)
    return this.getSettingsView()
  }

  async setSubagentModel(configuration: SubagentModelConfiguration): Promise<SettingsSnapshot> {
    await this.scenarioModels.subagent.set(configuration)
    return this.getSettingsView()
  }

  async setReviewerModel(configuration: ReviewerModelConfiguration): Promise<SettingsSnapshot> {
    await this.scenarioModels.reviewer.set(configuration)
    return this.getSettingsView()
  }

  async setPromptOptimizationModel(
    configuration: PromptOptimizationModelConfiguration
  ): Promise<SettingsSnapshot> {
    await this.repository.setPromptOptimizationModel(configuration)
    return this.getSettingsView()
  }

  async setSessionDetailsModel(configuration: SessionDetailsModel): Promise<SettingsSnapshot> {
    await this.scenarioModels.sessionDetails.set(configuration)
    return this.getSettingsView()
  }

  async admitSessionDetailsExecutionTarget(
    ...args: Parameters<ScenarioModelOwner['sessionDetails']['admit']>
  ): ReturnType<ScenarioModelOwner['sessionDetails']['admit']> {
    return this.scenarioModels.sessionDetails.admit(...args)
  }

  async setVisionModel(configuration: VisionModel | undefined): Promise<SettingsSnapshot> {
    await this.scenarioModels.vision.set(configuration)
    return this.getSettingsView()
  }

  async admitVisionModel(): ReturnType<ScenarioModelOwner['vision']['admit']> {
    return this.scenarioModels.vision.admit()
  }

  get speechModels(): Pick<
    ScenarioModelOwner['speech'],
    'snapshot' | 'mutate' | 'test' | 'cancel' | 'resolve' | 'selection'
  > {
    return this.scenarioModels.speech
  }

  get imageModels(): Pick<
    ScenarioModelOwner['image'],
    'snapshot' | 'mutate' | 'resolve' | 'test' | 'refreshCatalog'
  > {
    return this.scenarioModels.image
  }

  async admitReviewerExecutionModel(): ReturnType<ScenarioModelOwner['reviewer']['admit']> {
    return this.scenarioModels.reviewer.admit()
  }

  // Projects one of the app's five stable user-intent slots through the active model's static effort
  // profile. This is intentionally async only because settings are read from disk; capability lookup
  // is synchronous and never performs provider discovery or a network request.
  async resolveActiveReasoningEffort(intent: ReasoningEffort): Promise<ResolvedReasoningEffort> {
    return this.backendResolver.resolveActiveReasoningEffort(intent)
  }

  async admitSubagentExecutionModel(
    ...args: Parameters<ScenarioModelOwner['subagent']['admit']>
  ): ReturnType<ScenarioModelOwner['subagent']['admit']> {
    return this.scenarioModels.subagent.admit(...args)
  }

  async resolveSubagentExecutionModel(
    ...args: Parameters<ScenarioModelOwner['subagent']['resolve']>
  ): ReturnType<ScenarioModelOwner['subagent']['resolve']> {
    return this.scenarioModels.subagent.resolve(...args)
  }

  async resolveActiveModelChangeTarget(): Promise<AgentModelChangeTarget | undefined> {
    return this.backendResolver.resolveActiveModelChangeTarget()
  }

  async getNotificationsEnabled(): Promise<boolean> {
    return (await this.preferences.getSnapshot()).notificationsEnabled
  }

  async getShowNotificationContent(): Promise<boolean> {
    return (await this.preferences.getSnapshot()).showNotificationContent
  }

  async setNotificationsEnabled(enabled: boolean): Promise<SettingsSnapshot> {
    await this.preferences.setNotificationsEnabled(enabled)
    return this.getSettingsView()
  }

  async setShowNotificationContent(enabled: boolean): Promise<SettingsSnapshot> {
    await this.preferences.setShowNotificationContent(enabled)
    return this.getSettingsView()
  }

  // Read fresh for every agent-session MCP build so disabling the feature removes the server and its
  // prompt guidance after the settings-triggered reconnect without restarting the app.
  async getConversationSkillImportEnabled(): Promise<boolean> {
    return (await this.preferences.getSnapshot()).conversationSkillImportEnabled
  }

  async setConversationSkillImportEnabled(enabled: boolean): Promise<SettingsSnapshot> {
    await this.preferences.setConversationSkillImportEnabled(enabled)
    return this.getSettingsView()
  }

  async getClosePreference(): Promise<CloseActionPreference | undefined> {
    return (await this.preferences.getSnapshot()).closePreference
  }

  async setClosePreference(
    preference: CloseActionPreference | undefined
  ): Promise<SettingsSnapshot> {
    await this.preferences.setClosePreference(preference)
    return this.getSettingsView()
  }

  async setProjectFilesFilter(
    filter: ProjectFilesFilterPreference | undefined
  ): Promise<SettingsSnapshot> {
    await this.preferences.setProjectFilesFilter(filter)
    return this.getSettingsView()
  }

  async getAppIconVariant(): Promise<AppIconVariant> {
    return (await this.preferences.getSnapshot()).appIconVariant
  }

  async setAppIconVariant(variant: AppIconVariant): Promise<SettingsSnapshot> {
    await this.preferences.setAppIconVariant(variant)
    return this.getSettingsView()
  }

  async setDefaultPermissionProfile(profile: PermissionProfileId): Promise<SettingsSnapshot> {
    await this.preferences.setDefaultPermissionProfile(profile)
    return this.getSettingsView()
  }

  async detectOpencode(): Promise<SettingsSnapshot> {
    await this.runtimeManager.detectOpencode()
    return this.getSettingsView()
  }

  async detectCodeBuddy(): Promise<SettingsSnapshot> {
    await this.runtimeManager.detectCodeBuddy()
    return this.getSettingsView()
  }

  async detectCodex(): Promise<SettingsSnapshot> {
    await this.runtimeManager.detectCodex()
    return this.getSettingsView()
  }

  listSkillSources(): Promise<SavedSkillSource[]> {
    return this.skillSources.list()
  }
  addSkillSource(request: AddSkillSourceRequest): Promise<SavedSkillSource[]> {
    return this.skillSources.add(request)
  }
  removeSkillSource(request: RemoveSkillSourceRequest): Promise<SavedSkillSource[]> {
    return this.skillSources.remove(request)
  }

  async listSkills(): Promise<SkillView[]> {
    return this.skills.listSkills()
  }
  // Internal main-process adapter used by host.skills. Unlike listSkills(), this includes bundled
  // internal Skills and returns source directories only to the trusted caller callback.
  async listHostSkills(): Promise<BundledSkill[]> {
    return this.skills.listHostSkills()
  }
  registeredHelperCatalog(): ReturnType<SkillCatalogModule['registeredHelperCatalog']> {
    return this.skills.registeredHelperCatalog()
  }
  async listUserSkills(): Promise<BundledSkill[]> {
    return this.skills.listUserSkills()
  }
  async withHostSkillRead<T>(
    id: string,
    read: (skill: BundledSkill) => Promise<T>
  ): Promise<T | undefined> {
    return this.skills.withHostSkillRead(id, read)
  }

  async publishHostSkill(name: string, sourcePath: string, overwrite: boolean): Promise<string> {
    return this.skills.publishHostSkill(name, sourcePath, overwrite)
  }

  async buildSkillExport(id: string): Promise<SkillExportArchive> {
    return this.skills.buildSkillExport(id)
  }

  // Specialist scopes see the installed catalog irrespective of Main Agent toggles. Bundled
  // Specialist startup validation can restrict this to immutable application resources.
  async listSpecialistSkillCatalog(options: { bundledOnly?: boolean } = {}): Promise<
    Array<{
      id: string
      frameworkName: string
      displayName: string
      source: SkillSource
      mainEnabled: boolean
      available: boolean
      compatibility?: string
    }>
  > {
    return this.skills.listSpecialistSkillCatalog(options)
  }

  // Source definitions available for Specialist authorization, independent of Main toggles.
  // Each Specialist filters this list through its own Connector access configuration.
  async provisionedConnectorSkillNames(): Promise<string[]> {
    return this.connectors.provisionedConnectorSkillNames()
  }

  setCustomServerRuntimeProjectionProvider(provider: CustomServerRuntimeProjectionProvider): void {
    this.connectors.setCustomServerRuntimeProjectionProvider(provider)
  }
  // Returns the subset of forced ids that are currently disabled in settings — i.e. the picks that need
  // a respawn to materialize. Enabled picks are already present and need no reconnect.
  async skillsNeedingForceLoad(forcedIds: string[]): Promise<string[]> {
    const [managed, connectors] = await Promise.all([
      this.skills.skillsNeedingForceLoad(forcedIds),
      this.connectors.getConnectors()
    ])
    const enabled = new Set(this.connectors.enabledConnectorIds(connectors))
    return [
      ...managed,
      ...forcedIds.filter(
        (id) =>
          id.startsWith('mcp-') &&
          ALL_CONNECTOR_IDS.includes(id.slice(4)) &&
          !enabled.has(id.slice(4))
      )
    ]
  }

  // Resolves picker ids to the names the agent's Skill tool accepts. Bundled skills use their
  // manifest id as frontmatter name, while personal/imported ids have an app-owned source prefix and
  // must use the frontmatter name kept in the user skill catalog.
  async skillNudgeNamesForIds(ids: string[]): Promise<string[]> {
    const connectorNames = new Set(await this.connectors.provisionedConnectorSkillNames())
    return [
      ...(await this.skills.skillNudgeNamesForIds(ids)),
      ...ids.filter((id) => connectorNames.has(id))
    ]
  }

  async codexSkillDescriptorsForIds(
    ids: string[],
    codexHome: string | undefined
  ): Promise<Array<{ name: string; path: string }>> {
    const [managed, connectors] = await Promise.all([
      this.skills.codexSkillDescriptorsForIds(ids, codexHome),
      this.codexSkillCatalog(
        codexHome,
        ids.filter((id) => id.startsWith('mcp-'))
      )
    ])
    return [...managed, ...connectors.filter(({ name }) => ids.includes(name))]
  }

  async codexSkillCatalog(
    codexHome: string | undefined,
    allowedNames?: readonly string[]
  ): Promise<SkillCatalogEntry[]> {
    return this.skills.codexSkillCatalog(
      codexHome,
      (settings) => this.connectors.connectorSkillCatalogEntries(settings.connectors, allowedNames),
      allowedNames
    )
  }

  async codeBuddySkillCatalog(
    runtimeRoot: string | undefined,
    allowedNames?: readonly string[]
  ): Promise<SkillCatalogEntry[]> {
    return this.skills.codeBuddySkillCatalog(
      runtimeRoot,
      (settings) => this.connectors.connectorSkillCatalogEntries(settings.connectors, allowedNames),
      allowedNames
    )
  }

  // Attempt-owned projection: never changes Main toggles or the admitted provider/model.
  async prepareDelegatedSkills(
    configRoot: string,
    skillIds: readonly string[],
    connectorSkillNames?: readonly string[]
  ): Promise<{
    skillIds: string[]
    catalog: SkillCatalogEntry[]
    dispose(): Promise<void>
  }> {
    const forced = new Set(skillIds)
    const dispose = (): Promise<void> =>
      new ClaudeCodeSkillMaterializer().sync(configRoot, [], { directoryLayout: 'agent-facing' })
    try {
      await this.runtimeManager.materializeAgentSkills(
        await this.repository.getSettings(),
        configRoot,
        forced,
        { directoryLayout: 'agent-facing', ...(connectorSkillNames ? { connectorSkillNames } : {}) }
      )
      const catalog = await this.skills.delegatedSkillCatalog(
        join(configRoot, 'skills'),
        forced,
        (settings) =>
          this.connectors.connectorSkillCatalogEntries(settings.connectors, connectorSkillNames)
      )
      const names = new Set(catalog.map((entry) => entry.name))
      const prepared = (await this.skills.listSpecialistSkillCatalog())
        .filter((entry) => names.has(entry.frameworkName))
        .map((entry) => entry.id)
      if (skillIds.some((id) => !prepared.includes(id)))
        throw new Error('A bound Specialist Skill could not be prepared for the delegated Attempt.')
      return { skillIds: prepared, catalog, dispose }
    } catch (error) {
      await dispose()
      throw error
    }
  }

  async getSkillDetail(id: string): Promise<SkillDetailView> {
    return this.skills.getSkillDetail(id)
  }

  // Resolves a renderable SKILL.md document by canonical invocation name across every source the
  // runtime can load from. The permission card and transcript rows need this because connector
  // skills (mcp-<id> for bundled connectors, materialized custom MCP server skills) are
  // invocable through load_skill but are NOT part of the renderer's managed catalog. Sources, in
  // order: the managed catalog (an enabled entry wins a name collision, mirroring the renderer's
  // own rule), bundled connectors (document rendered on the fly), then materialized custom
  // server skills (read from the provisioned source dir, gated by the provisioned-name projection
  // so arbitrary directories are never served). Returns null when no source provides the name.
  async resolveSkillDocument(
    request: ResolveSkillDocumentRequest
  ): Promise<ResolvedSkillDocument | null> {
    const name = request.name.trim()
    // The same lowercase-hyphen shape the runtime accepts; keeps the filesystem read below safe.
    if (!SAFE_SKILL_NAME.test(name)) return null

    const skills = await this.skills.listSkills()
    const entry =
      skills.find((skill) => skill.name === name && skill.enabled) ??
      skills.find((skill) => skill.name === name)
    if (entry) {
      const detail = await this.getSkillDetail(entry.id)
      return {
        name: detail.name,
        displayName: detail.displayName,
        description: detail.description,
        body: detail.body
      }
    }

    const bundledId = /^mcp-(.+)$/.exec(name)?.[1]
    if (bundledId && ALL_CONNECTOR_IDS.includes(bundledId)) {
      const meta = CONNECTOR_CATALOG.find((connector) => connector.id === bundledId)
      const { fields, body } = parseFrontmatter(renderSkillDoc(bundledId))
      return {
        name,
        ...(meta ? { displayName: meta.displayName } : {}),
        ...(fields.description ? { description: fields.description } : {}),
        body
      }
    }

    if (!(await this.connectors.provisionedConnectorSkillNames()).includes(name)) return null
    const filePath = join(connectorSkillSourceDir(this.configRoot), name, 'SKILL.md')
    const metadata = await stat(filePath).catch(() => undefined)
    // The body is renderer-bound preview text; cap it at the shared preview budget before reading.
    if (!metadata?.isFile() || metadata.size > SKILL_IMPORT_LIMITS.maxPreviewContentBytes) {
      return null
    }
    const raw = await readFile(filePath, 'utf8').catch(() => undefined)
    if (!raw) return null
    const { fields, body } = parseFrontmatter(raw)
    if (fields.name !== name) return null
    return {
      name,
      ...(fields.description ? { description: fields.description } : {}),
      body
    }
  }

  async setSkillEnabled(request: SetSkillEnabledRequest): Promise<SkillView[]> {
    return this.skills.setSkillEnabled(request)
  }

  async setSkillsEnabled(request: SetSkillsEnabledRequest): Promise<SkillView[]> {
    return this.skills.setSkillsEnabled(request)
  }

  async createSkill(request: CreateSkillRequest): Promise<SkillView[]> {
    return this.skills.createSkill(request)
  }

  async updateSkill(request: UpdateSkillRequest): Promise<SkillView[]> {
    return this.skills.updateSkill(request)
  }

  // Deletes a personal or imported skill, returning the refreshed list.
  async deleteSkill(request: DeleteSkillRequest): Promise<SkillView[]> {
    const next = await this.skills.deleteSkill(request, this.skillDeletionGuard)
    this.teamNotifications.handleLocalSkillsChanged()
    return next
  }

  setSkillDeletionGuard(guard: (request: DeleteSkillRequest) => Promise<void>): void {
    this.skillDeletionGuard = guard
  }

  // Imports a skill from a public GitHub URL (deduplicated), returning the outcome + refreshed list.
  async importSkill(request: ImportSkillRequest, signal?: AbortSignal): Promise<ImportSkillResult> {
    return this.skills.importSkill(request, signal)
  }

  async getGitHubTokenStatus(): Promise<GitHubTokenStatus> {
    return this.skills.getGitHubTokenStatus()
  }

  async saveGitHubToken(token: string): Promise<GitHubTokenStatus> {
    return this.skills.saveGitHubToken(token)
  }

  async removeGitHubToken(): Promise<GitHubTokenStatus> {
    return this.skills.removeGitHubToken()
  }

  // Imports a skill from an uploaded .zip / .skill bundle, returning the outcome + refreshed list. The
  // decode is bounded by the (larger) whole-bundle cap since one upload may carry many skills.
  async importSkillZip(request: ImportSkillZipRequest): Promise<ImportSkillResult> {
    return this.skills.importSkillZip(request)
  }

  // Imports several skills from ONE uploaded bundle in a single call (the bundle is decoded and
  // unpacked once). Per-item failures are reported without aborting the rest; the refreshed list is
  // returned once at the end.
  async importSkillZipBatch(
    request: ImportSkillZipBatchRequest
  ): Promise<ImportSkillZipBatchResult> {
    return this.skills.importSkillZipBatch(request)
  }

  // Parses an uploaded bundle for a confirm-before-import preview, without writing anything. Returns
  // the importable skills plus any the bundle contained that were skipped (too large, no SKILL.md, ...).
  async previewSkillZip(request: PreviewSkillZipRequest): Promise<SkillBundlePreviewResult> {
    return this.skills.previewSkillZip(request)
  }

  // Main-process callers that already own validated bytes use these archive-level methods directly;
  // renderer IPC remains base64-shaped, while conversation imports avoid a redundant encode/decode.
  async previewSkillArchive(zip: Buffer): Promise<SkillBundlePreviewResult> {
    return this.skills.previewSkillArchive(zip)
  }

  async importSkillArchiveBatch(
    zip: Buffer,
    items: ImportSkillZipBatchRequest['items']
  ): ReturnType<UserSkillRepository['importFromZipBatch']> {
    return this.skills.importSkillArchiveBatch(zip, items)
  }

  // Lazily previews one GitHub skill without exposing host paths.
  async previewGitHubSkill(
    request: PreviewGitHubSkillRequest,
    signal?: AbortSignal
  ): Promise<SkillImportPreviewContent> {
    return this.skills.previewGitHubSkill(request, signal)
  }

  // Scans a GitHub repo for importable skill directories (marking already-imported ones).
  async scanRepoSkills(request: ScanRepoRequest, signal?: AbortSignal): Promise<ScanRepoResult> {
    return this.skills.scanRepoSkills(request, signal)
  }

  // Compatibility facade for installed Skill discovery, preview, and batch import.
  async listAgentHomeSkills(): Promise<AgentHomeSkillView[]> {
    return this.skills.listAgentHomeSkills()
  }

  async migrateAgentHomeSkillIdentities(): Promise<void> {
    await this.skills.migrateAgentHomeSkillIdentities()
  }

  async previewAgentHomeSkill(
    request: PreviewAgentHomeSkillRequest
  ): Promise<SkillImportPreviewContent> {
    return this.skills.previewAgentHomeSkill(request)
  }

  async importAgentHomeSkills(
    request: ImportAgentHomeSkillsRequest
  ): Promise<ImportAgentHomeSkillsResult> {
    return this.skills.importAgentHomeSkills(request)
  }
  // Computes the startup gates from a fresh or immediate startup-chain runtime probe.
  async getPreflight(signal?: AbortSignal): Promise<ReadinessPreflight> {
    return this.runtimeManager.getPreflight(this.providers, signal)
  }

  async bootstrap(
    input: unknown,
    onEvent: (event: ClaudeInstallEvent) => void
  ): Promise<BootstrapResult> {
    const parsed = bootstrapRequestSchema.safeParse(input)
    if (!parsed.success) return { ok: false, code: 'invalid_request' }
    const request = parsed.data
    try {
      if (request.action === 'status') {
        const settings = await this.repository.getSettings()
        const selectedFramework = settings.agentFrameworkId ?? null
        const framework = selectedFramework ?? DEFAULT_AGENT_FRAMEWORK_ID
        const usingCodex = framework === 'codex'
        const activeProvider = settings.providers.find(({ id }) => id === settings.activeProviderId)
        const provider =
          activeProvider ?? (settings.providers.length === 1 ? settings.providers[0] : undefined)
        const providerArgv =
          (usingCodex || framework === DEFAULT_AGENT_FRAMEWORK_ID) &&
          provider?.id === 'cli-openai' &&
          provider.type === 'official' &&
          provider.vendorId === 'openai' &&
          provider.model
            ? [
                'provider',
                'add',
                '--type',
                'official',
                '--vendor',
                'openai',
                '--model',
                settings.activeModel ?? provider.model,
                '--api-key-env',
                'OPENAI_API_KEY',
                '--json'
              ]
            : usingCodex &&
                provider?.type === 'codex-isolated' &&
                provider.codexAuthMode === 'isolated'
              ? ['codex', 'login', '--force']
              : undefined
        return {
          ok: true,
          selectedFramework,
          keylessKiloAvailable: !activeProvider && this.supportsKeylessKilo(framework),
          next: {
            ...(usingCodex ? { runtime: ['runtime', 'install', 'codex', '--json'] } : {}),
            ...(providerArgv ? { provider: providerArgv } : {})
          }
        }
      }
      if (
        request.action === 'provider-options' ||
        request.action === 'provider-import-subscription' ||
        request.action === 'provider-credential-target' ||
        request.action === 'provider-save' ||
        request.action === 'provider-activate'
      ) {
        return await this.providers.bootstrapApiProvider(request, this.deviceCredentials)
      }
      if (request.action === 'agent-runtime') {
        if (!(await this.prepareAgentRuntime(request.framework, onEvent)))
          throw new BootstrapError('runtime_unavailable')
      } else if (request.action === 'kilo-free') {
        if (!this.supportsKeylessKilo(request.framework))
          throw new BootstrapError('invalid_request')
        await this.repository.addOnboardingKiloProvider(request.framework)
        const { activeProviderId: providerId } = await this.repository.getSettings()
        if (!providerId) throw new BootstrapError('configuration_conflict')
        await this.providers.validateProvider({ providerId, model: KILO_FREE_MODEL_ID })
      } else if (request.action === 'runtime' || request.action === 'codex-prepare') {
        await this.runtimeManager.bootstrapCodex(onEvent)
        if (request.action === 'codex-prepare') await this.providers.prepareBootstrapCodex()
      } else if (request.action === 'codex-complete') {
        return { ok: true, providerId: await this.providers.completeBootstrapCodex() }
      } else if (request.action === 'provider') {
        return {
          ok: true,
          providerId: await this.providers.bootstrapOpenAi(request.key, request.model)
        }
      } else await this.connectors.bootstrapOpenAlex(request.key)
      return { ok: true }
    } catch (error) {
      // Installer/provider exceptions can contain secret inputs. Only return our closed codes.
      return error instanceof BootstrapError
        ? { ok: false, code: error.code, ...(error.category ? { category: error.category } : {}) }
        : { ok: false, code: 'bootstrap_failed' }
    }
  }

  private supportsKeylessKilo(framework: AgentFrameworkId): boolean {
    const kilo = {
      id: 'keyless-kilo',
      type: 'official',
      vendorId: 'kilo',
      name: 'Kilo Gateway'
    } as const
    return isProviderUsableByFramework(
      {
        type: kilo.type,
        apiEndpoints: this.providers.resolveProviderApiEndpoints(kilo, KILO_FREE_MODEL_ID)
      },
      getAgentFramework(framework)
    )
  }

  private async prepareAgentRuntime(
    framework: AgentFrameworkId,
    onEvent: (event: ClaudeInstallEvent) => void
  ): Promise<boolean> {
    const preflight = await this.getPreflight()
    const request = { source: 'managed' } as const
    switch (framework) {
      case 'open-science-agent':
        return preflight.openScienceAgentReady === true
      case 'claude-code':
        return preflight.claudeReady || (await this.installClaude(request, onEvent)).ok
      case 'opencode':
        return preflight.opencodeReady || (await this.installOpencode(request, onEvent)).ok
      case 'codex':
        return preflight.codexReady || (await this.installCodex(request, onEvent)).ok
      case 'codebuddy':
        return preflight.codebuddyReady || (await this.installCodeBuddy(request, onEvent)).ok
      case 'pi':
        return preflight.piReady === true || (await this.installPi(request, onEvent)).ok
    }
  }

  // Re-runs the complete host inspection on every app launch, for the SELECTED framework's runtime, so
  // a runtime installed outside Open-Science between launches is picked up and onboarding can be
  // completed with Claude or OpenCode alone.
  async checkEnvironment(): Promise<EnvironmentCheckResult> {
    return this.runtimeManager.checkEnvironment()
  }

  // Detects claude and persists the resolved path/version for later spawns.
  async detectClaude(): Promise<ClaudeDetectResult> {
    return this.runtimeManager.detectClaude()
  }

  // Runs the one-click installer, then re-detects claude so a success immediately unblocks the gate.
  // The app-managed source downloads the native binary itself and persists its exact path; the npm and
  // official-script sources shell out (with an automatic npm fallback when the official script is
  // region-blocked) and rely on PATH re-detection.
  async installClaude(
    request: InstallClaudeRequest,
    onEvent: (event: ClaudeInstallEvent) => void
  ): Promise<ClaudeInstallResult> {
    return this.runtimeManager.installClaude(request, onEvent)
  }

  // Installs OpenCode from the requested source (app-managed download is the first recommendation, like
  // Claude). Managed downloads the native binary and persists its path + version; npm/script shell out
  // and then re-detect. Streams progress on the shared install-log channel.
  async installOpencode(
    request: InstallOpencodeRequest,
    onEvent: (event: ClaudeInstallEvent) => void
  ): Promise<ClaudeInstallResult> {
    return this.runtimeManager.installOpencode(request, onEvent)
  }

  async installCodeBuddy(
    request: InstallCodeBuddyRequest,
    onEvent: (event: ClaudeInstallEvent) => void
  ): Promise<ClaudeInstallResult> {
    return this.runtimeManager.installCodeBuddy(request, onEvent)
  }

  async installPi(
    request: InstallPiRequest,
    onEvent: (event: ClaudeInstallEvent) => void
  ): Promise<ClaudeInstallResult> {
    return this.runtimeManager.installPi(request, onEvent)
  }

  async installCodex(
    request: InstallCodexRequest,
    onEvent: (event: ClaudeInstallEvent) => void
  ): Promise<ClaudeInstallResult> {
    return this.runtimeManager.installCodex(request, onEvent)
  }

  // Uninstalls the app-managed Claude runtime. Only an install we own (a binary inside the app's data
  // dir) is removed; a PATH/npm Claude we merely detected is left untouched (a no-op that just returns
  // the current snapshot). When Claude was the active framework, the active backend auto-switches to
  // OpenCode if that is installed. `activeBackendAffected` is true only when Claude was the active
  // framework, so the IPC layer can reconnect the agent for that case alone — uninstalling the inactive
  // runtime leaves the live agent untouched and needs no reconnect.
  async uninstallClaude(): Promise<UninstallResult> {
    const { activeBackendAffected } = await this.runtimeManager.uninstallClaude()
    return { snapshot: await this.getSettingsView(), activeBackendAffected }
  }

  // Uninstalls the app-managed OpenCode runtime, mirroring uninstallClaude (guard, delete, re-detect,
  // auto-switch to Claude when OpenCode was active). Only an install inside the app's data dir is
  // removed; a PATH/npm opencode is left untouched. `activeBackendAffected` is true only when OpenCode
  // was active.
  async uninstallOpencode(): Promise<UninstallResult> {
    const { activeBackendAffected } = await this.runtimeManager.uninstallOpencode()
    return { snapshot: await this.getSettingsView(), activeBackendAffected }
  }

  async uninstallCodeBuddy(): Promise<UninstallResult> {
    const { activeBackendAffected } = await this.runtimeManager.uninstallCodeBuddy()
    return { snapshot: await this.getSettingsView(), activeBackendAffected }
  }

  async uninstallPi(): Promise<UninstallResult> {
    const { activeBackendAffected } = await this.runtimeManager.uninstallPi()
    return { snapshot: await this.getSettingsView(), activeBackendAffected }
  }

  async uninstallCodex(): Promise<UninstallResult> {
    const { activeBackendAffected } = await this.runtimeManager.uninstallCodex()
    return { snapshot: await this.getSettingsView(), activeBackendAffected }
  }

  async addOnboardingKiloProvider(): Promise<void> {
    await this.repository.addOnboardingKiloProvider()
  }

  // Records that first-run onboarding finished so later launches skip the wizard.
  async markOnboardingComplete(): Promise<SettingsSnapshot> {
    await this.preferences.markOnboardingComplete()
    return this.getSettingsView()
  }

  // Records that the one-time legacy-absolute-path normalization pass has succeeded, so later
  // launches skip it. The caller is responsible for only invoking this after the pass actually
  // completed without throwing (see normalizeLegacyDataPaths).
  async markPathsNormalized(): Promise<void> {
    await this.preferences.markPathsNormalized()
  }

  // Persists the new data-root path after a successful migration (see storage/migration-service.ts).
  // The caller is responsible for only invoking this once the move itself has succeeded.
  async setDataRoot(path: string, options?: SetDataRootOptions): Promise<void> {
    await this.preferences.setDataRoot(path, options)
  }

  // Records that the user has answered the one-time legacy-data-move prompt (moved, relocated, or
  // declined), so it is never shown again. Idempotent-once at the repository layer.
  async dismissLegacyDataMovePrompt(): Promise<void> {
    await this.preferences.dismissLegacyDataMovePrompt()
  }

  // Provider account state lives behind one owner; this façade keeps every existing transport and
  // renderer contract stable while whole-settings snapshot composition remains here.
  async upsertProvider(request: UpsertProviderRequest): Promise<SettingsSnapshot> {
    await this.providers.upsertProvider(request)
    return this.getSettingsView()
  }

  async saveValidatedProvider(
    request: UpsertProviderRequest
  ): Promise<SaveValidatedProviderResult> {
    const result = await this.providers.saveValidatedProvider(request)
    if (!result.providerId && result.validation.applied !== true) return result
    try {
      return { ...result, snapshot: await this.getSettingsView() }
    } catch {
      // The operation completed; preserve configuration/health outcomes if projection is unavailable.
      return result
    }
  }

  async initializeCodexAutoFallbackMigration(): Promise<void> {
    try {
      await this.providers.initializeCodexAutoFallbackMigration()
    } catch {
      this.log.warn('Legacy Codex automatic fallback could not be reconciled')
    }
  }

  setCodexSubscriptionTransport(
    request: RestoreCodexSubscriptionTransportRequest
  ): Promise<boolean> {
    return this.providers.setCodexSubscriptionTransport(request)
  }

  async deleteProvider(
    id: string,
    scenarioModelHandling?: ProviderDeletionScenarioModelHandling
  ): Promise<SettingsSnapshot> {
    await this.providers.deleteProvider(id, scenarioModelHandling)
    return this.getSettingsView()
  }

  beginXaiOAuthLogin(): ReturnType<ProviderAccountsModule['beginXaiOAuthLogin']> {
    return this.providers.beginXaiOAuthLogin()
  }

  waitXaiOAuthLogin(): ReturnType<ProviderAccountsModule['waitXaiOAuthLogin']> {
    return this.providers.waitXaiOAuthLogin()
  }

  cancelXaiOAuthLogin(): void {
    this.providers.cancelXaiOAuthLogin()
  }

  async logoutXaiOAuth(): Promise<SettingsSnapshot> {
    await this.providers.logoutXaiOAuth()
    return this.getSettingsView()
  }

  // Optional Team enterprise provider. Every method is local-only and bounded; failures are returned
  // as TeamView status instead of throwing a global error.
  initializeTeam(): Promise<void> {
    return this.team.initialize()
  }

  getTeamView(): TeamView {
    return this.team.getView()
  }

  getTeamCallPoints(reference: unknown, signal: AbortSignal): Promise<number | undefined> {
    return this.team.callPoints(reference, signal)
  }

  getTeamLiteratureAccount(): Pick<
    TeamAccountOwner,
    'getView' | 'teamLiterature' | 'subscribeViewChanged'
  > {
    return this.team
  }

  async executeTeamSkill(
    request: unknown,
    connection: string,
    signal: AbortSignal
  ): ReturnType<TeamSkillService['execute']> {
    const result = await this.teamSkills.execute(request, connection, signal)
    if (
      result.ok &&
      typeof request === 'object' &&
      request !== null &&
      'action' in request &&
      (request.action === 'install' || request.action === 'publish')
    ) {
      this.teamNotifications.handleLocalSkillsChanged()
    }
    return result
  }

  listTeamCases(query: ListTeamCasesQuery = {}, signal?: AbortSignal): Promise<TeamCasesPage> {
    return this.team.listCases(query, signal)
  }

  getTeamCase(caseId: string, signal?: AbortSignal): Promise<TeamCaseDetail> {
    return this.team.getCase(caseId, signal)
  }

  getTeamCaseDownload(caseId: string, signal?: AbortSignal): Promise<TeamCaseDownloadTicket> {
    return this.team.getCaseDownload(caseId, signal)
  }

  uploadTeamCase(input: UploadTeamCaseInput, signal?: AbortSignal): Promise<TeamCaseDetail> {
    return this.team.uploadCase(input, signal)
  }

  async setTeamServer(request: SetTeamServerRequest): Promise<TeamView> {
    return this.team.setServerUrl(request.serverUrl)
  }

  checkTeam(request?: TeamCheckRequest): Promise<TeamView> {
    return this.team.check(request)
  }

  beginTeamLogin(openBrowser = true, signal?: AbortSignal): Promise<TeamSignInChallenge> {
    return this.team.beginLogin(openBrowser, signal)
  }

  waitTeamLogin(): Promise<TeamView> {
    return this.team.waitLogin()
  }

  cancelTeamLogin(): Promise<TeamView> {
    return this.team.cancelLogin()
  }

  refreshTeam(): Promise<TeamView> {
    return this.team.refreshCatalog()
  }

  logoutTeam(): Promise<TeamView> {
    return this.team.logout()
  }

  getTeamNotificationsSnapshot(): TeamNotificationSnapshot {
    return this.teamNotifications.getSnapshot()
  }

  refreshTeamNotifications(): Promise<TeamNotificationSnapshot> {
    return this.teamNotifications.refresh()
  }

  loadMoreTeamAnnouncements(): Promise<TeamNotificationSnapshot> {
    return this.teamNotifications.loadMoreAnnouncements()
  }

  getTeamAnnouncementDetail(
    id: string,
    connectionKey: string
  ): Promise<TeamAnnouncementDetailResult> {
    return this.teamNotifications.getAnnouncementDetail(id, connectionKey)
  }

  markTeamAnnouncementRead(
    id: string,
    connectionKey: string
  ): Promise<TeamAnnouncementMarkReadResult> {
    return this.teamNotifications.markAnnouncementRead(id, connectionKey)
  }

  acknowledgeTeamSkillChanges(
    keys: readonly string[],
    connectionKey: string
  ): TeamNotificationSnapshot {
    return this.teamNotifications.acknowledgeSkillChanges(keys, connectionKey)
  }

  notifyTeamNotificationsOnline(): void {
    this.teamNotifications.notifyOnline()
  }

  handleLocalSkillsChangedForTeamNotifications(): void {
    this.teamNotifications.handleLocalSkillsChanged()
  }

  cancelCodexLogin(signInInstallId?: string): void | Promise<void> {
    if (signInInstallId !== undefined)
      return this.runtimeManager.cancelSignInInstall(signInInstallId)
    this.providers.cancelCodexLogin()
  }

  cancelClaudeLogin(signInInstallId?: string): void | Promise<void> {
    if (signInInstallId !== undefined)
      return this.runtimeManager.cancelSignInInstall(signInInstallId)
    this.providers.cancelClaudeLogin()
  }

  async codeBuddyAccount(request: CodeBuddyAccountRequest): Promise<ValidateProviderResult> {
    if (request.action === 'cancel' && request.signInAttemptId) {
      await this.runtimeManager.cancelSignInInstall(request.signInAttemptId)
      return { ok: true, category: 'ok' }
    }
    return this.providers.codeBuddyAccount(request)
  }

  async loginIsolatedCodex(): Promise<ValidateProviderResult> {
    return this.providers.loginIsolatedCodex()
  }

  async logoutIsolatedCodex(): Promise<ValidateProviderResult> {
    return this.providers.logoutIsolatedCodex()
  }

  async loginIsolatedClaude(token: string): Promise<ValidateProviderResult> {
    return this.providers.loginIsolatedClaude(token)
  }

  async loginIsolatedClaudeBrowser(): Promise<ValidateProviderResult> {
    return this.providers.loginIsolatedClaudeBrowser()
  }

  async cancelClaudeIsolatedLogin(): Promise<void> {
    return this.providers.cancelClaudeIsolatedLogin()
  }

  async logoutIsolatedClaude(): Promise<ValidateProviderResult> {
    return this.providers.logoutIsolatedClaude()
  }

  async loginClaudeShared(): Promise<ValidateProviderResult> {
    return this.providers.loginClaudeShared()
  }

  async logoutClaudeShared(): Promise<ValidateProviderResult> {
    return this.providers.logoutClaudeShared()
  }

  async setActiveProvider(id: string, model?: string): Promise<SettingsSnapshot> {
    if (id === TEAM_PROVIDER_ID) {
      const settings = await this.repository.getSettings()
      if (settings.activeProviderId && settings.activeProviderId !== TEAM_PROVIDER_ID) {
        await this.team.capturePreviousSelection({
          providerId: settings.activeProviderId,
          ...(settings.activeModel ? { model: settings.activeModel } : {})
        })
      }
    }
    await this.providers.setActiveProvider(id, model)
    return this.getSettingsView()
  }

  async validateProvider(request: ValidateProviderRequest): Promise<ValidateProviderResult> {
    return this.providers.validateProvider(request)
  }

  async refreshProviderModels(
    request: RefreshProviderModelsRequest
  ): Promise<RefreshProviderModelsResult> {
    return this.providers.refreshProviderModels(request)
  }

  // Reports whether the OS keychain is usable so the UI can warn before a save is attempted.
  isEncryptionAvailable(): boolean {
    // Legacy RPC name: this reports whether Settings can save credentials.
    return isCredentialStorageAvailable()
  }

  // Reads the connector enablement/config block, read fresh so callers see the latest saved state.
  // Undefined when no connector has ever been configured.
  async getConnectors(): Promise<StoredConnectors | undefined> {
    return this.connectors.getConnectors()
  }

  // Lists every bundled connector with enabled / auto-allow state, plus shared NCBI credential state.
  async listConnectors(): Promise<ConnectorsSnapshot> {
    return this.connectors.listConnectors()
  }

  async listDeviceCredentials(): Promise<DeviceCredentialsSnapshot> {
    return this.connectors.listDeviceCredentials()
  }

  async deviceCredentialConsumerIds(id: string): Promise<string[]> {
    return this.connectors.deviceCredentialConsumerIds(id)
  }

  async deviceCredentialIdForServer(serverId: string): Promise<string | undefined> {
    return this.connectors.deviceCredentialIdForServer(serverId)
  }

  async createDeviceCredential(
    request: CreateDeviceCredentialRequest
  ): Promise<CreateDeviceCredentialResult> {
    return this.connectors.createDeviceCredential(request)
  }

  async updateDeviceCredential(
    request: UpdateDeviceCredentialRequest,
    withConsumersBlocked?: DeviceCredentialConsumerMutation
  ): Promise<DeviceCredentialsSnapshot> {
    return this.connectors.updateDeviceCredential(request, withConsumersBlocked)
  }

  async removeDeviceCredential(
    request: RemoveDeviceCredentialRequest
  ): Promise<DeviceCredentialsSnapshot> {
    return this.connectors.removeDeviceCredential(request)
  }

  async resolveDeviceOAuthCredential(
    id: string
  ): Promise<ResolvedOAuthDeviceCredential | undefined> {
    return this.connectors.resolveDeviceOAuthCredential(id)
  }

  setDeviceCredentialAuthenticator(
    authenticate: (credentialId: string) => Promise<void>,
    cancel: (credentialId: string) => Promise<void>,
    disconnect: (credentialId: string) => Promise<void>
  ): void {
    this.deviceCredentialAuthenticator = authenticate
    this.deviceCredentialAuthenticationCanceller = cancel
    this.deviceCredentialDisconnector = disconnect
  }

  async authenticateDeviceCredential(
    request: DeviceCredentialAuthenticationRequest
  ): Promise<DeviceCredentialsSnapshot> {
    if (!this.deviceCredentialAuthenticator) throw new Error('Device OAuth is unavailable')
    await this.deviceCredentialAuthenticator(request.id)
    return this.connectors.listDeviceCredentials()
  }

  async cancelDeviceCredentialAuthentication(
    request: DeviceCredentialAuthenticationRequest
  ): Promise<void> {
    await this.deviceCredentialAuthenticationCanceller?.(request.id)
  }

  async disconnectDeviceCredential(
    request: DeviceCredentialAuthenticationRequest,
    withConsumersBlocked?: DeviceCredentialConsumerMutation
  ): Promise<DeviceCredentialsSnapshot> {
    await this.deviceCredentialDisconnector?.(request.id)
    return this.connectors.disconnectDeviceCredential(request.id, withConsumersBlocked)
  }

  async previewCustomServerTemplateExport(id: string): Promise<ConnectorTemplateExportPreview> {
    const { preview, contents, mcpClientContents } = await this.buildCustomServerTemplateExport(id)
    return { ...preview, contents, mcpClientContents }
  }

  async buildCustomServerTemplateExport(id: string): Promise<ConnectorTemplateExport> {
    return this.connectors.buildCustomServerTemplateExport(id)
  }

  async previewCustomServerTemplateImport(contents: string): Promise<ConnectorTemplatePreview> {
    return this.connectors.previewCustomServerTemplateImport(contents)
  }

  // Returns one connector's view plus its tools (with per-tool permission) and metadata.
  async getConnectorDetail(id: string): Promise<ConnectorDetailView> {
    return this.connectors.getConnectorDetail(id)
  }

  // Enables/disables one bundled connector and returns the refreshed snapshot.
  async setConnectorEnabled(request: SetConnectorEnabledRequest): Promise<ConnectorsSnapshot> {
    return this.connectors.setConnectorEnabled(request)
  }

  // Toggles "skip approvals" for one connector (autoAllowIds) and returns the refreshed snapshot.
  async setConnectorAutoAllow(request: SetConnectorAutoAllowRequest): Promise<ConnectorsSnapshot> {
    return this.connectors.setConnectorAutoAllow(request)
  }

  // Sets one tool's policy (allow = run without a prompt [default], ask = require approval when no
  // remembered Broker grant applies, block = denied) and returns the refreshed detail.
  async setToolPermission(request: SetToolPermissionRequest): Promise<ConnectorDetailView> {
    return this.connectors.setToolPermission(request)
  }

  // Sets or clears the shared contact email and NCBI API key (encrypted at rest), returning state.
  async setNcbiCredentials(request: SetNcbiCredentialsRequest): Promise<ConnectorsSnapshot> {
    return this.connectors.setNcbiCredentials(request)
  }

  async setOpenAlexCredential(request: SetOpenAlexCredentialRequest): Promise<ConnectorsSnapshot> {
    return this.connectors.setOpenAlexCredential(request)
  }

  async validateOpenAlexCredential(
    request: ValidateOpenAlexCredentialRequest
  ): Promise<OpenAlexCredentialValidation> {
    return this.connectors.validateOpenAlexCredential(request)
  }

  // Adds a user-provided custom MCP server (add-time trust is the caller's responsibility). The
  // config is sanitized to enforce per-transport requirements before it is persisted.
  async addCustomServer(request: AddCustomServerRequest): Promise<ConnectorsSnapshot> {
    return this.connectors.addCustomServer(request)
  }

  // Enables/disables one custom MCP server and returns the refreshed snapshot.
  async setCustomServerEnabled(
    request: SetCustomServerEnabledRequest
  ): Promise<ConnectorsSnapshot> {
    return this.connectors.setCustomServerEnabled(request)
  }

  async removeCustomServer(
    request: RemoveCustomServerRequest,
    afterPersistedRemoval: (serverId: string) => Promise<void>
  ): Promise<ConnectorsSnapshot> {
    return this.connectors.removeCustomServer(request, afterPersistedRemoval)
  }
  // Edits an existing custom MCP server, keeping its immutable identity (id, name, enabled, trust).
  // Omitted env/headers keep the stored secret values; providing them replaces the set. A caller can
  // invalidate remembered authority after validation but before persistence whenever the executable,
  // endpoint, transport, arguments, or credentials change. If invalidation fails, the old server
  // configuration remains authoritative.
  async updateCustomServer(
    request: UpdateCustomServerRequest,
    beforeSecuritySensitiveUpdate?: (
      serverId: string
    ) => Promise<CustomServerSecurityChangeGuard | void>
  ): Promise<ConnectorsSnapshot> {
    return this.connectors.updateCustomServer(request, beforeSecuritySensitiveUpdate)
  }

  // Persists OAuth state through the connector module's encrypted safeStorage projection. This is
  // intentionally main-process-only; renderer settings never receive the token-bearing state.
  async saveCustomServerOAuthState(
    serverId: string,
    state: StoredCustomMcpOAuthState | undefined,
    expectedConfigurationFingerprint?: string,
    expectedOAuthClientSecretRef?: string
  ): Promise<void> {
    return this.connectors.saveCustomServerOAuthState(
      serverId,
      state,
      expectedConfigurationFingerprint,
      expectedOAuthClientSecretRef
    )
  }

  setCustomServerAuthenticator(
    authenticator: (serverId: string) => Promise<void>,
    cancel: (serverId: string) => Promise<void>,
    disconnect?: (serverId: string) => Promise<void>
  ): void {
    this.customServerAuthenticator = authenticator
    this.customServerAuthenticationCanceller = cancel
    this.customServerDisconnector = disconnect
  }

  async authenticateCustomServer(serverId: string): Promise<ConnectorsSnapshot> {
    if (!this.customServerAuthenticator) {
      throw new Error('Custom MCP OAuth is not available yet')
    }
    await this.customServerAuthenticator(serverId)
    return this.connectors.setCustomServerEnabled({ id: serverId, enabled: true })
  }

  async cancelCustomServerAuthentication(serverId: string): Promise<void> {
    await this.customServerAuthenticationCanceller?.(serverId)
  }

  async disconnectCustomServer(
    serverId: string,
    withConsumersBlocked?: DeviceCredentialConsumerMutation
  ): Promise<ConnectorsSnapshot> {
    const credentialId = await this.connectors.deviceCredentialIdForServer(serverId)
    if (credentialId) {
      if (!this.deviceCredentialDisconnector) {
        throw new Error('Device OAuth disconnect is not available yet')
      }
      await this.deviceCredentialDisconnector(credentialId)
    } else {
      if (!this.customServerDisconnector) {
        throw new Error('Custom MCP OAuth disconnect is not available yet')
      }
      await this.customServerDisconnector(serverId)
    }
    return this.connectors.disconnectCustomServer(serverId, withConsumersBlocked)
  }

  // Reports whether npm is on PATH so the installer UI can default to/enable the npm source.
  async isNpmAvailable(): Promise<boolean> {
    return this.runtimeManager.isNpmAvailable()
  }

  // Returns the bookmark folders for a provider. Used by the remote file browser Go-to dropdown.
  async getComputeBookmarks(providerId: string): Promise<string[]> {
    const settings = await this.repository.getSettings()
    const store = settings.computeBookmarks ?? {}
    const folders = store[providerId]
    return Array.isArray(folders) ? folders.filter((f): f is string => typeof f === 'string') : []
  }

  // Sets the bookmark folders for a provider. Replaces the full array for that provider.
  async setComputeBookmarks(providerId: string, folders: string[]): Promise<void> {
    await this.repository.setComputeBookmarks(providerId, folders)
  }

  // Reads the legacy settings.json granted-roots field for the one-time import into the
  // GrantedLocalRoot table (see local-fs/granted-roots-repository.ts). Malformed entries (e.g. from
  // a hand-edited settings.json) are dropped rather than failing the import. Production reads and
  // writes of granted roots go through the SQLite repository, never here.
  async getGrantedLocalRoots(): Promise<GrantedLocalRoot[]> {
    const settings = await this.repository.getSettings()
    return (settings.grantedLocalRoots ?? []).filter(
      (root): root is GrantedLocalRoot =>
        typeof root?.id === 'string' &&
        typeof root?.path === 'string' &&
        typeof root?.name === 'string' &&
        (root?.access === 'ro' || root?.access === 'rw')
    )
  }

  // Removes the legacy settings.json granted-roots field once the import into the GrantedLocalRoot
  // table has completed (see getGrantedLocalRoots).
  async clearGrantedLocalRoots(): Promise<void> {
    await this.repository.clearGrantedLocalRoots()
  }

  // Captures only non-secret backend identity. Runtime generations resolve credentials again at spawn,
  // so decrypted keys are not retained by the coordinator after AcpRuntime finishes authentication.
  async captureActiveAgentBackendSelection(): Promise<AgentBackendSelection> {
    return this.backendResolver.captureConfiguredSelection()
  }

  async captureActiveExplicitAgentBackendTarget(): Promise<ExplicitAgentBackendTarget> {
    return this.backendResolver.captureExplicitTarget()
  }

  async resolveExplicitAgentBackend(
    target: ExplicitAgentBackendTarget,
    context: AgentBackendResolutionContext = {}
  ): Promise<ResolvedAgentBackend> {
    return this.backendResolver.resolveExplicitTarget(target, context)
  }

  async resolveExplicitDirectProvider(
    target: ExplicitAgentBackendTarget
  ): ReturnType<AgentBackendResolver['resolveExplicitDirectProvider']> {
    return this.backendResolver.resolveExplicitDirectProvider(target)
  }

  async resolveAdmittedSubagentBackend(
    ...args: Parameters<ScenarioModelOwner['subagent']['resolveAdmittedBackend']>
  ): ReturnType<ScenarioModelOwner['subagent']['resolveAdmittedBackend']> {
    return this.scenarioModels.subagent.resolveAdmittedBackend(...args)
  }

  async resolveAgentBackend(
    selection: AgentBackendSelection,
    context: AgentBackendResolutionContext = {}
  ): Promise<ResolvedAgentBackend> {
    return this.backendResolver.resolveSelection(selection, context)
  }

  openHarnessSession(
    request: HarnessSessionRequest,
    lifetime: AbortSignal
  ): Promise<HarnessSession> {
    return this.harnessSessions.open(request, lifetime)
  }
}

// Production service rooted at the fixed config root with real detection dependencies.
const createDefaultSettingsService = (): SettingsService => new SettingsService()

export type { AgentBackendResolutionContext, AgentBackendSelection } from './backend-resolver'
export { SettingsService, createDefaultSettingsService }
export type { CustomServerSecurityChangeGuard }
