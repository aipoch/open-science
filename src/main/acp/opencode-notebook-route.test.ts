import { afterEach, expect, it, vi } from 'vitest'
import { NotebookExecutionIntent } from '../notebook/execution-intent'
import { NotebookLocalRpcServer } from '../notebook/local-rpc-server'
import { AgentMcpHttpHost } from './mcp-http-host'

const host = new AgentMcpHttpHost()
const listTools = async (): Promise<{
  tools: { name: string; inputSchema: { type: 'object' } }[]
}> => ({
  tools: [{ name: 'repl_execute', inputSchema: { type: 'object' as const } }]
})
afterEach(() => host.close())

const testManagedTurn = {
  grant: () => ({ proof: 'invocation', release: () => {} }),
  close: () => {}
}

it('dispatches the approved Notebook arguments once in the registered Session and turn', async () => {
  const processRoute = await host.createOpenCodeNotebookRoute()
  const { endpoint, token } = processRoute.connection
  const post = async (sessionID: string, callID: string, turn?: string): Promise<Response> =>
    fetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ sessionID, callID, turn })
    })
  const client = {
    listTools,
    callTool: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }))
  }
  processRoute.bindTurn('provider-C', 'app-C', 'one', {
    ...client,
    listTools: async () => ({ tools: [] })
  })
  expect((await post('provider-C', 'absent')).status).toBe(404)
  const first = processRoute.bindTurn(
    'provider-A',
    'app-A',
    'one',
    client,
    undefined,
    testManagedTurn
  )
  const sibling = processRoute.bindTurn(
    'provider-B',
    'app-B',
    'one',
    client,
    undefined,
    testManagedTurn
  )
  const a = await (await post('provider-A', 'call')).json()
  const b = await (await post('provider-B', 'call')).json()
  const approval = {
    sessionId: 'app-A',
    promptMessageId: 'one',
    method: 'executeControl' as const,
    toolCallId: 'call',
    executionInput: { code: '1+1' }
  }
  expect((await post('provider-A', 'call', a.turn)).status).toBe(403)
  expect(processRoute.authorizeManaged({ ...approval, sessionId: 'unbound' })).toEqual({
    status: 'unmanaged'
  })
  const decision = processRoute.authorizeManaged(approval)
  expect(decision).toEqual({ status: 'authorized', executionInvocationId: a.executionInvocationId })
  expect(processRoute.authorizeManaged(structuredClone(approval))).toEqual(decision)
  expect(
    processRoute.authorizeManaged({
      ...approval,
      executionInput: { ...approval.executionInput, background: true }
    })
  ).toEqual({ status: 'rejected' })
  expect((await post('provider-B', 'call', b.turn)).status).toBe(403)
  expect((await post('provider-A', 'call', a.turn)).status).toBe(200)
  expect(client.callTool).toHaveBeenCalledWith(
    {
      name: 'repl_execute',
      arguments: { code: '1+1' },
      _meta: { 'open-science-execution-proof': 'invocation' }
    },
    undefined,
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  )
  expect((await post('provider-A', 'call', a.turn)).status).toBe(403)
  expect((await post('provider-A', 'call')).status).toBe(409)
  expect(processRoute.authorizeManaged(approval)).toEqual({ status: 'rejected' })
  expect(client.callTool).toHaveBeenCalledTimes(1)

  const replacement = processRoute.bindTurn(
    'provider-A',
    'app-A',
    'two',
    client,
    undefined,
    testManagedTurn
  )
  first()
  const next = await (await post('provider-A', 'call')).json()
  expect(processRoute.authorizeManaged(approval)).toEqual({ status: 'rejected' })
  expect((await post('provider-A', 'call', next.turn)).status).toBe(403)
  processRoute.authorizeManaged({ ...approval, promptMessageId: 'two' })
  expect((await post('provider-A', 'call', a.turn)).status).toBe(403)
  expect((await post('provider-A', 'call', next.turn)).status).toBe(200)
  replacement()
  sibling()
  expect((await post('provider-A', 'other')).status).toBe(404)
  expect(client.callTool).toHaveBeenCalledTimes(2)
  await host.createOpenCodeNotebookRoute()
  expect((await post('provider-A', 'other')).status).toBe(401)
})

it('aborts only the released Session during an in-flight Notebook call', async () => {
  const route = await host.createOpenCodeNotebookRoute()
  const enter = Promise.withResolvers<void>()
  const client = {
    listTools,
    callTool: vi.fn(
      async (_params: unknown, _schema: unknown, options?: { signal?: AbortSignal }) => {
        enter.resolve()
        const signal = options!.signal!
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true })
        )
        return { content: [{ type: 'text' as const, text: 'cancelled' }] }
      }
    )
  }
  const release = route.bindTurn('A', 'app-A', 'one', client, undefined, testManagedTurn)
  route.bindTurn(
    'B',
    'app-B',
    'one',
    {
      listTools,
      callTool: async () => ({ content: [{ type: 'text' as const, text: 'survived' }] })
    },
    undefined,
    testManagedTurn
  )
  const post = (sessionID: string, turn?: string): Promise<Response> =>
    fetch(route.connection.endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + route.connection.token },
      body: JSON.stringify({ sessionID, callID: 'call', turn })
    })
  const a = await (await post('A')).json()
  const b = await (await post('B')).json()
  for (const label of ['A', 'B'])
    route.authorizeManaged({
      sessionId: 'app-' + label,
      promptMessageId: 'one',
      method: 'executeControl' as const,
      toolCallId: 'call',
      executionInput: { code: '1' }
    })
  const running = post('A', a.turn)
  await enter.promise
  release()
  await running
  expect(await (await post('B', b.turn)).json()).toMatchObject({ content: [{ text: 'survived' }] })
})

it('cancels the pending approval for one page and keeps its siblings available', async () => {
  const route = await host.createOpenCodeNotebookRoute()
  const callTool = vi.fn(async () => ({ content: [] }))
  route.bindTurn(
    'provider',
    'session',
    'prompt',
    { listTools, callTool },
    undefined,
    testManagedTurn
  )
  const post = (callID: string, body: Record<string, unknown> = {}): Promise<Response> =>
    fetch(route.connection.endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + route.connection.token },
      body: JSON.stringify({ sessionID: 'provider', callID, ...body })
    })
  const pages = [4, 5, 6]
  const admissions = await Promise.all(pages.map((page) => post('page-' + page)))
  const { turn } = await admissions[0].json()
  expect(admissions.map((response) => response.status)).toEqual([200, 200, 200])
  expect((await post('page-5', { turn, abandon: true })).status).toBe(200)
  for (const page of pages) {
    const call = 'page-' + page
    route.authorizeManaged({
      sessionId: 'session',
      promptMessageId: 'prompt',
      toolCallId: call,
      method: 'executeControl',
      executionInput: { code: 'return ' + page }
    })
  }
  const results = await Promise.all(pages.map((page) => post('page-' + page, { turn })))
  expect(results.map((response) => response.status)).toEqual([200, 403, 200])
  expect(callTool).toHaveBeenCalledTimes(2)
})

it('proxies non-REPL Notebook tools through the same Session route', async () => {
  const route = await host.createOpenCodeNotebookRoute()
  const client = {
    listTools: async () => ({
      tools: [
        { name: 'repl_execute', inputSchema: { type: 'object' as const } },
        { name: 'notebook_state', inputSchema: { type: 'object' as const } }
      ]
    }),
    callTool: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'state' }] }))
  }
  route.bindTurn('provider-A', 'app-A', 'one', client, undefined, testManagedTurn)
  const response = await fetch(route.connection.endpoint, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + route.connection.token,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      sessionID: 'provider-A',
      callID: 'state-call',
      tool: 'notebook_state',
      arguments: { runIds: ['run-1'] }
    })
  })
  expect(response.status).toBe(200)
  expect(client.callTool).toHaveBeenCalledWith(
    { name: 'notebook_state', arguments: { runIds: ['run-1'] } },
    undefined,
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  )
})

it('requires app authorization before forwarding side-effecting Notebook tools', async () => {
  const route = await host.createOpenCodeNotebookRoute()
  const client = {
    listTools: async () => ({
      tools: [{ name: 'notebook_execute', inputSchema: { type: 'object' as const } }]
    }),
    callTool: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'executed' }] }))
  }
  route.bindTurn('provider-A', 'app-A', 'one', client, undefined, testManagedTurn)
  const post = (body: Record<string, unknown>): Promise<Response> =>
    fetch(route.connection.endpoint, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + route.connection.token,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ sessionID: 'provider-A', callID: 'exec-call', ...body })
    })
  const initial = await (
    await post({ tool: 'notebook_execute', arguments: { code: '1+1' } })
  ).json()
  expect(initial.turn).toBeTypeOf('string')
  expect(client.callTool).not.toHaveBeenCalled()
  route.authorizeManaged({
    sessionId: 'app-A',
    promptMessageId: 'one',
    method: 'execute',
    toolCallId: 'exec-call',
    executionInput: { code: '1+1' }
  })
  const result = await post({
    tool: 'notebook_execute',
    arguments: { code: 'forged' },
    turn: initial.turn
  })
  expect(result.status).toBe(200)
  expect(client.callTool).toHaveBeenCalledWith(
    {
      name: 'notebook_execute',
      arguments: { code: '1+1' },
      _meta: { 'open-science-execution-proof': 'invocation' }
    },
    undefined,
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  )
})

const executionMethods = {
  repl_execute: 'executeControl',
  notebook_execute: 'execute',
  bash_execute: 'executeShell'
} as const

it.each([
  ['delegated', 'repl_execute'],
  ['refreshed delegate', 'repl_execute'],
  ['first turn after session adoption', 'repl_execute'],
  ['A first', 'repl_execute'],
  ['B first', 'repl_execute'],
  ['identical input', 'repl_execute'],
  ['B first', 'notebook_execute'],
  ['identical input', 'notebook_execute'],
  ['B first', 'bash_execute'],
  ['identical input', 'bash_execute'],
  ['serial', 'repl_execute'],
  ['different methods', 'repl_execute'],
  ['different sessions', 'repl_execute']
] as const)('matches approvals through MCP and RPC: %s (%s)', async (scenario, primaryTool) => {
  const runs: { sessionId: string; input: string; invocation?: string }[] = []
  const execute = async (request: {
    sessionId: string
    code?: string
    command?: string
    executionInvocationId?: string
  }): Promise<unknown> => {
    const input = request.code ?? request.command!
    runs.push({ sessionId: request.sessionId, input, invocation: request.executionInvocationId })
    return {
      runId: 'run-' + runs.length,
      status: 'completed',
      executionInvocationId: request.executionInvocationId
    }
  }
  const rpc = new NotebookLocalRpcServer(
    { execute, executeControl: execute, executeShell: execute } as never,
    { transport: 'tcp' }
  )
  const route = await host.createOpenCodeNotebookRoute()
  const projectId = 'project'
  const promptMessageId = 'prompt'
  const secondSession = scenario === 'different sessions' ? 'other' : 'main'
  const secondInput = scenario === 'identical input' ? 'return 1' : 'return 2'
  const approve = async (
    sessionId: string,
    callID: string,
    input: string
  ): Promise<{ invocation: string | undefined; dispatch(): Promise<Response> }> => {
    const tool = scenario === 'different methods' && callID === 'B' ? 'bash_execute' : primaryTool
    const args = tool === 'bash_execute' ? { command: input } : { code: input }
    const post = (turn?: string): Promise<Response> =>
      fetch(route.connection.endpoint, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + route.connection.token,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ sessionID: sessionId, callID, tool, arguments: args, turn })
      })
    const initial = await post()
    expect(initial.status).toBe(200)
    const { turn, executionInvocationId } = await initial.json()
    const method = executionMethods[tool]
    const approval = { sessionId, promptMessageId, toolCallId: callID, method } as const
    const decision = route.authorizeManaged({
      ...approval,
      executionInput: args
    })
    if (decision.status !== 'authorized') throw new Error('Expected managed approval')
    const invocation = decision.executionInvocationId
    expect(invocation).toBe(executionInvocationId)
    return { invocation, dispatch: () => post(turn) }
  }
  try {
    for (const sessionId of new Set(['main', secondSession])) {
      const agentFrameId = 'root-frame-' + sessionId
      const initialId = scenario === 'first turn after session adoption' ? 'provisional' : sessionId
      const intent = new NotebookExecutionIntent({ projectId, sessionId })
      const delegate =
        scenario === 'delegated' || scenario === 'refreshed delegate'
          ? await rpc.issueDelegatedNotebookConnection({
              sessionId,
              projectId,
              rootFrameId: agentFrameId,
              agentFrameId: 'child',
              attemptId: 'attempt',
              messageBranchId: 'branch',
              runtimeSegmentId: 'segment',
              promptMessageId: 'parent-prompt',
              workspaceCwd: process.cwd(),
              executionIntent: intent,
              isAttemptWritable: () => true
            })
          : undefined
      const connection = delegate
        ? scenario === 'refreshed delegate'
          ? await delegate.refreshExecutionIntent(intent)
          : delegate
        : await rpc.issueSessionConnection(
            initialId,
            projectId,
            'root-frame-' + initialId,
            true,
            intent
          )
      if (initialId !== sessionId) rpc.registerSessionAlias(initialId, sessionId)
      rpc.setArtifactTurnBinding(sessionId, {
        ownerExecutionId: 'owner-' + sessionId,
        projectId,
        provenanceContext: {
          agentFrameId,
          rootFrameId: agentFrameId,
          messageBranchId: 'branch',
          runtimeSegmentId: 'segment',
          promptMessageId
        }
      })
      host.registerNotebook(sessionId, {
        ...connection,
        sessionId,
        projectId,
        workspaceCwd: process.cwd()
      })
      host.bindOpenCodeNotebookTurn(sessionId, sessionId, sessionId, promptMessageId)
    }
    // Hold A's second POST until both approvals exist, except in the serial control.
    const a = await approve('main', 'A', 'return 1')
    const serial = scenario === 'serial' ? await a.dispatch() : undefined
    const b = await approve(secondSession, 'B', secondInput)
    const reverse = scenario === 'B first'
    const first = serial ?? (await (reverse ? b : a).dispatch())
    const second = await (reverse ? a : b).dispatch()
    const [resultA, resultB] = reverse ? [second, first] : [first, second]
    expect(resultA.status).toBe(200)
    expect(resultB.status).toBe(200)
    expect(a.invocation).toBeTypeOf('string')
    expect(b.invocation).toBeTypeOf('string')
    expect(a.invocation).not.toBe(b.invocation)
    const expected = [
      { sessionId: 'main', input: 'return 1', invocation: a.invocation },
      { sessionId: secondSession, input: secondInput, invocation: b.invocation }
    ]
    expect(runs).toEqual(reverse ? expected.reverse() : expected)
  } finally {
    await rpc.close()
  }
})
