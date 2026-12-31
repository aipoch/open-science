import {
  localSpeechLanguageSchema,
  speechBindingSchema,
  speechServiceRecordSchema
} from '../../shared/speech-model-settings'
import { TEAM_PROVIDER_TYPE } from '../../shared/team'
import { decodeProviderModels } from '../../shared/configured-provider-model'
import { decodeLocalProviderModels } from '../../shared/local-provider-preset'
import { codeBuddySiteForId } from '../../shared/codebuddy-subscription'
import { z } from 'zod'
import {
  imageServiceSchema,
  imageServiceMatchesProvider,
  imageModelBindingSchema
} from '../../shared/image-model-service-policy'
import {
  decodeModelCatalog,
  decodeModelCatalogStatus,
  decodeCatalogParameters
} from '../../shared/provider-model-catalog-codec'
import {
  isAgentFrameworkId,
  AGENT_MODEL_ROUTE_VALUES,
  type AgentModelRoute
} from '../../shared/agent-framework-id'
import {
  decodeStoredModelProtocol,
  encodeStoredModelProtocol
} from '../../shared/model-protocol-storage'
import { normalizeLoopbackOAuthRedirectUri } from '@aipoch/connector-mcp-client/oauth-redirect'
import { createLogger } from '@aipoch/diagnostics/node'
import { isCustomConnectorName, toCustomConnectorName } from '../../shared/custom-connector'
import type { PackageMirror } from '../../shared/mirror'
import {
  type ModelProtocol,
  type ModelReasoningEffort,
  configuredProviderConnectionKind,
  isLocalProviderPresetId,
  isOfficialVendorId,
  normalizeLocalModelReasoningOverrides,
  resolveLocalModelCatalogOptions,
  recoverConfiguredProviderModels,
  resolveConfiguredProviderConnection,
  selectConfiguredModelId,
  supportsConfiguredProviderModelList
} from '@aipoch/providers'
import type { TeamModelCapabilities } from '../../shared/team'
import {
  isCustomReasoningEffortTransport,
  isReasoningEffortPresetSetting
} from '../../shared/reasoning-effort'

import type {
  ClaudeInfo,
  ProviderType,
  ProviderValidationFailure,
  ProviderValidationTarget,
  ValidationCategory
} from '../../shared/settings'
import {
  isCodexSubscriptionProvider,
  providerValidationTargetMatches
} from '../../shared/settings-runtime'
import { isRecord } from '../value-guards'
import { PROVIDER_RESOURCE_LIMITS } from './provider-resource-limits'
import { isPositiveWholeTokenLimit } from './provider-token-limits'
import { characterCount } from './settings-resource-limits'
import type {
  StoredCodexInfo,
  StoredComputeGrant,
  StoredConnectors,
  StoredCustomMcpServer,
  StoredProvider,
  StoredImageService,
  StoredSettings
} from './types'

const log = createLogger('settings.repository')

const PROVIDER_TYPES = new Set<ProviderType>([
  'custom',
  'claude-shared',
  'claude-isolated',
  'official',
  'codex-shared',
  'codex-isolated',
  'codebuddy-subscription',
  'xai-subscription',
  TEAM_PROVIDER_TYPE
])

const VALIDATION_CATEGORIES = new Set<ValidationCategory>([
  'ok',
  'network',
  'auth',
  'model-not-found',
  'bad-url',
  'timeout',
  'incompatible',
  'server-error',
  'unknown'
])

const CUSTOM_MCP_TRANSPORTS = new Set<StoredCustomMcpServer['transport']>([
  'stdio',
  'streamable_http',
  'sse'
])

// Treat only plain JSON objects as records before rebuilding durable values.
const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

const asNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []

const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined

// Drop non-string values so environment and header maps cannot retain untrusted shapes.
const asStringRecord = (value: unknown): Record<string, string> | undefined => {
  if (!isRecord(value)) return undefined
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string'
  )
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

// Rebuild runtime metadata from allowed fields only.
export const sanitizeClaudeInfo = (value: unknown): ClaudeInfo | undefined => {
  if (!isRecord(value)) return undefined
  const info: ClaudeInfo = {}
  const resolvedPath = asString(value.resolvedPath)
  const version = asString(value.version)
  if (resolvedPath) info.resolvedPath = resolvedPath
  if (version) info.version = version
  return Object.keys(info).length > 0 ? info : undefined
}

// Rebuild runtime metadata from allowed fields only.
export const sanitizeCodexInfo = (value: unknown): StoredCodexInfo | undefined => {
  if (!isRecord(value)) return undefined
  const info: StoredCodexInfo = {}
  const resolvedPath = asString(value.resolvedPath)
  const version = asString(value.version)
  const nativePath = asString(value.nativePath)
  const nativeVersion = asString(value.nativeVersion)
  if (resolvedPath) info.resolvedPath = resolvedPath
  if (version) info.version = version
  if (nativePath) info.nativePath = nativePath
  if (nativeVersion) info.nativeVersion = nativeVersion
  return Object.keys(info).length > 0 ? info : undefined
}

// A recorded failure is valid only with a timestamp and known category.
const sanitizeValidationFailure = (value: unknown): ProviderValidationFailure | undefined => {
  if (!isRecord(value)) return undefined
  const at = asNumber(value.at)
  const category = asString(value.category) as ValidationCategory | undefined
  if (at === undefined || !category || !VALIDATION_CATEGORIES.has(category)) return undefined
  const failure: ProviderValidationFailure = { at, category }
  const status = asNumber(value.status)
  const message = asString(value.message)
  if (status !== undefined) failure.status = status
  if (message) failure.message = message
  const target = sanitizeValidationTarget(value.target)
  if (target) failure.target = target
  if (target && category === 'model-not-found' && Array.isArray(value.targets)) {
    const targets = [
      target,
      ...value.targets
        .map(sanitizeValidationTarget)
        .filter((item): item is ProviderValidationTarget => item !== undefined)
    ].filter(
      (candidate, index, all) =>
        all.findIndex((other) => providerValidationTargetMatches(candidate, other)) === index
    )
    if (targets.length > 1) failure.targets = targets
  }
  return failure
}

const sanitizeValidationTarget = (value: unknown): ProviderValidationTarget | undefined => {
  if (!isRecord(value)) return undefined
  const model = asString(value.model)
  const endpoint = decodeStoredModelProtocol(value.endpoint)
  if (!model && !endpoint) return undefined
  const scoped = value.frameworkId !== undefined || value.route !== undefined
  if (
    scoped &&
    (!isAgentFrameworkId(value.frameworkId) ||
      !AGENT_MODEL_ROUTE_VALUES.includes(value.route as AgentModelRoute))
  )
    return undefined
  return {
    ...(model ? { model } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(scoped
      ? {
          frameworkId: value.frameworkId as import('../../shared/settings').AgentFrameworkId,
          route: value.route as AgentModelRoute
        }
      : {})
  }
}

// Rebuild one provider from known fields and durable credential references only.
export const sanitizeProvider = (value: unknown): StoredProvider | undefined => {
  if (!isRecord(value)) return undefined
  const id = asString(value.id)
  const type = asString(value.type) as ProviderType | undefined
  const name = asString(value.name)
  if (
    !id ||
    !type ||
    name === undefined ||
    characterCount(id) > PROVIDER_RESOURCE_LIMITS.idCharacters ||
    characterCount(name) > PROVIDER_RESOURCE_LIMITS.nameCharacters
  )
    return undefined
  if (type === 'codebuddy-subscription' && !codeBuddySiteForId(id)) return undefined
  if (!PROVIDER_TYPES.has(type)) {
    log.warn('dropping stored provider with unknown type', { id, type })
    return undefined
  }
  // Official providers require a known catalog owner and cannot run without one.
  const vendorId = isOfficialVendorId(value.vendorId) ? value.vendorId : undefined
  if (type === 'official' && !vendorId) return undefined

  const provider: StoredProvider = { id, type, name }
  if (
    typeof value.configRevision === 'number' &&
    Number.isSafeInteger(value.configRevision) &&
    value.configRevision >= 0
  )
    provider.configRevision = value.configRevision
  const baseUrl = asString(value.baseUrl)
  const teamServerUrl = asString(value.teamServerUrl)
  const teamCatalogToken = asString(value.teamCatalogToken)
  const model = asString(value.model)
  if (type === 'official' && vendorId && configuredProviderConnectionKind(vendorId)) {
    const connection = resolveConfiguredProviderConnection(vendorId, value)
    if (!connection) return undefined

    const manualModels = supportsConfiguredProviderModelList(vendorId)
      ? decodeProviderModels(value.manualModels)
      : undefined
    const modelId = model?.trim()
    const recovered = recoverConfiguredProviderModels(
      vendorId,
      connection,
      modelId && characterCount(modelId) <= PROVIDER_RESOURCE_LIMITS.modelIdCharacters
        ? modelId
        : undefined,
      manualModels
    )
    if (!recovered || characterCount(recovered.model) > PROVIDER_RESOURCE_LIMITS.modelIdCharacters)
      return undefined
    if (connection.cloudflare) provider.cloudflare = connection.cloudflare
    if (connection.manualConnection) provider.manualConnection = connection.manualConnection
    Object.assign(provider, recovered)
  }
  const positiveWholeNumber = (candidate: unknown): number | undefined => {
    const number = asNumber(candidate)
    return isPositiveWholeTokenLimit(number) ? number : undefined
  }
  const contextWindow = positiveWholeNumber(value.contextWindow)
  const maxInputTokens = positiveWholeNumber(value.maxInputTokens)
  const maxOutputTokens = positiveWholeNumber(value.maxOutputTokens)
  const supportsImageInput = asBoolean(value.supportsImageInput)
  const reasoningEffortPreset = isReasoningEffortPresetSetting(value.reasoningEffortPreset)
    ? value.reasoningEffortPreset
    : undefined
  const reasoningEffortTransport = isCustomReasoningEffortTransport(value.reasoningEffortTransport)
    ? value.reasoningEffortTransport
    : undefined
  const region = asString(value.region)
  const keyRef = asString(value.keyRef)
  const keyMask = asString(value.keyMask)
  const accountEmail = asString(value.accountEmail)
  const lastValidatedAt = asNumber(value.lastValidatedAt)
  const lastValidatedTarget = sanitizeValidationTarget(value.lastValidatedTarget)
  const lastValidationFailure = sanitizeValidationFailure(value.lastValidationFailure)
  const expiresAt = asNumber(value.expiresAt)
  const disconnectedAt = asNumber(value.disconnectedAt)
  const codexAuthMode = asString(value.codexAuthMode)
  const codexTransport = asString(value.codexTransport)
  const codexAutoUseHttps = asBoolean(value.codexAutoUseHttps)
  // Keep only non-empty model ids from persisted discovery results.
  let fetchedModels: string[] | undefined
  if (Array.isArray(value.fetchedModels)) {
    fetchedModels = []
    for (const entry of value.fetchedModels) {
      if (
        typeof entry !== 'string' ||
        entry === '' ||
        characterCount(entry) > PROVIDER_RESOURCE_LIMITS.modelIdCharacters
      )
        continue
      fetchedModels.push(entry)
      if (fetchedModels.length >= PROVIDER_RESOURCE_LIMITS.fetchedModels) break
    }
  }

  let modelReasoningEfforts: Record<string, ModelReasoningEffort[]> | undefined
  if (isRecord(value.modelReasoningEfforts)) {
    const allowed = new Set<ModelReasoningEffort>([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra'
    ])
    const entries: Array<[string, ModelReasoningEffort[]]> = []
    for (const [modelId, rawEfforts] of Object.entries(value.modelReasoningEfforts)) {
      if (
        !modelId ||
        characterCount(modelId) > PROVIDER_RESOURCE_LIMITS.modelIdCharacters ||
        !Array.isArray(rawEfforts)
      )
        continue
      const efforts = [
        ...new Set(
          rawEfforts.filter(
            (entry): entry is ModelReasoningEffort =>
              typeof entry === 'string' && allowed.has(entry as ModelReasoningEffort)
          )
        )
      ]
      if (efforts.length > 0) entries.push([modelId, efforts])
      if (entries.length >= PROVIDER_RESOURCE_LIMITS.fetchedModels) break
    }
    if (entries.length > 0) modelReasoningEfforts = Object.fromEntries(entries)
  }

  // Per-model protocol declarations for app-managed heterogeneous catalogs (Team). Only known
  // protocol ids and bounded keys/values are retained.
  let modelProtocols: Record<string, ModelProtocol[]> | undefined
  if (isRecord(value.modelProtocols)) {
    const entries: Array<[string, ModelProtocol[]]> = []
    for (const [modelId, rawProtocols] of Object.entries(value.modelProtocols)) {
      if (
        !modelId ||
        characterCount(modelId) > PROVIDER_RESOURCE_LIMITS.modelIdCharacters ||
        !Array.isArray(rawProtocols)
      )
        continue
      const protocols = [
        ...new Set(
          rawProtocols
            .map(decodeStoredModelProtocol)
            .filter((entry): entry is ModelProtocol => entry !== undefined)
        )
      ]
      if (protocols.length > 0 || type === TEAM_PROVIDER_TYPE) entries.push([modelId, protocols])
      if (entries.length >= PROVIDER_RESOURCE_LIMITS.fetchedModels) break
    }
    if (entries.length > 0) modelProtocols = Object.fromEntries(entries)
  }

  let modelStreaming: Record<string, boolean> | undefined
  if (isRecord(value.modelStreaming)) {
    const entries: Array<[string, boolean]> = []
    for (const [modelId, rawStreaming] of Object.entries(value.modelStreaming)) {
      if (
        !modelId ||
        characterCount(modelId) > PROVIDER_RESOURCE_LIMITS.modelIdCharacters ||
        typeof rawStreaming !== 'boolean'
      )
        continue
      entries.push([modelId, rawStreaming])
      if (entries.length >= PROVIDER_RESOURCE_LIMITS.fetchedModels) break
    }
    if (entries.length > 0) modelStreaming = Object.fromEntries(entries)
  }

  // Raw per-model capability documents are stored alongside the model catalog and narrowed by
  // readTeamModelCapabilities at consumption time. Key/value bounds prevent wildly malformed files.
  let modelCapabilities: Record<string, TeamModelCapabilities> | undefined
  if (isRecord(value.modelCapabilities)) {
    const entries: Array<[string, TeamModelCapabilities]> = []
    for (const [modelId, rawCapabilities] of Object.entries(value.modelCapabilities)) {
      if (
        !modelId ||
        characterCount(modelId) > PROVIDER_RESOURCE_LIMITS.modelIdCharacters ||
        !isRecord(rawCapabilities)
      )
        continue
      entries.push([modelId, rawCapabilities])
      if (entries.length >= PROVIDER_RESOURCE_LIMITS.fetchedModels) break
    }
    if (entries.length > 0) modelCapabilities = Object.fromEntries(entries)
  }

  // Migrate the removed scalar apiType to the explicit endpoint array.
  const rawEndpoints = Array.isArray(value.apiEndpoints) ? value.apiEndpoints : []
  const knownEndpoints = rawEndpoints
    .map(decodeStoredModelProtocol)
    .filter((entry): entry is ModelProtocol => entry !== undefined)
  const legacyApiType = decodeStoredModelProtocol(value.apiType)
  const apiEndpoints: ModelProtocol[] =
    knownEndpoints.length > 0
      ? [...new Set(knownEndpoints)]
      : value.apiType === 'both'
        ? ['messages', 'chat-completions']
        : legacyApiType
          ? [legacyApiType]
          : []

  if (baseUrl && characterCount(baseUrl) <= PROVIDER_RESOURCE_LIMITS.baseUrlCharacters)
    provider.baseUrl = baseUrl
  if (
    teamServerUrl &&
    characterCount(teamServerUrl) <= PROVIDER_RESOURCE_LIMITS.baseUrlCharacters &&
    type === TEAM_PROVIDER_TYPE
  )
    provider.teamServerUrl = teamServerUrl
  if (teamCatalogToken && teamCatalogToken.length <= 128 && type === TEAM_PROVIDER_TYPE)
    provider.teamCatalogToken = teamCatalogToken
  if (
    !provider.model &&
    model &&
    characterCount(model) <= PROVIDER_RESOURCE_LIMITS.modelIdCharacters
  )
    provider.model = model
  const localPresetId =
    type === 'custom' && isLocalProviderPresetId(value.localPresetId)
      ? value.localPresetId
      : undefined
  const modelCatalog = decodeModelCatalog(
    value.modelCatalog,
    resolveLocalModelCatalogOptions(localPresetId)?.allowEmpty
  )
  if (type === 'custom') {
    if (localPresetId) provider.localPresetId = localPresetId
    // Only a synchronized local preset can explicitly have no models.
    const models = decodeLocalProviderModels(
      value.localModels,
      Boolean(localPresetId && modelCatalog?.models.length === 0)
    )
    if (models) {
      provider.localModels = localPresetId
        ? normalizeLocalModelReasoningOverrides(localPresetId, models, modelCatalog !== undefined)
        : models
      provider.model = selectConfiguredModelId(
        provider.model,
        models.map(({ id }) => id)
      )
    }
    if (maxInputTokens !== undefined) provider.maxInputTokens = maxInputTokens
    if (maxOutputTokens !== undefined) provider.maxOutputTokens = maxOutputTokens
  }
  if (
    contextWindow !== undefined &&
    !provider.manualModels &&
    (type === 'custom' ||
      ((provider.cloudflare || provider.manualConnection) && provider.model === model?.trim()))
  )
    provider.contextWindow = contextWindow
  if (supportsImageInput !== undefined) provider.supportsImageInput = supportsImageInput
  if (reasoningEffortPreset !== undefined && type === 'custom') {
    provider.reasoningEffortPreset = reasoningEffortPreset
  }
  if (reasoningEffortTransport !== undefined && type === 'custom') {
    provider.reasoningEffortTransport = reasoningEffortTransport
  }
  if (apiEndpoints.length > 0 || (type === TEAM_PROVIDER_TYPE && Array.isArray(value.apiEndpoints)))
    provider.apiEndpoints = apiEndpoints
  if (modelProtocols) provider.modelProtocols = modelProtocols
  if (modelCapabilities) provider.modelCapabilities = modelCapabilities
  if (modelReasoningEfforts) provider.modelReasoningEfforts = modelReasoningEfforts
  if (modelStreaming) provider.modelStreaming = modelStreaming
  if (vendorId) provider.vendorId = vendorId
  if (region) provider.region = region
  if (fetchedModels && fetchedModels.length > 0) provider.fetchedModels = fetchedModels
  const modelCatalogStatus = decodeModelCatalogStatus(value.modelCatalogStatus)
  const catalogParameters = decodeCatalogParameters(value.catalogParameters)
  // Keep absent catalog fields absent so repeated saves do not appear to change the provider.
  if (modelCatalog !== undefined) provider.modelCatalog = modelCatalog
  if (modelCatalogStatus !== undefined) provider.modelCatalogStatus = modelCatalogStatus
  if (catalogParameters !== undefined) provider.catalogParameters = catalogParameters
  if (type === 'codebuddy-subscription' && value.codeBuddyAuthMode === 'shared')
    provider.codeBuddyAuthMode = 'shared'
  if (keyRef) provider.keyRef = keyRef
  if (keyMask) provider.keyMask = keyMask
  if (accountEmail && type === 'xai-subscription') provider.accountEmail = accountEmail
  if (
    lastValidatedAt !== undefined &&
    (value.lastValidatedTarget === undefined || lastValidatedTarget)
  )
    provider.lastValidatedAt = lastValidatedAt
  if (lastValidatedTarget) provider.lastValidatedTarget = lastValidatedTarget
  if (lastValidationFailure) provider.lastValidationFailure = lastValidationFailure
  if (expiresAt !== undefined) provider.expiresAt = expiresAt
  if (
    disconnectedAt !== undefined &&
    (type === 'claude-shared' || provider.codeBuddyAuthMode === 'shared')
  ) {
    provider.disconnectedAt = disconnectedAt
  }
  if (
    isCodexSubscriptionProvider(type) &&
    (codexAuthMode === 'imported' || codexAuthMode === 'isolated')
  ) {
    provider.codexAuthMode = codexAuthMode
  }
  if (
    isCodexSubscriptionProvider(type) &&
    (codexTransport === 'auto' || codexTransport === 'https' || codexTransport === 'websocket')
  ) {
    provider.codexTransport = codexTransport
  }
  if (isCodexSubscriptionProvider(type) && codexAutoUseHttps !== undefined) {
    provider.codexAutoUseHttps = codexAutoUseHttps
  }
  return provider
}

// Rebuild one custom MCP server, enforcing the transport-specific command/url requirement.
export const sanitizeCustomMcpServer = (value: unknown): StoredCustomMcpServer | undefined => {
  if (!isRecord(value)) return undefined
  const id = asString(value.id)
  const storedName = asString(value.name)
  const storedDisplayName = asString(value.displayName)
  const legacySlug = asString(value.slug)
  const name = storedDisplayName
    ? storedName
    : legacySlug && isCustomConnectorName(legacySlug)
      ? legacySlug
      : storedName
        ? toCustomConnectorName(storedName)
        : undefined
  const displayName = storedDisplayName ?? storedName
  const transport = asString(value.transport) as StoredCustomMcpServer['transport'] | undefined
  const enabled = asBoolean(value.enabled)
  if (
    !id ||
    !name ||
    !displayName ||
    !isCustomConnectorName(name) ||
    !transport ||
    !CUSTOM_MCP_TRANSPORTS.has(transport) ||
    enabled === undefined
  ) {
    return undefined
  }
  const command = asString(value.command)
  const url = asString(value.url)
  if (transport === 'stdio' && !command) return undefined
  if ((transport === 'streamable_http' || transport === 'sse') && !url) return undefined

  const server: StoredCustomMcpServer = { id, name, displayName, transport, enabled }
  if (command) server.command = command
  const args = asStringArray(value.args)
  if (args.length) server.args = args
  const env = asStringRecord(value.env)
  if (env) server.env = env
  const envRefs = asStringRecord(value.envRefs)
  if (envRefs) server.envRefs = envRefs
  if (url) server.url = url
  const headers = asStringRecord(value.headers)
  if (headers) server.headers = headers
  const headerRefs = asStringRecord(value.headerRefs)
  if (headerRefs) server.headerRefs = headerRefs
  if (transport !== 'stdio' && isRecord(value.oauth)) {
    const oauth: NonNullable<StoredCustomMcpServer['oauth']> = {}
    const clientMetadataUrl = asString(value.oauth.clientMetadataUrl)
    const authorizationServerUrl = asString(value.oauth.authorizationServerUrl)
    const clientId = asString(value.oauth.clientId)
    const redirectUri = asString(value.oauth.redirectUri)
    const scopes = asStringArray(value.oauth.scopes)
      .map((scope) => scope.trim())
      .filter(Boolean)
    if (clientMetadataUrl) oauth.clientMetadataUrl = clientMetadataUrl
    if (authorizationServerUrl) oauth.authorizationServerUrl = authorizationServerUrl
    if (scopes.length) oauth.scopes = [...new Set(scopes)]
    if (clientId) oauth.clientId = clientId
    if (redirectUri) {
      try {
        oauth.redirectUri = normalizeLoopbackOAuthRedirectUri(redirectUri)
      } catch {
        // Ignore invalid persisted values at the settings trust boundary.
      }
    }
    server.oauth = oauth
  }
  const oauthRef = asString(value.oauthRef)
  const oauthClientSecretRef = asString(value.oauthClientSecretRef)
  const sharedOAuthReference =
    transport !== 'stdio' && oauthRef?.startsWith('credential:') ? oauthRef : undefined
  if (server.oauth || sharedOAuthReference) {
    delete server.headers
    delete server.headerRefs
    if (oauthRef) server.oauthRef = oauthRef
    if (server.oauth && oauthClientSecretRef) server.oauthClientSecretRef = oauthClientSecretRef
  }
  const trustedAt = asNumber(value.trustedAt)
  if (trustedAt !== undefined) server.trustedAt = trustedAt
  const description = asString(value.description)
  if (description) server.description = description
  return server
}

// Drop compute grants without all three identity fields.
export const sanitizeComputeGrant = (value: unknown): StoredComputeGrant | undefined => {
  if (!isRecord(value)) return undefined
  const projectId = asString(value.projectId)
  const operation = asString(value.operation)
  const providerId = asString(value.providerId)
  if (!projectId || !operation || !providerId) return undefined
  return { projectId, operation, providerId }
}

// Rebuild the connector policy block and its nested custom MCP records.
export const sanitizeConnectors = (value: unknown): StoredConnectors | undefined => {
  if (!isRecord(value)) return undefined
  const connectors: StoredConnectors = {
    enabledIds: asStringArray(value.enabledIds),
    autoAllowIds: asStringArray(value.autoAllowIds)
  }
  const contactEmail = asString(value.contactEmail)
  const ncbiApiKeyRef = asString(value.ncbiApiKeyRef)
  const openAlexApiKeyRef = asString(value.openAlexApiKeyRef)
  if (contactEmail) connectors.contactEmail = contactEmail
  if (ncbiApiKeyRef) connectors.ncbiApiKeyRef = ncbiApiKeyRef
  if (openAlexApiKeyRef) connectors.openAlexApiKeyRef = openAlexApiKeyRef
  const blockedToolIds = asStringArray(value.blockedToolIds)
  if (blockedToolIds.length) connectors.blockedToolIds = blockedToolIds
  const askToolIds = asStringArray(value.askToolIds)
  if (askToolIds.length) connectors.askToolIds = askToolIds
  const enabledConnectorIds = asStringArray(value.enabledConnectorIds)
  if (enabledConnectorIds.length) connectors.enabledConnectorIds = [...new Set(enabledConnectorIds)]
  const disabledConnectorIds = asStringArray(value.disabledConnectorIds)
  if (disabledConnectorIds.length) {
    connectors.disabledConnectorIds = [...new Set(disabledConnectorIds)]
  }
  const customMcpServers = Array.isArray(value.customMcpServers)
    ? value.customMcpServers
        .map(sanitizeCustomMcpServer)
        .filter((server): server is StoredCustomMcpServer => !!server)
    : []
  if (customMcpServers.length) {
    connectors.customMcpServers = customMcpServers
  }
  const pendingCustomServerDeletionIds = [
    ...new Set(asStringArray(value.pendingCustomServerDeletionIds).filter(Boolean))
  ]
  if (pendingCustomServerDeletionIds.length) {
    connectors.pendingCustomServerDeletionIds = pendingCustomServerDeletionIds
  }
  return connectors
}

// An absent or empty mirror means the public-host defaults remain active.
export const sanitizePackageMirror = (value: unknown): PackageMirror | undefined => {
  if (!isRecord(value)) return undefined
  const condaChannel = asString(value.condaChannel)
  const pypiIndex = asString(value.pypiIndex)
  const cranMirror = asString(value.cranMirror)
  const caBundle = asString(value.caBundle)
  const result: PackageMirror = {}
  if (condaChannel) result.condaChannel = condaChannel
  if (pypiIndex) result.pypiIndex = pypiIndex
  if (cranMirror) result.cranMirror = cranMirror
  if (caBundle) result.caBundle = caBundle
  return Object.keys(result).length > 0 ? result : undefined
}

/** Encode protocol-bearing fields without rewriting other provider data. */
export const encodeProviderProtocolsForStorage = (value: unknown): unknown => {
  if (!isRecord(value)) return value
  const endpoint = (raw: unknown): unknown => {
    const protocol = decodeStoredModelProtocol(raw)
    return protocol ? encodeStoredModelProtocol(protocol) : raw
  }
  const target = (raw: unknown): unknown =>
    isRecord(raw) && Object.hasOwn(raw, 'endpoint')
      ? { ...raw, endpoint: endpoint(raw.endpoint) }
      : raw
  const failure = value.lastValidationFailure
  return {
    ...value,
    ...(Array.isArray(value.apiEndpoints)
      ? { apiEndpoints: value.apiEndpoints.map(endpoint) }
      : {}),
    ...(Object.hasOwn(value, 'lastValidatedTarget')
      ? { lastValidatedTarget: target(value.lastValidatedTarget) }
      : {}),
    ...(isRecord(failure)
      ? {
          lastValidationFailure: {
            ...failure,
            ...(Object.hasOwn(failure, 'target') ? { target: target(failure.target) } : {}),
            ...(Array.isArray(failure.targets) ? { targets: failure.targets.map(target) } : {})
          }
        }
      : {})
  }
}

const storedSpeech = speechServiceRecordSchema.safeExtend({
  keyRef: z.string().min(1).max(32768).optional(),
  keyMask: z.string().max(128).optional()
})
export const sanitizeSpeechSettings = (
  value: Record<string, unknown>
): Pick<
  StoredSettings,
  | 'speechServices'
  | 'filmSpeech'
  | 'speechRevision'
  | 'speechDefaultLocalLanguage'
  | 'speechDefaultBinding'
  | 'speechAssistantBinding'
  | 'speechFilmBinding'
> => {
  const services: NonNullable<StoredSettings['speechServices']> = []
  for (const item of Array.isArray(value.speechServices) ? value.speechServices.slice(0, 16) : []) {
    const parsed = storedSpeech.safeParse(item)
    if (parsed.success && !services.some((s) => s.id === parsed.data.id)) services.push(parsed.data)
  }
  // Older builds only authorized film narration. Some development builds also
  // mirrored an explicit shared default into filmSpeech; never revive that mirror.
  const legacyFilm = [
    'speechDefaultBinding',
    'speechAssistantBinding',
    'speechFilmBinding',
    'speechLocalAnswer',
    'speechDefaultLocalLanguage'
  ].some((field) => Object.hasOwn(value, field))
    ? undefined
    : speechBindingSchema.safeParse(value.filmSpeech).data
  const defaultBinding = speechBindingSchema.safeParse(value.speechDefaultBinding).data
  const assistantBinding = speechBindingSchema.safeParse(value.speechAssistantBinding).data
  const filmBinding = speechBindingSchema.safeParse(value.speechFilmBinding).data
  const revision = z.uuid().safeParse(value.speechRevision).data
  // The first development build persisted an English preference even when inheriting a voice.
  const oldLanguage = localSpeechLanguageSchema.safeParse(value.speechLocalLanguage).data
  const local = value.speechLocalAnswer
  const legacyLanguage = Object.hasOwn(value, 'speechLocalAnswer')
    ? (localSpeechLanguageSchema.safeParse(isRecord(local) ? local.language : undefined).data ??
      'unavailable')
    : !assistantBinding && !defaultBinding && oldLanguage !== 'en'
      ? oldLanguage
      : undefined
  const nestedDefault = isRecord(local)
    ? speechBindingSchema.safeParse(local.defaultBinding).data
    : undefined
  const storedDefaultLocalLanguage = localSpeechLanguageSchema
    .or(z.literal('unavailable'))
    .safeParse(value.speechDefaultLocalLanguage).data
  const defaultLocalLanguage =
    storedDefaultLocalLanguage ??
    (Object.hasOwn(value, 'speechDefaultLocalLanguage') ? 'unavailable' : legacyLanguage)
  // A former local answer override never authorizes sending answers to its nested cloud default.
  const localOverride = Object.hasOwn(value, 'speechLocalAnswer')
  // An unreadable override is not consent to inherit a cloud default. Keep any existing
  // authorization scoped to the unaffected consumer until a new default is selected.
  const invalidAnswer = value.speechAssistantBinding != null && !assistantBinding
  const invalidFilm = value.speechFilmBinding != null && !filmBinding
  const splitDefault = !defaultLocalLanguage && defaultBinding && (invalidAnswer || invalidFilm)
  const assistant =
    assistantBinding ?? (splitDefault && !invalidAnswer ? defaultBinding : undefined)
  // Writing a migrated local preference makes the next read ignore the old filmSpeech
  // alias. Migrate both together, keeping cloud consent scoped to films.
  const film =
    filmBinding ??
    (defaultLocalLanguage ? legacyFilm : undefined) ??
    (!invalidFilm && localOverride
      ? nestedDefault
      : splitDefault && !invalidFilm
        ? defaultBinding
        : undefined)
  return {
    ...(services?.length ? { speechServices: services } : {}),
    ...(revision && { speechRevision: revision }),
    ...(legacyFilm && !defaultLocalLanguage && { filmSpeech: legacyFilm }),
    ...(splitDefault
      ? { speechDefaultLocalLanguage: 'unavailable' as const }
      : defaultBinding && !localOverride && !defaultLocalLanguage
        ? { speechDefaultBinding: defaultBinding }
        : defaultLocalLanguage
          ? { speechDefaultLocalLanguage: defaultLocalLanguage }
          : {}),
    ...(!localOverride && assistant && { speechAssistantBinding: assistant }),
    ...(film && { speechFilmBinding: film })
  }
}

const storedService = imageServiceSchema
  .safeExtend({
    keyRef: z.string().min(1).max(32768).optional(),
    keyMask: z.string().max(128).optional()
  })
  .refine(
    (service) =>
      !service.providerId || (service.keyRef === undefined && service.keyMask === undefined)
  )
export const sanitizeImageSettings = (
  value: { imageServices?: unknown; imageModel?: unknown },
  providers: StoredProvider[]
): Pick<StoredSettings, 'imageServices' | 'imageModel'> => {
  const services: StoredImageService[] = []
  if (Array.isArray(value.imageServices)) {
    for (const candidate of value.imageServices.slice(0, 16)) {
      const parsed = storedService.safeParse(candidate)
      if (
        parsed.success &&
        !services.some((entry) => entry.id === parsed.data.id) &&
        imageServiceMatchesProvider(parsed.data, providers)
      )
        services.push(parsed.data)
    }
  }
  const binding = imageModelBindingSchema.safeParse(value.imageModel).data
  const imageModel =
    binding &&
    services.some(
      (service) =>
        service.id === binding.serviceId &&
        service.models.some((model) => model.id === binding.modelId)
    )
      ? binding
      : undefined
  return {
    ...(services.length ? { imageServices: services } : {}),
    ...(imageModel ? { imageModel } : {})
  }
}
