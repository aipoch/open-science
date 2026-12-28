import { mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { uploadProjectFile, validateProjectUploadPath } from './project-file-upload'

// The fixture's structural return type tracks the upload repository port used below.
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const makeRepository = () => {
  const chunks: Buffer[] = []
  return {
    chunks,
    async beginTransfer(request: { transferId: string; name: string; size: number }) {
      chunks.length = 0
      return {
        transferId: request.transferId,
        name: request.name,
        receivedBytes: 0,
        totalBytes: request.size
      }
    },
    async appendTransfer(request: { chunk: Uint8Array; offset: number }) {
      chunks.push(Buffer.from(request.chunk))
      return {
        transferId: 'transfer-1',
        name: 'input.csv',
        receivedBytes: request.offset + request.chunk.byteLength,
        totalBytes: 0
      }
    },
    async finishTransfer() {
      return {
        id: 'upload-1',
        versionId: undefined,
        sessionId: '.pending',
        name: 'input.csv',
        originalName: 'input.csv',
        path: '/data/.pending/input.csv',
        size: Buffer.concat(chunks).byteLength
      }
    },
    async finalizePendingSessionUploads() {
      return [
        {
          id: 'upload-1',
          versionId: 'version-1',
          sessionId: 'session-1',
          name: 'input.csv',
          originalName: 'input.csv',
          path: '/data/project-1/session-1/input.csv',
          size: Buffer.concat(chunks).byteLength
        }
      ]
    },
    async abortTransfer() {
      return undefined
    },
    async deleteUpload() {
      return undefined
    }
  }
}

describe('uploadProjectFile', () => {
  it('rejects Windows network/device paths and parent traversal before file I/O', () => {
    for (const path of [
      '\\\\server\\share\\input.csv',
      '\\\\?\\C:\\input.csv',
      '\\\\.\\pipe\\secret',
      'C:\\data\\..\\input.csv'
    ]) {
      expect(() => validateProjectUploadPath(path, 'win32')).toThrow()
    }
    expect(() => validateProjectUploadPath('C:\\data\\input.csv', 'win32')).not.toThrow()
    expect(() => validateProjectUploadPath('/tmp/data/../input.csv', 'darwin')).toThrow()
  })
  it('streams a local file and publishes it to the requested writable Session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-project-upload-'))
    const sourcePath = join(root, 'input.csv')
    await writeFile(sourcePath, 'treatment,growth_cm\ncontrol,1\n')
    const repository = makeRepository()
    const mutations: string[] = []

    const result = await uploadProjectFile(
      {
        projectId: 'project-1',
        sessionId: 'session-1',
        sourcePath,
        requestId: 'upload-request-1'
      },
      {
        repository,
        withSessionMutation: async (projectId, sessionId, mutation) => {
          mutations.push(`${projectId}/${sessionId}`)
          return mutation()
        }
      }
    )

    expect(result).toMatchObject({
      requestId: 'upload-request-1',
      operationId: 'upload-request-1',
      projectId: 'project-1',
      sessionId: 'session-1',
      sourceFileId: 'upload-1',
      sourceVersionId: 'version-1',
      status: 'completed',
      sizeBytes: 30
    })
    expect(result.checksum).toMatch(/^[a-f0-9]{64}$/u)
    expect(mutations).toEqual(['project-1/session-1'])
    expect(Buffer.concat(repository.chunks).toString()).toContain('treatment,growth_cm')
  })

  it('rejects relative, sensitive, and symlink paths before opening the repository transfer', async () => {
    const repository = makeRepository()
    const dependencies = {
      repository,
      withSessionMutation: async <Result>(
        _projectId: string,
        _sessionId: string,
        mutation: () => Promise<Result>
      ) => mutation()
    }
    await expect(
      uploadProjectFile(
        {
          projectId: 'project-1',
          sessionId: 'session-1',
          sourcePath: 'input.csv',
          requestId: 'upload-request-2'
        },
        dependencies
      )
    ).rejects.toThrow('absolute local path')

    const root = await mkdtemp(join(tmpdir(), 'open-science-project-upload-sensitive-'))
    const sensitive = join(root, '.env')
    await writeFile(sensitive, 'SECRET=1\n')
    await expect(
      uploadProjectFile(
        {
          projectId: 'project-1',
          sessionId: 'session-1',
          sourcePath: sensitive,
          requestId: 'upload-request-3'
        },
        dependencies
      )
    ).rejects.toThrow('Sensitive credential paths')

    const target = join(root, 'target.csv')
    const link = join(root, 'link.csv')
    await writeFile(target, 'x\n')
    await symlink(target, link)
    await expect(
      uploadProjectFile(
        {
          projectId: 'project-1',
          sessionId: 'session-1',
          sourcePath: link,
          requestId: 'upload-request-4'
        },
        dependencies
      )
    ).rejects.toThrow('symbolic link')
  })

  it('retains the upload for recovery when publication has an uncertain failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-project-upload-failure-'))
    const sourcePath = join(root, 'input.csv')
    await writeFile(sourcePath, 'x\n')
    const repository = makeRepository()
    const startPublication = vi.fn()
    let deleted = false
    repository.finalizePendingSessionUploads = async () => {
      expect(startPublication).toHaveBeenCalledOnce()
      throw new Error('session mutation failed')
    }
    repository.deleteUpload = async () => {
      deleted = true
    }
    await expect(
      uploadProjectFile(
        {
          projectId: 'project-1',
          sessionId: 'session-1',
          sourcePath,
          requestId: 'upload-request-5'
        },
        {
          repository,
          startPublication,
          withSessionMutation: async (_projectId, _sessionId, mutation) => mutation()
        }
      )
    ).rejects.toThrow('session mutation failed')
    expect(deleted).toBe(false)
  })

  it('cleans unpublished staging when the Session mutation is rejected', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-project-upload-rejected-'))
    const sourcePath = join(root, 'input.csv')
    await writeFile(sourcePath, 'x\n')
    const repository = makeRepository()
    const startPublication = vi.fn()
    let deleted = false
    repository.deleteUpload = async () => {
      deleted = true
    }
    await expect(
      uploadProjectFile(
        { projectId: 'project-1', sessionId: 'session-1', sourcePath, requestId: 'rejected-1' },
        {
          repository,
          startPublication,
          withSessionMutation: async () => {
            throw new Error('Session is archived')
          }
        }
      )
    ).rejects.toThrow('Session is archived')
    expect(deleted).toBe(true)
    expect(startPublication).not.toHaveBeenCalled()
  })
})
