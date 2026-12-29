import { nodeRuntimeEnvironmentEntries } from '../node-process-host'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client as ModelContextProtocolClient } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it, vi } from 'vitest'
import { Tiktoken } from 'js-tiktoken/lite'
import cl100kBase from 'js-tiktoken/ranks/cl100k_base'
import { z } from 'zod'

import {
  sanitizeAgentUserChoiceRequest,
  sanitizeAgentUserChoiceAnswer
} from '../../shared/elicitation'

import { HOST_SDK_SUBAGENT_OPERATION_IDS, hostSdkHelp } from '../host-sdk/help'
import {
  memoryAgentRememberMcpOutputSchema,
  memoryAgentRememberRequestSchema,
  memoryAgentSearchRequestSchema
} from '../../shared/memory'

// Transport behavior has dedicated integration coverage. Keep this MCP suite on the observable
// fetch boundary so long-running tool calls can be completed deterministically with fake timers.
vi.mock('../local-rpc-transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../local-rpc-transport')>()
  return {
    ...actual,
    fetchLongLivedLocalRpc: async function fetchLongLivedLocalRpc(
      ...args: Parameters<typeof actual.fetchLocalRpc>
    ): ReturnType<typeof actual.fetchLocalRpc> {
      return actual.fetchLocalRpc(...args)
    }
  }
})

import {
  BASH_EXECUTE_DOC,
  buildShellExecuteDoc,
  INSPECT_PACKAGES_DOC,
  MANAGE_ENVIRONMENTS_DOC,
  MANAGE_PACKAGES_DOC,
  NOTEBOOK_MCP_CONTROL_RESULT_LIMIT,
  NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT,
  NOTEBOOK_MCP_STATE_RESULT_LIMIT,
  REPL_EXECUTE_DOC,
  NOTEBOOK_RPC_TOOLS,
  NOTEBOOK_SYSTEM_PROMPT_APPEND,
  callNotebookRpc,
  buildNotebookToolContent,
  compactNotebookExecutionResult,
  compactBackgroundRunReceipt,
  compactBackgroundRunResult,
  compactNotebookStateResult,
  compactManagePackagesResult,
  compactInspectPackagesResult,
  compactListRuntimesResult,
  compactManageEnvironmentsResult,
  compactRuntimeBindingResult,
  compactShutdownResult,
  compactRestartResult,
  createNotebookMcpEnvironmentFromProcess,
  createNotebookMcpServer,
  createNotebookMcpServerConfig,
  notebookRpcToolsForEnvironment,
  resolveNotebookRpcFetch,
  serializeNotebookToolResult
} from './mcp-server'
import { NotebookLocalRpcServer } from './local-rpc-server'
import { HostViewImageError } from './host-view-image-service'
import { NotebookRunRepository } from './repository'
import { healthyNotebookMemoryPolicy } from './memory-policy.test-support'
import {
  NotebookRuntimeService,
  type NotebookExecutionRequest,
  type NotebookExecutionResult,
  type NotebookShellResult
} from './runtime-service'

const tokenizer = new Tiktoken(cl100kBase)

const rememberMemoryArguments = {
  content: 'Use channel A for this project.',
  analysis: {
    scope: 'project' as const,
    durability: 'cross-session' as const,
    evidence: 'project-observed' as const,
    subject: 'Microscopy channel',
    reason: 'Future sessions need the working channel.'
  }
}

const callRememberMemoryThroughMcp = async (
  rpcResult: Record<string, unknown>
): Promise<{
  result: Awaited<ReturnType<ModelContextProtocolClient['callTool']>>
  rpcCallCount: number
}> => {
  const environment = {
    endpoint: 'http://127.0.0.1:4567',
    token: 'secret-token',
    projectId: 'project-1',
    sessionId: 'session-1',
    workspaceCwd: '/workspace',
    memoryTools: true
  }
  const server = createNotebookMcpServer(environment)
  const client = new ModelContextProtocolClient({ name: 'notebook-test', version: '1.0.0' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  const originalFetch = globalThis.fetch
  const fetchRpc = vi.fn(
    async () =>
      ({
        ok: true,
        json: async () => ({ result: rpcResult })
      }) as Response
  )
  globalThis.fetch = fetchRpc as typeof fetch

  try {
    const result = await client.callTool({
      name: 'remember_memory',
      arguments: rememberMemoryArguments
    })
    return { result, rpcCallCount: fetchRpc.mock.calls.length }
  } finally {
    globalThis.fetch = originalFetch
    await client.close()
    await server.close()
  }
}

describe('notebook MCP server config', () => {
  it('builds an ACP stdio MCP server config scoped to the notebook runtime RPC endpoint', () => {
    const config = createNotebookMcpServerConfig({
      command: '/Applications/Open-Science.app/Contents/MacOS/Open-Science',
      entryPath: '/app/out/main/index.js',
      endpoint: 'http://127.0.0.1:4567',
      token: 'secret-token',
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      memoryTools: true
    })

    expect(config).toEqual({
      name: 'open-science-notebook',
      command: '/Applications/Open-Science.app/Contents/MacOS/Open-Science',
      args: ['/app/out/main/index.js', '--open-science-notebook-mcp'],
      env: [
        ...nodeRuntimeEnvironmentEntries(),
        { name: 'OPEN_SCIENCE_NOTEBOOK_RPC_ENDPOINT', value: 'http://127.0.0.1:4567' },
        { name: 'OPEN_SCIENCE_NOTEBOOK_RPC_TOKEN', value: 'secret-token' },
        { name: 'OPEN_SCIENCE_NOTEBOOK_PROJECT_ID', value: 'default-project' },
        { name: 'OPEN_SCIENCE_NOTEBOOK_SESSION_ID', value: 'session-1' },
        { name: 'OPEN_SCIENCE_NOTEBOOK_WORKSPACE_CWD', value: '/workspace' },
        { name: 'OPEN_SCIENCE_NOTEBOOK_MEMORY_TOOLS', value: '1' }
      ]
    })
  })

  it('accepts legacy projectName but rejects conflicting project environment values', () => {
    const base = {
      OPEN_SCIENCE_NOTEBOOK_RPC_ENDPOINT: 'http://127.0.0.1:4567',
      OPEN_SCIENCE_NOTEBOOK_RPC_TOKEN: 'secret-token',
      OPEN_SCIENCE_NOTEBOOK_SESSION_ID: 'session-1',
      OPEN_SCIENCE_NOTEBOOK_WORKSPACE_CWD: '/workspace'
    }
    expect(
      createNotebookMcpEnvironmentFromProcess({
        ...base,
        OPEN_SCIENCE_NOTEBOOK_PROJECT_NAME: 'legacy-project-id'
      }).projectId
    ).toBe('legacy-project-id')
    expect(() =>
      createNotebookMcpEnvironmentFromProcess({
        ...base,
        OPEN_SCIENCE_NOTEBOOK_PROJECT_ID: 'project-1',
        OPEN_SCIENCE_NOTEBOOK_PROJECT_NAME: 'renamed-project'
      })
    ).toThrow('Conflicting projectId and legacy projectName values.')
  })

  it('passes the Windows named-pipe path to the notebook MCP process', () => {
    const config = createNotebookMcpServerConfig({
      command: 'C:\\Open-Science.exe',
      entryPath: 'C:\\app\\main.js',
      endpoint: 'http://localhost',
      socketPath: '\\\\.\\pipe\\open-science-notebook',
      token: 'secret-token',
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: 'C:\\workspace',
      memoryTools: false
    })

    expect(config.env).toContainEqual({
      name: 'OPEN_SCIENCE_NOTEBOOK_RPC_SOCKET_PATH',
      value: '\\\\.\\pipe\\open-science-notebook'
    })
    expect(config.env).toContainEqual({
      name: 'OPEN_SCIENCE_NOTEBOOK_MEMORY_TOOLS',
      value: '0'
    })
  })

  it('serializes the immutable shell binding into the capability process', () => {
    const binding = {
      kind: 'wsl2-bash' as const,
      profileId: 'profile-1',
      distro: 'Ubuntu-22.04',
      user: 'researcher'
    }
    const config = createNotebookMcpServerConfig({
      command: 'Open-Science.exe',
      entryPath: 'main.js',
      endpoint: 'http://localhost',
      token: 'secret-token',
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: 'C:\\workspace',
      memoryTools: false,
      shellRuntime: binding
    })

    expect(config.env).toContainEqual({
      name: 'OPEN_SCIENCE_NOTEBOOK_SHELL_RUNTIME',
      value: JSON.stringify(binding)
    })
    expect(
      createNotebookMcpEnvironmentFromProcess({
        OPEN_SCIENCE_NOTEBOOK_RPC_ENDPOINT: 'http://localhost',
        OPEN_SCIENCE_NOTEBOOK_RPC_TOKEN: 'secret-token',
        OPEN_SCIENCE_NOTEBOOK_PROJECT_ID: 'default-project',
        OPEN_SCIENCE_NOTEBOOK_SESSION_ID: 'session-1',
        OPEN_SCIENCE_NOTEBOOK_WORKSPACE_CWD: 'C:\\workspace',
        OPEN_SCIENCE_NOTEBOOK_SHELL_RUNTIME: JSON.stringify(binding)
      }).shellRuntime
    ).toEqual(binding)
  })

  it('advertises memory tools only to an eligible main-agent environment', () => {
    const base = {
      endpoint: 'http://127.0.0.1:4567',
      token: 'token',
      projectId: 'project',
      sessionId: 'session',
      workspaceCwd: '/workspace'
    }
    expect(
      notebookRpcToolsForEnvironment({ ...base, memoryTools: true }).map(({ name }) => name)
    ).toEqual(
      expect.arrayContaining(['list_memory_categories', 'search_memories', 'remember_memory'])
    )
    expect(
      notebookRpcToolsForEnvironment({ ...base, memoryTools: false }).map(({ name }) => name)
    ).not.toEqual(
      expect.arrayContaining(['list_memory_categories', 'search_memories', 'remember_memory'])
    )
  })

  it('keeps notebook instructions scoped to the notebook tools', () => {
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain(
      'only applies when using open-science-notebook tools'
    )
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('OPEN_SCIENCE_RUNTIME_DIR')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain('~/.open-science/runtime/')
    // The prompt guides relative writes to the working directory rather than a guessed absolute path.
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('`notebookPath` is Notebook-relative.')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain(
      '~/.open-science/notebooks/default-project/<sessionId>/'
    )
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('workingFiles')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain(
      'The notebook runtime does not classify files for you'
    )
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('not a verdict')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain(
      '`stale` means a tracked dependency changed since the run'
    )
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain(
      'does not mean failure or incorrect captured output'
    )
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('write_artifact_file')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('open-science-artifacts')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain(
      '`open-science-artifacts.write_artifact_file`'
    )
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('kind:"localPath"')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain(
      'for binary final outputs, read base64 content'
    )
    // write_artifact_file now resolves a relative name against the notebook data dir, so the guidance
    // must steer the model to the saved relative filename — not to a rebuilt absolute path. Guard the
    // old "use an ABSOLUTE path" / "will not resolve a bare relative name" wording from regressing.
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('saved relative filename')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('producerRunId')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('source: {kind:"localPath",path}')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain('use an ABSOLUTE path')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain('will not resolve a bare relative name')
  })

  it('keeps retry decisions tied to side effects without a global kernel failure stop rule', () => {
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toMatch(/stop Notebook tools/i)
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toMatch(/retry at most once/i)
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('check possible side effects before retrying')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('absent means unknown')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain('then revise/rerun')
  })

  it('directs agents to concise Host SDK help without prefetching every topic', () => {
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('`repl_execute` call forms')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain('role-aware catalog')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain('host.sendFrameMessage(')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain('host.send_message(')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain('{task')

    expect(REPL_EXECUTE_DOC).toContain("host.help('delegate')")
    expect(REPL_EXECUTE_DOC).toMatch(/do not prefetch.*topics/i)
    expect(REPL_EXECUTE_DOC).toContain("return JSON.stringify(await host.help('topic'))")
    expect(REPL_EXECUTE_DOC).toContain('catalog visibility does not grant access')
    expect(REPL_EXECUTE_DOC).toContain('History does not restore variables')
    expect(REPL_EXECUTE_DOC).toContain('never probe old names or replay side effects')
    expect(REPL_EXECUTE_DOC).toContain('host.viewImage({ path: "inputs/example.png" })')
    expect(REPL_EXECUTE_DOC).toContain('host.readPdfPage({ path: "inputs/report.pdf", page: 3')
    expect(REPL_EXECUTE_DOC).toContain('empty text is not visual evidence')
    expect(REPL_EXECUTE_DOC).toContain('Omit profile to inherit the parent')
  })

  it('does not inject a 4000-character output instruction into agent guidance', () => {
    const agentGuidance = [
      NOTEBOOK_SYSTEM_PROMPT_APPEND,
      ...NOTEBOOK_RPC_TOOLS.map((tool) => tool.description)
    ].join('\n')

    expect(agentGuidance).not.toMatch(/\b4,?000\b/)
    expect(REPL_EXECUTE_DOC).toContain(
      'Transfer large data via process.env.OPEN_SCIENCE_HANDOFF_DIR'
    )
    expect(REPL_EXECUTE_DOC).toContain('shared with Python/R')
    expect(REPL_EXECUTE_DOC).not.toContain('Do not echo large data')
  })

  it('directs the agent to run code as one notebook_execute call per cell', () => {
    // The single-step execute tool keeps each cell to one permission prompt and one activity row,
    // instead of the old begin/append/finish/run streaming sequence.
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('notebook_execute')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain('append code deltas')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toContain('finish the cell')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('Repeat kernelSkillIds for dependent cells')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('call Skills directly')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('never import')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).not.toMatch(/host registry|injected exports|live kernel/i)
    const executeTool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'notebook_execute')
    expect(executeTool?.description).toContain('producerRunId')
  })

  it('exposes only the single-step execute tool for writing and running code', () => {
    const toolNames = NOTEBOOK_RPC_TOOLS.map((tool) => tool.name)

    expect(toolNames).toContain('notebook_execute')
    expect(toolNames).not.toContain('notebook_begin_code_cell')
    expect(toolNames).not.toContain('notebook_append_code_cell')
    expect(toolNames).not.toContain('notebook_finish_code_cell')
    expect(toolNames).not.toContain('notebook_run_cell')
  })

  it('locks the complete Notebook MCP capability inventory', () => {
    expect(NOTEBOOK_RPC_TOOLS.map((tool) => tool.name)).toEqual([
      'request_session_secret',
      'ask_user_question',
      'notebook_execute',
      'background_run',
      'repl_execute',
      'bash_execute',
      'request_network_access',
      'notebook_state',
      'list_authorized_directories',
      'list_notebook_runtimes',
      'notebook_bind_runtime',
      'notebook_switch_runtime',
      'notebook_restart',
      'notebook_shutdown',
      'inspect_packages',
      'manage_packages',
      'manage_environments',
      'list_memory_categories',
      'search_memories',
      'remember_memory'
    ])
  })

  it('requires a trusted block record and an access purpose', () => {
    const tool = NOTEBOOK_RPC_TOOLS.find(
      (candidate) => candidate.name === 'request_network_access'
    )!
    expect(
      z.object(tool.inputSchema).safeParse({ hostname: 'example.org', reason: 'Download data' })
        .success
    ).toBe(false)
    expect(
      z.object(tool.inputSchema).safeParse({ recordId: 'trusted-record', reason: 'Download data' })
        .success
    ).toBe(true)
  })

  it.each(['aborted', 'user-decision', 'approval-surface-unavailable'])(
    'preserves network decision information in the agent result: %s',
    async (decisionSource) => {
      const result = {
        hostname: 'data.example.org',
        status: decisionSource === 'approval-surface-unavailable' ? 'unavailable' : 'denied',
        decisionSource,
        message: 'Decision-specific recovery information.'
      }
      const server = createNotebookMcpServer({
        endpoint: 'http://127.0.0.1:4567',
        token: 'secret-token',
        projectId: 'default-project',
        sessionId: 'session-1',
        workspaceCwd: '/workspace'
      })
      const client = new ModelContextProtocolClient({
        name: 'network-result-test',
        version: '1.0.0'
      })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const originalFetch = globalThis.fetch
      globalThis.fetch = vi.fn(
        async () =>
          new Response(JSON.stringify({ result }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
      ) as typeof fetch
      try {
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
        const delivered = await client.callTool({
          name: 'request_network_access',
          arguments: {
            recordId: 'trusted-record',
            reason: 'Download the dataset.'
          }
        })
        expect(delivered.content).toEqual([{ type: 'text', text: JSON.stringify(result, null, 2) }])
      } finally {
        globalThis.fetch = originalFetch
        await client.close()
        await server.close()
      }
    }
  )

  it.each([
    ['request_network_access', 'decision'],
    ['request_network_access', 'cancellation'],
    ['bash_execute', 'decision'],
    ['bash_execute', 'cancellation']
  ])(
    'keeps %s approval pending past the MCP inactivity timeout until %s',
    async (toolName, outcome) => {
      const server = createNotebookMcpServer({
        endpoint: 'http://127.0.0.1:4567',
        token: 'secret-token',
        projectId: 'default-project',
        sessionId: 'session-1',
        workspaceCwd: '/workspace'
      })
      const client = new ModelContextProtocolClient({ name: 'network-wait-test', version: '1.0.0' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      const originalFetch = globalThis.fetch
      const cancellation = new AbortController()
      let rpcSignal: AbortSignal | null | undefined
      let finishRpc: ((response: Response) => void) | undefined
      globalThis.fetch = vi.fn(
        (_input, init) =>
          new Promise<Response>((resolve, reject) => {
            finishRpc = resolve
            rpcSignal = init?.signal
            rpcSignal?.addEventListener('abort', () => reject(new Error('RPC cancelled')), {
              once: true
            })
          })
      )
      vi.useFakeTimers()
      let failure: unknown
      const onprogress = vi.fn()
      const call = client
        .callTool(
          {
            name: toolName,
            arguments:
              toolName === 'bash_execute'
                ? { command: 'sample-client request' }
                : {
                    recordId: 'trusted-record',
                    reason: 'Read the fixture.'
                  }
          },
          undefined,
          { onprogress, signal: cancellation.signal, timeout: 60_000, resetTimeoutOnProgress: true }
        )
        .catch((error) => {
          failure = error
        })
      try {
        await vi.advanceTimersByTimeAsync(61_000)
        expect(failure).toBeUndefined()
        expect(onprogress).toHaveBeenCalledTimes(2)
        if (outcome === 'cancellation') {
          cancellation.abort()
          await call
          await vi.advanceTimersByTimeAsync(0)
          expect(failure).toBeDefined()
          expect(rpcSignal?.aborted).toBe(true)
        } else {
          finishRpc?.(
            new Response(JSON.stringify({ result: { status: 'allowed' } }), { status: 200 })
          )
          await expect(call).resolves.toMatchObject({ content: [{ type: 'text' }] })
        }
        await vi.advanceTimersByTimeAsync(60_000)
        expect(onprogress).toHaveBeenCalledTimes(2)
      } finally {
        finishRpc?.(new Response(JSON.stringify({ result: { status: 'denied' } }), { status: 200 }))
        await call
        vi.useRealTimers()
        globalThis.fetch = originalFetch
        await client.close()
        await server.close()
      }
    }
  )

  it('exposes bounded memory discovery, search, and append-only agent tools', () => {
    const tools = Object.fromEntries(NOTEBOOK_RPC_TOOLS.map((tool) => [tool.name, tool]))

    expect(tools.list_memory_categories?.method).toBe('memoryListCategories')
    expect(tools.search_memories?.method).toBe('memorySearch')
    expect(tools.remember_memory?.method).toBe('memoryRemember')
    expect(tools.remember_memory?.description).toContain('durable')
    expect(tools.remember_memory?.description).toContain('current project')
    expect(tools.remember_memory?.description).toContain('Do not retry')
    expect(tools.remember_memory?.description).toContain('hidden agent-specific memory directories')
    expect(tools.search_memories?.inputSchema).toBe(memoryAgentSearchRequestSchema.shape)
    expect(tools.remember_memory?.inputSchema).toBe(memoryAgentRememberRequestSchema.shape)
    expect(tools.remember_memory?.outputSchema).toBe(memoryAgentRememberMcpOutputSchema)
    expect(tools.list_memory_categories?.mapResult).toBeUndefined()
    expect(tools.search_memories?.mapResult).toBeUndefined()
    expect(tools.remember_memory?.mapResult).toBeUndefined()
    expect(NOTEBOOK_RPC_TOOLS.map((tool) => tool.name)).not.toEqual(
      expect.arrayContaining(['update_memory', 'forget_memory', 'set_memory_enabled'])
    )
  })

  it('exposes WSL setup tools only to an explicitly scoped setup Session', () => {
    const environment = {
      endpoint: 'http://127.0.0.1:4567',
      token: 'secret-token',
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      memoryTools: true
    }
    const names = (wslSetupTools: boolean): string[] =>
      notebookRpcToolsForEnvironment({ ...environment, wslSetupTools }).map(({ name }) => name)

    expect(names(false)).not.toEqual(expect.arrayContaining(['wsl_setup_diagnostics']))
    expect(names(true)).toEqual(
      expect.arrayContaining([
        'wsl_setup_diagnostics',
        'wsl_setup_install_platform',
        'wsl_setup_install_recommended_distro',
        'wsl_setup_select_profile',
        'wsl_setup_open_terminal'
      ])
    )
    expect(names(true)).not.toEqual(expect.arrayContaining(['wsl_setup_activate']))
  })

  it('publishes object output schemas compatible with the default MCP dialect', async () => {
    const environment = {
      endpoint: 'http://127.0.0.1:4567',
      token: 'secret-token',
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      memoryTools: true
    }
    const server = createNotebookMcpServer(environment)
    const client = new ModelContextProtocolClient({ name: 'notebook-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    try {
      const { tools } = await client.listTools()
      for (const name of ['list_authorized_directories', 'remember_memory']) {
        const schema = tools.find((tool) => tool.name === name)?.outputSchema
        expect(schema).toMatchObject({ type: 'object' })
        expect(schema).not.toHaveProperty('$schema')
      }
    } finally {
      await client.close()
      await server.close()
    }
  })

  it('returns a created memory through the real MCP client and calls RPC once', async () => {
    const { result, rpcCallCount } = await callRememberMemoryThroughMcp({
      status: 'created',
      memory: {
        id: 'entry-1',
        categoryId: null,
        categoryName: null,
        scope: 'project',
        content: 'Use channel A for this project.',
        revision: 1,
        provenance: { origin: 'agent', agentId: 'agent-1' },
        updatedAt: 3
      }
    })

    expect(result.content).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('_zod') })])
    )
    expect(result.isError).not.toBe(true)
    expect(result.structuredContent).toEqual({
      status: 'created',
      memory: {
        id: 'entry-1',
        categoryId: null,
        categoryName: null,
        scope: 'project',
        content: 'Use channel A for this project.',
        revision: 1,
        provenance: { origin: 'agent', agentId: 'agent-1' },
        updatedAt: 3
      }
    })
    expect(rpcCallCount).toBe(1)
  })

  it('returns an existing memory through the real MCP client', async () => {
    const { result, rpcCallCount } = await callRememberMemoryThroughMcp({
      status: 'existing',
      memory: {
        id: 'entry-1',
        categoryId: null,
        categoryName: null,
        scope: 'project',
        content: 'Use channel A for this project.',
        revision: 1,
        provenance: { origin: 'agent', agentId: 'agent-1' },
        updatedAt: 3
      }
    })

    expect(result.content).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('_zod') })])
    )
    expect(result.isError).not.toBe(true)
    expect(result.structuredContent).toEqual({
      status: 'existing',
      memory: {
        id: 'entry-1',
        categoryId: null,
        categoryName: null,
        scope: 'project',
        content: 'Use channel A for this project.',
        revision: 1,
        provenance: { origin: 'agent', agentId: 'agent-1' },
        updatedAt: 3
      }
    })
    expect(rpcCallCount).toBe(1)
  })

  it('returns rejected memory writes as structured non-retryable MCP errors', async () => {
    const environment = {
      endpoint: 'http://127.0.0.1:4567',
      token: 'secret-token',
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      memoryTools: true
    }
    const server = createNotebookMcpServer(environment)
    const client = new ModelContextProtocolClient({ name: 'notebook-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn(
      async () =>
        ({
          ok: true,
          json: async () => ({
            result: {
              status: 'rejected',
              retryable: false,
              code: 'invalid_analysis',
              reason: 'The note does not describe durable project knowledge.'
            }
          })
        }) as Response
    ) as typeof fetch

    try {
      const result = await client.callTool({
        name: 'remember_memory',
        arguments: {
          content: 'Temporary output',
          analysis: {
            scope: 'project',
            durability: 'cross-session',
            evidence: 'project-observed',
            subject: 'Temporary output',
            reason: 'This should be rejected by the service.'
          }
        }
      })

      expect(result.isError).toBe(true)
      expect(result.structuredContent).toEqual({
        status: 'rejected',
        retryable: false,
        code: 'invalid_analysis',
        reason: 'The note does not describe durable project knowledge.'
      })
      expect(result.content).toEqual([
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('The note does not describe durable project knowledge.')
        })
      ])
    } finally {
      globalThis.fetch = originalFetch
      await client.close()
      await server.close()
    }
  })

  it('exposes manage_environments and explains named environments are separate namespaces', () => {
    const toolNames = NOTEBOOK_RPC_TOOLS.map((tool) => tool.name)
    expect(toolNames).toContain('manage_environments')

    const environment = NOTEBOOK_RPC_TOOLS.find((tool) => tool.name === 'manage_environments')
    expect(environment?.description).toContain('separate')
    expect(REPL_EXECUTE_DOC).toContain('process.env.OPEN_SCIENCE_HANDOFF_DIR')
    expect(REPL_EXECUTE_DOC).not.toContain('./handoff/')
  })
})

describe('ask_user_question tool', () => {
  const tool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'ask_user_question')

  it('publishes optional trade-off annotations and preserves all four combinations', () => {
    const schema = z.object(tool!.inputSchema)
    expect(z.toJSONSchema(schema)).toMatchObject({
      properties: {
        questions: {
          items: {
            properties: {
              options: {
                items: {
                  required: ['label'],
                  properties: {
                    description: {
                      type: 'string',
                      description: 'Additional context when the label alone is unclear.'
                    },
                    pros: {
                      type: 'string',
                      maxLength: 4000,
                      description:
                        "One concrete advantage of choosing this option for the user's task. Omit if not applicable."
                    },
                    cons: {
                      type: 'string',
                      maxLength: 4000,
                      description:
                        'One concrete cost, limitation, or prerequisite of choosing this option. Omit if not applicable.'
                    }
                  }
                }
              }
            }
          }
        }
      }
    })
    expect(tool!.description).toContain('Include pros/cons only for meaningful trade-offs.')
    expect(tool!.description).toContain("Use the user's language and omit unsupported claims.")
    const options = [
      { label: 'Both', description: 'Context', pros: 'Benefit', cons: 'Cost' },
      { label: 'Pros only', pros: 'Benefit' },
      { label: 'Cons only', cons: 'Cost' },
      { label: 'Neither' }
    ]
    const question = { question: 'Which approach?', kind: 'single-select', options }
    expect(schema.parse({ questions: [question] })).toEqual({ questions: [question] })
    expect(
      sanitizeAgentUserChoiceRequest({ sessionId: 'session-1', questions: [question] })
    ).toEqual({ sessionId: 'session-1', questions: [question] })
    for (const field of ['description', 'pros', 'cons'] as const) {
      for (const invalid of [[], '  ', 'x'.repeat(4001), null, 42]) {
        const questions = [
          { ...question, options: [{ label: 'A', [field]: invalid }, { label: 'B' }] }
        ]
        expect(schema.safeParse({ questions }).success).toBe(false)
        expect(
          sanitizeAgentUserChoiceRequest({ sessionId: 'session-1', questions })
        ).toBeUndefined()
      }
      const boundaryQuestions = [
        { ...question, options: [{ label: 'A', [field]: 'x'.repeat(4000) }, { label: 'B' }] }
      ]
      expect(schema.safeParse({ questions: boundaryQuestions }).success).toBe(true)
      expect(
        sanitizeAgentUserChoiceRequest({ sessionId: 'session-1', questions: boundaryQuestions })
      ).toBeDefined()
      if (field !== 'description') {
        const paddedQuestions = [
          {
            ...question,
            options: [{ label: 'A', [field]: `  ${'x'.repeat(4000)}  ` }, { label: 'B' }]
          }
        ]
        const parsed = schema.parse({ questions: paddedQuestions })
        expect(
          sanitizeAgentUserChoiceRequest({ sessionId: 'session-1', questions: paddedQuestions })
        ).toEqual({ sessionId: 'session-1', ...parsed })
      }
      const questions = [
        { ...question, options: [{ label: 'A', [field]: '  text  ' }, { label: 'B' }] }
      ]
      expect(schema.parse({ questions })).toMatchObject({
        questions: [{ options: [{ [field]: 'text' }, { label: 'B' }] }]
      })
      expect(
        sanitizeAgentUserChoiceRequest({ sessionId: 'session-1', questions })?.questions[0]
          .options[0][field]
      ).toBe('text')
    }
  })

  it('accepts 1-3 compact questions', () => {
    expect(tool).toBeDefined()
    expect(tool?.method).toBe('requestUserInput')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('ask_user_question')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('materially different interpretations')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('`ask_user_question` first')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('all 1-3 known questions in one call')
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('do not inspect or use other tools first')

    const schema = z.object(tool?.inputSchema ?? {})
    const option = (label: string): { label: string; description: string } => ({
      label,
      description: `${label} details`
    })

    expect(
      schema.parse({
        questions: [
          {
            question: 'Which path should I take?',
            header: 'Approach',
            options: [option('Minimal'), option('Expanded')]
          },
          {
            question: 'Which output should I produce?',
            header: 'Output',
            options: [option('Notebook'), option('Report')]
          }
        ]
      })
    ).toEqual({
      questions: [
        {
          question: 'Which path should I take?',
          header: 'Approach',
          kind: 'single-select',
          options: [option('Minimal'), option('Expanded')]
        },
        {
          question: 'Which output should I produce?',
          header: 'Output',
          kind: 'single-select',
          options: [option('Notebook'), option('Report')]
        }
      ]
    })
    expect(() =>
      schema.parse({
        questions: [
          {
            question: 'Which path?',
            options: Array.from({ length: 17 }, (_, index) => option(String(index)))
          }
        ]
      })
    ).toThrow()
    expect(() =>
      schema.parse({
        questions: [
          { question: 'One?', options: [option('A'), option('B')] },
          { question: 'Two?', options: [option('A'), option('B')] },
          { question: 'Three?', options: [option('A'), option('B')] },
          { question: 'Four?', options: [option('A'), option('B')] }
        ]
      })
    ).toThrow()
  })

  it.each([5, 16])(
    'preserves all %i options and explicit multi-select through the RPC contract',
    (count) => {
      const question = {
        question: 'Which outputs?',
        kind: 'multi-select' as const,
        options: Array.from({ length: count }, (_, index) => ({ label: `Option ${index + 1}` }))
      }
      const parsed = z.object(tool!.inputSchema).parse({ questions: [question] })
      expect(parsed).toEqual({ questions: [question] })
      expect(sanitizeAgentUserChoiceRequest({ sessionId: 'session-1', ...parsed })).toEqual({
        sessionId: 'session-1',
        questions: [question]
      })
      expect(tool!.description).toContain('2-16')
    }
  )

  it('keeps legacy single-choice input unchanged and rejects invalid mode/capacity', () => {
    const question = { question: 'Which outputs?', options: [{ label: 'A' }, { label: 'B' }] }
    const request = { sessionId: 'session-1', questions: [question] }
    expect(sanitizeAgentUserChoiceRequest(request)).toEqual(request)
    for (const kind of ['text', 'multiple', true, 1, null]) {
      expect(
        z.object(tool!.inputSchema).safeParse({ questions: [{ ...question, kind }] }).success
      ).toBe(false)
      expect(
        sanitizeAgentUserChoiceRequest({ ...request, questions: [{ ...question, kind }] })
      ).toBeUndefined()
    }
    expect(
      sanitizeAgentUserChoiceRequest({
        ...request,
        questions: [
          { ...question, options: Array.from({ length: 17 }, (_, i) => ({ label: String(i) })) }
        ]
      })
    ).toBeUndefined()
    expect(
      sanitizeAgentUserChoiceRequest({
        ...request,
        questions: [{ ...question, kind: 'single-select' }]
      })?.questions[0].kind
    ).toBe('single-select')
  })

  it('exposes non-blank constraints to schema-level validation and keeps sanitize as the semantic boundary', () => {
    const emitted = z.toJSONSchema(z.object(tool!.inputSchema))
    const questionItems = (
      emitted.properties?.questions as { items?: { properties?: Record<string, unknown> } }
    ).items?.properties
    const optionItems = (
      questionItems?.options as { items?: { properties?: Record<string, unknown> } }
    ).items?.properties
    // Pi validates the emitted JSON Schema before its permission hook, so a whitespace-only
    // required string fails without reaching the app. Optional fields stay pattern-free to fit
    // the static context budget; zod and the sanitizer still reject them.
    expect((questionItems?.question as { pattern?: string }).pattern).toBe('\\S')
    expect((optionItems?.label as { pattern?: string }).pattern).toBe('\\S')

    const schema = z.object(tool!.inputSchema)
    const malformed = [
      // Whitespace-only strings: JSON Schema pattern and the zod chain both reject.
      { question: '   ', options: [{ label: 'A' }, { label: 'B' }] },
      { question: 'Pick?', header: ' ', options: [{ label: 'A' }, { label: 'B' }] },
      { question: 'Pick?', options: [{ label: ' ' }, { label: 'B' }] },
      { question: 'Pick?', options: [{ label: 'A', description: ' ' }, { label: 'B' }] },
      // Duplicate labels are unexpressible in JSON Schema; both layers must reject them.
      { question: 'Pick?', options: [{ label: 'A' }, { label: 'A' }] }
    ]
    for (const question of malformed) {
      expect(schema.safeParse({ questions: [question] }).success).toBe(false)
      expect(
        sanitizeAgentUserChoiceRequest({ sessionId: 'session-1', questions: [question] })
      ).toBeUndefined()
    }
  })

  it('validates multiple answers without losing label boundaries or custom text', () => {
    const labels = ['A, B', 'A', 'Quote " and newline\nend']
    const question = {
      question: 'Which outputs?',
      kind: 'multi-select' as const,
      options: labels.map((label) => ({ label }))
    }
    expect(sanitizeAgentUserChoiceAnswer(question, [...labels].reverse())).toEqual(labels)
    expect(sanitizeAgentUserChoiceAnswer(question, [labels[0]])).toEqual([labels[0]])
    expect(sanitizeAgentUserChoiceAnswer(question, ' Custom answer ')).toBe('Custom answer')
    for (const value of [[], ['unknown'], [labels[0], labels[0]], [1]]) {
      expect(sanitizeAgentUserChoiceAnswer(question, value)).toBeUndefined()
    }
    expect(
      sanitizeAgentUserChoiceAnswer({ ...question, kind: 'single-select' }, labels)
    ).toBeUndefined()
  })

  it('returns only the choice outcome within the shared control-tool result budget', () => {
    expect(
      tool?.mapResult?.(
        { action: 'answered', answer: 'Minimal', internal: 'must not reach the agent' },
        {}
      )
    ).toEqual({ action: 'answered', answer: 'Minimal' })
    expect(tool?.resultLimitChars).toBe(NOTEBOOK_MCP_CONTROL_RESULT_LIMIT)
  })
})

describe('notebook_execute tool', () => {
  const tool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'notebook_execute')

  it('rejects omitted arguments before execution and accepts a corrected code object', async () => {
    const server = createNotebookMcpServer({
      endpoint: 'http://127.0.0.1:4567',
      token: 'test-token',
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: '/workspace'
    })
    const client = new ModelContextProtocolClient({ name: 'argument-repro', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const fetchRpc = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ result: { status: 'success', stdout: '42' } }))
      )
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const catalog = await client.listTools()
      expect(
        catalog.tools.find(({ name }) => name === 'notebook_execute')?.inputSchema
      ).toMatchObject({
        type: 'object',
        properties: { code: { type: 'string' } },
        required: ['code']
      })

      const rejected = await client.callTool({ name: 'notebook_execute' })
      expect(rejected).toMatchObject({
        isError: true,
        content: [
          { type: 'text', text: expect.stringContaining('expected object, received undefined') }
        ]
      })
      expect(fetchRpc).not.toHaveBeenCalled()

      const corrected = await client.callTool({
        name: 'notebook_execute',
        arguments: { code: 'print(42)' }
      })
      expect(corrected.isError).not.toBe(true)
      expect(fetchRpc).toHaveBeenCalledTimes(1)
      expect(JSON.parse(String(fetchRpc.mock.calls[0]?.[1]?.body))).toMatchObject({
        method: 'execute',
        params: { code: 'print(42)' }
      })
    } finally {
      fetchRpc.mockRestore()
      await client.close()
      await server.close()
    }
  })

  it.each([
    ['Notebook execution turn ended before request admission.', 'Do not retry in this turn'],
    ['WSL_SETUP_DIAGNOSTICS_STALE', 'then retry once'],
    ['Notebook Runtime binding does not match its pending host admission.', 'Do not retry']
  ])('chooses the 409 next step from the conflict: %s', async (error, nextStep) => {
    const server = createNotebookMcpServer({
      endpoint: 'http://127.0.0.1:4567',
      token: 'test-token',
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: '/workspace'
    })
    const client = new ModelContextProtocolClient({ name: 'conflict-repro', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const fetchRpc = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ error }), { status: 409 }))
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const result = await client.callTool({
        name: 'notebook_execute',
        arguments: { code: 'print(42)' }
      })
      const text = (result.content as { text: string }[])[0]!.text
      expect(text).toContain(`${error}\n`)
      expect(text).toContain(nextStep)
    } finally {
      fetchRpc.mockRestore()
      await client.close()
      await server.close()
    }
  })

  it.each([
    ['NOTEBOOK_EXECUTION_REQUIRES_USER_ACTION: Execution was stopped.', 'send a new message'],
    [
      'Notebook execution declined: this code requires one-time approval.',
      'Wait for the user to authorize a different action.'
    ],
    ['Notebook runtime selection declined.', 'Wait for the user to authorize a different action.']
  ])(
    'does not suggest retry for a stopped or declined Notebook action: %s',
    async (error, guidance) => {
      const server = createNotebookMcpServer({
        endpoint: 'http://127.0.0.1:4567',
        token: 'test-token',
        projectId: 'project-1',
        sessionId: 'session-1',
        workspaceCwd: '/workspace'
      })
      const client = new ModelContextProtocolClient({ name: 'notebook-stop', version: '1.0.0' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const fetchRpc = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(JSON.stringify({ error }), { status: 500 }))
      try {
        await server.connect(serverTransport)
        await client.connect(clientTransport)
        const result = await client.callTool({
          name: 'notebook_execute',
          arguments: { code: 'print(42)' }
        })
        expect(result.isError).toBe(true)
        const text = (result.content as { text: string }[])[0]!.text
        expect(text).toContain(guidance)
        expect(text).not.toMatch(/retrying once|retry once/i)
      } finally {
        fetchRpc.mockRestore()
        await client.close()
        await server.close()
      }
    }
  )

  it('returns memory refusals as errors from the originating MCP tools', async () => {
    const environment = {
      endpoint: 'http://127.0.0.1:4567',
      token: 'test-token',
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: '/workspace'
    }
    const server = createNotebookMcpServer(environment)
    const client = new ModelContextProtocolClient({ name: 'memory-refusal', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const fetchRpc = vi.spyOn(globalThis, 'fetch')
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      for (const [name, args, code] of [
        ['notebook_execute', { code: '1' }, 'NOTEBOOK_MEMORY_PRESSURE'],
        ['notebook_execute', { language: 'r', code: '1' }, 'NOTEBOOK_MEMORY_UNAVAILABLE'],
        ['repl_execute', { code: '1' }, 'NOTEBOOK_MEMORY_PRESSURE'],
        ['bash_execute', { command: 'pwd' }, 'NOTEBOOK_MEMORY_UNAVAILABLE']
      ] as const) {
        const error = {
          code,
          message: 'Execution was not started.',
          recovery: {
            execution: 'not-started',
            retryAfter: 'runtime-ready',
            guidance:
              'Report the failure and wait for a new user request before retrying Notebook execution.'
          }
        }
        fetchRpc.mockResolvedValueOnce(new Response(JSON.stringify({ error }), { status: 409 }))
        const result = await client.callTool({ name, arguments: args })
        expect(result.isError).toBe(true)
        expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual(error)
      }
    } finally {
      fetchRpc.mockRestore()
      await client.close()
      await server.close()
    }
  })

  it('reports failed foreground cells and failed background Runs as tool errors', async () => {
    const server = createNotebookMcpServer({
      endpoint: 'http://127.0.0.1:4567',
      token: 'test-token',
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: '/workspace'
    })
    const client = new ModelContextProtocolClient({ name: 'run-failure', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const query = { action: 'query', runId: 'run-1' }
    const cases = [
      ['notebook_execute', { code: 'raise' }, { status: 'failed' }, true],
      ['notebook_execute', { language: 'r', code: 'x' }, { status: 'timeout' }, true],
      ['repl_execute', { code: 'x' }, { status: 'failed' }, true],
      ['bash_execute', { command: 'x' }, { status: 'timeout', exitCode: null }, true],
      [
        'bash_execute',
        { command: 'x' },
        { status: 'failed', exitCode: null, errorCode: 'shell-cleanup-incomplete' },
        true
      ],
      ['background_run', query, { run: { status: 'failed' } }, true],
      ['background_run', query, { run: { status: 'interrupted' } }, true],
      ['background_run', query, { run: { status: 'timeout' } }, true],
      ['background_run', query, { run: { status: 'completed', exitCode: 2 } }, true],
      ['background_run', query, { run: { status: 'cancelled' } }, false],
      ['notebook_execute', { code: 'ok' }, { status: 'completed' }, false],
      ['repl_execute', { code: 'x', background: true }, { status: 'failed', runId: 'run-1' }, false]
    ] as const
    const fetchRpc = vi.spyOn(globalThis, 'fetch')
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      for (const [name, args, result, failed] of cases) {
        fetchRpc.mockResolvedValueOnce(new Response(JSON.stringify({ result })))
        const response = await client.callTool({ name, arguments: args })
        expect(response.isError === true, JSON.stringify({ name, result })).toBe(failed)
      }
    } finally {
      fetchRpc.mockRestore()
      await client.close()
      await server.close()
    }
  })

  it('accepts an explicit background mode and documents its durable receipt lifecycle', () => {
    const schema = z.object(tool?.inputSchema ?? {})

    expect(schema.parse({ code: 'long_running()', background: true })).toEqual({
      code: 'long_running()',
      background: true
    })
    expect(schema.parse({ code: 'foreground()', background: false })).toEqual({
      code: 'foreground()',
      background: false
    })
    expect(tool?.description).toMatch(/save the returned runId/i)
    expect(tool?.description).toContain('dependency-point query guidance')
    expect(tool?.description).toContain('cancel with background_run')
    const receipt = {
      runId: 'run-1',
      executionType: 'python-notebook-run',
      projectId: 'project-1',
      sessionId: 'session-1',
      status: 'queued',
      acceptedAt: 123,
      lifecycleScope: 'app-process',
      submissionIdentity: 'submission-1'
    }
    expect(tool?.mapResult?.(receipt, { background: true })).toEqual({
      ...receipt,
      nextAction: expect.stringMatching(
        /Save runId.*exact runId.*non-blocking snapshot.*never scan Run history.*followUpDelivery.*suppressed.*follow-up Turn/
      )
    })
  })

  it('accepts an optional language enum defaulting to python when omitted', () => {
    expect(tool).toBeDefined()
    const schema = z.object(tool?.inputSchema ?? {})

    // Omitted language must still validate — python is the implicit default.
    expect(schema.parse({ code: 'print(1)' })).toEqual({ code: 'print(1)' })
    expect(schema.parse({ code: '1 + 1', language: 'r' })).toEqual({
      code: '1 + 1',
      language: 'r'
    })
    expect(() => schema.parse({ code: 'x', language: 'julia' })).toThrow()
  })

  it('accepts only stable kernel Skill IDs and never implementation descriptors', () => {
    const schema = z.object(tool?.inputSchema ?? {})

    expect(
      schema.parse({ code: 'public_add(2)', kernelSkillIds: ['registered-test-helper'] })
    ).toEqual({ code: 'public_add(2)', kernelSkillIds: ['registered-test-helper'] })
    expect(() =>
      schema.parse({
        code: 'public_add(2)',
        kernelSkillIds: [
          { id: 'registered-test-helper', path: '/tmp/kernel.py', source: 'x', digest: 'x' }
        ]
      })
    ).toThrow()
    expect(schema.parse({ code: 'public_add(2)', helperModules: ['legacy-name'] })).toEqual({
      code: 'public_add(2)'
    })
    expect(tool?.inputSchema.kernelSkillIds?.description).toContain('called functions')
    expect(tool?.inputSchema.kernelSkillIds?.description).toContain('per dependent cell')
    expect(tool?.inputSchema.kernelSkillIds?.description).toContain('call directly, never import')
  })

  it('accepts bounded Artifact Version identities as explicit Run inputs', () => {
    const schema = z.object(tool?.inputSchema ?? {})

    expect(
      schema.parse({
        code: 'compose_figure(...)',
        artifactVersionInputs: ['panel-a-v1', 'panel-b-v1']
      })
    ).toEqual({
      code: 'compose_figure(...)',
      artifactVersionInputs: ['panel-a-v1', 'panel-b-v1']
    })
    expect(() =>
      schema.parse({ code: 'x', artifactVersionInputs: [{ versionId: 'panel-a-v1' }] })
    ).toThrow()
    expect(tool?.description).toContain("this Run's provenance inputs")
  })

  it('has no per-call environment param — the env is the session-bound runtime (v4)', () => {
    expect(tool).toBeDefined()
    // The env is the session's bound runtime (notebook_bind_runtime), not a per-call argument, so the
    // schema has no `environment` key and strips it if passed.
    expect(Object.keys(tool?.inputSchema ?? {})).not.toContain('environment')
    const schema = z.object(tool?.inputSchema ?? {})
    expect(schema.parse({ code: 'print(1)', environment: 'my-analysis' })).toEqual({
      code: 'print(1)'
    })
  })

  it('does not expose a hidden execution deadline to the agent', () => {
    expect(tool).toBeDefined()
    expect(Object.keys(tool?.inputSchema ?? {})).not.toContain('timeoutMs')

    const schema = z.object(tool?.inputSchema ?? {})
    expect(schema.parse({ code: 'print(1)', timeoutMs: 5 })).toEqual({ code: 'print(1)' })
  })

  it('forwards language, helper IDs, and Artifact Version inputs to the execute RPC call', async () => {
    const environment = {
      endpoint: 'http://127.0.0.1:4567',
      token: 'secret-token',
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace'
    }
    // The MCP tool handler passes schema-validated input straight to callNotebookRpc as the
    // RPC params, so asserting the call helper forwards `language` covers the handler wiring.
    const fetchCalls: Array<{ body: string }> = []
    const fetchRpc = async (_environment: unknown, init: RequestInit): Promise<Response> => {
      fetchCalls.push({ body: String(init?.body ?? '') })
      return {
        ok: true,
        json: async () => ({ result: { ok: true } })
      } as Response
    }

    const result = await callNotebookRpc(
      environment,
      'execute',
      {
        code: '1 + 1',
        language: 'r',
        kernelSkillIds: ['registered-test-helper'],
        artifactVersionInputs: ['panel-a-v1', 'panel-b-v1'],
        projectId: 'forged-project',
        sessionId: 'forged-session'
      },
      fetchRpc
    )

    expect(result).toEqual({ ok: true })
    expect(fetchCalls).toHaveLength(1)
    const sentBody = JSON.parse(fetchCalls[0].body) as {
      params: {
        language?: string
        kernelSkillIds?: string[]
        artifactVersionInputs?: string[]
        projectId?: string
        sessionId?: string
      }
    }
    expect(sentBody.params.language).toBe('r')
    expect(sentBody.params.kernelSkillIds).toEqual(['registered-test-helper'])
    expect(sentBody.params.artifactVersionInputs).toEqual(['panel-a-v1', 'panel-b-v1'])
    expect(sentBody.params.projectId).toBe('default-project')
    expect(sentBody.params.sessionId).toBe('session-1')
  })

  it('forwards a host-owned execution invocation only through the internal RPC header', async () => {
    const calls: RequestInit[] = []
    const server = createNotebookMcpServer({
      endpoint: 'http://127.0.0.1:4567',
      token: 'secret-token',
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace'
    })
    const client = new ModelContextProtocolClient({ name: 'nonce-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (_input, init) => {
      calls.push(init!)
      return new Response(JSON.stringify({ result: { ok: true } }))
    }) as typeof fetch
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      await client.callTool({
        name: 'notebook_execute',
        arguments: { code: 'return 1' },
        _meta: { 'open-science-execution-proof': 'trusted-1' }
      })
      const body = JSON.parse(String(calls[0].body))
      expect(body.params).not.toHaveProperty('executionInvocationId')
      expect(new Headers(calls[0].headers).get('x-open-science-execution-proof')).toBe('trusted-1')
    } finally {
      globalThis.fetch = originalFetch
      await client.close()
      await server.close()
    }
  })

  it.each([
    ['requestNetworkAccess', true],
    ['execute', true],
    ['executeControl', true],
    ['executeShell', true],
    ['managePackages', true],
    ['manageEnvironments', true],
    ['state', true]
  ] as const)(
    'forwards MCP cancellation for %s only when the RPC consumes it',
    async (method, forwards) => {
      const environment = {
        endpoint: 'http://127.0.0.1:4567',
        token: 'secret-token',
        projectId: 'default-project',
        sessionId: 'session-1',
        workspaceCwd: '/workspace'
      }
      const cancellation = new AbortController()
      let forwardedSignal: AbortSignal | null | undefined
      const fetchRpc = async (_environment: unknown, init: RequestInit): Promise<Response> => {
        forwardedSignal = init.signal
        return {
          ok: true,
          json: async () => ({ result: { ok: true } })
        } as Response
      }

      await callNotebookRpc(environment, method, { code: '1 + 1' }, fetchRpc, cancellation.signal)

      expect(forwardedSignal).toBe(forwards ? cancellation.signal : undefined)
    }
  )

  it('uses the unbounded transport for long-running execution and environment mutations', () => {
    expect(resolveNotebookRpcFetch('execute').name).toBe('fetchLongLivedLocalRpc')
    expect(resolveNotebookRpcFetch('executeControl').name).toBe('fetchLongLivedLocalRpc')
    expect(resolveNotebookRpcFetch('executeShell').name).toBe('fetchLongLivedLocalRpc')
    expect(resolveNotebookRpcFetch('managePackages').name).toBe('fetchLongLivedLocalRpc')
    expect(resolveNotebookRpcFetch('manageEnvironments').name).toBe('fetchLongLivedLocalRpc')
    expect(resolveNotebookRpcFetch('state').name).toBe('fetchLocalRpc')
  })

  it.each([
    [
      'notebook_execute',
      { code: 'long_running_analysis()' },
      'Notebook execution is still running.'
    ],
    [
      'repl_execute',
      { code: 'long_running_analysis()' },
      'Control-plane REPL execution is still running.'
    ],
    [
      'manage_packages',
      { language: 'python', packages: ['numpy'] },
      'Package operation is still running.'
    ],
    [
      'manage_environments',
      { action: 'create', language: 'python', name: 'analysis' },
      'Environment operation is still running.'
    ],
    ['bash_execute', { command: 'long_running_analysis' }, 'Shell command is still running.']
  ])(
    'keeps a long-running %s call alive with MCP progress',
    async (toolName, args, progressMessage) => {
      const environment = {
        endpoint: 'http://127.0.0.1:4567',
        token: 'secret-token',
        projectId: 'default-project',
        sessionId: 'session-1',
        workspaceCwd: '/workspace'
      }
      const server = createNotebookMcpServer(environment)
      const client = new ModelContextProtocolClient({ name: 'notebook-test', version: '1.0.0' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await server.connect(serverTransport)
      await client.connect(clientTransport)

      const originalFetch = globalThis.fetch
      let finishRpc: ((response: Response) => void) | undefined
      globalThis.fetch = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            finishRpc = resolve
          })
      ) as typeof fetch
      vi.useFakeTimers()
      const progress: Array<{ progress: number; message?: string }> = []
      let call: ReturnType<typeof client.callTool> | undefined

      try {
        call = client.callTool({ name: toolName, arguments: args }, undefined, {
          onprogress: (update) => progress.push(update),
          timeout: 90_000,
          resetTimeoutOnProgress: true
        })
        await vi.advanceTimersByTimeAsync(30_000)

        expect(progress).toEqual([
          expect.objectContaining({
            progress: 1,
            message: progressMessage
          })
        ])

        finishRpc?.({
          ok: true,
          json: async () => ({ result: { status: 'completed' } })
        } as Response)
        finishRpc = undefined
        await call
        await vi.advanceTimersByTimeAsync(30_000)
        expect(progress).toHaveLength(1)
      } finally {
        finishRpc?.({
          ok: true,
          json: async () => ({ result: { status: 'completed' } })
        } as Response)
        await call?.catch(() => undefined)
        vi.useRealTimers()
        globalThis.fetch = originalFetch
        await client.close()
        await server.close()
      }
    }
  )
})

describe('background_run tool', () => {
  const tool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'background_run')

  it('queries ambiguous submissions and idempotently cancels by Run identity', () => {
    expect(tool?.method).toBe('getBackgroundRun')
    const schema = z.object(tool?.inputSchema ?? {})
    expect(schema.parse({ action: 'query', submissionIdentity: 'submission-1' })).toEqual({
      action: 'query',
      submissionIdentity: 'submission-1'
    })
    expect(schema.parse({ action: 'cancel', runId: 'run-1' })).toEqual({
      action: 'cancel',
      runId: 'run-1'
    })
    expect(() => schema.parse({ action: 'retry', runId: 'run-1' })).toThrow()
    expect(tool?.description).toMatch(/query or cancel the saved runId/i)
    expect(tool?.description).toMatch(/non-blocking snapshot/i)
    expect(tool?.description).toMatch(/never scan Run history/i)
    expect(tool?.description).not.toMatch(/once|never.*poll|do not poll/i)
    expect(tool?.description).toContain('followUpDelivery:"suppressed"')
    expect(tool?.description).toContain('"committed"')
    expect(tool?.description).toContain('follow-up Turn')
    expect(tool?.description).toMatch(/submissionIdentity only recovers a missing receipt/i)
  })

  it('preserves the durable receipt internally and flattens compact query output', () => {
    const receipt = {
      runId: 'run-1',
      executionType: 'python-notebook-run',
      projectId: 'project-1',
      sessionId: 'session-1',
      status: 'completed',
      acceptedAt: 123,
      lifecycleScope: 'app-process',
      submissionIdentity: 'submission-1'
    }
    expect(compactBackgroundRunReceipt(receipt)).toEqual(receipt)
    const result = compactBackgroundRunResult({
      receipt,
      followUpDelivery: 'suppressed',
      run: {
        runId: 'run-1',
        status: 'completed',
        text: { stdout: 'x'.repeat(30_000), stderr: '', traceback: '' },
        outputs: []
      }
    })
    expect(result).toMatchObject({
      runId: 'run-1',
      status: 'completed',
      truncated: true,
      followUpDelivery: 'suppressed'
    })
    expect(Object.keys(result as object).sort()).toEqual(
      ['runId', 'status', 'stdout', 'truncated', 'note', 'followUpDelivery'].sort()
    )
  })

  it('returns compact terminal Shell output, working files, and file evidence', () => {
    const result = compactBackgroundRunResult({
      receipt: {
        runId: 'shell-run-1',
        executionType: 'shell-command',
        projectId: 'project-1',
        sessionId: 'session-1',
        status: 'failed',
        acceptedAt: 123,
        lifecycleScope: 'app-process',
        submissionIdentity: 'shell-submission-1',
        shellConcurrency: { limit: 2, slot: 1 }
      },
      run: {
        runId: 'shell-run-1',
        kernelKind: 'bash',
        status: 'failed',
        exitCode: 7,
        text: { stdout: 'partial', stderr: 'failed', traceback: '' },
        workingFiles: [
          {
            relativePath: 'data/output.csv',
            kind: 'other',
            size: 12,
            createdByRunId: 'shell-run-1'
          }
        ],
        fileEvidence: {
          schemaVersion: 1,
          activityId: 'shell-run-1',
          activityKind: 'notebook-run',
          state: 'available',
          evidenceId: 'evidence-1',
          checksum: 'a'.repeat(64),
          storageKey: 'evidence/shell-run-1.json',
          scientificOutputCount: 1,
          initialViewState: 'complete',
          managedRootsFinalState: 'complete',
          scientificOutputAnalysis: 'complete',
          fileReads: 'partial',
          externalPaths: 'unavailable',
          writerAttribution: 'complete',
          reasonCodes: ['file-reads-not-observed']
        }
      }
    })

    expect(result).toMatchObject({
      shellConcurrency: { limit: 2, slot: 1 },
      kernelKind: 'bash',
      status: 'failed',
      exitCode: 7,
      stdout: 'partial',
      stderr: 'failed',
      workingFiles: [{ relativePath: 'data/output.csv' }],
      fileEvidence: {
        activityId: 'shell-run-1',
        state: 'available',
        evidenceId: 'evidence-1'
      }
    })
  })

  it.each(['pending', 'suppressed', 'committed'])(
    'preserves %s delivery state in query and cancel responses',
    (followUpDelivery) => {
      const status = followUpDelivery === 'pending' ? 'running' : 'completed'
      for (const action of ['query', 'cancel']) {
        expect(
          tool?.mapResult?.(
            {
              receipt: { runId: 'run-1', status, projectId: 'project-1' },
              run: { runId: 'run-1', status, kernelKind: 'python' },
              followUpDelivery
            },
            { action, runId: 'run-1' }
          )
        ).toEqual({
          runId: 'run-1',
          status,
          kernelKind: 'python',
          followUpDelivery
        })
      }
    }
  )

  it('compacts background REPL errors like foreground errors without changing stored output', () => {
    const message = 'Error: connector failed'
    const traceback = [message, '    at <repl>:1:7', '    at run (node:vm:117:7)'].join('\n')
    const run = {
      runId: 'repl-1',
      kernelKind: 'repl',
      status: 'failed',
      text: { stdout: '', stderr: '', traceback },
      outputs: [{ type: 'error', message, traceback }]
    }
    const replTool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'repl_execute')
    const result = tool?.mapResult?.({ receipt: {}, run }, { action: 'query', runId: 'repl-1' })
    expect(result).toEqual(replTool?.mapResult?.(run, {}))
    expect(result).toMatchObject({ traceback: message, outputs: [{ type: 'error', message }] })
    expect(JSON.stringify(result)).not.toContain('node:vm')
    expect(run.text.traceback).toBe(traceback)
    expect(run.outputs[0].traceback).toBe(traceback)
  })

  it('preserves background Python traceback frames', () => {
    const traceback =
      'Traceback (most recent call last):\n  File "analysis.py", line 2\nValueError: boom'
    expect(
      compactBackgroundRunResult({
        receipt: {},
        run: { runId: 'python-1', kernelKind: 'python', status: 'failed', text: { traceback } }
      })
    ).toMatchObject({ traceback })
  })

  it('preserves the structured recovery envelope through the MCP RPC client', async () => {
    const detail = {
      code: 'BACKGROUND_RUN_NOT_FOUND',
      stage: 'query',
      retryable: true,
      hint: 'Query before resubmitting.',
      submissionIdentity: 'submission-1'
    }
    await expect(
      callNotebookRpc(
        {
          endpoint: 'http://127.0.0.1:4567',
          token: 'secret-token',
          projectId: 'default-project',
          sessionId: 'session-1',
          workspaceCwd: '/workspace'
        },
        'getBackgroundRun',
        { submissionIdentity: 'submission-1' },
        async () => ({ ok: false, status: 500, json: async () => ({ error: detail }) }) as Response
      )
    ).rejects.toThrow(JSON.stringify(detail))
  })
})

describe('repl_execute tool', () => {
  const tool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'repl_execute')

  it('registers repl_execute with optional background admission and foreground-compatible defaults', () => {
    expect(tool).toBeDefined()
    expect(tool?.method).toBe('executeControl')

    const schema = z.object(tool?.inputSchema ?? {})
    expect(schema.parse({ code: 'return 1' })).toEqual({
      code: 'return 1',
      timeoutMs: 1_815_000
    })
    expect(schema.parse({ code: 'return 1', timeoutMs: 5000 })).toEqual({
      code: 'return 1',
      timeoutMs: 5000
    })
    expect(schema.parse({ code: 'await longWork()', background: true })).toEqual({
      code: 'await longWork()',
      background: true,
      timeoutMs: 1_815_000
    })
    expect(() => schema.parse({})).toThrow()
    // The control-plane repl takes no language/cellId — it is distinct from notebook_execute.
    expect(Object.keys(tool?.inputSchema ?? {})).toEqual([
      'requiredEnvVars',
      'code',
      'background',
      'timeoutMs'
    ])
    expect(tool?.description).toMatch(/background:true/u)
    expect(tool?.description).toMatch(
      /background:true supports host\.mcp, host\.compute, host\.llm, host\.delegate/u
    )
    expect(tool?.description).toMatch(
      /Foreground.*host\.viewImage, host\.agents\.switch and user input/u
    )
    expect(tool?.description).toContain('BACKGROUND_HOST_METHOD_UNSAFE requires foreground')
  })

  it('maps background REPL execution to the shared compact receipt', () => {
    expect(
      tool?.mapResult?.(
        {
          runId: 'run-repl-1',
          executionType: 'javascript-repl',
          projectId: 'project-1',
          sessionId: 'session-1',
          status: 'queued',
          acceptedAt: 100,
          lifecycleScope: 'app-process',
          submissionIdentity: 'submission-repl-1'
        },
        { background: true }
      )
    ).toEqual({
      runId: 'run-repl-1',
      executionType: 'javascript-repl',
      projectId: 'project-1',
      sessionId: 'session-1',
      status: 'queued',
      acceptedAt: 100,
      lifecycleScope: 'app-process',
      submissionIdentity: 'submission-repl-1',
      nextAction: expect.stringMatching(
        /Save runId.*exact runId.*non-blocking snapshot.*never scan Run history.*followUpDelivery.*suppressed.*follow-up Turn/
      )
    })
  })

  it('returns compact text followed by ordered transient MCP image blocks without embedding Base64', () => {
    const first = Buffer.from('first-image').toString('base64')
    const second = Buffer.from('second-image').toString('base64')
    const content = buildNotebookToolContent(
      {
        status: 'completed',
        stdout: 'done',
        viewImages: [
          { data: first, mimeType: 'image/png' },
          { data: second, mimeType: 'image/jpeg' }
        ]
      },
      { includeViewImages: true, mapResult: compactNotebookExecutionResult }
    )

    expect(content).toEqual([
      { type: 'text', text: expect.stringContaining('"status": "completed"') },
      { type: 'image', data: first, mimeType: 'image/png' },
      { type: 'image', data: second, mimeType: 'image/jpeg' }
    ])
    expect((content[0] as { text: string }).text).not.toContain(first)
    expect(
      buildNotebookToolContent(
        { status: 'completed', viewImages: [{ data: first, mimeType: 'image/png' }] },
        { includeViewImages: false, mapResult: compactNotebookExecutionResult }
      )
    ).toEqual([{ type: 'text', text: expect.any(String) }])
  })

  it('delivers only text to a text-only model after Vision inspects a plot (#1159)', () => {
    const evidence = '<attached-image-evidence>Sine and Cosine</attached-image-evidence>'
    const content = buildNotebookToolContent(
      { status: 'completed', viewImages: [{ evidence }] },
      tool!
    )

    expect(content).toEqual([
      { type: 'text', text: expect.stringContaining('"status": "completed"') },
      { type: 'text', text: evidence }
    ])
  })

  it('rejects a relay result carrying both evidence and raw pixels', () => {
    expect(() =>
      buildNotebookToolContent(
        {
          status: 'completed',
          viewImages: [{ evidence: 'plot', data: 'YQ==', mimeType: 'image/png' }]
        },
        tool!
      )
    ).toThrow(/invalid transient image content/u)
  })

  it('fails the entire transient image attachment when any image block is malformed', () => {
    const valid = Buffer.from('valid-image').toString('base64')

    expect(() =>
      buildNotebookToolContent(
        {
          status: 'completed',
          viewImages: [
            { data: valid, mimeType: 'image/png' },
            { data: 'not base64!', mimeType: 'image/jpeg' }
          ]
        },
        { includeViewImages: true, mapResult: compactNotebookExecutionResult }
      )
    ).toThrow(/invalid transient image content/u)
  })

  it('describes the control-plane repl (host.mcp + handoff) distinctly from notebook_execute', () => {
    expect(tool?.description).toBe(REPL_EXECUTE_DOC)
    expect(tool?.description).toMatch(
      /Use images visible in this message\. For other file images or details, .*host\.viewImage/
    )
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('host.capabilities')
    expect(tool?.description).toContain('host.capabilities')
    expect(tool?.description).toContain('host.llm')
    expect(tool?.description).toContain('self-awareness')
    expect(tool?.description).toContain('host.mcp')
    // host.compute (remote compute) is only reachable here too, same as host.mcp.
    expect(tool?.description).toContain('host.compute')
    expect(tool?.description).toContain('Remote Compute (SSH)')
    expect(tool?.description).toContain('Compute Environment Setup')
    expect(tool?.description).toContain('host.agents')
    expect(tool?.description).toContain('host.help()')
    expect(tool?.description).not.toContain('host.skills')
    expect(tool?.description).toContain('process.env.OPEN_SCIENCE_HANDOFF_DIR')
    expect(tool?.description).not.toContain('./handoff/')
    expect(tool?.description.toLowerCase()).toContain('connector')
    expect(tool?.description).toContain('notebook_execute')
  })

  it('directs Node module loading through the CommonJS REPL contract', () => {
    expect(tool?.description).toContain(
      "This is a CommonJS REPL: load Node modules with `require('node:fs')`, not dynamic `import()`."
    )
  })

  it('advertises the role-scoped subagent Host SDK on the only tool that can call it', () => {
    expect(tool?.description).toContain('Main/root agents')
    expect(tool?.description).toContain('host.help')
    expect(tool?.description).toContain("host.help('delegate')")
    expect(tool?.description).toContain('role-aware catalog')
    expect(tool?.description).toContain('field descriptions')
    expect(tool?.description).toMatch(/do not prefetch.*topics/i)
    expect(tool?.description).toContain('Delegate agents cannot delegate')
    expect(tool?.description).not.toContain('host.sendFrameMessage(')
    expect(tool?.description).not.toContain('host.send_message(')
  })

  it('keeps the concise delegate guide intact through the Agent-facing execution projection', () => {
    const capabilities = Object.fromEntries(
      HOST_SDK_SUBAGENT_OPERATION_IDS.map((id) => [id.slice('host.'.length), true])
    ) as Record<
      (typeof HOST_SDK_SUBAGENT_OPERATION_IDS)[number] extends `host.${infer Op}` ? Op : never,
      boolean
    >
    const guide = JSON.stringify(
      hostSdkHelp.query('delegate', { callerRole: 'main', capabilities })
    )

    const compact = compactNotebookExecutionResult({
      status: 'completed',
      outputs: [{ type: 'display', data: { 'text/plain': guide } }]
    }) as { truncated?: boolean; outputs?: Array<{ data: Record<string, string> }> }

    expect(compact.truncated).toBeUndefined()
    expect(compact.outputs?.[0].data['text/plain']).toBe(guide)
    expect(guide).not.toContain('omitted')
  })

  it('forwards repl_execute input to the executeControl RPC method', async () => {
    const environment = {
      endpoint: 'http://127.0.0.1:4567',
      token: 'secret-token',
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace'
    }
    const fetchCalls: Array<{ body: string }> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      fetchCalls.push({ body: String(init?.body ?? '') })
      return {
        ok: true,
        json: async () => ({ result: { status: 'completed' } })
      } as Response
    }) as typeof fetch

    try {
      await callNotebookRpc(environment, tool?.method ?? '', { code: 'return 2' })

      expect(fetchCalls).toHaveLength(1)
      const body = JSON.parse(fetchCalls[0].body) as {
        method: string
        params: { code?: string }
      }
      expect(body.method).toBe('executeControl')
      expect(body.params.code).toBe('return 2')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('delivers image evidence failure separately from long stderr in a real MCP response', async () => {
    const root = await mkdtemp(join(tmpdir(), 'image-failure-mcp-'))
    const stderr = 'existing diagnostic\n'.repeat(500)
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async () => ({
          status: 'completed',
          stdout: 'computed 42',
          stderr,
          traceback: '',
          cwdAfter: root,
          outputs: [{ type: 'stream', name: 'stdout', text: 'computed 42' }]
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    service.setMcpRpcConnectionResolver(async () => ({
      endpoint: 'http://127.0.0.1:1',
      token: 'control-token',
      completeControlInvocation: async () => {
        throw new HostViewImageError(
          'could not prepare image evidence.',
          new Error('private provider detail')
        )
      },
      discardControlInvocation: vi.fn()
    }))
    const rpc = new NotebookLocalRpcServer(service, { transport: 'tcp' })
    const connection = await rpc.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )
    const mcp = createNotebookMcpServer({
      ...connection,
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root
    })
    const client = new ModelContextProtocolClient({ name: 'image-failure-test', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await mcp.connect(serverTransport)
      await client.connect(clientTransport)
      const response = await client.callTool({
        name: 'repl_execute',
        arguments: { code: 'return 42' }
      })
      expect(response.isError).not.toBe(true)
      expect(response.content).toEqual([
        { type: 'text', text: expect.stringContaining('computed 42') },
        { type: 'text', text: 'host.viewImage could not prepare image evidence.' }
      ])
      const preview = JSON.parse((response.content as { text: string }[])[0].text)
      expect(preview).toMatchObject({ status: 'completed', stdout: 'computed 42', truncated: true })
      expect(preview.stderr).toContain('existing diagnostic')
      expect(JSON.stringify(response)).not.toContain('private provider detail')
      expect(
        (await service.state({ sessionId: 'session-1', workspaceCwd: root })).runs.at(-1)?.text
          .stderr
      ).toBe(stderr)
    } finally {
      await client.close()
      await mcp.close()
      await rpc.close()
      await service.dispose()
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  })

  it('delivers REPL exit recovery in the immediate MCP response and history', async () => {
    const root = await mkdtemp(join(tmpdir(), 'repl-exit-mcp-'))
    const recovery = {
      execution: 'may-have-run' as const,
      retryAfter: 'runtime-ready' as const,
      kernel: {
        kind: 'repl' as const,
        signal: 'SIGKILL',
        exitCode: null,
        cause: 'unknown' as const
      }
    }
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository: new NotebookRunRepository(root),
      executorFactory: () => ({
        execute: async () => ({
          status: 'failed',
          stdout: '',
          stderr: 'Kernel exited',
          traceback: '',
          cwdAfter: root,
          outputs: [],
          recovery
        }),
        shutdown: async () => ({ reaped: true })
      })
    })
    const rpc = new NotebookLocalRpcServer(service, { transport: 'tcp' })
    const connection = await rpc.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )
    const mcp = createNotebookMcpServer({
      ...connection,
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root
    })
    const client = new ModelContextProtocolClient({ name: 'exit-recovery-test', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await mcp.connect(serverTransport)
    await client.connect(clientTransport)
    try {
      const response = await client.callTool({
        name: 'repl_execute',
        arguments: { code: 'process.kill(process.pid, "SIGKILL")' }
      })
      const text = (response.content as Array<{ type: string; text?: string }>).find(
        (item) => item.type === 'text'
      )!.text!
      const run = (await service.state({ sessionId: 'session-1', workspaceCwd: root })).runs.at(-1)!
      const result = JSON.parse(text)
      expect(response.isError).toBe(true)
      expect(result).toMatchObject({ runId: run.runId, status: 'failed', recovery })
      expect(result.recovery.guidance).toContain(
        'The next execution starts a fresh interpreter if needed.'
      )
      expect(run.recovery).toEqual(recovery)
    } finally {
      await client.close()
      await mcp.close()
      await rpc.close()
      await service.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('preserves durable admission, retry, and Stop through the real Agent-facing MCP tool', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-repl-mcp-durable-'))
    const repository = new NotebookRunRepository(root)
    let announceDispatch!: () => void
    const dispatched = new Promise<void>((resolve) => {
      announceDispatch = resolve
    })
    let finishExecution!: (result: NotebookExecutionResult) => void
    const execution = new Promise<NotebookExecutionResult>((resolve) => {
      finishExecution = resolve
    })
    let announceStopDispatch!: () => void
    const stopDispatched = new Promise<void>((resolve) => {
      announceStopDispatch = resolve
    })
    const execute = vi.fn(async (request: NotebookExecutionRequest) => {
      if (request.code === 'await never()') {
        announceStopDispatch()
        return new Promise<NotebookExecutionResult>((resolve) => {
          request.signal?.addEventListener(
            'abort',
            () =>
              resolve({
                status: 'cancelled',
                kernelDispatched: true,
                stdout: '',
                stderr: 'REPL stopped; the persistent namespace was terminated.',
                traceback: '',
                cwdAfter: root,
                outputs: []
              }),
            { once: true }
          )
        })
      }
      announceDispatch()
      return execution
    })
    const service = new NotebookRuntimeService({
      memoryPolicy: healthyNotebookMemoryPolicy(),
      configRoot: root,
      dataRoot: root,
      projectId: 'default-project',
      repository,
      executorFactory: () => ({
        execute,
        shutdown: async () => ({ reaped: true })
      })
    })
    const rpcServer = new NotebookLocalRpcServer(service)
    const completeControlInvocation = vi.fn(async () => [
      { data: Buffer.from('stable image').toString('base64'), mimeType: 'image/png' as const }
    ])
    service.setMcpRpcConnectionResolver(async () => ({
      endpoint: 'http://127.0.0.1:1/x',
      token: 'control-token',
      completeControlInvocation,
      discardControlInvocation: vi.fn()
    }))
    const setTurn = (promptMessageId: string): void =>
      rpcServer.setArtifactTurnBinding('session-1', {
        ownerExecutionId: `execution-${promptMessageId}`,
        projectId: 'default-project',
        provenanceContext: {
          rootFrameId: 'root-frame-session-1',
          agentFrameId: 'root-frame-session-1',
          messageBranchId: 'branch-1',
          runtimeSegmentId: 'runtime-1',
          promptMessageId
        }
      })
    setTurn('prompt-1')
    rpcServer.authorizeExecution({
      sessionId: 'session-1',
      toolCallId: 'tool-repl-1',
      promptMessageId: 'prompt-1',
      method: 'executeControl',
      rawInput: { code: 'return globalThis.answer' }
    })
    const connection = await rpcServer.issueSessionConnection(
      'session-1',
      'default-project',
      'root-frame-session-1',
      true,
      service.createExecutionIntent({ projectId: 'default-project', sessionId: 'session-1' })
    )
    const mcpServer = createNotebookMcpServer({
      endpoint: connection.endpoint,
      socketPath: connection.socketPath,
      token: connection.token,
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: root
    })
    const client = new ModelContextProtocolClient({
      name: 'repl-durability-test',
      version: '1.0.0'
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await mcpServer.connect(serverTransport)
    await client.connect(clientTransport)

    try {
      const call = client.callTool({
        name: 'repl_execute',
        arguments: { code: 'return globalThis.answer' }
      })
      await dispatched
      await expect(repository.findExisting('default-project', 'session-1')).resolves.toMatchObject({
        runs: [expect.objectContaining({ kernelKind: 'repl', status: 'running' })]
      })

      finishExecution({
        status: 'completed',
        stdout: '42',
        stderr: '',
        traceback: '',
        cwdAfter: root,
        outputs: []
      })
      const firstResult = await call
      expect(firstResult).toMatchObject({
        content: expect.arrayContaining([
          expect.objectContaining({ type: 'text', text: expect.stringContaining('42') })
        ])
      })
      expect(firstResult.content).toContainEqual({
        type: 'image',
        data: Buffer.from('stable image').toString('base64'),
        mimeType: 'image/png'
      })
      const retryResult = await client.callTool({
        name: 'repl_execute',
        arguments: { code: 'return globalThis.answer' }
      })
      expect(retryResult.content).toEqual(firstResult.content)
      expect(execute).toHaveBeenCalledOnce()
      expect(completeControlInvocation).toHaveBeenCalledOnce()
      await expect(repository.findExisting('default-project', 'session-1')).resolves.toMatchObject({
        runs: [expect.objectContaining({ kernelKind: 'repl', status: 'completed' })]
      })

      setTurn('prompt-2')
      rpcServer.authorizeExecution({
        sessionId: 'session-1',
        toolCallId: 'tool-repl-stop',
        promptMessageId: 'prompt-2',
        method: 'executeControl',
        rawInput: { code: 'await never()' }
      })
      const stop = new AbortController()
      const stoppedCall = client.callTool(
        { name: 'repl_execute', arguments: { code: 'await never()' } },
        undefined,
        { signal: stop.signal }
      )
      await stopDispatched
      stop.abort(new Error('Stop requested'))
      await expect(stoppedCall).rejects.toThrow()
      await vi.waitFor(async () => {
        const document = await repository.findExisting('default-project', 'session-1')
        expect(document?.runs.at(-1)).toMatchObject({
          kernelKind: 'repl',
          status: 'cancelled',
          kernelDispatched: true
        })
      })
    } finally {
      finishExecution({
        status: 'cancelled',
        stdout: '',
        stderr: '',
        traceback: '',
        cwdAfter: root,
        outputs: []
      })
      await client.close()
      await mcpServer.close()
      await service.shutdownAll()
      await rpcServer.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('bash_execute tool', () => {
  it.each([0, 1])('reports Shell exit %s through the MCP failure flag', async (exitCode) => {
    const server = createNotebookMcpServer({
      endpoint: 'http://127.0.0.1:4567',
      token: 'test-token',
      projectId: 'project-1',
      sessionId: 'session-1',
      workspaceCwd: process.cwd()
    })
    const client = new ModelContextProtocolClient({ name: 'notebook-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const stderr = exitCode === 0 ? '' : 'ls: input: Operation not permitted'
    const shellResult: NotebookShellResult = { stdout: '', stderr, exitCode }
    // Reproduce the reported runtime result at the existing RPC boundary, not an OS denial.
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ result: shellResult })
    } as Response)
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const result = await client.callTool({
        name: 'bash_execute',
        arguments: { command: 'ls input' }
      })
      expect(fetch).toHaveBeenCalledTimes(1)
      const text = (result.content as Array<{ type: string; text?: string }>).find(
        (item) => item.type === 'text'
      )?.text
      expect(JSON.parse(text!)).toMatchObject({ exitCode, ...(stderr ? { stderr } : {}) })
      expect(result.isError === true).toBe(exitCode !== 0)
    } finally {
      fetch.mockRestore()
      await client.close()
      await server.close()
    }
  })

  const tool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'bash_execute')

  it('supports foreground compatibility and durable background Shell receipts', () => {
    expect(tool).toBeDefined()
    expect(tool?.method).toBe('executeShell')

    const schema = z.object(tool?.inputSchema ?? {})
    expect(schema.parse({ command: 'echo hi' })).toEqual({ command: 'echo hi' })
    expect(schema.parse({ command: 'echo hi', timeoutMs: 5000 })).toEqual({
      command: 'echo hi',
      timeoutMs: 5000
    })
    expect(schema.parse({ command: 'sleep 30', background: true })).toEqual({
      command: 'sleep 30',
      background: true
    })
    expect(() => schema.parse({})).toThrow()
    expect(Object.keys(tool?.inputSchema ?? {})).toEqual([
      'requiredEnvVars',
      'command',
      'background',
      'timeoutMs'
    ])
    expect(tool?.description).toMatch(/cancel with background_run/iu)
    expect(tool?.description).toContain('nohup')

    const receipt = {
      runId: 'shell-run-1',
      executionType: 'shell-command',
      projectId: 'project-1',
      sessionId: 'session-1',
      status: 'queued',
      acceptedAt: 123,
      lifecycleScope: 'app-process',
      submissionIdentity: 'shell-submission-1'
    }
    expect(tool?.mapResult?.(receipt, { background: true })).toEqual({
      ...receipt,
      nextAction: expect.stringMatching(
        /Save runId.*exact runId.*non-blocking snapshot.*never scan Run history.*followUpDelivery.*suppressed.*follow-up Turn/
      )
    })
  })

  it('describes shell continuity and the boundaries that reset its state', () => {
    expect(tool?.description).toBe(BASH_EXECUTE_DOC)
    expect(tool?.description).toContain('share variables, exports, functions and cwd')
    expect(tool?.description).toContain(
      'A fresh interpreter starts without the previous in-memory state'
    )
    expect(tool?.description).toContain('Commands are never replayed automatically')
  })

  it.each(['5.1', '7.6'] as const)(
    'documents PowerShell %s and keeps generated notebook files out of shell copies',
    (version) => {
      const windowsDoc = buildShellExecuteDoc({ kind: 'powershell', version })

      expect(windowsDoc).toContain(`PowerShell ${version}`)
      expect(buildShellExecuteDoc('win32')).toContain('Windows PowerShell 5.1')
      expect(windowsDoc).not.toContain('`sh -c`')
      expect(windowsDoc).toContain('$env:OPEN_SCIENCE_HANDOFF_DIR')
      expect(windowsDoc).not.toContain('./handoff/')
      expect(windowsDoc.includes('`&&` is unavailable')).toBe(version === '5.1')
      expect(buildShellExecuteDoc({ kind: 'powershell', version: '5.1' })).toContain(
        '`&&` is unavailable'
      )
      expect(windowsDoc).toMatch(/unhandled cmdlet failures return 1/iu)
      expect(windowsDoc).toContain('native programs must emit UTF-8')
      expect(windowsDoc).toContain('write_artifact_file')
      expect(windowsDoc).toContain('Do not copy them via Shell')
      // Aligned with the relative-path artifact flow: point at the saved relative filename, not the
      // old "generated file's absolute local path" wording.
      expect(windowsDoc).toContain('Publish Notebook files by relative filename')
      expect(windowsDoc).not.toContain("generated file's absolute local path")
    }
  )

  it('derives the WSL2 Bash tool contract from the same captured binding', () => {
    const binding = {
      kind: 'wsl2-bash' as const,
      profileId: 'profile-1',
      distro: 'Ubuntu-22.04',
      user: 'researcher'
    }
    const tools = notebookRpcToolsForEnvironment({
      endpoint: 'http://127.0.0.1:4567',
      token: 'secret-token',
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: 'C:\\workspace',
      shellRuntime: binding
    })
    const wslTool = tools.find((entry) => entry.name === 'bash_execute')

    expect(wslTool?.description).toContain('WSL2 Bash')
    expect(wslTool?.description).toContain('Bash syntax')
    expect(wslTool?.description).toContain('$OPEN_SCIENCE_HANDOFF_DIR')
    expect(wslTool?.description).not.toContain('Windows PowerShell')
    expect(wslTool?.inputSchema.command.description).toBe(
      'WSL2 Bash command using POSIX syntax; do not use PowerShell syntax.'
    )
    expect(wslTool?.inputSchema.command.description).not.toMatch(
      /profile-1|Ubuntu-22\.04|researcher/
    )
  })

  it('forwards bash_execute input to the executeShell RPC method', async () => {
    const environment = {
      endpoint: 'http://127.0.0.1:4567',
      token: 'secret-token',
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace'
    }
    const fetchCalls: Array<{ body: string }> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      fetchCalls.push({ body: String(init?.body ?? '') })
      return {
        ok: true,
        json: async () => ({ result: { stdout: 'hi\n', stderr: '', exitCode: 0 } })
      } as Response
    }) as typeof fetch

    try {
      await callNotebookRpc(environment, tool?.method ?? '', { command: 'echo hi' })

      expect(fetchCalls).toHaveLength(1)
      const body = JSON.parse(fetchCalls[0].body) as {
        method: string
        params: { command?: string }
      }
      expect(body.method).toBe('executeShell')
      expect(body.params.command).toBe('echo hi')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('injects the advertised binding and ignores a forged per-call binding', async () => {
    const binding = {
      kind: 'wsl2-bash' as const,
      profileId: 'profile-1',
      distro: 'Ubuntu-22.04',
      user: 'researcher'
    }
    let body: { params: Record<string, unknown> } | undefined
    await callNotebookRpc(
      {
        endpoint: 'http://127.0.0.1:4567',
        token: 'secret-token',
        projectId: 'default-project',
        sessionId: 'session-1',
        workspaceCwd: 'C:\\workspace',
        shellRuntime: binding
      },
      'executeShell',
      { command: 'echo hi', shellRuntime: { kind: 'powershell', version: '5.1' } },
      async (_environment, init) => {
        body = JSON.parse(String(init.body)) as { params: Record<string, unknown> }
        return {
          ok: true,
          json: async () => ({ result: { stdout: '', stderr: '', exitCode: 0 } })
        } as Response
      }
    )

    expect(body?.params.shellRuntime).toEqual(binding)
  })
})

describe('manage_packages tool', () => {
  const tool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'manage_packages')

  it('registers manage_packages backed by the managePackages RPC method', () => {
    expect(tool).toBeDefined()
    expect(tool?.method).toBe('managePackages')
    expect(tool?.mapResult).toBe(compactManagePackagesResult)
    expect(Object.keys(tool?.inputSchema ?? {})).toEqual(
      expect.arrayContaining(['language', 'packages', 'usePip', 'installer', 'channels'])
    )
    expect(tool?.description).toContain('target receipt')
    expect(tool?.description).toContain('distribution metadata')
    expect(tool?.description).toContain('notebook_execute')
  })

  it('scopes package recovery to a pre-install kernel refusal', () => {
    const guidance = NOTEBOOK_SYSTEM_PROMPT_APPEND + '\n' + tool?.description
    expect(tool?.description).toContain('installerStarted:false')
    for (const reason of [
      'kernel_cleanup_unverified',
      'kernel_record_unreadable',
      'kernel_in_use'
    ]) {
      expect(guidance).toContain(reason)
    }
    expect(guidance).toContain('Notebook processes using this environment could not be stopped.')
    expect(guidance).toMatch(/installation (?:has )?not started/i)
    expect(guidance).toMatch(/only kernel_in_use confirms conflict.*permission for task details/i)
    expect(guidance).toMatch(/new user request.*verified change/i)
    expect(guidance).toMatch(/no .*restart.*shutdown.*channel.*switch.*replay/i)
  })

  it('keeps legacy refusals, installer errors and R restart advice distinct for the agent', () => {
    const error = 'Notebook processes using this environment could not be stopped.'
    expect(compactManagePackagesResult({ ok: false, error })).toEqual({ ok: false, error })
    expect(MANAGE_PACKAGES_DOC).toContain(error)
    const failed = { ok: false, method: 'pip', error: 'pip install failed.', needsRestart: false }
    expect(compactManagePackagesResult(failed)).toMatchObject(failed)
    expect(compactManagePackagesResult(failed)).not.toHaveProperty('reason')
    const installed = { ok: true, environmentName: 'default-r', needsRestart: true }
    expect(compactManagePackagesResult(installed)).toEqual(installed)
    expect(MANAGE_PACKAGES_DOC).toMatch(/notebook_restart when needsRestart/)
  })

  it('accepts explicit Bioconductor and GitHub installers for R requests', () => {
    const schema = z.object(tool?.inputSchema ?? {})

    expect(schema.parse({ language: 'r', packages: ['DESeq2'], installer: 'biocmanager' })).toEqual(
      { language: 'r', packages: ['DESeq2'], installer: 'biocmanager' }
    )
    expect(
      schema.parse({ language: 'r', packages: ['tidyverse/ggplot2@main'], installer: 'github' })
    ).toEqual({
      language: 'r',
      packages: ['tidyverse/ggplot2@main'],
      installer: 'github'
    })
  })

  it('preserves bounded installer-log truncation metadata in the compact result', () => {
    expect(
      compactManagePackagesResult({
        ok: true,
        needsRestart: false,
        method: 'pip',
        log: 'latest retained output',
        logTruncation: { droppedBytes: 524_321 }
      })
    ).toEqual({
      ok: true,
      needsRestart: false,
      method: 'pip',
      logTruncation: { droppedBytes: 524_321 }
    })
  })

  it.each([
    ['changed', { ok: true, needsRestart: true }],
    ['unchanged', { ok: true, needsRestart: false }],
    ['failure', { ok: false, needsRestart: false, error: 'installation failed' }]
  ] as const)(
    'keeps the structured target when %s package changes exceed the MCP budget',
    (_outcome, result) => {
      const target = {
        language: 'python',
        selection: 'explicit-binding',
        runtimeSource: 'external',
        runtimeId: '/usr/local/bin/python3',
        label: 'Research Python'
      }
      const packageChanges = [
        ...Array.from({ length: 60 }, (_, index) => ({
          name: `package-${index}-${'x'.repeat(1_000)}`,
          ecosystem: 'python',
          relationship: 'dependency',
          change: result.ok ? _outcome : 'unknown',
          beforeVersion: `1.${index}.${'y'.repeat(1_000)}`,
          afterVersion: `2.${index}.${'z'.repeat(1_000)}`
        })),
        {
          name: 'requested-package',
          ecosystem: 'python',
          relationship: 'requested',
          change: result.ok ? _outcome : 'unknown',
          afterVersion: '2.0.0'
        }
      ]

      const content = buildNotebookToolContent({ ...result, target, packageChanges }, tool!)
      const text = (content[0] as { type: 'text'; text: string }).text
      const parsed = JSON.parse(text) as {
        target?: unknown
        packageChanges?: unknown[]
        omittedPackageChangeCount?: number
        preview?: string
      }

      expect(text.length).toBeLessThanOrEqual(NOTEBOOK_MCP_CONTROL_RESULT_LIMIT)
      expect(parsed.target).toEqual(target)
      expect(parsed.preview).toBeUndefined()
      expect(parsed.packageChanges?.length).toBeLessThan(packageChanges.length)
      expect(parsed.packageChanges).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'requested-package' })])
      )
      expect(parsed.omittedPackageChangeCount).toBeGreaterThan(0)
    }
  )

  it('has no per-call environment param — installs target the session-bound runtime (v4)', () => {
    // The env is the session's bound runtime, not a per-call argument, so the schema has no
    // `environment` key and strips it if passed.
    expect(Object.keys(tool?.inputSchema ?? {})).not.toContain('environment')
    const schema = z.object(tool?.inputSchema ?? {})
    expect(
      schema.parse({ language: 'python', packages: ['numpy'], environment: 'my-analysis' })
    ).toEqual({ language: 'python', packages: ['numpy'] })
  })

  it('accepts an optional operation enum (install/uninstall) defaulting to install when omitted', () => {
    const schema = z.object(tool?.inputSchema ?? {})

    expect(
      schema.parse({ language: 'python', packages: ['numpy'], operation: 'uninstall' })
    ).toEqual({ language: 'python', packages: ['numpy'], operation: 'uninstall' })
    // Omitted operation still validates — install is the implicit default.
    expect(schema.parse({ language: 'python', packages: ['numpy'] })).toEqual({
      language: 'python',
      packages: ['numpy']
    })
    expect(() =>
      schema.parse({ language: 'python', packages: ['numpy'], operation: 'purge' })
    ).toThrow()
  })

  it('documents the uninstall operation on the same env', () => {
    expect(MANAGE_PACKAGES_DOC).toContain('operation:"uninstall"')
  })

  it('embeds the install contract forbidding kernel-side and OS installers', () => {
    const doc = MANAGE_PACKAGES_DOC
    for (const phrase of [
      '%pip',
      '!pip',
      'install.packages(',
      'sudo',
      'apt',
      'brew',
      'curl | bash',
      'subprocess'
    ]) {
      expect(doc).toContain(phrase)
    }
    // Routing, restart, and the stop-and-report boundary are all stated.
    expect(doc).toContain('language="python"')
    expect(doc).toContain('language="r"')
    expect(doc).toContain('Bioconda does not support Windows')
    expect(doc).toContain('On Windows, use installer="biocmanager"')
    expect(doc).toContain('case-sensitive R package names')
    expect(doc).toContain('notebook_restart')
    expect(doc).toMatch(/report .*user|tell the user/i)
  })

  it('uses the contract doc as the tool description so the agent sees it', () => {
    expect(tool?.description).toBe(MANAGE_PACKAGES_DOC)
  })

  it('points the notebook system prompt at manage_packages as the only install path', () => {
    expect(NOTEBOOK_SYSTEM_PROMPT_APPEND).toContain('manage_packages')
  })
})

describe('inspect_packages tool', () => {
  const tool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'inspect_packages')

  it('registers a targeted read-only package query for the session-bound runtime', () => {
    expect(tool).toBeDefined()
    expect(tool?.method).toBe('inspectPackages')
    expect(tool?.description).toBe(INSPECT_PACKAGES_DOC)
    expect(tool?.description).toMatch(/external runtime.*notebook_execute/)
    expect(Object.keys(tool?.inputSchema ?? {})).toEqual(['language', 'packages'])

    const schema = z.object(tool?.inputSchema ?? {})
    expect(schema.parse({ language: 'python', packages: ['numpy'] })).toEqual({
      language: 'python',
      packages: ['numpy']
    })
    expect(() => schema.parse({ language: 'python', packages: [] })).toThrow()
    expect(schema.parse({ language: 'r', packages: ['dplyr'], environment: 'other' })).toEqual({
      language: 'r',
      packages: ['dplyr']
    })
  })

  it('returns only actionable package status fields with a bounded item count', () => {
    const packages = Array.from({ length: 80 }, (_, index) => ({
      requested: `pkg-${index}`,
      name: `pkg-${index}`,
      status: 'installed',
      version: '1.0.0',
      versionStatus: 'known',
      ecosystem: 'python',
      evidenceSources: ['python-importlib-metadata'],
      libraryRank: index
    }))

    const compact = compactInspectPackagesResult({
      language: 'python',
      environmentName: 'default-python',
      runtimeSource: 'managed',
      runtimeId: '/private/runtime/python',
      runtimeLabel: 'Managed Python',
      inventory: { capturedAt: 'now', source: 'full-scan', validation: 'full-scan' },
      packages,
      warnings: ['x'.repeat(10_000)]
    }) as Record<string, unknown>

    expect(compact).not.toHaveProperty('runtimeId')
    expect(compact.packages as unknown[]).toHaveLength(50)
    expect(compact).toHaveProperty('omittedPackageCount', 30)
    expect(JSON.stringify(compact)).not.toContain('evidenceSources')
    expect(JSON.stringify(compact)).not.toContain('libraryRank')
    expect(JSON.stringify(compact)).not.toContain('full output in notebook preview')
    expect(JSON.stringify(compact)).toContain('omitted from this tool response')
    expect(JSON.stringify(compact).length).toBeLessThanOrEqual(NOTEBOOK_MCP_CONTROL_RESULT_LIMIT)
  })
})

describe('compactManagePackagesResult', () => {
  it('delivers one pip missing-distribution diagnosis with index and version context', () => {
    const index = 'Looking in indexes: https://pypi.tuna.tsinghua.edu.cn/simple'
    const cause =
      'ERROR: Could not find a version that satisfies the requirement scikit (from versions: none)'
    const raw = {
      ok: false,
      needsRestart: false,
      method: 'pip',
      error: 'pip install failed.',
      log: `${index}\n${cause}\nERROR: No matching distribution found for scikit`,
      attempts: [{ groupOrdinal: 0, installer: 'pip', status: 'failed', mutationRisk: 'possible' }]
    }
    const projected = compactManagePackagesResult(raw)
    expect(projected).toMatchObject({ diagnostics: `${index}\n${cause}`, attempts: raw.attempts })
    const delivered = serializeNotebookToolResult(projected, NOTEBOOK_MCP_CONTROL_RESULT_LIMIT)
    expect(delivered).toContain('from versions: none')
    expect(delivered).not.toContain('No matching distribution found')
    expect(raw.log).toContain('No matching distribution found')
  })

  it.each([
    'ERROR: Could not find a version that satisfies the requirement pkg>=2 (from versions: 1.0)\nERROR: No matching distribution found for other',
    'ERROR: Could not find a version that satisfies the requirement pkg (from versions: none)\nWARNING: retrying another index\nERROR: No matching distribution found for pkg',
    'ERROR: No matching distribution found for pkg'
  ])('retains independent installer evidence: %s', (log) => {
    expect(compactManagePackagesResult({ ok: false, log })).toMatchObject({ diagnostics: log })
  })

  it('marks incomplete attempt coverage without implying later installers were not attempted', () => {
    const attempts = Array.from({ length: 10 }, (_, groupOrdinal) => ({
      groupOrdinal,
      installer: 'pip',
      status: 'failed',
      mutationRisk: 'possible'
    }))
    expect(compactManagePackagesResult({ ok: false, attempts })).toMatchObject({
      attempts: attempts.slice(0, 8),
      omittedAttempts: 2
    })
  })

  it('preserves an external target alongside a changed package outcome', () => {
    expect(
      compactManagePackagesResult({
        ok: true,
        needsRestart: false,
        target: {
          language: 'python',
          selection: 'explicit-binding',
          runtimeSource: 'external',
          runtimeId: '/usr/bin/python3',
          label: 'System Python'
        },
        packageChanges: [
          {
            name: 'numpy',
            ecosystem: 'python',
            relationship: 'requested',
            change: 'installed',
            afterVersion: '2.2.0'
          }
        ],
        log: 'verbose installer output'
      })
    ).toEqual({
      ok: true,
      needsRestart: false,
      target: {
        language: 'python',
        selection: 'explicit-binding',
        runtimeSource: 'external',
        runtimeId: '/usr/bin/python3',
        label: 'System Python'
      },
      packageChanges: [
        {
          name: 'numpy',
          ecosystem: 'python',
          relationship: 'requested',
          change: 'installed',
          afterVersion: '2.2.0'
        }
      ]
    })
  })

  it('keeps the package outcome while omitting verbose installer diagnostics', () => {
    const compact = compactManagePackagesResult({
      ok: true,
      needsRestart: true,
      method: 'conda',
      environmentName: 'default-r',
      prefix: '/runtime/envs/default-r',
      fallbackUsed: false,
      target: {
        language: 'r',
        selection: 'explicit-binding',
        runtimeSource: 'managed',
        environmentName: 'r-stats',
        runtimeId: '/runtime/envs/r-stats/bin/R',
        label: 'conda: r-stats',
        prefix: '/runtime/envs/r-stats'
      },
      packageChanges: [
        {
          name: 'dplyr',
          ecosystem: 'r',
          relationship: 'requested',
          change: 'unchanged',
          beforeVersion: '1.1.4',
          afterVersion: '1.1.4'
        },
        {
          name: 'cli',
          ecosystem: 'r',
          relationship: 'unattributed',
          change: 'updated',
          beforeVersion: '3.6.4',
          afterVersion: '3.6.5',
          source: {
            type: 'github',
            repository: 'r-lib/cli',
            ref: 'main',
            commit: 'abc123',
            subdirectory: 'packages/cli'
          }
        }
      ],
      log: JSON.stringify({
        actions: {
          FETCH: [{ name: 'r-dplyr', depends: Array.from({ length: 100 }, () => 'dependency') }],
          LINK: [{ name: 'r-dplyr' }]
        }
      }),
      attempts: [
        {
          groupOrdinal: 0,
          installer: 'conda',
          packages: ['r-dplyr'],
          status: 'succeeded',
          mutationRisk: 'confirmed'
        }
      ]
    }) as Record<string, unknown>

    expect(compact).toEqual({
      ok: true,
      needsRestart: true,
      method: 'conda',
      environmentName: 'default-r',
      fallbackUsed: false,
      target: {
        language: 'r',
        selection: 'explicit-binding',
        runtimeSource: 'managed',
        environmentName: 'r-stats',
        runtimeId: '/runtime/envs/r-stats/bin/R',
        label: 'conda: r-stats',
        prefix: '/runtime/envs/r-stats'
      },
      packageChanges: [
        {
          name: 'dplyr',
          ecosystem: 'r',
          relationship: 'requested',
          change: 'unchanged',
          beforeVersion: '1.1.4',
          afterVersion: '1.1.4'
        },
        {
          name: 'cli',
          ecosystem: 'r',
          relationship: 'unattributed',
          change: 'updated',
          beforeVersion: '3.6.4',
          afterVersion: '3.6.5',
          source: {
            type: 'github',
            repository: 'r-lib/cli',
            ref: 'main',
            commit: 'abc123',
            subdirectory: 'packages/cli'
          }
        }
      ]
    })
    expect(JSON.stringify(compact)).not.toContain('FETCH')
    expect(JSON.stringify(compact)).not.toContain('r-dplyr')
  })

  it.each([
    'ERROR: No matching distribution found for unavailable-package',
    'ERROR: Permission denied: /runtime/site-packages'
  ])('preserves the installer diagnosis on failure: %s', (diagnosis) => {
    const result = compactManagePackagesResult({
      ok: false,
      needsRestart: false,
      error: 'pip install failed.',
      log: diagnosis,
      attempts: [{ groupOrdinal: 0, installer: 'pip', status: 'failed', mutationRisk: 'possible' }]
    })
    expect(result).toMatchObject({
      diagnostics: diagnosis,
      attempts: [{ groupOrdinal: 0, installer: 'pip', status: 'failed', mutationRisk: 'possible' }]
    })
  })

  it('bounds and redacts failure output while retaining the final installer diagnosis', () => {
    const result = compactManagePackagesResult({
      ok: false,
      needsRestart: false,
      fallbackUsed: true,
      error: 'conda and pip install both failed.',
      log:
        'password="FAKE_TEST_SECRET"\nghp_FAKEtest1234567890\n' +
        'https://user:credential@example.org/t/FAKE_PATH_SECRET/simple?channel=FAKE_QUERY_SECRET#FAKE_FRAGMENT_SECRET\n' +
        'x'.repeat(20000) +
        '\nERROR: No matching distribution found for unavailable-package',
      attempts: [
        {
          groupOrdinal: 0,
          installer: 'conda',
          status: 'failed',
          mutationRisk: 'none',
          reason: 'package-not-found'
        },
        { groupOrdinal: 1, installer: 'pip', status: 'failed', mutationRisk: 'possible' }
      ]
    }) as Record<string, unknown>
    expect(result.attempts).toHaveLength(2)
    expect(result.diagnostics).toContain('No matching distribution found')
    expect(result.diagnostics).toContain('omitted')
    expect(JSON.stringify(result)).not.toMatch(
      /credential|FAKE_TEST_SECRET|ghp_FAKEtest1234567890|FAKE_PATH_SECRET|FAKE_QUERY_SECRET|FAKE_FRAGMENT_SECRET/
    )
    expect(JSON.stringify(result, null, 2).length).toBeLessThan(NOTEBOOK_MCP_CONTROL_RESULT_LIMIT)
  })

  it('retains a concise failure reason and passes through non-object results', () => {
    expect(
      compactManagePackagesResult({
        ok: false,
        needsRestart: false,
        log: 'very verbose diagnostics',
        target: {
          language: 'python',
          selection: 'implicit-default',
          runtimeSource: 'managed',
          environmentName: 'default-python',
          runtimeId: '/runtime/envs/default-python/bin/python',
          label: 'default-python',
          prefix: '/runtime/envs/default-python'
        },
        failureStage: 'verification',
        error: 'Package installation could not be verified: dplyr.'
      })
    ).toEqual({
      ok: false,
      needsRestart: false,
      target: {
        language: 'python',
        selection: 'implicit-default',
        runtimeSource: 'managed',
        environmentName: 'default-python',
        runtimeId: '/runtime/envs/default-python/bin/python',
        label: 'default-python',
        prefix: '/runtime/envs/default-python'
      },
      failureStage: 'verification',
      error: 'Package installation could not be verified: dplyr.',
      diagnostics: 'very verbose diagnostics'
    })
    expect(compactManagePackagesResult(null)).toBeNull()
    expect(compactManagePackagesResult('x')).toBe('x')
  })
})

describe('notebook control tool results', () => {
  it('gives every notebook tool a global result budget and projects only results that need it', () => {
    for (const tool of NOTEBOOK_RPC_TOOLS) {
      // Directory discovery must return a complete reusable snapshot, never a truncated list.
      if (tool.name === 'list_authorized_directories') expect(tool.resultLimitChars).toBeUndefined()
      else expect(tool.resultLimitChars, tool.name).toBeGreaterThan(0)
      if (!tool.name.includes('memor')) expect(tool.mapResult, tool.name).toBeTypeOf('function')
    }
  })

  it('projects directory discovery without the internal record revision', () => {
    const tool = NOTEBOOK_RPC_TOOLS.find(
      (candidate) => candidate.name === 'list_authorized_directories'
    )!
    const directories = [
      {
        path: '/Users/test/Research',
        name: 'Research',
        access: 'ro' as const,
        grantedAt: '2026-10-21T00:00:00.000Z'
      }
    ]
    expect(tool.mapResult?.({ revision: 'revision-1', directories }, {})).toEqual({ directories })
  })

  it('pages selectable runtimes without making omitted runtime IDs undiscoverable', () => {
    const compact = compactListRuntimesResult(
      {
        runtimes: Array.from({ length: 45 }, (_, index) => ({
          language: 'python',
          runtimeId: `managed-python-${index}`,
          source: 'managed',
          provenance: 'app-managed',
          interpreterPath: '/private/runtime/bin/python',
          label: `Managed Python ${index}`,
          version: '3.13',
          runnable: true,
          bound: true
        })),
        bindings: {
          python: {
            language: 'python',
            runtimeId: 'managed-python',
            source: 'managed',
            provenance: 'app-managed',
            interpreterPath: '/private/runtime/bin/python',
            label: 'Managed Python'
          }
        }
      },
      { offset: 40, limit: 5 }
    ) as Record<string, unknown>

    expect(compact).toMatchObject({ runtimeCount: 45, offset: 40 })
    expect(compact.runtimes).toHaveLength(5)
    expect(compact).not.toHaveProperty('nextOffset')
    expect(JSON.stringify(compact)).toContain('managed-python-44')
    expect(JSON.stringify(compact)).not.toContain('interpreterPath')
    expect(JSON.stringify(compact)).not.toContain('/private/runtime')
  })

  it('projects bind, shutdown, and environment receipts to their next-step fields', () => {
    expect(
      compactRuntimeBindingResult({
        bound: {
          language: 'r',
          runtimeId: 'managed-r',
          source: 'managed',
          provenance: 'app-managed',
          interpreterPath: '/private/runtime/bin/R',
          label: 'Managed R',
          status: 'active'
        },
        bindings: { r: { interpreterPath: '/private/runtime/bin/R' } }
      })
    ).toEqual({
      bound: {
        language: 'r',
        runtimeId: 'managed-r',
        source: 'managed',
        provenance: 'app-managed',
        label: 'Managed R',
        status: 'active'
      }
    })
    expect(
      compactShutdownResult({ sessionId: 'session-1', status: 'shutdown', cells: [] })
    ).toEqual({
      sessionId: 'session-1',
      status: 'shutdown'
    })
    const createdEnvironment = compactManageEnvironmentsResult(
      {
        created: {
          name: 'env-39',
          language: 'python',
          runtimeId: '/private/runtime/envs/env-39/bin/python',
          runnable: true,
          detail: 'x'.repeat(10_000)
        },
        environments: Array.from({ length: 40 }, (_, index) => ({
          name: `env-${index}`,
          language: 'python',
          ready: true,
          isDefault: false,
          sizeBytes: 10,
          internalPath: `/private/env-${index}`
        }))
      },
      { action: 'create', offset: 30, limit: 10 }
    ) as Record<string, unknown>
    expect(createdEnvironment).not.toHaveProperty('environmentCount')
    expect(createdEnvironment).not.toHaveProperty('offset')
    expect(createdEnvironment).not.toHaveProperty('environments')
    expect(createdEnvironment).not.toHaveProperty('nextOffset')
    expect(createdEnvironment.created).toEqual({
      name: 'env-39',
      language: 'python',
      runtimeId: '/private/runtime/envs/env-39/bin/python',
      runnable: true,
      detail: expect.stringContaining('omitted from this tool response')
    })
    expect(
      compactManageEnvironmentsResult(
        { environments: [{ name: 'must-not-leak' }] },
        { action: 'create' }
      )
    ).toEqual({})

    expect(
      compactManageEnvironmentsResult(
        { removed: { name: 'env-39' }, environments: [{ name: 'stale-snapshot' }] },
        { action: 'remove' }
      )
    ).toEqual({ removed: { name: 'env-39' } })

    const listedEnvironments = compactManageEnvironmentsResult(
      {
        environments: Array.from({ length: 40 }, (_, index) => ({
          name: `env-${index}`,
          language: 'python',
          ready: true,
          isDefault: false,
          sizeBytes: 10,
          internalPath: `/private/env-${index}`
        }))
      },
      { action: 'list', offset: 30, limit: 10 }
    ) as Record<string, unknown>
    expect(listedEnvironments).toMatchObject({ offset: 30 })
    expect(listedEnvironments).not.toHaveProperty('environmentCount')
    expect(listedEnvironments.environments).toHaveLength(10)
    expect(listedEnvironments).not.toHaveProperty('nextOffset')
    expect(JSON.stringify(listedEnvironments)).toContain('env-39')
    expect(JSON.stringify(listedEnvironments)).not.toContain('internalPath')
  })

  it.each([false, true])(
    'keeps failed bind/switch receipts explicit when bindingChanged=%s',
    (bindingChanged) => {
      expect(
        compactRuntimeBindingResult({
          ok: false,
          bindingChanged,
          error: 'Binding persistence failed. The previous kernel has stopped.',
          target: {
            language: 'python',
            selection: 'explicit-binding',
            runtimeSource: 'managed',
            environmentName: 'current-env',
            runtimeId: '/runtime/envs/current-env/bin/python',
            label: 'conda: current-env',
            prefix: '/runtime/envs/current-env'
          }
        })
      ).toEqual({
        ok: false,
        bindingChanged,
        error: 'Binding persistence failed. The previous kernel has stopped.',
        target: {
          language: 'python',
          selection: 'explicit-binding',
          runtimeSource: 'managed',
          environmentName: 'current-env',
          runtimeId: '/runtime/envs/current-env/bin/python',
          label: 'conda: current-env',
          prefix: '/runtime/envs/current-env'
        }
      })
    }
  )
})

describe('manage_environments tool', () => {
  const tool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'manage_environments')

  it('registers manage_environments backed by the manageEnvironments RPC method', () => {
    expect(tool).toBeDefined()
    expect(tool?.method).toBe('manageEnvironments')
    expect(Object.keys(tool?.inputSchema ?? {})).toEqual(
      expect.arrayContaining(['action', 'language', 'name', 'packages', 'offset', 'limit'])
    )
    expect(tool?.description).toContain('created.runtimeId')
    expect(tool?.description).toContain('does not select')
    expect(
      NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'notebook_bind_runtime')?.description
    ).toContain('no binding exists')
    expect(
      NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'notebook_switch_runtime')?.description
    ).toContain('existing binding')
  })

  it('validates action enum and optional language/name/packages fields', () => {
    const schema = z.object(tool?.inputSchema ?? {})

    expect(
      schema.parse({
        action: 'create',
        language: 'python',
        name: 'my-analysis',
        packages: ['numpy']
      })
    ).toEqual({
      action: 'create',
      language: 'python',
      name: 'my-analysis',
      packages: ['numpy']
    })
    expect(schema.parse({ action: 'list' })).toEqual({ action: 'list' })
    expect(schema.parse({ action: 'remove', name: 'my-analysis' })).toEqual({
      action: 'remove',
      name: 'my-analysis'
    })
    expect(() => schema.parse({ action: 'destroy' })).toThrow()
    expect(() => schema.parse({})).toThrow()
  })

  it('forwards manage_environments input to the manageEnvironments RPC method', async () => {
    const environment = {
      endpoint: 'http://127.0.0.1:4567',
      token: 'secret-token',
      projectId: 'default-project',
      sessionId: 'session-1',
      workspaceCwd: '/workspace'
    }
    const fetchCalls: Array<{ body: string }> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      fetchCalls.push({ body: String(init?.body ?? '') })
      return {
        ok: true,
        json: async () => ({ result: { environments: [] } })
      } as Response
    }) as typeof fetch

    try {
      await callNotebookRpc(environment, tool?.method ?? '', { action: 'list' })

      expect(fetchCalls).toHaveLength(1)
      const body = JSON.parse(fetchCalls[0].body) as { method: string; params: { action?: string } }
      expect(body.method).toBe('manageEnvironments')
      expect(body.params.action).toBe('list')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('uses the contract doc as the manage_environments description', () => {
    expect(tool?.description).toBe(MANAGE_ENVIRONMENTS_DOC)
    expect(MANAGE_ENVIRONMENTS_DOC).toContain('action:"create"')
    expect(MANAGE_ENVIRONMENTS_DOC).toContain('action:"list"')
    expect(MANAGE_ENVIRONMENTS_DOC).toContain('action:"remove"')
    expect(MANAGE_ENVIRONMENTS_DOC).toMatch(/only action:"list".*full.*snapshot/i)
  })
})

describe('compactNotebookExecutionResult', () => {
  it('asks for a new user request without adding the generic Bash retry hint after memory refusal', () => {
    const result = compactNotebookExecutionResult({
      runId: 'refused-bash',
      kernelKind: 'bash',
      status: 'failed',
      recovery: {
        execution: 'not-started',
        retryAfter: 'runtime-ready',
        memoryRejectionCode: 'NOTEBOOK_MEMORY_PRESSURE'
      }
    })
    expect(result).toMatchObject({
      runId: 'refused-bash',
      errorCode: 'NOTEBOOK_MEMORY_PRESSURE',
      recovery: { guidance: expect.stringContaining('wait for a new user request') }
    })
    expect(result).not.toHaveProperty('hint')
  })

  it.each([
    [false, false],
    [true, false],
    [true, true],
    [undefined, undefined]
  ])(
    'preserves dispatch and execution evidence without inferring legacy state: %s, %s',
    (kernelDispatched, executionStarted) => {
      const run = {
        runId: 'failed-run',
        status: 'timeout',
        kernelDispatched,
        executionStarted,
        stderr: 'kernel stopped'
      }
      const foreground = compactNotebookExecutionResult(run)
      const background = NOTEBOOK_RPC_TOOLS.find((tool) => tool.name === 'background_run')!
        .mapResult!({ run }, { action: 'result' })
      const state = compactNotebookStateResult({ recentRuns: [run] }) as { recentRuns: unknown[] }
      for (const result of [foreground, background, state.recentRuns[0]]) {
        const received = JSON.parse(
          serializeNotebookToolResult(result, NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT)
        )
        if (kernelDispatched === undefined) expect(received).not.toHaveProperty('kernelDispatched')
        else expect(received.kernelDispatched).toBe(kernelDispatched)
        if (run.executionStarted === undefined)
          expect(received).not.toHaveProperty('executionStarted')
        else expect(received.executionStarted).toBe(run.executionStarted)
        expect(received.runId).toBe('failed-run')
        expect(received.status).toBe('timeout')
      }
    }
  )

  it('keeps Shell result and cleanup evidence across foreground, background and truncated history', () => {
    const recovery = { execution: 'may-have-run', retryAfter: 'cleanup-verified' }
    const run = {
      kernelKind: 'bash',
      status: 'timeout',
      recovery,
      shellCommandState: 'receipt-missing',
      shellCleanupFailure: 'process',
      stdout: 'x'.repeat(100_000),
      stderr: 'first diagnostic\n' + '\0'.repeat(12000) + '\nfinal cause',
      errorCode: 'shell-cleanup-incomplete',
      executionStarted: false,
      exitCode: null
    }
    const foreground = compactNotebookExecutionResult(run) as Record<string, unknown>
    const background = NOTEBOOK_RPC_TOOLS.find((tool) => tool.name === 'background_run')!
      .mapResult!({ run }, { action: 'result' }) as Record<string, unknown>
    const state = compactNotebookStateResult({ recentRuns: [run] }) as { recentRuns: unknown[] }
    expect(state.recentRuns[0]).toMatchObject({
      status: 'timeout',
      exitCode: null,
      shellCommandState: 'receipt-missing',
      shellCleanupFailure: 'process'
    })
    expect(state.recentRuns[0]).not.toHaveProperty('recovery')
    const page = NOTEBOOK_RPC_TOOLS.find((tool) => tool.name === 'notebook_state')!.mapResult!(
      { runs: [{ ...run, runId: 'saved' }] },
      { runIds: ['saved'], outputStream: 'stdout', outputLimit: 4 }
    )
    expect(page).toMatchObject({
      status: 'timeout',
      exitCode: null,
      shellCommandState: 'receipt-missing',
      shellCleanupFailure: 'process',
      text: 'xxxx',
      nextOffset: 4
    })
    for (const result of [foreground, background]) {
      const serialized = serializeNotebookToolResult(result, NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT)
      expect(serialized.length).toBeLessThanOrEqual(NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT)
      const parsed = JSON.parse(serialized)
      expect(parsed).toMatchObject({
        status: 'timeout',
        exitCode: null,
        shellCommandState: 'receipt-missing',
        shellCleanupFailure: 'process'
      })
      expect(parsed).not.toHaveProperty('recovery')
      expect(parsed.stderr).toMatch(/^first diagnostic[\s\S]*final cause$/u)
    }
    expect(foreground.truncated).toBe(true)
  })

  it('does not treat command output or historical error codes as current recovery facts', () => {
    expect(
      compactNotebookExecutionResult({ stdout: 'SHELL_CLEANUP_INCOMPLETE', exitCode: 0 })
    ).not.toHaveProperty('recovery')
    expect(
      compactNotebookExecutionResult({ errorCode: 'shell-cleanup-incomplete', exitCode: null })
    ).not.toHaveProperty('recovery')
  })
  const runSummary = (text: {
    stdout?: string
    stderr?: string
    traceback?: string
  }): Record<string, unknown> => ({
    runId: 'notebook-run-1',
    executionInvocationId: 'invocation-1',
    status: 'completed',
    text: { stdout: '', stderr: '', traceback: '', plain: [], ...text },
    outputs: [],
    artifacts: [],
    workingFiles: []
  })

  it('applies the compact projection and global budget to every execution tool', () => {
    const notebookTool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'notebook_execute')
    expect(notebookTool?.mapResult?.(runSummary({ stdout: 'ok' }), {})).toEqual(
      compactNotebookExecutionResult(runSummary({ stdout: 'ok' }))
    )
    expect(notebookTool?.resultLimitChars).toBe(NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT)
    const bashTool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'bash_execute')
    expect(
      bashTool?.mapResult?.(
        { runId: 'run-1', status: 'completed', text: { stdout: 'ok', stderr: '' } },
        { command: 'echo ok' }
      )
    ).toEqual(
      compactNotebookExecutionResult({
        runId: 'run-1',
        status: 'completed',
        text: { stdout: 'ok', stderr: '' }
      })
    )
    expect(bashTool?.resultLimitChars).toBe(NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT)
    const replTool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'repl_execute')
    expect(replTool?.mapResult).not.toBe(compactNotebookExecutionResult)
    expect(replTool?.resultLimitChars).toBe(NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT)
  })

  it('keeps diagnostic streams once and removes duplicated structured stream outputs', () => {
    const result = {
      ...runSummary({ stdout: 'answer\n', stderr: 'warning\n' }),
      script: 'print("answer")',
      roots: { dataRoot: '/private/data' },
      outputs: [
        { type: 'stream', name: 'stdout', text: 'answer\n' },
        { type: 'stream', name: 'stderr', text: 'warning\n' },
        { type: 'display', data: { 'text/plain': '42' } }
      ]
    }

    const compact = compactNotebookExecutionResult(result) as Record<string, unknown>

    expect(compact).toMatchObject({
      executionInvocationId: 'invocation-1',
      stdout: 'answer\n',
      stderr: 'warning\n'
    })
    expect(compact).not.toHaveProperty('text')
    expect(compact).not.toHaveProperty('script')
    expect(compact).not.toHaveProperty('roots')
    expect(compact.outputs).toEqual([{ type: 'display', data: { 'text/plain': '42' } }])
  })

  it('returns dependency invalidations to the agent after execution', () => {
    const compact = compactNotebookExecutionResult({
      ...runSummary({}),
      staleness: { state: 'clear' },
      invalidatedRuns: [{ runId: 'run-2', cellId: 'make-result', names: ['df'], state: 'stale' }]
    })

    expect(compact).toMatchObject({
      staleness: { state: 'clear' },
      invalidatedRuns: [{ runId: 'run-2', cellId: 'make-result', names: ['df'], state: 'stale' }]
    })
  })

  it('bounds dependency staleness before execution-result serialization', () => {
    const compact = compactNotebookExecutionResult({
      ...runSummary({ stdout: 'done' }),
      staleness: {
        state: 'stale',
        causedByRunId: 'run-cause',
        names: Array.from({ length: 1_000 }, (_, index) => `variable-${index}`),
        path: Array.from({ length: 1_000 }, (_, index) => `run-${index}`)
      }
    })
    const serialized = serializeNotebookToolResult(compact, NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT)
    const parsed = JSON.parse(serialized) as {
      preview?: string
      staleness?: { names: string[]; path: string[] }
      truncated?: boolean
    }

    expect(serialized.length).toBeLessThanOrEqual(NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT)
    expect(parsed.preview).toBeUndefined()
    expect(parsed.staleness?.names.length).toBeLessThan(1_000)
    expect(parsed.staleness?.path.length).toBeLessThan(1_000)
    expect(parsed.truncated).toBe(true)
  })

  it('keeps a practical diagnostic stream inline for the next agent step', () => {
    const stdout = 'x'.repeat(7_500)

    const compact = compactNotebookExecutionResult(runSummary({ stdout })) as {
      stdout: string
      truncated?: boolean
    }

    expect(compact.stdout).toBe(stdout)
    expect(compact.truncated).toBeUndefined()
  })

  it('omits internal REPL stack frames from the agent-facing error', () => {
    const traceback = [
      'ReferenceError: en2 is not defined',
      '    at <repl>:5:21',
      '    at Script.runInContext (node:vm:149:12)',
      '    at Object.runInContext (node:vm:301:6)',
      '    at run (/Users/alice/open-science/resources/notebook/repl_loop.js:3527:28)'
    ].join('\n')

    const replTool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'repl_execute')
    const summary = runSummary({ traceback })
    const raw = {
      ...summary,
      status: 'failed',
      outputs: [
        {
          type: 'error',
          message: 'ReferenceError: en2 is not defined',
          traceback
        }
      ]
    }
    const compact = replTool?.mapResult?.(raw, {}) as {
      traceback: string
      outputs: Array<Record<string, unknown>>
    }

    expect(compact.traceback).toBe('ReferenceError: en2 is not defined')
    expect(compact.outputs).toEqual([
      { type: 'error', message: 'ReferenceError: en2 is not defined' }
    ])
    expect(JSON.stringify(compact)).not.toContain('<repl>')
    expect(JSON.stringify(compact)).not.toContain('node:vm')
    expect(JSON.stringify(compact)).not.toContain('repl_loop.js')
    expect((summary.text as { traceback: string }).traceback).toBe(traceback)
    expect(raw.outputs[0].traceback).toBe(traceback)
  })

  it('preserves multiline diagnostic text and structured fields while stripping stack frames', () => {
    const message =
      'Error: diagnostic sentinel\n' + JSON.stringify({ code: 'TEST_FAILURE', retryable: false })
    const traceback = `${message}\n    at async <repl>:3:20`
    const replTool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'repl_execute')!
    const compact = replTool.mapResult!({ ...runSummary({ traceback }), status: 'failed' }, {})
    const serialized = serializeNotebookToolResult(compact, NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT)
    expect(JSON.parse(serialized).traceback).toBe(message)
    expect(serialized).not.toContain('<repl>')
  })

  it('keeps connector guidance while omitting host MCP stack frames from the agent-facing error', () => {
    const message =
      'Error: connector call rejected: invalid_arguments. Invalid tool arguments for biomart/get_data: field "mart" is required. Correct the arguments to match the Input schema in the loaded mcp-biomart Skill, then retry the same method once. Do not retry unchanged or bypass host.mcp.'
    const traceback = [
      message,
      '    at Object.hostMcp [as mcp] (/Users/alice/open-science/resources/notebook/repl_loop.js:1024:22)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)',
      '    at async <repl>:3:20',
      '    at async run (/Users/alice/open-science/resources/notebook/repl_loop.js:3562:19)',
      '    at async /Users/alice/open-science/resources/notebook/repl_loop.js:3608:20'
    ].join('\n')
    const replTool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'repl_execute')
    const summary = runSummary({ traceback })
    const raw = {
      ...summary,
      status: 'failed',
      outputs: [{ type: 'error', message, traceback }]
    }

    const compact = replTool?.mapResult?.(raw, {}) as {
      traceback: string
      outputs: Array<Record<string, unknown>>
    }

    expect(compact.traceback).toBe(message)
    expect(compact.outputs).toEqual([{ type: 'error', message }])
    expect(JSON.stringify(compact)).not.toContain('node:internal')
    expect(JSON.stringify(compact)).not.toContain('<repl>')
    expect(JSON.stringify(compact)).not.toContain('repl_loop.js')
    expect((summary.text as { traceback: string }).traceback).toBe(traceback)
    expect(raw.outputs[0].traceback).toBe(traceback)
  })

  it('keeps the actionable SyntaxError after the VM source preamble', () => {
    const traceback = [
      '<repl>:2',
      'const value =',
      '             ^',
      '',
      'SyntaxError: Unexpected end of input',
      '    at new Script (node:vm:117:7)',
      '    at Object.runInContext (node:vm:301:6)',
      '    at run (/Users/alice/open-science/resources/notebook/repl_loop.js:3527:28)'
    ].join('\n')
    const replTool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'repl_execute')

    const compact = replTool?.mapResult?.(
      { ...runSummary({ traceback }), status: 'failed' },
      {}
    ) as { traceback: string }

    expect(compact.traceback).toBe('SyntaxError: Unexpected end of input')
  })

  it('preserves multiline REPL error messages while omitting stack frames', () => {
    const traceback = [
      'Error: first diagnostic line',
      '    at the lab, review the second diagnostic line',
      'third diagnostic line',
      '    at <repl>:1:7',
      '    at run (/Users/alice/open-science/resources/notebook/repl_loop.js:3527:28)'
    ].join('\n')
    const replTool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'repl_execute')

    const compact = replTool?.mapResult?.(
      { ...runSummary({ traceback }), status: 'failed' },
      {}
    ) as { traceback: string }

    expect(compact.traceback).toBe(
      'Error: first diagnostic line\n    at the lab, review the second diagnostic line\nthird diagnostic line'
    )
  })

  it('keeps Python tracebacks intact for the agent', () => {
    const traceback =
      'Traceback (most recent call last):\n  File "analysis.py", line 2\nValueError: boom'

    const compact = compactNotebookExecutionResult({
      ...runSummary({ traceback }),
      kernelKind: 'python',
      status: 'failed'
    }) as { traceback: string }

    expect(compact.traceback).toBe(traceback)
  })

  it('corrects imports of injected document Skill helpers without suggesting package installation', () => {
    for (const [skillId, moduleName] of [
      ['pdf-generation', 'pdf_generation'],
      ['pptx-generation', 'pptx_generation']
    ] as const) {
      const traceback = [
        'Traceback (most recent call last):',
        '  File "<cell>", line 3, in <module>',
        `ModuleNotFoundError: No module named '${moduleName}'`
      ].join('\n')
      const compact = compactNotebookExecutionResult(
        {
          ...runSummary({ traceback }),
          kernelKind: 'python',
          status: 'failed'
        },
        { kernelSkillIds: [skillId] }
      ) as { hint?: string; traceback: string }

      expect(compact.hint).toContain(`Kernel Skill "${skillId}"`)
      expect(compact.hint).toContain(`Do not install ${moduleName}`)
    }
  })

  it('corrects imports of injected figure Skill helpers without suggesting package installation', () => {
    const kernelSkillIds = ['figure-style', 'figure-composer', 'paper-narrative']

    for (const [skillId, moduleName] of [
      ['figure-style', 'figure_style'],
      ['figure-composer', 'figure_composer'],
      ['paper-narrative', 'paper_narrative']
    ] as const) {
      const traceback = [
        'Traceback (most recent call last):',
        '  File "<cell>", line 3, in <module>',
        `ModuleNotFoundError: No module named '${moduleName}'`
      ].join('\n')

      const compact = compactNotebookExecutionResult(
        {
          ...runSummary({ traceback }),
          kernelKind: 'python',
          status: 'failed'
        },
        { kernelSkillIds }
      ) as { hint?: string; traceback: string }

      expect(compact.traceback).toBe(traceback)
      expect(compact.hint).toContain(`Kernel Skill "${skillId}"`)
      expect(compact.hint).toContain('not a Python package')
      expect(compact.hint).toContain(
        'kernelSkillIds: ["figure-style","figure-composer","paper-narrative"]'
      )
      expect(compact.hint).toContain('call its exported functions directly')
      expect(compact.hint).toContain(`Do not install ${moduleName}`)
    }

    const ordinaryMissingPackage = compactNotebookExecutionResult(
      {
        ...runSummary({
          traceback: [
            'Traceback (most recent call last):',
            '  File "<cell>", line 1, in <module>',
            "ModuleNotFoundError: No module named 'pandas'"
          ].join('\n')
        }),
        kernelKind: 'python',
        status: 'failed'
      },
      { kernelSkillIds }
    ) as { hint?: string }
    expect(ordinaryMissingPackage.hint).toBeUndefined()

    const helperInternalFailure = compactNotebookExecutionResult(
      {
        ...runSummary({
          traceback: [
            'Traceback (most recent call last):',
            '  File "<cell>", line 1, in <module>',
            '  File "<open-science-helper:figure-style>", line 2, in apply_figure_style',
            "ModuleNotFoundError: No module named 'figure_style'"
          ].join('\n')
        }),
        kernelKind: 'python',
        status: 'failed'
      },
      { kernelSkillIds }
    ) as { hint?: string }
    expect(helperInternalFailure.hint).toBeUndefined()

    const unverifiedCustomHelper = compactNotebookExecutionResult(
      {
        ...runSummary({
          traceback: [
            'Traceback (most recent call last):',
            '  File "<cell>", line 1, in <module>',
            "ModuleNotFoundError: No module named 'foo_bar'"
          ].join('\n')
        }),
        kernelKind: 'python',
        status: 'failed'
      },
      { kernelSkillIds: ['foo-bar'] }
    ) as { hint?: string }
    expect(unverifiedCustomHelper.hint).toBeUndefined()
  })

  it('preserves producer truncation when no additional MCP clipping is needed', () => {
    const compact = compactNotebookExecutionResult({
      ...runSummary({ stdout: 'retained prefix' }),
      truncated: true
    }) as { truncated?: boolean; note?: string }

    expect(compact.truncated).toBe(true)
    expect(compact.note).toContain('during capture')
  })

  it('keeps a practical connector trailing result inline', () => {
    const text = 'x'.repeat(7_500)
    const compact = compactNotebookExecutionResult({
      ...runSummary({}),
      outputs: [{ type: 'display', data: { 'text/plain': text } }]
    }) as { outputs: Array<{ data: Record<string, string> }>; truncated?: boolean }

    expect(compact.outputs[0].data['text/plain']).toBe(text)
    expect(compact.truncated).toBeUndefined()
  })

  it('elides an image display output while preserving its notebook-preview marker', () => {
    const base64 = 'A'.repeat(60_000)
    const result = {
      ...runSummary({ stdout: 'done' }),
      outputs: [{ type: 'display', data: { 'image/png': base64, 'text/plain': 'small' } }]
    }

    const compact = compactNotebookExecutionResult(result) as {
      outputs: { data: Record<string, string> }[]
    }

    expect(compact.outputs[0].data['image/png']).toContain('image/png')
    expect(compact.outputs[0].data['image/png']).toContain('omitted')
    expect(compact.outputs[0].data['image/png'].length).toBeLessThan(200)
    expect(compact.outputs[0].data['text/plain']).toBe('small')
    const serialized = JSON.stringify(compact)
    expect(serialized.length).toBeLessThan(2_000)
    expect(() => JSON.parse(serialized)).not.toThrow()
    expect(result.outputs[0].data['image/png'].length).toBe(60_000)
  })

  it('applies a global execution-result budget to multiple large fields', () => {
    const oversized = Array.from({ length: 100_000 }, (_, index) => `${index % 10}`).join('')
    const result = {
      status: 'completed',
      executionInvocationId: 'invocation-1',
      environment: oversized,
      stdout: oversized,
      stderr: oversized,
      traceback: oversized,
      outputs: [
        { type: 'stream', name: 'stdout', text: oversized },
        { type: 'json', data: { value: oversized } }
      ]
    }

    const serialized = serializeNotebookToolResult(
      compactNotebookExecutionResult(result),
      NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT
    )

    expect(NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT).toBe(24_000)
    expect(serialized.length).toBeLessThanOrEqual(NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT)
    expect(tokenizer.encode(serialized).length).toBeLessThanOrEqual(8_000)
    expect(JSON.parse(serialized)).toMatchObject({
      status: 'completed',
      executionInvocationId: 'invocation-1',
      truncated: true
    })
    expect(result.stdout.length).toBe(oversized.length)
  })

  it('passes through payloads that are neither run summaries nor state', () => {
    expect(compactNotebookExecutionResult(null)).toBeNull()
    expect(compactNotebookExecutionResult('plain')).toBe('plain')
  })
})

describe('compactNotebookStateResult', () => {
  it('keeps recovery on the latest attempt without repeating historical guidance', () => {
    const recovery = { execution: 'not-started', retryAfter: 'cleanup-verified' }
    const state = {
      recentRuns: [
        { runId: 'old', status: 'failed', recovery },
        { runId: 'latest', status: 'failed', recovery }
      ]
    }
    const compact = compactNotebookStateResult(state)
    const parsed = JSON.parse(serializeNotebookToolResult(compact, NOTEBOOK_MCP_STATE_RESULT_LIMIT))
    expect(parsed.recentRuns[0]).not.toHaveProperty('recovery')
    expect(parsed.recentRuns[1].recovery).toMatchObject(recovery)
    expect(parsed.recentRuns[1].recovery.guidance).toContain('not started')
  })

  it('identifies foreground runs in notebook_state without publishing internal receipts', () => {
    const tool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'notebook_state')!
    const state = tool.mapResult!(
      {
        runs: [
          { runId: 'a', executionInvocationId: 'first', submissionIdentity: 'private-a' },
          { runId: 'b', executionInvocationId: 'second', submissionIdentity: 'private-b' }
        ]
      },
      {}
    )
    expect(state).toMatchObject({
      recentRuns: [
        { runId: 'a', executionInvocationId: 'first' },
        { runId: 'b', executionInvocationId: 'second' }
      ]
    })
    expect(JSON.stringify(state)).not.toContain('submissionIdentity')
  })

  it('requests only the recent runs used by the notebook_state projection', async () => {
    const tool = NOTEBOOK_RPC_TOOLS.find((entry) => entry.name === 'notebook_state')
    expect(tool?.mapResult?.({ runs: [] }, {})).toEqual(compactNotebookStateResult({ runs: [] }))
    expect(tool?.resultLimitChars).toBe(NOTEBOOK_MCP_STATE_RESULT_LIMIT)
    await callNotebookRpc(
      {
        endpoint: 'http://localhost',
        token: 'token',
        sessionId: 'session',
        workspaceCwd: '/work',
        projectId: 'project'
      },
      tool!.method,
      {},
      async (_endpoint, init) => {
        expect(JSON.parse(String(init.body)).params.historyLimit).toBe(10)
        return Response.json({ result: {} })
      }
    )
  })

  it('returns bounded recent metadata without duplicating the complete run history', () => {
    const runs = Array.from({ length: 20 }, (_, index) => ({
      runId: `run-${index}`,
      cellId: `cell-${index}`,
      kernelKind: 'python',
      status: 'completed',
      truncated: index === 19,
      startedAt: index,
      endedAt: index + 1,
      script: 'print(1)'.repeat(10_000),
      text: {
        stdout: `output-${index}`.repeat(10_000),
        stderr: '',
        traceback: '',
        plain: []
      },
      outputs: [{ type: 'stream', name: 'stdout', text: `output-${index}`.repeat(10_000) }]
    }))
    const state = {
      sessionId: 'session-1',
      kernelStatus: 'idle',
      cwd: '/workspace',
      dataRoot: '/workspace/data',
      runCount: 125,
      cells: [
        { id: 'cell-19', language: 'python', code: 'x'.repeat(100_000), status: 'completed' }
      ],
      runs,
      recentRuns: runs,
      environments: [],
      runtimeBindings: {}
    }

    const compact = compactNotebookStateResult(state) as Record<string, unknown>
    const serialized = serializeNotebookToolResult(compact, NOTEBOOK_MCP_STATE_RESULT_LIMIT)
    const parsed = JSON.parse(serialized) as Record<string, unknown>

    expect(serialized.length).toBeLessThanOrEqual(NOTEBOOK_MCP_STATE_RESULT_LIMIT)
    expect(tokenizer.encode(serialized).length).toBeLessThanOrEqual(2_000)
    expect(parsed).not.toHaveProperty('runs')
    expect(parsed).toHaveProperty('runCount', 125)
    expect((parsed.recentRuns as unknown[]).length).toBe(10)
    expect(serialized).not.toContain('print(1)')
    expect(serialized).not.toContain('outputs')
    expect(serialized).not.toContain('code')
    expect(serialized).toContain('output-19')
    expect(parsed.recentRuns).toEqual(
      expect.arrayContaining([expect.objectContaining({ runId: 'run-19', truncated: true })])
    )
  })

  it('keeps the latest successful text result available for recovery', () => {
    const state = {
      sessionId: 'session-1',
      runs: [
        {
          runId: 'run-1',
          status: 'completed',
          text: { stdout: '', stderr: '', traceback: '', plain: [] },
          outputs: [{ type: 'display', data: { 'text/plain': 'older result' } }]
        },
        {
          runId: 'run-2',
          status: 'completed',
          text: { stdout: '', stderr: '', traceback: '', plain: [] },
          outputs: [
            {
              type: 'display',
              data: { 'text/plain': '{"total_count":42}', 'image/png': 'A'.repeat(60_000) }
            }
          ]
        }
      ]
    }

    const compact = compactNotebookStateResult(state) as {
      recentRuns: Array<Record<string, unknown>>
    }

    expect(compact.recentRuns[0]).not.toHaveProperty('outputPreview')
    expect(compact.recentRuns[1]).toHaveProperty('outputPreview', '{"total_count":42}')
    expect(JSON.stringify(compact)).not.toContain('image/png')
  })

  it('keeps REPL connector guidance without exposing its host stack through notebook_state', () => {
    const message =
      'Error: connector call rejected: invalid_arguments. Invalid tool arguments for biomart/get_data: field "mart" is required. Correct the arguments to match the Input schema in the loaded mcp-biomart Skill, then retry the same method once. Do not retry unchanged or bypass host.mcp.'
    const traceback = [
      message,
      '    at Object.hostMcp [as mcp] (/Users/alice/open-science/resources/notebook/repl_loop.js:1024:22)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:103:5)',
      '    at async <repl>:3:20',
      '    at async run (/Users/alice/open-science/resources/notebook/repl_loop.js:3562:19)'
    ].join('\n')
    const state = {
      sessionId: 'session-1',
      runs: [
        {
          runId: 'run-1',
          kernelKind: 'repl',
          status: 'failed',
          text: { stdout: '', stderr: '', traceback, plain: [] }
        }
      ]
    }

    const compact = compactNotebookStateResult(state) as {
      recentRuns: Array<{ outputPreview?: string }>
    }
    const serialized = JSON.stringify(compact)

    expect(compact.recentRuns[0].outputPreview).toBe(message)
    expect(serialized).not.toContain('node:internal')
    expect(serialized).not.toContain('<repl>')
    expect(serialized).not.toContain('repl_loop.js')
    expect(state.runs[0].text.traceback).toBe(traceback)
  })

  it('bounds dependency staleness on compact recent runs', () => {
    const recentRuns = Array.from({ length: 10 }, (_, index) => ({
      runId: `run-${index}`,
      cellId: `cell-${index}`,
      status: 'completed'
    }))
    const runStaleness = Object.fromEntries(
      recentRuns.map((run) => [
        run.runId,
        {
          state: 'stale',
          causedByRunId: 'run-cause',
          names: Array.from({ length: 1_000 }, (_, index) => `variable-${index}`),
          path: Array.from({ length: 1_000 }, (_, index) => `run-${index}`)
        }
      ])
    )
    const compact = compactNotebookStateResult({
      sessionId: 'session-1',
      runs: recentRuns,
      recentRuns,
      runStaleness
    })
    const serialized = serializeNotebookToolResult(compact, NOTEBOOK_MCP_STATE_RESULT_LIMIT)
    const parsed = JSON.parse(serialized) as {
      preview?: string
      recentRuns?: Array<{ staleness?: { names: string[]; path: string[] } }>
    }

    expect(serialized.length).toBeLessThanOrEqual(NOTEBOOK_MCP_STATE_RESULT_LIMIT)
    expect(parsed.preview).toBeUndefined()
    expect(parsed.recentRuns).toHaveLength(10)
    expect(parsed.recentRuns?.[0]?.staleness?.names.length).toBeLessThan(1_000)
    expect(parsed.recentRuns?.[0]?.staleness?.path.length).toBeLessThan(1_000)
  })

  it('passes through non-object state results', () => {
    expect(compactNotebookStateResult(null)).toBeNull()
    expect(compactNotebookStateResult('plain')).toBe('plain')
  })

  it('enforces the state budget when runtime metadata is unexpectedly large', () => {
    const state = compactNotebookStateResult({
      sessionId: 'session-1',
      kernelStatus: 'idle',
      cells: [],
      runs: [],
      recentRuns: [],
      runtimeBindings: { python: { runtimeId: 'x'.repeat(100_000) } }
    })
    const serialized = serializeNotebookToolResult(state, NOTEBOOK_MCP_STATE_RESULT_LIMIT)

    expect(serialized.length).toBeLessThanOrEqual(NOTEBOOK_MCP_STATE_RESULT_LIMIT)
    expect(tokenizer.encode(serialized).length).toBeLessThanOrEqual(2_000)
    expect(JSON.parse(serialized)).toMatchObject({
      sessionId: 'session-1',
      kernelStatus: 'idle',
      truncated: true
    })
  })
})

describe('compactRestartResult', () => {
  it('reduces a full session state to a compact restart confirmation', () => {
    const state = {
      sessionId: 's1',
      kernelStatus: 'idle',
      cells: [{ id: 'c1' }, { id: 'c2' }],
      runs: [{ runId: 'r1', script: 'x'.repeat(5000) }],
      recentRuns: [{ runId: 'r1' }]
    }

    const compact = compactRestartResult(state) as Record<string, unknown>

    expect(compact.sessionId).toBe('s1')
    expect(compact.kernelStatus).toBe('idle')
    expect(compact.status).toBe('restarted')
    expect(compact.cells).toBe(2)
    expect(String(compact.note)).toContain('fresh process starts on the next execution')
    expect(String(compact.note)).toContain('interrupted writes may be partial')
    // The verbose run history is NOT carried into the agent-facing restart result.
    const serialized = JSON.stringify(compact)
    expect(serialized).not.toContain('runs')
    expect(serialized).not.toContain('script')
    expect(serialized.length).toBeLessThan(400)
  })

  it('passes through a non-object restart result unchanged', () => {
    expect(compactRestartResult(null)).toBeNull()
    expect(compactRestartResult('x')).toBe('x')
  })
})

;(await import('../../../test/runtime-metadata')).configureTestRuntimeMetadata()

describe('manual kernel termination feedback', () => {
  const environment = {
    endpoint: 'http://127.0.0.1:4567',
    token: 'secret',
    projectId: 'p1',
    sessionId: 's1',
    workspaceCwd: '/workspace'
  }
  const events = [
    {
      id: 'event',
      instanceId: 'kernel',
      projectId: 'p1',
      sessionId: 's1',
      kind: 'python',
      requestedAt: 1,
      comment: 'Use smaller batches',
      status: 'stopped'
    }
  ]
  it('keeps feedback visible even when a tool maps its result', async () => {
    const raw = await callNotebookRpc(
      environment,
      'state',
      {},
      async () =>
        new Response(JSON.stringify({ result: { ok: true }, manualKernelTerminations: events }))
    )
    expect(raw).toEqual({ ok: true })
    const content = buildNotebookToolContent(raw, { mapResult: () => ({ summary: 'done' }) })
    expect(content).toHaveLength(2)
    expect(content[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Use smaller batches')
    })
  })
  it('includes the user reason in interrupted tool errors', async () => {
    await expect(
      callNotebookRpc(
        environment,
        'execute',
        {},
        async () =>
          new Response(
            JSON.stringify({ error: 'Kernel exited', manualKernelTerminations: events }),
            { status: 500 }
          )
      )
    ).rejects.toThrow('Use smaller batches')
  })
})

describe('saved Shell workflow output recovery', () => {
  const stateTool = NOTEBOOK_RPC_TOOLS.find((tool) => tool.name === 'notebook_state')!
  const shellTool = NOTEBOOK_RPC_TOOLS.find((tool) => tool.name === 'bash_execute')!
  const handoff = { orderId: 'synthetic-order', workflowRunId: 'synthetic-run', cacheReady: true }
  const stdout = JSON.stringify({
    data: { outline: '提纲'.repeat(4500), stream: { outline: '提纲'.repeat(4500) } },
    _handoff: handoff
  })

  it('preserves a trailing handoff through the actual Shell projection and final serializer', () => {
    const raw = { runId: 'outline-run', status: 'completed', stdout, stderr: '\0'.repeat(10000) }
    const projected = shellTool.mapResult!(raw, {})
    const reply = JSON.parse(
      serializeNotebookToolResult(projected, NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT)
    )
    expect(reply.stdoutHandoff).toEqual(handoff)
    expect(reply.truncated).toBe(true)
    expect(raw.stdout).toBe(stdout)
    const fallback = JSON.parse(
      serializeNotebookToolResult(
        { ...(projected as object), extra: 'x'.repeat(50000) },
        NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT
      )
    )
    expect(fallback.stdoutHandoff).toEqual(handoff)
    expect(JSON.stringify(fallback).length).toBeLessThanOrEqual(NOTEBOOK_MCP_EXECUTION_RESULT_LIMIT)
  })

  it('pages original stdout after reset without repeating the generation', () => {
    const state = {
      kernelStatus: 'idle',
      runs: [
        { runId: 'outline-run', status: 'completed', text: { stdout } },
        { runId: 'timeout-run', status: 'timeout', text: { stdout: '' } }
      ]
    }
    let offset = 0
    let recovered = ''
    for (;;) {
      const reply = JSON.parse(
        serializeNotebookToolResult(
          stateTool.mapResult!(state, {
            runIds: ['outline-run'],
            outputStream: 'stdout',
            outputOffset: offset
          }),
          NOTEBOOK_MCP_STATE_RESULT_LIMIT
        )
      )
      recovered += reply.text
      expect(reply.captureTruncated).toBe(false)
      if (reply.nextOffset === null) break
      expect(reply.nextOffset).toBeGreaterThan(offset)
      offset = reply.nextOffset
    }
    expect(recovered).toBe(stdout)
    expect(JSON.parse(recovered)._handoff).toEqual(handoff)
    expect(() =>
      stateTool.mapResult!(state, { runIds: ['foreign-run'], outputStream: 'stdout' })
    ).toThrow('unavailable')
    expect(() => stateTool.mapResult!(state, { outputStream: 'stdout' })).toThrow('exactly one')
    expect(() =>
      stateTool.mapResult!(state, {
        runIds: ['outline-run'],
        outputStream: 'stdout',
        outputOffset: stdout.length + 1
      })
    ).toThrow('offset')
  })

  it('forwards the targeted run through the strict RPC boundary without page-only fields', async () => {
    const { resolveNotebookLocalRpcHandler } = await import('./local-rpc-notebook-adapter')
    const input = {
      runIds: ['old-run'],
      outputStream: 'stdout',
      outputOffset: 8000,
      outputLimit: 1000
    }
    const raw = await callNotebookRpc(
      {
        endpoint: 'http://localhost',
        token: 'token',
        sessionId: 'bound-session',
        projectId: 'project',
        workspaceCwd: '/work'
      },
      'state',
      input,
      async (_endpoint, init) => {
        const params = JSON.parse(String(init.body)).params
        const state = vi.fn(async (request: unknown) => request)
        const handler = resolveNotebookLocalRpcHandler({ state } as never, 'state', params)
        await handler(params)
        expect(state).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: 'bound-session', runIds: ['old-run'] })
        )
        expect(params).not.toHaveProperty('outputOffset')
        expect(params).not.toHaveProperty('outputStream')
        return Response.json({ result: { runs: [{ runId: 'old-run', text: { stdout } }] } })
      }
    )
    const result = stateTool.mapResult!(raw, input) as { text: string }
    expect(result.text).toBe(stdout.slice(8000, 9000))
  })

  it('bounds escaped output pages and reports capture loss without fabricating metadata', () => {
    const raw = { runId: 'r', truncated: true, text: { stdout: '\0'.repeat(4000) } }
    const reply = stateTool.mapResult!(
      { runs: [raw] },
      { runIds: ['r'], outputStream: 'stdout' }
    ) as { text: string; nextOffset: number; captureTruncated: boolean }
    expect(reply.captureTruncated).toBe(true)
    expect(reply.nextOffset).toBe(reply.text.length)
    expect(serializeNotebookToolResult(reply, NOTEBOOK_MCP_STATE_RESULT_LIMIT)).not.toContain(
      'preview truncated'
    )
    for (const text of [
      '{ "_handoff":',
      JSON.stringify({ _handoff: { value: 'x'.repeat(3000) } })
    ]) {
      expect(shellTool.mapResult!({ stdout: text }, {})).not.toHaveProperty('stdoutHandoff')
    }
  })
})
