import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { readProjectFile, MAX_PROJECT_FILE_READ_BYTES } from './project-files'

type FileLease = Awaited<ReturnType<Parameters<typeof readProjectFile>[0]['openVersion']>>

const lease = (bytes: Uint8Array, overrides: Record<string, unknown> = {}): FileLease => ({
  logicalFile: {
    source: 'upload' as const,
    id: 'file-1',
    projectId: 'project-1',
    sessionId: 'session-1',
    displayName: 'notes.txt',
    currentVersionId: 'version-2'
  },
  version: {
    id: 'version-2',
    fileId: 'file-1',
    versionNumber: 2,
    state: 'ready',
    managedVisibleAt: null,
    originKind: 'user_upload',
    basedOnVersionId: 'version-1',
    storageTag: null,
    storedFilename: null,
    writeOperationId: null,
    contentStorageKey: 'uploads/file-1/version-2',
    filename: 'notes.txt',
    originalFilename: 'notes.txt',
    contentType: 'text/plain',
    sizeBytes: BigInt(bytes.byteLength),
    checksum: 'a'.repeat(64),
    createdAt: new Date(1)
  },
  size: bytes.byteLength,
  readRange: async (begin: number, end: number) => bytes.slice(begin, end),
  verifyUnchanged: async () => undefined,
  close: async () => undefined,
  ...overrides
})

describe('readProjectFile', () => {
  it('reads an exact historical version as bounded UTF-8 text', async () => {
    const content = new TextEncoder().encode('old\ntext')
    const openVersion = async (): Promise<FileLease> => lease(content)

    await expect(
      readProjectFile(
        { openVersion },
        {
          projectId: 'project-1',
          source: 'upload',
          sourceFileId: 'file-1',
          sourceVersionId: 'version-2'
        }
      )
    ).resolves.toMatchObject({
      sourceVersionId: 'version-2',
      content: 'old\ntext',
      encoding: 'utf8',
      truncated: false,
      returnedBytes: 8
    })
  })

  it('reads the selected identity when two Project files share a name', async () => {
    const selectedContent = new TextEncoder().encode('second file')
    const selectedChecksum = createHash('sha256').update(selectedContent).digest('hex')
    const openVersion = async (
      request: { fileId: string },
      versionId: string
    ): Promise<FileLease> => {
      expect(request.fileId).toBe('file-2')
      expect(versionId).toBe('version-2')
      return lease(selectedContent, {
        logicalFile: {
          ...lease(selectedContent).logicalFile,
          id: 'file-2',
          displayName: 'notes.txt'
        },
        version: {
          ...lease(selectedContent).version,
          id: 'version-2',
          fileId: 'file-2',
          filename: 'notes.txt',
          originalFilename: 'notes.txt',
          checksum: selectedChecksum
        }
      })
    }

    await expect(
      readProjectFile(
        { openVersion },
        {
          projectId: 'project-1',
          source: 'upload',
          sourceFileId: 'file-2',
          sourceVersionId: 'version-2'
        }
      )
    ).resolves.toMatchObject({
      sourceFileId: 'file-2',
      sourceVersionId: 'version-2',
      name: 'notes.txt',
      checksum: selectedChecksum,
      content: 'second file'
    })
  })

  it('returns a continuation offset when the requested version exceeds the read budget', async () => {
    const content = new Uint8Array(MAX_PROJECT_FILE_READ_BYTES + 10)
    content.fill(65)
    const openVersion = async (): Promise<FileLease> =>
      lease(content, {
        version: {
          ...lease(content).version,
          contentType: 'application/octet-stream',
          checksum: 'b'.repeat(64)
        }
      })

    const result = await readProjectFile(
      { openVersion },
      {
        projectId: 'project-1',
        source: 'upload',
        sourceFileId: 'file-1',
        sourceVersionId: 'version-2'
      }
    )
    expect(result).toMatchObject({
      encoding: 'base64',
      returnedBytes: MAX_PROJECT_FILE_READ_BYTES,
      truncated: true,
      nextOffset: MAX_PROJECT_FILE_READ_BYTES
    })
  })

  it('rejects a caller supplied offset outside the exact version', async () => {
    const openVersion = async (): Promise<FileLease> => lease(new TextEncoder().encode('short'))
    await expect(
      readProjectFile(
        { openVersion },
        {
          projectId: 'project-1',
          source: 'upload',
          sourceFileId: 'file-1',
          sourceVersionId: 'version-2',
          offset: 99
        }
      )
    ).rejects.toMatchObject({ code: 'invalid_request' })
  })
})
