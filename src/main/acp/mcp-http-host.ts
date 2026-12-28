import { OpenCodeDesktopTools } from './opencode-desktop-tools'
import {
  desktopEndpointEnv,
  desktopReadsOnlyEnv,
  desktopTokenEnv
} from '../agent-framework/opencode-desktop-plugin'
import {
  notebookRouteEndpointEnv,
  notebookRouteTokenEnv,
  buildOpenCodeNotebookPlugin
} from '../agent-framework/opencode-notebook-plugin'
import { pathToFileURL } from 'node:url'
import type { ResolvedAgentBackend } from '../agent-framework'
import { dirname, join } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { REPL_EXECUTE_DOC } from '../notebook/mcp-server'
import { OpenCodeNotebookRoute } from './opencode-notebook-route'
import { createWebMcpServer, type WebMcpHandler } from '../web/mcp-server'
import {
  HarnessToolReceipts,
  HARNESS_RECEIPTS,
  HARNESS_INVOCATION,
  HARNESS_RECEIPT_METHOD,
  receiptQuerySchema,
  type ReceiptQuery
} from '../harness-acp/tool-receipts'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { McpServer } from '@agentclientprotocol/sdk'
import {
  type SkillRuntimeEnvironment,
  environmentFromProcess,
  isOwnedSkillRuntimeAcpServer
} from '../skills/runtime-mcp-config'

import type { McpServer as ModelContextProtocolServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

import type { ArtifactMcpEnvironment } from '../artifacts/mcp-server'
import type { NotebookMcpEnvironment } from '../notebook/mcp-server'
import type { LiteratureLibraryMcpHandler } from '../literature/library-mcp-server'
import type { LiteratureMcpHandler } from '../literature/mcp-server'
import type { PptxMcpHandler } from '../pptx-edit/mcp-server'
import type { SkillImportMcpEnvironment } from '../skills/mcp-server'
import type { PlanMcpEnvironment } from '../session-plan/plan-mcp-server'
import type { HostMessageMcpHandler } from '../side-chat/host-message-mcp-server'
import type { ImageMcpEnvironment } from '../image-model/mcp-server'
import { createLogger } from '@aipoch/diagnostics/node'
import { RecoverableLocalRpcListener } from '../local-rpc-transport'
import {
  LOCAL_RESOURCE_BUDGETS,
  ResourceBudgetExceededError,
  readBoundedJsonBody
} from '../resource-budget'

type StreamableHTTPServerTransport =
  import('@modelcontextprotocol/sdk/server/streamableHttp.js').StreamableHTTPServerTransport
type StreamableHTTPServerTransportWithSessionClose = StreamableHTTPServerTransport & {
  onsessionclosed?: (sessionId: string) => void
}

const log = createLogger('mcp-http-host')

type HostConnection = {
  endpoint: string
  token: string
}

// The MCP server kinds this host serves; each maps to a factory + a per-session environment.
const SERVER_KINDS = [
  'artifact',
  'image',
  'notebook',
  'skill-import',
  'skills',
  'plan',
  'host-message',
  'schedule',
  'library',
  'literature',
  'pptx',
  'web'
] as const
type ServerKind = (typeof SERVER_KINDS)[number]

const isServerKind = (value: string): value is ServerKind =>
  (SERVER_KINDS as readonly string[]).includes(value)

// Kinds whose `notifications/cancelled` must reach the still-running tool POST. The host keeps one
// transport per MCP session, while this routing also covers requests that arrive before dispatch.
const CANCELLABLE_TOOL_KINDS: ReadonlySet<ServerKind> = new Set([
  'artifact',
  'image',
  'notebook',
  'skill-import',
  'skills',
  'plan',
  'library',
  'literature',
  'web'
])
const HTTP_MCP_SESSION_IDLE_TIMEOUT_MS = 10 * 60_000

// The per-session environment registered for each kind, used to build its MCP server.
type SessionEntry = {
  revisions?: Partial<Record<ServerKind, string>>
  receiptScopes?: Partial<Record<ServerKind, string>>
  callerIds?: Partial<Record<ServerKind, string>>
  skills?: SkillRuntimeEnvironment
  artifact?: ArtifactMcpEnvironment
  image?: ImageMcpEnvironment
  notebook?: NotebookMcpEnvironment
  notebookRoute?: { token: string; listed: boolean }
  skillImport?: SkillImportMcpEnvironment
  plan?: PlanMcpEnvironment
  planRouteToken?: string
  schedule?: { token: string; server: () => ModelContextProtocolServer }
  hostMessage?: HostMessageMcpHandler
  library?: { handler: LiteratureLibraryMcpHandler; token: symbol }
  web?: { handler: WebMcpHandler; token: string }
  literature?: { handler: LiteratureMcpHandler; token: symbol }
  pptx?: { handler: PptxMcpHandler; token: symbol }
}

type HttpMcpSession = {
  id: string
  kind: ServerKind
  routingId: string
  routeToken?: string
  capabilityRevision?: string
  registration: SessionEntry
  server: ModelContextProtocolServer
  transport: StreamableHTTPServerTransport
  receive?: NonNullable<StreamableHTTPServerTransport['onmessage']>
  send: NonNullable<StreamableHTTPServerTransport['send']>
  requestContexts: Map<string, HttpMcpRequestContext>
  sendHandlers: Map<string, NonNullable<StreamableHTTPServerTransport['send']>>
  activeRequests: number
  lastActivityAt: number
  idleTimer?: ReturnType<typeof setTimeout>
}

type HttpMcpRequestContext = {
  routingId: string
  kind: ServerKind
  caller: string
  response: ServerResponse
  receive: NonNullable<StreamableHTTPServerTransport['onmessage']>
  webReceiptCurrent?: () => boolean
}

const RECEIPT_AUTHORITY_KEYS = {
  artifact: 'artifact',
  image: 'image',
  notebook: 'notebook',
  'skill-import': 'skillImport',
  skills: 'skills',
  plan: 'planRouteToken',
  'host-message': 'hostMessage',
  schedule: 'schedule',
  library: 'library',
  literature: 'literature',
  pptx: 'pptx',
  web: 'web'
} as const
const receiptAuthority = (entry: SessionEntry | undefined, kind: ServerKind): unknown =>
  entry?.[RECEIPT_AUTHORITY_KEYS[kind]]

const writeJson = (response: ServerResponse, statusCode: number, payload: unknown): void => {
  response.writeHead(statusCode, { 'content-type': 'application/json' })
  response.end(`${JSON.stringify(payload)}\n`)
}

// Hosts the app's session-scoped MCP servers over a local, token-authenticated HTTP endpoint, for
// agent frameworks that only accept http/sse MCP. The runtime registers
// each session's per-kind environment and passes the agent an http McpServer config pointing here;
// requests are routed by `/mcp/<kind>/<sessionId>`. MCP transports stay alive for the protocol
// session so clients that require Mcp-Session-Id can complete initialization and tool discovery.
class AgentMcpHttpHost {
  openCodeReadGateway?: OpenCodeDesktopTools

  get desktopTools(): OpenCodeDesktopTools | undefined {
    return this.openCodeReadGateway?.readsOnly ? undefined : this.openCodeReadGateway
  }

  async enableDesktopTools(
    backend: ResolvedAgentBackend,
    dedicated = false
  ): Promise<ResolvedAgentBackend> {
    if (!backend.opencodeDesktopPlugin || !backend.opencodeUsageApi) return backend
    const { endpoint } = await this.ensureStarted()
    this.openCodeReadGateway?.close()
    const routes = new OpenCodeDesktopTools(
      endpoint + '/opencode/desktop',
      'Bearer ' + this.token,
      backend.opencodeUsageApi,
      dedicated,
      backend.opencodeSkillReads
    )
    this.openCodeReadGateway = routes
    const config = JSON.parse(backend.env.OPENCODE_CONFIG_CONTENT)
    const plugin = [...(config.plugin ?? []), pathToFileURL(backend.opencodeDesktopPlugin).href]
    const managed = { ...config, permission: { ...config.permission, read: 'ask' }, plugin }
    const env = {
      ...backend.env,
      [desktopEndpointEnv]: routes.endpoint,
      [desktopTokenEnv]: routes.token,
      [desktopReadsOnlyEnv]: dedicated ? '1' : '0'
    }
    // Dedicated Sessions keep their native MCP clients, including Notebook.
    if (dedicated) {
      return { ...backend, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(managed) } }
    }
    const notebookRoute = await this.createOpenCodeNotebookRoute()
    const notebookPlugin = join(dirname(backend.opencodeDesktopPlugin), 'notebook.mjs')
    const notebookPluginContent = buildOpenCodeNotebookPlugin(REPL_EXECUTE_DOC)
    await mkdir(dirname(notebookPlugin), { recursive: true })
    await writeFile(notebookPlugin, notebookPluginContent, 'utf8')
    return {
      ...backend,
      opencodeConfigFiles: [
        ...(backend.opencodeConfigFiles ?? []).filter((file) => file.path !== notebookPlugin),
        { path: notebookPlugin, content: notebookPluginContent }
      ],
      env: {
        ...env,
        [notebookRouteEndpointEnv]: notebookRoute.connection.endpoint,
        [notebookRouteTokenEnv]: notebookRoute.connection.token,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          ...managed,
          plugin: [...plugin, pathToFileURL(notebookPlugin).href]
        })
      }
    }
  }

  private processNotebookRoute?: OpenCodeNotebookRoute

  get openCodeNotebookRoute(): OpenCodeNotebookRoute | undefined {
    return this.processNotebookRoute
  }
  private readonly receipts?: HarnessToolReceipts
  private readonly token: string
  private readonly host: string
  private readonly requestBytes: number
  private listener: RecoverableLocalRpcListener | undefined
  private endpoint: string | undefined
  private readonly sessions = new Map<string, SessionEntry>()
  private readonly httpSessions = new Map<string, HttpMcpSession>()
  private readonly notebookDiscovery = new EventEmitter()
  // Active HTTP POSTs remain addressable while their request body or tool handler is pending.
  // Entries live only until that response closes, and request IDs are scoped to the bound route.
  private readonly toolRequests = new Map<
    string,
    {
      routingId: string
      kind: ServerKind
      receive: NonNullable<StreamableHTTPServerTransport['onmessage']>
      caller: string
      response: ServerResponse
    }
  >()
  private readonly pendingWebCancellations = new Map<
    string,
    { cancel: (respond: boolean) => Promise<void> }
  >()

  // Keep cancellations only for POSTs already arriving; never retain unknown IDs for future calls.
  private readonly readingToolRequests = new Map<
    ServerResponse,
    {
      routingId: string
      caller: string
      kind: ServerKind
      cancelledIds: Set<string>
      cancellationBytes: number
    }
  >()

  private async settlePendingWebCancellation(key: string, respond: boolean): Promise<void> {
    const pending = this.pendingWebCancellations.get(key)
    if (!pending) return
    await pending.cancel(respond)
  }

  private bumpCapabilityRevision(entry: SessionEntry, kind: ServerKind): void {
    entry.revisions = { ...entry.revisions, [kind]: randomUUID() }
  }

  private touchHttpSession(session: HttpMcpSession): void {
    session.lastActivityAt = Date.now()
    if (session.idleTimer) clearTimeout(session.idleTimer)
    const expire = (): void => {
      if (this.httpSessions.get(session.id) !== session) return
      const remaining = HTTP_MCP_SESSION_IDLE_TIMEOUT_MS - (Date.now() - session.lastActivityAt)
      if (session.activeRequests > 0) {
        if (remaining > 0) {
          session.idleTimer = setTimeout(expire, remaining)
          session.idleTimer.unref?.()
        } else session.idleTimer = undefined
        return
      }
      if (remaining > 0) {
        session.idleTimer = setTimeout(expire, remaining)
        session.idleTimer.unref?.()
        return
      }
      this.forgetHttpSession(session)
      void Promise.allSettled([session.transport.close(), session.server.close()])
    }
    session.idleTimer = setTimeout(expire, HTTP_MCP_SESSION_IDLE_TIMEOUT_MS)
    session.idleTimer.unref?.()
  }

  private forgetHttpSession(session: HttpMcpSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = undefined
    if (this.httpSessions.get(session.id) === session) this.httpSessions.delete(session.id)
  }

  private restoreHttpRouteSessions(
    kind: 'notebook' | 'plan',
    routingId: string,
    routeToken: string,
    registration: SessionEntry
  ): void {
    for (const session of this.httpSessions.values()) {
      if (session.kind !== kind || session.routingId !== routingId) continue
      if (session.routeToken !== routeToken) continue
      session.registration = registration
      session.capabilityRevision = registration.revisions?.[kind]
      this.touchHttpSession(session)
    }
  }

  constructor(
    options: {
      token?: string
      host?: string
      requestBytes?: number
      receiptDirectory?: string
    } = {}
  ) {
    if (options.receiptDirectory) this.receipts = new HarnessToolReceipts(options.receiptDirectory)
    this.token = options.token ?? randomUUID()
    this.host = options.host ?? '127.0.0.1'
    this.requestBytes = options.requestBytes ?? LOCAL_RESOURCE_BUDGETS.requestBytes
  }

  // Starts the HTTP server once on an ephemeral port and returns its connection details.
  async ensureStarted(): Promise<HostConnection> {
    if (!this.listener) {
      const server = createServer((request, response) => {
        void this.handleRequest(request, response).catch(() => {
          if (response.headersSent) response.destroy()
          else writeJson(response, 500, { error: 'MCP request failed.' })
        })
      })
      this.listener = new RecoverableLocalRpcListener(
        server,
        { name: 'agent-mcp', host: this.host, transport: 'tcp' },
        (error) => log.error('MCP HTTP listener failed', { error })
      )
    }
    const listener = this.listener
    const { endpoint } = await listener.ensureListening()
    if (listener !== this.listener) throw new Error('MCP HTTP host was closed.')
    this.endpoint = endpoint
    return { endpoint, token: this.token }
  }

  async createOpenCodeNotebookRoute(): Promise<OpenCodeNotebookRoute> {
    const { endpoint } = await this.ensureStarted()
    this.processNotebookRoute?.close()
    const route = new OpenCodeNotebookRoute(
      { endpoint: endpoint + '/opencode/notebook', token: randomUUID() },
      () => {
        if (this.processNotebookRoute === route) this.processNotebookRoute = undefined
      }
    )
    this.processNotebookRoute = route
    return route
  }

  bindOpenCodeNotebookTurn(
    routingId: string,
    providerSessionId: string,
    appSessionId: string,
    promptMessageId: string
  ): (() => void) | undefined {
    if (!this.processNotebookRoute || !this.sessions.get(routingId)?.notebookRoute) return undefined
    return this.processNotebookRoute.bindHttpTurn(
      providerSessionId,
      appSessionId,
      promptMessageId,
      this.urlFor('notebook', routingId),
      this.token,
      this.sessions.get(routingId)?.notebook?.bindManagedTurn?.(promptMessageId)
    )
  }

  async close(): Promise<void> {
    const listener = this.listener
    const binding = listener?.stopRecovery()
    const server = listener?.server
    this.listener = undefined
    this.endpoint = undefined
    this.clear()

    if (!server) return
    if (binding) await binding

    const closing = new Promise<void>((resolve, reject) => {
      server.close((error) =>
        error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING'
          ? reject(error)
          : resolve()
      )
    })
    server.closeAllConnections()
    await closing
  }

  private publishToolClient(kind: ServerKind, routingId: string, entry: SessionEntry): void {
    entry.callerIds ??= {}
    entry.callerIds[kind] = randomUUID()
    this.sessions.set(routingId, entry)
  }

  // Registers (or replaces) the artifact environment for one routing id; re-registration on resume
  // simply overwrites, mirroring the stdio path which respawns with fresh env each connect.
  registerArtifact(routingId: string, environment: ArtifactMcpEnvironment): void {
    const entry = this.sessions.get(routingId) ?? {}
    entry.artifact = environment
    this.bumpCapabilityRevision(entry, 'artifact')
    this.publishToolClient('artifact', routingId, entry)
  }

  registerImage(routingId: string, environment: ImageMcpEnvironment): void {
    this.cancelToolRoute('image', routingId)
    const entry = this.sessions.get(routingId) ?? {}
    entry.image = environment
    this.bumpCapabilityRevision(entry, 'image')
    this.publishToolClient('image', routingId, entry)
  }

  registerNotebook(routingId: string, environment: NotebookMcpEnvironment): () => void {
    const entry = this.sessions.get(routingId) ?? {}
    const previousEnvironment = entry.notebook
    const previousRoute = entry.notebookRoute
    const route = { token: randomUUID(), listed: false }
    entry.notebook = environment
    entry.notebookRoute = route
    this.sessions.set(routingId, entry)
    if (previousRoute) this.notebookDiscovery.emit(previousRoute.token)
    return () => {
      const current = this.sessions.get(routingId)
      if (current?.notebookRoute !== route) return
      current.notebook = previousEnvironment
      current.notebookRoute = previousRoute
      this.notebookDiscovery.emit(route.token)
      if (previousRoute)
        this.restoreHttpRouteSessions('notebook', routingId, previousRoute.token, current)
    }
  }

  // CodeBuddy can resume before its new MCP client has finished listing tools.
  // Discovery can also precede the resume response, so remember it on this publication.
  async waitForNotebookTools(url: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const routingId = decodeURIComponent(new URL(url).pathname.slice('/mcp/notebook/'.length))
    const route = this.sessions.get(routingId)?.notebookRoute
    if (!route || this.urlFor('notebook', routingId) !== url)
      throw new Error('Notebook route is unavailable.')
    if (!route.listed) await once(this.notebookDiscovery, route.token, { signal })
    signal.throwIfAborted()
    if (!route.listed || this.sessions.get(routingId)?.notebookRoute !== route)
      throw new Error('Notebook route was superseded.')
  }

  registerSkillImport(routingId: string, environment: SkillImportMcpEnvironment): void {
    const entry = this.sessions.get(routingId) ?? {}
    entry.skillImport = environment
    this.bumpCapabilityRevision(entry, 'skill-import')
    this.publishToolClient('skill-import', routingId, entry)
  }

  registerReceiptScope(routingId: string, scope: string, kind: ServerKind = 'notebook'): void {
    // Optional services may be installed after Session commit; a scope alone exposes no endpoint.
    const entry = this.sessions.get(routingId) ?? {}
    entry.receiptScopes = { ...entry.receiptScopes, [kind]: scope }
    this.sessions.set(routingId, entry)
  }

  registerSkillRuntime(server: McpServer): {
    server: McpServer
    routingId: string
    release(): void
  } {
    if (!isOwnedSkillRuntimeAcpServer(server) || !('env' in server))
      throw new Error('Only host-owned Skill loaders may use the HTTP facade')
    const environment = environmentFromProcess(
      Object.fromEntries(server.env.map(({ name, value }) => [name, value]))
    )
    // Unique per provision: rollback or a stale generation cannot revoke its successor.
    const routingId = randomUUID()
    const url = this.urlFor('skills', routingId)
    this.sessions.set(routingId, { skills: environment })
    return {
      routingId,
      server: {
        type: 'http',
        name: server.name,
        url,
        headers: [{ name: 'authorization', value: `Bearer ${this.token}` }]
      },
      release: () => this.unregister(routingId)
    }
  }

  registerPlan(routingId: string, environment: PlanMcpEnvironment): () => (() => void) | undefined {
    const entry = this.sessions.get(routingId) ?? {}
    const previousPlan = entry.plan
    const previousRouteToken = entry.planRouteToken
    const routeToken = randomUUID()
    entry.plan = environment
    entry.planRouteToken = routeToken
    this.sessions.set(routingId, entry)
    return () => {
      if (this.sessions.get(routingId)?.planRouteToken !== routeToken) return undefined
      return () => {
        if (!previousPlan || !previousRouteToken) return
        const restored = this.sessions.get(routingId) ?? {}
        restored.plan = previousPlan
        restored.planRouteToken = previousRouteToken
        this.sessions.set(routingId, restored)
        this.restoreHttpRouteSessions('plan', routingId, previousRouteToken, restored)
      }
    }
  }

  registerHostMessage(routingId: string, handler: HostMessageMcpHandler): void {
    const entry = this.sessions.get(routingId) ?? {}
    entry.hostMessage = handler
    this.bumpCapabilityRevision(entry, 'host-message')
    this.sessions.set(routingId, entry)
  }

  captureSessionToolRoute(
    kind: 'artifact' | 'image' | 'notebook' | 'skill-import' | 'plan' | 'host-message',
    routingId: string
  ): (() => void) | undefined {
    const entry = this.sessions.get(routingId)
    if (!entry) return undefined
    const key =
      kind === 'skill-import' ? 'skillImport' : kind === 'host-message' ? 'hostMessage' : kind
    const environment = entry[key]
    if (!environment) return undefined
    const snapshot: SessionEntry = { [key]: environment }
    if (kind === 'notebook') snapshot.notebookRoute = entry.notebookRoute
    if (kind === 'plan') snapshot.planRouteToken = entry.planRouteToken
    const callerId = entry.callerIds?.[kind]
    const scope = entry.receiptScopes?.[kind]
    return () => {
      const restored = this.sessions.get(routingId) ?? {}
      if (
        kind === 'notebook' &&
        restored.notebookRoute !== snapshot.notebookRoute &&
        restored.notebookRoute
      )
        this.notebookDiscovery.emit(restored.notebookRoute.token)
      Object.assign(restored, snapshot)
      if (
        kind === 'artifact' ||
        kind === 'image' ||
        kind === 'skill-import' ||
        kind === 'host-message'
      )
        this.bumpCapabilityRevision(restored, kind)
      if (callerId) restored.callerIds = { ...restored.callerIds, [kind]: callerId }
      if (scope) restored.receiptScopes = { ...restored.receiptScopes, [kind]: scope }
      this.sessions.set(routingId, restored)
      if (kind === 'notebook' && snapshot.notebookRoute)
        this.restoreHttpRouteSessions('notebook', routingId, snapshot.notebookRoute.token, restored)
      if (kind === 'plan' && snapshot.planRouteToken)
        this.restoreHttpRouteSessions('plan', routingId, snapshot.planRouteToken, restored)
    }
  }

  registerWeb(routingId: string, handler: WebMcpHandler): () => void {
    this.cancelToolRoute('web', routingId)
    const entry = this.sessions.get(routingId) ?? {}
    const token = randomUUID()
    entry.web = { handler, token }
    this.sessions.set(routingId, entry)
    return () => {
      const current = this.sessions.get(routingId)
      if (current?.web?.token !== token) return
      delete current.web
      this.cancelToolRoute('web', routingId)
    }
  }

  rebindWeb(routingId: string, handler: WebMcpHandler): void {
    const entry = this.sessions.get(routingId)
    if (!entry?.web) throw new Error('No Web route to bind')
    entry.web = { ...entry.web, handler }
  }

  captureWebRoute(routingId: string): (() => void) | undefined {
    const entry = this.sessions.get(routingId)
    const web = entry?.web
    if (!web) return undefined
    const scope = entry.receiptScopes?.web
    return () => {
      this.cancelToolRoute('web', routingId)
      const restored = this.sessions.get(routingId) ?? {}
      restored.web = web
      if (scope) restored.receiptScopes = { ...restored.receiptScopes, web: scope }
      this.sessions.set(routingId, restored)
    }
  }

  webRouteRevision(routingId: string): string | undefined {
    return this.sessions.get(routingId)?.web?.token
  }

  private async recoverToolReceipt(
    scope: string,
    ownedQuery: ReceiptQuery,
    assertCurrent: () => void,
    handler?: WebMcpHandler
  ): Promise<{ status: 'unknown' | 'completed'; result?: CallToolResult }> {
    assertCurrent()
    let receipt = await this.receipts!.read(scope, ownedQuery)
    assertCurrent()
    if (receipt.status === 'unknown' && handler?.reconcileResult) {
      const known = await handler?.reconcileResult(ownedQuery)
      assertCurrent()
      if (known) {
        const { CallToolResultSchema } = await import('@modelcontextprotocol/sdk/types.js')
        assertCurrent()
        try {
          await this.receipts!.complete(scope, ownedQuery, CallToolResultSchema.parse(known))
        } catch (error) {
          if ((await this.receipts!.read(scope, ownedQuery)).status !== 'completed') throw error
        }
        receipt = await this.receipts!.read(scope, ownedQuery)
        assertCurrent()
      }
    }
    if (receipt.status === 'completed' && receipt.result) {
      receipt.result = (await handler?.receiptCommitted?.(receipt.result)) ?? receipt.result
      assertCurrent()
    }
    return receipt
  }

  registerLiterature(routingId: string, handler: LiteratureMcpHandler): () => void {
    this.cancelToolRoute('literature', routingId)
    const entry = this.sessions.get(routingId) ?? {}
    const token = Symbol('literature')
    entry.literature = { handler, token }
    this.publishToolClient('literature', routingId, entry)
    return () => {
      const current = this.sessions.get(routingId)
      if (current?.literature?.token !== token) return
      delete current.literature
      this.cancelToolRoute('literature', routingId)
    }
  }

  registerSchedule(
    routingId: string,
    create: (ownsRoute: () => boolean) => ModelContextProtocolServer
  ): string {
    const entry = this.sessions.get(routingId) ?? {}
    const token = randomUUID()
    entry.schedule = {
      token,
      server: () => create(() => this.sessions.get(routingId)?.schedule?.token === token)
    }
    this.bumpCapabilityRevision(entry, 'schedule')
    this.sessions.set(routingId, entry)
    return this.urlFor('schedule', routingId) + '?token=' + encodeURIComponent(token)
  }

  captureScheduleRoute(routingId: string): (() => void) | undefined {
    const entry = this.sessions.get(routingId)
    const schedule = entry?.schedule
    if (!schedule) return
    const scope = entry.receiptScopes?.schedule
    return () => {
      const restored = this.sessions.get(routingId) ?? {}
      restored.schedule = schedule
      this.bumpCapabilityRevision(restored, 'schedule')
      if (scope) restored.receiptScopes = { ...restored.receiptScopes, schedule: scope }
      this.sessions.set(routingId, restored)
    }
  }

  registerPptx(routingId: string, handler: PptxMcpHandler): () => void {
    const entry = this.sessions.get(routingId) ?? {}
    const token = Symbol('pptx')
    entry.pptx = { handler, token }
    this.bumpCapabilityRevision(entry, 'pptx')
    this.sessions.set(routingId, entry)
    return () => {
      const current = this.sessions.get(routingId)
      if (current?.pptx?.token === token) {
        delete current.pptx
        this.bumpCapabilityRevision(current, 'pptx')
      }
    }
  }

  registerLiteratureLibrary(routingId: string, handler: LiteratureLibraryMcpHandler): () => void {
    this.cancelToolRoute('library', routingId)
    const entry = this.sessions.get(routingId) ?? {}
    const token = Symbol('library')
    entry.library = { handler, token }
    this.publishToolClient('library', routingId, entry)
    return () => {
      const current = this.sessions.get(routingId)
      if (current?.library?.token !== token) return
      delete current.library
      this.cancelToolRoute('library', routingId)
    }
  }

  private cancelToolRoute(
    kind: 'literature' | 'library' | 'image' | 'web',
    routingId: string
  ): void {
    for (const [response, pending] of this.readingToolRequests) {
      if (pending.routingId !== routingId || pending.kind !== kind) continue
      this.readingToolRequests.delete(response)
      response.destroy()
    }
    for (const [key, active] of this.toolRequests) {
      if (active.routingId !== routingId || active.kind !== kind) continue
      this.toolRequests.delete(key)
      active.response.destroy()
    }
    for (const session of this.httpSessions.values()) {
      if (session.routingId !== routingId || session.kind !== kind) continue
      this.forgetHttpSession(session)
      void Promise.allSettled([session.transport.close(), session.server.close()])
    }
  }

  // Drops a routing id's registered environments once its session is gone.
  unregister(routingId: string): void {
    const notebook = this.sessions.get(routingId)?.notebookRoute
    this.sessions.delete(routingId)
    if (notebook) this.notebookDiscovery.emit(notebook.token)
    for (const [response, pending] of this.readingToolRequests) {
      if (pending.routingId !== routingId) continue
      this.readingToolRequests.delete(response)
      response.destroy()
    }
    for (const [key, active] of this.toolRequests) {
      if (active.routingId !== routingId) continue
      this.toolRequests.delete(key)
      active.response.destroy()
    }
    for (const session of this.httpSessions.values()) {
      if (session.routingId !== routingId) continue
      if (session.kind === 'notebook' || session.kind === 'plan') continue
      this.forgetHttpSession(session)
      void Promise.allSettled([session.transport.close(), session.server.close()])
    }
  }

  // Drops every registered environment (e.g. on runtime disconnect); the server keeps running for reuse.
  clear(): void {
    this.openCodeReadGateway?.close()
    this.openCodeReadGateway = undefined
    this.processNotebookRoute?.close()
    for (const entry of this.sessions.values())
      if (entry.notebookRoute) this.notebookDiscovery.emit(entry.notebookRoute.token)
    this.sessions.clear()
    const httpSessions = [...this.httpSessions.values()]
    this.httpSessions.clear()
    for (const session of httpSessions) {
      this.forgetHttpSession(session)
      void Promise.allSettled([session.transport.close(), session.server.close()])
    }
    for (const response of this.readingToolRequests.keys()) response.destroy()
    this.readingToolRequests.clear()
    this.pendingWebCancellations.clear()
    for (const active of this.toolRequests.values()) active.response.destroy()
    this.toolRequests.clear()
  }

  // Builds the per-session MCP endpoint URL the agent connects to for one kind.
  urlFor(kind: ServerKind, routingId: string): string {
    if (!this.endpoint) {
      throw new Error('MCP HTTP host is not started.')
    }

    const route = `${this.endpoint}/mcp/${kind}/${encodeURIComponent(routingId)}`
    const callerId = this.sessions.get(routingId)?.callerIds?.[kind]
    if (callerId) return `${route}?client=${callerId}`
    if (kind === 'web') {
      const token = this.sessions.get(routingId)?.web?.token
      if (!token) throw new Error('No registered Web route')
      return `${route}?token=${encodeURIComponent(token)}`
    }
    if (kind !== 'plan' && kind !== 'notebook') return route

    const entry = this.sessions.get(routingId)
    const routeToken = kind === 'plan' ? entry?.planRouteToken : entry?.notebookRoute?.token
    if (!routeToken) throw new Error(`No registered ${kind} MCP session: ${routingId}`)
    // `token` is covered by the shared diagnostic URL redactor if this provider config is logged.
    return `${route}?token=${encodeURIComponent(routeToken)}`
  }

  // Constructs a fresh MCP server for one request from the registered environment, or undefined when
  // the routing id / kind was never registered.
  private async buildServer(
    kind: ServerKind,
    routingId: string,
    routeToken?: string
  ): Promise<ModelContextProtocolServer | undefined> {
    const entry = this.sessions.get(routingId)

    if (!entry) return undefined
    if (kind === 'skills') {
      if (!entry.skills) return undefined
      const { createSkillRuntimeMcpServer } = await import('../skills/runtime-mcp-server')
      return createSkillRuntimeMcpServer(entry.skills)
    }

    if (kind === 'artifact') {
      if (!entry.artifact) return undefined
      const [{ createArtifactMcpServer }, { ArtifactRepository }] = await Promise.all([
        import('../artifacts/mcp-server'),
        import('../artifacts/repository')
      ])

      return createArtifactMcpServer(
        new ArtifactRepository(entry.artifact.storageRoot),
        entry.artifact
      )
    }

    if (kind === 'image') {
      if (!entry.image) return undefined
      const { createImageMcpServer } = await import('../image-model/mcp-server')
      return createImageMcpServer(entry.image, `http:${routingId}`)
    }

    if (kind === 'notebook') {
      if (!entry.notebook || !routeToken || routeToken !== entry.notebookRoute?.token)
        return undefined
      const { createNotebookMcpServer } = await import('../notebook/mcp-server')

      return createNotebookMcpServer(entry.notebook)
    }

    if (kind === 'plan') {
      if (!entry.plan || !routeToken || routeToken !== entry.planRouteToken) return undefined
      const { createPlanMcpServerForEnvironment } = await import('../session-plan/plan-mcp-server')
      return createPlanMcpServerForEnvironment(entry.plan)
    }

    if (kind === 'host-message') {
      if (!entry.hostMessage) return undefined
      const { createHostMessageMcpServer } = await import('../side-chat/host-message-mcp-server')
      return createHostMessageMcpServer(entry.hostMessage)
    }

    if (kind === 'web') {
      if (!entry.web || routeToken !== entry.web.token) return undefined
      const initialHandler = entry.web.handler
      const currentHandler = (): WebMcpHandler => {
        const current = this.sessions.get(routingId)?.web
        if (!current || current.token !== routeToken) throw new Error('Web route is unavailable.')
        return current.handler
      }
      return createWebMcpServer({
        fetchPage: (input, context) => currentHandler().fetchPage(input, context),
        ...(initialHandler.search
          ? {
              search: (input, context) => {
                const search = currentHandler().search
                if (!search) throw new Error('Web search route is unavailable.')
                return search(input, context)
              }
            }
          : {})
      })
    }
    if (kind === 'literature') {
      if (!entry.literature) return undefined
      const { createLiteratureMcpServer } = await import('../literature/mcp-server')
      return createLiteratureMcpServer(entry.literature.handler)
    }

    if (kind === 'schedule')
      return entry.schedule && entry.schedule.token === routeToken
        ? entry.schedule.server()
        : undefined
    if (kind === 'pptx') {
      if (!entry.pptx) return undefined
      const { createPptxMcpServer } = await import('../pptx-edit/mcp-server')
      return createPptxMcpServer(entry.pptx.handler)
    }

    if (kind === 'library') {
      if (!entry.library) return undefined
      const { createLiteratureLibraryMcpServer } = await import('../literature/library-mcp-server')
      return createLiteratureLibraryMcpServer(entry.library.handler)
    }

    const skillImportEnvironment = entry.skillImport
    if (!skillImportEnvironment) return undefined
    const { callGitHubSkillImportRpc, callSkillImportRpc, createSkillImportMcpServer } =
      await import('../skills/mcp-server')

    return createSkillImportMcpServer({
      requestImport: (attachmentUri, turnToken) =>
        callSkillImportRpc(skillImportEnvironment, attachmentUri, turnToken),
      requestGitHubImport: (githubUrl) =>
        callGitHubSkillImportRpc(skillImportEnvironment, githubUrl)
    })
  }

  // Authenticates, routes by path, and serves one MCP request from the matching MCP session.
  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.url?.startsWith('/opencode/desktop/')) {
      if (!this.openCodeReadGateway)
        return writeJson(response, 404, { error: 'Desktop tool route unavailable' })
      return this.openCodeReadGateway.handle(
        request.url.slice('/opencode/desktop/'.length),
        request,
        response
      )
    }
    if (request.url === '/opencode/notebook') {
      const route = this.processNotebookRoute
      if (!route || request.headers.authorization !== 'Bearer ' + route.connection.token)
        return writeJson(response, 401, { error: 'Invalid managed Notebook connection.' })
      return route.handle(request, response)
    }
    if (request.headers.authorization !== `Bearer ${this.token}`) {
      writeJson(response, 401, { error: 'Invalid MCP host token.' })
      return
    }

    const url = new URL(request.url ?? '', this.endpoint ?? 'http://127.0.0.1')
    const match = /^\/mcp\/([^/]+)\/(.+)$/.exec(url.pathname)

    if (!match || !isServerKind(match[1])) {
      writeJson(response, 404, { error: 'Unknown MCP endpoint.' })
      return
    }

    const kind = match[1]
    const routingId = decodeURIComponent(match[2])
    const registered = this.sessions.get(routingId)
    const authority = receiptAuthority(registered, kind)
    const routeToken = url.searchParams.get('token') ?? undefined
    const requestedSessionId =
      typeof request.headers['mcp-session-id'] === 'string'
        ? request.headers['mcp-session-id']
        : undefined
    const httpSession = requestedSessionId ? this.httpSessions.get(requestedSessionId) : undefined
    if (requestedSessionId && !httpSession) {
      writeJson(response, 404, { error: 'Unknown MCP session.' })
      return
    }
    const sessionMatchesRoute =
      !httpSession ||
      (httpSession.kind === kind &&
        httpSession.routingId === routingId &&
        httpSession.routeToken === routeToken)
    if (httpSession && !sessionMatchesRoute) {
      writeJson(response, 404, { error: 'MCP session does not belong to this route.' })
      return
    }
    let trackedSession = httpSession
    if (trackedSession) {
      trackedSession.activeRequests += 1
      this.touchHttpSession(trackedSession)
    }
    const releaseTrackedSession = (): void => {
      if (!trackedSession) return
      trackedSession.activeRequests = Math.max(0, trackedSession.activeRequests - 1)
      if (this.httpSessions.get(trackedSession.id) === trackedSession)
        this.touchHttpSession(trackedSession)
    }
    if (request.method === 'DELETE' && httpSession) {
      this.forgetHttpSession(httpSession)
      await Promise.allSettled([httpSession.transport.close(), httpSession.server.close()])
      releaseTrackedSession()
      response.writeHead(200)
      response.end()
      return
    }
    let server: ModelContextProtocolServer | undefined
    try {
      server = httpSession?.server ?? (await this.buildServer(kind, routingId, routeToken))
    } catch (error) {
      releaseTrackedSession()
      throw error
    }
    // A route token names one published URL. After a credential refresh the agent's new client may
    // reuse request IDs while the old URL's call is still settling; keep their cancellations apart.
    // A Session-scoped tool without a route token has a publication ID for cancellation
    // routing. Its backend handler continues to authorize the actual operation.
    const caller = JSON.stringify([routingId, routeToken ?? url.searchParams.get('client')])
    const registeredCapabilityRevision = registered?.revisions?.[kind]
    const registeredRouteAuthority =
      kind === 'web'
        ? registered?.web?.token
        : kind === 'literature'
          ? registered?.literature?.token
          : kind === 'library'
            ? registered?.library?.token
            : undefined
    const registrationStillCurrent = (): boolean => {
      const current = this.sessions.get(routingId)
      return (
        current === registered &&
        current?.revisions?.[kind] === registeredCapabilityRevision &&
        (kind !== 'web' || current?.web?.token === registeredRouteAuthority) &&
        (kind !== 'literature' || current?.literature?.token === registeredRouteAuthority) &&
        (kind !== 'library' || current?.library?.token === registeredRouteAuthority) &&
        (kind !== 'notebook' || current?.notebookRoute?.token === routeToken) &&
        (kind !== 'plan' || current?.planRouteToken === routeToken)
      )
    }

    const unavailable = (): void =>
      writeJson(response, 404, {
        error:
          kind === 'notebook' || kind === 'plan'
            ? 'This tool connection is unavailable. For new calls, use the current MCP configuration supplied by Open-Science for this session.'
            : `No registered ${kind} MCP session: ${routingId}`
      })
    if (!server) {
      const matchesCaller = (call: { kind: ServerKind; caller: string }): boolean =>
        call.kind === kind && call.caller === caller
      if (
        request.method !== 'POST' ||
        (kind !== 'notebook' && kind !== 'plan') ||
        !routeToken ||
        !(
          Array.from(this.toolRequests.values()).some(matchesCaller) ||
          Array.from(this.readingToolRequests.values()).some(matchesCaller)
        )
      ) {
        releaseTrackedSession()
        return unavailable()
      }
    }

    const [{ StreamableHTTPServerTransport }, { CancelledNotificationSchema, isJSONRPCRequest }] =
      await Promise.all([
        import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
        import('@modelcontextprotocol/sdk/types.js')
      ])

    const reading = {
      routingId,
      caller,
      kind,
      cancelledIds: new Set<string>(),
      cancellationBytes: 0
    }
    if (server && CANCELLABLE_TOOL_KINDS.has(kind) && request.method === 'POST') {
      this.readingToolRequests.set(response, reading)
      response.once('close', () => {
        this.readingToolRequests.delete(response)
      })
    }
    let body: unknown
    try {
      body =
        request.method === 'POST'
          ? await readBoundedJsonBody<unknown>(request, this.requestBytes, {
              emptyValue: undefined
            })
          : undefined
    } catch (error) {
      this.readingToolRequests.delete(response)
      if (error instanceof ResourceBudgetExceededError) {
        response.shouldKeepAlive = false
        response.setHeader('connection', 'close')
        response.once('finish', () => request.destroy())
        writeJson(response, 413, { error: error.message })
        releaseTrackedSession()
        return
      }
      releaseTrackedSession()
      throw error
    }
    if (response.destroyed) {
      releaseTrackedSession()
      return
    }
    const isInitializationRequest = isJSONRPCRequest(body) && body.method === 'initialize'
    if (isInitializationRequest) {
      // Record only the validated route kind. The URL and headers contain credentials.
      response.once('close', () => {
        log.info('MCP HTTP initialize', {
          operation: kind,
          initializeReceived: true,
          httpStatus: response.headersSent ? response.statusCode : undefined,
          outcome: response.writableFinished ? 'finished' : 'aborted'
        })
      })
    }
    const cancellationRequest = CancelledNotificationSchema.safeParse(body).success
    const revoked =
      this.sessions.get(routingId) !== registered ||
      (httpSession !== undefined &&
        (httpSession.registration !== registered ||
          httpSession.kind !== kind ||
          httpSession.routingId !== routingId ||
          httpSession.routeToken !== routeToken ||
          httpSession.capabilityRevision !== registered?.revisions?.[kind])) ||
      (kind === 'notebook' && registered?.notebookRoute?.token !== routeToken) ||
      (kind === 'plan' && registered?.planRouteToken !== routeToken)
    // Notebook and Plan refreshes can be rolled back while an existing client keeps its
    // Mcp-Session-Id. Keep that retained transport parked while the replacement route is active,
    // so the same session can resume if the previous route is restored. Requests to the superseded
    // URL still return unavailable below and never reach the old server during the replacement.
    const rollbackableRouteSession =
      httpSession !== undefined &&
      ((kind === 'notebook' && registered?.notebookRoute?.token !== routeToken) ||
        (kind === 'plan' && registered?.planRouteToken !== routeToken))
    if (revoked && server && !cancellationRequest) {
      if (rollbackableRouteSession) {
        server = undefined
      } else {
        if (httpSession) this.forgetHttpSession(httpSession)
        await server.close()
        if (httpSession) await httpSession.transport.close()
        server = undefined
      }
    }

    if (server && !httpSession) {
      if (this.receipts)
        server.server.registerCapabilities({ experimental: { [HARNESS_RECEIPTS]: {} } })
      server.server.registerCapabilities({ tools: { listChanged: false } })
    }
    // Long-running Notebook/Plan/Image calls need SSE to deliver progress while work is pending.
    // Every route keeps one in-memory transport per MCP session. This is still one HTTP host
    // process, while satisfying clients that send follow-up requests with Mcp-Session-Id.
    let registerRetainedSession: ((sessionId: string) => void) | undefined
    const transport =
      httpSession?.transport ??
      new StreamableHTTPServerTransport({
        sessionIdGenerator: httpSession || isInitializationRequest ? randomUUID : undefined,
        onsessioninitialized: (sessionId) => registerRetainedSession?.(sessionId),
        enableJsonResponse: kind !== 'notebook' && kind !== 'plan' && kind !== 'image'
      })
    let retainedSession = Boolean(httpSession)
    if (!httpSession) {
      const closeRetainedSession = async (sessionId?: string): Promise<void> => {
        const id = sessionId ?? transport.sessionId
        if (!id) return
        const retained = this.httpSessions.get(id)
        if (!retained || retained.transport !== transport) return
        this.forgetHttpSession(retained)
        await retained.server.close()
      }
      const sessionCloseTransport = transport as StreamableHTTPServerTransportWithSessionClose
      sessionCloseTransport.onsessionclosed = (sessionId) => closeRetainedSession(sessionId)
      const previousOnClose = transport.onclose
      transport.onclose = () => {
        previousOnClose?.()
        void closeRetainedSession()
      }
    }

    let cancelUndispatchedWebCall: ((respond: boolean) => Promise<void>) | undefined
    let baseReceive = httpSession?.receive ?? transport.onmessage
    const requestContexts = httpSession?.requestContexts ?? new Map<string, HttpMcpRequestContext>()
    const sendHandlers =
      httpSession?.sendHandlers ??
      new Map<string, NonNullable<StreamableHTTPServerTransport['send']>>()
    const baseSend = httpSession?.send ?? transport.send.bind(transport)
    const retainSession = (sessionId: string): void => {
      if (this.httpSessions.has(sessionId) || !server || !registered) return
      if (!registrationStillCurrent()) {
        response.destroy()
        return
      }
      const session: HttpMcpSession = {
        id: sessionId,
        kind,
        routingId,
        routeToken,
        capabilityRevision: registeredCapabilityRevision,
        registration: registered,
        server,
        transport,
        receive: baseReceive!,
        send: baseSend,
        requestContexts,
        sendHandlers,
        activeRequests: 1,
        lastActivityAt: Date.now()
      }
      this.httpSessions.set(sessionId, session)
      trackedSession = session
      retainedSession = true
      this.touchHttpSession(session)
    }
    if (!httpSession) registerRetainedSession = retainSession
    try {
      if (!httpSession) {
        if (server) await server.connect(transport)
        else await transport.start()
        baseReceive = transport.onmessage

        if (CANCELLABLE_TOOL_KINDS.has(kind)) {
          const receive = baseReceive
          transport.onmessage = (message, extra) => {
            if (
              isInitializationRequest &&
              isJSONRPCRequest(message) &&
              message.method === 'initialize' &&
              !registrationStillCurrent()
            ) {
              response.destroy()
              return
            }
            const requestContext =
              isJSONRPCRequest(message) && message.method === 'tools/call'
                ? requestContexts.get(JSON.stringify(message.id))
                : undefined
            const readingRequest = requestContext
              ? this.readingToolRequests.get(requestContext.response)
              : undefined
            let cancellationHandled = false
            if (requestContext && isJSONRPCRequest(message) && message.method === 'tools/call') {
              const requestKey = JSON.stringify([kind, caller, message.id])
              const cancelledWhileReading =
                readingRequest?.kind === kind &&
                readingRequest.caller === caller &&
                readingRequest.cancelledIds.has(JSON.stringify(message.id))
              if (
                cancelledWhileReading ||
                (requestContext.webReceiptCurrent && !requestContext.webReceiptCurrent())
              ) {
                if (this.pendingWebCancellations.has(requestKey)) {
                  void this.settlePendingWebCancellation(requestKey, true).catch((error) => {
                    log.error('MCP Web cancellation receipt failed', { error })
                    requestContext.response.destroy()
                  })
                } else requestContext.response.end()
                return
              }
              if (this.toolRequests.has(requestKey)) {
                writeJson(requestContext.response, 409, {
                  error: 'Duplicate active MCP tool request id.'
                })
                return
              }
              const active = {
                routingId,
                kind,
                caller,
                receive: receive!,
                response: requestContext.response
              }
              this.toolRequests.set(requestKey, active)
              requestContext.response.once('close', () => {
                if (this.toolRequests.get(requestKey) === active)
                  this.toolRequests.delete(requestKey)
              })
            } else {
              const cancellation = CancelledNotificationSchema.safeParse(message)
              if (cancellation.success) {
                const id = JSON.stringify(cancellation.data.params.requestId)
                for (const [pendingResponse, pending] of this.readingToolRequests) {
                  if (
                    pending.kind !== kind ||
                    pending.caller !== caller ||
                    pending.cancelledIds.has(id)
                  )
                    continue
                  pending.cancellationBytes += Buffer.byteLength(id)
                  if (pending.cancellationBytes > this.requestBytes) {
                    this.readingToolRequests.delete(pendingResponse)
                    pendingResponse.destroy()
                  } else pending.cancelledIds.add(id)
                }
                const key = JSON.stringify([kind, caller, cancellation.data.params.requestId])
                const active = this.toolRequests.get(key)
                if (active) {
                  active.receive(message, extra)
                  cancellationHandled = true
                  if (this.toolRequests.get(key) === active) this.toolRequests.delete(key)
                  active.response.end()
                }
              }
            }
            if (!cancellationHandled) receive?.(message, extra)
          }
        }
        if (!CANCELLABLE_TOOL_KINDS.has(kind) && isInitializationRequest) {
          const receive = baseReceive
          transport.onmessage = (message, extra) => {
            if (!registrationStillCurrent()) {
              response.destroy()
              return
            }
            receive?.(message, extra)
          }
        }
      }
      if (!httpSession) {
        const send = baseSend
        transport.send = async (message, options) => {
          const id = 'id' in message ? JSON.stringify(message.id) : undefined
          const handler = id ? sendHandlers.get(id) : undefined
          if (handler && id && 'result' in message) return handler(message, options)
          return send(message, options)
        }
      }
      if (server && isJSONRPCRequest(body) && body.method === 'tools/call') {
        const key = JSON.stringify([kind, caller, body.id])
        const id = JSON.stringify(body.id)
        if (this.toolRequests.has(key) || requestContexts.has(id)) {
          if (!httpSession && server) await Promise.allSettled([transport.close(), server.close()])
          writeJson(response, 409, { error: 'Duplicate active MCP tool request id.' })
          return
        }
        const context: HttpMcpRequestContext = {
          routingId,
          kind,
          caller,
          response,
          receive: baseReceive!
        }
        requestContexts.set(id, context)
        response.once('close', () => {
          if (requestContexts.get(id) === context) requestContexts.delete(id)
          sendHandlers.delete(id)
        })
      }
      // A retired URL retains only cancellation authority for its own outstanding POSTs.
      // The SDK still validates the HTTP headers and JSON-RPC envelope before delivery.
      if (
        !server &&
        (!CancelledNotificationSchema.safeParse(body).success || isJSONRPCRequest(body))
      )
        return unavailable()
      const route = registered?.notebookRoute
      if (
        kind === 'notebook' &&
        route &&
        route.token === routeToken &&
        !route.listed &&
        isJSONRPCRequest(body) &&
        body.method === 'tools/list'
      ) {
        const listed = (): void => {
          if (this.sessions.get(routingId)?.notebookRoute !== route || response.statusCode !== 200)
            return
          route.listed = true
          this.notebookDiscovery.emit(route.token)
        }
        const id = JSON.stringify(body.id)
        sendHandlers.set(id, async (message, options) => {
          await baseSend(message, options)
          if (
            'result' in message &&
            message.id === body.id &&
            Array.isArray(message.result.tools) &&
            message.result.tools.some((tool) => tool.name === 'notebook_execute')
          ) {
            if (response.writableFinished) listed()
            else response.once('finish', listed)
          }
          if ('result' in message && message.id === body.id) sendHandlers.delete(id)
        })
      }
      if (this.receipts && isJSONRPCRequest(body)) {
        const scope = registered?.receiptScopes?.[kind]
        const current = (): boolean =>
          this.sessions.get(routingId) === registered &&
          receiptAuthority(registered, kind) === authority &&
          registered?.receiptScopes?.[kind] === scope
        if (body.method === HARNESS_RECEIPT_METHOD) {
          if (!scope) throw new Error('Tool receipt scope is unavailable')
          const query = receiptQuerySchema.parse(body.params)
          const result = await this.recoverToolReceipt(
            scope,
            query,
            () => {
              if (!current()) throw new Error('Tool receipt scope was revoked')
            },
            kind === 'web' ? registered?.web?.handler : undefined
          )
          writeJson(response, 200, { jsonrpc: '2.0', id: body.id, result })
          return
        }
        const invocationId =
          body.params?._meta && (body.params._meta as Record<string, unknown>)[HARNESS_INVOCATION]
        if (body.method === 'tools/call' && invocationId !== undefined) {
          if (!scope) throw new Error('Tool receipt scope is unavailable')
          const query = receiptQuerySchema.parse({
            invocationId,
            name: body.params?.name,
            arguments: body.params?.arguments ?? {}
          })
          const webHandler = kind === 'web' ? registered?.web?.handler : undefined
          if (kind === 'web') {
            if (!current()) throw new Error('Tool receipt scope was revoked')
            const requestContext = requestContexts.get(JSON.stringify(body.id))
            if (requestContext) requestContext.webReceiptCurrent = current
          }
          await this.receipts.begin(scope, query)
          const send = baseSend
          const cancellationKey = JSON.stringify([kind, caller, body.id])
          if (webHandler?.cancelUndispatched) {
            const cancel = webHandler.cancelUndispatched
            cancelUndispatchedWebCall = async (respond) => {
              // The route was current when this exact receipt was claimed. Even if the route
              // has since gone away, its old owner can settle only a never-dispatched outcome.
              const result = await cancel(query)
              await this.receipts!.complete(scope, query, result)
              if (!respond || response.destroyed) return
              if (!current()) response.destroy()
              else await send({ jsonrpc: '2.0', id: body.id, result })
            }
            this.pendingWebCancellations.set(cancellationKey, {
              cancel: cancelUndispatchedWebCall
            })
            response.once('close', () => {
              if (
                this.pendingWebCancellations.get(cancellationKey)?.cancel ===
                cancelUndispatchedWebCall
              )
                this.pendingWebCancellations.delete(cancellationKey)
            })
          }
          if (kind === 'web' && (!current() || response.destroyed)) {
            await this.settlePendingWebCancellation(cancellationKey, false)
            if (response.destroyed) return
          }
          if (!current()) throw new Error('Tool receipt scope was revoked')
          const id = JSON.stringify(body.id)
          sendHandlers.set(id, async (message, options) => {
            if ('id' in message && message.id === body.id && 'result' in message) {
              if (kind === 'web') {
                const assertCurrent = (): void => {
                  if (!current() || response.destroyed) throw new Error('Web invocation revoked')
                }
                assertCurrent()
                const handler = webHandler
                const signal = handler?.receiptSignal?.(query.invocationId)
                try {
                  await this.receipts!.complete(scope, query, message.result, signal)
                } catch (error) {
                  assertCurrent()
                  // Cancellation may have won before the write, or a recovery reader may have
                  // already committed its receipt. Only a journalled cancellation settles this call.
                  if (!(await handler?.reconcileResult?.(query))) throw error
                  const receipt = await this.recoverToolReceipt(
                    scope,
                    query,
                    assertCurrent,
                    handler
                  )
                  if (!receipt.result) throw error
                  sendHandlers.delete(id)
                  return send({ ...message, result: receipt.result }, options)
                }
                assertCurrent()
                const result = (await handler?.receiptCommitted?.(message.result)) ?? message.result
                assertCurrent()
                sendHandlers.delete(id)
                return send({ ...message, result }, options)
              }
              await this.receipts!.complete(scope, query, message.result)
              sendHandlers.delete(id)
            }
            await send(message, options)
          })
        }
      }
      await transport.handleRequest(request, response, body)
      if (!cancellationRequest) this.readingToolRequests.delete(response)
      if (!httpSession && server && registered && transport.sessionId) {
        retainSession(transport.sessionId)
      }
    } catch (error) {
      this.readingToolRequests.delete(response)
      log.error('MCP host request failed', { kind, error })

      if (!response.headersSent) {
        if (error instanceof ResourceBudgetExceededError) {
          response.shouldKeepAlive = false
          response.setHeader('connection', 'close')
          response.once('finish', () => request.destroy())
        }
        writeJson(response, error instanceof ResourceBudgetExceededError ? 413 : 500, {
          error: error instanceof Error ? error.message : String(error)
        })
      }
    } finally {
      releaseTrackedSession()
      if (!retainedSession && !httpSession) {
        await Promise.allSettled([transport.close(), server?.close()])
      }
    }
  }
}

export { AgentMcpHttpHost }
export type { HostConnection, ServerKind }
