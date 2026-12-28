import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createServer } from 'node:http'
import { AgentMcpHttpHost } from '../acp/mcp-http-host'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
  OPENCODE_NOTEBOOK_CHECK_COMMAND,
  OPENCODE_REVIEWER_MODE_ID,
  buildOpencodeConfig,
  createOpencodeFramework,
  opencodeFramework
} from './opencode'
import {
  buildOpenCodeNotebookPlugin,
  notebookRouteEndpointEnv,
  notebookRouteTokenEnv
} from './opencode-notebook-plugin'
import { desktopToolsPlugin } from './opencode-desktop-plugin'
import { modelFacingAppMcpToolName } from './app-mcp-names'
import { NOTEBOOK_RPC_TOOLS, WSL_SETUP_RPC_TOOLS } from '../notebook/mcp-server'

const fakeChild = {} as ChildProcessWithoutNullStreams
const reviewerTools = [
  'open-science-reviewer_read_turn',
  'open-science-reviewer_query_execution_log',
  'open-science-reviewer_read_artifact',
  'open-science-reviewer_submit_findings'
]

type NotebookCatalog = Record<
  string,
  {
    description: string
    args: z.ZodRawShape
    execute(input: unknown, ctx: unknown): Promise<unknown>
  }
>

async function notebookCatalog(invoke = vi.fn()): Promise<NotebookCatalog> {
  const notebook = buildOpenCodeNotebookPlugin('repl description')
  const tool = Object.assign((definition: unknown) => definition, { schema: z })
  const managed = new Function(
    'tool',
    'fetch',
    'process',
    notebook.replace(/^import .*\n/, '').replace('export const managedNotebook =', 'return')
  )(tool, invoke, {
    env: { [notebookRouteEndpointEnv]: 'test', [notebookRouteTokenEnv]: 'test' },
    platform: process.platform
  })
  return (await managed()).tool
}

function checkNotebookCatalog(catalog: NotebookCatalog): void {
  const original = [...NOTEBOOK_RPC_TOOLS, ...WSL_SETUP_RPC_TOOLS]
  expect(Object.keys(catalog)).toHaveLength(original.length)
  for (const definition of original) {
    const name = modelFacingAppMcpToolName('opencode', 'open-science-notebook', definition.name)
    const entry = catalog[name]
    expect(entry?.args, name).toBeTypeOf('object')
    expect(Object.keys(entry.args).sort(), name).toEqual(Object.keys(definition.inputSchema).sort())
    const sharedShell = definition.name === 'bash_execute' && process.platform === 'win32'
    if (!sharedShell)
      expect(entry.description).toBe(
        definition.name === 'repl_execute' ? 'repl description' : definition.description
      )
    const expected = sharedShell
      ? {
          ...definition.inputSchema,
          command: definition.inputSchema.command.describe(
            'Use the command syntax specified for this Session.'
          )
        }
      : definition.inputSchema
    expect(z.toJSONSchema(z.object(entry.args), { io: 'input' }), name).toEqual(
      z.toJSONSchema(z.object(expected), { io: 'input' })
    )
  }
}

it.runIf(process.platform === 'win32')(
  'leaves the shared Shell dialect to the Session binding',
  async () => {
    const shell = (await notebookCatalog()).open_science_notebook_bash_execute
    expect(shell.description).not.toMatch(/Windows PowerShell 5.1|Target PowerShell/)
    expect(shell.description).toContain('Stop if approval is denied')
  }
)

it('publishes every Notebook input contract to OpenCode without desktop interception', async () => {
  const catalog = await notebookCatalog()
  checkNotebookCatalog(catalog)
  expect(desktopToolsPlugin()).not.toContain('open_science_notebook_')

  // Simulate a stale bundle after the MCP contract gains a field.
  const shell =
    catalog[modelFacingAppMcpToolName('opencode', 'open-science-notebook', 'bash_execute')]
  shell.args = { command: shell.args.command, background: shell.args.background }
  expect(() => checkNotebookCatalog(catalog)).toThrow(/bash_execute/)
})

it('preserves parsing, defaults and refinements in the generated Notebook plugin', async () => {
  const catalog = await notebookCatalog()
  const question = (label: string): unknown => ({
    questions: [{ question: 'Choose', options: [{ label: 'A' }, { label }] }]
  })
  const analysis = {
    scope: 'project',
    durability: 'cross-session',
    evidence: 'user-stated',
    subject: 'x',
    reason: 'y'
  }
  const cases: [string, unknown, boolean][] = [
    ['bash_execute', { command: 'pwd' }, true],
    ['bash_execute', { command: 4 }, false],
    ['bash_execute', { command: 'pwd', timeoutMs: 0 }, false],
    ['repl_execute', { code: '1', extra: true }, true],
    ['repl_execute', { code: '1', timeoutMs: 1_815_000 }, true],
    ['repl_execute', { code: '1', timeoutMs: 50 }, true],
    ['notebook_execute', { code: '1', language: 'r', kernelSkillIds: ['x'] }, true],
    ['notebook_execute', { code: '1', language: 'js' }, false],
    ['notebook_execute', { code: '1', kernelSkillIds: [''] }, false],
    ['search_memories', { query: ' ' + 'x'.repeat(4000) + ' ' }, true],
    ['search_memories', { query: 'x'.repeat(4001) }, false],
    ['search_memories', { query: '  ' }, false],
    ['remember_memory', { content: 'text', analysis }, true],
    ['remember_memory', { content: 'text', analysis: { ...analysis, extra: true } }, false],
    ['ask_user_question', question(' B '), true],
    ['ask_user_question', question(' A '), false],
    ['ask_user_question', question(' '), false],
    ['list_authorized_directories', {}, true]
  ]
  for (const [name, input, valid] of cases) {
    const schema = NOTEBOOK_RPC_TOOLS.find((tool) => tool.name === name)!.inputSchema
    const entry = catalog[modelFacingAppMcpToolName('opencode', 'open-science-notebook', name)]
    const actual = z.object(entry.args).safeParse(input)
    expect(actual.success, name).toBe(valid)
    expect(actual.data, name).toEqual(z.object(schema).safeParse(input).data)
  }
})

it.each([
  ['bash_execute', { command: '  pwd  ', background: true, timeoutMs: 3000 }],
  ['bash_execute', { command: 'pwd', note: 'metadata', script: 'ignore' }],
  ['notebook_execute', { code: '1', note: 'metadata' }],
  ['notebook_execute', { code: '#'.repeat(40_000), language: 'python' }],
  ['repl_execute', { code: 'return 1', ignored: true, command: 'ignore', script: 'ignore' }]
] as const)('forwards %s unchanged across approval and preserves results', async (name, input) => {
  const invoke = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ turn: 't' }))
    .mockResolvedValueOnce(
      Response.json({
        content: [
          { type: 'text', text: 'done' },
          { type: 'image', mimeType: 'image/png', data: 'aQ==' }
        ]
      })
    )
    .mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: 'already allowed' }] }))
    .mockResolvedValueOnce(
      Response.json({ isError: true, content: [{ type: 'text', text: 'failed' }] })
    )
  const catalog = await notebookCatalog(invoke)
  const entry = catalog[modelFacingAppMcpToolName('opencode', 'open-science-notebook', name)]
  const ctx = { sessionID: 's', callID: 'c', ask: vi.fn() }
  await expect(entry.execute(input, ctx)).resolves.toMatchObject({
    title: name,
    output: 'done',
    attachments: [{ type: 'file', mime: 'image/png', url: 'data:image/png;base64,aQ==' }]
  })
  const request = { sessionID: 's', callID: 'c', tool: name, arguments: input }
  expect(invoke.mock.calls.map(([, opts]) => JSON.parse(opts.body))).toEqual([
    request,
    { ...request, turn: 't' }
  ])
  expect(ctx.ask).toHaveBeenCalledTimes(1)
  await expect(entry.execute(input, ctx)).resolves.toBe('already allowed')
  await expect(entry.execute(input, ctx)).rejects.toThrow('failed')
  expect(ctx.ask).toHaveBeenCalledTimes(1)
  expect(invoke).toHaveBeenCalledTimes(4)
})

it.each([
  ['bash_execute', 'command'],
  ['notebook_execute', 'code'],
  ['repl_execute', 'code']
])('rejects malformed %s before requesting approval', async (name, field) => {
  const invoke = vi.fn()
  const catalog = await notebookCatalog(invoke)
  const entry = catalog[modelFacingAppMcpToolName('opencode', 'open-science-notebook', name)]
  const ctx = { sessionID: 's', callID: 'c', ask: vi.fn() }
  for (const input of [
    {},
    { def: { [field]: 'private' } },
    { [field]: 42 },
    { [field]: 'one', arguments: { note: 'metadata' } },
    { [field]: 'one', arguments: { [field]: 'one' } },
    { [field]: 'one', arguments: { [field]: 'one', timeoutMs: 4321 } },
    { [field]: 'one', arguments: { [field]: 'two' } },
    ...(field === 'command' ? [{ command: 'one', code: 'two' }] : [])
  ]) {
    await expect(entry.execute(input, ctx)).rejects.toThrow(
      new RegExp(`before approval.*top-level ${field}.*once`)
    )
  }
  expect(invoke).not.toHaveBeenCalled()
  expect(ctx.ask).not.toHaveBeenCalled()
})

it('keeps trusted route errors and status without disclosing arbitrary responses or retrying', async () => {
  const invoke = vi.fn()
  const catalog = await notebookCatalog(invoke)
  const entry = catalog['open_science_notebook_bash_execute']
  const ctx = { sessionID: 's', callID: 'c', ask: vi.fn() }
  const input = { command: 'pwd' }
  for (const [status, body, reason] of [
    [403, '{"error":"No current approval for this call.","debug":"secret"}', 'No current approval'],
    [
      401,
      '{"error":"Invalid managed Notebook connection."}',
      'Invalid managed Notebook connection'
    ],
    [404, '{"error":"Notebook turn unavailable."}', 'Notebook turn unavailable'],
    [403, '{"error":"secret"}', ''],
    [500, '<html>secret</html>', ''],
    [404, '', '']
  ] as const) {
    invoke.mockResolvedValueOnce(new Response(body, { status }))
    const result = entry.execute(input, ctx)
    await expect(result).rejects.toThrow(new RegExp(`${status}.*${reason}.*Do not replay`))
    await expect(result).rejects.not.toThrow(/secret|Correct only|Nothing dispatched/)
  }
  expect(invoke).toHaveBeenCalledTimes(6)
  expect(ctx.ask).not.toHaveBeenCalled()
})

it('respects cancellation before correction and during approval', async () => {
  const invoke = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ turn: 't' }))
    .mockResolvedValueOnce(Response.json({}))
  const catalog = await notebookCatalog(invoke)
  const entry = catalog['open_science_notebook_bash_execute']
  const controller = new AbortController()
  const ctx = {
    sessionID: 's',
    callID: 'c',
    abort: controller.signal,
    ask: vi.fn(() => controller.abort())
  }
  await expect(entry.execute({ command: 'pwd' }, ctx)).rejects.toMatchObject({ name: 'AbortError' })
  await expect(entry.execute({}, ctx)).rejects.toMatchObject({ name: 'AbortError' })
  expect(invoke).toHaveBeenCalledTimes(2)
  expect(JSON.parse(invoke.mock.calls[1][1].body)).toEqual({
    sessionID: 's',
    callID: 'c',
    turn: 't',
    abandon: true
  })
  expect(ctx.ask).toHaveBeenCalledTimes(1)
})

it('reports an ungranted approval without attributing it to a specific actor', async () => {
  const invoke = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ turn: 't' }))
    .mockResolvedValueOnce(Response.json({}))
  const entry = (await notebookCatalog(invoke)).open_science_notebook_repl_execute
  const ctx = {
    sessionID: 's',
    callID: 'c',
    ask: vi
      .fn()
      .mockRejectedValue(new Error('The user rejected permission to use this specific tool call.'))
  }
  await expect(entry.execute({ code: 'return 5' }, ctx)).rejects.toThrow(
    'Notebook approval was not granted. Nothing dispatched. Do not retry.'
  )
  expect(JSON.parse(invoke.mock.calls[1][1].body)).toMatchObject({ callID: 'c', abandon: true })
  expect(invoke).toHaveBeenCalledTimes(2)
})

it('reports an uncertain result after a host failure during approved execution', async () => {
  const invoke = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ turn: 't' }))
    .mockResolvedValueOnce(Response.json({ error: 'MCP request failed.' }, { status: 500 }))
  const entry = (await notebookCatalog(invoke)).open_science_notebook_repl_execute
  await expect(
    entry.execute({ code: 'return 5' }, { sessionID: 's', callID: 'c', ask: vi.fn() })
  ).rejects.toThrow(/result unknown.*Do not replay/)
  expect(invoke).toHaveBeenCalledTimes(2)
})

it('keeps a lost execution result uncertain without replaying the call', async () => {
  const invoke = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ turn: 't' }))
    .mockRejectedValueOnce(new Error('secret connection details'))
  const catalog = await notebookCatalog(invoke)
  const entry = catalog['open_science_notebook_bash_execute']
  const ctx = { sessionID: 's', callID: 'c', ask: vi.fn() }
  const result = entry.execute({ command: 'pwd' }, ctx)
  await expect(result).rejects.toThrow(
    /unknown.*bash_execute.*request failed.*Do not replay.*authorized records/
  )
  await expect(result).rejects.not.toThrow(/secret/)
  expect(invoke).toHaveBeenCalledTimes(2)
  expect(ctx.ask).toHaveBeenCalledTimes(1)
})

it.each([
  [true, 'background_run with submissionIdentity'],
  [false, 'notebook_state for executionInvocationId']
] as const)('identifies the correct lost receipt (background: %s)', async (background, lookup) => {
  const submission = 'ab2546ab-0717-4379-b416-6a945b454d12'
  const invoke = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ turn: 't', executionInvocationId: submission }))
    .mockRejectedValueOnce(new Error('connection closed'))
  const entry = (await notebookCatalog(invoke)).open_science_notebook_bash_execute
  const result = entry.execute(
    { command: 'pwd', background },
    { sessionID: 's', callID: 'a', ask: vi.fn() }
  )
  await expect(result).rejects.toThrow(`${lookup} ${submission}`)
  expect(invoke).toHaveBeenCalledTimes(2)
})

const managedReceiptCases = [
  'shell-success',
  'shell-error',
  'shell-null',
  'shell-background',
  'decode',
  'disconnect',
  'missing',
  'empty',
  'empty-background',
  'queued-background',
  'no-id',
  'no-status',
  'server-error',
  'declined',
  'failed',
  'refused'
]

it.each(managedReceiptCases)(
  'distinguishes lost receipts from known failures through managed MCP (%s)',
  async (callID) => {
    const host = new AgentMcpHttpHost()
    let requests = 0
    const rpc = createServer((request, response) => {
      request.resume()
      requests++
      if (callID.startsWith('shell-')) {
        const exitCode = callID === 'shell-null' ? null : callID === 'shell-error' ? 2 : 0
        const result = { runId: 'shell-run', stdout: 'shell-output', stderr: '', exitCode }
        return response.end(JSON.stringify({ result }))
      }
      if (callID === 'decode') return response.end('private truncated response')
      if (callID === 'disconnect') return response.destroy()
      if (callID === 'missing') return response.end('{}')
      if (callID.startsWith('empty')) return response.end(JSON.stringify({ result: {} }))
      if (callID === 'queued-background')
        return response.end(JSON.stringify({ result: { runId: 'queued-123', status: 'queued' } }))
      if (callID === 'no-id')
        return response.end(JSON.stringify({ result: { status: 'completed' } }))
      if (callID === 'no-status') return response.end(JSON.stringify({ result: { runId: 'run' } }))
      if (callID === 'server-error')
        return response.writeHead(500).end(JSON.stringify({ error: 'private server error' }))
      if (callID === 'declined')
        return response
          .writeHead(500)
          .end(JSON.stringify({ error: 'Notebook execution declined: approval required' }))
      if (callID === 'failed') return response.end(JSON.stringify({ result: { status: 'failed' } }))
      return response.writeHead(403).end(JSON.stringify({ error: 'approval expired' }))
    })
    await new Promise<void>((resolve) => rpc.listen(0, '127.0.0.1', resolve))
    try {
      const address = rpc.address()
      if (!address || typeof address === 'string') throw new Error('Missing test RPC port')
      const route = await host.createOpenCodeNotebookRoute()
      host.registerNotebook('s', {
        sessionId: 's',
        projectId: 'p',
        workspaceCwd: process.cwd(),
        endpoint: 'http://127.0.0.1:' + address.port,
        token: 'fixture',
        bindManagedTurn: () => ({
          grant: () => ({ proof: 'private-proof', release: () => {} }),
          close: () => {}
        })
      })
      host.bindOpenCodeNotebookTurn('s', 's', 's', 'prompt')
      const invoke = vi.fn((_: string, init: RequestInit) =>
        fetch(route.connection.endpoint, {
          ...init,
          headers: { ...init.headers, authorization: 'Bearer ' + route.connection.token }
        })
      )
      const entry = (await notebookCatalog(invoke)).open_science_notebook_bash_execute
      const input = {
        command: 'pwd',
        background: callID === 'disconnect' || callID.endsWith('-background')
      }
      let id: string | undefined
      const result = entry.execute(input, {
        sessionID: 's',
        callID,
        ask: () => {
          const approval = route.authorizeManaged({
            sessionId: 's',
            promptMessageId: 'prompt',
            toolCallId: callID,
            method: 'executeShell',
            executionInput: input
          })
          if (approval.status === 'authorized') id = approval.executionInvocationId
        }
      })
      if (callID === 'shell-success' || callID === 'shell-error') {
        if (callID === 'shell-success') await expect(result).resolves.toContain('shell-output')
        else await expect(result).rejects.toThrow(/shell-output/)
        expect(requests).toBe(1)
        return
      }
      if (callID === 'queued-background') {
        await expect(result).resolves.toContain('queued-123')
        expect(requests).toBe(1)
        return
      }
      await expect(result).rejects.not.toThrow(/private/)
      expect(id).toBeTypeOf('string')
      if (callID === 'declined') {
        await expect(result).rejects.toThrow(/Notebook approval was not granted/)
      } else if (callID === 'failed' || callID === 'refused') {
        await expect(result).rejects.toThrow(callID === 'failed' ? /failed/ : /approval expired/)
        await expect(result).rejects.not.toThrow(/result unknown/)
      } else {
        const lookup = input.background
          ? 'background_run with submissionIdentity'
          : 'notebook_state for executionInvocationId'
        await expect(result).rejects.toThrow(
          new RegExp('result unknown.*Do not replay.*' + lookup + ' ' + id)
        )
      }
      expect(requests).toBe(1)
    } finally {
      await host.close()
      rpc.closeAllConnections()
      await new Promise<void>((resolve) => rpc.close(() => resolve()))
    }
  }
)

it('identifies an unreadable successful response without leaking or replaying it', async () => {
  const invoke = vi.fn().mockResolvedValue(new Response('private response'))
  const entry = (await notebookCatalog(invoke)).open_science_notebook_repl_execute
  const ask = vi.fn()
  const result = entry.execute({ code: 'private code' }, { sessionID: 's', callID: 'c', ask })
  await expect(result).rejects.toThrow(
    /unknown.*repl_execute.*response decoding failed.*Do not replay/
  )
  await expect(result).rejects.not.toThrow(/private/)
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(ask).not.toHaveBeenCalled()
})

it('generates a 2.x plugin that exposes app MCP identities without changing foreign servers', async () => {
  const config = opencodeFramework.prepareModelConfig(
    { type: 'custom', model: 'test', baseUrl: 'http://localhost/v1' },
    {
      storageRoot: '/data',
      executablePath: '/runtime/opencode',
      nativeVersion: '2.1.4'
    }
  )
  const plugin = config.configFiles?.find((file) =>
    file.path.endsWith(join('open-science-v2', 'index.ts'))
  )
  expect(plugin).toBeDefined()
  const definition = new Function(
    'Plugin',
    plugin!.content.replace(/^import .*\n/, '').replace('export default', 'return')
  )({ define: (value: unknown) => value })
  const servers = new Map([
    ['open_science_notebook', { codemode: true }],
    ['open_science_host_message', { codemode: true }],
    ['open-science-reviewer', { codemode: true }],
    ['foreign', { codemode: true }]
  ])
  type Context = { agent: string; tools: Record<string, object> }
  const hooks = new Map<string, (event?: Context) => void | Promise<void>>()
  const addCommand = vi.fn()
  const list = vi
    .fn()
    .mockResolvedValueOnce([{ options: { namespace: 'open_science_notebook', codemode: false } }])
    .mockResolvedValue([
      { options: { namespace: 'open_science_notebook', codemode: false } },
      { options: { namespace: 'open-science-reviewer', codemode: false } }
    ])
  await definition.setup({
    mcp: {
      transform: async (apply: (editor: unknown) => void) => apply({ list: () => servers }),
      list: async () => ({
        data: ['open_science_notebook', 'open-science-reviewer', 'foreign'].map((name) => ({
          name
        }))
      })
    },
    command: { transform: async (apply: (editor: unknown) => void) => apply({ add: addCommand }) },
    tool: { list },
    session: {
      hook: async (name: string, callback: (event?: Context) => void | Promise<void>) =>
        hooks.set(name, callback)
    }
  })
  expect(addCommand).toHaveBeenCalledWith(
    expect.objectContaining({ name: OPENCODE_NOTEBOOK_CHECK_COMMAND })
  )
  expect([...servers.values()].map((server) => server.codemode)).toEqual([
    false,
    false,
    false,
    true
  ])
  await hooks.get('prompt')!()
  expect(list).toHaveBeenCalledTimes(2)
  vi.useFakeTimers()
  try {
    list.mockResolvedValue([])
    const blocked = expect(hooks.get('prompt')!()).rejects.toThrow('tools did not become ready')
    await vi.advanceTimersByTimeAsync(10000)
    await blocked
  } finally {
    vi.useRealTimers()
  }

  const tools = Object.fromEntries(['skill', 'edit', ...reviewerTools].map((name) => [name, {}]))
  const primaryContext = { agent: 'build', tools: { ...tools } }
  const reviewerContext = { agent: OPENCODE_REVIEWER_MODE_ID, tools: { ...tools } }
  await hooks.get('context')!(primaryContext)
  await hooks.get('context')!(reviewerContext)
  expect(primaryContext.tools).toEqual(tools)
  expect(Object.keys(reviewerContext.tools)).toEqual(reviewerTools)

  const overlay = JSON.parse(config.env!.OPENCODE_CONFIG_CONTENT)
  expect(overlay.plugins).toContain(
    join('/data', 'opencode', 'config', 'opencode', 'open-science-v2')
  )
  expect(overlay.agents[OPENCODE_REVIEWER_MODE_ID]).toMatchObject({
    mode: 'primary',
    permissions: [
      { action: '*', resource: '*', effect: 'deny' },
      ...reviewerTools.map((action) => ({ action, resource: '*', effect: 'ask' }))
    ]
  })
  expect(overlay.default_agent).toBeUndefined()
})

it('restricts the OpenCode 1.x Reviewer mode without changing the primary permissions', () => {
  const config = opencodeFramework.prepareModelConfig(
    { type: 'custom', model: 'test' },
    { storageRoot: '/data', executablePath: '/runtime/opencode', nativeVersion: '1.19.6' }
  )
  const overlay = JSON.parse(config.env!.OPENCODE_CONFIG_CONTENT)
  expect(overlay.agent[OPENCODE_REVIEWER_MODE_ID]).toMatchObject({ mode: 'primary' })
  expect(Object.entries(overlay.agent[OPENCODE_REVIEWER_MODE_ID].permission)).toEqual([
    ['*', 'deny'],
    ...reviewerTools.map((name) => [name, 'ask'])
  ])
  expect(overlay.permission).toMatchObject({ read: 'allow', edit: 'ask' })
  expect(overlay.default_agent).toBeUndefined()
})

describe('opencodeFramework spawn seam', () => {
  it.each([
    {
      platform: 'darwin' as const,
      executablePath: '/runtime/opencode',
      expectedCommand: '/runtime/opencode',
      shell: false
    },
    {
      platform: 'win32' as const,
      executablePath: 'C:\\runtime\\opencode.cmd',
      expectedCommand: '"C:\\runtime\\opencode.cmd"',
      shell: true
    }
  ])('spawns the $platform executable through the injected process seam', (testCase) => {
    const spawnProcess = vi.fn().mockReturnValue(fakeChild)
    const framework = createOpencodeFramework({
      platform: testCase.platform,
      sourceEnv: { PATH: '/parent-bin', STALE: 'parent' },
      spawnProcess
    })

    expect(
      framework.spawn({
        executablePath: testCase.executablePath,
        env: { XDG_CONFIG_HOME: '/data/opencode/config', STALE: 'app' },
        args: ['--verbose']
      })
    ).toBe(fakeChild)
    expect(spawnProcess).toHaveBeenCalledWith(
      testCase.expectedCommand,
      ['acp', '--verbose'],
      expect.objectContaining({
        env: expect.objectContaining({
          PATH: expect.stringContaining('/parent-bin'),
          XDG_CONFIG_HOME: '/data/opencode/config',
          STALE: 'app'
        }),
        shell: testCase.shell,
        stdio: 'pipe',
        windowsHide: true
      })
    )
  })
})

it.each(['darwin', 'linux', 'win32'] as const)(
  'ignores inherited OpenCode config and plugin controls on %s while keeping the app configuration',
  (platform) => {
    const spawnProcess = vi.fn().mockReturnValue(fakeChild)
    const sourceEnv = {
      PATH: '/parent-bin',
      OPENCODE_CONFIG: '/personal/opencode.json',
      OPENCODE_CONFIG_DIR: '/personal/plugins',
      OPENCODE_CONFIG_CONTENT: '{"plugin":["personal-plugin"]}',
      OPENCODE_TEST_MANAGED_CONFIG_DIR: '/personal/managed',
      OPENCODE_PLUGIN_META_FILE: '/personal/plugin-metadata.json',
      OPENCODE_PURE: '1'
    }
    const inheritedEnv =
      platform === 'win32'
        ? Object.fromEntries(
            Object.entries(sourceEnv).map(([key, value]) => [key.toLowerCase(), value])
          )
        : sourceEnv
    const framework = createOpencodeFramework({ platform, sourceEnv: inheritedEnv, spawnProcess })
    const config = framework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'k' },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )
    framework.spawn({ executablePath: '/bin/opencode', args: [], env: config.env ?? {} })
    const env = spawnProcess.mock.calls[0][2].env
    for (const name of [
      'OPENCODE_CONFIG',
      'OPENCODE_CONFIG_DIR',
      'OPENCODE_TEST_MANAGED_CONFIG_DIR',
      'OPENCODE_PLUGIN_META_FILE',
      'OPENCODE_PURE'
    ]) {
      expect(env).not.toHaveProperty(name)
      expect(env).not.toHaveProperty(name.toLowerCase())
    }
    expect(inheritedEnv).toHaveProperty(
      platform === 'win32' ? 'opencode_config' : 'OPENCODE_CONFIG'
    )
    expect(env.OPENCODE_CONFIG_CONTENT).toBe(config.env?.OPENCODE_CONFIG_CONTENT)
    expect(env.OPENCODE_CONFIG_CONTENT).not.toContain('personal-plugin')
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('true')
  }
)

describe('opencodeFramework.prepareModelConfig', () => {
  it('writes connector conventions and wires them into opencode.json instructions', () => {
    const config = opencodeFramework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'k' },
      {
        storageRoot: '/data',
        executablePath: '/bin/opencode',
        instructions: '# connectors\nhost.mcp(...)'
      }
    )

    const instructionsFile = config.configFiles?.find((file) =>
      /connectors-[a-f0-9]+\.md$/.test(file.path)
    )
    expect(instructionsFile?.content).toContain('host.mcp(')

    const opencodeJson = config.configFiles?.find((file) => file.path.endsWith('opencode.json'))
    const parsed = JSON.parse(opencodeJson?.content ?? '{}')
    expect(parsed.instructions ?? []).toEqual([])
    expect(JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}').instructions).toContain(
      instructionsFile?.path
    )
  })

  it('writes stable app guidance to native instructions instead of a user prompt', () => {
    const config = opencodeFramework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'k' },
      {
        storageRoot: '/data',
        executablePath: '/bin/opencode',
        systemPromptAppends: [
          'Use `notebook_execute` from `open-science-notebook`.',
          'Then call `write_artifact_file`.'
        ]
      }
    )

    const instructionsFile = config.configFiles?.find((file) =>
      /open-science-[a-f0-9]+\.md$/.test(file.path)
    )
    expect(instructionsFile?.content).toBe(
      'Use `open_science_notebook_notebook_execute` from `open_science_notebook`.\n\nThen call `open_science_artifacts_write_artifact_file`.'
    )
    const opencodeJson = config.configFiles?.find((file) => file.path.endsWith('opencode.json'))
    expect(JSON.parse(opencodeJson?.content ?? '{}').instructions ?? []).toEqual([])
    expect(JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}').instructions).toContain(
      instructionsFile?.path
    )
    expect(config.persistentSystemPrompt).toBe(instructionsFile?.content)
    expect(
      opencodeFramework.buildSessionSetup({
        systemPromptAppends: [],
        turnPromptReminders: ['turn-only reminder']
      })
    ).toEqual({ promptPrefix: 'turn-only reminder' })
  })

  it('pins independent discovery, reference roots and immutable instructions for parallel scopes', () => {
    const provider = { type: 'custom' as const, baseUrl: 'https://gw/v1', model: 'm' }
    const config = (name: string): ReturnType<typeof opencodeFramework.prepareModelConfig> =>
      opencodeFramework.prepareModelConfig(provider, {
        storageRoot: '/data',
        executablePath: '/bin/opencode',
        instructions: `Scope: ${name}`,
        skillDiscovery: {
          allowedNames: [name],
          allowedPaths: [`/data/opencode/config/opencode/skills/${name}/SKILL.md`]
        }
      })
    const main = config('mcp-genes')
    const specialist = config('mcp-orphadata')
    const policy = JSON.parse(main.env!.OPENCODE_CONFIG_CONTENT!)
    expect(policy.permission.skill).toEqual({ '*': 'deny', 'mcp-genes': 'ask' })
    expect(policy.permission.external_directory).toEqual({
      '*': 'deny',
      [join('/data/opencode/config/opencode/skills/mcp-genes', '*')]: 'allow'
    })
    expect(JSON.stringify(policy)).not.toContain('orphadata')
    const other = JSON.parse(specialist.env!.OPENCODE_CONFIG_CONTENT!)
    expect(other.instructions).not.toEqual(policy.instructions)
    expect(main.configFiles!.find(({ path }) => policy.instructions.includes(path))?.content).toBe(
      'Scope: mcp-genes'
    )
    expect(JSON.parse(specialist.configFiles![0].content).instructions ?? []).toEqual([])
  })

  it('omits instructions when none are provided', () => {
    const config = opencodeFramework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'k' },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    expect(config.configFiles?.some((file) => /connectors-[a-f0-9]+\.md$/.test(file.path))).toBe(
      false
    )
    const parsed = JSON.parse(
      config.configFiles?.find((file) => file.path.endsWith('opencode.json'))?.content ?? '{}'
    )
    expect(parsed.instructions).toBeUndefined()
  })

  it('passes the decrypted key via the spawn env and keeps it out of the written config', () => {
    const config = opencodeFramework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'sk-plaintext-secret' },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    // The real key rides the env under the referenced var, never touching disk.
    expect(config.env?.OPENCODE_APP_API_KEY).toBe('sk-plaintext-secret')
    const opencodeJson = config.configFiles?.find((file) => file.path.endsWith('opencode.json'))
    expect(opencodeJson?.content).not.toContain('sk-plaintext-secret')
    expect(JSON.parse(opencodeJson?.content ?? '{}').provider.anthropic.options.apiKey).toBe(
      '{env:OPENCODE_APP_API_KEY}'
    )
  })

  it('does not set the key env var when the provider carries no key', () => {
    const config = opencodeFramework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://g/v1' },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )
    expect(config.env && 'OPENCODE_APP_API_KEY' in config.env).toBe(false)
  })

  it('enforces the permission policy via OPENCODE_CONFIG_CONTENT (above any project config)', () => {
    const config = opencodeFramework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'k' },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    const rules = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}').permission
    expect(rules['*']).toBe('ask')
    for (const tool of ['read', 'lsp']) {
      expect(rules[tool]).toBe('allow')
    }
    for (const tool of ['edit', 'webfetch', 'websearch', 'skill']) {
      expect(rules[tool]).toBe('ask')
    }
    for (const tool of ['bash', 'glob', 'grep', 'list']) expect(rules[tool]).toBe('deny')
    expect(Object.entries(rules.external_directory)).toEqual([
      ['*', 'deny'],
      [join('/data', 'opencode', 'config', 'opencode', 'skills', '*'), 'allow']
    ])
    const writtenConfig = JSON.parse(
      config.configFiles?.find((file) => file.path.endsWith('opencode.json'))?.content ?? '{}'
    )
    expect(writtenConfig.permission).toEqual({ ...rules, external_directory: 'deny' })
    expect(rules.task).toBe('deny')
    expect(JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}').agent).toMatchObject({
      general: { disable: true },
      explore: { disable: true },
      scout: { disable: true }
    })
  })

  it('redirects opencode home to an app-owned dir so the user ~/.opencode cannot inject config', () => {
    const config = opencodeFramework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'k' },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    // OPENCODE_TEST_HOME overrides opencode's Global.Path.home to an app-owned dir, so its home
    // `.opencode` config walk finds nothing — set alongside the existing XDG/config isolation env.
    expect(config.env?.OPENCODE_TEST_HOME).toBe(join('/data', 'opencode', 'home'))
    expect(config.env?.XDG_CONFIG_HOME).toBe(join('/data', 'opencode', 'config'))
    expect(config.env?.XDG_DATA_HOME).toBe(join('/data', 'opencode', 'data'))
    expect(config.env?.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('true')
    expect(config.env?.OPENCODE_CONFIG_CONTENT).toBeTruthy()
  })

  it('disables external skill discovery so host-global skills cannot enter the app catalog', () => {
    const config = opencodeFramework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'k' },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    // OpenCode scans ~/.agents/skills and ~/.claude/skills independently from its XDG config.
    // Keep both supported kill switches explicit so a host-global skill cannot be advertised in
    // the app session even if OpenCode's internal/test-only home override changes or is ignored.
    expect(config.env?.OPENCODE_DISABLE_EXTERNAL_SKILLS).toBe('true')
    expect(config.env?.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS).toBe('true')
  })

  it('disables project config loading so a repo cannot inject opencode.json / .opencode config', () => {
    const config = opencodeFramework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'k' },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    // Truthy per opencode's truthy(): closes the whole project-config surface (both opencode.json/.jsonc
    // walked up from cwd and the .opencode/ directory), so a repo cannot add an exact-id allow rule or
    // repoint the provider at all.
    expect(config.env?.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('true')
  })

  it('injects the native session id as x-opencode-session only for OpenCode Go providers', () => {
    const goProvider = {
      type: 'official' as const,
      vendorId: 'opencode-go' as const,
      agentProviderId: 'open-science-go-model',
      baseUrl: 'http://127.0.0.1:41001/v1',
      apiEndpoints: ['chat-completions' as const],
      model: 'glm-5.3-flash',
      key: 'local-go-token'
    }
    const otherProvider = {
      type: 'official' as const,
      vendorId: 'deepseek' as const,
      agentProviderId: 'open-science-deepseek-model',
      baseUrl: 'http://127.0.0.1:41002/v1',
      apiEndpoints: ['chat-completions' as const],
      model: 'deepseek-v4-flash',
      key: 'local-deepseek-token'
    }
    const config = opencodeFramework.prepareModelConfig(goProvider, {
      storageRoot: '/data',
      executablePath: '/bin/opencode',
      providerModelCatalog: [{ provider: goProvider }, { provider: otherProvider }]
    })

    const plugin = config.configFiles?.find((file) =>
      file.path.endsWith(join('plugins', 'open-science-opencode-go-session.js'))
    )
    expect(plugin?.content).toContain('new Set(["open-science-go-model"])')
    expect(plugin?.content).not.toContain('open-science-deepseek-model')
    expect(plugin?.content).toContain('if (!providerIDs.has(input.model.providerID)) return')
    expect(plugin?.content).toContain('output.headers["x-opencode-session"] = input.sessionID')
  })

  it('rewrites the OpenCode Go session plugin as an inert module for other vendors', () => {
    const config = opencodeFramework.prepareModelConfig(
      {
        type: 'official',
        vendorId: 'deepseek',
        agentProviderId: 'open-science-deepseek-model',
        baseUrl: 'http://127.0.0.1:41002/v1',
        apiEndpoints: ['chat-completions'],
        model: 'deepseek-v4-flash',
        key: 'local-deepseek-token'
      },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    const plugin = config.configFiles?.find((file) =>
      file.path.endsWith(join('plugins', 'open-science-opencode-go-session.js'))
    )
    expect(plugin?.content).toContain('new Set([])')
  })

  it('pins the authoritative provider/model/baseURL (not just permission) in OPENCODE_CONFIG_CONTENT', () => {
    const config = opencodeFramework.prepareModelConfig(
      {
        type: 'custom',
        baseUrl: 'https://gw.example/v1',
        model: 'deepseek-v4-pro',
        contextWindow: 400_000,
        maxInputTokens: 272_000,
        maxOutputTokens: 128_000,
        key: 'k'
      },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    const content = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')
    // The high-priority layer pins model + provider + baseURL so a lower-precedence ~/.opencode cannot
    // repoint the endpoint or swap the model while inheriting the key ref.
    expect(content.model).toBe('anthropic/deepseek-v4-pro')
    expect(content.provider.anthropic.options.baseURL).toBe('https://gw.example/v1')
    expect(content.provider.anthropic.models).toEqual({
      'deepseek-v4-pro': {
        limit: { context: 400_000, input: 272_000, output: 128_000 }
      }
    })
    // Permission policy is still pinned.
    expect(content.permission['*']).toBe('ask')
    // The key rides the env as a reference only — never a plaintext literal in the pinned layer.
    expect(content.provider.anthropic.options.apiKey).toBe('{env:OPENCODE_APP_API_KEY}')
    expect(config.env?.OPENCODE_CONFIG_CONTENT).not.toContain('"k"')
  })

  it('pins the Anthropic driver for an app-generated provider id in both config layers', () => {
    const config = opencodeFramework.prepareModelConfig(
      {
        type: 'custom',
        agentProviderId: 'open-science-messages-model',
        apiEndpoints: ['messages'],
        baseUrl: 'http://127.0.0.1:41002',
        model: 'claude-sonnet-4-5',
        key: 'local-token'
      },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )
    const file = config.configFiles?.find((entry) => entry.path.endsWith('opencode.json'))
    for (const source of [file?.content, config.env?.OPENCODE_CONFIG_CONTENT]) {
      const content = JSON.parse(source ?? '{}')
      expect(content.provider['open-science-messages-model']).toMatchObject({
        npm: '@ai-sdk/anthropic',
        options: { baseURL: 'http://127.0.0.1:41002/v1' }
      })
    }
  })

  it('gives the Anthropic AI SDK a /v1 base so it requests /v1/messages', () => {
    const config = opencodeFramework.prepareModelConfig(
      {
        type: 'custom',
        baseUrl: 'https://gateway.example',
        model: 'claude-opus-4-8',
        key: 'k'
      },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    const content = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')
    expect(content.provider.anthropic.options.baseURL).toBe('https://gateway.example/v1')
  })

  it('reserves the output limit required by OpenCode when the provider leaves it unset', () => {
    const config = opencodeFramework.prepareModelConfig(
      {
        type: 'custom',
        baseUrl: 'https://gateway.example',
        model: 'small-context-model',
        contextWindow: 16_000,
        key: 'k'
      },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    const content = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')
    expect(content.provider.anthropic.models['small-context-model'].limit).toEqual({
      context: 16_000,
      output: 16_000
    })
  })

  it.each([
    {
      name: 'no reported limits',
      limits: {},
      expected: undefined
    },
    {
      name: 'shared context only',
      limits: { contextWindow: 128_000 },
      expected: { context: 128_000, output: 32_000 }
    },
    {
      name: 'independent input cap',
      limits: { contextWindow: 200_000, maxInputTokens: 160_000 },
      expected: { context: 200_000, input: 160_000, output: 32_000 }
    },
    {
      name: 'independent output cap',
      limits: { contextWindow: 200_000, maxOutputTokens: 64_000 },
      expected: { context: 200_000, output: 64_000 }
    },
    {
      name: 'all provider-reported limits',
      limits: { contextWindow: 400_000, maxInputTokens: 272_000, maxOutputTokens: 128_000 },
      expected: { context: 400_000, input: 272_000, output: 128_000 }
    },
    {
      name: 'context smaller than the adapter reserve',
      limits: { contextWindow: 16_000 },
      expected: { context: 16_000, output: 16_000 }
    },
    {
      name: 'reported output larger than context',
      limits: { contextWindow: 64_000, maxOutputTokens: 128_000 },
      expected: { context: 64_000, input: 64_000, output: 64_000 }
    }
  ])('projects $name into both authoritative OpenCode config layers', ({ limits, expected }) => {
    const config = opencodeFramework.prepareModelConfig(
      {
        type: 'custom',
        baseUrl: 'https://gateway.example/v1',
        model: 'model-a',
        key: 'k',
        ...limits
      },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )
    const fileConfig = JSON.parse(
      config.configFiles?.find((file) => file.path.endsWith('opencode.json'))?.content ?? '{}'
    )
    const pinnedConfig = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')

    for (const layer of [fileConfig, pinnedConfig]) {
      const model = layer.provider.anthropic.models['model-a']
      if (expected === undefined) expect(model).not.toHaveProperty('limit')
      else expect(model.limit).toEqual(expected)
    }
  })

  it('passes the largest known catalog budget through OpenCode 1.x without lowering other models', () => {
    const provider = {
      type: 'custom' as const,
      baseUrl: 'https://gateway.example/v1',
      model: 'model-a',
      contextWindow: 200_000,
      maxOutputTokens: 12_000
    }
    const context = {
      storageRoot: '/data',
      executablePath: '/bin/opencode',
      providerModelCatalog: [
        { provider },
        {
          provider: {
            ...provider,
            vendorId: 'anthropic' as const,
            model: 'claude-haiku-4-5-20251001',
            maxOutputTokens: undefined
          }
        }
      ]
    }
    const v1 = opencodeFramework.prepareModelConfig(provider, {
      ...context,
      nativeVersion: '1.18.3'
    })
    const v2 = opencodeFramework.prepareModelConfig(provider, {
      ...context,
      nativeVersion: '2.1.4'
    })

    expect(v1.env?.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX).toBe('64000')
    const models = JSON.parse(v1.env!.OPENCODE_CONFIG_CONTENT).provider.anthropic.models
    expect(models['model-a'].limit.output).toBe(12_000)
    expect(v2.env).not.toHaveProperty('OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX')
  })

  it('declares image capability in the pinned layer for a multimodal model', () => {
    const config = opencodeFramework.prepareModelConfig(
      {
        type: 'custom',
        baseUrl: 'https://gw/v1',
        model: 'kimi-k3',
        key: 'k',
        apiEndpoints: ['chat-completions'],
        supportsImageInput: true
      },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    const content = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')
    expect(content.provider['openai-compatible'].models).toEqual({
      'kimi-k3': { attachment: true, modalities: { input: ['text', 'image'] } }
    })
  })

  it('mirrors the config file provider/model in the OPENCODE_CONFIG_CONTENT layer (no divergence)', () => {
    const config = opencodeFramework.prepareModelConfig(
      {
        type: 'custom',
        baseUrl: 'https://gw/v1',
        model: 'gpt-x',
        key: 'k',
        apiEndpoints: ['chat-completions']
      },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    const fileConfig = JSON.parse(
      config.configFiles?.find((file) => file.path.endsWith('opencode.json'))?.content ?? '{}'
    )
    const content = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')

    // The pinned layer and the written file select the same model and provider block, so they cannot
    // drift out of sync.
    expect(content.model).toBe(fileConfig.model)
    expect(content.provider['openai-compatible'].npm).toBe('@ai-sdk/openai-compatible')
    expect(content.provider['openai-compatible'].options.baseURL).toBe(
      fileConfig.provider['openai-compatible'].options.baseURL
    )
  })

  it('declares the reasoning effort on the model in both config layers', () => {
    const config = opencodeFramework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'k' },
      { storageRoot: '/data', executablePath: '/bin/opencode', reasoningEffort: 'low' }
    )

    const fileConfig = JSON.parse(
      config.configFiles?.find((file) => file.path.endsWith('opencode.json'))?.content ?? '{}'
    )
    const content = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')

    // Both layers carry the per-model knob so neither the written file nor the pinned layer drops it.
    expect(fileConfig.provider.anthropic.models).toEqual({
      m: { options: { reasoningEffort: 'low' } }
    })
    expect(content.provider.anthropic.models).toEqual({
      m: { options: { reasoningEffort: 'low' } }
    })
  })

  it.each([
    ['none', 'none'],
    ['minimal', 'minimal'],
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['xhigh', 'xhigh'],
    ['max', 'max'],
    ['ultra', 'max']
  ] as const)('encodes model effort %s as OpenCode transport level %s', (effort, expected) => {
    const config = opencodeFramework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'k' },
      { storageRoot: '/data', executablePath: '/bin/opencode', reasoningEffort: effort }
    )

    const fileConfig = JSON.parse(
      config.configFiles?.find((file) => file.path.endsWith('opencode.json'))?.content ?? '{}'
    )
    const content = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')

    const expectedModel = { options: { reasoningEffort: expected } }
    expect(fileConfig.provider.anthropic.models).toEqual({ m: expectedModel })
    expect(content.provider.anthropic.models).toEqual({ m: expectedModel })
  })

  it.each([
    ['minimax', 'MiniMax-M3', 'none', { thinking: { type: 'disabled' } }],
    ['minimax', 'MiniMax-M3', 'high', { thinking: { type: 'adaptive' } }],
    // The package owns the full effort matrix; these cases verify both OpenCode config layers.
    ...(['MiniMax-M3.1-Flash', 'MiniMax-M3.1-Flash-Preview'] as const).map(
      (model) =>
        [
          'minimax',
          model,
          'high',
          { reasoningEffort: 'high', thinking: { type: 'adaptive' } }
        ] as const
    ),
    ['xiaomimimo', 'mimo-v2.5-pro', 'none', { thinking: { type: 'disabled' } }],
    ['xiaomimimo', 'mimo-v2.5-pro', 'high', { thinking: { type: 'enabled' } }],
    ['apodex', 'apodex-1.1', 'none', {}],
    ['apodex', 'apodex-1.1', 'high', {}],
    ['deepseek', 'deepseek-v4-pro', 'none', { thinking: { type: 'disabled' } }],
    [
      'deepseek',
      'deepseek-v4-pro',
      'max',
      { reasoningEffort: 'max', thinking: { type: 'enabled' } }
    ],
    ['openrouter', 'qwen/qwen3.7-max', 'none', { reasoning: { enabled: false } }],
    ['openrouter', 'openai/gpt-5.5', 'high', { reasoning: { effort: 'high' } }]
  ] as const)(
    'encodes %s model %s effort %s with its provider-native options',
    (vendorId, model, reasoningEffort, expected) => {
      const config = opencodeFramework.prepareModelConfig(
        {
          type: 'custom',
          vendorId,
          baseUrl: 'https://gw.example/anthropic',
          chatCompletionsBaseUrl: 'https://gw.example/v1',
          apiEndpoints: ['messages', 'chat-completions'],
          model,
          key: 'k'
        },
        { storageRoot: '/data', executablePath: '/bin/opencode', reasoningEffort }
      )

      const fileConfig = JSON.parse(
        config.configFiles?.find((file) => file.path.endsWith('opencode.json'))?.content ?? '{}'
      )
      const content = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')

      expect(fileConfig.provider['openai-compatible'].models[model].options).toEqual(expected)
      expect(content.provider['openai-compatible'].models[model].options).toEqual(expected)
    }
  )

  it('uses an explicit custom-provider transport without guessing from its URL or model', () => {
    const config = opencodeFramework.prepareModelConfig(
      {
        type: 'custom',
        baseUrl: 'https://private-gateway.example/v1',
        apiEndpoints: ['chat-completions'],
        model: 'private-model',
        key: 'k',
        reasoningEffortTransport: 'deepseek'
      },
      { storageRoot: '/data', executablePath: '/bin/opencode', reasoningEffort: 'none' }
    )

    const content = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')

    expect(content.provider['openai-compatible'].models['private-model'].options).toEqual({
      thinking: { type: 'disabled' }
    })
  })

  it('leaves the model block empty when no reasoning effort is set', () => {
    const config = opencodeFramework.prepareModelConfig(
      { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'k' },
      { storageRoot: '/data', executablePath: '/bin/opencode' }
    )

    const fileConfig = JSON.parse(
      config.configFiles?.find((file) => file.path.endsWith('opencode.json'))?.content ?? '{}'
    )
    const content = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')

    expect(fileConfig.provider.anthropic.models).toEqual({ m: {} })
    expect(content.provider.anthropic.models).toEqual({ m: {} })
  })

  it('registers every same-route provider model so ACP can switch without a respawn', () => {
    const activeProvider = {
      type: 'official' as const,
      vendorId: 'deepseek' as const,
      baseUrl: 'https://api.deepseek.com/v1',
      apiEndpoints: ['messages' as const],
      model: 'deepseek-v4-pro',
      contextWindow: 128_000,
      key: 'k'
    }
    const config = opencodeFramework.prepareModelConfig(activeProvider, {
      storageRoot: '/data',
      executablePath: '/bin/opencode',
      reasoningEffort: 'high',
      providerModelCatalog: [
        { provider: activeProvider, reasoningEffort: 'high' },
        {
          provider: {
            ...activeProvider,
            model: 'deepseek-v3.2',
            contextWindow: 64_000,
            maxInputTokens: 48_000,
            maxOutputTokens: 16_000,
            supportsImageInput: true
          },
          reasoningEffort: 'low'
        }
      ]
    })

    const fileConfig = JSON.parse(
      config.configFiles?.find((file) => file.path.endsWith('opencode.json'))?.content ?? '{}'
    )
    const pinnedConfig = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')
    const expectedModels = {
      'deepseek-v4-pro': {
        options: { reasoningEffort: 'high', thinking: { type: 'enabled' } },
        limit: { context: 128_000, input: 128_000, output: 128_000 }
      },
      'deepseek-v3.2': {
        attachment: true,
        modalities: { input: ['text', 'image'] },
        options: { reasoningEffort: 'low', thinking: { type: 'enabled' } },
        limit: { context: 64_000, input: 48_000, output: 16_000 }
      }
    }

    expect(fileConfig.model).toBe('anthropic/deepseek-v4-pro')
    expect(fileConfig.provider.anthropic.models).toEqual(expectedModels)
    expect(pinnedConfig.provider.anthropic.models).toEqual(expectedModels)
  })

  it('registers immutable provider/model routes with separate local credentials', () => {
    const activeProvider = {
      type: 'custom' as const,
      agentProviderId: 'open-science-a',
      baseUrl: 'http://127.0.0.1:41001/v1',
      apiEndpoints: ['chat-completions' as const],
      model: 'model-a',
      key: 'local-token-a'
    }
    const secondProvider = {
      type: 'custom' as const,
      agentProviderId: 'open-science-b',
      baseUrl: 'http://127.0.0.1:41002/v1',
      apiEndpoints: ['chat-completions' as const],
      model: 'model-b',
      key: 'local-token-b'
    }
    const config = opencodeFramework.prepareModelConfig(activeProvider, {
      storageRoot: '/data',
      executablePath: '/bin/opencode',
      providerModelCatalog: [{ provider: activeProvider }, { provider: secondProvider }]
    })

    const fileConfig = JSON.parse(
      config.configFiles?.find((file) => file.path.endsWith('opencode.json'))?.content ?? '{}'
    )
    const pinnedConfig = JSON.parse(config.env?.OPENCODE_CONFIG_CONTENT ?? '{}')

    expect(config.sessionModel).toBe('open-science-a/model-a')
    expect(fileConfig.model).toBe('open-science-a/model-a')
    expect(Object.keys(fileConfig.provider)).toEqual(['open-science-a', 'open-science-b'])
    expect(fileConfig.provider['open-science-a'].options).toEqual({
      baseURL: 'http://127.0.0.1:41001/v1',
      apiKey: '{env:OPENCODE_APP_API_KEY_OPEN_SCIENCE_A}'
    })
    expect(fileConfig.provider['open-science-b'].options).toEqual({
      baseURL: 'http://127.0.0.1:41002/v1',
      apiKey: '{env:OPENCODE_APP_API_KEY_OPEN_SCIENCE_B}'
    })
    expect(fileConfig.provider['open-science-a'].models).toEqual({ 'model-a': {} })
    expect(fileConfig.provider['open-science-b'].models).toEqual({ 'model-b': {} })
    expect(pinnedConfig.provider).toEqual(fileConfig.provider)
    expect(config.env?.OPENCODE_APP_API_KEY_OPEN_SCIENCE_A).toBe('local-token-a')
    expect(config.env?.OPENCODE_APP_API_KEY_OPEN_SCIENCE_B).toBe('local-token-b')
  })
})

describe('buildOpencodeConfig', () => {
  it('registers the model under provider.models and selects it', () => {
    const config = JSON.parse(
      buildOpencodeConfig({
        type: 'custom',
        baseUrl: 'https://gw.example/v1',
        model: 'deepseek-v4-pro',
        key: 'sk-secret',
        contextWindow: 128_000
      })
    )

    // A non-catalog model id is both selected and registered, so opencode treats it as a real model
    // instead of ignoring it and falling back to its own default.
    expect(config.model).toBe('anthropic/deepseek-v4-pro')
    expect(config.provider.anthropic.models).toEqual({
      'deepseek-v4-pro': { limit: { context: 128_000, output: 32_000 } }
    })
    // The key is referenced via opencode env interpolation, never emitted as a plaintext literal.
    expect(config.provider.anthropic.options).toEqual({
      baseURL: 'https://gw.example/v1',
      apiKey: '{env:OPENCODE_APP_API_KEY}'
    })
  })

  it('never emits the decrypted key as a plaintext literal (only an env reference)', () => {
    const serialized = buildOpencodeConfig({
      type: 'custom',
      baseUrl: 'https://gw.example/v1',
      model: 'm',
      key: 'sk-super-secret'
    })

    expect(serialized).not.toContain('sk-super-secret')
    expect(JSON.parse(serialized).provider.anthropic.options.apiKey).toBe(
      '{env:OPENCODE_APP_API_KEY}'
    )
  })

  it('replaces stale app-generated model limits with the current adapter output reserve', () => {
    const config = JSON.parse(
      buildOpencodeConfig(
        {
          type: 'custom',
          baseUrl: 'https://gw.example/v1',
          model: 'deepseek-v4-pro',
          contextWindow: 64_000
        },
        {
          provider: {
            anthropic: {
              models: {
                'deepseek-v4-pro': {
                  limit: { context: 128_000, output: 32_000 }
                }
              }
            }
          }
        }
      )
    )

    expect(config.provider.anthropic.models['deepseek-v4-pro'].limit).toEqual({
      context: 64_000,
      output: 32_000
    })
  })

  it('omits apiKey entirely when the provider carries no key', () => {
    const config = JSON.parse(
      buildOpencodeConfig({ type: 'custom', baseUrl: 'https://gw/v1', model: 'm' })
    )
    expect(config.provider.anthropic.options.apiKey).toBeUndefined()
  })

  it('pins sensitive built-ins to ask and disables native Bash and task delegation', () => {
    const config = JSON.parse(
      buildOpencodeConfig(
        { type: 'custom', baseUrl: 'https://gw/v1', model: 'm' },
        { permission: { edit: 'allow', bash: 'allow', task: 'allow' } }
      )
    )

    // Our rules override the base for every side-effecting built-in.
    for (const tool of ['edit', 'webfetch', 'websearch', 'skill']) {
      expect(config.permission[tool]).toBe('ask')
    }
    expect(config.permission.bash).toBe('deny')
    expect(config.permission.task).toBe('deny')
    expect(config.agent).toEqual({
      general: { disable: true },
      explore: { disable: true },
      scout: { disable: true }
    })
    expect(config.permission.skill).toBe('ask')
  })

  it('delegates every side-effecting tool (incl. MCP) via a "*" catch-all, allowing safe reads', () => {
    // Without the "*" rule, opencode keys permissions by tool name and MCP/websearch/task tools are
    // unmatched → run silently. The wildcard forces them to prompt; read-only tools stay allow.
    const config = JSON.parse(
      buildOpencodeConfig({ type: 'custom', baseUrl: 'https://gw/v1', model: 'm' })
    )

    expect(config.permission['*']).toBe('ask')
    // Safe read-only tools run without prompting (parity with Claude's Ask mode).
    for (const tool of ['read', 'lsp']) {
      expect(config.permission[tool]).toBe('allow')
    }
    // Mutating/external tools are pinned to ask (and unlisted MCP tools fall through to "*" → ask),
    // while native Bash is removed independently of the Notebook bash_execute MCP tool.
    expect(config.permission.edit).toBe('ask')
    expect(config.permission.bash).toBe('deny')
    expect(config.permission.task).toBe('deny')
  })

  it('keeps delegation on even if the base config tried to disable it', () => {
    const config = JSON.parse(
      buildOpencodeConfig(
        { type: 'custom', baseUrl: 'https://gw/v1', model: 'm' },
        { permission: { '*': 'allow', edit: 'allow', extra: 'allow' } }
      )
    )

    // Our catch-all + read allowlist win over the base; unrelated base keys are preserved.
    expect(config.permission['*']).toBe('ask')
    expect(config.permission.read).toBe('allow')
    expect(config.permission.extra).toBe('allow')
  })

  it('merges onto the user config, preserving their providers and mcp', () => {
    const base = {
      $schema: 'https://opencode.ai/config.json',
      mcp: { local: { type: 'local', command: ['x'] } },
      provider: {
        'minimax-cn-coding-plan': { options: { apiKey: 'keep-me' } },
        anthropic: { options: { timeout: 5 }, models: { 'other-model': {} } }
      }
    }

    const config = JSON.parse(
      buildOpencodeConfig(
        {
          type: 'custom',
          baseUrl: 'https://gw.example/v1',
          model: 'deepseek-v4-pro',
          key: 'sk-secret'
        },
        base
      )
    )

    // The user's own provider and mcp block survive untouched.
    expect(config.mcp).toEqual(base.mcp)
    expect(config.provider['minimax-cn-coding-plan']).toEqual({ options: { apiKey: 'keep-me' } })
    // Our additions merge into their anthropic block without dropping their existing keys.
    expect(config.provider.anthropic.options).toEqual({
      timeout: 5,
      baseURL: 'https://gw.example/v1',
      apiKey: '{env:OPENCODE_APP_API_KEY}'
    })
    expect(config.provider.anthropic.models).toEqual({ 'other-model': {}, 'deepseek-v4-pro': {} })
    expect(config.model).toBe('anthropic/deepseek-v4-pro')
  })

  it('maps an openai (or both) provider to an @ai-sdk/openai-compatible provider block', () => {
    const config = JSON.parse(
      buildOpencodeConfig({
        type: 'custom',
        baseUrl: 'https://gw/v1',
        model: 'gpt-x',
        key: 'k',
        apiEndpoints: ['chat-completions']
      })
    )

    expect(config.model).toBe('openai-compatible/gpt-x')
    expect(config.provider['openai-compatible'].npm).toBe('@ai-sdk/openai-compatible')
    expect(config.provider['openai-compatible'].options).toEqual({
      baseURL: 'https://gw/v1',
      apiKey: '{env:OPENCODE_APP_API_KEY}'
    })
    expect(config.provider['openai-compatible'].models).toEqual({ 'gpt-x': {} })
    // A 'both' provider prefers OpenAI on opencode (which supports both).
    const both = JSON.parse(
      buildOpencodeConfig({
        type: 'custom',
        baseUrl: 'https://gw/v1',
        model: 'm',
        apiEndpoints: ['messages', 'chat-completions']
      })
    )
    expect(both.model).toBe('openai-compatible/m')
  })

  it('declares image capability on the model when it supports image input', () => {
    // opencode strips image parts for a registered model that does not advertise vision, so a
    // multimodal model must carry the attachment capability and an image input modality.
    const config = JSON.parse(
      buildOpencodeConfig({
        type: 'custom',
        baseUrl: 'https://gw/v1',
        model: 'kimi-k3',
        key: 'k',
        apiEndpoints: ['chat-completions'],
        supportsImageInput: true
      })
    )

    expect(config.provider['openai-compatible'].models).toEqual({
      'kimi-k3': { attachment: true, modalities: { input: ['text', 'image'] } }
    })
  })

  it('leaves a text-only model without image capability', () => {
    const config = JSON.parse(
      buildOpencodeConfig({
        type: 'custom',
        baseUrl: 'https://gw/v1',
        model: 'deepseek-v4-flash',
        key: 'k',
        apiEndpoints: ['chat-completions'],
        supportsImageInput: false
      })
    )

    expect(config.provider['openai-compatible'].models).toEqual({ 'deepseek-v4-flash': {} })
  })

  it('declares the reasoning effort passed as the fourth argument on the model', () => {
    const config = JSON.parse(
      buildOpencodeConfig(
        { type: 'custom', baseUrl: 'https://gw/v1', model: 'm', key: 'k' },
        {},
        [],
        'medium'
      )
    )

    expect(config.provider.anthropic.models).toEqual({
      m: { options: { reasoningEffort: 'medium' } }
    })
  })

  it('uses the OpenAI base for a dual-endpoint vendor, not its Anthropic base (DeepSeek)', () => {
    const config = JSON.parse(
      buildOpencodeConfig({
        type: 'custom',
        baseUrl: 'https://api.deepseek.com/anthropic',
        chatCompletionsBaseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-v4-pro',
        key: 'sk-ds',
        apiEndpoints: ['messages', 'chat-completions']
      })
    )

    // 'both' → OpenAI on opencode, pointed at the vendor's exact OpenAI base (the
    // @ai-sdk/openai-compatible client appends /chat/completions), not the /anthropic route.
    expect(config.model).toBe('openai-compatible/deepseek-v4-pro')
    expect(config.provider['openai-compatible'].options.baseURL).toBe('https://api.deepseek.com/v1')
  })

  it('points a GLM dual-endpoint vendor at its verbatim OpenAI base (/api/paas/v4, not /v1)', () => {
    const config = JSON.parse(
      buildOpencodeConfig({
        type: 'custom',
        baseUrl: 'https://api.z.ai/api/anthropic',
        chatCompletionsBaseUrl: 'https://api.z.ai/api/paas/v4',
        model: 'glm-5.2',
        key: 'k',
        apiEndpoints: ['messages', 'chat-completions']
      })
    )

    // 'both' → OpenAI on opencode. The @ai-sdk/openai-compatible client appends /chat/completions to
    // baseURL, so it must be the vendor's exact versioned base — not a hard-coded /v1.
    expect(config.model).toBe('openai-compatible/glm-5.2')
    expect(config.provider['openai-compatible'].options.baseURL).toBe(
      'https://api.z.ai/api/paas/v4'
    )
  })

  it('normalizes a custom OpenAI root-with-path to <root>/v1', () => {
    const config = JSON.parse(
      buildOpencodeConfig({
        type: 'custom',
        baseUrl: 'https://host/proxy',
        model: 'm',
        apiEndpoints: ['chat-completions']
      })
    )

    expect(config.provider['openai-compatible'].options.baseURL).toBe('https://host/proxy/v1')
  })

  it('normalizes a custom OpenAI base to end at /v1 (no doubling)', () => {
    const rooted = JSON.parse(
      buildOpencodeConfig({
        type: 'custom',
        baseUrl: 'https://gw.example',
        model: 'm',
        apiEndpoints: ['chat-completions']
      })
    )
    expect(rooted.provider['openai-compatible'].options.baseURL).toBe('https://gw.example/v1')

    const withV1 = JSON.parse(
      buildOpencodeConfig({
        type: 'custom',
        baseUrl: 'https://gw.example/v1',
        model: 'm',
        apiEndpoints: ['chat-completions']
      })
    )
    expect(withV1.provider['openai-compatible'].options.baseURL).toBe('https://gw.example/v1')
  })

  it('omits model + models registration when the provider has no model', () => {
    const config = JSON.parse(buildOpencodeConfig({ type: 'custom' }))

    expect(config.model).toBeUndefined()
    expect(config.provider.anthropic.models).toBeUndefined()
    expect(config.provider.anthropic.options).toEqual({})
  })
})

it('prevents physical launch when delegated ownership admission fails', () => {
  const ordinarySpawn = vi.fn(() => ({}) as ChildProcessWithoutNullStreams)
  const ownedSpawn = vi.fn(() => {
    throw new Error('ownership receipt write failed')
  })
  const framework = createOpencodeFramework({
    platform: 'win32',
    sourceEnv: { PATH: 'C:\\bin' },
    spawnProcess: ordinarySpawn
  })
  const input = {
    executablePath: 'C:\\runtime\\opencode.exe',
    args: ['--trace'],
    env: { OWNED: 'yes' },
    spawnProcess: ownedSpawn
  }
  expect(() => framework.spawn(input)).toThrow('ownership receipt write failed')
  expect(ordinarySpawn).not.toHaveBeenCalled()
  expect(ownedSpawn).toHaveBeenCalledWith(
    input.executablePath,
    ['acp', '--trace'],
    expect.objectContaining({
      env: expect.objectContaining({ OWNED: 'yes' }),
      stdio: 'pipe',
      windowsHide: true
    })
  )
})

it('requires verified desktop hooks before enabling managed Notebook routing', () => {
  const framework = createOpencodeFramework({
    notebookRoute: { endpoint: 'http://localhost', token: 'test', description: 'test' }
  })
  const ctx = { storageRoot: '/data', executablePath: '/runtime/opencode' }
  const provider = { type: 'custom', model: 'test' } as const
  expect(() => framework.prepareModelConfig(provider, ctx)).toThrow(
    'verified OpenCode desktop tools'
  )
  const config = framework.prepareModelConfig(provider, { ...ctx, openCodeDesktopTools: true })
  expect(config.configFiles?.some((file) => file.content === desktopToolsPlugin())).toBe(true)
  expect(config.configFiles?.some((file) => file.path.endsWith('notebook.mjs'))).toBe(true)
})
