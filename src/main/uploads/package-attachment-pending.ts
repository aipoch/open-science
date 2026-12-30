import { digestFileWithinBudget } from '../bounded-file-io'
import { MAX_UPLOAD_FILE_BYTES } from '../../shared/uploads'
import { lstat, rm } from 'node:fs/promises'
import type { SessionPackageRequest } from '../../shared/session-package'
import type { UploadedAttachment } from '../../shared/uploads'
import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'

// Only transfers opened for a live export can be adopted by that operation. The renderer
// references the host-issued upload ID. It cannot supply a filesystem path or choose a chat draft.
const operations = new Map<
  string,
  {
    session?: SessionPackageRequest
    uploads: Map<
      string,
      { attachment: UploadedAttachment; lifetime: AbortController; cleanup?: () => Promise<void> }
    >
  }
>()
export async function forgetPackageAttachmentTransfer(
  transferId: string,
  attachmentId: string
): Promise<void> {
  if (!transferId.startsWith('pkg-')) return
  // The upload repository deletes the original file on transfer failure.
  await releaseTransfers(transferId.slice(4, -37), [attachmentId], 'forget')
}
export function beginPackageAttachmentTransfers(
  operationId: string,
  session?: SessionPackageRequest
): void {
  operations.set(operationId, { session, uploads: new Map() })
}
export async function recordPackageAttachmentTransfer(
  transferId: string,
  attachment: UploadedAttachment
): Promise<UploadedAttachment> {
  if (!transferId.startsWith('pkg-')) return attachment
  const operationId = transferId.slice(4, -37)
  const pending = operations.get(operationId)
  if (!pending) {
    await rm(attachment.path, { force: true }).catch((error) => {
      createLogger('session-package').warn(
        'Pending attachment cleanup failed',
        errorLogFields(error)
      )
    })
    throw new Error('Package attachment operation has ended.')
  }
  try {
    const { checksum } = await digestFileWithinBudget(attachment.path, MAX_UPLOAD_FILE_BYTES)
    if (operations.get(operationId) !== pending)
      throw new Error('Package attachment operation has ended.')
    attachment = { ...attachment, checksum }
    pending.uploads.set(attachment.id, { attachment, lifetime: new AbortController() })
  } catch (error) {
    await rm(attachment.path, { force: true }).catch((cleanupError) => {
      createLogger('session-package').warn(
        'Pending attachment cleanup failed',
        errorLogFields(cleanupError)
      )
    })
    throw error
  }
  return attachment
}
export function pendingPreviewMetadata(
  operationId: string,
  id: string
): { sha256: string; mimeType?: string } | undefined {
  const file = operations.get(operationId)?.uploads.get(id)?.attachment
  if (!file?.checksum) return undefined
  return { sha256: file.checksum, mimeType: file.mimeType }
}

export async function pendingPackageAttachment(
  operationId: string,
  id: string,
  previewSession?: SessionPackageRequest
): Promise<UploadedAttachment & { signal: AbortSignal }> {
  const operation = operations.get(operationId)
  if (
    previewSession &&
    (operation?.session?.projectId !== previewSession.projectId ||
      operation.session.sessionId !== previewSession.sessionId)
  )
    throw new Error('Unknown pending package attachment.')
  const transfer = operation?.uploads.get(id)
  if (!transfer) throw new Error('Unknown pending package attachment.')
  const { attachment, lifetime } = transfer
  const info = await lstat(attachment.path)
  if (!info.isFile() || info.size !== attachment.size)
    throw new Error('Pending package attachment changed.')
  lifetime.signal.throwIfAborted()
  return { ...attachment, signal: lifetime.signal }
}
// An archive may finish extraction after its row or the export was discarded.
export async function registerPendingPreviewCleanup(
  operationId: string,
  id: string,
  cleanup: () => Promise<void>
): Promise<void> {
  const transfer = operations.get(operationId)?.uploads.get(id)
  if (transfer) transfer.cleanup = cleanup
  else await cleanup()
}

export function discardPackageAttachmentTransfers(
  operationId: string,
  ids?: string[]
): Promise<void> {
  return releaseTransfers(operationId, ids, 'discard')
}

async function releaseTransfers(
  operationId: string,
  ids: string[] | undefined,
  mode: 'forget' | 'discard'
): Promise<void> {
  const operation = operations.get(operationId)
  if (!operation) return
  const { uploads } = operation
  if (!ids) operations.delete(operationId)
  const removals: Promise<void>[] = []
  for (const id of ids ?? uploads.keys()) {
    const transfer = uploads.get(id)
    if (!transfer) continue
    uploads.delete(id)
    transfer.lifetime.abort()
    if (mode === 'discard') removals.push(rm(transfer.attachment.path, { force: true }))
    if (transfer.cleanup) removals.push(transfer.cleanup())
  }
  const results = await Promise.allSettled(removals)
  for (const result of results) {
    if (result.status === 'rejected')
      createLogger('session-package').warn(
        'Pending attachment cleanup failed',
        errorLogFields(result.reason)
      )
  }
}
