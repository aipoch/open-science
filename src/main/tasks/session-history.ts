import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  createLinearConversationGraph,
  resolveMessageBranchPath
} from '../../shared/conversation-graph'
import { SESSION_HISTORY_PAGE_SIZE } from '../../shared/session-history'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { TaskRunnerError } from './task-runner-error'

export const sessionHistoryStorageId = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (id) =>
      id !== '.' && id !== '..' && !id.includes('/') && !id.includes('\\') && !id.includes('\0')
  )
const cursor = z.string().min(1).max(2048).optional()
const scope = { projectId: sessionHistoryStorageId, sessionId: sessionHistoryStorageId }
const branchesRequest = z.strictObject({
  ...scope,
  cursor,
  limit: z.number().int().min(1).max(100).default(20)
})
const historyRequest = z.strictObject({
  ...scope,
  branchId: z.string().min(1).max(512),
  beforeCursor: cursor,
  limit: z.number().int().min(1).max(200).default(SESSION_HISTORY_PAGE_SIZE)
})

const cursorScope = (serviceId: string, session: PersistedChatSession, ...key: string[]): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        serviceId,
        session.projectId,
        session.id,
        session.revision ?? 0,
        session.updatedAt,
        ...key
      ])
    )
    .digest('base64url')

const encodeCursor = (binding: string, index: number): string => `${binding}.${index}`

const decodeCursor = (
  value: string | undefined,
  binding: string,
  count: number,
  fallback: number
): number => {
  if (value === undefined) return fallback
  const [declaredBinding, offset, extra] = value.split('.')
  const index = Number(offset)
  if (
    declaredBinding !== binding ||
    extra !== undefined ||
    !Number.isSafeInteger(index) ||
    index <= 0 ||
    index >= count ||
    offset !== String(index)
  ) {
    throw new TaskRunnerError(
      'session_history_cursor_stale',
      'The Session history cursor is stale or belongs to a different scope. Read the first page again.'
    )
  }
  return index
}

const graphOf = (session: PersistedChatSession): ReturnType<typeof createLinearConversationGraph> =>
  session.conversationGraph ??
  createLinearConversationGraph({
    sessionId: session.id,
    messages: session.messages,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt
  })

export const requireSessionHistoryBranch = (
  session: PersistedChatSession,
  branchId: string
): {
  graph: ReturnType<typeof graphOf>
  branch: ReturnType<typeof graphOf>['branches'][number]
} => {
  const graph = graphOf(session)
  const branch = graph.branches.find(({ id }) => id === branchId)
  if (!branch)
    throw new TaskRunnerError('session_branch_not_found', 'Branch not found in this Session.')
  return { graph, branch }
}

export const listSessionBranches = async (
  load: (sessionId: string, projectId: string) => Promise<PersistedChatSession>,
  serviceId: string,
  input: unknown
): Promise<{
  projectId: string
  sessionId: string
  revision: number
  activeFrameId: string
  activeBranchId: string | undefined
  items: Array<{
    frameId: string
    branchId: string
    kind: ReturnType<typeof graphOf>['frames'][number]['kind'] | undefined
    active: boolean
  }>
  nextCursor?: string
}> => {
  const parsed = branchesRequest.safeParse(input)
  if (!parsed.success) throw new TaskRunnerError('invalid_request', 'Invalid Session branch query.')
  const { projectId, sessionId, cursor, limit } = parsed.data
  const session = await load(sessionId, projectId)
  const graph = graphOf(session)
  const revision = session.revision ?? 0
  const binding = cursorScope(serviceId, session, 'branches')
  const start = decodeCursor(cursor, binding, graph.branches.length, 0)
  const frames = new Map(graph.frames.map((frame) => [frame.id, frame]))
  const items = graph.branches.slice(start, start + limit).map((branch) => {
    const frame = frames.get(branch.agentFrameId)
    return {
      frameId: branch.agentFrameId,
      branchId: branch.id,
      kind: frame?.kind,
      active: frame?.activeBranchId === branch.id
    }
  })
  const next = start + items.length
  return {
    projectId,
    sessionId,
    revision,
    activeFrameId: graph.activeFrameId,
    activeBranchId: frames.get(graph.activeFrameId)?.activeBranchId,
    items,
    ...(next < graph.branches.length ? { nextCursor: encodeCursor(binding, next) } : {})
  }
}

const maxContentLength = 4096

export const listSessionHistory = async (
  load: (sessionId: string, projectId: string) => Promise<PersistedChatSession>,
  serviceId: string,
  input: unknown
): Promise<{
  projectId: string
  sessionId: string
  frameId: string
  branchId: string
  revision: number
  items: Array<
    Pick<
      PersistedChatSession['messages'][number],
      'id' | 'role' | 'status' | 'createdAt' | 'content'
    > & {
      truncated: boolean
    }
  >
  beforeCursor?: string
}> => {
  const parsed = historyRequest.safeParse(input)
  if (!parsed.success)
    throw new TaskRunnerError('invalid_request', 'Invalid Session history query.')
  const { projectId, sessionId, branchId, beforeCursor, limit } = parsed.data
  const session = await load(sessionId, projectId)
  const { graph, branch } = requireSessionHistoryBranch(session, branchId)
  const frameId = branch.agentFrameId
  const messages = resolveMessageBranchPath(graph, branchId)
  const binding = cursorScope(serviceId, session, 'history', frameId, branchId)
  const end = decodeCursor(beforeCursor, binding, messages.length, messages.length)
  const start = Math.max(0, end - limit)
  const items = messages.slice(start, end).map(({ id, role, content, status, createdAt }) => {
    const truncated = content.length > maxContentLength
    return {
      id,
      role,
      status,
      createdAt,
      content: truncated
        ? content.slice(0, maxContentLength).replace(/[\uD800-\uDBFF]$/u, '')
        : content,
      truncated
    }
  })
  return {
    projectId,
    sessionId,
    frameId,
    branchId,
    revision: session.revision ?? 0,
    items,
    ...(start > 0 ? { beforeCursor: encodeCursor(binding, start) } : {})
  }
}
