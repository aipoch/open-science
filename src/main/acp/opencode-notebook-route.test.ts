import { afterEach, expect, it, vi } from 'vitest'
import { AgentMcpHttpHost } from './mcp-http-host'

const host = new AgentMcpHttpHost()
const listTools = async (): Promise<{
  tools: { name: string; inputSchema: { type: 'object' } }[]
}> => ({
  tools: [{ name: 'repl_execute', inputSchema: { type: 'object' as const } }]
})
afterEach(() => host.close())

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
  const first = processRoute.bindTurn('provider-A', 'app-A', 'one', client)
  const sibling = processRoute.bindTurn('provider-B', 'app-B', 'one', client)
  const a = await (await post('provider-A', 'call')).json()
  const b = await (await post('provider-B', 'call')).json()
  const approval = {
    sessionId: 'app-A',
    promptMessageId: 'one',
    method: 'executeControl',
    toolCallId: 'call',
    executionInput: { code: '1+1' }
  }
  expect((await post('provider-A', 'call', a.turn)).status).toBe(403)
  processRoute.authorize(approval, 'invocation')
  expect((await post('provider-B', 'call', b.turn)).status).toBe(403)
  expect((await post('provider-A', 'call', a.turn)).status).toBe(200)
  expect(client.callTool).toHaveBeenCalledWith(
    { name: 'repl_execute', arguments: { code: '1+1' } },
    undefined,
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  )
  expect((await post('provider-A', 'call', a.turn)).status).toBe(403)
  expect((await post('provider-A', 'call')).status).toBe(409)

  const replacement = processRoute.bindTurn('provider-A', 'app-A', 'two', client)
  first()
  const next = await (await post('provider-A', 'call')).json()
  processRoute.authorize(approval, 'old-invocation')
  expect((await post('provider-A', 'call', next.turn)).status).toBe(403)
  processRoute.authorize({ ...approval, promptMessageId: 'two' }, 'new-invocation')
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
  const release = route.bindTurn('A', 'app-A', 'one', client)
  route.bindTurn('B', 'app-B', 'one', {
    listTools,
    callTool: async () => ({ content: [{ type: 'text' as const, text: 'survived' }] })
  })
  const post = (sessionID: string, turn?: string): Promise<Response> =>
    fetch(route.connection.endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + route.connection.token },
      body: JSON.stringify({ sessionID, callID: 'call', turn })
    })
  const a = await (await post('A')).json()
  const b = await (await post('B')).json()
  for (const label of ['A', 'B'])
    route.authorize(
      {
        sessionId: 'app-' + label,
        promptMessageId: 'one',
        method: 'executeControl',
        toolCallId: 'call',
        executionInput: { code: '1' }
      },
      label
    )
  const running = post('A', a.turn)
  await enter.promise
  release()
  await running
  expect(await (await post('B', b.turn)).json()).toMatchObject({ content: [{ text: 'survived' }] })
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
  route.bindTurn('provider-A', 'app-A', 'one', client)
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
  route.bindTurn('provider-A', 'app-A', 'one', client)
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
  route.authorize(
    {
      sessionId: 'app-A',
      promptMessageId: 'one',
      method: 'execute',
      toolCallId: 'exec-call',
      executionInput: { code: '1+1' }
    },
    'invocation'
  )
  const result = await post({
    tool: 'notebook_execute',
    arguments: { code: 'forged' },
    turn: initial.turn
  })
  expect(result.status).toBe(200)
  expect(client.callTool).toHaveBeenCalledWith(
    { name: 'notebook_execute', arguments: { code: '1+1' } },
    undefined,
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  )
})
