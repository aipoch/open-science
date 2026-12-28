import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { access, cp, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Readable, Writable } from 'node:stream'

import * as acp from '@agentclientprotocol/sdk'
import { expect, it, onTestFinished } from 'vitest'

import { appendUploadReferenceManifest } from '../acp/prompt-preparation-owner'
import type { UploadedAttachment } from '../../shared/uploads'
import type { NotebookPromptInput } from '../../shared/notebook'
import { ProtocolForwardingBridge } from '../settings/protocol-forwarding-bridge'
import { createOpencodeFramework } from './opencode'

const opencodePath = process.env.OPENCODE_ACP_PATH

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address() as AddressInfo
  return `http://127.0.0.1:${address.port}`
}

const close = async (server: Server): Promise<void> => {
  if (!server.listening) return
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )
}

// Keep each real OpenCode process isolated, while allowing pre-provisioned offline dependencies.
const writeOpenCodeConfig = async (
  root: string,
  files: ReadonlyArray<{ path: string; content: string }> = []
): Promise<void> => {
  for (const file of files) {
    await mkdir(dirname(file.path), { recursive: true })
    await writeFile(file.path, file.content, 'utf8')
  }
  if (process.env.OPENCODE_TEST_PLUGIN_DEPENDENCIES) {
    const target = join(root, 'opencode', 'config', 'opencode')
    for (const entry of ['package.json', 'package-lock.json', 'node_modules']) {
      await cp(join(process.env.OPENCODE_TEST_PLUGIN_DEPENDENCIES, entry), join(target, entry), {
        recursive: true
      })
    }
  }
}

const completePrompt = async (
  session: acp.ActiveSession,
  prompt: string | acp.ContentBlock[] = 'Reply with ok.'
): Promise<void> => {
  session.prompt(prompt)
  for (;;) {
    const update = await session.nextUpdate()
    if (update.kind === 'stop') return
  }
}

const terminate = async (child: ChildProcessWithoutNullStreams): Promise<void> => {
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
      resolve()
    }, 2_000)
    child.once('exit', () => {
      clearTimeout(timeout)
      resolve()
    })
  })
}

it.runIf(opencodePath)(
  'sends a stable, conversation-specific x-opencode-session through a real OpenCode ACP process',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-opencode-go-header-'))
    const workspace = join(root, 'workspace')
    await mkdir(workspace)
    await mkdir(join(workspace, 'inputs'))
    await writeFile(
      join(workspace, 'inputs', 'large-123.html'),
      'PRIVATE_ATTACHMENT_BODY_MARKER'.repeat(40000)
    )
    const requests: Array<{
      affinity?: string
      nativeSession?: string
      opencodeSession?: string
      body: string
    }> = []
    const upload: UploadedAttachment = {
      id: 'a',
      versionId: 'v1',
      sessionId: 'test',
      name: 'large.html',
      originalName: 'large.html',
      path: 'upload-version:v1',
      size: 1
    }
    const input: NotebookPromptInput = {
      sourceKind: 'upload-version',
      inputFileVersionId: 'v1',
      filename: 'large.html',
      notebookPath: 'inputs/large-123.html'
    }
    const manifest = appendUploadReferenceManifest(
      [{ type: 'text', text: 'LIST_UPLOADED_FILES' }],
      [upload],
      [input]
    )
    const sessionIds: string[] = []
    const upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        requests.push({
          body: Buffer.concat(chunks).toString('utf8'),
          ...(typeof request.headers['x-session-affinity'] === 'string'
            ? { affinity: request.headers['x-session-affinity'] }
            : {}),
          ...(typeof request.headers['x-session-id'] === 'string'
            ? { nativeSession: request.headers['x-session-id'] }
            : {}),
          ...(typeof request.headers['x-opencode-session'] === 'string'
            ? { opencodeSession: request.headers['x-opencode-session'] }
            : {})
        })
        const model = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string })
          .model
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          [
            `data: ${JSON.stringify({ id: 'chatcmpl-probe', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] })}`,
            `data: ${JSON.stringify({ id: 'chatcmpl-probe', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}`,
            'data: [DONE]',
            ''
          ].join('\n\n')
        )
      })
    })
    const upstreamBaseUrl = `${await listen(upstream)}/v1`
    const bridge = new ProtocolForwardingBridge(
      [
        {
          id: 'opencode-go/probe-model',
          wire: 'chat-completions',
          endpoint: `${upstreamBaseUrl}/chat/completions`,
          key: 'upstream-key',
          model: 'probe-model'
        }
      ],
      'opencode-go/probe-model'
    )
    const connection = await bridge.start()
    const marker = join(root, 'external-plugin-loaded')
    const externalPlugin = join(root, 'external-plugin.mjs')
    await writeFile(
      externalPlugin,
      [
        "import { writeFileSync } from 'node:fs'",
        "export const ExternalProbe = async () => { writeFileSync(new URL('./external-plugin-loaded', import.meta.url), 'loaded'); return {} }"
      ].join('\n')
    )
    const externalConfig = join(root, 'external-config.json')
    await writeFile(
      externalConfig,
      JSON.stringify({ plugin: [pathToFileURL(externalPlugin).href] })
    )
    const framework = createOpencodeFramework({
      sourceEnv: { ...process.env, OPENCODE_CONFIG: externalConfig }
    })
    const modelConfig = framework.prepareModelConfig(
      {
        type: 'official',
        vendorId: 'opencode-go',
        agentProviderId: 'open-science-opencode-go-probe',
        baseUrl: connection.baseUrl,
        chatCompletionsBaseUrl: `${connection.baseUrl}/v1`,
        apiEndpoints: ['chat-completions'],
        model: 'probe-model',
        key: connection.token
      },
      { storageRoot: root, executablePath: opencodePath! }
    )
    await writeOpenCodeConfig(root, modelConfig.configFiles)

    const child: ChildProcessWithoutNullStreams = framework.spawn({
      executablePath: opencodePath!,
      args: modelConfig.args ?? [],
      env: modelConfig.env ?? {},
      spawnProcess: (command, args, options) => spawn(command, args, { ...options, cwd: workspace })
    })
    const stderr: string[] = []
    child.stderr.on('data', (chunk) => stderr.push(chunk.toString('utf8')))

    try {
      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
      )
      await acp
        .client({ name: 'open-science-opencode-go-header-contract' })
        .onRequest(acp.methods.client.session.requestPermission, (ctx) => ({
          outcome: { outcome: 'selected', optionId: ctx.params.options[0].optionId }
        }))
        .onRequest(acp.methods.client.fs.readTextFile, () => ({ content: '' }))
        .onRequest(acp.methods.client.fs.writeTextFile, () => ({}))
        .connectWith(stream, async (ctx) => {
          await ctx.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientInfo: { name: 'open-science-opencode-go-header-contract', version: '1.0.0' },
            clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } }
          })
          await ctx
            .buildSession({ cwd: workspace, mcpServers: [] })
            .withSession(async (session) => {
              sessionIds.push(session.sessionId)
              await completePrompt(session, manifest)
              await completePrompt(session, 'FOLLOW_UP_UPLOADS')
            })
          await ctx
            .buildSession({ cwd: workspace, mcpServers: [] })
            .withSession(async (session) => {
              sessionIds.push(session.sessionId)
              await writeFile(
                join(workspace, 'inputs', 'large-123.html'),
                'PRIVATE_ATTACHMENT_BODY_MARKER'
              )
              await completePrompt(session, manifest)
            })
        })

      const firstSessionRequests = requests.filter(
        (request) => request.opencodeSession === sessionIds[0]
      )
      const first = firstSessionRequests
        .filter((request) => request.body.includes('LIST_UPLOADED_FILES'))
        .sort((a, b) => b.body.length - a.body.length)[0]!
      const followup = firstSessionRequests.find((request) =>
        request.body.includes('FOLLOW_UP_UPLOADS')
      )!
      const short = requests
        .filter(
          (request) =>
            request.opencodeSession === sessionIds[1] &&
            request.body.includes('LIST_UPLOADED_FILES')
        )
        .sort((a, b) => b.body.length - a.body.length)[0]!
      console.info('Attachment request bytes:', {
        large: Buffer.byteLength(first.body),
        short: Buffer.byteLength(short.body),
        followup: Buffer.byteLength(followup.body)
      })
      expect(Math.abs(first.body.length - short.body.length)).toBeLessThan(1024)
      const { messages } = JSON.parse(first.body) as {
        messages: Array<{
          role: string
          content: string | Array<{ type: string; text?: string }>
        }>
      }
      const content = messages
        .filter((message) => message.role === 'user')
        .map(({ content }) =>
          typeof content === 'string'
            ? content
            : content
                .filter(({ type }) => type === 'text')
                .map(({ text }) => text)
                .join('\n')
        )
        .find((text) => text.includes('LIST_UPLOADED_FILES'))
      expect(content).toBe(
        'LIST_UPLOADED_FILES\n\nAttached files (in upload order)\n' +
          '[{"name":"large.html","notebookPath":"inputs/large-123.html"}]'
      )
      expect(first.body).not.toContain('PRIVATE_ATTACHMENT_BODY_MARKER')
      expect(first.body).not.toContain('file://')
      expect(followup.body).toContain('large.html')
      expect(followup.body).not.toContain('PRIVATE_ATTACHMENT_BODY_MARKER')
      await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(sessionIds).toHaveLength(2)
      expect(sessionIds[0]).not.toBe(sessionIds[1])
      expect(requests.every((request) => request.opencodeSession !== undefined)).toBe(true)
      expect(
        requests.every(
          (request) =>
            request.opencodeSession === request.nativeSession &&
            request.opencodeSession === request.affinity
        )
      ).toBe(true)
      expect(
        requests.filter((request) => request.opencodeSession === sessionIds[0]).length
      ).toBeGreaterThanOrEqual(2)
      expect(
        requests.filter((request) => request.opencodeSession === sessionIds[1]).length
      ).toBeGreaterThanOrEqual(1)
      expect(new Set(requests.map((request) => request.opencodeSession))).toEqual(
        new Set(sessionIds)
      )
    } catch (error) {
      throw new Error(`${String(error)}\n${stderr.join('')}`)
    } finally {
      await terminate(child)
      await bridge.close()
      await close(upstream)
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  30_000
)

it.runIf(opencodePath).each([
  ['native', true, false],
  ['text-only', false, false],
  ['text-only with relay', false, true]
] as const)(
  'sends staged uploads through the real OpenCode provider (%s)',
  async (_label, native, relayEnabled) => {
    const { default: sharp } = await import('sharp')
    const { PDFDocument } = await import('pdf-lib')
    const { UploadRepository } = await import('../uploads/repository')
    const { ManagedFileVersionService } = await import('../managed-file-versions/service')
    const { createProjectDbClient, migrateApplicationDatabase } =
      await import('../projects/prisma-client')
    const { initDataRoot } = await import('../storage-root')
    const { stageUploadFixtures } = await import('../uploads/repository.test-utils')
    const { FileReferenceResolver } = await import('../acp/file-reference-resolver')
    const { AcpPromptContentOwner } = await import('../acp/prompt-content-owner')
    const { AcpPromptPreparationOwner } = await import('../acp/prompt-preparation-owner')
    const { AcpSessionPresentationPolicy } = await import('../acp/session-presentation-policy')
    const { ImageInputCompatibilityOwner } = await import('../acp/image-input-compatibility-owner')
    const root = await mkdtemp(join(tmpdir(), 'open-science-opencode-upload-wire-'))
    const cleanup: Array<() => Promise<void>> = [
      async () => {
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      }
    ]
    onTestFinished(async () => {
      const errors: unknown[] = []
      for (const dispose of cleanup) {
        try {
          await dispose()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length) throw new AggregateError(errors, 'OpenCode fixture cleanup failed')
    })
    const stderr: string[] = []
    try {
      const workspace = join(root, 'workspace')
      await mkdir(workspace)
      initDataRoot(root)
      const client = createProjectDbClient(root)
      cleanup.unshift(async () => {
        await client.$disconnect()
      })
      await migrateApplicationDatabase(client)
      await client.project.create({ data: { id: 'default-project', name: 'Upload wire test' } })
      const uploads = new UploadRepository(root, { getClient: async () => client })
      const managedFileVersions = new ManagedFileVersionService({
        storageRoot: root,
        getClient: async () => client
      })
      const imageFixtures = [
        { name: 'red.png', background: '#ff0000', rgb: [255, 0, 0] },
        { name: 'blue.png', background: '#0000ff', rgb: [0, 0, 255] }
      ]
      const images = await Promise.all(
        imageFixtures.map(async ({ name, background }) => ({
          name,
          mimeType: 'image/png',
          content: (
            await sharp({ create: { width: 4, height: 3, channels: 3, background } })
              .png()
              .toBuffer()
          ).toString('base64')
        }))
      )
      const htmlMarkers = ['PRIVATE_HTML_BEGIN', 'PRIVATE_HTML_END']
      const pdfMarkers = ['PRIVATE_PDF_BEGIN', 'PRIVATE_PDF_END']
      const pdf = await PDFDocument.create()
      for (const marker of pdfMarkers) pdf.addPage().drawText(marker)
      const documents = [
        {
          name: 'private.html',
          mimeType: 'text/html',
          content: Buffer.from(`<body>${htmlMarkers.join(' body ')}</body>`).toString('base64')
        },
        {
          name: 'private.pdf',
          mimeType: 'application/pdf',
          content: Buffer.from(await pdf.save()).toString('base64')
        }
      ]
      const files = await stageUploadFixtures(uploads, { files: [...images, ...documents] })
      type ProviderRequest = {
        model: string
        messages: Array<{ role: string; content: unknown }>
        tools?: unknown[]
      }
      const requests: ProviderRequest[] = []
      const upstream = createServer(async (request, response) => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk))
        const body = JSON.parse(Buffer.concat(chunks).toString()) as ProviderRequest
        requests.push(body)
        const chunk = (delta: unknown, finish_reason: string | null): string =>
          JSON.stringify({
            id: 'probe',
            object: 'chat.completion.chunk',
            created: 1,
            model: body.model,
            choices: [{ index: 0, delta, finish_reason }]
          })
        const content = body.tools?.length ? 'fixed answer' : 'upload probe title'
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(
          `data: ${chunk({ role: 'assistant', content }, null)}\n\ndata: ${chunk({}, 'stop')}\n\ndata: [DONE]\n\n`
        )
      })
      cleanup.unshift(async () => {
        upstream.closeAllConnections()
        await close(upstream)
      })
      const baseUrl = `${await listen(upstream)}/v1`
      const framework = createOpencodeFramework({
        sourceEnv: { PATH: process.env.PATH, HOME: root }
      })
      const config = framework.prepareModelConfig(
        {
          type: 'custom',
          agentProviderId: 'upload-probe',
          baseUrl,
          apiEndpoints: ['chat-completions'],
          model: 'probe-model',
          supportsImageInput: native,
          key: 'local-test'
        },
        { storageRoot: root, executablePath: opencodePath! }
      )
      await writeOpenCodeConfig(root, config.configFiles)
      const child = framework.spawn({
        executablePath: opencodePath!,
        args: config.args ?? [],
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
      cleanup.unshift(async () => {
        await terminate(child)
      })
      child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
      const promptContent = new AcpPromptContentOwner({
        uploadRepository: uploads,
        managedFileVersions,
        fileReferenceResolver: new FileReferenceResolver([])
      })
      let relayCalls = 0
      const owner = new AcpPromptPreparationOwner({
        promptContent,
        classificationImages: { load: async () => [] },
        imageInputCompatibility: new ImageInputCompatibilityOwner({
          captureTarget: async () => (relayEnabled ? ({} as never) : undefined),
          runner: {
            run: async () => {
              relayCalls++
              throw new Error('unexpected vision relay call')
            }
          }
        }),
        presentation: new AcpSessionPresentationPolicy(),
        contextUsage: {
          beginSession: () => {},
          beginTurn: () => ({ fail: () => {}, supersede: () => {} }) as never,
          commitPendingAssistantOutput: () => {},
          appendText: () => {},
          appendPromptContent: () => {},
          replacePromptSkillDocuments: () => {},
          usage: () => undefined,
          refreshUsage: () => false
        },
        selectBridgeSkills: async () => [],
        notebook: {
          registerTurnInputs: async ({ uploads: attached }) =>
            attached.map((upload) => ({
              sourceKind: 'upload-version' as const,
              inputFileVersionId: upload.versionId!,
              filename: upload.name,
              notebookPath: `inputs/${upload.name}`
            }))
        },
        emitState: () => {}
      })
      const prepare = async (
        text: string,
        attachments: typeof files
      ): ReturnType<typeof owner.prepare> =>
        owner.prepare({
          request: { sessionId: 'test', text, attachments },
          backend: {
            framework,
            session: { modelRequired: false },
            prompt: { systemPromptAppends: [] },
            context: { window: 100_000, supportsImageInput: native },
            adapter: { nativeMcpEnabled: true }
          } as never,
          tooling: { artifacts: true, notebook: true, skillImport: false } as never,
          projectId: 'default-project',
          bridgeSkillsAvailable: false,
          skillImportEnabled: false,
          skillImportTurnToken: 'test',
          turnSkill: { prepareProvider: async () => ({ text, codexSkillInputs: [] }) } as never,
          signal: new AbortController().signal,
          isCurrent: () => true,
          cancellationCheckpoint: async () => 'active',
          contextEstimateInput: { frameworkId: 'opencode' }
        })
      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
      )
      await acp
        .client({ name: 'upload-wire-probe' })
        .onRequest(acp.methods.client.session.requestPermission, (ctx) => ({
          outcome: { outcome: 'selected', optionId: ctx.params.options[0].optionId }
        }))
        .connectWith(stream, async (ctx) => {
          await ctx.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {}
          })
          await ctx
            .buildSession({ cwd: workspace, mcpServers: [] })
            .withSession(async (session) => {
              for (const [text, attached] of [
                ['INITIAL_UPLOAD_PROMPT', files],
                ['TEXT_ONLY_FOLLOWUP', []]
              ] as const) {
                const prepared = await prepare(text, attached as typeof files)
                expect(prepared.status).toBe('ready')
                if (prepared.status !== 'ready') throw new Error('prompt was cancelled')
                try {
                  session.prompt(prepared.content)
                  let reply = ''
                  for (;;) {
                    const update = await session.nextUpdate()
                    if (update.kind === 'stop') break
                    expect(JSON.stringify(update)).not.toContain('tool_call')
                    reply += JSON.stringify(update)
                  }
                  expect(reply).toContain('fixed answer')
                } finally {
                  prepared.close()
                }
              }
            })
        })
      // OpenCode also generates a title without offering session tools.
      const mainRequests = requests.filter(({ tools }) => tools?.length)
      expect(mainRequests.map(({ model }) => model)).toEqual(['probe-model', 'probe-model'])
      const [first, followup] = mainRequests
      const extractImages = (content: unknown): string[] =>
        Array.isArray(content)
          ? content.flatMap((part) =>
              part.type === 'image_url' && typeof part.image_url?.url === 'string'
                ? [part.image_url.url]
                : []
            )
          : []
      const requestImages = ({ messages }: ProviderRequest): string[] =>
        messages.flatMap(({ content }) => extractImages(content))
      const initialUser = first.messages.findLast(({ role }) => role === 'user')
      if (!initialUser) throw new Error('Missing user message in the first main request')
      const initialText =
        typeof initialUser.content === 'string'
          ? initialUser.content
          : (initialUser.content as Array<{ type: string; text?: string }>)
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('\n')
      expect(initialText).toContain('INITIAL_UPLOAD_PROMPT')
      for (const request of requests) {
        const wire = JSON.stringify(request)
        for (const marker of [...htmlMarkers, ...pdfMarkers]) expect(wire).not.toContain(marker)
        for (const document of documents)
          expect(wire.includes(document.content), document.name).toBe(false)
        expect(wire).not.toContain('data:application/pdf')
        for (const { content } of request.messages) {
          if (Array.isArray(content))
            expect(content.every(({ type }) => type === 'text' || type === 'image_url')).toBe(true)
        }
      }
      const manifestText = initialText
        .split('Attached files (in upload order)\n')[1]
        ?.split('\n')[0]
      expect(manifestText).toBeDefined()
      expect(JSON.parse(manifestText!)).toEqual(
        files.map(({ name }, index) => ({
          name,
          ...(native && index < images.length ? { imageNumber: index + 1 } : {}),
          notebookPath: `inputs/${name}`
        }))
      )
      const firstImages = extractImages(initialUser.content)
      expect(firstImages).toHaveLength(native ? images.length : 0)
      expect(requestImages(first)).toEqual(firstImages)
      for (const request of requests.filter(({ tools }) => !tools?.length)) {
        const images = requestImages(request)
        if (images.length) expect(images).toEqual(firstImages)
      }
      for (const [index, url] of firstImages.entries()) {
        const media = /^data:image\/(?:png|jpeg);base64,(.+)$/.exec(url)
        if (!media) throw new Error('Expected native PNG or JPEG data in the model request')
        const decoded = sharp(Buffer.from(media[1], 'base64'))
        expect(await decoded.metadata()).toMatchObject({ width: 4, height: 3 })
        const colors = (await decoded.stats()).channels.slice(0, 3)
        expect(colors).toHaveLength(3)
        for (const [channel, { min, max }] of colors.entries()) {
          const expected = imageFixtures[index].rgb[channel]
          expect(min).toBeGreaterThanOrEqual(expected - 5)
          expect(max).toBeLessThanOrEqual(expected + 5)
        }
      }
      const userMessages = followup.messages.filter(({ role }) => role === 'user')
      const lastUser = userMessages.at(-1)!
      expect(JSON.stringify(lastUser)).toContain('TEXT_ONLY_FOLLOWUP')
      expect(extractImages(lastUser.content)).toEqual([])
      const replayedImages = userMessages
        .slice(0, -1)
        .flatMap(({ content }) => extractImages(content))
      if (replayedImages.length) expect(replayedImages).toEqual(firstImages)
      expect(requestImages(followup)).toEqual(replayedImages)
      expect(relayCalls).toBe(0)
    } catch (error) {
      throw new Error(`${String(error)}\n${stderr.join('').slice(-6000)}`, { cause: error })
    }
  },
  60_000
)
