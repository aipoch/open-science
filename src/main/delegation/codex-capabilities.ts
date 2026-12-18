import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, realpathSync, statSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { createCodexFramework } from '../agent-framework/codex'
import type { ResolvedAgentBackend } from '../agent-framework/types'
import { registerProcessTreeOwnership, terminateProcessTree } from '../process-tree'
import { reapWindowsOwnedJob, spawnWindowsOwnedProcess } from '../process-tree-windows'
import { CODEX_PROVIDER_CONFIG_TOML } from '../settings/codex-auth'

type Launch = Pick<ResolvedAgentBackend, 'env' | 'args' | 'executablePath'>
export type CodexCapabilities = Readonly<{
  key: string
  assertCurrent(input: Launch): void
}>

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw new Error('Codex native delegation entry points could not be certified.')
}

function record(value: unknown): Record<string, unknown> {
  requireEvidence(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}

// Accept only understood, non-delegating tools. A new namespace, deferred inventory or
// unrecognized encoding needs review even if its name doesn't contain "agent".
const inspectTools = (tools: unknown, namespace = ''): boolean => {
  let foundInput = false
  requireEvidence(Array.isArray(tools) && tools.length > 0)
  for (const value of tools) {
    const tool = record(value)
    requireEvidence(!('defer_loading' in tool) || tool.defer_loading === false)
    if (tool.type === 'namespace') {
      requireEvidence(!namespace && (tool.name === 'functions' || tool.name === 'clock'))
      requireEvidence(!('description' in tool) || typeof tool.description === 'string')
      requireEvidence(
        Object.keys(tool).every((key) =>
          ['type', 'name', 'description', 'tools', 'defer_loading'].includes(key)
        )
      )
      if (inspectTools(tool.tools, tool.name)) foundInput = true
      continue
    }
    requireEvidence(!('tools' in tool))
    if (tool.type === 'web_search' && !namespace && !tool.name) continue
    requireEvidence(typeof tool.name === 'string')
    if (namespace === 'functions' && tool.type === 'custom' && tool.name === 'exec') {
      // Code mode embeds its callable functions in the exec tool declaration.
      requireEvidence(typeof tool.description === 'string')
      const declarations = [...tool.description.matchAll(/^### (.+)$/gm)]
      requireEvidence(
        declarations.length && !/spawn_agent|delegate_task|collaboration/i.test(tool.description)
      )
      for (const [, heading] of declarations) {
        requireEvidence(
          /^`(?:apply_patch|create_goal|get_goal|update_goal|list_mcp_resource_templates|list_mcp_resources|read_mcp_resource|view_image|clock__curr_time)`$/.test(
            heading
          )
        )
      }
      continue
    }
    if (!namespace && tool.type === 'custom' && tool.name === 'apply_patch') continue
    requireEvidence(tool.type === 'function')
    const names =
      namespace === 'clock'
        ? ['sleep']
        : namespace === 'functions'
          ? ['wait', 'request_user_input', 'request_user_input_async']
          : ['request_user_input', 'view_image', 'get_goal', 'create_goal', 'update_goal']
    requireEvidence(names.includes(tool.name))
    if (tool.name === 'request_user_input') foundInput = true
  }
  return foundInput
}

export function inspectCodexRequest(value: unknown, model: string, challenge: string): void {
  const body = record(value)
  requireEvidence(body.model === model && Array.isArray(body.input))
  // A provider may merge top-level supplemental tools into the audited inventory.
  requireEvidence(!('additional_tools' in body))
  const prompt = record(body.input.at(-1))
  requireEvidence(
    prompt.role === 'user' &&
      Array.isArray(prompt.content) &&
      prompt.content.some((item) => record(item).text === challenge)
  )
  const inventories: unknown[] = []
  if ('tools' in body) inventories.push(body.tools)
  for (const item of body.input) {
    const input = record(item)
    if (input.type === 'additional_tools' && input.role === 'developer')
      inventories.push(input.tools)
    else requireEvidence(input.type === 'message' && !('tools' in input))
  }
  requireEvidence(inventories.length === 1)
  requireEvidence(inspectTools(inventories[0]))
}

const stamp = (path: string): string => {
  requireEvidence(isAbsolute(path))
  const file = statSync(path, { bigint: true })
  requireEvidence(file.isFile() && file.size > 0)
  return [realpathSync(path), file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':')
}

async function fingerprint(paths: string[]): Promise<string> {
  const hash = createHash('sha256')
  for (const path of paths) {
    hash.update(stamp(path))
    for await (const chunk of createReadStream(path)) hash.update(chunk)
  }
  return hash.digest('hex')
}

async function observe(
  backend: ResolvedAgentBackend,
  config: Record<string, unknown>,
  home: string
): Promise<void> {
  const challenge = randomUUID()
  const route = '/' + randomUUID()
  let observed = false
  const invalidRequest = Promise.withResolvers<never>()
  const server = createServer(async (request, response) => {
    try {
      if (request.method === 'GET' && request.url === route + '/models') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({ object: 'list', data: [{ id: config.model, object: 'model' }] })
        )
        return
      }
      requireEvidence(
        request.method === 'POST' && request.url === route + '/responses' && !observed
      )
      let body = ''
      request.setEncoding('utf8')
      for await (const chunk of request) {
        body += chunk
        requireEvidence(body.length <= 2_000_000)
      }
      inspectCodexRequest(JSON.parse(body), String(config.model), challenge)
      observed = true
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_probe","status":"completed","output":[]}}\n\n'
      )
    } catch {
      // Fail the audit directly. The adapter may translate the 400 into an opaque
      // protocol error or retry it after a delay.
      invalidRequest.reject(new Error('Codex tool inventory could not be certified.'))
      response.writeHead(400).end()
    }
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    requireEvidence(address && typeof address !== 'string')
    const baseUrl = 'http://127.0.0.1:' + address.port + route
    const job = 'Local\\OpenScience.Delegation.' + randomUUID()
    const framework = createCodexFramework({
      sourceEnv: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        ComSpec: process.env.ComSpec
      },
      spawnProcess(command, args, options) {
        const isolated = { ...options, cwd: home }
        if (process.platform !== 'win32') return spawn(command, args, isolated)
        const child = spawnWindowsOwnedProcess(job, command, args, isolated)
        registerProcessTreeOwnership(child, {
          terminate: async () => ({ reaped: await reapWindowsOwnedJob(job) }),
          settled: () => undefined
        })
        return child
      }
    })
    // No inherited auth, project, MCP servers, proxy, user instructions or subscription files.
    // Preserve the actual model, catalog and tool policy. Replace only the model transport.
    const child = framework.spawn({
      executablePath: backend.executablePath,
      args: [],
      env: {
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: home,
        TMPDIR: home,
        TEMP: home,
        TMP: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        XDG_CONFIG_HOME: home,
        XDG_CACHE_HOME: home,
        CODEX_PATH: backend.env.CODEX_PATH,
        MODEL_PROVIDER: 'open-science',
        NO_BROWSER: '1',
        CODEX_CONFIG: JSON.stringify({
          model: config.model,
          model_catalog_json: config.model_catalog_json,
          agents: config.agents,
          features: config.features,
          memories: config.memories,
          skills: config.skills,
          model_provider: 'open-science',
          model_providers: {
            'open-science': { name: 'Open-Science', wire_api: 'responses', base_url: baseUrl }
          }
        })
      }
    })
    // The Windows Job forwards socket errors (including SDK reader cancellation)
    // to the child. Treat errors during the turn as probe failures.
    const processFailure = new Promise<never>((_, reject) => {
      child.on('error', reject)
    })
    child.stderr.resume()
    let timer: NodeJS.Timeout | undefined
    const run = async (): Promise<void> => {
      await once(child, 'spawn')
      const connection = acp
        .client({ name: 'open-science-delegation' })
        .connect(
          acp.ndJsonStream(
            Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
            Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
          )
        )
      try {
        const agent = connection.agent
        await agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {}
        })
        if (backend.providerConfiguration) {
          await agent.request(acp.methods.agent.providers.set, {
            providerId: backend.providerConfiguration.providerId,
            apiType: 'openai',
            baseUrl,
            headers: { authorization: 'Bearer probe' }
          })
        } else {
          await agent.request(acp.methods.agent.authenticate, {
            methodId: 'api-key',
            _meta: { 'api-key': { apiKey: 'probe' } }
          })
        }
        const { sessionId } = await agent.request(acp.methods.agent.session.new, {
          cwd: home,
          mcpServers: []
        })
        const result = await agent.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: challenge }]
        })
        requireEvidence(result.stopReason === 'end_turn' && observed)
      } finally {
        connection.close()
      }
    }
    try {
      await Promise.race([
        processFailure,
        invalidRequest.promise,
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Codex delegation probe timed out.')), 15_000)
        })
      ])
    } finally {
      clearTimeout(timer)
      requireEvidence((await terminateProcessTree(child)).reaped)
    }
  } finally {
    const closed = new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
    server.closeAllConnections()
    await closed
  }
}

export async function probeCodexDelegation(
  backend: ResolvedAgentBackend
): Promise<CodexCapabilities> {
  const config = record(JSON.parse(backend.env.CODEX_CONFIG))
  const features = record(config.features)
  requireEvidence(
    backend.framework.id === 'codex' &&
      !backend.args?.length &&
      typeof config.model === 'string' &&
      config.model &&
      config.model === backend.sessionModel &&
      record(config.agents).enabled === false &&
      features.multi_agent === false &&
      features.multi_agent_v2 === false
  )
  requireEvidence(backend.env.CODEX_PATH)
  const paths = [backend.executablePath, backend.env.CODEX_PATH]
  if ('model_catalog_json' in config) {
    requireEvidence(typeof config.model_catalog_json === 'string')
    paths.push(config.model_catalog_json)
  }
  const stamps = paths.map(stamp)
  const key = await fingerprint(paths)
  const model = backend.sessionModel
  const configHash = createHash('sha256').update(backend.env.CODEX_CONFIG).digest('hex')
  function assertCurrent(input: Launch): void {
    requireEvidence(!('sessionModel' in input) || input.sessionModel === model)
    requireEvidence(
      input.executablePath === paths[0] &&
        input.env.CODEX_PATH === paths[1] &&
        !input.args?.length &&
        createHash('sha256').update(input.env.CODEX_CONFIG).digest('hex') === configHash &&
        paths.every((path, i) => stamp(path) === stamps[i])
    )
  }
  const home = await mkdtemp(join(tmpdir(), 'open-science-codex-probe-'))
  try {
    await writeFile(join(home, 'config.toml'), CODEX_PROVIDER_CONFIG_TOML, { mode: 0o600 })
    assertCurrent(backend)
    await observe(backend, config, home)
    assertCurrent(backend)
    return { key, assertCurrent }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  }
}
