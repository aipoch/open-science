import { createHash, randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { isPathInsideWorkspace } from './workspace-path'
import {
  desktopTicketField as ticketField,
  OpenCodeCatalogMismatch
} from '../agent-framework/opencode-desktop-plugin'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { McpServer } from '@agentclientprotocol/sdk'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import {
  appMcpServerAliases,
  appMcpServerNames,
  canonicalAppMcpServerName,
  modelFacingAppMcpToolName
} from '../agent-framework/app-mcp-names'
import type { ResolvedAgentBackend } from '../agent-framework'
import { LOCAL_RESOURCE_BUDGETS, readBoundedJsonBody } from '../resource-budget'

type Mount = Extract<McpServer, { type: 'http' }>
type Api = NonNullable<ResolvedAgentBackend['opencodeUsageApi']>

// A child named "..config" is still protected. Only a complete ".." segment escapes.
function containsReadTarget(root: string, target: string): boolean {
  const child = relative(root, target)
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep)
}

async function isProjectedSkillRead(
  requested: string,
  path: string,
  skills: NonNullable<ResolvedAgentBackend['opencodeSkillReads']>
): Promise<boolean> {
  const packages = skills.packageRoots.filter((dir) => containsReadTarget(dir, requested))
  if (!packages.length) return false
  // The app root may itself be an alias. Paths under it must identify the same
  // projected resource, with Windows case-insensitive path matching.
  const appRoot = dirname(skills.protectedRoot)
  const physicalAppRoot = await realpath(appRoot)
  const projectedPath = resolve(physicalAppRoot, relative(appRoot, requested))
  if (relative(projectedPath, path) !== '') return false
  return packages.some((dir) => {
    const projectedPackage = resolve(physicalAppRoot, relative(appRoot, dir))
    // Compare the canonical package prefix exactly. Windows can host case-sensitive
    // directories, where a differently cased package is a separate directory.
    return path === projectedPackage || path.startsWith(projectedPackage + sep)
  })
}

async function permittedReadPath(
  requested: string,
  protectedRoots: readonly string[],
  skills: ResolvedAgentBackend['opencodeSkillReads']
): Promise<{ path: string; revision?: string } | undefined> {
  try {
    const path = await realpath(requested)
    let skippedSkillStorage = false
    for (const root of protectedRoots) {
      if (
        !skippedSkillStorage &&
        skills?.protectedRoot === root &&
        containsReadTarget(root, requested) &&
        (await isProjectedSkillRead(requested, path, skills))
      ) {
        // Skip only the OpenCode storage restriction. Any additional root still applies.
        skippedSkillStorage = true
        continue
      }
      if (containsReadTarget(root, requested) || containsReadTarget(root, path)) return undefined
      const physicalRoot = await realpath(root).catch((error: NodeJS.ErrnoException) => {
        // A provider's configuration directory may not have been created yet.
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
      if (physicalRoot && containsReadTarget(physicalRoot, path)) return undefined
    }
    if (!skippedSkillStorage) return { path }
    // A Skill refresh can replace a resource at the same path while approval is pending.
    const { dev, ino, ctimeNs } = await stat(path, { bigint: true })
    return { path, revision: `${dev}:${ino}:${ctimeNs}` }
  } catch {
    return undefined
  }
}

async function withClient<T>(
  mount: Mount,
  signal: AbortSignal,
  run: (client: Client) => Promise<T>
): Promise<T> {
  const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js')
  ])
  const client = new Client({ name: 'open-science-desktop-tools', version: '1' })
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mount.url), {
        requestInit: {
          redirect: 'error',
          headers: Object.fromEntries(mount.headers.map((h) => [h.name, h.value]))
        }
      }),
      { signal }
    )
    signal.throwIfAborted()
    return await run(client)
  } finally {
    await client.close()
  }
}

// Notebook aliases can be virtual. For a case variant that actually exists, let
// the filesystem distinguish it from a separate file on case-sensitive volumes.
async function matchesNotebookInput(
  inputs: NonNullable<Turn['readScope']>,
  path: string
): Promise<boolean> {
  const absolute = (value: string): string => resolve(inputs.cwd, value.replaceAll('\\', '/'))
  // On POSIX a backslash can be part of a native filename. Only try the
  // Windows-style virtual alias when that literal path is absent.
  if (sep === '/' && path.includes('\\')) {
    try {
      await stat(resolve(inputs.cwd, path))
      return false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
    }
  }
  const requested = absolute(path)
  const aliases = inputs.paths.map(absolute)
  if (aliases.includes(requested)) return true
  if (process.platform !== 'win32' && process.platform !== 'darwin') return false
  const key = requested.normalize('NFC').toLowerCase()
  const alias = aliases.find((candidate) => candidate.normalize('NFC').toLowerCase() === key)
  if (!alias) return false
  const target = await stat(requested, { bigint: true }).catch(() => undefined)
  if (!target) return true
  try {
    const registered = await stat(alias, { bigint: true })
    return registered.dev === target.dev && registered.ino === target.ino
  } catch (error) {
    // Only a confirmed missing alias distinguishes a native-only file on this volume.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

type ReadProvider = { readonly sessionId: string }

// Keep consumed IDs until turn release. Only an unconsumed native read carries a path.
type Turn = {
  readScope?: {
    provider?: ReadProvider
    cwd: string
    paths: readonly string[]
    protectedRoots: readonly string[]
  }
  lifetime: AbortController
  mounts: ReadonlyMap<string, Mount>
  calls: Map<string, string | undefined>
}
export type OpenCodeRead = { path: string; local: boolean; isCurrent: () => Promise<boolean> }
type Catalog = Map<string, Tool[]>

// Directory-scoped OpenCode clients see immutable schemas only. Session credentials stay
// in the desktop host and are selected again for each turn, including credential refreshes.
export class OpenCodeDesktopTools {
  readonly token = randomUUID()
  private readonly lifetime = new AbortController()
  private readonly turns = new Map<string, Turn>()
  // Only routing hints survive a gap between turns. A resumed session with the
  // same native ID cannot inherit these paths, tickets or read approvals.
  private readonly lateInputs = new WeakMap<ReadProvider, Set<string>>()
  private readonly tickets = new Map<string, { turn: Turn; tool: string; digest: string }>()
  private readonly transports = new Map<
    string,
    { name: string; transport: StreamableHTTPServerTransport }
  >()
  private catalog?: Catalog
  private fingerprint?: string
  private readonly registrations = new Map<string, Promise<void>>()

  constructor(
    readonly endpoint: string,
    private readonly hostAuthorization: string,
    private readonly api: Api,
    readonly readsOnly = false,
    private readonly skillReads?: ResolvedAgentBackend['opencodeSkillReads']
  ) {}

  async verifyNotebook(cwd: string, mount: McpServer, signal: AbortSignal): Promise<void> {
    if (
      !('type' in mount) ||
      mount.type !== 'http' ||
      !mount.url.startsWith(new URL(this.endpoint).origin + '/mcp/notebook/') ||
      !mount.headers.some(
        (header) =>
          header.name.toLowerCase() === 'authorization' && header.value === this.hostAuthorization
      )
    )
      throw new Error('Invalid managed Notebook mount.')

    // The probed runtime reports plugin-defined tools here without installing an MCP client.
    const url = new URL('/experimental/tool/ids', this.api.baseUrl)
    url.searchParams.set('directory', cwd)
    const response = await fetch(url, {
      headers: { authorization: this.api.authorization },
      redirect: 'error',
      signal
    })
    if (!response.ok) throw new Error('OpenCode plugin catalog unavailable.')
    const ids: unknown = await response.json()
    if (!Array.isArray(ids)) throw new Error('Invalid OpenCode plugin catalog.')
    const pluginTools = new Set(ids)
    await withClient(mount, signal, async (client) => {
      let cursor: string | undefined
      let hasRepl = false
      do {
        const page = await client.listTools({ cursor }, { signal })
        for (const { name } of page.tools) {
          if (
            !pluginTools.has(modelFacingAppMcpToolName('opencode', 'open-science-notebook', name))
          )
            throw new Error('OpenCode plugin is missing a mounted Notebook tool.')
          if (name === 'repl_execute') hasRepl = true
        }
        cursor = page.nextCursor
      } while (cursor)
      if (!hasRepl) throw new Error('Managed Notebook route did not advertise repl_execute.')
    })
  }

  private mounts(servers: readonly McpServer[]): Mount[] {
    return servers.map((server) => {
      const modelFacingName = appMcpServerNames('opencode').find((name) =>
        appMcpServerAliases(name).includes(server.name)
      )
      if (
        !('type' in server) ||
        server.type !== 'http' ||
        canonicalAppMcpServerName(server.name) === 'open-science-notebook' ||
        !modelFacingName ||
        !server.url.startsWith(new URL(this.endpoint).origin + '/mcp/') ||
        !server.headers.some(
          (h) => h.name.toLowerCase() === 'authorization' && h.value === this.hostAuthorization
        )
      )
        throw new OpenCodeCatalogMismatch()
      return { ...server, name: modelFacingName }
    })
  }

  async admit(cwd: string, servers: readonly McpServer[]): Promise<void> {
    const mounts = this.mounts(servers)
    const signal = this.lifetime.signal
    try {
      await this.installCatalog(cwd, mounts, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof OpenCodeCatalogMismatch) throw error
      throw new OpenCodeCatalogMismatch(error)
    }
  }

  private async installCatalog(cwd: string, mounts: Mount[], signal: AbortSignal): Promise<void> {
    const entries = await Promise.all(
      mounts.map(async (mount) => {
        const tools = await withClient(mount, signal, async (client) => {
          const tools: Tool[] = []
          let cursor: string | undefined
          do {
            const page = await client.listTools({ cursor }, { signal })
            if (page.tools.some((tool) => !/^[a-zA-Z0-9_-]+$/.test(tool.name)))
              throw new OpenCodeCatalogMismatch()
            tools.push(...page.tools)
            cursor = page.nextCursor
          } while (cursor)
          return tools.sort((a, b) => a.name.localeCompare(b.name))
        })
        return [mount.name, tools] as const
      })
    )
    entries.sort(([a], [b]) => a.localeCompare(b))
    const fingerprint = JSON.stringify(entries)
    if (this.fingerprint !== undefined && fingerprint !== this.fingerprint)
      throw new OpenCodeCatalogMismatch()
    this.fingerprint = fingerprint
    this.catalog = new Map(entries)
    // session/new with any MCP entries replaces OpenCode's existing clients, even if their
    // URLs are unchanged. Install once via its authenticated, process-local management API.
    const installed = this.registrations.get(cwd)
    if (installed) return installed
    const registration = Promise.all(
      entries.map(async ([name]) => {
        const url = new URL('/mcp', this.api.baseUrl)
        url.searchParams.set('directory', cwd)
        const response = await fetch(url, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          headers: { authorization: this.api.authorization, 'content-type': 'application/json' },
          body: JSON.stringify({
            name,
            config: {
              type: 'remote',
              url: this.endpoint + '/' + name,
              headers: { authorization: 'Bearer ' + this.token },
              oauth: false
            }
          })
        })
        if (!response.ok) throw new Error('OpenCode desktop tool registration failed')
        const status = (await response.json()) as Record<string, { status?: string }>
        if (status[name]?.status !== 'connected')
          throw new Error('OpenCode desktop tool registration unavailable')
      })
    ).then(() => undefined)
    this.registrations.set(cwd, registration)
    try {
      await registration
    } catch (error) {
      this.registrations.delete(cwd)
      throw error
    }
  }

  bind(
    nativeId: string,
    servers: readonly McpServer[],
    signal: AbortSignal,
    readScope?: Turn['readScope']
  ): () => void {
    const desktopServers = servers.filter(
      (server) => canonicalAppMcpServerName(server.name) !== 'open-science-notebook'
    )
    const turn: Turn = {
      readScope,
      lifetime: new AbortController(),
      mounts: new Map(this.mounts(desktopServers).map((s) => [s.name, s])),
      calls: new Map()
    }
    this.turns.get(nativeId)?.lifetime.abort()
    this.turns.set(nativeId, turn)
    const release = (): void => turn.lifetime.abort()
    turn.lifetime.signal.addEventListener(
      'abort',
      () => {
        signal.removeEventListener('abort', release)
        if (this.turns.get(nativeId) === turn) this.turns.delete(nativeId)
        for (const [id, ticket] of this.tickets) if (ticket.turn === turn) this.tickets.delete(id)
      },
      { once: true }
    )
    signal.addEventListener('abort', release, { once: true })
    if (signal.aborted || this.lifetime.signal.aborted) release()
    else if (readScope?.provider) {
      const paths = this.lateInputs.get(readScope.provider)
      if (paths) {
        this.lateInputs.delete(readScope.provider)
        this.appendNotebookInputs(readScope.provider, [...paths])
      }
    }
    return release
  }

  appendNotebookInputs(provider: ReadProvider, paths: readonly string[]): void {
    const turn = this.turns.get(provider.sessionId)
    if (turn?.readScope?.provider !== provider) {
      const pending = this.lateInputs.get(provider) ?? new Set<string>()
      for (const path of paths) pending.add(path)
      this.lateInputs.set(provider, pending)
      return
    }
    const inputs = turn.readScope
    turn.readScope = { ...inputs, paths: [...new Set([...inputs.paths, ...paths])] }
  }

  private skillReadsFor(file: string): ResolvedAgentBackend['opencodeSkillReads'] {
    // OpenCode executes the original path. Do not grant the exception after dropping a parent
    // segment that may have traversed a link.
    return file.split(sep === '\\' ? /[\\/]/ : '/').includes('..') ? undefined : this.skillReads
  }

  // OpenCode requests ACP approval before it publishes the read arguments. Only trust
  // the authenticated before-hook for this exact native Session, turn and call.
  async takeRead(
    nativeId: string,
    callID: string,
    cwd: string,
    protectedRoots: readonly string[]
  ): Promise<OpenCodeRead | undefined> {
    const turn = this.turns.get(nativeId)
    const file = turn?.calls.get(callID)
    if (!turn || !file || !isAbsolute(cwd)) return undefined
    turn.calls.set(callID, undefined)
    const requested = resolve(cwd, file)
    const skillReads = this.skillReadsFor(file)
    // A follow-up can register this path while native approval is pending. An
    // append replaces readScope, so also check its identity after async I/O.
    const validate = async (scope: Turn['readScope']): ReturnType<typeof permittedReadPath> => {
      if (!scope || (scope.paths.length && (await matchesNotebookInput(scope, file)))) return
      return permittedReadPath(requested, protectedRoots, skillReads)
    }
    const scope = turn.readScope
    const [root, target] = await Promise.all([
      realpath(cwd).catch(() => undefined),
      validate(scope)
    ])
    if (!root || !target || turn.readScope !== scope || turn.lifetime.signal.aborted)
      return undefined
    const { path } = target
    return {
      path,
      local: isPathInsideWorkspace(cwd, requested) && isPathInsideWorkspace(root, path),
      // Re-resolve both sides at the final allow-once response to the native read.
      isCurrent: async () => {
        const latest = turn.readScope
        const current = await validate(latest)
        return (
          turn.readScope === latest &&
          current?.path === path &&
          current.revision === target.revision &&
          !turn.lifetime.signal.aborted
        )
      }
    }
  }

  close(): void {
    this.lifetime.abort()
    for (const turn of this.turns.values()) turn.lifetime.abort()
    for (const { transport } of this.transports.values())
      void transport.close().catch(() => undefined)
    this.transports.clear()
  }

  async handle(name: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const reject = (status: number): void => {
      response.writeHead(status).end()
    }
    if (request.headers.authorization !== 'Bearer ' + this.token) return reject(401)
    const body =
      request.method === 'POST'
        ? await readBoundedJsonBody<Record<string, unknown>>(
            request,
            LOCAL_RESOURCE_BUDGETS.requestBytes
          )
        : undefined
    if (name === 'prepare') {
      if (!body) return reject(405)
      const { sessionID, callID, tool, digest } = body
      const turn = typeof sessionID === 'string' ? this.turns.get(sessionID) : undefined
      if (!turn || typeof callID !== 'string' || !callID || turn.calls.has(callID))
        return reject(403)
      if (tool === 'read') {
        const path = body.filePath
        if (typeof path !== 'string' || !path || path.includes('\0')) return reject(400)
        // A Notebook alias resolves against a different cwd in native read. Stop before
        // OpenCode asks for permission and misreports a cancelled lookup as a user denial.
        const scope = turn.readScope
        if (!scope || !isAbsolute(scope.cwd)) return reject(403)
        turn.calls.set(callID, undefined)
        const matches = scope.paths.length && (await matchesNotebookInput(scope, path))
        if (turn.lifetime.signal.aborted) return reject(403)
        if (matches) {
          response
            .writeHead(422, { 'content-type': 'application/json' })
            .end(JSON.stringify({ error: 'notebook-input' }))
          return
        }
        // ACP cancellation is rendered as a user denial. Report unavailable paths before
        // approval, without distinguishing missing files from protected resources.
        // This check grants nothing. takeRead and isCurrent revalidate independently.
        const target = await permittedReadPath(
          resolve(scope.cwd, path),
          scope.protectedRoots,
          this.skillReadsFor(path)
        )
        if (turn.lifetime.signal.aborted) return reject(403)
        if (!target) {
          response
            .writeHead(422, { 'content-type': 'application/json' })
            .end(JSON.stringify({ error: 'read-unavailable' }))
          return
        }
        turn.calls.set(callID, path)
        response.writeHead(204).end()
        return
      }
      if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return reject(400)
      if (
        typeof tool !== 'string' ||
        !Array.from(turn.mounts.keys()).some((n) =>
          this.catalog?.get(n)?.some((t) => n + '_' + t.name === tool)
        )
      )
        return reject(403)
      turn.calls.set(callID, undefined)
      const ticket = randomUUID()
      this.tickets.set(ticket, { turn, tool, digest })
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ ticket }))
      return
    }
    const tools = this.catalog?.get(name)
    if (!tools) return reject(404)
    const id = request.headers['mcp-session-id']
    if (id !== undefined) {
      const active = typeof id === 'string' ? this.transports.get(id) : undefined
      if (!active || active.name !== name) return reject(404)
      return active.transport.handleRequest(request, response, body)
    }
    if (body?.method !== 'initialize') return reject(400)
    const [
      { Server },
      { StreamableHTTPServerTransport },
      { ListToolsRequestSchema, CallToolRequestSchema }
    ] = await Promise.all([
      import('@modelcontextprotocol/sdk/server/index.js'),
      import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
      import('@modelcontextprotocol/sdk/types.js')
    ])
    const server = new Server({ name, version: '1' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
      const args = { ...params.arguments }
      const id = args[ticketField]
      const entry = typeof id === 'string' ? this.tickets.get(id) : undefined
      if (!entry || entry.tool !== name + '_' + params.name)
        throw new Error('Desktop invocation unavailable')
      this.tickets.delete(id as string)
      delete args[ticketField]
      if (createHash('sha256').update(JSON.stringify(args)).digest('hex') !== entry.digest)
        throw new Error('Desktop tool arguments changed after admission')
      const mount = entry.turn.mounts.get(name)!
      const signal = AbortSignal.any([extra.signal, entry.turn.lifetime.signal])
      return withClient(mount, signal, (client) =>
        client.callTool({ name: params.name, arguments: args }, undefined, {
          signal,
          resetTimeoutOnProgress: true,
          onprogress: (progress) => {
            const progressToken = params._meta?.progressToken
            if (progressToken !== undefined)
              void extra
                .sendNotification({
                  method: 'notifications/progress',
                  params: { ...progress, progressToken }
                })
                .catch(() => undefined)
          }
        })
      )
    })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => {
        this.transports.set(id, { name, transport })
      },
      onsessionclosed: (id) => {
        this.transports.delete(id)
      }
    })
    await server.connect(transport)
    try {
      await transport.handleRequest(request, response, body)
    } finally {
      if (!transport.sessionId) await server.close()
    }
  }
}
