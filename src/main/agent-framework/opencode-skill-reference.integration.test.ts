import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { expect, it } from 'vitest'
import { stageOpenCodePlugins } from '../../../test/opencode-plugins'

import { prepareOpenCodeRuntime } from '../delegation/opencode-runtime-preparation'
import { AgentMcpHttpHost } from '../acp/mcp-http-host'
import { desktopPluginFile } from './opencode-desktop-plugin'
import { readWorkspaceTextFile } from '../acp/filesystem'
import { createOpencodeFramework, opencodeConfigDir, opencodeStorageDir } from './opencode'

const executable = process.env.OPENCODE_ACP_PATH

// Drive native Skill -> Read using deterministic local model responses; no paid model or account.
it.runIf(executable).each([false, true])(
  'reads an enabled Skill root file and nested reference through native OpenCode (desktop=%s)',
  async (desktop) => {
    // Windows runners can expose an 8.3 TEMP alias. Match OpenCode's canonical read paths
    // when building the fixture's Skill allowlist and protected roots.
    const root = await realpath(await mkdtemp(join(tmpdir(), 'os skill-reference-')))
    const workspace = join(root, 'workspace')
    const skillDir = join(opencodeConfigDir(root), 'skills', 'os-personal-sci-article-workflow')
    await mkdir(workspace, { recursive: true })
    await mkdir(join(skillDir, 'references'), { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: sci-article-workflow\ndescription: Scientific article workflow.\n---\nRead common-rules.md and references/workbench.md before writing.\n'
    )
    await writeFile(join(skillDir, 'common-rules.md'), 'ROOT_REFERENCE_MARKER')
    await writeFile(join(skillDir, 'references', 'workbench.md'), 'NESTED_REFERENCE_MARKER')
    await writeFile(join(root, 'private.txt'), 'UNRELATED_PRIVATE_MARKER')
    const sibling = join(opencodeConfigDir(root), 'skills-backup', 'private.txt')
    const auth = join(root, 'opencode', 'data', 'opencode', 'auth.json')
    const disabledSource = join(root, 'skills', 'personal', 'disabled', 'references', 'note.md')
    for (const file of [sibling, auth, disabledSource]) {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, 'UNRELATED_PRIVATE_MARKER')
    }
    const deniedPaths = [
      join(root, 'private.txt'),
      join(opencodeConfigDir(root), 'opencode.json'),
      sibling,
      auth,
      disabledSource,
      // Preserve literal traversal in the tool input rather than normalizing it in the fixture.
      `${skillDir}/../../opencode.json`
    ]
    const calls = [
      { name: 'skill', arguments: { name: 'sci-article-workflow' } },
      { name: 'read', arguments: { filePath: join(skillDir, 'common-rules.md') } },
      { name: 'read', arguments: { filePath: join(skillDir, 'references', 'workbench.md') } },
      ...deniedPaths.map((filePath) => ({ name: 'read', arguments: { filePath } }))
    ]
    let step = 0
    const results: string[] = []
    const permissionRequests: string[] = []
    const fileRequests: string[] = []
    const updates: string[] = []
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk) => chunks.push(chunk))
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString())
        for (const message of body.messages ?? []) {
          if (message.role === 'tool') results.push(JSON.stringify(message.content))
        }
        const call = body.tools?.length ? calls[step++] : undefined
        const delta = call
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `call_${step}`,
                  type: 'function',
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) }
                }
              ]
            }
          : { role: 'assistant', content: 'done' }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          [
            `data: ${JSON.stringify({ id: 'probe', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: null }] })}`,
            `data: ${JSON.stringify({ id: 'probe', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] })}`,
            'data: [DONE]',
            ''
          ].join('\n\n')
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const config = createOpencodeFramework().prepareModelConfig(
      {
        type: 'custom',
        apiEndpoints: ['chat-completions'],
        model: 'probe-model',
        key: 'test-key',
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
      },
      {
        storageRoot: root,
        executablePath: executable!,
        openCodeDesktopTools: desktop
      }
    )
    for (const file of config.configFiles ?? []) {
      await mkdir(dirname(file.path), { recursive: true })
      await writeFile(file.path, file.content)
    }
    await stageOpenCodePlugins(root)
    const host = new AgentMcpHttpHost()
    const env = desktop
      ? (
          await host.enableDesktopTools(
            {
              framework: createOpencodeFramework(),
              executablePath: executable!,
              env: config.env ?? {},
              opencodeDesktopPlugin: join(
                opencodeConfigDir(root),
                'open-science-managed',
                desktopPluginFile
              ),
              opencodeUsageApi: { baseUrl: 'http://localhost', authorization: 'fixture' },
              opencodeSkillReads: {
                protectedRoot: opencodeStorageDir(root),
                packageRoots: [skillDir]
              }
            },
            true
          )
        ).env
      : config.env
    const gateway = host.openCodeReadGateway
    const child = spawn(executable!, ['acp'], {
      cwd: workspace,
      env: { ...process.env, ...env },
      stdio: 'pipe',
      windowsHide: true
    })
    const stderr: string[] = []
    child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
    try {
      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
      )
      await acp
        .client({ name: 'skill-reference-regression' })
        .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
          permissionRequests.push(JSON.stringify(ctx.params))
          const once = ctx.params.options.find((option) => option.kind === 'allow_once')
          const { sessionId, toolCall } = ctx.params
          const read =
            toolCall.title === 'read' &&
            (await gateway?.takeRead(sessionId, toolCall.toolCallId, workspace, [
              opencodeStorageDir(root)
            ]))
          return once && (toolCall.title === 'skill' || (read && (await read.isCurrent())))
            ? { outcome: { outcome: 'selected', optionId: once.optionId } }
            : { outcome: { outcome: 'cancelled' } }
        })
        .onRequest(acp.methods.client.fs.readTextFile, (ctx) => {
          fileRequests.push(ctx.params.path)
          return readWorkspaceTextFile(workspace, ctx.params, [opencodeStorageDir(root)])
        })
        .connectWith(stream, async (ctx) => {
          await ctx.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: { fs: { readTextFile: true, writeTextFile: false } }
          })
          await ctx
            .buildSession({ cwd: workspace, mcpServers: [] })
            .withSession(async (session) => {
              gateway?.bind(session.sessionId, [], new AbortController().signal)
              session.prompt('Load sci-article-workflow and read its two reference documents.')
              for (;;) {
                const update = await session.nextUpdate()
                updates.push(JSON.stringify(update))
                if (update.kind === 'stop') break
              }
            })
        })
      expect(step, stderr.join('')).toBe(calls.length + 1)
      expect(updates.join('\n')).toContain('Read common-rules.md')
      expect(permissionRequests).toHaveLength(desktop ? 3 : 1)
      expect(JSON.parse(permissionRequests[0]).toolCall.title).toBe('skill')
      expect
        .soft(results.join('\n'), `ACP file reads: ${JSON.stringify(fileRequests)}`)
        .toContain('ROOT_REFERENCE_MARKER')
      expect.soft(results.join('\n')).toContain('NESTED_REFERENCE_MARKER')
      expect(results.join('\n')).not.toContain('UNRELATED_PRIVATE_MARKER')
      expect(results.join('\n')).not.toContain('OPENCODE_APP_API_KEY')
      const failedUpdates = updates.filter((update) => update.includes('"status":"failed"'))
      for (let index = 0; index < deniedPaths.length; index++) {
        expect(
          failedUpdates.some((update) => update.includes(`"toolCallId":"call_${index + 4}"`)),
          deniedPaths[index]
        ).toBe(true)
      }
    } finally {
      if (child.exitCode === null) {
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
        child.kill()
        await exited
      }
      await host.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  60_000
)

it.runIf(executable)(
  'isolates native discovery for parallel Main and Specialist processes sharing source documents',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'opencode-parallel-skills-')))
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    for (const name of ['mcp-genes', 'mcp-orphadata']) {
      const path = join(opencodeConfigDir(root), 'skills', name, 'SKILL.md')
      await mkdir(dirname(path), { recursive: true })
      await writeFile(
        path,
        `---\nname: ${name}\ndescription: ${name} metadata.\n---\n${name}_BODY\n`
      )
    }
    await stageOpenCodePlugins(root)
    const requests: Record<string, unknown>[] = []
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk) => chunks.push(chunk))
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString())
        requests.push(body)
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          [
            `data: ${JSON.stringify({ id: 'probe', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: null }] })}`,
            `data: ${JSON.stringify({ id: 'probe', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}`,
            'data: [DONE]',
            ''
          ].join('\n\n')
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const children: ReturnType<typeof spawn>[] = []
    const stderr: string[] = []
    const probe = async (specialist: boolean): Promise<void> => {
      const name = specialist ? 'mcp-orphadata' : 'mcp-genes'
      const config = createOpencodeFramework().prepareModelConfig(
        {
          type: 'custom',
          apiEndpoints: ['chat-completions'],
          model: 'probe-model',
          key: 'test-key',
          baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
        },
        {
          storageRoot: root,
          executablePath: executable!,
          instructions: `Scope: ${name}`,
          skillDiscovery: {
            allowedNames: [name],
            allowedPaths: [join(opencodeConfigDir(root), 'skills', name, 'SKILL.md')]
          }
        }
      )
      const isolated = await prepareOpenCodeRuntime(
        {
          framework: createOpencodeFramework(),
          executablePath: executable!,
          env: config.env ?? {},
          opencodeConfigFiles: config.configFiles
        },
        join(root, specialist ? 'specialist' : 'main')
      )
      const child = spawn(executable!, ['acp'], {
        cwd: workspace,
        env: { ...process.env, ...isolated.backend.env },
        stdio: ['pipe', 'pipe', 'pipe']
      })
      children.push(child)
      child.stderr!.on('data', (chunk) => stderr.push(String(chunk)))
      await acp
        .client({ name: 'parallel-skill-probe' })
        .connectWith(
          acp.ndJsonStream(
            Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
            Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>
          ),
          async (ctx) => {
            await ctx.request(acp.methods.agent.initialize, {
              protocolVersion: acp.PROTOCOL_VERSION,
              clientCapabilities: {}
            })
            await ctx
              .buildSession({ cwd: workspace, mcpServers: [] })
              .withSession(async (session) => {
                session.prompt(specialist ? 'SPECIALIST_PROBE' : 'MAIN_PROBE')
                while ((await session.nextUpdate()).kind !== 'stop') {
                  /* Drain updates. */
                }
              })
          }
        )
    }
    try {
      await Promise.all([probe(false), probe(true)]).catch((error) => {
        throw new Error(`${String(error)}\n${stderr.join('')}`)
      })
      const main = requests.find(
        (request) =>
          Array.isArray(request.tools) &&
          request.tools.length > 0 &&
          JSON.stringify(request.messages).includes('MAIN_PROBE')
      )
      const specialist = requests.find(
        (request) =>
          Array.isArray(request.tools) &&
          request.tools.length > 0 &&
          JSON.stringify(request.messages).includes('SPECIALIST_PROBE')
      )
      expect(main, stderr.join('')).toBeDefined()
      expect(specialist, stderr.join('')).toBeDefined()
      expect(JSON.stringify(main)).toContain('mcp-genes metadata')
      expect(JSON.stringify(main)).not.toContain('mcp-orphadata')
      expect(JSON.stringify(specialist)).toContain('mcp-orphadata metadata')
      expect(JSON.stringify(specialist)).not.toContain('mcp-genes')
    } finally {
      // Both native processes hold SQLite handles until exit on Windows.
      await Promise.all(
        children.map(async (child) => {
          if (child.exitCode !== null || child.signalCode !== null) return
          const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
          child.kill('SIGTERM')
          await exited
        })
      )
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  120_000
)
