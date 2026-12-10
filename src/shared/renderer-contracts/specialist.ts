import type {
  ContributionTemplateExportResult,
  SpecialistPackageReportSaveResult,
  SpecialistExportResult
} from '../specialist'
import type { SpecialistExportPreview, SpecialistExportRequest } from '@aipoch/specialists'
import type {
  BeginUploadTransferRequest,
  UploadTransferRequest,
  UploadTransferStatus
} from '../uploads'
import type {
  CreateSpecialistRequest,
  UpdateSpecialistRequest,
  SetSpecialistEnabledRequest,
  DuplicateSpecialistRequest,
  SpecialistCatalogSnapshot,
  SpecialistView,
  SetSessionSpecialistRequest,
  SetSessionSpecialistResponse,
  ResolveSessionSpecialistRequest,
  SessionSpecialistResolution,
  PendingSwitchBroadcast,
  CompletionHandoffLifecycleEvent,
  CompletionHandoffCommand
} from '../specialist'
import type {
  SpecialistPackageCandidatePreview,
  SpecialistPackageInstallRequest,
  SpecialistPackageInstallResult,
  SpecialistDeletePreview,
  SpecialistDeleteRequest,
  SpecialistDeleteResult
} from '@aipoch/specialists'
import type {
  AddMarketplaceSourceRequest,
  CancelMarketplaceCandidateRequest,
  GetMarketplaceReleaseRequest,
  InspectGitHubMarketplaceSourceRequest,
  ListMarketplaceRequest,
  MarketplaceDownloadProgress,
  MarketplaceInstallPreview,
  MarketplaceInstallRequest,
  MarketplaceInstallResult,
  MarketplaceSnapshot,
  MarketplaceSourceCandidate,
  MarketplaceSourceView,
  MarketplaceSpecialistRelease,
  PrepareMarketplaceInstallRequest,
  RemoveMarketplaceSourceRequest
} from '../specialist-marketplace'
import {
  callable,
  ELECTRON,
  LOCAL_METHOD,
  LOCAL_EVENT,
  WEB,
  type RemoveListener,
  EVENT,
  type AcpListener,
  ELECTRON_EVENT
} from './definition'

export const contracts = {
  'specialist.addMarketplaceSource': callable<
    (request: AddMarketplaceSourceRequest) => Promise<MarketplaceSourceView>
  >()('specialist', ['specialist:marketplace-source-add', LOCAL_METHOD]),
  'specialist.beginPackageUpload': callable<
    (request: BeginUploadTransferRequest) => Promise<UploadTransferStatus>
  >()('specialist', ['specialist:package-upload-begin']),
  'specialist.previewPackageUpload': callable<
    (request: UploadTransferRequest) => Promise<SpecialistPackageCandidatePreview>
  >()('specialist', ['specialist:package-upload-preview']),
  'specialist.abortPackageUpload': callable<(request: UploadTransferRequest) => Promise<void>>()(
    'specialist',
    ['specialist:package-upload-abort']
  ),
  'specialist.cancelHandoff': callable<(request: CompletionHandoffCommand) => Promise<void>>()(
    'specialist',
    ['specialist:cancel-handoff', LOCAL_METHOD]
  ),
  'specialist.cancelMarketplaceCandidate': callable<
    (request: CancelMarketplaceCandidateRequest) => Promise<void>
  >()('specialist', ['specialist:marketplace-candidate-cancel', WEB]),
  'specialist.cancelPackage': callable<
    (request: SpecialistPackageInstallRequest) => Promise<void>
  >()('specialist', ['specialist:package-cancel', WEB]),
  'specialist.create': callable<(request: CreateSpecialistRequest) => Promise<SpecialistView>>()(
    'specialist',
    ['specialist:create', LOCAL_METHOD]
  ),
  'specialist.delete': callable<
    (request: SpecialistDeleteRequest) => Promise<SpecialistDeleteResult>
  >()('specialist', ['specialist:delete', WEB]),
  'specialist.duplicate': callable<
    (request: DuplicateSpecialistRequest) => Promise<CreateSpecialistRequest>
  >()('specialist', ['specialist:duplicate', LOCAL_METHOD]),
  'specialist.exportContributionTemplate': callable<
    () => Promise<ContributionTemplateExportResult>
  >()('specialist', ['specialist:export-contribution-template', ELECTRON]),
  'specialist.exportSpecialist': callable<
    (request: SpecialistExportRequest) => Promise<SpecialistExportResult>
  >()('specialist', ['specialist:export-save', LOCAL_METHOD]),
  'specialist.getHandoffEvents': callable<
    (sessionId: string) => Promise<CompletionHandoffLifecycleEvent[]>
  >()('specialist', ['specialist:get-handoff-events', LOCAL_METHOD]),
  'specialist.getMarketplaceDownloadProgress': callable<
    (progressId?: string) => Promise<MarketplaceDownloadProgress | null>
  >()('specialist', ['specialist:marketplace-download-progress-get', LOCAL_METHOD]),
  'specialist.getMarketplaceRelease': callable<
    (request: GetMarketplaceReleaseRequest) => Promise<MarketplaceSpecialistRelease>
  >()('specialist', ['specialist:marketplace-release-get', WEB]),
  'specialist.inspectGitHubMarketplaceSource': callable<
    (request: InspectGitHubMarketplaceSourceRequest) => Promise<MarketplaceSourceCandidate>
  >()('specialist', ['specialist:marketplace-source-inspect-github', LOCAL_METHOD]),
  'specialist.installMarketplace': callable<
    (request: MarketplaceInstallRequest) => Promise<MarketplaceInstallResult>
  >()('specialist', ['specialist:marketplace-install', WEB]),
  'specialist.installPackage': callable<
    (request: SpecialistPackageInstallRequest) => Promise<SpecialistPackageInstallResult>
  >()('specialist', ['specialist:package-install', WEB]),
  'specialist.list': callable<() => Promise<SpecialistCatalogSnapshot>>()('specialist', [
    'specialist:list',
    WEB
  ]),
  'specialist.listMarketplace': callable<
    (request?: ListMarketplaceRequest) => Promise<MarketplaceSnapshot>
  >()('specialist', ['specialist:marketplace-list', WEB]),
  'specialist.onCatalogChanged': callable<(listener: () => void) => RemoveListener>()(
    'specialist',
    ['specialist:catalog-changed', EVENT]
  ),
  'specialist.onHandoffLifecycleEvent': callable<
    (listener: AcpListener<CompletionHandoffLifecycleEvent>) => RemoveListener
  >()('specialist', ['specialist:handoff-lifecycle-changed', LOCAL_EVENT]),
  'specialist.onMarketplaceDownloadProgress': callable<
    (listener: (progress: MarketplaceDownloadProgress) => void) => RemoveListener
  >()('specialist', ['specialist:marketplace-download-progress', ELECTRON_EVENT]),
  'specialist.onPendingSwitch': callable<
    (listener: AcpListener<PendingSwitchBroadcast>) => RemoveListener
  >()('specialist', ['specialist:pending-switch', ELECTRON_EVENT]),
  'specialist.prepareMarketplaceInstall': callable<
    (request: PrepareMarketplaceInstallRequest) => Promise<MarketplaceInstallPreview>
  >()('specialist', ['specialist:marketplace-install-prepare', WEB]),
  'specialist.previewDelete': callable<
    (request: { id: string }) => Promise<SpecialistDeletePreview>
  >()('specialist', ['specialist:delete-preview', WEB]),
  'specialist.previewExport': callable<
    (request: {
      specialistId: string
      includedSkillIds?: readonly string[]
    }) => Promise<SpecialistExportPreview>
  >()('specialist', ['specialist:export-preview', LOCAL_METHOD]),
  'specialist.removeMarketplaceSource': callable<
    (request: RemoveMarketplaceSourceRequest) => Promise<void>
  >()('specialist', ['specialist:marketplace-source-remove', LOCAL_METHOD]),
  'specialist.resolveSessionSpecialist': callable<
    (request: ResolveSessionSpecialistRequest) => Promise<SessionSpecialistResolution>
  >()('specialist', ['specialist:resolve-session-specialist', LOCAL_METHOD]),
  'specialist.retryHandoff': callable<(request: CompletionHandoffCommand) => Promise<unknown>>()(
    'specialist',
    ['specialist:retry-handoff', LOCAL_METHOD]
  ),
  'specialist.savePackageReport': callable<
    (request: SpecialistPackageInstallRequest) => Promise<SpecialistPackageReportSaveResult>
  >()('specialist', ['specialist:package-report-save', ELECTRON]),
  'specialist.selectPackage': callable<
    () => Promise<{ cancelled: true } | SpecialistPackageCandidatePreview>
  >()('specialist', ['specialist:package-select', ELECTRON]),
  'specialist.setEnabled': callable<
    (request: SetSpecialistEnabledRequest) => Promise<SpecialistView>
  >()('specialist', ['specialist:set-enabled', WEB]),
  'specialist.setSessionSpecialist': callable<
    (request: SetSessionSpecialistRequest) => Promise<SetSessionSpecialistResponse>
  >()('specialist', ['specialist:set-session-specialist', WEB]),
  'specialist.update': callable<(request: UpdateSpecialistRequest) => Promise<SpecialistView>>()(
    'specialist',
    ['specialist:update', WEB]
  )
} as const
