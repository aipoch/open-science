import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { createInterface } from 'node:readline'

import * as acp from '@agentclientprotocol/sdk'
import { expect, it, vi } from 'vitest'

import {
  ACP_MODEL_CALL_USAGE_META_KEY,
  ACP_MODEL_TURN_COUNT_META_KEY,
  ACP_TURN_TOKEN_USAGE_META_KEY
} from '../../shared/acp'
import type { PersistedChatSession } from '../../shared/session-persistence'

import { CODEX_BRIDGE_MODEL, createCodexFramework } from '../agent-framework/codex'
import { CODEX_VERSION } from './managed-codex'
import { AcpRuntime, type AcpRuntimeOptions } from '../acp/runtime'
import { composeAcpRuntimeBaseOwners } from '../acp/runtime-base-composition'
import { composeAcpRuntimeSessionOwners } from '../acp/runtime-session-composition'
import { toAcpRuntimeEvent } from '../acp/runtime-events'
import { terminateProcessTree } from '../process-tree'
import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import { REVIEWER_BRIDGE_NAMESPACED_TOOLS } from '../reviewer/bridge-tools'
import { runReview } from '../reviewer/orchestrator'
import { ReviewRepository } from '../reviewer/repository'
import { ResponsesToChatCompletionsBridge } from './responses-to-chat-completions-bridge'
import { NativeResponsesCompatibilityProxy } from './native-responses-compatibility'

const adapterPath = process.env.CODEX_ACP_PATH
const nativeCodexPath = process.env.CODEX_NATIVE_PATH
const runLiveContract = Boolean(adapterPath && nativeCodexPath)

const chatSse = (chunks: unknown[]): Response =>
  new Response(
    [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), 'data: [DONE]\n\n'].join(''),
    { headers: { 'content-type': 'text/event-stream' } }
  )

const responsesSse = (events: unknown[]): Response =>
  new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' }
  })

const terminate = async (child: ChildProcessWithoutNullStreams): Promise<void> => {
  await terminateProcessTree(child)
}

const spawnAdapter = (cwd: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams => {
  if (!adapterPath) throw new Error('CODEX_ACP_PATH is required for the live contract')
  return spawn(
    adapterPath.endsWith('.js') ? process.execPath : adapterPath,
    adapterPath.endsWith('.js') ? [adapterPath] : [],
    {
      cwd,
      env: { ...env, INITIAL_AGENT_MODE: 'workspace-write', CODEX_ACP_PROMPT_SUGGESTIONS: 'false' },
      stdio: ['pipe', 'pipe', 'pipe']
    }
  )
}

// The incomplete-item cases are synthetic protocol probes, not captured MiniMax traffic.
it.runIf(runLiveContract).each(['complete-item', 'arguments-done', 'arguments-delta'] as const)(
  'restores a flat native Responses call before the real Codex MCP router dispatches it (%s)',
  async (argumentSource) => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'open-science-codex-native-responses-'))
    const workspace = join(tempRoot, 'workspace')
    const mcpEntry = join(tempRoot, 'echo-mcp.mjs')
    await mkdir(workspace)
    await writeFile(
      mcpEntry,
      [
        `import { McpServer } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/mcp.js'))}`,
        `import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js'))}`,
        `import { z } from ${JSON.stringify(import.meta.resolve('zod'))}`,
        "const server = new McpServer({ name: 'probe-server', version: '1.0.0' })",
        "server.registerTool('echo', { inputSchema: { value: z.string() } }, ({ value }) => ({ content: [{ type: 'text', text: 'echo:' + value }] }))",
        'await server.connect(new StdioServerTransport())'
      ].join('\n'),
      'utf8'
    )

    const upstreamRequests: Record<string, unknown>[] = []
    const upstreamFetch = async (
      _url: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1]
    ): Promise<Response> => {
      const request = JSON.parse(String(init?.body)) as Record<string, unknown>
      upstreamRequests.push(request)
      if (upstreamRequests.length === 1) {
        return responsesSse([
          { type: 'response.created', response: { id: 'native-call' } },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'fc-native-echo',
              type: 'function_call',
              call_id: 'call-native-echo',
              name: 'mcp__probe_server__echo',
              arguments: ''
            }
          },
          ...(argumentSource === 'arguments-delta'
            ? [
                {
                  type: 'response.function_call_arguments.delta',
                  item_id: 'fc-native-echo',
                  output_index: 0,
                  delta: '{"value":"native"}'
                }
              ]
            : argumentSource === 'arguments-done'
              ? [
                  {
                    type: 'response.function_call_arguments.done',
                    item_id: 'fc-native-echo',
                    output_index: 0,
                    arguments: '{"value":"native"}'
                  }
                ]
              : []),
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              type: 'function_call',
              call_id: 'call-native-echo',
              name: 'mcp__probe_server__echo',
              id: 'fc-native-echo',
              arguments: argumentSource === 'complete-item' ? '{"value":"native"}' : ''
            }
          },
          {
            type: 'response.completed',
            response: {
              id: 'native-call',
              usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
            }
          }
        ])
      }
      return responsesSse([
        { type: 'response.created', response: { id: 'native-complete' } },
        {
          type: 'response.output_item.done',
          item: {
            type: 'message',
            id: 'message-native-complete',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'NATIVE_RESPONSES_OK' }]
          }
        },
        {
          type: 'response.completed',
          response: {
            id: 'native-complete',
            usage: { input_tokens: 15, output_tokens: 3, total_tokens: 18 }
          }
        }
      ])
    }

    const proxy = new NativeResponsesCompatibilityProxy(
      { baseUrl: 'https://vendor.invalid/v1', model: 'probe-native-model' },
      upstreamFetch
    )
    const connection = await proxy.start()
    const framework = createCodexFramework()
    const modelConfig = framework.prepareModelConfig(
      {
        type: 'custom',
        apiEndpoints: ['responses'],
        baseUrl: 'https://vendor.invalid/v1',
        model: 'probe-native-model',
        contextWindow: 128_000
      },
      {
        storageRoot: tempRoot,
        executablePath: adapterPath!,
        responsesConnection: connection
      }
    )
    for (const file of modelConfig.configFiles ?? []) {
      await mkdir(dirname(file.path), { recursive: true })
      await writeFile(file.path, file.content, 'utf8')
    }

    const child = spawnAdapter(workspace, {
      ...process.env,
      ...modelConfig.env,
      CODEX_PATH: nativeCodexPath!
    })
    const stderr: string[] = []
    child.stderr.on('data', (chunk) => stderr.push(chunk.toString('utf8')))

    try {
      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
      )
      const result = await acp
        .client({ name: 'open-science-native-responses-contract' })
        .onRequest(acp.methods.client.session.requestPermission, (ctx) => ({
          outcome: {
            outcome: 'selected',
            optionId:
              ctx.params.options.find((option) => option.kind === 'allow_once')?.optionId ??
              ctx.params.options[0].optionId
          }
        }))
        .onRequest(acp.methods.client.fs.readTextFile, () => ({ content: '' }))
        .onRequest(acp.methods.client.fs.writeTextFile, () => ({}))
        .connectWith(stream, async (ctx) => {
          await ctx.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientInfo: { name: 'open-science-native-responses-contract', version: '1.0.0' },
            clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } }
          })
          await ctx.request(acp.methods.agent.providers.set, modelConfig.providerConfiguration!)

          return ctx
            .buildSession({
              cwd: workspace,
              mcpServers: [
                { name: 'probe-server', command: process.execPath, args: [mcpEntry], env: [] }
              ]
            })
            .withSession(async (session) => {
              session.prompt('Call echo once, then report success.')
              const updates: acp.SessionNotification[] = []
              for (;;) {
                const update = await session.nextUpdate()
                if (update.kind === 'stop') return updates
                updates.push(update.notification)
              }
            })
        })

      const upstreamTools = (upstreamRequests[0]?.tools ?? []) as Array<Record<string, unknown>>
      expect(upstreamTools).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'function', name: 'mcp__probe_server__echo' })
        ])
      )
      expect(upstreamTools).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'namespace' })])
      )
      const replay = JSON.stringify(upstreamRequests[1]?.input)
      expect(replay, replay.match(/MCP error[^"]+/)?.[0]).toContain('echo:native')
      expect(JSON.stringify(upstreamRequests[1]?.input)).not.toContain('unsupported call')
      expect(JSON.stringify(result)).toContain('mcp.probe-server.echo')
    } catch (error) {
      throw new Error(`${String(error)}\n${stderr.join('')}`)
    } finally {
      await terminate(child)
      await proxy.close()
      await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  30_000
)

it.runIf(runLiveContract)(
  'does not retry a deterministic native Responses authentication failure',
  async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'open-science-codex-native-auth-'))
    const workspace = join(tempRoot, 'workspace')
    await mkdir(workspace)

    const upstreamFetch = vi.fn(async () =>
      Response.json(
        { error: { message: 'Incorrect API key provided', type: 'authentication_error' } },
        { status: 401 }
      )
    )
    const proxy = new NativeResponsesCompatibilityProxy(
      { baseUrl: 'https://vendor.invalid/v1', model: 'probe-native-model' },
      upstreamFetch
    )
    const connection = await proxy.start()
    const framework = createCodexFramework()
    const modelConfig = framework.prepareModelConfig(
      {
        type: 'custom',
        apiEndpoints: ['responses'],
        baseUrl: 'https://vendor.invalid/v1',
        model: 'probe-native-model',
        contextWindow: 128_000
      },
      {
        storageRoot: tempRoot,
        executablePath: adapterPath!,
        responsesConnection: connection
      }
    )
    for (const file of modelConfig.configFiles ?? []) {
      await mkdir(dirname(file.path), { recursive: true })
      await writeFile(file.path, file.content, 'utf8')
    }

    const child = spawnAdapter(workspace, {
      ...process.env,
      ...modelConfig.env,
      CODEX_PATH: nativeCodexPath!
    })
    const stderr: string[] = []
    child.stderr.on('data', (chunk) => stderr.push(chunk.toString('utf8')))

    try {
      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
      )
      await expect(
        acp
          .client({ name: 'open-science-native-auth-contract' })
          .onRequest(acp.methods.client.session.requestPermission, (ctx) => ({
            outcome: {
              outcome: 'selected',
              optionId:
                ctx.params.options.find((option) => option.kind === 'allow_once')?.optionId ??
                ctx.params.options[0].optionId
            }
          }))
          .onRequest(acp.methods.client.fs.readTextFile, () => ({ content: '' }))
          .onRequest(acp.methods.client.fs.writeTextFile, () => ({}))
          .connectWith(stream, async (ctx) => {
            await ctx.request(acp.methods.agent.initialize, {
              protocolVersion: acp.PROTOCOL_VERSION,
              clientInfo: { name: 'open-science-native-auth-contract', version: '1.0.0' },
              clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } }
            })
            await ctx.request(acp.methods.agent.providers.set, modelConfig.providerConfiguration!)

            await ctx
              .buildSession({ cwd: workspace, mcpServers: [] })
              .withSession(async (session) => {
                session.prompt('Confirm authentication.')
                for (;;) {
                  const update = await session.nextUpdate()
                  if (update.kind === 'stop') return
                }
              })
          })
      ).rejects.toThrow('Incorrect API key provided')

      expect(upstreamFetch).toHaveBeenCalledOnce()
    } catch (error) {
      throw new Error(`${String(error)}\n${stderr.join('')}`)
    } finally {
      await terminate(child)
      await proxy.close()
      await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  30_000
)

it.runIf(runLiveContract)(
  'dispatches a bridged function and reports native compaction through the real Codex MCP router',
  async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'open-science-codex-mcp-bridge-'))
    const codexHome = join(tempRoot, 'codex-home')
    const workspace = join(tempRoot, 'workspace')
    const mcpEntry = join(tempRoot, 'echo-mcp.mjs')
    await Promise.all([mkdir(codexHome), mkdir(workspace)])
    await writeFile(
      mcpEntry,
      [
        "import { createInterface } from 'node:readline'",
        "const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')",
        "createInterface({ input: process.stdin }).on('line', (line) => {",
        '  const message = JSON.parse(line)',
        "  if (message.method === 'initialize') {",
        "    send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'probe-server', version: '1.0.0' } } })",
        "  } else if (message.method === 'tools/list') {",
        "    send({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'echo', description: 'Echo a value.', inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false } }] } })",
        "  } else if (message.method === 'tools/call') {",
        "    send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'echo:' + message.params.arguments.value }] } })",
        '  }',
        '})'
      ].join('\n'),
      'utf8'
    )

    const chatRequests: Record<string, unknown>[] = []
    const upstreamFetch = async (
      _url: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1]
    ): Promise<Response> => {
      const request = JSON.parse(String(init?.body)) as Record<string, unknown>
      chatRequests.push(request)
      if (chatRequests.length === 1) {
        return chatSse([
          {
            id: 'chat-mcp-1',
            model: 'probe-model',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call-probe-echo',
                      type: 'function',
                      function: {
                        name: 'mcp__probe_server__echo',
                        arguments: '{"value":"hello"}'
                      }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          {
            id: 'chat-mcp-1',
            model: 'probe-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }]
          },
          {
            id: 'chat-mcp-1',
            model: 'probe-model',
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
          }
        ])
      }

      return chatSse([
        {
          id: 'chat-mcp-2',
          model: 'probe-model',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: 'MCP_BRIDGE_OK' },
              finish_reason: null
            }
          ]
        },
        {
          id: 'chat-mcp-2',
          model: 'probe-model',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
        },
        {
          id: 'chat-mcp-2',
          model: 'probe-model',
          choices: [],
          usage: { prompt_tokens: 15, completion_tokens: 3, total_tokens: 18 }
        }
      ])
    }

    const bridge = new ResponsesToChatCompletionsBridge(
      {
        baseUrl: 'https://vendor.invalid/v1',
        model: 'probe-model',
        namespacedTools: [
          {
            namespace: 'mcp__probe_server',
            name: 'echo',
            description: 'Echo a value.',
            parameters: {
              type: 'object',
              properties: { value: { type: 'string' } },
              required: ['value'],
              additionalProperties: false
            }
          }
        ]
      },
      upstreamFetch
    )
    const connection = await bridge.start()
    const config = createCodexFramework().prepareModelConfig(
      {
        type: 'custom',
        model: 'probe-model',
        apiEndpoints: ['chat-completions'],
        contextWindow: 1_000_000
      },
      { storageRoot: tempRoot, executablePath: adapterPath!, responsesConnection: connection }
    )
    for (const file of config.configFiles ?? []) {
      await mkdir(dirname(file.path), { recursive: true })
      await writeFile(file.path, file.content)
    }
    const child = spawnAdapter(workspace, {
      ...process.env,
      ...config.env,
      CODEX_PATH: nativeCodexPath!
    })
    const stderr: string[] = []
    child.stderr.on('data', (chunk) => stderr.push(chunk.toString('utf8')))

    try {
      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
      )
      const result = await acp
        .client({ name: 'open-science-mcp-bridge-contract' })
        .onRequest(acp.methods.client.session.requestPermission, (ctx) => ({
          outcome: {
            outcome: 'selected',
            optionId:
              ctx.params.options.find((option) => option.kind === 'allow_once')?.optionId ??
              ctx.params.options[0].optionId
          }
        }))
        .onRequest(acp.methods.client.fs.readTextFile, () => ({ content: '' }))
        .onRequest(acp.methods.client.fs.writeTextFile, () => ({}))
        .connectWith(stream, async (ctx) => {
          await ctx.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientInfo: { name: 'open-science-mcp-bridge-contract', version: '1.0.0' },
            clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } }
          })
          await ctx.request(acp.methods.agent.providers.set, {
            providerId: 'openai',
            apiType: 'openai',
            baseUrl: connection.baseUrl,
            headers: { authorization: `Bearer ${connection.token}` }
          })

          return ctx
            .buildSession({
              cwd: workspace,
              mcpServers: [
                {
                  name: 'probe-server',
                  command: process.execPath,
                  args: [mcpEntry],
                  env: []
                }
              ]
            })
            .withSession(async (session) => {
              const runPrompt = async (
                prompt: string
              ): Promise<{
                updates: acp.SessionNotification[]
                response: acp.PromptResponse
                stopReason: acp.StopReason
              }> => {
                session.prompt(prompt)
                const updates: acp.SessionNotification[] = []
                for (;;) {
                  const update = await session.nextUpdate()
                  if (update.kind === 'stop') {
                    return {
                      updates,
                      response: update.response,
                      stopReason: update.response.stopReason
                    }
                  }
                  updates.push(update.notification)
                }
              }

              const initial = await runPrompt('Call the echo tool once, then report success.')
              const compact = await runPrompt('/compact')
              return { initial, compact }
            })
        })

      const secondMessages = (chatRequests[1]?.messages ?? []) as Array<Record<string, unknown>>
      expect(chatRequests).toHaveLength(3)
      expect(secondMessages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'tool',
            tool_call_id: 'call-probe-echo',
            content: expect.stringContaining('echo:hello')
          })
        ])
      )
      expect(JSON.stringify(result.initial.updates)).toContain('mcp.probe-server.echo')
      expect(JSON.stringify(result.initial.updates)).toContain('MCP_BRIDGE_OK')
      expect(result.initial.updates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            update: expect.objectContaining({
              sessionUpdate: 'usage_update',
              size: 950_000
            })
          })
        ])
      )
      expect(result.initial.response.usage).toMatchObject({
        inputTokens: 15,
        cachedReadTokens: 0,
        outputTokens: 3
      })
      expect(result.initial.response._meta).toMatchObject({
        [ACP_TURN_TOKEN_USAGE_META_KEY]: { inputTokens: 25, outputTokens: 5 },
        [ACP_MODEL_TURN_COUNT_META_KEY]: 2,
        [ACP_MODEL_CALL_USAGE_META_KEY]: [{ inputTokens: 10 }, { inputTokens: 15 }]
      })
      expect(result.initial.stopReason).toBe('end_turn')
      expect(
        result.compact.updates
          .map((notification) => toAcpRuntimeEvent(notification, 'native-compaction'))
          .filter((event) => event?.kind === 'compaction')
      ).toMatchObject([
        { kind: 'compaction', status: 'in_progress' },
        { kind: 'compaction', status: 'completed' }
      ])
      expect(result.compact.updates.map((notification) => notification.update)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sessionUpdate: 'usage_update',
            size: 950_000
          })
        ])
      )
      expect(result.compact.stopReason).toBe('end_turn')
    } catch (error) {
      throw new Error(`${String(error)}\n${stderr.join('')}`)
    } finally {
      await terminate(child)
      await bridge.close()
      await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  30_000
)

it.runIf(runLiveContract)(
  'routes Reviewer evidence, validation, and recovery through real Codex ACP without advertising built-ins',
  async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'open-science-codex-reviewer-bridge-'))
    const codexHome = join(tempRoot, 'codex-home')
    const workspace = join(tempRoot, 'workspace')
    await Promise.all([mkdir(codexHome), mkdir(workspace)])
    const db = createProjectDbClient(tempRoot)

    const chatRequests: Record<string, unknown>[] = []
    const expectedReviewerTools = REVIEWER_BRIDGE_NAMESPACED_TOOLS.map(
      (tool) => `${tool.namespace}__${tool.name}`
    )
    const upstreamFetch = async (
      _url: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1]
    ): Promise<Response> => {
      chatRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      const step = chatRequests.length
      const id = `chat-reviewer-${step}`
      const tool =
        step === 1 || step === 4
          ? expectedReviewerTools.find((name) => name.endsWith('__submit_findings'))
          : step === 3
            ? expectedReviewerTools.find((name) => name.endsWith('__read_turn'))
            : undefined
      const delta = tool
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `call-reviewer-${step}`,
                type: 'function',
                function: { name: tool, arguments: step === 3 ? '{}' : '{"checks":[]}' }
              }
            ]
          }
        : { role: 'assistant', content: step === 2 ? 'Pending checks' : 'REVIEWER_BRIDGE_OK' }
      return chatSse([
        { id, model: 'probe-model', choices: [{ index: 0, delta, finish_reason: null }] },
        {
          id,
          model: 'probe-model',
          choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }]
        }
      ])
    }

    const bridge = new ResponsesToChatCompletionsBridge(
      {
        baseUrl: 'https://vendor.invalid/v1',
        model: 'probe-model',
        namespacedTools: [
          {
            namespace: 'mcp__open_science_notebook',
            name: 'notebook_execute',
            parameters: { type: 'object' }
          }
        ],
        reviewerScope: { namespacedTools: REVIEWER_BRIDGE_NAMESPACED_TOOLS }
      },
      upstreamFetch
    )
    const connection = await bridge.start()
    const stderr: string[] = []
    const options: AcpRuntimeOptions = {
      appVersion: '0.0.0-fixture',
      defaultCwd: workspace,
      spawnProcess: (_command, _args, spawnOptions) => {
        const child = spawnAdapter(workspace, spawnOptions.env ?? {})
        child.stderr.on('data', (chunk) => stderr.push(chunk.toString('utf8')))
        return child
      },
      resolveBackend: () => ({
        framework: createCodexFramework(),
        executablePath: adapterPath!,
        modelRoute: 'codex-bridge',
        contextUsageModel: 'probe-model',
        sessionModel: CODEX_BRIDGE_MODEL,
        env: {
          CODEX_HOME: codexHome,
          CODEX_PATH: nativeCodexPath!,
          MODEL_PROVIDER: 'probe',
          NO_BROWSER: '1',
          CODEX_CONFIG: JSON.stringify({
            model: CODEX_BRIDGE_MODEL,
            model_context_window: 1_000_000,
            model_auto_compact_token_limit: 950_000,
            model_provider: 'probe',
            model_providers: {
              probe: {
                name: 'Bridge reviewer contract',
                base_url: connection.baseUrl,
                env_key: 'CODEX_API_KEY',
                wire_api: 'responses'
              }
            }
          })
        },
        providerConfiguration: {
          providerId: 'openai',
          apiType: 'openai',
          baseUrl: connection.baseUrl,
          headers: { authorization: `Bearer ${connection.token}` }
        },
        responsesTransportLease: {
          selectSkills: async () => [],
          registerReviewerSession: (id) => bridge.registerReviewerSession(id),
          unregisterReviewerSession: (id) => bridge.unregisterReviewerSession(id),
          release: async () => {}
        }
      })
    }
    const baseOwners = composeAcpRuntimeBaseOwners(options)
    const runtime = new AcpRuntime(
      options,
      baseOwners,
      composeAcpRuntimeSessionOwners(options, baseOwners)
    )

    try {
      await migrateApplicationDatabase(db)
      const snapshot: PersistedChatSession = {
        id: 'bridge-ordinary-session',
        projectId: 'bridge-review-project',
        cwd: workspace,
        title: 'Review a greeting',
        status: 'idle',
        createdAt: 1,
        updatedAt: 2,
        messages: [
          {
            id: 'request',
            role: 'user',
            content: 'Hello, bridge fixture.',
            status: 'complete',
            createdAt: 1,
            updatedAt: 1,
            eventIds: []
          },
          {
            id: 'reply',
            role: 'agent',
            content: 'Hello back, bridge fixture.',
            status: 'complete',
            createdAt: 2,
            updatedAt: 2,
            eventIds: []
          }
        ]
      }
      const review = await runReview({
        sessionId: snapshot.id,
        projectId: snapshot.projectId,
        turnMessageId: 'reply',
        getSession: () => snapshot,
        reviewRepository: new ReviewRepository(async () => db),
        acpRuntime: runtime,
        artifactStorageRoot: tempRoot,
        reviewerTimeoutMs: 15_000
      })

      expect(review, review.errorMessage).toMatchObject({
        lifecycle: 'complete',
        outcome: 'pass',
        checks: []
      })
      expect(chatRequests).toHaveLength(5)
      for (const request of chatRequests) {
        const tools = request.tools as Array<{ function: { name: string } }>
        expect(tools.map(({ function: tool }) => tool.name)).toEqual(expectedReviewerTools)
      }
      const [first, rejected, recovery, evidence, accepted] = chatRequests
      expect(JSON.stringify(first.messages)).toContain('<reviewer_instructions>')
      expect(JSON.stringify(first.messages)).toContain('No work products in this turn.')
      expect(JSON.stringify(first.messages)).toContain(
        'Read the audited turn, apply the review rubric, and submit your checks through submit_findings.'
      )
      expect(JSON.stringify(first.tools)).toContain('Copy blockIndex and contentHash')
      expect(JSON.stringify(first.tools)).toContain('Cite source documents in evidence.')
      expect(JSON.stringify(first.tools)).toContain(
        'copy its sourceFindingId from the review request'
      )
      const feedback = 'You must read the frozen turn with read_turn before submitting checks.'
      expect(JSON.stringify(rejected.messages)).toContain(feedback)
      expect(JSON.stringify(recovery.messages)).toContain(
        'The previous turn ended without an accepted review submission.'
      )
      expect(JSON.stringify(recovery.messages)).toContain(feedback)
      expect(JSON.stringify(evidence.messages)).toContain('Hello back, bridge fixture.')
      expect(JSON.stringify(accepted.messages)).toContain('Review checks accepted.')
      expect(JSON.stringify(review)).toContain('REVIEWER_BRIDGE_OK')
    } catch (error) {
      throw new Error(`${String(error)}\n${stderr.join('')}`)
    } finally {
      await runtime.shutdownForQuit()
      await bridge.close()
      await db.$disconnect()
      await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  30_000
)

it.runIf(runLiveContract)(
  'creates an Astra session with bundled metadata from the tested native runtime',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-astra-catalog-'))
    const proxy = new NativeResponsesCompatibilityProxy(
      { baseUrl: 'https://vendor.invalid/v1', model: 'gpt-6-astra' },
      async () => {
        throw new Error('This metadata check must not make a model request')
      }
    )
    const connection = await proxy.start()
    const config = createCodexFramework().prepareModelConfig(
      {
        type: 'official',
        vendorId: 'openai',
        apiEndpoints: ['responses'],
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-6-astra'
      },
      {
        storageRoot: root,
        executablePath: adapterPath!,
        nativeVersion: CODEX_VERSION,
        responsesConnection: connection
      }
    )
    expect(JSON.parse(config.env!.CODEX_CONFIG)).not.toHaveProperty('model_catalog_json')
    for (const file of config.configFiles ?? []) {
      await mkdir(dirname(file.path), { recursive: true })
      await writeFile(file.path, file.content)
    }
    const child = spawnAdapter(root, {
      ...process.env,
      ...config.env,
      CODEX_PATH: nativeCodexPath!
    })
    const stderr: string[] = []
    child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
    try {
      await acp
        .client({ name: 'astra-metadata-contract' })
        .connectWith(
          acp.ndJsonStream(
            Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
            Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
          ),
          async (ctx) => {
            await ctx.request(acp.methods.agent.initialize, {
              protocolVersion: acp.PROTOCOL_VERSION,
              clientCapabilities: {}
            })
            await ctx.request(acp.methods.agent.providers.set, config.providerConfiguration!)
            const session = await ctx.request(acp.methods.agent.session.new, {
              cwd: root,
              mcpServers: []
            })
            expect(session.configOptions).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ id: 'model', currentValue: 'gpt-6-astra' })
              ])
            )
            expect(JSON.stringify(session.configOptions)).toContain('gpt-6-astra')
            await ctx.request(acp.methods.agent.session.close, { sessionId: session.sessionId })
          }
        )
      expect(stderr.join('')).not.toContain('Model metadata for gpt-6-astra not found')
    } finally {
      await terminate(child)
      await proxy.close()
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  30_000
)

it.runIf(runLiveContract)(
  'bundles Astra in the native model catalog without generated metadata',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-native-models-'))
    const child = spawn(nativeCodexPath!, ['app-server'], {
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        USERPROFILE: root,
        CODEX_HOME: root
      },
      stdio: 'pipe',
      windowsHide: true
    })
    const lines = createInterface({ input: child.stdout })
    child.stderr.resume()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const models = await new Promise<Array<{ model: string }>>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Native model/list timed out')), 10_000)
        child.once('error', reject)
        child.once('close', () => reject(new Error('Native app-server closed before model/list')))
        lines.on('line', (line) => {
          const response = JSON.parse(line) as {
            id?: number
            error?: unknown
            result?: { data?: Array<{ model: string }> }
          }
          if (response.error) {
            reject(new Error(JSON.stringify(response.error)))
            return
          }
          if (response.id === 1)
            child.stdin.write(
              JSON.stringify({ id: 2, method: 'model/list', params: { includeHidden: true } }) +
                '\n'
            )
          if (response.id === 2) resolve(response.result?.data ?? [])
        })
        child.stdin.write(
          JSON.stringify({
            id: 1,
            method: 'initialize',
            params: { clientInfo: { name: 'astra-model-contract', version: '1' } }
          }) + '\n'
        )
      })
      expect(models).toEqual(
        expect.arrayContaining([expect.objectContaining({ model: 'gpt-6-astra' })])
      )
    } finally {
      clearTimeout(timer)
      lines.close()
      await terminate(child)
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  }
)

// Uses the real adapter and CLI with synthetic Responses traffic, never subscription credentials.
// The pinned native catalog caps Astra at 872k; model_context_window is a request, not that cap.
it.runIf(runLiveContract).each([
  { type: 'official', contextWindow: undefined, expectedSize: 258_400 },
  { type: 'official', contextWindow: 1_050_000, expectedSize: 828_400 },
  { type: 'codex-isolated', contextWindow: 1_050_000, expectedSize: 828_400 },
  { type: 'codex-shared', contextWindow: 1_050_000, expectedSize: 828_400 },
  {
    type: 'codex-isolated',
    contextWindow: 1_050_000,
    expectedSize: 828_400,
    nextModel: 'gpt-5.5',
    nextSize: 258_400
  }
] as const)(
  'applies $type window $contextWindow through native config and reports $expectedSize (case %#)',
  async (testCase) => {
    const { type, contextWindow, expectedSize } = testCase
    const inputTokens = 'nextModel' in testCase ? 100_000 : 300_000
    const root = await mkdtemp(join(tmpdir(), 'codex-context-window-'))
    const upstream = vi.fn(async () =>
      responsesSse([
        { type: 'response.created', response: { id: 'context-probe' } },
        {
          type: 'response.output_item.done',
          item: {
            type: 'message',
            id: 'context-message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'CONTEXT_OK' }]
          }
        },
        {
          type: 'response.completed',
          response: {
            id: 'context-probe',
            usage: { input_tokens: inputTokens, output_tokens: 3, total_tokens: inputTokens + 3 }
          }
        }
      ])
    )
    const proxy = new NativeResponsesCompatibilityProxy(
      { baseUrl: 'https://vendor.invalid/v1', model: 'gpt-6-astra' },
      upstream
    )
    const connection = await proxy.start()
    const config = createCodexFramework().prepareModelConfig(
      {
        type,
        ...(type === 'official' ? { vendorId: 'openai' as const } : {}),
        apiEndpoints: ['responses'],
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-6-astra',
        contextWindow
      },
      {
        storageRoot: root,
        executablePath: adapterPath!,
        nativeVersion: CODEX_VERSION,
        responsesConnection: connection
      }
    )
    expect(JSON.parse(config.env!.CODEX_CONFIG)).not.toHaveProperty('model_catalog_json')
    const codexHome = config.env!.CODEX_HOME!
    await mkdir(codexHome, { recursive: true })
    // A stale on-disk limit must not win over the app's per-session configuration.
    await writeFile(
      join(codexHome, 'config.toml'),
      (contextWindow
        ? 'model_context_window = 128000\nmodel_auto_compact_token_limit = 100000\n'
        : '') + '[features]\nplugins = false\n'
    )
    const child = spawnAdapter(root, {
      ...process.env,
      ...config.env,
      CODEX_PATH: nativeCodexPath!,
      OPENAI_API_KEY: '',
      CODEX_API_KEY: '',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost'
    })
    const stderr: string[] = []
    child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
    let deadline: ReturnType<typeof setTimeout> | undefined
    let stage = 'initialize'
    try {
      const updates = await Promise.race([
        acp
          .client({ name: 'context-window-contract' })
          .connectWith(
            acp.ndJsonStream(
              Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
              Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
            ),
            async (ctx) => {
              await ctx.request(acp.methods.agent.initialize, {
                protocolVersion: acp.PROTOCOL_VERSION,
                clientCapabilities: {}
              })
              stage = 'provider configuration'
              await ctx.request(acp.methods.agent.providers.set, {
                providerId: 'openai',
                apiType: 'openai',
                baseUrl: connection.baseUrl,
                headers: { authorization: `Bearer ${connection.token}` }
              })
              stage = 'session creation'
              return ctx
                .buildSession({ cwd: root, mcpServers: [] })
                .withSession(async (session) => {
                  const notifications: acp.SessionNotification[] = []
                  const turnCount = 'nextModel' in testCase ? 3 : contextWindow ? 2 : 1
                  for (let turn = 0; turn < turnCount; turn++) {
                    if (turn > 0 && 'nextModel' in testCase) {
                      const model = turn === 1 ? testCase.nextModel : 'gpt-6-astra'
                      await ctx.request(acp.methods.agent.session.setConfigOption, {
                        sessionId: session.sessionId,
                        configId: 'model',
                        value: model
                      })
                      proxy.setModelTarget({ model })
                    }
                    stage = `prompt ${turn + 1}`
                    const turnUpdates: acp.SessionNotification[] = []
                    session.prompt('Reply with CONTEXT_OK.')
                    for (;;) {
                      const update = await session.nextUpdate()
                      if (update.kind === 'stop') break
                      notifications.push(update.notification)
                      turnUpdates.push(update.notification)
                    }
                    expect(turnUpdates.map(({ update }) => update)).toContainEqual(
                      expect.objectContaining({
                        sessionUpdate: 'usage_update',
                        size:
                          turn === 1 && 'nextSize' in testCase ? testCase.nextSize : expectedSize,
                        used: inputTokens
                      })
                    )
                  }
                  return notifications
                })
            }
          ),
        new Promise<never>((_resolve, reject) => {
          deadline = setTimeout(
            () =>
              reject(
                new Error(
                  `Native context probe timed out at ${stage}; requests: ${upstream.mock.calls.length}`
                )
              ),
            20_000
          )
        })
      ])
      expect(updates.map(({ update }) => update)).toContainEqual(
        expect.objectContaining({
          sessionUpdate: 'usage_update',
          size: expectedSize,
          used: inputTokens
        })
      )
      // A retained 100k/244.8k compaction threshold would issue an extra request before turn two.
      // Each model switch performs a native compaction request before the next prompt.
      expect(upstream).toHaveBeenCalledTimes('nextModel' in testCase ? 5 : contextWindow ? 2 : 1)
      expect(stderr.join('')).not.toContain('Model metadata for gpt-6-astra not found')
    } catch (error) {
      throw new Error(`${String(error)}\n${stderr.join('')}`)
    } finally {
      clearTimeout(deadline)
      await terminate(child)
      await proxy.close()
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  30_000
)
