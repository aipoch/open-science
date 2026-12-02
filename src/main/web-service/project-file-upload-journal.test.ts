import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { ProjectFileUploadJournal } from './project-file-upload-journal'
import type { UploadProjectFileResult } from '../../shared/project-files'

const request = {
  projectId: 'project-1',
  sessionId: 'session-1',
  sourcePath: '/tmp/input.csv',
  requestId: 'request-1'
}
const result: UploadProjectFileResult = {
  requestId: request.requestId,
  operationId: request.requestId,
  projectId: request.projectId,
  sessionId: request.sessionId,
  source: 'upload',
  sourceFileId: 'file-1',
  sourceVersionId: 'version-1',
  name: 'input.csv',
  sizeBytes: 10,
  checksum: 'a'.repeat(64),
  status: 'completed'
}

describe('ProjectFileUploadJournal', () => {
  it('observes pending work and preserves completion when status reads race it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'project-upload-journal-race-'))
    const journal = new ProjectFileUploadJournal(root)
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    let complete!: (value: UploadProjectFileResult) => void
    const uploading = journal.submit(request, () => {
      started()
      return new Promise<UploadProjectFileResult>((resolve) => {
        complete = resolve
      })
    })
    await ready
    expect(await journal.get(request.requestId)).toMatchObject({ status: 'pending' })
    const reads = Array.from({ length: 20 }, () => journal.get(request.requestId))
    complete(result)
    await Promise.all(reads)
    await uploading
    expect(await new ProjectFileUploadJournal(root).get(request.requestId)).toMatchObject({
      status: 'completed',
      result
    })
  })

  it('rejects a malformed completed receipt instead of reporting successful upload', async () => {
    const root = await mkdtemp(join(tmpdir(), 'project-upload-journal-corrupt-'))
    const journal = new ProjectFileUploadJournal(root)
    await journal.submit(request, async () => result)
    const path = join(root, '.open-science-agent', 'project-file-uploads', 'request-1.json')
    const record = JSON.parse(await readFile(path, 'utf8'))
    record.result = { status: 'completed' }
    await writeFile(path, JSON.stringify(record))
    await expect(new ProjectFileUploadJournal(root).get(request.requestId)).rejects.toThrow()
  })
  it('returns the committed exact version after restart without reading or uploading the source', async () => {
    const root = await mkdtemp(join(tmpdir(), 'project-upload-journal-'))
    const first = new ProjectFileUploadJournal(root)
    const upload = vi.fn(async () => result)
    expect(await first.submit(request, upload)).toEqual(result)
    const second = new ProjectFileUploadJournal(root)
    const repeatedUpload = vi.fn(async () => result)
    expect(await second.submit(request, repeatedUpload)).toEqual(result)
    expect(repeatedUpload).not.toHaveBeenCalled()
    expect(await second.get(request.requestId)).toMatchObject({
      status: 'completed',
      result: { sourceFileId: 'file-1', sourceVersionId: 'version-1' }
    })
  })

  it('marks interrupted pending records unconfirmed and refuses replay', async () => {
    const root = await mkdtemp(join(tmpdir(), 'project-upload-journal-pending-'))
    const first = new ProjectFileUploadJournal(root)
    await first.submit(request, async () => result)
    const path = join(root, '.open-science-agent', 'project-file-uploads', 'request-1.json')
    const record = JSON.parse(await readFile(path, 'utf8'))
    record.status = 'pending'
    delete record.result
    await writeFile(path, JSON.stringify(record))

    const second = new ProjectFileUploadJournal(root)
    expect(await second.get(request.requestId)).toMatchObject({ status: 'unconfirmed' })
    const upload = vi.fn(async () => result)
    await expect(second.submit(request, upload)).rejects.toMatchObject({
      code: 'submission_unavailable'
    })
    expect(upload).not.toHaveBeenCalled()
  })

  it('retains failed uncertain work and rejects changed inputs with the same request ID', async () => {
    const root = await mkdtemp(join(tmpdir(), 'project-upload-journal-failed-'))
    const journal = new ProjectFileUploadJournal(root)
    await expect(
      journal.submit(request, async (startPublication) => {
        startPublication()
        throw new Error('lost publication response')
      })
    ).rejects.toThrow('lost publication response')
    expect(await journal.get(request.requestId)).toMatchObject({ status: 'unconfirmed' })
    await expect(
      journal.submit({ ...request, sourcePath: '/tmp/other.csv' }, async () => result)
    ).rejects.toMatchObject({ code: 'request_id_conflict' })
  })

  it('persists a confirmed failure before publication and does not repeat it after restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'project-upload-journal-pre-publish-'))
    const journal = new ProjectFileUploadJournal(root)
    const failed = { code: 'project_file_upload_failed' }
    await expect(
      journal.submit(request, async () => {
        throw new Error('ENOENT: /private/path/input.csv')
      })
    ).rejects.toMatchObject(failed)

    const reopened = new ProjectFileUploadJournal(root)
    const receipt = await reopened.get(request.requestId)
    expect(receipt).toMatchObject({
      requestId: request.requestId,
      operationId: request.requestId,
      projectId: request.projectId,
      sessionId: request.sessionId,
      status: 'failed',
      error: failed
    })
    expect(JSON.stringify(receipt)).not.toContain('/private/path')
    const repeat = vi.fn(async () => result)
    await expect(reopened.submit(request, repeat)).rejects.toMatchObject(receipt!.error!)
    expect(repeat).not.toHaveBeenCalled()
  })
})
