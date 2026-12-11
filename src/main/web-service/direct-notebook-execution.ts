import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import { readDurableJsonFile, writeDurableJsonFile } from '@aipoch/durable-files'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { AcpPermissionRequest } from '../../shared/acp-permission-contract'
import type {
  DirectNotebookExecutionStatus,
  NotebookBackgroundRunReceipt
} from '../../shared/notebook'
import type { NotebookLanguage } from '../../shared/notebook-language-contract'
import type {
  TaskPermissionInteraction,
  TaskPermissionResponse
} from '../../shared/task-interaction'
import { directNotebookExecutionScope } from '../notebook/direct-execution-approval'
import { TaskRunnerError } from '../tasks/task-runner-error'

export const directNotebookReviewPrefix = 'direct-notebook-permission:'
const maxEntries = 32
const decisionTimeoutMs = 10 * 60 * 1000

const log = createLogger('direct-notebook-execution')
const submissionFields = z.object({
  projectId: z.string().min(1).max(512),
  sessionId: z.string().min(1).max(512),
  branchId: z.string().min(1).max(512),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u)
})
const failedAdmission = submissionFields.extend({
  status: z.literal('failed'),
  code: z.enum(['notebook_review_declined', 'notebook_execution_admission_failed']),
  reasonCode: z.literal('notebook_runtime_selection_required').optional(),
  language: z.enum(['python', 'r']).optional()
})
const admissionRecord = z
  .discriminatedUnion('status', [
    submissionFields.extend({ status: z.literal('pending') }),
    failedAdmission
  ])
  .superRefine((record, context) => {
    if (
      record.status === 'failed' &&
      (record.reasonCode === 'notebook_runtime_selection_required') !==
        (record.language !== undefined)
    )
      context.addIssue({ code: 'custom', message: 'Notebook failure recovery is incomplete.' })
  })

type AdmissionRecord = z.infer<typeof admissionRecord>
type Scope = Omit<z.infer<typeof submissionFields>, 'fingerprint'>
type SessionBranch = Omit<Scope, 'requestId'>
type DirectInteraction = TaskPermissionInteraction & SessionBranch
type ReviewProjection = Pick<TaskPermissionInteraction, 'notebookReview' | 'request'>
type SubmissionResult = NotebookBackgroundRunReceipt | DirectNotebookExecutionStatus
type Submission = {
  scope: Scope
  fingerprint: string
  controller: AbortController
  initial: ReturnType<typeof Promise.withResolvers<SubmissionResult>>
  started: boolean
  reviewed: boolean
  declined?: boolean
  failure?: DirectNotebookExecutionStatus['code']
  failureReason?: 'notebook_runtime_selection_required'
  failureLanguage?: NotebookLanguage
  finished?: Promise<void>
}
type PendingReview = {
  entry: Submission
  interaction: DirectInteraction
  decide: (allow: boolean) => void
}

const runtimeSelectionLanguage = (error: Error): NotebookLanguage | undefined =>
  /^Several (python|r) environments are enabled\./u.exec(error.message)?.[1] as
    NotebookLanguage | undefined

const sameBranch = (left: SessionBranch, right: SessionBranch): boolean =>
  left.projectId === right.projectId &&
  left.sessionId === right.sessionId &&
  left.branchId === right.branchId

const status = (entry: Submission, review?: PendingReview): DirectNotebookExecutionStatus => ({
  requestId: entry.scope.requestId,
  status: entry.failure ? 'failed' : review ? 'waiting_for_user' : 'starting',
  ...(entry.failure ? { code: entry.failure } : {}),
  ...(entry.failureReason === 'notebook_runtime_selection_required'
    ? {
        reasonCode: entry.failureReason,
        next: {
          action: 'list_notebook_runtimes' as const,
          arguments: { language: entry.failureLanguage! }
        }
      }
    : {}),
  ...(review ? { interactionId: review.interaction.id } : {})
})

const storedStatus = (record: AdmissionRecord): DirectNotebookExecutionStatus =>
  record.status === 'failed'
    ? {
        requestId: record.requestId,
        status: 'failed',
        code: record.code,
        ...(record.reasonCode
          ? {
              reasonCode: record.reasonCode,
              next: {
                action: 'list_notebook_runtimes' as const,
                arguments: { language: record.language! }
              }
            }
          : {})
      }
    : { requestId: record.requestId, status: 'unconfirmed' }

export class DirectNotebookExecutions {
  private readonly entries = new Map<string, Submission>()
  // A code review can begin after the submission has returned the durable Run receipt.
  private readonly reviews = new Map<string, PendingReview>()
  private disposed = false
  private readonly directory?: string

  constructor(profile?: string) {
    if (profile)
      this.directory = join(profile, '.open-science-agent', 'direct-notebook-submissions')
  }

  private async read(requestId: string): Promise<AdmissionRecord | undefined> {
    if (!this.directory) return undefined
    const name = createHash('sha256').update(requestId).digest('hex') + '.json'
    try {
      const result = await readDurableJsonFile(
        join(this.directory, name),
        (contents) => {
          const record = admissionRecord.parse(JSON.parse(contents))
          if (record.requestId !== requestId) throw new Error('Notebook request ID does not match.')
          return record
        },
        {},
        { maxBytes: 16 * 1024 }
      )
      return result.status === 'found' ? result.value : undefined
    } catch (error) {
      log.error('Could not read Notebook admission record', {
        requestId,
        ...diagnosticErrorFields(error)
      })
      throw new TaskRunnerError(
        'submission_unavailable',
        'The Notebook admission record could not be read.'
      )
    }
  }

  private async write(record: AdmissionRecord): Promise<void> {
    if (!this.directory) return
    const { requestId } = record
    const name = createHash('sha256').update(requestId).digest('hex') + '.json'
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      await writeDurableJsonFile(join(this.directory, name), JSON.stringify(record))
    } catch (error) {
      log.error('Could not write Notebook admission record', {
        requestId,
        ...diagnosticErrorFields(error)
      })
      throw new TaskRunnerError(
        'submission_unavailable',
        'The Notebook admission record could not be written.'
      )
    }
  }

  hasPendingExecution(): boolean {
    return this.reviews.size > 0 || [...this.entries.values()].some((entry) => !entry.failure)
  }

  submit(
    scope: Scope,
    fingerprint: string,
    findRun: () => Promise<NotebookBackgroundRunReceipt | undefined>,
    execute: (signal: AbortSignal) => Promise<NotebookBackgroundRunReceipt>,
    assertActiveBranch: () => Promise<void>,
    projectReview: (request: AcpPermissionRequest) => ReviewProjection | undefined
  ): Promise<SubmissionResult> {
    if (this.disposed)
      throw new TaskRunnerError(
        'submission_unavailable',
        'The Notebook execution service is stopping.'
      )
    const id = scope.requestId
    const review = this.reviews.get(id)
    const live = review?.entry ?? this.entries.get(id)
    if (live) {
      if (live.fingerprint !== fingerprint || !sameBranch(live.scope, scope))
        throw new TaskRunnerError('submission_conflict', 'This Notebook request ID is in use.')
      return live.started ? Promise.resolve(status(live, review)) : live.initial.promise
    }
    if (this.entries.size >= maxEntries) {
      const settled = Array.from(this.entries).find(([, item]) => item.failure)
      if (!settled)
        throw new TaskRunnerError('session_busy', 'Too many Notebook executions await admission.')
      this.entries.delete(settled[0])
    }
    const entry: Submission = {
      scope,
      fingerprint,
      controller: new AbortController(),
      initial: Promise.withResolvers<SubmissionResult>(),
      started: false,
      reviewed: false
    }
    this.entries.set(id, entry)
    const claim = { ...scope, fingerprint, status: 'pending' } as const
    let recorded = false
    const work = async (): Promise<SubmissionResult> => {
      const saved = await this.read(id)
      if (saved) {
        if (saved.fingerprint !== fingerprint || !sameBranch(saved, scope))
          throw new TaskRunnerError('submission_conflict', 'This Notebook request ID is in use.')
        const recovered = storedStatus(saved)
        if (recovered.code === 'notebook_review_declined') return recovered
        return (await findRun()) ?? recovered
      }
      // Older Runs already protect their own submission. A legacy replay must pass the Run
      // owner's fingerprint check before it can claim any new durable admission state.
      if (this.directory && !(await findRun())) {
        await this.write(claim)
        recorded = true
      }
      entry.controller.signal.throwIfAborted()
      entry.started = true
      return this.execute(entry, execute, assertActiveBranch, projectReview)
    }
    entry.finished = work().then(
      (result) => {
        this.entries.delete(id)
        entry.initial.resolve(result)
      },
      async (error: unknown) => {
        if (!entry.started || (entry.controller.signal.aborted && !entry.declined)) {
          this.entries.delete(id)
          entry.initial.reject(error)
          return
        }
        const code = entry.declined
          ? 'notebook_review_declined'
          : 'notebook_execution_admission_failed'
        const failureLanguage = error instanceof Error ? runtimeSelectionLanguage(error) : undefined
        const failureReason =
          error instanceof Error && failureLanguage
            ? ('notebook_runtime_selection_required' as const)
            : undefined
        if (recorded) {
          try {
            await this.write({
              ...claim,
              status: 'failed',
              code,
              ...(failureReason
                ? {
                    reasonCode: failureReason,
                    language: failureLanguage
                  }
                : {})
            })
          } catch {
            // The original claim still prevents replay. Preserve the original execution error.
            this.entries.delete(id)
            entry.initial.reject(error)
            return
          }
        }
        if (entry.reviewed) {
          entry.failure = code
          if (failureReason) {
            entry.failureReason = failureReason
            entry.failureLanguage = failureLanguage
          }
          entry.initial.resolve(status(entry))
        } else {
          this.entries.delete(id)
          entry.initial.reject(error)
        }
      }
    )
    return entry.initial.promise
  }

  private execute(
    entry: Submission,
    execute: (signal: AbortSignal) => Promise<NotebookBackgroundRunReceipt>,
    assertActiveBranch: () => Promise<void>,
    projectReview: (request: AcpPermissionRequest) => ReviewProjection | undefined
  ): Promise<NotebookBackgroundRunReceipt> {
    const { scope } = entry
    return directNotebookExecutionScope.run(
      {
        branchId: scope.branchId,
        assertActiveBranch,
        approve: async (request) => {
          if (
            this.disposed ||
            request.projectId !== scope.projectId ||
            request.sessionId !== scope.sessionId ||
            request.signal?.aborted ||
            entry.controller.signal.aborted ||
            this.reviews.has(scope.requestId)
          )
            return false
          const requestId = randomUUID()
          const approve = `${requestId}:approve`
          const decline = `${requestId}:decline`
          const projected = projectReview({
            requestId,
            sessionId: scope.sessionId,
            appOwned: true,
            title: request.title,
            toolCallId: `app-approval:${requestId}`,
            rawInput: request.rawInput,
            options: [
              { optionId: approve, name: 'Approve', kind: 'allow_once', scope: 'once' },
              { optionId: decline, name: 'Decline', kind: 'reject_once' }
            ]
          })
          if (!projected) return false
          const signal = AbortSignal.any([
            entry.controller.signal,
            ...(request.signal ? [request.signal] : []),
            AbortSignal.timeout(decisionTimeoutMs)
          ])
          const decision = Promise.withResolvers<boolean>()
          const settle = (allow: boolean): void => {
            signal.removeEventListener('abort', expire)
            this.reviews.delete(scope.requestId)
            decision.resolve(allow)
          }
          const expire = (): void => settle(false)
          const { projectId, sessionId, branchId } = scope
          const review: PendingReview = {
            entry,
            interaction: {
              id: `${directNotebookReviewPrefix}${requestId}`,
              kind: 'permission',
              projectId,
              sessionId,
              branchId,
              revision: 0,
              state: 'pending',
              owner: 'user',
              actions: [approve, decline],
              responseCapability: 'respond_permission',
              ...projected
            },
            decide: settle
          }
          this.reviews.set(scope.requestId, review)
          entry.reviewed = true
          signal.addEventListener('abort', expire, { once: true })
          if (signal.aborted) expire()
          entry.initial.resolve(status(entry, this.reviews.get(scope.requestId)))
          return decision.promise
        }
      },
      () => Promise.resolve().then(() => execute(entry.controller.signal))
    )
  }

  async observe(scope: Scope): Promise<DirectNotebookExecutionStatus | undefined> {
    const review = this.reviews.get(scope.requestId)
    const live = review?.entry ?? this.entries.get(scope.requestId)
    const saved = live ? undefined : await this.read(scope.requestId)
    const owner = live?.scope ?? saved
    if (owner && !sameBranch(owner, scope))
      throw new TaskRunnerError('notebook_run_not_found', 'Notebook Run was not found.')
    if (live) {
      if (live.started) return status(live, review)
      const result = await live.initial.promise
      return 'requestId' in result ? result : undefined
    }
    return saved ? storedStatus(saved) : undefined
  }

  permissions(scope: SessionBranch): DirectInteraction[] {
    return Array.from(this.reviews.values()).flatMap(({ entry, interaction }) =>
      sameBranch(entry.scope, scope) ? [interaction] : []
    )
  }

  async respond(
    id: string,
    scope: SessionBranch,
    response: TaskPermissionResponse
  ): Promise<TaskPermissionInteraction> {
    const review = Array.from(this.reviews.values()).find(
      ({ entry, interaction }) => interaction.id === id && sameBranch(entry.scope, scope)
    )
    if (!review)
      throw new TaskRunnerError('interaction_not_found', 'Notebook review is no longer pending.')
    const { entry, interaction } = review
    if (
      response.source !== 'user_relay' ||
      response.expectedBranchId !== interaction.branchId ||
      response.expectedRevision !== interaction.revision ||
      response.expectedLanguage !== interaction.notebookReview?.language ||
      !interaction.actions.includes(response.optionId)
    )
      throw new TaskRunnerError(
        'interaction_revision_conflict',
        'Relay the user decision for this exact Notebook review.'
      )
    const allow = response.optionId === interaction.actions[0]
    const declinedBeforeRun = !allow && interaction.notebookReview?.kind === 'runtime'
    entry.declined = declinedBeforeRun
    review.decide(allow)
    if (declinedBeforeRun) {
      await entry.finished
      if (!entry.failure)
        throw new TaskRunnerError(
          'submission_unavailable',
          'The Notebook decline could not be saved.'
        )
    }
    return {
      ...interaction,
      state: 'responded',
      owner: 'service',
      actions: [],
      response: { source: response.source, optionId: response.optionId, status: 'released' }
    }
  }

  dispose(): void {
    this.disposed = true
    for (const entry of this.entries.values()) entry.controller.abort()
    this.entries.clear()
    for (const review of this.reviews.values()) review.decide(false)
  }
}
