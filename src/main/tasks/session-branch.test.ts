import { expect, it, vi } from 'vitest'
import {
  createLinearConversationGraph,
  forkEditedConversationMessage
} from '../../shared/conversation-graph'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { switchSessionBranch, type SwitchSessionBranchRequest } from './session-branch'

const scope = { projectId: 'project', sessionId: 'session' }

const createSession = (): PersistedChatSession => {
  const session: PersistedChatSession = {
    id: scope.sessionId,
    projectId: scope.projectId,
    title: 'Branch switch',
    cwd: '/tmp/project',
    status: 'idle',
    createdAt: 1,
    updatedAt: 10,
    messages: [
      {
        id: 'prompt',
        role: 'user',
        content: 'Original question',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'answer',
        role: 'agent',
        content: 'Original answer',
        status: 'complete',
        eventIds: [],
        createdAt: 2,
        updatedAt: 2
      },
      {
        id: 'followup',
        role: 'user',
        content: 'Follow-up question',
        status: 'complete',
        eventIds: [],
        createdAt: 3,
        updatedAt: 3
      }
    ]
  }
  const graph = createLinearConversationGraph({
    sessionId: session.id,
    messages: session.messages,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt
  })
  const originalBranchId = graph.branches[0].id
  const alternate = forkEditedConversationMessage(graph, 'followup', 'alternate', 20)
  alternate.frames[0].activeBranchId = originalBranchId
  return { ...session, conversationGraph: alternate, revision: 3 }
}

const requestFor = (
  session: PersistedChatSession,
  branchId: string,
  overrides: Partial<SwitchSessionBranchRequest> = {}
): SwitchSessionBranchRequest => ({
  ...scope,
  frameId: session.conversationGraph!.rootFrameId,
  branchId,
  previousBranchId: session.conversationGraph!.branches[0].id,
  expectedRevision: session.revision ?? 0,
  ...overrides
})

it('switches an idle writable Session and projects the selected branch', async () => {
  const session = createSession()
  const alternate = session.conversationGraph!.branches.find(({ id }) => id === 'alternate')!
  const saved: PersistedChatSession[] = []
  const result = await switchSessionBranch(
    async () => session,
    async (next, options) => {
      saved.push(next)
      expect(options).toMatchObject({
        expectedRevision: 3,
        conversationCommands: [{ kind: 'select-branch', branchId: 'alternate' }]
      })
      return { ...next, revision: 4 }
    },
    () => false,
    () => 100,
    requestFor(session, alternate.id)
  )

  expect(result).toMatchObject({
    projectId: scope.projectId,
    sessionId: scope.sessionId,
    frameId: session.conversationGraph!.rootFrameId,
    branchId: 'alternate',
    previousBranchId: session.conversationGraph!.branches[0].id,
    revision: 4
  })
  expect(saved).toHaveLength(1)
  expect(saved[0].conversationGraph?.frames[0].activeBranchId).toBe('alternate')
  expect(saved[0].messages.map(({ id }) => id)).toEqual(['prompt', 'answer'])
  expect(saved[0].branchContextResetRequired).toBe(true)
  expect(saved[0].filesRevision).toBe(1)
  expect(saved[0].updatedAt).toBe(100)
})

it('reports a conflict if the saved Session still has the previous active branch', async () => {
  const session = createSession()
  await expect(
    switchSessionBranch(
      async () => session,
      async () => ({ ...session, revision: 4 }),
      () => false,
      () => 100,
      requestFor(session, 'alternate')
    )
  ).rejects.toMatchObject({ code: 'session_revision_conflict' })
})

it.each([
  [
    'read-only',
    {
      packageOrigin: {
        importId: 'package',
        sourceProjectId: 'source-project',
        sourceSessionId: 'source-session',
        importedAt: 0,
        manifestChecksum: '0'.repeat(64)
      }
    },
    undefined,
    'session_read_only'
  ],
  ['running', { status: 'running' }, undefined, 'session_busy'],
  ['busy', {}, true, 'session_busy'],
  ['stale revision', {}, undefined, 'session_revision_conflict'],
  ['changed selection', {}, undefined, 'session_revision_conflict'],
  ['wrong frame', {}, undefined, 'invalid_request']
] as const)('rejects a %s branch switch without saving', async (_name, patch, busy, code) => {
  const session = createSession()
  const alternate = session.conversationGraph!.branches.find(({ id }) => id === 'alternate')!
  const save = vi.fn()
  const request = requestFor(session, alternate.id, {
    ...(code === 'session_revision_conflict' && _name === 'stale revision'
      ? { expectedRevision: 2 }
      : {}),
    ...(code === 'session_revision_conflict' && _name === 'changed selection'
      ? { previousBranchId: alternate.id }
      : {}),
    ...(code === 'invalid_request' ? { frameId: 'unknown-frame' } : {})
  })
  await expect(
    switchSessionBranch(
      async () => ({ ...session, ...patch }),
      save,
      () => busy === true,
      () => 100,
      request
    )
  ).rejects.toMatchObject({ code })
  expect(save).not.toHaveBeenCalled()
})
