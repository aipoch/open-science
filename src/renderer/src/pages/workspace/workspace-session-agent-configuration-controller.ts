import { useDraftSetting } from './workspace-draft-settings'
import { useCallback, useEffect, useMemo } from 'react'

import { buildConfiguredModelCatalog } from '../../../../shared/configured-model-catalog'
import { resolveProviderEffectiveModel } from '../../../../shared/provider-reasoning-effort'
import type { SessionAgentConfiguration } from '../../../../shared/settings'
import {
  isConfigurationSelectable,
  resolveSelectableConfiguration,
  resolveSessionAgentConfiguration
} from '@/lib/acp/session-agent-configuration'
import {
  selectFrameworkApiEndpoints,
  selectVisionRelayAvailable,
  useSettingsStore
} from '@/stores/settings-store'
import { useSessionStore } from '@/stores/session-store'
import type { ChatSession } from '@/stores/session-store-contract'
import { ensureSessionContentLoaded } from '@/lib/session-persistence/session-history'
import { reportWorkspaceOperationError } from '@/lib/acp/workspace-operation-error'

const useWorkspaceSessionAgentConfiguration = (
  activeSession: ChatSession | undefined
): {
  activeAgentConfiguration: SessionAgentConfiguration | undefined
  agentConfigurationUnavailable: boolean
  supportsImageInput: boolean
  changeAgentConfiguration: (configuration: SessionAgentConfiguration) => void
  resetNewConversationConfiguration: () => void
} => {
  const activeProviderId = useSettingsStore((state) => state.activeProviderId)
  const activeModel = useSettingsStore((state) => state.activeModel)
  const activeReasoningEffort = useSettingsStore((state) => state.reasoningEffort)
  const providers = useSettingsStore((state) => state.providers)
  const claudeSubscriptionProviderId = useSettingsStore(
    (state) => state.claudeSubscriptionProviderId
  )
  const agentFrameworkId = useSettingsStore((state) => state.agentFrameworkId)
  const frameworkEndpoints = useSettingsStore(selectFrameworkApiEndpoints)
  const visionRelayAvailable = useSettingsStore(selectVisionRelayAvailable)
  const setAgentConfiguration = useSessionStore((state) => state.setAgentConfiguration)
  const [newConversationAgentConfiguration, setNewConversationAgentConfiguration] =
    useDraftSetting('model')
  const includeAllClaudeSubscriptions = activeSession !== undefined
  const configuredModelCatalog = useMemo(
    () =>
      buildConfiguredModelCatalog({
        providers,
        activeProviderId,
        claudeSubscriptionProviderId,
        includeAllClaudeSubscriptions,
        frameworkId: agentFrameworkId,
        frameworkEndpoints
      }),
    [
      activeProviderId,
      agentFrameworkId,
      claudeSubscriptionProviderId,
      frameworkEndpoints,
      includeAllClaudeSubscriptions,
      providers
    ]
  )
  const defaultAgentConfiguration = useMemo<SessionAgentConfiguration | undefined>(
    () =>
      resolveSelectableConfiguration(
        configuredModelCatalog,
        activeProviderId,
        activeModel,
        activeReasoningEffort,
        providers
      ),
    [activeModel, activeProviderId, activeReasoningEffort, configuredModelCatalog, providers]
  )
  const sessionAgentConfiguration = useMemo(
    () =>
      activeSession
        ? resolveSessionAgentConfiguration({
            providers,
            session: activeSession,
            catalog: configuredModelCatalog,
            activeProviderId,
            activeModel,
            activeReasoningEffort
          })
        : undefined,
    [
      activeModel,
      activeProviderId,
      activeReasoningEffort,
      activeSession,
      configuredModelCatalog,
      providers
    ]
  )
  useEffect(() => {
    if (
      !activeSession ||
      activeSession.packageOrigin ||
      activeSession.contentLoaded === false ||
      sessionAgentConfiguration?.status !== 'ready' ||
      !sessionAgentConfiguration.changed
    ) {
      return
    }
    // Materializing the canonical form of a legacy configuration is storage maintenance, not
    // conversation activity. Keep the Session in its existing date section while persisting it.
    setAgentConfiguration(activeSession.id, sessionAgentConfiguration.configuration, {
      preserveUpdatedAt: true
    })
  }, [activeSession, sessionAgentConfiguration, setAgentConfiguration])
  const activeAgentConfiguration = activeSession
    ? sessionAgentConfiguration?.configuration
    : (newConversationAgentConfiguration ?? defaultAgentConfiguration)
  const agentConfigurationUnavailable = activeSession
    ? sessionAgentConfiguration?.status === 'unavailable'
    : !isConfigurationSelectable(activeAgentConfiguration, configuredModelCatalog, providers)
  const effectiveModel =
    activeAgentConfiguration?.model ??
    resolveProviderEffectiveModel(
      providers.find((provider) => provider.id === activeAgentConfiguration?.providerId),
      undefined
    )
  const activeModelOption = configuredModelCatalog.find(
    (option) =>
      option.providerId === activeAgentConfiguration?.providerId &&
      (effectiveModel === undefined ? option.selectable : option.model === effectiveModel)
  )
  const supportsImageInput = activeModelOption?.supportsImageInput === true || visionRelayAvailable
  const changeAgentConfiguration = useCallback(
    (configuration: SessionAgentConfiguration): void => {
      if (activeSession?.packageOrigin) return
      if (activeSession) {
        if (activeSession.contentLoaded === false) {
          void ensureSessionContentLoaded({
            projectId: activeSession.projectId,
            sessionId: activeSession.id
          })
            .then((loaded) => {
              if (loaded && !loaded.packageOrigin) setAgentConfiguration(loaded.id, configuration)
            })
            .catch((error: unknown) =>
              reportWorkspaceOperationError(
                activeSession.id,
                error instanceof Error ? error.message : String(error)
              )
            )
        } else setAgentConfiguration(activeSession.id, configuration)
        return
      }
      setNewConversationAgentConfiguration(configuration)
    },
    [activeSession, setAgentConfiguration, setNewConversationAgentConfiguration]
  )
  const resetNewConversationConfiguration = useCallback((): void => {
    setNewConversationAgentConfiguration(undefined)
  }, [setNewConversationAgentConfiguration])

  return {
    activeAgentConfiguration,
    agentConfigurationUnavailable,
    supportsImageInput,
    changeAgentConfiguration,
    resetNewConversationConfiguration
  }
}

export { useWorkspaceSessionAgentConfiguration }
