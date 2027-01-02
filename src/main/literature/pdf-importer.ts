import { literatureItemInputSchema } from '@aipoch/literature-library/item'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import {
  assertPdfHeader,
  attachLiteraturePdf,
  pdfImportParseError,
  type AttachedLiteraturePdf
} from './pdf-attachment'
import { basename, extname } from 'node:path'
import type { PdfAddToLiteratureRequest, PdfAnnotationSource } from '../../shared/pdf-annotations'
import {
  nativeImportReceipt,
  parseNativePdfAnnotations,
  type NativePdfAnnotationImportResult
} from '../pdf-annotations/native-import'
import { inspectPdfPageCount, MAX_AUTO_EXTRACT_PDF_BYTES } from '../uploads/attachment-media'

import type {
  LiteratureItemView,
  LiteraturePdfImportReceipt
} from '@aipoch/literature-library/contracts'
import type { LiteraturePdfImportRequest } from '../../shared/literature'
import { createLiteratureAttachmentVersionReference } from '../../shared/literature-attachment-reference'
import type {
  CreatePdfAnnotationRequest,
  PdfNativeAnnotationImportProgress
} from '../../shared/pdf-annotations'
import {
  DEFAULT_UPLOAD_PROJECT_ID,
  getUploadedAttachmentName,
  PENDING_UPLOAD_SESSION_ID,
  type UploadedAttachment
} from '../../shared/uploads'
import type { PdfAnnotationRepository } from '../pdf-annotations/repository'
import type { ContentRepository } from '../storage/content-repository'
import type { UploadRepository } from '../uploads/repository'
import type { LiteratureCatalog } from './catalog'

type LiteraturePdfImporterOptions = Readonly<{
  uploads: Pick<UploadRepository, 'deleteUpload' | 'resolveManagedUploadPath'>
  content: Pick<ContentRepository, 'withPublishedContent' | 'verify' | 'sweep'>
  catalog: Pick<LiteratureCatalog, 'attachContent' | 'get' | 'findItemByPdf'>
  annotations?: Pick<PdfAnnotationRepository, 'createMany'>
  workspace?: {
    annotations: Pick<PdfAnnotationRepository, 'notifySharing'>
    sources: {
      withVerifiedSource<T>(
        source: PdfAnnotationSource,
        operation: (
          lease: { path: string; size: number; verifyUnchanged(): Promise<void> },
          canonical: PdfAnnotationSource
        ) => Promise<T>
      ): Promise<T>
    }
  }
  onNativeImportProgress?: (progress: PdfNativeAnnotationImportProgress) => void
}>

// Lease authority checks can query SQLite; inside a catalog transaction only read frozen bytes.
const verifySharingBytes = async (path: string, checksum: string, size: number): Promise<void> => {
  const hash = createHash('sha256')
  let length = 0
  for await (const chunk of createReadStream(path)) {
    length += chunk.length
    hash.update(chunk)
  }
  if (length !== size || hash.digest('hex') !== checksum)
    throw new Error('PDF contents do not match.')
}

class LiteraturePdfImporter {
  private readonly activeImports = new Map<string, AbortController>()

  constructor(private readonly options: LiteraturePdfImporterOptions) {}

  cancelImport(operationId: string): { cancelled: boolean } {
    const controller = this.activeImports.get(operationId)
    if (!controller) return { cancelled: false }
    controller.abort(new Error('PDF annotation import cancelled.'))
    return { cancelled: true }
  }

  async addToLiterature(
    request: PdfAddToLiteratureRequest,
    signal?: AbortSignal
  ): Promise<LiteraturePdfImportReceipt> {
    const workspace = this.options.workspace
    if (!workspace) throw new Error('Workspace PDF import is unavailable.')
    return workspace.sources.withVerifiedSource(request.source, async (lease, source) => {
      signal?.throwIfAborted()
      await assertPdfHeader(lease.path)
      let pageCount: number | undefined
      if (lease.size <= MAX_AUTO_EXTRACT_PDF_BYTES) {
        try {
          pageCount = await inspectPdfPageCount(lease.path)
        } catch (error) {
          throw pdfImportParseError(error)
        }
      }
      await lease.verifyUnchanged()
      signal?.throwIfAborted()
      const existing = request.itemId
        ? await this.options.catalog.get(request.itemId)
        : await this.options.catalog.findItemByPdf(source.checksum, lease.size)
      if (request.itemId && (!existing || existing.deletedAt || existing.mergedIntoItemId))
        throw new Error('Literature Item is unavailable.')
      const itemId = existing?.id ?? `pdf-import:${request.operationId}`
      const newItem = existing
        ? undefined
        : literatureItemInputSchema.parse({
            itemType: 'journalArticle',
            title: request.title
          })
      return this.options.content.withPublishedContent(
        { sourcePath: lease.path, contentType: 'application/pdf' },
        async (content) => {
          if (content.checksum !== source.checksum || Number(content.sizeBytes) !== lease.size)
            throw new Error('PDF contents do not match.')
          await lease.verifyUnchanged()
          signal?.throwIfAborted()
          const attached = await this.options.catalog.attachContent(
            {
              itemId,
              contentBlobId: content.id,
              filename: source.name,
              contentType: 'application/pdf',
              sizeBytes: lease.size,
              checksum: source.checksum,
              pageCount
            },
            async () => {
              signal?.throwIfAborted()
              await verifySharingBytes(lease.path, source.checksum, lease.size)
            },
            newItem
          )
          await workspace.annotations.notifySharing(source)
          const item = await this.options.catalog.get(attached.itemId ?? itemId)
          if (!item) throw new Error('Literature Item is unavailable.')
          return { item }
        }
      )
    })
  }

  // Callers must establish that sourcePath is an authorized file in the current session before
  // calling. Unlike import(), this path never creates a new Library record.
  async attachWorkspacePdf(
    request: Readonly<{ itemId: string; sourcePath: string; filename?: string }>,
    signal?: AbortSignal
  ): Promise<AttachedLiteraturePdf & { item: LiteratureItemView }> {
    const existing = await this.options.catalog.get(request.itemId)
    if (!existing || existing.deletedAt || existing.mergedIntoItemId)
      throw new Error('Literature Item is unavailable.')
    // get() resolves a merged identifier to its survivor. Attach to the resolved item, not the
    // caller's possibly stale identifier, so the receipt and attachment always agree.
    const itemId = existing.id
    const filename =
      basename(request.filename ?? request.sourcePath)
        .replace(/[<>:"/\\|?*\p{Cc}]/gu, ' ')
        .trim()
        .slice(0, 120) || 'paper.pdf'
    const attached = await attachLiteraturePdf(
      { content: this.options.content, catalog: this.options.catalog },
      { sourcePath: request.sourcePath, itemId, filename },
      signal
    )
    const item = await this.options.catalog.get(itemId)
    if (!item) throw new Error('Literature Item is unavailable after importing its attachment.')
    return { ...attached, item }
  }

  async import(
    request: LiteraturePdfImportRequest,
    signal?: AbortSignal
  ): Promise<LiteraturePdfImportReceipt> {
    const attachment: UploadedAttachment = request.attachment
    if (attachment.sessionId !== PENDING_UPLOAD_SESSION_ID) {
      throw new Error('Literature imports require a pending managed upload.')
    }

    const filename = basename(getUploadedAttachmentName(attachment))
    if (!filename) throw new Error('Selected file must have a name.')
    const isPdf = extname(filename).toLowerCase() === '.pdf'
    const contentType = isPdf
      ? 'application/pdf'
      : attachment.mimeType || 'application/octet-stream'
    const operationId = request.operationId ?? crypto.randomUUID()
    if (this.activeImports.has(operationId))
      throw new Error('PDF import operation is already active.')
    const controller = new AbortController()
    const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    this.activeImports.set(operationId, controller)
    const publish = (progress: Omit<PdfNativeAnnotationImportProgress, 'operationId'>): void =>
      this.options.onNativeImportProgress?.({ operationId, ...progress })

    let publishedId: string | undefined
    let attached = false
    try {
      combinedSignal.throwIfAborted()
      const sourcePath = await this.options.uploads.resolveManagedUploadPath(
        { path: attachment.path },
        { projectId: DEFAULT_UPLOAD_PROJECT_ID, sessionId: PENDING_UPLOAD_SESSION_ID }
      )
      if (isPdf) await assertPdfHeader(sourcePath)
      const source = await stat(sourcePath)
      if (!source.isFile() || !Number.isSafeInteger(source.size)) {
        throw new Error('Selected file size is invalid.')
      }

      return await this.options.content.withPublishedContent(
        {
          sourcePath,
          contentType
        },
        async (content) => {
          publishedId = content.id
          if (isPdf) await assertPdfHeader(content.path)
          let pageCount: number | undefined
          let nativeAnnotations: NativePdfAnnotationImportResult | undefined
          let importedCount: number | undefined = 0
          if (isPdf && this.options.annotations) {
            try {
              publish({
                phase: 'parsing',
                pagesProcessed: 0,
                pageCount: 0,
                importedCount: 0,
                unsupportedCount: 0
              })
              nativeAnnotations = await parseNativePdfAnnotations(content.path, {
                signal: combinedSignal,
                onProgress: (progress) =>
                  publish({
                    phase: 'parsing',
                    pagesProcessed: progress.pagesProcessed,
                    pageCount: progress.pageCount,
                    importedCount: progress.annotationsFound,
                    unsupportedCount: progress.unsupportedCount
                  })
              })
              pageCount = nativeAnnotations.pageCount
            } catch (error) {
              if (combinedSignal.aborted) throw error
              // Annotation extraction is enrichment. If a malformed native annotation makes the
              // richer pass fail, retain the existing page-count validation and attach the PDF.
              nativeAnnotations = undefined
              if (content.sizeBytes <= BigInt(MAX_AUTO_EXTRACT_PDF_BYTES)) {
                try {
                  pageCount = await inspectPdfPageCount(content.path)
                } catch (fallbackError) {
                  throw pdfImportParseError(fallbackError)
                }
              }
            }
          } else if (isPdf && content.sizeBytes <= BigInt(MAX_AUTO_EXTRACT_PDF_BYTES)) {
            try {
              pageCount = await inspectPdfPageCount(content.path)
            } catch (error) {
              throw pdfImportParseError(error)
            }
          }
          combinedSignal.throwIfAborted()
          // Validate the published identity again after parsing, not only the mutable staging path.
          if ((await this.options.content.verify(content.id)).state !== 'available') {
            throw new Error(
              isPdf
                ? '[pdf-invalid] PDF content changed during import.'
                : 'Attachment content changed during import.'
            )
          }
          combinedSignal.throwIfAborted()
          if (isPdf)
            publish({
              phase: 'saving',
              pagesProcessed: pageCount ?? 0,
              pageCount: pageCount ?? 0,
              importedCount: 0,
              unsupportedCount: nativeAnnotations?.unsupportedCount ?? 0
            })
          const attachedContent = await this.options.catalog.attachContent({
            itemId: request.itemId,
            kind: isPdf ? 'fullText' : 'supplementary',
            contentBlobId: content.id,
            filename,
            contentType,
            sizeBytes: Number(content.sizeBytes),
            checksum: content.checksum,
            pageCount
          })
          attached = true
          if (nativeAnnotations) {
            importedCount = await this.importNativeAnnotations(
              {
                attachmentId: attachedContent.attachmentId,
                versionId: attachedContent.versionId,
                filename,
                checksum: content.checksum
              },
              nativeAnnotations,
              combinedSignal
            )
            publish({
              phase: importedCount === undefined ? 'failed' : 'completed',
              pagesProcessed: nativeAnnotations.pageCount,
              pageCount: nativeAnnotations.pageCount,
              importedCount: importedCount ?? 0,
              unsupportedCount: nativeAnnotations.unsupportedCount,
              truncated: nativeAnnotations.truncated
            })
          } else if (isPdf && this.options.annotations) {
            publish({
              phase: 'failed',
              pagesProcessed: pageCount ?? 0,
              pageCount: pageCount ?? 0,
              importedCount: 0,
              unsupportedCount: 0
            })
          }
          const item: LiteratureItemView | undefined = await this.options.catalog.get(
            request.itemId
          )
          combinedSignal.throwIfAborted()
          if (!item)
            throw new Error('Literature Item is unavailable after importing its attachment.')
          return {
            item,
            ...(nativeAnnotations && importedCount !== undefined
              ? {
                  nativeAnnotations: {
                    importedCount: importedCount ?? 0,
                    unsupportedCount: nativeAnnotations.unsupportedCount,
                    truncated: nativeAnnotations.truncated
                  }
                }
              : {})
          }
        }
      )
    } catch (error) {
      if (combinedSignal.aborted) {
        publish({
          phase: 'cancelled',
          pagesProcessed: 0,
          pageCount: 0,
          importedCount: 0,
          unsupportedCount: 0
        })
      }
      throw error
    } finally {
      if (publishedId && !attached)
        await this.options.content
          .sweep({ contentIds: [publishedId], createdBefore: new Date(Date.now() + 1) })
          .catch(() => undefined)
      await this.options.uploads.deleteUpload({ path: attachment.path }).catch(() => undefined)
      this.activeImports.delete(operationId)
    }
  }

  private async importNativeAnnotations(
    input: {
      attachmentId: string
      versionId: string
      filename: string
      checksum: string
    },
    parsed: NativePdfAnnotationImportResult,
    signal: AbortSignal
  ): Promise<number | undefined> {
    signal.throwIfAborted()
    if (!this.options.annotations) return 0
    try {
      const source = {
        kind: 'literature-attachment-version' as const,
        sourceFileId: input.attachmentId,
        versionId: input.versionId,
        checksum: input.checksum,
        name: input.filename,
        path: createLiteratureAttachmentVersionReference(input.versionId)
      }
      const requests: CreatePdfAnnotationRequest[] = parsed.annotations.map((annotation) => ({
        id: `native:${createHash('sha256').update(input.versionId).digest('hex').slice(0, 32)}:${annotation.stableKey}`,
        literatureVersionId: input.versionId,
        kind: annotation.kind,
        color: annotation.color,
        origin: 'imported',
        externalSubtype: annotation.subtype,
        tagIds: [],
        note: annotation.note,
        target: { source, selector: annotation.selector }
      }))
      const importedCount = await this.options.annotations.createMany(requests, {
        scope: { literatureVersionId: input.versionId },
        source,
        result: nativeImportReceipt(parsed)
      })
      signal.throwIfAborted()
      return importedCount
    } catch {
      signal.throwIfAborted()
      // Native note extraction is enrichment. A malformed or unsupported native annotation
      // must never make the PDF itself unavailable after its immutable version was attached.
      return undefined
    }
  }
}

export { LiteraturePdfImporter }
export type { LiteraturePdfImporterOptions }
