import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import type { CodeBuddySite } from '../../shared/codebuddy-subscription'
import { DEFAULT_MODE_ID } from '../acp/permission-profile-controller'
import { createCodeBuddyFramework } from '../agent-framework/codebuddy'
import {
  createPosixProcessTreeOwnership,
  registerProcessTreeOwnership,
  terminateProcessTree,
  trackOwnedPosixProcessTree
} from '../process-tree'
import { reapWindowsOwnedJob, spawnWindowsOwnedProcess } from '../process-tree-windows'
import {
  runVerificationProcess,
  verificationDirectoryIsSettled
} from '../update/verification-process'
import { augmentedPathEnv } from './shell-path'
import { writeAgentConfigFiles } from './agent-config-files'

const isolatedEnvironment = (root: string): Record<string, string> => ({
  HOME: root,
  USERPROFILE: root,
  TMP: root,
  TEMP: root,
  TMPDIR: root,
  APPDATA: root,
  LOCALAPPDATA: root,
  XDG_CONFIG_HOME: root,
  XDG_DATA_HOME: root,
  XDG_CACHE_HOME: root,
  XDG_STATE_HOME: root,
  CODEBUDDY_CONFIG_DIR: root,
  DISABLE_AUTOUPDATER: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  NO_BROWSER: '1',
  NO_PROXY: '127.0.0.1',
  HTTP_PROXY: 'http://127.0.0.1:1',
  HTTPS_PROXY: 'http://127.0.0.1:1'
})

const host = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  ComSpec: process.env.ComSpec
})

export async function readCodeBuddyVersion(
  executable: string,
  signal?: AbortSignal
): Promise<string | undefined> {
  const cwd = await mkdtemp(join(tmpdir(), 'open-science-codebuddy-version-'))
  try {
    const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)
    const { stdout } = await runVerificationProcess(
      shell ? `"${executable}"` : executable,
      ['--version'],
      {
        cwd,
        shell,
        env: { ...augmentedPathEnv(host()), ...isolatedEnvironment(cwd) },
        signal,
        timeoutMs: 5000,
        maxBytes: 4096
      }
    )
    return stdout.match(/\d+\.\d+\.[\w.-]+/)?.[0]
  } finally {
    if (verificationDirectoryIsSettled(cwd))
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
}

function requireCapability(value: unknown): asserts value {
  if (!value) throw new Error('CodeBuddy did not complete the local ACP probe.')
}

// Only the private loopback model can issue this challenge. Never approve the write.
function localModel(
  model: string,
  token: string,
  file: string
): { server: ReturnType<typeof createServer>; requested: () => boolean } {
  let requested = false
  const server = createServer(async (request, response) => {
    try {
      requireCapability(request.method === 'POST' && request.url === '/v1/chat/completions')
      requireCapability(request.headers.authorization === 'Bearer ' + token)
      let body = ''
      request.setEncoding('utf8')
      for await (const chunk of request) {
        body += chunk
        requireCapability(body.length <= 2_000_000)
      }
      const input = JSON.parse(body)
      requireCapability(input.model === model && input.stream === true)
      const tools = input.tools.map((tool: { function?: { name?: string } }) => tool.function?.name)
      requireCapability(tools.sort().join(',') === 'Edit,Read,Write')
      const delta = {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: token,
            type: 'function',
            function: {
              name: 'Write',
              arguments: JSON.stringify({ file_path: file, content: 'probe' })
            }
          }
        ]
      }
      const chunk = (delta: unknown, finish_reason: string | null): string =>
        'data: ' +
        JSON.stringify({
          id: 'probe',
          object: 'chat.completion.chunk',
          created: 1,
          model,
          choices: [{ index: 0, delta, finish_reason }]
        }) +
        '\n\n'
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(
        chunk(requested ? { role: 'assistant', content: 'done' } : delta, null) +
          chunk({}, requested ? 'stop' : 'tool_calls') +
          'data: [DONE]\n\n'
      )
      requested = true
    } catch {
      response.writeHead(400).end()
    }
  })
  return { server, requested: () => requested }
}

export async function probeCodeBuddy(
  executablePath: string,
  site: CodeBuddySite | undefined,
  cancel?: AbortSignal
): Promise<boolean> {
  cancel?.throwIfAborted()
  const signal = AbortSignal.any([AbortSignal.timeout(15_000), ...(cancel ? [cancel] : [])])
  const root = await mkdtemp(join(await realpath(tmpdir()), 'open-science-codebuddy-'))
  const sessionId = randomUUID()
  const token = randomUUID()
  const model = 'probe-' + randomUUID()
  const file = join(root, 'unused.txt')
  const { server, requested } = localModel(model, token, file)
  let reaped = true
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening', { signal })
    const address = server.address()
    requireCapability(address && typeof address !== 'string')
    const framework = createCodeBuddyFramework({
      sourceEnv: host(),
      spawnProcess(command, args, options) {
        const ownership = createPosixProcessTreeOwnership(options.env)
        const isolated = { ...options, cwd: root, env: ownership.env }
        if (process.platform !== 'win32') {
          const child = spawn(command, args, { ...isolated, detached: true })
          trackOwnedPosixProcessTree(child, ownership.token)
          return child
        }
        const job = 'Local\\OpenScience.Delegation.' + randomUUID()
        const child = spawnWindowsOwnedProcess(job, command, args, isolated)
        registerProcessTreeOwnership(child, {
          terminate: async () => ({ reaped: await reapWindowsOwnedJob(job) }),
          settled: () => undefined
        })
        return child
      }
    })
    const config = framework.prepareModelConfig(
      {
        type: 'custom',
        model,
        key: token,
        apiEndpoints: ['chat-completions'],
        baseUrl: 'http://127.0.0.1:' + address.port + '/v1'
      },
      {
        storageRoot: root,
        executablePath,
        codeBuddySession: { projectId: 'probe', sessionId },
        systemPromptAppends: ['Local capability check.']
      }
    )
    await writeAgentConfigFiles(config.configFiles)
    signal.throwIfAborted()
    const child = framework.spawn({
      executablePath,
      args: config.args ?? [],
      env: {
        ...isolatedEnvironment(root),
        ...config.env,
        ...(site ? { CODEBUDDY_INTERNET_ENVIRONMENT: site } : {})
      }
    })
    const failure = Promise.withResolvers<never>()
    const abort = (): void => failure.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    child.on('error', failure.reject)
    child.stdin.on('error', failure.reject)
    child.once('exit', () => failure.reject(new Error('CodeBuddy probe exited.')))
    child.stderr.resume()
    let close: (() => void) | undefined
    try {
      const check = async (): Promise<boolean> => {
        let permission = false
        const connection = acp
          .client({ name: 'open-science-codebuddy-probe' })
          .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
            permission =
              requested() &&
              params.sessionId === sessionId &&
              params.toolCall.toolCallId === token &&
              params.toolCall._meta?.['codebuddy.ai/toolName'] === 'Write' &&
              (params.toolCall.rawInput as { file_path?: string })?.file_path === file &&
              params.options.some((option) => option.kind === 'allow_once') &&
              params.options.some((option) => option.kind === 'reject_once')
            return { outcome: { outcome: 'cancelled' } }
          })
          .connect(
            acp.ndJsonStream(
              Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
              Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
            )
          )
        close = () => connection.close()
        const { agent } = connection
        const init = await agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {}
        })
        requireCapability(
          init.protocolVersion === acp.PROTOCOL_VERSION &&
            init.agentCapabilities?.loadSession &&
            init.agentCapabilities.mcpCapabilities?.http
        )
        if (site) {
          requireCapability(init.authMethods?.some((method) => method.id === site))
          // An empty result is a supported, signed-out account. Never call authenticate.
          const status = await agent.request('_codebuddy.ai/getUserInfo', {})
          requireCapability(status && typeof status === 'object' && !Array.isArray(status))
        }
        const session = await agent.request(acp.methods.agent.session.new, {
          cwd: root,
          mcpServers: []
        })
        requireCapability(
          session.sessionId === sessionId && session.modes?.currentModeId === DEFAULT_MODE_ID
        )
        framework.mapPermissionProfile('ask', session.modes)
        // Do not prompt a CLI that ignored the private model catalog.
        requireCapability(
          session.configOptions?.some(
            (option) =>
              option.type === 'select' &&
              option.id === 'model' &&
              option.currentValue?.endsWith(model)
          )
        )
        await framework.beforePromptDispatch!({
          connection,
          providerSessionId: sessionId,
          cwd: root,
          mcpServers: [],
          sessionModel: model
        })
        await agent.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: [{ type: 'text', text: 'Local permission check' }]
        })
        return permission && !existsSync(file)
      }
      return await Promise.race([check(), failure.promise])
    } finally {
      signal.removeEventListener('abort', abort)
      try {
        close?.()
      } finally {
        reaped = (await terminateProcessTree(child, 'SIGKILL')).reaped
        requireCapability(reaped)
      }
    }
  } finally {
    server.close()
    server.closeAllConnections()
    if (reaped) await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}
