import type { ReadProjectFileRequest, ReadProjectFileResult } from '../../shared/project-files'
import type { ManagedFileReadLease } from '../managed-file-versions/read-port'
import type { ManagedFileVersionService } from '../managed-file-versions/service'

export const MAX_PROJECT_FILE_READ_BYTES = 512 * 1024
const DEFAULT_PROJECT_FILE_READ_BYTES = MAX_PROJECT_FILE_READ_BYTES

type VersionReader = {
  openVersion(
    request: Parameters<ManagedFileVersionService['openVersion']>[0],
    versionId: string
  ): Promise<
    Pick<
      ManagedFileReadLease,
      'logicalFile' | 'version' | 'size' | 'readRange' | 'verifyUnchanged' | 'close'
    >
  >
}
type ProjectFileLease = Awaited<ReturnType<VersionReader['openVersion']>>

const invalidRequest = (message: string): Error & { code: 'invalid_request' } =>
  Object.assign(new Error(message), { code: 'invalid_request' as const })

const readLease = async (
  lease: ProjectFileLease,
  request: ReadProjectFileRequest,
  offset: number,
  limit: number
): Promise<ReadProjectFileResult> => {
  const end = Math.min(lease.size, offset + limit)
  const bytes = end === offset ? new Uint8Array() : await lease.readRange(offset, end)
  await lease.verifyUnchanged()
  const contentType = lease.version.contentType ?? undefined
  const isText = contentType
    ? contentType.startsWith('text/') || contentType.includes('json') || contentType.includes('xml')
    : /\.(?:md|markdown|txt|json|csv|tsv|ya?ml|xml|html?|py|r|sql)$/iu.test(lease.version.filename)
  let encoding: ReadProjectFileResult['encoding'] = 'base64'
  let content = Buffer.from(bytes).toString('base64')
  if (isText) {
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      encoding = 'utf8'
    } catch {
      // Keep invalid or binary bytes in the bounded base64 representation.
    }
  }
  const truncated = end < lease.size
  return {
    projectId: request.projectId,
    source: request.source,
    sourceFileId: request.sourceFileId,
    sourceVersionId: request.sourceVersionId,
    name: lease.version.filename,
    ...(contentType ? { mimeType: contentType } : {}),
    sizeBytes: lease.size,
    checksum: lease.version.checksum,
    offset,
    returnedBytes: bytes.byteLength,
    truncated,
    ...(truncated ? { nextOffset: end } : {}),
    encoding,
    content
  }
}

export const readProjectFile = async (
  reader: VersionReader,
  request: ReadProjectFileRequest
): Promise<ReadProjectFileResult> => {
  if (!request.projectId.trim() || !request.sourceFileId.trim() || !request.sourceVersionId.trim())
    throw invalidRequest('Project file identity is required.')
  if (request.source !== 'artifact' && request.source !== 'upload')
    throw invalidRequest('Project file source is invalid.')
  const offset = request.offset ?? 0
  const limit = request.limit ?? DEFAULT_PROJECT_FILE_READ_BYTES
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw invalidRequest('Project file offset must be a non-negative integer.')
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PROJECT_FILE_READ_BYTES)
    throw invalidRequest(`Project file limit must be between 1 and ${MAX_PROJECT_FILE_READ_BYTES}.`)

  let lease: ProjectFileLease | undefined
  try {
    lease = await reader.openVersion(
      {
        source: request.source,
        projectId: request.projectId,
        fileId: request.sourceFileId
      },
      request.sourceVersionId
    )
    if (offset >= lease.size) {
      if (offset === lease.size) {
        return await readLease(lease, request, offset, limit)
      }
      throw invalidRequest('Project file offset is outside the selected version.')
    }
    return await readLease(lease, request, offset, limit)
  } catch (error) {
    if ((error as { code?: unknown }).code === 'INVALID_REQUEST') {
      throw invalidRequest((error as Error).message)
    }
    throw error
  } finally {
    await lease?.close().catch(() => undefined)
  }
}
