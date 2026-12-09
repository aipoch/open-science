import { resolveOfficialModelCatalog } from './provider-model-catalog'
import type { CatalogSnapshot } from '@aipoch/providers'
import {
  resolveVendorModelReasoningEffort,
  reasoningProfileFromCapability,
  resolveReasoningEffortProfile,
  type ReasoningEffortPresetSetting,
  type ReasoningEffortProfile
} from './reasoning-effort'
import {
  resolveLocalModelCapabilities,
  type ModelProtocol,
  type ModelReasoningEffort,
  type OfficialVendorId
} from '@aipoch/providers'

import {
  isClaudeSubscriptionProvider,
  isCodexSubscriptionProvider,
  type ProviderType
} from './settings'
import { TEAM_PROVIDER_TYPE, readTeamModelCapabilities, type TeamModelCapabilities } from './team'
import type { LocalProviderModel } from './local-provider-preset'
import type { ProviderModel } from './configured-provider-model'

export type ProviderReasoningEffortSource = {
  type: ProviderType
  vendorId?: OfficialVendorId
  model?: string
  models?: readonly string[]
  region?: string
  modelCatalog?: CatalogSnapshot
  reasoningEffortPreset?: ReasoningEffortPresetSetting
  localModels?: readonly LocalProviderModel[]
  manualModels?: readonly ProviderModel[]
  modelProtocols?: Readonly<Record<string, readonly ModelProtocol[]>>
  modelCapabilities?: Readonly<Record<string, TeamModelCapabilities>>
  modelReasoningEfforts?: Readonly<Record<string, readonly ModelReasoningEffort[]>>
}

// Resolves the effective selection with the same rules in main and renderer. Subscription runtimes
// keep an omitted selection unknown because the account/CLI owns its default model. A saved Claude
// override remains explicit; other providers fall back through their saved default and catalog.
export const resolveProviderEffectiveModel = (
  provider: ProviderReasoningEffortSource | undefined,
  requestedModel: string | undefined
): string | undefined => {
  if (!provider) return undefined
  if (provider.type === 'custom' && provider.localModels?.length === 0) return undefined

  const availableModels = provider.models ?? []
  if (
    (provider.type === TEAM_PROVIDER_TYPE ||
      (provider.type === 'official' && provider.modelCatalog)) &&
    availableModels.length === 0
  ) {
    return undefined
  }
  if (
    requestedModel &&
    (availableModels.length === 0 || availableModels.includes(requestedModel))
  ) {
    return requestedModel
  }
  if (isCodexSubscriptionProvider(provider.type)) return undefined
  if (
    provider.model &&
    (availableModels.length === 0 || availableModels.includes(provider.model))
  ) {
    return provider.model
  }
  if (isClaudeSubscriptionProvider(provider.type)) return undefined
  if (provider.type === TEAM_PROVIDER_TYPE)
    return availableModels.find((model) => provider.modelProtocols?.[model]?.length !== 0)

  return availableModels[0] ?? provider.model
}

// Keeps a safe runtime fallback for malformed persisted data while making a newly-added ProviderType
// fail type checking until its effort-profile behavior is explicitly defined below.
const unsupportedProviderType = (providerType: never): ReasoningEffortProfile => {
  void providerType
  return { supported: false }
}

// Resolves the static effort capability shared by settings execution and renderer controls. The
// selected model owns the visible vocabulary; subscriptions alias their vendor catalogs only after
// a model is pinned, while an account/CLI-owned default stays unknown.
export const resolveProviderReasoningEffortProfile = (
  provider: ProviderReasoningEffortSource | undefined,
  model: string | undefined
): ReasoningEffortProfile => {
  // The settings control stays useful before a provider is configured, matching the custom-model
  // compatibility default. Main-side execution still returns `default` before calling this resolver
  // when no active provider exists.
  if (!provider) return resolveReasoningEffortProfile(undefined)

  const providerType = provider.type

  switch (providerType) {
    case 'official': {
      if (provider.manualModels)
        return resolveReasoningEffortProfile(
          provider.manualModels.find(({ id }) => id === model)?.reasoningEffortPreset ??
            'unsupported'
        )
      const capability = resolveOfficialModelCatalog(provider).find(
        (entry) => entry.id === model
      )?.reasoningEffort
      if (capability) return reasoningProfileFromCapability(capability)
      return provider.vendorId
        ? resolveVendorModelReasoningEffort(provider.vendorId, model)
        : { supported: false }
    }
    case 'codex-shared':
    case 'codex-isolated':
      return model ? resolveVendorModelReasoningEffort('openai', model) : { supported: false }
    case 'claude-shared':
    case 'claude-isolated':
      return model ? resolveVendorModelReasoningEffort('anthropic', model) : { supported: false }
    case 'codebuddy-subscription':
      return model && provider.modelReasoningEfforts?.[model]
        ? reasoningProfileFromCapability({
            supported: true,
            values: provider.modelReasoningEfforts[model]
          })
        : { supported: false }
    case 'xai-subscription':
      return resolveVendorModelReasoningEffort('xai', model)
    case TEAM_PROVIDER_TYPE: {
      const capabilities = readTeamModelCapabilities(
        model ? provider.modelCapabilities?.[model] : undefined
      )
      return reasoningProfileFromCapability({
        supported: true,
        values:
          capabilities?.reasoningValues ?? (capabilities?.reasoningToggle ? ['none', 'high'] : [])
      })
    }
    case 'custom': {
      if (provider.localModels) {
        const localModel = provider.localModels.find(({ id }) => id === model)
        const synced = provider.modelCatalog?.models.find(({ id }) => id === model)
        const effective = resolveLocalModelCapabilities(localModel, synced)
        if (effective.reasoningEffortPreset !== undefined) {
          return resolveReasoningEffortProfile(effective.reasoningEffortPreset)
        }
        if (effective.reasoningEffort) {
          return reasoningProfileFromCapability(effective.reasoningEffort, { exact: true })
        }
        return { supported: false }
      }
      return resolveReasoningEffortProfile(provider.reasoningEffortPreset)
    }
  }

  return unsupportedProviderType(providerType)
}
