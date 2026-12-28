import { LiteratureOverviewBatch } from '../literature/overview-batch'
import { LiteratureOverviewService, LiteratureOverviewStore } from '../literature/overview'
import { RestrictedInferenceRunner } from '../acp/restricted-inference-runner'
import { runtimeMetadata } from '../runtime-metadata'
import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import { LiteratureCitationFormatter } from '@aipoch/literature-citations'
import { LiteratureCitationStyleLibrary } from '@aipoch/literature-citations/styles'
import {
  LiteratureBatchJobs,
  LiteratureFullTextFinder,
  LiteratureRelatedFinder,
  LiteratureSupplementFinder,
  LiteraturePublicationChecker,
  LiteratureMetadataEnricher,
  LiteratureReferenceResolver
} from '@aipoch/literature-discovery'
import { downloadFullText } from '@aipoch/literature-discovery/download'
import type { LiteratureItemView } from '@aipoch/literature-library/contracts'
import { tunnelThroughProxy } from '@aipoch/notebook-network-sandbox'
import { join } from 'node:path'
import type { ApplicationEvents } from '../application-events'
import { type ApplicationModuleBuilder } from '../application-runtime'
import { AgentPdfAcquisition } from '../literature/agent-pdf-acquisition'
import { LiteratureCatalog } from '../literature/catalog'
import { LiteratureCollector } from '../literature/collector'
import { LiteratureCitationDocument } from '../literature/citation-document'
import { discoveryJobOptions } from '../literature/discovery-adapters'
import { LiteratureDocumentReader } from '../literature/document-reader'
import { JournalAttributes } from '../literature/journal-attributes'
import { TeamLiteratureService } from '../literature/team-service'
import { LiteraturePdfImporter } from '../literature/pdf-importer'
import { LiteratureSupplementAttachments } from '../literature/supplement-attachments'
import { createLiteratureScreening } from '../literature/screening-adapter'
import { MemoryRepository } from '../memory/repository'
import { MemoryService } from '../memory/service'
import { netFetchStandard } from '../network-fetch'
import { PdfAnnotationRepository } from '../pdf-annotations/repository'
import { PdfAnnotationService } from '../pdf-annotations/service'
import { getProjectDbClient } from '../projects/prisma-client'
import { runtimeNetwork } from '../runtime-network'
import type { SessionPersistenceCommands } from '../session-persistence/coordinator'
import { tryDecryptKey } from '../settings/crypto'
import { SettingsService } from '../settings/service'
import { fetchTeamLiteratureBlob } from '../settings/team-api'
import { parseSystemProxyRules } from '../settings/system-proxy'
import { SpecialistService } from '../specialist/service'
import { resolveConfigRoot, resolveDataRoot } from '../storage-root'
import { ContentRepository } from '../storage/content-repository'
import { TagRepository } from '../tags/repository'
import { TagResourceCatalog } from '../tags/resource-catalog'
import { TagService } from '../tags/service'
import { inspectPdfPageCount } from '../uploads/attachment-media'
import { createDefaultUploadRepository } from '../uploads/ipc'

export async function composeResearchCatalog({
  applicationEvents,
  settingsService,
  restrictedInferencePool,
  uploadRepository,
  contentRepository,
  configRoot,
  sessionPersistenceCoordinator,
  pdfAnnotationTagEvents,
  pdfAnnotationRepository,
  pdfAnnotationService,
  literatureContextLog,
  literatureDocumentReader,
  specialistService,
  modules
}: {
  applicationEvents: ApplicationEvents
  settingsService: SettingsService
  restrictedInferencePool?: import('../acp/restricted-inference-pool').RestrictedInferencePool
  uploadRepository: ReturnType<typeof createDefaultUploadRepository>
  contentRepository: ContentRepository
  configRoot: ReturnType<typeof resolveConfigRoot>
  sessionPersistenceCoordinator: Pick<SessionPersistenceCommands, 'withLiteratureAttachmentRemoval'>
  pdfAnnotationTagEvents: { notify?: () => Promise<void> }
  pdfAnnotationRepository: PdfAnnotationRepository
  pdfAnnotationService: PdfAnnotationService
  literatureContextLog: ReturnType<typeof createLogger>
  literatureDocumentReader: LiteratureDocumentReader
  specialistService: SpecialistService
  modules: ApplicationModuleBuilder
}): Promise<{
  tagService: TagService
  memoryService: MemoryService
  literatureCatalog: LiteratureCatalog
  literatureOverviewBatch: LiteratureOverviewBatch
  literatureOverview: LiteratureOverviewService
  journalAttributes: JournalAttributes
  teamLiterature: TeamLiteratureService
  literatureCitationFormatter: LiteratureCitationFormatter
  literatureCitationDocument: LiteratureCitationDocument
  literatureReferenceResolver: LiteratureReferenceResolver
  literatureMetadataEnricher: LiteratureMetadataEnricher<LiteratureItemView>
  literatureSupplementAttachments: LiteratureSupplementAttachments
  literatureRelatedFinder: LiteratureRelatedFinder
  literatureSupplementFinder: LiteratureSupplementFinder
  literaturePublicationChecker: LiteraturePublicationChecker
  literatureFullTextFinder: LiteratureFullTextFinder<LiteratureItemView>
  literaturePdfImporter: LiteraturePdfImporter
  literatureCollector: LiteratureCollector
  literaturePdfAcquisition: AgentPdfAcquisition
  literatureBatchJobs: LiteratureBatchJobs
  removeResourceTagsOrThrow: (
    resources: Parameters<TagService['removeResources']>[0]
  ) => Promise<void>
  removeResourceTags: (resources: Parameters<TagService['removeResources']>[0]) => Promise<void>
}> {
  const tagService = new TagService(
    new TagRepository(() => getProjectDbClient(configRoot)),
    new TagResourceCatalog({
      listSkills: () => settingsService.listSkills(),
      listConnectors: () => settingsService.listConnectors(),
      listSpecialists: async () =>
        (await specialistService.listForSettings()).filter(({ kind }) => kind !== 'reviewer'),
      listPdfAnnotations: async () =>
        (await getProjectDbClient(configRoot)).pdfAnnotation.findMany({ select: { id: true } }),
      listLiteratureItems: async () => {
        const database = await getProjectDbClient(configRoot)
        return database.literatureItem.findMany({
          select: { id: true }
        })
      }
    }),
    applicationEvents,
    (request) => pdfAnnotationService.setTagAssignment(request)
  )
  pdfAnnotationTagEvents.notify = () => tagService.notifyAssignmentsChanged()
  const memoryService = new MemoryService(
    new MemoryRepository(() => getProjectDbClient(configRoot)),
    applicationEvents
  )
  let smartCollectionRevision = 0
  const smartCollections = createLiteratureScreening(
    () => getProjectDbClient(configRoot),
    settingsService.classification,
    (id) =>
      applicationEvents.publish('literature:changed', {
        revision: ++smartCollectionRevision,
        collectionIds: [id]
      }),
    (request) => literatureDocumentReader.classificationEvidence(request)
  )
  await modules.add({ smartCollections }, ({ smartCollections: owner }) => ({
    name: 'literature-smart-collections',
    capability: owner,
    start: () => owner.start(),
    dispose: () => owner.dispose()
  }))
  const journalsChanged = (): void =>
    applicationEvents.publish('literature:changed', { revision: ++smartCollectionRevision })
  const journalAttributes = new JournalAttributes(
    () => getProjectDbClient(configRoot),
    journalsChanged,
    () => teamLiterature.getActiveTeamScopeKey()
  )
  const literatureCatalog = new LiteratureCatalog(
    () => getProjectDbClient(configRoot),
    () => tagService.notifyAssignmentsChanged(),
    contentRepository,
    (remove) => sessionPersistenceCoordinator.withLiteratureAttachmentRemoval(remove),
    (event) => {
      journalAttributes.referencesChanged()
      applicationEvents.publish('literature:changed', {
        ...event,
        revision: ++smartCollectionRevision
      })
    },
    smartCollections,
    journalAttributes
  )
  const overviewRunner = await modules.add(
    new RestrictedInferenceRunner({
      appVersion: runtimeMetadata().version,
      configRoot,
      profileNamespace: 'study-snapshot',
      restrictedInferencePool,
      resolveTarget: (target, context) =>
        settingsService.resolveExplicitAgentBackend(target, context),
      allowNativeCodexSubscription: true
    }),
    (runner) => ({
      name: 'literature-overview-inference',
      capability: runner,
      dispose: () => runner.shutdown()
    })
  )
  void overviewRunner
    .sweepStaleProfiles()
    .catch((error) =>
      literatureContextLog.warn('Paper overview profile cleanup failed', errorLogFields(error))
    )
  const overviewStore = new LiteratureOverviewStore(
    () => join(resolveDataRoot(), 'literature', 'study-snapshots'),
    () => teamLiterature.getActiveTeamScopeKey()
  )
  const literatureOverview = new LiteratureOverviewService({
    store: overviewStore,
    catalog: literatureCatalog,
    reader: literatureDocumentReader,
    infer: async ({ prompt, systemPrompt, signal }) =>
      overviewRunner.run({
        prompt,
        systemPrompt,
        signal,
        target: await settingsService.captureActiveExplicitAgentBackendTarget(),
        agentName: 'open-science-overview',
        description: 'Summarize a single paper without tools.',
        outputLimitBytes: 24_000
      })
  })
  const literatureOverviewBatch = new LiteratureOverviewBatch(
    () => join(resolveDataRoot(), 'literature', 'snapshot-batch.json'),
    literatureOverview
  )
  const literatureCitationStyles = new LiteratureCitationStyleLibrary(
    join(resolveDataRoot(), 'literature', 'citation-styles'),
    { getTeamStylesDir: () => teamLiterature.getActiveTeamStylesDir() }
  )
  const teamAccountOwner = settingsService.getTeamLiteratureAccount()
  const teamLiterature = new TeamLiteratureService({
    teamAccountOwner,
    download: fetchTeamLiteratureBlob,
    getPrismaClient: () => getProjectDbClient(configRoot),
    getStorageRoot: resolveDataRoot,
    literatureCatalog,
    journalAttributes,
    citationStyles: literatureCitationStyles,
    overviews: overviewStore,
    contentRepository,
    uploads: uploadRepository,
    onChanged: (kind) => {
      if (kind !== 'library') literatureCitationStyles.invalidateTeamStyles()
      if (kind === 'connection') journalAttributes.datasetsChanged()
      journalsChanged()
    }
  })
  await modules.add(teamLiterature, (capability) => {
    let unsubscribe: (() => void) | undefined
    return {
      name: 'team-literature',
      capability,
      start: () => {
        capability.handleTeamViewChanged()
        unsubscribe = teamAccountOwner.subscribeViewChanged(() =>
          capability.handleTeamViewChanged()
        )
      },
      dispose: async () => {
        unsubscribe?.()
        await capability.dispose()
      }
    }
  })
  const literatureCitationFormatter = new LiteratureCitationFormatter(literatureCitationStyles)
  const literatureCitationDocument = new LiteratureCitationDocument(
    literatureCatalog,
    literatureCitationFormatter
  )
  const literatureReferenceResolver = new LiteratureReferenceResolver(netFetchStandard)
  const literatureMetadataEnricher = new LiteratureMetadataEnricher(
    literatureCatalog,
    netFetchStandard
  )
  const downloadLiteraturePdf: typeof downloadFullText = (
    url,
    maxBytes,
    onProgress,
    _resolveProxy,
    signal,
    _tunnel,
    options
  ) =>
    downloadFullText(
      url,
      maxBytes,
      onProgress,
      async (target) => {
        const environment = parseSystemProxyRules(await runtimeNetwork().resolveProxy(target))
        return environment.HTTPS_PROXY ?? environment.ALL_PROXY
      },
      signal,
      (proxy, address, port, signal) => tunnelThroughProxy(proxy, address, port, undefined, signal),
      options
    )
  const literatureRelatedFinder = new LiteratureRelatedFinder({
    catalog: literatureCatalog,
    fetch: netFetchStandard,
    onDiagnostic: (diagnostic) =>
      literatureContextLog.warn('Citation source request diagnostic', diagnostic)
  })
  const literaturePublicationChecker = new LiteraturePublicationChecker({
    catalog: literatureCatalog,
    fetch: netFetchStandard
  })
  const literatureSupplementFinder = new LiteratureSupplementFinder({
    catalog: literatureCatalog,
    fetch: netFetchStandard
  })
  const literatureSupplementAttachments = new LiteratureSupplementAttachments({
    finder: literatureSupplementFinder,
    catalog: literatureCatalog,
    content: contentRepository,
    download: downloadLiteraturePdf,
    pageCount: inspectPdfPageCount
  })
  const literatureFullTextFinder = new LiteratureFullTextFinder({
    fetch: netFetchStandard,
    pageCount: inspectPdfPageCount,
    catalog: literatureCatalog,
    content: contentRepository,
    download: downloadLiteraturePdf,
    openAlexKey: async () =>
      tryDecryptKey((await settingsService.getConnectors())?.openAlexApiKeyRef),
    contactEmail: async () => (await settingsService.getConnectors())?.contactEmail
  })
  const literaturePdfImporter = new LiteraturePdfImporter({
    uploads: uploadRepository,
    content: contentRepository,
    catalog: literatureCatalog,
    annotations: pdfAnnotationRepository,
    workspace: { annotations: pdfAnnotationRepository, sources: pdfAnnotationService },
    onNativeImportProgress: (progress) =>
      applicationEvents.publish('pdf-annotations:import-progress', progress)
  })
  const literatureCollector = new LiteratureCollector({
    catalog: literatureCatalog,
    content: contentRepository
  })
  const literaturePdfAcquisition = new AgentPdfAcquisition({
    catalog: literatureCatalog,
    fullText: literatureFullTextFinder,
    content: contentRepository,
    download: downloadLiteraturePdf
  })
  const literatureBatchJobs = new LiteratureBatchJobs({
    ...discoveryJobOptions,
    path: join(resolveDataRoot(), 'literature', 'batch-jobs.json'),
    catalog: literatureCatalog,
    metadata: literatureMetadataEnricher,
    fullText: literatureFullTextFinder,
    onError: (error) =>
      literatureContextLog.error('Literature batch task failed', errorLogFields(error))
  })
  await modules.add(undefined, () => ({
    name: 'literature-batch-jobs',
    capability: undefined,
    dispose: () => literatureBatchJobs.close()
  }))
  const tagCleanupLog = createLogger('tags:cleanup')
  const removeResourceTagsOrThrow = async (
    resources: Parameters<TagService['removeResources']>[0]
  ): Promise<void> => tagService.removeResources(resources)
  const removeResourceTags = async (
    resources: Parameters<TagService['removeResources']>[0]
  ): Promise<void> => {
    try {
      await removeResourceTagsOrThrow(resources)
    } catch (error) {
      tagCleanupLog.warn('resource deletion Tag cleanup failed', { error, resources })
    }
  }
  return {
    tagService,
    memoryService,
    journalAttributes,
    teamLiterature,
    literatureCatalog,
    literatureOverview,
    literatureOverviewBatch,
    literatureCitationFormatter,
    literatureCitationDocument,
    literatureReferenceResolver,
    literatureMetadataEnricher,
    literatureFullTextFinder,
    literatureRelatedFinder,
    literatureSupplementFinder,
    literaturePublicationChecker,
    literatureSupplementAttachments,
    literaturePdfImporter,
    literatureCollector,
    literaturePdfAcquisition,
    literatureBatchJobs,
    removeResourceTagsOrThrow,
    removeResourceTags
  }
}
