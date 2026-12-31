import { extractPdfText } from '../uploads/pdf-text-extraction'
import { createPdfOcrSession } from '../uploads/pdf-ocr'
import type { LocalModelOwner } from '../local-models/owner'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import { readFile, stat } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import { isImportableSkillArchive, isImportableSkillArchivePath } from '@aipoch/skills/sources'
import type { AcpMessageImage, AcpReplayMessageImage } from '../../shared/acp-image-contract'
import {
  MAX_ACP_MESSAGE_IMAGE_BYTES_PER_MESSAGE,
  MAX_ACP_MESSAGE_IMAGES_PER_MESSAGE,
  sanitizeAcpMessageImage
} from '../../shared/acp-image-contract'
import type { FileReference } from '../../shared/artifacts'
import { estimateHistoryTokens, truncateTextToEstimatedTokens } from '../../shared/history-preamble'
import {
  resolvePdfPreparationScope,
  type PdfPreparationScope
} from '../../shared/pdf-preparation-scope'
import type { PdfReadingPosition } from '../../shared/session-persistence'
import {
  createUploadVersionReference,
  imageAttachmentMimeType,
  PENDING_UPLOAD_SESSION_ID,
  uploadIdentityKey,
  type UploadedAttachment
} from '../../shared/uploads'
import {
  readBoundedManagedFilePreview,
  readBoundedManagedFilePreviewLease
} from '../managed-file-preview'
import {
  isMissingManagedFileVersionContent,
  ManagedFileVersionError
} from '../managed-file-versions/error'
import type { ManagedFileVersionService } from '../managed-file-versions/service'
import {
  buildImageContentData,
  canInlineImageInSession,
  consumeInlineImageBudget,
  ImageContentError,
  MAX_AUTO_EXTRACT_PDF_BYTES,
  MAX_AUTO_PROCESS_IMAGE_BYTES,
  MAX_SESSION_INLINE_IMAGE_BYTES,
  prepareModelImageData,
  type InlineImageBudget
} from '../uploads/attachment-media'
import type { UploadRepository } from '../uploads/repository'
import {
  ATTACHMENT_PREVIEW_BYTES,
  buildDatasetAttachmentNotice,
  buildDeferredMediaNotice,
  buildLocalFileAttachmentNotice,
  buildOversizedAttachmentNotice,
  buildOversizedImageNotice,
  buildUnreadableImageNotice,
  isDatasetAttachment,
  isTabularAttachment,
  isTextLikeAttachment,
  MAX_EMBEDDED_TEXT_UPLOAD_BYTES,
  mimeEssence
} from './attachment-content'
import {
  exactUploadVersion,
  replayedPromptUpload,
  type FileReferenceResolver,
  type TrustedFileReferenceLease
} from './file-reference-resolver'
import { TurnResourceSnapshotStore } from './turn-resource-snapshot-store'
import type { VisionEvidenceSource } from './vision-evidence-repository'

type CodexSkillInput = {
  name: string
  path: string
}

type ResourceSnapshotScope = Readonly<{
  appSessionId: string
  projectId: string
}>

type AcpPromptContentOwnerOptions = {
  uploadRepository?: UploadRepository
  managedFileVersions?: Pick<ManagedFileVersionService, 'openLatest' | 'openVersion'>
  fileReferenceResolver: FileReferenceResolver
  inlineImageBudgetBytes?: number
  createResourceSnapshotStore?: (scope: ResourceSnapshotScope) => TurnResourceSnapshotStore
  ocrModels?: Pick<LocalModelOwner, 'acquireUse'>
}

type PrepareAcpPromptContentInput = {
  appSessionId: string
  projectId: string
  connectionGeneration?: number
  text: string
  historyImages: ReadonlyArray<AcpReplayMessageImage>
  currentImages?: ReadonlyArray<AcpMessageImage>
  historyUploads: ReadonlyArray<UploadedAttachment>
  currentUploads: ReadonlyArray<UploadedAttachment>
  references: ReadonlyArray<FileReference>
  codexSkillInputs: ReadonlyArray<CodexSkillInput>
  skillImportEnabled: boolean
  imageCompatibilityRelay?: boolean
  imageReferencesOnly?: boolean
  taskImageReferencesOnly?: boolean
  uploadReferencesOnly?: boolean
  nativeCurrentUploadImages?: boolean
  reserveNativeUploadImageBudget?: AbortSignal
  pinUploadVersions?: boolean
  fileTextBudget?: number
  skillImportTurnToken?: string
  onSkillImportAttachmentEligible?: (attachmentUri: string) => void
  pdfPreparationScope?: Extract<PdfPreparationScope, 'full-document'>
  readingIntentText?: string
}

type AcpPromptTurnInputs = {
  uploads: UploadedAttachment[]
  // Ordered subset belonging to the original user prompt when provider history is present.
  currentUploads?: UploadedAttachment[]
  references: FileReference[]
}

type PreparedAcpPromptContent = {
  content: string | ContentBlock[]
  historyImageCount: number
  commitImageBudget?: () => void
  uploadReferences?: UploadedAttachment[]
  imageSources?: ReadonlyArray<VisionEvidenceSource | undefined>
  // Uploads whose image bytes could not be decoded. The runtime marks these exact Message
  // attachments (logical file and immutable Version) so the user sees which file to replace.
  unreadableUploads?: ReadonlyArray<Readonly<{ id: string; versionId?: string }>>
  // Uploads whose PDF text extraction found image-only content without an OCR component. The
  // runtime marks these exact Message attachments so the renderer can offer OCR installation.
  pdfOcrRequiredUploads?: ReadonlyArray<Readonly<{ id: string; versionId?: string }>>
  turnInputs?: AcpPromptTurnInputs
  close: () => void
}

type ResolvedPromptFile = {
  absolutePath: string
  uri: string
  skillImportUri?: string
  name: string
  mimeType?: string
  size: number
  allowSkillImportReference: boolean
  trustedLease?: TrustedFileReferenceLease
  deferImageBudget?: boolean
}

type NativeUploadImageReservation = { entry?: { bytes: number }; bytes: number }

type PromptFileTextBudget = {
  remaining: number
  perFileLimit: number
}

type PdfExtractionResult = {
  block: ContentBlock
  status: 'extracted' | 'no-selectable-text' | 'failed'
  pageCount?: number
  extractedChars: number
  extractorTruncated: boolean
  ocrRequired?: true
}

type LinkedPdfContext = Readonly<{
  documentId: string
  documentCount: number
  active: boolean
}>

type PromptFileSource = 'current-upload' | 'history-upload' | 'file-reference'
const log = createLogger('literature-reading-context')
const PDF_OCR_INSPECTION_MAX_CHARS = 64 * 1024

type PdfCoverage = NonNullable<Awaited<ReturnType<typeof extractPdfText>>['coverage']>

const pdfCoverageRequiresOcr = (coverage: PdfCoverage | undefined): boolean => {
  if (!coverage || coverage.unavailablePages.length === 0) return false
  if ((coverage.unverifiedPages?.length ?? 0) === 0) return false
  const unavailable = new Set(coverage.unavailablePages)
  return coverage.textPages.every((page) => unavailable.has(page))
}

const PDF_COLLECTION_INTENT =
  /这些|全部|所有|三篇|两篇|逐篇|对比|比较|共同|差异|\b(?:these|all|both|three|compare|comparison)\b|\bacross (?:the )?(?:papers|documents)\b/i

const buildPdfReadingContext = (name: string, position: PdfReadingPosition): string =>
  [
    '<current_pdf_reading_context>',
    JSON.stringify({ name, ...position, capturedAtSend: true }),
    '</current_pdf_reading_context>',
    'The pageNumber above is the page visible in the user’s PDF reader when this message was sent. Answer current-page questions directly from it; do not use tools to rediscover the page.'
  ].join('\n')

const sanitizePdfReadingPosition = (value: unknown): PdfReadingPosition | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { pageNumber, pageCount } = value as Record<string, unknown>
  return typeof pageNumber === 'number' &&
    typeof pageCount === 'number' &&
    Number.isSafeInteger(pageNumber) &&
    Number.isSafeInteger(pageCount) &&
    pageNumber >= 1 &&
    pageCount >= pageNumber
    ? { pageNumber, pageCount }
    : undefined
}

const isImageBlock = (block: ContentBlock): boolean =>
  block.type === 'image' ||
  (block.type === 'resource_link' && block.mimeType?.startsWith('image/') === true)

const taskImageReferenceBlock = (
  name: string,
  sourceFileId: string,
  versionId: string
): ContentBlock => ({
  type: 'text',
  text: [
    'A Task selected this exact image Version. This prompt includes its file identity. Use its registered Notebook input if available.',
    JSON.stringify({
      name,
      source: { sourceKind: 'upload-version', sourceFileId, inputFileVersionId: versionId }
    })
  ].join('\n')
})

const isUnavailableHistoricalTaskUpload = (error: unknown): boolean =>
  (error instanceof ManagedFileVersionError &&
    (error.code === 'FILE_NOT_FOUND' ||
      error.code === 'FILE_DELETED' ||
      error.code === 'VERSION_NOT_FOUND' ||
      error.code === 'PERMISSION_DENIED')) ||
  isMissingManagedFileVersionContent(error)

const errorMessage = (error: unknown): string => {
  try {
    const raw = error instanceof Error ? (error as { message?: unknown }).message : error

    return typeof raw === 'string' ? raw : String(raw)
  } catch {
    return 'unknown error'
  }
}

// Owns provider-ready prompt content and the media budget associated with each provider context.
// Session/turn admission, authorization leases, Notebook registration, and provider dispatch remain
// with the runtime; every piece of content resolved here is supplied explicitly by the caller.
class AcpPromptContentOwner {
  private readonly sessionInlineImageBytes = new Map<number, Map<string, { bytes: number }>>()
  private readonly activePreparedResources = new Set<() => void>()
  private readonly inlineImageBudgetBytes: number

  constructor(private readonly options: AcpPromptContentOwnerOptions) {
    this.inlineImageBudgetBytes = options.inlineImageBudgetBytes ?? MAX_SESSION_INLINE_IMAGE_BYTES
  }

  async prepare(input: PrepareAcpPromptContentInput): Promise<PreparedAcpPromptContent> {
    const snapshots =
      this.options.createResourceSnapshotStore?.({
        appSessionId: input.appSessionId,
        projectId: input.projectId
      }) ?? new TurnResourceSnapshotStore()
    let closed = false
    let committed = false
    const reservationSignal = input.reserveNativeUploadImageBudget
    const reservation: NativeUploadImageReservation | undefined = reservationSignal
      ? { bytes: 0 }
      : undefined
    const releaseImageBudget = (): void => {
      if (!reservation) return
      if (
        !committed &&
        reservation.entry &&
        this.sessionInlineImageBytes
          .get(input.connectionGeneration ?? 0)
          ?.get(input.appSessionId) === reservation.entry
      ) {
        reservation.entry.bytes -= reservation.bytes
      }
      reservation.bytes = 0
    }
    const commitImageBudget = (): void => {
      committed = true
      reservationSignal?.removeEventListener('abort', releaseImageBudget)
    }
    reservationSignal?.addEventListener('abort', releaseImageBudget, { once: true })
    const close = (): void => {
      if (closed) return
      closed = true
      this.activePreparedResources.delete(close)
      reservationSignal?.removeEventListener('abort', releaseImageBudget)
      releaseImageBudget()
      try {
        snapshots.close()
      } catch (error) {
        try {
          log.error('turn resource snapshot cleanup failed', errorLogFields(error))
        } catch {
          // Snapshot cleanup cannot replace the provider outcome.
        }
      }
    }
    this.activePreparedResources.add(close)
    try {
      return await this.prepareOwned(input, snapshots, close, reservation, commitImageBudget)
    } catch (error) {
      close()
      throw error
    }
  }

  private async prepareOwned(
    input: PrepareAcpPromptContentInput,
    snapshots: TurnResourceSnapshotStore,
    close: () => void,
    reservation: NativeUploadImageReservation | undefined,
    commitImageBudget: () => void
  ): Promise<PreparedAcpPromptContent> {
    const hasUploads = input.historyUploads.length > 0 || input.currentUploads.length > 0
    if ((input.currentImages?.length ?? 0) > MAX_ACP_MESSAGE_IMAGES_PER_MESSAGE) {
      throw new Error(
        `A prompt can include at most ${MAX_ACP_MESSAGE_IMAGES_PER_MESSAGE} current images.`
      )
    }
    let currentImageBytes = 0
    const validatedCurrentImages = (input.currentImages ?? []).map((candidate, index) => {
      const image = sanitizeAcpMessageImage(candidate)
      if (!image) throw new Error(`Invalid current image at index ${index}.`)
      currentImageBytes += image.byteLength
      if (currentImageBytes > MAX_ACP_MESSAGE_IMAGE_BYTES_PER_MESSAGE) {
        throw new Error(
          `Current images exceed the ${MAX_ACP_MESSAGE_IMAGE_BYTES_PER_MESSAGE}-byte per-message budget.`
        )
      }
      return image
    })
    const currentImages = [] as Array<{ data: string; mimeType: string }>
    for (const image of validatedCurrentImages) {
      currentImages.push(await prepareModelImageData(Buffer.from(image.data, 'base64')))
    }
    let promptUploads: UploadedAttachment[] = []
    const skippedHistoryIndexes = new Set<number>()
    const resolvedReferences: FileReference[] = []
    let historyImageCount = 0
    const imageSources: Array<VisionEvidenceSource | undefined> = []
    const unreadableUploads = new Map<string, { id: string; versionId?: string }>()
    const pdfOcrRequiredUploads = new Map<string, { id: string; versionId?: string }>()

    let content: string | ContentBlock[]
    if (
      !hasUploads &&
      input.references.length === 0 &&
      input.historyImages.length === 0 &&
      currentImages.length === 0
    ) {
      content = input.text
    } else {
      const contentBlocks: ContentBlock[] = input.text.trim()
        ? [{ type: 'text', text: input.text }]
        : []
      // Reserve current images before admitting history, without changing the historical prefix.
      const currentImageBudget = input.imageCompatibilityRelay
        ? { imageCount: 0, base64Bytes: 0 }
        : currentImages.reduce<InlineImageBudget>(
            (budget, image) => consumeInlineImageBudget(budget, image),
            { imageCount: 0, base64Bytes: 0 }
          )
      let imageBudget: InlineImageBudget = currentImageBudget
      const totalFileTextBudget = Math.max(1, Math.floor(input.fileTextBudget ?? 12_000))
      const fileTextBudget: PromptFileTextBudget = {
        remaining: totalFileTextBudget,
        perFileLimit: Math.max(1, Math.floor(totalFileTextBudget / 2))
      }
      const appendBlock = (
        block: ContentBlock,
        overflowFallback?: ContentBlock,
        source?: VisionEvidenceSource,
        chargeSession = false
      ): boolean => {
        if (block.type === 'image' && !input.imageCompatibilityRelay) {
          try {
            const nextBudget = consumeInlineImageBudget(imageBudget, block)
            if (chargeSession && input.reserveNativeUploadImageBudget?.aborted) return false
            if (chargeSession && !this.chargeSessionImage(input, block.data.length, reservation))
              return false
            imageBudget = nextBudget
          } catch (error) {
            if (
              error instanceof ImageContentError &&
              error.code === 'IMAGE_TOTAL_BUDGET_EXCEEDED'
            ) {
              if (overflowFallback) {
                contentBlocks.push(overflowFallback)
                if (isImageBlock(overflowFallback)) imageSources.push(source)
              }
              return false
            }
            throw error
          }
        }
        contentBlocks.push(block)
        if (isImageBlock(block)) imageSources.push(source)
        return true
      }

      for (const image of input.historyImages) {
        const source =
          image.sourceMessageId && image.sourceImageId
            ? {
                kind: 'message-image' as const,
                messageId: image.sourceMessageId,
                imageId: image.sourceImageId
              }
            : undefined
        if (
          appendBlock(
            { type: 'image', ...(await prepareModelImageData(Buffer.from(image.data, 'base64'))) },
            undefined,
            source
          )
        ) {
          historyImageCount += 1
        }
      }
      if (input.historyImages.length > 0) {
        this.setSessionInlineImageBytes(
          input,
          imageBudget.base64Bytes - currentImageBudget.base64Bytes
        )
      }

      if (hasUploads) {
        if (!this.options.uploadRepository) throw new Error('Upload storage is not configured.')

        // Historical Versions retain their immutable source ownership. Branch reconciles its staged
        // history first; other callers may still supply a genuine pending capability for this target.
        const stagedHistoryUploads = input.historyUploads.filter(
          (upload) => !upload.versionId && upload.sessionId === PENDING_UPLOAD_SESSION_ID
        )
        const stagedCurrentUploads = input.currentUploads.filter((upload) => !upload.versionId)
        const uploadsToFinalize = [...stagedHistoryUploads, ...stagedCurrentUploads]
        const finalizedUploads =
          uploadsToFinalize.length > 0
            ? await this.options.uploadRepository.finalizePendingSessionUploads(
                input.appSessionId,
                uploadsToFinalize,
                input.projectId
              )
            : []
        const finalizedById = new Map(finalizedUploads.map((upload) => [upload.id, upload]))
        promptUploads = [
          ...input.historyUploads.map((upload) => finalizedById.get(upload.id) ?? upload),
          ...input.currentUploads.map((upload) => finalizedById.get(upload.id) ?? upload)
        ]
      }

      let admittedCurrentUploads = 0
      const appendUploads = async (start: number, end: number): Promise<void> => {
        for (let index = start; index < end; index += 1) {
          const isHistoryUpload = index < input.historyUploads.length
          if (input.pinUploadVersions && isHistoryUpload) continue
          const upload = promptUploads[index]
          const nativeImage = Boolean(
            input.uploadReferencesOnly &&
            input.nativeCurrentUploadImages &&
            !input.reserveNativeUploadImageBudget?.aborted &&
            !isHistoryUpload &&
            upload.versionId &&
            upload.size <= MAX_AUTO_PROCESS_IMAGE_BYTES &&
            this.options.managedFileVersions &&
            imageAttachmentMimeType(upload.originalName || upload.name, upload.mimeType) &&
            currentImages.length + admittedCurrentUploads < MAX_ACP_MESSAGE_IMAGES_PER_MESSAGE
          )
          if (
            input.uploadReferencesOnly &&
            !nativeImage &&
            (isHistoryUpload ||
              !input.skillImportEnabled ||
              !/\.(?:skill|zip)$/i.test(upload.originalName || upload.name))
          )
            continue
          const resolved = await this.createAttachmentContentBlocks(
            input,
            upload,
            isHistoryUpload,
            fileTextBudget,
            snapshots,
            nativeImage
          ).catch((error: unknown) => {
            if (!nativeImage) throw error
            return undefined
          })
          if (!resolved) {
            if (isHistoryUpload) skippedHistoryIndexes.add(index)
            continue
          }

          if (resolved.unreadableImage && index >= input.historyUploads.length) {
            const identity = uploadIdentityKey(resolved.attachment)
            unreadableUploads.set(identity, {
              id: resolved.attachment.id,
              ...(resolved.attachment.versionId ? { versionId: resolved.attachment.versionId } : {})
            })
          }
          if (resolved.pdfOcrRequired && index >= input.historyUploads.length) {
            const identity = uploadIdentityKey(resolved.attachment)
            pdfOcrRequiredUploads.set(identity, {
              id: resolved.attachment.id,
              ...(resolved.attachment.versionId ? { versionId: resolved.attachment.versionId } : {})
            })
          }
          promptUploads[index] = resolved.attachment
          const versionId = resolved.attachment.versionId
          const source = versionId
            ? { kind: 'upload-version' as const, uploadVersionId: versionId }
            : undefined
          for (const block of resolved.blocks) {
            if (nativeImage && block.type === 'image') {
              const { data, mimeType } = block
              const decodedBytes = Buffer.byteLength(data, 'base64')
              if (currentImageBytes + decodedBytes > MAX_ACP_MESSAGE_IMAGE_BYTES_PER_MESSAGE)
                continue
              // The exact Version backs the manifest. The adapter only needs the image bytes.
              const image: ContentBlock = {
                type: 'image',
                data,
                mimeType,
                _meta: { 'open-science/upload-image-index': index }
              }
              if (appendBlock(image, undefined, source, true)) {
                currentImageBytes += decodedBytes
                admittedCurrentUploads += 1
              }
              continue
            }
            if (
              input.uploadReferencesOnly &&
              !(
                block.type === 'text' &&
                (block.text.includes('<attached_skill_package>') ||
                  block.text.includes('<omitted_image>'))
              )
            )
              continue
            const previousImageCount = imageSources.length
            appendBlock(
              block,
              this.imageOverflowResourceLink(
                block,
                resolved.attachment.originalName,
                resolved.attachment.size
              ),
              source
            )
            if (index < input.historyUploads.length) {
              historyImageCount += imageSources.length - previousImageCount
            }
          }
        }
      }

      // Keep the historical prefix while admitting current inline images before upload fallbacks.
      await appendUploads(0, input.historyUploads.length)
      for (const image of currentImages) {
        // Sanitized above and already reserved in the native request budget.
        contentBlocks.push({ type: 'image', data: image.data, mimeType: image.mimeType })
        imageSources.push(undefined)
      }
      await appendUploads(input.historyUploads.length, promptUploads.length)

      for (const reference of input.references) {
        const resolved = await this.createReferencedArtifactContentBlocks(
          input,
          reference,
          fileTextBudget,
          snapshots,
          input.pdfPreparationScope
        )
        if (
          resolved.pdfOcrRequired &&
          resolved.reference.source === 'upload' &&
          resolved.reference.sourceFileId
        ) {
          const identity = uploadIdentityKey({
            id: resolved.reference.sourceFileId,
            ...(resolved.reference.versionId ? { versionId: resolved.reference.versionId } : {})
          })
          pdfOcrRequiredUploads.set(identity, {
            id: resolved.reference.sourceFileId,
            ...(resolved.reference.versionId ? { versionId: resolved.reference.versionId } : {})
          })
        }
        // Linked PDF context is read through the Literature MCP, so it must not also be
        // registered as a Notebook artifact input.
        if (
          !('pdfContextDocumentId' in resolved.reference) ||
          !resolved.reference.pdfContextDocumentId
        ) {
          resolvedReferences.push(resolved.reference)
        }
        for (const block of resolved.blocks) {
          appendBlock(block, this.imageOverflowResourceLink(block, reference.name))
        }
      }

      content = contentBlocks
    }

    const preparedContent = this.attachCodexSkillInputs(content, input.codexSkillInputs)
    // Classify by the original position but retain the resolved Version actually sent.
    const turnInputUploads: UploadedAttachment[] = []
    const currentTurnUploads: UploadedAttachment[] = []
    for (const [index, upload] of promptUploads.entries()) {
      const history = input.historyUploads[index]
      if (skippedHistoryIndexes.has(index) || (history && !upload.versionId)) continue
      turnInputUploads.push(upload)
      if (!history || replayedPromptUpload in history) currentTurnUploads.push(upload)
    }
    const hasTurnInputs = turnInputUploads.length > 0 || resolvedReferences.length > 0

    return {
      content: preparedContent,
      close,
      historyImageCount,
      ...(input.reserveNativeUploadImageBudget ? { commitImageBudget } : {}),
      ...(input.uploadReferencesOnly && promptUploads.length
        ? { uploadReferences: promptUploads }
        : {}),
      ...(imageSources.length > 0 ? { imageSources } : {}),
      ...(unreadableUploads.size > 0 ? { unreadableUploads: [...unreadableUploads.values()] } : {}),
      ...(pdfOcrRequiredUploads.size > 0
        ? { pdfOcrRequiredUploads: [...pdfOcrRequiredUploads.values()] }
        : {}),
      ...(hasTurnInputs
        ? {
            turnInputs: {
              uploads: turnInputUploads,
              ...(input.historyUploads.length ? { currentUploads: currentTurnUploads } : {}),
              references: resolvedReferences
            }
          }
        : {})
    }
  }

  resetSession(sessionId: string): void {
    this.options.fileReferenceResolver.resetSession(sessionId)
    for (const [connectionGeneration, sessionBytes] of this.sessionInlineImageBytes) {
      sessionBytes.delete(sessionId)
      if (sessionBytes.size === 0) this.sessionInlineImageBytes.delete(connectionGeneration)
    }
  }

  clear(): void {
    this.options.fileReferenceResolver.clear()
    this.sessionInlineImageBytes.clear()
    for (const close of [...this.activePreparedResources]) close()
  }

  clearGeneration(connectionGeneration: number): void {
    this.options.fileReferenceResolver.clearGeneration(connectionGeneration)
    this.sessionInlineImageBytes.delete(connectionGeneration)
  }

  private sessionImageEntry(input: PrepareAcpPromptContentInput): {
    bytes: number
  } {
    const generation = input.connectionGeneration ?? 0
    let sessions = this.sessionInlineImageBytes.get(generation)
    if (!sessions) {
      sessions = new Map()
      this.sessionInlineImageBytes.set(generation, sessions)
    }
    let entry = sessions.get(input.appSessionId)
    if (!entry) {
      entry = { bytes: 0 }
      sessions.set(input.appSessionId, entry)
    }
    return entry
  }

  private setSessionInlineImageBytes(input: PrepareAcpPromptContentInput, bytes: number): void {
    // Replay rebases the context; stale reservations cannot alter its new budget entry.
    const generation = input.connectionGeneration ?? 0
    this.sessionImageEntry(input)
    this.sessionInlineImageBytes.get(generation)!.set(input.appSessionId, { bytes })
  }

  private chargeSessionImage(
    input: PrepareAcpPromptContentInput,
    bytes: number,
    reservation?: NativeUploadImageReservation
  ): boolean {
    const entry = this.sessionImageEntry(input)
    if (reservation?.entry && reservation.entry !== entry) return false
    if (!canInlineImageInSession(entry.bytes, bytes, this.inlineImageBudgetBytes)) return false
    entry.bytes += bytes
    if (reservation) {
      reservation.entry = entry
      reservation.bytes += bytes
    }
    return true
  }

  private attachCodexSkillInputs(
    content: string | ContentBlock[],
    descriptors: ReadonlyArray<CodexSkillInput>
  ): string | ContentBlock[] {
    if (descriptors.length === 0) return content

    const skillInputs = descriptors.map((descriptor) => ({ ...descriptor }))
    const metadata = { 'open-science/skill-inputs': skillInputs }
    if (typeof content === 'string') {
      return [{ type: 'text', text: content, _meta: metadata }]
    }

    const blocks = [...content]
    const textIndex = blocks.findIndex((block) => block.type === 'text')
    if (textIndex < 0) {
      blocks.unshift({ type: 'text', text: '', _meta: metadata })
      return blocks
    }

    const textBlock = blocks[textIndex]
    if (textBlock.type === 'text') {
      blocks[textIndex] = {
        ...textBlock,
        _meta: { ...(textBlock._meta ?? {}), ...metadata }
      }
    }
    return blocks
  }

  private async skillImportReference(
    input: PrepareAcpPromptContentInput,
    descriptor: ResolvedPromptFile,
    mimeType?: string
  ): Promise<ContentBlock[]> {
    if (
      !input.skillImportEnabled ||
      !input.skillImportTurnToken ||
      !(await this.isSkillPackageFile(descriptor.name, descriptor))
    )
      return []
    const uri = descriptor.skillImportUri ?? descriptor.uri
    try {
      input.onSkillImportAttachmentEligible?.(uri)
    } catch {
      /* Observational callback. */
    }
    return [
      {
        type: 'text',
        text: [
          '<attached_skill_package>',
          JSON.stringify({
            name: descriptor.name,
            uri,
            mimeType,
            size: descriptor.size,
            skillImportEligible: true,
            skillImportTurnToken: input.skillImportTurnToken
          }),
          '</attached_skill_package>'
        ].join('\n')
      }
    ]
  }

  private async createAttachmentContentBlocks(
    input: PrepareAcpPromptContentInput,
    attachment: UploadedAttachment,
    isHistoryUpload: boolean,
    fileTextBudget: PromptFileTextBudget,
    snapshots: TurnResourceSnapshotStore,
    nativeImage = false
  ): Promise<
    | {
        attachment: UploadedAttachment
        blocks: ContentBlock[]
        unreadableImage?: true
        pdfOcrRequired?: true
      }
    | undefined
  > {
    if (!this.options.uploadRepository) throw new Error('Upload storage is not configured.')
    let unreadableImage = false

    if (this.options.managedFileVersions) {
      const identity = {
        source: 'upload' as const,
        projectId: input.projectId,
        fileId: attachment.id
      }
      const lease =
        (input.uploadReferencesOnly || input.pinUploadVersions || attachment.taskInput) &&
        attachment.versionId
          ? await this.options.managedFileVersions
              .openVersion(identity, attachment.versionId)
              .catch((error: unknown) => {
                if (
                  isHistoryUpload &&
                  attachment.taskInput &&
                  isUnavailableHistoricalTaskUpload(error)
                ) {
                  return undefined
                }
                throw error
              })
          : await this.options.managedFileVersions.openLatest(identity)
      if (!lease) return undefined

      let prepared: {
        attachment: UploadedAttachment
        blocks: ContentBlock[]
        unreadableImage?: true
        pdfOcrRequired?: true
      }
      let pdfOcrRequired = false
      try {
        if (attachment.taskInput && lease.logicalFile.sessionId !== attachment.sessionId) {
          throw new Error('Explicit Upload Version belongs to a different Session.')
        }
        const exactAttachment: UploadedAttachment = {
          id: lease.logicalFile.id,
          versionId: lease.version.id,
          versionNumber: lease.version.versionNumber,
          sessionId: lease.logicalFile.sessionId,
          name: lease.version.filename,
          originalName: lease.logicalFile.displayName,
          path: createUploadVersionReference(lease.version.id, {
            projectId: lease.logicalFile.projectId,
            sessionId: lease.logicalFile.sessionId,
            fileId: lease.logicalFile.id
          }),
          ...(lease.version.contentType ? { mimeType: lease.version.contentType } : {}),
          size: lease.size,
          checksum: lease.version.checksum,
          createdAt: lease.version.createdAt.toISOString()
        }
        if (
          input.taskImageReferencesOnly &&
          attachment.taskInput &&
          imageAttachmentMimeType(
            exactAttachment.originalName,
            exactAttachment.mimeType ?? attachment.mimeType
          )
        ) {
          await lease.close()
          return {
            attachment: exactAttachment,
            blocks: [
              taskImageReferenceBlock(
                exactAttachment.originalName,
                lease.logicalFile.id,
                lease.version.id
              )
            ]
          }
        }
        if (
          nativeImage &&
          !imageAttachmentMimeType(
            exactAttachment.originalName || exactAttachment.name,
            exactAttachment.mimeType
          )
        ) {
          await lease.close()
          return { attachment: exactAttachment, blocks: [] }
        }
        if (input.uploadReferencesOnly && !nativeImage) {
          const descriptor: ResolvedPromptFile = {
            absolutePath: '',
            uri: exactAttachment.path,
            name: exactAttachment.originalName || exactAttachment.name,
            size: lease.size,
            allowSkillImportReference: true,
            trustedLease: lease
          }
          const blocks = await this.skillImportReference(
            input,
            descriptor,
            exactAttachment.mimeType
          )
          await lease.close()
          return { attachment: exactAttachment, blocks }
        }
        // Provider adapters may dereference file URIs after prompt preparation returns. Keep an
        // exact private copy alive for the prepared turn instead of exposing the managed path after
        // its integrity lease closes.
        const snapshot = nativeImage
          ? { absolutePath: '', uri: exactAttachment.path }
          : await snapshots.create(exactAttachment.originalName, lease)
        prepared = {
          attachment: exactAttachment,
          blocks: await this.buildFileContentBlocks(
            input,
            {
              absolutePath: snapshot.absolutePath,
              uri: snapshot.uri,
              name: exactAttachment.originalName || exactAttachment.name,
              mimeType: exactAttachment.mimeType,
              size: lease.size,
              allowSkillImportReference: true,
              skillImportUri: exactAttachment.path,
              trustedLease: lease,
              ...(nativeImage ? { deferImageBudget: true } : {})
            },
            fileTextBudget,
            isHistoryUpload,
            isHistoryUpload ? 'history-upload' : 'current-upload',
            undefined,
            undefined,
            undefined,
            () => {
              unreadableImage = true
            },
            () => {
              pdfOcrRequired = true
            }
          ),
          ...(unreadableImage ? { unreadableImage: true as const } : {}),
          ...(pdfOcrRequired ? { pdfOcrRequired: true as const } : {})
        }
      } catch (error) {
        await lease.close().catch(() => undefined)
        throw error
      }
      await lease.close()
      return prepared
    }

    const filePath = await this.options.uploadRepository.resolveManagedUploadPath(
      { path: attachment.path },
      {
        projectId: input.projectId,
        ...(isHistoryUpload
          ? {}
          : {
              sessionId: attachment.versionId ? attachment.sessionId : input.appSessionId
            })
      }
    )
    const { size } = await stat(filePath)
    if (input.uploadReferencesOnly) {
      const descriptor: ResolvedPromptFile = {
        absolutePath: filePath,
        uri: pathToFileURL(filePath).href,
        name: attachment.originalName || attachment.name,
        size,
        allowSkillImportReference: true
      }
      return {
        attachment,
        blocks: await this.skillImportReference(input, descriptor, attachment.mimeType)
      }
    }

    let pdfOcrRequired = false
    return {
      attachment,
      blocks: await this.buildFileContentBlocks(
        input,
        {
          absolutePath: filePath,
          uri: pathToFileURL(filePath).href,
          name: attachment.originalName || attachment.name,
          mimeType: attachment.mimeType,
          size,
          allowSkillImportReference: true
        },
        fileTextBudget,
        isHistoryUpload,
        isHistoryUpload ? 'history-upload' : 'current-upload',
        undefined,
        undefined,
        undefined,
        () => {
          unreadableImage = true
        },
        () => {
          pdfOcrRequired = true
        }
      ),
      ...(unreadableImage ? { unreadableImage: true as const } : {}),
      ...(pdfOcrRequired ? { pdfOcrRequired: true as const } : {})
    }
  }

  private async createReferencedArtifactContentBlocks(
    input: PrepareAcpPromptContentInput,
    reference: FileReference,
    fileTextBudget: PromptFileTextBudget,
    snapshots: TurnResourceSnapshotStore,
    pdfPreparationScope?: Extract<PdfPreparationScope, 'full-document'>
  ): Promise<{ blocks: ContentBlock[]; reference: FileReference; pdfOcrRequired?: true }> {
    const resolvedReference = await this.options.fileReferenceResolver.resolve(
      {
        sessionId: input.appSessionId,
        projectId: input.projectId,
        connectionGeneration: input.connectionGeneration
      },
      reference
    )

    const { sourceFileId, versionId, sourceSessionId, name, mimeType } = resolvedReference
    const taskImageReference =
      input.taskImageReferencesOnly &&
      reference.source === 'upload' &&
      exactUploadVersion in reference
    if (
      (taskImageReference ||
        (input.imageReferencesOnly && sourceSessionId === input.appSessionId)) &&
      (reference.source === 'artifact' || reference.source === 'upload') &&
      reference.versionId === versionId &&
      versionId &&
      sourceFileId &&
      resolvedReference.trustedLease &&
      imageAttachmentMimeType(name, mimeType)
    ) {
      const source = {
        sourceKind: reference.source === 'artifact' ? 'artifact-version' : 'upload-version',
        sourceFileId,
        inputFileVersionId: versionId
      }
      await resolvedReference.trustedLease.close()
      return {
        blocks: taskImageReference
          ? [taskImageReferenceBlock(name, sourceFileId, versionId)]
          : [
              {
                type: 'text',
                text: [
                  'The user referenced this exact image Version. Only its identity is available to you.',
                  'For a requested edit, pass source to the edit_image MCP tool if available. For visual inspection, explain that you cannot see this image.',
                  JSON.stringify({ name, source })
                ].join('\n')
              }
            ],
        reference: {
          ...reference,
          name,
          sourceFileId,
          versionId,
          ...(resolvedReference.checksum ? { checksum: resolvedReference.checksum } : {})
        }
      }
    }

    let pdfOcrRequired = false
    let prepared: { blocks: ContentBlock[]; reference: FileReference }
    try {
      const snapshot = resolvedReference.trustedLease
        ? await snapshots.create(resolvedReference.name, resolvedReference.trustedLease)
        : undefined
      const versionReference =
        reference.source === 'upload' &&
        resolvedReference.sourceFileId &&
        resolvedReference.sourceSessionId &&
        resolvedReference.versionId
          ? createUploadVersionReference(resolvedReference.versionId, {
              projectId: input.projectId,
              sessionId: resolvedReference.sourceSessionId,
              fileId: resolvedReference.sourceFileId
            })
          : undefined
      const promptReference = snapshot
        ? {
            ...resolvedReference,
            absolutePath: snapshot.absolutePath,
            uri: snapshot.uri,
            ...(versionReference ? { skillImportUri: versionReference } : {})
          }
        : {
            ...resolvedReference,
            ...(versionReference ? { skillImportUri: versionReference } : {})
          }
      const exactReference: FileReference =
        reference.source !== 'linked-folder' &&
        resolvedReference.sourceFileId &&
        resolvedReference.versionId
          ? {
              ...reference,
              ...(versionReference ? { path: versionReference } : {}),
              sourceFileId: resolvedReference.sourceFileId,
              name: resolvedReference.name,
              versionId: resolvedReference.versionId,
              ...(resolvedReference.checksum ? { checksum: resolvedReference.checksum } : {})
            }
          : reference
      prepared = {
        blocks: await this.buildFileContentBlocks(
          input,
          promptReference,
          fileTextBudget,
          false,
          'file-reference',
          reference.source === 'linked-folder'
            ? undefined
            : sanitizePdfReadingPosition(reference.pdfReadingPosition),
          reference.source === 'linked-folder' || !reference.pdfContextDocumentId
            ? undefined
            : {
                documentId: reference.pdfContextDocumentId,
                documentCount: Math.min(Math.max(reference.pdfContextDocumentCount ?? 1, 1), 3),
                active: reference.pdfContextActive === true
              },
          pdfPreparationScope,
          undefined,
          reference.source === 'upload'
            ? () => {
                pdfOcrRequired = true
              }
            : undefined
        ),
        reference: exactReference
      }
    } catch (error) {
      await resolvedReference.trustedLease?.close().catch(() => undefined)
      throw error
    }
    await resolvedReference.trustedLease?.close()
    return {
      ...prepared,
      ...(pdfOcrRequired ? { pdfOcrRequired: true as const } : {})
    }
  }

  private async readPromptFileBytes(descriptor: ResolvedPromptFile): Promise<Buffer> {
    if (!descriptor.trustedLease) return readFile(descriptor.absolutePath)
    if (descriptor.size === 0) {
      await descriptor.trustedLease.verifyUnchanged()
      return Buffer.alloc(0)
    }
    return Buffer.from(await descriptor.trustedLease.readRange(0, descriptor.size))
  }

  private async buildFileContentBlocks(
    input: PrepareAcpPromptContentInput,
    descriptor: ResolvedPromptFile,
    fileTextBudget: PromptFileTextBudget,
    isHistoryUpload: boolean,
    source: PromptFileSource,
    pdfReadingPosition?: PdfReadingPosition,
    linkedPdfContext?: LinkedPdfContext,
    pdfPreparationScope?: Extract<PdfPreparationScope, 'full-document'>,
    onUnreadableImage?: () => void,
    onPdfOcrRequired?: () => void
  ): Promise<ContentBlock[]> {
    const { absolutePath, uri, skillImportUri, name, mimeType, size, allowSkillImportReference } =
      descriptor

    const attachmentTextReference = (
      tag: 'attached_skill_package' | 'attached_local_archive',
      skillImportEligible: boolean,
      turnToken?: string,
      attachmentUri: string = uri
    ): ContentBlock => ({
      type: 'text',
      text: [
        `<${tag}>`,
        JSON.stringify({
          name,
          uri: attachmentUri,
          mimeType,
          size,
          skillImportEligible,
          ...(turnToken ? { skillImportTurnToken: turnToken } : {})
        }),
        `</${tag}>`
      ].join('\n')
    })
    const localFileTextReference = (notice: string): ContentBlock => ({
      type: 'text',
      text: [
        notice,
        '<attached_local_file>',
        JSON.stringify({ name, uri, mimeType, size }),
        '</attached_local_file>'
      ].join('\n')
    })
    // The upload-reference filter must keep an omitted-image explanation while still dropping
    // ordinary attachment blocks. The tag is internal framing for that filter; the Agent reads
    // the notice inside it.
    const omittedImageNotice = (notice: string): ContentBlock => ({
      type: 'text',
      text: ['<omitted_image>', notice, '</omitted_image>'].join('\n')
    })

    const normalizedName = name.toLowerCase()
    const normalizedMimeType = mimeEssence(mimeType)
    const isArchive =
      normalizedName.endsWith('.zip') ||
      normalizedName.endsWith('.skill') ||
      normalizedMimeType === 'application/zip' ||
      normalizedMimeType === 'application/x-zip-compressed'
    const imageMimeType = imageAttachmentMimeType(name, mimeType)

    // A replayed raster may still be required by the selected conversational turn. Every other
    // historical file remains a descriptor: formats that downstream agents can safely represent
    // keep their resource link, while binary formats become provider-neutral local-file text.
    if (isHistoryUpload && !imageMimeType) {
      if (this.isPdfFile(name, mimeType) || isTextLikeAttachment(name, mimeType)) {
        return [{ type: 'resource_link', uri, name, title: name, mimeType, size }]
      }
      if (isArchive) return [attachmentTextReference('attached_local_archive', false)]
      const notice = isDatasetAttachment(name, mimeType)
        ? buildDatasetAttachmentNotice({ name, size })
        : buildLocalFileAttachmentNotice({ name, size })
      return [localFileTextReference(notice)]
    }

    if (
      input.skillImportEnabled &&
      allowSkillImportReference &&
      (await this.isSkillPackageFile(name, descriptor))
    ) {
      const turnToken = input.skillImportTurnToken
      if (turnToken) {
        const attachmentUri = skillImportUri ?? uri
        try {
          input.onSkillImportAttachmentEligible?.(attachmentUri)
        } catch {
          // Eligibility notification is observational and must not abort prompt preparation.
        }
        return [attachmentTextReference('attached_skill_package', true, turnToken, attachmentUri)]
      }
    }

    if (isArchive) {
      return [attachmentTextReference('attached_local_archive', false)]
    }

    if (imageMimeType) {
      if (size > MAX_AUTO_PROCESS_IMAGE_BYTES) {
        const resourceLink: ContentBlock = {
          type: 'resource_link',
          uri,
          name,
          title: name,
          mimeType: imageMimeType,
          size
        }
        if (input.imageCompatibilityRelay) return [resourceLink]
        return [
          omittedImageNotice(buildDeferredMediaNotice({ name, size, kind: 'image' })),
          resourceLink
        ]
      }
      let imageData: { data: string; mimeType: string }
      try {
        imageData = await buildImageContentData(
          absolutePath,
          imageMimeType,
          size,
          descriptor.trustedLease ? () => this.readPromptFileBytes(descriptor) : undefined
        )
      } catch (error) {
        // One image must not discard the rest of the turn. Separate a genuinely unreadable file
        // from a valid image that merely exceeds a safety limit: the former gets a durable warning
        // marker and a damaged/empty notice, the latter only a "too large" notice.
        if (!(error instanceof ImageContentError)) throw error
        const unreadable =
          error.code === 'IMAGE_DECODE_FAILED' || error.code === 'IMAGE_PROCESSING_FAILED'
        const tooLarge =
          error.code === 'IMAGE_PIXEL_LIMIT_EXCEEDED' ||
          error.code === 'IMAGE_PAYLOAD_TOO_LARGE' ||
          error.code === 'IMAGE_SOURCE_TOO_LARGE'
        if (!unreadable && !tooLarge) throw error
        const omittedBytes = error.sourceBytes ?? size ?? 0
        log.warn('image attachment omitted from prompt; continuing without it', {
          name,
          size: omittedBytes,
          source,
          code: error.code,
          ...errorLogFields(error)
        })
        if (unreadable) onUnreadableImage?.()
        return [
          omittedImageNotice(
            unreadable
              ? buildUnreadableImageNotice({ name, size: omittedBytes })
              : buildOversizedImageNotice({ name, size: omittedBytes })
          )
        ]
      }
      const { data, mimeType: outMimeType } = imageData

      // Preserve the early charge on existing image paths. Native upload admission charges only
      // after the exact lease has closed and the image fits the request.
      if (
        !input.imageCompatibilityRelay &&
        !descriptor.deferImageBudget &&
        !this.chargeSessionImage(input, data.length)
      ) {
        return [{ type: 'resource_link', uri, name, title: name, mimeType: imageMimeType, size }]
      }
      return [{ type: 'image', data, mimeType: outMimeType, uri }]
    }

    if (this.isPdfFile(name, mimeType)) {
      const pdfScope =
        linkedPdfContext?.active && pdfPreparationScope
          ? pdfPreparationScope
          : resolvePdfPreparationScope(input.text, pdfReadingPosition)
      const targetPageNumber =
        pdfScope === 'current-page' ? pdfReadingPosition?.pageNumber : undefined
      const retrievalMode = targetPageNumber ? 'page-snapshot' : 'document-extraction'
      const elementGuidance = linkedPdfContext?.active
        ? [
            `For specific figures, tables, algorithms, exact table values or visual relationships, use \`list_pdf_elements\` for the requested linked documentId (this PDF: ${JSON.stringify(linkedPdfContext.documentId)}), then \`read_pdf_element\` with its exact elementRef. These tools cover figures, tables and algorithms, not arbitrary Structure nodes.`,
            'Use prose reading for methods and author claims; combine prose and element evidence only when the question needs both. Do not list elements for every paper summary or read every element by default.',
            'List captions and previews locate evidence; they do not establish exact values or visual conclusions. Read the selected element before making those claims. Follow nextCursor as needed, and claim complete coverage only after exhausting it and checking warnings and parse coverage.',
            'Element tools read existing caches only. Missing cached evidence does not prove absence; state the limitation. Prose can report what the authors say but cannot replace missing visual evidence. Library itemId and linked-PDF documentId are not interchangeable; Library-only PDFs are outside this element-tool scope.'
          ]
        : []
      if (
        onPdfOcrRequired &&
        linkedPdfContext &&
        linkedPdfContext.active &&
        (pdfScope === 'full-document' || pdfScope === 'auto') &&
        (await this.pdfNeedsOcrInspection(absolutePath))
      ) {
        onPdfOcrRequired?.()
      }
      if (linkedPdfContext && pdfScope === 'full-document') {
        const collectionRequested = PDF_COLLECTION_INTENT.test(
          input.readingIntentText ?? input.text
        )
        const text = [
          ...(pdfReadingPosition ? [buildPdfReadingContext(name, pdfReadingPosition)] : []),
          '<linked_pdf_reading_route>',
          JSON.stringify({
            documentId: linkedPdfContext.documentId,
            name,
            documentCount: linkedPdfContext.documentCount,
            active: linkedPdfContext.active,
            pageCount: pdfReadingPosition?.pageCount,
            route: 'literature-mcp',
            target: collectionRequested ? 'linked-collection' : 'active-document',
            fullTextEmbedded: false
          }),
          '</linked_pdf_reading_route>',
          ...(linkedPdfContext.active
            ? [
                collectionRequested
                  ? 'For whole-document synthesis across the linked collection, call `read_document` separately for each linked documentId and read every sequential batch until nextCursor is null.'
                  : `For whole-document synthesis, call \`read_document\` with documentId ${JSON.stringify(linkedPdfContext.documentId)} and read every sequential batch until nextCursor is null.`,
                ...elementGuidance,
                'Do not call MCP resource-discovery tools, and do not use Notebook, shell, filesystem, or Python to extract linked PDFs.'
              ]
            : [])
        ].join('\n')
        log.info('PDF prepared for Agent', {
          sessionId: input.appSessionId,
          source,
          retrievalMode: 'literature-tool',
          scope: pdfScope,
          routingReason: 'intent-full-document',
          documentCount: linkedPdfContext.documentCount,
          collectionRequested,
          pageCount: pdfReadingPosition?.pageCount,
          deliveryMode: 'literature-mcp-reference',
          injectedChars: text.length,
          fullDocumentInjected: false,
          bm25Status: 'not-requested'
        })
        return [{ type: 'text', text }]
      }
      if (linkedPdfContext && pdfScope === 'auto') {
        const text = [
          ...(pdfReadingPosition ? [buildPdfReadingContext(name, pdfReadingPosition)] : []),
          '<linked_pdf_reading_route>',
          JSON.stringify({
            documentId: linkedPdfContext.documentId,
            name,
            documentCount: linkedPdfContext.documentCount,
            active: linkedPdfContext.active,
            pageCount: pdfReadingPosition?.pageCount,
            route: 'literature-mcp',
            retrieval: 'query',
            fullTextEmbedded: false
          }),
          '</linked_pdf_reading_route>',
          ...(linkedPdfContext.active
            ? [
                'For prose questions about linked literature, call `read_document` with a focused query and omit documentIds to retrieve relevant passages across all linked PDFs. Use documentIds only when the user identifies a subset. Use sequential batches only for whole-document synthesis.',
                ...elementGuidance,
                'Do not call MCP resource-discovery tools, and do not use Notebook, shell, filesystem, or Python to extract linked PDFs.'
              ]
            : [])
        ].join('\n')
        log.info('PDF prepared for Agent', {
          sessionId: input.appSessionId,
          source,
          retrievalMode: 'literature-tool',
          scope: pdfScope,
          routingReason: 'intent-auto',
          pageNumber: pdfReadingPosition?.pageNumber,
          pageCount: pdfReadingPosition?.pageCount,
          documentCount: linkedPdfContext.documentCount,
          deliveryMode: 'literature-mcp-reference',
          injectedChars: text.length,
          fullDocumentInjected: false,
          bm25Status: 'pending-read-document-query'
        })
        return [{ type: 'text', text }]
      }
      const elementBlocks: ContentBlock[] = elementGuidance.length
        ? [{ type: 'text', text: elementGuidance.join('\n') }]
        : []
      if (size > MAX_AUTO_EXTRACT_PDF_BYTES) {
        const blocks: ContentBlock[] = [
          ...elementBlocks,
          ...(pdfReadingPosition
            ? [
                {
                  type: 'text' as const,
                  text: buildPdfReadingContext(name, pdfReadingPosition)
                }
              ]
            : []),
          {
            type: 'text',
            text: buildDeferredMediaNotice({ name, size, kind: 'PDF' })
          },
          { type: 'resource_link', uri, name, title: name, mimeType: 'application/pdf', size }
        ]
        log.info('PDF prepared for Agent', {
          sessionId: input.appSessionId,
          source,
          retrievalMode,
          scope: pdfScope,
          routingReason: `intent-${pdfScope}`,
          pageNumber: targetPageNumber,
          pageCount: pdfReadingPosition?.pageCount,
          deliveryMode: 'deferred-resource-link',
          fullDocumentInjected: false,
          bm25Used: false,
          bm25ResultCount: null,
          sourceBytes: size,
          extractionLimitBytes: MAX_AUTO_EXTRACT_PDF_BYTES
        })
        return blocks
      }
      const budgetBefore = fileTextBudget.remaining
      const extraction = await this.createPdfContentBlock(
        name,
        absolutePath,
        uri,
        pdfReadingPosition,
        pdfScope
      )
      if (extraction.ocrRequired) onPdfOcrRequired?.()
      const blocks = await this.admitTextResource(
        extraction.block,
        descriptor,
        fileTextBudget,
        false
      )
      const deliveryMode = blocks.some((block) => block.type === 'resource')
        ? 'extracted-text-resource'
        : blocks.some((block) => block.type === 'text')
          ? 'budgeted-text-preview'
          : 'resource-link'
      const injectedChars = [...elementBlocks, ...blocks].reduce((total, block) => {
        if (block.type === 'text') return total + block.text.length
        if (block.type === 'resource' && 'text' in block.resource) {
          return total + block.resource.text.length
        }
        return total
      }, 0)
      log.info('PDF prepared for Agent', {
        sessionId: input.appSessionId,
        source,
        retrievalMode,
        scope: pdfScope,
        routingReason: `intent-${pdfScope}`,
        pageNumber: targetPageNumber,
        deliveryMode,
        extractionStatus: extraction.status,
        pageCount: extraction.pageCount,
        extractedChars: extraction.extractedChars,
        injectedChars,
        extractorTruncated: extraction.extractorTruncated,
        fullDocumentInjected:
          extraction.status === 'extracted' &&
          pdfScope !== 'current-page' &&
          !extraction.extractorTruncated &&
          deliveryMode === 'extracted-text-resource',
        fileTextBudgetBefore: budgetBefore,
        fileTextBudgetAfter: fileTextBudget.remaining,
        bm25Used: false,
        bm25ResultCount: null
      })
      return [...elementBlocks, ...blocks]
    }

    if (isTextLikeAttachment(name, mimeType)) {
      if (size <= MAX_EMBEDDED_TEXT_UPLOAD_BYTES) {
        const block: ContentBlock = {
          type: 'resource',
          resource: {
            uri,
            mimeType,
            text: (await this.readPromptFileBytes(descriptor)).toString('utf8')
          }
        }
        return this.admitTextResource(
          block,
          descriptor,
          fileTextBudget,
          isTabularAttachment(name, mimeType)
        )
      }
      return this.createBudgetedTextPreview(
        descriptor,
        fileTextBudget,
        isTabularAttachment(name, mimeType)
      )
    }

    if (isDatasetAttachment(name, mimeType)) {
      return [localFileTextReference(buildDatasetAttachmentNotice({ name, size }))]
    }

    return [localFileTextReference(buildLocalFileAttachmentNotice({ name, size }))]
  }

  private async admitTextResource(
    block: ContentBlock,
    descriptor: ResolvedPromptFile,
    budget: PromptFileTextBudget,
    tabular: boolean
  ): Promise<ContentBlock[]> {
    if (block.type !== 'resource' || !('text' in block.resource)) return [block]

    const cost = estimateHistoryTokens(block.resource.text)
    const allowance = Math.min(budget.remaining, budget.perFileLimit)
    if (cost <= allowance) {
      budget.remaining -= cost
      return [block]
    }

    return this.createBudgetedTextPreview(descriptor, budget, tabular, block.resource.text)
  }

  private async createBudgetedTextPreview(
    descriptor: ResolvedPromptFile,
    budget: PromptFileTextBudget,
    tabular: boolean,
    sourceText?: string
  ): Promise<ContentBlock[]> {
    const { absolutePath, uri, name, mimeType, size } = descriptor
    const fallback: ContentBlock[] = [
      { type: 'resource_link', uri, name, title: name, mimeType, size }
    ]
    const allowance = Math.min(budget.remaining, budget.perFileLimit)
    if (allowance <= 0) return fallback

    const toBlock = (preview: string): Extract<ContentBlock, { type: 'text' }> => ({
      type: 'text',
      text: [
        buildOversizedAttachmentNotice({
          name,
          size,
          preview,
          truncated: true,
          tabular
        }),
        '<attached_local_file>',
        JSON.stringify({ name, uri, mimeType, size }),
        '</attached_local_file>'
      ].join('\n')
    })
    const fixedCost = estimateHistoryTokens(toBlock('').text)
    if (fixedCost >= allowance) return fallback

    const previewBudget = allowance - fixedCost
    let rawPreview: string
    if (sourceText !== undefined) {
      rawPreview = sourceText
    } else {
      const previewBytes = Math.min(ATTACHMENT_PREVIEW_BYTES, Math.max(256, previewBudget * 3))
      const startBytes = tabular ? previewBytes : Math.ceil(previewBytes / 2)
      const readPreview = (
        request: Parameters<typeof readBoundedManagedFilePreview>[1]
      ): ReturnType<typeof readBoundedManagedFilePreview> =>
        descriptor.trustedLease
          ? readBoundedManagedFilePreviewLease(
              descriptor.trustedLease,
              request,
              'Attachment preview requires UTF-8 encoding.'
            )
          : readBoundedManagedFilePreview(
              absolutePath,
              request,
              'Attachment preview requires UTF-8 encoding.'
            )
      const start = await readPreview({
        path: absolutePath,
        maxBytes: startBytes,
        encoding: 'utf8'
      })
      if (tabular) {
        rawPreview = start.content
      } else {
        const endBytes = Math.max(1, previewBytes - startBytes)
        const end = await readPreview({
          path: absolutePath,
          offset: Math.max(0, size - endBytes),
          maxBytes: endBytes,
          encoding: 'utf8'
        })
        rawPreview = `${start.content}\n\n[…middle of file omitted…]\n\n${end.content}`
      }
    }

    let preview = truncateTextToEstimatedTokens(
      rawPreview,
      previewBudget,
      tabular ? 'start' : 'both'
    )
    let block = toBlock(preview)
    let cost = estimateHistoryTokens(block.text)
    if (cost > allowance) {
      preview = truncateTextToEstimatedTokens(
        preview,
        Math.max(0, previewBudget - (cost - allowance)),
        tabular ? 'start' : 'both'
      )
      block = toBlock(preview)
      cost = estimateHistoryTokens(block.text)
    }
    if (cost > allowance) return fallback

    budget.remaining -= cost
    return [block]
  }

  private imageOverflowResourceLink(
    block: ContentBlock,
    name: string,
    size?: number
  ): ContentBlock | undefined {
    if (block.type !== 'image' || !block.uri) return undefined

    return {
      type: 'resource_link',
      uri: block.uri,
      name,
      title: name,
      mimeType: block.mimeType,
      size
    }
  }

  private isPdfFile(name: string, mimeType?: string): boolean {
    if (mimeType === 'application/pdf') return true
    return name.toLowerCase().endsWith('.pdf')
  }

  private async isSkillPackageFile(name: string, descriptor: ResolvedPromptFile): Promise<boolean> {
    const normalizedName = name.toLowerCase()
    if (!normalizedName.endsWith('.skill') && !normalizedName.endsWith('.zip')) return false
    if (!descriptor.trustedLease) {
      return isImportableSkillArchivePath(descriptor.absolutePath)
    }
    const lease = descriptor.trustedLease
    return isImportableSkillArchive({
      size: descriptor.size,
      read: async (position, length) => {
        if (
          !Number.isSafeInteger(position) ||
          !Number.isSafeInteger(length) ||
          position < 0 ||
          length < 0 ||
          position + length > descriptor.size
        ) {
          return undefined
        }
        if (length === 0) {
          await lease.verifyUnchanged()
          return Buffer.alloc(0)
        }
        return Buffer.from(await lease.readRange(position, position + length))
      }
    })
  }

  private async pdfNeedsOcrInspection(filePath: string): Promise<boolean> {
    if (!filePath) return false
    try {
      const extraction = await extractPdfText(filePath, undefined, {
        ocr: true,
        maxChars: PDF_OCR_INSPECTION_MAX_CHARS,
        ...(this.options.ocrModels
          ? { createOcrSession: () => createPdfOcrSession(this.options.ocrModels) }
          : {})
      })
      return pdfCoverageRequiresOcr(extraction.coverage)
    } catch (error) {
      try {
        log.debug('Linked PDF OCR inspection failed', errorLogFields(error))
      } catch {
        // Diagnostics must not change prompt preparation behavior.
      }
      return false
    }
  }

  private async createPdfContentBlock(
    name: string,
    filePath: string,
    uri: string,
    readingPosition: PdfReadingPosition | undefined,
    scope: PdfPreparationScope
  ): Promise<PdfExtractionResult> {
    const toResource = (text: string): ContentBlock => ({
      type: 'resource',
      resource: { uri, mimeType: 'text/plain', text }
    })

    try {
      // The generic attachment path uses the installed OCR component when available. Asking the
      // extractor to inspect page operators also distinguishes image-only PDFs from empty files.
      const { text, pageCount, truncated, coverage } = await extractPdfText(
        filePath,
        readingPosition && scope === 'current-page' ? readingPosition.pageNumber : undefined,
        {
          ocr: true,
          ...(this.options.ocrModels
            ? { createOcrSession: () => createPdfOcrSession(this.options.ocrModels) }
            : {})
        }
      )
      const ocrRequired = pdfCoverageRequiresOcr(coverage)
      if (!text) {
        const pageNumber = readingPosition
          ? Math.min(readingPosition.pageNumber, pageCount)
          : undefined
        return {
          block: toResource(
            [
              ...(pageNumber ? [buildPdfReadingContext(name, { pageNumber, pageCount })] : []),
              `[No selectable text could be extracted from "${name}" (${pageCount} page(s)). It may be a scanned or image-only PDF.]`
            ].join('\n\n')
          ),
          status: 'no-selectable-text',
          pageCount,
          extractedChars: 0,
          extractorTruncated: false,
          ...(ocrRequired ? { ocrRequired: true as const } : {})
        }
      }

      if (readingPosition && scope === 'current-page') {
        const pageNumber = Math.min(readingPosition.pageNumber, pageCount)
        return {
          block: toResource(
            [buildPdfReadingContext(name, { pageNumber, pageCount }), text].join('\n\n')
          ),
          status: 'extracted',
          pageCount,
          extractedChars: text.length,
          extractorTruncated: truncated,
          ...(ocrRequired ? { ocrRequired: true as const } : {})
        }
      }

      const header = `[PDF text extracted from "${name}" — ${pageCount} page(s)${
        truncated ? ', truncated' : ''
      }]`
      return {
        block: toResource(
          [
            ...(readingPosition ? [buildPdfReadingContext(name, readingPosition)] : []),
            header,
            text
          ].join('\n\n')
        ),
        status: 'extracted',
        pageCount,
        extractedChars: text.length,
        extractorTruncated: truncated,
        ...(ocrRequired ? { ocrRequired: true as const } : {})
      }
    } catch (error) {
      return {
        block: toResource(
          `[Failed to extract text from "${name}": ${errorMessage(error)}. The PDF was not sent to avoid exceeding the request size limit.]`
        ),
        status: 'failed',
        extractedChars: 0,
        extractorTruncated: false
      }
    }
  }
}

export { AcpPromptContentOwner, resolvePdfPreparationScope }
export type {
  AcpPromptContentOwnerOptions,
  AcpPromptTurnInputs,
  CodexSkillInput,
  PrepareAcpPromptContentInput,
  PreparedAcpPromptContent
}
