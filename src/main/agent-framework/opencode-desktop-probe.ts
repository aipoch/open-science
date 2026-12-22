import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import * as acp from '@agentclientprotocol/sdk'
import { terminateProcessTree } from '../process-tree'
import { createOpencodeFramework } from './opencode'
import {
  desktopEndpointEnv,
  desktopTokenEnv,
  desktopTicketField,
  desktopToolsPlugin
} from './opencode-desktop-plugin'

const probeTool = 'open_science_web_probe'

// Exercise the installed adapter in an empty home. Only the loopback fixture supplies model
// output. No real provider, project, MCP connection or user permission is involved.
export async function probeOpenCodeDesktop(
  executablePath: string,
  port: number,
  shutdown: AbortSignal
): Promise<boolean> {
  shutdown.throwIfAborted()
  const root = await mkdtemp(join(await realpath(tmpdir()), 'open-science-opencode-probe-'))
  const token = randomUUID()
  const ticket = randomUUID()
  const plugin = join(root, 'probe.mjs')
  let sessionId: string | undefined
  let issued = false
  const preparedCalls = new Set<string>()
  const permissions = new Set<string>()
  const model = createServer(async (request, response) => {
    // Refuse OpenCode's background npm lookup locally. The probe plugin is self-contained.
    if (request.method === 'GET') {
      response.writeHead(404).end()
      return
    }
    if (request.headers.authorization !== 'Bearer ' + token || request.method !== 'POST') {
      response.writeHead(403).end()
      return
    }
    if (request.url === '/prepare') {
      try {
        let data = ''
        for await (const chunk of request) {
          data += chunk
          if (data.length > 4096) throw new Error('Invalid probe')
        }
        const body = JSON.parse(data)
        const prepared =
          sessionId &&
          body.sessionID === sessionId &&
          ((body.callID === 'probe_call' && body.tool === probeTool) ||
            (body.callID === 'probe_read' && body.tool === 'read' && body.filePath === plugin))
        if (prepared) preparedCalls.add(body.callID)
        response
          .writeHead(prepared ? 200 : 400)
          .end(JSON.stringify({ ticket: ticket + ':' + sessionId }))
      } catch {
        response.writeHead(400).end()
      }
      return
    }
    request.resume()
    const invoke = !issued
    issued = true
    const delta = invoke
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'probe_call',
              type: 'function',
              function: { name: probeTool, arguments: '{}' }
            },
            {
              index: 1,
              id: 'probe_read',
              type: 'function',
              function: { name: 'read', arguments: JSON.stringify({ filePath: plugin }) }
            }
          ]
        }
      : { role: 'assistant', content: 'done' }
    const chunk = (delta: unknown, finish_reason: string | null): string =>
      'data: ' +
      JSON.stringify({
        id: 'probe',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'probe',
        choices: [{ index: 0, delta, finish_reason }]
      }) +
      '\n\n'
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(
      chunk(delta, null) + chunk({}, invoke ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n'
    )
  })
  try {
    await new Promise<void>((resolve, reject) => {
      model.once('error', reject)
      model.listen(0, '127.0.0.1', resolve)
    })
    const endpoint = 'http://127.0.0.1:' + (model.address() as AddressInfo).port
    // A matching permission request requires both the real desktop hook and the tool's
    // execution context to agree on the call, including the injected one-use argument.
    await writeFile(
      plugin,
      desktopToolsPlugin() +
        `
      export const probe = async () => ({tool:{${probeTool}:{
        description:"Check desktop routing", args:{},
        async execute(args,ctx) {
          if (args.${desktopTicketField} !== "${ticket}:" + ctx.sessionID || ctx.callID !== "probe_call") throw Error("Missing ticket")
          await ctx.ask({permission:"${probeTool}",patterns:["probe"],always:[],metadata:{}})
          return "done"
        }
      }}})`
    )
    const framework = createOpencodeFramework({
      sourceEnv: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: root,
        TMP: root
      }
    })
    const config = framework.prepareModelConfig(
      {
        type: 'custom',
        agentProviderId: 'desktop-probe',
        model: 'probe',
        key: token,
        apiEndpoints: ['chat-completions'],
        baseUrl: endpoint + '/v1'
      },
      { storageRoot: root, executablePath }
    )
    const overlay = JSON.parse(config.env!.OPENCODE_CONFIG_CONTENT!)
    overlay.agent.title = { disable: true }
    overlay.permission = { '*': 'deny', [probeTool]: 'ask', read: 'ask' }
    overlay.plugin = [pathToFileURL(plugin).href]
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(10_000)])
    signal.throwIfAborted()
    const child = framework.spawn({
      executablePath,
      args: ['--port', String(port), '--hostname', '127.0.0.1'],
      env: {
        ...config.env,
        npm_config_registry: endpoint,
        npm_config_fetch_retries: '0',
        HOME: root,
        USERPROFILE: root,
        XDG_CACHE_HOME: join(root, 'cache'),
        XDG_STATE_HOME: join(root, 'state'),
        OPENCODE_CONFIG_CONTENT: JSON.stringify(overlay),
        OPENCODE_SERVER_PASSWORD: token,
        OPENCODE_DISABLE_MODELS_FETCH: 'true',
        OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
        OPENCODE_DISABLE_AUTOUPDATE: 'true',
        [desktopEndpointEnv]: endpoint,
        [desktopTokenEnv]: token
      },
      spawnProcess: (command, args, options) => spawn(command, args, { ...options, cwd: root })
    })
    child.stderr.resume()
    try {
      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
      )
      const check = acp
        .client({ name: 'open-science-desktop-probe' })
        .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
          const id = params.toolCall.toolCallId
          if (params.sessionId === sessionId && preparedCalls.has(id)) permissions.add(id)
          return { outcome: { outcome: 'cancelled' } }
        })
        .connectWith(stream, async (ctx) => {
          await ctx.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {}
          })
          await ctx.buildSession({ cwd: root, mcpServers: [] }).withSession(async (session) => {
            sessionId = session.sessionId
            const url = new URL('http://127.0.0.1:' + port + '/experimental/tool/ids')
            url.searchParams.set('directory', root)
            const res = await fetch(url, {
              signal,
              redirect: 'error',
              headers: {
                authorization: 'Basic ' + Buffer.from('opencode:' + token).toString('base64')
              }
            })
            const ids = await res.json()
            if (!res.ok || !Array.isArray(ids) || !ids.includes(probeTool)) return
            session.prompt('Check desktop routing.')
            while ((await session.nextUpdate()).kind !== 'stop') {
              /* drain */
            }
          })
        })
      await Promise.race([
        check,
        new Promise<never>((_, reject) => {
          child.once('error', reject)
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      ])
      return permissions.size === 2 && !signal.aborted
    } finally {
      await terminateProcessTree(child, 'SIGKILL')
    }
  } finally {
    model.close()
    model.closeAllConnections()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}
