import type { AcpReplayMessageImage } from './acp-image-contract'
import {
  MAX_ACP_MESSAGE_IMAGE_BYTES_PER_MESSAGE,
  MAX_ACP_MESSAGE_IMAGES_PER_MESSAGE
} from './acp-image-contract'
import { buildHistoryReplay, estimateHistoryTokens } from './history-preamble'
import type { HistoryReplayDescriptor } from './history-replay-contract'
import {
  MAX_NOTEBOOK_INPUT_FILENAME_BYTES,
  NOTEBOOK_INPUT_DIGEST_LENGTH,
  NOTEBOOK_INPUTS_DIR
} from './notebook'
import type { PersistedChatMessage, PersistedChatSession } from './session-persistence'
import {
  formatUploadedFilesManifest,
  getUploadedAttachmentName,
  imageAttachmentMimeType,
  MAX_COMPOSER_ATTACHMENTS,
  toRuntimeUploadedAttachment,
  usesUploadReferences,
  type PersistedUploadedAttachment,
  type UploadedAttachment,
  type UploadedFileManifestEntry
} from './uploads'

export const selectReplayHistoryMessages = (
  session: PersistedChatSession
): PersistedChatMessage[] => {
  const cutoffMessageIds = [
    session.pendingHistoryReplay?.kind === 'before-message'
      ? session.pendingHistoryReplay.messageId
      : undefined,
    session.resumeRecovery?.promptMessageId
  ].filter((messageId): messageId is string => Boolean(messageId))
  let cutoffIndex = session.messages.length

  for (const messageId of cutoffMessageIds) {
    const index = session.messages.findIndex((message) => message.id === messageId)
    // A stale recovery reference must not turn an interrupted prompt into replay history.
    if (index < 0) {
      // A confirmed branch change can leave a cutoff on the previous branch.
      if (
        session.branchContextResetRequired &&
        session.conversationGraph?.messages.some(({ id }) => id === messageId)
      )
        continue
      return []
    }
    cutoffIndex = Math.min(cutoffIndex, index)
  }

  return session.messages.slice(0, cutoffIndex)
}

export type SessionHistoryReplay = {
  historyPreamble: string
  historyAttachments: UploadedAttachment[]
  historyImages: AcpReplayMessageImage[]
}

const referenceUploads = (message: PersistedChatMessage): PersistedUploadedAttachment[] =>
  (message.uploads ?? []).filter(
    (upload) =>
      !upload.versionId ||
      !message.pdfContext?.bindings.some(
        (binding) =>
          binding.sourceKind === 'upload-version' && binding.sourceVersionId === upload.versionId
      )
  )

const buildSessionHistoryReplayMedia = (
  messages: PersistedChatMessage[],
  projectId?: string,
  supportsImageInput?: boolean,
  referenceOnly = false,
  manifestBudget = Infinity
): { attachments: UploadedAttachment[]; images: AcpReplayMessageImage[] } => {
  const images: AcpReplayMessageImage[] = []
  let imageBytes = 0

  const readingPdfVersionIds = new Set(
    messages.flatMap(
      (message) =>
        message.pdfContext?.bindings
          .filter(({ sourceKind }) => sourceKind === 'upload-version')
          .map(({ sourceVersionId }) => sourceVersionId) ?? []
    )
  )
  const uploads = referenceOnly
    ? messages.flatMap(referenceUploads).filter((upload) => {
        const cost = estimateUploadManifestEntry(upload)
        if (cost > manifestBudget) return false
        manifestBudget -= cost
        return true
      })
    : messages
        .flatMap((message) => message.uploads ?? [])
        .filter((upload) => !upload.versionId || !readingPdfVersionIds.has(upload.versionId))
  // Task images can replay as exact file identities for a text-only model.
  const newestUploads = [...uploads].reverse()
  const imageUploads = newestUploads.filter((upload) =>
    imageAttachmentMimeType(upload.name, upload.mimeType)
  )
  const fileUploads = newestUploads.filter(
    (upload) =>
      (supportsImageInput === false && upload.taskInput) ||
      !imageAttachmentMimeType(upload.name, upload.mimeType)
  )
  const selected = new Set(
    (supportsImageInput === false ? fileUploads : [...imageUploads, ...fileUploads]).slice(
      0,
      MAX_COMPOSER_ATTACHMENTS
    )
  )
  const attachments = (
    referenceOnly ? uploads : uploads.filter((upload) => selected.has(upload))
  ).map((upload) =>
    referenceOnly && !upload.versionId && !upload.path
      ? { ...upload, path: '' }
      : toRuntimeUploadedAttachment(upload, projectId)
  )

  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex]
    if (supportsImageInput === false) continue
    for (let index = (message.images?.length ?? 0) - 1; index >= 0; index -= 1) {
      const image = message.images?.[index]
      if (
        image &&
        images.length < MAX_ACP_MESSAGE_IMAGES_PER_MESSAGE &&
        imageBytes + image.byteLength <= MAX_ACP_MESSAGE_IMAGE_BYTES_PER_MESSAGE
      ) {
        images.unshift({
          ...image,
          sourceMessageId: message.id,
          sourceImageId: image.id
        })
        imageBytes += image.byteLength
      }
    }
  }

  return { attachments, images }
}

// Every registered path uses a safe ASCII basename. Reserve space for its longest digest
// and the fallback basename, plus one byte per entry for the JSON comma.
const estimateUploadManifestEntry = (upload: PersistedUploadedAttachment): number => {
  const name = getUploadedAttachmentName(upload)
  const filenameBytes = Math.min(
    MAX_NOTEBOOK_INPUT_FILENAME_BYTES,
    Math.max(estimateHistoryTokens(upload.name), estimateHistoryTokens(name), 'upload'.length) +
      1 +
      NOTEBOOK_INPUT_DIGEST_LENGTH
  )
  const entry: UploadedFileManifestEntry = {
    name,
    notebookPath: `${NOTEBOOK_INPUTS_DIR}/${'x'.repeat(filenameBytes)}`
  }
  return 1 + estimateHistoryTokens(JSON.stringify(entry))
}

export const buildSessionHistoryReplay = (
  messages: PersistedChatMessage[],
  descriptor: HistoryReplayDescriptor,
  projectId?: string,
  supportsImageInput?: boolean
): SessionHistoryReplay | undefined => {
  const referenceOnly = usesUploadReferences(descriptor.target)
  // Reserve the larger mixed form when history includes uploads. Current entries are not
  // part of the history budget.
  const manifestOverhead = estimateHistoryTokens(
    `\n\n${formatUploadedFilesManifest({ history: [], current: [] })}`
  )
  const replay = buildHistoryReplay(
    messages.map((message) => ({
      ...message,
      hasReplayMedia: (message.images?.length ?? 0) > 0 || (message.uploads?.length ?? 0) > 0,
      replayMediaTokenCost: referenceOnly
        ? referenceUploads(message).reduce(
            (total, upload) => total + estimateUploadManifestEntry(upload),
            0
          )
        : 0
    })),
    descriptor,
    manifestOverhead
  )
  if (!replay) return undefined

  const selected = replay.selectedMessageIndexes.map((index) => messages[index]).filter(Boolean)
  const media = buildSessionHistoryReplayMedia(
    selected,
    projectId,
    supportsImageInput,
    referenceOnly,
    replay.budget - estimateHistoryTokens(replay.preamble) - manifestOverhead
  )
  return {
    historyPreamble: replay.preamble,
    historyAttachments: media.attachments,
    historyImages: media.images
  }
}

// Native resume retains the provider's original history, so its Notebook bindings must not
// follow the subset selected for a cold rebuild.
export const buildSessionHistoryAttachmentBindings = (
  messages: PersistedChatMessage[],
  projectId?: string
): UploadedAttachment[] =>
  buildSessionHistoryReplayMedia(
    messages.filter((message) => message.status !== 'error'),
    projectId,
    false,
    true
  ).attachments.filter((attachment) => attachment.versionId)
