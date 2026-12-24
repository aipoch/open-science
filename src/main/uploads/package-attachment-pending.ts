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
    uploads: Map<string, UploadedAttachment>
    previews: Map<string, () => Promise<void>>
  }
>()
export function forgetPackageAttachmentTransfer(transferId: string, attachmentId: string): void {
  if (transferId.startsWith('pkg-'))
    operations.get(transferId.slice(4, -37))?.uploads.delete(attachmentId)
}
export function beginPackageAttachmentTransfers(
  operationId: string,
  session?: SessionPackageRequest
): void {
  operations.set(operationId, { session, uploads: new Map(), previews: new Map() })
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
    pending.uploads.set(attachment.id, attachment)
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
export async function pendingPackageAttachment(
  operationId: string,
  id: string,
  previewSession?: SessionPackageRequest
): Promise<UploadedAttachment> {
  const operation = operations.get(operationId)
  if (
    previewSession &&
    (operation?.session?.projectId !== previewSession.projectId ||
      operation.session.sessionId !== previewSession.sessionId)
  )
    throw new Error('Unknown pending package attachment.')
  const attachment = operation?.uploads.get(id)
  if (!attachment) throw new Error('Unknown pending package attachment.')
  const info = await lstat(attachment.path)
  if (!info.isFile() || info.size !== attachment.size)
    throw new Error('Pending package attachment changed.')
  return attachment
}
// An archive may finish extraction after its row or the export was discarded.
export async function registerPendingPreviewCleanup(
  operationId: string,
  id: string,
  cleanup: () => Promise<void>
): Promise<void> {
  const operation = operations.get(operationId)
  if (operation?.uploads.has(id)) operation.previews.set(id, cleanup)
  else await cleanup()
}

export async function discardPackageAttachmentTransfers(
  operationId: string,
  ids?: string[]
): Promise<void> {
  const operation = operations.get(operationId)
  if (!operation) return
  const { uploads: pending, previews } = operation
  if (!ids) operations.delete(operationId)
  const removals = (ids ?? [...pending.keys()]).flatMap((id) => {
    const attachment = pending.get(id)
    pending.delete(id)
    const cleanup = previews.get(id)
    previews.delete(id)
    return [
      ...(attachment ? [rm(attachment.path, { force: true })] : []),
      ...(cleanup ? [cleanup()] : [])
    ]
  })
  const results = await Promise.allSettled(removals)
  for (const result of results) {
    if (result.status === 'rejected')
      createLogger('session-package').warn(
        'Pending attachment cleanup failed',
        errorLogFields(result.reason)
      )
  }
}
