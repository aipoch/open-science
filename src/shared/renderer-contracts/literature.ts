import type { LiteratureSynthesisRequest, LiteratureSynthesisResult } from '../literature-synthesis'
import type { OverviewBatchRequest, OverviewBatch } from '../literature-overview-batch'
import type {
  LiteratureSourceSearchRequest,
  LiteratureSourceSearchResult
} from '../literature-source-search'
import type { CollectorRequest, CollectorResult } from '../literature-collector'
import type { LiteratureOverviewRequest, LiteratureOverviewResult } from '../literature-overview'
import type {
  LiteraturePublicationCheckRequest,
  LiteraturePublicationCheckResult,
  LiteratureRelatedRequest,
  LiteratureRelatedResult,
  LiteratureSupplementRequest,
  LiteratureSupplementAttachmentRequest,
  LiteratureFullTextProgress,
  LiteratureSupplementAttachmentResult,
  LiteratureSupplementResult
} from '@aipoch/literature-discovery/contracts'
import type {
  PdfTranslationBeginResult,
  PdfTranslationEdition,
  PdfTranslationOperationRequest,
  PdfTranslationPdfResult,
  PdfTranslationRunRequest,
  PdfTranslationRunResult
} from '@aipoch/pdf-translation/contracts'
import type { PdfAddToLiteratureRequest } from '../pdf-annotations'
import type {
  PdfTranslationBeginRequest,
  PdfTranslationCheckpoint,
  PdfTranslationCheckpointRequest,
  PdfTranslationPdfRequest,
  PdfTranslationRecordLayoutRequest,
  PdfTranslationSaveSnapshotRequest,
  PdfTranslationSelectEditionRequest
} from '../pdf-translation'

import type { JournalRequest, JournalResult } from '@aipoch/journal-catalog/contracts'

import type {
  LiteratureExportRecordRequest,
  LiteratureExportRecordResult
} from '../literature-export'

import type { LiteratureChangedEvent } from '@aipoch/literature-library/contracts'

import type { LiteratureJobRequest, LiteratureJobsResult } from '@aipoch/literature-discovery/jobs'

import type { LiteratureFullTextRequest } from '@aipoch/literature-discovery/contracts'
import type { LiteratureFullTextResult } from '@aipoch/literature-library/contracts'

import type { LiteratureMetadataCompletionRequest } from '@aipoch/literature-discovery/contracts'
import type {
  LiteratureCatalogCommand,
  LiteratureCatalogReceipt,
  LiteratureCatalogSearchRequest,
  LiteratureCitationStylesRequest,
  LiteratureCitationStylesResult,
  LiteratureFormatDocumentRequest,
  LiteratureFormatDocumentResult,
  LiteratureFormatReferencesRequest,
  LiteratureFormatReferencesResult,
  LiteratureItemView,
  LiteratureMetadataCompletionResult,
  LiteraturePdfCancelImportRequest,
  LiteraturePdfImportReceipt,
  LiteratureRecordImportRequest,
  LiteratureRecordImportResult,
  LiteratureSourceRecordView
} from '@aipoch/literature-library/contracts'
import type { LiteratureItemInput } from '@aipoch/literature-library/item'
import type {
  LiteratureCatalogSearchPage,
  LiteraturePdfImportRequest,
  LiteratureCandidateStatesRequest,
  LiteratureCandidateStatesResult
} from '../literature'

import {
  callable,
  ELECTRON,
  EVENT,
  RUNTIME_VALIDATED,
  WEB,
  type AcpListener,
  type RemoveListener
} from './definition'

export const contracts = {
  'literature.synthesis': callable<
    (request: LiteratureSynthesisRequest) => Promise<LiteratureSynthesisResult>
  >()('literature', ['literature:synthesis', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.collect': callable<(request: CollectorRequest) => Promise<CollectorResult>>()(
    'literature',
    ['literature:collect', WEB, undefined, undefined, RUNTIME_VALIDATED]
  ),
  'literature.overviewBatch': callable<
    (request: OverviewBatchRequest) => Promise<OverviewBatch | null>
  >()('literature', ['literature:overview-batch', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.studySnapshot': callable<
    (request: LiteratureOverviewRequest) => Promise<LiteratureOverviewResult>
  >()('literature', ['literature:study-snapshot', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.getCandidateStates': callable<
    (request: LiteratureCandidateStatesRequest) => Promise<LiteratureCandidateStatesResult>
  >()('literature', [
    'literature:get-candidate-states',
    WEB,
    undefined,
    undefined,
    RUNTIME_VALIDATED
  ]),
  'literature.journals': callable<(request: JournalRequest) => Promise<JournalResult>>()(
    'literature',
    ['literature:journals', WEB, undefined, undefined, RUNTIME_VALIDATED]
  ),
  'pdfTranslation.generatePdf': callable<
    (request: PdfTranslationPdfRequest) => Promise<Uint8Array | PdfTranslationPdfResult | null>
  >()('literature', ['pdf-translation:generate-pdf', ELECTRON], { optionalRoot: true }),
  'pdfTranslation.cancelPdf': callable<(id: string) => Promise<void>>()(
    'literature',
    ['pdf-translation:cancel-pdf', ELECTRON],
    { optionalRoot: true }
  ),
  'pdfTranslation.saveSnapshot': callable<
    (request: PdfTranslationSaveSnapshotRequest) => Promise<void>
  >()('literature', ['pdf-translation:save-snapshot', ELECTRON], { optionalRoot: true }),
  'pdfTranslation.recordLayout': callable<
    (request: PdfTranslationRecordLayoutRequest) => Promise<void>
  >()('literature', ['pdf-translation:record-layout', ELECTRON], { optionalRoot: true }),
  'pdfTranslation.readCheckpoint': callable<
    (source: PdfTranslationCheckpointRequest) => Promise<PdfTranslationCheckpoint | null>
  >()('literature', ['pdf-translation:read-checkpoint', ELECTRON], { optionalRoot: true }),
  'pdfTranslation.listEditions': callable<
    (source: PdfTranslationCheckpointRequest) => Promise<PdfTranslationEdition[]>
  >()('literature', ['pdf-translation:list-editions', ELECTRON], { optionalRoot: true }),
  'pdfTranslation.selectEdition': callable<
    (request: PdfTranslationSelectEditionRequest) => Promise<PdfTranslationCheckpoint>
  >()('literature', ['pdf-translation:select-edition', ELECTRON], { optionalRoot: true }),
  'pdfTranslation.deleteEdition': callable<
    (request: PdfTranslationSelectEditionRequest) => Promise<void>
  >()('literature', ['pdf-translation:delete-edition', ELECTRON], { optionalRoot: true }),
  'pdfTranslation.begin': callable<
    (request: PdfTranslationBeginRequest) => Promise<PdfTranslationBeginResult>
  >()('literature', ['pdf-translation:begin', ELECTRON], { optionalRoot: true }),
  'pdfTranslation.translate': callable<
    (request: PdfTranslationRunRequest) => Promise<PdfTranslationRunResult>
  >()('literature', ['pdf-translation:translate', ELECTRON], { optionalRoot: true }),
  'pdfTranslation.skip': callable<(request: PdfTranslationRunRequest) => Promise<void>>()(
    'literature',
    ['pdf-translation:skip', ELECTRON],
    { optionalRoot: true }
  ),
  'pdfTranslation.close': callable<(request: PdfTranslationOperationRequest) => Promise<void>>()(
    'literature',
    ['pdf-translation:close', ELECTRON],
    { optionalRoot: true }
  ),
  'literature.formatReferences': callable<
    (request: LiteratureFormatReferencesRequest) => Promise<LiteratureFormatReferencesResult>
  >()('literature', ['literature:format-references', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.formatDocument': callable<
    (request: LiteratureFormatDocumentRequest) => Promise<LiteratureFormatDocumentResult>
  >()('literature', ['literature:format-document', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.citationStyles': callable<
    (request: LiteratureCitationStylesRequest) => Promise<LiteratureCitationStylesResult>
  >()('literature', ['literature:citation-styles', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.searchSource': callable<
    (request: LiteratureSourceSearchRequest) => Promise<LiteratureSourceSearchResult>
  >()('literature', ['literature:search-source', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.lookupMetadata': callable<
    (reference: string, requestId?: string) => Promise<LiteratureItemInput>
  >()('literature', ['literature:lookup-metadata', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.completeMetadata': callable<
    (request: LiteratureMetadataCompletionRequest) => Promise<LiteratureMetadataCompletionResult>
  >()('literature', ['literature:complete-metadata', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.exportRecord': callable<
    (request: LiteratureExportRecordRequest) => Promise<LiteratureExportRecordResult>
  >()('literature', ['literature:export-record', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.sources': callable<(itemId: string) => Promise<LiteratureSourceRecordView[]>>()(
    'literature',
    ['literature:sources', WEB, undefined, undefined, RUNTIME_VALIDATED]
  ),
  'literature.get': callable<(itemId: string) => Promise<LiteratureItemView | undefined>>()(
    'literature',
    ['literature:get', WEB, undefined, undefined, RUNTIME_VALIDATED]
  ),
  'literature.supplementAttachmentProgress': callable<
    (request: LiteratureSupplementAttachmentRequest) => Promise<LiteratureFullTextProgress | null>
  >()('literature', [
    'literature:supplement-attachment-progress',
    WEB,
    undefined,
    undefined,
    RUNTIME_VALIDATED
  ]),
  'literature.supplementAttachment': callable<
    (
      request: LiteratureSupplementAttachmentRequest
    ) => Promise<LiteratureSupplementAttachmentResult>
  >()('literature', [
    'literature:supplement-attachment',
    WEB,
    undefined,
    undefined,
    RUNTIME_VALIDATED
  ]),
  'literature.publicationCheck': callable<
    (request: LiteraturePublicationCheckRequest) => Promise<LiteraturePublicationCheckResult>
  >()('literature', ['literature:publication-check', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.cancelRelated': callable<(request: { requestId: string }) => Promise<void>>()(
    'literature',
    ['literature:cancel-related', WEB, undefined, undefined, RUNTIME_VALIDATED]
  ),
  'literature.related': callable<
    (request: LiteratureRelatedRequest) => Promise<LiteratureRelatedResult>
  >()('literature', ['literature:related', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.supplements': callable<
    (request: LiteratureSupplementRequest) => Promise<LiteratureSupplementResult>
  >()('literature', ['literature:supplements', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.fullText': callable<
    (request: LiteratureFullTextRequest) => Promise<LiteratureFullTextResult>
  >()('literature', ['literature:full-text', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.jobs': callable<(request: LiteratureJobRequest) => Promise<LiteratureJobsResult>>()(
    'literature',
    ['literature:jobs', WEB, undefined, undefined, RUNTIME_VALIDATED]
  ),
  'literature.addPdf': callable<
    (request: PdfAddToLiteratureRequest) => Promise<LiteraturePdfImportReceipt>
  >()('literature', ['literature:add-pdf', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.importPdf': callable<
    (request: LiteraturePdfImportRequest) => Promise<LiteraturePdfImportReceipt>
  >()('literature', ['literature:import-pdf', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.cancelPdfImport': callable<
    (request: LiteraturePdfCancelImportRequest) => Promise<{ cancelled: boolean }>
  >()('literature', ['literature:cancel-pdf-import', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.importRecords': callable<
    (request: LiteratureRecordImportRequest) => Promise<LiteratureRecordImportResult>
  >()('literature', ['literature:import-records', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.onChanged': callable<
    (listener: AcpListener<LiteratureChangedEvent>) => RemoveListener
  >()('literature', ['literature:changed', EVENT]),
  'literature.search': callable<
    (request: LiteratureCatalogSearchRequest) => Promise<LiteratureCatalogSearchPage>
  >()('literature', ['literature:search', WEB, undefined, undefined, RUNTIME_VALIDATED]),
  'literature.transact': callable<
    (command: LiteratureCatalogCommand) => Promise<LiteratureCatalogReceipt>
  >()('literature', ['literature:transact', WEB, undefined, undefined, RUNTIME_VALIDATED])
} as const
