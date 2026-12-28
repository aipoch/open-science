import { AcpPermissionContext, HUMAN_PERMISSION_ACTION_ORIGIN } from '../acp/permission-context'
import * as acp from '@agentclientprotocol/sdk'
import { it, expect } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { createOpencodeFramework, opencodeConfigDir } from './opencode'

import type { AddressInfo } from 'node:net'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { AcpPermissionRequest } from '../../shared/acp-permission-contract'
import { existsSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { AgentMcpHttpHost } from '../acp/mcp-http-host'
import { NotebookLocalRpcServer } from '../notebook/local-rpc-server'
import { NotebookRuntimeService } from '../notebook/runtime-service'
import { NotebookRunRepository } from '../notebook/repository'
import { createWindowsStandardProcessSandbox } from '../notebook/fixtures/windows-standard-process-sandbox'
import { healthyNotebookMemoryPolicy } from '../notebook/memory-policy.test-support'
import { configureTestRuntimeMetadata } from '../../../test/runtime-metadata'
let home = tmpdir()
const releaseOwnership = configureTestRuntimeMetadata(() => ({
  homePath: home,
  applicationPath: process.cwd()
}))

// Supply the executable and its installed plugin dependencies; the model endpoint is local.
it
  .runIf(
    (process.platform === 'win32' || process.platform === 'darwin') &&
      process.env.OPENCODE_ACP_PATH &&
      process.env.OPENCODE_TEST_PLUGIN_DEPENDENCIES
  )
  .each(['native-mcp', 'managed'])(
  'keeps code review and Notebook Run ownership per primary Session (%s)',
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'os-opencode-main-accept-'))
    const cwd = join(root, 'project')
    await mkdir(cwd)
    home = root
    const data = join(root, 'storage')
    vi.stubEnv('OPEN_SCIENCE_E2E_STORAGE_ROOT', data)
    const sandbox =
      process.platform === 'win32' ? await createWindowsStandardProcessSandbox() : undefined
    const projectId = 'project'
    const repo = new NotebookRunRepository(data)
    const service = new NotebookRuntimeService({
      dataRoot: data,
      configRoot: data,
      projectId,
      repository: repo,
      ...(sandbox && { processSandbox: sandbox.port }),
      memoryPolicy: healthyNotebookMemoryPolicy()
    })
    const rpc = new NotebookLocalRpcServer(service, {
      transport: 'tcp',
      authorizedDirectories: async () => ({ revision: 'test', directories: [] })
    })
    const clients = new Map<string, Client>()
    const host = new AgentMcpHttpHost()
    const { token } = await host.ensureStarted()
    const registeredUrls = new Map<string, string>()
    const sessionIds = new Map<string, string>()
    const processRoute = mode === 'managed' ? await host.createOpenCodeNotebookRoute() : undefined
    const register = async (label: string): Promise<void> => {
      const sessionId = 'app-' + label
      const marker = 'MAIN_PROBE_INIT_' + label
      const agentFrameId = 'root-frame-' + sessionId
      rpc.setArtifactTurnBinding(sessionId, {
        ownerExecutionId: marker,
        projectId,
        provenanceContext: {
          agentFrameId,
          rootFrameId: agentFrameId,
          messageBranchId: 'branch-' + sessionId,
          runtimeSegmentId: 'segment-' + sessionId,
          promptMessageId: marker
        }
      })
      const connection = await rpc.issueSessionConnection(
        sessionId,
        projectId,
        'root-frame-' + sessionId,
        true,
        service.createExecutionIntent({ projectId, sessionId }),
        { dispatchScoped: true }
      )
      host.registerNotebook(sessionId, { ...connection, projectId, sessionId, workspaceCwd: cwd })
      const route = host.urlFor('notebook', sessionId)
      const client = new Client({ name: 'acceptance', version: '1' })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(route), {
          requestInit: { headers: { authorization: 'Bearer ' + token } }
        })
      )
      clients.set(label, client)
      registeredUrls.set(label, route)
    }
    const codes: Record<string, string> = {
      INIT_A:
        'var sessionValue="A"; require("node:fs").unlinkSync("owned-marker.txt"); console.log("DONE_"+sessionValue)',
      INIT_B:
        'var sessionValue="B"; require("node:fs").unlinkSync("owned-marker.txt"); console.log("DONE_"+sessionValue)'
    }
    const parallelCode = 'console.log("PARALLEL_A")'
    const issued = new Set<string>()
    const malformed = [
      { name: 'bash_execute', field: 'command', input: { def: { command: 'Get-Location' } } },
      { name: 'notebook_execute', field: 'code', input: {} },
      { name: 'repl_execute', field: 'code', input: { code: 42 } }
    ]
    const feedback = new Map<string, unknown>()
    const parameters = new Map<string, unknown>()
    const errors: string[] = []
    const modelToolSchemas: Record<string, unknown>[] = []
    const model = createServer(async (req, res) => {
      try {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString()) as {
          messages: { role: string; content: unknown; tool_call_id?: string }[]
          tools?: {
            function: { name: string; parameters: Record<string, unknown> }
          }[]
          model: string
        }
        const lastUser = body.messages?.filter((m) => m.role === 'user').at(-1)
        const marker = JSON.stringify(lastUser ?? '').match(/MAIN_PROBE_(INIT_A|INIT_B)/)?.[1]
        const declaration = body.tools?.find((t) =>
          t.function.name.endsWith('repl_execute')
        )?.function
        let delta: Record<string, unknown> = { role: 'assistant', content: 'OK' }
        if (marker && declaration) {
          if (processRoute && marker === 'INIT_A' && !issued.has('invalid')) {
            issued.add('invalid')
            delta = {
              role: 'assistant',
              tool_calls: malformed.map(({ name, input }, index) => {
                const tool = body.tools!.find((t) => t.function.name.endsWith(name))!.function
                parameters.set(name, tool.parameters)
                return {
                  index,
                  id: 'bad_' + name,
                  type: 'function',
                  function: { name: tool.name, arguments: JSON.stringify(input) }
                }
              })
            }
          } else if (!issued.has(marker)) {
            issued.add(marker)
            if (processRoute && marker === 'INIT_A')
              for (const message of body.messages)
                if (message.role === 'tool' && message.tool_call_id)
                  feedback.set(message.tool_call_id, message.content)
            modelToolSchemas.push(declaration.parameters)
            const properties = declaration.parameters.properties as
              Record<string, { type?: string }> | undefined
            delta = {
              role: 'assistant',
              ...(properties?.code?.type === 'string'
                ? {
                    tool_calls: (processRoute && marker === 'INIT_A'
                      ? [codes[marker], parallelCode]
                      : [codes[marker]]
                    ).map((code, index) => ({
                      index,
                      id: 'call_' + marker + '_' + index,
                      type: 'function',
                      function: { name: declaration.name, arguments: JSON.stringify({ code }) }
                    }))
                  }
                : { content: 'Notebook tool declaration has no string code field.' })
            }
          } else {
            delta = { role: 'assistant', content: 'done' }
          }
        }
        if (res.destroyed) return
        const chunk = (delta: unknown, reason: string | null): string =>
          'data: ' +
          JSON.stringify({
            id: 'local',
            object: 'chat.completion.chunk',
            created: 1,
            model: body.model,
            choices: [{ index: 0, delta, finish_reason: reason }]
          }) +
          '\n\n'
        res
          .writeHead(200, { 'content-type': 'text/event-stream' })
          .end(
            chunk(delta, null) +
              chunk({}, delta.tool_calls ? 'tool_calls' : 'stop') +
              'data: [DONE]\n\n'
          )
      } catch (e) {
        errors.push(String(e))
        res.end()
      }
    })
    await new Promise<void>((ok) => model.listen(0, '127.0.0.1', ok))
    const exe = process.env.OPENCODE_ACP_PATH!
    await Promise.all(
      ['A', 'B'].map(async (label) => {
        await register(label)
        const folder = join(data, 'notebooks', projectId, 'app-' + label, 'data')
        await mkdir(folder, { recursive: true })
        await writeFile(join(folder, 'owned-marker.txt'), label)
      })
    )
    const inventory = await clients.get('A')!.listTools()
    const definition = inventory.tools.find((t) => t.name === 'repl_execute')!
    const framework = createOpencodeFramework(
      processRoute
        ? { notebookRoute: { ...processRoute.connection, description: definition.description! } }
        : {}
    )
    const config = framework.prepareModelConfig(
      {
        type: 'custom',
        agentProviderId: 'test',
        model: 'probe-model',
        key: 'local',
        apiEndpoints: ['chat-completions'],
        baseUrl: 'http://127.0.0.1:' + (model.address() as AddressInfo).port + '/v1'
      },
      { storageRoot: root, executablePath: exe, openCodeDesktopTools: Boolean(processRoute) }
    )
    for (const f of config.configFiles ?? []) {
      await mkdir(dirname(f.path), { recursive: true })
      await writeFile(f.path, f.content)
    }
    const cfg = opencodeConfigDir(root)
    for (const file of ['package.json', 'package-lock.json', 'node_modules'])
      await cp(join(process.env.OPENCODE_TEST_PLUGIN_DEPENDENCIES!, file), join(cfg, file), {
        recursive: true
      })
    const children: ChildProcessWithoutNullStreams[] = []
    const stops: {
      stop: ReturnType<typeof Promise.withResolvers<void>>
      finished: Promise<unknown>
    }[] = []
    const decisionsSeen: AcpPermissionRequest[] = []
    const authorizations: {
      sessionId: string
      method: string
      callId: string
      preview: unknown
      invocationId: string | undefined
      accepted: boolean
    }[] = []
    if (processRoute) {
      // ACP can serialize permission replies. Hold dispatch at the MCP boundary
      // instead, so both grants must exist before the first RPC can claim one.
      const bind = processRoute.bindTurn.bind(processRoute)
      vi.spyOn(processRoute, 'bindTurn').mockImplementation(
        (nativeId, appId, promptId, client, ...rest) => {
          if (appId === 'app-A') {
            const dispatch = client.callTool.bind(client)
            client.callTool = async (...args) => {
              await vi.waitFor(
                () => {
                  expect(
                    authorizations.filter((a) => a.sessionId === appId && a.accepted)
                  ).toHaveLength(2)
                },
                { timeout: 15000 }
              )
              return dispatch(...args)
            }
          }
          return bind(nativeId, appId, promptId, client, ...rest)
        }
      )
    }
    const permissionContext = new AcpPermissionContext({
      routing: {
        resolveAppSessionId: (id) => sessionIds.get(id) ?? id,
        sessionSnapshot: () => ({
          cwd,
          frameworkId: 'opencode',
          permissionProfile: { selectedProfile: 'ask' }
        }),
        hasActivePrimarySession: (id) => ['app-A', 'app-B'].includes(id),
        capturePrompt: (id) => ({
          sequence: 1,
          promptMessageId: 'MAIN_PROBE_INIT_' + id.slice(-1),
          isCancellationAccepted: () => false
        }),
        currentInteractionSequence: () => 1,
        mcpServerNamesFor: () => ['open-science-notebook'],
        reviewerContextFor: () => undefined,
        resolveReviewerPermission: () => undefined,
        currentFramework: () => framework,
        resolveProjectId: () => projectId
      },
      emitPermissionRequest: (request) => {
        decisionsSeen.push(request)
        // Keep both Sessions pending before answering either request.
        if (decisionsSeen.length !== 2) return
        queueMicrotask(() => {
          for (const review of [...decisionsSeen].reverse()) {
            const kind = review.sessionId === 'app-B' ? 'reject_once' : 'allow_once'
            const option = review.options.find((candidate) => candidate.kind === kind)
            if (!option) throw new Error('Missing one-time Notebook decision')
            void permissionContext.respondToPermission(
              { requestId: review.requestId, optionId: option.optionId },
              HUMAN_PERMISSION_ACTION_ORIGIN
            )
          }
        })
      },
      onNotebookExecutionAuthorized: (info) => {
        const managed = host.openCodeNotebookRoute?.authorizeManaged(info)
        if (managed?.status === 'rejected') return
        const accepted =
          managed?.status === 'authorized'
            ? managed.executionInvocationId
            : rpc.authorizeExecution({ ...info, rawInput: info.executionInput })
        authorizations.push({
          invocationId: accepted,
          sessionId: info.sessionId,
          method: info.method,
          callId: info.toolCallId,
          preview: info.executionInput,
          accepted: !!accepted
        })
      }
    })
    service.setExecutionApproval((request) => permissionContext.requestAppApproval(request))
    let providerRequests = 0
    const start = async (): Promise<acp.ClientContext> => {
      const child = framework.spawn({
        executablePath: exe,
        args: config.args ?? [],
        env: config.env ?? {},
        spawnProcess: (cmd, args, opts) => spawn(cmd, args, { ...opts, cwd })
      })
      children.push(child)
      child.stderr.resume()
      const ready = Promise.withResolvers<acp.ClientContext>(),
        stop = Promise.withResolvers<void>()
      const finished = acp
        .client({ name: 'main-session-probe' })
        .onRequest(acp.methods.client.session.requestPermission, (ctx) => {
          providerRequests++
          return permissionContext.handleProviderRequest(ctx.params)
        })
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
            ready.resolve(ctx)
            await stop.promise
          }
        )
      void finished.catch(ready.reject)
      stops.push({ stop, finished })
      return ready.promise
    }
    try {
      const left = await start()
      const right = mode === 'managed' ? left : await start()
      const observed = await Promise.all(
        [left, right].map(async (provider, i) => {
          const label = i === 0 ? 'A' : 'B',
            appId = 'app-' + label
          const native = await provider
            .buildSession({
              cwd,
              mcpServers:
                mode === 'native-mcp'
                  ? [
                      {
                        type: 'http',
                        name: 'open-science-notebook',
                        url: registeredUrls.get(label)!,
                        headers: [{ name: 'Authorization', value: 'Bearer ' + token }]
                      }
                    ]
                  : []
            })
            .start()
          const marker = 'MAIN_PROBE_INIT_' + label
          sessionIds.set(native.sessionId, appId)
          if (processRoute)
            expect(
              host.bindOpenCodeNotebookTurn(appId, native.sessionId, appId, marker)
            ).toBeTypeOf('function')
          const prompt = native.prompt(marker)
          void prompt.catch(() => undefined)
          for (;;) {
            const msg = await native.nextUpdate()
            if (msg.kind === 'stop') break
            if (msg.kind === 'session_update')
              permissionContext.observeProviderUpdate(msg.notification)
          }
          const reason = (await prompt).stopReason
          const runs = (await repo.readSessionRuns(projectId, appId)).map((r) => ({
            runId: r.runId,
            invocation: r.executionInvocationId,
            status: r.status,
            kernelDispatched: r.kernelDispatched,
            stdout: r.text.stdout,
            stderr: r.text.stderr,
            frame: r.agentFrameId
          }))
          return {
            label,
            reason,
            runs,
            markerPresent: existsSync(
              join(data, 'notebooks', projectId, appId, 'data', 'owned-marker.txt')
            )
          }
        })
      )
      expect(errors).toEqual([])
      if (processRoute) {
        expect(providerRequests).toBe(3)
        for (const { name, field } of malformed) {
          expect(parameters.get(name)).toMatchObject({
            properties: { [field]: { type: 'string' } },
            required: [field]
          })
          const error = feedback.get('bad_' + name)
          expect(error).toContain('top-level ' + field)
          expect(error).not.toContain('403')
        }
      }
      expect(modelToolSchemas).toHaveLength(2)
      for (const schema of modelToolSchemas) {
        expect(schema.properties).toMatchObject({
          code: { type: 'string' },
          background: { type: 'boolean' },
          timeoutMs: { type: 'integer', default: expect.any(Number) }
        })
        expect(schema.properties).not.toHaveProperty('def')
        expect(schema.required).toEqual(['code'])
      }
      expect(children).toHaveLength(mode === 'managed' ? 1 : 2)
      expect(decisionsSeen).toHaveLength(2)
      expect(authorizations).toHaveLength(processRoute ? 3 : 2)
      for (const row of observed) {
        const { label } = row
        const id = 'app-' + label
        const approval = authorizations.find(
          (a) => a.sessionId === id && a.callId === 'call_INIT_' + label + '_0'
        )
        expect(approval).toMatchObject({
          method: 'executeControl',
          accepted: true,
          preview: { code: codes['INIT_' + label] }
        })
        const overlap = processRoute && label === 'A'
        expect(row.runs).toHaveLength(overlap ? 2 : 1)
        if (overlap) {
          const other = authorizations.find((a) => a.callId === 'call_INIT_A_1')
          expect(other).toMatchObject({
            sessionId: id,
            accepted: true,
            preview: { code: parallelCode }
          })
          expect(other!.invocationId).not.toBe(approval!.invocationId)
          expect(row.runs.find((r) => r.invocation === other!.invocationId)).toMatchObject({
            status: 'completed',
            stdout: expect.stringContaining('PARALLEL_A')
          })
        }
        const run = row.runs.find((r) => r.invocation === approval!.invocationId)!
        expect(run.frame).toBe('root-frame-' + id)
        expect(run.invocation).toBe(approval!.invocationId)
        expect(row.reason).toBe('end_turn')
        expect(decisionsSeen.find((d) => d.sessionId === id)).toMatchObject({
          appOwned: true,
          rawInput: {
            code: codes['INIT_' + label],
            notebookCodeRisk: { runId: run.runId, promptMessageId: 'MAIN_PROBE_INIT_' + label }
          }
        })
        expect(row.markerPresent).toBe(label === 'B')
        if (label === 'A') expect(run.stdout).toContain('DONE_A')
        else {
          expect(run.status).toBe('failed')
          expect(run.kernelDispatched).not.toBe(true)
          expect(run.stdout).not.toContain('DONE_B')
        }
      }
    } finally {
      for (const { stop } of stops) stop.resolve()
      for (const c of children) if (c.exitCode === null) c.kill()
      await Promise.allSettled(stops.map((s) => s.finished))
      model.closeAllConnections()
      await new Promise<void>((ok) => model.close(() => ok()))
      await Promise.allSettled([...clients.values()].map((c) => c.close()))
      permissionContext.dispose()
      await host.close()
      await rpc.close()
      await service.dispose()
      await sandbox?.dispose()
      await releaseOwnership()
      vi.unstubAllEnvs()
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  115000
)
