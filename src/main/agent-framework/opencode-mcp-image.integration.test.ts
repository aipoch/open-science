import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { expect, it } from 'vitest'
import { createOpencodeFramework } from './opencode'
import { HostViewImageService } from '../notebook/host-view-image-service'
import sharp from 'sharp'

const opencodePath = process.env.OPENCODE_ACP_PATH

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

// Uses a real OpenCode process and a deterministic local model endpoint. No model account or
// production Session is used. This pins the provider behavior behind coordinator process isolation.
it.runIf(opencodePath).each([true, false])(
  'forwards only the requested image evidence to OpenCode (native: %s)',
  async (native) => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-opencode-mcp-isolation-'))
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    const calls: string[] = []
    const mcpMethods: string[] = []
    const timely = async <T>(work: Promise<T>, stage: string): Promise<T> => {
      const timer = new AbortController()
      try {
        return await Promise.race([
          work,
          delay(12_000, undefined, { signal: timer.signal }).then(() => {
            throw new Error(`OpenCode ${stage} timed out`)
          })
        ])
      } finally {
        timer.abort()
      }
    }
    const requests: string[] = []
    const relayImages: string[] = []
    let modelUrl = ''
    let deliveredImage = ''
    const selected = join(workspace, 'panel-b.png')
    await sharp({ create: { width: 4, height: 3, channels: 3, background: '#0000ff' } })
      .png()
      .toFile(selected)
    const imageService = new HostViewImageService({
      catalog: { readHostArtifactCatalog: async () => [] },
      managedFileVersions: {
        openVersion: async () => {
          throw new Error('unexpected version')
        }
      },
      captureBackend: () => ({
        frameworkId: 'opencode',
        modelRoute: 'opencode-openai',
        backendId: 'fixture',
        model: 'fixture',
        supportsImageInput: native
      }),
      captureVisionRelay: () => true,
      prepareVisionEvidence: async ({ images }) => {
        const response = await fetch(`${modelUrl}/vision`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ images })
        })
        return ((await response.json()) as { evidence: string }).evidence
      }
    })
    const mcp = createServer(async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405).end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString())
      mcpMethods.push(body.method)
      if (body.id === undefined) {
        response.writeHead(202).end()
        return
      }
      let result: unknown
      if (body.method === 'initialize') {
        result = {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'identity', version: '1' }
        }
      } else if (body.method === 'tools/list') {
        result = {
          tools: [
            {
              name: 'identity',
              description: 'Read the tool owner.',
              inputSchema: {
                type: 'object',
                properties: { turn: { type: 'string' } },
                required: ['turn']
              }
            }
          ]
        }
      } else if (body.method === 'tools/call') {
        calls.push(body.params.arguments.turn)
        const context = {
          projectId: 'project',
          sessionId: 'session',
          executionCwd: workspace,
          controlInvocationId: 'run',
          signal: new AbortController().signal
        }
        await imageService.stage({ path: body.params.arguments.turn }, {}, context)
        const images = await imageService.complete('run')
        const image = images[0]
        if (typeof image?.data === 'string') deliveredImage = image.data
        result = {
          content: [
            { type: 'text', text: 'image inspection complete' },
            ...images.map((item) =>
              'data' in item
                ? { type: 'image', data: item.data, mimeType: item.mimeType }
                : { type: 'text', text: item.evidence }
            )
          ]
        }
      } else result = {}
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
    })
    const mcpUrl = await listen(mcp)
    const model = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const raw = Buffer.concat(chunks).toString()
      requests.push(raw)
      const body = JSON.parse(raw)
      if (request.url === '/vision') {
        requests.pop()
        relayImages.push(...body.images.map((image: { data: string }) => image.data))
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ evidence: 'blue image evidence' }))
        return
      }
      const tool = body.tools?.find((entry: { function?: { name?: string } }) =>
        entry.function?.name?.endsWith('identity')
      )
      const turn = 'panel-b.png'
      const invoke = Boolean(tool && calls.length === 0 && raw.includes('ISOLATION_TURN:panel-b'))
      const delta = invoke
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'identity-call',
                type: 'function',
                function: { name: tool.function.name, arguments: JSON.stringify({ turn }) }
              }
            ]
          }
        : { role: 'assistant', content: 'done' }
      const chunk = (value: unknown, reason: string | null): string =>
        JSON.stringify({
          id: 'probe',
          object: 'chat.completion.chunk',
          created: 1,
          model: body.model,
          choices: [{ index: 0, delta: value, finish_reason: reason }]
        })
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(
        `data: ${chunk(delta, null)}\n\ndata: ${chunk({}, invoke ? 'tool_calls' : 'stop')}\n\ndata: [DONE]\n\n`
      )
    })
    modelUrl = await listen(model)
    const framework = createOpencodeFramework({ sourceEnv: { PATH: process.env.PATH, HOME: root } })
    const config = framework.prepareModelConfig(
      {
        type: 'custom',
        agentProviderId: 'isolation-probe',
        baseUrl: `${modelUrl}/v1`,
        apiEndpoints: ['chat-completions'],
        model: 'probe-model',
        supportsImageInput: native,
        key: 'local-test'
      },
      { storageRoot: root, executablePath: opencodePath! }
    )
    for (const file of config.configFiles ?? []) {
      await mkdir(dirname(file.path), { recursive: true })
      await writeFile(file.path, file.content)
    }
    const children: ChildProcessWithoutNullStreams[] = []
    const connections: Array<{ stop: () => void; finished: Promise<unknown> }> = []
    const stderr: string[] = []
    const start = async (): Promise<acp.ClientContext> => {
      const child = framework.spawn({
        executablePath: opencodePath!,
        args: [...(config.args ?? []), '--print-logs'],
        env: {
          ...config.env,
          OPENCODE_PURE: 'true',
          OPENCODE_DISABLE_MODELS_FETCH: 'true',
          OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
          OPENCODE_DISABLE_AUTOUPDATE: 'true',
          XDG_CACHE_HOME: join(root, 'cache')
        },
        spawnProcess: (command, args, options) =>
          spawn(command, args, { ...options, cwd: workspace })
      })
      children.push(child)
      child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
      let stop!: () => void
      const stopped = new Promise<void>((resolve) => {
        stop = resolve
      })
      let ready!: (ctx: acp.ClientContext) => void
      let fail!: (error: unknown) => void
      const connected = new Promise<acp.ClientContext>((resolve, reject) => {
        ready = resolve
        fail = reject
      })
      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
      )
      const finished = acp
        .client({ name: 'isolation-probe' })
        .onRequest(acp.methods.client.session.requestPermission, (ctx) => ({
          outcome: { outcome: 'selected', optionId: ctx.params.options[0].optionId }
        }))
        .connectWith(stream, async (ctx) => {
          await ctx.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {}
          })
          ready(ctx)
          await stopped
        })
      void finished.catch(fail)
      connections.push({ stop, finished })
      return timely(connected, 'initialization')
    }
    const session = (ctx: acp.ClientContext, owner: string): Promise<acp.ActiveSession> =>
      ctx
        .buildSession({
          cwd: workspace,
          mcpServers: [
            {
              name: 'open_science_probe',
              type: 'http',
              url: mcpUrl,
              headers: [{ name: 'x-test-session', value: owner }]
            }
          ]
        })
        .start()
    const prompt = async (current: acp.ActiveSession, text: string): Promise<void> => {
      current.prompt(text)
      for (;;) {
        const update = await current.nextUpdate()
        if (update.kind === 'stop') return
      }
    }
    try {
      const current = await timely(session(await start(), 'one'), 'session creation')
      await timely(
        prompt(current, 'Uploads: panel-a.png, panel-b.png. What are the filenames?'),
        'inventory prompt'
      )
      expect(calls).toEqual([])
      const inventoryRequests = [...requests]
      expect(
        inventoryRequests.some((request) => request.includes('panel-a.png, panel-b.png'))
      ).toBe(true)
      expect(inventoryRequests.every((request) => !request.includes('data:image/'))).toBe(true)
      await timely(
        prompt(current, 'Inspect panel-b.png: ISOLATION_TURN:panel-b'),
        'inspection prompt'
      )
      expect(calls).toEqual(['panel-b.png'])
      const inspectionRequests = requests.slice(inventoryRequests.length)
      expect(inspectionRequests.length).toBeGreaterThanOrEqual(2)
      expect(inspectionRequests[0]).not.toContain('data:image/')
      expect(
        inspectionRequests.slice(1).some((request) => request.includes('image inspection complete'))
      ).toBe(true)
      if (native) {
        expect(relayImages).toEqual([])
        expect(deliveredImage).not.toBe('')
        expect(
          inspectionRequests.slice(1).some((request) => request.includes(deliveredImage))
        ).toBe(true)
      } else {
        expect(relayImages).toHaveLength(1)
        expect(requests.every((request) => !request.includes(relayImages[0]))).toBe(true)
        expect(
          inspectionRequests.slice(1).some((request) => request.includes('blue image evidence'))
        ).toBe(true)
      }
      const decoded = await sharp(Buffer.from(native ? deliveredImage : relayImages[0], 'base64'))
        .raw()
        .toBuffer()
      expect(decoded[0]).toBeLessThan(10)
      expect(decoded[1]).toBeLessThan(10)
      expect(decoded[2]).toBeGreaterThan(245)
    } catch (error) {
      throw new Error(
        `${String(error)} (provider calls: ${requests.length}, MCP calls: ${mcpMethods.join(',')})\n${stderr.join('').slice(-6000)}`
      )
    } finally {
      for (const connection of connections) connection.stop()
      await Promise.all(
        children.map(async (child) => {
          if (child.exitCode !== null || child.signalCode !== null) return
          const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
          child.kill('SIGTERM')
          const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
          await exited
          clearTimeout(timer)
        })
      )
      await Promise.allSettled(connections.map((connection) => connection.finished))
      for (const server of [model, mcp]) {
        server.closeAllConnections()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  60_000
)
