import type {
  CodexSubscriptionTransport,
  RestoreCodexSubscriptionTransportRequest
} from '../../shared/settings-types'
import {
  CODEX_SUBSCRIPTION_MODEL_PROVIDERS,
  codexSubscriptionTransportForProvider
} from '../../shared/codex-runtime'
import { inspectCodexAutoFallbackRollouts } from './codex-auto-fallback-migration'
import { codexSubscriptionStorageDir } from './codex-paths'
import { decodeLocalProviderModels } from '../../shared/local-provider-preset'
import { decodeProviderModels } from '../../shared/configured-provider-model'
import {
  decodeCatalogParameters,
  providerCatalogState,
  type ProviderCatalogState
} from '../../shared/provider-model-catalog-codec'
import {
  WORKBUDDY_PROFILE_MESSAGE,
  codeBuddyAccounts,
  codeBuddySiteForId,
  readCodeBuddyAccountRequest,
  type CodeBuddyAccountRequest,
  type CodeBuddyAuthMode,
  type CodeBuddySite
} from '../../shared/codebuddy-subscription'
import { hasWorkBuddyProfile } from './codebuddy-profile'
import { runCodeBuddyAuth } from './codebuddy-auth'
import { isDeepStrictEqual } from 'node:util'
import { createLogger } from '@aipoch/diagnostics/node'
import {
  BootstrapError,
  type BootstrapRequest,
  type BootstrapResult,
  type BootstrapProviderCredentialTarget,
  type BootstrapProviderOptions
} from '../../shared/bootstrap'
import {
  OFFICIAL_VENDORS,
  getOfficialVendor,
  type ModelProtocol,
  configuredProviderConnectionKind,
  isLocalProviderPresetId,
  isOfficialVendorId,
  normalizeLocalModelReasoningOverrides,
  resolveLocalModelCatalogOptions,
  sameConfiguredProviderConnection,
  sameProviderCredentialScope,
  selectConfiguredModelId,
  supportsConfiguredProviderModelList
} from '@aipoch/providers'
import { defaultVendorModel, getOfficialVendorModelIds } from '../../shared/provider-model-policy'
import {
  customProviderRequiresKey,
  providerAllowsAnonymousAccess,
  getCustomProviderBaseUrlError
} from '../../shared/provider-url-policy'
import { type ReasoningEffortProfile } from '../../shared/reasoning-effort'
import {
  providerNetworkDestination,
  providerNetworkDestinationIsTrusted
} from '../../shared/provider-network-authorization'
import { isModelStreamingCompatible } from '../../shared/agent-framework-id'

import type {
  ProviderDeletionScenarioModelHandling,
  ProviderDraft,
  ProviderValidationTarget,
  ProviderView,
  RefreshProviderModelsRequest,
  RefreshProviderModelsResult,
  SaveValidatedProviderResult,
  UpsertProviderRequest,
  ValidateProviderRequest,
  ValidateProviderResult,
  ValidationCategory,
  XaiOAuthLoginResult,
  XaiOAuthDeviceAuthorization
} from '../../shared/settings'
import {
  CLAUDE_ISOLATED_PROVIDER_ID,
  CLAUDE_SHARED_PROVIDER_ID,
  ENDPOINT_PATHS,
  TEAM_PROVIDER_ID,
  XAI_SUBSCRIPTION_PROVIDER_ID,
  claudeIsolatedProviderIdentity,
  claudeSharedProviderIdentity,
  codexSubscriptionProviderIdentity,
  isClaudeSubscriptionProvider,
  isCodexSubscriptionProvider,
  isProviderUsableByFramework,
  subscriptionFrameworks,
  isTeamProvider,
  isXaiSubscriptionProvider,
  DEFAULT_ENDPOINT_ORDER,
  preferredEndpoint,
  providerEndpoints,
  providerValidationSucceeded,
  requiresChatCompletionsBridge,
  xaiSubscriptionProviderIdentity
} from '../../shared/settings-runtime'
import {
  DEFAULT_AGENT_FRAMEWORK_ID,
  getAgentFramework,
  type AgentFrameworkId
} from '../agent-framework'
import { netFetchStandard } from '../network-fetch'
import { type ClaudeIsolatedAuthControllerPort } from './claude-isolated-auth'
import { type ClaudeSharedAuthControllerPort } from './claude-shared-auth'
import {
  ensureCodexAuthHome,
  readCodexSubscriptionRoute,
  resolveEffectiveCodexSubscriptionTransport,
  stageCodexSubscription,
  verifyCodexSubscriptionAuthentication,
  type CodexAuthControllerPort
} from './codex-auth'
import { encryptKey, maskKey, tryDecryptKey } from './crypto'
import { requireConfiguredProviderConnection } from './manual-provider-target'
import type { DeviceCredentialStore } from './device-credentials'
import {
  CLAUDE_SHARED_DISCONNECTED_MESSAGE,
  ProviderAuthLifecycleOwner
} from './provider-auth-lifecycle'
import { resolveProviderDraft } from './provider-draft-projection'
import type { ResolvedProvider } from './provider-env'
import { ProviderModelCatalogOwner } from './provider-model-catalog-owner'
import {
  assertProviderCapacity,
  assertProviderDraftLimits,
  assertProviderModelLimit
} from './provider-resource-limits'
import {
  ProviderRuntimeProjectionOwner,
  requiresNativeResponsesCompatibility,
  type ProviderRuntimeTarget,
  type RuntimeProviderModelSelection
} from './provider-runtime-projection'
import { resolveCustomTokenLimits } from './provider-token-limits'
import {
  reconcileCatalogHealth,
  buildProviderValidationPatch,
  targetForValidationResult
} from './provider-validation-state'
import type { SettingsRepository } from './repository'
import type { SystemProxyEnvironment } from './system-proxy'
import type { ApplySharedDestination, StoredProvider, StoredSettings } from './types'
import { buildValidationRequest, validateProvider as validateProviderTarget } from './validate'
import type { XaiOAuthControllerPort } from './xai-oauth'
import { XaiProviderAccountOwner } from './xai-provider-account-owner'
type ProviderAccountsModuleOptions = {
  repository: SettingsRepository
  commitSharedDestination?: (
    write: (apply: ApplySharedDestination) => Promise<void>
  ) => Promise<void>
  storageRoot: string
  userClaudeDir: string
  userCodexDir: string
  allocateSettingsIdSequence: () => number
  resolveCodeBuddyExecutable?: (
    path?: string,
    site?: CodeBuddySite,
    signal?: AbortSignal
  ) => Promise<string>
  resolveCodexExecutable: (
    adapterPath: string | undefined,
    nativePath: string | undefined,
    prepareForHarness?: boolean
  ) => Promise<string>
  resolveCodexProxyEnvironment: () => Promise<SystemProxyEnvironment | undefined>
  runClaudeSubscriptionProbe: (
    provider: ResolvedProvider,
    settings: StoredSettings
  ) => Promise<ValidateProviderResult>
  runAcpValidation?: (
    provider: ResolvedProvider,
    settings: StoredSettings,
    codexAuthenticationHome?: string
  ) => Promise<ValidateProviderResult>
  codexAuth?: CodexAuthControllerPort
  claudeIsolatedAuth?: ClaudeIsolatedAuthControllerPort
  claudeSharedAuth?: ClaudeSharedAuthControllerPort
  xaiOAuth?: XaiOAuthControllerPort
  // The optional Team account owner; supplies the "signed in" probe without owning provider records.
  team?: { isUsable: () => Promise<boolean> }
}
type PreparedProvider = {
  provider: StoredProvider
  settings: StoredSettings
  catalogBaseline?: ProviderCatalogState
}
type TaskProviderSetupRequest = Extract<
  BootstrapRequest,
  {
    action:
      | 'provider-options'
      | 'provider-save'
      | 'provider-activate'
      | 'provider-credential-target'
      | 'provider-import-subscription'
  }
>
type TaskProviderDraft = Extract<
  TaskProviderSetupRequest,
  { action: 'provider-save' | 'provider-credential-target' }
>

const log = createLogger('settings:provider-connection')

const TEAM_PROVIDER_MANAGED_MESSAGE = 'Manage the team provider in Settings → team.'

// Owns durable provider records and every provider-specific validation/authentication lifecycle;
// executable installation, runtime spawn, live ACP reconnect, and transports remain outside.
class ProviderAccountsModule {
  private readonly codeBuddyOperations = new Set<{
    site: CodeBuddySite
    action: Exclude<CodeBuddyAccountRequest['action'], 'cancel'>
    controller: AbortController
    settled: Promise<void>
  }>()
  private codeBuddyHolds = 0
  private readonly repository: SettingsRepository
  private readonly runtimeProjection = new ProviderRuntimeProjectionOwner()
  private readonly auth: ProviderAuthLifecycleOwner
  private readonly xai: XaiProviderAccountOwner
  private readonly modelCatalog: ProviderModelCatalogOwner
  private readonly providerValidationGenerations = new Map<string, number>()

  constructor(private readonly options: ProviderAccountsModuleOptions) {
    this.repository = options.repository
    this.auth = new ProviderAuthLifecycleOwner({
      ...options,
      resolveProvider: (provider, model) => this.runtimeProjection.resolveProvider(provider, model)
    })
    this.xai = new XaiProviderAccountOwner(
      this.repository,
      (operation) => this.auth.serializeAccountMutation(operation),
      options.xaiOAuth
    )
    this.modelCatalog = new ProviderModelCatalogOwner(
      this.repository,
      (provider, allowInsecureHttp) => this.resolveProvider(provider, undefined, allowInsecureHttp),
      () => this.xai.getAccessCredential()
    )
  }

  async dispose(): Promise<void> {
    this.codeBuddyHolds++
    await this.stopCodeBuddyOperations()
    await Promise.all([this.auth.dispose(), this.xai.dispose()])
  }

  private stopCodeBuddyOperations(): Promise<unknown> {
    const operations = [...this.codeBuddyOperations]
    for (const operation of operations) operation.controller.abort()
    return Promise.all(operations.map((operation) => operation.settled))
  }

  quiesceAuthentication(): ReturnType<XaiProviderAccountOwner['quiesce']> {
    this.codeBuddyHolds++
    let released = false
    const codeBuddy = this.stopCodeBuddyOperations()
    const xai = this.xai.quiesce()
    const codex = this.auth.quiesceCodexHarnessCredentials()
    return {
      settled: Promise.all([xai.settled, codex.settled, codeBuddy]).then(() => undefined),
      release: () => {
        if (released) return
        released = true
        this.codeBuddyHolds--
        codex.release()
        xai.release()
      }
    }
  }

  async prepareBootstrapCodex(): Promise<void> {
    await this.auth.serializeAccountMutation(async () => {
      const settings = await this.repository.getSettings()
      if (settings.agentFrameworkId !== 'codex') throw new BootstrapError('configuration_conflict')
      const identity = codexSubscriptionProviderIdentity()
      const existing = settings.providers.find(({ id }) => id === identity.id)
      if (
        (settings.providers.length > 0 && !existing) ||
        (existing &&
          (existing.type !== 'codex-isolated' || existing.codexAuthMode !== 'isolated')) ||
        (settings.activeProviderId && settings.activeProviderId !== identity.id)
      )
        throw new BootstrapError('configuration_conflict')
      // The historical CLI may have already signed in to this app-owned home. Creating the
      // provider through ordinary upsert would clear that authentication; never import or clear it.
      await ensureCodexAuthHome('isolated', this.options.storageRoot, existing?.codexTransport)
      if (!existing)
        await this.repository.publishBootstrapProvider(
          settings,
          {
            ...identity,
            type: 'codex-isolated',
            codexAuthMode: 'isolated',
            apiEndpoints: ['responses']
          },
          false
        )
    })
  }

  async completeBootstrapCodex(): Promise<string> {
    return this.auth.serializeAccountMutation(async () => {
      const settings = await this.repository.getSettings()
      if (settings.agentFrameworkId !== 'codex') throw new BootstrapError('configuration_conflict')
      if (settings.agentFrameworkId !== 'codex') throw new BootstrapError('configuration_conflict')
      const identity = codexSubscriptionProviderIdentity()
      const provider = settings.providers.find(({ id }) => id === identity.id)
      if (provider?.type !== 'codex-isolated' || provider.codexAuthMode !== 'isolated')
        throw new BootstrapError('configuration_conflict')
      const result = await this.auth.validateProviderAuth(
        this.resolveProvider(provider),
        settings,
        provider
      )
      if (!result?.ok || !(await this.auth.isProviderKeyUsable(provider)))
        throw new BootstrapError('credential_invalid')
      await this.repository.publishBootstrapProvider(
        settings,
        {
          ...provider,
          ...buildProviderValidationPatch(provider, result, undefined)
        },
        true
      )
      return provider.id
    })
  }

  async bootstrapOpenAi(key: string, model: string): Promise<string> {
    const settings = await this.repository.getSettings()
    const framework = settings.agentFrameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID
    const id = 'cli-openai'
    const existing = settings.providers.find((provider) => provider.id === id)
    if (
      (framework !== DEFAULT_AGENT_FRAMEWORK_ID && framework !== 'codex') ||
      settings.providers.some((provider) => provider.id !== id) ||
      (settings.activeProviderId && settings.activeProviderId !== id) ||
      (existing &&
        (existing.type !== 'official' ||
          existing.vendorId !== 'openai' ||
          (settings.activeModel ?? existing.model) !== model ||
          !existing.keyRef ||
          tryDecryptKey(existing.keyRef) !== key))
    )
      throw new BootstrapError('configuration_conflict')
    if (
      this.resolveActiveModel(
        existing ?? { id, type: 'official', vendorId: 'openai', name: 'OpenAI', model },
        model
      ) !== model
    )
      throw new BootstrapError('invalid_request')
    const draft = { type: 'official' as const, vendorId: 'openai' as const, model, key }
    const result = await this.validateProvider({ draft })
    if (!result.ok) throw new BootstrapError('credential_invalid')
    const provider: StoredProvider = {
      ...existing,
      id,
      type: 'official',
      vendorId: 'openai',
      name: existing?.name ?? 'OpenAI',
      model: existing?.model ?? model,
      keyRef: existing?.keyRef ?? encryptKey(key),
      keyMask: maskKey(key)
    }
    await this.repository.publishBootstrapProvider(
      settings,
      {
        ...provider,
        ...buildProviderValidationPatch(
          provider,
          result,
          result.testedTarget ?? { model, endpoint: 'responses' }
        )
      },
      true
    )
    return id
  }

  async bootstrapApiProvider(
    request: TaskProviderSetupRequest,
    credentials: DeviceCredentialStore
  ): Promise<BootstrapResult> {
    const settings = await this.repository.getSettings()
    if (request.action === 'provider-options') {
      return {
        ok: true,
        providerOptions: await this.taskProviderOptions(settings, credentials, request.framework)
      }
    }
    if (settings.agentFrameworkId !== request.framework)
      throw new BootstrapError('configuration_conflict')

    const { framework, model } = request
    if (request.action === 'provider-import-subscription')
      return this.saveValidatedTaskSubscriptionProvider(request)
    if (request.action === 'provider-credential-target') {
      return {
        ok: true,
        providerCredentialTarget: this.taskCredentialTarget(request, settings)
      }
    }
    const providerId =
      request.action === 'provider-save'
        ? await this.saveTaskProvider(request, settings, credentials)
        : await this.activateTaskProvider(request, settings)
    return {
      ok: true,
      providerSetup: {
        providerId,
        model,
        framework,
        saved: true,
        validation: 'passed',
        active: request.action === 'provider-activate'
      }
    }
  }

  private async saveValidatedTaskSubscriptionProvider(
    request: Extract<TaskProviderSetupRequest, { action: 'provider-import-subscription' }>,
    useSavedCodexAccount = false
  ): Promise<BootstrapResult> {
    if ((request.framework === 'codebuddy') !== Boolean(request.site))
      throw new BootstrapError('invalid_request')
    return this.auth.serializeAccountMutation(async () => {
      const settings = await this.repository.getSettings()
      if (settings.agentFrameworkId !== request.framework)
        throw new BootstrapError('configuration_conflict')
      const identity =
        request.framework === 'codex'
          ? codexSubscriptionProviderIdentity()
          : request.framework === 'claude-code'
            ? claudeSharedProviderIdentity()
            : codeBuddyAccounts[request.site!]
      const existing = settings.providers.find(({ id }) => id === identity.id)
      const expectedType =
        request.framework === 'codex'
          ? 'codex-isolated'
          : request.framework === 'claude-code'
            ? 'claude-shared'
            : 'codebuddy-subscription'
      if (useSavedCodexAccount && !existing) throw new BootstrapError('configuration_conflict')
      if (
        existing &&
        (existing.type !== expectedType ||
          existing.disconnectedAt !== undefined ||
          (request.framework === 'codex' &&
            existing.codexAuthMode !== 'imported' &&
            !(useSavedCodexAccount && existing.codexAuthMode === 'isolated')) ||
          (request.framework === 'codebuddy' && existing.codeBuddyAuthMode !== 'shared'))
      )
        throw new BootstrapError('configuration_conflict')
      if (
        request.framework === 'claude-code' &&
        settings.providers.some(({ type }) => type === 'claude-isolated')
      )
        throw new BootstrapError('configuration_conflict')
      if (request.framework === 'claude-code' && !settings.claude?.resolvedPath)
        throw new BootstrapError('runtime_unavailable')
      assertProviderCapacity(settings.providers.length, existing !== undefined)
      let provider: StoredProvider = existing ?? {
        ...identity,
        type: expectedType,
        ...(request.framework === 'codex'
          ? { codexAuthMode: 'imported' as const, apiEndpoints: ['responses'] as ModelProtocol[] }
          : request.framework === 'codebuddy'
            ? {
                codeBuddyAuthMode: 'shared' as const,
                apiEndpoints: ['chat-completions'] as ModelProtocol[]
              }
            : { model: request.model, apiEndpoints: ['messages'] as ModelProtocol[] })
      }
      let stagedCodex: Awaited<ReturnType<typeof stageCodexSubscription>> | undefined
      try {
        if (request.framework === 'codex') {
          if (!settings.codex?.resolvedPath || !this.options.runAcpValidation)
            throw new BootstrapError('runtime_unavailable')
          // Validate the requested model before copying an account into this Profile.
          this.taskModelTarget(provider, request.model, request.framework)
          try {
            if (!existing) {
              stagedCodex = await stageCodexSubscription(this.options.userCodexDir)
            } else {
              if (!useSavedCodexAccount)
                await this.auth.prepareCodexProviderUpsert(
                  { type: 'codex-shared' },
                  existing,
                  () => {},
                  true
                )
              await verifyCodexSubscriptionAuthentication(
                codexSubscriptionStorageDir(this.options.storageRoot)
              )
            }
          } catch {
            throw new BootstrapError('credential_invalid')
          }
        } else if (request.framework === 'codebuddy') {
          if (!settings.codebuddyPath || !this.options.runAcpValidation)
            throw new BootstrapError('runtime_unavailable')
          const outcome = await this.withCodeBuddyOperation(request.site!, 'login', (signal) =>
            this.runCodeBuddy(request.site!, 'login', signal, 'shared')
          )
          if (!outcome.authenticated) throw new BootstrapError('credential_invalid')
          if (!outcome.models?.includes(request.model))
            throw new BootstrapError('provider_validation_failed', 'model-not-found')
          provider = {
            ...provider,
            fetchedModels: outcome.models,
            model: existing?.model ?? request.model,
            modelReasoningEfforts: outcome.modelReasoningEfforts
          }
        }
        const tested = this.taskModelTarget(provider, request.model, request.framework)
        let validation: ValidateProviderResult
        if (request.framework === 'codebuddy' || stagedCodex) {
          validation = await this.options.runAcpValidation!(tested, settings, stagedCodex?.home)
        } else {
          const auth = await this.auth.validateProviderAuth(tested, settings, existing, true)
          if (!auth?.ok)
            throw new BootstrapError(
              auth?.category === 'auth' ? 'credential_invalid' : 'provider_validation_failed',
              auth?.category
            )
          validation =
            request.framework === 'codex'
              ? await this.options.runAcpValidation!(tested, settings)
              : auth
        }
        if (!validation.ok || validation.frameworkIncompatible)
          throw new BootstrapError(
            'provider_validation_failed',
            validation.frameworkIncompatible ? 'incompatible' : validation.category
          )
        if (validation.applied === false) throw new BootstrapError('configuration_conflict')
        if (validation.testedTarget?.model && validation.testedTarget.model !== request.model)
          throw new BootstrapError('provider_validation_failed', 'model-not-found')
        const target: ProviderValidationTarget = {
          ...validation.testedTarget,
          model: request.model,
          endpoint:
            request.framework === 'codex'
              ? 'responses'
              : request.framework === 'codebuddy'
                ? 'chat-completions'
                : 'messages'
        }
        const saveProvider = (): Promise<StoredSettings> =>
          this.repository.upsertProvider(
            { ...provider, ...buildProviderValidationPatch(provider, validation, target) },
            existing?.id,
            {
              expectedFramework: request.framework,
              createOnly: !existing,
              ...(existing ? { expectedConfigRevision: existing.configRevision ?? 0 } : {})
            }
          )
        if (stagedCodex)
          await this.auth.publishImportedCodexSubscription(stagedCodex.home, saveProvider)
        else await saveProvider()
        const current = await this.repository.getSettings()
        return {
          ok: true,
          providerSetup: {
            providerId: provider.id,
            model: request.model,
            framework: request.framework,
            saved: true,
            validation: 'passed',
            active:
              current.activeProviderId === provider.id && current.activeModel === request.model
          }
        }
      } finally {
        await stagedCodex?.dispose()
      }
    })
  }

  private async taskProviderOptions(
    settings: StoredSettings,
    credentials: DeviceCredentialStore,
    framework = settings.agentFrameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID
  ): Promise<BootstrapProviderOptions> {
    const runtime = getAgentFramework(framework)
    const modelOption = (
      provider: StoredProvider,
      id: string
    ): BootstrapProviderOptions['official'][number]['models'][number] => {
      const apiEndpoints = this.resolveProviderApiEndpoints(provider, id)
      return {
        id,
        apiEndpoints,
        compatible:
          isProviderUsableByFramework({ type: provider.type, apiEndpoints }, runtime) &&
          isModelStreamingCompatible(framework, provider.modelStreaming?.[id]),
        credentialRequired: !providerAllowsAnonymousAccess({ ...provider, model: id })
      }
    }
    return {
      framework,
      selectedFramework: settings.agentFrameworkId ?? null,
      active: {
        providerId: settings.activeProviderId ?? null,
        model: settings.activeModel ?? null
      },
      providers: settings.providers.map((provider) => ({
        id: provider.id,
        name: provider.name,
        type: provider.type,
        models: this.toProviderView(provider).models.map((id) => modelOption(provider, id)),
        ...(provider.lastValidatedAt &&
        provider.lastValidatedTarget?.model &&
        provider.lastValidatedTarget.endpoint
          ? {
              lastValidated: {
                model: provider.lastValidatedTarget.model,
                protocol: provider.lastValidatedTarget.endpoint
              }
            }
          : {}),
        authentication:
          provider.type === 'official' || provider.type === 'custom'
            ? 'api'
            : isTeamProvider(provider.type)
              ? 'app-managed'
              : 'user-sign-in'
      })),
      official: OFFICIAL_VENDORS.flatMap((vendor) =>
        (vendor.regions ?? [undefined]).map((region) => ({
          vendorId: vendor.id,
          name: vendor.label,
          ...(region ? { region: region.id, regionLabel: region.label } : {}),
          models: getOfficialVendorModelIds(vendor.id, region?.id).map((id) =>
            modelOption(
              {
                id: vendor.id,
                name: vendor.label,
                type: 'official',
                vendorId: vendor.id,
                region: region?.id
              },
              id
            )
          )
        }))
      ),
      customProtocols: [...runtime.supportedApiTypes],
      credentialRefs: (await credentials.list()).flatMap((credential) =>
        credential.kind !== 'oauth'
          ? [{ id: credential.id, displayName: credential.displayName }]
          : []
      )
    }
  }

  private taskProviderDraft(request: TaskProviderDraft): StoredProvider {
    const { providerType: type, model, baseUrl, protocol, vendorId, region } = request
    const vendor = isOfficialVendorId(vendorId) ? getOfficialVendor(vendorId) : undefined
    if (
      type === 'official'
        ? !vendor ||
          baseUrl ||
          protocol ||
          (region && !vendor.regions?.some(({ id }) => id === region))
        : !baseUrl || !protocol || vendorId || region || getCustomProviderBaseUrlError(baseUrl)
    )
      throw new BootstrapError('invalid_request')
    return {
      id: request.providerId ?? this.createProviderId(),
      type,
      model,
      name: request.name ?? vendor?.label ?? 'Custom API provider',
      ...(vendor ? { vendorId: vendor.id, region } : { baseUrl, apiEndpoints: [protocol!] })
    }
  }

  private taskCredentialTarget(
    request: TaskProviderDraft,
    settings: StoredSettings
  ): BootstrapProviderCredentialTarget {
    if (settings.providers.some(({ id }) => id === request.providerId))
      throw new BootstrapError('configuration_conflict')
    const resolved = this.taskModelTarget(
      this.taskProviderDraft(request),
      request.model,
      request.framework
    )
    const { endpoint, url } = buildValidationRequest(
      resolved,
      false,
      this.validationFrameworkEndpoints(resolved, settings)
    )
    if (!endpoint) throw new BootstrapError('provider_validation_failed', 'incompatible')
    return { protocol: endpoint, endpoint: url }
  }

  private async saveTaskProvider(
    request: Extract<TaskProviderSetupRequest, { action: 'provider-save' }>,
    settings: StoredSettings,
    credentials: DeviceCredentialStore
  ): Promise<string> {
    const {
      credentialRef,
      framework,
      providerId: targetId,
      expectedProtocol,
      expectedEndpoint
    } = request
    const draft = this.taskProviderDraft(request)
    if (
      (request.key && credentialRef) ||
      Boolean(targetId) !== Boolean(expectedProtocol) ||
      Boolean(targetId) !== Boolean(expectedEndpoint)
    )
      throw new BootstrapError('invalid_request')
    if (targetId) {
      const target = this.taskCredentialTarget(request, settings)
      if (target.protocol !== expectedProtocol || target.endpoint !== expectedEndpoint)
        throw new BootstrapError('configuration_conflict')
    }

    let key = request.key
    if (credentialRef) {
      try {
        key = await credentials.resolveStatic(credentialRef, { kind: 'env', name: 'API_KEY' })
      } catch {
        throw new BootstrapError('credential_invalid')
      }
    }
    if (!key && !providerAllowsAnonymousAccess(draft))
      throw new BootstrapError(credentialRef ? 'credential_invalid' : 'provider_credential_missing')

    const { validation, providerId } = await this.saveValidatedProvider(
      { ...draft, ...(key ? { key } : {}) },
      framework,
      Boolean(targetId)
    )
    if (!providerId) throw new BootstrapError('provider_validation_failed', validation.category)
    return providerId
  }

  private taskModelTarget(
    provider: StoredProvider,
    model: string,
    framework: AgentFrameworkId
  ): ResolvedProvider {
    let target: ProviderRuntimeTarget
    try {
      target = this.resolveRuntimeTarget(
        provider,
        { kind: 'required', model },
        getAgentFramework(framework)
      )
    } catch {
      throw new BootstrapError('provider_validation_failed', 'model-not-found')
    }
    if (!target.frameworkCompatible || !target.modelBridgeSupported)
      throw new BootstrapError('provider_validation_failed', 'incompatible')
    return target.provider
  }

  private async activateTaskProvider(
    request: Extract<TaskProviderSetupRequest, { action: 'provider-activate' }>,
    settings: StoredSettings
  ): Promise<string> {
    const { providerId, model, framework, expectedActiveProviderId, expectedActiveModel } = request
    const checkSelection = (current: StoredSettings): void => {
      if (
        current.agentFrameworkId !== framework ||
        (current.activeProviderId ?? null) !== expectedActiveProviderId ||
        (current.activeModel ?? null) !== expectedActiveModel
      )
        throw new BootstrapError('configuration_conflict')
    }
    checkSelection(settings)
    const provider = settings.providers.find(({ id }) => id === providerId)
    if (
      provider &&
      ((framework === 'codex' && isCodexSubscriptionProvider(provider.type)) ||
        (framework === 'claude-code' && provider.type === 'claude-shared') ||
        (framework === 'codebuddy' && provider.type === 'codebuddy-subscription'))
    ) {
      await this.saveValidatedTaskSubscriptionProvider(
        {
          action: 'provider-import-subscription',
          framework,
          model,
          ...(framework === 'codebuddy' ? { site: codeBuddySiteForId(providerId) } : {})
        },
        framework === 'codex'
      )
      const verified = await this.repository.getSettings()
      checkSelection(verified)
      const candidate = verified.providers.find(({ id }) => id === providerId)
      if (
        !candidate ||
        candidate.lastValidatedTarget?.model !== model ||
        candidate.lastValidatedTarget.endpoint !==
          (framework === 'codex'
            ? 'responses'
            : framework === 'codebuddy'
              ? 'chat-completions'
              : 'messages')
      )
        throw new BootstrapError('configuration_conflict')
      await this.repository.setActiveProvider(providerId, model, (current) => {
        checkSelection(current)
        if (
          !isDeepStrictEqual(
            current.providers.find(({ id }) => id === providerId),
            candidate
          )
        )
          throw new BootstrapError('configuration_conflict')
      })
      return providerId
    }
    if (!provider || (provider.type !== 'official' && provider.type !== 'custom'))
      throw new BootstrapError('invalid_request')
    const tested = this.taskModelTarget(provider, model, framework)
    if (!tested.key && !providerAllowsAnonymousAccess(tested))
      throw new BootstrapError('credential_invalid')
    const validation = await this.validateResolvedProvider({ providerId, model }, settings, {
      provider: tested,
      storedId: providerId
    })
    if (validation.applied === false) throw new BootstrapError('configuration_conflict')
    if (!validation.ok || validation.frameworkIncompatible)
      throw new BootstrapError(
        'provider_validation_failed',
        validation.frameworkIncompatible ? 'incompatible' : validation.category
      )
    const evidence = targetForValidationResult(validation, {
      model,
      endpoint: preferredEndpoint(
        tested.apiEndpoints ?? ['messages'],
        this.validationFrameworkEndpoints(tested, settings) ?? DEFAULT_ENDPOINT_ORDER
      )
    })

    await this.repository.setActiveProvider(providerId, model, (current) => {
      checkSelection(current)
      const candidate = current.providers.find(({ id }) => id === providerId)
      if (
        !candidate ||
        (candidate.configRevision ?? 0) !== (provider.configRevision ?? 0) ||
        !this.sameValidationTarget(tested, this.taskModelTarget(candidate, model, framework)) ||
        !evidence ||
        !providerValidationSucceeded(candidate, evidence)
      )
        throw new BootstrapError('configuration_conflict')
    })
    return providerId
  }

  // Keeps provider-before-Connector ordering in SettingsService's whole-settings migration path.
  async migrateLegacyKeyRefs(providers: readonly StoredProvider[]): Promise<boolean> {
    let changed = false
    for (const provider of providers) {
      if (!provider.keyRef?.startsWith('plain:')) continue
      const key = tryDecryptKey(provider.keyRef)
      if (!key) continue
      await this.repository.upsertProvider({ ...provider, keyRef: encryptKey(key) })
      changed = true
    }
    return changed
  }
  async upsertProvider(request: UpsertProviderRequest): Promise<void> {
    return this.auth.serializeAccountMutation(() =>
      this.upsertProviderNow({ ...request, allowInsecureHttp: false })
    )
  }
  initializeCodexAutoFallbackMigration(): Promise<void> {
    return this.auth.serializeAccountMutation(async () => {
      const { providers } = await this.repository.getSettings()
      const provider = providers.find(({ type }) => isCodexSubscriptionProvider(type))
      if (
        !provider ||
        (provider.codexTransport ?? 'auto') !== 'auto' ||
        provider.codexAutoUseHttps !== true
      )
        return

      const route = await readCodexSubscriptionRoute(this.options.storageRoot)
      if (route.hasExternalRoute) return
      const result = await inspectCodexAutoFallbackRollouts(
        codexSubscriptionStorageDir(this.options.storageRoot)
      )
      if (result === 'safe')
        await this.commitCodexSubscriptionTransport(provider, 'auto', 'legacy-auto-cleanup')
      log.info('Checked legacy Codex automatic fallback', { result })
    })
  }

  setCodexSubscriptionTransport(
    request: RestoreCodexSubscriptionTransportRequest
  ): Promise<boolean> {
    return this.auth.serializeAccountMutation(async () => {
      const { providers } = await this.repository.getSettings()
      const provider = providers.find(({ type }) => isCodexSubscriptionProvider(type))
      const route = await readCodexSubscriptionRoute(this.options.storageRoot)
      if (
        !provider ||
        route.hasExternalRoute ||
        !codexSubscriptionTransportForProvider(request.currentProvider) ||
        (route.effectiveProviderId !== request.currentProvider &&
          route.effectiveProviderId !== CODEX_SUBSCRIPTION_MODEL_PROVIDERS[request.transport])
      )
        throw new Error(
          'The Codex subscription connection changed. Try to resume the conversation again.'
        )

      return this.commitCodexSubscriptionTransport(
        provider,
        request.transport,
        'one-click-recovery'
      )
    })
  }

  private async commitCodexSubscriptionTransport(
    provider: StoredProvider,
    transport: CodexSubscriptionTransport,
    reason: 'legacy-auto-cleanup' | 'one-click-recovery'
  ): Promise<boolean> {
    await ensureCodexAuthHome('isolated', this.options.storageRoot, transport, reason, true)
    try {
      return await this.repository.setCodexSubscriptionTransport(
        provider.id,
        transport,
        provider.configRevision ?? 0
      )
    } catch (error) {
      // Settings remains authoritative when its commit fails. Restore the prior projection so the
      // next native launch sees the same transport even before the resolver reconciles the profile.
      try {
        const { providers } = await this.repository.getSettings()
        const current = providers.find(({ id }) => id === provider.id)
        if (current) {
          await ensureCodexAuthHome(
            'isolated',
            this.options.storageRoot,
            resolveEffectiveCodexSubscriptionTransport(current),
            'profile-sync',
            true,
            current.codexAutoUseHttps === true
          )
        }
      } catch {
        log.warn('Codex subscription connection projection will be reconciled on next launch')
      }
      throw error
    }
  }

  private async prepareProvider(request: UpsertProviderRequest): Promise<PreparedProvider> {
    if (isTeamProvider(request.type) || request.id === TEAM_PROVIDER_ID) {
      throw new Error(TEAM_PROVIDER_MANAGED_MESSAGE)
    }
    assertProviderDraftLimits(request)
    const settings = await this.repository.getSettings()
    if (
      request.type === 'codebuddy-subscription' ||
      (request.id &&
        codeBuddySiteForId(request.id) &&
        !settings.providers.some(
          (provider) => provider.id === request.id && provider.type !== 'codebuddy-subscription'
        ))
    )
      throw new Error('Use the CodeBuddy account sign-in to configure this provider.')
    if (
      request.requireExisting &&
      (!request.id || !settings.providers.some((provider) => provider.id === request.id))
    ) {
      throw new Error('Provider no longer exists.')
    }
    if (request.expectedConfigRevision !== undefined) {
      const source = settings.providers.find(({ id }) => id === request.id)
      if (
        !Number.isSafeInteger(request.expectedConfigRevision) ||
        request.expectedConfigRevision < 0 ||
        !source ||
        (source.configRevision ?? 0) !== request.expectedConfigRevision
      )
        throw new Error('Provider configuration changed. Your draft has not been saved.')
    }
    const subscriptionIdentity = isCodexSubscriptionProvider(request.type)
      ? codexSubscriptionProviderIdentity()
      : request.type === 'claude-isolated'
        ? claudeIsolatedProviderIdentity()
        : request.type === 'claude-shared'
          ? claudeSharedProviderIdentity()
          : request.type === 'xai-subscription'
            ? xaiSubscriptionProviderIdentity()
            : undefined
    const requestedId = subscriptionIdentity?.id ?? request.id
    const existing = requestedId
      ? settings.providers.find((provider) => provider.id === requestedId)
      : undefined
    assertProviderCapacity(settings.providers.length, existing !== undefined)
    const reimportCodexAuthentication =
      request.type === 'codex-shared' && request.reimportCodexAuthentication === true
    await this.auth.prepareCodexProviderUpsert(request, existing, () => {
      if (reimportCodexAuthentication && requestedId) {
        this.advanceProviderValidationGeneration(requestedId)
      }
    })

    const provider: StoredProvider = {
      id: subscriptionIdentity?.id ?? existing?.id ?? request.id ?? this.createProviderId(),
      type: request.type === 'codex-shared' ? 'codex-isolated' : request.type,
      name:
        subscriptionIdentity?.name ??
        (request.name?.trim() || existing?.name || 'Untitled provider')
    }

    const carryKey = (requestedKey = request.key): boolean => {
      const key =
        provider.cloudflare || provider.manualConnection ? requestedKey?.trim() : requestedKey
      if (key) {
        provider.keyRef = encryptKey(key)
        provider.keyMask = maskKey(key)
      } else if (existing?.keyRef && sameProviderCredentialScope(existing, provider)) {
        provider.keyRef = existing.keyRef
        provider.keyMask = existing.keyMask
      }
      return Boolean(provider.keyRef)
    }

    let credentialsChanged = false
    let catalogBaseline: ProviderCatalogState | undefined
    if (isCodexSubscriptionProvider(request.type)) {
      provider.apiEndpoints = ['responses']
      provider.codexAuthMode = request.type === 'codex-shared' ? 'imported' : 'isolated'
      provider.codexTransport = request.codexTransport ?? existing?.codexTransport ?? 'auto'
      if (
        request.codexTransport === undefined &&
        provider.codexTransport === 'auto' &&
        (existing?.codexTransport ?? 'auto') === 'auto' &&
        existing?.codexAutoUseHttps !== undefined
      ) {
        provider.codexAutoUseHttps = existing.codexAutoUseHttps
      }
      credentialsChanged =
        existing !== undefined &&
        (existing.codexAuthMode !== provider.codexAuthMode || reimportCodexAuthentication)
    } else if (request.type === 'xai-subscription') {
      provider.apiEndpoints = ['messages', 'chat-completions', 'responses']
      provider.model = request.model?.trim() || existing?.model || defaultVendorModel('xai')
      if (existing?.fetchedModels) provider.fetchedModels = existing.fetchedModels
      if (existing?.keyRef) provider.keyRef = existing.keyRef
      if (existing?.accountEmail) provider.accountEmail = existing.accountEmail
      credentialsChanged = provider.model !== existing?.model
    } else if (request.type === 'claude-isolated') {
      provider.apiEndpoints = ['messages']
      if (existing?.keyRef) {
        provider.keyRef = existing.keyRef
        provider.keyMask = existing.keyMask
      }
      if (existing?.expiresAt !== undefined) provider.expiresAt = existing.expiresAt
      const model =
        request.model === undefined ? existing?.model : request.model.trim() || undefined
      credentialsChanged = model !== existing?.model
      if (model) provider.model = model
    } else if (request.type === 'claude-shared') {
      provider.apiEndpoints = ['messages']
      const model =
        request.model === undefined ? existing?.model : request.model.trim() || undefined
      credentialsChanged = model !== existing?.model
      if (model) provider.model = model
      if (existing?.disconnectedAt !== undefined) provider.disconnectedAt = existing.disconnectedAt
    } else if (request.type === 'official') {
      const vendorId = isOfficialVendorId(request.vendorId) ? request.vendorId : existing?.vendorId
      if (!vendorId) throw new Error('A vendor is required for an official provider.')
      const region =
        request.region ?? (vendorId === existing?.vendorId ? existing.region : undefined)
      provider.vendorId = vendorId
      if (region) provider.region = region
      if (configuredProviderConnectionKind(vendorId)) {
        const configuredModels = supportsConfiguredProviderModelList(vendorId)
          ? request.manualModels
          : undefined
        const models =
          configuredModels === undefined
            ? existing?.vendorId === vendorId
              ? existing.manualModels
              : undefined
            : decodeProviderModels(configuredModels)
        if (configuredModels !== undefined && !models) throw new Error('Enter a valid model list.')
        const modelIds = models?.map(({ id }) => id)
        const model = selectConfiguredModelId(request.model ?? existing?.model, modelIds)
        const connection = requireConfiguredProviderConnection(
          vendorId,
          {
            cloudflare:
              request.cloudflare === undefined ? existing?.cloudflare : request.cloudflare,
            manualConnection:
              request.manualConnection === undefined
                ? existing?.manualConnection
                : request.manualConnection
          },
          modelIds ?? [model]
        )
        if (connection.cloudflare) provider.cloudflare = connection.cloudflare
        if (connection.manualConnection) provider.manualConnection = connection.manualConnection
        if (models) provider.manualModels = models
        provider.model = model
      }
      if ((provider.cloudflare || provider.manualConnection) && !provider.manualModels) {
        // The override belongs to the selected model and deployment, even when a key is reusable.
        const priorContextWindow =
          existing &&
          provider.model === existing.model &&
          sameConfiguredProviderConnection(provider, existing)
            ? existing.contextWindow
            : undefined
        Object.assign(
          provider,
          resolveCustomTokenLimits(
            { type: request.type, contextWindow: request.contextWindow },
            {
              contextWindow: priorContextWindow
            }
          )
        )
      }
      provider.catalogParameters =
        request.catalogParameters === undefined
          ? vendorId === existing?.vendorId && region === existing.region
            ? existing.catalogParameters
            : undefined
          : decodeCatalogParameters(request.catalogParameters)
      if (request.catalogParameters && !provider.catalogParameters)
        throw new Error('Invalid catalog parameters.')
      if (
        existing &&
        vendorId === existing.vendorId &&
        region === existing.region &&
        !request.key &&
        isDeepStrictEqual(provider.catalogParameters ?? {}, existing.catalogParameters ?? {})
      ) {
        Object.assign(provider, providerCatalogState(existing))
      }
      carryKey()
      credentialsChanged =
        Boolean(request.key) ||
        !existing ||
        provider.region !== existing.region ||
        !sameConfiguredProviderConnection(provider, existing) ||
        ((provider.cloudflare !== undefined || provider.manualConnection !== undefined) &&
          provider.model !== existing?.model)
    } else if (request.type === 'custom') {
      const baseUrl = request.baseUrl?.trim() || existing?.baseUrl
      const tokenLimits = resolveCustomTokenLimits(request, existing)
      if (!baseUrl) throw new Error('Base URL is required for a custom provider.')
      const allowInsecureHttp = request.allowInsecureHttp === true
      const baseUrlError = getCustomProviderBaseUrlError(baseUrl, { allowInsecureHttp })
      if (baseUrlError) throw new Error(baseUrlError)
      const localPresetId =
        request.localPresetId === undefined ? existing?.localPresetId : request.localPresetId
      if (isLocalProviderPresetId(localPresetId)) provider.localPresetId = localPresetId
      provider.baseUrl = baseUrl

      const requestedKey = provider.localPresetId ? request.key?.trim() : request.key
      const sameCustomKind =
        existing?.type === 'custom' && provider.localPresetId === existing.localPresetId
      const sameConnection = sameCustomKind && baseUrl === existing.baseUrl?.trim()
      if (provider.localPresetId && sameCustomKind) {
        if (sameConnection && !requestedKey) {
          Object.assign(provider, providerCatalogState(existing))
        } else {
          // Keep synced provenance across endpoint or credential changes; capabilities must be re-fetched.
          provider.fetchedModels =
            existing.modelCatalog?.models.map(({ id }) => id) ?? existing.fetchedModels
        }
      }
      const hasKey = carryKey(requestedKey)
      // An empty model list is valid only when the active connection's catalog confirms zero models.
      catalogBaseline = this.modelCatalog.applyDraft(
        request.catalogDraftToken,
        provider,
        existing,
        allowInsecureHttp
      )
      const allowEmptyLocalModels =
        resolveLocalModelCatalogOptions(provider.localPresetId)?.allowEmpty === true &&
        provider.modelCatalog?.models.length === 0
      let model = request.model?.trim() || existing?.model
      if (request.localModels !== undefined) {
        const models = decodeLocalProviderModels(request.localModels, allowEmptyLocalModels)
        if (!models) throw new Error('Enter a valid local model list.')
        provider.localModels = provider.localPresetId
          ? normalizeLocalModelReasoningOverrides(provider.localPresetId, models, true)
          : models
      } else if (sameConnection && existing.localModels) {
        provider.localModels = existing.localModels
      }
      if (provider.localModels) {
        model = selectConfiguredModelId(
          model,
          provider.localModels.map(({ id }) => id)
        )
      }
      if (!model && !(allowEmptyLocalModels && provider.localModels?.length === 0))
        throw new Error('Model is required for a custom provider.')
      // Local services may allow anonymous access. Remote gateways require credentials.
      if (!hasKey && customProviderRequiresKey(baseUrl)) {
        throw new Error('API key is required for a custom provider.')
      }
      provider.model = model
      Object.assign(provider, tokenLimits)
      if (provider.localModels) delete provider.contextWindow
      provider.supportsImageInput =
        request.supportsImageInput ?? existing?.supportsImageInput ?? false
      provider.reasoningEffortPreset =
        request.reasoningEffortPreset ?? existing?.reasoningEffortPreset ?? 'standard-5'
      provider.reasoningEffortTransport =
        request.reasoningEffortTransport ?? existing?.reasoningEffortTransport ?? 'reasoning-effort'
      provider.apiEndpoints = request.apiEndpoints ?? existing?.apiEndpoints ?? ['messages']
      credentialsChanged =
        Boolean(requestedKey) ||
        provider.baseUrl !== existing?.baseUrl ||
        provider.model !== existing?.model ||
        provider.apiEndpoints.join(',') !== (existing?.apiEndpoints ?? []).join(',')
    }

    if (existing?.lastValidatedAt !== undefined && !credentialsChanged)
      provider.lastValidatedAt = existing.lastValidatedAt
    if (existing?.lastValidatedTarget !== undefined && !credentialsChanged)
      provider.lastValidatedTarget = existing.lastValidatedTarget
    const preserveValidationFailure =
      !credentialsChanged ||
      (provider.type === 'claude-shared' && provider.disconnectedAt !== undefined)
    if (existing?.lastValidationFailure !== undefined && preserveValidationFailure)
      provider.lastValidationFailure = existing.lastValidationFailure

    if (request.type !== 'custom')
      catalogBaseline = this.modelCatalog.applyDraft(request.catalogDraftToken, provider, existing)
    if (
      provider.type === 'official' &&
      !provider.keyRef &&
      !providerAllowsAnonymousAccess({ ...provider, model: request.model ?? provider.model })
    )
      throw new Error('API key is required for an official provider.')
    return {
      provider: existing ? reconcileCatalogHealth(existing, provider) : provider,
      settings,
      catalogBaseline
    }
  }

  private async upsertProviderNow(request: UpsertProviderRequest): Promise<void> {
    const { provider, settings, catalogBaseline } = await this.prepareProvider(request)
    const editId = request.requireExisting ? request.id : undefined
    if (isClaudeSubscriptionProvider(provider.type)) {
      const outgoingId =
        provider.type === 'claude-shared' ? CLAUDE_ISOLATED_PROVIDER_ID : CLAUDE_SHARED_PROVIDER_ID
      const collapsedCardWasActive =
        settings.activeProviderId === provider.id || settings.activeProviderId === outgoingId
      await this.repository.upsertProvider(provider, editId, {
        expectedConfigRevision: request.expectedConfigRevision
      })
      if (collapsedCardWasActive) {
        await this.repository.setActiveProvider(provider.id, this.resolveActiveModel(provider))
      }
      return
    }

    const savedLocalProvider = provider.localPresetId
      ? settings.providers.find(({ id }) => id === provider.id)
      : undefined
    await this.repository.upsertProvider(provider, editId, {
      catalogBaseline,
      expectedConfigRevision:
        request.expectedConfigRevision ??
        (savedLocalProvider ? (savedLocalProvider.configRevision ?? 0) : undefined)
    })
    if (provider.localPresetId) {
      log.info('Local provider configuration saved', {
        providerId: provider.id,
        localPresetId: provider.localPresetId,
        localModelCount: provider.localModels?.length ?? 0,
        updated: Boolean(editId || savedLocalProvider)
      })
    }
  }

  private async prepareProviderEdit(request: UpsertProviderRequest): Promise<
    PreparedProvider & {
      requireExisting: boolean
      expectedConfigRevision?: number
    }
  > {
    if (request.type !== 'custom' && request.type !== 'official')
      throw new Error('Connection testing edits requires an API-key provider.')
    const prepared = await this.prepareProvider(request)
    const existing = prepared.settings.providers.find(({ id }) => id === prepared.provider.id)
    return {
      ...prepared,
      requireExisting: Boolean(existing),
      expectedConfigRevision: existing ? (existing.configRevision ?? 0) : undefined
    }
  }

  async saveValidatedProvider(
    request: UpsertProviderRequest,
    expectedFramework?: AgentFrameworkId,
    createOnly = false
  ): Promise<SaveValidatedProviderResult> {
    const prepared = await this.prepareProviderEdit(request)
    if (expectedFramework !== undefined && prepared.settings.agentFrameworkId !== expectedFramework)
      throw new BootstrapError('configuration_conflict')
    const saved = prepared.settings.providers.find(({ id }) => id === prepared.provider.id)
    if (createOnly && saved) throw new BootstrapError('configuration_conflict')
    const requestedModel = request.model?.trim() || undefined
    // Probe the model selected during preparation. Catalog providers can still supply one explicitly.
    const modelOverride =
      request.type === 'official' && prepared.provider.model === undefined
        ? requestedModel
        : undefined
    // Validation metadata can change without a configuration revision. A successful probe of the
    // same connection must not overwrite a newer health observation while waiting to commit.
    const tested =
      expectedFramework !== undefined && request.model
        ? this.taskModelTarget(prepared.provider, request.model, expectedFramework)
        : this.resolveProvider(prepared.provider, modelOverride, request.allowInsecureHttp === true)
    const expectedValidationState =
      saved &&
      this.sameValidationTarget(
        tested,
        this.resolveProvider(saved, undefined, request.allowInsecureHttp === true)
      )
        ? {
            lastValidatedAt: saved.lastValidatedAt,
            lastValidatedTarget: saved.lastValidatedTarget,
            lastValidationFailure: saved.lastValidationFailure
          }
        : undefined
    const validation = await this.validateProviderEdit(prepared.provider, prepared.settings, tested)
    if (expectedFramework !== undefined && validation.applied === false)
      throw new BootstrapError('configuration_conflict')
    if (!validation.ok) return { validation }
    if (validation.applied === false)
      throw new Error(
        'Provider connection status changed. Your changes have not been saved. Test the connection again.'
      )
    const target = targetForValidationResult(validation, validation.testedTarget)
    const provider = {
      ...prepared.provider,
      ...buildProviderValidationPatch(
        expectedValidationState && saved ? saved : prepared.provider,
        validation,
        target
      )
    }
    await this.auth.serializeAccountMutation(async () => {
      const current = await this.repository.getSettings()
      const exists = current.providers.some(({ id }) => id === provider.id)
      if (!prepared.requireExisting && exists)
        throw createOnly
          ? new BootstrapError('configuration_conflict')
          : new Error('Provider configuration changed. Your draft has not been saved.')
      assertProviderCapacity(current.providers.length, exists)
      const networkDestination =
        provider.type === 'custom' ? providerNetworkDestination(provider.baseUrl ?? '') : undefined
      const persist = async (applySharedDestination?: ApplySharedDestination): Promise<void> => {
        await this.repository.upsertProvider(
          provider,
          prepared.requireExisting ? provider.id : undefined,
          {
            expectedFramework,
            createOnly,
            catalogBaseline: prepared.catalogBaseline,
            expectedConfigRevision: prepared.expectedConfigRevision,
            expectedValidationState,
            networkDestination,
            applySharedDestination,
            previouslyShared: providerNetworkDestinationIsTrusted(
              provider.baseUrl ?? '',
              prepared.settings.notebookNetwork?.trustedPrivateDestinations ?? []
            ),
            validationMatches: (merged) => {
              const matches = this.sameValidationTarget(
                tested,
                this.resolveProvider(merged, tested.model, true)
              )
              if (!matches) validation.applied = false
              return matches
            }
          }
        )
      }
      if (networkDestination && this.options.commitSharedDestination)
        await this.options.commitSharedDestination(persist)
      else await persist()
    })
    log.info('Validated provider configuration saved', {
      providerType: provider.type,
      vendorId: provider.vendorId,
      localPresetId: provider.localPresetId,
      cloudflareMode: provider.cloudflare?.mode,
      endpoint: validation.testedTarget.endpoint,
      modelSelectionAdjusted: requestedModel !== undefined && requestedModel !== tested.model,
      updated: prepared.requireExisting
    })
    return { validation, providerId: provider.id }
  }

  async deleteProvider(
    id: string,
    scenarioModelHandling?: ProviderDeletionScenarioModelHandling
  ): Promise<void> {
    const settings = await this.repository.getSettings()
    if (
      settings.providers.some((provider) => provider.id === id && isTeamProvider(provider.type))
    ) {
      throw new Error(TEAM_PROVIDER_MANAGED_MESSAGE)
    }
    if (settings.providers.some((provider) => provider.id === id && isXaiRecord(provider))) {
      await this.xai.logout()
    }

    const remove = (): Promise<void> =>
      this.auth.serializeAccountMutation(async () => {
        await this.auth.cleanupProviderBeforeDelete(id)
        await this.repository.deleteProvider(id, scenarioModelHandling)
      })
    const record = settings.providers.find((provider) => provider.id === id)
    const site = record?.type === 'codebuddy-subscription' ? codeBuddySiteForId(id) : undefined
    if (!site) return remove()
    await this.withCodeBuddyOperation(site, 'logout', async (signal) => {
      if (record?.codeBuddyAuthMode !== 'shared') await this.runCodeBuddy(site, 'logout', signal)
      await remove()
    })
  }

  beginXaiOAuthLogin(): Promise<XaiOAuthDeviceAuthorization> {
    return this.xai.beginLogin()
  }

  async waitXaiOAuthLogin(): Promise<XaiOAuthLoginResult> {
    const account = await this.xai.waitForLogin()
    const validation = await this.validateProvider({ providerId: XAI_SUBSCRIPTION_PROVIDER_ID })
    return { ...account, validation }
  }

  cancelXaiOAuthLogin(): void {
    this.xai.cancelLogin()
  }

  async logoutXaiOAuth(): Promise<void> {
    this.advanceProviderValidationGeneration(XAI_SUBSCRIPTION_PROVIDER_ID)
    await this.xai.logout()
  }

  bindCodexHarnessConnection(
    target: ProviderRuntimeTarget
  ): ReturnType<ProviderAuthLifecycleOwner['bindCodexHarnessConnection']> {
    return this.auth.bindCodexHarnessConnection(
      target.providerId,
      target.providerType,
      target.configRevision
    )
  }

  getXaiOAuthAccessToken(forceRefresh = false): Promise<string> {
    return this.xai.getAccessToken(forceRefresh)
  }

  private async runCodeBuddy(
    site: CodeBuddySite,
    action: Exclude<CodeBuddyAccountRequest['action'], 'cancel' | 'activate'>,
    signal: AbortSignal,
    mode: CodeBuddyAuthMode = 'isolated'
  ): ReturnType<typeof runCodeBuddyAuth> {
    const settings = await this.repository.getSettings()
    if (!this.options.resolveCodeBuddyExecutable) throw new Error('CodeBuddy runtime unavailable.')
    const executable = await this.options.resolveCodeBuddyExecutable(
      settings.codebuddyPath,
      site,
      signal
    )
    signal.throwIfAborted()
    return runCodeBuddyAuth(executable, this.options.storageRoot, site, action, signal, mode)
  }

  async codeBuddyAccount(input: CodeBuddyAccountRequest): Promise<ValidateProviderResult> {
    const { site, action, mode: requestedMode } = readCodeBuddyAccountRequest(input)
    if (action === 'cancel') {
      const pending = [...this.codeBuddyOperations].find(
        (op) => op.site === site && op.action === 'login'
      )
      if (pending) {
        pending.controller.abort()
        await pending.settled
      }
      return { ok: true, category: 'ok' }
    }
    const identity = codeBuddyAccounts[site]
    return this.withCodeBuddyOperation(site, action, async (signal) => {
      if (action === 'activate') {
        await this.repository.activateCodeBuddyAccount(identity.id, (provider) =>
          this.resolveActiveModel(provider)
        )
        return { ok: true, category: 'ok' }
      }
      const before = await this.repository.getSettings()
      const prior = before.providers.find((provider) => provider.id === identity.id)
      if (prior && prior.type !== 'codebuddy-subscription')
        throw new Error('The CodeBuddy account ID is already in use.')
      const mode = prior ? (prior.codeBuddyAuthMode ?? 'isolated') : (requestedMode ?? 'isolated')
      if (requestedMode && requestedMode !== mode)
        throw new Error('Provider configuration changed. Your draft has not been saved.')
      if (prior?.disconnectedAt !== undefined && (action === 'status' || action === 'refresh'))
        return { ok: false, category: 'auth' }
      if (action === 'status') {
        const { authenticated } = await this.runCodeBuddy(site, action, signal, mode)
        return authenticated ? { ok: true, category: 'ok' } : { ok: false, category: 'auth' }
      }
      this.advanceProviderValidationGeneration(identity.id)
      if (action === 'login') assertProviderCapacity(before.providers.length, Boolean(prior))
      if (action === 'refresh' && !prior) return { ok: false, category: 'auth' }
      const sharedDisconnect = mode === 'shared' && action === 'logout'
      const outcome = sharedDisconnect
        ? { authenticated: false }
        : await this.runCodeBuddy(site, action, signal, mode)
      if (action === 'login' && !outcome.authenticated) {
        return {
          ok: false,
          category: 'auth',
          ...(mode === 'shared' && hasWorkBuddyProfile() && { message: WORKBUDDY_PROFILE_MESSAGE })
        }
      }
      if (action === 'refresh' && outcome.authenticated && !outcome.models?.length)
        return { ok: false, category: 'unknown' }
      return await this.auth.serializeAccountMutation(async () => {
        signal.throwIfAborted()
        const settings = await this.repository.getSettings()
        const existing = settings.providers.find((p) => p.id === identity.id)
        if (action === 'logout' && !existing) return { ok: true, category: 'ok' }
        if (existing && existing.type !== 'codebuddy-subscription')
          throw new Error('The CodeBuddy account ID is already in use.')
        assertProviderCapacity(settings.providers.length, Boolean(existing))
        const health: ValidateProviderResult = outcome.authenticated
          ? { ok: true, category: 'ok' }
          : { ok: false, category: 'auth' }
        const provider: StoredProvider = {
          ...existing,
          ...identity,
          type: 'codebuddy-subscription',
          ...(mode === 'shared' && {
            codeBuddyAuthMode: mode,
            disconnectedAt: sharedDisconnect ? Date.now() : undefined
          }),
          apiEndpoints: ['chat-completions'],
          model: outcome.authenticated ? (outcome.model ?? existing?.model) : undefined,
          fetchedModels: outcome.authenticated
            ? (outcome.models ?? existing?.fetchedModels)
            : undefined,
          modelReasoningEfforts: outcome.authenticated
            ? outcome.models?.length
              ? outcome.modelReasoningEfforts
              : existing?.modelReasoningEfforts
            : undefined
        }
        await this.repository.upsertProvider({
          ...provider,
          ...buildProviderValidationPatch(provider, health, undefined)
        })
        return action === 'refresh' ? health : { ok: true, category: 'ok' }
      })
    })
  }

  private async withCodeBuddyOperation<T>(
    site: CodeBuddySite,
    action: Exclude<CodeBuddyAccountRequest['action'], 'cancel'>,
    operation: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    if (this.codeBuddyHolds) throw new Error('CodeBuddy authentication is shutting down.')
    if (
      action !== 'status' &&
      [...this.codeBuddyOperations].some((op) => op.site === site && op.action !== 'status')
    )
      throw new Error('CodeBuddy account operation is in progress.')
    const controller = new AbortController()
    const { promise: settled, resolve: finish } = Promise.withResolvers<void>()
    const active = { site, action, controller, settled }
    this.codeBuddyOperations.add(active)
    try {
      return await operation(controller.signal)
    } finally {
      this.codeBuddyOperations.delete(active)
      finish()
    }
  }

  cancelCodexLogin(): void {
    this.auth.cancelCodexLogin()
  }

  cancelClaudeLogin(): void {
    this.auth.cancelClaudeLogin()
  }

  async loginIsolatedCodex(): Promise<ValidateProviderResult> {
    return this.auth.loginIsolatedCodex()
  }

  async logoutIsolatedCodex(): Promise<ValidateProviderResult> {
    return this.auth.serializeAccountMutation(() => this.auth.logoutIsolatedCodex())
  }

  async loginIsolatedClaude(token: string): Promise<ValidateProviderResult> {
    return this.auth.loginIsolatedClaude(token)
  }

  async loginIsolatedClaudeBrowser(): Promise<ValidateProviderResult> {
    return this.auth.loginIsolatedClaudeBrowser()
  }

  async cancelClaudeIsolatedLogin(): Promise<void> {
    return this.auth.cancelClaudeIsolatedLogin()
  }

  async logoutIsolatedClaude(): Promise<ValidateProviderResult> {
    return this.auth.logoutIsolatedClaude()
  }

  async loginClaudeShared(): Promise<ValidateProviderResult> {
    return this.auth.loginClaudeShared()
  }

  async logoutClaudeShared(): Promise<ValidateProviderResult> {
    return this.auth.logoutClaudeShared()
  }

  async getClaudeSharedStatus(): Promise<ValidateProviderResult> {
    return this.auth.getClaudeSharedStatus()
  }

  async getClaudeIsolatedStatus(): Promise<ValidateProviderResult> {
    return this.auth.getClaudeIsolatedStatus()
  }
  async setActiveProvider(id: string, model?: string): Promise<void> {
    const settings = await this.repository.getSettings()
    const provider = settings.providers.find((candidate) => candidate.id === id)
    await this.repository.setActiveProvider(id, this.resolveActiveModel(provider, model))
  }
  async validateProvider(request: ValidateProviderRequest): Promise<ValidateProviderResult> {
    if ([request.providerId, request.draft, request.edit].filter(Boolean).length > 1)
      throw new Error('Choose exactly one provider validation target.')
    if (request.edit) {
      if (request.model !== undefined) throw new Error('Edit validation uses the form model.')
      const prepared = await this.prepareProviderEdit({
        ...request.edit,
        allowInsecureHttp: request.allowInsecureHttp === true
      })
      const result = await this.validateProviderEdit(prepared.provider, prepared.settings)
      const current = (await this.repository.getSettings()).providers.find(
        ({ id }) => id === prepared.provider.id
      )
      if (
        prepared.requireExisting &&
        (!current || (current.configRevision ?? 0) !== prepared.expectedConfigRevision)
      )
        return { ...result, applied: false }
      if (current) {
        const model = result.testedTarget.model
        const original = prepared.settings.providers.find(({ id }) => id === current.id)
        if (original && !isDeepStrictEqual(original.modelCatalog, current.modelCatalog)) {
          const tested = this.resolveProvider(prepared.provider, model, true)
          if (
            this.sameValidationTarget(tested, this.resolveProvider(original, model, true)) &&
            !this.sameValidationTarget(tested, this.resolveProvider(current, model, true))
          )
            return { ...result, applied: false }
        }
      }
      return result
    }
    if (request.draft) {
      if (isTeamProvider(request.draft.type)) throw new Error(TEAM_PROVIDER_MANAGED_MESSAGE)
      assertProviderDraftLimits(request.draft)
      if (request.draft.type === 'custom') {
        const baseUrlError = getCustomProviderBaseUrlError(request.draft.baseUrl?.trim() ?? '', {
          allowInsecureHttp: request.allowInsecureHttp === true
        })
        if (baseUrlError) throw new Error(baseUrlError)
      }
    }
    assertProviderModelLimit(request.model)
    const settings = await this.repository.getSettings()
    const stored = settings.providers.find((provider) => provider.id === request.providerId)
    if (request.providerId === TEAM_PROVIDER_ID || (stored && isTeamProvider(stored.type))) {
      return {
        ok: false,
        category: 'unknown',
        message: TEAM_PROVIDER_MANAGED_MESSAGE,
        applied: false
      }
    }
    if (stored) {
      const model =
        request.model ??
        (settings.activeProviderId === stored.id ? settings.activeModel : undefined)
      return this.validateResolvedProvider(request, settings, {
        provider: this.resolveProvider(stored, model, request.allowInsecureHttp === true),
        storedId: stored.id,
        localPresetId: stored.localPresetId
      })
    }
    if (request.draft) {
      return this.validateResolvedProvider(request, settings, {
        provider: this.resolveDraft(request.draft, request.allowInsecureHttp === true),
        localPresetId: isLocalProviderPresetId(request.draft.localPresetId)
          ? request.draft.localPresetId
          : undefined
      })
    }
    return { ok: false, category: 'unknown', message: 'No provider to validate.' }
  }

  private async validateProviderEdit(
    candidate: StoredProvider,
    settings: StoredSettings,
    provider = this.resolveProvider(candidate, undefined, true)
  ): Promise<ValidateProviderResult & { testedTarget: ProviderValidationTarget }> {
    const saved = settings.providers.find(({ id }) => id === candidate.id)
    // A failure belongs to the saved connection only when the tested input resolves to that exact
    // connection. Candidate credentials and routes must never change the original account's health.
    const storedId =
      saved && this.sameValidationTarget(provider, this.resolveProvider(saved, undefined, true))
        ? saved.id
        : undefined
    const result = await this.validateResolvedProvider(
      { model: provider.model },
      settings,
      { provider, storedId, localPresetId: candidate.localPresetId },
      'definitive-failures'
    )
    return {
      ...result,
      testedTarget: result.testedTarget ?? {
        model: provider.model,
        endpoint: preferredEndpoint(
          provider.apiEndpoints ?? ['messages'],
          this.validationFrameworkEndpoints(provider, settings) ?? DEFAULT_ENDPOINT_ORDER
        )
      }
    }
  }

  private validationFrameworkEndpoints(
    provider: ResolvedProvider,
    settings: StoredSettings
  ): readonly ModelProtocol[] | undefined {
    const framework = getAgentFramework(settings.agentFrameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID)
    const incompatibility = this.frameworkIncompatibilityMessage(provider, framework)
    return isXaiSubscriptionProvider(provider.type)
      ? ['responses']
      : !incompatibility &&
          framework.id === 'codebuddy' &&
          requiresChatCompletionsBridge(provider, framework)
        ? DEFAULT_ENDPOINT_ORDER
        : incompatibility || framework.id === 'codex'
          ? undefined
          : framework.supportedApiTypes
  }

  private async validateResolvedProvider(
    request: ValidateProviderRequest,
    settings: StoredSettings,
    resolved: {
      provider: ResolvedProvider
      storedId?: string
      localPresetId?: StoredProvider['localPresetId']
    },
    healthPolicy: 'all' | 'definitive-failures' = 'all'
  ): Promise<ValidateProviderResult> {
    const storedValidationTarget = resolved.storedId
      ? settings.providers.find((provider) => provider.id === resolved.storedId)
      : undefined
    // Return the check result without recording connection failure when there is no model to probe.
    if (
      resolved.provider.type === 'custom' &&
      (!resolved.provider.model || storedValidationTarget?.localModels?.length === 0)
    ) {
      log.debug('Skipped provider connection probe without a selectable model', {
        providerId: resolved.storedId,
        localPresetId: resolved.localPresetId,
        localModelCount: storedValidationTarget?.localModels?.length
      })
      return { ok: false, category: 'model-not-found' }
    }

    const startedAt = performance.now()
    const validationGeneration = resolved.storedId
      ? this.advanceProviderValidationGeneration(resolved.storedId)
      : undefined
    const framework = getAgentFramework(settings.agentFrameworkId ?? DEFAULT_AGENT_FRAMEWORK_ID)
    // Subscription providers (Codex, both Claude modes) are framework-bound by credential, not by
    // endpoint: under a foreign framework their auth-status check owns the verdict, and a pairing
    // flag on top of it would only invite a probe against a base URL they do not have.
    const incompatibility =
      isCodexSubscriptionProvider(resolved.provider.type) ||
      isClaudeSubscriptionProvider(resolved.provider.type)
        ? undefined
        : this.frameworkIncompatibilityMessage(resolved.provider, framework)

    let expectedKeyRef = storedValidationTarget?.keyRef
    let xaiAuthResult: ValidateProviderResult | undefined
    let validationProvider = resolved.provider
    if (storedValidationTarget && isXaiSubscriptionProvider(storedValidationTarget.type)) {
      try {
        const credential = await this.xai.getAccessCredential()
        expectedKeyRef = credential.keyRef
        validationProvider = {
          ...resolved.provider,
          key: credential.token,
          apiEndpoints: ['responses']
        }
      } catch (error) {
        xaiAuthResult = {
          ok: false,
          category: 'auth',
          message: error instanceof Error ? error.message : 'xAI sign-in is unavailable.'
        }
      }
    }
    // Fail locally when the selected model has no route, while still updating its connection status.
    const localResult: ValidateProviderResult | undefined =
      resolved.provider.vendorId && resolved.provider.apiEndpoints?.length === 0
        ? { ok: false, category: 'model-not-found' }
        : resolved.provider.type === 'codebuddy-subscription' && resolved.provider.codeBuddySite
          ? await this.codeBuddyAccount({ site: resolved.provider.codeBuddySite, action: 'status' })
          : incompatibility || xaiAuthResult
            ? undefined
            : await this.auth.validateProviderAuth(
                resolved.provider,
                settings,
                storedValidationTarget
              )
    const usesCompatibilityTransport = requiresChatCompletionsBridge(resolved.provider, framework)
    // An incompatible pairing no longer replaces the probe: compatibility is a derivable
    // (provider, framework) relationship, not an endpoint-health fact. The probe still runs —
    // framework-agnostic, against the provider's own declared routes (same as Codex) — so a
    // passing test stays valid across framework switches; the mismatch rides along as a flag.
    const validationFrameworkEndpoints = this.validationFrameworkEndpoints(
      resolved.provider,
      settings
    )
    const initialResult =
      xaiAuthResult ??
      localResult ??
      (await validateProviderTarget(validationProvider, {
        fetchImpl: netFetchStandard,
        requireBridgeToolCall: framework.id === 'codex' && usesCompatibilityTransport,
        requireNativeResponsesCompatibility:
          !isXaiSubscriptionProvider(resolved.provider.type) &&
          requiresNativeResponsesCompatibility(resolved.provider, framework),
        frameworkEndpoints: validationFrameworkEndpoints
      }))
    let probeResult = initialResult
    let nativeCategory: ValidationCategory | undefined
    // Compatible API-key providers can fall back to one tool-less ACP probe after HTTP fails.
    if (
      !probeResult.ok &&
      !incompatibility &&
      !localResult &&
      !xaiAuthResult &&
      (validationProvider.type === 'custom' || validationProvider.type === 'official') &&
      this.options.runAcpValidation
    ) {
      const native = await this.options.runAcpValidation(validationProvider, settings)
      nativeCategory = native.category
      probeResult = native.ok
        ? {
            ...native,
            testedTarget: {
              ...native.testedTarget,
              model: validationProvider.model,
              endpoint: preferredEndpoint(
                validationProvider.apiEndpoints ?? ['messages'],
                validationFrameworkEndpoints ?? DEFAULT_ENDPOINT_ORDER
              )
            }
          }
        : {
            ...probeResult,
            message: `HTTP: ${probeResult.message ?? probeResult.category}${probeResult.status ? ` (${probeResult.status})` : ''}; ACP: ${native.message ?? native.category}`
          }
    }
    const result = incompatibility
      ? {
          ...probeResult,
          frameworkIncompatible: true,
          // A verified endpoint pairs its success with the specific route mismatch; a failed probe
          // keeps its own actionable category message.
          ...(probeResult.ok ? { message: incompatibility } : {})
        }
      : probeResult

    // Upstream messages can contain credentials or URLs. Record only the classified outcome.
    const usedHttp = !xaiAuthResult && !localResult
    const fields = {
      vendorId: resolved.provider.vendorId,
      localPresetId: resolved.localPresetId,
      cloudflareMode: resolved.provider.cloudflareMode,
      frameworkId: framework.id,
      endpoint:
        result.testedTarget?.endpoint ??
        preferredEndpoint(
          resolved.provider.apiEndpoints ?? ['messages'],
          validationFrameworkEndpoints ?? DEFAULT_ENDPOINT_ORDER
        ),
      check: usedHttp ? 'http' : 'local',
      initialCategory: initialResult.category,
      httpStatus: usedHttp ? initialResult.status : undefined,
      nativeCategory,
      category: result.category,
      frameworkIncompatible: Boolean(result.frameworkIncompatible),
      durationMs: Math.round(performance.now() - startedAt)
    }
    if (result.ok) log.info('Provider connection probe succeeded', fields)
    else log.warn('Provider connection probe failed', fields)

    if ((await this.repository.getSettings()).agentFrameworkId !== settings.agentFrameworkId)
      return { ...result, applied: false }

    if (
      resolved.storedId &&
      this.providerValidationGenerations.get(resolved.storedId) !== validationGeneration
    ) {
      return { ...result, applied: false }
    }
    if (result.applied === false) return result
    // Harness capability is projected per framework, never persisted as an account-wide failure.
    if (
      framework.id === 'open-science-agent' &&
      isCodexSubscriptionProvider(resolved.provider.type) &&
      result.frameworkIncompatible
    )
      return result
    if (
      healthPolicy === 'definitive-failures' &&
      (result.ok ||
        !(
          (result.category === 'auth' && (result.status === 401 || result.status === 403)) ||
          result.category === 'model-not-found'
        ))
    )
      return result
    if (!resolved.storedId) return result

    const latestSettings = await this.repository.getSettings()
    const stored = latestSettings.providers.find((provider) => provider.id === resolved.storedId)
    if (!stored) return { ...result, applied: false }
    const model =
      request.model ??
      (latestSettings.activeProviderId === stored.id ? latestSettings.activeModel : undefined)
    const latestResolved = this.resolveProvider(stored, model, resolved.provider.allowInsecureHttp)
    if (!this.sameValidationTarget(resolved.provider, latestResolved)) {
      return { ...result, applied: false }
    }

    const validationTarget: ProviderValidationTarget | undefined =
      isCodexSubscriptionProvider(resolved.provider.type) ||
      resolved.provider.type === 'claude-isolated'
        ? undefined
        : targetForValidationResult(result, {
            model: resolved.provider.model,
            endpoint: preferredEndpoint(
              resolved.provider.apiEndpoints ?? ['messages'],
              validationFrameworkEndpoints ?? DEFAULT_ENDPOINT_ORDER
            )
          })
    const validationPatch = buildProviderValidationPatch(stored, result, validationTarget)

    if (stored.type === 'claude-shared') {
      if (storedValidationTarget?.type !== 'claude-shared') {
        return { ...result, applied: false }
      }
      const applied = await this.repository.updateClaudeSharedValidationIfUnchanged(
        storedValidationTarget,
        settings.claudeSubscriptionProviderId,
        resolved.provider.model,
        validationPatch
      )
      return { ...result, applied }
    }

    const applied = await this.repository.updateProviderValidationIfTargetMatches(
      stored.id,
      (current, currentSettings) => {
        const currentModel =
          request.model ??
          (currentSettings.activeProviderId === current.id
            ? currentSettings.activeModel
            : undefined)
        return (
          this.providerValidationGenerations.get(current.id) === validationGeneration &&
          currentSettings.agentFrameworkId === settings.agentFrameworkId &&
          current.keyRef === expectedKeyRef &&
          (!result.ok ||
            (current.lastValidatedAt === storedValidationTarget?.lastValidatedAt &&
              isDeepStrictEqual(
                current.lastValidatedTarget,
                storedValidationTarget?.lastValidatedTarget
              ) &&
              isDeepStrictEqual(
                current.lastValidationFailure,
                storedValidationTarget?.lastValidationFailure
              ))) &&
          (healthPolicy !== 'definitive-failures' ||
            (current.lastValidatedAt === storedValidationTarget?.lastValidatedAt &&
              !(
                result.category === 'model-not-found' &&
                current.lastValidationFailure?.category === 'auth' &&
                current.lastValidationFailure.target === undefined
              ))) &&
          (current.configRevision ?? 0) === (storedValidationTarget?.configRevision ?? 0) &&
          this.sameValidationTarget(
            resolved.provider,
            this.resolveProvider(current, currentModel, resolved.provider.allowInsecureHttp)
          )
        )
      },
      result,
      validationTarget
    )
    return { ...result, applied }
  }

  async refreshProviderModels(
    request: RefreshProviderModelsRequest
  ): Promise<RefreshProviderModelsResult> {
    return this.modelCatalog.refresh(request)
  }

  resolveProviderApiEndpoints(provider: StoredProvider, activeModel?: string): ModelProtocol[] {
    return this.runtimeProjection.resolveProviderApiEndpoints(provider, activeModel)
  }

  toProviderView(provider: StoredProvider, activeModel?: string): ProviderView {
    return this.runtimeProjection.toProviderView(provider, activeModel)
  }

  async isProviderKeyUsable(
    provider: StoredProvider,
    frameworkId?: AgentFrameworkId
  ): Promise<boolean | undefined> {
    if (provider.type === 'codebuddy-subscription') {
      const site = codeBuddySiteForId(provider.id)
      if (!site) return false
      return this.codeBuddyAccount({ site, action: 'status' }).then(
        (result) => result.ok,
        () => undefined
      )
    }
    if (isXaiSubscriptionProvider(provider.type)) return this.xai.isUsable()
    if (isTeamProvider(provider.type)) return (await this.options.team?.isUsable()) ?? false
    if (!isCodexSubscriptionProvider(provider.type)) return this.auth.isProviderKeyUsable(provider)
    return this.auth.isProviderKeyUsable(
      provider,
      frameworkId ?? (await this.repository.getSettings()).agentFrameworkId
    )
  }

  resolveActiveModel(provider: StoredProvider | undefined, requested?: string): string | undefined {
    return this.runtimeProjection.resolveActiveModel(provider, requested)
  }

  // Produces an ephemeral backend input without mutating selection or entering authentication;
  // a persisted or explicitly required model must still exist in the current catalog.
  resolveRuntimeTarget(
    storedProvider: StoredProvider,
    selection: RuntimeProviderModelSelection,
    framework: { id: AgentFrameworkId; supportedApiTypes: readonly ModelProtocol[] },
    options: Readonly<{ allowInsecureHttp?: boolean }> = {}
  ): ProviderRuntimeTarget {
    return this.runtimeProjection.resolveRuntimeTarget(
      storedProvider,
      selection,
      framework,
      options
    )
  }

  resolveRuntimeModelCatalog(
    storedProvider: StoredProvider,
    framework: { id: AgentFrameworkId; supportedApiTypes: readonly ModelProtocol[] },
    options: Readonly<{ allowInsecureHttp?: boolean }> = {}
  ): ProviderRuntimeTarget[] {
    return this.runtimeProjection.resolveRuntimeModelCatalog(storedProvider, framework, options)
  }

  resolveRuntimeReasoningEffortProfile(
    storedProvider: StoredProvider,
    requestedModel?: string
  ): ReasoningEffortProfile {
    return this.runtimeProjection.resolveRuntimeReasoningEffortProfile(
      storedProvider,
      requestedModel
    )
  }

  resolveProvider(
    provider: StoredProvider,
    modelOverride?: string,
    allowInsecureHttp = false
  ): ResolvedProvider {
    return this.runtimeProjection.resolveProvider(provider, modelOverride, allowInsecureHttp)
  }

  private resolveDraft(draft: ProviderDraft, allowInsecureHttp = false): ResolvedProvider {
    return {
      ...resolveProviderDraft(draft),
      ...(allowInsecureHttp ? { allowInsecureHttp: true } : {})
    }
  }

  // Report framework-bound credentials before falling back to protocol details.
  private frameworkIncompatibilityMessage(
    provider: ResolvedProvider,
    framework: ReturnType<typeof getAgentFramework>
  ): string | undefined {
    if (!isModelStreamingCompatible(framework.id, provider.streaming)) {
      return `Not compatible with ${framework.displayName}: this model does not support streaming. Pick another model or switch the agent framework.`
    }
    if (
      isProviderUsableByFramework(
        { apiEndpoints: provider.apiEndpoints, type: provider.type },
        framework
      )
    ) {
      return undefined
    }

    const owners = subscriptionFrameworks(provider)
    if (owners && !owners.includes(framework.id)) {
      const names = owners.map((id) => getAgentFramework(id).displayName).join(' or ')
      return `Switch the agent framework to ${names} to use this subscription.`
    }

    return `Not compatible with ${framework.displayName}: it needs ${framework.supportedApiTypes
      .map((endpoint) => ENDPOINT_PATHS[endpoint])
      .join(' or ')}, but this provider speaks ${providerEndpoints(provider)
      .map((endpoint) => ENDPOINT_PATHS[endpoint])
      .join(' or ')}. Change the API format or switch the agent framework.`
  }

  private sameValidationTarget(left: ResolvedProvider, right: ResolvedProvider): boolean {
    return (
      left.type === right.type &&
      left.vendorId === right.vendorId &&
      left.codeBuddyAuthMode === right.codeBuddyAuthMode &&
      left.codexAuthMode === right.codexAuthMode &&
      left.codexTransport === right.codexTransport &&
      left.baseUrl === right.baseUrl &&
      left.chatCompletionsBaseUrl === right.chatCompletionsBaseUrl &&
      left.responsesBaseUrl === right.responsesBaseUrl &&
      left.model === right.model &&
      isDeepStrictEqual(left.requestPolicy, right.requestPolicy) &&
      left.key === right.key &&
      (left.apiEndpoints ?? []).join(',') === (right.apiEndpoints ?? []).join(',')
    )
  }

  private advanceProviderValidationGeneration(providerId: string): number {
    const generation = (this.providerValidationGenerations.get(providerId) ?? 0) + 1
    this.providerValidationGenerations.set(providerId, generation)
    return generation
  }

  private createProviderId(): string {
    return `p_${Date.now()}_${this.options.allocateSettingsIdSequence()}`
  }
}

const isXaiRecord = (provider: StoredProvider): boolean => isXaiSubscriptionProvider(provider.type)

export {
  CLAUDE_SHARED_DISCONNECTED_MESSAGE,
  ProviderAccountsModule,
  requiresNativeResponsesCompatibility
}
export type { ProviderAccountsModuleOptions, ProviderRuntimeTarget, RuntimeProviderModelSelection }
