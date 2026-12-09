import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { basename, resolve } from 'node:path'

import { MAX_UPLOAD_CHUNK_BYTES, MAX_UPLOAD_FILE_BYTES } from '../../shared/uploads'
import { isSensitiveLocalPath, validateLocalPath } from '../../shared/local-fs'
import type { UploadProjectFileRequest, UploadProjectFileResult } from '../../shared/project-files'
import type { UploadRepository } from '../uploads/repository'
import type { UploadedAttachment } from '../../shared/uploads'

const log = createLogger('task-project-file-upload')

type ProjectFileUploadDependencies = {
  repository: Pick<
    UploadRepository,
    | 'beginTransfer'
    | 'appendTransfer'
    | 'finishTransfer'
    | 'abortTransfer'
    | 'deleteUpload'
    | 'finalizePendingSessionUploads'
  >
  startPublication?: () => void
  withSessionMutation: <Result>(
    projectId: string,
    sessionId: string,
    mutation: () => Promise<Result>
  ) => Promise<Result>
}

const requestIdPattern = /^[A-Za-z0-9_-]{1,128}$/u
const safeFileName = (value: string): boolean =>
  // eslint-disable-next-line no-control-regex
  value.length > 0 && value.length <= 255 && !/[\\/\u0000-\u001f]/u.test(value)
const sensitiveDirectories = new Set(['.ssh', '.aws', '.gnupg', '.codex', '.claude'])
const sensitivePath = (value: string): boolean =>
  isSensitiveLocalPath(value, process.platform) ||
  value.split(/[\\/]/u).some((part) => sensitiveDirectories.has(part.toLowerCase()))

export const validateProjectUploadPath = (value: string, platform: string): void => {
  if (validateLocalPath(value, platform) !== undefined)
    throw new Error('Upload sourcePath must be an absolute local path.')
  if (platform === 'win32' && /^[\\/]{2}/u.test(value))
    throw new Error('Upload sourcePath must be a local drive file, not a network or device path.')
  if (value.split(platform === 'win32' ? /[\\/]/u : /\//u).includes('..'))
    throw new Error('Upload sourcePath must not contain parent traversal.')
}

export const uploadProjectFile = async (
  request: UploadProjectFileRequest,
  dependencies: ProjectFileUploadDependencies
): Promise<UploadProjectFileResult> => {
  if (!requestIdPattern.test(request.requestId)) throw new Error('Invalid upload request ID.')
  validateProjectUploadPath(request.sourcePath, process.platform)
  if (sensitivePath(request.sourcePath))
    throw new Error('Sensitive credential paths cannot be uploaded.')

  const requestedPath = resolve(request.sourcePath)
  const requestedStat = await lstat(requestedPath)
  if (requestedStat.isSymbolicLink())
    throw new Error('Upload sourcePath must not be a symbolic link.')
  const canonicalPath = await realpath(requestedPath)
  if (sensitivePath(canonicalPath))
    throw new Error('Sensitive credential paths cannot be uploaded.')
  const source = await open(
    canonicalPath,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)
  )
  const transferId = randomUUID()
  let attachment: UploadedAttachment | undefined
  let publicationStarted = false
  try {
    const sourceStat = await source.stat()
    const currentPath = await realpath(requestedPath)
    if (
      currentPath !== canonicalPath ||
      sourceStat.dev !== requestedStat.dev ||
      sourceStat.ino !== requestedStat.ino
    ) {
      throw new Error('Upload source changed before it could be opened.')
    }
    if (!sourceStat.isFile()) {
      throw new Error('Upload sourcePath must identify a regular file.')
    }
    if (sourceStat.size > MAX_UPLOAD_FILE_BYTES) {
      throw new Error(`Upload exceeds the ${MAX_UPLOAD_FILE_BYTES}-byte per-file limit.`)
    }

    const name = request.fileName?.trim() || basename(canonicalPath)
    if (!safeFileName(name)) {
      throw new Error('Upload fileName is invalid.')
    }
    // The request ID is also the operation identity. This keeps retries from creating a second
    // published version when the caller loses the response after the commit.
    const operationId = request.requestId
    const size = sourceStat.size
    const hasher = createHash('sha256')
    await dependencies.repository.beginTransfer({
      transferId,
      name,
      size
    })
    let offset = 0
    for await (const chunk of source.createReadStream({
      autoClose: false,
      highWaterMark: MAX_UPLOAD_CHUNK_BYTES
    })) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      hasher.update(bytes)
      await dependencies.repository.appendTransfer({ transferId, offset, chunk: bytes })
      offset += bytes.byteLength
    }
    const afterRead = await source.stat()
    if (
      offset !== size ||
      afterRead.size !== sourceStat.size ||
      afterRead.mtimeMs !== sourceStat.mtimeMs
    )
      throw new Error('Upload source changed while it was being read.')
    attachment = await dependencies.repository.finishTransfer({ transferId })
    const [published] = await dependencies.withSessionMutation(
      request.projectId,
      request.sessionId,
      () => {
        publicationStarted = true
        dependencies.startPublication?.()
        return dependencies.repository.finalizePendingSessionUploads(
          request.sessionId,
          [attachment!],
          request.projectId
        )
      }
    )
    if (!published?.versionId) throw new Error('Upload finished without a published file version.')
    // Publication owns the bytes from here. A later receipt error must never delete that version.
    attachment = undefined
    return {
      requestId: request.requestId,
      operationId,
      projectId: request.projectId,
      sessionId: request.sessionId,
      source: 'upload',
      sourceFileId: published.id,
      sourceVersionId: published.versionId,
      name: published.originalName || published.name,
      sizeBytes: published.size,
      checksum: hasher.digest('hex'),
      status: 'completed'
    }
  } catch (error) {
    await dependencies.repository.abortTransfer({ transferId }).catch((cleanupError: unknown) => {
      log.warn('Project file transfer cleanup failed', {
        ...diagnosticErrorFields(cleanupError),
        requestId: request.requestId
      })
    })
    if (attachment && !publicationStarted)
      await dependencies.repository
        .deleteUpload({ path: attachment.path })
        .catch((cleanupError: unknown) => {
          log.warn('Project file staging cleanup failed', {
            ...diagnosticErrorFields(cleanupError),
            requestId: request.requestId
          })
        })
    throw error
  } finally {
    await source.close()
  }
}

export type { ProjectFileUploadDependencies }
