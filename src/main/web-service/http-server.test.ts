import { TaskSubmissions } from '../tasks/task-submissions'
// @ts-expect-error The CLI is a published JavaScript entry.
import { parseCliArgs, runTaskCommand } from '../../../packages/open-science/cli.mjs'
// @ts-expect-error The published ESM entry uses a sibling index.d.ts.
import { OpenScienceClient } from '../../../packages/open-science/index.mjs'
import { createHash } from 'node:crypto'
import { RemoteSessionPairingManager } from '../remote-access/pairing'
import { RemoteAccessRepository } from '../remote-access/repository'
import { requirePairingManager } from '../remote-access/ipc'
import { remoteAccessApplicationCommandContracts } from '../../shared/remote-access'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import {
  request as httpRequest,
  IncomingMessage,
  ServerResponse,
  type RequestOptions as HttpRequestOptions
} from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { net } from 'electron'
import { WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  protocol: { handle: vi.fn(), unhandle: vi.fn() },
  net: { fetch: vi.fn() }
}))

import { WEB_INVOKE_CHANNELS } from '../../shared/web-api-map.generated'
import { ApplicationCommandError } from '../../shared/application-command-contract'
import { TASK_EVENT_STREAM_PROTOCOL_VERSION } from '../../shared/task-api'
import {
  isWebRpcChannel,
  WEB_EVENT_STREAM_PROTOCOL_VERSION,
  WEB_RPC_CAPABILITIES,
  WEB_RPC_PROTOCOL_VERSION
} from '../../shared/web-rpc-contract'
import { ApplicationEventHub } from '../application-events'
import { toAcpRuntimeEvent } from '../acp/runtime-events'
import type { CallerContext } from '../caller-context'
import { createLogger, flushLogs, initLogger } from '@aipoch/diagnostics/node'
import { PermissionApprovalPresence } from '../permission-approval-presence'
import {
  REMOTE_LOCAL_ONLY_RPC_CHANNELS,
  startWebHttpServer,
  TaskIdempotencyRegistry,
  type ExternalWebAccessAuthorization,
  type RunningWebServer
} from './http-server'
import { HostedProfiles } from './hosted-profiles'
import { HostedBrowsers } from './hosted-browser'
import { HeadlessTaskApi, TaskApiError } from './task-api'
import { createNotebookEnvironmentLifecycle } from '../notebook/environment-lifecycle-workflows'
import { ManagedPreviewResources } from '../managed-preview-resources'
import { createManagedPreviewOwnerRegistry } from '../managed-preview-ipc'
import type { ApplicationCommandByNameDispatcher } from '../application-command-composition'
import type {
  AcquireManagedPreviewRequest,
  ReadManagedPreviewRangeRequest
} from '../../shared/preview-resources'
import { packWebAssets } from '../../../scripts/pack-web-assets.mjs'

const roots: string[] = []
const servers: RunningWebServer[] = []
let diagnosticLogDir: string | undefined
const applicationEvents = new ApplicationEventHub()
type TestWebServerOptions = Omit<
  Parameters<typeof startWebHttpServer>[0],
  'applicationCommands' | 'applicationEvents'
> &
  Partial<Pick<Parameters<typeof startWebHttpServer>[0], 'applicationCommands'>> & {
    rpc: {
      channels: () => string[]
      invoke: (channel: string, callerContext: CallerContext, args: unknown[]) => Promise<unknown>
      releaseClient?: (clientId: string) => void
      dispose?: () => void
    }
  }
const startTestWebHttpServer = (
  options: TestWebServerOptions
): ReturnType<typeof startWebHttpServer> => {
  const { rpc, ...serverOptions } = options
  const localNames = rpc.channels().filter(isWebRpcChannel)
  const remoteRejectedNames = localNames.filter((channel) =>
    REMOTE_LOCAL_ONLY_RPC_CHANNELS.has(channel)
  )
  const invokeDirect = (
    channel: string,
    invocation: { callerContext: CallerContext; args: readonly unknown[] }
  ): Promise<unknown> => rpc.invoke(channel, invocation.callerContext, [...invocation.args])

  return startWebHttpServer({
    ...serverOptions,
    fetchPreview: serverOptions.fetchPreview ?? ((request) => net.fetch(request.url)),
    applicationCommands: options.applicationCommands ?? {
      localWeb: { commandNames: () => localNames, invoke: invokeDirect },
      remoteWeb: {
        commandNames: () =>
          localNames.filter((channel) => !REMOTE_LOCAL_ONLY_RPC_CHANNELS.has(channel)),
        rejectedCommandNames: () => remoteRejectedNames,
        invoke: invokeDirect
      }
    },
    applicationEvents
  })
}
const authorizedExternalAccess = (
  principalId = 'trusted-browser'
): ExternalWebAccessAuthorization => ({
  kind: 'authorized-pairing-manager' as const,
  principalId,
  isCurrent: () => true
})

it('admits confirmed Notebook protection setup only from an authenticated local CLI or MCP', async () => {
  const staticRoot = await mkdtemp(join(tmpdir(), 'osci-protection-http-'))
  roots.push(staticRoot)
  const operationId = 'native-protection-1'
  const operation = { operationId, status: 'preparing' } as const
  const start = vi.fn(() => operation)
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot,
    rpc: { channels: () => [], invoke: async () => undefined },
    tasks: {
      runWithCallerContext,
      subscribeProgress: () => () => undefined,
      supportsNotebookProtectionSetup: () => true,
      startNotebookProtectionOperation: start,
      getNotebookProtectionOperation: () => operation
    } as never,
    bootstrap: {
      appName: 'Open-Science',
      appVersion: '0.0.0',
      configRoot: '/fake/root',
      platform: 'win32',
      versions: { electron: '1', chrome: '1', node: '1' }
    }
  })
  servers.push(server)
  const base = `http://127.0.0.1:${server.port}`
  const url = `${base}/api/v1/notebook-network-protection/operations/${operationId}`
  const bearer = { authorization: 'Bearer test-token', 'content-type': 'application/json' }
  const login = await fetch(`${base}/?token=test-token`, { redirect: 'manual' })
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]
  const denied = await fetch(url, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true })
  })
  expect(denied.status).toBe(403)
  const unconfirmed = await fetch(url, { method: 'PUT', headers: bearer, body: '{}' })
  expect(unconfirmed.status).toBe(400)
  expect(start).not.toHaveBeenCalled()
  const accepted = await fetch(url, {
    method: 'PUT',
    headers: bearer,
    body: JSON.stringify({ confirm: true })
  })
  expect(accepted.status).toBe(202)
  expect(await accepted.json()).toEqual({ data: operation })
  expect(start).toHaveBeenCalledOnce()
  expect(start).toHaveBeenCalledWith(operationId)
  expect(await (await fetch(url, { headers: bearer })).json()).toEqual({ data: operation })
  expect(await (await fetch(`${base}/api/bootstrap`, { headers: bearer })).json()).toMatchObject({
    taskCapabilities: expect.arrayContaining(['notebook-network-protection-setup'])
  })
})

const accessOnlyExternalAccess = (
  principalId = 'one-time-session'
): ExternalWebAccessAuthorization => ({
  kind: 'authorized' as const,
  principalId,
  isCurrent: () => true
})
const startBudgetTestServer = async (
  requestBodyBudgets: NonNullable<Parameters<typeof startWebHttpServer>[0]['requestBodyBudgets']>,
  onExternalAuthorization?: () => void,
  invoke: TestWebServerOptions['rpc']['invoke'] = vi.fn().mockResolvedValue([]),
  principalIdForRequest: (request: IncomingMessage) => string = () => 'one-time-session'
): ReturnType<typeof startWebHttpServer> => {
  const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
  roots.push(staticRoot)
  await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot,
    requestBodyBudgets,
    rpc: {
      channels: () => ['projects:list'],
      invoke,
      releaseClient: vi.fn(),
      dispose: vi.fn()
    },
    externalAccess: {
      authorizeHttp: async (request) => {
        onExternalAuthorization?.()
        return accessOnlyExternalAccess(principalIdForRequest(request))
      },
      authorizeWebSocket: async () => undefined
    },
    bootstrap: {
      appName: 'Open-Science',
      appVersion: '0.0.0',
      configRoot: '/fake/root',
      platform: 'test',
      versions: { electron: '1', chrome: '1', node: '1' }
    }
  })
  servers.push(server)
  return server
}
it('does not expose unexpected RPC body stream errors', async () => {
  const original = IncomingMessage.prototype[Symbol.asyncIterator]
  const iterator = vi
    .spyOn(IncomingMessage.prototype, Symbol.asyncIterator)
    .mockImplementation(function (this: IncomingMessage) {
      if (this.url?.startsWith('/rpc/')) {
        return (async function* () {
          yield Buffer.from('{')
          throw new Error('private-stream-path/secret')
        })()
      }
      return original.call(this)
    })
  try {
    const server = await startBudgetTestServer({
      perRequestBytes: 1024,
      perClientInFlightBytes: 2048,
      serverInFlightBytes: 4096
    })
    const response = await fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: { code: 'invalid_request', message: 'Failed to read request body.' }
    })
  } finally {
    iterator.mockRestore()
  }
})

const runWithCallerContext = <Result>(_context: CallerContext, operation: () => Result): Result =>
  operation()

it('builds a Session URL from the local listener despite a different request authority', async () => {
  const projectId = 'project & one'
  const sessionId = 'session & one'
  const getSession = vi.fn(async () => ({ id: sessionId }))
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: '/unused',
    rpc: { channels: () => [], invoke: vi.fn() },
    tasks: {
      runWithCallerContext,
      subscribeProgress: () => () => undefined,
      getSession
    } as never,
    bootstrap: {
      appName: 'Open-Science',
      appVersion: 'test',
      configRoot: '/fake/root',
      platform: 'test',
      versions: { node: 'test' }
    }
  })
  servers.push(server)
  const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port: server.port,
        path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/url?projectId=${encodeURIComponent(projectId)}`,
        headers: { host: 'localhost:3210', authorization: 'Bearer test-token' }
      },
      async (incoming) => {
        let body = ''
        for await (const chunk of incoming) body += chunk
        resolve({ status: incoming.statusCode!, body })
      }
    )
    request.on('error', reject)
    request.end()
  })
  expect(getSession).toHaveBeenCalledWith(sessionId, projectId)
  expect(response.status).toBe(200)
  expect(JSON.parse(response.body)).toEqual({
    data: {
      projectId,
      sessionId,
      url: `http://127.0.0.1:${server.port}/?project=project+%26+one&session=session+%26+one`,
      access: 'local',
      requiresLogin: true
    }
  })
})

const startBuiltinBrowserLoginFixture = async (): Promise<{
  base: string
  port: number
  listenExternal: NonNullable<RunningWebServer['listenExternal']>
  allowBuiltinLogin: (target: unknown, headers?: Record<string, string>) => Promise<Response>
  getSession: ReturnType<
    typeof vi.fn<(sessionId: string, projectId: string) => Promise<{ id: string }>>
  >
  openLoginBrowser: ReturnType<typeof vi.fn<(url: string) => Promise<void>>>
}> => {
  const getSession = vi.fn(async (sessionId: string, projectId: string) => {
    if (projectId !== 'project & one' || sessionId !== 'session ? one')
      throw new TaskApiError('session_not_found', 'Session not found in the selected Project.')
    return { id: sessionId }
  })
  const openLoginBrowser = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined)
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: '/unused',
    openLoginBrowser,
    rpc: { channels: () => [], invoke: vi.fn() },
    tasks: {
      runWithCallerContext,
      subscribeProgress: () => () => undefined,
      getSession
    } as never,
    bootstrap: {
      appName: 'Open-Science',
      appVersion: 'test',
      configRoot: '/fake/root',
      platform: 'test',
      versions: { node: 'test' }
    }
  })
  servers.push(server)
  const base = `http://127.0.0.1:${server.port}`
  return {
    base,
    port: server.port,
    listenExternal: server.listenExternal!,
    getSession,
    openLoginBrowser,
    allowBuiltinLogin: (target, headers = { authorization: 'Bearer test-token' }) =>
      fetch(`${base}/api/v1/builtin-browser`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(target)
      })
  }
}

const builtinBrowserHttpRequest = (
  url: string | URL,
  options: HttpRequestOptions = {},
  requestBody?: string
): Promise<{ status: number; headers: IncomingMessage['headers']; body: string }> =>
  new Promise((resolve, reject) => {
    const request = httpRequest(url, options, async (response) => {
      let body = ''
      for await (const chunk of response) body += chunk
      resolve({ status: response.statusCode!, headers: response.headers, body })
    })
    request.on('error', reject)
    request.end(requestBody)
  })

it('redeems a built-in browser ticket for a verified Session into ordinary HTTP and WebSocket access', async () => {
  const { base, port, allowBuiltinLogin, getSession, openLoginBrowser } =
    await startBuiltinBrowserLoginFixture()
  const boot = `${base}/api/bootstrap`
  expect(
    await (await fetch(boot, { headers: { authorization: 'Bearer test-token' } })).json()
  ).toMatchObject({ taskCapabilities: expect.arrayContaining(['builtin-browser-login']) })
  const response = await allowBuiltinLogin({
    projectId: 'project & one',
    sessionId: 'session ? one'
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(getSession).toHaveBeenCalledWith('session ? one', 'project & one')
  const { data } = await response.json()
  const url = new URL(data.url)
  expect(url.origin).toBe(base)
  expect(url.pathname).toBe('/browser-login')
  expect([...url.searchParams.keys()]).toEqual(['ticket'])
  expect(openLoginBrowser).not.toHaveBeenCalled()
  for (const headers of [
    { purpose: 'prefetch' },
    { 'sec-fetch-mode': 'cors' },
    { 'sec-fetch-dest': 'iframe' },
    { 'sec-fetch-site': 'cross-site' }
  ]) {
    expect((await builtinBrowserHttpRequest(url, { headers })).status).toBe(403)
  }
  const login = await builtinBrowserHttpRequest(url, {
    headers: {
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
      'sec-fetch-site': 'none'
    }
  })
  expect(login.status).toBe(302)
  expect(login.headers.location).toBe('/?project=project+%26+one&session=session+%3F+one')
  expect(login.headers['referrer-policy']).toBe('no-referrer')
  const cookies = login.headers['set-cookie']!
  expect(cookies).toEqual([
    expect.stringMatching(
      new RegExp(`^open_science_builtin_browser_${port}=[^;]+; HttpOnly; SameSite=Strict; Path=/$`)
    )
  ])
  expect(cookies[0]).not.toContain('test-token')
  const cookie = cookies[0].split(';')[0]
  const bootstrap = await fetch(boot, {
    headers: { cookie: `open_science_web_token=other-instance-token; ${cookie}` }
  })
  expect(bootstrap.status).toBe(200)
  expect((await bootstrap.json()).taskCapabilities).not.toContain('builtin-browser-login')
  expect((await allowBuiltinLogin({}, { cookie })).status).toBe(403)
  expect((await builtinBrowserHttpRequest(url)).status).toBe(403)

  const socket = new WebSocket(`ws://127.0.0.1:${port}/events`, {
    headers: { cookie, origin: base }
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => socket.close())
    socket.once('close', () => resolve())
    socket.once('error', reject)
  })
  const other = await startBuiltinBrowserLoginFixture()
  const forgedCookie = cookie.replace(
    `open_science_builtin_browser_${port}=`,
    `open_science_builtin_browser_${other.port}=`
  )
  expect(
    (await fetch(`${other.base}/api/bootstrap`, { headers: { cookie: forgedCookie } })).status
  ).toBe(401)
})

it('validates built-in browser targets and keeps concurrent home and settings tickets independent', async () => {
  const { allowBuiltinLogin } = await startBuiltinBrowserLoginFixture()
  for (const target of [
    { url: 'https://example.test/' },
    { section: 'unknown' },
    { projectId: 'project & one' },
    { projectId: 'project & one', sessionId: 'session ? one', section: 'model' }
  ]) {
    expect((await allowBuiltinLogin(target)).status).toBe(400)
  }
  expect(
    (await allowBuiltinLogin({ projectId: 'other-project', sessionId: 'session ? one' })).status
  ).toBe(404)
  expect(
    (await allowBuiltinLogin({}, { cookie: 'open_science_web_token=test-token' })).status
  ).toBe(403)
  expect((await allowBuiltinLogin({}, {})).status).toBe(401)
  const targets = [
    { body: {}, path: '/' },
    { body: { section: 'model' }, path: '/?settings=model' },
    { body: { section: 'notebook' }, path: '/?settings=runtimes' }
  ]
  const tickets = await Promise.all(
    targets.map(async ({ body }) => (await (await allowBuiltinLogin(body)).json()).data.url)
  )
  for (const [index, url] of tickets.entries()) {
    expect((await builtinBrowserHttpRequest(url)).headers.location).toBe(targets[index].path)
  }
})

it('expires built-in browser tickets after 60 seconds', async () => {
  const { allowBuiltinLogin } = await startBuiltinBrowserLoginFixture()
  const start = Date.now()
  const now = vi.spyOn(Date, 'now').mockReturnValue(start)
  try {
    const { data } = await (await allowBuiltinLogin({})).json()
    expect(data.expiresAt).toBe(new Date(start + 60_000).toISOString())
    now.mockReturnValue(start + 60_000)
    const login = await builtinBrowserHttpRequest(data.url)
    expect(login.status).toBe(403)
    expect(login.headers['set-cookie']).toBeUndefined()
  } finally {
    now.mockRestore()
  }
})

it('binds built-in browser tickets and authentication to the actual local listener', async () => {
  const { base, listenExternal, allowBuiltinLogin } = await startBuiltinBrowserLoginFixture()
  const externalPort = await listenExternal('127.0.0.1', 0)
  const external = `http://127.0.0.1:${externalPort}`
  const host = new URL(base).host
  const credentials = { host, authorization: 'Bearer test-token' }
  const discovery = await builtinBrowserHttpRequest(`${external}/api/bootstrap`, {
    headers: credentials
  })
  expect(discovery.status).toBe(200)
  expect(JSON.parse(discovery.body).taskCapabilities).not.toContain('builtin-browser-login')
  const issue = await builtinBrowserHttpRequest(
    `${external}/api/v1/builtin-browser`,
    {
      method: 'POST',
      headers: { ...credentials, 'content-type': 'application/json', 'content-length': '2' }
    },
    '{}'
  )
  expect(issue.status).toBe(403)

  const { data } = await (await allowBuiltinLogin({})).json()
  const ticket = new URL(data.url)
  const wrongListener = await builtinBrowserHttpRequest(
    `${external}${ticket.pathname}${ticket.search}`,
    { headers: { host } }
  )
  expect(wrongListener.status).toBe(403)
  expect(wrongListener.headers['set-cookie']).toBeUndefined()
  const login = await builtinBrowserHttpRequest(ticket)
  expect(login.status).toBe(302)
  const cookie = login.headers['set-cookie']![0].split(';')[0]
  const remoteBootstrap = await builtinBrowserHttpRequest(`${external}/api/bootstrap`, {
    headers: { host, cookie }
  })
  expect(remoteBootstrap.status).toBe(401)
  const socket = new WebSocket(`ws://127.0.0.1:${externalPort}/events`, {
    headers: { host, cookie, origin: base }
  })
  const status = await new Promise<number>((resolve, reject) => {
    socket.once('unexpected-response', (_request, response) => {
      response.resume()
      resolve(response.statusCode!)
    })
    socket.once('open', () => {
      socket.close()
      reject(new Error('The external listener accepted a local browser cookie.'))
    })
    socket.once('error', reject)
  })
  expect(status).toBe(401)
})

it('preserves Project file exclusions through SDK and HTTP validation', async () => {
  const listFiles = vi.fn().mockResolvedValue({ items: [] })
  const tasks = new HeadlessTaskApi({
    commands: { commandNames: () => [], invoke: vi.fn() },
    agent: {} as never,
    controls: {
      projectFiles: { listFiles, readFile: vi.fn() },
      specialists: { resolve: vi.fn() }
    }
  })
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: '/unused',
    rpc: { channels: () => [], invoke: vi.fn() },
    tasks,
    bootstrap: {
      appName: 'Open-Science',
      appVersion: '0.0.0',
      configRoot: '/fake/root',
      platform: 'test',
      versions: { node: 'test' }
    }
  })
  servers.push(server)
  const client = new OpenScienceClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
    token: 'test-token'
  })
  const excludedSessionIds = Array.from({ length: 1000 }, (_, i) => `a-long-session-id-${i}`)
  const input = {
    projectId: 'project-1',
    collection: { kind: 'all' } as const,
    cursor: 'next-page',
    limit: 20,
    search: { filenameContains: 'report', excludedSessionIds }
  }
  await expect(client.listProjectFiles(input)).resolves.toEqual({ items: [] })
  expect(listFiles).toHaveBeenCalledWith(input)
  await expect(
    client.listProjectFiles({ ...input, search: { ...input.search, excludedSessionIds: [''] } })
  ).rejects.toMatchObject({ code: 'invalid_request' })
  expect(listFiles).toHaveBeenCalledTimes(1)
})

it('routes local Project file uploads and exact operation lookups', async () => {
  const uploadResult = {
    requestId: 'upload-1',
    operationId: 'upload-1',
    projectId: 'project-1',
    sessionId: 'session-1',
    source: 'upload',
    sourceFileId: 'file-1',
    sourceVersionId: 'version-1',
    name: 'input.csv',
    sizeBytes: 10,
    checksum: 'a'.repeat(64),
    status: 'completed'
  }
  const uploadProjectFile = vi.fn(async () => uploadResult)
  const getProjectFileUpload = vi.fn(async () => ({ status: 'completed', result: uploadResult }))
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: '/unused',
    rpc: { channels: () => [], invoke: vi.fn() },
    tasks: {
      runWithCallerContext,
      subscribeProgress: () => () => undefined,
      uploadProjectFile,
      getProjectFileUpload
    } as never,
    bootstrap: {
      appName: 'Open-Science',
      appVersion: '0.0.0',
      configRoot: '/fake/root',
      platform: 'test',
      versions: { node: 'test' }
    }
  })
  servers.push(server)
  const base = `http://127.0.0.1:${server.port}`
  const headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' }
  const body = { sessionId: 'session-1', sourcePath: '/tmp/input.csv', requestId: 'upload-1' }
  const uploaded = await fetch(`${base}/api/v1/projects/project-1/files/upload`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  })
  expect(uploaded.status).toBe(200)
  expect(uploadProjectFile).toHaveBeenCalledWith({ ...body, projectId: 'project-1' })
  expect(await uploaded.json()).toEqual({ data: uploadResult })
  const status = await fetch(`${base}/api/v1/project-file-uploads/upload-1`, { headers })
  expect(status.status).toBe(200)
  expect(getProjectFileUpload).toHaveBeenCalledWith('upload-1')
  for (const browserAuth of [
    { suffix: '', headers: { cookie: 'open_science_web_token=test-token' } },
    { suffix: '?token=test-token', headers: {} as Record<string, string> }
  ]) {
    const rejected = await fetch(
      `${base}/api/v1/projects/project-1/files/upload${browserAuth.suffix}`,
      {
        method: 'POST',
        headers: { ...browserAuth.headers, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      }
    )
    expect(rejected.status).toBeGreaterThanOrEqual(400)
  }
  expect(uploadProjectFile).toHaveBeenCalledTimes(1)
})

const readLogRecords = async (logDir: string): Promise<Record<string, unknown>[]> => {
  await flushLogs()
  return (await readFile(join(logDir, 'main.log'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await flushLogs()
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  if (diagnosticLogDir) {
    await rm(diagnosticLogDir, { recursive: true, force: true })
  }
})

describe('startWebHttpServer', () => {
  it.each([0, 1, 2])(
    'finishes one remote revocation request even when its caller is batch item %s',
    async (callerIndex) => {
      const root = await mkdtemp(join(tmpdir(), 'open-science-web-revoke-'))
      roots.push(root)
      await writeFile(join(root, 'index.html'), '<!doctype html>')
      const repository = new RemoteAccessRepository(root)
      const now = Date.now()
      const browserIds = ['first', 'second', 'third']
      await repository.save({
        version: 5,
        mode: 'remoteit-public',
        trustedBrowsers: browserIds.map((id) => ({
          id,
          browser: 'Chrome',
          platform: 'macOS',
          tokenHash: createHash('sha256').update(`${id}-secret`).digest('hex'),
          createdAt: now,
          lastSeenAt: now,
          expiresAt: now + 60_000
        }))
      })
      const manager = await RemoteSessionPairingManager.create({
        repository,
        now: () => now,
        isEnabled: () => true,
        isAllowedRemoteHost: (hostname) => hostname === 'home.example.ts.net',
        onChanged: vi.fn()
      })
      const save = vi.spyOn(repository, 'save')
      const channel = 'remote-access:revoke-browsers'
      const invoke = vi.fn(async (_channel: string, caller: CallerContext, args: unknown[]) => {
        requirePairingManager(caller)
        const [payload] = remoteAccessApplicationCommandContracts.revokeBrowsers.args.parse(args)
        await manager.revokeBrowsers(payload.browserIds)
        return { trustedBrowsers: manager.trustedViews() }
      })
      const server = await startTestWebHttpServer({
        host: '127.0.0.1',
        port: 0,
        token: 'local-token',
        staticRoot: root,
        rpc: { channels: () => [channel], invoke },
        externalAccess: manager.webAccess,
        bootstrap: {
          appName: 'Open-Science',
          appVersion: '0.0.0',
          configRoot: root,
          platform: 'test',
          versions: { electron: '1', chrome: '1', node: '1' }
        }
      })
      servers.push(server)
      try {
        const callerId = browserIds[callerIndex]
        const headers = {
          host: 'home.example.ts.net',
          origin: 'https://home.example.ts.net',
          cookie: `open_science_remote_session=${callerId}.${callerId}-secret`,
          'content-type': 'application/json',
          'x-open-science-client': 'batch-caller'
        }
        const revoke = (): Promise<number | undefined> =>
          new Promise((resolve, reject) => {
            const request = httpRequest(
              {
                host: '127.0.0.1',
                port: server.port,
                path: `/rpc/${encodeURIComponent(channel)}`,
                method: 'POST',
                headers
              },
              (response) => {
                response.resume()
                response.on('end', () => resolve(response.statusCode))
              }
            )
            request.on('error', reject)
            request.end(
              JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [{ browserIds }] })
            )
          })
        const status = await revoke()
        // Self-revocation must still withhold the response from an expired authorization.
        expect(status).toBe(401)
        expect(invoke).toHaveBeenCalledOnce()
        expect(save).toHaveBeenCalledOnce()
        expect(manager.trustedViews()).toEqual([])
        expect((await repository.load()).trustedBrowsers).toEqual([])
        expect(await revoke()).toBe(401)
        expect(invoke).toHaveBeenCalledOnce()
      } finally {
        manager.dispose()
      }
    }
  )

  it('tracks only interactive internal Web event clients as approval-capable', async () => {
    const permissionApprovalPresence = new PermissionApprovalPresence()
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      permissionApprovalPresence,
      externalAccess: {
        authorizeHttp: async () => 'denied',
        authorizeWebSocket: async () => accessOnlyExternalAccess('paired-browser')
      },
      rpc: { channels: () => [], invoke: vi.fn() },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const interactive = new WebSocket(
      `ws://127.0.0.1:${server.port}/events?token=test-token&client=web-ui`
    )
    await new Promise<void>((resolve) => interactive.once('open', resolve))
    expect(permissionApprovalPresence.isAvailable()).toBe(true)

    const liveness = new WebSocket(
      `ws://127.0.0.1:${server.port}/events?token=test-token&client=probe&liveness=1`
    )
    await new Promise<void>((resolve) => liveness.once('open', resolve))
    interactive.close()
    await new Promise<void>((resolve) => interactive.once('close', () => resolve()))
    await vi.waitFor(() => expect(permissionApprovalPresence.isAvailable()).toBe(false))

    const credentialUI = new WebSocket(
      `ws://127.0.0.1:${server.port}/events?token=test-token&client=local-ui&liveness=1&credentials=1`
    )
    await new Promise<void>((resolve) => credentialUI.once('open', resolve))
    expect(permissionApprovalPresence.hasLocalCredentialClient()).toBe(true)
    expect(permissionApprovalPresence.isAvailable()).toBe(false)
    credentialUI.close()
    await vi.waitFor(() =>
      expect(permissionApprovalPresence.hasLocalCredentialClient()).toBe(false)
    )
    const paired = new WebSocket(
      `ws://127.0.0.1:${server.port}/events?client=remote-ui&liveness=1&credentials=1`
    )
    await new Promise<void>((resolve) => paired.once('open', resolve))
    expect(permissionApprovalPresence.hasLocalCredentialClient()).toBe(false)
    const next = new Promise<string>((resolve) =>
      paired.once('message', (data) => resolve(data.toString()))
    )
    applicationEvents.publish('connectors:credential-request', {
      id: 'private',
      credentialId: 'openalex',
      connector: 'literature',
      method: 'search'
    })
    applicationEvents.publish('connectors:credential-settled', 'private')
    applicationEvents.publish('settings:connector-runtime-changed', undefined)
    expect(JSON.parse(await next).channel).toBe('settings:connector-runtime-changed')
    paired.close()
    liveness.close()
  })

  it('closes stale external event sockets before an application event can leak', async () => {
    let authorizationCurrent = true
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      externalAccess: {
        authorizeHttp: vi.fn().mockResolvedValue('denied'),
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'remote-principal-1',
          isCurrent: () => authorizationCurrent
        })
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/events`)
    await new Promise<void>((resolve) => socket.once('open', resolve))
    authorizationCurrent = false

    const outcome = new Promise<'closed' | 'leaked'>((resolve) => {
      socket.once('close', () => resolve('closed'))
      socket.once('message', () => resolve('leaked'))
    })
    applicationEvents.publish('project:created', {
      id: 'private-project',
      name: 'Private project',
      description: '',
      isExample: false,
      createdAt: 1,
      updatedAt: 1
    })

    await expect(
      Promise.race([
        outcome,
        new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 250))
      ])
    ).resolves.toBe('closed')
  })

  it('closes stale idle external sockets before heartbeat traffic is sent', async () => {
    let authorizationCurrent = true
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      eventHeartbeatIntervalMs: 10,
      rpc: { channels: () => [], invoke: vi.fn() },
      externalAccess: {
        authorizeHttp: vi.fn().mockResolvedValue('denied'),
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'remote-principal-1',
          isCurrent: () => authorizationCurrent
        })
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/events?liveness=1`)
    await new Promise<void>((resolve) => socket.once('open', resolve))
    authorizationCurrent = false

    const outcome = new Promise<'closed' | 'heartbeat'>((resolve) => {
      socket.once('close', () => resolve('closed'))
      socket.once('message', () => resolve('heartbeat'))
    })
    await expect(
      Promise.race([
        outcome,
        new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 250))
      ])
    ).resolves.toBe('closed')
  })

  it('rejects stale external sockets before replay frames are sent', async () => {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      externalAccess: {
        authorizeHttp: vi.fn().mockResolvedValue('denied'),
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'remote-principal-1',
          isCurrent: () => false
        })
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const url = new URL(`ws://127.0.0.1:${server.port}/events`)
    url.searchParams.set('eventProtocol', String(WEB_EVENT_STREAM_PROTOCOL_VERSION))
    url.searchParams.set('stream', 'stale-stream')
    url.searchParams.set('after', '0')
    const socket = new WebSocket(url)
    const outcome = new Promise<'rejected' | 'replayed'>((resolve) => {
      socket.once('unexpected-response', (_request, response) => {
        response.resume()
        resolve('rejected')
      })
      socket.once('error', () => resolve('rejected'))
      socket.once('message', () => resolve('replayed'))
    })

    await expect(
      Promise.race([
        outcome,
        new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 250))
      ])
    ).resolves.toBe('rejected')
  })

  it('closes stale external sockets before Task progress is sent', async () => {
    let authorizationCurrent = true
    let publishProgress:
      ((event: import('../../shared/task-api').TaskRunProgressEvent) => void) | undefined
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      tasks: {
        subscribeProgress: (
          listener: (event: import('../../shared/task-api').TaskRunProgressEvent) => void
        ) => {
          publishProgress = listener
          return () => {
            publishProgress = undefined
          }
        }
      } as never,
      externalAccess: {
        authorizeHttp: vi.fn().mockResolvedValue('denied'),
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'remote-principal-1',
          isCurrent: () => authorizationCurrent
        })
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/v1/events`)
    await new Promise<void>((resolve) => socket.once('open', resolve))
    authorizationCurrent = false

    const outcome = new Promise<'closed' | 'leaked'>((resolve) => {
      socket.once('close', () => resolve('closed'))
      socket.once('message', () => resolve('leaked'))
    })
    publishProgress?.({
      runId: 'run-1',
      sessionId: 'session-1',
      projectId: 'project-1',
      phase: 'provider-accepted',
      timestamp: 250,
      elapsedMs: 249,
      heartbeat: false
    })

    await expect(
      Promise.race([
        outcome,
        new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 250))
      ])
    ).resolves.toBe('closed')
  })

  it('rejects malformed URL encoding at the public HTTP boundary', async () => {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: {
        channels: () => ['projects:list'],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      tasks: {
        runWithCallerContext,
        subscribeProgress: vi.fn(() => vi.fn()),
        getRun: vi.fn()
      } as never,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`

    const statuses = await Promise.all([
      fetch(`${base}/api/bootstrap`, {
        headers: { cookie: 'open_science_web_token=%' }
      }).then((response) => response.status),
      fetch(`${base}/rpc/%`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-token',
          'content-type': 'application/json'
        },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
      }).then((response) => response.status),
      fetch(`${base}/api/v1/runs/%`, {
        headers: { authorization: 'Bearer test-token' }
      }).then((response) => response.status)
    ])

    expect(statuses).toEqual([401, 400, 400])
  })

  it('retains a parsed body reservation when the client disconnects before its handler completes', async () => {
    const body = JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
    const bodyBytes = Buffer.byteLength(body)
    let markHandlerStarted: () => void = () => undefined
    const handlerStarted = new Promise<void>((resolve) => {
      markHandlerStarted = resolve
    })
    let finishFirstHandler: (value: unknown) => void = () => undefined
    const firstHandler = new Promise<unknown>((resolve) => {
      finishFirstHandler = resolve
    })
    const invoke = vi
      .fn<TestWebServerOptions['rpc']['invoke']>()
      .mockImplementationOnce(async () => {
        markHandlerStarted()
        return firstHandler
      })
      .mockResolvedValue([])
    const server = await startBudgetTestServer(
      {
        perRequestBytes: bodyBytes,
        perClientInFlightBytes: bodyBytes,
        serverInFlightBytes: bodyBytes
      },
      undefined,
      invoke
    )

    const firstRequest = httpRequest({
      host: '127.0.0.1',
      port: server.port,
      path: '/rpc/projects%3Alist',
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'content-length': String(bodyBytes),
        'x-open-science-client': 'first-client'
      }
    })
    firstRequest.on('error', () => undefined)
    firstRequest.end(body)
    await handlerStarted
    const firstClosed = new Promise<void>((resolve) => firstRequest.once('close', resolve))
    firstRequest.destroy()
    await firstClosed
    await new Promise<void>((resolve) => setImmediate(resolve))

    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-open-science-client': 'second-client'
        },
        body
      })

      expect(response.status).toBe(503)
      expect(await response.json()).toMatchObject({ error: { code: 'handler_error' } })
      expect(invoke).toHaveBeenCalledOnce()
    } finally {
      finishFirstHandler([])
    }
  })

  it.each([
    {
      dimension: 'server',
      budgets: {
        perRequestBytes: 64,
        perClientInFlightBytes: 64,
        serverInFlightBytes: 64
      },
      firstClientId: 'first-client',
      secondClientId: 'second-client',
      expectedStatus: 503
    },
    {
      dimension: 'client',
      budgets: {
        perRequestBytes: 64,
        perClientInFlightBytes: 64,
        serverInFlightBytes: 128
      },
      firstClientId: 'first-connection',
      secondClientId: 'second-connection',
      expectedStatus: 429
    }
  ])(
    'rejects a declared body before reading when concurrent requests exhaust the $dimension byte budget',
    async ({ dimension, budgets, firstClientId, secondClientId, expectedStatus }) => {
      let authorizeCount = 0
      let markFirstAuthorized: () => void = () => undefined
      const firstAuthorized = new Promise<void>((resolve) => {
        markFirstAuthorized = resolve
      })
      const server = await startBudgetTestServer(
        budgets,
        () => {
          authorizeCount += 1
          if (authorizeCount === 1) markFirstAuthorized()
        },
        undefined,
        ({ headers }) =>
          dimension === 'server'
            ? `principal:${String(headers['x-open-science-client'])}`
            : 'shared-principal'
      )

      const firstRequest = httpRequest({
        host: '127.0.0.1',
        port: server.port,
        path: '/rpc/projects%3Alist',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': '64',
          'x-open-science-client': firstClientId
        }
      })
      firstRequest.on('error', () => undefined)
      firstRequest.write('{')
      await firstAuthorized
      await new Promise<void>((resolve) => setImmediate(resolve))

      try {
        const response = await fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-open-science-client': secondClientId
          },
          body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
        })

        expect(response.status).toBe(expectedStatus)
        expect(await response.json()).toMatchObject({
          error: { code: 'handler_error' }
        })
      } finally {
        const firstClosed = new Promise<void>((resolve) => firstRequest.once('close', resolve))
        firstRequest.destroy()
        await firstClosed
      }

      await new Promise<void>((resolve) => setImmediate(resolve))
      const retry = await fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-open-science-client': secondClientId
        },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
      })
      expect(retry.status).toBe(200)
    }
  )

  it.each([
    {
      transport: 'declared',
      bodyHeaders: ['Content-Length: 65'],
      body: ''
    },
    {
      transport: 'chunked',
      bodyHeaders: ['Transfer-Encoding: chunked'],
      body: `41\r\n${'x'.repeat(65)}\r\n`
    }
  ])(
    'rejects an oversized $transport body and closes the connection',
    async ({ bodyHeaders, body }) => {
      const server = await startBudgetTestServer({
        perRequestBytes: 64,
        perClientInFlightBytes: 128,
        serverInFlightBytes: 128
      })

      const socket = connect({ host: '127.0.0.1', port: server.port })
      const chunks: Buffer[] = []
      socket.on('data', (chunk: Buffer) => chunks.push(chunk))
      socket.on('error', () => undefined)
      await new Promise<void>((resolve) => socket.once('connect', resolve))
      const closed = new Promise<string>((resolve) =>
        socket.once('close', () => resolve(Buffer.concat(chunks).toString()))
      )

      socket.write(
        `${[
          'POST /rpc/projects%3Alist HTTP/1.1',
          `Host: 127.0.0.1:${server.port}`,
          'Authorization: Bearer test-token',
          'Content-Type: application/json',
          ...bodyHeaders,
          'Connection: keep-alive',
          '',
          ''
        ].join('\r\n')}${body}`
      )

      const response = await Promise.race([
        closed,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('oversized request connection stayed open')), 1_000)
        )
      ])
      expect(response).toContain('HTTP/1.1 413')
      expect(response.toLowerCase()).toContain('connection: close')
      expect(response).toContain('Request body is too large.')
    }
  )

  it('preserves valid idempotency entries when replay capacity is full', async () => {
    const registry = new TaskIdempotencyRegistry(2, 8_192)
    const first = vi.fn().mockResolvedValue('first result')

    await expect(registry.run('first', 'first fingerprint', 4_096, first)).resolves.toBe(
      'first result'
    )
    await registry.run('second', 'second fingerprint', 4_096, async () => 'second result')
    await expect(
      registry.run('third', 'third fingerprint', 4_096, async () => 'third result')
    ).rejects.toThrow('Idempotency replay capacity is temporarily unavailable.')
    await expect(registry.run('first', 'first fingerprint', 4_096, first)).resolves.toBe(
      'first result'
    )
    expect(first).toHaveBeenCalledOnce()
  })

  it('limits one idempotency principal without consuming another principal capacity', async () => {
    const registry = new TaskIdempotencyRegistry(2, 8_192, Date.now, 1, 4_096)

    await expect(
      registry.run(
        'principal-a:first',
        'first fingerprint',
        4_096,
        async () => 'first',
        'principal-a'
      )
    ).resolves.toBe('first')
    await expect(
      registry.run(
        'principal-a:second',
        'second fingerprint',
        4_096,
        async () => 'second',
        'principal-a'
      )
    ).rejects.toThrow('Idempotency replay capacity is temporarily unavailable.')
    await expect(
      registry.run(
        'principal-b:first',
        'third fingerprint',
        4_096,
        async () => 'third',
        'principal-b'
      )
    ).resolves.toBe('third')
  })

  it('serves static resources with browser security policies', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html><title>Web test</title>')
    await writeFile(join(staticRoot, 'app.js'), 'window.__staticTest = true')
    await writeFile(join(staticRoot, 'worker.mjs'), 'export const ready = true')
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const viewerUrl = `http://127.0.0.1:${server.port}/film-viewer`
    expect((await fetch(viewerUrl)).status).toBe(401)
    const viewer = await fetch(viewerUrl, { headers: { authorization: 'Bearer test-token' } })
    expect(viewer.status).toBe(200)
    expect(viewer.headers.get('content-security-policy')).toContain("connect-src 'none'")
    expect(viewer.headers.get('content-security-policy')).toContain("frame-ancestors 'self'")
    expect(await viewer.text()).toContain('src="data:text/html;base64,')

    for (const path of ['/', '/app.js']) {
      const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
        headers: { authorization: 'Bearer test-token' }
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-security-policy')).toContain("default-src 'self'")
      expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
      const directives = new Map(
        response.headers
          .get('content-security-policy')!
          .split(';')
          .map((directive) => {
            const [name, ...sources] = directive.trim().split(/\s+/)
            return [name, sources]
          })
      )
      // The shared PDF loader creates a Blob module worker, including in Remote Web.
      const workerSources =
        directives.get('worker-src') ??
        directives.get('child-src') ??
        directives.get('script-src') ??
        directives.get('default-src')
      expect(workerSources).toContain('blob:')
      expect(directives.get('script-src')).toEqual(["'self'"])
      expect(response.headers.get('x-frame-options')).toBe('DENY')
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    }

    const moduleResponse = await fetch(`http://127.0.0.1:${server.port}/worker.mjs`, {
      headers: { authorization: 'Bearer test-token' }
    })
    expect(moduleResponse.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
  })

  it('serves packed Desktop web assets through HTTP after packaging removes the assets directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'open-science-packed-web-'))
    roots.push(root)
    const source = join(root, 'source')
    const staticRoot = join(root, 'package', 'web')
    const html = '<!doctype html><script type="module" src="/assets/app.js"></script>'
    const script = `window.__packed = "${'a'.repeat(5_000)}"`
    const css = 'body { color: teal; }'
    await mkdir(join(source, 'assets'), { recursive: true })
    await Promise.all([
      writeFile(join(source, 'index.html'), html),
      writeFile(join(source, 'assets', 'app.js'), script),
      writeFile(join(source, 'assets', 'app.css'), css)
    ])
    await packWebAssets(source, staticRoot)
    await expect(readFile(join(staticRoot, 'assets', 'app.js'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc: { channels: () => [], invoke: vi.fn() },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const headers = { authorization: 'Bearer test-token', 'accept-encoding': 'identity' }
    for (const [path, content, mime] of [
      ['/assets/app.js', script, 'text/javascript; charset=utf-8'],
      ['/assets/app.css', css, 'text/css; charset=utf-8']
    ]) {
      const response = await fetch(`${base}${path}`, { headers })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe(mime)
      expect(response.headers.get('cache-control')).toBe('public, max-age=31536000')
      expect(response.headers.get('content-security-policy')).toContain("default-src 'self'")
      expect(await response.text()).toBe(content)
    }
    const head = await fetch(`${base}/assets/app.js`, { method: 'HEAD', headers })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(Number(head.headers.get('content-length'))).toBe(Buffer.byteLength(script))
    expect(await head.text()).toBe('')
    const compressed = await fetch(`${base}/assets/app.js`, {
      headers: { ...headers, 'accept-encoding': 'gzip' }
    })
    expect(compressed.headers.get('content-encoding')).toBe('gzip')
    expect(compressed.headers.get('vary')).toBe('Accept-Encoding')
    expect(await compressed.text()).toBe(script)
    const navigation = await fetch(`${base}/projects/fixture`, { headers })
    expect(navigation.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(navigation.headers.get('cache-control')).toBe('no-store')
    expect(await navigation.text()).toBe(html)
  })

  it('dispatches local Web RPC through the narrow application command view', async () => {
    const unusedFallbackInvoke = vi.fn()
    const directInvoke = vi.fn(
      async (
        _channel: string,
        invocation: { args: readonly unknown[]; callerLease: { signal: AbortSignal } }
      ) => Promise.resolve(invocation.args[0])
    )
    const rpc = {
      channels: () => ['projects:list'],
      invoke: unusedFallbackInvoke,
      releaseClient: vi.fn(),
      dispose: vi.fn()
    }
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc,
      applicationCommands: {
        localWeb: { commandNames: rpc.channels, invoke: directInvoke },
        remoteWeb: {
          commandNames: () => [],
          rejectedCommandNames: () => ['projects:list'],
          invoke: vi.fn()
        }
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const firstSocket = new WebSocket(
      `ws://127.0.0.1:${server.port}/events?token=test-token&client=direct-client`
    )
    const secondSocket = new WebSocket(
      `ws://127.0.0.1:${server.port}/events?token=test-token&client=direct-client`
    )
    await Promise.all([
      new Promise<void>((resolve) => firstSocket.once('open', resolve)),
      new Promise<void>((resolve) => secondSocket.once('open', resolve))
    ])

    const response = await fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'x-open-science-client': 'direct-client'
      },
      body: JSON.stringify({
        protocolVersion: WEB_RPC_PROTOCOL_VERSION,
        args: [{ source: 'direct' }]
      })
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, result: { source: 'direct' } })
    expect(directInvoke).toHaveBeenCalledWith(
      'projects:list',
      expect.objectContaining({
        callerContext: expect.objectContaining({
          clientId: 'direct-client',
          surface: 'web',
          location: 'local'
        }),
        callerLease: expect.objectContaining({ leaseId: 'direct-client' }),
        args: [{ source: 'direct' }]
      })
    )
    expect(unusedFallbackInvoke).not.toHaveBeenCalled()

    directInvoke.mockRejectedValueOnce(
      new ApplicationCommandError('invalid-command-arguments', 'Invalid project request.')
    )
    const invalidResponse = await fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'x-open-science-client': 'direct-client'
      },
      body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
    })
    expect(invalidResponse.status).toBe(400)
    expect(await invalidResponse.json()).toEqual({
      protocolVersion: WEB_RPC_PROTOCOL_VERSION,
      ok: false,
      error: { code: 'invalid-command-arguments', message: 'Invalid project request.' }
    })

    for (const [code, expectedStatus] of [
      ['command-unavailable', 404],
      ['bookmark-not-found', 404],
      ['edit-conflict', 409],
      ['session-details-conflict', 409],
      ['session-revision-conflict', 409],
      ['session-package-busy', 409],
      ['session-package-operation-conflict', 409],
      ['csl-undefined-macro', 400]
    ] as const) {
      directInvoke.mockRejectedValueOnce(
        new ApplicationCommandError(
          code,
          `Rejected: ${code}`,
          code === 'csl-undefined-macro' ? { macro: 'author-原名' } : undefined
        )
      )
      const rejectedResponse = await fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-token',
          'content-type': 'application/json',
          'x-open-science-client': 'direct-client'
        },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
      })
      expect(rejectedResponse.status).toBe(expectedStatus)
      expect(await rejectedResponse.json()).toMatchObject({
        ok: false,
        error: {
          code,
          ...(code === 'csl-undefined-macro' ? { parameters: { macro: 'author-原名' } } : {})
        }
      })
    }

    directInvoke.mockRejectedValueOnce(
      new Error('SQLITE_CANTOPEN: /Users/private/.open-science/open-science.db')
    )
    const internalErrorResponse = await fetch(
      `http://127.0.0.1:${server.port}/rpc/projects%3Alist`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-token',
          'content-type': 'application/json',
          'x-open-science-client': 'direct-client'
        },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
      }
    )
    expect(internalErrorResponse.status).toBe(500)
    expect(await internalErrorResponse.json()).toEqual({
      protocolVersion: WEB_RPC_PROTOCOL_VERSION,
      ok: false,
      error: { code: 'command-failed', message: 'Internal server error' }
    })

    const directSignal = directInvoke.mock.calls[0]?.[1].callerLease.signal
    firstSocket.close()
    await new Promise<void>((resolve) => firstSocket.once('close', () => resolve()))
    expect(directSignal.aborted).toBe(false)
    secondSocket.close()
    await new Promise<void>((resolve) => secondSocket.once('close', () => resolve()))
    await vi.waitFor(() => expect(directSignal.aborted).toBe(true))
  })

  it('correlates a rejected Web RPC with logs emitted by its command', async () => {
    const logDir = await mkdtemp(join(tmpdir(), 'open-science-web-rpc-log-'))
    diagnosticLogDir = logDir
    initLogger({ logDir, mirrorToConsole: false })
    const invoke = vi.fn(async () => {
      createLogger('test-command').warn('command execution failed', {
        sessionId: 'session-1',
        runId: 'run-1'
      })
      throw new Error('private command failure')
    })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: { channels: () => ['projects:list'], invoke },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const response = await fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
    })

    expect(response.status).toBe(500)
    const records = (await readLogRecords(logDir)).filter(
      (record) =>
        record.scope === 'test-command' ||
        (record.scope === 'web-service' && record.msg === 'web rpc rejected')
    )
    expect(records).toHaveLength(2)
    expect(new Set(records.map((record) => record.correlationId))).toEqual(
      new Set([expect.any(String)])
    )
    expect(records[0]?.data).toMatchObject({ sessionId: 'session-1', runId: 'run-1' })
    expect(records[1]?.data).toEqual({
      channel: 'projects:list',
      surface: 'web',
      location: 'local',
      errorCategory: 'error'
    })
    expect(JSON.stringify(records)).not.toContain('private command failure')
  })

  it('correlates a rejected Task HTTP request with logs emitted by its Run', async () => {
    const logDir = await mkdtemp(join(tmpdir(), 'open-science-task-http-log-'))
    diagnosticLogDir = logDir
    initLogger({ logDir, mirrorToConsole: false })
    const startRun = vi.fn(async () => {
      createLogger('test-task-run').warn('task run execution failed', {
        sessionId: 'session-1',
        runId: 'run-1'
      })
      throw new Error('private task run failure')
    })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      tasks: {
        runWithCallerContext,
        subscribeProgress: vi.fn(() => vi.fn()),
        listProjects: vi.fn(),
        createProject: vi.fn(),
        updateProject: vi.fn(),
        listSessions: vi.fn(),
        getSession: vi.fn(),
        startRun,
        getRun: vi.fn(),
        cancelRun: vi.fn(),
        listArtifacts: vi.fn(),
        acquireArtifact: vi.fn()
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const response = await fetch(`http://127.0.0.1:${server.port}/api/v1/runs`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ project: 'project-1', sessionId: 'session-1', prompt: 'Run task.' })
    })

    expect(response.status).toBe(500)
    const records = (await readLogRecords(logDir)).filter(
      (record) =>
        record.scope === 'test-task-run' ||
        (record.scope === 'web-service' && record.msg === 'task http request rejected')
    )
    expect(records).toHaveLength(2)
    expect(new Set(records.map((record) => record.correlationId))).toEqual(
      new Set([expect.any(String)])
    )
    expect(records[0]?.data).toMatchObject({ sessionId: 'session-1', runId: 'run-1' })
    expect(records[1]?.data).toEqual({
      method: 'POST',
      surface: 'task',
      location: 'local',
      errorCategory: 'error'
    })
    expect(JSON.stringify(records)).not.toContain('private task run failure')
  })

  it('releases its application-event subscription when listening fails', async () => {
    const unsubscribe = vi.fn()
    const subscribe = vi.fn(() => unsubscribe)
    const unsubscribeProgress = vi.fn()
    const subscribeProgress = vi.fn(() => unsubscribeProgress)
    const options = {
      host: '127.0.0.1',
      token: 'test-token',
      staticRoot: '/unused',
      applicationEvents: { subscribe },
      tasks: {
        runWithCallerContext,
        subscribeProgress,
        listProjects: vi.fn(),
        createProject: vi.fn(),
        updateProject: vi.fn(),
        listSessions: vi.fn(),
        getSession: vi.fn(),
        startRun: vi.fn(),
        getRun: vi.fn(),
        cancelRun: vi.fn(),
        listArtifacts: vi.fn(),
        acquireArtifact: vi.fn()
      },
      rpc: {
        channels: () => [],
        invoke: vi.fn(async () => undefined),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      applicationCommands: {
        localWeb: { commandNames: () => [], invoke: vi.fn() },
        remoteWeb: { commandNames: () => [], rejectedCommandNames: () => [], invoke: vi.fn() }
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    }

    await expect(startWebHttpServer({ ...options, port: -1 })).rejects.toThrow()

    expect(subscribe).toHaveBeenCalledOnce()
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(subscribeProgress).toHaveBeenCalledOnce()
    expect(unsubscribeProgress).toHaveBeenCalledOnce()

    const retry = await startWebHttpServer({ ...options, port: 0 })
    expect(subscribe).toHaveBeenCalledTimes(2)
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(subscribeProgress).toHaveBeenCalledTimes(2)
    expect(unsubscribeProgress).toHaveBeenCalledOnce()
    await retry.close()
    expect(unsubscribe).toHaveBeenCalledTimes(2)
    expect(unsubscribeProgress).toHaveBeenCalledTimes(2)
  })

  it('authenticates, invokes direct commands, and delivers projected events once in order', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html><title>Web test</title>')
    const largeScript = `window.__compressed = "${'a'.repeat(5_000)}"`
    await writeFile(join(staticRoot, 'app.js'), largeScript)
    const rpc = {
      channels: () => [
        'projects:list',
        'sessions:export-conversation',
        'file:save-session-artifacts',
        'uploads:stage-local-file',
        'settings:list-agent-home-skills',
        'settings:import-agent-home-skills'
      ],
      invoke: vi.fn(
        async (_channel: string, _callerContext: CallerContext, args: unknown[]) => args[0]
      ),
      releaseClient: vi.fn(),
      dispose: vi.fn()
    }
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc,
      tasks: {
        subscribeProgress: () => () => undefined,
        resolveActiveRun: (sessionId: string) =>
          sessionId === 'session-1'
            ? { runId: 'run-1', sessionId, projectId: 'project-1' }
            : undefined
      } as never,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`

    expect((await fetch(base, { redirect: 'manual' })).status).toBe(401)
    const login = await fetch(`${base}/?token=test-token&project=project-1&session=session-1`, {
      redirect: 'manual'
    })
    expect(login.status).toBe(302)
    expect(login.headers.get('location')).toBe('/?project=project-1&session=session-1')
    const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]

    const bootstrap = await fetch(`${base}/api/bootstrap`, { headers: { cookie } })
    expect(Number(bootstrap.headers.get('content-length'))).toBeGreaterThan(0)
    expect(await bootstrap.json()).toMatchObject({
      appName: 'Open-Science',
      configRoot: '/fake/root',
      rpcProtocolVersion: WEB_RPC_PROTOCOL_VERSION,
      rpcCapabilities: WEB_RPC_CAPABILITIES,
      rpcChannels: [
        'projects:list',
        'sessions:export-conversation',
        'settings:list-agent-home-skills',
        'settings:import-agent-home-skills'
      ],
      taskCapabilities: ['permission-prompts-none', 'task-artifacts']
    })

    const compressedStatic = await fetch(`${base}/app.js`, {
      headers: { cookie, 'accept-encoding': 'gzip' }
    })
    expect(compressedStatic.headers.get('content-encoding')).toBe('gzip')
    expect(compressedStatic.headers.get('vary')).toBe('Accept-Encoding')
    expect(Number(compressedStatic.headers.get('content-length'))).toBeLessThan(largeScript.length)
    expect(await compressedStatic.text()).toBe(largeScript)

    const rpcResponse = await fetch(`${base}/rpc/projects%3Alist`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/json',
        'x-open-science-client': 'test-client'
      },
      body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [{ value: 1 }] })
    })
    expect(await rpcResponse.json()).toEqual({
      protocolVersion: WEB_RPC_PROTOCOL_VERSION,
      ok: true,
      result: { value: 1 }
    })
    expect(rpc.invoke).toHaveBeenCalledWith(
      'projects:list',
      expect.objectContaining({
        clientId: 'test-client',
        lifecycleClientId: 'web:test-client',
        location: 'local',
        actionOrigin: 'human',
        authorities: []
      }),
      [{ value: 1 }]
    )

    const binary = Uint8Array.from([0, 1, 127, 128, 255])
    const encodedBinary = Buffer.from(binary).toString('base64')
    const binaryRpcResponse = await fetch(`${base}/rpc/projects%3Alist`, {
      method: 'POST',
      headers: {
        cookie,
        'content-type': 'application/json',
        'x-open-science-client': 'test-client'
      },
      body: JSON.stringify({
        protocolVersion: WEB_RPC_PROTOCOL_VERSION,
        args: [{ $binary: encodedBinary }]
      })
    })
    expect(await binaryRpcResponse.json()).toEqual({
      protocolVersion: WEB_RPC_PROTOCOL_VERSION,
      ok: true,
      result: { $binary: encodedBinary }
    })
    const binaryRpcArgs = vi.mocked(rpc.invoke).mock.calls[1]?.[2]
    expect(binaryRpcArgs?.[0]).toBeInstanceOf(Uint8Array)
    expect(Array.from(binaryRpcArgs?.[0] as Uint8Array)).toEqual(Array.from(binary))

    // Channels unavailable to web clients are rejected over /rpc without reaching the handler.
    for (const channel of [
      'file:save-session-artifacts',
      'window:close',
      'uploads:stage-local-file'
    ]) {
      const blockedResponse = await fetch(`${base}/rpc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
      })
      expect(blockedResponse.status).toBe(404)
      expect(await blockedResponse.json()).toMatchObject({ ok: false })
    }
    expect(rpc.invoke).toHaveBeenCalledTimes(2)

    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/events?client=test-client`, {
      headers: { cookie, origin: base }
    })
    const secondSocket = new WebSocket(`ws://127.0.0.1:${server.port}/events?client=test-client`, {
      headers: { cookie, origin: base }
    })
    await new Promise<void>((resolve) => socket.once('open', resolve))
    await new Promise<void>((resolve) => secondSocket.once('open', resolve))
    const message = new Promise<string>((resolve) =>
      socket.once('message', (data) => resolve(data.toString()))
    )
    const project = {
      id: 'project-1',
      name: 'Test project',
      description: '',
      isExample: false,
      createdAt: 1,
      updatedAt: 1
    }
    applicationEvents.publish('project:created', project)
    expect(JSON.parse(await message)).toEqual({
      protocolVersion: WEB_RPC_PROTOCOL_VERSION,
      channel: 'project:created',
      payload: project
    })
    const socketClosed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    socket.close()
    await socketClosed
    const secondSocketClosed = new Promise<void>((resolve) =>
      secondSocket.once('close', () => resolve())
    )
    secondSocket.close()
    await secondSocketClosed

    await new Promise<void>((resolve, reject) => {
      const unauthenticatedSocket = new WebSocket(`ws://127.0.0.1:${server.port}/api/v1/events`)
      unauthenticatedSocket.once('open', () => reject(new Error('Unauthenticated socket opened.')))
      unauthenticatedSocket.once('error', () => undefined)
      unauthenticatedSocket.once('unexpected-response', (_request, response) => {
        expect(response.statusCode).toBe(401)
        response.resume()
        resolve()
      })
    })

    const publicSocket = new WebSocket(
      `ws://127.0.0.1:${server.port}/api/v1/events?token=test-token`
    )
    await new Promise<void>((resolve) => publicSocket.once('open', resolve))
    const publicMessages: unknown[] = []
    publicSocket.on('message', (data) => publicMessages.push(JSON.parse(data.toString())))
    applicationEvents.publish('acp:event', [
      {
        id: 'event-1',
        timestamp: 1,
        level: 'info',
        sessionId: 'session-1',
        kind: 'message',
        role: 'assistant',
        text: 'Hi'
      }
    ])
    applicationEvents.publish('acp:permission-request', {
      sessionId: 'session-1',
      requestId: 'permission-1',
      toolCallId: 'tool-1',
      title: 'Run command',
      options: []
    })
    await vi.waitFor(() => {
      expect(publicMessages).toEqual([
        {
          sequence: 1,
          runId: 'run-1',
          sessionId: 'session-1',
          projectId: 'project-1',
          type: 'run.event',
          data: {
            id: 'event-1',
            timestamp: 1,
            level: 'info',
            sessionId: 'session-1',
            kind: 'message',
            role: 'assistant',
            text: 'Hi'
          }
        },
        {
          sequence: 2,
          runId: 'run-1',
          sessionId: 'session-1',
          projectId: 'project-1',
          type: 'permission.requested',
          data: {
            sessionId: 'session-1',
            requestId: 'permission-1',
            toolCallId: 'tool-1',
            title: 'Run command',
            options: []
          }
        }
      ])
    })
    publicSocket.close()
  })

  it('disconnects event sockets before their outgoing backlog exceeds the byte limit', async () => {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      tasks: {
        subscribeProgress: () => () => undefined,
        resolveActiveRun: (sessionId: string) =>
          sessionId === 'session-1'
            ? { runId: 'run-1', sessionId, projectId: 'project-1' }
            : undefined
      } as never,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/v1/events?token=test-token`)
    await new Promise<void>((resolve) => socket.once('open', resolve))
    const closed = new Promise<'closed'>((resolve) => socket.once('close', () => resolve('closed')))
    const bufferedAmount = vi
      .spyOn(WebSocket.prototype, 'bufferedAmount', 'get')
      .mockReturnValue(Number.MAX_SAFE_INTEGER)

    applicationEvents.publish('acp:event', [
      {
        id: 'event-1',
        timestamp: 1,
        level: 'info',
        sessionId: 'session-1',
        kind: 'message',
        role: 'assistant',
        text: 'Backlogged event'
      }
    ])
    const outcome = await Promise.race([
      closed,
      new Promise<'still-open'>((resolve) => setTimeout(() => resolve('still-open'), 250))
    ])
    bufferedAmount.mockRestore()

    expect(outcome).toBe('closed')

    const oversizedSocket = new WebSocket(
      `ws://127.0.0.1:${server.port}/api/v1/events?token=test-token`
    )
    await new Promise<void>((resolve) => oversizedSocket.once('open', resolve))
    const oversizedClosed = new Promise<'closed'>((resolve) =>
      oversizedSocket.once('close', () => resolve('closed'))
    )
    applicationEvents.publish('acp:event', [
      {
        id: 'event-2',
        timestamp: 2,
        level: 'info',
        sessionId: 'session-1',
        kind: 'message',
        role: 'assistant',
        text: 'x'.repeat(17 * 1024 * 1024)
      }
    ])

    await expect(
      Promise.race([
        oversizedClosed,
        new Promise<'still-open'>((resolve) => setTimeout(() => resolve('still-open'), 250))
      ])
    ).resolves.toBe('closed')
  })

  it('keeps non-Task Session events off the public Task event stream', async () => {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      tasks: {
        subscribeProgress: () => () => undefined,
        resolveActiveRun: (sessionId: string) =>
          sessionId === 'session-1'
            ? { runId: 'run-1', sessionId, projectId: 'project-1' }
            : undefined
      } as never,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/v1/events?token=test-token`)
    await new Promise<void>((resolve) => socket.once('open', resolve))
    const outcome = new Promise<'leaked'>((resolve) =>
      socket.once('message', () => resolve('leaked'))
    )

    applicationEvents.publish('acp:event', [
      {
        id: 'desktop-event',
        timestamp: 1,
        level: 'info',
        sessionId: 'desktop-session',
        kind: 'message',
        role: 'assistant',
        text: 'Private desktop Session detail'
      }
    ])
    applicationEvents.publish('acp:permission-request', {
      sessionId: 'desktop-session',
      requestId: 'desktop-permission',
      toolCallId: 'desktop-tool',
      title: 'Private desktop permission',
      options: []
    })

    await expect(
      Promise.race([
        outcome,
        new Promise<'not-delivered'>((resolve) => setTimeout(() => resolve('not-delivered'), 50))
      ])
    ).resolves.toBe('not-delivered')
    socket.close()
  })

  it.each(['live', 'replayed'])(
    'preserves local attachment state and redacts it for remote Web in %s events',
    async (delivery) => {
      const server = await startTestWebHttpServer({
        host: '127.0.0.1',
        port: 0,
        token: 'test-token',
        staticRoot: '/unused',
        rpc: { channels: () => [], invoke: vi.fn() },
        externalAccess: {
          authorizeHttp: async () => accessOnlyExternalAccess(),
          authorizeWebSocket: async () => accessOnlyExternalAccess()
        },
        bootstrap: {
          appName: 'Open-Science',
          appVersion: 'test',
          configRoot: '/unused',
          platform: process.platform,
          versions: { node: process.versions.node }
        }
      })
      servers.push(server)
      const origin = `http://127.0.0.1:${server.port}`
      const channel = 'sessions:package-operation-changed'
      const packageAttachmentDraft = {
        baseRevision: 1,
        categories: [],
        files: [],
        markdown: 'Draft note'
      }
      const packageAttachments = { index: null, readOnly: false, markdown: 'Saved note' }
      const summary = { retainedFiles: [], metadataBytes: 42 }
      const state = {
        id: 'export-1',
        kind: 'export',
        state: 'awaiting-selection',
        progress: { phase: 'selecting' }
      } as const
      const payload = {
        ...state,
        packageAttachmentDraft,
        summary: { ...summary, packageAttachments }
      }
      const urls = await Promise.all(
        ['local', 'remote'].map(async (surface) => {
          const url = new URL('/events', origin)
          url.protocol = 'ws:'
          if (surface === 'local') url.searchParams.set('token', 'test-token')
          if (delivery === 'replayed') {
            const headers: HeadersInit =
              surface === 'local' ? { authorization: 'Bearer test-token' } : {}
            const response = await fetch(`${origin}/api/bootstrap`, { headers })
            expect(response.ok).toBe(true)
            const { eventStream } = (await response.json()) as {
              eventStream: { streamId: string; latestSequence: number }
            }
            url.searchParams.set('eventProtocol', String(WEB_EVENT_STREAM_PROTOCOL_VERSION))
            url.searchParams.set('stream', eventStream.streamId)
            url.searchParams.set('after', String(eventStream.latestSequence))
          }
          return url
        })
      )
      if (delivery === 'replayed') applicationEvents.publish(channel, payload)
      const sockets = urls.map((url) => new WebSocket(url))
      try {
        const frames = Promise.all(
          sockets.map(
            (socket) =>
              new Promise<unknown>((resolve, reject) => {
                socket.on('message', (data) => {
                  const frame = JSON.parse(data.toString())
                  if (frame.channel === channel) resolve(frame.payload)
                })
                socket.once('error', reject)
              })
          )
        )
        if (delivery === 'live') {
          await Promise.all(
            sockets.map(
              (socket) =>
                new Promise<void>((resolve, reject) => {
                  socket.once('open', resolve)
                  socket.once('error', reject)
                })
            )
          )
          applicationEvents.publish(channel, payload)
        }
        await expect(frames).resolves.toEqual([payload, { ...state, summary }])
      } finally {
        for (const socket of sockets) socket.terminate()
      }
    }
  )

  it('replays internal renderer events published while the Web client is disconnected', async () => {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      tasks: {
        subscribeProgress: () => () => undefined,
        resolveActiveRun: (sessionId: string) =>
          sessionId === 'session-1'
            ? { runId: 'run-1', sessionId, projectId: 'project-1' }
            : undefined
      } as never,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const bootstrap = (await (
      await fetch(`${base}/api/bootstrap`, {
        headers: { authorization: 'Bearer test-token' }
      })
    ).json()) as {
      eventStream: {
        protocolVersion: number
        streamId: string
        latestSequence: number
      }
    }
    expect(bootstrap.eventStream).toMatchObject({
      protocolVersion: WEB_EVENT_STREAM_PROTOCOL_VERSION,
      latestSequence: 0
    })

    const eventSocketUrl = (after: number): string => {
      const url = new URL(`${base.replace('http:', 'ws:')}/events`)
      url.searchParams.set('token', 'test-token')
      url.searchParams.set('client', 'replay-client')
      url.searchParams.set('eventProtocol', String(WEB_EVENT_STREAM_PROTOCOL_VERSION))
      url.searchParams.set('stream', bootstrap.eventStream.streamId)
      url.searchParams.set('after', String(after))
      return url.toString()
    }

    const staleSocketUrl = new URL(eventSocketUrl(0))
    staleSocketUrl.searchParams.set('eventProtocol', String(WEB_EVENT_STREAM_PROTOCOL_VERSION - 1))
    const staleSocket = new WebSocket(staleSocketUrl)
    const upgradeFrames: unknown[] = []
    staleSocket.on('message', (data) => upgradeFrames.push(JSON.parse(data.toString())))
    await expect(
      new Promise<number>((resolve) => staleSocket.once('close', (code) => resolve(code)))
    ).resolves.toBe(1002)
    expect(upgradeFrames).toEqual([
      {
        kind: 'resync-required',
        ...bootstrap.eventStream,
        reason: 'stream-changed'
      }
    ])

    const firstSocket = new WebSocket(eventSocketUrl(0))
    const firstMessage = new Promise<unknown>((resolve) =>
      firstSocket.once('message', (data) => resolve(JSON.parse(data.toString())))
    )
    await new Promise<void>((resolve) => firstSocket.once('open', resolve))
    await expect(firstMessage).resolves.toMatchObject({ kind: 'ready', latestSequence: 0 })
    const firstClosed = new Promise<void>((resolve) => firstSocket.once('close', () => resolve()))
    firstSocket.close()
    await firstClosed

    applicationEvents.publish('acp:permission-request', {
      sessionId: 'internal-session',
      requestId: 'permission-1',
      toolCallId: 'tool-1',
      title: 'Run command',
      options: []
    })
    applicationEvents.publish('settings:connector-runtime-changed', undefined)

    const replayed: unknown[] = []
    const bufferedAmount = vi
      .spyOn(WebSocket.prototype, 'bufferedAmount', 'get')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValue(16 * 1024 * 1024)
    const secondSocket = new WebSocket(eventSocketUrl(0))
    const replayCompleted = new Promise<'ready' | 'closed'>((resolve) => {
      secondSocket.on('message', (data) => {
        const message = JSON.parse(data.toString()) as { kind?: string }
        replayed.push(message)
        if (message.kind === 'ready') resolve('ready')
      })
      secondSocket.once('close', () => resolve('closed'))
    })
    await new Promise<void>((resolve) => secondSocket.once('open', resolve))
    const replayOutcome = await Promise.race([
      replayCompleted,
      new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 500))
    ])
    bufferedAmount.mockRestore()

    expect(replayOutcome).toBe('ready')
    expect(replayed).toEqual([
      expect.objectContaining({
        kind: 'event',
        sequence: 1,
        channel: 'acp:permission-request',
        payload: expect.objectContaining({ requestId: 'permission-1' })
      }),
      expect.objectContaining({
        kind: 'event',
        sequence: 2,
        channel: 'settings:connector-runtime-changed',
        payload: null
      }),
      expect.objectContaining({ kind: 'ready', latestSequence: 2 })
    ])
    secondSocket.close()

    const publicMessages: unknown[] = []
    const publicSocket = new WebSocket(
      `${base.replace('http:', 'ws:')}/api/v1/events?token=test-token`
    )
    publicSocket.on('message', (data) => publicMessages.push(JSON.parse(data.toString())))
    await new Promise<void>((resolve) => publicSocket.once('open', resolve))
    applicationEvents.publish('acp:permission-request', {
      sessionId: 'session-1',
      requestId: 'permission-live',
      toolCallId: 'tool-live',
      title: 'Run another command',
      options: []
    })
    await vi.waitFor(() => expect(publicMessages).toHaveLength(1))
    expect(publicMessages).toEqual([
      expect.objectContaining({
        type: 'permission.requested',
        data: expect.objectContaining({ requestId: 'permission-live' })
      })
    ])
    publicSocket.close()
  })

  it('does not replay event frames that predate a remote principal authorization', async () => {
    const authorizationFor = (request: IncomingMessage): ExternalWebAccessAuthorization =>
      accessOnlyExternalAccess(String(request.headers['x-test-principal']))
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      tasks: {
        subscribeProgress: () => () => undefined,
        resolveActiveRun: (sessionId: string) =>
          sessionId === 'task-session'
            ? { runId: 'run-1', sessionId, projectId: 'project-1' }
            : undefined
      } as never,
      externalAccess: {
        authorizeHttp: async (request) => authorizationFor(request),
        authorizeWebSocket: async (request) => authorizationFor(request)
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const bootstrapFor = async (
      principalId: string
    ): Promise<{ eventStream: { streamId: string; latestSequence: number } }> =>
      (await (
        await fetch(`${base}/api/bootstrap`, {
          headers: { 'x-test-principal': principalId }
        })
      ).json()) as { eventStream: { streamId: string; latestSequence: number } }
    const eventSocket = (
      pathname: '/events' | '/api/v1/events',
      principalId: string,
      streamId: string,
      after: number
    ): WebSocket => {
      const url = new URL(`${base.replace('http:', 'ws:')}${pathname}`)
      url.searchParams.set(
        'eventProtocol',
        String(
          pathname === '/events'
            ? WEB_EVENT_STREAM_PROTOCOL_VERSION
            : TASK_EVENT_STREAM_PROTOCOL_VERSION
        )
      )
      url.searchParams.set('stream', streamId)
      url.searchParams.set('after', String(after))
      return new WebSocket(url, { headers: { 'x-test-principal': principalId } })
    }
    const nextMessage = (socket: WebSocket): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error(`Timed out waiting for event frame from ${socket.url}.`)),
          500
        )
        socket.once('message', (data) => {
          clearTimeout(timeout)
          resolve(JSON.parse(data.toString()))
        })
      })

    const firstPrincipal = await bootstrapFor('principal-before-event')
    expect(firstPrincipal.eventStream.latestSequence).toBe(0)

    applicationEvents.publish('specialist:handoff-lifecycle-changed', {
      id: 'handoff',
      sessionId: 'task-session',
      sequence: 1,
      observedAt: 1,
      phase: 'switching',
      target: null,
      provenance: { originatingTurnId: 'turn', attachmentIds: [], artifactIds: [] }
    })
    applicationEvents.publish('acp:event', [
      {
        id: 'event-before-second-principal',
        timestamp: 1,
        level: 'info',
        sessionId: 'task-session',
        kind: 'message',
        role: 'assistant',
        text: 'Authorized-principal-only history'
      }
    ])

    const firstInternalSocket = eventSocket(
      '/events',
      'principal-before-event',
      firstPrincipal.eventStream.streamId,
      0
    )
    await expect(nextMessage(firstInternalSocket)).resolves.toMatchObject({
      kind: 'event',
      sequence: 1,
      channel: 'acp:event'
    })
    firstInternalSocket.close()

    const secondPrincipal = await bootstrapFor('principal-after-event')
    expect(secondPrincipal.eventStream.latestSequence).toBe(1)
    const secondInternalSocket = eventSocket(
      '/events',
      'principal-after-event',
      secondPrincipal.eventStream.streamId,
      0
    )
    const secondInternalMessage = await nextMessage(secondInternalSocket)
    secondInternalSocket.close()

    const publicReadyUrl = new URL(`${base.replace('http:', 'ws:')}/api/v1/events`)
    publicReadyUrl.searchParams.set('eventProtocol', String(TASK_EVENT_STREAM_PROTOCOL_VERSION))
    const publicReadySocket = new WebSocket(publicReadyUrl, {
      headers: { 'x-test-principal': 'principal-after-event' }
    })
    const publicReady = await nextMessage(publicReadySocket)
    expect(publicReady).toMatchObject({
      type: 'stream.ready',
      data: { latestSequence: 1, streamId: expect.any(String) }
    })
    publicReadySocket.close()

    const publicStreamId = (publicReady.data as { streamId: string }).streamId
    const secondPublicSocket = eventSocket(
      '/api/v1/events',
      'principal-after-event',
      publicStreamId,
      0
    )
    const secondPublicMessage = await nextMessage(secondPublicSocket)
    secondPublicSocket.close()

    expect([secondInternalMessage, secondPublicMessage]).toMatchObject([
      {
        kind: 'resync-required',
        reason: 'cursor-expired',
        latestSequence: 1
      },
      {
        type: 'stream.resync-required',
        data: { reason: 'cursor-expired', latestSequence: 1 }
      }
    ])
  })

  it('invalidates remote replay floors for one principal or the current authorization generation', async () => {
    const authorizationFor = (request: IncomingMessage): ExternalWebAccessAuthorization =>
      accessOnlyExternalAccess(String(request.headers['x-test-principal']))
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      externalAccess: {
        authorizeHttp: async (request) => authorizationFor(request),
        authorizeWebSocket: async (request) => authorizationFor(request)
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const bootstrapFor = async (
      principalId: string
    ): Promise<{ eventStream: { streamId: string; latestSequence: number } }> =>
      (await (
        await fetch(`${base}/api/bootstrap`, {
          headers: { 'x-test-principal': principalId }
        })
      ).json()) as { eventStream: { streamId: string; latestSequence: number } }
    const resumeFor = (
      principalId: string,
      streamId: string,
      after: number
    ): Promise<Record<string, unknown>> => {
      const url = new URL(`${base.replace('http:', 'ws:')}/events`)
      url.searchParams.set('eventProtocol', String(WEB_EVENT_STREAM_PROTOCOL_VERSION))
      url.searchParams.set('stream', streamId)
      url.searchParams.set('after', String(after))
      const socket = new WebSocket(url, { headers: { 'x-test-principal': principalId } })
      return new Promise((resolve) =>
        socket.once('message', (data) => {
          socket.close()
          resolve(JSON.parse(data.toString()))
        })
      )
    }
    const publishProject = (id: string): void =>
      applicationEvents.publish('project:created', {
        id,
        name: id,
        description: '',
        isExample: false,
        createdAt: 1,
        updatedAt: 1
      })

    const firstPrincipal = await bootstrapFor('principal-one')
    publishProject('project-1')
    const secondPrincipal = await bootstrapFor('principal-two')
    publishProject('project-2')

    server.closeExternalConnections('principal-one')
    await bootstrapFor('principal-one')

    await expect(
      resumeFor('principal-one', firstPrincipal.eventStream.streamId, 0)
    ).resolves.toMatchObject({ kind: 'resync-required', reason: 'cursor-expired' })
    await expect(
      resumeFor('principal-two', secondPrincipal.eventStream.streamId, 1)
    ).resolves.toMatchObject({ kind: 'event', sequence: 2 })

    server.closeExternalConnections()
    publishProject('project-3')
    await bootstrapFor('principal-two')

    await expect(
      resumeFor('principal-two', secondPrincipal.eventStream.streamId, 1)
    ).resolves.toMatchObject({ kind: 'resync-required', reason: 'cursor-expired' })
  })

  it('replays owned public Task events from the requested sequence', async () => {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      tasks: {
        subscribeProgress: () => () => undefined,
        resolveActiveRun: (sessionId: string) =>
          sessionId === 'task-session'
            ? { runId: 'run-1', sessionId, projectId: 'project-1' }
            : undefined
      } as never,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const baseUrl = new URL(`ws://127.0.0.1:${server.port}/api/v1/events`)
    baseUrl.searchParams.set('token', 'test-token')
    baseUrl.searchParams.set('eventProtocol', '1')
    const firstSocket = new WebSocket(baseUrl)
    const firstMessage = new Promise<unknown>((resolve) =>
      firstSocket.once('message', (data) => resolve(JSON.parse(data.toString())))
    )
    await new Promise<void>((resolve) => firstSocket.once('open', resolve))
    const ready = await Promise.race([
      firstMessage,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for public stream readiness.')), 250)
      )
    ])
    expect(ready).toMatchObject({
      type: 'stream.ready',
      data: { protocolVersion: 1, latestSequence: 0, streamId: expect.any(String) }
    })
    const streamId = (ready as { data: { streamId: string } }).data.streamId
    const firstClosed = new Promise<void>((resolve) => firstSocket.once('close', () => resolve()))
    firstSocket.close()
    await firstClosed

    applicationEvents.publish('acp:event', [
      {
        id: 'event-1',
        timestamp: 1,
        level: 'info',
        sessionId: 'task-session',
        kind: 'message',
        role: 'assistant',
        text: 'Task output'
      }
    ])

    const resumeUrl = new URL(baseUrl)
    resumeUrl.searchParams.set('stream', streamId)
    resumeUrl.searchParams.set('after', '0')
    const replayed: unknown[] = []
    const secondSocket = new WebSocket(resumeUrl)
    const replayReady = new Promise<void>((resolve) => {
      secondSocket.on('message', (data) => {
        const message = JSON.parse(data.toString())
        replayed.push(message)
        if (message.type === 'stream.ready') resolve()
      })
    })
    await replayReady

    expect(replayed).toEqual([
      {
        sequence: 1,
        runId: 'run-1',
        sessionId: 'task-session',
        projectId: 'project-1',
        type: 'run.event',
        data: {
          id: 'event-1',
          timestamp: 1,
          level: 'info',
          sessionId: 'task-session',
          kind: 'message',
          role: 'assistant',
          text: 'Task output'
        }
      },
      {
        type: 'stream.ready',
        data: { protocolVersion: 1, streamId, latestSequence: 1 }
      }
    ])
    secondSocket.close()
  })

  it('sends opt-in liveness frames on internal and public event sockets', async () => {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      eventHeartbeatIntervalMs: 10,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const bootstrap = (await (
      await fetch(`${base}/api/bootstrap`, {
        headers: { authorization: 'Bearer test-token' }
      })
    ).json()) as {
      eventStream: { streamId: string; latestSequence: number }
    }
    const internalUrl = new URL(`${base.replace('http:', 'ws:')}/events`)
    internalUrl.searchParams.set('token', 'test-token')
    internalUrl.searchParams.set('client', 'heartbeat-web')
    internalUrl.searchParams.set('eventProtocol', String(WEB_EVENT_STREAM_PROTOCOL_VERSION))
    internalUrl.searchParams.set('stream', bootstrap.eventStream.streamId)
    internalUrl.searchParams.set('after', String(bootstrap.eventStream.latestSequence))
    internalUrl.searchParams.set('liveness', '1')
    const publicUrl = new URL(`${base.replace('http:', 'ws:')}/api/v1/events`)
    publicUrl.searchParams.set('token', 'test-token')
    publicUrl.searchParams.set('client', 'heartbeat-sdk')
    publicUrl.searchParams.set('liveness', '1')
    const internalSocket = new WebSocket(internalUrl)
    const publicSocket = new WebSocket(publicUrl)
    const messages = (socket: WebSocket): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timed out waiting for heartbeat.')), 250)
        socket.on('message', (data) => {
          const parsed = JSON.parse(data.toString())
          if (parsed.kind === 'ready') return
          clearTimeout(timeout)
          resolve(parsed)
        })
      })

    await expect(Promise.all([messages(internalSocket), messages(publicSocket)])).resolves.toEqual([
      expect.objectContaining({
        kind: 'heartbeat',
        protocolVersion: WEB_EVENT_STREAM_PROTOCOL_VERSION,
        streamId: bootstrap.eventStream.streamId,
        latestSequence: bootstrap.eventStream.latestSequence
      }),
      expect.objectContaining({
        type: 'connection.heartbeat',
        data: { timestamp: expect.any(Number) }
      })
    ])
    internalSocket.close()
    publicSocket.close()
  })

  it('closes event sockets with a protocol error when a client sends data', async () => {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/events?token=test-token`)
    await new Promise<void>((resolve) => socket.once('open', resolve))
    const closed = new Promise<{ code: number; reason: string } | undefined>((resolve) => {
      const timeout = setTimeout(() => resolve(undefined), 500)
      socket.once('close', (code, reason) => {
        clearTimeout(timeout)
        resolve({ code, reason: reason.toString() })
      })
    })

    socket.send('unexpected inbound data')

    const outcome = await closed
    if (socket.readyState === WebSocket.OPEN) socket.close()
    expect(outcome).toEqual({ code: 1002, reason: 'Inbound messages are not supported' })
  })

  it('rejects event socket messages larger than the inbound payload budget', async () => {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/events?token=test-token`)
    socket.on('error', () => undefined)
    await new Promise<void>((resolve) => socket.once('open', resolve))
    const closed = new Promise<number | undefined>((resolve) => {
      const timeout = setTimeout(() => resolve(undefined), 500)
      socket.once('close', (code) => {
        clearTimeout(timeout)
        resolve(code)
      })
    })

    socket.send(Buffer.alloc(1_025))

    const outcome = await closed
    if (socket.readyState === WebSocket.OPEN) socket.close()
    expect(outcome).toBe(1009)
  })

  it('rejects Web RPC responses larger than the response byte budget', async () => {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: {
        channels: () => ['projects:list'],
        invoke: vi.fn().mockResolvedValue('x'.repeat(16 * 1024 * 1024))
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const response = await fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
    })

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      protocolVersion: WEB_RPC_PROTOCOL_VERSION,
      ok: false,
      error: {
        code: 'handler_error',
        message: 'RPC response exceeds the 16 MiB byte budget.'
      }
    })
  })

  it('exposes only versioned, schema-valid RPC contract channels', async () => {
    const rpc = {
      channels: () => ['projects:list', 'test:unsafe'],
      invoke: vi.fn(async () => ({ ok: true })),
      releaseClient: vi.fn(),
      dispose: vi.fn()
    }
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const headers = {
      authorization: 'Bearer test-token',
      'content-type': 'application/json'
    }

    const bootstrap = await fetch(`${base}/api/bootstrap`, { headers })
    expect(await bootstrap.json()).toMatchObject({
      rpcProtocolVersion: WEB_RPC_PROTOCOL_VERSION,
      rpcChannels: ['projects:list']
    })

    const unsafe = await fetch(`${base}/rpc/test%3Aunsafe`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
    })
    expect(unsafe.status).toBe(404)

    const malformed = await fetch(`${base}/rpc/projects%3Alist`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: 'not-an-array' })
    })
    expect(malformed.status).toBe(400)

    const incompatible = await fetch(`${base}/rpc/projects%3Alist`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION + 1, args: [] })
    })
    expect(incompatible.status).toBe(426)
    expect(rpc.invoke).not.toHaveBeenCalled()
  })

  it('releases each active client once when the server closes', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    const directSignals: AbortSignal[] = []
    const directInvoke = vi.fn(async (_channel, invocation) => {
      directSignals.push(invocation.callerLease.signal)
      return []
    })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc: {
        channels: () => ['projects:list'],
        invoke: vi.fn(),
        dispose: vi.fn()
      },
      applicationCommands: {
        localWeb: { commandNames: () => ['projects:list'], invoke: directInvoke },
        remoteWeb: { commandNames: () => [], rejectedCommandNames: () => [], invoke: vi.fn() }
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const firstSocket = new WebSocket(
      `ws://127.0.0.1:${server.port}/events?token=test-token&client=test-client`
    )
    const secondSocket = new WebSocket(
      `ws://127.0.0.1:${server.port}/events?token=test-token&client=test-client`
    )
    await Promise.all([
      new Promise<void>((resolve) => firstSocket.once('open', resolve)),
      new Promise<void>((resolve) => secondSocket.once('open', resolve))
    ])
    await fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'x-open-science-client': 'test-client'
      },
      body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
    })
    expect(directSignals[0]?.aborted).toBe(false)

    await server.close()
    servers.splice(servers.indexOf(server), 1)

    expect(directSignals[0]?.aborted).toBe(true)
  })

  it('bounds retained caller leases when one principal rotates HTTP client nonces', async () => {
    const callerSignals: AbortSignal[] = []
    const remoteInvoke = vi.fn(async (_channel, invocation) => {
      callerSignals.push(invocation.callerLease.signal)
      return []
    })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot: '/unused',
      rpc: {
        channels: () => ['projects:list'],
        invoke: vi.fn(),
        dispose: vi.fn()
      },
      applicationCommands: {
        localWeb: { commandNames: () => [], invoke: vi.fn() },
        remoteWeb: {
          commandNames: () => ['projects:list'],
          rejectedCommandNames: () => [],
          invoke: remoteInvoke
        }
      },
      externalAccess: {
        authorizeHttp: vi.fn().mockResolvedValue(accessOnlyExternalAccess('shared-principal')),
        authorizeWebSocket: vi.fn().mockResolvedValue(undefined)
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const responses: Response[] = []
    for (let index = 0; index < 65; index += 1) {
      responses.push(
        await fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-open-science-client': `rotated-client-${index}`
          },
          body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
        })
      )
    }

    expect(responses.every((response) => response.status === 200)).toBe(true)
    expect(callerSignals).toHaveLength(65)
    expect(callerSignals.some((signal) => signal.aborted)).toBe(true)
  })

  it('rejects malformed or repeated HTTP client nonces before invoking a command', async () => {
    const invoke = vi.fn().mockResolvedValue([])
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: { channels: () => ['projects:list'], invoke },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const body = JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
    const postWithClientHeader = (clientHeader: string | string[]): Promise<number> =>
      new Promise<number>((resolve, reject) => {
        const request = httpRequest(
          {
            host: '127.0.0.1',
            port: server.port,
            path: '/rpc/projects%3Alist',
            method: 'POST',
            headers: {
              authorization: 'Bearer test-token',
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(body)),
              'x-open-science-client': clientHeader
            }
          },
          (response) => {
            response.resume()
            response.once('end', () => resolve(response.statusCode ?? 0))
          }
        )
        request.once('error', reject)
        request.end(body)
      })

    expect(
      await Promise.all([
        postWithClientHeader('x'.repeat(65)),
        postWithClientHeader('client with spaces'),
        postWithClientHeader(['first-client', 'second-client'])
      ])
    ).toEqual([400, 400, 400])
    expect(invoke).not.toHaveBeenCalled()
  })

  it('rejects malformed WebSocket client nonces during the HTTP upgrade', async () => {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(
        `ws://127.0.0.1:${server.port}/events?token=test-token&client=invalid%20client`
      )
      socket.once('open', () => {
        socket.close()
        reject(new Error('WebSocket with malformed client nonce opened.'))
      })
      socket.once('error', () => undefined)
      socket.once('unexpected-response', (_request, response) => {
        expect(response.statusCode).toBe(400)
        response.resume()
        resolve()
      })
    })
  })

  it('does not retain external socket metadata after client capacity rejects an upgrade', async () => {
    const close = vi.spyOn(WebSocket.prototype, 'close')
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot: '/unused',
      webClientRetention: { maxClientsPerPrincipal: 1 },
      rpc: { channels: () => [], invoke: vi.fn() },
      externalAccess: {
        authorizeHttp: vi.fn().mockResolvedValue('denied'),
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'shared-principal',
          isCurrent: () => true
        })
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const retained = new WebSocket(`ws://127.0.0.1:${server.port}/events?client=retained-client`)
    await new Promise<void>((resolve) => retained.once('open', resolve))
    const rejected = new WebSocket(`ws://127.0.0.1:${server.port}/events?client=rejected-client`)

    await new Promise<void>((resolve) => {
      rejected.once('close', (code) => {
        expect(code).toBe(1013)
        resolve()
      })
    })
    const retainedClosed = new Promise<void>((resolve) => retained.once('close', () => resolve()))
    server.closeExternalConnections('shared-principal')
    await retainedClosed

    expect(
      close.mock.calls.filter(
        ([code, reason]) => code === 1008 && reason === 'Remote access revoked'
      )
    ).toHaveLength(1)
  })

  it.each([false, true])(
    'releases a caller when its pending HTTP request closes (event socket: %s)',
    async (withEventSocket) => {
      let markInvocationStarted: (() => void) | undefined
      const invocationStarted = new Promise<void>((resolve) => {
        markInvocationStarted = resolve
      })
      let finishInvocation: (() => void) | undefined
      const invocationGate = new Promise<void>((resolve) => {
        finishInvocation = resolve
      })
      let callerSignal: AbortSignal | undefined
      const directInvoke = vi.fn(async (_channel, invocation) => {
        callerSignal = invocation.callerLease.signal
        markInvocationStarted?.()
        await invocationGate
        return []
      })
      const server = await startTestWebHttpServer({
        host: '127.0.0.1',
        port: 0,
        token: 'test-token',
        staticRoot: '/unused',
        rpc: { channels: () => ['projects:list'], invoke: vi.fn() },
        applicationCommands: {
          localWeb: { commandNames: () => ['projects:list'], invoke: directInvoke },
          remoteWeb: { commandNames: () => [], rejectedCommandNames: () => [], invoke: vi.fn() }
        },
        bootstrap: {
          appName: 'Open-Science',
          appVersion: '0.0.0',
          configRoot: '/fake/root',
          platform: 'test',
          versions: { electron: '1', chrome: '1', node: '1' }
        }
      })
      servers.push(server)
      let socket: WebSocket | undefined
      if (withEventSocket) {
        socket = new WebSocket(`ws://127.0.0.1:${server.port}/events?client=http-only-client`, {
          headers: { authorization: 'Bearer test-token' }
        })
        await new Promise<void>((resolve, reject) => {
          socket!.once('open', () => resolve())
          socket!.once('error', reject)
        })
      }
      const request = httpRequest({
        host: '127.0.0.1',
        port: server.port,
        path: '/rpc/projects%3Alist',
        method: 'POST',
        headers: {
          authorization: 'Bearer test-token',
          'content-type': 'application/json',
          'x-open-science-client': 'http-only-client'
        }
      })
      request.once('error', () => undefined)
      request.end(JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] }))
      await invocationStarted

      try {
        if (socket) {
          const closed = new Promise<void>((resolve) => socket!.once('close', () => resolve()))
          socket.close()
          await closed
          expect(callerSignal?.aborted).toBe(false)
        }
        request.destroy()
        await vi.waitFor(() => expect(callerSignal?.aborted).toBe(true))
      } finally {
        socket?.close()
        request.destroy()
        finishInvocation?.()
      }
    }
  )

  it('releases an HTTP-only caller after its idle retention window', async () => {
    let callerSignal: AbortSignal | undefined
    const directInvoke = vi.fn(async (_channel, invocation) => {
      callerSignal = invocation.callerLease.signal
      return []
    })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      webClientRetention: { httpIdleTtlMs: 20 },
      rpc: { channels: () => ['projects:list'], invoke: vi.fn() },
      applicationCommands: {
        localWeb: { commandNames: () => ['projects:list'], invoke: directInvoke },
        remoteWeb: { commandNames: () => [], rejectedCommandNames: () => [], invoke: vi.fn() }
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const response = await fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'x-open-science-client': 'http-only-client'
      },
      body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
    })

    expect(response.status).toBe(200)
    expect(callerSignal?.aborted).toBe(false)
    await vi.waitFor(() => expect(callerSignal?.aborted).toBe(true))
  })

  it('shares remote Task and RPC client capacity and retires the Task caller after idle', async () => {
    let commandSignal: AbortSignal | undefined
    let finish!: () => void
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    const tasks = new HeadlessTaskApi({
      commands: {
        commandNames: () => [],
        invoke: async (_name, { callerLease }) => {
          if (!commandSignal) {
            commandSignal = callerLease.signal
            await gate
          }
          return []
        }
      },
      agent: {} as never
    })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot: '/unused',
      tasks,
      webClientRetention: { maxClientsPerPrincipal: 1, httpIdleTtlMs: 20 },
      externalAccess: {
        authorizeHttp: async () => accessOnlyExternalAccess(),
        authorizeWebSocket: async () => undefined
      },
      rpc: { channels: () => ['projects:list'], invoke: async () => [] },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: 'test',
        configRoot: '/unused',
        platform: 'test',
        versions: { node: 'test' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const rpc = (client: string): Promise<Response> =>
      fetch(base + '/rpc/projects%3Alist', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-open-science-client': client },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
      })
    const first = fetch(base + '/api/v1/projects', {
      headers: { 'x-open-science-client': 'first' }
    })
    try {
      await vi.waitFor(() => expect(commandSignal).toBeDefined())
      expect((await rpc('first')).status).toBe(200)
      expect((await rpc('second')).status).toBe(429)
      const busy = await fetch(base + '/api/v1/projects', {
        headers: { 'x-open-science-client': 'second' }
      })
      expect(busy.status).toBe(429)
      expect(await busy.json()).toMatchObject({ error: { code: 'client_busy' } })
      expect(commandSignal?.aborted).toBe(false)
      finish()
      expect((await first).status).toBe(200)
      await vi.waitFor(() => expect(commandSignal?.aborted).toBe(true))
      expect((await rpc('second')).status).toBe(200)
    } finally {
      finish()
      await first
      await tasks.dispose()
    }
  })

  it('bounds close when an active HTTP request does not finish', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    let markInvocationStarted: (() => void) | undefined
    const invocationStarted = new Promise<void>((resolve) => {
      markInvocationStarted = resolve
    })
    let releaseInvocation: (() => void) | undefined
    const invocationGate = new Promise<void>((resolve) => {
      releaseInvocation = resolve
    })
    let callerSignal: AbortSignal | undefined
    const directInvoke = vi.fn(async (_channel, invocation) => {
      callerSignal = invocation.callerLease.signal
      markInvocationStarted?.()
      await invocationGate
      return []
    })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc: {
        channels: () => ['projects:list'],
        invoke: vi.fn(),
        dispose: vi.fn()
      },
      applicationCommands: {
        localWeb: { commandNames: () => ['projects:list'], invoke: directInvoke },
        remoteWeb: { commandNames: () => [], rejectedCommandNames: () => [], invoke: vi.fn() }
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const request = httpRequest({
      host: '127.0.0.1',
      port: server.port,
      path: '/rpc/projects%3Alist',
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        connection: 'close',
        'content-type': 'application/json',
        'x-open-science-client': 'test-client'
      }
    })
    request.on('error', () => undefined)
    request.end(JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] }))
    await invocationStarted

    const closePromise = server.close()
    const closeOutcome = await Promise.race([
      closePromise.then(() => 'closed' as const),
      new Promise<'timed-out'>((resolve) => setTimeout(() => resolve('timed-out'), 250))
    ])

    releaseInvocation?.()
    await closePromise
    request.destroy()
    servers.splice(servers.indexOf(server), 1)

    expect(closeOutcome).toBe('closed')
    expect(callerSignal?.aborted).toBe(true)
  })

  it('passes pairing authority only for trusted-browser Web RPC calls', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    const rpc = {
      channels: () => ['remote-access:get-snapshot'],
      invoke: vi.fn(async () => ({ canManagePairing: true })),
      releaseClient: vi.fn(),
      dispose: vi.fn()
    }
    const authorizeHttp = vi.fn().mockResolvedValue(authorizedExternalAccess())
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot,
      rpc,
      externalAccess: {
        authorizeHttp,
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'trusted-browser',
          isCurrent: () => true
        })
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const response = await fetch(
      `http://127.0.0.1:${server.port}/rpc/remote-access%3Aget-snapshot`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-open-science-client': 'trusted-phone'
        },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
      }
    )

    expect(response.status).toBe(200)
    expect(rpc.invoke).toHaveBeenCalledWith(
      'remote-access:get-snapshot',
      expect.objectContaining({
        clientId: 'trusted-browser:trusted-phone',
        location: 'remote',
        authorities: ['manage-remote-pairing']
      }),
      []
    )

    authorizeHttp.mockResolvedValueOnce(accessOnlyExternalAccess())
    const oneTimeResponse = await fetch(
      `http://127.0.0.1:${server.port}/rpc/remote-access%3Aget-snapshot`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-open-science-client': 'one-time-phone'
        },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
      }
    )

    expect(oneTimeResponse.status).toBe(200)
    expect(rpc.invoke).toHaveBeenLastCalledWith(
      'remote-access:get-snapshot',
      expect.objectContaining({
        clientId: 'one-time-session:one-time-phone',
        location: 'remote',
        authorities: []
      }),
      []
    )
  })

  it('rejects a remote HTTP request when authorization expires while authorization is pending', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    let markAuthorizationStarted: () => void = () => undefined
    const authorizationStarted = new Promise<void>((resolve) => {
      markAuthorizationStarted = resolve
    })
    let resolveAuthorization: (authorization: ExternalWebAccessAuthorization) => void = () =>
      undefined
    const authorization = new Promise<ExternalWebAccessAuthorization>((resolve) => {
      resolveAuthorization = resolve
    })
    let current = true
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      externalAccess: {
        authorizeHttp: vi.fn(() => {
          markAuthorizationStarted()
          return authorization
        }),
        authorizeWebSocket: vi.fn().mockResolvedValue(undefined)
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const response = fetch(`http://127.0.0.1:${server.port}/api/bootstrap`)
    await authorizationStarted
    current = false
    resolveAuthorization({
      kind: 'authorized-pairing-manager',
      principalId: 'trusted-browser',
      isCurrent: () => current
    })

    expect((await response).status).toBe(401)
  })

  it('does not execute remote RPC or Task API requests after their authorization expires', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    let authorizationGeneration = 0
    const authorizeHttp = vi.fn(async () => {
      const authorizedGeneration = authorizationGeneration
      return {
        kind: 'authorized-pairing-manager' as const,
        principalId: 'trusted-browser',
        isCurrent: () => authorizedGeneration === authorizationGeneration
      }
    })
    const rpc = {
      channels: () => ['acp:get-state'],
      invoke: vi.fn(async () => ({ ok: true })),
      releaseClient: vi.fn(),
      dispose: vi.fn()
    }
    const taskContexts: CallerContext[] = []
    const runWithCapturedCallerContext = <Result>(
      context: CallerContext,
      operation: () => Result
    ): Result => {
      taskContexts.push(context)
      return operation()
    }
    const tasks = {
      runWithCallerContext: runWithCapturedCallerContext,
      subscribeProgress: () => () => undefined,
      listProjects: vi.fn(),
      createProject: vi.fn(),
      updateProject: vi.fn(),
      listSessions: vi.fn(),
      getSession: vi.fn(),
      startRun: vi.fn(async () => ({
        id: 'run-1',
        sessionId: 'session-1',
        projectId: 'project-1',
        cwd: '/workspace/research',
        status: 'running' as const,
        startedAt: 1,
        artifacts: [],
        preferredComputeHostIds: []
      })),
      getRun: vi.fn(),
      cancelRun: vi.fn(),
      listArtifacts: vi.fn(),
      acquireArtifact: vi.fn()
    }
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot,
      rpc,
      tasks,
      externalAccess: {
        authorizeHttp,
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'trusted-browser',
          isCurrent: () => true
        })
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const postAfterExpiringAuthorization = async (
      pathname: string,
      body: unknown,
      expectedAuthorizationCalls: number
    ): Promise<number> => {
      const request = httpRequest({
        host: '127.0.0.1',
        port: server.port,
        path: pathname,
        method: 'POST',
        headers: {
          host: 'remote.example.test',
          origin: 'https://remote.example.test',
          'content-type': 'application/json'
        }
      })
      const response = new Promise<number>((resolve, reject) => {
        request.once('response', (incoming) => {
          incoming.resume()
          incoming.once('end', () => resolve(incoming.statusCode ?? 0))
        })
        request.once('error', reject)
      })
      request.flushHeaders()
      await vi.waitFor(() =>
        expect(authorizeHttp).toHaveBeenCalledTimes(expectedAuthorizationCalls)
      )
      authorizationGeneration += 1
      request.end(JSON.stringify(body))
      return response
    }

    expect(
      await postAfterExpiringAuthorization(
        '/rpc/acp%3Aget-state',
        { protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] },
        1
      )
    ).toBe(401)
    expect(rpc.invoke).not.toHaveBeenCalled()

    expect(
      await postAfterExpiringAuthorization(
        '/api/v1/runs',
        { project: 'project-1', prompt: 'Research this.' },
        2
      )
    ).toBe(401)
    expect(tasks.startRun).not.toHaveBeenCalled()
    expect(await postAfterExpiringAuthorization('/api/v1/runs/run-1/cancel', {}, 3)).toBe(401)
    expect(tasks.cancelRun).not.toHaveBeenCalled()
    const taskContext = taskContexts[0]
    expect(taskContext).toMatchObject({
      surface: 'task',
      location: 'remote',
      principalKind: 'automation',
      actionOrigin: 'automation'
    })
    expect(taskContext?.isAuthorizationCurrent()).toBe(false)
  })

  it.each(['success', 'error'] as const)(
    'TB-05 suppresses a delayed remote %s after revocation',
    async (outcome) => {
      let current = true
      let started!: () => void
      const entered = new Promise<void>((resolve) => {
        started = resolve
      })
      let finish!: () => void
      const pending = new Promise<void>((resolve) => {
        finish = resolve
      })
      const invoke = vi.fn(async () => {
        started()
        await pending
        if (outcome === 'error')
          throw new ApplicationCommandError('command-failed', 'private-result-marker')
        return { content: 'private-result-marker' }
      })
      const server = await startTestWebHttpServer({
        host: '127.0.0.1',
        port: 0,
        token: 'local-token',
        staticRoot: '/unused',
        rpc: { channels: () => ['projects:list'], invoke },
        externalAccess: {
          authorizeHttp: async () => ({
            kind: 'authorized',
            principalId: 'paired-browser',
            isCurrent: () => current
          }),
          authorizeWebSocket: async () => undefined
        },
        bootstrap: {
          appName: 'Open-Science',
          appVersion: '0.0.0',
          configRoot: '/fake/root',
          platform: 'test',
          versions: { electron: '1', chrome: '1', node: '1' }
        }
      })
      servers.push(server)
      const responsePromise = fetch(`http://127.0.0.1:${server.port}/rpc/projects%3Alist`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
      })
      await entered
      current = false
      finish()
      const response = await responsePromise
      expect.soft(response.status).toBe(401)
      expect(await response.text()).not.toContain('private-result-marker')
      expect(invoke).toHaveBeenCalledOnce()
    }
  )

  it.each(['doctor', 'projects', 'project-error'])(
    'withholds a delayed Task response after revocation: %s',
    async (route) => {
      let current = true
      let markDoctorStarted!: () => void
      const doctorStarted = new Promise<void>((resolve) => {
        markDoctorStarted = resolve
      })
      let finishDoctor!: () => void
      const doctorPending = new Promise<void>((resolve) => {
        finishDoctor = resolve
      })
      const operation = vi.fn(async () => {
        markDoctorStarted()
        await doctorPending
        if (route === 'project-error')
          throw new TaskApiError('invalid_request', 'private-result-marker')
        return { ready: true, checks: {}, next: [], private: 'private-result-marker' }
      })
      const server = await startTestWebHttpServer({
        host: '127.0.0.1',
        port: 0,
        token: 'local-token',
        staticRoot: '/unused',
        rpc: { channels: () => [], invoke: vi.fn() },
        tasks: {
          runWithCallerContext: (_context: CallerContext, operation: () => unknown) => operation(),
          subscribeProgress: () => () => undefined,
          doctor: operation,
          listProjects: operation
        } as never,
        externalAccess: {
          authorizeHttp: async () => ({
            kind: 'authorized' as const,
            principalId: 'paired-browser',
            isCurrent: () => current
          }),
          authorizeWebSocket: async () => undefined
        },
        bootstrap: {
          appName: 'Open-Science',
          appVersion: '0.0.0',
          configRoot: '/fake/root',
          platform: 'test',
          versions: { electron: '1', chrome: '1', node: '1' }
        }
      })
      servers.push(server)

      const responsePromise = fetch(
        `http://127.0.0.1:${server.port}/api/v1/${route === 'doctor' ? 'doctor' : 'projects'}`
      )
      await doctorStarted
      current = false
      finishDoctor()

      const response = await responsePromise
      expect(response.status).toBe(401)
      expect(await response.text()).not.toContain('private-result-marker')
      expect(operation).toHaveBeenCalledOnce()
    }
  )

  it('grants manual source search to launched and paired browsers while preserving the RPC credential boundary', async () => {
    const channel = 'literature:search-source'
    const openLoginBrowser = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined)
    const invoke = vi.fn().mockResolvedValue({})
    const authorizeHttp = vi
      .fn()
      .mockResolvedValueOnce(accessOnlyExternalAccess())
      .mockResolvedValue({ ...accessOnlyExternalAccess(), pairedBrowser: true })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      openLoginBrowser,
      staticRoot: '/unused',
      rpc: { channels: () => [channel], invoke },
      externalAccess: { authorizeHttp, authorizeWebSocket: async () => undefined },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: 'test',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { node: 'test' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const launch = await fetch(base + '/api/open-local-browser', {
      method: 'POST',
      headers: { authorization: 'Bearer local-token' }
    })
    expect(await launch.json()).toEqual({ opened: true })
    const ticketUrl = openLoginBrowser.mock.calls[0][0]
    const login = await fetch(ticketUrl, { redirect: 'manual' })
    expect(login.status).toBe(302)
    expect(login.headers.get('location')).toBe('/')
    expect(login.headers.getSetCookie()).toContainEqual(
      expect.stringContaining('Path=/rpc/' + encodeURIComponent(channel))
    )
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ')
    expect((await fetch(ticketUrl, { redirect: 'manual' })).status).toBe(403)
    for (const [headers, authorities] of [
      [{ authorization: 'Bearer local-token' }, []],
      [{ cookie: 'open_science_web_token=local-token' }, []],
      [{ cookie }, ['manual-literature-search']],
      [{ authorization: 'Bearer local-token', cookie }, []],
      [{}, []],
      [{}, ['manual-literature-search']]
    ] as const) {
      const response = await fetch(
        `http://127.0.0.1:${server.port}/rpc/${encodeURIComponent(channel)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({
            protocolVersion: WEB_RPC_PROTOCOL_VERSION,
            args: [{ source: 'pubmed', query: 'sleep' }]
          })
        }
      )
      expect(response.status).toBe(200)
      expect(invoke).toHaveBeenLastCalledWith(
        channel,
        expect.objectContaining({ authorities }),
        expect.any(Array)
      )
    }
  })

  it.each([true, false, undefined])(
    'advertises and dispatches dictation only when enabled: %s',
    async (dictationAvailable) => {
      const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
      roots.push(staticRoot)
      const invoke = vi.fn(async () => undefined)
      const dictationChannels = [
        'local-models:prepare-transcription',
        'local-models:transcribe',
        'local-models:cancel-transcription'
      ]
      const modelChannels = ['local-models:get-snapshot', 'local-models:install']
      const server = await startTestWebHttpServer({
        host: '127.0.0.1',
        port: 0,
        token: 'local-token',
        staticRoot,
        dictationAvailable,
        rpc: { channels: () => [...dictationChannels, ...modelChannels], invoke },
        bootstrap: {
          appName: 'Open-Science',
          appVersion: '0.0.0',
          configRoot: '/fake/root',
          platform: 'linux',
          versions: { electron: '1', chrome: '1', node: '1' }
        }
      })
      servers.push(server)
      const origin = `http://127.0.0.1:${server.port}`
      const cookie = 'open_science_web_token=local-token'
      const bootstrap = await fetch(`${origin}/api/bootstrap`, {
        headers: { cookie }
      })
      expect(bootstrap.status).toBe(200)
      const advertised = (await bootstrap.json()).rpcChannels as string[]
      const enabled = dictationAvailable === true
      expect(advertised).toEqual(enabled ? [...dictationChannels, ...modelChannels] : modelChannels)
      for (const channel of dictationChannels) {
        const result = await fetch(`${origin}/rpc/${encodeURIComponent(channel)}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin,
            cookie,
            'x-open-science-dictation-page': '00000000-0000-4000-8000-000000000001'
          },
          body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
        })
        expect(result.status, channel).toBe(enabled ? 200 : 403)
      }
      expect(invoke).toHaveBeenCalledTimes(enabled ? dictationChannels.length : 0)
    }
  )

  it('keeps host-management RPC local while preserving the local Web client', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    const localOnlyChannels = [...REMOTE_LOCAL_ONLY_RPC_CHANNELS]
    const remotelyAvailableChannel = 'projects:list'
    const rpcChannels = [...localOnlyChannels, remotelyAvailableChannel]
    const localInvoke = vi.fn(async () => ({ installed: true }))
    const remoteInvoke = vi.fn(async () => ({ projects: [] }))
    const rpc = {
      channels: () => rpcChannels,
      invoke: vi.fn(),
      releaseClient: vi.fn(),
      dispose: vi.fn()
    }
    const authorizeHttp = vi.fn().mockResolvedValue(authorizedExternalAccess())
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot,
      dictationAvailable: true,
      rpc,
      applicationCommands: {
        localWeb: { commandNames: () => rpcChannels, invoke: localInvoke },
        remoteWeb: {
          commandNames: () => [remotelyAvailableChannel],
          rejectedCommandNames: () => localOnlyChannels,
          invoke: remoteInvoke
        }
      },
      externalAccess: {
        authorizeHttp,
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'trusted-browser',
          isCurrent: () => true
        })
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const rpcUrl = (channel: string): string =>
      `http://127.0.0.1:${server.port}/rpc/${encodeURIComponent(channel)}`
    const bootstrapUrl = `http://127.0.0.1:${server.port}/api/bootstrap`

    for (const channel of [
      'settings:login-isolated-claude',
      'settings:login-isolated-claude-browser',
      'settings:logout-isolated-claude',
      'settings:login-isolated-codex',
      'settings:logout-isolated-codex',
      'settings:login-shared-claude',
      'settings:logout-shared-claude',
      'storage:inspect-data-root',
      'storage:validate-data-root',
      'local-fs:get-roots',
      'local-fs:list-dir',
      'local-fs:open-path',
      'local-fs:read-preview',
      'local-fs:reveal',
      'uploads:stage-local-path'
    ]) {
      expect(REMOTE_LOCAL_ONLY_RPC_CHANNELS, channel).toContain(channel)
    }
    const remoteBootstrap = await fetch(bootstrapUrl)
    expect(remoteBootstrap.status).toBe(200)
    const remoteBootstrapBody = await remoteBootstrap.json()
    expect(remoteBootstrapBody).toMatchObject({
      rpcChannels: [remotelyAvailableChannel],
      restrictedRpcChannels: localOnlyChannels
    })
    expect(remoteBootstrapBody).not.toHaveProperty('configRoot')

    const localBootstrap = await fetch(bootstrapUrl, {
      headers: { authorization: 'Bearer local-token' }
    })
    expect(localBootstrap.status).toBe(200)
    expect(await localBootstrap.json()).toMatchObject({
      configRoot: '/fake/root',
      rpcChannels,
      restrictedRpcChannels: []
    })

    authorizeHttp.mockRejectedValueOnce(
      new Error('EACCES: /Users/private/.open-science/remote-access.json')
    )
    const failedBootstrap = await fetch(bootstrapUrl)
    expect(failedBootstrap.status).toBe(500)
    expect(await failedBootstrap.json()).toEqual({ error: 'Internal server error' })

    for (const channel of localOnlyChannels) {
      const remoteResponse = await fetch(rpcUrl(channel), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
      })
      expect(remoteResponse.status, channel).toBe(403)
      expect(await remoteResponse.json(), channel).toEqual({
        protocolVersion: WEB_RPC_PROTOCOL_VERSION,
        ok: false,
        error: {
          code: 'method_not_found',
          message: `Channel only available from the local app: ${channel}`
        }
      })
    }
    expect(remoteInvoke).not.toHaveBeenCalled()
    expect(rpc.invoke).not.toHaveBeenCalled()

    const callDictation = (
      headers: Record<string, string>,
      args: unknown[] = []
    ): Promise<Response> =>
      fetch(rpcUrl('local-models:prepare-transcription'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args })
      })
    const browserHeaders = {
      origin: new URL(bootstrapUrl).origin,
      cookie: 'open_science_web_token=local-token',
      'x-open-science-dictation-page': '00000000-0000-4000-8000-000000000001'
    }
    for (const overrides of [
      { origin: 'https://elsewhere.invalid' },
      { origin: '' },
      { cookie: '' },
      { 'x-open-science-dictation-page': '' },
      { 'x-forwarded-for': '192.0.2.1' }
    ] as Record<string, string>[]) {
      expect((await callDictation({ ...browserHeaders, ...overrides })).status).toBe(403)
    }
    expect((await callDictation(browserHeaders, ['x'.repeat(1024)])).status).toBe(413)
    expect(localInvoke).not.toHaveBeenCalled()
    expect((await callDictation(browserHeaders)).status).toBe(200)
    expect(localInvoke).toHaveBeenCalledWith(
      'local-models:prepare-transcription',
      expect.objectContaining({
        callerContext: expect.objectContaining({
          surface: 'web',
          location: 'local',
          dictationPage: browserHeaders['x-open-science-dictation-page']
        })
      })
    )
    localInvoke.mockClear()

    const localResponse = await fetch(rpcUrl('cli:install'), {
      method: 'POST',
      headers: {
        authorization: 'Bearer local-token',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
    })
    expect(localResponse.status).toBe(200)
    expect(localInvoke).toHaveBeenCalledOnce()
    for (const [headers, authorities] of [
      [{ authorization: 'Bearer local-token' }, ['import-local-package-path']],
      [{ cookie: 'open_science_web_token=local-token' }, []],
      [{ authorization: 'Bearer local-token', origin: `http://127.0.0.1:${server.port}` }, []]
    ] as const) {
      const imported = await fetch(rpcUrl('sessions:import-package'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({
          protocolVersion: WEB_RPC_PROTOCOL_VERSION,
          args: [{ projectName: 'New' }, '/backups/session.science', { nonInteractive: true }]
        })
      })
      expect(imported.status).toBe(200)
      expect(localInvoke).toHaveBeenLastCalledWith(
        'sessions:import-package',
        expect.objectContaining({
          callerContext: expect.objectContaining({ authorities })
        })
      )
    }
    expect(rpc.invoke).not.toHaveBeenCalled()
  })

  it('keeps Notebook continuation out of Web RPC for every local credential kind', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    const channel = 'acp:continue-notebook-execution'
    const invoke = vi.fn(async () => ({ accepted: true }))
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot,
      rpc: { channels: () => [channel], invoke: vi.fn(), releaseClient: vi.fn(), dispose: vi.fn() },
      applicationCommands: {
        localWeb: { commandNames: () => [channel], invoke },
        remoteWeb: { commandNames: () => [], rejectedCommandNames: () => [], invoke: vi.fn() }
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const url = `http://127.0.0.1:${server.port}`
    const call = (headers: Record<string, string>, suffix = ''): Promise<Response> =>
      fetch(`${url}/rpc/${encodeURIComponent(channel)}${suffix}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({
          protocolVersion: WEB_RPC_PROTOCOL_VERSION,
          args: [{ projectId: 'p1', sessionId: 's1', refusalId: 'r1', text: 'Continue.' }]
        })
      })
    for (const response of [
      await call({ cookie: 'open_science_web_token=local-token', origin: url }),
      await call({ authorization: 'Bearer local-token' }),
      await call({}, '?token=local-token')
    ]) {
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { code: 'method_not_found' }
      })
    }
    expect(invoke).not.toHaveBeenCalled()
  })

  it('pins the remote Web Notebook capability matrix', () => {
    const channelsFor = (prefix: string): string[] =>
      Object.entries(WEB_INVOKE_CHANNELS)
        .filter(([path]) => path.startsWith(prefix))
        .map(([, channel]) => channel)

    const notebookChannels = channelsFor('notebook.')
    const environmentChannels = channelsFor('notebookEnv.')
    const runtimeChannels = channelsFor('runtime.')
    const localOnly = (channels: string[]): string[] =>
      channels.filter((channel) => REMOTE_LOCAL_ONLY_RPC_CHANNELS.has(channel))

    expect(localOnly(notebookChannels)).toEqual([
      'notebook:export-ipynb',
      'notebook:export-ipynb-all',
      'notebook:process-monitor',
      'notebook:terminate-monitored-process'
    ])
    expect(
      notebookChannels.filter((channel) => !localOnly(notebookChannels).includes(channel))
    ).toEqual([
      'notebook:abort-code-cell',
      'notebook:append-code-cell',
      'notebook:background-tasks',
      'notebook:begin-code-cell',
      'notebook:cancel-background-run',
      'notebook:execute',
      'notebook:finish-code-cell',
      'notebook:background-run',
      'notebook:memory-policy-state',
      'notebook:project-activity',
      'notebook:project-resources',
      'notebook:reference',
      'notebook:resource-release',
      'notebook:inspect-namespace',
      'notebook:read-input-preview',
      'notebook:release-session-resources',
      'notebook:restart',
      'notebook:retry-resource-release',
      'notebook:run-cell',
      'notebook:run-evidence',
      'notebook:run-figure',
      'notebook:run-index',
      'notebook:shutdown',
      'notebook:state'
    ])
    expect(localOnly(environmentChannels)).toEqual([
      'notebook-env:cancel',
      'notebook-env:provision',
      'notebook-env:repair'
    ])
    expect(
      environmentChannels.filter((channel) => !localOnly(environmentChannels).includes(channel))
    ).toEqual(['notebook-env:status'])
    expect(localOnly(runtimeChannels)).toEqual([
      'runtime:pick-interpreter',
      'runtime:register-interpreter',
      'runtime:set-agent-environment-creation-enabled',
      'runtime:set-environment-enabled',
      'runtime:set-install-authorized',
      'runtime:set-sandbox-access',
      'runtime:unregister-interpreter'
    ])
    expect(
      runtimeChannels.filter((channel) => !localOnly(runtimeChannels).includes(channel))
    ).toEqual([
      'runtime:describe-usage',
      'runtime:get-agent-environment-creation-enabled',
      'runtime:get-enablement',
      'runtime:list-environments',
      'runtime:list-package-counts',
      'runtime:list-packages'
    ])
  })

  it.each([
    ['one-time', accessOnlyExternalAccess],
    ['trusted', authorizedExternalAccess]
  ])('pins the %s remote capability matrix', async (_authority, createAuthorization) => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    const acpChannels = Object.entries(WEB_INVOKE_CHANNELS)
      .filter(([path]) => path.startsWith('acp.'))
      .map(([, channel]) => channel)
      .sort()
    expect(acpChannels).toHaveLength(20)
    expect(acpChannels).not.toContain('acp:continue-notebook-execution')
    const permissionChannels = [
      'permissions:extend-undo',
      'permissions:list',
      'permissions:restore',
      'permissions:revoke'
    ]
    const computeChannels = [
      'compute:bookmarks:get',
      'compute:bookmarks:set',
      'compute:concurrency:set',
      'compute:create',
      'compute:delete',
      'compute:details:get',
      'compute:details:save',
      'compute:download',
      'compute:enabled-hosts:get',
      'compute:enabled-hosts:set',
      'compute:get',
      'compute:jobs:list',
      'compute:jobs:mark-consumed',
      'compute:jobs:pending-notification',
      'compute:list',
      'compute:list-dir',
      'compute:probe',
      'compute:approval-respond',
      'compute:reveal-in-folder',
      'compute:scratch:set',
      'compute:ssh-config-aliases'
    ]
    const specialistChannels = [
      'specialist:list',
      'specialist:update',
      'specialist:set-enabled',
      'specialist:set-session-specialist',
      'specialist:package-upload-begin',
      'specialist:package-upload-preview',
      'specialist:package-upload-abort',
      'specialist:package-install',
      'specialist:package-cancel'
    ]
    const remoteDeniedComputeChannels = ['compute:download', 'compute:reveal-in-folder']
    const handoffChannels = [
      'specialist:resolve-session-specialist',
      'specialist:get-handoff-events',
      'specialist:cancel-handoff',
      'specialist:retry-handoff'
    ]
    const remoteAllowedChannels = [
      ...specialistChannels,
      ...acpChannels,
      ...permissionChannels,
      ...computeChannels.filter((channel) => !remoteDeniedComputeChannels.includes(channel))
    ]
    const rpcChannels = [
      'specialist:package-select',
      ...handoffChannels,
      ...specialistChannels,
      ...acpChannels,
      ...permissionChannels,
      ...computeChannels
    ]
    const rpc = {
      channels: () => rpcChannels,
      invoke: vi.fn(async (channel: string) => ({ channel })),
      releaseClient: vi.fn(),
      dispose: vi.fn()
    }
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot,
      rpc,
      externalAccess: {
        authorizeHttp: vi.fn().mockResolvedValue(createAuthorization()),
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'trusted-browser',
          isCurrent: () => true
        })
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const invoke = (channel: string, local = false): Promise<Response> =>
      fetch(`${base}/rpc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: {
          ...(local ? { authorization: 'Bearer local-token' } : {}),
          'content-type': 'application/json'
        },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [] })
      })

    const remoteBootstrap = await fetch(`${base}/api/bootstrap`)
    const remoteBootstrapBody = (await remoteBootstrap.json()) as {
      rpcChannels: string[]
      restrictedRpcChannels: string[]
      webCallerLocation: string
    }
    expect(remoteBootstrapBody.webCallerLocation).toBe('remote')
    expect(remoteBootstrapBody.rpcChannels).toEqual(remoteAllowedChannels)
    expect(remoteBootstrapBody.restrictedRpcChannels).toEqual([
      ...handoffChannels,
      ...remoteDeniedComputeChannels
    ])

    for (const channel of remoteAllowedChannels) {
      const response = await invoke(channel)
      expect(response.status, channel).toBe(200)
    }
    for (const channel of [...handoffChannels, ...remoteDeniedComputeChannels]) {
      const remoteResponse = await invoke(channel)
      expect(remoteResponse.status, channel).toBe(403)

      const localResponse = await invoke(channel, true)
      expect(localResponse.status, channel).toBe(200)
    }

    const localBootstrap = await fetch(`${base}/api/bootstrap`, {
      headers: { authorization: 'Bearer local-token' }
    })
    const localBootstrapBody = (await localBootstrap.json()) as {
      rpcChannels: string[]
      restrictedRpcChannels: string[]
      webCallerLocation: string
    }
    expect(localBootstrapBody.webCallerLocation).toBe('local')
    expect(localBootstrapBody.rpcChannels).toEqual([
      ...handoffChannels,
      ...specialistChannels,
      ...acpChannels,
      ...permissionChannels,
      ...computeChannels
    ])
    expect(localBootstrapBody.restrictedRpcChannels).toEqual([])

    expect((await invoke('specialist:package-select')).status).toBe(404)
    expect((await invoke('specialist:package-select', true)).status).toBe(404)
    expect(rpc.invoke.mock.calls.map(([channel]) => channel)).toEqual([
      ...remoteAllowedChannels,
      ...handoffChannels,
      ...remoteDeniedComputeChannels
    ])
  })

  it('closes targeted or all external WebSockets without disturbing local clients', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      externalAccess: {
        authorizeHttp: vi.fn().mockResolvedValue(authorizedExternalAccess()),
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'trusted-browser',
          isCurrent: () => true
        })
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/events`, {
      headers: { origin: `http://127.0.0.1:${server.port}` }
    })
    const localSocket = new WebSocket(`ws://127.0.0.1:${server.port}/events?token=local-token`)
    await Promise.all([
      new Promise<void>((resolve) => socket.once('open', resolve)),
      new Promise<void>((resolve) => localSocket.once('open', resolve))
    ])
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))

    server.closeExternalConnections('trusted-browser')

    await closed
    expect(socket.readyState).toBe(WebSocket.CLOSED)
    expect(localSocket.readyState).toBe(WebSocket.OPEN)

    const nextRemoteSocket = new WebSocket(`ws://127.0.0.1:${server.port}/events`, {
      headers: { origin: `http://127.0.0.1:${server.port}` }
    })
    await new Promise<void>((resolve) => nextRemoteSocket.once('open', resolve))
    const nextRemoteClosed = new Promise<void>((resolve) =>
      nextRemoteSocket.once('close', () => resolve())
    )

    server.closeExternalConnections()

    await nextRemoteClosed
    expect(localSocket.readyState).toBe(WebSocket.OPEN)
    localSocket.close()
  })

  it('rejects an external WebSocket when authorization expires while the upgrade waits', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    let authorizationCurrent = true
    let resolveAuthorization:
      ((authorization: { principalId: string; isCurrent: () => boolean }) => void) | undefined
    let markAuthorizationStarted: (() => void) | undefined
    const authorizationStarted = new Promise<void>((resolve) => {
      markAuthorizationStarted = resolve
    })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      externalAccess: {
        authorizeHttp: vi.fn().mockResolvedValue(authorizedExternalAccess()),
        authorizeWebSocket: vi.fn(
          () =>
            new Promise<{ principalId: string; isCurrent: () => boolean }>((resolve) => {
              resolveAuthorization = resolve
              markAuthorizationStarted?.()
            })
        )
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/events`, {
      headers: { origin: `http://127.0.0.1:${server.port}` }
    })
    const outcome = new Promise<'opened' | 'rejected'>((resolve) => {
      socket.once('open', () => resolve('opened'))
      socket.once('unexpected-response', (_request, response) => {
        response.resume()
        resolve('rejected')
      })
      socket.once('error', () => resolve('rejected'))
    })

    await authorizationStarted
    authorizationCurrent = false
    resolveAuthorization?.({
      principalId: 'temporary-browser',
      isCurrent: () => authorizationCurrent
    })

    await expect(outcome).resolves.toBe('rejected')
    socket.terminate()
  })

  it('closes an expired external WebSocket before replaying retained task events', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    const isCurrent = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      externalAccess: {
        authorizeHttp: vi.fn().mockResolvedValue(authorizedExternalAccess()),
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'temporary-browser',
          isCurrent
        })
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/v1/events?eventProtocol=1`, {
      headers: { origin: `http://127.0.0.1:${server.port}` }
    })
    const outcome = new Promise<'closed' | 'event-leaked'>((resolve) => {
      socket.once('close', () => resolve('closed'))
      socket.once('message', () => resolve('event-leaked'))
    })

    await expect(outcome).resolves.toBe('closed')
    expect(isCurrent).toHaveBeenCalledTimes(2)
  })

  it('authenticates shutdown requests before invoking the callback', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    const onShutdownRequest = vi.fn()
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      onShutdownRequest,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const endpoint = `http://127.0.0.1:${server.port}/api/shutdown`

    expect((await fetch(endpoint, { method: 'POST' })).status).toBe(401)
    expect(onShutdownRequest).not.toHaveBeenCalled()

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token' }
    })
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ ok: true })
    await vi.waitFor(() => expect(onShutdownRequest).toHaveBeenCalledOnce())
  })

  it('delivers the shutdown acknowledgement before closing an attached server', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    let shutdownClose: Promise<void> | undefined
    const onShutdownRequest = (): void => {
      shutdownClose = server.close()
    }
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      onShutdownRequest,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const originalEnd = ServerResponse.prototype.end
    ServerResponse.prototype.end = function (
      this: ServerResponse,
      ...args: unknown[]
    ): ServerResponse {
      setTimeout(() => Reflect.apply(originalEnd, this, args), 25)
      return this
    } as typeof ServerResponse.prototype.end
    let response: Response
    try {
      response = await fetch(`http://127.0.0.1:${server.port}/api/shutdown`, {
        method: 'POST',
        headers: { authorization: 'Bearer test-token' }
      })
    } finally {
      ServerResponse.prototype.end = originalEnd
    }

    expect(response.status).toBe(202)
    await expect(response.json()).resolves.toEqual({ ok: true })
    await vi.waitFor(() => expect(shutdownClose).toBeDefined())
    await shutdownClose
    servers.splice(servers.indexOf(server), 1)
  })

  it('keeps shutdown local even when remote Browser access is authorized', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    const onShutdownRequest = vi.fn()
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      externalAccess: {
        authorizeHttp: vi.fn().mockResolvedValue(authorizedExternalAccess()),
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'trusted-browser',
          isCurrent: () => true
        })
      },
      onShutdownRequest,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const response = await fetch(`http://127.0.0.1:${server.port}/api/shutdown`, {
      method: 'POST'
    })

    expect(response.status).toBe(403)
    expect(onShutdownRequest).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'replays project and run POST responses after response loss=%s',
    async (loseResponse) => {
      const createProject = vi.fn().mockResolvedValue({ id: 'project-1', name: 'Created' })
      let releaseStartRun: (() => void) | undefined
      const startRunGate = new Promise<void>((resolve) => {
        releaseStartRun = resolve
      })
      const startRun = vi.fn(async () => {
        await startRunGate
        return {
          id: 'run-1',
          sessionId: 'session-1',
          projectId: 'project-1',
          cwd: '/workspace/research',
          status: 'running' as const,
          startedAt: 1,
          artifacts: [],
          preferredComputeHostIds: []
        }
      })
      const server = await startTestWebHttpServer({
        host: '127.0.0.1',
        port: 0,
        token: 'test-token',
        staticRoot: '/unused',
        rpc: { channels: () => [], invoke: vi.fn() },
        tasks: {
          runWithCallerContext,
          subscribeProgress: vi.fn(() => vi.fn()),
          listProjects: vi.fn(),
          createProject,
          updateProject: vi.fn(),
          listSessions: vi.fn(),
          getSession: vi.fn(),
          startRun,
          getRun: vi.fn(),
          cancelRun: vi.fn(),
          listArtifacts: vi.fn(),
          acquireArtifact: vi.fn()
        },
        bootstrap: {
          appName: 'Open-Science',
          appVersion: '0.0.0',
          configRoot: '/fake/root',
          platform: 'test',
          versions: { electron: '1', chrome: '1', node: '1' }
        }
      })
      servers.push(server)
      const base = `http://127.0.0.1:${server.port}`
      const post = async (
        path: string,
        key: string,
        body: unknown,
        signal?: AbortSignal
      ): Promise<unknown> => {
        const response = await fetch(`${base}${path}`, {
          method: 'POST',
          signal,
          headers: {
            authorization: 'Bearer test-token',
            'content-type': 'application/json',
            'idempotency-key': key
          },
          body: JSON.stringify(body)
        })
        return response.json()
      }
      const postTwice = async (path: string, key: string, body: unknown): Promise<unknown[]> => {
        const responses: unknown[] = []
        for (let attempt = 0; attempt < 2; attempt += 1) {
          responses.push(await post(path, key, body))
        }
        return responses
      }

      const projectResponses = await postTwice('/api/v1/projects', 'create-project-1', {
        name: 'Created'
      })
      const conflictingProject = await fetch(`${base}/api/v1/projects`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-token',
          'content-type': 'application/json',
          'idempotency-key': 'create-project-1'
        },
        body: JSON.stringify({ name: 'Different project' })
      })
      const runBody = {
        project: 'project-1',
        prompt: 'Research this.'
      }
      const lostResponse = new AbortController()
      const firstRunResponse = post(
        '/api/v1/runs',
        'start-run-1',
        runBody,
        lostResponse.signal
      ).catch((error: unknown) => error)
      await vi.waitFor(() => expect(startRun).toHaveBeenCalledOnce())
      if (loseResponse) lostResponse.abort()
      const secondRunResponse = post('/api/v1/runs', 'start-run-1', runBody)
      releaseStartRun?.()
      const runResponses = await Promise.all([firstRunResponse, secondRunResponse])

      expect(projectResponses[1]).toEqual(projectResponses[0])
      expect(conflictingProject.status).toBe(409)
      expect(await conflictingProject.json()).toEqual({
        error: {
          code: 'idempotency_conflict',
          message: 'Idempotency-Key was already used with a different request body.'
        }
      })
      if (loseResponse) {
        expect(runResponses[0]).toMatchObject({ name: 'AbortError' })
        expect(runResponses[1]).toMatchObject({ data: { id: 'run-1' } })
      } else expect(runResponses[1]).toEqual(runResponses[0])
      expect([createProject.mock.calls.length, startRun.mock.calls.length]).toEqual([1, 1])
    }
  )

  it('keeps remote browser idempotency keys in separate authorized caller scopes', async () => {
    const createProject = vi
      .fn()
      .mockImplementation(async (request: { name: string }) => ({ id: request.name }))
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      tasks: {
        runWithCallerContext,
        subscribeProgress: vi.fn(() => vi.fn()),
        listProjects: vi.fn(),
        createProject,
        updateProject: vi.fn(),
        listSessions: vi.fn(),
        getSession: vi.fn(),
        startRun: vi.fn(),
        getRun: vi.fn(),
        cancelRun: vi.fn(),
        listArtifacts: vi.fn(),
        acquireArtifact: vi.fn()
      },
      externalAccess: {
        authorizeHttp: vi.fn().mockResolvedValue(accessOnlyExternalAccess()),
        authorizeWebSocket: vi.fn().mockResolvedValue({
          principalId: 'trusted-browser',
          isCurrent: () => true
        })
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const createFromBrowser = (clientId: string, name: string): Promise<Response> =>
      fetch(`http://127.0.0.1:${server.port}/api/v1/projects`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': 'create-project',
          'x-open-science-client': clientId
        },
        body: JSON.stringify({ name })
      })

    const first = await createFromBrowser('browser-a', 'First project')
    const second = await createFromBrowser('browser-b', 'Second project')

    expect([first.status, second.status]).toEqual([201, 201])
    expect(createProject).toHaveBeenCalledTimes(2)
  })

  it('applies idempotency capacity to the authorized principal across rotated clients', async () => {
    const createProject = vi
      .fn()
      .mockImplementation(async (request: { name: string }) => ({ id: request.name }))
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      tasks: {
        runWithCallerContext,
        subscribeProgress: vi.fn(() => vi.fn()),
        listProjects: vi.fn(),
        createProject,
        updateProject: vi.fn(),
        listSessions: vi.fn(),
        getSession: vi.fn(),
        startRun: vi.fn(),
        getRun: vi.fn(),
        cancelRun: vi.fn(),
        listArtifacts: vi.fn(),
        acquireArtifact: vi.fn()
      },
      externalAccess: {
        authorizeHttp: vi.fn(async (request: IncomingMessage) =>
          accessOnlyExternalAccess(String(request.headers['x-test-principal']))
        ),
        authorizeWebSocket: vi.fn().mockResolvedValue(undefined)
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const create = (principal: string, client: string, index: number): Promise<Response> =>
      fetch(`http://127.0.0.1:${server.port}/api/v1/projects`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': `create-project-${index}`,
          'x-open-science-client': client,
          'x-test-principal': principal
        },
        body: JSON.stringify({ name: `${principal}-${index}` })
      })

    for (let index = 0; index < 128; index += 1) {
      expect((await create('principal-a', `rotated-${index}`, index)).status).toBe(201)
    }
    const limited = await create('principal-a', 'rotated-128', 128)
    const otherPrincipal = await create('principal-b', 'client-1', 1)

    expect(limited.status).toBe(503)
    expect(await limited.json()).toMatchObject({ error: { code: 'idempotency_unavailable' } })
    expect(otherPrincipal.status).toBe(201)
  })

  it('keeps bootstrap available while Task API requests wait for journal restoration', async () => {
    let releaseTasks: (() => void) | undefined
    const taskReadiness = new Promise<void>((resolve) => {
      releaseTasks = resolve
    })
    let markRunLookup: (() => void) | undefined
    const runLookup = new Promise<void>((resolve) => {
      markRunLookup = resolve
    })
    const getRun = vi.fn(() => {
      markRunLookup?.()
      return {
        id: 'run-restored',
        sessionId: 'session-restored',
        projectId: 'project-restored',
        cwd: '/workspace/research',
        status: 'failed' as const,
        startedAt: 1,
        completedAt: 2,
        artifacts: [],
        preferredComputeHostIds: []
      }
    })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      waitUntilTasksReady: () => taskReadiness,
      tasks: {
        runWithCallerContext,
        subscribeProgress: () => () => undefined,
        getRun
      } as never,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const headers = { authorization: 'Bearer test-token' }

    const taskRequest = fetch(`${base}/api/v1/runs/run-restored`, { headers })
    try {
      await expect(
        Promise.race([
          runLookup.then(() => 'looked-up'),
          new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 100))
        ])
      ).resolves.toBe('waiting')
      expect(getRun).not.toHaveBeenCalled()

      const bootstrap = await fetch(`${base}/api/bootstrap`, { headers })
      expect(bootstrap.status).toBe(200)
    } finally {
      releaseTasks?.()
    }

    expect((await taskRequest).status).toBe(200)
    expect(getRun).toHaveBeenCalledOnce()
  })

  it('serves the versioned task API without exposing internal RPC channels', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    const taskContexts: CallerContext[] = []
    const runWithCapturedCallerContext = <Result>(
      context: CallerContext,
      operation: () => Result
    ): Result => {
      taskContexts.push(context)
      return operation()
    }
    let publishProgress:
      ((event: import('../../shared/task-api').TaskRunProgressEvent) => void) | undefined
    const tasks = {
      runWithCallerContext: runWithCapturedCallerContext,
      bootstrap: vi.fn().mockResolvedValue({ ok: true }),
      installCli: vi
        .fn()
        .mockResolvedValue({ installed: true, onPath: true, target: '/fixture/bin/open-science' }),
      doctor: vi.fn().mockResolvedValue({
        ready: false,
        checks: {
          daemon: { status: 'ready' },
          runtime: { status: 'missing', framework: 'codex' },
          provider: { status: 'ready' },
          skills: { status: 'ready', enabled: ['literature-review'] }
        },
        next: [{ code: 'runtime_missing' }]
      }),
      subscribeProgress: vi.fn((listener) => {
        publishProgress = listener
        return () => {
          publishProgress = undefined
        }
      }),
      listProjects: vi
        .fn()
        .mockResolvedValue([{ id: 'project-1', name: 'Research', hasAgentContext: false }]),
      createProject: vi
        .fn()
        .mockResolvedValue({ id: 'project-2', name: 'Created', hasAgentContext: true }),
      updateProject: vi
        .fn()
        .mockResolvedValue({ id: 'project-1', name: 'Research', hasAgentContext: true }),
      getProjectSessionDefaults: vi.fn().mockResolvedValue({
        projectId: 'project/1',
        updatedAt: 7,
        configured: {}
      }),
      updateProjectSessionDefaults: vi.fn().mockResolvedValue({
        projectId: 'project/1',
        updatedAt: 8,
        configured: { memoryEnabled: false }
      }),
      listSessions: vi.fn().mockResolvedValue([{ id: 'session/1', title: 'Review' }]),
      getSession: vi.fn().mockResolvedValue({ id: 'session/1', title: 'Review' }),
      getSessionConfiguration: vi.fn().mockResolvedValue({
        sessionId: 'session/1',
        revision: 3,
        persisted: { computeHosts: { enabled: [], selected: [] } }
      }),
      updateSessionConfiguration: vi.fn().mockResolvedValue({
        sessionId: 'session/1',
        revision: 4,
        persisted: { memoryEnabled: false, computeHosts: { enabled: [], selected: [] } }
      }),
      getAgentRouting: vi.fn().mockResolvedValue({
        configured: { framework: 'claude-code' }
      }),
      updateAgentRouting: vi.fn().mockResolvedValue({
        configured: { framework: 'codex' }
      }),
      getSessionPlan: vi.fn().mockResolvedValue({
        artifactVersionId: 'plan-version',
        revision: 2,
        lifecycle: 'awaiting_approval'
      }),
      respondSessionPlan: vi.fn().mockResolvedValue({ changed: true }),
      supportsTaskQuestions: () => true,
      answerQuestion: vi.fn().mockResolvedValue({ changed: true }),
      startRun: vi.fn().mockResolvedValue({
        id: 'run-1',
        sessionId: 'session-1',
        projectId: 'project-1',
        cwd: '/workspace/research',
        status: 'running',
        startedAt: 1,
        artifacts: []
      }),
      getRun: vi.fn().mockReturnValue({
        id: 'run-1',
        sessionId: 'session-1',
        projectId: 'project-1',
        cwd: '/workspace/research',
        status: 'completed',
        startedAt: 1,
        completedAt: 2,
        output: 'Done',
        artifacts: []
      }),
      cancelRun: vi.fn().mockResolvedValue({
        id: 'run/1',
        sessionId: 'session-1',
        projectId: 'project-1',
        cwd: '/workspace/research',
        status: 'cancelled',
        startedAt: 1,
        cancelRequestedAt: 2,
        cancelledAt: 3,
        completedAt: 3,
        artifacts: []
      }),
      listArtifacts: vi.fn().mockResolvedValue([{ id: 'artifact/1', name: 'report.md' }]),
      acquireArtifact: vi.fn(),
      dispose: vi.fn()
    }
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc: {
        channels: () => ['projects:list'],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      tasks,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const headers = { authorization: 'Bearer test-token' }

    const sdk = new OpenScienceClient({ baseUrl: base, token: 'test-token' })
    expect(await sdk.bootstrap({ action: 'runtime' })).toEqual({ ok: true })
    expect(tasks.bootstrap).toHaveBeenCalledWith({ action: 'runtime' })
    expect(await sdk.installCli()).toMatchObject({ installed: true })
    const unauthorizedBootstrap = await fetch(`${base}/api/v1/bootstrap`, {
      method: 'POST',
      body: '{}'
    })
    expect(unauthorizedBootstrap.status).toBe(401)
    expect(tasks.bootstrap).toHaveBeenCalledOnce()

    const cookie = { cookie: 'open_science_web_token=test-token' }
    const browserProviderSetup = await fetch(`${base}/api/v1/bootstrap`, {
      method: 'POST',
      headers: cookie,
      body: JSON.stringify({ action: 'provider-options' })
    })
    expect(browserProviderSetup.status).toBe(403)
    const browserCredentialTarget = await fetch(`${base}/api/v1/bootstrap`, {
      method: 'POST',
      headers: cookie,
      body: JSON.stringify({ action: 'provider-credential-target' })
    })
    expect(browserCredentialTarget.status).toBe(403)
    expect(tasks.bootstrap).toHaveBeenCalledOnce()
    const browserDiscovery = await fetch(`${base}/api/bootstrap`, { headers: cookie })
    const browserCapabilities = (await browserDiscovery.json()).taskCapabilities
    expect(browserCapabilities).not.toContain('provider-setup')
    expect(browserCapabilities).not.toContain('provider-terminal-setup')
    expect(browserCapabilities).not.toContain('task-questions')
    expect((await sdk.health()).taskCapabilities).toEqual(
      expect.arrayContaining(['provider-setup', 'provider-terminal-setup'])
    )
    expect(await sdk.bootstrap({ action: 'provider-options' })).toEqual({ ok: true })
    expect(tasks.bootstrap).toHaveBeenLastCalledWith({ action: 'provider-options' })

    const doctor = await fetch(`${base}/api/v1/doctor`, { headers })
    expect(doctor.status).toBe(200)
    expect(await doctor.json()).toEqual({
      data: {
        ready: false,
        checks: {
          daemon: { status: 'ready' },
          runtime: { status: 'missing', framework: 'codex' },
          provider: { status: 'ready' },
          skills: { status: 'ready', enabled: ['literature-review'] }
        },
        next: [{ code: 'runtime_missing' }]
      }
    })

    const progressSocket = new WebSocket(
      `${base.replace('http:', 'ws:')}/api/v1/events?token=test-token`
    )
    await new Promise<void>((resolve) => progressSocket.once('open', resolve))
    const progressMessage = new Promise<unknown>((resolve) =>
      progressSocket.once('message', (data) => resolve(JSON.parse(data.toString())))
    )
    publishProgress?.({
      runId: 'run-1',
      sessionId: 'session-1',
      projectId: 'project-1',
      phase: 'provider-accepted',
      timestamp: 250,
      elapsedMs: 249,
      heartbeat: false
    })
    await expect(progressMessage).resolves.toEqual({
      sequence: 1,
      runId: 'run-1',
      sessionId: 'session-1',
      projectId: 'project-1',
      type: 'run.progress',
      data: {
        runId: 'run-1',
        sessionId: 'session-1',
        projectId: 'project-1',
        phase: 'provider-accepted',
        timestamp: 250,
        elapsedMs: 249,
        heartbeat: false
      }
    })
    progressSocket.close()

    const projects = await fetch(`${base}/api/v1/projects`, { headers })
    expect(projects.status).toBe(200)
    expect(projects.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(projects.headers.get('cache-control')).toBe('no-store')
    expect(await projects.json()).toEqual({
      data: [{ id: 'project-1', name: 'Research', hasAgentContext: false }]
    })
    expect(taskContexts[0]).toMatchObject({
      surface: 'task',
      location: 'local',
      principalKind: 'automation',
      actionOrigin: 'automation'
    })

    const created = await fetch(`${base}/api/v1/projects`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Created',
        description: 'A new project',
        agentContext: 'Always cite sources.'
      })
    })
    expect(created.status).toBe(201)
    expect(await created.json()).toEqual({
      data: { id: 'project-2', name: 'Created', hasAgentContext: true }
    })
    expect(tasks.createProject).toHaveBeenCalledWith({
      name: 'Created',
      description: 'A new project',
      agentContext: 'Always cite sources.'
    })

    const updated = await fetch(`${base}/api/v1/projects/project%2F1`, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedUpdatedAt: 7, agentContext: 'Prefer Python.' })
    })
    expect(updated.status).toBe(200)
    expect(await updated.json()).toEqual({
      data: { id: 'project-1', name: 'Research', hasAgentContext: true }
    })
    expect(tasks.updateProject).toHaveBeenCalledWith('project/1', {
      expectedUpdatedAt: 7,
      agentContext: 'Prefer Python.'
    })

    const projectDefaults = await fetch(`${base}/api/v1/projects/project%2F1/session-defaults`, {
      headers
    })
    expect(await projectDefaults.json()).toMatchObject({ data: { updatedAt: 7 } })
    const updatedProjectDefaults = await fetch(
      `${base}/api/v1/projects/project%2F1/session-defaults`,
      {
        method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedUpdatedAt: 7,
          patch: { memoryEnabled: false }
        })
      }
    )
    expect(await updatedProjectDefaults.json()).toMatchObject({ data: { updatedAt: 8 } })
    expect(tasks.updateProjectSessionDefaults).toHaveBeenCalledWith('project/1', {
      expectedUpdatedAt: 7,
      patch: { memoryEnabled: false }
    })

    const sessions = await fetch(`${base}/api/v1/sessions?project=project-1`, {
      headers
    })
    expect(await sessions.json()).toEqual({ data: [{ id: 'session/1', title: 'Review' }] })
    expect(tasks.listSessions).toHaveBeenCalledWith('project-1')
    const byId = await fetch(`${base}/api/v1/sessions?projectId=project-2&includeArchived=true`, {
      headers
    })
    expect(byId.status).toBe(200)
    expect(tasks.listSessions).toHaveBeenLastCalledWith('project-2', { includeArchived: true })

    const session = await fetch(`${base}/api/v1/sessions/session%2F1?project=project%2F1`, {
      headers
    })
    expect(await session.json()).toEqual({ data: { id: 'session/1', title: 'Review' } })
    expect(tasks.getSession).toHaveBeenCalledWith('session/1', 'project/1')

    const sessionConfiguration = await fetch(
      `${base}/api/v1/sessions/session%2F1/config?project=project%2F1`,
      { headers }
    )
    expect(await sessionConfiguration.json()).toMatchObject({ data: { revision: 3 } })
    expect(tasks.getSessionConfiguration).toHaveBeenCalledWith('session/1', 'project/1')
    const updatedSessionConfiguration = await fetch(`${base}/api/v1/sessions/session%2F1/config`, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 3, projectId: 'project/1', memoryEnabled: false })
    })
    expect(await updatedSessionConfiguration.json()).toMatchObject({ data: { revision: 4 } })
    expect(tasks.updateSessionConfiguration).toHaveBeenCalledWith('session/1', {
      expectedRevision: 3,
      projectId: 'project/1',
      memoryEnabled: false
    })

    const agentRouting = await fetch(`${base}/api/v1/settings/agent-routing`, { headers })
    expect(await agentRouting.json()).toMatchObject({
      data: { configured: { framework: 'claude-code' } }
    })
    const updatedAgentRouting = await fetch(`${base}/api/v1/settings/agent-routing`, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ framework: 'codex' })
    })
    expect(await updatedAgentRouting.json()).toMatchObject({
      data: { configured: { framework: 'codex' } }
    })
    expect(tasks.updateAgentRouting).toHaveBeenCalledWith({ framework: 'codex' })

    const plan = await fetch(`${base}/api/v1/sessions/session%2F1/plan`, { headers })
    expect(await plan.json()).toEqual({
      data: {
        artifactVersionId: 'plan-version',
        revision: 2,
        lifecycle: 'awaiting_approval'
      }
    })
    expect(tasks.getSessionPlan).toHaveBeenCalledWith('session/1')

    const approvedPlan = await fetch(`${base}/api/v1/sessions/session%2F1/plan/respond`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        decision: 'approved',
        artifactVersionId: 'plan-version',
        expectedRevision: 2,
        expectedBranchId: 'branch-1',
        source: 'user_relay'
      })
    })
    expect(await approvedPlan.json()).toEqual({ data: { changed: true } })
    expect(tasks.respondSessionPlan).toHaveBeenCalledWith('session/1', {
      decision: 'approved',
      artifactVersionId: 'plan-version',
      expectedRevision: 2,
      expectedBranchId: 'branch-1',
      source: 'user_relay'
    })

    tasks.respondSessionPlan.mockClear()
    for (const invalidResponse of [
      null,
      {},
      { feedback: '   ' },
      { feedback: 'revise', decision: 'rejected' },
      { decision: 'maybe', artifactVersionId: 'plan-version', expectedRevision: 2 },
      { decision: 'approved', artifactVersionId: '', expectedRevision: 2 },
      { decision: 'approved', artifactVersionId: 'plan-version', expectedRevision: -1 },
      { decision: 'approved', artifactVersionId: 'plan-version', expectedRevision: 1.5 }
    ]) {
      const invalidPlanResponse = await fetch(`${base}/api/v1/sessions/session%2F1/plan/respond`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(invalidResponse)
      })
      expect(invalidPlanResponse.status).toBe(400)
      expect(await invalidPlanResponse.json()).toMatchObject({
        error: { code: 'invalid_request' }
      })
    }
    expect(tasks.respondSessionPlan).not.toHaveBeenCalled()

    expect((await sdk.health()).taskCapabilities).toContain('task-questions')
    const answerUrl = `${base}/api/v1/interactions/question%3Aquestion-1/answer?runId=run-1`
    const answer = {
      expectedRevision: 2,
      expectedBranchId: 'branch-1',
      source: 'user_relay',
      action: 'accept',
      answers: [{ fieldId: 'group', value: 'Control' }]
    }
    const unauthorizedAnswer = await fetch(answerUrl, {
      method: 'POST',
      headers: { ...cookie, 'content-type': 'application/json' },
      body: JSON.stringify(answer)
    })
    expect(unauthorizedAnswer.status).toBe(403)
    const forgedAnswer = await fetch(answerUrl, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ ...answer, fields: [] })
    })
    expect(forgedAnswer.status).toBe(400)
    expect(tasks.answerQuestion).not.toHaveBeenCalled()
    const acceptedAnswer = await fetch(answerUrl, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(answer)
    })
    expect(await acceptedAnswer.json()).toEqual({ data: { changed: true } })
    expect(tasks.answerQuestion).toHaveBeenCalledExactlyOnceWith(
      'question:question-1',
      { runId: 'run-1' },
      answer
    )

    const artifacts = await fetch(`${base}/api/v1/sessions/session%2F1/artifacts`, { headers })
    expect(await artifacts.json()).toEqual({
      data: [{ id: 'artifact/1', name: 'report.md' }]
    })
    expect(tasks.listArtifacts).toHaveBeenCalledWith('session/1')

    const started = await fetch(`${base}/api/v1/runs`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        project: 'project-1',
        prompt: 'Research this.',
        cwd: '/workspace/research',
        permissionProfile: 'auto'
      })
    })
    expect(started.status).toBe(202)
    expect(await started.json()).toMatchObject({
      data: {
        id: 'run-1',
        cwd: '/workspace/research',
        status: 'running'
      }
    })
    expect(tasks.startRun).toHaveBeenCalledWith({
      project: 'project-1',
      prompt: 'Research this.',
      cwd: '/workspace/research',
      permissionProfile: 'auto'
    })

    const status = await fetch(`${base}/api/v1/runs/run-1`, { headers })
    expect(await status.json()).toMatchObject({ data: { status: 'completed', output: 'Done' } })

    const cancelled = await fetch(`${base}/api/v1/runs/run%2F1/cancel`, {
      method: 'POST',
      headers
    })
    expect(cancelled.status).toBe(200)
    expect(await cancelled.json()).toMatchObject({
      data: { id: 'run/1', status: 'cancelled', cancelRequestedAt: 2, cancelledAt: 3 }
    })
    expect(tasks.cancelRun).toHaveBeenCalledWith('run/1')

    tasks.cancelRun.mockRejectedValueOnce(
      new TaskApiError('run_not_found', 'Run not found: missing')
    )
    const missingRun = await fetch(`${base}/api/v1/runs/missing/cancel`, {
      method: 'POST',
      headers
    })
    expect(missingRun.status).toBe(404)
    expect(await missingRun.json()).toEqual({
      error: { code: 'run_not_found', message: 'Run not found: missing' }
    })

    tasks.startRun.mockRejectedValueOnce(
      new TaskApiError('session_busy', 'Session already has an active run: session-1')
    )
    const conflict = await fetch(`${base}/api/v1/runs`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'project-1', sessionId: 'session-1', prompt: 'Again' })
    })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toEqual({
      error: {
        code: 'session_busy',
        message: 'Session already has an active run: session-1'
      }
    })

    for (const [code, message] of [
      ['session_archived', 'Restore this archived Session before continuing.'],
      ['project_archived', 'Restore this archived Project before continuing.']
    ] as const) {
      tasks.startRun.mockRejectedValueOnce(new TaskApiError(code, message))
      const archived = await fetch(`${base}/api/v1/runs`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ project: 'project-1', sessionId: 'session-1', prompt: 'Again' })
      })
      expect(archived.status).toBe(409)
      expect(await archived.json()).toEqual({ error: { code, message } })
    }

    tasks.startRun.mockRejectedValueOnce(
      new TaskApiError('project_not_found', 'Project not found: missing')
    )
    const missingProject = await fetch(`${base}/api/v1/runs`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'missing', prompt: 'Research this.' })
    })
    expect(missingProject.status).toBe(404)
    expect(await missingProject.json()).toEqual({
      error: { code: 'project_not_found', message: 'Project not found: missing' }
    })

    tasks.startRun.mockRejectedValueOnce(
      new Error('SQLITE_CANTOPEN: /Users/private/.open-science/open-science.db')
    )
    const internalError = await fetch(`${base}/api/v1/runs`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ project: 'project-1', prompt: 'Research this.' })
    })
    expect(internalError.status).toBe(500)
    expect(await internalError.json()).toEqual({
      error: { code: 'internal_error', message: 'Internal server error' }
    })

    const malformed = await fetch(`${base}/api/v1/runs`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: '{not-json'
    })
    expect(malformed.status).toBe(400)
    expect(await malformed.json()).toEqual({
      error: { code: 'invalid_request', message: 'Request body must be valid JSON.' }
    })

    const unauthenticated = await fetch(`${base}/api/v1/projects`)
    expect(unauthenticated.status).toBe(401)
    expect(await unauthenticated.text()).toBe('Unauthorized')

    for (const path of [
      '/api/v1/permissions/permission-1/approve',
      '/api/v1/specialists',
      '/api/v1/compute',
      '/api/v1/settings',
      '/api/v1/providers',
      '/api/v1/runtime',
      '/api/v1/notebook',
      '/api/v1/reviewer'
    ]) {
      const absent = await fetch(`${base}${path}`, { method: 'POST', headers })
      expect(absent.status).toBe(404)
      expect(await absent.json()).toEqual({
        error: { code: 'not_found', message: 'Task API endpoint not found.' }
      })
    }
  })

  it.each([false, true])('serves artifacts with failed release: %s', async (releaseFails) => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    vi.mocked(net.fetch).mockResolvedValueOnce(
      new Response('artifact bytes', {
        headers: { 'content-type': 'text/plain', 'content-length': '14' }
      })
    )
    const release = vi.fn().mockResolvedValue(undefined)
    const tasks = {
      runWithCallerContext,
      subscribeProgress: () => () => undefined,
      listProjects: vi.fn(),
      createProject: vi.fn(),
      updateProject: vi.fn(),
      listSessions: vi.fn(),
      getSession: vi.fn(),
      startRun: vi.fn(),
      getRun: vi.fn(),
      cancelRun: vi.fn(),
      listArtifacts: vi.fn(),
      acquireArtifact: vi.fn().mockResolvedValue({
        release,
        resourceId: 'resource-1',
        url: 'open-science-preview://resource-1/report.txt',
        name: 'report.txt',
        mimeType: 'text/plain',
        size: 14
      })
    }
    if (releaseFails) {
      release.mockRejectedValueOnce(
        Object.assign(new Error('Capability release failed.'), { code: 'EIO' })
      )
    }
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      tasks,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    const download = await fetch(
      `http://127.0.0.1:${server.port}/api/v1/artifacts/artifact-1/content`,
      { headers: { authorization: 'Bearer test-token' } }
    )
    expect(download.status).toBe(200)
    expect(await download.text()).toBe('artifact bytes')
    expect(download.headers.get('content-disposition')).toContain('report.txt')
    expect(tasks.acquireArtifact).toHaveBeenCalledWith('artifact-1')
    expect(release).toHaveBeenCalledOnce()
    const nextResponse = await fetch(`http://127.0.0.1:${server.port}/api/bootstrap`, {
      headers: { authorization: 'Bearer test-token' }
    })
    expect(nextResponse.status).toBe(200)
    expect(await nextResponse.json()).toMatchObject({ appName: 'Open-Science' })
  })

  it('serves HTML artifacts inline while keeping the default download disposition', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    const release = vi.fn().mockResolvedValue(undefined)
    const tasks = {
      runWithCallerContext,
      subscribeProgress: () => () => undefined,
      listProjects: vi.fn(),
      createProject: vi.fn(),
      updateProject: vi.fn(),
      listSessions: vi.fn(),
      getSession: vi.fn(),
      startRun: vi.fn(),
      getRun: vi.fn(),
      cancelRun: vi.fn(),
      listArtifacts: vi.fn(),
      acquireArtifact: vi.fn().mockResolvedValue({
        release,
        resourceId: 'resource-html',
        url: 'open-science-preview://resource-html/report.html',
        name: 'report.html',
        mimeType: 'text/html',
        size: 14
      })
    }
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc: { channels: () => [], invoke: vi.fn(), releaseClient: vi.fn(), dispose: vi.fn() },
      tasks,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const endpoint = `http://127.0.0.1:${server.port}/api/v1/artifacts/artifact-html/content`
    const inlineEndpoint = `${endpoint}?disposition=inline&version=1`
    const headers = { authorization: 'Bearer test-token' }

    vi.mocked(net.fetch).mockResolvedValue(
      new Response('<!doctype html>', {
        headers: { 'content-type': 'text/plain', 'content-length': '15' }
      })
    )
    const download = await fetch(endpoint, { headers })
    expect(download.status).toBe(200)
    expect(download.headers.get('content-disposition')).toContain('attachment')
    expect(download.headers.get('content-type')).toBe('text/plain')

    vi.mocked(net.fetch).mockResolvedValue(
      new Response('<!doctype html>', {
        headers: { 'content-type': 'text/plain', 'content-length': '15' }
      })
    )
    const inline = await fetch(inlineEndpoint, { headers })
    expect(inline.status).toBe(200)
    expect(inline.headers.get('content-disposition')).toBe('inline')
    expect(inline.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(inline.headers.get('referrer-policy')).toBe('no-referrer')
    expect(await inline.text()).toBe('<!doctype html>')

    tasks.acquireArtifact.mockResolvedValueOnce({
      release,
      resourceId: 'resource-html-mime',
      url: 'open-science-preview://resource-html-mime/report.txt',
      name: 'report.txt',
      mimeType: 'text/html; charset=utf-8',
      size: 14
    })
    vi.mocked(net.fetch).mockResolvedValue(
      new Response('<!doctype html>', {
        headers: { 'content-type': 'application/octet-stream', 'content-length': '16' }
      })
    )
    const mimeInline = await fetch(inlineEndpoint, { headers })
    expect(mimeInline.status).toBe(200)
    expect(mimeInline.headers.get('content-disposition')).toBe('inline')
    expect(mimeInline.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(mimeInline.headers.get('referrer-policy')).toBe('no-referrer')

    vi.mocked(net.fetch).mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: { 'content-type': 'text/plain', 'content-length': '15' }
      })
    )
    const head = await fetch(inlineEndpoint, { method: 'HEAD', headers })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-disposition')).toBe(inline.headers.get('content-disposition'))
    expect(head.headers.get('content-type')).toBe(inline.headers.get('content-type'))
    expect(head.headers.get('content-length')).toBe(inline.headers.get('content-length'))
    expect(head.headers.get('referrer-policy')).toBe(inline.headers.get('referrer-policy'))
  })

  it('rejects inline display for non-HTML artifacts', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    const release = vi.fn().mockResolvedValue(undefined)
    const tasks = {
      runWithCallerContext,
      subscribeProgress: () => () => undefined,
      listProjects: vi.fn(),
      createProject: vi.fn(),
      updateProject: vi.fn(),
      listSessions: vi.fn(),
      getSession: vi.fn(),
      startRun: vi.fn(),
      getRun: vi.fn(),
      cancelRun: vi.fn(),
      listArtifacts: vi.fn(),
      acquireArtifact: vi.fn().mockResolvedValue({
        release,
        resourceId: 'resource-text',
        url: 'open-science-preview://resource-text/report.txt',
        name: 'report.txt',
        mimeType: 'text/plain',
        size: 4
      })
    }
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc: { channels: () => [], invoke: vi.fn(), releaseClient: vi.fn(), dispose: vi.fn() },
      tasks,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const response = await fetch(
      `http://127.0.0.1:${server.port}/api/v1/artifacts/artifact-text/content?disposition=inline&version=1`,
      { headers: { authorization: 'Bearer test-token' } }
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: {
        code: 'invalid_request',
        message: 'Inline artifact display is only supported for HTML files.'
      }
    })
    expect(release).toHaveBeenCalledOnce()
  })

  it('compresses the requested local film download and serves the original on ordinary reads', async () => {
    const header = Buffer.from(
      '524946462420000057415645666d7420100000000100010080bb000000770100020010006461746100200000',
      'hex'
    )
    const wav = Buffer.concat([header, Buffer.alloc(8192)])
    const html =
      '<meta name="open-science-research-video" content="1"><script>window.VIDEO_ASSETS={"mix.wav":"data:audio/wav;base64,' +
      wav.toString('base64') +
      '"}</script>'
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'local-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      fetchPreview: async () =>
        new Response(html, {
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(html.length)
          }
        }),
      bootstrap: {
        appName: 'Open-Science',
        appVersion: 'test',
        configRoot: '/unused',
        platform: 'test',
        versions: { node: 'test' }
      }
    })
    servers.push(server)
    const url = `http://127.0.0.1:${server.port}/preview/film`
    const headers = { authorization: 'Bearer local-token' }
    const compact = await fetch(url, {
      headers: { ...headers, 'X-Open-Science-Film-Download': 'flac' }
    })
    const payload = await compact.text()
    expect(payload).toContain('"mix.wav":"data:audio/flac;base64,')
    expect(Number(compact.headers.get('content-length'))).toBe(payload.length)
    expect(payload.length).toBeLessThan(html.length)
    expect(await (await fetch(url, { headers })).text()).toBe(html)
  })

  it.each(['before', 'after'])(
    'checks remote Preview authorization at header commit (%s)',
    async (when) => {
      let current = true
      let body!: ReadableStreamDefaultController<Uint8Array>
      const cancel = vi.fn()
      const server = await startTestWebHttpServer({
        host: '127.0.0.1',
        port: 0,
        token: 'local-token',
        staticRoot: '/unused',
        externalAccess: {
          authorizeHttp: async () => ({
            kind: 'authorized',
            principalId: 'fixture',
            isCurrent: () => current
          }),
          authorizeWebSocket: async () => undefined
        },
        rpc: { channels: () => [], invoke: vi.fn() },
        fetchPreview: async () => {
          if (when === 'before') current = false
          return new Response(
            new ReadableStream({
              start(controller) {
                body = controller
                controller.enqueue(Uint8Array.of(1))
              },
              cancel
            })
          )
        },
        bootstrap: {
          appName: 'Open-Science',
          appVersion: 'test',
          configRoot: '/unused',
          platform: 'test',
          versions: { node: 'test' }
        }
      })
      servers.push(server)
      const url = `http://127.0.0.1:${server.port}/preview/fixture`
      const response = await fetch(url)
      if (when === 'before') {
        expect(response.status).toBe(401)
        expect(cancel).toHaveBeenCalledOnce()
      } else {
        expect(response.status).toBe(200)
        current = false
        body.enqueue(Uint8Array.of(2))
        body.close()
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(Uint8Array.of(1, 2))
        expect((await fetch(url, { headers: { range: 'bytes=1-1' } })).status).toBe(401)
      }
    }
  )

  it('cancels the artifact stream and releases its capability when the client disconnects', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'open-science-web-static-'))
    roots.push(staticRoot)
    await writeFile(join(staticRoot, 'index.html'), '<!doctype html>')
    const cancelStream = vi.fn()
    vi.mocked(net.fetch).mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(2 * 1024 * 1024))
          },
          cancel: cancelStream
        }),
        { headers: { 'content-type': 'application/octet-stream' } }
      )
    )
    const release = vi.fn().mockResolvedValue(undefined)
    const tasks = {
      runWithCallerContext,
      subscribeProgress: () => () => undefined,
      listProjects: vi.fn(),
      createProject: vi.fn(),
      updateProject: vi.fn(),
      listSessions: vi.fn(),
      getSession: vi.fn(),
      startRun: vi.fn(),
      getRun: vi.fn(),
      cancelRun: vi.fn(),
      listArtifacts: vi.fn(),
      acquireArtifact: vi.fn().mockResolvedValue({
        release,
        resourceId: 'resource-disconnect',
        url: 'open-science-preview://resource-disconnect/report.bin',
        name: 'report.bin',
        mimeType: 'application/octet-stream',
        size: 2 * 1024 * 1024
      })
    }
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc: {
        channels: () => [],
        invoke: vi.fn(),
        releaseClient: vi.fn(),
        dispose: vi.fn()
      },
      tasks,
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)

    await new Promise<void>((resolve, reject) => {
      const request = httpRequest(
        `http://127.0.0.1:${server.port}/api/v1/artifacts/artifact-disconnect/content`,
        { headers: { authorization: 'Bearer test-token' } },
        (response) => {
          response.once('data', () => {
            response.destroy()
            resolve()
          })
        }
      )
      request.once('error', reject)
      request.end()
    })

    await vi.waitFor(() => {
      expect(cancelStream).toHaveBeenCalledOnce()
      expect(release).toHaveBeenCalledOnce()
    })
  })
})

it('admits case preview from the local browser and forwards remote media location to its owner', async () => {
  const invoke = vi.fn(async () => ({ index: null }))
  const fetchPreview = vi.fn(async (_request: Request, remote?: boolean) =>
    remote ? new Response(null, { status: 404 }) : new Response('case media')
  )
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: '/unused',
    rpc: {
      channels: () => [
        'caseAttachments:open',
        'packageAttachments:list',
        'preview-resources:acquire'
      ],
      invoke
    },
    fetchPreview,
    externalAccess: {
      authorizeHttp: async () => accessOnlyExternalAccess(),
      authorizeWebSocket: async () => undefined
    },
    bootstrap: {
      appName: 'Open-Science',
      appVersion: 'test',
      configRoot: '/unused',
      platform: 'test',
      versions: { node: 'test' }
    }
  })
  servers.push(server)
  const base = `http://127.0.0.1:${server.port}`
  const local = { authorization: 'Bearer test-token', origin: base }
  const rpc = (
    headers: Record<string, string>,
    channel = 'caseAttachments:open',
    args: unknown[] = []
  ): Promise<Response> =>
    fetch(`${base}/rpc/${channel}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-open-science-client': 'case-preview',
        ...headers
      },
      body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args })
    })
  expect((await rpc(local)).status).toBe(200)
  expect((await rpc({ authorization: local.authorization })).status).toBe(403)
  expect((await rpc({})).status).toBe(403)
  const input = [{ projectId: 'project' }]
  expect((await rpc(local, 'packageAttachments:list', input)).status).toBe(200)
  expect(
    (await rpc({ authorization: local.authorization }, 'packageAttachments:list', input)).status
  ).toBe(403)
  expect(
    (
      await rpc({ authorization: local.authorization }, 'preview-resources:acquire', [
        { source: 'packageAttachment', projectId: 'project' }
      ])
    ).status
  ).toBe(403)
  expect(invoke).toHaveBeenCalledTimes(2)
  const url = `${base}/preview/opaque-case-media`
  expect(await (await fetch(url, { headers: local })).text()).toBe('case media')
  expect((await fetch(url)).status).toBe(404)
  expect(fetchPreview.mock.calls.map(([, remote]) => remote)).toEqual([false, true])
})

describe('Web preview reconnect owner contract', () => {
  it('W01 replays a valid cursor after revoking the disconnected caller capabilities', async () => {
    const staticRoot = await mkdtemp(join(tmpdir(), 'web-preview-reconnect-'))
    roots.push(staticRoot)
    const path = join(staticRoot, 'report.pdf')
    await writeFile(path, new Uint8Array([1, 2, 3]))
    const resources = new ManagedPreviewResources({ resolvePath: async () => path })
    const released = vi.spyOn(resources, 'releaseOwner')
    const owners = createManagedPreviewOwnerRegistry(resources)
    const dispatcher: ApplicationCommandByNameDispatcher = {
      commandNames: () => ['preview-resources:acquire', 'preview-resources:read-range'],
      invoke: async (channel, { callerLease, args }) => {
        if (!callerLease) throw new Error('Missing caller lease')
        if (channel === 'preview-resources:acquire') {
          return owners.acquire(callerLease, args[0] as AcquireManagedPreviewRequest)
        }
        return owners.readRange(callerLease, args[0] as ReadManagedPreviewRangeRequest)
      }
    }
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot,
      rpc: { channels: () => [], invoke: vi.fn() },
      applicationCommands: {
        localWeb: dispatcher,
        remoteWeb: { ...dispatcher, rejectedCommandNames: () => [] }
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: '0.0.0',
        configRoot: staticRoot,
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const headers = {
      authorization: 'Bearer test-token',
      'x-open-science-client': 'preview-client'
    }
    const bootstrap = await (await fetch(`${base}/api/bootstrap`, { headers })).json()
    const url = new URL(`${base.replace('http:', 'ws:')}/events`)
    url.searchParams.set('client', 'preview-client')
    url.searchParams.set('eventProtocol', String(WEB_EVENT_STREAM_PROTOCOL_VERSION))
    url.searchParams.set('stream', bootstrap.eventStream.streamId)
    url.searchParams.set('after', String(bootstrap.eventStream.latestSequence))
    const sockets: WebSocket[] = []
    const open = async (): Promise<WebSocket> => {
      const socket = new WebSocket(url, { headers })
      sockets.push(socket)
      const frame = await new Promise((resolve, reject) => {
        socket.once('message', (data) => resolve(JSON.parse(data.toString())))
        socket.once('error', reject)
      })
      expect(frame).toMatchObject({
        kind: 'ready',
        latestSequence: bootstrap.eventStream.latestSequence
      })
      return socket
    }
    const rpc = (channel: string, request: unknown): Promise<Response> =>
      fetch(`${base}/rpc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ protocolVersion: WEB_RPC_PROTOCOL_VERSION, args: [request] })
      })
    try {
      const socket = await open()
      const acquired = await (
        await rpc('preview-resources:acquire', { source: 'local', path })
      ).json()
      const range = { resourceId: acquired.result.id, begin: 0, end: 3 }
      expect((await rpc('preview-resources:read-range', range)).status).toBe(200)
      socket.close()
      await vi.waitFor(() => expect(released).toHaveBeenCalledOnce())
      await open()
      expect((await rpc('preview-resources:read-range', range)).status).toBe(500)
      const fresh = await (await rpc('preview-resources:acquire', { source: 'local', path })).json()
      expect(fresh.result.id).not.toBe(range.resourceId)
      expect(
        (await rpc('preview-resources:read-range', { ...range, resourceId: fresh.result.id }))
          .status
      ).toBe(200)
    } finally {
      for (const socket of sockets) socket.close()
    }
  })
})

it('requires a local bearer for Session Film automation and capability discovery', async () => {
  const tasks = new HeadlessTaskApi({
    commands: { commandNames: () => [], invoke: async () => undefined },
    agent: {} as never
  })
  vi.spyOn(tasks, 'supportsSessionFilms').mockReturnValue(true)
  const call = vi.spyOn(tasks, 'sessionFilm').mockResolvedValue({ projectId: 'p', sessionId: 's' })
  try {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      tasks,
      rpc: { channels: () => [], invoke: async () => undefined },
      externalAccess: {
        authorizeHttp: async () => accessOnlyExternalAccess(),
        authorizeWebSocket: async () => undefined
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: 'test',
        configRoot: '/unused',
        platform: 'test',
        versions: { node: 'test' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    const headers = { authorization: 'Bearer test-token' }
    expect(
      (await (await fetch(base + '/api/bootstrap')).json()).taskCapabilities ?? []
    ).not.toContain('session-films')
    expect(
      (await (await fetch(base + '/api/bootstrap', { headers })).json()).taskCapabilities
    ).toContain('session-films')
    for (const action of ['generate', 'status', 'cancel', 'export']) {
      const blocked = await fetch(base + '/api/v1/sessions/s/film/' + action, { method: 'POST' })
      expect(blocked.status).toBe(403)
    }
    expect(call).not.toHaveBeenCalled()
    expect(
      (await fetch(base + '/api/v1/sessions/s/film/status', { method: 'POST', headers })).status
    ).toBe(200)
    expect(call).toHaveBeenCalledOnce()
  } finally {
    await tasks.dispose()
  }
})

it('distinguishes Notebook state conflicts from missing branches and Runs over HTTP', async () => {
  const tasks = new HeadlessTaskApi({
    commands: { commandNames: () => [], invoke: async () => undefined },
    agent: {} as never
  })
  const getRun = vi.spyOn(tasks, 'getNotebookRun')
  const listRuns = vi.spyOn(tasks, 'listNotebookRuns')
  try {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      tasks,
      rpc: { channels: () => [], invoke: async () => undefined },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: 'test',
        configRoot: '/unused',
        platform: 'test',
        versions: { node: 'test' }
      }
    })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}/api/v1`
    const headers = { authorization: 'Bearer test-token' }
    const scope = 'projectId=project-1&branchId=branch-1'
    const runUrl = `${base}/notebook-runs/request-1?${scope}&sessionId=session-1`
    const listUrl = `${base}/sessions/session-1/notebook-runs?${scope}&cursor=previous`

    for (const [route, method, code, status] of [
      [runUrl, getRun, 'session_branch_conflict', 409],
      [listUrl, listRuns, 'notebook_run_cursor_stale', 409],
      [listUrl, listRuns, 'session_branch_not_found', 404],
      [runUrl, getRun, 'notebook_run_not_found', 404]
    ] as const) {
      const message = `Notebook request returned ${code}.`
      method.mockRejectedValueOnce(new TaskApiError(code, message))
      const response = await fetch(route, { headers })
      expect.soft(response.status, code).toBe(status)
      expect(await response.json()).toEqual({ error: { code, message } })
    }
  } finally {
    await tasks.dispose()
  }
})

it('reads Notebook output pages only for an authenticated local CLI or MCP connection', async () => {
  const request = {
    projectId: 'project-1',
    sessionId: 'session-1',
    branchId: 'branch-1',
    runId: 'run-1',
    field: 'output',
    outputIndex: 0,
    mimeType: 'image/png',
    offset: 8192
  } as const
  const page = {
    projectId: request.projectId,
    sessionId: request.sessionId,
    branchId: request.branchId,
    runId: request.runId,
    selection: { field: 'output', outputIndex: 0, mimeType: 'image/png' },
    content: 'QQ==',
    encoding: 'base64',
    offset: 8192,
    totalCharacters: 8196
  } as const
  const tasks = new HeadlessTaskApi({
    commands: { commandNames: () => [], invoke: async () => undefined },
    agent: {} as never
  })
  const readNotebookRunOutput = vi.spyOn(tasks, 'readNotebookRunOutput').mockResolvedValue(page)
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: '/unused',
    tasks,
    rpc: { channels: () => [], invoke: async () => undefined },
    bootstrap: {
      appName: 'Open-Science',
      appVersion: 'test',
      configRoot: '/unused',
      platform: 'test',
      versions: { node: 'test' }
    }
  })
  servers.push(server)
  const baseUrl = `http://127.0.0.1:${server.port}`
  const client = new OpenScienceClient({ baseUrl, token: 'test-token' })
  try {
    expect((await client.health()).taskCapabilities).toContain('notebook-run-output')
    await expect(client.readNotebookRunOutput(request)).resolves.toEqual(page)
    expect(readNotebookRunOutput).toHaveBeenCalledExactlyOnceWith(request)

    const cookies = { cookie: 'open_science_web_token=test-token' }
    const path =
      '/api/v1/sessions/session-1/notebook-runs/run-1/output?projectId=project-1&branchId=branch-1&field=stdout'
    const response = await fetch(`${baseUrl}${path}`, { headers: cookies })
    expect(response.status).toBe(403)
    expect(readNotebookRunOutput).toHaveBeenCalledTimes(1)
  } finally {
    await tasks.dispose()
  }
})

it('advertises managed Notebook setup locally and returns the outcome for the original operation', async () => {
  const lifecycle = createNotebookEnvironmentLifecycle({
    root: '/unused',
    provisioner: undefined,
    projectProgress: () => undefined
  })
  const tasks = new HeadlessTaskApi({
    commands: { commandNames: () => [], invoke: async () => undefined },
    agent: {} as never,
    notebookEnvironment: lifecycle.managedSetup
  })
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: '/unused',
    tasks,
    externalAccess: {
      authorizeHttp: async () => accessOnlyExternalAccess(),
      authorizeWebSocket: async () => undefined
    },
    rpc: { channels: () => [], invoke: async () => undefined },
    bootstrap: {
      appName: 'Open-Science',
      appVersion: 'test',
      configRoot: '/unused',
      platform: 'test',
      versions: { node: 'test' }
    }
  })
  servers.push(server)
  const baseUrl = `http://127.0.0.1:${server.port}`
  const client = new OpenScienceClient({ baseUrl, token: 'test-token' })
  const target = { language: 'r', operationId: 'r-setup' } as const
  try {
    expect((await client.health()).taskCapabilities).toContain('notebook-setup-operations')
    const remote = new OpenScienceClient({ baseUrl, token: 'remote-token' })
    expect((await remote.health()).taskCapabilities).not.toContain('notebook-setup-operations')
    await expect(
      remote.startNotebookEnvironmentOperation({ ...target, action: 'prepare' })
    ).rejects.toMatchObject({ status: 403 })
    await expect(client.getNotebookEnvironmentOperation(target)).resolves.toMatchObject({
      status: 'unconfirmed'
    })

    await expect(
      client.startNotebookEnvironmentOperation({ ...target, action: 'prepare' })
    ).resolves.toMatchObject({
      ...target,
      status: 'preparing'
    })
    await expect(client.getNotebookEnvironmentOperation(target)).resolves.toEqual({
      ...target,
      action: 'prepare',
      status: 'failed',
      reason: 'notebook_setup_failed'
    })
    await expect(
      client.startNotebookEnvironmentOperation({ ...target, action: 'repair' })
    ).rejects.toMatchObject({
      status: 409,
      code: 'notebook_environment_operation_conflict'
    })
    await expect(
      client.cancelNotebookEnvironmentOperation({ ...target, language: 'python' })
    ).resolves.toMatchObject({ status: 'unconfirmed' })
  } finally {
    await tasks.dispose()
  }
})

it('enables only an explicitly selected available Notebook runtime on the local Task connection', async () => {
  const existing = {
    language: 'r',
    envId: '/existing/bin/R',
    interpreterPath: '/existing/bin/R',
    label: 'External R',
    provenance: 'user-own',
    version: '4.5.0',
    runnable: true
  } as const
  const enablement = { enabled: {} as Record<string, boolean>, installAuthorized: {} }
  const tasks = new HeadlessTaskApi({
    commands: { commandNames: () => [], invoke: async () => undefined },
    agent: {} as never,
    notebookRuntimes: {
      listLanguageEnvironments: async (language) => (language === 'r' ? [existing] : []),
      registerCheckedInterpreter: async ({ language, path }) =>
        language === 'r' && path === existing.interpreterPath ? existing : undefined,
      getEnablement: async () => enablement,
      setEnvironmentEnabled: async ({ envId, enabled }) => {
        enablement.enabled[envId] = enabled
        return enablement
      }
    }
  })
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: '/unused',
    tasks,
    externalAccess: {
      authorizeHttp: async () => accessOnlyExternalAccess(),
      authorizeWebSocket: async () => undefined
    },
    rpc: { channels: () => [], invoke: async () => undefined },
    bootstrap: {
      appName: 'Open-Science',
      appVersion: 'test',
      configRoot: '/unused',
      platform: 'test',
      versions: { node: 'test' }
    }
  })
  servers.push(server)
  const baseUrl = `http://127.0.0.1:${server.port}`
  const local = new OpenScienceClient({ baseUrl, token: 'test-token' })
  const remote = new OpenScienceClient({ baseUrl, token: 'remote-token' })
  const target = { language: 'r', runtimeId: existing.envId }
  try {
    expect((await local.health()).taskCapabilities).toContain('notebook-runtime-selection')
    expect((await remote.health()).taskCapabilities).not.toContain('notebook-runtime-selection')
    await expect(remote.enableNotebookRuntime(target)).rejects.toMatchObject({ status: 403 })
    await expect(
      local.registerNotebookInterpreter({ language: 'r', path: '/wrong/path' })
    ).rejects.toMatchObject({ code: 'notebook_runtime_unavailable' })
    await expect(
      local.registerNotebookInterpreter({ language: 'r', path: existing.interpreterPath })
    ).resolves.toMatchObject({ ...target, enabled: false, source: 'external' })
    await expect(
      local.enableNotebookRuntime({ ...target, language: 'python' })
    ).rejects.toMatchObject({ code: 'notebook_runtime_unavailable' })
    const response = await fetch(`${baseUrl}/api/v1/notebook-runtimes`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'enable', ...target, installAuthorized: true })
    })
    expect(response.status).toBe(400)
    await expect(local.listNotebookRuntimes('r')).resolves.toMatchObject([
      { ...target, enabled: false }
    ])
    await expect(local.enableNotebookRuntime(target)).resolves.toMatchObject({
      ...target,
      enabled: true
    })
    await expect(local.listNotebookRuntimes('python')).resolves.toEqual([])
    await expect(local.listNotebookRuntimes('r')).resolves.toMatchObject([
      { ...target, enabled: true }
    ])
  } finally {
    await tasks.dispose()
  }
})

describe('Connector Task HTTP routes', () => {
  it('routes authenticated SDK reads and writes to the same Settings snapshot', async () => {
    const snapshot = {
      connectors: [],
      customServers: [
        {
          id: 'sample',
          name: 'sample',
          displayName: 'Sample',
          transport: 'stdio',
          command: 'node',
          enabled: false
        }
      ],
      ncbi: { hasApiKey: false }
    }
    const invoke = vi.fn(async (channel: string, invocation: { args: readonly unknown[] }) => {
      if (channel === 'settings:set-custom-server-enabled')
        snapshot.customServers[0].enabled = (invocation.args[0] as { enabled: boolean }).enabled
      return snapshot
    })
    const tasks = new HeadlessTaskApi({
      commands: { commandNames: () => [], invoke },
      agent: {} as never
    })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      tasks,
      rpc: { channels: () => [], invoke: vi.fn() },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: 'test',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${server.port}`
    expect((await fetch(`${baseUrl}/api/v1/connectors`)).status).toBe(401)
    const client = new OpenScienceClient({ baseUrl, token: 'test-token' })
    expect((await client.listConnectors()).customServers[0].enabled).toBe(false)
    await client.setConnectorEnabled('sample', true)
    expect((await client.getConnector('sample')).enabled).toBe(true)
    expect(invoke).toHaveBeenCalledWith(
      'settings:set-custom-server-enabled',
      expect.objectContaining({
        args: [{ id: 'sample', enabled: true }],
        callerContext: expect.objectContaining({ surface: 'task', location: 'local' })
      })
    )
    await tasks.dispose()
  })
})

describe('Agent runtime Task HTTP routes', () => {
  it('serves the runtime list locally without exposing executable paths', async () => {
    const settings = {
      claude: { resolvedPath: '/private/claude', version: '2.1.0' },
      opencode: {},
      codebuddy: {},
      codex: {},
      claudeManaged: true,
      opencodeManaged: false,
      codebuddyManaged: false,
      codexManaged: false,
      providers: [],
      agentFrameworkId: 'claude-code',
      agentFrameworks: [
        { id: 'claude-code', displayName: 'Claude Code' },
        { id: 'opencode', displayName: 'OpenCode' },
        { id: 'codex', displayName: 'Codex' },
        { id: 'codebuddy', displayName: 'CodeBuddy' }
      ]
    }
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'settings:get-preflight') {
        return {
          claudeReady: true,
          opencodeReady: false,
          codebuddyReady: false,
          codexReady: false,
          agentFrameworkId: 'claude-code',
          agentReady: true,
          activeProviderReady: true,
          runtimeReadiness: { status: 'ready' },
          providerReadiness: { status: 'ready' }
        }
      }
      if (channel === 'settings:get-settings') return settings
      throw new Error(`Unexpected command: ${channel}`)
    })
    const tasks = new HeadlessTaskApi({
      commands: { commandNames: () => [], invoke },
      agent: {} as never
    })
    const serverOptions = {
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      tasks,
      rpc: { channels: () => [], invoke: vi.fn() },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: 'test',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    }
    const localServer = await startTestWebHttpServer(serverOptions)
    servers.push(localServer)
    const client = new OpenScienceClient({
      baseUrl: `http://127.0.0.1:${localServer.port}`,
      token: 'test-token'
    })

    await expect(client.listRuntimes()).resolves.toEqual([
      { framework: 'claude-code', status: 'ready', version: '2.1.0', source: 'managed' },
      { framework: 'opencode', status: 'missing' },
      { framework: 'codex', status: 'missing' },
      { framework: 'codebuddy', status: 'missing' }
    ])
    await tasks.dispose()
  })
})

describe('Compute Host Task HTTP routes', () => {
  it('reports an unknown password handoff to both lookup and submission', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'open-science-missing-ssh-handoff-'))
    roots.push(profile)
    const compute = {
      list: vi.fn(),
      save: vi.fn(),
      probe: vi.fn(),
      delete: vi.fn(),
      deletionStatus: vi.fn(),
      createPassword: vi.fn(),
      resetPassword: vi.fn(),
      changeAuthentication: vi.fn()
    }
    const tasks = new HeadlessTaskApi(
      {
        commands: { commandNames: () => [], invoke: vi.fn() },
        agent: {} as never,
        compute
      },
      { submissionRoot: profile }
    )
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      tasks,
      rpc: { channels: () => [], invoke: vi.fn() },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: 'test',
        configRoot: profile,
        platform: 'test',
        versions: { node: 'test' }
      }
    })
    servers.push(server)
    const local = new OpenScienceClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
      token: 'test-token'
    })
    const handoffId = '11111111-1111-4111-8111-111111111111'
    const missing = { status: 404, code: 'compute_password_handoff_not_found' }
    await expect(local.getComputeHostPasswordHandoff(handoffId)).rejects.toMatchObject(missing)
    await expect(local.submitComputeHostPassword(handoffId, 'not-used')).rejects.toMatchObject(
      missing
    )
    await expect(local.getComputeHostPasswordHandoff('malformed')).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request'
    })
    expect(compute.createPassword).not.toHaveBeenCalled()
    expect(compute.resetPassword).not.toHaveBeenCalled()
    expect(compute.changeAuthentication).not.toHaveBeenCalled()
  })

  it('serves the four local Compute Host operations and rejects remote callers', async () => {
    const host = {
      providerId: 'ssh:cluster/1',
      displayName: 'Cluster',
      sshAlias: 'cluster',
      shape: 'direct_ssh',
      executionMode: 'direct_ssh',
      authentication: {
        mode: 'ssh_config',
        credentialStatus: 'configured',
        revision: 1
      }
    } as never
    const list = vi.fn(async () => [host])
    const save = vi.fn(async () => host)
    const probe = vi.fn(async () => ({
      ok: true,
      probedAt: '2026-11-26T00:00:00.000Z',
      exitCode: 0,
      errorTail: null
    }))
    const deletionStatus = vi.fn(async () => ({ blockedByJobs: false, blockingJobs: [] }))
    const remove = vi.fn(async () => undefined)
    const tasks = new HeadlessTaskApi({
      commands: { commandNames: () => [], invoke: vi.fn() },
      agent: {} as never,
      compute: { list, save, probe, deletionStatus, delete: remove }
    })
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      tasks,
      rpc: { channels: () => [], invoke: vi.fn() },
      externalAccess: {
        authorizeHttp: async () => accessOnlyExternalAccess(),
        authorizeWebSocket: async () => undefined
      },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: 'test',
        configRoot: '/fake/root',
        platform: 'test',
        versions: { electron: '1', chrome: '1', node: '1' }
      }
    })
    servers.push(server)
    const baseUrl = `http://127.0.0.1:${server.port}`
    const local = new OpenScienceClient({ baseUrl, token: 'test-token' })
    const remote = new OpenScienceClient({ baseUrl, token: 'remote-token' })

    expect((await local.health()).taskCapabilities).toContain('compute-hosts')
    await expect(local.listComputeHosts()).resolves.toMatchObject({
      hosts: [
        expect.objectContaining({
          providerId: 'ssh:cluster/1',
          displayName: 'Cluster',
          sshAlias: 'cluster',
          shape: 'direct_ssh',
          executionMode: 'direct_ssh',
          authentication: {
            mode: 'ssh_config',
            credentialStatus: 'configured',
            revision: 1
          },
          address: 'cluster',
          username: expect.any(String),
          port: 22
        })
      ]
    })
    await expect(
      local.saveComputeHost({
        sshAlias: 'cluster',
        displayName: 'Cluster',
        user: 'researcher',
        port: 2222,
        identityFile: '/Users/researcher/.ssh/id_ed25519',
        executionMode: 'direct_ssh'
      })
    ).resolves.toMatchObject({
      providerId: 'ssh:cluster/1',
      displayName: 'Cluster',
      sshAlias: 'cluster',
      shape: 'direct_ssh',
      executionMode: 'direct_ssh',
      authentication: {
        mode: 'ssh_config',
        credentialStatus: 'configured',
        revision: 1
      },
      address: 'cluster',
      username: expect.any(String),
      port: 22
    })
    await expect(local.testComputeHost('ssh:cluster/1')).resolves.toMatchObject({
      providerId: 'ssh:cluster/1',
      probe: { ok: true }
    })
    await expect(local.removeComputeHost('ssh:cluster/1')).resolves.toEqual({
      providerId: 'ssh:cluster/1',
      removed: true,
      blockedByJobs: false
    })
    await expect(remote.listComputeHosts()).rejects.toMatchObject({ status: 403 })
    expect((await remote.health()).taskCapabilities).not.toContain('compute-hosts')

    expect(save).toHaveBeenCalledWith({
      providerId: 'ssh:cluster/1',
      sshAlias: 'cluster',
      displayName: 'Cluster',
      user: 'researcher',
      port: 2222,
      identityFile: '/Users/researcher/.ssh/id_ed25519',
      executionMode: 'direct_ssh'
    })
    expect(probe).toHaveBeenCalledWith('ssh:cluster/1')
    expect(remove).toHaveBeenCalledWith('ssh:cluster/1', {
      allowPasswordCredentialDeletion: true
    })
    await tasks.dispose()
  })
})

it.each(['legacy', 'replay'])(
  'delivers a bounded ACP burst over a healthy %s Web event socket',
  async (mode) => {
    const server = await startTestWebHttpServer({
      host: '127.0.0.1',
      port: 0,
      token: 'test-token',
      staticRoot: '/unused',
      rpc: { channels: () => [], invoke: vi.fn() },
      bootstrap: {
        appName: 'Open-Science',
        appVersion: 'test',
        configRoot: '/unused',
        platform: process.platform,
        versions: { node: process.versions.node }
      }
    })
    servers.push(server)
    const url = new URL(`ws://127.0.0.1:${server.port}/events?token=test-token&client=burst-test`)
    if (mode === 'replay') {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/bootstrap?token=test-token`)
      const bootstrap = (await response.json()) as {
        eventStream: { streamId: string; latestSequence: number }
      }
      url.searchParams.set('eventProtocol', String(WEB_EVENT_STREAM_PROTOCOL_VERSION))
      url.searchParams.set('stream', bootstrap.eventStream.streamId)
      url.searchParams.set('after', String(bootstrap.eventStream.latestSequence))
    }
    const socket = new WebSocket(url)
    const received: string[] = []
    let markers = 0
    socket.on('message', (data) => {
      const event = JSON.parse(data.toString())
      if (event.channel === 'runtime:policy-changed') markers++
      if (event.channel === 'acp:event')
        received.push(...event.payload.map((item: { id: string }) => item.id))
    })
    try {
      await new Promise<void>((resolve) => socket.once('open', resolve))
      applicationEvents.publish('runtime:policy-changed', undefined)
      await vi.waitFor(() => expect(markers).toBe(1))
      const result = new Promise<string>((resolve) => {
        socket.once('close', (code) => resolve(`closed:${code}`))
        socket.on('message', (data) => {
          if (JSON.parse(data.toString()).channel === 'runtime:policy-changed') resolve('available')
        })
      })
      const events = Array.from({ length: 130 }, (_, index) =>
        toAcpRuntimeEvent(
          {
            sessionId: 'session-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'x'.repeat(64 * 1024) }
            }
          },
          `event-${index}`,
          index + 1
        )
      )
      // Each batch is legal; only aggregate socket buffering exceeds the old 16 MiB guard.
      for (let index = 0; index < events.length; index += 50) {
        const batch = events.slice(index, index + 50)
        expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThan(8 * 1024 * 1024)
        applicationEvents.publish('acp:event', batch)
      }
      applicationEvents.publish('runtime:policy-changed', undefined)
      expect(await result).toBe('available')
      expect(received).toEqual(events.map((event) => event.id))
    } finally {
      socket.terminate()
    }
  }
)

it('rechecks remote authorization before draining a queued Web event', async () => {
  let authorized = true
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: '/unused',
    rpc: { channels: () => [], invoke: vi.fn() },
    externalAccess: {
      authorizeHttp: async () => 'denied',
      authorizeWebSocket: async () => ({
        ...authorizedExternalAccess(),
        isCurrent: () => authorized
      })
    },
    bootstrap: {
      appName: 'Open-Science',
      appVersion: 'test',
      configRoot: '/unused',
      platform: process.platform,
      versions: { node: process.versions.node }
    }
  })
  servers.push(server)
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/events?client=revoked-burst`)
  const received: unknown[] = []
  socket.on('message', (data) => received.push(JSON.parse(data.toString())))
  let releaseWrite: (() => void) | undefined
  try {
    await new Promise<void>((resolve) => socket.once('open', resolve))
    applicationEvents.publish('runtime:policy-changed', undefined)
    await vi.waitFor(() => expect(received).toHaveLength(1))
    received.length = 0
    const send = WebSocket.prototype.send
    // The real first write succeeds, but its completion is held so the second event queues.
    const heldWrite = vi.spyOn(WebSocket.prototype, 'send').mockImplementationOnce(function (
      this: WebSocket,
      data,
      callback
    ) {
      send.call(this, data, {}, (error?: Error) => {
        releaseWrite = () => (callback as (error?: Error) => void)(error)
      })
    })
    const closed = new Promise<number>((resolve) => socket.once('close', resolve))
    applicationEvents.publish('runtime:policy-changed', undefined)
    applicationEvents.publish('settings:connector-runtime-changed', undefined)
    await vi.waitFor(() => {
      expect(received).toHaveLength(1)
      expect(releaseWrite).toBeTypeOf('function')
    })
    authorized = false
    releaseWrite!()
    expect(await closed).toBe(1008)
    expect(received).toHaveLength(1)
    expect(heldWrite).toHaveBeenCalledOnce()
  } finally {
    vi.restoreAllMocks()
    socket.terminate()
  }
})

it('preserves the existing Web single-frame framing allowance', async () => {
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: '/unused',
    rpc: { channels: () => [], invoke: vi.fn() },
    bootstrap: {
      appName: 'Open-Science',
      appVersion: 'test',
      configRoot: '/unused',
      platform: process.platform,
      versions: { node: process.versions.node }
    }
  })
  servers.push(server)
  const socket = new WebSocket(
    `ws://127.0.0.1:${server.port}/events?token=test-token&client=frame-allowance`
  )
  try {
    await new Promise<void>((resolve) => socket.once('open', resolve))
    const result = new Promise<string>((resolve) => {
      socket.once('close', (code) => resolve(`closed:${code}`))
      socket.once('message', (data) => resolve(JSON.parse(data.toString()).payload[0].text))
    })
    const text = 'x'.repeat(16 * 1024 * 1024 + 32 * 1024)
    applicationEvents.publish('acp:event', [
      {
        id: 'allowance',
        timestamp: 1,
        level: 'info',
        sessionId: 'session-1',
        kind: 'message',
        role: 'assistant',
        text
      }
    ])
    const actual = await result
    expect(actual.length, actual.startsWith('closed:') ? actual : 'received text length').toBe(
      text.length
    )
    expect(actual === text).toBe(true)
  } finally {
    socket.terminate()
  }
})

it('recovers a lost submission response through the real SDK and CLI without starting twice', async () => {
  const root = await mkdtemp(join(tmpdir(), 'submission-http-'))
  roots.push(root)
  let finish!: () => void
  const preparation = new Promise<void>((resolve) => {
    finish = resolve
  })
  const run = {
    id: 'run-receipt',
    requestId: 'request-receipt',
    projectId: 'project',
    sessionId: 'session',
    cwd: root,
    status: 'completed' as const,
    startedAt: 1,
    completedAt: 2,
    artifacts: [],
    preferredComputeHostIds: []
  }
  const startRun = vi.fn(async () => {
    await preparation
    return run
  })
  const owner = new TaskSubmissions(root, { loadRuns: async () => [], startRun })
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: root,
    rpc: { channels: () => [], invoke: vi.fn() },
    tasks: {
      runWithCallerContext: (_context, operation) => operation(),
      supportsSubmissions: () => true,
      submitRun: (id, request) => owner.submit(id, request),
      getSubmission: (id) => owner.get(id),
      subscribeProgress: () => () => undefined,
      listProjects: vi.fn(),
      createProject: vi.fn(),
      updateProject: vi.fn(),
      listSessions: vi.fn(),
      getSession: vi.fn(),
      startRun: vi.fn(),
      getRun: async () => run,
      cancelRun: vi.fn(),
      listArtifacts: vi.fn(),
      acquireArtifact: vi.fn()
    },
    externalAccess: {
      authorizeHttp: async () => authorizedExternalAccess(),
      authorizeWebSocket: vi.fn()
    },
    bootstrap: {
      appName: 'Open-Science',
      appVersion: 'test',
      configRoot: root,
      platform: 'test',
      versions: { node: 'test' }
    }
  })
  servers.push(server)
  const baseUrl = `http://127.0.0.1:${server.port}`
  const client = new OpenScienceClient({ baseUrl, token: 'test-token' })
  const lostResponse = new OpenScienceClient({
    baseUrl,
    token: 'test-token',
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init)
      if (init?.method === 'PUT') {
        await response.arrayBuffer()
        throw Object.assign(new Error('Response connection lost after admission.'), {
          code: 'timeout'
        })
      }
      return response
    }
  })
  try {
    await expect(
      lostResponse.startRun(
        { project: 'project', prompt: 'Research', otelTraces: true },
        { requestId: 'request-receipt' }
      )
    ).rejects.toMatchObject({ code: 'timeout', requestId: 'request-receipt' })
    const identical = { project: 'project', prompt: 'Research', otelTraces: true }
    const [first, duplicate] = await Promise.all([
      client.submitRun('request-receipt', identical),
      client.submitRun('request-receipt', {
        prompt: 'Research',
        project: 'project',
        otelTraces: true
      })
    ])
    expect(first).toMatchObject({ requestId: 'request-receipt', status: 'pending' })
    expect(duplicate).toEqual(first)
    await expect(
      client.submitRun('request-receipt', { ...identical, prompt: 'Changed study' })
    ).rejects.toMatchObject({ code: 'submission_conflict', requestId: 'request-receipt' })
    expect(startRun).toHaveBeenCalledOnce()
    expect(startRun).toHaveBeenCalledWith(identical, 'request-receipt')
    expect((await fetch(`${baseUrl}/api/v1/run-submissions/request-receipt`)).status).toBe(403)
    finish()
    const log = vi.fn()
    await runTaskCommand(
      parseCliArgs(['run', 'wait', '--request-id', 'request-receipt', '--json']),
      {
        connect: async () => client,
        log,
        stdinIsTTY: true
      }
    )
    expect(log).toHaveBeenCalledOnce()
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ id: run.id, status: 'completed' })
    expect(startRun).toHaveBeenCalledOnce()
  } finally {
    finish()
    await owner.dispose()
  }
})

it('only upgrades authenticated same-origin browser clients and never accepts raw browser commands', async () => {
  const staticRoot = await mkdtemp(join(tmpdir(), 'os-browser-http-'))
  roots.push(staticRoot)
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot,
    rpc: { channels: () => [], invoke: async () => undefined },
    bootstrap: {
      appName: 'Open-Science',
      appVersion: '0.0.0',
      configRoot: staticRoot,
      platform: 'darwin',
      versions: { electron: '1', chrome: '1', node: '1' }
    }
  })
  servers.push(server)
  const origin = 'http://127.0.0.1:' + server.port
  const endpoint =
    'ws://127.0.0.1:' + server.port + '/browser?client=5702c53b-eb56-4af9-892f-44116516b836'
  const cookie = 'open_science_web_token=test-token'
  const connect = async (headers: Record<string, string>): Promise<number> =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(endpoint, { headers })
      socket.on('unexpected-response', (_, res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      socket.on('open', () =>
        socket.send(JSON.stringify({ type: 'Runtime.evaluate', expression: '1' }))
      )
      socket.on('close', (code) => resolve(code))
      socket.on('error', reject)
    })
  expect(await connect({ origin })).toBe(401)
  expect(await connect({ origin: 'https://other.invalid', cookie })).toBe(401)
  expect(await connect({ origin, cookie })).toBe(1008)
  const context = vi
    .spyOn(HostedProfiles.prototype, 'context')
    .mockRejectedValue(new Error('Browser unavailable'))
  try {
    const socket = new WebSocket(endpoint, { headers: { origin, cookie } })
    await new Promise<void>((resolve) => socket.once('open', resolve))
    const observed: string[] = []
    socket.on('message', (data) => observed.push(data.toString()))
    applicationEvents.publish('project:created', {
      id: 'browser-test',
      name: 'Browser',
      description: '',
      isExample: false,
      createdAt: 1,
      updatedAt: 1
    })
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    socket.send(
      JSON.stringify({
        type: 'attach',
        width: 640,
        height: 480,
        id: 'bfc91111-9935-4f0d-b718-8c7eedc5abee',
        url: 'https://example.invalid'
      })
    )
    await closed
    expect(observed.map((data) => JSON.parse(data))).toEqual([
      { type: 'error', reason: 'unavailable' }
    ])
    expect(context).toHaveBeenCalledOnce()
  } finally {
    context.mockRestore()
  }
})

it('does not release hosted browser ownership when its transport disconnects', async () => {
  const release = vi.spyOn(HostedBrowsers.prototype, 'release')
  const server = await startTestWebHttpServer({
    host: '127.0.0.1',
    port: 0,
    token: 'test-token',
    staticRoot: '/unused',
    rpc: { channels: () => [], invoke: async () => undefined },
    bootstrap: {
      appName: 'Open-Science',
      appVersion: '0.0.0',
      configRoot: '/unused',
      platform: 'darwin',
      versions: { electron: '1', chrome: '1', node: '1' }
    }
  })
  servers.push(server)
  const origin = 'http://127.0.0.1:' + server.port
  const socket = new WebSocket(
    `ws://127.0.0.1:${server.port}/browser?client=browser-reconnect-client`,
    { headers: { origin, cookie: 'open_science_web_token=test-token' } }
  )
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
  socket.close()
  await closed
  expect(release).not.toHaveBeenCalled()
})

it.each([true, false])(
  'retains all browser resources for reconnect, browser first %s',
  async (browserFirst) => {
    const { WebClientLeaseRegistry } = await import('./http-server')
    const release = vi.fn()
    const registry = new WebClientLeaseRegistry(release)
    const open = (): ReturnType<typeof registry.acquireSocket> =>
      registry.acquireSocket('local', 'client', 'client')
    vi.useFakeTimers()
    try {
      const browser = open(),
        events = open()
      if (browserFirst) browser.release(true, true)
      events.release()
      if (!browserFirst) browser.release(true, true)
      vi.advanceTimersByTime(14999)
      expect(release).not.toHaveBeenCalled()
      const reattached = open()
      vi.advanceTimersByTime(15000)
      expect(release).not.toHaveBeenCalled()
      reattached.release(true, true)
      vi.advanceTimersByTime(15000)
      expect(release).toHaveBeenCalledExactlyOnceWith('client', 'local')
    } finally {
      registry.dispose()
      vi.useRealTimers()
    }
  }
)
