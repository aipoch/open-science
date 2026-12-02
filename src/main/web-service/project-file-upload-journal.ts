import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import { createHash } from 'node:crypto'
import { chmod, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { readDurableJsonFile, writeDurableJsonFile } from '@aipoch/durable-files'
import type {
  ProjectFileUploadOperation,
  UploadProjectFileRequest,
  UploadProjectFileResult
} from '../../shared/project-files'
import { TaskRunnerError } from '../tasks/task-runner-error'

const log = createLogger('task-project-file-upload-journal')

const requestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u)
const resultSchema = z.object({
  requestId: requestIdSchema,
  operationId: requestIdSchema,
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  source: z.literal('upload'),
  sourceFileId: z.string().min(1),
  sourceVersionId: z.string().min(1),
  name: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  checksum: z.string().regex(/^[a-f0-9]{64}$/u),
  status: z.literal('completed')
})
const recordSchema = z.object({
  fingerprint: z.string(),
  requestId: requestIdSchema,
  operationId: z.string(),
  projectId: z.string(),
  sessionId: z.string(),
  status: z.enum(['pending', 'completed', 'failed', 'unconfirmed']),
  result: resultSchema.optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional()
})
type Record = ProjectFileUploadOperation & { fingerprint: string }

const prePublicationFailure = {
  code: 'project_file_upload_failed',
  message: 'The upload failed before publishing. Check the source file and writable Session.'
} as const

export class ProjectFileUploadJournal {
  private readonly active = new Map<
    string,
    { fingerprint: string; promise: Promise<UploadProjectFileResult> }
  >()
  private readonly directory: string

  constructor(root: string) {
    this.directory = join(root, '.open-science-agent', 'project-file-uploads')
  }

  private path(requestId: string): string {
    requestIdSchema.parse(requestId)
    return join(this.directory, `${requestId}.json`)
  }

  private async write(record: Record): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    await chmod(this.directory, 0o700)
    await writeDurableJsonFile(this.path(record.requestId), JSON.stringify(record))
    await chmod(this.path(record.requestId), 0o600)
  }

  private async read(requestId: string): Promise<Record | undefined> {
    const result = await readDurableJsonFile(this.path(requestId), (contents) => {
      const parsed = recordSchema.parse(JSON.parse(contents))
      if (
        parsed.status === 'completed' &&
        (!parsed.result ||
          parsed.result.requestId !== parsed.requestId ||
          parsed.result.projectId !== parsed.projectId ||
          parsed.result.sessionId !== parsed.sessionId)
      )
        throw new Error('Invalid completed upload receipt.')
      return parsed
    })
    return result.status === 'found' ? result.value : undefined
  }

  async get(requestId: string): Promise<ProjectFileUploadOperation | undefined> {
    const record = await this.read(requestId)
    if (!record) return undefined
    if (record.status === 'pending' && !this.active.has(requestId)) {
      record.status = 'unconfirmed'
      record.error = {
        code: 'upload_unconfirmed',
        message:
          'The service restarted during upload. Inspect the Project before starting a new request.'
      }
    }
    return {
      requestId: record.requestId,
      operationId: record.operationId,
      projectId: record.projectId,
      sessionId: record.sessionId,
      status: record.status,
      ...(record.result ? { result: record.result } : {}),
      ...(record.error ? { error: record.error } : {})
    }
  }

  submit(
    request: UploadProjectFileRequest,
    upload: (startPublication: () => void) => Promise<UploadProjectFileResult>
  ): Promise<UploadProjectFileResult> {
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          request.projectId,
          request.sessionId,
          request.sourcePath,
          request.fileName ?? null
        ])
      )
      .digest('hex')
    const pending = this.active.get(request.requestId)
    if (pending) {
      if (pending.fingerprint !== fingerprint)
        return Promise.reject(
          new TaskRunnerError(
            'request_id_conflict',
            'The upload requestId has different file details.'
          )
        )
      return pending.promise
    }
    if (this.active.size >= 16)
      return Promise.reject(
        new TaskRunnerError('submission_unavailable', 'Too many active file uploads.')
      )
    const operation = this.run(request, fingerprint, upload)
    this.active.set(request.requestId, { fingerprint, promise: operation })
    void operation.finally(() => this.active.delete(request.requestId)).catch(() => undefined)
    return operation
  }

  private async run(
    request: UploadProjectFileRequest,
    fingerprint: string,
    upload: (startPublication: () => void) => Promise<UploadProjectFileResult>
  ): Promise<UploadProjectFileResult> {
    const prior = await this.read(request.requestId)
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        throw new TaskRunnerError(
          'request_id_conflict',
          'The upload requestId has different file details.'
        )
      if (prior.status === 'completed' && prior.result) return prior.result
      if (prior.status === 'failed')
        throw new TaskRunnerError(prePublicationFailure.code, prePublicationFailure.message)
      throw new TaskRunnerError(
        'submission_unavailable',
        'The original upload is unconfirmed. Query it before starting a new request.'
      )
    }
    const record: Record = {
      fingerprint,
      requestId: request.requestId,
      operationId: request.requestId,
      projectId: request.projectId,
      sessionId: request.sessionId,
      status: 'pending'
    }
    await this.write(record)
    let publicationStarted = false
    try {
      const result = await upload(() => {
        publicationStarted = true
      })
      publicationStarted = true
      record.status = 'completed'
      record.result = result
      await this.write(record)
      return result
    } catch (error) {
      record.status = publicationStarted ? 'unconfirmed' : 'failed'
      delete record.result
      record.error = publicationStarted
        ? {
            code: 'upload_unconfirmed',
            message:
              'The upload did not return a confirmed result. Inspect the Project before starting a new request.'
          }
        : prePublicationFailure
      await this.write(record).catch((writeError: unknown) => {
        log.warn('Project file upload failure receipt could not be saved', {
          ...diagnosticErrorFields(writeError),
          requestId: request.requestId,
          status: record.status
        })
      })
      if (!publicationStarted)
        throw new TaskRunnerError(prePublicationFailure.code, prePublicationFailure.message)
      throw error
    }
  }
}
