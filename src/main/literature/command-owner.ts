import { isResearchSourceError } from '@aipoch/research-sources/errors'
import { literatureLookupFailure, isTemporaryLookupFailure } from '@aipoch/literature-discovery'
import type { LiteratureOverviewBatch } from './overview-batch'
import type { LiteratureOverviewService } from './overview'
import type { LiteratureSourceSearch } from './source-search'
import type { LiteratureCitationFormatter } from '@aipoch/literature-citations'
import type {
  LiteratureBatchJobs,
  LiteratureFullTextFinder,
  LiteratureRelatedFinder,
  LiteratureSupplementFinder,
  LiteraturePublicationChecker,
  LiteratureMetadataEnricher,
  LiteratureReferenceResolver
} from '@aipoch/literature-discovery'
import {
  LITERATURE_IMPORT_TRASHED_MATCH,
  literatureItemInputSchema,
  type LiteratureItemView
} from '@aipoch/literature-library/contracts'
import type { ArtifactLiteratureManifest } from '../../shared/artifact-literature'
import type { GetArtifactVersionProvenanceRequest } from '../../shared/artifact-provenance'
import type { ManagedFileVersionService } from '../managed-file-versions/service'
import { broadcastToRenderers } from '../renderer-broadcast'
import type { ContentRepository } from '../storage/content-repository'
import { withDataRootWrite } from '../storage/migration-state'
import type { LiteratureCommandOwner } from './application-commands'
import type { LiteratureCatalog } from './catalog'
import type { LiteratureCollector } from './collector'
import type { LiteratureSupplementAttachments } from './supplement-attachments'
import type { LiteratureCitationDocument } from './citation-document'
import { withCitationStyleErrors } from './citation-errors'
import type { JournalAttributes } from './journal-attributes'
import type { TeamLiteratureService } from './team-service'
import type { LiteraturePdfImporter } from './pdf-importer'
import { transactLiterature } from './transact'
import {
  ApplicationCommandError,
  type LiteratureMetadataLookupFailure
} from '../../shared/application-command-contract'
import {
  ZOTERO_BATCH_POLICY_CONFLICT,
  ZOTERO_FILL_TYPE_CONFLICT,
  ZOTERO_COLLECTION_CONFLICT,
  ZOTERO_PREVIEW_CHANGED,
  ZOTERO_CONNECTION_FAILED,
  ZOTERO_REQUEST_TIMED_OUT,
  ZOTERO_LOCAL_API_DISABLED
} from '../../shared/literature-collector'

type LiteratureCommandServices = Readonly<{
  literatureSourceSearch: Pick<LiteratureSourceSearch, 'run'>
  manualLiteratureSourceSearch: Pick<LiteratureSourceSearch, 'run'>
  literatureOverviewBatch: Pick<LiteratureOverviewBatch, 'run'>
  literatureOverview: Pick<LiteratureOverviewService, 'run'>
  journalAttributes: Pick<JournalAttributes, 'run'>
  teamLiterature: Pick<TeamLiteratureService, 'execute'>
  literatureBatchJobs: Pick<LiteratureBatchJobs, 'run'>
  literatureCitationFormatter: Pick<
    LiteratureCitationFormatter,
    'citationStyles' | 'formatReferences' | 'exportReferences' | 'parseReferences'
  >
  literatureReferenceResolver: Pick<LiteratureReferenceResolver, 'lookup'>
  literatureMetadataEnricher: Pick<LiteratureMetadataEnricher<LiteratureItemView>, 'complete'>
  literatureRelatedFinder: Pick<LiteratureRelatedFinder, 'run'>
  literatureSupplementFinder: Pick<LiteratureSupplementFinder, 'run'>
  literaturePublicationChecker: Pick<LiteraturePublicationChecker, 'run'>
  literatureSupplementAttachments: Pick<LiteratureSupplementAttachments, 'run' | 'progress'>
  literatureFullTextFinder: Pick<LiteratureFullTextFinder<LiteratureItemView>, 'run'>
  artifactProvenanceRepository: {
    getVersionLiterature(
      request: GetArtifactVersionProvenanceRequest
    ): Promise<ArtifactLiteratureManifest | undefined>
  }
  managedFileVersionService: Pick<
    ManagedFileVersionService,
    'openVersion' | 'saveDerivedArtifactEdit'
  >
  literatureCitationDocument: Pick<LiteratureCitationDocument, 'reformat'>
  literatureCatalog: Pick<
    LiteratureCatalog,
    | 'getCandidateStates'
    | 'getMany'
    | 'exportRecord'
    | 'get'
    | 'sources'
    | 'inspectImportItems'
    | 'importItems'
    | 'search'
    | 'transact'
    | 'contentBlobIdsForItems'
  >
  literatureCollector: Pick<LiteratureCollector, 'run'>
  literaturePdfImporter: Pick<LiteraturePdfImporter, 'import' | 'cancelImport' | 'addToLiterature'>
  contentRepository: Pick<ContentRepository, 'sweep'>
}>

const metadataLookupError = (
  failures: LiteratureMetadataLookupFailure[],
  message: string
): ApplicationCommandError =>
  new ApplicationCommandError(
    failures.some(isTemporaryLookupFailure)
      ? 'literature-metadata-temporarily-unavailable'
      : 'literature-metadata-lookup-failed',
    message,
    { failures }
  )

export const createLiteratureCommandOwner = ({
  literatureSourceSearch,
  manualLiteratureSourceSearch,
  literatureOverview,
  literatureOverviewBatch,
  journalAttributes,
  teamLiterature,
  literatureBatchJobs,
  literatureCitationFormatter,
  literatureReferenceResolver,
  literatureMetadataEnricher,
  literatureFullTextFinder,
  literatureRelatedFinder,
  literatureSupplementFinder,
  literaturePublicationChecker,
  literatureSupplementAttachments,
  artifactProvenanceRepository,
  managedFileVersionService,
  literatureCitationDocument,
  literatureCatalog,
  literaturePdfImporter,
  literatureCollector,
  contentRepository
}: LiteratureCommandServices): LiteratureCommandOwner => ({
  searchSource: async (request, signal, access) => {
    try {
      const search = access === 'manual' ? manualLiteratureSourceSearch : literatureSourceSearch
      return await search.run(request, signal)
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof Error && 'category' in error) {
        switch (error.category) {
          case 'connector_disabled':
            throw new ApplicationCommandError(
              'command-failed',
              '[literature-source-search:disabled]'
            )
          case 'connector_policy_blocked':
          case 'approval_unavailable':
          case 'user_denied':
            throw new ApplicationCommandError('command-failed', '[literature-source-search:denied]')
        }
      }
      if (isResearchSourceError(error) && error.code === 'rate_limited')
        throw new ApplicationCommandError(
          'command-failed',
          '[literature-source-search:rate-limited]'
        )
      throw error
    }
  },
  collect: async (request, signal) => {
    try {
      return await literatureCollector.run(request, signal)
    } catch (error) {
      if (
        error instanceof Error &&
        [
          ZOTERO_BATCH_POLICY_CONFLICT,
          ZOTERO_FILL_TYPE_CONFLICT,
          ZOTERO_COLLECTION_CONFLICT,
          ZOTERO_PREVIEW_CHANGED,
          ZOTERO_CONNECTION_FAILED,
          ZOTERO_REQUEST_TIMED_OUT,
          ZOTERO_LOCAL_API_DISABLED
        ].includes(error.message)
      )
        throw new ApplicationCommandError('command-failed', error.message)
      throw error
    }
  },
  overviewBatch: (request, signal) => literatureOverviewBatch.run(request, signal),
  studySnapshot: (request, signal) => literatureOverview.run(request, signal),
  getCandidateStates: (request) => literatureCatalog.getCandidateStates(request),
  team: (request, signal) => teamLiterature.execute(request, signal),
  journals: (request) => journalAttributes.run(request),
  jobs: (request) => literatureBatchJobs.run(request),
  citationStyles: (request) =>
    withCitationStyleErrors(() => literatureCitationFormatter.citationStyles(request)),
  lookupMetadata: async (doi, signal) => {
    const input = doi.trim()
    const separator = input.indexOf(':')
    const scheme = separator >= 0 ? input.slice(0, separator).toLowerCase() : ''
    const reference = ['doi', 'pmid', 'pmcid', 'arxiv'].includes(scheme)
      ? input
      : input.startsWith('10.')
        ? `doi:${input}`
        : input
    const failures: LiteratureMetadataLookupFailure[] = []
    try {
      const result = await literatureReferenceResolver.lookup(reference, signal, (failure) => {
        failures.push(failure)
      })
      signal?.throwIfAborted()
      if (!result.item.title.trim()) {
        const sources = result.sources?.length ? result.sources : [result.source]
        const missingTitles = sources.map((source): LiteratureMetadataLookupFailure => ({
          source:
            source &&
            ['crossref', 'datacite', 'pubmed', 'europe-pmc', 'arxiv'].includes(source.provider)
              ? (source.provider as LiteratureMetadataLookupFailure['source'])
              : 'provider',
          reason: 'no-title'
        }))
        throw metadataLookupError(
          failures.length ? failures : missingTitles,
          'The returned metadata has no title.'
        )
      }
      return result.item
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof ApplicationCommandError) throw error
      const diagnostics = failures.length ? failures : [literatureLookupFailure(error, 'provider')]
      throw metadataLookupError(diagnostics, 'Reference metadata lookup failed.')
    }
  },
  completeMetadata: (request) => literatureMetadataEnricher.complete(request),
  supplementAttachmentProgress: (request) => literatureSupplementAttachments.progress(request),
  supplementAttachment: (request, signal) =>
    literatureSupplementAttachments.run(request, signal ?? new AbortController().signal),
  related: (request, signal) => literatureRelatedFinder.run(request, signal),
  supplements: (request, signal) => literatureSupplementFinder.run(request, signal),
  publicationCheck: (request, signal) => literaturePublicationChecker.run(request, signal),
  fullText: (request) => literatureFullTextFinder.run(request),
  formatDocument: async (request) => {
    const literature = await artifactProvenanceRepository.getVersionLiterature({
      projectId: request.projectId,
      appSessionId: request.sessionId,
      artifactId: request.artifactId,
      versionId: request.versionId
    })
    if (!literature) {
      throw new Error('This Artifact Version has no Literature manifest.')
    }
    if (request.mode === 'preview') {
      const references = await literatureCitationFormatter.formatReferences(
        literature.references.map((reference) => ({
          id: reference.itemId,
          item: reference.item
        })),
        request.styleId,
        request.locale
      )
      return { mode: 'preview' as const, references }
    }

    const lease = await managedFileVersionService.openVersion(
      { source: 'artifact', projectId: request.projectId, fileId: request.artifactId },
      request.versionId
    )
    let content: Uint8Array
    try {
      content = lease.size === 0 ? new Uint8Array() : await lease.readRange(0, lease.size)
    } finally {
      await lease.close()
    }
    const formatted = await literatureCitationDocument.reformat({
      content,
      literature,
      styleId: request.styleId,
      locale: request.locale
    })
    const saved = await withDataRootWrite(() =>
      managedFileVersionService.saveDerivedArtifactEdit({
        source: 'artifact',
        projectId: request.projectId,
        fileId: request.artifactId,
        basedOnVersionId: request.versionId,
        expectedHeadVersionId: request.expectedHeadVersionId,
        operationId: request.operationId,
        content: formatted.content,
        literature: formatted.literature
      })
    )
    if (saved.kind !== 'created') {
      throw new Error(
        saved.kind === 'conflict'
          ? 'This file has a newer version.'
          : 'Citation formatting did not create a new version.'
      )
    }
    if (!saved.replayed) {
      broadcastToRenderers('project-files:changed', {
        projectId: request.projectId,
        sources: ['artifact'],
        kind: 'upsert'
      })
    }
    return {
      mode: 'save' as const,
      versionId: saved.version.id,
      versionNumber: saved.version.versionNumber
    }
  },
  formatReferences: async (request) => {
    const items = await literatureCatalog.getMany(request.itemIds)
    const itemsById = new Map(items.map((item) => [item.id, item]))
    const references = request.itemIds.map((itemId) => {
      const item = itemsById.get(itemId)
      if (!item) throw new Error(`Literature Item is unavailable: ${itemId}`)
      return { id: itemId, item: item.item }
    })
    const [formatted, bibtex, ris] = await Promise.all([
      literatureCitationFormatter.formatReferences(references, request.styleId, request.locale),
      literatureCitationFormatter.exportReferences(references, 'bibtex'),
      literatureCitationFormatter.exportReferences(references, 'ris')
    ])
    return {
      references: formatted,
      exports: { bibtex, ris }
    }
  },
  exportRecord: (request) => literatureCatalog.exportRecord(request),
  get: (itemId) => literatureCatalog.get(itemId),
  sources: (itemId) => literatureCatalog.sources(itemId),
  addPdf: (request, signal) => literaturePdfImporter.addToLiterature(request, signal),
  importPdf: (request, signal) => literaturePdfImporter.import(request, signal),
  cancelPdfImport: (request) => literaturePdfImporter.cancelImport(request.operationId),
  importRecords: async (request) => {
    // Resolved metadata is already native data; do not round-trip it through a citation format.
    const { warnings, ...parsed } =
      'items' in request
        ? {
            format: 'items' as const,
            items: request.items.map((item) => literatureItemInputSchema.parse(item)),
            errors: [],
            warnings: [],
            truncated: false,
            scannedEntries: request.items.length
          }
        : await literatureCitationFormatter.parseReferences(request.content)
    const indexes = request.selectedItemIndexes
    if (
      indexes &&
      (indexes.length === 0 ||
        new Set(indexes).size !== indexes.length ||
        indexes.some(
          (index) => !Number.isInteger(index) || index < 0 || index >= parsed.items.length
        ))
    )
      throw new Error('Import selection is invalid. Preview the file again.')
    // Preserve source order and recheck selected identities in the existing write transaction.
    const selected = indexes ? new Set(indexes) : undefined
    const items = selected ? parsed.items.filter((_, index) => selected.has(index)) : parsed.items
    const sourceIndexes = parsed.items
      .map((_, index) => index)
      .filter((index) => !selected || selected.has(index))
    const inspected = await literatureCatalog.inspectImportItems(
      items,
      parsed.errors,
      sourceIndexes.map((index) => warnings?.[index] ?? [])
    )
    const entries = selected
      ? inspected.map((entry) => ({
          ...entry,
          ...(entry.conflict
            ? {
                conflict: {
                  ...entry.conflict,
                  matches: entry.conflict.matches.map((match) =>
                    typeof match.inputIndex === 'number'
                      ? { ...match, inputIndex: sourceIndexes[match.inputIndex]! }
                      : match
                  )
                }
              }
            : {}),
          index: entry.item
            ? sourceIndexes[entry.index]!
            : parsed.items.length + entry.index - items.length
        }))
      : inspected
    if (request.mode === 'preview') return { ...parsed, entries }
    if (items.length === 0) throw new Error('No valid references were found.')
    return {
      ...parsed,
      entries,
      imported: await literatureCatalog
        .importItems(items, request.collectionId, request.duplicatePolicy, request.onTrashedMatch)
        .catch((error: unknown) => {
          if (error instanceof Error && error.message === LITERATURE_IMPORT_TRASHED_MATCH)
            throw new ApplicationCommandError('command-failed', LITERATURE_IMPORT_TRASHED_MATCH)
          throw error
        })
    }
  },
  search: (request) => literatureCatalog.search(request),
  transact: (command) => transactLiterature(literatureCatalog, contentRepository, command)
})
