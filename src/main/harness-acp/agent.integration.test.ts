import { readPersistedFailure } from '../../shared/session-persistence/turn-outcome'
import { WebService } from '../web/service'
import { SearchService } from '../web/search-service'
import { WebInvocationOwner } from '../web/invocation-owner'
import { WebInvocationStore } from '../web/invocation-store'
import { WebSnapshotStore } from '../web/snapshot-store'
import { ScheduleMcp } from '../schedules/mcp'
import type { ScheduleManagement } from '../schedules/management'
import { SCHEDULE_TURN_META, type ScheduleCreateRequest } from '../../shared/session-schedules'
import { sanitizeAcpModelCallUsage } from '../../shared/acp'
import * as acp from '@agentclientprotocol/sdk'
import { flushLogs, initLogger } from '@aipoch/diagnostics/node'
import { createHash, randomUUID } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnection, type AddressInfo } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, expect, it, vi } from 'vitest'
import { createJournalAgentStore, type AgentMessage } from '@aipoch/agent-harness'
import * as chatCompletions from '@aipoch/agent-harness/chat-completions'
import sharp from 'sharp'
import { createHarnessAcpAgent } from './agent'
import { contextOwnerIndexPath } from './context-owner-index'
import { createHarnessTracing, type HarnessTracing } from './tracing'
import {
  HARNESS_AUTH_METHOD,
  HARNESS_CHECKPOINT_LOCK_META,
  HARNESS_CHECKPOINT_LOCK_METHOD,
  harnessCheckpointLockSchema,
  HARNESS_EPHEMERAL_SESSION,
  HARNESS_INSTRUCTIONS,
  HARNESS_OWNER,
  HARNESS_STEERING_RECEIPT,
  HARNESS_STEERING_TURN,
  HARNESS_TOOL_LESS,
  HARNESS_TRACE_ENABLED,
  HARNESS_TRACE_READINESS_METHOD,
  HARNESS_USER_TEXT_RANGE,
  type HarnessConfig
} from './config'
import { AgentMcpHttpHost } from '../acp/mcp-http-host'
import { createArtifactSaveFixture } from '../artifacts/save-test-fixtures'
import { ReviewerSessionOwner } from '../acp/reviewer-session-owner'
import { harnessFramework } from '../agent-framework/harness'
import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import { ReviewerMcpServer } from '../reviewer/mcp-server'
import { runReview } from '../reviewer/orchestrator'
import { ReviewRepository } from '../reviewer/repository'
import { resolveTurnScope } from '../reviewer/scope'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { readReviewerMcpStdioProxyConfig } from '../agent-framework/reviewer-mcp-transport'
import { HARNESS_INVOCATION, HARNESS_RECEIPT_METHOD, receiptResponseSchema } from './tool-receipts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { collectPromptFailureFacts } from '../acp/prompt-error'
import { classifyFailure } from '../../shared/failure/classify'
import { ProtocolForwardingBridge } from '../settings/protocol-forwarding-bridge'
import { harnessTurnAdapter } from '../acp/harness-turn-adapter'
import { AcpProviderPromptExecutor } from '../acp/provider-prompt-executor'
import { toAcpRuntimeEvent } from '../acp/runtime-events'
import {
  ACP_STEERING_METHOD,
  buildAcpSteeringParams,
  retainInitializeCapabilities
} from '../acp/native-follow-up'
import { AcpNativeFollowUpWorkflow } from '../acp/native-follow-up-workflow'

const onePixelPng =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

it.each([
  'completed',
  'authentication_error',
  'rate_limit_exceeded',
  'network',
  'cancelled'
] as const)(
  'publishes automatic compaction as the host %s lifecycle without leaking its summary',
  async (outcome) => {
    const providerFailure = outcome !== 'completed' && outcome !== 'cancelled'
    let summaryResponse: ServerResponse | undefined
    const model = await modelServer((body, response) => {
      if (
        JSON.stringify(body.messages.at(-1)).includes('Create a compact continuation checkpoint')
      ) {
        summaryResponse = response
        response.write(': summary pending\n\n')
      } else finish(response, 'answer')
    })
    const seed = await fixture(model.endpoint, undefined, true, 128000)
    const { sessionId } = await seed.connection.agent.request(acp.methods.agent.session.new, {
      cwd: seed.directory,
      mcpServers: []
    })
    for (const size of [35000, 5000, 5000, 5000])
      expect((await prompt(seed.connection, sessionId, 'x'.repeat(size))).stopReason).toBe(
        'end_turn'
      )
    await seed.connection.agent.request(acp.methods.agent.session.close, { sessionId })
    // About 59 KB of history and prompt is ~15k estimated tokens; this window compacts it.
    const f = await fixture(model.endpoint, seed.directory, true, 16384)
    await f.connection.agent.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: seed.directory,
      mcpServers: []
    })
    const running = prompt(f.connection, sessionId, 'continue '.repeat(900))
    // Observe rejection immediately, then inspect it after the terminal event has drained.
    const settled = running.then(
      (value) => ({ value }),
      (error) => ({ error })
    )
    const compactEvents = (): ReturnType<typeof toAcpRuntimeEvent>[] =>
      f.updates
        .map((notification, index) => toAcpRuntimeEvent(notification, String(index)))
        .filter((event) => event.kind === 'compaction')
    await vi.waitFor(() => {
      expect(summaryResponse).toBeDefined()
      expect(compactEvents()).toMatchObject([
        { status: 'in_progress', compactionReason: 'automatic' }
      ])
    })
    const other = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: seed.directory,
      mcpServers: []
    })
    expect((await prompt(f.connection, other.sessionId, 'hello')).stopReason).toBe('end_turn')
    if (outcome === 'cancelled')
      await f.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId })
    else if (outcome === 'network') summaryResponse!.destroy()
    else if (providerFailure)
      summaryResponse!.end(
        `data: ${JSON.stringify({ error: { type: outcome, message: outcome } })}\n\n`
      )
    else
      finish(
        summaryResponse!,
        '## Goal\nContinue.\n## Progress\nPRIVATE SUMMARY.\n## Evidence\nRetained.\n## Next\nContinue.'
      )
    const result = await settled
    if (providerFailure)
      expect(result).toMatchObject({
        error: { data: outcome === 'network' ? { adapterCode: 'network' } : { code: outcome } }
      })
    else
      expect(result).toMatchObject({
        value: { stopReason: outcome === 'cancelled' ? 'cancelled' : 'end_turn' }
      })
    const events = compactEvents()
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({
      sessionId,
      status: providerFailure ? 'failed' : outcome,
      toolCallId: events[0].toolCallId
    })
    expect(JSON.stringify(f.updates)).not.toContain('PRIVATE')
    expect(f.approvals).toHaveLength(0)
    const state = await createJournalAgentStore({
      directory: join(f.directory, 'checkpoints')
    }).load(sessionId)
    expect(state!.compactions).toHaveLength(outcome === 'completed' ? 1 : 0)
    // Summary usage remains in accounting, but never produces a context usage notification.
    const usage = f.updates.filter(
      (n) => n.sessionId === sessionId && n.update.sessionUpdate === 'usage_update'
    )
    expect(usage).toHaveLength(outcome === 'completed' ? 1 : 0)
  }
)
type WireRequest = {
  messages: { role: string; content?: unknown }[]
  tools?: { function: { name: string } }[]
  max_tokens?: number
}

it.each([
  'recovered',
  'capped',
  'truncated twice',
  'missing finish',
  'rejected parameters',
  'rejected payload',
  'oversized summary parameters'
] as const)(
  'keeps the same ACP turn and completed tool effect when automatic compaction is %s',
  async (outcome) => {
    const managed = await mcpServer()
    const reasoning = 'prior-provider-thinking'
    const largeWindow = outcome === 'recovered' || outcome === 'truncated twice'
    // Use a 1x1 PNG so the tool result triggers compaction.
    const image = onePixelPng
    let seeded = false
    let summaries = 0
    const streamDelta = (response: ServerResponse, delta: object): void => {
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
      )
    }
    const model = await modelServer((body, response) => {
      const tail = String(body.messages.at(-1)?.content)
      if (tail.startsWith('Create a compact continuation checkpoint')) {
        summaries++
        if ((outcome === 'recovered' || outcome === 'rejected parameters') && summaries === 2) {
          finish(
            response,
            '## Goal\nContinue.\n## Progress\nAppend completed.\n## Evidence\nReceipt retained.\n## Next\nAnswer.'
          )
        } else if (outcome === 'rejected parameters' || outcome === 'rejected payload') {
          response.writeHead(outcome === 'rejected parameters' ? 400 : 413, {
            'content-type': 'application/json'
          })
          response.end(
            JSON.stringify({
              error: {
                type: 'invalid_request_error',
                message:
                  outcome === 'rejected parameters' ? 'Unsupported parameter' : 'Request too large'
              }
            })
          )
        } else {
          streamDelta(response, { content: 'partial checkpoint' })
          if (outcome === 'missing finish') {
            response.end('data: [DONE]\n\n')
            return
          }
          const terminal = {
            choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
            usage: { prompt_tokens: 100, completion_tokens: body.max_tokens }
          }
          response.end(`data: ${JSON.stringify(terminal)}\n\ndata: [DONE]\n\n`)
        }
      } else if (!seeded) {
        streamDelta(response, { reasoning_content: reasoning })
        finish(response, 'ready')
      } else if (
        body.messages.some((message) => message.role === 'tool') ||
        body.messages.some((message) =>
          /Append completed\.|Automatic fallback checkpoint/.test(String(message.content))
        )
      ) {
        finish(response, 'answer after compaction')
      } else {
        streamDelta(response, {
          content: 'p'.repeat(largeWindow ? 80_000 : 22_000),
          reasoning_content: reasoning
        })
        const append = body.tools!.find(({ function: offered }) =>
          offered.name.endsWith('__append')
        )!
        finish(response, '', append.function.name)
      }
    })
    const parameters = { thinking: { type: 'enabled' }, reasoning_effort: 'high' }
    const seed = await fixture(
      model.endpoint,
      undefined,
      true,
      { contextWindow: 256_000, parameters },
      { images: true }
    )
    const { sessionId } = await seed.connection.agent.request(acp.methods.agent.session.new, {
      cwd: seed.directory,
      mcpServers: [managed.config]
    })
    const first = await seed.connection.agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [
        { type: 'text', text: 'x'.repeat(largeWindow ? 110_000 : 17_000) },
        { type: 'image', mimeType: 'image/png', data: image }
      ]
    })
    expect(first.stopReason).toBe('end_turn')
    for (const size of largeWindow ? [25_000, 25_000] : [8_000, 8_000])
      expect((await prompt(seed.connection, sessionId, 'x'.repeat(size))).stopReason).toBe(
        'end_turn'
      )
    await seed.connection.agent.request(acp.methods.agent.session.close, { sessionId })
    const store = createJournalAgentStore({ directory: join(seed.directory, 'checkpoints') })
    const history = (await store.load(sessionId))!.messages
    const f = await fixture(
      model.endpoint,
      seed.directory,
      true,
      {
        contextWindow: largeWindow ? 65_536 : 16_384,
        parameters,
        compactionParameters:
          outcome === 'oversized summary parameters'
            ? {
                response_format: {
                  type: 'json_schema',
                  json_schema: {
                    name: 'summary',
                    schema: { type: 'string', description: 'x'.repeat(32 * 1024 * 1024) }
                  }
                }
              }
            : { thinking: { type: 'disabled' } },
        ...(outcome === 'capped' && { maxOutputTokens: 2048 })
      },
      { images: true }
    )
    await f.connection.agent.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: seed.directory,
      mcpServers: [managed.config]
    })
    const start = model.requests.length
    seeded = true
    const response = await prompt(f.connection, sessionId, 'Continue the task.')
    expect(response.stopReason).toBe('end_turn')
    const expectedBudgets = {
      recovered: [8192, 16_384],
      capped: [2048],
      'truncated twice': [8192, 16_384],
      'missing finish': [4096, 4096],
      'rejected parameters': [4096, 4096],
      'rejected payload': [4096],
      'oversized summary parameters': []
    }[outcome]
    const fallbackReason = {
      recovered: undefined,
      capped: 'length',
      'truncated twice': 'length',
      'missing finish': 'missing-finish',
      'rejected parameters': undefined,
      'rejected payload': 'input-budget',
      'oversized summary parameters': 'input-budget'
    }[outcome]
    const usage = await harnessTurnAdapter.begin({
      providerSessionId: sessionId,
      cwd: f.directory
    })
    const facts = await usage.finalize({ response })
    if (outcome === 'recovered')
      expect(facts).toMatchObject({ modelTurnCount: 4, turnUsage: { outputTokens: 8222 } })
    if (outcome === 'missing finish' || outcome === 'rejected payload') {
      expect(facts.modelCalls).toHaveLength(2)
      expect(facts.turnUsage).toBeUndefined()
    }
    const requests = model.requests.slice(start)
    const summaryRequests = requests.slice(1, -1)
    expect(requests[0]).toMatchObject(parameters)
    expect(JSON.stringify(requests[0].messages)).toContain(reasoning)
    expect(JSON.stringify(requests[0].messages)).toContain(image)
    expect(summaryRequests.map((request) => request.max_tokens)).toEqual(expectedBudgets)
    for (const [index, request] of summaryRequests.entries()) {
      if (outcome === 'rejected parameters' && index === 1)
        expect(request).toMatchObject(parameters)
      else {
        expect(request).toMatchObject({ thinking: { type: 'disabled' } })
        expect(request).not.toHaveProperty('reasoning_effort')
      }
      expect(request.tools ?? []).toEqual([])
      expect(JSON.stringify(request.messages)).not.toContain(reasoning)
      expect(JSON.stringify(request.messages)).toContain('[Historical image omitted]')
      expect(JSON.stringify(request.messages)).not.toContain(image)
    }
    expect(managed.calls).toEqual(['append'])
    const state = (await store.load(sessionId))!
    expect(state.messages.slice(0, history.length)).toEqual(history)
    expect(state.compactions).toHaveLength(1)
    if (fallbackReason)
      expect(JSON.stringify(state.compactions)).toContain('Automatic fallback checkpoint')
    const summaryReceipts = state.requests.filter((request) => request.purpose === 'compaction')
    if (outcome === 'recovered')
      expect(summaryReceipts[0]).toMatchObject({
        status: 'failed',
        usage: { inputTokens: 100, outputTokens: 8192 }
      })
    expect(summaryReceipts.map(({ status }) => status)).toEqual(
      outcome === 'rejected parameters'
        ? ['completed']
        : expectedBudgets.map((_, i) =>
            outcome === 'recovered' && i === 1 ? 'completed' : 'failed'
          )
    )
    expect(summaryReceipts.every(({ modelId }) => modelId === 'compaction:provider:test')).toBe(
      true
    )
    const activities = f.updates
      .map(({ update }) => update)
      .filter((update) => update._meta?.contextCompaction)
    expect(activities).toMatchObject([
      { status: 'in_progress' },
      {
        status: 'completed',
        ...(fallbackReason && {
          _meta: {
            contextCompaction: { fallback: { kind: 'extractive', reason: fallbackReason } }
          }
        })
      }
    ])
  }
)

it.each([
  { historyBytes: 104_000, hasRoom: true },
  { historyBytes: 132_000, hasRoom: false }
])(
  'budgets an automatic summary in a 32k window with $historyBytes history bytes',
  async ({ historyBytes, hasRoom }) => {
    const checkpoint =
      '## Goal\nContinue.\n## Progress\nHistory reviewed.\n## Evidence\nRetained.\n## Next\nAnswer.'
    const model = await modelServer((body, response) => {
      const tail = String(body.messages.at(-1)?.content)
      finish(
        response,
        tail.startsWith('Create a compact continuation checkpoint') ? checkpoint : 'answer'
      )
    })
    const seed = await fixture(model.endpoint, undefined, true, 65_536)
    const { sessionId } = await seed.connection.agent.request(acp.methods.agent.session.new, {
      cwd: seed.directory,
      mcpServers: []
    })
    expect((await prompt(seed.connection, sessionId, 'x'.repeat(historyBytes))).stopReason).toBe(
      'end_turn'
    )
    expect((await prompt(seed.connection, sessionId, 'r'.repeat(24_000))).stopReason).toBe(
      'end_turn'
    )
    await seed.connection.agent.request(acp.methods.agent.session.close, { sessionId })
    const f = await fixture(model.endpoint, seed.directory, true, 32_768)
    await f.connection.agent.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: f.directory,
      mcpServers: []
    })

    const start = model.requests.length
    expect((await prompt(f.connection, sessionId, 'Continue the task.')).stopReason).toBe(
      'end_turn'
    )
    const requests = model.requests.slice(start)
    expect(requests).toHaveLength(hasRoom ? 2 : 1)
    if (hasRoom) {
      expect(requests[0].messages.at(-1)?.content).toContain(
        'Create a compact continuation checkpoint'
      )
      expect(requests[0].max_tokens).toBeGreaterThan(0)
      expect(requests[0].max_tokens).toBeLessThan(7372)
    } else {
      expect(f.updates.map(({ update }) => update._meta?.contextCompaction)).toContainEqual(
        expect.objectContaining({
          fallback: { kind: 'extractive', reason: 'input-budget' }
        })
      )
    }
    expect(requests.at(-1)?.messages).toContainEqual(
      expect.objectContaining({
        content: hasRoom ? checkpoint : expect.stringContaining('Automatic fallback checkpoint')
      })
    )

    const state = await createJournalAgentStore({
      directory: join(f.directory, 'checkpoints')
    }).load(sessionId)
    expect(state?.compactions).toHaveLength(1)
    expect(state?.requests.filter(({ purpose }) => purpose === 'compaction')).toMatchObject(
      hasRoom ? [{ status: 'completed' }] : []
    )
  }
)

it('keeps the summary thinking override after an HTTP 400 context overflow', async () => {
  const isSummary = (request: WireRequest): boolean =>
    String(request.messages.at(-1)?.content).startsWith('Create a compact continuation checkpoint')
  let summaries = 0
  const model = await modelServer((body, response) => {
    if (!isSummary(body)) {
      finish(response, 'Answer.')
      return
    }
    if (summaries++ === 0) {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          error: {
            type: 'invalid_request_error',
            message: 'Input rejected.',
            details: 'The maximum context length is 16384 tokens.'
          }
        })
      )
      return
    }
    finish(
      response,
      '## Goal\nContinue.\n## Progress\nReady.\n## Evidence\nPreserved.\n## Next\nAnswer.'
    )
  })
  const parameters = { thinking: { type: 'enabled' }, reasoning_effort: 'high' }
  const seed = await fixture(model.endpoint, undefined, true, {
    contextWindow: 128_000,
    parameters
  })
  const { sessionId } = await seed.connection.agent.request(acp.methods.agent.session.new, {
    cwd: seed.directory,
    mcpServers: []
  })
  for (const size of [40_000, 9_000])
    expect((await prompt(seed.connection, sessionId, 'x'.repeat(size))).stopReason).toBe('end_turn')
  await seed.connection.agent.request(acp.methods.agent.session.close, { sessionId })

  const compactionParameters = { thinking: { type: 'disabled' } }
  const f = await fixture(model.endpoint, seed.directory, true, {
    contextWindow: 16_384,
    parameters,
    compactionParameters
  })
  await f.connection.agent.request(acp.methods.agent.session.resume, {
    sessionId,
    cwd: f.directory,
    mcpServers: []
  })
  expect((await prompt(f.connection, sessionId, 'Continue.')).stopReason).toBe('end_turn')
  expect(model.requests.filter(isSummary)).toMatchObject([compactionParameters])
  const activities = f.updates.map(({ update }) => update._meta?.contextCompaction).filter(Boolean)
  expect(activities).toMatchObject([
    { reason: 'automatic' },
    { fallback: { kind: 'extractive', reason: 'input-budget' } }
  ])

  expect((await prompt(f.connection, sessionId, 'z'.repeat(20_000))).stopReason).toBe('end_turn')
  const summaryRequests = model.requests.filter(isSummary)
  expect(summaryRequests).toMatchObject([compactionParameters, compactionParameters])
  expect(summaryRequests.every((request) => !Object.hasOwn(request, 'reasoning_effort'))).toBe(true)
  const state = await createJournalAgentStore({
    directory: join(f.directory, 'checkpoints')
  }).load(sessionId)
  expect(state?.requests.filter((request) => request.purpose === 'compaction')).toMatchObject([
    { status: 'failed', modelId: 'compaction:provider:test' },
    { status: 'completed', modelId: 'compaction:provider:test' }
  ])
})

it('retrieves a large MCP result through the session reader with no repeated effect or extra permission', async () => {
  const original = 'x'.repeat(30000) + 'EXACT_MIDDLE=42' + 'y'.repeat(30000)
  const managed = await mcpServer(false, undefined, false, original)
  let step = 0
  const model = await modelServer((body, response) => {
    step++
    if (step === 1) finish(response, '', body.tools![0].function.name)
    else if (step === 2) {
      const content = String(body.messages.at(-1)?.content)
      expect(content).not.toContain('EXACT_MIDDLE=42')
      const reference = /invocationId=("[^"\n]+")/.exec(content)
      expect(reference).not.toBeNull()
      finish(response, '', 'read_tool_result', {
        invocationId: JSON.parse(reference![1]),
        offset: 30000,
        limit: 32
      })
    } else {
      expect(String(body.messages.at(-1)?.content)).toContain('EXACT_MIDDLE=42')
      finish(response, 'done')
    }
  })
  const f = await fixture(model.endpoint)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: [managed.config]
  })
  expect((await prompt(f.connection, sessionId)).stopReason).toBe('end_turn')
  expect(managed.calls).toEqual(['append'])
  expect(f.approvals).toHaveLength(1)
  expect(step).toBe(3)
  const state = await createJournalAgentStore({ directory: join(f.directory, 'checkpoints') }).load(
    sessionId
  )
  const result = state!.messages.find((message) => message.role === 'tool')!
  expect(result.content).toEqual([{ type: 'text', text: original }])
  expect(JSON.stringify(result.modelContent)).not.toContain('EXACT_MIDDLE=42')
})
async function modelServer(
  reply?: (body: WireRequest, response: ServerResponse) => void,
  headers?: () => Record<string, string>
): Promise<{ endpoint: string; requests: WireRequest[]; rawRequests: string[] }> {
  const requests: WireRequest[] = []
  const rawRequests: string[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const raw = Buffer.concat(chunks).toString()
    const body = JSON.parse(raw) as WireRequest
    rawRequests.push(raw)
    requests.push(body)
    if (request.url?.endsWith('/messages'))
      expect(request.headers['x-api-key']).toBe('local-test-token')
    else expect(request.headers.authorization).toBe('Bearer local-test-token')
    response.setHeader('content-type', 'text/event-stream')
    for (const [name, value] of Object.entries(headers?.() ?? {})) response.setHeader(name, value)
    if (reply) reply(body, response)
    else finish(response, 'answer')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(async () => {
    server.closeAllConnections()
    await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())))
  })
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`,
    requests,
    rawRequests
  }
}
function finish(
  response: ServerResponse,
  text: string,
  tool?: string,
  args: unknown = { value: 1 },
  callId = 'call-1'
): void {
  const delta = tool
    ? {
        tool_calls: [
          {
            index: 0,
            id: callId,
            type: 'function',
            function: { name: tool, arguments: JSON.stringify(args) }
          }
        ]
      }
    : { content: text }
  response.end(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } } })}\n\ndata: [DONE]\n\n`
  )
}

it.each([false, true])(
  'gives the model actionable Artifact validation feedback before one corrected retry (missing metadata=%s)',
  async (missingMetadata) => {
    const save = await createArtifactSaveFixture()
    cleanup.push(() => save.dispose())
    const host = new AgentMcpHttpHost()
    cleanup.push(() => host.close())
    const { token } = await host.ensureStarted()
    const localPath = join(save.storageRoot, 'demo_result.json')
    await writeFile(localPath, '{"ok":true}')
    const environment = await save.environment({
      allowedImportRoots: [save.storageRoot],
      workspaceCwd: save.storageRoot
    })
    host.registerArtifact('route', environment)

    const tool = 'mcp__open_science_artifacts__write_artifact_file'
    const invalid = missingMetadata
      ? {
          source: { filename: 'demo_result.json', kind: 'localPath', path: localPath },
          literature: {}
        }
      : { filename: 'demo_result.json', source: { kind: 'inline', path: localPath } }
    const valid = { filename: 'demo_result.json', source: { kind: 'localPath', path: localPath } }
    const modelInputs: Array<{ type?: string; output?: string } | undefined> = []
    const model = await modelServer((body, response) => {
      const request = body as unknown as { input: Array<{ type?: string; output?: string }> }
      const step = modelInputs.length
      modelInputs.push(request.input.at(-1))
      const event =
        step < 2
          ? {
              type: 'response.output_item.done',
              item: {
                type: 'function_call',
                call_id: `artifact-call-${step}`,
                name: tool,
                arguments: JSON.stringify(step === 0 ? invalid : valid)
              }
            }
          : { type: 'response.output_text.delta', delta: 'Published the file.' }
      const events = [event, { type: 'response.completed', response: {} }]
      response.end(events.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(''))
    })
    const agent = await fixture(model.endpoint.replace('/chat/completions', '/responses'))
    const { sessionId } = await agent.connection.agent.request(acp.methods.agent.session.new, {
      cwd: agent.directory,
      mcpServers: [
        {
          name: 'open-science-artifacts',
          type: 'http',
          url: host.urlFor('artifact', 'route'),
          headers: [{ name: 'Authorization', value: `Bearer ${token}` }]
        }
      ]
    })
    expect((await prompt(agent.connection, sessionId)).stopReason).toBe('end_turn')
    expect(modelInputs[1]?.type).toBe('function_call_output')
    const diagnostic = missingMetadata
      ? '$.filename: expected a non-empty filename at the top level; $.literature.citations: expected citation inputs when using literature. Omit literature for a file without citations.'
      : '$.source.kind: expected "localPath" when supplying a file path'
    expect(modelInputs[1]?.output).toBe(
      `Invalid tool arguments: ${diagnostic}\nThe tool did not run. Retry at most once with corrected arguments. Preserve the existing file and any producerRunId. If you cannot correct the arguments or validation still fails, use an authorized alternative only if it can attach the same file with its required provenance. Otherwise, stop and report that the file was not attached.`
    )
    expect(agent.approvals).toHaveLength(1)
    expect(await save.client.artifactVersion.count()).toBe(1)
    expect(await save.client.artifactVersion.findFirstOrThrow()).toMatchObject({
      filename: 'demo_result.json'
    })
  }
)

async function fixture(
  endpoint: string,
  existing?: string,
  allow: boolean | (() => Promise<boolean>) = true,
  modelConfig:
    | number
    | (Pick<HarnessConfig, 'contextWindow'> &
        Partial<
          Pick<HarnessConfig, 'maxOutputTokens' | 'parameters' | 'compactionParameters'>
        >) = 32768,
  inputCapabilities?: { images?: boolean; files?: boolean; audio?: boolean; video?: boolean },
  token = 'local-test-token',
  tracing?: HarnessTracing,
  teamUsage?: true
): Promise<{
  directory: string
  owner: ReturnType<typeof createHarnessAcpAgent>
  connection: acp.ClientConnection
  initialization: acp.InitializeResponse
  updates: acp.SessionNotification[]
  approvals: acp.RequestPermissionRequest[]
  checkpointLockEvents: (typeof harnessCheckpointLockSchema)['_output'][]
  observeSessionUpdates(observer: (notification: acp.SessionNotification) => void): void
}> {
  const directory = existing ?? (await mkdtemp(join(tmpdir(), 'harness-acp-')))
  if (!existing) cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const owner = createHarnessAcpAgent(directory, tracing)
  const updates: acp.SessionNotification[] = [],
    approvals: acp.RequestPermissionRequest[] = []
  const checkpointLockEvents: (typeof harnessCheckpointLockSchema)['_output'][] = []
  let observeUpdate: ((notification: acp.SessionNotification) => void) | undefined
  const connection = acp
    .client({ name: 'host-test' })
    .onNotification(HARNESS_CHECKPOINT_LOCK_METHOD, harnessCheckpointLockSchema, (context) => {
      checkpointLockEvents.push(context.params)
    })
    .onNotification(acp.methods.client.session.update, (context) => {
      updates.push(context.params)
      observeUpdate?.(context.params)
    })
    .onRequest(acp.methods.client.session.requestPermission, async (context) => {
      expect(
        updates.some(
          ({ sessionId, update }) =>
            sessionId === context.params.sessionId &&
            update.sessionUpdate === 'tool_call' &&
            update.toolCallId === context.params.toolCall.toolCallId &&
            update.title === context.params.toolCall.title
        )
      ).toBe(true)
      approvals.push(context.params)
      const approved = typeof allow === 'function' ? await allow() : allow
      return { outcome: { outcome: 'selected', optionId: approved ? 'allow' : 'deny' } }
    })
    .connect(owner.app)
  cleanup.push(async () => {
    connection.close()
    await owner.dispose()
  })
  const initialization = await connection.agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: {}
  })
  expect(initialization.agentInfo?.name).toBe('open-science-agent')
  expect(initialization.authMethods).toEqual([
    { id: HARNESS_AUTH_METHOD, name: 'Open-Science Agent' }
  ])
  await connection.agent.request(acp.methods.agent.authenticate, {
    methodId: HARNESS_AUTH_METHOD,
    _meta: {
      'open-science-agent': {
        endpoint,
        protocol: endpoint.endsWith('/messages')
          ? 'messages'
          : endpoint.endsWith('/responses')
            ? 'responses'
            : 'chat-completions',
        ...(endpoint.endsWith('/messages') && { promptCachePlacement: 'last-eligible-block' }),
        sessionHeader: 'x-opencode-session',
        token,
        model: 'test',
        modelIdentity: 'provider:test',
        teamUsage,
        inputCapabilities,
        ...(typeof modelConfig === 'number' ? { contextWindow: modelConfig } : modelConfig)
      }
    }
  })
  return {
    directory,
    owner,
    connection,
    initialization,
    updates,
    approvals,
    checkpointLockEvents,
    observeSessionUpdates(observer) {
      observeUpdate = observer
    }
  }
}

it('does not advertise audio before the authenticated protocol is known', async () => {
  const model = await modelServer()
  const f = await fixture(model.endpoint)
  expect(f.initialization.agentCapabilities?.promptCapabilities?.audio).toBe(false)
})

const prompt = (
  connection: acp.ClientConnection,
  sessionId: string,
  text = 'do the task',
  traceEnabled = false
): Promise<acp.PromptResponse> =>
  connection.agent.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [
      { type: 'text', text, ...(traceEnabled ? { _meta: { [HARNESS_TRACE_ENABLED]: true } } : {}) }
    ]
  })

const startSteerablePrompt = (
  connection: acp.ClientConnection,
  sessionId: string,
  turnToken: string
): Promise<acp.PromptResponse> =>
  connection.agent.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [
      { type: 'text', text: 'Start analysis', _meta: { [HARNESS_STEERING_TURN]: turnToken } }
    ]
  })

const steerBuiltIn = (
  connection: acp.ClientConnection,
  sessionId: string,
  turnToken: string
): Promise<unknown> => {
  const params = buildAcpSteeringParams(sessionId, [{ type: 'text', text: 'Change the analysis' }])
  return connection.agent.request(ACP_STEERING_METHOD, {
    ...params,
    _meta: { ...params._meta, [HARNESS_STEERING_TURN]: turnToken }
  })
}

it.each(['received', 'lost', 'only RPC lost', 'no model evidence'] as const)(
  'routes native follow-up into the same streaming run with the outcome %s',
  async (reply) => {
    const managed = await mcpServer()
    let first: ServerResponse | undefined
    let second: ServerResponse | undefined
    let modelTool = ''
    const model = await modelServer((body, response) => {
      if (!first) {
        first = response
        modelTool = body.tools!.find(({ function: tool }) => tool.name.endsWith('__append'))!
          .function.name
        response.write(
          'data: {"choices":[{"index":0,"delta":{"content":"Baseline answer"},"finish_reason":null}]}\n\n'
        )
      } else {
        second = response
        response.write(': waiting\n\n')
      }
    })
    const f = await fixture(model.endpoint)
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [managed.config]
    })
    const store = createJournalAgentStore({ directory: join(f.directory, 'checkpoints') })
    const turnToken = 'active-workspace-turn'
    const transcript: string[] = []
    const live = {
      turnToken,
      promptMessageId: 'baseline-prompt',
      signal: new AbortController().signal
    }
    const publishUserMessage = vi.fn(({ text }: { text: string }) => transcript.push(text))
    let droppedReply: unknown
    const connection =
      reply !== 'lost' && reply !== 'only RPC lost'
        ? f.connection
        : ({
            agent: {
              async request(method: string, params: Record<string, unknown>) {
                droppedReply = await f.connection.agent.request(method, params)
                throw new Error('ACP connection closed before Main received the reply')
              }
            }
          } as never)
    const workflow = new AcpNativeFollowUpWorkflow({
      runtimeSessions: { canSteer: async () => true, admitSteering: () => 'live' },
      connection: () => connection,
      capabilities: () => retainInitializeCapabilities(f.initialization),
      frameworkId: () => 'open-science-agent',
      openCodeUsageApi: () => undefined,
      activeProviderSessionId: () => sessionId,
      hasLivePrompt: () => true,
      hasPendingPermission: () => false,
      livePrompt: () => live,
      sessionCwd: () => f.directory,
      publishUserMessage,
      followUpTimeoutMs: 1
    })
    f.observeSessionUpdates((notification) => {
      const { update } = notification
      if (reply === 'lost' && update._meta?.[HARNESS_STEERING_RECEIPT]) return
      if (workflow.acceptBuiltInReceipt('workspace-session', notification)) return
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
        transcript.push(update.content.text)
    })
    const running = startSteerablePrompt(f.connection, sessionId, turnToken)
    await vi.waitFor(() => expect(transcript).toEqual(['Baseline answer']))
    const text = 'Use the corrected analysis'
    const submitted = workflow.steerFollowUp({
      sessionId: 'workspace-session',
      text,
      parts: [{ type: 'text', text }]
    })
    await vi.waitFor(async () =>
      expect((await store.load(sessionId))?.inbox).toMatchObject([
        { runId: expect.any(String), content: [{ type: 'text', text }] }
      ])
    )
    const runId = (await store.load(sessionId))!.run!.id
    expect(publishUserMessage).not.toHaveBeenCalled()
    finish(first!, '', modelTool)
    await vi.waitFor(() => expect(second).toBeDefined())
    expect(model.requests).toHaveLength(2)
    expect(model.requests[1].messages.at(-1)).toMatchObject({ role: 'user', content: text })
    expect((await store.load(sessionId))?.inbox).toHaveLength(1)
    expect(publishUserMessage).not.toHaveBeenCalled()
    expect(managed.calls).toEqual([])
    expect(f.approvals).toEqual([])
    if (reply === 'no model evidence') {
      const failed = expect(running).rejects.toThrow()
      second!.destroy()
      expect(await submitted).toEqual({
        injected: false,
        reason: 'delivery-unconfirmed',
        source: 'model'
      })
      await failed
      const after = (await store.load(sessionId))!
      expect(after.inbox).toEqual([])
      expect(JSON.stringify(after.messages)).not.toContain(text)
      expect(publishUserMessage).not.toHaveBeenCalled()
      return
    }
    second!.write(
      'data: {"choices":[{"index":0,"delta":{"content":"Corrected answer"},"finish_reason":null}]}\n\n'
    )
    if (reply === 'received' || reply === 'only RPC lost')
      expect(await submitted).toMatchObject({ injected: true, transport: 'acp-steering' })
    else {
      expect(await submitted).toEqual({
        injected: false,
        reason: 'delivery-unconfirmed',
        source: 'transport'
      })
    }
    if (reply !== 'received') expect(droppedReply).toEqual({ outcome: 'injected' })
    finish(second!, ' analysis complete')
    expect((await running).stopReason).toBe('end_turn')
    const after = (await store.load(sessionId))!
    expect(after.requests.map((request) => request.runId)).toEqual([runId, runId])
    expect(
      after.messages.filter(
        ({ role, content }) =>
          role === 'user' && content[0]?.type === 'text' && content[0].text === text
      )
    ).toHaveLength(1)
    expect(after.messages).toContainEqual(expect.objectContaining({ role: 'tool', isError: true }))
    expect(after.inbox).toEqual([])
    if (reply !== 'lost') {
      expect(publishUserMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sessionId: 'workspace-session',
          text,
          steeringOrigin: { promptMessageId: live.promptMessageId, executionId: turnToken }
        })
      )
      expect(transcript.slice(0, 3)).toEqual(['Baseline answer', text, 'Corrected answer'])
    } else expect(publishUserMessage).not.toHaveBeenCalled()
    expect(
      f.updates.filter(
        ({ update }) =>
          update.sessionUpdate === 'user_message_chunk' &&
          update._meta?.[HARNESS_STEERING_RECEIPT] === true
      )
    ).toHaveLength(1)
    expect(await steerBuiltIn(f.connection, sessionId, turnToken)).toMatchObject({
      outcome: 'promptRequired'
    })
  }
)

it('refuses built-in steering while a permission decision is pending', async () => {
  const managed = await mcpServer()
  const approve = Promise.withResolvers<boolean>()
  const model = await modelServer((body, response) => {
    if (body.messages.at(-1)?.role === 'tool') finish(response, 'Complete')
    else
      finish(
        response,
        '',
        body.tools!.find(({ function: tool }) => tool.name.endsWith('__append'))!.function.name
      )
  })
  const f = await fixture(model.endpoint, undefined, () => approve.promise)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: [managed.config]
  })
  const running = startSteerablePrompt(f.connection, sessionId, 'permission-turn')
  try {
    await vi.waitFor(() => expect(f.approvals).toHaveLength(1))
    expect(await steerBuiltIn(f.connection, sessionId, 'permission-turn')).toEqual({
      outcome: 'promptRequired',
      reason: 'pendingPermission'
    })
  } finally {
    approve.resolve(true)
  }
  expect((await running).stopReason).toBe('end_turn')
  expect(managed.calls).toEqual(['append'])
  expect(JSON.stringify(model.requests)).not.toContain('Change the analysis')
})

it('refuses a late steer for a cancelled turn while a later turn is running', async () => {
  let first: ServerResponse | undefined
  let second: ServerResponse | undefined
  const model = await modelServer((_body, response) => {
    if (!first) first = response
    else second = response
    response.write(': waiting\n\n')
  })
  const f = await fixture(model.endpoint)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  const running = startSteerablePrompt(f.connection, sessionId, 'original')
  await vi.waitFor(() => expect(first).toBeDefined())
  const submitted = steerBuiltIn(f.connection, sessionId, 'original')
  const store = createJournalAgentStore({ directory: join(f.directory, 'checkpoints') })
  await vi.waitFor(async () => expect((await store.load(sessionId))?.inbox).toHaveLength(1))
  await f.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId })
  expect((await running).stopReason).toBe('cancelled')
  expect(await submitted).toMatchObject({ outcome: 'promptRequired' })
  expect((await store.load(sessionId))?.inbox).toEqual([])
  const later = startSteerablePrompt(f.connection, sessionId, 'later')
  await vi.waitFor(() => expect(second).toBeDefined())
  expect(await steerBuiltIn(f.connection, sessionId, 'original')).toMatchObject({
    outcome: 'promptRequired'
  })
  finish(second!, 'Complete')
  expect((await later).stopReason).toBe('end_turn')
  expect(model.requests).toHaveLength(2)
  expect(JSON.stringify(model.requests)).not.toContain('Change the analysis')
})

it('reports an input budget stop and sends the same prompt with a larger window', async () => {
  const model = await modelServer()
  const f = await fixture(model.endpoint, undefined, true, 24_000)
  const logDir = join(f.directory, 'logs')
  initLogger({ logDir, mirrorToConsole: false })
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  const marker = 'private-budget-test-prompt'
  const input = marker.repeat(4400)
  const response = await prompt(f.connection, sessionId, input)
  expect(response.stopReason).toBe('max_turn_requests')
  expect(model.requests).toEqual([])

  const error = harnessTurnAdapter.getPromptError?.(response, sessionId)
  const failure = classifyFailure(
    collectPromptFailureFacts(error, { model: 'test', providerName: 'Fixture Provider' })
  )
  expect(failure).toMatchObject({
    reason: 'input/context-overflow',
    contextOverflowSource: 'local',
    diagnostics: {
      protocol: 'chat-completions',
      code: 'context_length_exceeded',
      model: 'test',
      provider: 'Fixture Provider'
    }
  })
  expect(readPersistedFailure({ failure: JSON.parse(JSON.stringify(failure)) })).toEqual(failure)
  await flushLogs()
  const log = await readFile(join(logDir, 'main.log'), 'utf8')
  expect(log).not.toContain(marker)
  expect(log).not.toContain('local-test-token')
  expect(JSON.parse(log.trim())).toMatchObject({
    level: 'warn',
    scope: 'acp:harness',
    msg: 'Built-in Agent input budget exhausted before dispatch',
    data: {
      providerSessionId: sessionId,
      protocol: 'chat-completions',
      contextWindow: 24_000,
      inputBudget: 17_504
    }
  })

  const larger = await fixture(model.endpoint, undefined, true, 128_000)
  const session = await larger.connection.agent.request(acp.methods.agent.session.new, {
    cwd: larger.directory,
    mcpServers: []
  })
  expect((await prompt(larger.connection, session.sessionId, input)).stopReason).toBe('end_turn')
  expect(model.requests).toHaveLength(1)
})

async function mcpServer(
  disconnectAfterCall = false,
  waitForCall?: Promise<void>,
  image = false,
  outputText = 'receipt',
  nestedInput = false,
  beforeListTools?: () => Promise<void>
): Promise<{ config: acp.McpServer; calls: string[] }> {
  const calls: string[] = []
  const http = createServer(async (request, response) => {
    const server = new Server({ name: 'managed', version: '1' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      await beforeListTools?.()
      return {
        tools: [
          {
            name: 'append',
            description: 'Append a receipt',
            inputSchema: {
              type: 'object',
              properties: {
                value: nestedInput
                  ? { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }
                  : { type: 'integer' }
              },
              required: ['value'],
              additionalProperties: false
            }
          }
        ]
      }
    })
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      calls.push(params.name)
      await waitForCall
      if (disconnectAfterCall) response.destroy()
      return {
        content: image
          ? [{ type: 'image', mimeType: 'image/png', data: 'AA==' }]
          : [{ type: 'text', text: outputText }]
      }
    })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    })
    response.on('close', () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(request, response)
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  cleanup.push(async () => {
    http.closeAllConnections()
    await new Promise<void>((r, j) => http.close((e) => (e ? j(e) : r())))
  })
  return {
    config: {
      type: 'http',
      name: 'managed',
      url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
      headers: []
    },
    calls
  }
}

it('keeps streamed chunks in one message per request and separates reasoning and later turns', async () => {
  const model = await modelServer((_body, response) => {
    for (const delta of [{ reasoning_content: 'think' }, { content: 'FIT' }, { content: '_DATA' }])
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`)
    finish(response, '_OK')
  })
  const a = await fixture(model.endpoint)
  const { sessionId } = await a.connection.agent.request(acp.methods.agent.session.new, {
    cwd: a.directory,
    mcpServers: []
  })
  const requestIds = new Set<string>()
  for (let turn = 0; turn < 2; turn++) {
    const response = await prompt(a.connection, sessionId)
    const receipts = response._meta?.['open-science-agent/requests'] as { id: string }[]
    expect(receipts).toHaveLength(1)
    expect(requestIds.has(receipts[0].id)).toBe(false)
    requestIds.add(receipts[0].id)
    const probe = await harnessTurnAdapter.begin({ providerSessionId: sessionId, cwd: a.directory })
    expect(await probe.finalize({ response })).toMatchObject({
      modelTurnCount: 1,
      turnUsage: { inputTokens: 60, cacheTokens: 40, outputTokens: 10 }
    })
  }
  const messages = a.updates.flatMap(({ update }) =>
    update.sessionUpdate === 'agent_message_chunk' ? [update] : []
  )
  expect(messages).toHaveLength(6)
  for (const chunks of [messages.slice(0, 3), messages.slice(3)]) {
    expect(chunks[0].messageId).toEqual(expect.any(String))
    expect(new Set(chunks.map((chunk) => chunk.messageId)).size).toBe(1)
    expect(
      chunks.map((chunk) => (chunk.content.type === 'text' ? chunk.content.text : '')).join('')
    ).toBe('FIT_DATA_OK')
  }
  expect(messages[0].messageId).not.toBe(messages[3].messageId)
  const thoughts = a.updates.flatMap(({ update }) =>
    update.sessionUpdate === 'agent_thought_chunk' ? [update.messageId] : []
  )
  expect(thoughts).toHaveLength(2)
  expect(new Set([...thoughts, messages[0].messageId, messages[3].messageId]).size).toBe(4)
})

it('traces distinct Team gateway request IDs for calls within one turn', async () => {
  const gatewayIds = ['req_abcdefghijklmnop', 'req_qrstuvwxyz012345']
  const deploymentKey = 'a'.repeat(64)
  let step = 0
  const managed = await mcpServer()
  const model = await modelServer(
    (body, response) => {
      if (step++ === 0) finish(response, '', body.tools![0].function.name)
      else finish(response, 'done')
    },
    () => ({ 'x-request-id': gatewayIds[step] })
  )
  const bridge = new ProtocolForwardingBridge(
    [
      {
        id: 'team',
        wire: 'chat-completions',
        endpoint: model.endpoint,
        model: 'test',
        teamUsageDeploymentKey: deploymentKey,
        resolveConnection: async () => ({ endpoint: model.endpoint, key: 'local-test-token' })
      }
    ],
    'team'
  )
  const connection = await bridge.start()
  cleanup.push(() => bridge.close())
  const f = await fixture(
    `${connection.baseUrl}/v1/chat/completions`,
    undefined,
    true,
    32768,
    undefined,
    connection.token,
    undefined,
    true
  )
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: [managed.config]
  })
  const response = await prompt(f.connection, sessionId)
  const probe = await harnessTurnAdapter.begin({ providerSessionId: sessionId, cwd: f.directory })
  const { modelCalls } = await probe.finalize({ response })
  expect(response.stopReason).toBe('end_turn')
  expect(
    modelCalls?.map(
      (call, index) =>
        sanitizeAcpModelCallUsage({ ...call, index, id: String(index) })?.teamUsageRecordRef
    )
  ).toEqual(gatewayIds.map((id) => `${deploymentKey}:${id}`))
})

type Attribute = {
  key: string
  value: {
    stringValue?: string
    boolValue?: boolean
    intValue?: string
    arrayValue?: { values: { stringValue: string }[] }
  }
}
type ExportedSpan = {
  name: string
  traceId: string
  spanId: string
  parentSpanId?: string
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: Attribute[]
}
type TraceExport = {
  resourceSpans: {
    resource: { attributes: Attribute[] }
    scopeSpans: { spans: ExportedSpan[] }[]
  }[]
}
function attributes(entries: Attribute[]): Record<string, string | boolean | string[] | undefined> {
  return Object.fromEntries(
    entries.map(({ key, value }) => [
      key,
      value.stringValue ??
        value.intValue ??
        value.boolValue ??
        value.arrayValue?.values.map(({ stringValue }) => stringValue)
    ])
  )
}

it('exports only authorized project or individual Run turns in a shared helper', async () => {
  const endpoint = 'https://trace-scope.example/v1/traces'
  const tracing = createHarnessTracing(endpoint)!
  cleanup.push(async () => tracing.dispose())
  expect(await tracing.ready).toBe(true)
  const received: ExportedSpan[] = []
  const fetchLocal = globalThis.fetch
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url) !== endpoint) return fetchLocal(url, init)
    const batch = JSON.parse(String(init?.body)) as TraceExport
    received.push(
      ...batch.resourceSpans.flatMap((resource) =>
        resource.scopeSpans.flatMap((scope) => scope.spans)
      )
    )
    return new Response('{}')
  })
  cleanup.push(async () => send.mockRestore())

  const model = await modelServer()
  const f = await fixture(model.endpoint, undefined, true, 32768, undefined, undefined, tracing)
  expect(await f.connection.agent.request(HARNESS_TRACE_READINESS_METHOD, {})).toEqual({
    ready: true
  })
  expect(received).toHaveLength(0)
  const sessions = await Promise.all(
    ['selected', 'other', undefined].map((projectId) =>
      f.connection.agent
        .buildSession({
          cwd: f.directory,
          mcpServers: [],
          ...(projectId ? { _meta: { [HARNESS_OWNER]: { projectId } } } : {})
        })
        .start()
    )
  )
  const executor = new AcpProviderPromptExecutor({
    backendGeneration: {
      openCodeUsageApi: () => undefined,
      current: { adapter: { nativeMcpEnabled: false, bridgeMcpAliasesEnabled: false } }
    }
  })
  let selectedEnabled = false
  const run = async (index: number, authorize: true | (() => Promise<boolean>)): Promise<void> => {
    const outcome = await executor.execute({
      session: sessions[index],
      cwd: f.directory,
      frameworkId: 'open-science-agent',
      content: [
        { type: 'text', text: 'synthetic prompt', _meta: { [HARNESS_TRACE_ENABLED]: true } }
      ],
      authorizeHarnessTracing: authorize,
      isCurrent: () => true,
      beforeDispatch: async () => 'active',
      captureStop: () => true,
      onAccepted: () => undefined,
      routeNotification: () => undefined
    })
    expect(outcome).toMatchObject({ kind: 'stopped', response: { stopReason: 'end_turn' } })
  }
  await run(0, async () => selectedEnabled)
  selectedEnabled = true
  await run(0, async () => selectedEnabled)
  await run(1, true)
  await run(1, async () => false)
  await run(2, async () => true)
  selectedEnabled = false
  await run(0, async () => selectedEnabled)
  await run(0, async () => {
    throw new Error('project settings unavailable')
  })

  await vi.waitFor(() => expect(received).toHaveLength(4))
  expect(model.requests).toHaveLength(7)
  expect(received.map((span) => span.name).sort()).toEqual([
    'harness.model',
    'harness.model',
    'harness.turn',
    'harness.turn'
  ])
  expect(new Set(received.map((span) => attributes(span.attributes)['session.id']))).toEqual(
    new Set([sessions[0].sessionId, sessions[1].sessionId])
  )
})

it('exports correlated OTLP metadata and completes ACP turns when the receiver fails', async () => {
  const requests: {
    body: string
    url?: string
    authorization?: string
    contentType?: string
    team?: string | string[]
    status: number
  }[] = []
  let collectorStatus = 200
  let disconnectCollector = false
  const rejection = Promise.withResolvers<void>()
  const collector = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    if (disconnectCollector) {
      response.destroy()
      return
    }
    const status = collectorStatus
    requests.push({
      body: Buffer.concat(chunks).toString(),
      url: request.url,
      authorization: request.headers.authorization,
      contentType: request.headers['content-type'],
      team: request.headers['x-diagnostics-team'],
      status
    })
    if (status === 503) await rejection.promise
    response.writeHead(status, { 'content-type': 'application/json' }).end('{}')
  })
  collector.listen(0, '127.0.0.1')
  await once(collector, 'listening')
  cleanup.push(async () => {
    rejection.resolve()
    collector.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      collector.close((error) => (error ? reject(error) : resolve()))
    )
  })
  const directory = await mkdtemp(join(tmpdir(), 'harness-otel-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const credentials = 'collector-test-credential'
  const envFile = join(directory, '.env')
  const tracePath = '/v1/traces'
  const endpoint = `http://127.0.0.1:${(collector.address() as AddressInfo).port}${tracePath}`
  await writeFile(
    envFile,
    [
      `OPEN_SCIENCE_AGENT_OTLP_TRACES_ENDPOINT=${endpoint}`,
      `OPEN_SCIENCE_AGENT_OTLP_TRACES_HEADERS='{"Authorization":"Bearer ${credentials}","X-Diagnostics-Team":"test-team"}'`,
      'OPEN_SCIENCE_AGENT_OTLP_CAPTURE_CONTENT=0',
      'OPEN_SCIENCE_AGENT_OTLP_CAPTURE_API_REQUEST=0',
      'OPEN_SCIENCE_AGENT_OTLP_CAPTURE_TOOL_ARGUMENTS=0',
      'OPEN_SCIENCE_AGENT_OTLP_CAPTURE_TOOL_RESULTS=0',
      ''
    ].join('\n'),
    { mode: 0o600 }
  )
  const tracing = createHarnessTracing(undefined, undefined, envFile)!
  expect(await tracing.ready).toBe(true)
  const statusFile = `${envFile}.otel-status.json`
  cleanup.push(async () => tracing.dispose())
  const managed = await mcpServer(false, undefined, false, 'private-tool-result', true)
  let step = 0
  let modelToolName: string | undefined
  const model = await modelServer((body, response) => {
    if (step++ === 0) {
      modelToolName = body.tools![0].function.name
      finish(response, '', modelToolName, { value: { name: 'private-tool-input' } })
    } else setTimeout(() => finish(response, 'private-model-output'), 25)
  })
  const f = await fixture(
    model.endpoint,
    directory,
    true,
    32768,
    { images: true },
    undefined,
    tracing
  )
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: [managed.config],
    _meta: {
      [HARNESS_INSTRUCTIONS]: 'private-system-instructions',
      [HARNESS_OWNER]: { projectId: 'traced-project' }
    }
  })
  const imageData = Buffer.from('private-image-data').toString('base64')
  const result = await f.connection.agent.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [
      {
        type: 'text',
        text: 'private-user-prompt',
        _meta: { [HARNESS_TRACE_ENABLED]: true }
      },
      { type: 'image', mimeType: 'image/png', data: imageData }
    ]
  })
  expect(result.stopReason).toBe('end_turn')
  expect(managed.calls).toEqual(['append'])
  expect(model.rawRequests[0]).toContain('private-system-instructions')
  expect(model.rawRequests[0]).toContain('private-user-prompt')
  expect(model.rawRequests[0]).toContain(imageData)
  expect(model.rawRequests[1]).toContain('private-tool-result')
  const receipts = result._meta?.['open-science-agent/requests'] as { id: string }[]
  expect(receipts).toHaveLength(2)

  const exportedResources = (status: number): TraceExport['resourceSpans'] =>
    requests
      .filter((request) => request.status === status)
      .flatMap(({ body }) => (JSON.parse(body) as TraceExport).resourceSpans)
  const exportedSpans = (status: number): ExportedSpan[] =>
    exportedResources(status).flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans))
  await vi.waitFor(() => expect(exportedSpans(200)).toHaveLength(4), { timeout: 3000 })
  await vi.waitFor(async () => {
    const status = await readFile(statusFile, 'utf8')
    expect(JSON.parse(status)).toMatchObject({ outcome: 'http_accepted', httpStatus: 200 })
  })
  for (const { resource } of exportedResources(200))
    expect(attributes(resource.attributes)['service.name']).toBe('open-science-agent')
  const spans = exportedSpans(200)
  const turn = spans.find((span) => span.name === 'harness.turn')!
  expect(BigInt(turn.endTimeUnixNano) - BigInt(turn.startTimeUnixNano)).toBeGreaterThan(20_000_000n)
  expect(attributes(turn.attributes)).toMatchObject({
    'session.id': sessionId,
    'harness.session.id': sessionId,
    'gen_ai.operation.name': 'invoke_agent',
    'harness.model.protocol': 'chat-completions',
    'harness.outcome': 'end_turn',
    'harness.prompt.block_count': '2',
    'harness.request.count': '2',
    'harness.compaction.request_count': '0',
    'harness.tool.execution_count': '1'
  })
  for (const span of spans) {
    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(span.traceId).toBe(turn.traceId)
    expect(attributes(span.attributes)['session.id']).toBe(sessionId)
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/)
    expect(span.startTimeUnixNano).toMatch(/^\d{19}$/)
    expect(span.endTimeUnixNano).toMatch(/^\d{19}$/)
    expect(BigInt(span.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(span.startTimeUnixNano))
    if (span !== turn) expect(span.parentSpanId).toBe(turn.spanId)
  }
  const modelSpans = spans.filter((span) => span.name === 'harness.model')
  expect(modelSpans).toHaveLength(2)
  for (const [index, receipt] of receipts.entries()) {
    const modelSpan = modelSpans.find(
      (span) => attributes(span.attributes)['harness.request.id'] === receipt.id
    )!
    expect(attributes(modelSpan.attributes)).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.request.model': 'test',
      'gen_ai.usage.input_tokens': '100',
      'gen_ai.usage.output_tokens': '10',
      'gen_ai.usage.cache_read.input_tokens': '40',
      'harness.outcome': index === 0 ? 'tools' : 'complete',
      'harness.request.purpose': 'turn',
      'harness.context.window_tokens': '32768',
      'harness.context.input_budget_tokens': '25395',
      'harness.context.message_count': expect.any(String),
      'harness.tool.offered_names': model.requests[index].tools?.map(
        ({ function: tool }) => tool.name
      ),
      'harness.tool.requested_count': index === 0 ? '1' : '0'
    })
  }
  const tool = attributes(spans.find((span) => span.name === 'harness.tool')!.attributes)
  expect(tool).toMatchObject({
    'gen_ai.operation.name': 'execute_tool',
    'gen_ai.tool.name': modelToolName,
    'harness.tool.invocation.id': expect.any(String),
    'harness.outcome': 'complete'
  })
  expect(JSON.parse(String(tool['input.value']))).toEqual({
    tool: modelToolName,
    argumentCount: 1
  })
  expect(JSON.parse(String(tool['output.value']))).toEqual({
    outcome: 'complete',
    resultBlockCount: 1
  })
  expect(modelSpans.map((span) => attributes(span.attributes))).toContainEqual(
    expect.objectContaining({ 'harness.tool.requested_names': [modelToolName] })
  )

  collectorStatus = 503
  const followUp = prompt(f.connection, sessionId, 'private-follow-up', true)
  await vi.waitFor(() => expect(exportedSpans(503).length).toBeGreaterThan(0))
  await vi.waitFor(() => expect(followUp).resolves.toMatchObject({ stopReason: 'end_turn' }))
  rejection.resolve()
  await vi.waitFor(
    () =>
      expect(exportedSpans(503)).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'harness.turn' })])
      ),
    { timeout: 3000 }
  )
  await vi.waitFor(async () => {
    const status = await readFile(statusFile, 'utf8')
    expect(JSON.parse(status)).toMatchObject({ outcome: 'http_rejected', httpStatus: 503 })
    expect(status).not.toContain(credentials)
    expect(status).not.toContain(endpoint)
  })
  for (const request of requests) {
    expect(request.url).toBe(tracePath)
    expect(request.contentType).toBe('application/json')
    expect(request.authorization).toBe(`Bearer ${credentials}`)
    expect(request.team).toBe('test-team')
    expect(request.body).not.toContain(credentials)
    expect(request.body).not.toContain(imageData)
    expect(request.body).not.toMatch(/private-|local-test-token|langfuse\./)
  }
  disconnectCollector = true
  await expect(
    prompt(f.connection, sessionId, 'after collector disconnect', true)
  ).resolves.toMatchObject({
    stopReason: 'end_turn'
  })
  await vi.waitFor(async () => {
    const status = await readFile(statusFile, 'utf8')
    expect(JSON.parse(status)).toMatchObject({ outcome: 'transport_error' })
  })
})

it.each([
  { excerpts: true, bodies: false, toolArguments: true, toolResults: false, oversized: false },
  { excerpts: false, bodies: true, toolArguments: false, toolResults: true, oversized: false },
  { excerpts: true, bodies: true, toolArguments: true, toolResults: true, oversized: true },
  {
    excerpts: true,
    bodies: true,
    toolArguments: true,
    toolResults: true,
    oversized: false,
    useDefaults: true
  }
])(
  'captures trace data independently ($excerpts, $bodies, $toolArguments, $toolResults, oversized $oversized, defaults $useDefaults)',
  async ({ excerpts, bodies, toolArguments, toolResults, oversized, useDefaults }) => {
    const directory = await mkdtemp(join(tmpdir(), 'harness-otel-content-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const endpoint = 'https://otel.example/v1/traces'
    const envFile = join(directory, '.env')
    await writeFile(
      envFile,
      [
        `OPEN_SCIENCE_AGENT_OTLP_TRACES_ENDPOINT=${endpoint}`,
        ...(useDefaults
          ? []
          : [
              `OPEN_SCIENCE_AGENT_OTLP_CAPTURE_CONTENT=${Number(excerpts)}`,
              `OPEN_SCIENCE_AGENT_OTLP_CAPTURE_API_REQUEST=${Number(bodies)}`,
              `OPEN_SCIENCE_AGENT_OTLP_CAPTURE_TOOL_ARGUMENTS=${Number(toolArguments)}`,
              `OPEN_SCIENCE_AGENT_OTLP_CAPTURE_TOOL_RESULTS=${Number(toolResults)}`
            ])
      ].join('\n')
    )
    const tracing = createHarnessTracing(undefined, undefined, envFile)!
    cleanup.push(async () => tracing.dispose())
    const receive: ExportedSpan[] = []
    const fetchModel = globalThis.fetch
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url) !== endpoint) return fetchModel(url, init)
      const payload = JSON.parse(String(init?.body)) as TraceExport
      receive.push(
        ...payload.resourceSpans.flatMap(({ scopeSpans }) =>
          scopeSpans.flatMap(({ spans }) => spans)
        )
      )
      return new Response('{}')
    })
    cleanup.push(async () => transport.mockRestore())
    expect(await tracing.ready).toBe(true)
    const promptPrefix = 'prompt'.padEnd(4095, 'p')
    const injected = 'host-added-context'.padEnd(4500, 'h') + '\n\n'
    const userText = promptPrefix + '😀tail'
    const replyPrefix = 'reply'.padEnd(4095, 'r')
    const outputText = 'tool-result-for-trace'.padEnd(oversized ? 17_000 : 21, 'r')
    const managed = await mcpServer(false, undefined, false, outputText, true)
    const toolInput = {
      value: { name: 'tool-argument-for-trace'.padEnd(oversized ? 17_000 : 23, 'x') }
    }
    let step = 0
    const model = await modelServer((body, response) => {
      if (step++ === 0) finish(response, '', body.tools![0].function.name, toolInput)
      else {
        response.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'private-reasoning-text' } }] })}\n\n`
        )
        finish(response, replyPrefix + '😀tail')
      }
    })
    const f = await fixture(
      model.endpoint,
      directory,
      true,
      2 ** 20,
      { images: true },
      undefined,
      tracing
    )
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [managed.config],
      _meta: {
        [HARNESS_INSTRUCTIONS]: 'system-instructions-for-trace',
        [HARNESS_OWNER]: { projectId: 'traced-project' }
      }
    })
    const image = Buffer.from('image-for-trace')
      .toString('base64')
      .repeat(oversized ? 100_000 : 1)
    const result = await f.connection.agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [
        {
          type: 'text',
          text: injected + userText,
          _meta: {
            [HARNESS_USER_TEXT_RANGE]: [injected.length, injected.length + userText.length],
            [HARNESS_TRACE_ENABLED]: true
          }
        },
        { type: 'text', text: 'attachment-preview-for-trace file:///example/preview.dat' },
        { type: 'resource_link', name: 'resource.dat', uri: 'file:///example/resource.dat' },
        { type: 'image', mimeType: 'image/png', data: image }
      ]
    })
    expect(result.stopReason).toBe('end_turn')
    await vi.waitFor(() => expect(receive).toHaveLength(4))
    const turn = attributes(receive.find(({ name }) => name === 'harness.turn')!.attributes)
    expect(turn['input.value']).toBe(excerpts ? promptPrefix : undefined)
    expect(turn['output.value']).toBe(excerpts ? replyPrefix : undefined)
    expect(turn['harness.prompt.excerpt_truncated']).toBe(excerpts ? true : undefined)
    expect(turn['harness.reply.excerpt_truncated']).toBe(excerpts ? true : undefined)

    const tool = attributes(receive.find(({ name }) => name === 'harness.tool')!.attributes)
    expect(JSON.parse(String(tool['input.value']))).toEqual({
      tool: model.requests[0].tools![0].function.name,
      argumentCount: 1,
      ...(toolArguments && !oversized ? { arguments: toolInput } : {}),
      ...(toolArguments && oversized ? { argumentsOmitted: 'size_limit' } : {})
    })
    expect(JSON.parse(String(tool['output.value']))).toEqual({
      outcome: 'complete',
      resultBlockCount: 1,
      ...(toolResults && !oversized
        ? { result: { content: [{ type: 'text', text: outputText }] } }
        : {}),
      ...(toolResults && oversized ? { resultOmitted: 'size_limit' } : {})
    })

    const requests = receive.filter(({ name }) => name === 'harness.model')
    const receipts = result._meta?.['open-science-agent/requests'] as { id: string }[]
    expect(requests).toHaveLength(2)
    expect(model.rawRequests[1]).toContain('tool-result-for-trace')
    for (const [index, { id }] of receipts.entries()) {
      const request = requests
        .map(({ attributes: attrs }) => attributes(attrs))
        .find((attrs) => attrs['harness.request.id'] === id)!
      expect(request['harness.request.body_capture']).toBe(
        bodies ? (oversized ? 'size_limit' : 'captured') : undefined
      )
      expect(request['input.value']).toBe(
        bodies && !oversized ? model.rawRequests[index] : undefined
      )
    }
    const exported = JSON.stringify(receive)
    expect(exported).not.toContain('local-test-token')
    expect(exported).not.toContain('private-reasoning-text')
    if (!bodies || oversized) {
      expect(exported).not.toContain('system-instructions-for-trace')
      expect(exported).not.toContain('tool-result-for-trace')
      expect(exported).not.toContain('file:///example/resource.dat')
      expect(exported).not.toContain('file:///example/preview.dat')
      expect(exported).not.toContain('host-added-context')
    }
  }
)

it('derives OTLP authentication from Langfuse project keys only for the Langfuse traces path', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-otel-langfuse-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const envFile = join(directory, '.env')
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'))
  cleanup.push(async () => send.mockRestore())
  const configure = async (
    path: string,
    secretKey = 'sk-lf-test'
  ): Promise<HarnessTracing | undefined> => {
    await writeFile(
      envFile,
      [
        `OPEN_SCIENCE_AGENT_OTLP_TRACES_ENDPOINT=https://otel.example${path}`,
        'LANGFUSE_PUBLIC_KEY=pk-lf-test',
        `LANGFUSE_SECRET_KEY=${secretKey}`
      ].join('\n')
    )
    const tracing = createHarnessTracing(undefined, undefined, envFile)!
    cleanup.push(async () => tracing.dispose())
    return (await tracing.ready) ? tracing : undefined
  }

  for (const path of ['/api/public/otel/v1/traces', '/v1/traces']) {
    const tracing = (await configure(path))!
    const session = tracing.session('session', {
      model: 'test',
      protocol: 'chat-completions',
      contextWindow: 4096,
      inputBudget: 2000
    })
    session.startTurn([{ type: 'text', text: 'test' }])!('end_turn')
    await vi.waitFor(() => expect(send).toHaveBeenCalled())
    const [url, init] = send.mock.calls[0]
    expect(url).toEqual(new URL(`https://otel.example${path}`))
    const headers = new Headers(init?.headers)
    if (path.startsWith('/api/')) {
      const credentials = Buffer.from('pk-lf-test:sk-lf-test').toString('base64')
      expect(headers.get('authorization')).toBe(`Basic ${credentials}`)
      expect(headers.get('x-langfuse-ingestion-version')).toBe('4')
      expect(init?.body).not.toContain(credentials)
    } else {
      expect(headers.has('authorization')).toBe(false)
      expect(headers.has('x-langfuse-ingestion-version')).toBe(false)
    }
    expect(init?.body).not.toMatch(/[ps]k-lf-test/)
    send.mockClear()
  }

  await expect(configure('/api/public/otel/v1/traces', '')).resolves.toBeUndefined()
})

it('stops preparing an oversized tool preview before visiting the rest of the result', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-otel-tool-result-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const envFile = join(directory, '.env')
  await writeFile(
    envFile,
    'OPEN_SCIENCE_AGENT_OTLP_TRACES_ENDPOINT=https://otel.example/v1/traces\n' +
      'OPEN_SCIENCE_AGENT_OTLP_CAPTURE_TOOL_RESULTS=1'
  )
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'))
  cleanup.push(async () => send.mockRestore())
  const tracing = createHarnessTracing(undefined, undefined, envFile)!
  cleanup.push(async () => tracing.dispose())
  expect(await tracing.ready).toBe(true)
  const session = tracing.session('session', {
    model: 'test',
    protocol: 'chat-completions',
    contextWindow: 4096,
    inputBudget: 2000
  })
  const finishTurn = session.startTurn([{ type: 'text', text: 'test' }])!
  const readLaterBlock = vi.fn(() => 'later content')
  const result = {
    content: [
      { type: 'text' as const, text: 'x'.repeat(40_000) },
      {
        type: 'text' as const,
        get text(): string {
          return readLaterBlock()
        }
      }
    ]
  }
  const tool = session.wrapTool({
    name: 'preview_limit',
    description: '',
    version: '1',
    parameters: {},
    validate: (args) => args,
    authorize: async () => true,
    execute: async () => result
  })
  await expect(
    tool.execute(
      {},
      {
        sessionId: 'session',
        runId: 'run',
        invocationId: 'invocation',
        signal: new AbortController().signal,
        update: () => undefined
      }
    )
  ).resolves.toBe(result)
  finishTurn('end_turn')
  await vi.waitFor(() => expect(send).toHaveBeenCalled())
  const batch = JSON.parse(String(send.mock.calls[0][1]?.body)) as TraceExport
  const toolSpan = batch.resourceSpans[0].scopeSpans[0].spans.find(
    (span) => span.name === 'harness.tool'
  )!
  expect(JSON.parse(String(attributes(toolSpan.attributes)['output.value']))).toMatchObject({
    outcome: 'complete',
    resultOmitted: 'size_limit'
  })
  expect(readLaterBlock).not.toHaveBeenCalled()
})

it('keeps launch settings and file capture settings with their own trace destinations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-otel-destinations-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const envFile = join(directory, '.env')
  const launchHeadersFile = join(directory, 'launch-headers.json')
  await writeFile(launchHeadersFile, '{"Authorization":"Bearer launch-credential"}')
  await writeFile(
    envFile,
    [
      'OPEN_SCIENCE_AGENT_OTLP_TRACES_ENDPOINT=https://file.example/v1/traces',
      'OPEN_SCIENCE_AGENT_OTLP_TRACES_API_KEY=file-credential',
      'OPEN_SCIENCE_AGENT_OTLP_CAPTURE_CONTENT=0',
      'OPEN_SCIENCE_AGENT_OTLP_DIAGNOSTICS=0'
    ].join('\n')
  )
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'))
  cleanup.push(async () => send.mockRestore())
  const launchEndpoint = 'https://launch.example/v1/traces'
  for (const { endpoint, launchSwitches, capturesContent } of [
    { endpoint: undefined, capturesContent: false },
    {
      endpoint: launchEndpoint,
      launchSwitches: {
        OPEN_SCIENCE_AGENT_OTLP_CAPTURE_CONTENT: '0',
        OPEN_SCIENCE_AGENT_OTLP_DIAGNOSTICS: '0'
      },
      capturesContent: false
    },
    { endpoint: launchEndpoint, capturesContent: true }
  ]) {
    const tracing = createHarnessTracing(endpoint, launchHeadersFile, envFile, launchSwitches)!
    cleanup.push(async () => tracing.dispose())
    const session = tracing.session('session', {
      model: 'test',
      protocol: 'chat-completions',
      contextWindow: 4096,
      inputBudget: 2000
    })
    const excerpt = 'opted-in-excerpt'
    const blocks = [
      { type: 'text', text: excerpt, _meta: { [HARNESS_USER_TEXT_RANGE]: [0, excerpt.length] } }
    ]
    expect(session.startTurn(blocks)).toBeUndefined()
    expect(await tracing.ready).toBe(true)
    session.startTurn(blocks)!('end_turn')
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    const [[url, init]] = send.mock.calls
    expect(String(url)).toBe(endpoint ?? 'https://file.example/v1/traces')
    expect(new Headers(init?.headers).get('authorization')).toBe(
      endpoint ? 'Bearer launch-credential' : 'Bearer file-credential'
    )
    expect(String(init?.body).includes('opted-in-excerpt')).toBe(capturesContent)
    send.mockClear()
    session.startTurn([{ type: 'text', text: 'unmarked text' }])!('end_turn')
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(String(send.mock.calls[0][1]?.body)).not.toContain('unmarked text')
    send.mockClear()
    const statusFile = `${envFile}.otel-status.json`
    if (capturesContent) {
      await vi.waitFor(async () => {
        expect(JSON.parse(await readFile(statusFile, 'utf8'))).toMatchObject({
          outcome: 'http_accepted'
        })
      })
    } else {
      await expect(readFile(statusFile)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  }
})

it('leaves tracing uninitialized without an explicit, valid Agent OTLP destination', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-otel-off-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const envFile = join(directory, '.env')
  await writeFile(
    envFile,
    [
      'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces',
      'LANGFUSE_PUBLIC_KEY=pk-lf-test',
      'LANGFUSE_SECRET_KEY=sk-lf-test',
      'OPEN_SCIENCE_AGENT_OTLP_DIAGNOSTICS=1',
      'OPEN_SCIENCE_AGENT_OTLP_CAPTURE_API_REQUEST=1',
      ''
    ].join('\n')
  )

  expect(createHarnessTracing(undefined)).toBeUndefined()
  const statusFile = `${envFile}.otel-status.json`
  for (const { endpoint, headers, launchSwitches, writesStatus } of [
    { endpoint: undefined, writesStatus: false },
    {
      endpoint: 'file:///trace.json',
      launchSwitches: { OPEN_SCIENCE_AGENT_OTLP_DIAGNOSTICS: '0' },
      writesStatus: false
    },
    {
      endpoint: 'http://127.0.0.1:4318/v1/traces',
      headers: join(directory, 'missing-headers.json'),
      writesStatus: true
    }
  ]) {
    const tracing = createHarnessTracing(endpoint, headers, envFile, launchSwitches)!
    cleanup.push(async () => tracing.dispose())
    expect(await tracing.ready).toBe(false)
    expect(
      tracing
        .session('session', {
          model: 'test',
          protocol: 'chat-completions',
          contextWindow: 4096,
          inputBudget: 2000
        })
        .startTurn([{ type: 'text', text: 'untraced' }])
    ).toBeUndefined()
    if (writesStatus) {
      await vi.waitFor(async () => {
        expect(JSON.parse(await readFile(statusFile, 'utf8'))).toMatchObject({
          outcome: 'invalid_configuration'
        })
      })
    } else {
      await expect(readFile(statusFile)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  }
})

it('sends task-only instructions without a tool catalog on the provider wire', async () => {
  const model = await modelServer()
  const a = await fixture(model.endpoint)
  const created = await a.connection.agent.request(acp.methods.agent.session.new, {
    cwd: a.directory,
    mcpServers: [],
    _meta: {
      [HARNESS_INSTRUCTIONS]: 'Translate faithfully.',
      [HARNESS_TOOL_LESS]: true,
      [HARNESS_EPHEMERAL_SESSION]: true
    }
  })
  await prompt(a.connection, created.sessionId, 'Cell')
  expect(model.requests).toHaveLength(1)
  expect(await readdir(a.directory)).toEqual([])
  expect(model.requests[0]).not.toHaveProperty('max_tokens')
  expect(model.requests[0].tools ?? []).toEqual([])
  expect(model.requests[0].messages.map(({ role }) => role)).toEqual(['system', 'user'])
  expect(JSON.stringify(model.requests[0].messages)).toContain('Translate faithfully.')
})

it('keeps ephemeral contexts out of durable owner membership', async () => {
  const model = await modelServer()
  const f = await fixture(model.endpoint)
  const owner = { projectId: 'project', sessionId: 'app-session' }
  const scoped = { cwd: f.directory, mcpServers: [], _meta: { [HARNESS_OWNER]: owner } }
  const transient = { ...scoped, _meta: { [HARNESS_EPHEMERAL_SESSION]: true } }
  const { sessionId } = await f.connection.agent.request<
    acp.NewSessionResponse,
    acp.NewSessionRequest
  >(acp.methods.agent.session.new, transient)
  await f.connection.agent.request(acp.methods.agent.session.close, { sessionId })
  await expect(
    f.connection.agent.request(acp.methods.agent.session.new, {
      ...scoped,
      _meta: { ...scoped._meta, ...transient._meta }
    })
  ).rejects.toThrow()
  await expect(
    f.connection.agent.request(acp.methods.agent.session.resume, { ...transient, sessionId })
  ).rejects.toThrow()
  expect(await readdir(f.directory)).toEqual([])

  const durable = await f.connection.agent.request<acp.NewSessionResponse, acp.NewSessionRequest>(
    acp.methods.agent.session.new,
    scoped
  )
  expect(
    (await readdir(contextOwnerIndexPath(f.directory, owner))).filter(
      (entry) => entry !== '.migrated'
    )
  ).toEqual([durable.sessionId])
})

it.each(['max_tokens', 'model_context_window_exceeded'])(
  'reports a Messages %s stop as output truncation to the host',
  async (reason) => {
    const model = await modelServer((_body, response) => {
      const events = [
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'partial' } },
        { type: 'message_delta', delta: { stop_reason: reason } },
        { type: 'message_stop' }
      ]
      response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
    })
    const a = await fixture(model.endpoint.replace('/chat/completions', '/messages'))
    const { sessionId } = await a.connection.agent.request(acp.methods.agent.session.new, {
      cwd: a.directory,
      mcpServers: []
    })

    expect((await prompt(a.connection, sessionId)).stopReason).toBe('max_tokens')
    expect(model.requests).toHaveLength(1)
  }
)

it('uses the package across turns and resumes durable history without replay duplication', async () => {
  const model = await modelServer()
  const a = await fixture(model.endpoint)
  const created = await a.connection.agent.request(acp.methods.agent.session.new, {
    cwd: a.directory,
    mcpServers: [],
    _meta: { [HARNESS_INSTRUCTIONS]: 'Stable host instructions' }
  })
  const result = await prompt(a.connection, created.sessionId, 'keep this fact')
  expect(result.stopReason).toBe('end_turn')
  const probe = await harnessTurnAdapter.begin({
    providerSessionId: created.sessionId,
    cwd: a.directory
  })
  expect(await probe.finalize({ response: result })).toMatchObject({
    modelTurnCount: 1,
    turnUsage: { inputTokens: 60, cacheTokens: 40, outputTokens: 10 }
  })
  expect(a.updates.some((n) => n.update.sessionUpdate === 'agent_message_chunk')).toBe(true)
  await a.connection.agent.request(acp.methods.agent.session.close, {
    sessionId: created.sessionId
  })
  const b = await fixture(model.endpoint, a.directory)
  await b.connection.agent.request(acp.methods.agent.session.resume, {
    sessionId: created.sessionId,
    cwd: a.directory,
    mcpServers: [],
    _meta: { [HARNESS_INSTRUCTIONS]: 'Stable host instructions' }
  })
  await prompt(b.connection, created.sessionId, 'continue')
  expect(model.requests[1].messages.filter((m) => m.role === 'user')).toHaveLength(2)
  expect(model.requests[0].messages[0]).toEqual(model.requests[1].messages[0])
  await expect(
    b.connection.agent.request(acp.methods.agent.session.fork, {
      sessionId: created.sessionId,
      cwd: a.directory
    })
  ).rejects.toThrow()
})

it.each([false, true])(
  'reports missing MCP fields without reflecting input values and recovers (nested=%s)',
  async (nested) => {
    const managed = await mcpServer(false, undefined, false, 'receipt', nested)
    let requests = 0
    const model = await modelServer((body, response) => {
      requests++
      if (requests === 1)
        finish(
          response,
          '',
          body.tools![0].function.name,
          nested
            ? { value: { private: 'do-not-reflect-this' } }
            : { private: 'do-not-reflect-this' }
        )
      else if (requests === 2) {
        const diagnostic = JSON.stringify(body.messages.at(-1))
        expect(diagnostic).toContain(
          `${nested ? '$.value.name' : '$.value'}: expected required field`
        )
        expect(diagnostic).not.toContain('do-not-reflect-this')
        finish(response, '', body.tools![0].function.name, {
          value: nested ? { name: 'Receipt' } : 1
        })
      } else finish(response, 'done')
    })
    const f = await fixture(model.endpoint)
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [managed.config]
    })
    expect((await prompt(f.connection, sessionId)).stopReason).toBe('end_turn')
    expect(requests).toBe(3)
    expect(managed.calls).toEqual(['append'])
    expect(f.approvals).toHaveLength(1)
    expect(model.requests[1].tools).toEqual(model.requests[0].tools)
    expect(model.requests[2].tools).toEqual(model.requests[0].tools)
  }
)

it('reports MCP argument shape errors with schema-owned diagnostics and recovers', async () => {
  const managed = await mcpServer()
  let requests = 0
  const model = await modelServer((body, response) => {
    requests++
    const tool = body.tools![0].function.name
    if (requests === 1) finish(response, '', tool, { value: 'do-not-reflect-this' })
    else if (requests === 2) {
      const diagnostic = JSON.stringify(body.messages.at(-1))
      expect(diagnostic).toContain('$.value: expected integer')
      expect(diagnostic).not.toContain('do-not-reflect-this')
      finish(response, '', tool, { value: 1, extra: 'do-not-reflect-extra' })
    } else if (requests === 3) {
      const diagnostic = JSON.stringify(body.messages.at(-1))
      expect(diagnostic).toContain('$: expected only fields defined by the tool schema')
      expect(diagnostic).not.toContain('do-not-reflect-extra')
      finish(response, '', tool, { value: 1 })
    } else finish(response, 'done')
  })
  const f = await fixture(model.endpoint)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: [managed.config]
  })
  expect((await prompt(f.connection, sessionId)).stopReason).toBe('end_turn')
  expect(requests).toBe(4)
  expect(managed.calls).toEqual(['append'])
  expect(f.approvals).toHaveLength(1)
  expect(model.requests[1].tools).toEqual(model.requests[0].tools)
  expect(model.requests[2].tools).toEqual(model.requests[0].tools)
})

it.each([true, false])('routes MCP through host permission, allow=%s', async (allow) => {
  const managed = await mcpServer()
  const model = await modelServer((body, response) => {
    if (body.messages.at(-1)?.role === 'tool') finish(response, 'done')
    else finish(response, '', body.tools![0].function.name)
  })
  const f = await fixture(model.endpoint, undefined, allow)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: [managed.config]
  })
  const result = await prompt(f.connection, sessionId)
  expect(result.stopReason).toBe('end_turn')
  expect(f.approvals).toHaveLength(1)
  expect(f.approvals[0].toolCall.title).toBe('mcp__managed__append')
  expect(f.approvals[0].toolCall._meta?.toolName).toBe('mcp__managed__append')
  expect(
    f.updates.some(
      ({ update }) =>
        update.sessionUpdate === 'tool_call' &&
        update.toolCallId === f.approvals[0].toolCall.toolCallId &&
        update._meta?.toolName === 'mcp__managed__append'
    )
  ).toBe(true)
  expect(managed.calls).toHaveLength(allow ? 1 : 0)
  const facts = await (
    await harnessTurnAdapter.begin({ providerSessionId: sessionId, cwd: f.directory })
  ).finalize({ response: result })
  expect(facts).toMatchObject({
    modelTurnCount: 2,
    turnUsage: { inputTokens: 120, cacheTokens: 80, outputTokens: 20 }
  })
  const checkpoint = await createJournalAgentStore({
    directory: join(f.directory, 'checkpoints')
  }).load(sessionId)
  expect(checkpoint!.pending).toEqual([])
  expect(checkpoint!.messages.filter((m) => m.role === 'tool')).toHaveLength(1)
})

it('delivers queued observations before requesting MCP permission on a slow transport', async () => {
  const notify = acp.AgentContext.prototype.notify
  const delayed = vi.spyOn(acp.AgentContext.prototype, 'notify').mockImplementation(async function (
    this: acp.AgentContext,
    ...args
  ) {
    await new Promise((resolve) => setTimeout(resolve, 30))
    return notify.apply(this, args)
  })
  try {
    const managed = await mcpServer()
    const model = await modelServer((body, response) => {
      if (body.messages.at(-1)?.role === 'tool') finish(response, 'done')
      else {
        for (let i = 0; i < 5; i++)
          response.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'thinking' } }] })}\n\n`
          )
        finish(response, '', body.tools![0].function.name)
      }
    })
    const f = await fixture(model.endpoint)
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [managed.config]
    })
    await prompt(f.connection, sessionId)
    expect(f.approvals).toHaveLength(1)
    expect(managed.calls).toEqual(['append'])
  } finally {
    delayed.mockRestore()
  }
})

it('does not request permission or execute MCP when its observation cannot be delivered', async () => {
  const managed = await mcpServer()
  const model = await modelServer((body, response) =>
    finish(response, '', body.tools![0].function.name)
  )
  const f = await fixture(model.endpoint)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: [managed.config]
  })
  const failed = vi
    .spyOn(acp.AgentContext.prototype, 'notify')
    .mockRejectedValue(new Error('transport unavailable'))
  try {
    await expect(prompt(f.connection, sessionId)).rejects.toThrow()
    expect(f.approvals).toEqual([])
    expect(managed.calls).toEqual([])
  } finally {
    failed.mockRestore()
  }
})

it('preserves full MCP identity when model tool names exceed 64 characters', async () => {
  const managed = await mcpServer()
  managed.config.name = 'connector_' + 'long_name_'.repeat(7)
  const canonical = `mcp__${managed.config.name}__append`
  const model = await modelServer((body, response) => {
    if (body.messages.at(-1)?.role === 'tool') finish(response, 'done')
    else {
      expect(body.tools![0].function.name.length).toBeLessThanOrEqual(64)
      finish(response, '', body.tools![0].function.name)
    }
  })
  const f = await fixture(model.endpoint)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: [managed.config]
  })
  await prompt(f.connection, sessionId)
  expect(f.approvals).toHaveLength(1)
  expect(f.approvals[0].toolCall.title).toBe(canonical)
  expect(managed.calls).toEqual(['append'])
})

it('cancels an active model stream, drains it, and admits another turn', async () => {
  let response: ServerResponse | undefined
  const model = await modelServer((_body, res) => {
    response = res
    res.write(': keepalive\n\n')
  })
  const f = await fixture(model.endpoint)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  const running = prompt(f.connection, sessionId)
  await vi.waitFor(() => expect(response).toBeDefined())
  await expect(prompt(f.connection, sessionId)).rejects.toThrow()
  await f.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId })
  expect((await running).stopReason).toBe('cancelled')
  response = undefined
  const next = prompt(f.connection, sessionId)
  await vi.waitFor(() => expect(response).toBeDefined())
  finish(response!, 'recovered')
  expect((await next).stopReason).toBe('end_turn')
})

it('acknowledges cancellation during an MCP effect without replaying its uncertain receipt', async () => {
  let release!: () => void
  const managed = await mcpServer(
    false,
    new Promise<void>((resolve) => {
      release = resolve
    })
  )
  const model = await modelServer((body, response) =>
    JSON.stringify(body.messages).includes('unverified')
      ? finish(response, 'Independent analysis continues')
      : finish(response, '', body.tools![0].function.name)
  )
  const f = await fixture(model.endpoint)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: [managed.config]
  })
  try {
    const running = prompt(f.connection, sessionId)
    await vi.waitFor(() => expect(managed.calls).toHaveLength(1))
    await f.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId })
    expect((await running).stopReason).toBe('cancelled')
    const checkpoint = await createJournalAgentStore({
      directory: join(f.directory, 'checkpoints')
    }).load(sessionId)
    expect(checkpoint?.run?.status).toBe('blocked')
    expect(checkpoint?.pending.some((entry) => entry.status === 'unknown')).toBe(true)
    expect((await prompt(f.connection, sessionId)).stopReason).toBe('end_turn')
    expect(managed.calls).toHaveLength(1)
    expect(model.requests).toHaveLength(2)
  } finally {
    release()
  }
})

it('rejects duplicate authentication, unsupported MCP and changed resume workspace', async () => {
  const model = await modelServer()
  const f = await fixture(model.endpoint)
  await expect(
    f.connection.agent.request(acp.methods.agent.authenticate, {
      methodId: HARNESS_AUTH_METHOD,
      _meta: {}
    })
  ).rejects.toThrow()
  await expect(
    f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [{ name: 'unmanaged', command: 'sh', args: [], env: [] }]
    })
  ).rejects.toThrow()
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  await f.connection.agent.request(acp.methods.agent.session.close, { sessionId })
  await expect(
    f.connection.agent.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: tmpdir(),
      mcpServers: []
    })
  ).rejects.toThrow()
  expect(model.requests).toHaveLength(0)
})

it('reports an absent Fork checkpoint as missing while preserving corrupt or partial native Sessions', async () => {
  const model = await modelServer()
  const f = await fixture(model.endpoint)
  const missing = '11111111-1111-4111-8111-111111111111'
  const request = (sessionId: string): Promise<acp.ResumeSessionResponse> =>
    f.connection.agent.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: f.directory,
      mcpServers: []
    })
  await expect(request(missing)).rejects.toMatchObject({ code: -32002 })
  await writeFile(join(f.directory, `${missing}.json`), 'corrupt JSON')
  await expect(request(missing)).rejects.toMatchObject({ code: -32603 })
  await rm(join(f.directory, `${missing}.json`))
  const created = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  await f.connection.agent.request(acp.methods.agent.session.close, {
    sessionId: created.sessionId
  })
  const binding = await readFile(join(f.directory, `${created.sessionId}.json`), 'utf8')
  await rm(join(f.directory, `${created.sessionId}.json`))
  await expect(request(created.sessionId)).rejects.toMatchObject({ code: -32603 })
  await writeFile(join(f.directory, `${created.sessionId}.json`), binding)
  await expect(request(created.sessionId)).resolves.toEqual(expect.any(Object))
  expect(model.requests).toHaveLength(0)
})

function fixtureReviewerOwner(): ReviewerSessionOwner {
  return new ReviewerSessionOwner({
    addStartupBlocker: vi.fn(),
    assertCurrentConnection: vi.fn(),
    clearPermissionCorrelations: vi.fn(),
    currentSessionSetup: () => ({
      framework: harnessFramework,
      sessionOptions: undefined,
      supportsSessionClose: true
    }),
    currentStartupGeneration: () => 0,
    isPrimarySessionIdClaimed: () => false,
    onActiveSessionReleased: vi.fn(),
    registerBridgeSession: vi.fn(),
    removeStartupBlocker: vi.fn(),
    unregisterBridgeSession: () => undefined
  })
}

it('sends Reviewer context, validation feedback, and recovery to the Built-in Agent model', async () => {
  const activityId = 'count-activity'
  const targetId = 'count-reply'
  const middleFact = 'RECORDED_COUNT=42'
  const logOutput = 'x '.repeat(15_000) + middleFact + ' y'.repeat(15_000)
  const root = await mkdtemp(join(tmpdir(), 'harness-reviewer-context-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const db = createProjectDbClient(root)
  cleanup.push(() => db.$disconnect())
  await migrateApplicationDatabase(db)

  const auditedSession: PersistedChatSession = {
    id: 'session-to-review',
    projectId: 'project-to-review',
    title: 'Count check',
    cwd: root,
    status: 'idle',
    createdAt: 1,
    updatedAt: 3,
    messages: [
      {
        id: 'count-request',
        role: 'user',
        content: 'Report the recorded count.',
        status: 'complete',
        eventIds: [],
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: targetId,
        role: 'agent',
        content: 'The log reports a count of 420.',
        status: 'complete',
        eventIds: [],
        createdAt: 3,
        updatedAt: 3
      }
    ],
    activities: [
      {
        id: activityId,
        kind: 'tool',
        title: 'Record a count of 420',
        status: 'completed',
        sortIndex: 1,
        eventIds: [],
        createdAt: 2,
        updatedAt: 2,
        rawOutput: logOutput
      }
    ]
  }
  const activity = resolveTurnScope(auditedSession, targetId).blocks.find(
    ({ sourceId }) => sourceId === activityId
  )!
  const locator = {
    blockRef: { blockIndex: activity.blockIndex },
    contentHash: activity.contentHash
  }
  const check = {
    status: 'fail',
    claim: 'The count was 420.',
    evidence: `The execution log for ${activityId} reported ${middleFact}.`,
    locator
  }
  let step = 0
  const model = await modelServer((body, response) => {
    step++
    const sendTool = (leaf: string, args: unknown): void =>
      finish(
        response,
        '',
        body.tools?.find(({ function: tool }) => tool.name.endsWith(`__${leaf}`))?.function.name ??
          leaf,
        args,
        `review-call-${step}`
      )
    const lastContent = String(body.messages.at(-1)?.content)
    if (step === 1) sendTool('read_turn', {})
    else if (step === 2) sendTool('submit_findings', { checks: [check] })
    else if (step === 3) finish(response, 'I have not submitted a review yet.')
    else if (step === 4) sendTool('query_execution_log', { activityId })
    else if (step === 5) {
      const reference = /invocationId="([^"\n]+)"/.exec(lastContent)?.[1]
      sendTool('read_tool_result', { invocationId: reference ?? '', offset: 30_000, limit: 256 })
    } else if (step === 6) sendTool('submit_findings', { checks: [check] })
    else finish(response, 'Review checks accepted.')
  })
  const f = await fixture(model.endpoint, undefined, true, 128_000)
  const owner = fixtureReviewerOwner()
  const review = await runReview({
    sessionId: auditedSession.id,
    projectId: auditedSession.projectId,
    turnMessageId: targetId,
    getSession: () => auditedSession,
    reviewRepository: new ReviewRepository(async () => db),
    acpRuntime: {
      buildReviewerSession: (request) =>
        owner.create(request, { ensureConnected: async () => f.connection }),
      disposeReviewerSession: (session) => owner.dispose(session),
      sendPrompt: vi.fn(),
      sendApplicationPrompt: vi.fn()
    },
    artifactStorageRoot: root,
    reviewerTimeoutMs: 15_000
  })

  expect(review, review.errorMessage).toMatchObject({
    lifecycle: 'complete',
    outcome: 'flagged',
    checks: [expect.objectContaining({ claim: check.claim, evidence: check.evidence })]
  })
  expect(model.requests).toHaveLength(7)
  for (const request of model.requests) {
    expect(request.tools?.map(({ function: { name } }) => name.split('__').at(-1)).sort()).toEqual([
      'query_execution_log',
      'read_artifact',
      'read_tool_result',
      'read_turn',
      'submit_findings'
    ])
  }
  const [initial, turnRead, rejected, recovery, logRead, originalRead, accepted] = model.requests
  const firstMessages = JSON.stringify(initial.messages)
  expect(firstMessages).toContain('<reviewer_instructions>')
  expect(firstMessages).toContain('No work products in this turn.')
  expect(firstMessages).toContain(
    'Read the audited turn, apply the review rubric, and submit your checks through submit_findings.'
  )
  const submitTool = initial.tools?.find(({ function: { name } }) =>
    name.endsWith('__submit_findings')
  )
  expect(JSON.stringify(submitTool)).toContain('Copy blockIndex and contentHash')
  expect(JSON.stringify(submitTool)).toContain('Cite source documents in evidence.')
  expect(JSON.stringify(submitTool)).toContain('copy its sourceFindingId from the review request')
  const lastText = (request: WireRequest): string => String(request.messages.at(-1)?.content)
  expect(lastText(turnRead)).toContain(`"sourceId":"${activityId}"`)
  expect(lastText(turnRead)).toContain(activity.contentHash)
  const feedback = `checks[0] cites activity ${activityId}. Use query_execution_log to read that activity, then submit the corrected checks.`
  expect(lastText(rejected)).toContain(feedback)
  expect(lastText(recovery)).toContain(
    'The previous turn ended without an accepted review submission.'
  )
  expect(lastText(recovery)).toContain(feedback)
  expect(lastText(logRead)).toContain('Tool output shortened')
  expect(lastText(logRead)).not.toContain(middleFact)
  expect(lastText(originalRead)).toContain(middleFact)
  expect(lastText(accepted)).toContain('Review checks accepted.')
})

it.each([
  { transport: 'pipe', denySubmit: false },
  { transport: 'tcp', denySubmit: false },
  { transport: 'pipe', denySubmit: true }
] as const)(
  'runs a Built-in Agent Reviewer session over $transport (deny submission: $denySubmit)',
  async ({ transport, denySubmit }) => {
    const block = {
      id: 'message:review-target',
      kind: 'message' as const,
      sourceId: 'review-target',
      blockIndex: 0,
      contentHash: 'review-target-hash'
    }
    const submit = vi.fn().mockResolvedValue(undefined)
    const server = new ReviewerMcpServer(
      { turnMessageId: block.sourceId, blocks: [block], artifactVersionIds: [] },
      submit,
      {
        readTurn: () => [{ ...block, role: 'agent', content: 'The audited result is 42.' }],
        queryExecutionLog: () => [],
        readArtifact: vi.fn(),
        fileRole: vi.fn()
      },
      'initial',
      [],
      { command: 'unused-reviewer-proxy', entryPath: 'unused-entry', transport }
    )
    await server.start()
    cleanup.push(() => server.stop())

    const checks = [{ status: 'pass', claim: 'The result is 42.', evidence: 'The audited turn.' }]
    let step = 0
    const model = await modelServer((body, response) => {
      step++
      const tools = body.tools!.map(({ function: { name } }) => name)
      if (step === 1) {
        finish(
          response,
          '',
          tools.find((name) => name.endsWith('__read_turn'))!,
          {}
        )
      } else if (step === 2 || (step === 3 && !denySubmit)) {
        const scopedChecks =
          step === 2 && !denySubmit
            ? [{ ...checks[0], locator: { blockRef: { blockIndex: 1 }, contentHash: 'other' } }]
            : checks
        finish(
          response,
          '',
          tools.find((name) => name.endsWith('__submit_findings'))!,
          {
            checks: scopedChecks
          }
        )
      } else {
        finish(response, 'Review complete')
      }
    })
    const f = await fixture(model.endpoint, undefined, async () => !denySubmit || step === 1)
    const owner = fixtureReviewerOwner()
    const { session, cwd } = await owner.create(
      { cwd: f.directory, mcpServers: [server.toAcpMcpServerConfig()] },
      { ensureConnected: async () => f.connection }
    )
    try {
      expect((await session.prompt([{ type: 'text', text: 'Review this turn' }])).stopReason).toBe(
        'end_turn'
      )
      expect(model.requests[1].messages.at(-1)?.content).toContain('The audited result is 42.')
      expect(model.requests[2].messages.at(-1)?.content).toContain(
        denySubmit
          ? 'Permission denied'
          : 'checks[0].locator points outside the audited turn. Use read_turn to find the block and copy its blockIndex and contentHash.'
      )
      expect(f.approvals.map(({ toolCall }) => toolCall.title)).toEqual([
        expect.stringMatching(/__read_turn$/),
        expect.stringMatching(/__submit_findings$/),
        ...(denySubmit ? [] : [expect.stringMatching(/__submit_findings$/)])
      ])
      expect(submit.mock.calls.map(([submitted]) => submitted)).toEqual(
        denySubmit ? [] : [[expect.objectContaining(checks[0])]]
      )
      expect(await readdir(f.directory)).toEqual([])
    } finally {
      await owner.dispose(session).providerClosed
    }
    expect(owner.snapshot()).toEqual([])
    await expect(readdir(cwd)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(f.directory)).toEqual([])
    await expect(prompt(f.connection, session.sessionId)).rejects.toMatchObject({
      data: { details: 'Built-in Agent session is unavailable' }
    })
  }
)

it('cleans up Reviewer pipe startup failures before and after provider session creation', async () => {
  const model = await modelServer()
  const f = await fixture(model.endpoint)
  const server = new ReviewerMcpServer(
    { turnMessageId: 'review-target', blocks: [], artifactVersionIds: [] },
    vi.fn(),
    undefined,
    'initial',
    [],
    { command: 'unused-proxy', entryPath: 'unused-entry', transport: 'pipe' }
  )
  const { token } = await server.start()
  const config = server.toAcpMcpServerConfig()
  if ('type' in config) throw new Error('Expected Reviewer pipe config')
  const credentials = readReviewerMcpStdioProxyConfig(config)!
  const owner = fixtureReviewerOwner()
  try {
    const invalid = {
      ...config,
      env: config.env.map((entry) =>
        entry.value === token ? { ...entry, value: 'invalid-token' } : entry
      )
    }
    await expect(
      owner.create(
        { cwd: f.directory, mcpServers: [invalid] },
        { ensureConnected: async () => f.connection }
      )
    ).rejects.toMatchObject({
      code: -32603,
      data: { details: expect.stringContaining('Unauthorized') }
    })
    expect(owner.snapshot()).toEqual([])
    expect(await readdir(f.directory)).toEqual([])
    expect(f.approvals).toEqual([])
    expect(model.requests).toEqual([])

    let createdSession: acp.ActiveSession | undefined
    await expect(
      owner.create(
        { cwd: f.directory, mcpServers: [config] },
        {
          ensureConnected: async () => f.connection,
          configureModel: async (_connection, session) => {
            createdSession = session
            throw new Error('Reviewer model setup failed')
          }
        }
      )
    ).rejects.toThrow('Reviewer model setup failed')
    expect(owner.snapshot()).toEqual([])
    expect(await readdir(f.directory)).toEqual([])
    await expect(prompt(f.connection, createdSession!.sessionId)).rejects.toMatchObject({
      data: { details: 'Built-in Agent session is unavailable' }
    })

    const { session } = await owner.create(
      { cwd: f.directory, mcpServers: [config] },
      { ensureConnected: async () => f.connection }
    )
    await owner.dispose(session).providerClosed
  } finally {
    await server.stop()
  }
  const connection = createConnection(credentials.socketPath)
  try {
    await expect(once(connection, 'connect')).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    connection.destroy()
  }
})

it('cancels an in-flight Reviewer evidence read over the pipe', async () => {
  const { promise: readStarted, resolve: captureSignal } = Promise.withResolvers<AbortSignal>()
  const readArtifact = vi.fn<
    NonNullable<ConstructorParameters<typeof ReviewerMcpServer>[2]>['readArtifact']
  >(async (_id, _options, signal) => {
    captureSignal(signal!)
    await new Promise<void>((resolve) =>
      signal!.addEventListener('abort', () => resolve(), { once: true })
    )
    throw signal!.reason
  })
  const submit = vi.fn()
  const server = new ReviewerMcpServer(
    { turnMessageId: 'review-target', blocks: [], artifactVersionIds: ['admitted'] },
    submit,
    {
      readTurn: () => [],
      queryExecutionLog: () => [],
      fileRole: () => 'work_product',
      readArtifact
    },
    'initial',
    [],
    { command: 'unused-proxy', entryPath: 'unused-entry', transport: 'pipe' }
  )
  await server.start()
  cleanup.push(() => server.stop())
  const model = await modelServer((body, response) => {
    finish(
      response,
      '',
      body.tools!.find(({ function: { name } }) => name.endsWith('__read_artifact'))!.function.name,
      {
        id: 'admitted',
        view: 'trace'
      }
    )
  })
  const f = await fixture(model.endpoint)
  const owner = fixtureReviewerOwner()
  const { session } = await owner.create(
    { cwd: f.directory, mcpServers: [server.toAcpMcpServerConfig()] },
    { ensureConnected: async () => f.connection }
  )
  try {
    const running = session.prompt([{ type: 'text', text: 'Read the artifact' }])
    void running.catch(() => undefined)
    await vi.waitFor(() => expect(readArtifact).toHaveBeenCalledOnce())
    const signal = await readStarted
    await f.connection.agent.notify(acp.methods.agent.session.cancel, {
      sessionId: session.sessionId
    })
    await expect(running).resolves.toMatchObject({ stopReason: 'cancelled' })
    await vi.waitFor(() => expect(signal.aborted).toBe(true))
    expect(submit).not.toHaveBeenCalled()
  } finally {
    await owner.dispose(session).providerClosed
  }
})

it('rejects stdio commands at the Built-in Agent ACP boundary', async () => {
  const model = await modelServer()
  const f = await fixture(model.endpoint)
  await expect(
    f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [
        {
          name: 'open-science-reviewer',
          command: process.execPath,
          args: ['unused-entry', '--open-science-reviewer-mcp-proxy'],
          env: []
        }
      ]
    })
  ).rejects.toMatchObject({
    code: -32603,
    data: { details: 'Built-in Agent requires host-provided HTTP MCP servers' }
  })
  expect(await readdir(f.directory)).toEqual([])
})

it.each([
  [false, false],
  [true, false],
  [false, true]
])(
  'compacts and continues after overflow through the subscription bridge (subscription=%s, provider phrase=%s)',
  async (subscription, providerPhrase) => {
    type Request = WireRequest & { input?: unknown[] }
    const bodies: Request[] = []
    const messages = (body: Request): unknown[] => body.input ?? body.messages
    let rejected = false
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Request
      bodies.push(body)
      const text = JSON.stringify(messages(body).at(-1))
      if (text.includes('OVERFLOW_TURN') && !rejected) {
        rejected = true
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            error: subscription
              ? { code: 'context_length_exceeded', message: 'private account detail' }
              : {
                  message: providerPhrase
                    ? 'Input exceeds the context limit (1048568 tokens)'
                    : "This model's maximum context length is 32768 tokens"
                }
          })
        )
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const answer = text.includes('Create a compact continuation checkpoint')
        ? '## Goal\nContinue.\n## Progress\nSeeded.\n## Evidence\nNone.\n## Next\nAnswer.'
        : 'answer'
      if (subscription)
        response.end(
          [
            { type: 'response.output_text.delta', delta: answer },
            {
              type: 'response.completed',
              response: { usage: { input_tokens: 100, output_tokens: 10 } }
            }
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join('')
        )
      else finish(response, answer)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    cleanup.push(async () => {
      server.closeAllConnections()
      await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())))
    })
    const upstream = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/${subscription ? 'responses' : 'chat/completions'}`
    let endpoint = upstream
    let token = 'local-test-token'
    if (subscription) {
      const bridge = new ProtocolForwardingBridge(
        [
          {
            id: 'subscription',
            wire: 'responses',
            endpoint: upstream,
            model: 'test',
            resolveConnection: async () => ({ endpoint: upstream, key: 'subscription-secret' })
          }
        ],
        'subscription'
      )
      const connection = await bridge.start()
      cleanup.push(() => bridge.close())
      endpoint = `${connection.baseUrl}/v1/responses`
      token = connection.token
    }
    const f = await fixture(endpoint, undefined, true, 32768, undefined, token)
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: []
    })
    // The summarized history must fit one summary request; the large latest message stays verbatim.
    for (const seed of ['a', 'b']) await prompt(f.connection, sessionId, seed.repeat(12000))
    const turn = `OVERFLOW_TURN ${'c'.repeat(60000)}`

    expect((await prompt(f.connection, sessionId, turn)).stopReason).toBe('end_turn')
    const summaries = bodies.filter((body) =>
      JSON.stringify(messages(body).at(-1)).includes('Create a compact continuation checkpoint')
    )
    expect(summaries).toHaveLength(1)
    expect(JSON.stringify(messages(bodies.at(-1)!).at(-1))).toContain('OVERFLOW_TURN')
    const state = await createJournalAgentStore({
      directory: join(f.directory, 'checkpoints')
    }).load(sessionId)
    expect(state!.compactions).toHaveLength(1)
    // The rejected turn is stored once; continuing does not append the prompt again.
    expect(
      state!.messages.filter((message) => JSON.stringify(message.content).includes('OVERFLOW_TURN'))
    ).toHaveLength(1)
  }
)

it.each([
  { calls: 8, receiptLength: 1000, cleared: 2 },
  { calls: 7, receiptLength: 688, cleared: 0 }
])(
  'compacts an overflowing image request with $cleared cleared tool results',
  async ({ calls, receiptLength, cleared }) => {
    const managed = await mcpServer(false, undefined, false, 'receipt '.repeat(receiptLength))
    const image = onePixelPng
    let rejected: WireRequest | undefined
    const model = await modelServer((body, response) => {
      const last = JSON.stringify(body.messages.at(-1))
      if (last.includes('Create a compact continuation checkpoint')) {
        finish(
          response,
          '## Goal\nCompare the image.\n## Progress\nReceipts gathered.\n## Evidence\nRetained.\n## Next\nCompare.'
        )
      } else if (
        last.includes(image) &&
        body.messages.filter(({ role }) => role === 'tool').length === calls
      ) {
        rejected ??= body
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { code: 'context_length_exceeded' } }))
      } else if (managed.calls.length < calls) {
        const tool = body.tools!.find(({ function: offered }) => offered.name.endsWith('__append'))!
        finish(response, '', tool.function.name, { value: 1 }, `call-${managed.calls.length}`)
      } else {
        finish(response, 'answer')
      }
    })
    const f = await fixture(model.endpoint, undefined, true, 32_768, { images: true })
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [managed.config]
    })
    expect((await prompt(f.connection, sessionId, 'Gather the receipts.')).stopReason).toBe(
      'end_turn'
    )
    const start = model.requests.length
    const result = await f.connection.agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [
        { type: 'text', text: 'Compare the attached image.' },
        { type: 'image', mimeType: 'image/png', data: image }
      ]
    })

    expect(
      rejected?.messages.filter(({ content }) =>
        String(content).includes('Earlier tool result cleared')
      )
    ).toHaveLength(cleared)
    expect(result.stopReason).toBe('end_turn')
    expect(model.requests.slice(start)).toHaveLength(3)
    expect(JSON.stringify(model.requests.at(-1)?.messages.at(-1))).toContain(image)
    expect(managed.calls).toHaveLength(calls)
  }
)

it('classifies an uncompactable main request byte limit as a local input overflow', async () => {
  // Lower only the wire limit so the first prompt reaches the real serializer.
  const create = chatCompletions.createChatCompletionsModel
  const adapter = vi
    .spyOn(chatCompletions, 'createChatCompletionsModel')
    .mockImplementation((options) => create({ ...options, maxRequestBytes: 1 }))
  cleanup.push(async () => adapter.mockRestore())
  const model = await modelServer()
  const f = await fixture(model.endpoint)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  const response = await prompt(f.connection, sessionId, 'A single uncompactable prompt')
  expect(model.requests).toHaveLength(0)
  expect(response.stopReason).toBe('max_turn_requests')
  expect(response._meta?.['open-science-agent/requests']).toMatchObject([{ status: 'failed' }])
  const error = harnessTurnAdapter.getPromptError?.(response, sessionId)
  expect(
    classifyFailure(collectPromptFailureFacts(error, { model: 'test', providerName: 'Fixture' }))
  ).toMatchObject({
    reason: 'input/context-overflow',
    contextOverflowSource: 'local',
    diagnostics: { code: 'context_length_exceeded', protocol: 'chat-completions', model: 'test' }
  })
})

it('keeps the provider overflow when the first image prompt cannot be compacted', async () => {
  const model = await modelServer((_body, response) => {
    response.writeHead(400, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        error: { code: 'context_length_exceeded', message: 'Maximum context length exceeded' }
      })
    )
  })
  const f = await fixture(model.endpoint, undefined, true, 32_768, { images: true })
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  const error = await f.connection.agent
    .request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'image', mimeType: 'image/png', data: onePixelPng }]
    })
    .catch((error: unknown) => error)

  expect(model.requests).toHaveLength(1)
  expect(error).toMatchObject({
    code: -32603,
    data: { code: 'context_length_exceeded', status: 400 }
  })
  expect(
    classifyFailure(collectPromptFailureFacts(error, { model: 'test', providerName: 'Fixture' }))
  ).toMatchObject({ reason: 'input/context-overflow', contextOverflowSource: 'provider' })
})

it.each([
  { images: 26, schemaBytes: 0, argumentSize: 0 },
  { images: 25, schemaBytes: 300_000, argumentSize: 0 },
  { images: 25, schemaBytes: 0, argumentSize: 50_000 }
])(
  'compacts $images historical images with $schemaBytes schema bytes and $argumentSize escaped characters',
  async ({ images, schemaBytes, argumentSize }) => {
    const model = await modelServer((body, response) => {
      const last = String(body.messages.at(-1)?.content)
      finish(
        response,
        last.startsWith('Create a compact continuation checkpoint')
          ? '## Goal\nContinue.\n## Progress\nImages collected.\n## Evidence\nRetained.\n## Next\nAnswer.'
          : 'answer'
      )
    })
    // This context window gives the built-in Agent a 650,000-token input budget.
    const parameters = schemaBytes
      ? {
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'answer',
              schema: { type: 'string', description: 'x'.repeat(schemaBytes) }
            }
          }
        }
      : {}
    const f = await fixture(
      model.endpoint,
      undefined,
      true,
      { contextWindow: 726_774, parameters },
      { images: true }
    )
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: []
    })
    await f.connection.agent.request(acp.methods.agent.session.close, { sessionId })
    const png = await sharp({
      create: { width: 577, height: 577, channels: 3, background: '#fff' }
    })
      .png({ compressionLevel: 0 })
      .toBuffer()
    const source = `data:image/png;base64,${png.toString('base64')}`
    const imageBytes = Buffer.byteLength(source) * images
    if (schemaBytes) expect(imageBytes).toBeLessThan(32 * 1024 * 1024 - 64 * 1024)
    // Chat Completions encodes the tool argument as an escaped JSON string inside the request JSON.
    expect(imageBytes + schemaBytes + argumentSize * 4).toBeGreaterThan(32 * 1024 * 1024)
    const history: AgentMessage[] = [
      { id: 'request', role: 'user', content: [{ type: 'text', text: 'Gather images.' }] },
      ...Array.from({ length: images }, (_, index): AgentMessage[] => [
        {
          id: `assistant-${index}`,
          role: 'assistant',
          content: [],
          calls: [
            {
              id: `call-${index}`,
              name: 'mcp__managed__get_image',
              arguments: index === 0 && argumentSize ? { label: '"'.repeat(argumentSize) } : {}
            }
          ]
        },
        {
          id: `tool-${index}`,
          role: 'tool',
          invocationId: `assistant-${index}/call-${index}`,
          content: [{ type: 'image', mimeType: 'image/png', source }]
        }
      ]).flat()
    ]
    const store = createJournalAgentStore({ directory: join(f.directory, 'checkpoints') })
    const checkpoint = (await store.load(sessionId))!
    expect(
      await store.commit(sessionId, checkpoint.revision, {
        ...checkpoint,
        revision: checkpoint.revision + 1,
        messages: history
      })
    ).toBe(true)
    await f.connection.agent.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: f.directory,
      mcpServers: []
    })

    await expect(
      prompt(f.connection, sessionId, 'Finish using the gathered evidence.')
    ).resolves.toMatchObject({
      stopReason: 'end_turn'
    })
    expect(model.requests).toHaveLength(2)
    expect(JSON.stringify(model.requests[0].messages)).toContain('[Historical image omitted]')
    expect(model.requests[1].messages.at(-1)?.content).toBe('Finish using the gathered evidence.')
    expect(Buffer.byteLength(model.rawRequests[1])).toBeLessThan(32 * 1024 * 1024)
    const state = await store.load(sessionId)
    expect(state?.messages[2]).toEqual(history[2])
    expect(state?.compactions).toHaveLength(1)
    expect(state?.requests.map(({ status }) => status)).toEqual(
      argumentSize ? ['failed', 'completed', 'completed'] : ['completed', 'completed']
    )
  }
)

it('classifies a rejected response from a bounded prefix without waiting for its end', async () => {
  const server = createServer(async (request, response) => {
    request.resume()
    await once(request, 'end')
    response.writeHead(400, { 'content-type': 'application/json' })
    // More than the classification limit, and the body never ends.
    response.write(JSON.stringify({ error: { message: 'x'.repeat(40_000) } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(async () => {
    server.closeAllConnections()
    await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())))
  })
  const f = await fixture(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`
  )
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  await expect(prompt(f.connection, sessionId)).rejects.toThrow()
})

it.each(['resume', 'replacement-started', 'replacement-legacy'] as const)(
  'sets aside an uncertain MCP effect and continues independent work after %s',
  async (mode) => {
    const managed = await mcpServer(true)
    let attempts = 0
    const model = await modelServer((body, response) => {
      attempts += 1
      if (attempts <= 2) finish(response, '', body.tools![0].function.name)
      else finish(response, 'Independent analysis can continue.')
    })
    const f = await fixture(model.endpoint)
    const identity = { projectId: 'project', sessionId: 'app-session' }
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [managed.config],
      _meta: { [HARNESS_OWNER]: identity }
    })
    await expect(prompt(f.connection, sessionId)).rejects.toThrow(
      'Built-in Agent tool outcome is unknown:'
    )
    const store = createJournalAgentStore({ directory: join(f.directory, 'checkpoints') })
    const unknown = (await store.load(sessionId))!.pending[0]
    expect(unknown.status).toBe('unknown')
    await f.connection.agent.request(acp.methods.agent.session.close, { sessionId })
    const reopened = await fixture(model.endpoint, f.directory)
    let target = sessionId
    if (mode === 'resume') {
      await reopened.connection.agent.request(acp.methods.agent.session.resume, {
        sessionId,
        cwd: f.directory,
        mcpServers: [managed.config],
        _meta: { [HARNESS_OWNER]: identity }
      })
    } else {
      // A crashed checkpoint may retain started rather than unknown. New contexts must fence both.
      const previous = (await store.load(sessionId))!
      const started = structuredClone(previous)
      started.pending[0].status = 'started'
      started.revision += 1
      expect(await store.commit(sessionId, previous.revision, started)).toBe(true)
      if (mode === 'replacement-legacy')
        await rm(contextOwnerIndexPath(f.directory, identity), { recursive: true })
      target = (
        await reopened.connection.agent.request(acp.methods.agent.session.new, {
          cwd: f.directory,
          mcpServers: [managed.config],
          _meta: { [HARNESS_OWNER]: identity }
        })
      ).sessionId
    }
    expect(
      (await prompt(reopened.connection, target, 'continue independent analysis')).stopReason
    ).toBe('end_turn')
    expect(managed.calls).toEqual(['append'])
    expect(model.requests).toHaveLength(3)
    const recovered = (await store.load(target))!
    expect(recovered.pending).toEqual([])
    expect(recovered.deferred).toMatchObject([
      { invocationId: unknown.invocationId, status: 'unknown', call: unknown.call }
    ])
    expect(JSON.stringify(model.requests.at(-1))).toContain('unverified')
  }
)

it('inherits uncertain effects from both overlapping context opens for the same owner', async () => {
  let listing = 0
  const discovery = Promise.withResolvers<void>()
  const managed = await mcpServer(true, undefined, false, 'receipt', false, async () => {
    listing++
    await discovery.promise
  })
  const model = await modelServer((body, response) => {
    const attempt = model.requests.length
    const inputs = [1, 1, undefined, 2, 1, 2]
    const value = inputs[attempt - 1]
    if (value === undefined) finish(response, 'Independent work completed.')
    else finish(response, '', body.tools![0].function.name, { value })
  })
  const first = await fixture(model.endpoint)
  const second = await fixture(model.endpoint, first.directory)
  const identity = { projectId: 'project', sessionId: 'app-session' }
  const open = (connection: acp.ClientConnection): Promise<acp.NewSessionResponse> =>
    connection.agent.request(acp.methods.agent.session.new, {
      cwd: first.directory,
      mcpServers: [managed.config],
      _meta: { [HARNESS_OWNER]: identity }
    })
  const opening = Promise.all([open(first.connection), open(second.connection)])
  try {
    // Both agents have read their predecessors and are waiting before publishing themselves.
    await vi.waitFor(() => expect(listing).toBe(2))
  } finally {
    discovery.resolve()
  }
  const [one, two] = await opening
  const store = createJournalAgentStore({ directory: join(first.directory, 'checkpoints') })
  const uncertainInvocations: string[] = []
  for (const [agent, sessionId] of [
    [first, one.sessionId],
    [second, two.sessionId]
  ] as const) {
    if (agent === second) {
      expect((await prompt(agent.connection, sessionId, 'Check the first effect')).stopReason).toBe(
        'end_turn'
      )
      expect(managed.calls).toEqual(['append'])
      expect(JSON.stringify(model.requests.at(-1))).toContain('unverified')
    }
    await expect(prompt(agent.connection, sessionId)).rejects.toThrow(
      'Built-in Agent tool outcome is unknown:'
    )
    uncertainInvocations.push((await store.load(sessionId))!.pending[0].invocationId)
    await agent.connection.agent.request(acp.methods.agent.session.close, { sessionId })
  }

  const replacement = await fixture(model.endpoint, first.directory)
  const { sessionId } = await open(replacement.connection)
  expect((await prompt(replacement.connection, sessionId)).stopReason).toBe('end_turn')
  expect(managed.calls).toEqual(['append', 'append'])
  expect(model.requests).toHaveLength(7)
  expect(
    (await store.load(sessionId))?.deferred?.map((entry) => entry.invocationId).sort()
  ).toEqual(uncertainInvocations.sort())
})

it('correlates a predecessor journal lock with the current resume operation', async () => {
  const model = await modelServer()
  const agent = await fixture(model.endpoint)
  const owner = { projectId: 'project', sessionId: 'app-session' }
  const parameters: acp.NewSessionRequest = {
    cwd: agent.directory,
    mcpServers: [],
    _meta: { [HARNESS_OWNER]: owner }
  }
  const predecessor = await agent.connection.agent.request(
    acp.methods.agent.session.new,
    parameters
  )
  const replacement = await agent.connection.agent.request(
    acp.methods.agent.session.new,
    parameters
  )
  await agent.connection.agent.request(acp.methods.agent.session.close, {
    sessionId: replacement.sessionId
  })
  const digest = createHash('sha256').update(predecessor.sessionId).digest('hex')
  const lock = join(agent.directory, 'checkpoints', `${digest}.journal.lock`)
  await writeFile(lock, '', { flag: 'wx' })
  const operationId = randomUUID()
  const resuming = agent.connection.agent.request(acp.methods.agent.session.resume, {
    ...parameters,
    sessionId: replacement.sessionId,
    _meta: { ...parameters._meta, [HARNESS_CHECKPOINT_LOCK_META]: operationId }
  })
  try {
    await vi.waitFor(() =>
      expect(agent.checkpointLockEvents).toMatchObject([{ operationId, status: 'waiting' }])
    )
  } finally {
    await rm(lock, { force: true })
    await resuming
  }
  expect(agent.checkpointLockEvents).toMatchObject([
    { operationId, status: 'waiting' },
    { operationId, status: 'acquired' }
  ])
})

it('closes an active session before acknowledging release and rejects further prompts', async () => {
  let response: ServerResponse | undefined
  const model = await modelServer((_body, res) => {
    response = res
    res.write(': keepalive\n\n')
  })
  const f = await fixture(model.endpoint)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  const running = prompt(f.connection, sessionId)
  await vi.waitFor(() => expect(response).toBeDefined())
  await f.connection.agent.request(acp.methods.agent.session.close, { sessionId })
  expect((await running).stopReason).toBe('cancelled')
  await vi.waitFor(() => expect(response!.destroyed).toBe(true))
  await expect(prompt(f.connection, sessionId)).rejects.toThrow()
  await f.owner.dispose()
  await expect(
    f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: []
    })
  ).rejects.toThrow()
})

it.each([
  ['notebook', 'verified'],
  ['plan', 'verified'],
  ['web', 'verified'],
  ['notebook', 'unverified'],
  ['plan', 'unverified'],
  ['web', 'unverified'],
  ['web', 'replacement']
] as const)(
  'continues after a lost %s receipt with %s evidence without executing twice',
  async (kind, evidence) => {
    const root = await mkdtemp(join(tmpdir(), 'host-tool-recovery-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    let executions = 0
    const rpc = createServer(async (request, response) => {
      for await (const chunk of request) {
        void chunk // Drain the fixture request before replying.
      }
      executions++
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          result:
            kind === 'notebook'
              ? { status: 'completed', runId: 'effect-1', stdout: 'RECOVERED_EFFECT' }
              : {
                  changed: true,
                  projection: {
                    approval: 'approved',
                    lifecycle: 'approved',
                    revision: 1,
                    artifactVersionId: 'version'
                  },
                  planContext: 'RECOVERED_EFFECT'
                }
        })
      )
    })
    rpc.listen(0, '127.0.0.1')
    await once(rpc, 'listening')
    cleanup.push(async () => {
      rpc.closeAllConnections()
      await new Promise<void>((resolve) => rpc.close(() => resolve()))
    })
    const host = new AgentMcpHttpHost({ receiptDirectory: join(root, 'receipts') })
    const connection = await host.ensureStarted()
    cleanup.push(() => host.close())
    const environment = {
      endpoint: `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`,
      token: 'rpc-token',
      projectId: 'project',
      sessionId: 'app-session',
      workspaceCwd: root
    }
    const register = (route: string): void => {
      if (kind === 'notebook') host.registerNotebook(route, environment)
      else if (kind === 'plan') host.registerPlan(route, environment)
      else {
        const web = new WebService({
          store: new WebSnapshotStore(join(root, 'web')),
          transport: async () => {
            executions++
            return {
              body: Buffer.from('RECOVERED_EFFECT'),
              contentType: 'text/plain',
              finalUrl: 'https://example.org/'
            }
          }
        })
        host.registerWeb(route, {
          fetchPage: (input, context) => web.fetch('app-session', input, context)
        })
      }
      host.registerReceiptScope(route, 'app-session', kind)
    }
    register('old-route')
    const toolName =
      kind === 'notebook' ? 'repl_execute' : kind === 'plan' ? 'generate_plan' : 'web_fetch'
    const argumentsForTool =
      kind === 'notebook'
        ? { code: 'return 1' }
        : kind === 'plan'
          ? { approve: true }
          : { url: 'https://example.org/' }
    let route = 'old-route',
      lost = false
    const proxy = createServer(async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405)
        response.end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks).toString()
      const parsed = body ? JSON.parse(body) : undefined
      const upstream = await fetch(host.urlFor(kind, route), {
        method: request.method,
        headers: {
          authorization: `Bearer ${connection.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream'
        },
        ...(body ? { body } : {})
      })
      const value = await upstream.text()
      if (parsed?.method === 'tools/call' && !lost) {
        lost = true
        response.destroy()
        return
      }
      response.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') ?? 'application/json'
      })
      response.end(value)
    })
    proxy.listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    cleanup.push(async () => {
      proxy.closeAllConnections()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
    })
    const mcp: acp.McpServer = {
      type: 'http',
      name: kind === 'web' ? 'open-science-web' : kind,
      url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/mcp`,
      headers: []
    }
    const model = await modelServer((body, response) => {
      if (JSON.stringify(body.messages).includes('RECOVERED_EFFECT'))
        finish(response, 'Recovered without replay')
      else if (
        JSON.stringify(body.messages).includes('unverified') &&
        !JSON.stringify(body.messages.at(-1)).includes('Check the earlier tool result')
      )
        finish(response, 'Continue independent analysis')
      else
        finish(
          response,
          '',
          body.tools!.find((tool) => tool.function.name.endsWith(`__${toolName}`))!.function.name,
          argumentsForTool
        )
    })
    const a = await fixture(model.endpoint, undefined, true, 262144)
    const owner = { projectId: 'project', sessionId: 'app-session' }
    const sessionRequest: acp.NewSessionRequest = {
      cwd: a.directory,
      mcpServers: [mcp],
      _meta: { [HARNESS_OWNER]: owner }
    }
    const { sessionId } = await a.connection.agent.request(
      acp.methods.agent.session.new,
      sessionRequest
    )
    await expect(prompt(a.connection, sessionId)).rejects.toThrow()
    const store = createJournalAgentStore({ directory: join(a.directory, 'checkpoints') })
    expect((await store.load(sessionId))?.pending[0].status).toBe('unknown')
    expect(executions).toBe(1)
    await a.connection.agent.request(acp.methods.agent.session.close, { sessionId })
    host.unregister('old-route')
    route = 'new-route'
    register(route)
    const b = await fixture(model.endpoint, a.directory, true, 262144)
    const targetId =
      evidence === 'replacement'
        ? (await b.connection.agent.request(acp.methods.agent.session.new, sessionRequest))
            .sessionId
        : sessionId
    if (evidence !== 'replacement')
      await b.connection.agent.request(acp.methods.agent.session.resume, {
        ...sessionRequest,
        sessionId
      })
    if (evidence === 'unverified') host.registerReceiptScope(route, 'other-session', kind)
    expect(
      (
        await prompt(
          b.connection,
          targetId,
          evidence === 'replacement'
            ? 'Check the earlier tool result'
            : 'Continue the interrupted task'
        )
      ).stopReason
    ).toBe('end_turn')
    expect(executions).toBe(1)
    expect(model.requests).toHaveLength(evidence === 'replacement' ? 3 : 2)
    const checkpoint = await store.load(targetId)
    expect(checkpoint?.pending).toEqual([])
    if (evidence === 'unverified') {
      expect(checkpoint?.deferred?.[0].status).toBe('unknown')
      expect(JSON.stringify(model.requests[1].messages)).toContain('unverified')
      expect(JSON.stringify(model.requests[1].messages)).not.toContain('RECOVERED_EFFECT')
    } else {
      if (evidence === 'verified') expect(checkpoint?.deferred).toBeUndefined()
      else expect(checkpoint?.deferred?.[0].status).toBe('unknown')
      expect(JSON.stringify(model.requests.at(-1)?.messages)).toContain('RECOVERED_EFFECT')
    }
    host.registerReceiptScope(route, 'app-session', kind)
    if (evidence === 'unverified') {
      expect(
        (await prompt(b.connection, targetId, 'Check the earlier tool result')).stopReason
      ).toBe('end_turn')
      expect(JSON.stringify(model.requests.at(-1)?.messages)).toContain('RECOVERED_EFFECT')
      expect(executions).toBe(1)
    }
    const client = new Client({ name: 'receipt-check', version: '1' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(host.urlFor(kind, route)), {
        requestInit: { headers: { authorization: `Bearer ${connection.token}` } }
      })
    )
    try {
      const query = {
        invocationId: 'duplicate-check',
        name: toolName,
        arguments: argumentsForTool
      }
      await client.callTool({
        name: query.name,
        arguments: query.arguments,
        _meta: { [HARNESS_INVOCATION]: query.invocationId }
      })
      await expect(
        client.callTool({
          name: query.name,
          arguments: query.arguments,
          _meta: { [HARNESS_INVOCATION]: query.invocationId }
        })
      ).rejects.toThrow()
      expect(executions).toBe(2)
      expect(
        (
          await client.request(
            { method: HARNESS_RECEIPT_METHOD, params: query },
            receiptResponseSchema
          )
        ).status
      ).toBe('completed')
      host.registerReceiptScope(route, 'other-session', kind)
      expect(
        (
          await client.request(
            { method: HARNESS_RECEIPT_METHOD, params: query },
            receiptResponseSchema
          )
        ).status
      ).toBe('unknown')
      host.unregister(route)
      await expect(
        client.request({ method: HARNESS_RECEIPT_METHOD, params: query }, receiptResponseSchema)
      ).rejects.toThrow()
    } finally {
      await client.close()
    }
  }
)

it.each([false, true])('retains storage ownership across resume, legacy=%s', async (legacy) => {
  const model = await modelServer()
  const a = await fixture(model.endpoint)
  const owner = { projectId: 'project', sessionId: 'application-session' }
  const { sessionId } = await a.connection.agent.request(acp.methods.agent.session.new, {
    cwd: a.directory,
    mcpServers: [],
    ...(!legacy ? { _meta: { [HARNESS_OWNER]: owner } } : {})
  })
  await prompt(a.connection, sessionId)
  await a.connection.agent.request(acp.methods.agent.session.close, { sessionId })
  const b = await fixture(model.endpoint, a.directory)
  const resume = (identity: typeof owner): Promise<acp.ResumeSessionResponse> =>
    b.connection.agent.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: a.directory,
      mcpServers: [],
      _meta: { [HARNESS_OWNER]: identity }
    })
  if (!legacy) await expect(resume({ ...owner, projectId: 'other' })).rejects.toThrow()
  await resume(owner)
  expect(JSON.parse(await readFile(join(a.directory, `${sessionId}.json`), 'utf8')).owner).toEqual(
    owner
  )
  await b.connection.agent.request(acp.methods.agent.session.close, { sessionId })
  await expect(resume({ ...owner, sessionId: 'other' })).rejects.toThrow()
  expect(model.requests).toHaveLength(1)
})

it.each(['messages', 'responses'] as const)(
  'runs native %s image/tool/permission and stable session headers through ACP',
  async (protocol) => {
    const managed = await mcpServer(false, undefined, true)
    const received: Record<string, unknown>[] = []
    const headers: string[] = []
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>
      received.push(body)
      headers.push(String(request.headers['x-opencode-session']))
      expect(request.headers['user-agent']).toBe('open-science-agent/0.1.0')
      expect(request.headers[protocol === 'messages' ? 'x-api-key' : 'authorization']).toBe(
        protocol === 'messages' ? 'local-test-token' : 'Bearer local-test-token'
      )
      const tool = (body.tools as { name: string }[])[0].name
      const first = received.length === 1
      const events =
        protocol === 'messages'
          ? [
              ...(first
                ? [
                    {
                      type: 'content_block_start',
                      content_block: { type: 'tool_use', id: 'native_call', name: tool, input: {} }
                    },
                    {
                      type: 'content_block_delta',
                      delta: { type: 'input_json_delta', partial_json: '{"value":1}' }
                    },
                    { type: 'content_block_stop' }
                  ]
                : [
                    {
                      type: 'content_block_delta',
                      delta: { type: 'text_delta', text: 'native done' }
                    }
                  ]),
              {
                type: 'message_delta',
                delta: { stop_reason: first ? 'tool_use' : 'end_turn' },
                usage: { output_tokens: 3 }
              },
              { type: 'message_stop' }
            ]
          : [
              ...(first
                ? [
                    {
                      type: 'response.output_item.done',
                      item: {
                        type: 'function_call',
                        call_id: 'native_call',
                        name: tool,
                        arguments: '{"value":1}'
                      }
                    }
                  ]
                : [{ type: 'response.output_text.delta', delta: 'native done' }]),
              {
                type: 'response.completed',
                response: { usage: { input_tokens: 5, output_tokens: 3 } }
              }
            ]
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    cleanup.push(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const f = await fixture(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/${protocol}`
    )
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [managed.config]
    })
    const result = await f.connection.agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [
        { type: 'text', text: 'inspect' },
        { type: 'image', mimeType: 'image/png', data: 'AA==' }
      ]
    })
    expect(result.stopReason).toBe('end_turn')
    expect(managed.calls).toEqual(['append'])
    expect(f.approvals).toHaveLength(1)
    expect(headers).toEqual([sessionId, sessionId])
    expect(received).toHaveLength(2)
    if (protocol === 'messages') expect(received[0].max_tokens).toBe(16_384)
    else expect(received[0]).not.toHaveProperty('max_output_tokens')
    const image =
      protocol === 'messages'
        ? { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }
        : { type: 'input_image', image_url: 'data:image/png;base64,AA==' }
    const history = received[1][protocol === 'messages' ? 'messages' : 'input'] as Record<
      string,
      unknown
    >[]
    expect(JSON.stringify(history[0])).toContain(JSON.stringify(image))
    expect(history.at(-1)).toMatchObject(
      protocol === 'messages'
        ? {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'native_call',
                content: [image],
                cache_control: { type: 'ephemeral' }
              }
            ]
          }
        : { type: 'function_call_output', call_id: 'native_call', output: [image] }
    )
  }
)

it('carries native PDF, audio and explicitly supported video across the ACP host boundary', async () => {
  const model = await modelServer()
  const f = await fixture(model.endpoint, undefined, true, 32768, { video: true })
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  await f.connection.agent.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [
      { type: 'text', text: 'Inspect these inputs' },
      { type: 'audio', mimeType: 'audio/wav', data: 'AA==' },
      {
        type: 'resource',
        resource: { uri: 'memory:document', mimeType: 'application/pdf', blob: 'AA==' }
      },
      { type: 'resource', resource: { uri: 'memory:clip', mimeType: 'video/mp4', blob: 'AA==' } }
    ]
  })
  expect(model.requests).toHaveLength(1)
  expect(model.requests[0].messages.at(-1)?.content).toEqual([
    { type: 'text', text: 'Inspect these inputs' },
    { type: 'input_audio', input_audio: { data: 'AA==', format: 'wav' } },
    {
      type: 'file',
      file: { file_data: 'data:application/pdf;base64,AA==', filename: 'document.pdf' }
    },
    { type: 'video_url', video_url: { url: 'data:video/mp4;base64,AA==' } }
  ])
})

it('accepts ACP resource links as model-visible references without resolving them', async () => {
  const model = await modelServer()
  const f = await fixture(model.endpoint)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  await f.connection.agent.request(acp.methods.agent.session.prompt, {
    sessionId,
    prompt: [
      { type: 'text', text: 'Inspect these references' },
      {
        type: 'resource_link',
        uri: 'file:///private/evidence/report.csv',
        name: 'report.csv',
        title: 'Report',
        mimeType: 'text/csv',
        size: 42
      },
      { type: 'resource_link', uri: 'file:///private/evidence/notes.txt', name: '' },
      { type: 'resource_link', uri: 'https://example.test/reference.pdf', name: '' }
    ]
  })
  expect(model.requests[0].messages.at(-1)?.content).toBe(
    'Inspect these references\n[@report.csv](file:///private/evidence/report.csv)\n' +
      '[@notes.txt](file:///private/evidence/notes.txt)\nhttps://example.test/reference.pdf'
  )
})

it('rejects model-disabled media before provider I/O and allows a subsequent text turn', async () => {
  const model = await modelServer()
  const f = await fixture(model.endpoint, undefined, true, 32768, { audio: false })
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  await expect(
    f.connection.agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: 'audio', mimeType: 'audio/wav', data: 'AA==' }]
    })
  ).rejects.toThrow()
  expect(model.requests).toHaveLength(0)
  await prompt(f.connection, sessionId)
  expect(model.requests).toHaveLength(1)
})

it.each([
  ['response.failed', 'usage_limit_reached', 'configuration/billing'],
  ['error', 'subscription_sharing_usage_limit_exceeded', 'configuration/billing'],
  ['error', 'rate_limit_exceeded', 'service/rate-limited'],
  ['response.failed', 'model_unavailable', 'configuration/model-unavailable'],
  ['error', 'authentication_error', 'configuration/auth-failed']
] as const)(
  'classifies Responses %s/%s without leaking prose or executing partial tools',
  async (type, code, reason) => {
    const managed = await mcpServer()
    const model = await modelServer((body, response) => {
      const tool = (body.tools as unknown as { name: string }[])[0].name
      const error = { code, message: 'private account and token must not escape' }
      response.end(
        [
          {
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              call_id: 'partial',
              name: tool,
              arguments: '{"value":1}'
            }
          },
          type === 'response.failed' ? { type, response: { error } } : { type, ...error }
        ]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join('')
      )
    })
    const f = await fixture(model.endpoint.replace('/chat/completions', '/responses'))
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [managed.config]
    })
    const failure = await prompt(f.connection, sessionId).then(
      () => {
        throw new Error('expected model failure')
      },
      (error: unknown) => error
    )
    expect(failure).toMatchObject({ data: { errorName: 'APIError' } })
    expect(classifyFailure(collectPromptFailureFacts(failure)).reason).toBe(reason)
    expect(JSON.stringify(failure)).not.toContain('private account')
    expect((failure as Error).message).not.toContain('private account')
    expect(managed.calls).toEqual([])
    expect(f.approvals).toEqual([])
  }
)

it('classifies HTTP quota rejection as billing while retaining bounded diagnostics', async () => {
  const server = createServer(async (request, response) => {
    request.resume()
    await once(request, 'end')
    response.writeHead(429, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        error: { code: 'insufficient_quota', message: 'private account and token must not escape' }
      })
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const f = await fixture(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: []
  })
  const failure = await prompt(f.connection, sessionId).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(Error)
  expect(failure).toHaveProperty('data.errorName', 'APIError')
  expect(classifyFailure(collectPromptFailureFacts(failure)).reason).toBe('configuration/billing')
  expect(JSON.stringify(failure)).not.toContain('private account')
})

it('injects Schedule identity outside model arguments and fences a cancelled permission wait', async () => {
  const create = vi.fn(async (request: ScheduleCreateRequest) => ({
    id: 'job',
    revision: 1,
    draft: request.draft
  }))
  const schedules = new ScheduleMcp({ create } as unknown as ScheduleManagement)
  const host = new AgentMcpHttpHost()
  const { token } = await host.ensureStarted()
  cleanup.push(() => host.close())
  const url = host.registerSchedule('route', (owns) => schedules.server('p', owns, true))
  const target = { projectId: 'p', sessionId: 's', agentFrameId: 'f', messageBranchId: 'b' }
  const first = schedules.open({ target, promptMessageId: 'first', isCurrent: () => true })
  const permission = Promise.withResolvers<boolean>()
  let approved = false
  const model = await modelServer((body, response) => {
    expect(JSON.stringify(body.messages)).not.toContain('schedule-turn-')
    const tool = body.tools!.find((t) => t.function.name.endsWith('__create_schedule'))!
    expect(JSON.stringify(tool)).not.toContain('"turnRef"')
    expect(JSON.stringify(tool)).not.toContain('"requestId"')
    if (body.messages.at(-1)?.role === 'user')
      finish(response, '', tool.function.name, {
        name: 'Review',
        message: 'Review progress',
        rule: { kind: 'once', at: Date.now() + 60000 }
      })
    else finish(response, 'done')
  })
  const f = await fixture(model.endpoint, undefined, () =>
    approved ? Promise.resolve(true) : permission.promise
  )
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: [
      {
        type: 'http',
        name: 'open-science-schedule',
        url,
        headers: [{ name: 'authorization', value: `Bearer ${token}` }]
      }
    ]
  })
  const run = (ref?: string): Promise<acp.PromptResponse> =>
    f.connection.agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: [
        {
          type: 'text',
          text: 'Create the task',
          ...(ref ? { _meta: { [SCHEDULE_TURN_META]: ref } } : {})
        }
      ]
    })
  const pending = run(first.ref)
  await vi.waitFor(() => expect(f.approvals).toHaveLength(1))
  expect(f.approvals[0].toolCall.rawInput).toMatchObject({
    name: 'Review',
    message: 'Review progress'
  })
  expect(f.approvals[0].toolCall.rawInput).not.toHaveProperty('turnRef')
  await f.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId })
  first.close()
  permission.resolve(true)
  expect((await pending).stopReason).toBe('cancelled')
  expect(create).not.toHaveBeenCalled()
  approved = true
  const second = schedules.open({ target, promptMessageId: 'second', isCurrent: () => true })
  expect((await run(second.ref)).stopReason).toBe('end_turn')
  expect(create).toHaveBeenCalledTimes(1)
  expect(create.mock.calls[0][0]).toMatchObject({
    target,
    requestId: expect.stringMatching(/^host-[a-f0-9]{64}$/),
    draft: { action: { kind: 'send_session_message', message: 'Review progress' } }
  })
  expect((await run(first.ref)).stopReason).toBe('end_turn')
  expect(create).toHaveBeenCalledTimes(1)
  const approvals = f.approvals.length
  expect((await run()).stopReason).toBe('end_turn')
  expect(f.approvals).toHaveLength(approvals)
  expect(create).toHaveBeenCalledTimes(1)
})

for (const protocol of ['chat-completions', 'responses', 'messages'] as const) {
  it.each([
    [400, 'invalid_request_error', 'Maximum call stack size exceeded', 'service/provider-error'],
    [400, 'model_unavailable', 'Model is unavailable', 'configuration/model-unavailable'],
    [401, 'authentication_error', 'Invalid API key', 'configuration/auth-failed'],
    [403, 'permission_denied', 'Access denied', 'configuration/access-denied'],
    [504, 'request_timeout', 'Waited for model response', 'service/timeout'],
    [400, 'content_filtered', 'Prompt blocked by policy', 'input/content-filtered'],
    [429, 'rate_limit_exceeded', 'Too many requests', 'service/rate-limited'],
    [503, 'server_error', 'Model service unavailable', 'service/unavailable']
  ] as const)(
    `${protocol} transports HTTP %i through ACP and the persisted failure`,
    async (status, code, message, reason) => {
      const server = createServer(async (request, response) => {
        request.resume()
        await once(request, 'end')
        response.writeHead(status, {
          'content-type': 'application/json',
          'x-request-id': 'provider-request-123'
        })
        response.end(
          JSON.stringify({
            error: { code, message: message + '. PRIVATE_REQUEST_DATA' },
            credentials: 'PRIVATE_REQUEST_DATA'
          })
        )
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      cleanup.push(async () => {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      })
      const path = protocol === 'chat-completions' ? 'chat/completions' : protocol
      const f = await fixture(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/${path}`
      )
      const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
        cwd: f.directory,
        mcpServers: []
      })
      const failure = await prompt(f.connection, sessionId).catch((error: unknown) => error)
      expect(failure).toMatchObject({
        data: {
          errorKind: 'provider-error',
          protocol,
          model: 'test',
          status,
          code: code === 'model_unavailable' ? 'model_not_found' : code,
          requestId: 'provider-request-123',
          phase: 'response'
        }
      })
      const classified = classifyFailure(
        collectPromptFailureFacts(failure, { providerName: 'Fixture Provider' })
      )
      expect(classified).toMatchObject({
        reason,
        diagnostics: {
          protocol,
          model: 'test',
          provider: 'Fixture Provider',
          status,
          requestId: 'provider-request-123'
        }
      })
      expect(readPersistedFailure({ failure: JSON.parse(JSON.stringify(classified)) })).toEqual(
        classified
      )
      expect(JSON.stringify(failure)).not.toMatch(/PRIVATE_REQUEST_DATA|local-test-token/)
      if (status === 401 || status === 429 || code === 'invalid_request_error') {
        expect(classified.diagnostics).toHaveProperty('providerExcerpt', message)
      } else {
        expect(JSON.stringify(failure)).not.toContain(message)
      }
      expect(classified.responseMessage).toBeUndefined()
      expect(classified.diagnostics.raw).toBeUndefined()
      const checkpoint = await createJournalAgentStore({
        directory: join(f.directory, 'checkpoints')
      }).load(sessionId)
      expect(checkpoint?.requests.at(-1)?.status).toBe('failed')
    }
  )

  it.each([
    [400, 'text/plain', 'Model is unavailable', 'configuration/model-unavailable', 'response'],
    [
      404,
      'application/json',
      '{"error":{"code":"endpoint_not_found"}}',
      'configuration/endpoint-invalid',
      'response'
    ],
    [
      503,
      'text/html',
      '<!doctype html><html><body>PRIVATE_GATEWAY_PAGE</body></html>',
      'service/unavailable',
      'response'
    ],
    [
      200,
      'application/json',
      '{"error":{"code":"model_unavailable","message":"Model is unavailable"}}',
      'configuration/model-unavailable',
      'response'
    ],
    [
      200,
      'text/event-stream',
      'data: {"type":"error","error":{"type":"invalid_request_error","message":"Unsupported parameter: temperature. PRIVATE_REQUEST_DATA"}}\n\n',
      'configuration/request-invalid',
      'provider'
    ],
    [200, 'text/event-stream', 'data: invalid-json\n\n', 'service/response-invalid', 'event-json'],
    [
      200,
      'text/event-stream',
      'data: {"type":"error","error":{"code":"new_provider_failure","message":"Request rejected"}}\n\n',
      'service/provider-error',
      'provider'
    ]
  ] as const)(
    `${protocol} handles HTTP %i/%s without falling back to internal`,
    async (status, contentType, body, reason, phase) => {
      const server = createServer((request, response) => {
        request.resume()
        response.writeHead(status, { 'content-type': contentType, 'x-request-id': 'sse-request' })
        response.end(body)
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      cleanup.push(async () => {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      })
      const path = protocol === 'chat-completions' ? 'chat/completions' : protocol
      const f = await fixture(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/${path}`
      )
      const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
        cwd: f.directory,
        mcpServers: []
      })
      const failure = await prompt(f.connection, sessionId).catch((error: unknown) => error)
      const classified = classifyFailure(collectPromptFailureFacts(failure))
      expect(classified).toMatchObject({
        reason,
        diagnostics: {
          protocol,
          phase,
          requestId: 'sse-request',
          ...(phase === 'response' ? { status } : {})
        }
      })
      if (body.includes('Unsupported parameter')) {
        expect(classified.diagnostics).toHaveProperty(
          'providerExcerpt',
          'Unsupported parameter: temperature'
        )
        expect(readPersistedFailure({ failure: JSON.parse(JSON.stringify(classified)) })).toEqual(
          classified
        )
      }
      expect(JSON.stringify([failure, classified])).not.toMatch(
        /PRIVATE_GATEWAY_PAGE|PRIVATE_REQUEST_DATA/
      )
    }
  )
}

it.each([401, 403, 404, 413])(
  'restores upstream HTTP %i through the actual forwarding bridge',
  async (status) => {
    const server = createServer((request, response) => {
      request.resume()
      response.writeHead(status, {
        'content-type': 'application/json',
        'request-id': 'bridge-request-123'
      })
      response.end(
        JSON.stringify({
          error: { message: status === 404 ? 'Model test does not exist' : 'Request rejected' }
        })
      )
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    cleanup.push(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })
    const bridge = new ProtocolForwardingBridge(
      [
        {
          id: 'fixture',
          wire: 'chat-completions',
          endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`,
          model: 'test',
          key: 'UPSTREAM_SECRET'
        }
      ],
      'fixture'
    )
    const connection = await bridge.start()
    cleanup.push(() => bridge.close())
    const f = await fixture(
      `${connection.baseUrl}/v1/chat/completions`,
      undefined,
      true,
      32768,
      undefined,
      connection.token
    )
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: []
    })
    const failure = await prompt(f.connection, sessionId).catch((error: unknown) => error)
    expect(failure).toMatchObject({ data: { status, requestId: 'bridge-request-123' } })
    expect(JSON.stringify(failure)).not.toContain('UPSTREAM_SECRET')
  }
)

it('publishes authoritative cancellation for an in-flight Web invocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'web-cancel-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const host = new AgentMcpHttpHost({ receiptDirectory: join(root, 'receipts') })
  cleanup.push(() => host.close())
  const started = Promise.withResolvers<void>()
  const aborted = Promise.withResolvers<void>()
  const web = new WebService({
    store: new WebSnapshotStore(join(root, 'web')),
    transport: async (_url, signal) => {
      started.resolve()
      return new Promise((_resolve, reject) =>
        signal.addEventListener(
          'abort',
          () => {
            aborted.resolve()
            reject(signal.reason)
          },
          { once: true }
        )
      )
    }
  })
  const { token } = await host.ensureStarted()
  host.registerWeb('route', { fetchPage: (input, context) => web.fetch('session', input, context) })
  host.registerReceiptScope('route', 'session', 'web')
  const model = await modelServer((body, response) =>
    finish(
      response,
      '',
      body.tools!.find((tool) => tool.function.name.endsWith('__web_fetch'))!.function.name,
      { url: 'https://example.org/' }
    )
  )
  const f = await fixture(model.endpoint)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: [
      {
        type: 'http',
        name: 'open-science-web',
        url: host.urlFor('web', 'route'),
        headers: [{ name: 'authorization', value: `Bearer ${token}` }]
      }
    ]
  })
  const running = prompt(f.connection, sessionId)
  await started.promise
  await f.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId })
  expect((await running).stopReason).toBe('cancelled')
  await aborted.promise
  expect(
    f.updates.filter(({ update }) => update.sessionUpdate === 'tool_call_update')
  ).toContainEqual(
    expect.objectContaining({
      update: expect.objectContaining({
        _meta: expect.objectContaining({ 'open-science/web-cancelled': true }),
        status: 'failed'
      })
    })
  )
})

it('retains canonical Web identity on progress and terminal ACP updates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'web-update-identity-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const host = new AgentMcpHttpHost({ receiptDirectory: join(root, 'receipts') })
  cleanup.push(() => host.close())
  const service = new WebService({ store: new WebSnapshotStore(join(root, 'evidence')) })
  const { token } = await host.ensureStarted()
  host.registerWeb('route', {
    fetchPage: (input, context) => service.fetch('session', input, context)
  })
  host.registerReceiptScope('route', 'session', 'web')
  const model = await modelServer((body, response) => {
    if (body.messages.some((message) => message.role === 'tool')) finish(response, 'Failed safely')
    else
      finish(
        response,
        '',
        body.tools!.find((tool) => tool.function.name.endsWith('__web_fetch'))!.function.name,
        { url: 'http://127.0.0.1/private' }
      )
  })
  const f = await fixture(model.endpoint)
  const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
    cwd: f.directory,
    mcpServers: [
      {
        type: 'http',
        name: 'open-science-web',
        url: host.urlFor('web', 'route'),
        headers: [{ name: 'authorization', value: `Bearer ${token}` }]
      }
    ]
  })
  expect((await prompt(f.connection, sessionId)).stopReason).toBe('end_turn')
  const updates = f.updates
    .map(({ update }) => update)
    .filter((update) => update.sessionUpdate === 'tool_call_update')
  expect(updates).toContainEqual(expect.objectContaining({ status: 'in_progress' }))
  expect(updates).toContainEqual(expect.objectContaining({ status: 'failed' }))
  for (const update of updates)
    expect(update._meta?.toolName).toBe('mcp__open_science_web__web_fetch')
})

it.each(['chat-completions', 'messages', 'responses'] as const)(
  'searches, fetches evidence, and cites the source through the %s harness',
  async (protocol) => {
    const root = await mkdtemp(join(tmpdir(), 'web-harness-evidence-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const host = new AgentMcpHttpHost({ receiptDirectory: join(root, 'receipts') })
    cleanup.push(() => host.close())
    const url = 'https://example.org/paper'
    const text = 'The public dataset contains 42 observations.'
    const citation = `The dataset contains 42 observations [Dataset](${url}).`
    const search = vi.fn(async () => ({
      sources: [
        {
          source_id: 'paper',
          url,
          title: 'Dataset',
          snippet: 'Search excerpt',
          evidence_kind: 'search_snippet' as const
        }
      ]
    }))
    const fetch = vi.fn(async () => ({
      finalUrl: url,
      contentType: 'text/plain',
      body: Buffer.from(text)
    }))
    const snapshots = new WebSnapshotStore(join(root, 'snapshots'))
    const store = new WebInvocationStore(join(root, 'invocations'))
    const searchService = new SearchService({ provider: { search } })
    const web = new WebService({ store: snapshots, transport: fetch })
    const binding = { projectId: 'project', sessionId: 'session' }
    const scope = {
      ...binding,
      branchId: 'branch',
      agentFrameId: 'frame',
      promptMessageId: 'prompt',
      runtimeSegmentId: 'segment'
    }
    const owner = new WebInvocationOwner({
      store,
      scope: async () => scope,
      execute: (_scope, operation, input, context) =>
        operation === 'search'
          ? searchService.search(binding.sessionId, input, context)
          : web.fetch(scope.branchId, input, context),
      publishSnapshot: (record, id, authorize) => snapshots.commit(record.branchId, id, authorize)
    })
    host.registerWeb('route', {
      search: (input, context) => owner.execute(binding, 'search', input, context),
      fetchPage: (input, context) => owner.execute(binding, 'fetch', input, context),
      receiptSignal: (id) => owner.receiptSignal(binding, id),
      receiptCommitted: (result) => owner.receiptCommitted(binding, result),
      reconcileResult: (query) => owner.reconcileResult(binding, query)
    })
    host.registerReceiptScope('route', binding.sessionId, 'web')

    const steps = [
      { suffix: '__web_search', args: { query: 'public dataset', max_results: 1 } },
      { suffix: '__web_fetch', args: { url } }
    ]
    const modelHistory: unknown[] = []
    const model = await modelServer((body, response) => {
      const request = body as unknown as {
        messages?: unknown[]
        input?: unknown[]
        tools: { name?: string; function?: { name: string } }[]
      }
      modelHistory.push((request.messages ?? request.input)?.at(-1))
      const step = steps[modelHistory.length - 1]
      const tool = step
        ? request.tools
            .map(({ name, function: fn }) => name ?? fn?.name)
            .find((name) => name?.endsWith(step.suffix))!
        : undefined
      const id = `web-call-${modelHistory.length}`
      if (protocol === 'chat-completions') {
        finish(response, citation, tool, step?.args, id)
        return
      }
      const args = JSON.stringify(step?.args)
      const events =
        protocol === 'messages'
          ? [
              ...(tool
                ? [
                    {
                      type: 'content_block_start',
                      content_block: { type: 'tool_use', id, name: tool, input: {} }
                    },
                    {
                      type: 'content_block_delta',
                      delta: { type: 'input_json_delta', partial_json: args }
                    },
                    { type: 'content_block_stop' }
                  ]
                : [
                    {
                      type: 'content_block_delta',
                      delta: { type: 'text_delta', text: citation }
                    }
                  ]),
              { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn' } },
              { type: 'message_stop' }
            ]
          : [
              tool
                ? {
                    type: 'response.output_item.done',
                    item: { type: 'function_call', call_id: id, name: tool, arguments: args }
                  }
                : { type: 'response.output_text.delta', delta: citation },
              { type: 'response.completed', response: {} }
            ]
      response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
    })
    const endpoint =
      protocol === 'chat-completions'
        ? model.endpoint
        : model.endpoint.replace('/chat/completions', `/${protocol}`)
    const f = await fixture(endpoint)
    const { token } = await host.ensureStarted()
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [
        {
          type: 'http',
          name: 'open-science-web',
          url: host.urlFor('web', 'route'),
          headers: [{ name: 'authorization', value: `Bearer ${token}` }]
        }
      ]
    })
    expect(
      (await prompt(f.connection, sessionId, 'Find the dataset and cite it.')).stopReason
    ).toBe('end_turn')
    expect(modelHistory).toHaveLength(3)
    expect(JSON.stringify(modelHistory[1])).toContain(url)
    expect(JSON.stringify(modelHistory[2])).toContain(text)
    expect(search).toHaveBeenCalledExactlyOnceWith(steps[0].args, expect.any(AbortSignal))
    expect(fetch).toHaveBeenCalledExactlyOnceWith(url, expect.any(AbortSignal))
    const updates = f.updates.map(({ update }) => update)
    const completed = updates.filter(
      (update) => update.sessionUpdate === 'tool_call_update' && update.status === 'completed'
    )
    expect(completed.map((update) => update._meta?.toolName)).toEqual([
      'mcp__open_science_web__web_search',
      'mcp__open_science_web__web_fetch'
    ])
    for (const update of completed) {
      if (update.sessionUpdate !== 'tool_call_update') throw new Error('Expected a tool update')
      const record = await store.read(binding, update.toolCallId)
      expect(record.status).toBe('completed')
      if (record.operation === 'search')
        expect(record.searchAttempts).toMatchObject([{ status: 'ok', provider: { id: 'exa' } }])
      else
        expect(
          (await snapshots.readCommitted(scope.branchId, record.result!.document!.snapshot_id)).text
        ).toBe(text)
    }
    expect(updates).toContainEqual(
      expect.objectContaining({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: citation }
      })
    )
  }
)

it.each(['own', 'unrelated'] as const)(
  'keeps indexed uncertainty safe when an %s context binding is corrupted',
  async (which) => {
    const model = await modelServer()
    const f = await fixture(model.endpoint)
    const identity = { projectId: 'project', sessionId: 'app-session' }
    const created = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [],
      _meta: { [HARNESS_OWNER]: identity }
    })
    await f.connection.agent.request(acp.methods.agent.session.close, {
      sessionId: created.sessionId
    })
    const corruptedId = which === 'own' ? created.sessionId : '00000000-0000-0000-0000-000000000000'
    await writeFile(join(f.directory, `${corruptedId}.json`), '{damaged')
    const opening = f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: [],
      _meta: { [HARNESS_OWNER]: identity }
    })
    if (which === 'own') await expect(opening).rejects.toThrow()
    else expect((await opening).sessionId).toBeTruthy()
    expect(model.requests).toHaveLength(0)
  }
)

it.each(['chat-completions', 'responses', 'messages'] as const)(
  '%s preserves live partial prose when a later provider event fails without replaying diagnostics',
  async (protocol) => {
    let providerResponse: ServerResponse | undefined
    const partial = 'The model made partial progress.'
    const diagnostic = 'PRIVATE_RUNTIME_DIAGNOSTIC'
    const model = await modelServer((_body, response) => {
      providerResponse = response
      const event =
        protocol === 'chat-completions'
          ? { choices: [{ index: 0, delta: { content: partial }, finish_reason: null }] }
          : protocol === 'responses'
            ? { type: 'response.output_text.delta', delta: partial }
            : { type: 'content_block_delta', delta: { type: 'text_delta', text: partial } }
      response.write(`data: ${JSON.stringify(event)}\n\n`)
    })
    const endpoint =
      protocol === 'chat-completions'
        ? model.endpoint
        : model.endpoint.replace('/chat/completions', `/${protocol}`)
    const f = await fixture(endpoint)
    const { sessionId } = await f.connection.agent.request(acp.methods.agent.session.new, {
      cwd: f.directory,
      mcpServers: []
    })
    const prose = (): string =>
      f.updates
        .flatMap(({ update }) =>
          update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
            ? [update.content.text]
            : []
        )
        .join('')
    const pending = prompt(f.connection, sessionId).catch((error: unknown) => error)
    // Observe the real ACP notification while the provider connection is still open.
    await vi.waitFor(() => expect(prose()).toBe(partial))
    const error = { code: 'server_error', type: 'server_error', message: diagnostic }
    providerResponse!.end(
      `data: ${JSON.stringify(protocol === 'chat-completions' ? { error } : { type: 'error', error })}\n\n`
    )
    const failure = await pending
    expect(failure).toMatchObject({ data: { errorKind: 'provider-error', protocol } })
    expect(prose()).toBe(partial)
    expect(JSON.stringify(f.updates)).not.toContain(diagnostic)
    const checkpoint = await createJournalAgentStore({
      directory: join(f.directory, 'checkpoints')
    }).load(sessionId)
    expect(checkpoint?.requests.at(-1)?.status).toBe('failed')
    // Failed partial output remains a desktop display concern, not committed model context.
    expect(checkpoint?.messages.filter((message) => message.role === 'assistant')).toEqual([])
    await f.connection.agent.request(acp.methods.agent.session.close, { sessionId })
    const resumed = await fixture(endpoint, f.directory)
    await resumed.connection.agent.request(acp.methods.agent.session.resume, {
      sessionId,
      cwd: f.directory,
      mcpServers: []
    })
    expect(JSON.stringify(resumed.updates)).not.toContain(diagnostic)
    expect(
      resumed.updates.filter(({ update }) => update.sessionUpdate === 'agent_message_chunk')
    ).toEqual([])
  }
)
