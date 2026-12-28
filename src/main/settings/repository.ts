import type { CodexSubscriptionTransport } from '../../shared/settings-types'
import { TEAM_PROVIDER_TYPE } from '../../shared/team'
import {
  providerCatalogState,
  type ProviderCatalogState
} from '../../shared/provider-model-catalog-codec'
import {
  availableOfficialModelIds,
  isCatalogModelAvailable,
  KILO_FREE_MODEL_ID,
  resolveOfficialModelCatalog
} from '../../shared/provider-model-catalog'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { createLogger } from '@aipoch/diagnostics/node'
import { BootstrapError } from '../../shared/bootstrap'
import {
  configuredProviderConnectionKind,
  getOfficialVendor,
  sameConfiguredProviderConnection,
  selectConfiguredModelId,
  selectSyncedLocalModel
} from '@aipoch/providers'
import type { LanguagePreference } from '../../shared/locale'
import type { PackageMirror } from '../../shared/mirror'
import type { ReasoningEffort } from '../../shared/model-preference-contract'
import {
  networkProxyValidationMessage,
  normalizeNetworkProxySettings,
  type NetworkProxySettings
} from '../../shared/network-proxy'
import type { NotebookLanguage } from '../../shared/notebook-language-contract'
import { normalizeNotebookNetworkSettings } from '../../shared/notebook-network'
import {
  trustedDestinationId,
  type NotebookNetworkSettings,
  type TrustedPrivateDestination
} from '../../shared/notebook-network-settings'
import type { RuntimeEnablement } from '../../shared/notebook-runtime'
import type { PermissionProfileId } from '../../shared/permission-profiles'
import type {
  AgentFrameworkId,
  AppIconVariant,
  ClaudeInfo,
  ClaudeSubscriptionProviderId,
  ProjectFilesFilterPreference,
  ProviderDeletionScenarioModelHandling,
  ProviderValidationTarget,
  SetAgentRoutingRequest,
  ValidateProviderResult
} from '../../shared/settings'
import {
  CLAUDE_ISOLATED_PROVIDER_ID,
  CLAUDE_SHARED_PROVIDER_ID,
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  claudeIsolatedProviderIdentity,
  isClaudeSubscriptionProvider,
  isClaudeSubscriptionProviderId,
  isCodexSubscriptionProvider
} from '../../shared/settings-runtime'
import type { CloseActionPreference } from '../../shared/window-controls'
import type { LocalShellRuntimePreference, WslSelection } from '../../shared/wsl-setup'
import { relocateManagedRuntimeEnablement } from '../notebook/managed-runtime-relocation'
import { isApplicationRequiredSkillId } from '../skills/activation-policy'
import { samePath } from '../storage-root'
import { assertCustomServerCapacity } from './connector-resource-limits'
import {
  appendCustomServer,
  beginCustomServerDeletion,
  completeCustomServerDeletion,
  customServerSecurityFingerprint
} from './custom-server-identity'
import { sanitizeSettings } from './document-codec'
import { SettingsDocumentStore } from './document-store'
import type { LocalShellRuntimeMutation } from './local-shell-runtime-contract'
import { assertProviderCapacity, PROVIDER_RESOURCE_LIMITS } from './provider-resource-limits'
import { buildProviderValidationPatch, reconcileCatalogHealth } from './provider-validation-state'
import { imageProviderConfiguration } from '../../shared/image-model-service-policy'
import { sanitizeImageSettings, sanitizePackageMirror } from './record-codec'
import {
  buildPromptOptimizationModelMutation,
  buildReviewerModelMutation,
  buildSessionDetailsModelMutation,
  buildSubagentModelMutation,
  buildVisionModelMutation
} from './subagent-model-settings'
import type { StoredClassificationSettings } from './types'
import {
  type ApplySharedDestination,
  type StoredCodexInfo,
  type StoredComputeGrant,
  type StoredConnectors,
  type StoredCustomMcpServer,
  type StoredProvider,
  type StoredSettings
} from './types'

type SkillMutationGuard = <T>(operation: () => Promise<T>) => Promise<T>
export type ProviderChange = Readonly<{ id: string; current?: StoredProvider }>
type Write = Promise<StoredSettings>
type DataRootUpdate = Readonly<{
  dataRoot: string
  onboardingCompletedAt?: number
  previousDataRoot?: string
}>
type LocalShellRuntimeWrite = Readonly<{
  settings: StoredSettings
  mutation: LocalShellRuntimeMutation
}>

const validationState = (
  provider?: StoredProvider
): Pick<StoredProvider, 'lastValidatedAt' | 'lastValidatedTarget' | 'lastValidationFailure'> => ({
  lastValidatedAt: provider?.lastValidatedAt,
  lastValidatedTarget: provider?.lastValidatedTarget,
  lastValidationFailure: provider?.lastValidationFailure
})

// Only undo values that still belong to this save. Other settings can change while the
// live policy is being applied, including independent provider and destination edits.
const undoSharedProviderSave = (
  current: StoredSettings,
  before: StoredSettings,
  saved: StoredSettings,
  providerId: string,
  destination: TrustedPrivateDestination
): StoredSettings => {
  const next = { ...current }
  const savedProvider = saved.providers.find((row) => row.id === providerId)
  const live = current.providers.find((row) => row.id === providerId)
  const catalog = providerCatalogState(live)
  const health = validationState(live)
  // A refresh or health observation is independent of a configuration edit. Preserve a
  // later configuration, and carry newer observations only onto a compatible restored target.
  if (
    savedProvider &&
    live &&
    isDeepStrictEqual(
      { ...live, ...catalog, ...health },
      { ...savedProvider, ...catalog, ...health }
    )
  ) {
    const original = before.providers.find((row) => row.id === providerId)
    if (original) {
      const sameConnection =
        original.baseUrl === savedProvider.baseUrl &&
        sameCatalogTarget(original, savedProvider) &&
        isDeepStrictEqual(original.apiEndpoints, savedProvider.apiEndpoints)
      const restored = { ...original }
      if (sameConnection && !isDeepStrictEqual(catalog, providerCatalogState(savedProvider)))
        Object.assign(restored, catalog)
      if (
        sameConnection &&
        original.model === savedProvider.model &&
        isDeepStrictEqual(original.localModels, savedProvider.localModels) &&
        !isDeepStrictEqual(health, validationState(savedProvider))
      )
        Object.assign(restored, health)
      next.providers = current.providers.map((row) => (row === live ? restored : row))
    } else {
      next.providers = current.providers.filter((row) => row !== live)
    }
    if (
      before.activeModel !== saved.activeModel &&
      current.activeProviderId === providerId &&
      current.activeModel === saved.activeModel
    )
      next.activeModel = before.activeModel
  }
  const matches = (row: TrustedPrivateDestination): boolean =>
    !row.managedGrantId &&
    row.hostname === destination.hostname &&
    row.port === destination.port &&
    row.protocol === destination.protocol
  const original = before.notebookNetwork?.trustedPrivateDestinations?.find(matches)
  const savedRule = saved.notebookNetwork?.trustedPrivateDestinations?.find(matches)
  const rules = current.notebookNetwork?.trustedPrivateDestinations ?? []
  const liveRule = rules.find(matches)
  if (
    savedRule &&
    liveRule &&
    !isDeepStrictEqual(original, savedRule) &&
    isDeepStrictEqual(
      { ...liveRule, id: trustedDestinationId(liveRule) },
      { ...savedRule, id: trustedDestinationId(savedRule) }
    )
  ) {
    next.notebookNetwork = normalizeNotebookNetworkSettings({
      ...current.notebookNetwork,
      trustedPrivateDestinations: original
        ? rules.map((row) => (matches(row) ? original : row))
        : rules.filter((row) => !matches(row))
    })
  }
  return next
}

type ProviderValidationHistory = {
  firstCompatibleRevision: number
  configRevision: number
  keyRef?: string
  latestAt: number
  unscopedAt: number
  scopes: Map<string, number>
}

// Runtime failures are protocol-wide. A newer native recovery must also retire older failures
// for that model/protocol; this watermark is not evidence that other Agent routes are verified.
const validationScopeKey = (target: ProviderValidationTarget): string =>
  JSON.stringify([target.model, target.endpoint])

const imageExecutionConfiguration = (settings: StoredSettings): unknown => {
  const binding = settings.imageModel
  const service = settings.imageServices?.find((entry) => entry.id === binding?.serviceId)
  const model = service?.models.find((entry) => entry.id === binding?.modelId)
  if (!service || !model) return undefined
  const provider = settings.providers.find((entry) => entry.id === service.providerId)
  return {
    binding,
    adapter: service.adapter,
    providerId: service.providerId,
    baseUrl: service.baseUrl ?? (provider && imageProviderConfiguration(provider)?.baseUrl),
    keyRef: provider ? provider.keyRef : service.keyRef,
    wireModelId: model.wireModelId,
    presetId: model.presetId
  }
}

const kiloVendor = getOfficialVendor('kilo')!
const isKiloProvider = (provider: StoredProvider): boolean =>
  provider.type === 'official' && provider.vendorId === kiloVendor.id

const createDefaultKiloProvider = (settings: StoredSettings): StoredProvider => {
  assertProviderCapacity(settings.providers.length, false)
  return {
    id: randomUUID(),
    type: 'official',
    vendorId: kiloVendor.id,
    name: kiloVendor.label,
    configRevision: 1
  }
}

const sameCatalogTarget = (left: StoredProvider, right: StoredProvider): boolean =>
  left.type === right.type &&
  left.vendorId === right.vendorId &&
  left.region === right.region &&
  left.localPresetId === right.localPresetId &&
  (!left.localPresetId || left.baseUrl?.trim() === right.baseUrl?.trim()) &&
  sameConfiguredProviderConnection(left, right) &&
  ((!left.cloudflare && !left.manualConnection) || left.model === right.model) &&
  left.keyRef === right.keyRef &&
  isDeepStrictEqual(left.catalogParameters ?? {}, right.catalogParameters ?? {})

// Stable mutation facade; the document store owns atomic IO, and secrets stay above this layer.
class SettingsRepository {
  private readonly providerListeners = new Set<(changes: readonly ProviderChange[]) => void>()
  private readonly imageModelListeners = new Set<() => void>()

  subscribeImageModels(listener: () => void): () => void {
    this.imageModelListeners.add(listener)
    return () => {
      this.imageModelListeners.delete(listener)
    }
  }

  // Commit notifications must stay synchronous; observers schedule drains without awaiting them.
  subscribeProviders(listener: (changes: readonly ProviderChange[]) => void): () => void {
    this.providerListeners.add(listener)
    return () => {
      this.providerListeners.delete(listener)
    }
  }
  private readonly store: SettingsDocumentStore
  // In-flight requests cannot survive this repository's process. Retain recovery scopes only in
  // memory so validating B does not erase A's recovery watermark or suppress an unrelated C failure.
  private readonly providerValidationHistory = new Map<string, ProviderValidationHistory>()
  private localShellRuntimeRevision = 0
  private currentLocalShellRuntimeRevision: number | undefined

  constructor(
    storage: string | SettingsDocumentStore,
    private readonly guardSkillMutation?: SkillMutationGuard
  ) {
    this.store = typeof storage === 'string' ? new SettingsDocumentStore(storage) : storage
  }

  // Reads and sanitizes the settings document, returning empty settings when nothing is stored yet.
  async getSettings(): Promise<StoredSettings> {
    return this.store.read()
  }

  /** Record desktop initialization and add Kilo to existing profiles while preserving their model selection. */
  async initializeDesktopKiloDefaults(upgrading: boolean): Promise<boolean> {
    const current = await this.getSettings()
    if (current.kiloDefaultInitialized) return false
    const logCapacitySkip = (providerCount: number): void => {
      createLogger('settings:repository').warn(
        'Skipped adding Kilo Gateway on desktop upgrade because the provider limit was reached.',
        { providerCount, providerLimit: PROVIDER_RESOURCE_LIMITS.providers }
      )
    }
    if (
      upgrading &&
      current.providers.length >= PROVIDER_RESOURCE_LIMITS.providers &&
      !current.providers.some(isKiloProvider)
    ) {
      logCapacitySkip(current.providers.length)
      return false
    }
    let added = false
    await this.mutate(
      (settings) => {
        if (settings.kiloDefaultInitialized) return settings
        if (!upgrading || settings.providers.some(isKiloProvider)) {
          return { ...settings, kiloDefaultInitialized: true }
        }
        if (settings.providers.length >= PROVIDER_RESOURCE_LIMITS.providers) {
          logCapacitySkip(settings.providers.length)
          return settings
        }
        const provider = createDefaultKiloProvider(settings)
        added = true
        return {
          ...settings,
          kiloDefaultInitialized: true,
          providers: [...settings.providers, provider]
        }
      },
      upgrading ? ['providers', 'kiloDefaultInitialized'] : undefined
    )
    return added
  }

  /** Provision Kilo and select its free route when users skip onboarding. */
  async addOnboardingKiloProvider(framework?: AgentFrameworkId): Promise<void> {
    await this.mutate((settings) => {
      if (framework === undefined && settings.onboardingCompletedAt !== undefined) return settings
      const existing = settings.providers.find(
        (provider) => isKiloProvider(provider) && (framework === undefined || !provider.keyRef)
      )
      if (
        framework !== undefined &&
        (settings.agentFrameworkId !== framework ||
          (settings.activeProviderId &&
            (settings.activeProviderId !== existing?.id ||
              settings.activeModel !== KILO_FREE_MODEL_ID)))
      )
        throw new BootstrapError('configuration_conflict')
      if (!existing && settings.providers.length >= PROVIDER_RESOURCE_LIMITS.providers) {
        if (framework !== undefined) throw new BootstrapError('configuration_conflict')
        return settings
      }
      const provider = existing ?? createDefaultKiloProvider(settings)
      if (
        !resolveOfficialModelCatalog({ ...provider, hasKey: false }).some(
          (model) => model.id === KILO_FREE_MODEL_ID && isCatalogModelAvailable(model)
        )
      ) {
        if (framework !== undefined) throw new BootstrapError('runtime_unavailable')
        return settings
      }
      return {
        ...settings,
        kiloDefaultInitialized: true,
        providers: existing ? settings.providers : [...settings.providers, provider],
        activeProviderId: provider.id,
        activeModel: KILO_FREE_MODEL_ID
      }
    })
  }

  async selectBootstrapCodex(): Promise<void> {
    await this.mutate((settings) => {
      if (settings.agentFrameworkId && settings.agentFrameworkId !== 'codex')
        throw new BootstrapError('configuration_conflict')
      if (!settings.agentFrameworkId && settings.providers.length > 0)
        throw new BootstrapError('configuration_conflict')
      return settings.agentFrameworkId === 'codex'
        ? settings
        : { ...settings, agentFrameworkId: 'codex' }
    })
  }

  async publishBootstrapProvider(
    expected: StoredSettings,
    provider: StoredProvider,
    activate: boolean
  ): Promise<void> {
    await this.mutate((settings) => {
      if (
        settings.agentFrameworkId !== expected.agentFrameworkId ||
        !isDeepStrictEqual(settings.providers, expected.providers) ||
        settings.activeProviderId !== expected.activeProviderId ||
        settings.activeModel !== expected.activeModel ||
        (settings.activeProviderId && settings.activeProviderId !== provider.id)
      )
        throw new BootstrapError('configuration_conflict')
      const providers = settings.providers.some(({ id }) => id === provider.id)
        ? settings.providers.map((entry) => (entry.id === provider.id ? provider : entry))
        : [...settings.providers, provider]
      return {
        ...settings,
        providers,
        ...(activate
          ? {
              activeProviderId: provider.id,
              activeModel:
                settings.activeProviderId === provider.id ? settings.activeModel : provider.model
            }
          : {})
      }
    })
  }

  async publishBootstrapOpenAlex(
    expected: StoredConnectors | undefined,
    apiKeyRef: string
  ): Promise<void> {
    await this.mutate((settings) => {
      if (!isDeepStrictEqual(settings.connectors, expected))
        throw new BootstrapError('configuration_conflict')
      return {
        ...settings,
        connectors: {
          enabledIds: [],
          autoAllowIds: [],
          ...settings.connectors,
          openAlexApiKeyRef: apiKeyRef,
          disabledConnectorIds: (settings.connectors?.disabledConnectorIds ?? []).filter(
            (id) => id !== 'literature'
          )
        }
      }
    })
  }

  // Inserts or replaces a provider without reordering existing entries. existingId, when supplied,
  // is checked in the same mutation so stale edits cannot append a deleted provider.
  async upsertProvider(
    provider: StoredProvider,
    existingId?: string,
    configEdit?: {
      expectedFramework?: AgentFrameworkId
      createOnly?: boolean
      expectedConfigRevision?: number
      applySharedDestination?: ApplySharedDestination
      networkDestination?: TrustedPrivateDestination
      previouslyShared?: boolean
      catalogBaseline?: ProviderCatalogState
      validationMatches?: (merged: StoredProvider) => boolean
      expectedValidationState?: Pick<
        StoredProvider,
        'lastValidatedAt' | 'lastValidatedTarget' | 'lastValidationFailure'
      >
    },
    guard?: { expectedTeamCatalogToken?: string; isCurrent?: () => boolean }
  ): Promise<StoredSettings> {
    let previous!: StoredSettings
    const saved = await this.mutate((settings) => {
      previous = settings
      if (
        configEdit?.expectedFramework !== undefined &&
        settings.agentFrameworkId !== configEdit.expectedFramework
      )
        throw new BootstrapError('configuration_conflict')
      if (guard?.isCurrent && !guard.isCurrent()) {
        throw new Error('Team catalog changed. The stale catalog was not written.')
      }
      const index = settings.providers.findIndex((existing) => existing.id === provider.id)
      if (configEdit?.createOnly && index >= 0) throw new BootstrapError('configuration_conflict')
      if (existingId && !settings.providers.some(({ id }) => id === existingId))
        throw new Error('Provider no longer exists.')
      const source = settings.providers.find(({ id }) => id === (existingId ?? provider.id))
      if (
        guard &&
        Object.hasOwn(guard, 'expectedTeamCatalogToken') &&
        source?.teamCatalogToken !== guard.expectedTeamCatalogToken
      ) {
        throw new Error('Team catalog changed. The stale catalog was not written.')
      }
      if (
        configEdit?.expectedConfigRevision !== undefined &&
        (!source || (source.configRevision ?? 0) !== configEdit.expectedConfigRevision)
      )
        throw new Error('Provider configuration changed. Your draft has not been saved.')
      if (
        configEdit?.expectedValidationState &&
        !isDeepStrictEqual(validationState(source), configEdit.expectedValidationState)
      ) {
        throw new Error(
          'Provider connection status changed. Your changes have not been saved. Test the connection again.'
        )
      }
      const revision = Math.max(
        source?.configRevision ?? 0,
        settings.providers[index]?.configRevision ?? 0
      )
      if (configEdit && revision >= Number.MAX_SAFE_INTEGER)
        throw new Error('Provider revision limit reached.')
      provider = {
        ...provider,
        ...(configEdit
          ? { configRevision: revision + 1 }
          : source?.configRevision !== undefined
            ? { configRevision: source.configRevision }
            : {})
      }
      const providers = [...settings.providers]
      if (index >= 0) {
        const existing = providers[index]
        const catalog = providerCatalogState(existing)
        const baseline = configEdit?.catalogBaseline
        // A same-target preview may replace only the catalog it was based on.
        const keepCatalog = baseline
          ? !isDeepStrictEqual(
              provider.localPresetId ? catalog.modelCatalog : catalog,
              provider.localPresetId ? baseline.modelCatalog : baseline
            )
          : sameCatalogTarget(existing, provider) &&
            (existing.fetchedModels || existing.modelCatalog || existing.modelCatalogStatus)
        // The Team and CodeBuddy account owners supply their current model lists.
        if (
          provider.type !== 'codebuddy-subscription' &&
          provider.type !== TEAM_PROVIDER_TYPE &&
          keepCatalog
        ) {
          provider = reconcileCatalogHealth(provider, { ...provider, ...catalog })
          // A concurrent refresh can move the model while its old route is being tested.
          if (configEdit?.validationMatches && !configEdit.validationMatches(provider)) {
            provider.lastValidatedAt = existing.lastValidatedAt
            provider.lastValidatedTarget = existing.lastValidatedTarget
            provider.lastValidationFailure = existing.lastValidationFailure
          }
        }
        providers[index] = provider
      } else providers.push(provider)
      const networkDestination = configEdit?.networkDestination
      const rules = settings.notebookNetwork?.trustedPrivateDestinations ?? []
      const existingRule =
        networkDestination &&
        rules.find(
          (rule) =>
            !rule.managedGrantId &&
            rule.protocol === networkDestination.protocol &&
            rule.hostname === networkDestination.hostname &&
            rule.port === networkDestination.port
        )
      if (networkDestination && configEdit?.previouslyShared && !existingRule?.sharedWithAgent)
        throw new Error('Network access changed. Test the connection again.')
      const notebookNetwork = networkDestination
        ? normalizeNotebookNetworkSettings({
            ...settings.notebookNetwork,
            trustedPrivateDestinations: existingRule
              ? rules.map((rule) =>
                  rule === existingRule ? { ...rule, sharedWithAgent: true } : rule
                )
              : [...rules, networkDestination]
          })
        : settings.notebookNetwork
      let activeModel = settings.activeModel
      if (
        configEdit &&
        settings.activeProviderId === provider.id &&
        (provider.type === 'custom' || configuredProviderConnectionKind(provider.vendorId))
      ) {
        const availableIds =
          provider.type === 'custom'
            ? (provider.localModels?.map(({ id }) => id) ??
              (provider.model ? [provider.model] : []))
            : availableOfficialModelIds(provider)
        // Apply explicit single-model edits to the current selection. Sessions keep their own pins.
        const changedSingleModel =
          provider.type === 'official' && !provider.manualModels && source?.model !== provider.model
        if (changedSingleModel || !activeModel || !availableIds.includes(activeModel)) {
          const syncedModel =
            provider.type === 'custom' && provider.localModels
              ? selectSyncedLocalModel(
                  provider.model,
                  availableIds,
                  provider.modelCatalog?.models.map(({ id }) => id) ?? provider.fetchedModels
                )
              : undefined
          activeModel = syncedModel ?? selectConfiguredModelId(provider.model, availableIds)
        }
      }
      return {
        ...settings,
        ...(networkDestination ? { notebookNetwork } : {}),
        providers,
        ...(activeModel !== settings.activeModel ? { activeModel } : {}),
        ...(isClaudeSubscriptionProvider(provider.type) &&
        isClaudeSubscriptionProviderId(provider.id)
          ? { claudeSubscriptionProviderId: provider.id }
          : {})
      }
    })
    const destination = configEdit?.networkDestination
    if (destination && configEdit.applySharedDestination) {
      await configEdit.applySharedDestination(async () => {
        const persisted = sanitizeSettings(saved)
        await this.mutate((current) =>
          undoSharedProviderSave(current, previous, persisted, provider.id, destination)
        )
      })
    }
    return saved
  }

  // Records a fetched catalog only while the provider still points at the target that produced it.
  // The patch is applied to the current record so unrelated edits made during the network request
  // are preserved, and a deleted provider can never be recreated by a stale completion.
  async updateProviderModelCatalogIfTargetMatches(
    expectedProvider: StoredProvider,
    fetchedModels: string[] | undefined,
    catalogPatch: Pick<StoredProvider, 'modelCatalog' | 'modelCatalogStatus' | 'localModels'> = {}
  ): Promise<boolean> {
    let applied = false

    await this.mutate((settings) => {
      const index = settings.providers.findIndex((provider) => provider.id === expectedProvider.id)
      if (index < 0) return settings

      const currentProvider = settings.providers[index]
      if (
        !sameCatalogTarget(currentProvider, expectedProvider) ||
        (currentProvider.configRevision ?? 0) !== (expectedProvider.configRevision ?? 0)
      ) {
        return settings
      }

      const localModelIds = catalogPatch.localModels?.map(({ id }) => id)
      const defaultModel = currentProvider.model
      const keepsDefault = defaultModel !== undefined && localModelIds?.includes(defaultModel)
      const syncedFallback =
        localModelIds && selectSyncedLocalModel(defaultModel, localModelIds, fetchedModels)
      const nextModel = keepsDefault ? defaultModel : (syncedFallback ?? localModelIds?.[0])
      const revision = currentProvider.configRevision ?? 0
      if (localModelIds && revision >= Number.MAX_SAFE_INTEGER)
        throw new Error('Provider revision limit reached.')

      let { activeModel } = settings
      if (
        localModelIds &&
        settings.activeProviderId === currentProvider.id &&
        (!activeModel || !localModelIds.includes(activeModel))
      ) {
        activeModel = syncedFallback ?? nextModel
      }

      const providers = [...settings.providers]
      providers[index] = reconcileCatalogHealth(currentProvider, {
        ...currentProvider,
        ...(fetchedModels ? { fetchedModels } : {}),
        ...catalogPatch,
        // Local catalog refreshes rewrite selectable models, so open drafts must save against the same revision.
        ...(localModelIds && { configRevision: revision + 1, model: nextModel })
      })
      applied = true
      return {
        ...settings,
        providers,
        ...(activeModel !== settings.activeModel && { activeModel })
      }
    })

    return applied
  }

  // Check the live target and generation in the same serialized mutation as the field-only patch.
  async updateProviderValidationIfTargetMatches(
    id: string,
    matches: (
      provider: StoredProvider,
      settings: StoredSettings,
      firstCompatibleRevision: number
    ) => boolean,
    result: ValidateProviderResult,
    target: ProviderValidationTarget | undefined,
    observationStartedAt?: number
  ): Promise<boolean> {
    let applied = false
    await this.mutate((settings) => {
      const index = settings.providers.findIndex((provider) => provider.id === id)
      const current = settings.providers[index]
      if (!current) return settings
      const history = this.rememberProviderRecovery(current)
      if (!matches(current, settings, history.firstCompatibleRevision)) return settings
      if (observationStartedAt !== undefined) {
        const recoveredAt = target
          ? Math.max(history.unscopedAt, history.scopes.get(validationScopeKey(target)) ?? 0)
          : history.latestAt
        if (recoveredAt >= observationStartedAt) return settings
      }
      const providers = [...settings.providers]
      providers[index] = { ...current, ...buildProviderValidationPatch(current, result, target) }
      applied = true
      return { ...settings, providers }
    })
    return applied
  }

  private rememberProviderRecovery(provider: StoredProvider): ProviderValidationHistory {
    let history = this.providerValidationHistory.get(provider.id)
    if (
      !history ||
      history.configRevision !== (provider.configRevision ?? 0) ||
      history.keyRef !== provider.keyRef
    ) {
      history = {
        firstCompatibleRevision: provider.configRevision ?? 0,
        configRevision: provider.configRevision ?? 0,
        keyRef: provider.keyRef,
        latestAt: 0,
        unscopedAt: 0,
        scopes: new Map()
      }
      this.providerValidationHistory.set(provider.id, history)
    }
    // Remember only the already-committed state read by the serialized mutation. A failed write
    // must never create a recovery watermark. The next mutation observes this one's committed result.
    const at = provider.lastValidatedAt
    if (at !== undefined) {
      history.latestAt = Math.max(history.latestAt, at)
      if (provider.lastValidatedTarget) {
        const key = validationScopeKey(provider.lastValidatedTarget)
        if (
          !history.scopes.has(key) &&
          history.scopes.size >= PROVIDER_RESOURCE_LIMITS.fetchedModels
        ) {
          // Bound process-local history; retire older observations if their recovery history is dropped.
          history.unscopedAt = history.latestAt
          history.scopes.clear()
        }
        history.scopes.set(key, Math.max(history.scopes.get(key) ?? 0, at))
      } else history.unscopedAt = Math.max(history.unscopedAt, at)
    }
    return history
  }

  async updateXaiCredentialsIfKeyMatches(
    expectedKeyRef: string | undefined,
    patch: Pick<StoredProvider, 'keyRef' | 'accountEmail'>,
    clearValidation: boolean,
    isCurrent: () => boolean
  ): Promise<boolean> {
    let applied = false
    await this.mutate((settings) => {
      const index = settings.providers.findIndex((provider) => provider.type === 'xai-subscription')
      const current = settings.providers[index]
      if (!current || current.keyRef !== expectedKeyRef || !isCurrent()) return settings
      const updated = {
        ...current,
        ...patch,
        accountEmail: patch.accountEmail ?? current.accountEmail
      }
      if (clearValidation) {
        delete updated.lastValidatedAt
        delete updated.lastValidatedTarget
        delete updated.lastValidationFailure
      }
      const providers = [...settings.providers]
      providers[index] = updated
      applied = true
      return { ...settings, providers }
    })
    return applied
  }

  async clearCodexIsolatedValidationIfExists(): Promise<boolean> {
    let applied = false

    await this.mutate((settings) => {
      const index = settings.providers.findIndex(
        (provider) => provider.id === CODEX_SUBSCRIPTION_PROVIDER_ID
      )
      const current = settings.providers[index]
      if (current?.type !== 'codex-isolated' || current.codexAuthMode !== 'isolated') {
        return settings
      }

      const provider = { ...current }
      delete provider.lastValidatedAt
      delete provider.lastValidatedTarget
      delete provider.lastValidationFailure
      const providers = [...settings.providers]
      providers[index] = provider
      applied = true
      return { ...settings, providers }
    })

    return applied
  }

  async updateCodexIsolatedValidationIfIdentityMatches(
    expectedProvider: Pick<StoredProvider, 'id' | 'type' | 'codexAuthMode'>,
    patch: Pick<StoredProvider, 'lastValidatedAt' | 'lastValidationFailure'> &
      Partial<Pick<StoredProvider, 'lastValidatedTarget'>>
  ): Promise<boolean> {
    let applied = false

    await this.mutate((settings) => {
      const index = settings.providers.findIndex((provider) => provider.id === expectedProvider.id)
      const current = settings.providers[index]
      if (
        current?.type !== expectedProvider.type ||
        current.codexAuthMode !== expectedProvider.codexAuthMode
      ) {
        return settings
      }

      const providers = [...settings.providers]
      providers[index] = { ...current, ...patch }
      applied = true
      return { ...settings, providers }
    })

    return applied
  }

  async setCodexSubscriptionTransport(
    providerId: string,
    transport: CodexSubscriptionTransport,
    expectedRevision: number
  ): Promise<boolean> {
    let changed = false
    await this.mutate((settings) => {
      const index = settings.providers.findIndex(({ id }) => id === providerId)
      const provider = settings.providers[index]
      if (
        !provider ||
        !isCodexSubscriptionProvider(provider.type) ||
        (provider.configRevision ?? 0) !== expectedRevision
      )
        throw new Error('The Codex subscription configuration changed.')
      if (
        (provider.codexTransport ?? 'auto') === transport &&
        provider.codexAutoUseHttps === undefined
      )
        return settings
      if (expectedRevision >= Number.MAX_SAFE_INTEGER)
        throw new Error('Provider revision limit reached.')

      const next = { ...provider, codexTransport: transport, configRevision: expectedRevision + 1 }
      delete next.codexAutoUseHttps
      const providers = [...settings.providers]
      providers[index] = next
      changed = true
      return { ...settings, providers }
    })
    return changed
  }

  // Updates the single claude-isolated provider record (id is fixed at builtin-claude-isolated).
  // The patch carries only the key-bearing fields the controller writes — model/lastValidatedAt/etc
  // stay on whatever the renderer/service previously set, so a paste does not stomp the validated-at
  // timestamp the validation flow recorded. When the record does not exist yet (a fresh install's
  // first paste) it is created with the fixed id/name, mirroring codex's single subscription record.
  async upsertClaudeIsolatedProvider(
    patch: Partial<
      Pick<
        StoredProvider,
        'keyRef' | 'keyMask' | 'lastValidatedAt' | 'lastValidatedTarget' | 'lastValidationFailure'
      >
    >
  ): Promise<StoredSettings> {
    const identity = claudeIsolatedProviderIdentity()

    return this.mutate((settings) => {
      const index = settings.providers.findIndex(
        (existing) => existing.id === CLAUDE_ISOLATED_PROVIDER_ID
      )

      if (index >= 0) {
        const providers = [...settings.providers]

        providers[index] = { ...providers[index], ...patch }
        return { ...settings, providers }
      }

      const created: StoredProvider = {
        id: identity.id,
        type: 'claude-isolated',
        name: identity.name
      }

      return { ...settings, providers: [...settings.providers, { ...created, ...patch }] }
    })
  }

  async updateClaudeIsolatedCredentialsIfExists(
    patch: Pick<StoredProvider, 'keyRef' | 'keyMask'>
  ): Promise<boolean> {
    let applied = false

    await this.mutate((settings) => {
      const index = settings.providers.findIndex(
        (provider) => provider.id === CLAUDE_ISOLATED_PROVIDER_ID
      )
      if (index < 0) return settings

      const providers = [...settings.providers]
      providers[index] = { ...providers[index], ...patch }
      applied = true

      return { ...settings, providers }
    })

    return applied
  }

  // Records a probe result only while the credential that was probed is still current. Login probes
  // run a subprocess and can overlap logout, deletion, edits, or a second paste; comparing inside the
  // serialized mutation prevents a stale result from restoring an old provider snapshot or marking a
  // replacement token as verified.
  async updateClaudeIsolatedValidationIfKeyMatches(
    expectedKeyRef: string | undefined,
    patch: Pick<StoredProvider, 'expiresAt' | 'lastValidatedAt' | 'lastValidationFailure'> &
      Partial<Pick<StoredProvider, 'lastValidatedTarget'>>
  ): Promise<boolean> {
    let applied = false

    await this.mutate((settings) => {
      const index = settings.providers.findIndex(
        (provider) => provider.id === CLAUDE_ISOLATED_PROVIDER_ID
      )
      if (index < 0 || settings.providers[index].keyRef !== expectedKeyRef) return settings

      const providers = [...settings.providers]
      providers[index] = { ...providers[index], ...patch }
      applied = true

      return { ...settings, providers }
    })

    return applied
  }

  async updateClaudeSharedValidationIfUnchanged(
    expectedProvider: StoredProvider,
    expectedPreferredMode: ClaudeSubscriptionProviderId | undefined,
    expectedResolvedModel: string | undefined,
    patch: Pick<StoredProvider, 'disconnectedAt' | 'lastValidatedAt' | 'lastValidationFailure'> &
      Partial<Pick<StoredProvider, 'lastValidatedTarget'>>
  ): Promise<boolean> {
    let applied = false

    await this.mutate((settings) => {
      const index = settings.providers.findIndex(
        (provider) => provider.id === CLAUDE_SHARED_PROVIDER_ID
      )
      if (index < 0) return settings

      const currentProvider = settings.providers[index]
      // Only the effective shared-Claude target belongs in this CAS. Models selected on unrelated
      // active providers do not change what the completed shared probe actually verified.
      const currentResolvedModel =
        settings.activeProviderId === CLAUDE_SHARED_PROVIDER_ID
          ? (settings.activeModel ?? currentProvider?.model)
          : currentProvider?.model
      if (
        settings.claudeSubscriptionProviderId !== expectedPreferredMode ||
        currentResolvedModel !== expectedResolvedModel ||
        !isDeepStrictEqual(currentProvider, expectedProvider)
      ) {
        return settings
      }

      const providers = [...settings.providers]
      providers[index] = { ...providers[index], ...patch }
      applied = true

      return { ...settings, providers }
    })

    return applied
  }

  // Removes a provider and clears the active pointer (and model) when it referenced the removed one.
  // Claude's two fixed records are one collapsed provider in the UI, so deleting either id removes
  // the whole subscription group atomically, including its persisted display preference.
  async deleteProvider(
    id: string,
    scenarioModelHandling: ProviderDeletionScenarioModelHandling = 'preserve',
    guard?: {
      expectedTeamCatalogToken?: string
      isCurrent?: () => boolean
      // Restore the active pointer atomically only when this mutation is the one that removed the
      // still-selected provider. A user selection written before/after this transaction wins.
      restoreActive?: { providerId: string; model?: string }
    }
  ): Promise<StoredSettings> {
    return this.mutate((settings) => {
      if (guard?.isCurrent && !guard.isCurrent()) return settings
      const deletingClaudeSubscription = isClaudeSubscriptionProviderId(id)
      if (
        guard &&
        Object.hasOwn(guard, 'expectedTeamCatalogToken') &&
        settings.providers.find((provider) => provider.id === id)?.teamCatalogToken !==
          guard.expectedTeamCatalogToken
      ) {
        return settings
      }
      const removedIds = new Set(
        deletingClaudeSubscription ? [CLAUDE_SHARED_PROVIDER_ID, CLAUDE_ISOLATED_PROVIDER_ID] : [id]
      )
      const providers = settings.providers.filter((provider) => !removedIds.has(provider.id))
      const clearedActive =
        settings.activeProviderId !== undefined && removedIds.has(settings.activeProviderId)
      const activeProviderId = clearedActive ? undefined : settings.activeProviderId
      const activeModel = clearedActive ? undefined : settings.activeModel

      const next: StoredSettings = {
        ...settings,
        providers,
        activeProviderId,
        activeModel,
        ...(deletingClaudeSubscription ? { claudeSubscriptionProviderId: undefined } : {})
      }

      if (clearedActive && guard?.restoreActive) {
        next.activeProviderId = guard.restoreActive.providerId
        next.activeModel = guard.restoreActive.model
      }

      delete next.imageServices
      delete next.imageModel
      Object.assign(next, sanitizeImageSettings(settings, providers))

      if (scenarioModelHandling === 'inherit') {
        if (
          settings.subagentModel?.mode === 'fixed' &&
          removedIds.has(settings.subagentModel.providerId)
        ) {
          next.subagentModel = { mode: 'inherit' }
        }
        if (
          settings.reviewerModel?.mode === 'fixed' &&
          removedIds.has(settings.reviewerModel.providerId)
        ) {
          next.reviewerModel = { mode: 'inherit' }
        }
        if (
          settings.sessionDetailsModel?.mode === 'fixed' &&
          removedIds.has(settings.sessionDetailsModel.providerId)
        ) {
          next.sessionDetailsModel = {
            mode: 'inherit',
            reasoningEffort: settings.sessionDetailsModel.reasoningEffort
          }
        }
        if (
          settings.promptOptimizationModel?.mode === 'fixed' &&
          removedIds.has(settings.promptOptimizationModel.providerId)
        ) {
          next.promptOptimizationModel = { mode: 'inherit' }
        }
        if (settings.visionModel && removedIds.has(settings.visionModel.providerId)) {
          delete next.visionModel
        }
      }

      return next
    })
  }

  // Sets (or clears) the active provider pointer and its model, ignoring ids that do not exist. The
  // caller (service) resolves the concrete model, so an undefined model here clears it.
  async setActiveProvider(
    id: string | undefined,
    model?: string,
    assertCurrent?: (settings: StoredSettings) => void
  ): Promise<StoredSettings> {
    return this.mutate((settings) => {
      assertCurrent?.(settings)
      if (id !== undefined && !settings.providers.some((provider) => provider.id === id)) {
        return settings
      }

      return {
        ...settings,
        activeProviderId: id,
        activeModel: id === undefined ? undefined : model,
        ...(id !== undefined && isClaudeSubscriptionProviderId(id)
          ? { claudeSubscriptionProviderId: id }
          : {})
      }
    })
  }

  async activateCodeBuddyAccount(
    id: string,
    resolveModel: (provider: StoredProvider) => string | undefined
  ): Promise<StoredSettings> {
    return this.mutate((settings) => {
      const provider = settings.providers.find((candidate) => candidate.id === id)
      if (
        !settings.codebuddyPath ||
        provider?.type !== 'codebuddy-subscription' ||
        provider.disconnectedAt !== undefined ||
        provider.lastValidatedAt === undefined ||
        provider.lastValidationFailure !== undefined
      ) {
        throw new Error('The CodeBuddy account or runtime is no longer ready.')
      }
      return {
        ...settings,
        agentFrameworkId: 'codebuddy',
        activeProviderId: provider.id,
        activeModel: resolveModel(provider)
      }
    })
  }

  async setClaudeInfo(claude: ClaudeInfo): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, claude }))
  }

  async setPackageMirror(mirror: PackageMirror): Promise<StoredSettings> {
    const sanitized = sanitizePackageMirror(mirror)

    return this.mutate((settings) => ({ ...settings, packageMirror: sanitized }))
  }

  async setNetworkProxy(value: NetworkProxySettings): Promise<StoredSettings> {
    const validationMessage = networkProxyValidationMessage(value)
    const networkProxy = normalizeNetworkProxySettings(value)
    if (validationMessage || !networkProxy) {
      throw new Error(validationMessage ?? 'The proxy configuration is invalid.')
    }

    return this.mutate((settings) => {
      if (networkProxy.mode !== 'system') return { ...settings, networkProxy }
      const next = { ...settings }
      delete next.networkProxy
      return next
    })
  }

  async setNotebookFolderRestrictionEnabled(enabled: boolean): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, notebookFolderRestrictionEnabled: enabled }))
  }

  async setNotebookNetwork(value: NotebookNetworkSettings): Promise<StoredSettings> {
    const notebookNetwork = normalizeNotebookNetworkSettings(value)
    return this.mutate((settings) => ({ ...settings, notebookNetwork }))
  }

  async setWslSelection(selection: WslSelection): Promise<StoredSettings> {
    const distro = selection.distro.trim()
    const user = selection.user.trim()
    if (!distro || !user) throw new Error('Invalid WSL profile selection.')
    return this.mutate((settings) => ({ ...settings, wslSelection: { distro, user } }))
  }

  async setLocalShellRuntime(
    runtime: LocalShellRuntimePreference,
    activatedWslSelection?: WslSelection
  ): Promise<LocalShellRuntimeWrite> {
    if (runtime === 'wsl2-bash' && !activatedWslSelection) {
      throw new Error('A verified WSL2 Shell profile is required for activation.')
    }
    let mutation: LocalShellRuntimeMutation | undefined
    const settings = await this.mutate((current) => {
      mutation = Object.freeze({
        revision: ++this.localShellRuntimeRevision,
        runtime,
        previous: current.localShellRuntime,
        ...(current.activatedWslSelection
          ? { previousActivatedWslSelection: { ...current.activatedWslSelection } }
          : {})
      })
      this.currentLocalShellRuntimeRevision = mutation.revision
      if (runtime !== 'wsl2-bash') return { ...current, localShellRuntime: runtime }
      if (!activatedWslSelection) {
        throw new Error('A verified WSL2 Shell profile is required for activation.')
      }
      return {
        ...current,
        localShellRuntime: runtime,
        activatedWslSelection: { ...activatedWslSelection }
      }
    })
    if (!mutation) throw new Error('Local Shell runtime mutation was not recorded.')
    return Object.freeze({ settings, mutation })
  }

  async restoreLocalShellRuntime(mutation: LocalShellRuntimeMutation): Promise<boolean> {
    let restored = false
    await this.mutate((settings) => {
      if (this.currentLocalShellRuntimeRevision !== mutation.revision) return settings
      restored = true
      this.currentLocalShellRuntimeRevision = ++this.localShellRuntimeRevision
      const restoredSettings = { ...settings }
      if (mutation.previous) restoredSettings.localShellRuntime = mutation.previous
      else delete restoredSettings.localShellRuntime
      if (mutation.previousActivatedWslSelection) {
        restoredSettings.activatedWslSelection = { ...mutation.previousActivatedWslSelection }
      } else {
        delete restoredSettings.activatedWslSelection
      }
      return restoredSettings
    })
    return restored
  }

  async setAgentFramework(
    id: AgentFrameworkId,
    expectedPrevious?: AgentFrameworkId
  ): Promise<StoredSettings> {
    return this.mutate((settings) =>
      expectedPrevious && settings.agentFrameworkId !== expectedPrevious
        ? settings
        : { ...settings, agentFrameworkId: id }
    )
  }

  async setAgentRouting(
    request: SetAgentRoutingRequest,
    validate: (candidate: StoredSettings) => StoredSettings
  ): Promise<StoredSettings> {
    return this.mutate((settings) =>
      validate({
        ...settings,
        ...(request.framework !== undefined ? { agentFrameworkId: request.framework } : {}),
        ...(request.reviewer !== undefined
          ? { reviewerModel: structuredClone(request.reviewer) }
          : {}),
        ...(request.subagent !== undefined
          ? { subagentModel: structuredClone(request.subagent) }
          : {})
      })
    )
  }

  async setReasoningEffort(effort: ReasoningEffort): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, reasoningEffort: effort }))
  }
  async setSubagentModel(
    ...args: Parameters<typeof buildSubagentModelMutation>
  ): Promise<StoredSettings> {
    return this.mutate(buildSubagentModelMutation(...args))
  }
  async setReviewerModel(
    ...args: Parameters<typeof buildReviewerModelMutation>
  ): Promise<StoredSettings> {
    return this.mutate(buildReviewerModelMutation(...args))
  }
  async setPromptOptimizationModel(
    ...args: Parameters<typeof buildPromptOptimizationModelMutation>
  ): Promise<StoredSettings> {
    return this.mutate(buildPromptOptimizationModelMutation(...args))
  }
  async setSessionDetailsModel(
    ...args: Parameters<typeof buildSessionDetailsModelMutation>
  ): Promise<StoredSettings> {
    return this.mutate(buildSessionDetailsModelMutation(...args))
  }
  async setVisionModel(
    ...args: Parameters<typeof buildVisionModelMutation>
  ): Promise<StoredSettings> {
    return this.mutate(buildVisionModelMutation(...args))
  }
  async setNotificationsEnabled(enabled: boolean): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, notificationsEnabled: enabled }))
  }

  async setShowNotificationContent(enabled: boolean): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, showNotificationContent: enabled }))
  }

  async setConversationSkillImportEnabled(enabled: boolean): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, conversationSkillImportEnabled: enabled }))
  }
  async setLocalePreference(preference: LanguagePreference): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, localePreference: preference }))
  }

  async setClosePreference(preference: CloseActionPreference | undefined): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, closePreference: preference }))
  }

  async setAppIconVariant(variant: AppIconVariant): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, appIconVariant: variant }))
  }

  async setDefaultPermissionProfile(profile: PermissionProfileId): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, defaultPermissionProfile: profile }))
  }

  async setProjectFilesFilter(
    filter: ProjectFilesFilterPreference | undefined
  ): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, projectFilesFilter: filter }))
  }

  // Removes settings.grantedLocalRoots after its one-time import; production never writes it again.
  async clearGrantedLocalRoots(): Promise<void> {
    await this.mutate((settings) => {
      const next = { ...settings }
      delete next.grantedLocalRoots
      return next
    })
  }

  // Records the detected opencode executable path + version for later spawns + the settings status card.
  async setOpencodeInfo(resolvedPath: string, version?: string): Promise<StoredSettings> {
    return this.mutate((settings) => ({
      ...settings,
      opencodePath: resolvedPath,
      opencodeVersion: version
    }))
  }

  async setCodeBuddyInfo(resolvedPath: string, version?: string): Promise<StoredSettings> {
    return this.mutate((settings) => ({
      ...settings,
      codebuddyPath: resolvedPath,
      codebuddyVersion: version
    }))
  }

  async clearCodeBuddyInfo(): Promise<StoredSettings> {
    return this.mutate((settings) => {
      const { codebuddyPath, codebuddyVersion, ...rest } = settings
      void codebuddyPath
      void codebuddyVersion
      return rest
    })
  }

  async setCodexInfo(codex: StoredCodexInfo): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, codex }))
  }

  async clearCodexInfo(): Promise<StoredSettings> {
    return this.mutate((settings) => {
      const { codex, ...rest } = settings

      void codex
      return rest
    })
  }

  // Forgets the recorded opencode executable so the status card and gates reflect an uninstall. Called
  // when a re-detect finds nothing; otherwise a stale path lingers and a spawn against the gone binary
  // fails with EPIPE.
  async clearOpencodeInfo(): Promise<StoredSettings> {
    return this.mutate((settings) => {
      const { opencodePath, opencodeVersion, ...rest } = settings

      void opencodePath
      void opencodeVersion

      return rest
    })
  }

  // Commit the confirmed running root and completion in one settings transaction. Never replace
  // a concurrently saved selection or mark onboarding complete with an unavailable root.
  async markOnboardingComplete(timestamp: number, dataRoot: string): Promise<StoredSettings> {
    return this.mutate((settings) => {
      if (settings.onboardingCompletedAt !== undefined) return settings
      if (settings.dataRoot && !samePath(settings.dataRoot, dataRoot))
        throw new Error('The data location changed. Restart to use the saved location.')
      if (!isAbsolute(dataRoot) || !statSync(dataRoot, { throwIfNoEntry: false })?.isDirectory())
        throw new Error(
          `The saved data location is missing or is not a directory: ${dataRoot}. Reconnect it before restarting.`
        )
      return {
        ...settings,
        dataRoot: settings.dataRoot ?? dataRoot,
        onboardingCompletedAt: timestamp
      }
    })
  }

  // Pin a verified historical location without overwriting a selection queued since startup read.
  async persistLegacyDataRoot(dataRoot: string, completedAt: number): Promise<StoredSettings> {
    const validate = (): void => {
      if (!isAbsolute(dataRoot) || !statSync(dataRoot, { throwIfNoEntry: false })?.isDirectory())
        throw new Error(
          `The saved data location is missing or is not a directory: ${dataRoot}. Reconnect it before restarting.`
        )
    }
    return this.store.mutate(
      (settings) => {
        if (settings.onboardingCompletedAt !== completedAt || settings.dataRoot !== undefined)
          throw new Error('The data location changed. Restart to use the saved location.')
        validate()
        return { ...settings, dataRoot }
      },
      validate,
      ['dataRoot']
    )
  }

  // Stamps the legacy-path-normalization completion time exactly once; later calls leave the first
  // value intact, so a caller can safely call this every launch once the pass has succeeded.
  async markPathsNormalized(timestamp: number): Promise<StoredSettings> {
    return this.mutate((settings) =>
      settings.pathsNormalizedAt === undefined
        ? { ...settings, pathsNormalizedAt: timestamp }
        : settings
    )
  }

  // Stamps the legacy-data-move prompt as answered exactly once (moved, relocated, or declined);
  // later calls leave the first value intact, so the prompt is never shown again.
  async markLegacyDataMovePromptDismissed(timestamp: number): Promise<StoredSettings> {
    return this.mutate((settings) =>
      settings.legacyDataMovePromptDismissedAt === undefined
        ? { ...settings, legacyDataMovePromptDismissedAt: timestamp }
        : settings
    )
  }

  // Persists the relocatable data root, optional onboarding marker, and fail-closed managed-runtime
  // disable overrides in one atomic document mutation. Old keys remain for safe retry/rollback;
  // matching new-root keys are additive and idempotent.
  async setDataRoot(update: DataRootUpdate, validateTarget?: () => void): Promise<StoredSettings> {
    return this.store.mutate((settings) => {
      let notebookRuntimeEnablement = settings.notebookRuntimeEnablement
      if (update.previousDataRoot) {
        notebookRuntimeEnablement = relocateManagedRuntimeEnablement({
          enablement: notebookRuntimeEnablement,
          fromDataRoot: update.previousDataRoot,
          toDataRoot: update.dataRoot,
          platform: process.platform
        })
      }
      return {
        ...(update.onboardingCompletedAt === undefined
          ? {}
          : { onboardingCompletedAt: update.onboardingCompletedAt }),
        ...settings,
        ...(notebookRuntimeEnablement ? { notebookRuntimeEnablement } : {}),
        dataRoot: update.dataRoot,
        dataRootIsInitialDefault: undefined
      }
    }, validateTarget)
  }

  // Applies one RuntimeEnablement change to the latest persisted value inside the write queue.
  async setRuntimeEnablement(
    language: NotebookLanguage,
    update: (current: RuntimeEnablement) => RuntimeEnablement
  ): Promise<StoredSettings> {
    return this.mutate((settings) => {
      const current = settings.notebookRuntimeEnablement?.[language]
      const enablement = update({
        enabled: { ...current?.enabled },
        installAuthorized: { ...current?.installAuthorized },
        ...(current?.installLibraries ? { installLibraries: { ...current.installLibraries } } : {})
      })
      const sanitized = sanitizeSettings({ notebookRuntimeEnablement: { [language]: enablement } })
        .notebookRuntimeEnablement?.[language]
      const notebookRuntimeEnablement = { ...settings.notebookRuntimeEnablement }
      if (sanitized) notebookRuntimeEnablement[language] = sanitized
      else delete notebookRuntimeEnablement[language]
      return {
        ...settings,
        notebookRuntimeEnablement:
          Object.keys(notebookRuntimeEnablement).length > 0 ? notebookRuntimeEnablement : undefined
      }
    })
  }

  async setAgentEnvironmentCreationEnabled(enabled: boolean): Promise<StoredSettings> {
    return this.mutate((settings) => ({ ...settings, agentEnvironmentCreationEnabled: enabled }))
  }

  // Applies one catalog change to the latest persisted paths inside the write queue.
  async setComputePythonRuntime(
    provider: import('../../shared/compute-accounts').ComputeAccountProvider,
    selection: import('../../shared/compute-python-runtime').ComputePythonSelection
  ): Promise<void> {
    await this.mutate((settings) => ({
      ...settings,
      [provider === 'modal' ? 'modalRuntime' : 'huggingFaceRuntime']: selection
    }))
  }

  async setManualInterpreters(
    language: NotebookLanguage,
    update: (current: string[]) => string[]
  ): Promise<StoredSettings> {
    return this.mutate((settings) => {
      const paths = update([...(settings.notebookManualInterpreters?.[language] ?? [])])
      const cleaned = [...new Set(paths.map((path) => path.trim()).filter(Boolean))]
      const notebookManualInterpreters = { ...settings.notebookManualInterpreters }
      if (cleaned.length > 0) notebookManualInterpreters[language] = cleaned
      else delete notebookManualInterpreters[language]
      return {
        ...settings,
        notebookManualInterpreters:
          Object.keys(notebookManualInterpreters).length > 0
            ? notebookManualInterpreters
            : undefined
      }
    })
  }

  async setSkillEnabled(id: string, enabled: boolean): Promise<StoredSettings> {
    return this.setSkillsEnabled([id], enabled)
  }

  async setSkillsEnabled(ids: string[], enabled: boolean): Promise<StoredSettings> {
    if (!enabled) {
      const requiredId = ids.find(isApplicationRequiredSkillId)
      if (requiredId)
        throw new Error(`Application-required Skill cannot be disabled: ${requiredId}`)
    }
    const update = (): Promise<StoredSettings> =>
      this.mutate((settings) => {
        const disabled = new Set(settings.disabledSkillIds ?? [])
        for (const id of ids) enabled ? disabled.delete(id) : disabled.add(id)
        return { ...settings, disabledSkillIds: disabled.size ? [...disabled] : undefined }
      })
    return this.guardSkillMutation ? this.guardSkillMutation(update) : update()
  }

  // Persist an explicit bundled choice atomically, retaining the legacy opt-out representation.
  async setConnectorDisabled(id: string, disabled: boolean): Promise<StoredSettings> {
    return this.mutateConnectors((connectors) => {
      const enabled = new Set(connectors.enabledConnectorIds ?? [])
      if (disabled) enabled.delete(id)
      else enabled.add(id)
      connectors.enabledConnectorIds = enabled.size > 0 ? [...enabled] : undefined
      const set = new Set(connectors.disabledConnectorIds ?? [])
      if (disabled) set.add(id)
      else set.delete(id)
      connectors.disabledConnectorIds = set.size > 0 ? [...set] : undefined
    })
  }

  // Adds or removes a connector id from the "skip approvals" auto-allow set.
  async setConnectorAutoAllow(id: string, autoAllow: boolean): Promise<StoredSettings> {
    return this.mutateConnectors((connectors) => {
      const set = new Set(connectors.autoAllowIds ?? [])
      if (autoAllow) set.add(id)
      else set.delete(id)
      connectors.autoAllowIds = [...set]
    })
  }

  // Adds or removes a "<connector>/<method>" id from the per-tool blocklist.
  async setToolBlocked(toolId: string, blocked: boolean): Promise<StoredSettings> {
    return this.mutateConnectors((connectors) => {
      const set = new Set(connectors.blockedToolIds ?? [])
      if (blocked) set.add(toolId)
      else set.delete(toolId)
      connectors.blockedToolIds = set.size > 0 ? [...set] : undefined
    })
  }

  // Sets a tool's full policy (ask / blocked) in one write. A tool is never in both sets; a tool in
  // neither is at the default (allow, no prompt).
  async setToolPolicy(toolId: string, ask: boolean, blocked: boolean): Promise<StoredSettings> {
    return this.mutateConnectors((connectors) => {
      const askSet = new Set(connectors.askToolIds ?? [])
      const block = new Set(connectors.blockedToolIds ?? [])
      if (ask) askSet.add(toolId)
      else askSet.delete(toolId)
      if (blocked) block.add(toolId)
      else block.delete(toolId)
      connectors.askToolIds = askSet.size > 0 ? [...askSet] : undefined
      connectors.blockedToolIds = block.size > 0 ? [...block] : undefined
    })
  }

  // Sets or clears the shared research-service contact email and the NCBI API key reference.
  async setNcbiCredentials(
    contactEmail: string | undefined,
    apiKeyRef: string | undefined
  ): Promise<StoredSettings> {
    return this.mutateConnectors((connectors) => {
      connectors.contactEmail = contactEmail || undefined
      connectors.ncbiApiKeyRef = apiKeyRef || undefined
    })
  }

  // Sets or clears the OpenAlex API-key reference. Plaintext is encrypted by the Connector settings
  // owner before this repository boundary.
  async setOpenAlexCredential(apiKeyRef: string | undefined): Promise<StoredSettings> {
    return this.mutateConnectors((connectors) => {
      connectors.openAlexApiKeyRef = apiKeyRef || undefined
    })
  }

  async mutateSpeechModels(
    update: (
      settings: StoredSettings
    ) => Pick<
      StoredSettings,
      | 'speechServices'
      | 'speechRevision'
      | 'speechDefaultLocalLanguage'
      | 'speechLocalAnswer'
      | 'speechDefaultBinding'
      | 'speechAssistantBinding'
      | 'speechFilmBinding'
    >
  ): Promise<StoredSettings> {
    return this.mutate((current) => {
      const next = { ...current }
      delete next.speechServices
      delete next.speechLocalAnswer
      delete next.speechDefaultLocalLanguage
      delete next.filmSpeech
      delete next.speechDefaultBinding
      delete next.speechAssistantBinding
      delete next.speechFilmBinding
      return Object.assign(next, update(current))
    })
  }

  async mutateImageModels(
    update: (settings: StoredSettings) => Pick<StoredSettings, 'imageServices' | 'imageModel'>
  ): Promise<StoredSettings> {
    return this.mutate((current) => {
      const imageSettings = sanitizeImageSettings(update(current), current.providers)
      const next = { ...current }
      delete next.imageServices
      delete next.imageModel
      return Object.assign(next, imageSettings)
    })
  }

  async mutateClassification(
    update: (
      value: StoredClassificationSettings | undefined,
      settings: StoredSettings
    ) => StoredClassificationSettings
  ): Promise<StoredClassificationSettings> {
    const settings = await this.mutate((current) => ({
      ...current,
      classification: update(current.classification, current)
    }))
    return settings.classification!
  }

  async setGitHubToken(
    tokenRef: string | undefined,
    tokenMask: string | undefined
  ): Promise<StoredSettings> {
    return this.mutate((settings) => ({
      ...settings,
      githubTokenRef: tokenRef || undefined,
      githubTokenMask: tokenMask || undefined
    }))
  }

  // Appends a fully-formed custom MCP server record.
  async addCustomServer(server: StoredCustomMcpServer): Promise<StoredSettings> {
    return this.mutateConnectors((connectors) => {
      assertCustomServerCapacity(connectors.customMcpServers?.length ?? 0)
      connectors.customMcpServers = appendCustomServer(
        connectors.customMcpServers,
        server,
        connectors.pendingCustomServerDeletionIds
      )
    })
  }

  // Removes a custom MCP server and journals its id until permission cleanup is durable.
  async removeCustomServer(id: string): Promise<StoredSettings> {
    return this.mutateConnectors((connectors) => beginCustomServerDeletion(connectors, id))
  }

  async completeCustomServerDeletion(id: string): Promise<StoredSettings> {
    return this.mutateConnectors((connectors) => completeCustomServerDeletion(connectors, id))
  }

  // Enables or disables one custom MCP server by id.
  async setCustomServerEnabled(id: string, enabled: boolean): Promise<StoredSettings> {
    return this.mutateConnectors((connectors) => {
      connectors.customMcpServers = (connectors.customMcpServers ?? []).map((s) =>
        s.id === id ? { ...s, enabled } : s
      )
    })
  }

  async setCustomServersEnabled(ids: readonly string[], enabled: boolean): Promise<StoredSettings> {
    const selected = new Set(ids)
    return this.mutateConnectors((connectors) => {
      connectors.customMcpServers = (connectors.customMcpServers ?? []).map((server) =>
        selected.has(server.id) ? { ...server, enabled } : server
      )
    })
  }

  // Replaces one custom MCP server record; background migrations may ignore a concurrently deleted id.
  async updateCustomServer(id: string, server: StoredCustomMcpServer, allowMissing = false): Write {
    return this.mutateConnectors((connectors) => {
      const servers = connectors.customMcpServers
      if (!servers?.some(({ id: existingId }) => existingId === id) && !allowMissing)
        throw new Error(`Unknown custom connector: ${id}`)
      connectors.customMcpServers = servers?.map((stored) => (stored.id === id ? server : stored))
    })
  }

  async updateCustomServerOAuthState(
    id: string,
    expectedConfigurationFingerprint: string,
    expectedOAuthClientSecretRef: string | undefined,
    oauthRef: string | undefined
  ): Promise<boolean> {
    let updated = false
    await this.mutateConnectors((connectors) => {
      const server = connectors.customMcpServers?.find((candidate) => candidate.id === id)
      if (!server) throw new Error(`Unknown custom connector: ${id}`)
      if (
        customServerSecurityFingerprint(server) !== expectedConfigurationFingerprint ||
        server.oauthClientSecretRef !== expectedOAuthClientSecretRef
      )
        return
      server.oauthRef = oauthRef
      updated = true
    })
    return updated
  }

  // Sets the bookmark folders for a provider_id in settings.computeBookmarks. Replaces the full
  // array for that provider; pass [] to clear. Used by the remote file browser Go-to/Pin feature.
  async setComputeBookmarks(providerId: string, folders: string[]): Promise<StoredSettings> {
    return this.mutate((settings) => ({
      ...settings,
      computeBookmarks: {
        ...(settings.computeBookmarks ?? {}),
        [providerId]: folders
      }
    }))
  }

  // Read-modify-write over the connectors block, seeding an empty block on first mutation.
  private mutateConnectors(fn: (connectors: StoredConnectors) => void): Promise<StoredSettings> {
    return this.mutate((settings) => {
      const connectors: StoredConnectors = {
        enabledIds: [],
        autoAllowIds: [],
        ...settings.connectors
      }
      fn(connectors)
      return { ...settings, connectors }
    })
  }

  // Adds a project-scope compute grant if one with the same key does not already exist.
  // Deduplicates so repeated calls are idempotent. Grant key = (projectId, operation, providerId).
  async addComputeGrant(grant: StoredComputeGrant): Promise<StoredSettings> {
    return this.mutate((settings) => {
      const existing = settings.computeGrants ?? []
      const alreadyPresent = existing.some(
        (g) =>
          g.projectId === grant.projectId &&
          g.operation === grant.operation &&
          g.providerId === grant.providerId
      )
      if (alreadyPresent) return settings
      return { ...settings, computeGrants: [...existing, grant] }
    })
  }

  // Returns true when a project-scope grant matching (projectId, operation, providerId) exists.
  async hasComputeGrant(grant: StoredComputeGrant): Promise<boolean> {
    const settings = await this.getSettings()
    return (settings.computeGrants ?? []).some(
      (g) =>
        g.projectId === grant.projectId &&
        g.operation === grant.operation &&
        g.providerId === grant.providerId
    )
  }

  async listComputeGrants(): Promise<StoredComputeGrant[]> {
    return [...((await this.getSettings()).computeGrants ?? [])]
  }

  async clearComputeGrants(): Promise<void> {
    await this.mutate((settings) => {
      const next = { ...settings }
      delete next.computeGrants
      return next
    })
  }

  // Serializes a read-modify-write cycle so concurrent callers cannot clobber each other.
  private mutate(
    update: (settings: StoredSettings) => StoredSettings,
    preserveDocumentExcept?: readonly (keyof StoredSettings)[]
  ): Promise<StoredSettings> {
    let previous: StoredProvider[] = []
    let previousImageConfiguration: unknown
    const capture = (settings: StoredSettings): StoredSettings => {
      previous = structuredClone(settings.providers)
      previousImageConfiguration = structuredClone(imageExecutionConfiguration(settings))
      return update(settings)
    }
    const committed = preserveDocumentExcept
      ? this.store.mutate(capture, undefined, preserveDocumentExcept)
      : this.store.mutate(capture)
    return committed.then((settings) => {
      if (!isDeepStrictEqual(previousImageConfiguration, imageExecutionConfiguration(settings))) {
        for (const listener of this.imageModelListeners) {
          try {
            listener()
          } catch {
            createLogger('settings:repository').error('Image model change listener failed')
          }
        }
      }
      const before = new Map(previous.map((provider) => [provider.id, provider]))
      const after = new Map(settings.providers.map((provider) => [provider.id, provider]))
      const changes = [...new Set([...before.keys(), ...after.keys()])]
        .filter((id) => !isDeepStrictEqual(before.get(id), after.get(id)))
        .map((id) => ({ id, current: after.get(id) }))
      for (const { id, current } of changes) {
        const prior = before.get(id)
        if (!current) this.providerValidationHistory.delete(id)
        // A display edit keeps existing official connections and their recovery watermarks valid.
        else if (
          prior?.type === 'official' &&
          current.configRevision !== prior.configRevision &&
          sameCatalogTarget(prior, current)
        ) {
          this.rememberProviderRecovery(prior).configRevision = current.configRevision ?? 0
        }
      }
      if (changes.length) {
        for (const listener of this.providerListeners) {
          try {
            listener(structuredClone(changes))
          } catch {
            // The write has committed; observer failure cannot turn it into a failed save.
            createLogger('settings:repository').error('Provider change listener failed')
          }
        }
      }
      return settings
    })
  }
}

export { sanitizeConnectors, sanitizeCustomMcpServer, sanitizePackageMirror } from './record-codec'
export { SettingsRepository, sanitizeSettings }
