import {
  configuredProviderConnectionKind,
  selectConfiguredModelId,
  selectSyncedLocalModel
} from '@aipoch/providers'
import { computePythonSelectionSchema } from '../../shared/compute-python-runtime'
import { isAbsolute } from 'node:path'
import { classificationSettingsSchema } from './classification-config'

import type { GrantedLocalRoot } from '../../shared/local-fs'
import { isAgentFrameworkId } from '../../shared/agent-framework-id'
import { isLanguagePreference } from '../../shared/locale'
import { isReasoningEffort } from '../../shared/model-preference-contract'
import { normalizeNetworkProxySettings } from '../../shared/network-proxy'
import type { NotebookLanguage } from '../../shared/notebook-language-contract'
import { normalizeNotebookNetworkSettings } from '../../shared/notebook-network'
import type { RuntimeEnablement } from '../../shared/notebook-runtime'
import { isPermissionProfileId } from '../../shared/permission-profiles'
import { availableOfficialModelIds } from '../../shared/provider-model-catalog'
import type { ProjectFilesFilterPreference } from '../../shared/settings'
import type {
  SessionDetailsModelConfiguration,
  SubagentModelConfiguration,
  VisionModelConfiguration
} from '../../shared/settings'
import {
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  codexSubscriptionProviderIdentity,
  DEFAULT_SESSION_DETAILS_MODEL_CONFIGURATION,
  isAppIconVariant,
  isClaudeSubscriptionProvider,
  isClaudeSubscriptionProviderId,
  isCodexSubscriptionProvider,
  isCodexSubscriptionProviderId,
  SETTINGS_FILE_VERSION
} from '../../shared/settings-runtime'
import { isRecord } from '../value-guards'
import { PROVIDER_RESOURCE_LIMITS } from './provider-resource-limits'
import {
  sanitizeClaudeInfo,
  sanitizeCodexInfo,
  sanitizeComputeGrant,
  sanitizeConnectors,
  sanitizePackageMirror,
  sanitizeProvider,
  sanitizeImageSettings,
  sanitizeSpeechSettings
} from './record-codec'
import {
  createEmptySettings,
  type StoredComputeGrant,
  type StoredProvider,
  type StoredSettings
} from './types'

// Checks for plain JSON objects so untrusted settings payloads can be sanitized safely.
const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

const asNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []

const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined

// Rebuilds one legacy granted local root, dropping records with missing required fields or an
// unknown access level. Kept only for the one-time import into the GrantedLocalRoot table.
const sanitizeGrantedLocalRoot = (value: unknown): GrantedLocalRoot | undefined => {
  if (!isRecord(value)) return undefined
  const id = asString(value.id)
  const path = asString(value.path)
  const name = asString(value.name)
  const access = asString(value.access)
  if (!id || !path || !name || (access !== 'ro' && access !== 'rw')) return undefined
  return { id, path, name, access }
}

// Rebuilds the persisted Files-tab source filter from untrusted JSON. Returns undefined unless a
// known sourceMode survives; the optional ids are kept only as plain strings.
const sanitizeProjectFilesFilter = (value: unknown): ProjectFilesFilterPreference | undefined => {
  if (!isRecord(value)) return undefined

  const sourceMode = asString(value.sourceMode)
  if (sourceMode !== 'artifacts' && sourceMode !== 'local') return undefined

  const optionId = asString(value.optionId)
  const localRootId = asString(value.localRootId)
  return {
    sourceMode,
    ...(optionId === undefined ? {} : { optionId }),
    ...(localRootId === undefined ? {} : { localRootId })
  }
}

// Rebuilds a record<string,boolean>, dropping any key whose value isn't a boolean. Returns an empty
// record (never undefined) for a non-record input so callers get a stable, always-mergeable map.
const asBooleanRecord = (value: unknown): Record<string, boolean> => {
  if (!isRecord(value)) return {}
  const entries = Object.entries(value).filter(
    (entry): entry is [string, boolean] => typeof entry[1] === 'boolean'
  )
  return Object.fromEntries(entries)
}

const sanitizeSubagentModel = (value: unknown): SubagentModelConfiguration => {
  if (!isRecord(value) || value.mode === 'inherit') return { mode: 'inherit' }
  if (value.mode === 'fixed') {
    const providerId = asString(value.providerId)
    const model = asString(value.model)
    const reasoningEffort = asString(value.reasoningEffort)
    if (providerId && model && isReasoningEffort(reasoningEffort)) {
      return { mode: 'fixed', providerId, model, reasoningEffort }
    }
  }
  return { mode: 'inherit' }
}

const sanitizeSessionDetailsModel = (value: unknown): SessionDetailsModelConfiguration => {
  if (!isRecord(value)) return DEFAULT_SESSION_DETAILS_MODEL_CONFIGURATION
  if (
    value.mode === 'inherit' &&
    Object.keys(value).length === 2 &&
    isReasoningEffort(value.reasoningEffort)
  ) {
    return { mode: 'inherit', reasoningEffort: value.reasoningEffort }
  }
  if (value.mode === 'disabled' && Object.keys(value).length === 1) return { mode: 'disabled' }
  if (value.mode === 'fixed') {
    const providerId = asString(value.providerId)
    const model = asString(value.model)
    const reasoningEffort = asString(value.reasoningEffort)
    if (
      Object.keys(value).length === 4 &&
      providerId &&
      model &&
      isReasoningEffort(reasoningEffort)
    ) {
      return { mode: 'fixed', providerId, model, reasoningEffort }
    }
  }
  return DEFAULT_SESSION_DETAILS_MODEL_CONFIGURATION
}

const sanitizeVisionModel = (value: unknown): VisionModelConfiguration | undefined => {
  if (!isRecord(value)) return undefined
  const providerId = asString(value.providerId)
  const model = asString(value.model)
  const reasoningEffort = asString(value.reasoningEffort)
  return providerId && model && isReasoningEffort(reasoningEffort)
    ? { providerId, model, reasoningEffort }
    : undefined
}

// Validates the per-language manual-interpreter catalog without applying platform-specific rules.
const sanitizeManualInterpreters = (
  value: unknown
): Partial<Record<NotebookLanguage, string[]>> | undefined => {
  if (!isRecord(value)) return undefined
  const result: Partial<Record<NotebookLanguage, string[]>> = {}
  for (const language of ['python', 'r'] as const) {
    const paths = asStringArray(value[language])
    const cleaned = [...new Set(paths.map((path) => path.trim()).filter(Boolean))]
    if (cleaned.length > 0) result[language] = cleaned
  }
  return Object.keys(result).length > 0 ? result : undefined
}

const sanitizeRuntimeEnablementEntry = (value: unknown): RuntimeEnablement => ({
  enabled: asBooleanRecord(isRecord(value) ? value.enabled : undefined),
  installAuthorized: asBooleanRecord(isRecord(value) ? value.installAuthorized : undefined),
  ...(isRecord(value) && isRecord(value.installLibraries)
    ? {
        installLibraries: Object.fromEntries(
          Object.entries(value.installLibraries).filter(
            (entry): entry is [string, string] =>
              typeof entry[1] === 'string' && entry[1].length > 0
          )
        )
      }
    : {})
})

const sanitizeRuntimeEnablement = (
  value: unknown
): Partial<Record<NotebookLanguage, RuntimeEnablement>> | undefined => {
  if (!isRecord(value)) return undefined
  const result: Partial<Record<NotebookLanguage, RuntimeEnablement>> = {}
  for (const language of ['python', 'r'] as const) {
    const entry = sanitizeRuntimeEnablementEntry(value[language])
    if (Object.keys(entry.enabled).length || Object.keys(entry.installAuthorized).length) {
      result[language] = entry
    }
  }
  return Object.keys(result).length > 0 ? result : undefined
}

// Rebuilds the whole settings document, applying migrations before durable-field cleanup.
const sanitizeSettings = (value: unknown): StoredSettings => {
  if (!isRecord(value)) return createEmptySettings()

  const legacyActiveProviderId = asString(value.activeProviderId)
  const sanitizedProviders: StoredProvider[] = []
  const sanitizedProviderIds = new Set<string>()
  let selectedCodexProvider: StoredProvider | undefined
  if (Array.isArray(value.providers)) {
    for (const candidate of value.providers) {
      const provider = sanitizeProvider(candidate)
      if (!provider) continue
      if (isCodexSubscriptionProvider(provider.type)) {
        if (
          !selectedCodexProvider ||
          (provider.id === legacyActiveProviderId &&
            selectedCodexProvider.id !== legacyActiveProviderId)
        ) {
          selectedCodexProvider = provider
        }
        continue
      }
      if (
        sanitizedProviders.length >= PROVIDER_RESOURCE_LIMITS.providers ||
        sanitizedProviderIds.has(provider.id)
      ) {
        continue
      }
      sanitizedProviderIds.add(provider.id)
      sanitizedProviders.push(provider)
    }
  }
  const migratedCodexProvider = selectedCodexProvider
    ? {
        ...selectedCodexProvider,
        id: CODEX_SUBSCRIPTION_PROVIDER_ID,
        type: 'codex-isolated' as const,
        codexAuthMode: selectedCodexProvider.codexAuthMode ?? 'isolated',
        name: codexSubscriptionProviderIdentity().name
      }
    : undefined

  // Legacy shared validation describes the global home, not the app-owned isolated profile.
  if (selectedCodexProvider?.type === 'codex-shared' && migratedCodexProvider) {
    delete migratedCodexProvider.lastValidatedAt
    delete migratedCodexProvider.lastValidatedTarget
    delete migratedCodexProvider.lastValidationFailure
    delete migratedCodexProvider.expiresAt
  }

  const nonCodexProviderLimit = PROVIDER_RESOURCE_LIMITS.providers - (migratedCodexProvider ? 1 : 0)
  const migratedProviders = [
    ...sanitizedProviders
      .filter((provider) => provider.id !== migratedCodexProvider?.id)
      .slice(0, nonCodexProviderLimit),
    ...(migratedCodexProvider ? [migratedCodexProvider] : [])
  ]
  const providerIds = new Set<string>()
  const providers = migratedProviders.filter((provider) => {
    if (providerIds.has(provider.id) || providerIds.size >= PROVIDER_RESOURCE_LIMITS.providers) {
      return false
    }
    providerIds.add(provider.id)
    return true
  })
  const classification = classificationSettingsSchema.safeParse(value.classification).data
  const visionModel = sanitizeVisionModel(value.visionModel)
  const modalRuntime = computePythonSelectionSchema.safeParse(value.modalRuntime)
  const huggingFaceRuntime = computePythonSelectionSchema.safeParse(value.huggingFaceRuntime)
  const settings: StoredSettings = {
    ...(huggingFaceRuntime.success ? { huggingFaceRuntime: huggingFaceRuntime.data } : {}),
    ...(modalRuntime.success ? { modalRuntime: modalRuntime.data } : {}),
    version: SETTINGS_FILE_VERSION,
    providers,
    ...sanitizeSpeechSettings(value),
    ...sanitizeImageSettings(value, providers),
    ...(classification ? { classification } : {}),
    subagentModel: sanitizeSubagentModel(value.subagentModel),
    reviewerModel: sanitizeSubagentModel(value.reviewerModel),
    promptOptimizationModel: sanitizeSubagentModel(value.promptOptimizationModel),
    sessionDetailsModel: sanitizeSessionDetailsModel(value.sessionDetailsModel),
    ...(visionModel ? { visionModel } : {})
  }
  const claudeSubscriptionProviderId = asString(value.claudeSubscriptionProviderId)
  if (
    claudeSubscriptionProviderId &&
    isClaudeSubscriptionProviderId(claudeSubscriptionProviderId) &&
    providers.some(
      (provider) =>
        provider.id === claudeSubscriptionProviderId && isClaudeSubscriptionProvider(provider.type)
    )
  ) {
    settings.claudeSubscriptionProviderId = claudeSubscriptionProviderId
  }

  const claude = sanitizeClaudeInfo(value.claude)
  const codex = sanitizeCodexInfo(value.codex)
  const activeProviderId =
    legacyActiveProviderId && isCodexSubscriptionProviderId(legacyActiveProviderId)
      ? CODEX_SUBSCRIPTION_PROVIDER_ID
      : legacyActiveProviderId
  if (claude) settings.claude = claude
  if (codex) settings.codex = codex
  const activeProvider = providers.find((provider) => provider.id === activeProviderId)
  if (activeProvider) {
    settings.activeProviderId = activeProvider.id
    const savedActiveModel = asString(value.activeModel)
    let activeModel = savedActiveModel ?? activeProvider.model
    if (activeProvider.type === 'custom' && activeProvider.localModels) {
      const availableIds = activeProvider.localModels.map(({ id }) => id)
      if (!savedActiveModel || !availableIds.includes(savedActiveModel)) {
        const syncedIds =
          activeProvider.modelCatalog?.models.map(({ id }) => id) ?? activeProvider.fetchedModels
        activeModel =
          selectSyncedLocalModel(activeProvider.model, availableIds, syncedIds) ??
          selectConfiguredModelId(activeProvider.model, availableIds)
      }
    } else if (
      activeProvider.type === 'official' &&
      configuredProviderConnectionKind(activeProvider.vendorId)
    ) {
      // Recover the current settings selection from the catalog. Runtime checks session pins separately.
      const availableIds = availableOfficialModelIds(activeProvider)
      if (!activeModel || !availableIds.includes(activeModel))
        activeModel = selectConfiguredModelId(activeProvider.model, availableIds)
    }
    if (activeModel) settings.activeModel = activeModel
  }

  const onboardingCompletedAt = asNumber(value.onboardingCompletedAt)
  if (onboardingCompletedAt !== undefined) settings.onboardingCompletedAt = onboardingCompletedAt
  if (value.kiloDefaultInitialized === true) settings.kiloDefaultInitialized = true

  const disabledSkillIds = Array.isArray(value.disabledSkillIds)
    ? [
        ...new Set(
          value.disabledSkillIds.filter(
            (entry): entry is string => typeof entry === 'string' && entry !== ''
          )
        )
      ]
    : []
  if (disabledSkillIds.length > 0) settings.disabledSkillIds = disabledSkillIds

  const githubTokenRef = asString(value.githubTokenRef)
  const githubTokenMask = asString(value.githubTokenMask)
  if (githubTokenRef) settings.githubTokenRef = githubTokenRef
  if (githubTokenMask) settings.githubTokenMask = githubTokenMask

  const connectors = sanitizeConnectors(value.connectors)
  if (connectors) settings.connectors = connectors
  const packageMirror = sanitizePackageMirror(value.packageMirror)
  if (packageMirror) settings.packageMirror = packageMirror
  const networkProxy = normalizeNetworkProxySettings(value.networkProxy)
  if (networkProxy && networkProxy.mode !== 'system') settings.networkProxy = networkProxy
  const notebookFolderRestrictionEnabled = asBoolean(value.notebookFolderRestrictionEnabled)
  if (notebookFolderRestrictionEnabled !== undefined) {
    settings.notebookFolderRestrictionEnabled = notebookFolderRestrictionEnabled
  }
  if (value.notebookNetwork !== undefined) {
    settings.notebookNetwork = normalizeNotebookNetworkSettings(value.notebookNetwork)
  }
  if (value.localShellRuntime === 'powershell' || value.localShellRuntime === 'wsl2-bash') {
    settings.localShellRuntime = value.localShellRuntime
  }
  if (isRecord(value.wslSelection)) {
    const distro = asString(value.wslSelection.distro)?.trim()
    const user = asString(value.wslSelection.user)?.trim()
    if (distro && user) settings.wslSelection = { distro, user }
  }
  if (isRecord(value.activatedWslSelection)) {
    const distro = asString(value.activatedWslSelection.distro)?.trim()
    const user = asString(value.activatedWslSelection.user)?.trim()
    if (distro && user) settings.activatedWslSelection = { distro, user }
  }

  const pathsNormalizedAt = asNumber(value.pathsNormalizedAt)
  if (pathsNormalizedAt !== undefined) settings.pathsNormalizedAt = pathsNormalizedAt
  const legacyDataMovePromptDismissedAt = asNumber(value.legacyDataMovePromptDismissedAt)
  if (legacyDataMovePromptDismissedAt !== undefined) {
    settings.legacyDataMovePromptDismissedAt = legacyDataMovePromptDismissedAt
  }

  // Whitespace-only means unset. Keep a valid saved path verbatim: trimming directory names or
  // lexically collapsing parent segments across symlinks can select a different directory.
  const dataRoot = asString(value.dataRoot)
  if (value.dataRootIsInitialDefault === true) settings.dataRootIsInitialDefault = true
  if (dataRoot && isAbsolute(dataRoot)) settings.dataRoot = dataRoot

  const agentFrameworkId = asString(value.agentFrameworkId)
  if (isAgentFrameworkId(agentFrameworkId)) {
    settings.agentFrameworkId = agentFrameworkId
  }
  const reasoningEffort = asString(value.reasoningEffort)
  if (isReasoningEffort(reasoningEffort)) settings.reasoningEffort = reasoningEffort
  const notificationsEnabled = asBoolean(value.notificationsEnabled)
  if (notificationsEnabled !== undefined) settings.notificationsEnabled = notificationsEnabled
  const showNotificationContent = asBoolean(value.showNotificationContent)
  if (showNotificationContent !== undefined) {
    settings.showNotificationContent = showNotificationContent
  }
  const conversationSkillImportEnabled = asBoolean(value.conversationSkillImportEnabled)
  if (conversationSkillImportEnabled !== undefined) {
    settings.conversationSkillImportEnabled = conversationSkillImportEnabled
  }
  if (isLanguagePreference(value.localePreference)) {
    settings.localePreference = value.localePreference
  }
  const closePreference = asString(value.closePreference)
  if (closePreference === 'minimize' || closePreference === 'quit') {
    settings.closePreference = closePreference
  }
  // Files-tab source filter; only a well-shaped value survives so a hand-edited settings.json
  // cannot crash the restore path.
  const projectFilesFilter = sanitizeProjectFilesFilter(value.projectFilesFilter)
  if (projectFilesFilter !== undefined) settings.projectFilesFilter = projectFilesFilter
  if (isAppIconVariant(value.appIconVariant)) settings.appIconVariant = value.appIconVariant
  if (isPermissionProfileId(value.defaultPermissionProfile)) {
    settings.defaultPermissionProfile = value.defaultPermissionProfile
  }

  const opencodePath = asString(value.opencodePath)
  if (opencodePath) {
    settings.opencodePath = opencodePath
    const opencodeVersion = asString(value.opencodeVersion)
    if (opencodeVersion) settings.opencodeVersion = opencodeVersion
  }

  const codebuddyPath = asString(value.codebuddyPath)
  if (codebuddyPath) {
    settings.codebuddyPath = codebuddyPath
    const codebuddyVersion = asString(value.codebuddyVersion)
    if (codebuddyVersion) settings.codebuddyVersion = codebuddyVersion
  }

  const notebookRuntimeEnablement = sanitizeRuntimeEnablement(value.notebookRuntimeEnablement)
  if (notebookRuntimeEnablement) settings.notebookRuntimeEnablement = notebookRuntimeEnablement
  const agentEnvironmentCreationEnabled = asBoolean(value.agentEnvironmentCreationEnabled)
  if (agentEnvironmentCreationEnabled !== undefined) {
    settings.agentEnvironmentCreationEnabled = agentEnvironmentCreationEnabled
  }
  const notebookManualInterpreters = sanitizeManualInterpreters(value.notebookManualInterpreters)
  if (notebookManualInterpreters) settings.notebookManualInterpreters = notebookManualInterpreters

  if (isRecord(value.computeBookmarks)) {
    const computeBookmarks: Record<string, string[]> = Object.fromEntries(
      Object.entries(value.computeBookmarks).flatMap(([providerId, folders]) =>
        Array.isArray(folders) ? [[providerId, asStringArray(folders)]] : []
      )
    )
    if (Object.keys(computeBookmarks).length > 0) settings.computeBookmarks = computeBookmarks
  }

  const computeGrants = Array.isArray(value.computeGrants)
    ? value.computeGrants
        .map(sanitizeComputeGrant)
        .filter((grant): grant is StoredComputeGrant => grant !== undefined)
    : undefined
  if (computeGrants?.length) settings.computeGrants = computeGrants

  // Legacy granted local roots ("Grant folder access"): well-formed entries are preserved so the
  // one-time import into the GrantedLocalRoot table can read them; corrupt entries are dropped.
  // Production never appends to this field — the import removes it once the rows land in the DB.
  const grantedLocalRoots = Array.isArray(value.grantedLocalRoots)
    ? value.grantedLocalRoots
        .map(sanitizeGrantedLocalRoot)
        .filter((root): root is GrantedLocalRoot => root !== undefined)
    : undefined
  if (grantedLocalRoots?.length) settings.grantedLocalRoots = grantedLocalRoots
  return settings
}

export { sanitizeSessionDetailsModel, sanitizeSettings, sanitizeSubagentModel }
