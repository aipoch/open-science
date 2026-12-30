export { OFFICIAL_VENDORS } from './providers/data'
export {
  isOfficialVendorId,
  getOfficialVendor,
  getOfficialModel,
  resolveVendorBaseUrl,
  resolveVendorChatCompletionsBaseUrl,
  resolveVendorResponsesBaseUrl,
  resolveVendorApiKeyUrl,
  resolveVendorModelsUrl,
  resolveVendorApiEndpoints,
  usesVendorMessagesApiKeyHeader,
  isVendorModelMultimodal,
  resolveVendorModelApiEndpoints
} from './providers/lookup'
export type {
  OfficialVendorId,
  VendorRegion,
  OfficialModel,
  OfficialVendor,
  ImageGenerationProviderDefinition
} from './providers/types'
export { PROMPT_CACHE_PLACEMENTS, type PromptCachePlacement } from './providers/types'
export { resolvePromptCachePlacement } from './providers/prompt-cache'
export { getVendorModelReasoningCapability } from './providers/lookup'
export {
  cloudflareGatewayAcceptsModel,
  cloudflareGatewayBase,
  cloudflareGatewayProtocol,
  foundryGatewayBase,
  parseCloudflareGateway,
  parseFoundryLocation,
  validCloudflareAccountId,
  validCloudflareGatewayId,
  type CloudflareGateway
} from './protocols/gateway-endpoints'
export {
  CLOUDFLARE_GATEWAY_MODELS,
  DEFAULT_CLOUDFLARE_GATEWAY,
  configuredProviderConnectionKind,
  configuredProviderModelError,
  configuredProviderPresetModels,
  configuredProviderProtocol,
  inferManualProviderProtocol,
  modelAfterManualProtocolChange,
  recoverConfiguredProviderModels,
  resolveConfiguredProviderCatalog,
  resolveConfiguredProviderConnection,
  sameConfiguredProviderConnection,
  sameProviderCredentialScope,
  selectConfiguredModelId,
  supportsConfiguredProviderModelList,
  type ConfiguredProviderConnectionInput,
  type ResolvedConfiguredProviderConnection,
  manualProviderDefaultContextWindow,
  manualProviderDefinition,
  manualProviderPresetModels,
  publishedManualProviderContextWindow,
  resolveManualProviderConnection,
  sameManualProviderCredentialScope,
  type ManualProviderConnection
} from './providers/manual-connections'
export {
  LOCAL_MODEL_PRESETS,
  hasLocalModelOverrides,
  isLocalProviderPresetId,
  mergeLocalCatalogModels,
  normalizeLocalModelReasoningOverrides,
  resolveLocalModelCapabilities,
  resolveLocalModelCatalogOptions,
  resolveLocalModelDiscoveryUrl,
  selectSyncedLocalModel,
  type LocalModelOverride,
  type LocalModelPreset,
  type LocalProviderPresetId,
  type ResolvedLocalModelCapabilities
} from './providers/local-connection'
export { resolveProviderProbePolicy } from './providers/probe-policy'
export type {
  ModelProtocol,
  ModelReasoningEffort,
  ResolvedReasoningEffort,
  CustomReasoningEffortTransport,
  ReasoningCapability
} from './protocols/types'

export type {
  ClassificationAdapter,
  ClassificationModelDefinition
} from './providers/classification'
export {
  getProviderDefinition,
  getProviderModels,
  resolveProviderImageBaseUrl
} from './providers/definitions'
export type { ProviderDefinition } from './providers/definitions'
export type { ModelCapability, ModelIdentity, ModelDefinition } from './models/types'

export { resolveVendorModelCatalog } from './providers/lookup'
export type {
  CatalogModel,
  CatalogSnapshot,
  CatalogStatus,
  CatalogErrorCode,
  CatalogRequestOptions
} from './protocols/catalog'
