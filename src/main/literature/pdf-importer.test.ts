import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestPdf } from '../../../test/fixtures/literature-pdf'
import * as nativeImport from '../pdf-annotations/native-import'
import * as attachmentMedia from '../uploads/attachment-media'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { LiteratureItemView } from '@aipoch/literature-library/contracts'
import type { PdfAnnotationSource } from '../../shared/pdf-annotations'
import { PENDING_UPLOAD_SESSION_ID, type UploadedAttachment } from '../../shared/uploads'
import { LiteraturePdfImporter, type LiteraturePdfImporterOptions } from './pdf-importer'

const attachment = (path: string): UploadedAttachment => ({
  id: 'upload-1',
  sessionId: PENDING_UPLOAD_SESSION_ID,
  name: 'paper.pdf',
  originalName: 'Research paper.pdf',
  path,
  mimeType: 'application/pdf',
  size: 12
})

const item: LiteratureItemView = {
  id: 'item-1',
  item: {
    itemType: 'journalArticle',
    title: 'Research paper',
    abstract: '',
    issuedText: '',
    containerTitle: '',
    shortTitle: '',
    language: '',
    rights: '',
    url: '',
    extra: '',
    typeFields: {},
    creators: [],
    identifiers: []
  },
  attachments: [],
  projectIds: [],
  collectionIds: [],
  metadataRevision: 1,
  createdAt: 1,
  updatedAt: 1
}

describe('LiteraturePdfImporter', () => {
  let root: string | undefined

  afterEach(async () => {
    vi.restoreAllMocks()
    if (root) await rm(root, { recursive: true, force: true })
  })

  const setup = async (
    bytes = createTestPdf()
  ): Promise<{
    importer: LiteraturePdfImporter
    options: LiteraturePdfImporterOptions
    path: string
  }> => {
    root = await mkdtemp(join(tmpdir(), 'open-science-literature-import-'))
    const path = join(root, 'staged.pdf')
    await writeFile(path, bytes)
    const options: LiteraturePdfImporterOptions = {
      uploads: {
        resolveManagedUploadPath: vi.fn(async () => path),
        deleteUpload: vi.fn(async () => undefined)
      },
      content: {
        verify: vi.fn(async () => ({
          state: 'available' as const,
          content: {
            id: 'blob-1',
            path,
            storageKey: 'content/blobs/aa/blob-1',
            checksum: 'a'.repeat(64),
            sizeBytes: BigInt(bytes.length),
            contentType: 'application/pdf'
          }
        })),
        sweep: vi.fn(async () => ({ removedIds: [], retainedIds: [], failedIds: [] })),
        withPublishedContent: vi.fn(async (_request, acquire) =>
          acquire({
            id: 'blob-1',
            path,
            storageKey: 'content/blobs/aa/blob-1',
            checksum: 'a'.repeat(64),
            sizeBytes: BigInt(bytes.byteLength),
            contentType: 'application/pdf'
          })
        )
      },
      catalog: {
        findItemByPdf: vi.fn().mockResolvedValue(undefined),
        attachContent: vi.fn(async () => ({
          attachmentId: 'attachment-1',
          versionId: 'version-1'
        })),
        get: vi.fn(async () => item)
      }
    }
    return { importer: new LiteraturePdfImporter(options), options, path }
  }

  it('publishes a managed pending PDF and attaches its immutable content', async () => {
    const { importer, options, path } = await setup()

    await expect(
      importer.import({ itemId: item.id, attachment: attachment(path) })
    ).resolves.toEqual({ item })

    expect(options.uploads.resolveManagedUploadPath).toHaveBeenCalledWith(
      { path },
      { projectId: 'default-project', sessionId: PENDING_UPLOAD_SESSION_ID }
    )
    expect(options.content.withPublishedContent).toHaveBeenCalledWith(
      {
        sourcePath: path,
        contentType: 'application/pdf'
      },
      expect.any(Function)
    )
    expect(options.catalog.attachContent).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: item.id,
        contentBlobId: 'blob-1',
        filename: 'Research paper.pdf',
        contentType: 'application/pdf'
      })
    )
    expect(options.uploads.deleteUpload).toHaveBeenCalledWith({ path })
  })

  it('attaches a workspace PDF to an existing item without creating another item', async () => {
    const { importer, options, path } = await setup()

    await expect(
      importer.attachWorkspacePdf({ itemId: item.id, sourcePath: path })
    ).resolves.toMatchObject({
      item,
      attachmentId: 'attachment-1',
      versionId: 'version-1',
      filename: 'staged.pdf',
      checksum: 'a'.repeat(64)
    })

    expect(options.catalog.attachContent).toHaveBeenCalledWith(
      expect.objectContaining({
        itemId: item.id,
        filename: 'staged.pdf',
        contentType: 'application/pdf'
      })
    )
    expect(options.catalog.findItemByPdf).not.toHaveBeenCalled()
    expect(options.uploads.resolveManagedUploadPath).not.toHaveBeenCalled()
  })

  it('attaches to the surviving item when the requested id was merged away', async () => {
    const { importer, options, path } = await setup()
    const survivor: LiteratureItemView = { ...item, id: 'surviving-item' }
    vi.mocked(options.catalog.get).mockResolvedValue(survivor)

    await expect(
      importer.attachWorkspacePdf({ itemId: 'merged-item', sourcePath: path })
    ).resolves.toMatchObject({ item: survivor })
    expect(options.catalog.attachContent).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: survivor.id })
    )
  })

  it.each([
    ['PasswordException', '[pdf-password]'],
    ['InvalidPDFException', '[pdf-invalid]'],
    ['UnknownErrorException', '[pdf-unreadable]']
  ])('reports %s distinctly and cleans up unattached publication', async (name, code) => {
    const { importer, options, path } = await setup()
    vi.spyOn(attachmentMedia, 'inspectPdfPageCount').mockRejectedValueOnce(
      Object.assign(new Error('parse failure'), { name })
    )
    await expect(
      importer.import({ itemId: item.id, attachment: attachment(path) })
    ).rejects.toThrow(code)
    expect(options.catalog.attachContent).not.toHaveBeenCalled()
    expect(options.content.sweep).toHaveBeenCalledWith({
      contentIds: ['blob-1'],
      createdBefore: expect.any(Date)
    })
    expect(options.uploads.deleteUpload).toHaveBeenCalledWith({ path })
  })

  it('rejects published bytes that change during parsing', async () => {
    const { importer, options, path } = await setup()
    vi.mocked(options.content.verify).mockResolvedValueOnce({
      state: 'unavailable',
      reason: 'checksum-mismatch'
    })
    await expect(
      importer.import({ itemId: item.id, attachment: attachment(path) })
    ).rejects.toThrow('[pdf-invalid]')
    expect(options.catalog.attachContent).not.toHaveBeenCalled()
    expect(options.content.sweep).toHaveBeenCalled()
  })

  it.each([
    ['notes.txt', 'text/plain'],
    ['data.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['archive.bin', 'application/octet-stream']
  ])('attaches %s without invoking PDF processing', async (filename, mimeType) => {
    const { importer, options, path } = await setup(Buffer.from('ordinary file bytes'))
    const inspect = vi.spyOn(attachmentMedia, 'inspectPdfPageCount')
    const parse = vi.spyOn(nativeImport, 'parseNativePdfAnnotations')
    await expect(
      importer.import({
        itemId: item.id,
        attachment: { ...attachment(path), name: filename, originalName: filename, mimeType }
      })
    ).resolves.toEqual({ item })
    expect(options.catalog.attachContent).toHaveBeenCalledWith(
      expect.objectContaining({ filename, contentType: mimeType, pageCount: undefined })
    )
    expect(inspect).not.toHaveBeenCalled()
    expect(parse).not.toHaveBeenCalled()
  })

  it('cleans unattached content and staging when catalog attachment fails', async () => {
    const { importer, options, path } = await setup()
    vi.mocked(options.catalog.attachContent).mockRejectedValueOnce(new Error('Attachment failed'))
    await expect(
      importer.import({ itemId: item.id, attachment: attachment(path) })
    ).rejects.toThrow('Attachment failed')
    expect(options.content.sweep).toHaveBeenCalledWith({
      contentIds: ['blob-1'],
      createdBefore: expect.any(Date)
    })
    expect(options.uploads.deleteUpload).toHaveBeenCalledWith({ path })
  })

  it('retains attached content when only the receipt reread fails and still releases staging', async () => {
    const { importer, options, path } = await setup()
    vi.mocked(options.catalog.get).mockResolvedValueOnce(undefined)
    await expect(
      importer.import({ itemId: item.id, attachment: attachment(path) })
    ).rejects.toThrow('unavailable after importing')
    expect(options.catalog.attachContent).toHaveBeenCalled()
    expect(options.content.sweep).not.toHaveBeenCalled()
    expect(options.uploads.deleteUpload).toHaveBeenCalledWith({ path })
  })

  it('rejects non-PDF bytes and still releases their staging copy', async () => {
    const { importer, options, path } = await setup(Buffer.from('not a pdf'))

    await expect(
      importer.import({ itemId: item.id, attachment: attachment(path) })
    ).rejects.toThrow('Selected file is not a PDF.')
    expect(options.content.withPublishedContent).not.toHaveBeenCalled()
    expect(options.uploads.deleteUpload).toHaveBeenCalledWith({ path })
  })

  it.each([
    ['not a PDF', 'Selected file is not a PDF.'],
    ['%PDF-1.7\nmalformed PDF', '[pdf-invalid]']
  ])('rejects invalid Workspace bytes before publishing: %s', async (contents, error) => {
    const bytes = Buffer.from(contents)
    const { importer, options, path } = await setup(bytes)
    const source: PdfAnnotationSource = {
      kind: 'upload-version',
      projectId: 'project',
      sessionId: 'session',
      sourceFileId: 'upload',
      versionId: 'version',
      checksum: 'a'.repeat(64),
      name: 'paper.pdf',
      path: 'upload-version:version'
    }
    const workspace: NonNullable<LiteraturePdfImporterOptions['workspace']> = {
      annotations: { notifySharing: vi.fn(async () => undefined) },
      sources: {
        withVerifiedSource: async (selected, operation) =>
          operation(
            { path, size: bytes.length, verifyUnchanged: vi.fn(async () => undefined) },
            selected
          )
      }
    }
    Object.assign(options, { workspace })

    await expect(
      importer.addToLiterature({ source, title: 'Paper', operationId: crypto.randomUUID() })
    ).rejects.toThrow(error)
    expect(options.content.withPublishedContent).not.toHaveBeenCalled()
    expect(options.catalog.attachContent).not.toHaveBeenCalled()
    expect(workspace.annotations.notifySharing).not.toHaveBeenCalled()
    expect(options.uploads.deleteUpload).not.toHaveBeenCalled()
  })
  it('reports the actual persisted native annotation count and provenance', async () => {
    const { importer, options, path } = await setup()
    const createMany = vi.fn().mockResolvedValue(1)
    Object.assign(options, { annotations: { createMany }, onNativeImportProgress: vi.fn() })
    vi.spyOn(nativeImport, 'parseNativePdfAnnotations').mockResolvedValue({
      pageCount: 1,
      unsupportedCount: 2,
      truncated: false,
      annotations: [
        {
          stableKey: 'foreign-note',
          pageNumber: 1,
          kind: 'area',
          color: 'yellow',
          note: 'Imported note',
          subtype: 'Text',
          selector: {
            kind: 'region',
            pageRotation: 0,
            pageNumber: 1,
            coordinateVersion: 1,
            rect: { x: 0, y: 0, width: 0.1, height: 0.1 }
          }
        }
      ]
    })
    expect(
      await importer.import({
        operationId: 'operation-1',
        itemId: item.id,
        attachment: attachment(path)
      })
    ).toMatchObject({ nativeAnnotations: { importedCount: 1, unsupportedCount: 2 } })
    expect(createMany).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          origin: 'imported',
          externalSubtype: 'Text',
          literatureVersionId: 'version-1'
        })
      ],
      expect.objectContaining({
        result: expect.objectContaining({ pageCount: expect.any(Number) })
      })
    )
    expect(options.onNativeImportProgress).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'completed', importedCount: 1 })
    )
  })

  it('cancels before attaching the file or saving annotations and removes staging content', async () => {
    const { importer, options, path } = await setup()
    const createMany = vi.fn()
    Object.assign(options, { annotations: { createMany } })
    vi.spyOn(nativeImport, 'parseNativePdfAnnotations').mockImplementation(async () => {
      expect(importer.cancelImport('operation-1')).toEqual({ cancelled: true })
      return { pageCount: 1, annotations: [], unsupportedCount: 0, truncated: false }
    })
    await expect(
      importer.import({ operationId: 'operation-1', itemId: item.id, attachment: attachment(path) })
    ).rejects.toThrow('cancelled')
    expect(options.catalog.attachContent).not.toHaveBeenCalled()
    expect(createMany).not.toHaveBeenCalled()
    expect(options.content.sweep).toHaveBeenCalled()
    expect(options.uploads.deleteUpload).toHaveBeenCalledWith({ path })
  })

  it.each(['attachment', 'annotations', 'annotation-error'] as const)(
    'honors cancellation during %s without reporting a completed import',
    async (stage) => {
      const { importer, options, path } = await setup()
      const controller = new AbortController()
      const cancel = (): void => controller.abort(new Error('Import cancelled'))
      const createMany = vi.fn(async () => {
        if (stage !== 'attachment') cancel()
        if (stage === 'annotation-error') throw new Error('Database unavailable')
        return 0
      })
      Object.assign(options, { annotations: { createMany }, onNativeImportProgress: vi.fn() })
      vi.spyOn(nativeImport, 'parseNativePdfAnnotations').mockResolvedValue({
        pageCount: 1,
        annotations: [],
        unsupportedCount: 0,
        truncated: false
      })
      if (stage === 'attachment') {
        vi.mocked(options.catalog.attachContent).mockImplementation(async () => {
          cancel()
          return { attachmentId: 'attachment-1', versionId: 'version-1' }
        })
      }
      await expect(
        importer.import(
          { operationId: 'operation-1', itemId: item.id, attachment: attachment(path) },
          controller.signal
        )
      ).rejects.toThrow('Import cancelled')
      expect(createMany).toHaveBeenCalledTimes(stage === 'attachment' ? 0 : 1)
      expect(options.onNativeImportProgress).toHaveBeenCalledWith(
        expect.objectContaining({ phase: 'cancelled' })
      )
      expect(options.onNativeImportProgress).not.toHaveBeenCalledWith(
        expect.objectContaining({ phase: 'completed' })
      )
      // Cancellation never deletes the immutable PDF version already attached to the item.
      expect(options.content.sweep).not.toHaveBeenCalled()
      expect(options.uploads.deleteUpload).toHaveBeenCalledWith({ path })
      expect(importer.cancelImport('operation-1')).toEqual({ cancelled: false })
    }
  )
})
