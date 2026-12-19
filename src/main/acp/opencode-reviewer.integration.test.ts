import { execFileSync, spawn } from 'node:child_process'
import { stageOpenCodePlugins } from '../../../test/opencode-plugins'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { PersistedChatSession } from '../../shared/session-persistence'
import { createOpencodeFramework } from '../agent-framework/opencode'
import { createProjectDbClient, migrateApplicationDatabase } from '../projects/prisma-client'
import { runReview } from '../reviewer/orchestrator'
import { ReviewRepository } from '../reviewer/repository'
import { parseVersion } from '../settings/opencode-detect'
import { AcpRuntime } from './runtime'
import { composeAcpRuntimeBaseOwners } from './runtime-base-composition'
import type { AcpRuntimeOptions } from './runtime-contract'
import { composeAcpRuntimeSessionOwners } from './runtime-session-composition'

const reviewerTools = [
  'open-science-reviewer_query_execution_log',
  'open-science-reviewer_read_artifact',
  'open-science-reviewer_read_turn',
  'open-science-reviewer_submit_findings'
]
const initialInstruction =
  'Read the audited turn, apply the review rubric, and submit your checks through submit_findings.'
const recoveryMarker = 'The previous turn ended without an accepted review submission.'

type ModelRequest = {
  model: string
  tools?: Array<{
    function: { name: string; parameters?: unknown }
  }>
  messages: Array<{ role: string; content: unknown }>
}

const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return (server.address() as AddressInfo).port
}

const close = (server: Server): Promise<void> =>
  new Promise((resolve) => server.close(() => resolve()))

const startModel = async (
  initialFinish: 'stop' | 'length'
): Promise<{
  baseUrl: string
  requests: ModelRequest[]
  close: () => Promise<void>
}> => {
  const requests: ModelRequest[] = []
  const server = createServer(async (request, response) => {
    if (!request.url?.endsWith('/chat/completions')) {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString()) as ModelRequest
    requests.push(body)

    const lastUser = JSON.stringify(body.messages.findLast(({ role }) => role === 'user') ?? '')
    const results = body.messages.filter(({ role }) => role === 'tool')
    let tool: { name: string; args: object } | undefined
    if (
      body.tools?.some(
        ({ function: definition }) => definition.name === 'open-science-reviewer_read_turn'
      ) &&
      (lastUser.includes(initialInstruction) || lastUser.includes(recoveryMarker))
    ) {
      if (lastUser.includes(recoveryMarker)) {
        if (!JSON.stringify(results).includes('Review checks accepted.')) {
          tool = { name: 'open-science-reviewer_submit_findings', args: { checks: [] } }
        }
      } else if (results.length === 0) {
        tool = { name: 'open-science-reviewer_read_turn', args: {} }
      } else if (results.length === 1) {
        tool = {
          name: 'open-science-reviewer_submit_findings',
          args: {
            checks: [
              {
                status: 'fail',
                claim: 'Fixture check with a stale locator.',
                evidence: 'The returned turn does not contain this hash.',
                locator: { blockRef: { blockIndex: 1 }, contentHash: 'untrusted-fixture-hash' }
              }
            ]
          }
        }
      }
    }

    const delta = tool
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_${requests.length}`,
              type: 'function',
              function: { name: tool.name, arguments: JSON.stringify(tool.args) }
            }
          ]
        }
      : { role: 'assistant', content: 'done' }
    const event = (value: object, reason: string | null): string =>
      `data: ${JSON.stringify({
        id: 'reviewer-test',
        object: 'chat.completion.chunk',
        created: 1,
        model: body.model,
        choices: [{ index: 0, delta: value, finish_reason: reason }]
      })}\n\n`
    const finishReason = tool
      ? 'tool_calls'
      : lastUser.includes(recoveryMarker)
        ? 'stop'
        : initialFinish
    response
      .writeHead(200, { 'content-type': 'text/event-stream' })
      .end(event(delta, null) + event({}, finishReason) + 'data: [DONE]\n\n')
  })
  const port = await listen(server)
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => {
      server.closeAllConnections()
      return close(server)
    }
  }
}

// Use the same test against supported OpenCode 1.x and 2.x binaries. The agent, ACP runtime,
// Reviewer MCP server, and database are real. The loopback model scripts calls and checks the wire.
// The 2.x run needs the Reviewer MCP setup from the separate OpenCode permissions change.
const executablePath = process.env.OPENCODE_REVIEWER_TEST_PATH
it.runIf(executablePath).for(['stop', 'length'] as const)(
  'handles an invalid Reviewer submission through OpenCode when the model finishes with %s',
  { timeout: 60_000 },
  async (initialFinish, context) => {
    const nativeVersion = parseVersion(
      execFileSync(executablePath!, ['--version'], { encoding: 'utf8', timeout: 5000 })
    )
    expect(nativeVersion).toMatch(/^[12]\./)
    const major = nativeVersion!.startsWith('2.') ? 2 : 1
    if (initialFinish === 'length' && major !== 1) return context.skip()

    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'open-science-opencode-reviewer-integration-'))
    )
    onTestFinished(() =>
      rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    )
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    const model = await startModel(initialFinish)
    onTestFinished(model.close)
    const db = createProjectDbClient(root)
    onTestFinished(() => db.$disconnect())

    const framework = createOpencodeFramework({
      sourceEnv: { PATH: process.env.PATH, TMPDIR: root }
    })
    let usagePort: number | undefined
    if (major === 1) {
      await stageOpenCodePlugins(root)
      const reservation = createServer()
      usagePort = await listen(reservation)
      await close(reservation)
    }
    const usagePassword = randomUUID()
    const providerId = 'local-reviewer-fixture'
    const modelId = 'probe-model'
    const config = framework.prepareModelConfig(
      {
        type: 'custom',
        agentProviderId: providerId,
        baseUrl: model.baseUrl,
        apiEndpoints: ['chat-completions'],
        model: modelId,
        key: 'local-fixture'
      },
      { storageRoot: root, executablePath: executablePath!, nativeVersion }
    )
    for (const file of config.configFiles ?? []) {
      await mkdir(dirname(file.path), { recursive: true })
      await writeFile(file.path, file.content)
    }
    const options: AcpRuntimeOptions = {
      appVersion: '0.0.0-fixture',
      defaultCwd: workspace,
      spawnProcess: (command, args, options) =>
        spawn(command, args, { ...options, cwd: workspace }),
      resolveBackend: () => ({
        framework,
        executablePath: executablePath!,
        opencodeMajorVersion: major,
        providerId,
        backendId: 'local-reviewer-fixture',
        modelRoute: 'opencode-openai',
        contextUsageModel: modelId,
        sessionModel: config.sessionModel,
        args:
          usagePort === undefined
            ? config.args
            : [...(config.args ?? []), '--port', String(usagePort), '--hostname', '127.0.0.1'],
        configFiles: config.configFiles,
        env: {
          ...config.env,
          XDG_CACHE_HOME: join(root, 'cache'),
          XDG_STATE_HOME: join(root, 'state'),
          OPENCODE_DISABLE_MODELS_FETCH: 'true',
          ...(usagePort === undefined
            ? {}
            : {
                OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
                OPENCODE_SERVER_PASSWORD: usagePassword
              }),
          OPENCODE_DISABLE_AUTOUPDATE: 'true'
        },
        ...(usagePort === undefined
          ? {}
          : {
              opencodeUsageApi: {
                baseUrl: `http://127.0.0.1:${usagePort}`,
                authorization: `Basic ${Buffer.from(`opencode:${usagePassword}`).toString('base64')}`
              }
            })
      })
    }
    const baseOwners = composeAcpRuntimeBaseOwners(options)
    const runtime = new AcpRuntime(
      options,
      baseOwners,
      composeAcpRuntimeSessionOwners(options, baseOwners)
    )
    onTestFinished(async () => {
      await runtime.shutdownForQuit()
    })
    await migrateApplicationDatabase(db)
    const projectId = 'reviewer-fixture-project'
    const { sessionId } = await runtime.createSession({
      cwd: workspace,
      projectId,
      permissionProfile: 'ask',
      memoryEnabled: false
    })
    const snapshot: PersistedChatSession = {
      id: sessionId,
      projectId,
      cwd: workspace,
      title: 'Review fixture',
      status: 'idle',
      createdAt: 1,
      updatedAt: 2,
      messages: [
        {
          id: 'request',
          role: 'user',
          content: 'Please review this turn.',
          status: 'complete',
          eventIds: [],
          createdAt: 1,
          updatedAt: 1
        },
        {
          id: 'answer',
          role: 'agent',
          content: 'Hello.',
          status: 'complete',
          eventIds: [],
          createdAt: 2,
          updatedAt: 2
        }
      ]
    }
    const review = await runReview({
      sessionId,
      projectId,
      turnMessageId: 'answer',
      getSession: () => snapshot,
      reviewRepository: new ReviewRepository(async () => db),
      acpRuntime: runtime,
      artifactStorageRoot: root,
      reviewerTimeoutMs: 25_000
    })
    const reviewerRequests = model.requests
    const expectedResult =
      initialFinish === 'length'
        ? {
            lifecycle: 'error',
            outcome: null,
            errorMessage: expect.stringContaining('model output limit')
          }
        : { lifecycle: 'complete', outcome: 'pass' }
    expect(review, review.errorMessage).toMatchObject({ ...expectedResult, checks: [] })
    expect(await db.review.findUnique({ where: { id: review.id } })).toMatchObject({
      ...expectedResult
    })
    const toolOutputs = reviewerRequests
      .flatMap(({ messages }) => messages)
      .filter(({ role }) => role === 'tool')
      .map(({ content }) => content)

    const recoveryMessages = new Set(
      reviewerRequests
        .flatMap(({ messages }) => messages)
        .filter(({ role }) => role === 'user')
        .map(({ content }) => JSON.stringify(content))
        .filter((content) => content.includes(recoveryMarker))
    )
    if (initialFinish === 'length') {
      expect(recoveryMessages.size).toBe(0)
    } else {
      expect(recoveryMessages.size).toBe(1)
      const [recoveryMessage] = recoveryMessages
      expect(recoveryMessage).toContain('checks[0].locator does not match frozen block 1.')
      expect(recoveryMessage).not.toContain('untrusted-fixture-hash')
    }
    const initialRequest = reviewerRequests.find(
      ({ messages, tools }) =>
        tools?.some(
          ({ function: definition }) => definition.name === 'open-science-reviewer_read_turn'
        ) &&
        messages.some(
          ({ role, content }) =>
            role === 'user' && JSON.stringify(content).includes(initialInstruction)
        )
    )
    const catalog = initialRequest?.tools?.map(({ function: definition }) => definition.name)
    expect(catalog).toEqual(expect.arrayContaining(reviewerTools))
    const initialMessages = JSON.stringify(initialRequest?.messages)
    expect(initialMessages).toContain('<reviewer_instructions>')
    expect(initialMessages).toContain(initialInstruction)
    expect(initialMessages).toContain('No work products in this turn.')
    const submitSchema = JSON.stringify(
      initialRequest?.tools?.find(
        ({ function: definition }) => definition.name === 'open-science-reviewer_submit_findings'
      )?.function.parameters
    )
    expect(submitSchema).toContain('Copy blockIndex and contentHash')
    expect(submitSchema).toContain('Cite source documents in evidence.')
    expect(submitSchema).toContain('copy its sourceFindingId from the review request')
    expect(toolOutputs).toContainEqual(expect.stringContaining('Hello.'))
    expect(toolOutputs).toContainEqual(
      expect.stringContaining('checks[0].locator does not match frozen block 1.')
    )
    if (initialFinish === 'stop') {
      expect(toolOutputs).toContainEqual(expect.stringContaining('Review checks accepted.'))
    }
  }
)
