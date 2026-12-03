import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, expect, it } from 'vitest'
import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
import {
  createLinearConversationGraph,
  forkEditedConversationMessage,
  synchronizeActiveConversationMessages
} from '../../shared/conversation-graph'
import {
  createSessionFile,
  type LoadSessionRequest,
  type PersistedChatSession
} from '../../shared/session-persistence'
import { ApplicationEventHub } from '../application-events'
import { SessionRepository } from '../session-persistence/repository'
import { initDataRoot } from '../storage-root'
import { startWebHttpServer } from './http-server'
import { HeadlessTaskApi } from './task-api'

type CliJsonResult = ReturnType<JSON['parse']>

const exec = promisify(execFile)
const cli = resolve('packages/open-science/cli.mjs')
const resetOwnership = configureTestRuntimeMetadata()
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  await resetOwnership()
  initDataRoot(undefined)
  for (const close of cleanup.splice(0).reverse()) await close()
})

const scope = { projectId: 'project', sessionId: 'legacy' }
const legacy: PersistedChatSession = {
  id: scope.sessionId,
  projectId: scope.projectId,
  title: 'Legacy research',
  cwd: '/private-workspace',
  status: 'idle',
  revision: 7,
  createdAt: 1,
  updatedAt: 3,
  messages: ['Read the evidence', 'Initial finding', 'Latest finding'].map((content, index) => ({
    id: `message-${index}`,
    role: index === 0 ? 'user' : 'agent',
    status: 'complete',
    content,
    eventIds: [],
    createdAt: index + 1,
    updatedAt: index + 1
  }))
}

const startHistoryFixture = async (
  session: PersistedChatSession
): Promise<{
  repository: SessionRepository
  connect: (group: 'core' | 'research' | 'literature') => Promise<Client>
  callCli: (name: string, args: object) => Promise<CliJsonResult>
}> => {
  const root = await mkdtemp(join(tmpdir(), 'osci-session-history-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  initDataRoot(root)
  const repository = new SessionRepository(root)
  const directory = join(root, 'sessions', session.projectId)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, `${session.id}.json`), JSON.stringify(createSessionFile(session)))
  const localWeb = {
    commandNames: () => ['sessions:load-one', 'sessions:save-session'],
    invoke: async (name: string, { args }: { args: readonly unknown[] }) => {
      if (name === 'sessions:save-session') {
        const [candidate, options] = args as [PersistedChatSession, { expectedRevision?: number }?]
        return repository.saveSession(candidate, options?.expectedRevision)
      }
      if (name !== 'sessions:load-one') throw new Error(`Unexpected Task command ${name}`)
      const { projectId, sessionId } = args[0] as LoadSessionRequest
      const owner = projectId ?? (await repository.locateSession(sessionId))?.projectId
      return owner ? repository.loadSession(owner, sessionId) : undefined
    }
  }
  const token = 'history-fixture-token'
  const server = await startWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token,
    staticRoot: root,
    applicationCommands: {
      localWeb,
      remoteWeb: { ...localWeb, rejectedCommandNames: () => [] }
    },
    applicationEvents: new ApplicationEventHub(),
    tasks: new HeadlessTaskApi({ commands: localWeb, agent: {} as never }),
    bootstrap: {
      appName: 'Open-Science',
      appVersion: 'test',
      configRoot: root,
      platform: process.platform,
      versions: { electron: 'test', chrome: 'test', node: process.versions.node }
    }
  })
  cleanup.push(() => server.close())
  await writeFile(join(root, 'web-token'), token)
  await writeFile(
    join(root, 'web-service.json'),
    JSON.stringify({ pid: process.pid, port: server.port, startedAt: new Date().toISOString() })
  )
  return {
    repository,
    async connect(group: 'core' | 'research' | 'literature'): Promise<Client> {
      const client = new Client({ name: 'history-integration', version: '1' })
      cleanup.push(() => client.close())
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [cli, 'mcp', '--group', group, '--profile', root],
          stderr: 'pipe'
        })
      )
      return client
    },
    async callCli(name: string, args: object) {
      const called = exec(
        process.execPath,
        [cli, 'tools', 'call', name, '--profile', root, '--json'],
        {
          timeout: 10_000
        }
      )
      called.child.stdin?.end(JSON.stringify(args))
      return JSON.parse((await called).stdout).result
    }
  }
}

it('switches a writable branch through the CLI and Research stdio MCP', async () => {
  const original = createLinearConversationGraph({
    sessionId: legacy.id,
    messages: legacy.messages,
    createdAt: legacy.createdAt,
    updatedAt: legacy.updatedAt
  })
  const originalBranchId = original.branches[0].id
  const graph = forkEditedConversationMessage(original, 'message-0', 'revised-branch', 4)
  graph.frames[0].activeBranchId = originalBranchId
  const fixture = await startHistoryFixture({ ...legacy, conversationGraph: graph })
  await fixture.connect('core')
  const research = await fixture.connect('research')
  const branches = await fixture.callCli('list_session_branches', scope)
  const target = (branches.items as Array<{ branchId: string }>).find(
    ({ branchId }) => branchId === 'revised-branch'
  )
  if (!target) throw new Error('Missing revised branch fixture.')

  const switched = await fixture.callCli('switch_session_branch', {
    ...scope,
    frameId: branches.activeFrameId,
    branchId: target.branchId,
    previousBranchId: branches.activeBranchId,
    expectedRevision: branches.revision
  })
  expect(switched).toMatchObject({
    ...scope,
    frameId: branches.activeFrameId,
    branchId: 'revised-branch',
    previousBranchId: originalBranchId,
    revision: branches.revision + 1,
    changed: true
  })
  expect(
    (await fixture.repository.loadSession(scope.projectId, scope.sessionId))?.conversationGraph
  ).toMatchObject({ frames: [{ activeBranchId: 'revised-branch' }] })

  const back = await research.callTool({
    name: 'switch_session_branch',
    arguments: {
      ...scope,
      frameId: branches.activeFrameId,
      branchId: originalBranchId,
      previousBranchId: 'revised-branch',
      expectedRevision: switched.revision
    }
  })
  expect(back.structuredContent).toMatchObject({
    result: { branchId: originalBranchId, revision: switched.revision + 1, changed: true }
  })
})

it('reads the recent and older messages of a legacy Session through CLI and grouped stdio', async () => {
  const fixture = await startHistoryFixture(legacy)
  const core = await fixture.connect('core')
  const research = await fixture.connect('research')
  const literature = await fixture.connect('literature')
  for (const group of [core, literature]) {
    const names = (await group.listTools()).tools.map(({ name }) => name)
    expect(names).not.toContain('list_session_history')
    expect(names).not.toContain('list_session_branches')
    expect(names).not.toContain('switch_session_branch')
  }
  await expect(
    research.callTool({ name: 'list_session_history', arguments: { ...scope, limit: 2 } })
  ).resolves.toMatchObject({ isError: true })
  expect((await research.listTools()).tools.map(({ name }) => name)).toEqual(
    expect.arrayContaining(['list_session_branches', 'list_session_history'])
  )
  const branches = await fixture.callCli('list_session_branches', scope)
  expect(branches).toMatchObject({
    ...scope,
    activeFrameId: 'root-frame-legacy',
    activeBranchId: 'message-branch-legacy',
    revision: 7,
    items: [{ branchId: 'message-branch-legacy', frameId: 'root-frame-legacy', active: true }]
  })
  const branchScope = { ...scope, branchId: branches.activeBranchId, limit: 2 }
  const page = await fixture.callCli('list_session_history', branchScope)
  expect(page).toMatchObject({
    ...scope,
    branchId: 'message-branch-legacy',
    frameId: 'root-frame-legacy',
    revision: 7,
    items: [
      { id: 'message-1', role: 'agent', content: 'Initial finding', truncated: false },
      { id: 'message-2', role: 'agent', content: 'Latest finding', truncated: false }
    ],
    beforeCursor: expect.any(String)
  })
  expect(page).not.toHaveProperty('session')
  const older = await research.callTool({
    name: 'list_session_history',
    arguments: { ...branchScope, beforeCursor: page.beforeCursor }
  })
  expect(older.structuredContent).toMatchObject({
    result: {
      items: [{ id: 'message-0', role: 'user', content: 'Read the evidence', truncated: false }]
    }
  })
  expect(older.structuredContent).not.toHaveProperty('result.beforeCursor')
})

it('isolates inactive imported branches and rejects stale browsing cursors', async () => {
  const original = createLinearConversationGraph({
    sessionId: legacy.id,
    messages: legacy.messages,
    createdAt: legacy.createdAt,
    updatedAt: legacy.updatedAt
  })
  const originalBranchId = original.branches[0].id
  const updatedMessages: PersistedChatSession['messages'] = [
    {
      ...legacy.messages[0],
      id: 'revised-question',
      content: 'Recheck the evidence',
      createdAt: 4
    },
    {
      ...legacy.messages[2],
      id: 'revised-finding',
      content: '🧪'.repeat(3000) + 'END OF THE LONG FINDING',
      createdAt: 5
    }
  ]
  const revised = synchronizeActiveConversationMessages(
    forkEditedConversationMessage(original, legacy.messages[0].id, 'revised-branch', 4),
    updatedMessages,
    5
  )
  const fixture = await startHistoryFixture({
    ...legacy,
    messages: updatedMessages,
    conversationGraph: revised,
    packageOrigin: {
      importId: 'imported-legacy',
      sourceProjectId: 'source-project',
      sourceSessionId: 'source-session',
      importedAt: 6,
      manifestChecksum: 'a'.repeat(64)
    }
  })
  await fixture.connect('core')
  const research = await fixture.connect('research')
  const first = await fixture.callCli('list_session_branches', { ...scope, limit: 1 })
  expect(first).toMatchObject({
    activeBranchId: 'revised-branch',
    items: [{ branchId: originalBranchId, active: false }],
    nextCursor: expect.any(String)
  })
  const call = (name: string, args: Record<string, unknown>): ReturnType<Client['callTool']> =>
    research.callTool({ name, arguments: args })
  await expect(
    call('list_session_branches', { ...scope, limit: 1, cursor: first.nextCursor })
  ).resolves.toMatchObject({
    structuredContent: { result: { items: [{ branchId: 'revised-branch', active: true }] } }
  })
  const initialPage = await fixture.callCli('list_session_history', {
    ...scope,
    branchId: originalBranchId,
    limit: 1
  })
  expect(initialPage.items).toMatchObject([{ id: 'message-2', content: 'Latest finding' }])
  const revisedPage = await fixture.callCli('list_session_history', {
    ...scope,
    branchId: 'revised-branch',
    limit: 1
  })
  expect(revisedPage.items).toMatchObject([{ id: 'revised-finding', truncated: true }])
  expect(revisedPage.items[0].content.length).toBeLessThan(updatedMessages[1].content.length)
  expect(revisedPage.items[0].content).not.toContain('END OF THE LONG FINDING')
  await expect(
    call('list_session_history', {
      ...scope,
      branchId: 'revised-branch',
      beforeCursor: initialPage.beforeCursor
    })
  ).resolves.toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'session_history_cursor_stale' } }
  })
  await expect(
    call('list_session_history', {
      ...scope,
      projectId: 'different-project',
      branchId: originalBranchId
    })
  ).resolves.toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'session_project_mismatch' } }
  })
  const reloaded = await fixture.callCli('list_session_branches', scope)
  expect(reloaded.activeBranchId).toBe('revised-branch')
  expect(reloaded.revision).toBe(first.revision)
  const persisted = await fixture.repository.loadSession(scope.projectId, scope.sessionId)
  await fixture.repository.saveSession({ ...persisted!, title: 'New title' }, first.revision)
  await expect(
    call('list_session_history', {
      ...scope,
      branchId: originalBranchId,
      beforeCursor: initialPage.beforeCursor
    })
  ).resolves.toMatchObject({
    isError: true,
    structuredContent: {
      error: {
        code: 'session_history_cursor_stale',
        message: expect.stringContaining('first page')
      }
    }
  })
})
