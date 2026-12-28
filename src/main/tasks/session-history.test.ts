import { expect, it } from 'vitest'
import { createLinearConversationGraph } from '../../shared/conversation-graph'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { listSessionBranches, listSessionHistory } from './session-history'

const scope = { projectId: 'project', sessionId: 'session' }
const session: PersistedChatSession = {
  id: scope.sessionId,
  projectId: scope.projectId,
  title: 'Research history',
  cwd: '',
  status: 'idle',
  createdAt: 0,
  updatedAt: 204,
  messages: Array.from({ length: 205 }, (_, index) => ({
    id: `message-${index}`,
    role: 'user',
    content: `Evidence ${index}`,
    status: 'complete',
    eventIds: [],
    createdAt: index,
    updatedAt: index
  }))
}
const historyScope = { ...scope, branchId: 'message-branch-session' }

it('defaults to the latest 80 messages and accepts at most 200', async () => {
  const load = async (): Promise<PersistedChatSession> => session
  const recent = await listSessionHistory(load, 'profile', historyScope)
  expect(recent.items).toHaveLength(80)
  expect(recent.items[0]).toMatchObject({ id: 'message-125' })
  expect(recent.items.at(-1)).toMatchObject({ id: 'message-204' })

  const earlier = await listSessionHistory(load, 'profile', {
    ...historyScope,
    beforeCursor: recent.beforeCursor,
    limit: 200
  })
  expect(earlier.items).toHaveLength(125)
  expect(earlier.items[0]).toMatchObject({ id: 'message-0' })
  expect(earlier.items.at(-1)).toMatchObject({ id: 'message-124' })
  expect(earlier.beforeCursor).toBeUndefined()
  await expect(
    listSessionHistory(load, 'profile', { ...historyScope, limit: 201 })
  ).rejects.toMatchObject({
    code: 'invalid_request'
  })
  await expect(
    listSessionHistory(load, 'other-profile', {
      ...historyScope,
      beforeCursor: recent.beforeCursor
    })
  ).rejects.toMatchObject({ code: 'session_history_cursor_stale' })
})

it('defaults to 20 branches and accepts at most 100', async () => {
  const graph = createLinearConversationGraph({
    sessionId: session.id,
    messages: session.messages,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt
  })
  const main = graph.branches[0]
  graph.branches.push(
    ...Array.from({ length: 100 }, (_, index) => ({ ...main, id: `alternate-${index}` }))
  )
  const load = async (): Promise<PersistedChatSession> => ({ ...session, conversationGraph: graph })
  const first = await listSessionBranches(load, 'profile', scope)
  expect(first.items).toHaveLength(20)
  expect(first.items[0]).toMatchObject({ branchId: main.id, active: true })
  expect(first.items.at(-1)).toMatchObject({ branchId: 'alternate-18', active: false })
  const next = await listSessionBranches(load, 'profile', {
    ...scope,
    cursor: first.nextCursor,
    limit: 100
  })
  expect(next.items).toHaveLength(81)
  expect(next.items[0]).toMatchObject({ branchId: 'alternate-19' })
  expect(next.nextCursor).toBeUndefined()
  await expect(
    listSessionBranches(load, 'profile', { ...scope, limit: 101 })
  ).rejects.toMatchObject({
    code: 'invalid_request'
  })
})
