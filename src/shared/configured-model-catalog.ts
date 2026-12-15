import {
  catalogModelApiEndpoints,
  isCatalogModelAvailable,
  resolveOfficialModelCatalog
} from './provider-model-catalog'
import type { CatalogModel } from '@aipoch/providers'
import { providerValidationRoute } from './settings'
import {
  type ModelProtocol,
  type OfficialVendorId,
  isVendorModelMultimodal,
  resolveLocalModelCapabilities
} from '@aipoch/providers'
import { isModelStreamingCompatible } from './agent-framework-id'
import { isModelBridgeSupported } from './provider-bridge-policy'
import { TEAM_PROVIDER_TYPE, teamModelLabel, readTeamModelCapabilities } from './team'
import { resolveProviderEffectiveModel } from './provider-reasoning-effort'
import { resolveReasoningEffortProfile } from './reasoning-effort'

import {
  isClaudeSubscriptionProvider,
  isCodexSubscriptionProvider,
  isProviderUsableByFramework,
  isXaiSubscriptionProvider,
  DEFAULT_ENDPOINT_ORDER,
  preferredEndpoint,
  providerEndpoints,
  providerValidationFailed,
  requiresChatCompletionsBridge,
  selectClaudeSubscriptionProvider,
  type AgentFrameworkId,
  type ClaudeSubscriptionProviderId,
  type ProviderType,
  type ProviderView
} from './settings'

export type ConfiguredModelCatalogEntry = Readonly<{
  key: string
  providerId: string
  providerName: string
  providerType: ProviderType
  vendorId?: OfficialVendorId
  localPresetId?: ProviderView['localPresetId']
  model: string
  label: string
  metadata?: CatalogModel
  selectable: boolean
  supportsImageInput: boolean
  // Only an explicit false rules out streaming.
  streaming?: boolean
  unavailableReason?:
    'framework-incompatible' | 'model-bridge-unsupported' | 'streaming-unsupported'
}>

export type ConfiguredModelInventoryEntry = Readonly<
  Omit<ConfiguredModelCatalogEntry, 'selectable' | 'unavailableReason'>
>

export const configuredModelKey = (providerId: string, model: string): string =>
  JSON.stringify([providerId, model])

export const parseConfiguredModelKey = (
  key: string
): Readonly<{ providerId: string; model: string }> | undefined => {
  try {
    const value: unknown = JSON.parse(key)
    return Array.isArray(value) &&
      value.length === 2 &&
      value.every((item) => typeof item === 'string')
      ? { providerId: value[0], model: value[1] }
      : undefined
  } catch {
    return undefined
  }
}

export const configuredModelApiEndpoints = (
  provider: Pick<ProviderView, 'type' | 'apiEndpoints' | 'modelProtocols'>,
  metadata: CatalogModel | undefined,
  model?: string
): readonly ModelProtocol[] =>
  metadata?.routes ? catalogModelApiEndpoints(metadata) : providerEndpoints(provider, model)

export const buildConfiguredModelInventory = (
  input: Readonly<{
    providers: readonly ProviderView[]
    activeProviderId?: string
    claudeSubscriptionProviderId?: ClaudeSubscriptionProviderId
    includeAllClaudeSubscriptions?: boolean
  }>
): readonly ConfiguredModelInventoryEntry[] => {
  const selectedClaudeProvider = selectClaudeSubscriptionProvider(
    input.providers,
    input.activeProviderId,
    input.claudeSubscriptionProviderId
  )

  const supportsImageInput = (
    provider: ProviderView,
    model: string,
    metadata?: CatalogModel
  ): boolean => {
    if (isClaudeSubscriptionProvider(provider.type) || isCodexSubscriptionProvider(provider.type)) {
      return true
    }
    if (isXaiSubscriptionProvider(provider.type)) return isVendorModelMultimodal('xai', model)
    if (provider.type === TEAM_PROVIDER_TYPE) {
      return (
        readTeamModelCapabilities(provider.modelCapabilities?.[model])?.inputModalities.includes(
          'image'
        ) ?? false
      )
    }
    if (provider.type === 'custom') {
      if (provider.localModels) return metadata?.supportsImageInput === true
      return provider.supportsImageInput === true
    }
    return metadata?.supportsImageInput === true
  }

  const localModelMetadata = (provider: ProviderView, model: string): CatalogModel | undefined => {
    if (provider.type !== 'custom' || !provider.localModels) return undefined
    const localModel = provider.localModels.find(({ id }) => id === model)
    const synced = provider.modelCatalog?.models.find(({ id }) => id === model)
    const effective = resolveLocalModelCapabilities(localModel, synced)
    const reasoningEffort =
      effective.reasoningEffortPreset !== undefined
        ? (() => {
            const profile = resolveReasoningEffortProfile(effective.reasoningEffortPreset)
            return profile.supported
              ? { supported: true as const, values: [...new Set(profile.slots)] }
              : { supported: false as const }
          })()
        : effective.reasoningEffort
    return {
      id: model,
      ...(effective.displayName !== undefined ? { name: effective.displayName } : {}),
      ...(effective.contextWindow !== undefined ? { contextWindow: effective.contextWindow } : {}),
      ...(effective.maxInputTokens !== undefined
        ? { maxInputTokens: effective.maxInputTokens }
        : {}),
      ...(effective.maxOutputTokens !== undefined
        ? { maxOutputTokens: effective.maxOutputTokens }
        : {}),
      ...(effective.supportsImageInput !== undefined
        ? { supportsImageInput: effective.supportsImageInput }
        : {}),
      ...(synced?.supportsTools !== undefined ? { supportsTools: synced.supportsTools } : {}),
      ...(synced?.supportsReasoning !== undefined
        ? { supportsReasoning: synced.supportsReasoning }
        : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {})
    }
  }

  return input.providers
    .filter(
      (provider) =>
        (!isClaudeSubscriptionProvider(provider.type) ||
          input.includeAllClaudeSubscriptions === true ||
          provider.id === selectedClaudeProvider?.id) &&
        (!providerValidationFailed(provider) ||
          provider.lastValidationFailure?.target !== undefined)
    )
    .flatMap((provider) => {
      const entry = (model: string, metadata?: CatalogModel): ConfiguredModelInventoryEntry =>
        Object.freeze({
          key: configuredModelKey(provider.id, model),
          providerId: provider.id,
          providerName: provider.name,
          providerType: provider.type,
          ...(provider.vendorId ? { vendorId: provider.vendorId } : {}),
          ...(provider.localPresetId ? { localPresetId: provider.localPresetId } : {}),
          model,
          label:
            provider.type === TEAM_PROVIDER_TYPE
              ? teamModelLabel(model)
              : (provider.manualModels?.find(({ id }) => id === model)?.displayName ??
                provider.localModels?.find(({ id }) => id === model)?.displayName ??
                (provider.localModels ? metadata?.name : undefined) ??
                (provider.localPresetId && model
                  ? `${provider.name} · ${model}`
                  : model || provider.name)),
          metadata,
          supportsImageInput: supportsImageInput(provider, model, metadata),
          ...(provider.modelStreaming?.[model] === false ? { streaming: false } : {})
        })

      if (provider.type === 'official' && provider.vendorId) {
        return resolveOfficialModelCatalog(provider)
          .filter(isCatalogModelAvailable)
          .map((metadata) => entry(metadata.id, metadata))
      }
      // Team providers and saved local model lists with zero entries expose no selectable models.
      const models =
        provider.type === TEAM_PROVIDER_TYPE ||
        provider.localModels !== undefined ||
        provider.models.length > 0
          ? provider.models
          : [provider.model ?? '']
      return models.map((model) => entry(model, localModelMetadata(provider, model)))
    })
}

export const buildConfiguredModelCatalog = (
  input: Readonly<{
    providers: readonly ProviderView[]
    activeProviderId?: string
    claudeSubscriptionProviderId?: ClaudeSubscriptionProviderId
    includeAllClaudeSubscriptions?: boolean
    frameworkId: AgentFrameworkId
    frameworkEndpoints: readonly ModelProtocol[]
  }>
): readonly ConfiguredModelCatalogEntry[] => {
  return buildConfiguredModelInventory(input).flatMap((entry) => {
    const provider = input.providers.find((candidate) => candidate.id === entry.providerId)!
    const model = entry.model
    const apiEndpoints = configuredModelApiEndpoints(provider, entry.metadata, model)
    const usesCompatibilityTransport = requiresChatCompletionsBridge(
      { apiEndpoints },
      { id: input.frameworkId, supportedApiTypes: input.frameworkEndpoints }
    )
    const frameworkCompatible = isProviderUsableByFramework(
      { apiEndpoints, type: provider.type, codexHarnessAvailable: provider.codexHarnessAvailable },
      { id: input.frameworkId, supportedApiTypes: input.frameworkEndpoints }
    )
    // The probe records its target against the provider's own best route when the framework cannot
    // drive it (framework-agnostic probe), so the catalog must match validation records on the same
    // endpoint — otherwise a verified entry still looks unvalidated and gets filtered out.
    const validationEndpoint = preferredEndpoint(
      apiEndpoints,
      provider.type === 'xai-subscription'
        ? (['responses'] as const)
        : input.frameworkId === 'codex' || usesCompatibilityTransport || !frameworkCompatible
          ? DEFAULT_ENDPOINT_ORDER
          : input.frameworkEndpoints
    )
    if (
      providerValidationFailed(provider, {
        model,
        endpoint: validationEndpoint,
        ...providerValidationRoute({ ...provider, apiEndpoints }, input.frameworkId)
      })
    )
      return []
    const bridgeSupported = input.frameworkId !== 'codex' || isModelBridgeSupported(provider, model)
    const streamingSupported = isModelStreamingCompatible(input.frameworkId, entry.streaming)
    return [
      Object.freeze({
        ...entry,
        selectable: frameworkCompatible && bridgeSupported && streamingSupported,
        ...(!frameworkCompatible
          ? { unavailableReason: 'framework-incompatible' as const }
          : !bridgeSupported
            ? { unavailableReason: 'model-bridge-unsupported' as const }
            : !streamingSupported
              ? { unavailableReason: 'streaming-unsupported' as const }
              : {})
      })
    ]
  })
}

// Resolves the effective model for an active provider against the active framework's catalog.
// Matches provider-runtime-projection: stale pinned models return undefined instead of silently
// falling back, and Team providers without a saved or requested default pick the first model
// compatible with the active framework rather than any non-empty-protocol model.
export const resolveEffectiveCatalogModel = (
  provider: ProviderView | undefined,
  requestedModel: string | undefined,
  catalog: readonly ConfiguredModelCatalogEntry[]
): string | undefined => {
  if (!provider) return undefined
  const availableModels = provider.models ?? []
  const pinned = requestedModel ?? provider.model
  if (
    (provider.modelCatalog && pinned && !availableModels.includes(pinned)) ||
    (provider.type === 'custom' && provider.localModels?.length === 0) ||
    (provider.type === TEAM_PROVIDER_TYPE && availableModels.length === 0)
  ) {
    return undefined
  }
  if (requestedModel && availableModels.length > 0 && !availableModels.includes(requestedModel)) {
    return undefined
  }
  if (provider.type === TEAM_PROVIDER_TYPE) {
    if (requestedModel) return requestedModel
    if (provider.model) {
      return availableModels.includes(provider.model) ? provider.model : undefined
    }
    return catalog.find(
      (entry) => entry.providerId === provider.id && entry.selectable && entry.model
    )?.model
  }
  return resolveProviderEffectiveModel(provider, requestedModel)
}
