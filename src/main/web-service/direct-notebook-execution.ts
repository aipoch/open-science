import { randomUUID } from 'node:crypto'
import type { AcpPermissionRequest } from '../../shared/acp-permission-contract'
import type {
  DirectNotebookExecutionStatus,
  NotebookBackgroundRunReceipt
} from '../../shared/notebook'
import type {
  TaskPermissionInteraction,
  TaskPermissionResponse
} from '../../shared/task-interaction'
import { directNotebookExecutionScope } from '../notebook/direct-execution-approval'
import { TaskRunnerError } from '../tasks/task-runner'

export const directNotebookReviewPrefix = 'direct-notebook-permission:'
const maxEntries = 32
const decisionTimeoutMs = 10 * 60 * 1000

type SessionBranch = { projectId: string; sessionId: string; branchId: string }
type DirectInteraction = TaskPermissionInteraction & SessionBranch
type Scope = SessionBranch & { requestId: string }
type ReviewProjection = Pick<TaskPermissionInteraction, 'notebookReview' | 'request'>
type Submission = {
  scope: Scope
  fingerprint: string
  controller: AbortController
  initial: ReturnType<
    typeof Promise.withResolvers<NotebookBackgroundRunReceipt | DirectNotebookExecutionStatus>
  >
  reviewed: boolean
  declined?: boolean
  failure?: DirectNotebookExecutionStatus['code']
  review?: { interaction: DirectInteraction; decide: (allow: boolean) => void }
}
const key = ({ projectId, sessionId, requestId }: Scope): string =>
  JSON.stringify([projectId, sessionId, requestId])

const sameBranch = (left: SessionBranch, right: SessionBranch): boolean =>
  left.projectId === right.projectId &&
  left.sessionId === right.sessionId &&
  left.branchId === right.branchId

const status = (entry: Submission): DirectNotebookExecutionStatus => ({
  requestId: entry.scope.requestId,
  status: entry.failure ? 'failed' : entry.review ? 'waiting_for_user' : 'starting',
  ...(entry.failure ? { code: entry.failure } : {}),
  ...(entry.review ? { interactionId: entry.review.interaction.id } : {})
})

export class DirectNotebookExecutions {
  private readonly entries = new Map<string, Submission>()

  hasPendingExecution(): boolean {
    return [...this.entries.values()].some((entry) => !entry.failure)
  }

  submit(
    scope: Scope,
    fingerprint: string,
    execute: (signal: AbortSignal) => Promise<NotebookBackgroundRunReceipt>,
    assertActiveBranch: () => Promise<void>,
    projectReview: (request: AcpPermissionRequest) => ReviewProjection | undefined
  ): Promise<NotebookBackgroundRunReceipt | DirectNotebookExecutionStatus> {
    const id = key(scope)
    const existing = this.entries.get(id)
    if (existing) {
      if (existing.fingerprint !== fingerprint || !sameBranch(existing.scope, scope))
        throw new TaskRunnerError('submission_conflict', 'This Notebook request ID is in use.')
      return Promise.resolve(status(existing))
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
      initial: Promise.withResolvers<
        NotebookBackgroundRunReceipt | DirectNotebookExecutionStatus
      >(),
      reviewed: false
    }
    this.entries.set(id, entry)
    const work = directNotebookExecutionScope.run(
      {
        branchId: scope.branchId,
        assertActiveBranch,
        approveRuntime: async (request) => {
          if (
            request.projectId !== scope.projectId ||
            request.sessionId !== scope.sessionId ||
            request.signal?.aborted ||
            entry.controller.signal.aborted ||
            entry.review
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
            entry.review = undefined
            entry.declined = !allow
            decision.resolve(allow)
          }
          const expire = (): void => settle(false)
          const { projectId, sessionId, branchId } = scope
          entry.review = {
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
          entry.reviewed = true
          signal.addEventListener('abort', expire, { once: true })
          if (signal.aborted) expire()
          entry.initial.resolve(status(entry))
          return decision.promise
        }
      },
      () => Promise.resolve().then(() => execute(entry.controller.signal))
    )
    void work.then(
      (receipt) => {
        this.entries.delete(id)
        entry.initial.resolve(receipt)
      },
      (error: unknown) => {
        if (!entry.reviewed) {
          this.entries.delete(id)
          entry.initial.reject(error)
          return
        }
        entry.failure = entry.declined
          ? 'notebook_review_declined'
          : 'notebook_execution_admission_failed'
        entry.initial.resolve(status(entry))
      }
    )
    return entry.initial.promise
  }

  observe(scope: Scope): DirectNotebookExecutionStatus | undefined {
    const entry = this.entries.get(key(scope))
    return entry && sameBranch(entry.scope, scope) ? status(entry) : undefined
  }

  permissions(scope: SessionBranch): DirectInteraction[] {
    return Array.from(this.entries.values()).flatMap((entry) =>
      entry.review && sameBranch(entry.scope, scope) ? [entry.review.interaction] : []
    )
  }

  respond(
    id: string,
    scope: SessionBranch,
    response: TaskPermissionResponse
  ): TaskPermissionInteraction {
    const review = Array.from(this.entries.values()).find(
      (entry) => entry.review?.interaction.id === id && sameBranch(entry.scope, scope)
    )?.review
    if (!review)
      throw new TaskRunnerError('interaction_not_found', 'Notebook review is no longer pending.')
    const { interaction } = review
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
    review.decide(response.optionId === interaction.actions[0])
    return {
      ...interaction,
      state: 'responded',
      owner: 'service',
      actions: [],
      response: { source: response.source, optionId: response.optionId, status: 'released' }
    }
  }

  dispose(): void {
    for (const entry of this.entries.values()) entry.controller.abort()
    this.entries.clear()
  }
}
