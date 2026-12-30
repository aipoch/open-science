import type { ImageVendorId } from '../../../shared/image-model-settings'
import type { SpeechVendorId } from '../../../shared/speech-model-settings'
import type { ComputeAccountProvider } from '../../../shared/compute-accounts'
import type {
  EnvironmentCheckId,
  EnvironmentCheckItem,
  ConnectorTemplateDefinition
} from '../../../shared/settings'
import type { CreateSpecialistInput } from '@aipoch/specialists'

export type NavigationView = 'home' | 'library' | 'marketplace' | 'workspace'
export type ResourceCenterIntent = {
  settingsOrigin?: { view: NavigationView; route: SettingsRoute }
} & (
  | { resource: 'marketplace'; teamCaseId?: string; teamSource?: boolean }
  | { resource: 'connectors'; view?: ConnectorsView }
  | { resource: 'skills'; skillId?: string; teamSkillId?: string; teamMarketplace?: boolean }
  | { resource: 'specialists'; specialistId?: string; specialistKind?: 'builtin' | 'edit' }
)

export type ArchivedView = { kind: 'list' } | { kind: 'project'; projectId: string }

export const computeTargetAddLabels = {
  hosted: 'Add Hugging Face Jobs target',
  modal: 'Add Modal Sandbox target',
  kubernetes: 'Add Kubernetes target',
  ray: 'Add Ray Jobs target'
} as const
export type ComputeTargetBackend = keyof typeof computeTargetAddLabels
export function computeAccountProviderForBackend(
  backend: ComputeTargetBackend
): ComputeAccountProvider | undefined {
  if (backend === 'hosted') return 'hugging-face'
  if (backend === 'modal') return 'modal'
  return undefined
}
export type ComputeTargetEditorView = {
  kind: 'target-editor'
  backend: ComputeTargetBackend
  providerId?: string
}

export type ComputeView =
  | ComputeTargetEditorView
  | { kind: 'list' }
  | { kind: 'add' }
  | {
      kind: 'detail'
      providerId: string
      authenticationFocus?: import('@aipoch/compute').ComputeAuthenticationErrorCode
      authenticationRequestId?: number
    }

export type CredentialsServiceId =
  'github' | 'literature' | 'openalex' | 'unpaywall' | 'hugging-face' | 'modal' | 'ray'

export type CredentialsView =
  | { kind: 'list' }
  | { kind: 'service'; serviceId: CredentialsServiceId }
  | { kind: 'create' }
  | { kind: 'credential'; id: string }

export type ConnectorsView =
  | { kind: 'list'; recoveryConnectorId?: string }
  | { kind: 'detail'; id: string }
  | {
      kind: 'add'
      transport: 'local' | 'remote'
      template?: ConnectorTemplateDefinition
      credentialView?: 'create'
    }
  | { kind: 'edit'; id: string; credentialView?: 'create' }
  | { kind: 'import' }
  | { kind: 'export'; id: string }

export type MemoryView =
  { kind: 'list' } | { kind: 'create' } | { kind: 'edit'; categoryId: string }

export type SkillsView =
  | SkillMarketplaceView
  | { kind: 'list' }
  | { kind: 'detail'; id: string }
  | { kind: 'create' }
  | { kind: 'edit'; id: string }
  | { kind: 'import' }
  | { kind: 'import-agent-home' }
  | { kind: 'upload' }

export type SpecialistsView =
  | { kind: 'list' }
  | { kind: 'create'; draft?: CreateSpecialistInput }
  | { kind: 'edit'; id: string }
  | { kind: 'export'; id: string }
  | { kind: 'import' }
  | { kind: 'builtin'; id: string }
  | SpecialistMarketplaceView

export type TagsView =
  { kind: 'list'; tagId?: string } | { kind: 'create' } | { kind: 'edit'; tagId: string }

export type ModelView =
  | ClassificationView
  | SpeechServicesView
  | ImageServicesView
  | { kind: 'list'; recoveryProviderId?: string; recoveryModel?: string }
  | { kind: 'local-models'; focus?: 'research-narration' }
  // Without a provider kind the Add provider picker is shown; picking one opens the seeded form.
  | { kind: 'create'; providerKindKey?: string }
  | { kind: 'edit'; providerId: string }

export type SkillMarketplaceView =
  | { kind: 'marketplace' }
  | { kind: 'marketplace-batch' }
  | { kind: 'marketplace-sources' }
  | {
      kind: 'marketplace-detail'
      id: string
      displayName: string
      snapshotId: string
      sourceId?: string
    }

export type SpecialistMarketplaceView =
  | { kind: 'marketplace' }
  | { kind: 'marketplace-sources' }
  | {
      kind: 'marketplace-release'
      sourceId: string
      sourceName?: string
      sourceTrust?: 'official' | 'user-approved'
      id: string
      version: string
      installedVersion?: string
      updateAvailable?: boolean
      /** One-shot card action; ordinary details navigation never starts installation. */
      installRequested?: boolean
    }

export type SpeechServicesView =
  | { kind: 'speech-services' }
  | { kind: 'speech-service-create'; vendorId?: SpeechVendorId | 'custom' }
  | { kind: 'speech-service-edit'; serviceId: string }

export type ImageServicesView =
  | { kind: 'image-services' }
  | { kind: 'image-service-create'; vendorId?: ImageVendorId | 'custom' }
  | { kind: 'image-service-edit'; serviceId: string }

export type ClassificationView =
  | { kind: 'classification' }
  | { kind: 'classification-create' }
  | { kind: 'classification-edit'; serviceId: string }

export type SettingsPanelId =
  | 'model'
  | 'agent'
  | 'skills'
  | 'connectors'
  | 'specialists'
  | 'memory'
  | 'tags'
  | 'compute'
  | 'permissions'
  | 'credentials'
  | 'archived'
  | 'usage'
  | 'general'
  | 'appearance'
  | 'notifications'
  | 'storage'
  | 'network'
  | 'runtimes'
  | 'team'
  | 'browser'
  | 'remote-control'

export type NetworkView = { kind: 'list' | 'mirror' | 'proxy' | 'domains' }

// A Settings history entry contains only the active panel's state. This sum type prevents unrelated
// panel views from forming impossible combinations or leaking into every navigation transition.
export type SettingsRoute = {
  [Panel in SettingsPanelId]: Panel extends 'browser'
    ? { panel: Panel; target?: string }
    : Panel extends 'skills'
      ? { panel: Panel; view: SkillsView }
      : Panel extends 'model'
        ? { panel: Panel; view: ModelView }
        : Panel extends 'connectors'
          ? { panel: Panel; view: ConnectorsView }
          : Panel extends 'network'
            ? { panel: Panel; view: NetworkView }
            : Panel extends 'compute'
              ? { panel: Panel; view: ComputeView }
              : Panel extends 'credentials'
                ? { panel: Panel; view: CredentialsView }
                : Panel extends 'specialists'
                  ? { panel: Panel; view: SpecialistsView }
                  : Panel extends 'archived'
                    ? { panel: Panel; view: ArchivedView }
                    : Panel extends 'memory'
                      ? { panel: Panel; view: MemoryView }
                      : Panel extends 'tags'
                        ? { panel: Panel; view: TagsView }
                        : { panel: Panel }
}[SettingsPanelId]

export const INITIAL_SETTINGS_ROUTE: SettingsRoute = {
  panel: 'general'
}

export const settingsPanelRoute = (panel: SettingsPanelId): SettingsRoute => {
  switch (panel) {
    case 'skills':
    case 'model':
    case 'connectors':
    case 'network':
    case 'compute':
    case 'credentials':
    case 'specialists':
    case 'archived':
    case 'memory':
    case 'tags':
      return { panel, view: { kind: 'list' } }
    default:
      return { panel }
  }
}

const AGENT_REPAIR_CHECK_IDS: readonly EnvironmentCheckId[] = ['agent', 'install-network', 'system']

export const isAgentRepairCheck = (id: EnvironmentCheckId): boolean =>
  AGENT_REPAIR_CHECK_IDS.includes(id)

export const getEnvironmentRepairPanel = (
  failures: readonly EnvironmentCheckItem[]
): Extract<SettingsPanelId, 'agent' | 'storage'> | undefined => {
  // Storage must be writable before runtime repair can persist its result, so it always wins.
  if (failures.some((failure) => failure.id === 'storage')) return 'storage'

  return failures.some((failure) => isAgentRepairCheck(failure.id)) ? 'agent' : undefined
}
