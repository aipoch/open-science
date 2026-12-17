import type { PackageMirror } from '../../../shared/mirror'
import type { ReasoningEffort } from '../../../shared/model-preference-contract'
import type { NetworkProxySettings } from '../../../shared/network-proxy'
import type { NotebookNetworkSettings } from '../../../shared/notebook-network-settings'
import type { PermissionProfileId } from '../../../shared/permission-profiles'
import type {
  AppIconVariant,
  ProjectFilesFilterPreference,
  PromptOptimizationModelConfiguration,
  ReviewerModelConfiguration,
  SessionDetailsModelConfiguration,
  SetNotebookNetworkRequest,
  SettingsSnapshot,
  SubagentModelConfiguration,
  VisionModelConfiguration
} from '../../../shared/settings'
import type { CloseActionPreference } from '../../../shared/window-controls'
import { isMirrorConfigured } from '../pages/settings/mirror-view'
import type {
  OptimisticSettingsWriteKey,
  SettingsWriteCoordinator,
  SettingsWriteErrorCode
} from './settings-write-coordinator'

type SettingsPreferencesState = {
  onboardingCompletedAt?: number
  networkProxy?: NetworkProxySettings
  packageMirror?: PackageMirror
  notebookFolderRestrictionEnabled?: boolean
  notebookNetwork: NotebookNetworkSettings
  reasoningEffort: ReasoningEffort
  reviewerModel?: ReviewerModelConfiguration
  promptOptimizationModel?: PromptOptimizationModelConfiguration
  promptOptimizationModelPending?: boolean
  reviewerModelPending?: boolean
  sessionDetailsModel?: SessionDetailsModelConfiguration
  sessionDetailsModelPending?: boolean
  subagentModel?: SubagentModelConfiguration
  subagentModelPending?: boolean
  visionModel?: VisionModelConfiguration
  visionModelPending?: boolean
  notificationsEnabled: boolean
  showNotificationContent: boolean
  conversationSkillImportEnabled: boolean
  closePreference: CloseActionPreference | undefined
  appIconVariant: AppIconVariant
  projectFilesFilter: ProjectFilesFilterPreference | undefined
  defaultPermissionProfile: PermissionProfileId
}

type OptimisticPreferenceField =
  | 'reasoningEffort'
  | 'sessionDetailsModel'
  | 'notificationsEnabled'
  | 'showNotificationContent'
  | 'conversationSkillImportEnabled'
  | 'closePreference'
  | 'appIconVariant'
  | 'projectFilesFilter'
  | 'defaultPermissionProfile'

export type SettingsPreferencesActions = {
  setNotebookFolderRestrictionEnabled: (enabled: boolean) => Promise<void>
  setReasoningEffort: (effort: ReasoningEffort) => Promise<void>
  setReviewerModel: (configuration: ReviewerModelConfiguration) => Promise<void>
  setPromptOptimizationModel: (configuration: PromptOptimizationModelConfiguration) => Promise<void>
  setSessionDetailsModel: (configuration: SessionDetailsModelConfiguration) => Promise<void>
  setSubagentModel: (configuration: SubagentModelConfiguration) => Promise<void>
  setVisionModel: (configuration: VisionModelConfiguration | undefined) => Promise<void>
  setNotificationsEnabled: (enabled: boolean) => Promise<void>
  setShowNotificationContent: (enabled: boolean) => Promise<void>
  setConversationSkillImportEnabled: (enabled: boolean) => Promise<void>
  setClosePreference: (preference: CloseActionPreference | undefined) => Promise<void>
  setAppIconVariant: (variant: AppIconVariant) => Promise<void>
  flushProjectFilesFilter: () => Promise<void>
  setProjectFilesFilter: (filter: ProjectFilesFilterPreference | undefined) => Promise<void>
  setDefaultPermissionProfile: (profile: PermissionProfileId) => Promise<void>

  completeOnboarding: () => Promise<void>
  setPackageMirror: (mirror: PackageMirror) => Promise<void>
  setNetworkProxy: (settings: NetworkProxySettings) => Promise<void>
  setNotebookNetwork: (
    settings: NotebookNetworkSettings,
    baseAllowedDomains?: readonly string[],
    baseTrustedPrivateDestinations?: NotebookNetworkSettings['trustedPrivateDestinations'],
    revokeNetworkGrantIds?: readonly string[],
    baseline?: NotebookNetworkSettings
  ) => Promise<NotebookNetworkSettings>
}

type SettingsPreferencesCommands = Pick<
  Window['api']['settings'],
  | 'setReasoningEffort'
  | 'setNotificationsEnabled'
  | 'setShowNotificationContent'
  | 'setConversationSkillImportEnabled'
  | 'setClosePreference'
  | 'setAppIconVariant'
  | 'setProjectFilesFilter'
  | 'setDefaultPermissionProfile'
  | 'markOnboardingComplete'
  | 'setPackageMirror'
> &
  Partial<
    Pick<
      Window['api']['settings'],
      | 'getSettings'
      | 'setReviewerModel'
      | 'setPromptOptimizationModel'
      | 'setPromptOptimizationModel'
      | 'setSessionDetailsModel'
      | 'setSubagentModel'
      | 'setVisionModel'
      | 'setNetworkProxy'
      | 'setNotebookFolderRestrictionEnabled'
      | 'setNotebookNetwork'
    >
  >

type SettingsPreferencesSliceOptions = {
  getState: () => SettingsPreferencesState
  setState: (patch: Partial<SettingsPreferencesState>) => void
  getCommands: () => SettingsPreferencesCommands
  // False means a newer cross-transport snapshot is already authoritative.
  reconcileSnapshot: (snapshot: SettingsSnapshot) => boolean | void
  writeCoordinator: SettingsWriteCoordinator
}

const OPTIMISTIC_PREFERENCE_WRITES = [
  ['reasoningEffort', 'reasoningEffort'],
  ['sessionDetailsModel', 'sessionDetailsModel'],
  ['notificationsEnabled', 'notifications'],
  ['showNotificationContent', 'notificationContent'],
  ['conversationSkillImportEnabled', 'conversationSkillImport'],
  ['closePreference', 'closePreference'],
  ['appIconVariant', 'appIcon'],
  ['projectFilesFilter', 'projectFilesFilter'],
  ['defaultPermissionProfile', 'defaultPermissionProfile']
] as const satisfies ReadonlyArray<readonly [OptimisticPreferenceField, OptimisticSettingsWriteKey]>

export const omitInFlightOptimisticPreferences = <Patch extends Partial<SettingsPreferencesState>>(
  patch: Patch,
  hasPending: (key: OptimisticSettingsWriteKey) => boolean,
  acceptCommitted: (key: OptimisticSettingsWriteKey, value: unknown) => void
): Patch => {
  const next = { ...patch }
  for (const [field, key] of OPTIMISTIC_PREFERENCE_WRITES) {
    if (hasPending(key)) {
      acceptCommitted(key, next[field])
      delete next[field]
    }
  }
  return next
}

const SETTINGS_WRITE_ERRORS: Record<OptimisticSettingsWriteKey, SettingsWriteErrorCode> = {
  reasoningEffort: 'reasoning-effort',
  sessionDetailsModel: 'session-details-model',
  notifications: 'notifications',
  notificationContent: 'notification-content',
  conversationSkillImport: 'conversation-skill-import',
  closePreference: 'close-preference',
  appIcon: 'app-icon',
  projectFilesFilter: 'project-files-filter',
  defaultPermissionProfile: 'default-permission-profile'
}

// Owns renderer preference commands and their optimistic settlement. Core remains the sole owner of
// full Settings snapshots so every successful preference write still reconciles atomically.
export const createSettingsPreferencesSlice = ({
  getState,
  setState,
  getCommands,
  reconcileSnapshot,
  writeCoordinator
}: SettingsPreferencesSliceOptions): SettingsPreferencesActions => {
  const refreshAfterCommit = async (saved: Partial<SettingsPreferencesState>): Promise<void> => {
    const refresh = getCommands().getSettings
    if (refresh) {
      try {
        reconcileSnapshot(await refresh())
        return
      } catch (error) {
        console.warn('Settings saved, but the settings refresh failed.', error)
      }
    }
    // The command already persisted and applied this value. A failed read is not a failed save.
    setState(saved)
  }

  const runOptimisticWrite = async <Field extends OptimisticPreferenceField>(
    field: Field,
    key: OptimisticSettingsWriteKey,
    value: SettingsPreferencesState[Field],
    command: () => Promise<SettingsSnapshot>,
    consoleMessage: string
  ): Promise<void> => {
    const write = writeCoordinator.beginOptimistic(key, getState()[field])
    setState({ [field]: value } as Partial<SettingsPreferencesState>)

    try {
      const snapshot = await write.run(command)
      const isCurrent = write.isCurrent()
      const accepted = reconcileSnapshot(snapshot) !== false
      // Reconciliation records normalized defaults and authoritative clears. Do not replace
      // those with an omitted raw field from an older/untyped snapshot.
      const confirmedValue = write.complete(
        accepted && snapshot[field] !== undefined
          ? { value: snapshot[field] as unknown as SettingsPreferencesState[Field] }
          : undefined
      )
      if (!isCurrent) return
      setState({ [field]: confirmedValue } as Partial<SettingsPreferencesState>)
      write.succeed()
    } catch (error) {
      const confirmedValue = write.complete()
      if (write.isCurrent()) {
        setState({ [field]: confirmedValue } as Partial<SettingsPreferencesState>)
      }
      write.fail(SETTINGS_WRITE_ERRORS[key])
      console.error(consoleMessage, error)
    }
  }

  return {
    setSessionDetailsModel: async (configuration) => {
      setState({ sessionDetailsModelPending: true })
      try {
        await runOptimisticWrite(
          'sessionDetailsModel',
          'sessionDetailsModel',
          configuration,
          () => getCommands().setSessionDetailsModel!({ configuration }),
          'Failed to set Session details model'
        )
      } finally {
        if (!writeCoordinator.hasPending('sessionDetailsModel')) {
          setState({ sessionDetailsModelPending: false })
        }
      }
    },

    setReviewerModel: async (configuration) => {
      const write = writeCoordinator.begin('reviewerModel')
      setState({ reviewerModelPending: true })
      try {
        const snapshot = await getCommands().setReviewerModel!({ configuration })
        if (!write.isCurrent()) return
        reconcileSnapshot(snapshot)
        write.succeed()
      } catch (error) {
        write.fail('reviewer-model')
        console.error('Failed to set Reviewer model', error)
        const refresh = getCommands().getSettings
        if (refresh) {
          try {
            reconcileSnapshot(await refresh())
          } catch (refreshError) {
            console.error('Failed to refresh Settings after rejected Reviewer model', refreshError)
          }
        }
      } finally {
        if (write.isCurrent()) setState({ reviewerModelPending: false })
      }
    },

    setPromptOptimizationModel: async (configuration) => {
      const write = writeCoordinator.begin('promptOptimizationModel')
      setState({ promptOptimizationModelPending: true })
      try {
        const snapshot = await getCommands().setPromptOptimizationModel!({ configuration })
        if (!write.isCurrent()) return
        reconcileSnapshot(snapshot)
        write.succeed()
      } catch (error) {
        write.fail('prompt-optimization-model')
        console.error('Failed to set Prompt optimization model', error)
        const refresh = getCommands().getSettings
        if (refresh) {
          try {
            reconcileSnapshot(await refresh())
          } catch (refreshError) {
            console.error(
              'Failed to refresh Settings after rejected Prompt optimization model',
              refreshError
            )
          }
        }
      } finally {
        if (write.isCurrent()) setState({ promptOptimizationModelPending: false })
      }
    },

    setSubagentModel: async (configuration) => {
      const write = writeCoordinator.begin('subagentModel')
      setState({ subagentModelPending: true })
      try {
        const snapshot = await getCommands().setSubagentModel!({ configuration })
        if (!write.isCurrent()) return
        reconcileSnapshot(snapshot)
        write.succeed()
      } catch (error) {
        write.fail('subagent-model')
        console.error('Failed to set Subagent model', error)
        const refresh = getCommands().getSettings
        if (refresh) {
          try {
            reconcileSnapshot(await refresh())
          } catch (refreshError) {
            console.error('Failed to refresh Settings after rejected Subagent model', refreshError)
          }
        }
      } finally {
        if (write.isCurrent()) setState({ subagentModelPending: false })
      }
    },

    setVisionModel: async (configuration) => {
      const write = writeCoordinator.begin('visionModel')
      setState({ visionModelPending: true })
      try {
        const snapshot = await getCommands().setVisionModel!({ configuration })
        if (!write.isCurrent()) return
        reconcileSnapshot(snapshot)
        write.succeed()
      } catch (error) {
        write.fail('vision-model')
        console.error('Failed to set Vision model', error)
        const refresh = getCommands().getSettings
        if (refresh) {
          try {
            reconcileSnapshot(await refresh())
          } catch (refreshError) {
            console.error('Failed to refresh Settings after rejected Vision model', refreshError)
          }
        }
      } finally {
        if (write.isCurrent()) setState({ visionModelPending: false })
      }
    },

    setNotebookFolderRestrictionEnabled: async (enabled) => {
      const command = getCommands().setNotebookFolderRestrictionEnabled
      if (!command) throw new Error('Notebook folder policy is unavailable.')
      reconcileSnapshot(await command({ enabled }))
    },

    setReasoningEffort: (effort) =>
      runOptimisticWrite(
        'reasoningEffort',
        'reasoningEffort',
        effort,
        () => getCommands().setReasoningEffort({ effort }),
        'Failed to set reasoning effort'
      ),

    setNotificationsEnabled: (enabled) =>
      runOptimisticWrite(
        'notificationsEnabled',
        'notifications',
        enabled,
        () => getCommands().setNotificationsEnabled({ enabled }),
        'Failed to set notifications enabled'
      ),

    setShowNotificationContent: (enabled) =>
      runOptimisticWrite(
        'showNotificationContent',
        'notificationContent',
        enabled,
        () => getCommands().setShowNotificationContent({ enabled }),
        'Failed to set notification content visibility'
      ),

    setConversationSkillImportEnabled: (enabled) =>
      runOptimisticWrite(
        'conversationSkillImportEnabled',
        'conversationSkillImport',
        enabled,
        () => getCommands().setConversationSkillImportEnabled({ enabled }),
        'Failed to set conversation Skill import enabled'
      ),

    setClosePreference: (preference) =>
      runOptimisticWrite(
        'closePreference',
        'closePreference',
        preference,
        () => getCommands().setClosePreference({ preference }),
        'Failed to set close preference'
      ),

    setAppIconVariant: (variant) =>
      runOptimisticWrite(
        'appIconVariant',
        'appIcon',
        variant,
        () => getCommands().setAppIconVariant({ variant }),
        'Failed to set app icon variant'
      ),

    flushProjectFilesFilter: writeCoordinator.flushProjectFilesFilter,
    setProjectFilesFilter: async (filter) => {
      const current = getState().projectFilesFilter
      if (
        filter?.sourceMode === 'local' &&
        filter.localRootId &&
        current?.sourceMode === 'local' &&
        current.localRootId === filter.localRootId &&
        !writeCoordinator.hasPending('projectFilesFilter')
      )
        return
      await runOptimisticWrite(
        'projectFilesFilter',
        'projectFilesFilter',
        filter,
        () => getCommands().setProjectFilesFilter({ filter }),
        'Failed to set project files filter'
      )
    },

    setDefaultPermissionProfile: (profile) =>
      runOptimisticWrite(
        'defaultPermissionProfile',
        'defaultPermissionProfile',
        profile,
        () => getCommands().setDefaultPermissionProfile({ profile }),
        'Failed to set default permission profile'
      ),

    completeOnboarding: async () => {
      reconcileSnapshot(await getCommands().markOnboardingComplete())
    },

    setPackageMirror: async (mirror) => {
      const saved = await getCommands().setPackageMirror(mirror)
      await refreshAfterCommit({ packageMirror: isMirrorConfigured(saved) ? saved : undefined })
    },

    setNetworkProxy: async (networkProxy) => {
      const setNetworkProxy = getCommands().setNetworkProxy
      if (!setNetworkProxy) throw new Error('Network proxy settings are unavailable.')
      const saved = await setNetworkProxy(networkProxy)
      await refreshAfterCommit({ networkProxy: saved })
    },

    setNotebookNetwork: async (
      notebookNetwork,
      baseAllowedDomains,
      baseTrustedPrivateDestinations,
      revokeNetworkGrantIds,
      baseline
    ) => {
      const command = getCommands().setNotebookNetwork
      if (!command) throw new Error('Notebook network settings are unavailable.')
      const request: SetNotebookNetworkRequest = {
        ...notebookNetwork,
        ...(baseline
          ? {
              baseMode: baseline.mode ?? 'relaxed',
              baseStrictWhitelist: baseline.strictWhitelist ?? [],
              baseStrictWhitelistGroups: baseline.strictWhitelistGroups ?? []
            }
          : {}),
        ...(revokeNetworkGrantIds ? { revokeNetworkGrantIds } : {}),
        ...(baseTrustedPrivateDestinations === undefined ? {} : { baseTrustedPrivateDestinations }),
        ...(baseAllowedDomains === undefined ? {} : { baseAllowedDomains })
      }
      const saved = await command(request)
      await refreshAfterCommit({ notebookNetwork: saved })
      return saved
    }
  }
}
