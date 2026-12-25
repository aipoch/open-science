import type { DictationOwner } from '../dictation/owner'
import { createPackageAttachmentCommands } from '../session-package/package-attachment-commands'
import { sessionMetadataReceipt } from '../../shared/session-persistence'
import type { ImageTaskOwner } from '../image-model/tasks'
import { hasCallerAuthority } from '../caller-context'
import type { ScheduleManagement } from '../schedules/management'
import type { composeResearchFilm } from './research-film'
import type { LocalModelApi } from '../../shared/local-models'
import { UseCaseCatalog } from '../session-package/use-case-catalog'
import { createSessionRecoveryFolderCommand } from '../session-persistence/ipc'
import { createCompletionHandoffCommands } from '../agents/completion-handoff-ipc'
import type { composeAgentCompletion } from './agent-completion'
import { PENDING_UPLOAD_SESSION_ID, type UploadTransferProgress } from '../../shared/uploads'
import type { LocalePreferenceOwner } from '../locale/owner'
import { createNetworkCommandOwner } from '../network-ipc'
import type { SideChatCommandOwner } from '../side-chat/command-owner'
import { desktopFileInteraction } from '../desktop-interaction'
import { SessionReadingOwner } from '../session-replay/session-reading'
import type { createDefaultUploadRepository } from '../uploads/ipc'
import type { ApplicationEvents } from '../application-events'
import { SessionReplayRepository } from '../session-replay/repository'
import { SessionReplayService } from '../session-replay/service'
import { getProjectDbClient } from '../projects/prisma-client'
import { resolveConfigRoot } from '../storage-root'
import { createAcpRuntime } from '../acp/runtime-composition'
import { type ApplicationCommandCompositionDependencies } from '../application-command-composition'
import { createCliCommandOwner } from '../cli-install/ipc'
import { createGithubCommandOwner } from '../github-ipc'
import { LiteratureSourceSearch } from '../literature/source-search'
import { connectorPubmedSearchProvider } from '../connectors/pubmed-search-provider'
import { createLiteratureCommandOwner } from '../literature/command-owner'
import { createLogger, diagnosticErrorFields, errorLogFields } from '@aipoch/diagnostics/node'
import { createLogsCommandOwner } from '../logs-ipc'
import { ManagedFileVersionService } from '../managed-file-versions/service'
import { createRuntimeWorkflows } from '../notebook/runtime-workflows'
import { TaskNotificationService } from '../notifications/task-notifications'
import { broadcastToRenderers } from '../renderer-broadcast'
import { LIFECYCLE_CHANNELS } from '../../shared/lifecycle-events'
import { createPptxEditCommands } from '../pptx-edit/application-commands'
import { createPptxDraftCommands } from '../pptx-edit/draft-commands'
import { linkPdfContextWithCapability } from '../session-persistence/pdf-context-link-workflow'
import { SETTINGS_INSTALL_LOG_CHANNEL } from '../settings/ipc'
import {
  withDataRootWrite,
  isMigrationInProgress,
  isMigrationPending
} from '../storage/migration-state'
import type { composeAgentWorkflows } from './agent-completion'
import type { composeAgentRuntime } from './agent-runtime'
import type { composeArtifactSurfaces } from './artifact-surfaces'
import type { composeComputeAdmission, composeComputeServices } from './compute'
import type { composeConnectors } from './connectors'
import type { composeResearchSources } from './research-sources'
import type { composeDelegation } from './delegation'
import type { composeDocumentReading } from './document-reading'
import type { composeHandoff, composeStorageHandoff } from './handoff'
import type { composeManagedFiles } from './managed-files'
import { registerNotebookEnvironmentComposition } from './notebook-environment'
import type { composeNotebookRuntime } from './notebook-runtime'
import type { composeProjectLifecycle } from './project-lifecycle'
import type { composeResearchCatalog } from './research-catalog'
import { registerReviewerComposition } from './reviewer'
import type { composeSessionAuthority } from './session-authority'
import type { composeSessionFoundation } from './session-foundation'
import type { TeamCaseService } from '../session-package/team-cases'
import type { composeSessionPackageSurfaces, composeSessionPackages } from './session-packages'
import type { composeSessionSurfaces } from './session-surfaces'
import type { composeSettingsBootstrap } from './settings-bootstrap'
import type { composeSettingsEffects } from './settings-effects'
import type { composeStorageStartup } from './storage-startup'
import { AnswerSpeechOwner } from '../speech/answer-speech-owner'
import { fetchSpeech } from '../settings/speech-model-owner'

export function composeCommandDependencies({
  schedules,
  imageTasks,
  localeOwner,
  reportUploadProgress,
  sideChatCommands,
  applicationEvents,
  settingsBootstrap,
  storageStartup,
  managedFileVersionService,
  uploadRepository,
  runtimeRef,
  sessionFoundation,
  sessionPackages,
  managedFiles,
  sessionAuthority,
  documentReading,
  researchFilm,
  dictation,
  localModels,
  projectLifecycle,
  notebookRuntime,
  researchCatalog,
  taskNotifications,
  notificationDelivery,
  connectors,
  researchSources,
  computeServices,
  computeAdmission,
  delegation,
  officePreviewCommands,
  fileSaveCommands,
  cliCommandOwner,
  githubCommandOwner,
  logsCommandOwner,
  agentRuntime,
  agentCompletion,
  agentWorkflows,
  handoff,
  settingsEffects,
  sessionSurfaces,
  runtimeWorkflows,
  notebookEnvironmentLifecycle,
  storageHandoff,
  artifactSurfaces,
  templateGeneration,
  sessionPackageSurfaces,
  teamCases,
  caseAttachments,
  reviewerCommandOwner,
  listAppIconPreviews
}: {
  imageTasks: ImageTaskOwner
  reportUploadProgress: ((clientId: string, progress: UploadTransferProgress) => void) | undefined
  localeOwner: LocalePreferenceOwner
  sideChatCommands: SideChatCommandOwner
  applicationEvents: ApplicationEvents
  settingsBootstrap: Awaited<ReturnType<typeof composeSettingsBootstrap>>
  storageStartup: Awaited<ReturnType<typeof composeStorageStartup>>
  managedFileVersionService: ManagedFileVersionService
  uploadRepository: ReturnType<typeof createDefaultUploadRepository>
  runtimeRef: { current: ReturnType<typeof createAcpRuntime> | undefined }
  sessionFoundation: Awaited<ReturnType<typeof composeSessionFoundation>>
  sessionPackages: Awaited<ReturnType<typeof composeSessionPackages>>
  caseAttachments?: import('../session-package/case-attachments').CaseAttachmentPreviews
  teamCases?: Pick<TeamCaseService, 'listCases' | 'getCase' | 'importCase' | 'cancelImport'>
  managedFiles: ReturnType<typeof composeManagedFiles>
  schedules: ScheduleManagement
  sessionAuthority: Awaited<ReturnType<typeof composeSessionAuthority>>
  researchFilm: Awaited<ReturnType<typeof composeResearchFilm>>
  dictation?: DictationOwner
  localModels: LocalModelApi
  documentReading: Awaited<ReturnType<typeof composeDocumentReading>>
  projectLifecycle: ReturnType<typeof composeProjectLifecycle>
  notebookRuntime: Awaited<ReturnType<typeof composeNotebookRuntime>>
  researchCatalog: Awaited<ReturnType<typeof composeResearchCatalog>>
  taskNotifications: TaskNotificationService
  notificationDelivery: import('../notifications/desktop-delivery').DesktopNotificationDelivery
  connectors: Awaited<ReturnType<typeof composeConnectors>>
  researchSources: ReturnType<typeof composeResearchSources>
  computeServices: ReturnType<typeof composeComputeServices>
  computeAdmission: Awaited<ReturnType<typeof composeComputeAdmission>>
  delegation: ReturnType<typeof composeDelegation>
  officePreviewCommands: import('../office-preview/application-commands').OfficePreviewCommands
  fileSaveCommands: import('../file-save').FileSaveCommands
  cliCommandOwner: ReturnType<typeof createCliCommandOwner>
  githubCommandOwner: ReturnType<typeof createGithubCommandOwner>
  logsCommandOwner: ReturnType<typeof createLogsCommandOwner>
  agentRuntime: Awaited<ReturnType<typeof composeAgentRuntime>>
  agentCompletion: Awaited<ReturnType<typeof composeAgentCompletion>>
  agentWorkflows: Awaited<ReturnType<typeof composeAgentWorkflows>>
  handoff: Awaited<ReturnType<typeof composeHandoff>>
  settingsEffects: Awaited<ReturnType<typeof composeSettingsEffects>>
  sessionSurfaces: Awaited<ReturnType<typeof composeSessionSurfaces>>
  runtimeWorkflows: ReturnType<typeof createRuntimeWorkflows>
  notebookEnvironmentLifecycle: Awaited<ReturnType<typeof registerNotebookEnvironmentComposition>>
  storageHandoff: ReturnType<typeof composeStorageHandoff>
  artifactSurfaces: ReturnType<typeof composeArtifactSurfaces>
  templateGeneration?: ReturnType<
    typeof import('../session-package/template-generation').createTemplateGeneration
  >
  sessionPackageSurfaces: ReturnType<typeof composeSessionPackageSurfaces>
  reviewerCommandOwner: Awaited<ReturnType<typeof registerReviewerComposition>>
  listAppIconPreviews: (() => import('../../shared/settings').AppIconPreview[]) | undefined
}): { applicationCommandDependencies: ApplicationCommandCompositionDependencies } {
  const useCaseCatalog = new UseCaseCatalog(resolveConfigRoot())
  // Optional startup warm-up must not reject startup; the marketplace owns its retry UI.
  void useCaseCatalog.refresh().catch(() => undefined)
  const sessionReplay = new SessionReplayService(
    new SessionReplayRepository(() => getProjectDbClient(resolveConfigRoot())),
    {
      read: (projectId, sessionId) =>
        sessionFoundation.sessionRepository.loadSessionWithDiagnostics(projectId, sessionId, {
          mode: 'read-only',
          preserveRuntimeState: true
        })
    },
    withDataRootWrite,
    new SessionReadingOwner(
      new SessionReplayRepository(() => getProjectDbClient(resolveConfigRoot())),
      sessionAuthority.sessionPersistenceCoordinator
    )
  )
  const openRecoveryFolder = createSessionRecoveryFolderCommand(sessionFoundation.sessionRepository)
  const speech = new AnswerSpeechOwner(
    settingsBootstrap.settingsService.speechModels,
    researchFilm.researchNarrationModels,
    fetchSpeech
  )
  const applicationCommandDependencies: ApplicationCommandCompositionDependencies = {
    sideChat: sideChatCommands,
    pdfTranslation: documentReading.pdfTranslationOwner,
    sessionReplay,
    specialist: sessionSurfaces.specialistApplicationOwner,
    schedules,
    bookmarks: documentReading.bookmarkService,
    pdfAnnotations: documentReading.pdfAnnotationService,
    acp: {
      runtime: agentRuntime.runtime,
      workflows: agentWorkflows.acpHandlerWorkflows,
      archiveAvailability: projectLifecycle.archiveCoordinator,
      respondDelegatedQuestion: (input) => {
        if (!delegation.delegatedWork.root.respondQuestion) {
          throw new Error('Delegated question response owner is unavailable.')
        }
        return delegation.delegatedWork.root.respondQuestion(input)
      }
    },
    notebook: {
      workflows: notebookRuntime.notebookCommands,
      resourceReleaseBlockedReason: () =>
        sessionPackages.packageHandoffHeld.current
          ? 'package-handoff'
          : isMigrationInProgress() || isMigrationPending()
            ? 'data-migration'
            : undefined,
      readInputPreview: (request) => sessionAuthority.notebookInputRegistry.readPreview(request)
    },
    notebookEnvironment: notebookEnvironmentLifecycle,
    notebookRuntime: {
      workflows: runtimeWorkflows,
      pickInterpreter: async () => {
        const result = await desktopFileInteraction().chooseFiles({
          properties: ['openFile']
        })
        return result.filePaths[0] ?? null
      }
    },
    settingsCore: {
      runtime: settingsEffects.settingsWorkflows.runtime,
      service: settingsBootstrap.settingsService,
      appearance: settingsEffects.settingsWorkflows.appearance,
      localShell: settingsEffects.settingsWorkflows.localShell,
      snapshotCommits: settingsBootstrap.settingsSnapshotCommits,
      emitInstallEvent: (event) => broadcastToRenderers(SETTINGS_INSTALL_LOG_CHANNEL, event),
      listAppIconPreviews
    },
    settingsIntegration: {
      files: settingsEffects.settingsFileCommands,
      skills: settingsEffects.settingsWorkflows.skills,
      connectors: settingsEffects.settingsWorkflows.connectors,
      snapshotCommits: settingsBootstrap.settingsSnapshotCommits,
      connectorApprovals: connectors.approvalBroker,
      connectorCredentials: connectors.credentialRequestBroker,
      skillImportApprovals: connectors.skillImportApprovalBroker
    },
    settingsRuntime: {
      workflows: settingsEffects.settingsWorkflows.runtime,
      team: settingsBootstrap.settingsService,
      snapshotCommits: settingsBootstrap.settingsSnapshotCommits
    },
    compute: {
      compute: computeServices.computeIpcModule.handlers,
      bookmarks: {
        get: (providerId) => settingsBootstrap.settingsService.getComputeBookmarks(providerId),
        set: (providerId, folders) =>
          settingsBootstrap.settingsService.setComputeBookmarks(providerId, folders)
      },
      enabledHosts: computeAdmission.sessionEnabledComputeHostsOwner,
      events: applicationEvents
    },
    permissionGrants: settingsEffects.permissionGrantProjection,
    tags: researchCatalog.tagService,
    literature: createLiteratureCommandOwner({
      literatureSourceSearch: new LiteratureSourceSearch(
        connectorPubmedSearchProvider(connectors.connectorService)
      ),
      manualLiteratureSourceSearch: researchSources.manualLiteratureSourceSearch,
      literatureOverview: researchCatalog.literatureOverview,
      literatureOverviewBatch: researchCatalog.literatureOverviewBatch,
      journalAttributes: researchCatalog.journalAttributes,
      teamLiterature: researchCatalog.teamLiterature,
      literatureBatchJobs: researchCatalog.literatureBatchJobs,
      literatureCitationFormatter: researchCatalog.literatureCitationFormatter,
      literatureReferenceResolver: researchCatalog.literatureReferenceResolver,
      literatureMetadataEnricher: researchCatalog.literatureMetadataEnricher,
      literatureFullTextFinder: researchCatalog.literatureFullTextFinder,
      literatureRelatedFinder: researchCatalog.literatureRelatedFinder,
      literatureSupplementFinder: researchCatalog.literatureSupplementFinder,
      literaturePublicationChecker: researchCatalog.literaturePublicationChecker,
      literatureSupplementAttachments: researchCatalog.literatureSupplementAttachments,
      artifactProvenanceRepository: managedFiles.artifactProvenanceRepository,
      managedFileVersionService,
      literatureCitationDocument: researchCatalog.literatureCitationDocument,
      literatureCatalog: researchCatalog.literatureCatalog,
      literaturePdfImporter: researchCatalog.literaturePdfImporter,
      literatureCollector: researchCatalog.literatureCollector,
      contentRepository: managedFiles.contentRepository
    }),
    memory: {
      snapshot: () => researchCatalog.memoryService.snapshot(),
      setEnabled: async (request) => {
        const before = await researchCatalog.memoryService.isEnabled()
        const snapshot = await researchCatalog.memoryService.setEnabled(request)
        if (before !== snapshot.enabled) await agentRuntime.runtime.requestSkillsReload()
        return snapshot
      },
      createCategory: (request) => researchCatalog.memoryService.createCategory(request),
      updateCategory: (request) => researchCatalog.memoryService.updateCategory(request),
      deleteCategory: (request) => researchCatalog.memoryService.deleteCategory(request),
      createEntry: (request) => researchCatalog.memoryService.createEntry(request),
      updateEntry: (request) => researchCatalog.memoryService.updateEntry(request),
      deleteEntry: (request) => researchCatalog.memoryService.deleteEntry(request),
      clearAll: () => researchCatalog.memoryService.clearAll()
    },
    dataContent: {
      useCaseCatalog,
      caseAttachments,
      teamCases: teamCases ?? {
        listCases: async () => ({ ok: false, errorCode: 'unconfigured' }),
        getCase: async () => ({ ok: false, errorCode: 'unconfigured' }),
        importCase: async (caseId: string) => ({
          status: 'failed',
          caseId,
          errorCode: 'unconfigured'
        }),
        cancelImport: () => ({ cancelled: false })
      },
      officePreviewCommands,
      pptxEditCommands: createPptxEditCommands({
        sessions: managedFiles.pptxEditSessions,
        withDataRootWrite,
        onSaved: (request, result) => {
          if (result.kind !== 'created' || result.replayed) return
          const identity = managedFiles.pptxEditSessions.identityOf(request.sessionId)
          if (!identity) return
          broadcastToRenderers('project-files:changed', {
            projectId: identity.projectId,
            sources: [identity.source],
            kind: 'upsert'
          })
        }
      }),
      pptxDraftCommands: createPptxDraftCommands({
        drafts: managedFiles.pptxDrafts,
        review: managedFiles.pptxDraftReview,
        withDataRootWrite,
        onSaved: (identity) =>
          broadcastToRenderers('project-files:changed', {
            projectId: identity.projectId,
            sources: [identity.source],
            kind: 'upsert'
          })
      }),
      fileSaveCommands,
      reproducibility: artifactSurfaces.reproducibilityCommands,
      managedFileVersions: projectLifecycle.managedFileVersionHandlers,
      runtimeWriter: artifactSurfaces.runtimeWriter,
      artifacts: artifactSurfaces.artifactHandlers,
      electron: {
        openRecoveryFolder: (invocation) => openRecoveryFolder(invocation.args[0]),
        inspectSessionDiagnostics: (invocation) =>
          sessionFoundation.sessionDiagnosticsDesktop.inspect(invocation.args[0]),
        exportSessionDiagnostics: (invocation) =>
          sessionFoundation.sessionDiagnosticsDesktop.export(invocation.args[0]),
        cancelSessionDiagnostics: (invocation) =>
          sessionFoundation.sessionDiagnosticsDesktop.cancel(invocation.args[0]),
        sessionPackageOperation: async (invocation) =>
          invocation.callerContext.surface === 'electron'
            ? sessionPackageSurfaces.sessionPackageDesktop.respond(
                invocation.args[0],
                invocation.callerContext.clientId
              )
            : sessionPackageSurfaces.sessionPackageDesktop.respond(invocation.args[0]),
        forkSession: (invocation) =>
          sessionPackageSurfaces.sessionPackageDesktop.fork(
            invocation.args[0],
            invocation.callerContext.lifecycleClientId
          ),
        exportSessionPackage: (invocation) =>
          sessionPackageSurfaces.sessionPackageDesktop.export(
            invocation.args[0],
            invocation.callerContext.clientId,
            invocation.args[1],
            // Local Web callers download the staged path from the renderer; CLI callers always
            // pass an explicit destination and Electron keeps the native save dialog.
            invocation.callerContext.surface === 'web' && invocation.args[1] === undefined
              ? { stageDownload: true }
              : undefined
          ),
        importSessionPackage: async (invocation) => {
          const source = invocation.args[1]
          const { stagedUpload, ...importOptions } = invocation.args[2] ?? {}
          // The CLI supplies a caller-owned file. Renderer-staged bytes must resolve under the
          // managed upload root, and only those can be released after the import.
          const localFile =
            invocation.args[2]?.nonInteractive === true &&
            hasCallerAuthority(invocation.callerContext, 'import-local-package-path')
          const stagedPath =
            typeof source === 'string' &&
            !localFile &&
            (invocation.callerContext.surface === 'web' || stagedUpload === true)
              ? await uploadRepository.resolveManagedUploadPath(
                  { path: source },
                  { sessionId: PENDING_UPLOAD_SESSION_ID }
                )
              : undefined
          return sessionPackageSurfaces.sessionPackageDesktop.import(
            invocation.callerContext.clientId,
            invocation.callerContext.lifecycleClientId,
            invocation.args[0],
            stagedPath ?? source,
            {
              ...importOptions,
              ...(stagedPath
                ? {
                    onReleased: async () => {
                      await withDataRootWrite(() =>
                        uploadRepository.deleteUpload({ path: stagedPath })
                      ).catch((error) =>
                        createLogger('session-package').warn(
                          'Could not release staged package upload',
                          diagnosticErrorFields(error)
                        )
                      )
                    }
                  }
                : {})
            }
          )
        },
        exportConversationFromInvokingWindow: (invocation) =>
          sessionPackageSurfaces.conversationExportService.exportConversation(
            {
              ...invocation.args[0],
              browserDownload: invocation.callerContext.surface === 'web'
            },
            invocation.callerContext.clientId
          ),
        stageLocalFileWithProgress: (invocation) => {
          if (!reportUploadProgress) throw new Error('Desktop upload progress is unavailable.')
          return projectLifecycle.uploadCommandOwner.stageLocalFile(invocation, {
            report: (progress) => {
              if (!invocation.callerLease.signal.aborted && invocation.callerLease.isCurrent())
                reportUploadProgress(invocation.callerContext.clientId, progress)
            }
          })
        }
      },
      events: applicationEvents,
      managedPreview: managedFiles.managedPreviewOwners,
      imageTasks,
      researchVideoPresentation: researchFilm.researchVideoPresentation,
      videoExportTools: researchFilm.videoExportTools,
      preview: {
        load: (request) => sessionPackages.previewStateRepository.get(request.projectId),
        save: (request) =>
          sessionPackages.previewStateRepository.save(
            request.projectId,
            request.state,
            request.expectedRevision
          ),
        delete: (request) => sessionPackages.previewStateRepository.delete(request.projectId)
      },
      templateGeneration,
      packageAttachments: createPackageAttachmentCommands(
        sessionPackageSurfaces,
        projectLifecycle.uploadCommandOwner,
        (projectId) =>
          broadcastToRenderers('project-files:changed', { projectId, sources: [], kind: 'delete' })
      ),
      projectFiles: projectLifecycle.projectFilesHandlers,
      projects: projectLifecycle.projectHandlers,
      sessions: {
        ...sessionSurfaces.sessionPersistenceHandlers,
        deleteRecoveryFile: async (request) => {
          await projectLifecycle.projectDeletionCoordinator.waitForProjectOperations([
            request.projectId
          ])
          await projectLifecycle.archiveCoordinator.withSessionRecoveryDeletion(
            request.projectId,
            request.fileName.slice(0, -5),
            () => sessionAuthority.sessionPersistenceCoordinator.deleteRecoveryFile(request)
          )
        },
        filterPdfContextCandidates: (request) =>
          documentReading.sessionPdfContextOwner.filterCandidates(request),
        linkPdfContext: (request) =>
          linkPdfContextWithCapability({
            read: () =>
              sessionAuthority.sessionPersistenceCoordinator.readSessionRuntimeContext(
                request.projectId,
                request.sessionId
              ),
            link: () => documentReading.sessionPdfContextOwner.linkWithResult(request),
            enable: () =>
              runtimeRef.current?.enableLiteratureContext(request.sessionId) ?? Promise.resolve(),
            rollback: (linked, previous) =>
              sessionAuthority.sessionPersistenceCoordinator
                .patchSessionRuntimeContext({
                  projectId: request.projectId,
                  sessionId: request.sessionId,
                  expectedRevision: linked.revision,
                  patch: { pdfContext: previous.pdfContext }
                })
                .then(() => undefined),
            onRollbackError: (error) => {
              documentReading.literatureContextLog.error('PDF context link rollback failed', {
                sessionId: request.sessionId,
                ...errorLogFields(error)
              })
            }
          }),
        unlinkPdfContext: async (request) => {
          const context = await documentReading.sessionPdfContextOwner.unlink(request)
          if ((context.pdfContext?.bindings.length ?? 0) === 0) {
            try {
              await runtimeRef.current?.disableLiteratureContext(request.sessionId)
            } catch (error) {
              documentReading.literatureContextLog.warn(
                'Literature capability disable failed after PDF unlink',
                {
                  sessionId: request.sessionId,
                  ...errorLogFields(error)
                }
              )
            }
          }
          return context
        },
        editDetails: (request) => sessionSurfaces.sessionDetailsOwner.edit(request),
        rename: async (request) =>
          sessionMetadataReceipt(await sessionSurfaces.sessionDetailsOwner.rename(request)),
        setPinned: async (request) => {
          const session =
            await sessionAuthority.sessionPersistenceCoordinator.setSessionPinned(request)
          try {
            applicationEvents.publish(LIFECYCLE_CHANNELS.sessionUpdated, {
              session,
              originClientId: 'main:session-pin'
            })
          } catch {
            // A derived notification cannot turn a durable metadata commit into a failed write.
          }
          return sessionMetadataReceipt(session)
        },
        bindTaskSession: (request) =>
          sessionAuthority.sessionPersistenceCoordinator.bindTaskSession(request),
        admitTaskTurn: (request) =>
          sessionAuthority.sessionPersistenceCoordinator.admitTaskTurn(request),
        stageTaskCompletion: (request) =>
          sessionAuthority.sessionPersistenceCoordinator.stageTaskCompletion(request),
        settleTaskCompletion: (request) =>
          sessionAuthority.sessionPersistenceCoordinator.settleTaskCompletion(request),
        failTaskRun: (request) =>
          sessionAuthority.sessionPersistenceCoordinator.failTaskRun(request),
        updateSessionConfiguration: (session, expectedRevision) =>
          sessionAuthority.sessionPersistenceCoordinator.updateSessionConfiguration(
            session,
            expectedRevision
          ),
        saveSession: async (session, options, authority) => {
          const result = authority
            ? await sessionSurfaces.sessionPersistenceHandlers.saveSession(
                session,
                options,
                authority
              )
            : await sessionSurfaces.sessionPersistenceHandlers.saveSession(session, options)
          sessionSurfaces.sessionDetailsOwner.afterSessionSaved(result.session)
          // Wake outside save completion: delivery may need the caller's data-root write gate.
          void delegation.delegatedWork.root.wakeMessages?.(result.session.id).catch((error) => {
            createLogger('delegation:messages').warn(
              'message wake after Session activation failed',
              diagnosticErrorFields(error)
            )
          })
          return result
        },
        deleteSession: (request) => artifactSurfaces.sessionDeletionOwner.delete(request)
      },
      uploads: projectLifecycle.uploadCommandOwner,
      withDataRootWrite
    },
    speech,
    host: {
      completionHandoff: createCompletionHandoffCommands(
        agentCompletion.completionHandoffLifecycle
      ),
      locale: localeOwner,
      network: createNetworkCommandOwner(),
      backgroundResults: settingsEffects.backgroundResultActivity,
      dictation,
      localModels,
      pdfStructure: documentReading.pdfStructureReader,
      cli: cliCommandOwner,
      github: githubCommandOwner,
      localFs: managedFiles.localFsService,
      logs: logsCommandOwner,
      notifications: {
        getDesktopAvailability: () => notificationDelivery.getAvailability(),
        sendTest: () => notificationDelivery.sendTest(),
        getSnapshot: () => storageStartup.notificationInbox.getSnapshot(),
        markRead: (request) => storageStartup.notificationInbox.markRead(request.ids),
        markAllRead: (request) =>
          storageStartup.notificationInbox.markAllRead(request.throughSequence),
        markSessionCompletionsRead: (request) =>
          storageStartup.notificationInbox.markSessionCompletionsRead(request.sessionIds),
        peekPendingOpenSession: () => taskNotifications.peekPendingOpenSession(),
        takePendingOpenSession: (expectedToken) =>
          taskNotifications.takePendingOpenSession(expectedToken)
      },
      reviewer: reviewerCommandOwner,
      storage: storageHandoff.storageCommandOwner,
      update: handoff.updateCommandOwner
    }
  }
  return { applicationCommandDependencies }
}
