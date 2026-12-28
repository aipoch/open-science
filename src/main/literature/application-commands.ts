import {
  teamLiteratureContract,
  type TeamLiteratureRequest,
  type TeamLiteratureResult
} from '../../shared/team-literature'
import type { OverviewBatchRequest, OverviewBatch } from '../../shared/literature-overview-batch'
import type {
  LiteratureOverviewRequest,
  LiteratureOverviewResult
} from '../../shared/literature-overview'
import { type JournalRequest, type JournalResult } from '@aipoch/journal-catalog/contracts'
import {
  type LiteraturePublicationCheckRequest,
  type LiteraturePublicationCheckResult,
  type LiteratureRelatedRequest,
  type LiteratureRelatedResult,
  type LiteratureFullTextRequest,
  type LiteratureFullTextProgress,
  type LiteratureSupplementRequest,
  type LiteratureSupplementAttachmentRequest,
  type LiteratureSupplementAttachmentResult,
  type LiteratureSupplementResult,
  type LiteratureMetadataCompletionRequest
} from '@aipoch/literature-discovery/contracts'
import {
  type LiteratureJobRequest,
  type LiteratureJobsResult
} from '@aipoch/literature-discovery/jobs'
import {
  type LiteratureCatalogCommand,
  type LiteratureCatalogReceipt,
  type LiteratureCatalogSearchRequest,
  type LiteratureCitationStylesRequest,
  type LiteratureCitationStylesResult,
  type LiteratureFormatDocumentRequest,
  type LiteratureFormatDocumentResult,
  type LiteratureFormatReferencesRequest,
  type LiteratureFormatReferencesResult,
  type LiteratureFullTextResult,
  type LiteratureItemView,
  type LiteratureMetadataCompletionResult,
  type LiteraturePdfCancelImportRequest,
  type LiteraturePdfImportReceipt,
  type LiteratureRecordImportRequest,
  type LiteratureRecordImportResult,
  type LiteratureSourceRecordView
} from '@aipoch/literature-library/contracts'
import { type LiteratureItemInput } from '@aipoch/literature-library/item'
import { journalAttributesContract } from '../../shared/journal-attributes'
import {
  literatureApplicationCommandContracts,
  type LiteratureCandidateStatesRequest,
  type LiteratureCandidateStatesResult,
  pdfAddToLiteratureContract,
  type LiteratureCatalogSearchPage,
  type LiteraturePdfImportRequest
} from '../../shared/literature'
import {
  literatureCollectorContract,
  type CollectorRequest,
  type CollectorResult
} from '../../shared/literature-collector'
import {
  literatureExportRecordContract,
  type LiteratureExportRecordRequest,
  type LiteratureExportRecordResult
} from '../../shared/literature-export'
import { literatureJobsContract } from '../../shared/literature-jobs'
import {
  literatureSourceSearchContract,
  type LiteratureSourceSearchRequest,
  type LiteratureSourceSearchResult
} from '../../shared/literature-source-search'
import type { PdfAddToLiteratureRequest } from '../../shared/pdf-annotations'
import {
  defineApplicationCommand,
  defineApplicationCommandGroup,
  type ApplicationCommandInstallation,
  type ApplicationCallerLease,
  type ApplicationCommandRegistrar
} from '../application-command-router'
import { canSatisfyHumanApproval } from '../caller-context'
import { withDataRootWrite } from '../storage/migration-state'

type LiteratureCommandOwner = Readonly<{
  searchSource(
    request: LiteratureSourceSearchRequest,
    signal?: AbortSignal,
    access?: 'manual' | 'connector'
  ): Promise<LiteratureSourceSearchResult>
  overviewBatch(request: OverviewBatchRequest, signal?: AbortSignal): Promise<OverviewBatch | null>
  studySnapshot(
    request: LiteratureOverviewRequest,
    signal?: AbortSignal
  ): Promise<LiteratureOverviewResult>
  getCandidateStates(
    request: LiteratureCandidateStatesRequest
  ): Promise<LiteratureCandidateStatesResult>
  addPdf(
    request: PdfAddToLiteratureRequest,
    signal?: AbortSignal
  ): Promise<LiteraturePdfImportReceipt>
  journals(request: JournalRequest): Promise<JournalResult>
  team(request: TeamLiteratureRequest, signal: AbortSignal): Promise<TeamLiteratureResult>
  collect(request: CollectorRequest, signal?: AbortSignal): Promise<CollectorResult>
  exportRecord(request: LiteratureExportRecordRequest): Promise<LiteratureExportRecordResult>
  jobs(request: LiteratureJobRequest): Promise<LiteratureJobsResult>
  supplementAttachmentProgress(
    request: LiteratureSupplementAttachmentRequest
  ): LiteratureFullTextProgress | null
  supplementAttachment(
    request: LiteratureSupplementAttachmentRequest,
    signal?: AbortSignal
  ): Promise<LiteratureSupplementAttachmentResult>
  related(request: LiteratureRelatedRequest, signal?: AbortSignal): Promise<LiteratureRelatedResult>
  supplements(
    request: LiteratureSupplementRequest,
    signal?: AbortSignal
  ): Promise<LiteratureSupplementResult>
  publicationCheck(
    request: LiteraturePublicationCheckRequest,
    signal?: AbortSignal
  ): Promise<LiteraturePublicationCheckResult>
  fullText(request: LiteratureFullTextRequest): Promise<LiteratureFullTextResult>
  lookupMetadata(reference: string, signal?: AbortSignal): Promise<LiteratureItemInput>
  completeMetadata(
    request: LiteratureMetadataCompletionRequest
  ): Promise<LiteratureMetadataCompletionResult>
  search(request: LiteratureCatalogSearchRequest): Promise<LiteratureCatalogSearchPage>
  sources(itemId: string): Promise<LiteratureSourceRecordView[]>
  get(itemId: string): Promise<LiteratureItemView | undefined>
  formatReferences(
    request: LiteratureFormatReferencesRequest
  ): Promise<LiteratureFormatReferencesResult>
  formatDocument(request: LiteratureFormatDocumentRequest): Promise<LiteratureFormatDocumentResult>
  citationStyles(request: LiteratureCitationStylesRequest): Promise<LiteratureCitationStylesResult>
  importRecords(request: LiteratureRecordImportRequest): Promise<LiteratureRecordImportResult>
  importPdf(
    request: LiteraturePdfImportRequest,
    signal?: AbortSignal
  ): Promise<LiteraturePdfImportReceipt>
  cancelPdfImport(request: LiteraturePdfCancelImportRequest): { cancelled: boolean }
  transact(command: LiteratureCatalogCommand): Promise<LiteratureCatalogReceipt>
}>

const literatureApplicationCommands = Object.freeze({
  searchSource: defineApplicationCommand<
    'literature:search-source',
    readonly [LiteratureSourceSearchRequest],
    LiteratureSourceSearchResult
  >('literature:search-source', literatureSourceSearchContract),
  getCandidateStates: defineApplicationCommand<
    'literature:get-candidate-states',
    readonly [LiteratureCandidateStatesRequest],
    LiteratureCandidateStatesResult
  >('literature:get-candidate-states', literatureApplicationCommandContracts.getCandidateStates),
  addPdf: defineApplicationCommand<
    'literature:add-pdf',
    readonly [PdfAddToLiteratureRequest],
    LiteraturePdfImportReceipt
  >('literature:add-pdf', pdfAddToLiteratureContract),
  team: defineApplicationCommand<
    'literature:team',
    readonly [TeamLiteratureRequest],
    TeamLiteratureResult
  >('literature:team', teamLiteratureContract),
  journals: defineApplicationCommand<
    'literature:journals',
    readonly [JournalRequest],
    JournalResult
  >('literature:journals', journalAttributesContract),
  collect: defineApplicationCommand<
    'literature:collect',
    readonly [CollectorRequest],
    CollectorResult
  >('literature:collect', literatureCollectorContract),
  exportRecord: defineApplicationCommand<
    'literature:export-record',
    readonly [LiteratureExportRecordRequest],
    LiteratureExportRecordResult
  >('literature:export-record', literatureExportRecordContract),
  jobs: defineApplicationCommand<
    'literature:jobs',
    readonly [LiteratureJobRequest],
    LiteratureJobsResult
  >('literature:jobs', literatureJobsContract),
  supplementAttachmentProgress: defineApplicationCommand<
    'literature:supplement-attachment-progress',
    readonly [LiteratureSupplementAttachmentRequest],
    LiteratureFullTextProgress | null
  >(
    'literature:supplement-attachment-progress',
    literatureApplicationCommandContracts.supplementAttachmentProgress
  ),
  supplementAttachment: defineApplicationCommand<
    'literature:supplement-attachment',
    readonly [LiteratureSupplementAttachmentRequest],
    LiteratureSupplementAttachmentResult
  >('literature:supplement-attachment', literatureApplicationCommandContracts.supplementAttachment),
  publicationCheck: defineApplicationCommand<
    'literature:publication-check',
    readonly [LiteraturePublicationCheckRequest],
    LiteraturePublicationCheckResult
  >('literature:publication-check', literatureApplicationCommandContracts.publicationCheck),
  cancelRelated: defineApplicationCommand<
    'literature:cancel-related',
    readonly [{ requestId: string }],
    void
  >('literature:cancel-related', literatureApplicationCommandContracts.cancelRelated),
  related: defineApplicationCommand<
    'literature:related',
    readonly [LiteratureRelatedRequest],
    LiteratureRelatedResult
  >('literature:related', literatureApplicationCommandContracts.related),
  supplements: defineApplicationCommand<
    'literature:supplements',
    readonly [LiteratureSupplementRequest],
    LiteratureSupplementResult
  >('literature:supplements', literatureApplicationCommandContracts.supplements),
  fullText: defineApplicationCommand<
    'literature:full-text',
    readonly [LiteratureFullTextRequest],
    LiteratureFullTextResult
  >('literature:full-text', literatureApplicationCommandContracts.fullText),
  lookupMetadata: defineApplicationCommand<
    'literature:lookup-metadata',
    readonly [string, string?],
    LiteratureItemInput
  >('literature:lookup-metadata', literatureApplicationCommandContracts.lookupMetadata),
  overviewBatch: defineApplicationCommand<
    'literature:overview-batch',
    readonly [OverviewBatchRequest],
    OverviewBatch | null
  >('literature:overview-batch', literatureApplicationCommandContracts.overviewBatch),
  studySnapshot: defineApplicationCommand<
    'literature:study-snapshot',
    readonly [LiteratureOverviewRequest],
    LiteratureOverviewResult
  >('literature:study-snapshot', literatureApplicationCommandContracts.studySnapshot),
  completeMetadata: defineApplicationCommand<
    'literature:complete-metadata',
    readonly [LiteratureMetadataCompletionRequest],
    LiteratureMetadataCompletionResult
  >('literature:complete-metadata', literatureApplicationCommandContracts.completeMetadata),
  search: defineApplicationCommand<
    'literature:search',
    readonly [LiteratureCatalogSearchRequest],
    LiteratureCatalogSearchPage
  >('literature:search', literatureApplicationCommandContracts.search),
  sources: defineApplicationCommand<
    'literature:sources',
    readonly [string],
    LiteratureSourceRecordView[]
  >('literature:sources', literatureApplicationCommandContracts.sources),
  get: defineApplicationCommand<
    'literature:get',
    readonly [string],
    LiteratureItemView | undefined
  >('literature:get', literatureApplicationCommandContracts.get),
  formatReferences: defineApplicationCommand<
    'literature:format-references',
    readonly [LiteratureFormatReferencesRequest],
    LiteratureFormatReferencesResult
  >('literature:format-references', literatureApplicationCommandContracts.formatReferences),
  formatDocument: defineApplicationCommand<
    'literature:format-document',
    readonly [LiteratureFormatDocumentRequest],
    LiteratureFormatDocumentResult
  >('literature:format-document', literatureApplicationCommandContracts.formatDocument),
  citationStyles: defineApplicationCommand<
    'literature:citation-styles',
    readonly [LiteratureCitationStylesRequest],
    LiteratureCitationStylesResult
  >('literature:citation-styles', literatureApplicationCommandContracts.citationStyles),
  importPdf: defineApplicationCommand<
    'literature:import-pdf',
    readonly [LiteraturePdfImportRequest],
    LiteraturePdfImportReceipt
  >('literature:import-pdf', literatureApplicationCommandContracts.importPdf),
  cancelPdfImport: defineApplicationCommand<
    'literature:cancel-pdf-import',
    readonly [LiteraturePdfCancelImportRequest],
    { cancelled: boolean }
  >('literature:cancel-pdf-import', literatureApplicationCommandContracts.cancelPdfImport),
  importRecords: defineApplicationCommand<
    'literature:import-records',
    readonly [LiteratureRecordImportRequest],
    LiteratureRecordImportResult
  >('literature:import-records', literatureApplicationCommandContracts.importRecords),
  transact: defineApplicationCommand<
    'literature:transact',
    readonly [LiteratureCatalogCommand],
    LiteratureCatalogReceipt
  >('literature:transact', literatureApplicationCommandContracts.transact)
})

const literatureApplicationCommandGroup = defineApplicationCommandGroup('literature', [
  literatureApplicationCommands.searchSource,
  literatureApplicationCommands.getCandidateStates,
  literatureApplicationCommands.journals,
  literatureApplicationCommands.team,
  literatureApplicationCommands.collect,
  literatureApplicationCommands.exportRecord,
  literatureApplicationCommands.jobs,
  literatureApplicationCommands.fullText,
  literatureApplicationCommands.related,
  literatureApplicationCommands.cancelRelated,
  literatureApplicationCommands.publicationCheck,
  literatureApplicationCommands.supplements,
  literatureApplicationCommands.supplementAttachment,
  literatureApplicationCommands.supplementAttachmentProgress,
  literatureApplicationCommands.lookupMetadata,
  literatureApplicationCommands.completeMetadata,
  literatureApplicationCommands.studySnapshot,
  literatureApplicationCommands.overviewBatch,
  literatureApplicationCommands.citationStyles,
  literatureApplicationCommands.formatReferences,
  literatureApplicationCommands.formatDocument,
  literatureApplicationCommands.get,
  literatureApplicationCommands.sources,
  literatureApplicationCommands.importPdf,
  literatureApplicationCommands.addPdf,
  literatureApplicationCommands.cancelPdfImport,
  literatureApplicationCommands.importRecords,
  literatureApplicationCommands.search,
  literatureApplicationCommands.transact
] as const)

export type LiteratureCommandInstallation = ApplicationCommandInstallation & {
  whenIdle(): Promise<void>
}

const registerLiteratureApplicationCommands = (
  registrar: ApplicationCommandRegistrar,
  owner: LiteratureCommandOwner
): LiteratureCommandInstallation => {
  const scope = registrar.createScope()
  const lifetime = new AbortController()
  const pending = new Set<Promise<unknown>>()
  const lookups = new Map<string, AbortController>()
  // A cancellation can overtake its HTTP lookup. Retain bounded, short-lived tombstones.
  const cancelled = new Map<string, number>()
  const requestKey = (lease: { leaseId: string; generation: number }, requestId: string): string =>
    JSON.stringify([lease.leaseId, lease.generation, requestId])
  const pruneCancelled = (): void => {
    for (const [key, until] of cancelled) if (until <= Date.now()) cancelled.delete(key)
  }
  const run = <Result>(
    operation: () => Promise<Result> | Result,
    write = true
  ): Promise<Result> => {
    const task = Promise.resolve().then(() => {
      lifetime.signal.throwIfAborted()
      return write ? withDataRootWrite(async () => operation()) : operation()
    })
    pending.add(task)
    void task.then(
      () => pending.delete(task),
      () => pending.delete(task)
    )
    return task
  }
  const runLookup = <T>(
    callerLease: ApplicationCallerLease,
    requestId: string | undefined,
    operation: (signal: AbortSignal) => Promise<T>
  ): Promise<T> => {
    const key = requestId ? requestKey(callerLease, requestId) : crypto.randomUUID()
    pruneCancelled()
    if (lookups.has(key)) throw new Error('Citation request is already active.')
    if (lookups.size >= 200) throw new Error('Too many active citation requests.')
    const cancellation = new AbortController()
    if (cancelled.has(key)) cancellation.abort()
    lookups.set(key, cancellation)
    const signal = AbortSignal.any([callerLease.signal, lifetime.signal, cancellation.signal])
    return run(() => {
      signal.throwIfAborted()
      return operation(signal)
    }, false).finally(() => {
      lookups.delete(key)
    })
  }
  try {
    scope.registerGroup(literatureApplicationCommandGroup, {
      'literature:search-source': ({ args, callerLease, callerContext }) => {
        const manual =
          canSatisfyHumanApproval(callerContext) &&
          (callerContext.surface === 'electron' ||
            (callerContext.surface === 'web' &&
              callerContext.authorities.includes('manual-literature-search')))
        return runLookup(callerLease, args[0].requestId, (signal) =>
          owner.searchSource(args[0], signal, manual ? 'manual' : 'connector')
        )
      },
      'literature:collect': ({ args, callerLease }) =>
        run(() => owner.collect(args[0], AbortSignal.any([callerLease.signal, lifetime.signal]))),
      'literature:get-candidate-states': ({ args }) => run(() => owner.getCandidateStates(args[0])),
      'literature:team': ({ args, callerLease }) =>
        run(() => owner.team(args[0], AbortSignal.any([callerLease.signal, lifetime.signal]))),
      'literature:journals': ({ args }) => run(() => owner.journals(args[0])),
      'literature:export-record': ({ args }) => run(() => owner.exportRecord(args[0])),
      'literature:jobs': ({ args }) => run(() => owner.jobs(args[0])),
      'literature:supplement-attachment-progress': ({ args }) =>
        run(() => owner.supplementAttachmentProgress(args[0]), false),
      'literature:supplement-attachment': ({ args, callerLease }) =>
        run(() =>
          owner.supplementAttachment(
            args[0],
            AbortSignal.any([callerLease.signal, lifetime.signal])
          )
        ),
      'literature:cancel-related': ({ args, callerLease }) => {
        const key = requestKey(callerLease, args[0].requestId)
        const active = lookups.get(key)
        if (active) active.abort()
        else {
          pruneCancelled()
          if (cancelled.size >= 200) cancelled.delete(cancelled.keys().next().value!)
          cancelled.set(key, Date.now() + 30_000)
        }
      },
      'literature:related': ({ args, callerLease }) => {
        const request = args[0]
        return runLookup(callerLease, request.requestId, (signal) => owner.related(request, signal))
      },
      'literature:supplements': ({ args, callerLease }) =>
        run(
          () => owner.supplements(args[0], AbortSignal.any([callerLease.signal, lifetime.signal])),
          false
        ),
      'literature:publication-check': ({ args, callerLease }) =>
        run(
          () =>
            owner.publicationCheck(args[0], AbortSignal.any([callerLease.signal, lifetime.signal])),
          false
        ),
      'literature:full-text': ({ args }) => run(() => owner.fullText(args[0])),
      'literature:lookup-metadata': ({ args, callerLease }) =>
        runLookup(callerLease, args[1], (signal) => owner.lookupMetadata(args[0], signal)),
      'literature:study-snapshot': ({ args, callerLease }) =>
        run(
          () =>
            owner.studySnapshot(args[0], AbortSignal.any([callerLease.signal, lifetime.signal])),
          false
        ),
      'literature:overview-batch': ({ args, callerLease }) =>
        run(
          () =>
            owner.overviewBatch(args[0], AbortSignal.any([callerLease.signal, lifetime.signal])),
          false
        ),
      'literature:complete-metadata': ({ args }) => run(() => owner.completeMetadata(args[0])),
      'literature:citation-styles': ({ args }) => run(() => owner.citationStyles(args[0])),
      'literature:format-references': ({ args }) => run(() => owner.formatReferences(args[0])),
      'literature:format-document': ({ args }) => run(() => owner.formatDocument(args[0])),
      'literature:sources': ({ args }) => run(() => owner.sources(args[0])),
      'literature:get': ({ args }) => run(() => owner.get(args[0])),
      'literature:import-pdf': ({ args, callerLease }) =>
        run(() => owner.importPdf(args[0], AbortSignal.any([callerLease.signal, lifetime.signal]))),
      'literature:add-pdf': ({ args, callerLease }) =>
        run(() => owner.addPdf(args[0], AbortSignal.any([callerLease.signal, lifetime.signal]))),
      'literature:cancel-pdf-import': ({ args }) =>
        run(() => owner.cancelPdfImport(args[0]), false),
      'literature:import-records': ({ args }) => run(() => owner.importRecords(args[0])),
      'literature:search': ({ args }) => run(() => owner.search(args[0])),
      'literature:transact': ({ args }) => run(() => owner.transact(args[0]))
    })
    const installation = scope.complete(() =>
      lifetime.abort(new Error('Literature commands are uninstalled.'))
    )
    return {
      ...installation,
      async whenIdle() {
        while (pending.size) await Promise.allSettled([...pending])
      }
    }
  } catch (error) {
    scope.rollback()
    throw error
  }
}

export {
  literatureApplicationCommandGroup,
  literatureApplicationCommands,
  registerLiteratureApplicationCommands
}
export type { LiteratureCommandOwner }
