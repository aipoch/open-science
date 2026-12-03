import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  applySessionConversationCommands,
  type SessionConversationCommand
} from '../../shared/session-conversation-command'
import {
  materializeSessionConversationGraph,
  type PersistedChatSession,
  type SaveSessionOptions
} from '../../shared/session-persistence'
import { TaskRunnerError } from './task-runner-error'

const id = z.string().trim().min(1).max(512)

const switchRequest = z.strictObject({
  projectId: id,
  sessionId: id,
  frameId: id,
  branchId: id,
  previousBranchId: id,
  expectedRevision: z.number().int().nonnegative()
})

export type SwitchSessionBranchRequest = z.infer<typeof switchRequest>

export type SwitchSessionBranchResult = Readonly<{
  projectId: string
  sessionId: string
  frameId: string
  branchId: string
  previousBranchId: string
  revision: number
  changed: boolean
}>

type LoadSession = (sessionId: string, projectId: string) => Promise<PersistedChatSession>
type SaveSession = (
  session: PersistedChatSession,
  options: SaveSessionOptions
) => Promise<PersistedChatSession>

const sessionBusy = (session: PersistedChatSession, isBusy: boolean): boolean =>
  isBusy ||
  session.activeRun !== undefined ||
  (session.status !== 'idle' && session.status !== 'error')

const revisionConflict = (expected: number, actual: number): TaskRunnerError =>
  new TaskRunnerError(
    'session_revision_conflict',
    `Session revision conflict: expected ${expected}, actual ${actual}.`
  )

const projectResult = (
  request: SwitchSessionBranchRequest,
  revision: number,
  changed: boolean
): SwitchSessionBranchResult => ({
  projectId: request.projectId,
  sessionId: request.sessionId,
  frameId: request.frameId,
  branchId: request.branchId,
  previousBranchId: request.previousBranchId,
  revision,
  changed
})

export const switchSessionBranch = async (
  load: LoadSession,
  save: SaveSession,
  isBusy: (session: PersistedChatSession) => boolean,
  now: () => number,
  input: unknown
): Promise<SwitchSessionBranchResult> => {
  const parsed = switchRequest.safeParse(input)
  if (!parsed.success)
    throw new TaskRunnerError('invalid_request', 'Invalid Session branch switch.')
  const request = parsed.data
  const session = await load(request.sessionId, request.projectId)
  if (session.packageOrigin) {
    throw new TaskRunnerError('session_read_only', 'Imported Session history is read-only.')
  }
  const actualRevision = session.revision ?? 0
  if (actualRevision !== request.expectedRevision) {
    throw revisionConflict(request.expectedRevision, actualRevision)
  }
  if (sessionBusy(session, isBusy(session))) {
    throw new TaskRunnerError('session_busy', `Session has active work: ${session.id}`)
  }

  const materialized = materializeSessionConversationGraph(session)
  const graph = materialized.conversationGraph
  const frame = graph.frames.find(({ id }) => id === request.frameId)
  if (
    !frame ||
    graph.activeFrameId !== frame.id ||
    frame.kind !== 'root' ||
    frame.originBindingState !== 'root'
  ) {
    throw new TaskRunnerError(
      'invalid_request',
      'Session branch switching requires the active root Agent Frame.'
    )
  }
  const target = graph.branches.find(({ id }) => id === request.branchId)
  const previous = graph.branches.find(({ id }) => id === request.previousBranchId)
  if (
    !target ||
    !previous ||
    target.agentFrameId !== frame.id ||
    previous.agentFrameId !== frame.id
  ) {
    throw new TaskRunnerError(
      'invalid_request',
      'Selected Message Branch does not belong to the Frame.'
    )
  }
  if (frame.activeBranchId !== request.previousBranchId) {
    throw revisionConflict(request.expectedRevision, actualRevision)
  }
  if (target.id === previous.id) return projectResult(request, actualRevision, false)

  const conversationCommands: SessionConversationCommand[] = [
    {
      id: randomUUID(),
      kind: 'select-branch',
      branchId: target.id,
      previousBranchId: previous.id,
      timestamp: Math.max(session.updatedAt + 1, now())
    }
  ]
  // Older Sessions still use the submitted projection. Main-owned transcripts apply the command
  // to their own graph instead of trusting a whole-Session snapshot from the Task adapter.
  const next = applySessionConversationCommands(materialized, conversationCommands)
  let persisted: PersistedChatSession
  try {
    persisted = await save(next, { expectedRevision: actualRevision, conversationCommands })
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined
    if (code === 'session-revision-conflict' || code === 'session_revision_conflict') {
      throw revisionConflict(request.expectedRevision, actualRevision)
    }
    throw error
  }
  const savedGraph = materializeSessionConversationGraph(persisted).conversationGraph
  const savedRevision = persisted.revision ?? 0
  if (
    savedGraph.activeFrameId !== frame.id ||
    savedGraph.frames.find(({ id }) => id === frame.id)?.activeBranchId !== target.id ||
    savedRevision <= actualRevision
  ) {
    throw new TaskRunnerError(
      'session_revision_conflict',
      'The selected Session branch was not saved.'
    )
  }
  return projectResult(request, savedRevision, true)
}
