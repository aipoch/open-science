import type { CodeBuddyAccountRequest } from '../../../shared/codebuddy-subscription'
import type { StoreApi } from 'zustand'

import {
  claudeIsolatedProviderIdentity,
  claudeSharedProviderIdentity,
  codexSubscriptionProviderIdentity,
  xaiSubscriptionProviderIdentity,
  isCodexSubscriptionProvider
} from '../../../shared/settings-runtime'
import type {
  AgentFrameworkId,
  ProviderDeletionScenarioModelHandling,
  ProviderView,
  RefreshProviderModelsResult,
  RefreshProviderModelsRequest,
  SettingsSnapshot,
  SaveValidatedProviderResult,
  UpsertProviderRequest,
  ValidateProviderRequest,
  ValidateProviderResult,
  XaiOAuthLoginResult,
  XaiOAuthDeviceAuthorization
} from '../../../shared/settings'
import type { SettingsWriteCoordinator } from './settings-write-coordinator'

export type SaveProviderResult = {
  providerId: string
  validation: ValidateProviderResult
}

export type ProviderAuthActions = {
  saveValidatedProvider: (
    request: UpsertProviderRequest
  ) => Promise<SaveValidatedProviderResult & { refreshFailed?: boolean }>
  persistProvider: (request: UpsertProviderRequest) => Promise<string>
  saveProvider: (request: UpsertProviderRequest) => Promise<SaveProviderResult>
  saveAndActivateProvider: (request: UpsertProviderRequest) => Promise<SaveProviderResult>
  addOnboardingKiloProvider: () => Promise<void>
  validateProvider: (request: ValidateProviderRequest) => Promise<ValidateProviderResult>
  cancelCodexLogin: (signInInstallId?: string) => Promise<void>
  codeBuddyAccount: (request: CodeBuddyAccountRequest) => Promise<ValidateProviderResult>
  loginIsolatedCodex: () => Promise<ValidateProviderResult>
  logoutIsolatedCodex: () => Promise<ValidateProviderResult>
  loginSharedClaude: () => Promise<ValidateProviderResult>
  cancelSharedClaudeLogin: (signInInstallId?: string) => Promise<void>
  logoutSharedClaude: () => Promise<ValidateProviderResult>
  loginIsolatedClaude: (token: string) => Promise<ValidateProviderResult>
  loginIsolatedClaudeBrowser: () => Promise<ValidateProviderResult>
  cancelIsolatedClaudeLogin: () => Promise<void>
  logoutIsolatedClaude: () => Promise<ValidateProviderResult>
  beginXaiOAuthLogin: () => Promise<XaiOAuthDeviceAuthorization>
  waitXaiOAuthLogin: () => Promise<XaiOAuthLoginResult>
  cancelXaiOAuthLogin: () => Promise<void>
  logoutXaiOAuth: () => Promise<void>
  refreshProviderModels: (
    request: string | RefreshProviderModelsRequest
  ) => Promise<RefreshProviderModelsResult & { refreshFailed?: boolean }>
  setActiveProvider: (providerId: string, model?: string) => Promise<void>
  setAgentFramework: (
    id: AgentFrameworkId,
    options?: { runtimeAlreadyDetected: true }
  ) => Promise<void>
  deleteProvider: (
    providerId: string,
    scenarioModelHandling?: ProviderDeletionScenarioModelHandling
  ) => Promise<void>
}

// This slice owns workflows only. Core remains the sole owner of the full Settings snapshot so
// provider/runtime/preferences fields continue to reconcile in one atomic store update.

type ProviderAuthHost = ProviderAuthActions & { providers: ProviderView[] }

type ProviderAuthCommands = Pick<
  Window['api']['settings'],
  | 'getSettings'
  | 'upsertProvider'
  | 'deleteProvider'
  | 'setActiveProvider'
  | 'setAgentFramework'
  | 'validateProvider'
  | 'saveValidatedProvider'
  | 'addOnboardingKiloProvider'
  | 'cancelCodexLogin'
  | 'cancelClaudeLogin'
  | 'codeBuddyAccount'
  | 'loginIsolatedCodex'
  | 'logoutIsolatedCodex'
  | 'loginSharedClaude'
  | 'logoutSharedClaude'
  | 'loginIsolatedClaude'
  | 'loginIsolatedClaudeBrowser'
  | 'cancelIsolatedClaudeLogin'
  | 'logoutIsolatedClaude'
  | 'refreshProviderModels'
  | 'beginXaiOAuthLogin'
  | 'waitXaiOAuthLogin'
  | 'cancelXaiOAuthLogin'
  | 'logoutXaiOAuth'
>

type ProviderAuthSliceOptions<Store extends ProviderAuthHost> = {
  get: StoreApi<Store>['getState']
  getCommands: () => ProviderAuthCommands
  reconcileSnapshot: (snapshot: SettingsSnapshot) => void
  refreshPreflight: () => Promise<unknown>
  refreshFrameworkStatus: (id: AgentFrameworkId) => Promise<void>
  writeCoordinator: SettingsWriteCoordinator
}

const resolveUpsertedProviderId = (
  request: UpsertProviderRequest,
  before: ProviderView[],
  after: ProviderView[]
): string | undefined => {
  if (isCodexSubscriptionProvider(request.type)) {
    return codexSubscriptionProviderIdentity().id
  }
  if (request.type === 'claude-shared') return claudeSharedProviderIdentity().id
  if (request.type === 'claude-isolated') return claudeIsolatedProviderIdentity().id
  if (request.type === 'xai-subscription') return xaiSubscriptionProviderIdentity().id
  if (request.id) return request.id

  const beforeIds = new Set(before.map((provider) => provider.id))
  return after.find((provider) => !beforeIds.has(provider.id))?.id
}

const normalizeProviderModel = (model: string | undefined): string | undefined =>
  model?.trim() || undefined

export const createProviderAuthSlice = <Store extends ProviderAuthHost>({
  get,
  getCommands,
  reconcileSnapshot,
  refreshPreflight,
  refreshFrameworkStatus,
  writeCoordinator
}: ProviderAuthSliceOptions<Store>): ProviderAuthActions => ({
  saveValidatedProvider: async (request) => {
    const result = await getCommands().saveValidatedProvider(request)
    if ((result.providerId || result.validation.applied === true) && !result.snapshot) {
      try {
        reconcileSnapshot(await getCommands().getSettings())
      } catch {
        return { ...result, refreshFailed: true }
      }
    }
    if (result.snapshot) {
      reconcileSnapshot(result.snapshot)
      // A failed readiness refresh must not turn a committed save into a retryable write.
      void refreshPreflight().catch(() => undefined)
    }
    return result
  },

  persistProvider: async (request) => {
    const commands = getCommands()
    const before = get().providers
    const snapshot = await commands.upsertProvider(request)

    reconcileSnapshot(snapshot)
    // The runtime slice exposes preflight failures separately; persistence has already committed.
    void refreshPreflight().catch(() => undefined)
    return resolveUpsertedProviderId(request, before, snapshot.providers) ?? ''
  },

  saveProvider: async (request) => {
    const commands = getCommands()
    const before = get().providers
    const snapshot = await commands.upsertProvider(request)
    reconcileSnapshot(snapshot)

    const providerId = resolveUpsertedProviderId(request, before, snapshot.providers)
    if (!providerId) {
      return { providerId: '', validation: { ok: false, category: 'unknown' } }
    }

    const model = normalizeProviderModel(request.model)
    const validation = await commands.validateProvider({
      providerId,
      ...(model ? { model } : {})
    })
    reconcileSnapshot(await commands.getSettings())
    await refreshPreflight()
    return { providerId, validation }
  },

  saveAndActivateProvider: async (request) => {
    if (request.type !== 'official' && request.type !== 'custom') {
      const result = await get().saveProvider(request)
      if (result.providerId && result.validation.ok && result.validation.applied !== false)
        await get().setActiveProvider(result.providerId, normalizeProviderModel(request.model))
      return result
    }
    const { providerId = '', validation } = await get().saveValidatedProvider(request)
    if (providerId && validation.ok && validation.applied !== false)
      await get().setActiveProvider(providerId, normalizeProviderModel(request.model))
    return { providerId, validation }
  },

  addOnboardingKiloProvider: async () => {
    reconcileSnapshot(await getCommands().addOnboardingKiloProvider())
    void refreshPreflight().catch(() => undefined)
  },

  validateProvider: async (request) => {
    const commands = getCommands()
    const result = await commands.validateProvider(request)
    if (request.providerId) {
      reconcileSnapshot(await commands.getSettings())
      void refreshPreflight().catch(() => undefined)
    }
    return result
  },

  cancelCodexLogin: (signInInstallId) =>
    signInInstallId
      ? getCommands().cancelCodexLogin(signInInstallId)
      : getCommands().cancelCodexLogin(),

  codeBuddyAccount: async (request) => {
    const commands = getCommands()
    const result = await commands.codeBuddyAccount(request)
    if (request.action !== 'status' && request.action !== 'cancel') {
      try {
        reconcileSnapshot(await commands.getSettings())
        if (request.action !== 'refresh' || result.category === 'auth') await refreshPreflight()
      } catch {
        // The account command has already completed. Settings can reload its projection separately.
      }
    }
    return result
  },

  loginIsolatedCodex: async () => {
    const commands = getCommands()
    const result = await commands.loginIsolatedCodex()
    reconcileSnapshot(await commands.getSettings())
    await refreshPreflight()
    return result
  },

  logoutIsolatedCodex: async () => {
    const commands = getCommands()
    const result = await commands.logoutIsolatedCodex()
    reconcileSnapshot(await commands.getSettings())
    await refreshPreflight()
    return result
  },

  loginSharedClaude: async () => {
    const commands = getCommands()
    const result = await commands.loginSharedClaude()
    reconcileSnapshot(await commands.getSettings())
    await refreshPreflight()
    return result
  },

  cancelSharedClaudeLogin: async (...args) => {
    await getCommands().cancelClaudeLogin(...args)
  },

  logoutSharedClaude: async () => {
    const commands = getCommands()
    const result = await commands.logoutSharedClaude()
    reconcileSnapshot(await commands.getSettings())
    await refreshPreflight()
    return result
  },

  loginIsolatedClaude: async (token) => {
    const commands = getCommands()
    const result = await commands.loginIsolatedClaude(token)
    reconcileSnapshot(await commands.getSettings())
    await refreshPreflight()
    return result
  },

  loginIsolatedClaudeBrowser: async () => {
    const commands = getCommands()
    const result = await commands.loginIsolatedClaudeBrowser()
    reconcileSnapshot(await commands.getSettings())
    await refreshPreflight()
    return result
  },

  cancelIsolatedClaudeLogin: async () => {
    await getCommands().cancelIsolatedClaudeLogin()
  },

  logoutIsolatedClaude: async () => {
    const commands = getCommands()
    const result = await commands.logoutIsolatedClaude()
    reconcileSnapshot(await commands.getSettings())
    await refreshPreflight()
    return result
  },

  beginXaiOAuthLogin: () => getCommands().beginXaiOAuthLogin(),

  waitXaiOAuthLogin: async () => {
    const result = await getCommands().waitXaiOAuthLogin()
    reconcileSnapshot(await getCommands().getSettings())
    await refreshPreflight()
    return result
  },

  cancelXaiOAuthLogin: () => getCommands().cancelXaiOAuthLogin(),

  logoutXaiOAuth: async () => {
    const snapshot = await getCommands().logoutXaiOAuth()
    reconcileSnapshot(snapshot)
    await refreshPreflight()
  },

  refreshProviderModels: async (request) => {
    const commands = getCommands()
    const target = typeof request === 'string' ? { providerId: request } : request
    const result = await commands.refreshProviderModels(target)
    if (target.draft && result.code !== 'stale') return result
    try {
      reconcileSnapshot(await commands.getSettings())
    } catch {
      if (result.ok) return { ...result, refreshFailed: true }
    }
    return result
  },

  setActiveProvider: async (providerId, model) => {
    const write = writeCoordinator.begin('activeProvider')
    let snapshot: SettingsSnapshot
    try {
      snapshot = await getCommands().setActiveProvider({
        id: providerId,
        model: model || undefined
      })
    } catch (error) {
      write.fail('active-provider')
      console.error('Failed to set active provider', error)
      throw error
    }

    if (!write.isCurrent()) return
    reconcileSnapshot(snapshot)
    write.succeed()
    await refreshPreflight()
  },

  setAgentFramework: async (id, options) => {
    const write = writeCoordinator.begin('agentFramework')
    let snapshot: SettingsSnapshot
    try {
      snapshot = await getCommands().setAgentFramework({ id })
    } catch (error) {
      write.fail('agent-framework')
      console.error('Failed to switch agent framework', error)
      throw error
    }

    if (!write.isCurrent()) return
    reconcileSnapshot(snapshot)
    write.succeed()

    try {
      if (options?.runtimeAlreadyDetected) await refreshPreflight()
      else await refreshFrameworkStatus(id)
    } catch (error) {
      console.error('Failed to refresh agent framework status', error)
    }
  },

  deleteProvider: async (providerId, scenarioModelHandling) => {
    const snapshot = await getCommands().deleteProvider({
      id: providerId,
      ...(scenarioModelHandling ? { scenarioModelHandling } : {})
    })
    reconcileSnapshot(snapshot)
    await refreshPreflight()
  }
})
