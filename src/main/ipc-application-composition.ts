import { createSessionJobHistoryReader } from './compute/job-repository'
import { readImportedComputeJobs, readImportedFilm } from './session-package/stored-origin'
import { createFilmFileAccess } from './research-video/stored-presentation'
import { composeImageTasks } from './composition/image-tasks'
import { RestrictedInferenceRunner } from './acp/restricted-inference-runner'
import { RestrictedInferencePool } from './acp/restricted-inference-pool'
import { PromptOptimizationService } from './projects/prompt-optimization'
import { ScheduleRunSessions } from './schedules/run-session'
import { ScheduleMcp } from './schedules/mcp'
import { ScheduleManagement } from './schedules/management'
import { ScheduleRepository } from './schedules/repository'
import { ScheduleDispatcher } from './schedules/dispatcher'
import { createScheduleExecution } from './schedules/execution'
import { getProjectDbClient } from './projects/prisma-client'
import { resolveConfigRoot as scheduleConfigRoot, resolveDataRoot } from './storage-root'
import { composeResearchFilm } from './composition/research-film'
import { composeImageModel } from './composition/image-model'
import { createDictationOwner } from './dictation/owner'
import { selectDictationEngines, whisperRevision } from './dictation/models'
import { createLocalModelOwner, createLocalModelApi } from './local-models/owner'
import { registerLocalModelIpcHandlers } from './desktop-surface-declarations'
import { type DiagnosticOperation } from '@aipoch/diagnostics/node'
import type { ArtifactReproducibilityCheckState } from '../shared/artifact-reproducibility'
import type { SessionSummary } from '../shared/session-persistence'
import { type AppIconPreview, type AppIconVariant } from '../shared/settings'
import type { UploadTransferProgress } from '../shared/uploads'
import type { ReadProjectFileRequest, UploadProjectFileRequest } from '../shared/project-files'
import { createAcpRuntime } from './acp/runtime-composition'
import type { ApplicationCommandComposition } from './application-command-composition-contract'
import { createApplicationEventModule, type ApplicationEventSource } from './application-events'
import { type ApplicationModuleBuilder } from './application-runtime'
import { ArchiveCoordinator } from './archive/coordinator'
import { composeAgentActivation } from './composition/agent-activation'
import { composeAgentCompletion, composeAgentWorkflows } from './composition/agent-completion'
import { composeAgentControls } from './composition/agent-controls'
import { composeAgentRuntime } from './composition/agent-runtime'
import { registerApplicationCommandComposition } from './composition/application-commands'
import { composeArtifactSurfaces } from './composition/artifact-surfaces'
import { composeBackendLifecycle } from './composition/backend-lifecycle'
import { composeBackgroundResults } from './composition/background-results'
import { composeCommandDependencies } from './composition/command-dependencies'
import { composeComputeAdmission, composeComputeServices } from './composition/compute'
import type { ComputeHandlers } from './compute/handler-contract'
import { composeComputeRecovery } from './composition/compute-recovery'
import { composeConnectorRecovery, composeConnectors } from './composition/connectors'
import { composeResearchSources } from './composition/research-sources'
import { composeDelegation } from './composition/delegation'
import { composeDesktopUtilities } from './composition/desktop-utilities'
import { composeDocumentReading } from './composition/document-reading'
import { composeHandoff, composeStorageHandoff } from './composition/handoff'
import { composeManagedFiles } from './composition/managed-files'
import { toPptxDraftChangedEvent } from './pptx-edit/draft-summary'
import { composeNotebookBridge } from './composition/notebook-bridge'
import { composeNotebookRuntime } from './composition/notebook-runtime'
import { composeNotebookSurfaces } from './composition/notebook-surfaces'
import { composeNotifications } from './composition/notifications'
import { composeProjectLifecycle, composeProjectRecovery } from './composition/project-lifecycle'
import { composeResearchCatalog } from './composition/research-catalog'
import { registerReviewerComposition } from './composition/reviewer'
import { composeSessionAuthority } from './composition/session-authority'
import { composeSessionFoundation } from './composition/session-foundation'
import {
  composeSessionPackageSurfaces,
  composeSessionPackages
} from './composition/session-packages'
import { composeSessionProjection } from './composition/session-projection'
import { composeSessionSurfaces } from './composition/session-surfaces'
import { composeSettingsBootstrap } from './composition/settings-bootstrap'
import { composeSettingsEffects } from './composition/settings-effects'
import { composeSideChat } from './composition/side-chat'
import {
  composeSessionSpecialists,
  composeSpecialistCatalog,
  composeSpecialistPackages
} from './composition/specialists'
import { composeStorageStartup } from './composition/storage-startup'
import { composeUploadStorage } from './composition/upload-storage'
import { SessionEnabledComputeHostsOwner } from './compute/session-enabled-hosts-owner'
import {
  createConnectorApprovalElectronSurface,
  createCoreElectronSurfaces,
  createElectronSurfaceAdapter
} from './desktop-surface-declarations'
import { LocalePreferenceOwner } from './locale/owner'
import { netFetchStandard } from './network-fetch'
import { TeamCaseService } from './session-package/team-cases'
import { CaseAttachmentPreviews } from './session-package/case-attachments'
import { createManagedPreviewProtocolHandler } from './managed-preview-handler'
import { certifyNativeShell } from './notebook/native-shell-certification'
import { runPackagedWsl2RestartCertification } from './wsl/wsl2-packaged-restart-certification'
import { wsl2BashPreviewStatus } from './wsl/wsl2-preview-gate'
import { runtimeMetadata } from './runtime-metadata'
import { uploadProjectFile } from './web-service/project-file-upload'

import {
  createQuitPreparation,
  QUIT_SHUTDOWN_BUDGET_MS,
  type ShutdownStepOutcome
} from './lifecycle-shutdown'
import { type NativeTranslator } from './locale/main-process-messages'
import type { PreviewProtocolRegistrar } from './managed-preview-protocol'
import { TaskNotificationService } from './notifications/task-notifications'
import { PermissionApprovalPresence } from './permission-approval-presence'
import { installRendererBroadcastEventHub } from './renderer-broadcast'
import {
  type ElectronRuntimeAdapterInterfaces,
  type NamedElectronSurfaceAdapter
} from './runtime-electron-wiring'
import { type SessionDeletion } from './session-persistence/coordinator'
import {
  createWebSessionPersistenceFlush,
  type RendererSessionPersistenceFlushPolicy,
  type RendererSessionPersistenceSurface
} from './session-persistence/flush-protocol'
import type { SettingsDocumentStore } from './settings/document-store'
import type { WindowSettingsCapabilities } from './settings/service-capabilities'
import { createSessionAttachmentHandler } from './session-package/agent-attachments'
import { detectActiveSessions } from './storage/detect-active'
import {
  isMigrationInProgress,
  isMigrationPending,
  withDataRootWrite
} from './storage/migration-state'
import type { TaskControlPorts } from './tasks/task-control-ports'
import type { TaskAgentPort } from './tasks/task-runner'
import { readProjectFile } from './tasks/project-files'
import type { TrayNavigationSession } from './tray-navigation'
import { defaultOcrLanguagesForLocale } from '../shared/local-models'

export type IpcRegistrationOptions = {
  notificationDelivery?: (
    translate: NativeTranslator
  ) => import('./notifications/desktop-delivery').DesktopNotificationDelivery
  mainEntryPath: string
  // Startup and the application runtime share one settings.json transaction owner. Tests and
  // non-desktop compositions may omit it and receive the existing default store.
  settingsStore?: SettingsDocumentStore
  translate?: NativeTranslator
  localeOwner?: LocalePreferenceOwner
  systemLanguageTags?: readonly string[]
  reportOfficePreviewState?: (
    clientId: string,
    state: import('../shared/office-preview').OfficePreviewRuntimeState
  ) => void
  canRequestCredential?: () => boolean
  reportMarketplaceProgress?: (
    clientId: string,
    progress: import('../shared/specialist-marketplace').MarketplaceDownloadProgress
  ) => void
  reportReproducibilityCheck?: (clientId: string, state: ArtifactReproducibilityCheckState) => void
  reportUploadProgress?: (clientId: string, progress: UploadTransferProgress) => void
  managedPreviewProtocol?: PreviewProtocolRegistrar
  // Headless web-serve launches (--serve) have no local desktop user; task notifications are
  // disabled there by contract, not just incidentally via Notification.isSupported().
  headless?: boolean
  // Applies a newly-selected app-icon variant to the window + dock/taskbar and the Windows tray.
  // Supplied by the desktop startup path; absent in web/headless mode (no local window to re-skin).
  onAppIconVariantChanged?: (variant: AppIconVariant) => void
  // Renders the built-in icon variants to preview data URLs for the Appearance picker.
  listAppIconPreviews?: () => AppIconPreview[]
  // Flushes renderer-owned Session/Preview state after backend teardown and before an in-place
  // handoff (update install or data-root switch). Desktop startup supplies the late-bound window.
  confirmRendererDurability?: (
    policy?: RendererSessionPersistenceFlushPolicy,
    surface?: RendererSessionPersistenceSurface
  ) => Promise<boolean>
  notifyRendererDurabilityAborted?: () => void
  // Retained as an explicit startup marker while the app owns the only handoff composition.
  handoffRuntime?: 'production'
}

export type ApplicationRuntimeInterfaces = {
  fetchPreview: (request: Request, remote?: boolean) => Promise<Response>
  openSessionPackageFile: (path: string | null) => void
  beginBrowserPackageImport: (url: unknown, cancelled?: boolean) => Promise<void>
  cancelBrowserPackageImport: (id: string) => Promise<void>
  packageOperationSnapshot: () =>
    import('../shared/session-package').PackageOperationSnapshot | null
  startBrowserPackageImportDiscovery: (port?: number) => Promise<void>
  applicationCommands: Pick<
    ApplicationCommandComposition,
    'localWeb' | 'remoteWeb' | 'task' | 'desktop' | 'beginStopping' | 'holdUpdateAdmission'
  >
  applicationEvents: ApplicationEventSource
  // Independent of whether the compatible engine and model have been downloaded.
  dictationAvailable: boolean
  permissionApprovalPresence: PermissionApprovalPresence
  bindRemoteAccess: ApplicationCommandComposition['bindRemoteAccess']
  taskNotifications: Pick<
    TaskNotificationService,
    'setActivationHandler' | 'setAttentionHandlers' | 'setPendingOpenSession'
  >
  notificationInbox: Pick<
    import('./notifications/notification-inbox-controller').NotificationInboxController,
    'configureDesktop' | 'syncViewState' | 'handleAppFocus' | 'handleWindowCreated' | 'refreshBadge'
  >
  settingsService: WindowSettingsCapabilities
  initializeDesktopKiloDefaults: (upgrading: boolean) => Promise<void>
  commitClosePreference: (
    preference: Parameters<WindowSettingsCapabilities['setClosePreference']>[0]
  ) => Promise<void>
  taskAgent: TaskAgentPort
  taskNotebook: Pick<
    import('./notebook/runtime-service').NotebookRuntimeService,
    'inspectTaskExecution' | 'readAgentRunIndex' | 'readAgentRun'
  >
  sessionFilms: import('./web-service/session-film').SessionFilmPorts
  taskNotebookEnvironment: import('./notebook/environment-lifecycle-workflows').ManagedNotebookSetup
  taskNotebookRuntimes: import('./web-service/task-api').TaskNotebookRuntimes
  taskControls: TaskControlPorts
  computePreferences: Pick<SessionEnabledComputeHostsOwner, 'withReservation' | 'set'>
  computeHosts?: Pick<ComputeHandlers, 'list' | 'save' | 'probe' | 'delete' | 'deletionStatus'>
  sessionDeletionCapability: Pick<SessionDeletion, 'setSessionDeletionHandlers'>
  archiveCapability: Pick<ArchiveCoordinator, 'isSessionAvailableById' | 'setMarkReadSessions'>
  detectActiveSessions: () => ReturnType<typeof detectActiveSessions>
  listTrayNavigationSessions: () => Promise<readonly TrayNavigationSession[]>
  prepareDesktopUpdate: import('./update/strategy').InstallGate
  inspectDesktopUpdate: (
    signal?: AbortSignal
  ) => Promise<import('./update/strategy').InstallReadiness>
  abortDesktopUpdate: () => void
  hasActivePackageTransfer: () => boolean
  hasActiveReviewerWork: () => boolean
  getActiveSettingsInstallId: () => string | undefined
  holdSettingsInstallAdmission: () => () => void
  prepareForQuit: () => Promise<Extract<ShutdownStepOutcome, 'completed' | 'timeout' | 'failed'>>
  abortQuitPreparation: () => void
}

type ApplicationModuleInterfaces = ApplicationRuntimeInterfaces & {
  readonly electronAdapters: ElectronRuntimeAdapterInterfaces
}

export type IpcRegistration = ApplicationRuntimeInterfaces & {
  dispose: () => Promise<void>
}

// Constructs application-owned modules and their narrow Electron adapter interfaces. The factory does
// not register a channel or protocol; transport installation happens only after construction succeeds.
export const createApplicationModules = async (
  {
    mainEntryPath,
    settingsStore,
    managedPreviewProtocol,
    headless = false,
    translate: suppliedTranslator,
    localeOwner: suppliedLocaleOwner,
    systemLanguageTags,
    reportUploadProgress,
    reportOfficePreviewState,
    canRequestCredential,
    reportMarketplaceProgress,
    reportReproducibilityCheck,
    notificationDelivery,
    onAppIconVariantChanged,
    listAppIconPreviews,
    confirmRendererDurability = () => Promise.resolve(true),
    notifyRendererDurabilityAborted = () => undefined
  }: IpcRegistrationOptions,
  modules: ApplicationModuleBuilder,
  composition: DiagnosticOperation
): Promise<ApplicationModuleInterfaces> => {
  const beforeComputeAdapters: NamedElectronSurfaceAdapter[] = []
  const beforeAcpAdapters: NamedElectronSurfaceAdapter[] = []
  const afterAcpAdapters: NamedElectronSurfaceAdapter[] = []
  let surfaceAdapters = beforeComputeAdapters
  const declareElectronAdapter = (name: string, install: () => void | (() => void)): void => {
    surfaceAdapters.push(createElectronSurfaceAdapter(name, install))
  }
  const applicationEvents = await modules.add(
    installRendererBroadcastEventHub,
    createApplicationEventModule
  )
  const permissionApprovalPresence = new PermissionApprovalPresence()
  const webSessionPersistenceFlush = createWebSessionPersistenceFlush(applicationEvents)
  // Session reads and permission scope validation both need a late-bound view of ACP ownership:
  // startup runs before the runtime exists, while later reads must preserve live prompt state.
  const runtimeRef: { current: ReturnType<typeof createAcpRuntime> | undefined } = {
    current: undefined
  }
  const settingsBootstrap = await composeSettingsBootstrap({
    applicationEvents,
    permissionApprovalPresence,
    getRuntimeRef: () => runtimeRef,
    getSpecialistDomain: () => specialistCatalog.specialistDomain,
    getSpecialistService: () => specialistCatalog.specialistService,
    mainEntryPath,
    settingsStore,
    headless,
    modules
  })
  // The temporary in-process desktop path supplies its early startup owner. Node creates the
  // same owner against the existing serialized settings store; never introduce another writer.
  const localeOwner =
    suppliedLocaleOwner ??
    new LocalePreferenceOwner(
      systemLanguageTags ?? [runtimeMetadata().locale],
      settingsBootstrap.settingsRepository,
      (await settingsBootstrap.settingsRepository.getSettings()).localePreference
    )
  const translate = suppliedTranslator ?? localeOwner.t.bind(localeOwner)
  if (!suppliedLocaleOwner) {
    await modules.add(undefined, () => {
      const unsubscribe = localeOwner.subscribe((snapshot) =>
        applicationEvents.publish('locale:changed', snapshot)
      )
      return {
        name: 'locale-events',
        capability: undefined,
        rollback: unsubscribe,
        dispose: unsubscribe
      }
    })
  }
  const storageStartup = await composeStorageStartup({
    applicationEvents,
    ...settingsBootstrap,
    composition
  })
  const uploadStorage = await composeUploadStorage({ storageStartup })
  const backgroundResults = await composeBackgroundResults({
    applicationEvents,
    ...settingsBootstrap,
    runtimeRef,
    getSessionRepository: () => sessionFoundation.sessionRepository,
    getSessionPersistenceCoordinator: () => sessionAuthority.sessionPersistenceCoordinator,
    getNotebookCommands: () => notebookRuntime.notebookCommands,
    getJobRepository: () => computeAdmission.jobRepository,
    getHostRepository: () => computeAdmission.hostRepository,
    modules
  })
  const sessionFoundation = await composeSessionFoundation({
    ...settingsBootstrap,
    runtimeRef,
    modules
  })
  const imageModel = await composeImageModel({
    managedFileVersionService: uploadStorage.managedFileVersionService,
    ...settingsBootstrap,
    ...sessionFoundation,
    modules
  })
  const filmFileAccess = createFilmFileAccess()
  const sessionPackages = await composeSessionPackages({
    filmFileAccess,
    ...settingsBootstrap,
    ...storageStartup,
    uploadRepository: uploadStorage.uploadRepository,
    ...sessionFoundation,
    getDetectSessionExportBlockingSessions: () =>
      projectLifecycle.detectSessionExportBlockingSessions,
    listSpecialists: () => specialistCatalog.specialistService.listCatalog(),
    getSpecialistPackages: () => specialistPackages.specialistPackageService,
    getSessionExportOwners: () => ({
      archiveCoordinator: projectLifecycle.archiveCoordinator,
      sessionPersistenceCoordinator: sessionAuthority.sessionPersistenceCoordinator,
      notebookService: notebookRuntime.notebookService
    }),
    readImageTasks: (scope) => imageTasks.list(scope, true),
    modules
  })
  const managedFiles = composeManagedFiles({
    projectRepository: sessionPackages.projectRepository,
    packageAttachments: sessionPackages.sessionPackageService.packageAttachments,
    openCaseAttachment: (ownerId, path) => caseAttachments.openFile(ownerId, path),
    ...settingsBootstrap,
    managedFileVersionService: uploadStorage.managedFileVersionService,
    ...sessionFoundation,
    getNotebookInputRegistry: () => sessionAuthority.notebookInputRegistry,
    isSceneVideoFile: (file) => researchFilm.researchVideoPresentation.isSceneVideoFile(file),
    captureImageGenerationPreviewScope: (request) =>
      notebookBridge.notebookRpcServer.captureImageGenerationPreviewScope(request),
    // Catalog access begins after composition, sharing the application's sole Literature owner.
    readLiteratureItems: (itemIds) => researchCatalog.literatureCatalog.getMany(itemIds)
  })
  managedFiles.pptxDrafts.subscribe((event) =>
    applicationEvents.publish('pptx-draft:changed', toPptxDraftChangedEvent(event))
  )
  const sessionAuthority = await composeSessionAuthority({
    uploadRepository: uploadStorage.uploadRepository,
    managedFileVersionService: uploadStorage.managedFileVersionService,
    runtimeRef,
    ...sessionFoundation,
    ...sessionPackages,
    ...managedFiles,
    getDelegatedWorkRef: () => delegation.delegatedWorkRef,
    composition
  })
  // Both packaged probes launch through the real sandbox. Managed files must have
  // installed the folder grant repository before the sandbox can check its revision.
  const shellCertification = {
    appPackaged: runtimeMetadata().packaged,
    headless,
    storageRoot: sessionAuthority.configRoot,
    environment: process.env,
    processSandbox: settingsBootstrap.notebookNetworkSandbox
  }
  await certifyNativeShell(shellCertification)
  await runPackagedWsl2RestartCertification({
    ...shellCertification,
    platform: process.platform,
    arch: process.arch,
    previewAvailable: wsl2BashPreviewStatus().available
  })
  const restrictedInferencePool = await modules.add(sessionAuthority.configRoot, (configRoot) => {
    const pool = new RestrictedInferencePool(configRoot, runtimeMetadata().version)
    return {
      name: 'restricted-inference-pool',
      capability: pool,
      start: () => pool.sweepStaleProfiles(),
      dispose: async () => {
        await pool.shutdown()
      }
    }
  })
  const documentReading = await composeDocumentReading({
    restrictedInferencePool,
    sessionPackageService: sessionPackages.sessionPackageService,
    applicationEvents,
    pdfUploadImporter: uploadStorage.pdfUploadImporter,
    uploadRepository: uploadStorage.uploadRepository,
    ...sessionFoundation,
    ...managedFiles,
    ...sessionAuthority,
    modules,
    settingsService: settingsBootstrap.settingsService,
    defaultOcrLanguages: () => defaultOcrLanguagesForLocale(localeOwner.snapshot().locale)
  })
  const optimizationRunner = new RestrictedInferenceRunner({
    restrictedInferencePool,
    appVersion: runtimeMetadata().version,
    configRoot: sessionAuthority.configRoot,
    profileNamespace: 'prompt-optimization',
    taskOnly: true,
    allowNativeCodexSubscription: true,
    resolveTarget: (target, context) =>
      settingsBootstrap.settingsService.resolveExplicitAgentBackend(target, context)
  })
  await modules.add({ optimizationRunner }, ({ optimizationRunner: runner }) => ({
    name: 'prompt-optimization',
    capability: undefined,
    start: () => runner.sweepStaleProfiles(),
    dispose: () => runner.shutdown()
  }))
  const promptOptimization = new PromptOptimizationService({
    getProject: (id) => sessionPackages.projectRepository.get(id),
    resolveTarget: settingsBootstrap.resolveSessionAgentTarget,
    runner: optimizationRunner
  })
  const imageTasks = await composeImageTasks({
    imageModel,
    managedFiles,
    sessionAuthority,
    sessionRepository: sessionFoundation.sessionRepository,
    modules
  })
  const notifications = composeNotifications({
    surfaceAdapters,
    settingsBootstrap,
    storageStartup,
    sessionAuthority,
    notificationDelivery,
    headless,
    translate
  })
  const researchFilm = await composeResearchFilm({
    translate,
    currentLocale: () => localeOwner.snapshot().locale,
    applicationEvents,
    taskNotifications: notifications.taskNotifications,
    previewResources: managedFiles.previewResources,
    uploadVersions: uploadStorage.managedFileVersionService,
    ...settingsBootstrap,
    ...sessionFoundation,
    ...sessionAuthority,
    filmFileAccess,
    readSessionJobs: createSessionJobHistoryReader(
      () => getProjectDbClient(sessionAuthority.configRoot),
      (scope) => readImportedComputeJobs(resolveDataRoot(), scope)
    ),
    loadImportedFilm: (request, options) =>
      readImportedFilm(resolveDataRoot(), sessionAuthority.configRoot, request, options),
    modules
  })
  const engines = selectDictationEngines()
  const speechModels = engines.recognized.length
    ? createLocalModelOwner({
        namespace: 'speech-recognition',
        revisions: engines.recommended ? [engines.recommended] : [],
        recognizedRevisions: engines.recognized,
        requireRecommendedRevision: true
      })
    : undefined
  const whisper =
    speechModels &&
    createLocalModelOwner({
      namespace: 'speech-recognition-whisper',
      revisions: engines.recommended ? [whisperRevision] : [],
      recognizedRevisions: [whisperRevision],
      requireRecommendedRevision: true
    })
  const dictation =
    engines.recommended && speechModels ? createDictationOwner(speechModels, whisper) : undefined
  if (speechModels)
    await modules.add(speechModels, (owner) => ({
      name: 'composer-dictation',
      capability: undefined,
      dispose: async () => {
        if (dictation) await dictation.close()
        else await Promise.all([owner.close(), whisper?.close()])
      }
    }))
  const localModels = createLocalModelApi(
    documentReading.localModelOwner,
    documentReading.localTranslationModels,
    documentReading.ocrModels,
    researchFilm.researchNarrationModels,
    researchFilm.videoExportModels,
    speechModels,
    whisper
  )
  declareElectronAdapter('local-models', () =>
    registerLocalModelIpcHandlers(localModels, dictation)
  )
  const scheduleRepository = new ScheduleRepository(() => getProjectDbClient(scheduleConfigRoot()))
  const projectLifecycle = composeProjectLifecycle({
    imageTasks,
    promptOptimization,
    scheduleRepository,
    applicationEvents,
    ...storageStartup,
    uploadRepository: uploadStorage.uploadRepository,
    managedFileVersionService: uploadStorage.managedFileVersionService,
    runtimeRef,
    ...backgroundResults,
    ...sessionFoundation,
    ...sessionPackages,
    ...managedFiles,
    ...sessionAuthority,
    getNotebookService: () => notebookRuntime.notebookService,
    clearSessionCredentials: (sessionId) =>
      connectors.credentialRequestBroker.clearSession(sessionId)
  })
  const sessionProjection = composeSessionProjection({
    ...settingsBootstrap,
    ...sessionFoundation,
    ...sessionAuthority,
    ...projectLifecycle
  })
  const backendTeardownOwnedByCoordinator: { current: boolean } = { current: false }
  const notebookRuntime = await composeNotebookRuntime({
    applicationEvents,
    ...settingsBootstrap,
    ...backgroundResults,
    ...managedFiles,
    ...sessionAuthority,
    ...projectLifecycle,
    backendTeardownOwnedByCoordinator,
    translate,
    modules,
    composition
  })
  const specialistCatalog = await composeSpecialistCatalog({ ...settingsBootstrap, composition })
  const researchCatalog = await composeResearchCatalog({
    restrictedInferencePool,
    applicationEvents,
    ...settingsBootstrap,
    uploadRepository: uploadStorage.uploadRepository,
    ...managedFiles,
    ...sessionAuthority,
    ...documentReading,
    ...specialistCatalog,
    modules
  })
  const specialistPackages = await composeSpecialistPackages({
    ...settingsBootstrap,
    ...sessionFoundation,
    ...specialistCatalog,
    ...researchCatalog,
    composition
  })
  const sessionSpecialists = composeSessionSpecialists({
    runtimeRef,
    ...sessionFoundation,
    ...sessionAuthority,
    ...sessionProjection,
    ...specialistCatalog
  })
  const agentCompletion = await composeAgentCompletion({
    declareElectronAdapter,
    ...notebookRuntime,
    ...specialistCatalog,
    modules
  })
  const researchSources = composeResearchSources(settingsBootstrap)
  const connectors = await composeConnectors({
    canRequestCredential,
    ...settingsBootstrap,
    uploadRepository: uploadStorage.uploadRepository,
    managedFileVersionService: uploadStorage.managedFileVersionService,
    runtimeRef,
    ...sessionFoundation,
    ...sessionAuthority,
    ...specialistCatalog,
    notificationsLog: notifications.notificationsLog,
    taskNotifications: notifications.taskNotifications,
    headless,
    modules,
    composition
  })
  const computeServices = composeComputeServices({
    applicationEvents,
    ...settingsBootstrap,
    ...backgroundResults,
    ...sessionFoundation,
    ...managedFiles,
    ...sessionAuthority,
    ...projectLifecycle,
    taskNotifications: notifications.taskNotifications
  })
  surfaceAdapters = beforeAcpAdapters
  const computeAdmission = await composeComputeAdmission({
    ...storageStartup,
    managedFileVersionService: uploadStorage.managedFileVersionService,
    ...backgroundResults,
    ...sessionAuthority,
    ...projectLifecycle,
    ...computeServices,
    composition
  })
  const agentControls = composeAgentControls({
    ...settingsBootstrap,
    runtimeRef,
    ...specialistCatalog,
    ...specialistPackages,
    ...sessionSpecialists,
    ...agentCompletion,
    ...connectors,
    getRuntime: () => agentRuntime.runtime
  })
  const delegation = composeDelegation({
    ...settingsBootstrap,
    uploadRepository: uploadStorage.uploadRepository,
    managedFileVersionService: uploadStorage.managedFileVersionService,
    runtimeRef,
    ...sessionFoundation,
    ...managedFiles,
    ...sessionAuthority,
    ...projectLifecycle,
    ...notebookRuntime,
    ...specialistCatalog,
    ...sessionSpecialists,
    ...connectors,
    ...computeAdmission,
    mainEntryPath
  })
  const notebookBridge = await composeNotebookBridge({
    sessionAttachments: createSessionAttachmentHandler({
      store: sessionPackages.sessionPackageService.packageAttachments,
      catalog: sessionAuthority.projectFilesRepository,
      versions: uploadStorage.managedFileVersionService,
      session: async ({ projectId, sessionId }) => {
        const session =
          await sessionAuthority.sessionPersistenceCoordinator.findSessionForContinuation(
            projectId,
            sessionId
          )
        const project = await sessionPackages.projectRepository.get(projectId)
        if (
          !project ||
          project.archivedAt !== undefined ||
          !session ||
          session.projectId !== projectId ||
          session.archivedAt !== undefined ||
          session.packageOrigin
        )
          throw new Error('Session unavailable.')
        return session.title
      },
      approve: async (sessionId, attachmentReview, signal) => {
        const selection = await runtimeRef.current?.requestAppPermission({
          sessionId,
          attachmentReview,
          signal,
          title: 'Add to Science package attachments',
          rawInput: null,
          options: [
            { optionId: 'add', kind: 'allow_once', name: 'Add', scope: 'once' },
            { optionId: 'cancel', kind: 'reject_once', name: 'Cancel' }
          ]
        })
        return selection === 'add'
      },
      write: ({ projectId, sessionId }, operation) =>
        withDataRootWrite(() =>
          projectLifecycle.archiveCoordinator.withSessionAvailable(projectId, sessionId, operation)
        ),
      changed: (projectId) =>
        applicationEvents.publish('project-files:changed', {
          projectId,
          sources: [],
          kind: 'upsert'
        })
    }),
    restrictedInferencePool,
    ...settingsBootstrap,
    managedFileVersionService: uploadStorage.managedFileVersionService,
    runtimeRef,
    ...sessionFoundation,
    ...sessionPackages,
    ...managedFiles,
    ...sessionAuthority,
    ...projectLifecycle,
    ...notebookRuntime,
    ...specialistCatalog,
    ...researchCatalog,
    ...agentCompletion,
    ...connectors,
    ...computeAdmission,
    ...agentControls,
    ...delegation,
    imageModel,
    modules,
    composition
  })
  surfaceAdapters.push(
    createConnectorApprovalElectronSurface(
      connectors.approvalBroker,
      connectors.credentialRequestBroker,
      connectors.skillImportApprovalBroker
    )
  )
  const connectorRecovery = composeConnectorRecovery({
    ...settingsBootstrap,
    runtimeRef,
    ...sessionAuthority,
    ...researchCatalog,
    ...connectors,
    ...computeAdmission
  })
  const desktopUtilities = await composeDesktopUtilities({
    surfaceAdapters,
    ...uploadStorage,
    managedFiles,
    sessionAuthority,
    translate
  })
  let wakeSchedules = (): void => {}
  const publishScheduleChange = (projectId: string, sessionId: string | null): void => {
    applicationEvents.publish('schedules:changed', { projectId, sessionId })
    wakeSchedules()
  }
  const schedules = new ScheduleManagement(
    scheduleRepository,
    sessionAuthority.sessionPersistenceCoordinator,
    projectLifecycle.archiveCoordinator,
    publishScheduleChange
  )
  const agentRuntime = await composeAgentRuntime({
    readSessionAttachments: (scope) =>
      sessionPackages.sessionPackageService.packageAttachments.read(scope),
    schedules: new ScheduleMcp(schedules),
    sandboxNetworkApprovalOwner: sessionProjection.sandboxNetworkApprovalOwner,
    ...settingsBootstrap,
    ...storageStartup,
    uploadRepository: uploadStorage.uploadRepository,
    managedFileVersionService: uploadStorage.managedFileVersionService,
    ...sessionFoundation,
    ...managedFiles,
    ...sessionAuthority,
    ...documentReading,
    ...projectLifecycle,
    backendTeardownOwnedByCoordinator,
    ...notebookRuntime,
    ...specialistCatalog,
    ...researchCatalog,
    taskNotifications: notifications.taskNotifications,
    ...connectors,
    ...computeServices,
    ...computeAdmission,
    ...delegation,
    ...notebookBridge,
    ...connectorRecovery,
    mainEntryPath,
    modules
  })
  surfaceAdapters = afterAcpAdapters
  await composeAgentActivation({
    settingsBootstrap,
    runtimeRef,
    backgroundResults,
    sessionFoundation,
    sessionAuthority,
    sessionSpecialists,
    agentRuntime,
    modules,
    composition
  })
  const sideChat = await composeSideChat({
    ...settingsBootstrap,
    ...sessionFoundation,
    ...sessionAuthority,
    ...projectLifecycle,
    ...notebookRuntime,
    ...delegation,
    ...agentRuntime,
    modules,
    composition
  })
  await composeComputeRecovery({
    ...backgroundResults,
    ...sessionProjection,
    ...computeServices,
    ...computeAdmission,
    modules,
    composition
  })
  const sideChatCommands = await composeProjectRecovery({
    declareElectronAdapter,
    applicationEvents,
    ...sessionFoundation,
    ...sessionAuthority,
    ...projectLifecycle,
    ...computeAdmission,
    ...agentRuntime,
    ...sideChat,
    modules
  })
  const agentWorkflows = await composeAgentWorkflows({
    restrictedInferencePool,
    ...settingsBootstrap,
    ...sessionFoundation,
    ...managedFiles,
    ...sessionAuthority,
    ...projectLifecycle,
    ...specialistCatalog,
    ...sessionSpecialists,
    ...agentCompletion,
    taskNotifications: notifications.taskNotifications,
    ...delegation,
    ...agentRuntime,
    ...sideChat,
    modules
  })
  const handoff = await composeHandoff({
    restrictedInferencePool,
    holdUpdateAdmission: () => applicationCommandComposition.holdUpdateAdmission(),
    loadSessionSummaries: (signal) =>
      sessionFoundation.sessionRepository.loadSessionSummaries(signal),
    declareElectronAdapter,
    webSessionPersistenceFlush,
    ...settingsBootstrap,
    ...sessionPackages,
    ...sessionAuthority,
    ...notebookRuntime,
    ...agentRuntime,
    ...sideChat,
    translate,
    confirmRendererDurability,
    notifyRendererDurabilityAborted,
    modules
  })
  const settingsEffects = await composeSettingsEffects({
    surfaceAdapters,
    declareElectronAdapter,
    ...settingsBootstrap,
    ...backgroundResults,
    ...sessionFoundation,
    ...sessionPackages,
    ...sessionAuthority,
    ...projectLifecycle,
    ...notebookRuntime,
    ...researchCatalog,
    ...connectors,
    ...agentRuntime,
    ...sideChat,
    translate,
    onAppIconVariantChanged,
    listAppIconPreviews,
    modules
  })
  const sessionSurfaces = await composeSessionSurfaces({
    restrictedInferencePool,
    reportMarketplaceProgress,
    surfaceAdapters,
    applicationEvents,
    ...settingsBootstrap,
    ...sessionAuthority,
    ...projectLifecycle,
    ...sessionProjection,
    ...specialistCatalog,
    ...specialistPackages,
    ...sessionSpecialists,
    ...computeAdmission,
    ...agentRuntime,
    translate,
    modules,
    composition
  })
  const notebookSurfaces = await composeNotebookSurfaces({
    modules,
    reportOfficePreviewState,
    surfaceAdapters,
    declareElectronAdapter,
    settingsBootstrap,
    backgroundResults,
    managedFiles,
    notebookRuntime,
    managedPreviewProtocol,
    composition
  })
  const storageHandoff = composeStorageHandoff({
    declareElectronAdapter,
    webSessionPersistenceFlush,
    ...settingsBootstrap,
    ...storageStartup,
    ...sessionPackages,
    ...sessionAuthority,
    ...notebookRuntime,
    ...agentRuntime,
    ...sideChat,
    ...handoff,
    notifyRendererDurabilityAborted
  })
  const artifactSurfaces = composeArtifactSurfaces({
    reportReproducibilityCheck,
    sessionPackageService: sessionPackages.sessionPackageService,
    surfaceAdapters,
    declareElectronAdapter,
    ...storageStartup,
    managedFileVersionService: uploadStorage.managedFileVersionService,
    ...backgroundResults,
    ...sessionFoundation,
    ...managedFiles,
    ...sessionAuthority,
    ...documentReading,
    ...projectLifecycle,
    ...sessionProjection,
    ...notebookRuntime,
    ...delegation,
    ...agentRuntime,
    ...agentWorkflows,
    ...sessionSurfaces,
    translate
  })
  const sessionPackageSurfaces = composeSessionPackageSurfaces({
    declareElectronAdapter,
    applicationEvents,
    ...sessionFoundation,
    ...sessionPackages,
    ...sessionAuthority,
    ...projectLifecycle,
    ...agentRuntime,
    translate
  })
  surfaceAdapters.push(
    ...createCoreElectronSurfaces({
      permissionGrantProjection: settingsEffects.permissionGrantProjection,
      projectFiles: [
        sessionAuthority.projectFilesRepository,
        sessionAuthority.sessionPersistenceCoordinator,
        projectLifecycle.projectDeletionCoordinator,
        projectLifecycle.projectFilesHandlers
      ],
      managedFileVersionHandlers: projectLifecycle.managedFileVersionHandlers,
      localFsService: managedFiles.localFsService,
      previewStateRepository: sessionPackages.previewStateRepository
    })
  )
  // Compute IPC handlers are registered earlier (before the notebook RPC server) so computeService
  // can be injected into the RPC server for the computeCall route. See above.
  // Wire the reviewer backend into the app lifecycle: installs ipcMainHandle('reviewer:run', ...)
  // and 'reviewer:get-for-session' so the renderer's fire-and-forget reviewer calls resolve to
  // real handlers instead of no-ops. Passing the already-constructed AcpRuntime so the reviewer
  // can spawn sessions under the same agent connection.
  const reviewerCommandOwner = await registerReviewerComposition(modules, {
    applicationEvents,
    modelRuntime: {
      appVersion: runtimeMetadata().version,
      isDataRootHandoffActive: () => isMigrationInProgress() || isMigrationPending(),
      captureModel: () => settingsBootstrap.settingsService.admitReviewerExecutionModel(),
      resolveTarget: (target, context) =>
        settingsBootstrap.settingsService.resolveExplicitAgentBackend(target, context)
    },
    options: {
      acpRuntime: agentRuntime.runtime,
      projectRuntime: sessionAuthority.reviewerProjectRuntime,
      admitSessionWork: (projectId, sessionId) =>
        projectLifecycle.archiveCoordinator.admitSessionWork(projectId, sessionId),
      withProjectAvailable: (projectId, operation) =>
        projectLifecycle.archiveCoordinator.withProjectAvailable(projectId, operation),
      mcpEntryPath: mainEntryPath,
      managedFileVersions: uploadStorage.managedFileVersionService,
      artifactCatalog: sessionAuthority.projectFilesRepository,
      artifactProvenanceRepository: managedFiles.artifactProvenanceRepository,
      resolveSessionAgentTarget: settingsBootstrap.resolveSessionAgentTarget,
      sessionReader: {
        loadSession: (projectId, sessionId) =>
          sessionAuthority.sessionPersistenceCoordinator.readSessionSnapshot(projectId, sessionId),
        findSessionById: async (sessionId) => {
          const projectId =
            await sessionAuthority.sessionPersistenceCoordinator.sessionProjectId(sessionId)
          if (!projectId) return undefined
          return sessionAuthority.sessionPersistenceCoordinator.readSessionSnapshot(
            projectId,
            sessionId
          )
        }
      },
      saveSessionAgentConfiguration: (session, configuration) =>
        sessionAuthority.sessionPersistenceCoordinator.saveSession({
          ...session,
          agentConfiguration: configuration
        }),
      withSessionMutation: (projectId, sessionId, mutation) =>
        sessionAuthority.sessionPersistenceCoordinator.runSessionMutation(
          projectId,
          sessionId,
          mutation
        ),
      recordUsage: sessionFoundation.recordAuxiliaryUsage
    },
    previewResources: managedFiles.previewResources,
    runtimeShutdownOwner: handoff.reviewerModelRuntimeShutdown,
    declareElectronAdapter
  })
  sessionAuthority.reviewerCommandOwnerRef.current = reviewerCommandOwner
  const packageService = sessionPackages.sessionPackageService
  const teamCases = new TeamCaseService({
    tempRootDir: packageService.packageTemporaryRoot,
    getTeamView: () =>
      settingsBootstrap.settingsService.getTeamView?.() ?? { state: 'unconfigured' },
    listTeamCases: (query, signal) =>
      settingsBootstrap.settingsService.listTeamCases(query, signal),
    getTeamCase: (caseId, signal) => settingsBootstrap.settingsService.getTeamCase(caseId, signal),
    getTeamCaseDownload: (caseId, signal) =>
      settingsBootstrap.settingsService.getTeamCaseDownload(caseId, signal),
    uploadTeamCase: (input, signal) =>
      settingsBootstrap.settingsService.uploadTeamCase(input, signal),
    enqueuePackageFile: (path, onReleased) =>
      sessionPackageSurfaces.sessionPackageDesktop.enqueueFile(path, onReleased, true),
    isImportBusy: () =>
      sessionPackageSurfaces.sessionPackageDesktop.operations.active ||
      sessionPackageSurfaces.browserPackageImport.active,
    cancelQueuedFile: (path) =>
      sessionPackageSurfaces.sessionPackageDesktop.cancelReceivedFile(path),
    publishDownloadChanged: (snapshot) =>
      applicationEvents.publish('sessions:org-case-download-changed', snapshot),
    downloadFetch: netFetchStandard
  })
  const caseAttachments = new CaseAttachmentPreviews({
    team: teamCases,
    tempRoot: packageService.packageTemporaryRoot,
    prepareTempRoot: () => packageService.preparePackageTemporaryRoot()
  })
  const unregisterTeamCaseUploader =
    sessionPackageSurfaces.sessionPackageDesktop.registerTeamCaseUploader?.((input, signal) =>
      teamCases.uploadCase(input, signal)
    )
  const unregisterTeamTransferCheck = sessionPackageSurfaces.registerExternalTransferCheck?.(() =>
    teamCases.hasActiveDownload()
  )
  const unsubscribeTeamCaseConnectionSync = applicationEvents.subscribe?.((event) => {
    if (event.channel === 'settings:changed') {
      teamCases.handleTeamViewChanged(event.payload.lab)
    }
  })
  await modules.add(teamCases, (cases) => ({
    name: 'team-cases',
    capability: cases,
    dispose: async () => {
      unregisterTeamCaseUploader?.()
      unregisterTeamTransferCheck?.()
      unsubscribeTeamCaseConnectionSync?.()
      cases.dispose()
      await caseAttachments.dispose()
    }
  }))
  const commandDependencies = composeCommandDependencies({
    schedules,
    imageTasks,
    localeOwner,
    reportUploadProgress,
    sideChatCommands,
    applicationEvents,
    settingsBootstrap,
    storageStartup,
    ...uploadStorage,
    runtimeRef,
    sessionFoundation,
    sessionPackages,
    managedFiles,
    sessionAuthority,
    documentReading,
    researchFilm,
    localModels,
    dictation,
    projectLifecycle,
    notebookRuntime,
    researchCatalog,
    ...notifications,
    connectors,
    researchSources,
    computeServices,
    computeAdmission,
    delegation,
    ...desktopUtilities,
    agentRuntime,
    agentCompletion,
    agentWorkflows,
    handoff,
    settingsEffects,
    sessionSurfaces,
    ...notebookSurfaces,
    storageHandoff,
    artifactSurfaces,
    sessionPackageSurfaces,
    teamCases,
    caseAttachments,
    reviewerCommandOwner,
    listAppIconPreviews
  })
  await composeBackendLifecycle({
    notebookService: notebookRuntime.notebookService,
    settingsBootstrap,
    managedFiles,
    sessionAuthority,
    backendTeardownOwnedByCoordinator,
    handoff,
    modules
  })
  const applicationCommandComposition = await registerApplicationCommandComposition({
    modules,
    dependencies: commandDependencies.applicationCommandDependencies,
    declareElectronAdapter
  })
  // Reverse disposal must cancel journal writes before commands drain and Compute waits
  // for the same database lock. The journal owner is lazy until command admission opens.
  await modules.add(researchCatalog.journalAttributes, (owner) => ({
    name: 'literature-journal-attributes',
    capability: owner,
    dispose: () => owner.dispose(),
    disposeTimeoutMs: QUIT_SHUTDOWN_BUDGET_MS
  }))
  // Deferred catalog cleanup starts after foreground commands are ready. Session Details recovery
  // is triggered by the Session load path when the user opens a Session.
  await modules.add(sessionProjection, (projection) => {
    const recovery = projection.createDeferredRecovery(async () => undefined)
    return {
      name: 'deferred-session-recovery',
      capability: recovery,
      start: () => recovery.start(),
      dispose: () => recovery.dispose(),
      disposeTimeoutMs: QUIT_SHUTDOWN_BUDGET_MS
    }
  })
  const scheduleDispatcher = await modules.add(undefined, () => {
    const owner = new ScheduleDispatcher(
      () => getProjectDbClient(scheduleConfigRoot()),
      createScheduleExecution({
        runSessions: new ScheduleRunSessions(
          sessionAuthority.sessionPersistenceCoordinator,
          projectLifecycle.archiveCoordinator,
          (id) => sessionPackages.projectRepository.get(id),
          () => settingsBootstrap.settingsService.getSettingsView()
        ),
        sessions: sessionAuthority.sessionPersistenceCoordinator,
        runtime: agentRuntime.runtime,
        notebook: notebookRuntime.notebookService,
        archive: projectLifecycle.archiveCoordinator,
        resolveAgentTarget: settingsBootstrap.resolveSessionAgentTarget
      }),
      publishScheduleChange
    )
    wakeSchedules = () => owner.wake()
    owner.start()
    return {
      name: 'session-schedules',
      capability: owner,
      dispose: () => owner.dispose(QUIT_SHUTDOWN_BUDGET_MS),
      disposeTimeoutMs: QUIT_SHUTDOWN_BUDGET_MS
    }
  })
  composition.phase('commands')
  const quitPreparation = createQuitPreparation({
    quiesceAuthentication: () => settingsBootstrap.settingsService.quiesceAuthentication(),
    prepareAgent: () => {
      scheduleDispatcher.suspend()
      return agentRuntime.runtime.prepareForQuit()
    },
    prepareBackends: () => handoff.shutdownCoordinator.runForQuitPreparation(),
    abortAgent: () => {
      agentRuntime.runtime.abortQuitPreparation()
      scheduleDispatcher.start()
    },
    resumeSideChat: () => sideChat.sideChatRuntime.resumeAfterHandoff()
  })

  return {
    fetchPreview: createManagedPreviewProtocolHandler(managedFiles.previewResources),
    openSessionPackageFile: (path) => {
      if (path === null) sessionPackageSurfaces.sessionPackageDesktop.reportOpenOverflow()
      else sessionPackageSurfaces.sessionPackageDesktop.enqueueFile(path)
    },
    beginBrowserPackageImport: (url, cancelled) =>
      sessionPackageSurfaces.browserPackageImport.begin(url, cancelled),
    cancelBrowserPackageImport: (id) => sessionPackageSurfaces.browserPackageImport.cancel(id),
    packageOperationSnapshot: () =>
      sessionPackageSurfaces.sessionPackageDesktop.operations.snapshot,
    startBrowserPackageImportDiscovery: (port) =>
      sessionPackageSurfaces.browserPackageImport.startDiscovery(port),
    applicationCommands: {
      beginStopping: applicationCommandComposition.beginStopping,
      holdUpdateAdmission: applicationCommandComposition.holdUpdateAdmission,
      localWeb: applicationCommandComposition.localWeb,
      remoteWeb: applicationCommandComposition.remoteWeb,
      task: applicationCommandComposition.task,
      desktop: applicationCommandComposition.desktop
    },
    applicationEvents,
    dictationAvailable: Boolean(dictation),
    permissionApprovalPresence,
    bindRemoteAccess: applicationCommandComposition.bindRemoteAccess,
    taskNotifications: notifications.taskNotifications,
    notificationInbox: storageStartup.notificationInbox,
    settingsService: settingsBootstrap.settingsService,
    initializeDesktopKiloDefaults: async (upgrading) => {
      const added =
        await settingsBootstrap.settingsRepository.initializeDesktopKiloDefaults(upgrading)
      if (added) await settingsBootstrap.settingsSnapshotCommits.projectAfter(Promise.resolve())
    },
    commitClosePreference: async (preference) => {
      await settingsBootstrap.settingsSnapshotCommits.currentSnapshotAfter(
        settingsBootstrap.settingsService.setClosePreference(preference)
      )
    },
    taskAgent: agentWorkflows.taskAgent,
    taskNotebook: notebookRuntime.notebookService,
    sessionFilms: { ...researchFilm, filmFileAccess },
    taskNotebookEnvironment: notebookSurfaces.notebookEnvironmentLifecycle.managedSetup,
    taskNotebookRuntimes: notebookSurfaces.runtimeWorkflows,
    taskControls: {
      listSessionSummaries: (projectId, includeArchived) =>
        withDataRootWrite(() => sessionProjection.listTaskSessions(projectId, includeArchived)),
      findSessionAfterCatalogHydration: (sessionId) =>
        withDataRootWrite(() => sessionProjection.findSessionAfterCatalogHydration(sessionId)),
      findArtifactSessions: (artifactId) =>
        withDataRootWrite(() =>
          sessionFoundation.sessionRepository.findArtifactSessions(
            artifactId,
            sessionProjection.ensureSessionProjection
          )
        ),
      projectFiles: {
        listFiles: (request) => sessionAuthority.projectFilesRepository.listFiles(request),
        resolveUploadInput: async (projectId, versionId) => {
          const [entry] = await sessionAuthority.projectFilesRepository.readHostArtifactCatalog({
            projectId,
            versionId
          })
          if (entry?.source !== 'upload' || !entry.sessionId) return undefined
          return {
            id: entry.sourceFileId,
            versionId: entry.versionId,
            versionNumber: entry.versionNumber,
            sessionId: entry.sessionId,
            name: entry.filename,
            originalName: entry.filename,
            mimeType: entry.contentType,
            size: entry.sizeBytes,
            sha256: entry.checksum,
            createdAt: entry.createdAt,
            taskInput: true
          }
        },
        readFile: (request: ReadProjectFileRequest) =>
          readProjectFile(uploadStorage.managedFileVersionService, request),
        uploadFile: async (request: UploadProjectFileRequest, startPublication) => {
          const session = await sessionAuthority.sessionPersistenceCoordinator.readSessionSnapshot(
            request.projectId,
            request.sessionId
          )
          if (!session) throw new Error('The target Session was not found.')
          if (session.packageOrigin)
            throw new Error('Imported read-only Sessions cannot receive uploads.')
          return withDataRootWrite(() =>
            projectLifecycle.archiveCoordinator.withSessionAvailable(
              request.projectId,
              request.sessionId,
              () =>
                uploadProjectFile(request, {
                  repository: uploadStorage.uploadRepository,
                  startPublication,
                  withSessionMutation: (projectId, sessionId, mutation) =>
                    sessionAuthority.sessionPersistenceCoordinator.runSessionMutation(
                      projectId,
                      sessionId,
                      async () => {
                        const current = await sessionFoundation.sessionRepository.loadSession(
                          projectId,
                          sessionId
                        )
                        if (!current || current.projectId !== projectId)
                          throw new Error('The target Session was not found in this Project.')
                        if (current.packageOrigin)
                          throw new Error('Imported read-only Sessions cannot receive uploads.')
                        return mutation()
                      }
                    )
                })
            )
          )
        }
      },
      specialists: {
        resolve: (reference) =>
          specialistCatalog.specialistService.resolveRunnableByReference(reference)
      }
    },
    computePreferences: computeAdmission.sessionEnabledComputeHostsOwner,
    computeHosts: computeServices.computeIpcModule.handlers,
    sessionDeletionCapability: sessionAuthority.sessionPersistenceCoordinator,
    archiveCapability: projectLifecycle.archiveCoordinator,
    detectActiveSessions: () =>
      detectActiveSessions({
        runtime: {
          getActivePromptSessions: () => agentRuntime.runtime.getQuitBlockingPromptSessions()
        },
        sideChat: { getActivePromptSessions: sessionAuthority.getActiveSideChatSessions },
        delegated: { getActiveDelegatedSessions: sessionAuthority.getActiveDelegatedSessions },
        notebook: notebookRuntime.notebookLifecycle
      }),
    listTrayNavigationSessions: () =>
      withDataRootWrite(async () => {
        let summaries: SessionSummary[]
        try {
          summaries = await sessionFoundation.sessionRepository.loadSessionSummaries()
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'Session projection is not ready.')
            throw error
          // Recovery can return readable sessions while the projection is still incomplete.
          summaries = (await sessionProjection.ensureSessionProjection()).sessions
        }
        const projects = await sessionPackages.projectRepository.list()
        const projectsById = new Map(
          projects
            .filter((project) => project.archivedAt === undefined)
            .map((project) => [project.id, project])
        )
        return summaries.flatMap((summary) => {
          const project = projectsById.get(summary.projectId)
          if (!project || summary.archivedAt !== undefined) return []
          return [
            {
              id: summary.id,
              title: summary.title,
              projectName: project.name,
              updatedAt: summary.updatedAt,
              presentedStatus: summary.presentedStatus,
              pinned: summary.pinned === true
            }
          ]
        })
      }),
    prepareDesktopUpdate: handoff.prepareDesktopUpdate,
    inspectDesktopUpdate: handoff.inspectDesktopUpdate,
    abortDesktopUpdate: handoff.abortDesktopUpdate,
    hasActivePackageTransfer: () =>
      sessionPackageSurfaces.browserPackageImport.active ||
      sessionPackageSurfaces.sessionPackageDesktop.hasActiveTransfer() ||
      teamCases.hasActiveDownload(),
    hasActiveReviewerWork: () =>
      handoff.reviewerModelRuntimeShutdown.current?.hasActiveWork() ?? false,
    getActiveSettingsInstallId: () => settingsBootstrap.settingsService.getActiveInstallId(),
    holdSettingsInstallAdmission: () => settingsBootstrap.settingsService.holdInstallAdmission(),
    prepareForQuit: quitPreparation.prepareForQuit,
    abortQuitPreparation: quitPreparation.abortQuitPreparation,
    electronAdapters: {
      beforeCompute: beforeComputeAdapters,
      compute: {
        handlers: computeServices.computeIpcModule.handlers,
        enabledHosts: computeAdmission.sessionEnabledComputeHostsOwner
      },
      beforeAcp: beforeAcpAdapters,
      acp: {
        runtime: agentRuntime.runtime,
        workflows: agentWorkflows.acpHandlerWorkflows,
        sessionAdmission: {
          withSessionAvailableById: (sessionId, operation) =>
            projectLifecycle.archiveCoordinator.withSessionAvailableById(sessionId, operation)
        },
        resolveMemoryEnabled: async ({ sessionId }) => {
          const projectId =
            await sessionAuthority.sessionPersistenceCoordinator.sessionProjectId(sessionId)
          if (!projectId) return undefined
          const session = await sessionFoundation.sessionRepository.loadSession(
            projectId,
            sessionId
          )
          return session ? session.memoryEnabled !== false : undefined
        }
      },
      afterAcp: afterAcpAdapters
    }
  }
}
